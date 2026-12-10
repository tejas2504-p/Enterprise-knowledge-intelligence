import logging
import uuid
from typing import Any, Optional, Sequence

from qdrant_client import QdrantClient
from qdrant_client.http import models
from qdrant_client.http.exceptions import UnexpectedResponse

from app.core.config import settings
from app.models.embedding import EmbeddedChunk
from app.models.vector_store import CollectionMetadata, VectorSearchFilter, VectorSearchResult
from app.services.embedding_service import sanitize_error_message
from app.services.hybrid_search import (
    BM25Scorer,
    BM25SparseEncoder,
    weighted_reciprocal_rank_fusion,
)

logger = logging.getLogger(__name__)

SPARSE_VECTOR_NAME = "sparse"


# -----------------------------------------------------------------------------
# Custom Vector Store Exceptions
# -----------------------------------------------------------------------------

class VectorStoreError(Exception):
    """Base exception for vector store operations."""
    pass


class VectorStoreConnectionError(VectorStoreError):
    """Raised when connection to Qdrant fails."""
    pass


class IncompatibleVectorDimensionError(VectorStoreError):
    """Raised when existing collection vector dimension does not match active model dimension."""
    pass


class InvalidVectorError(VectorStoreError):
    """Raised when a vector dimension does not match collection specification."""
    pass


class CollectionNotFoundError(VectorStoreError):
    """Raised when the requested collection does not exist."""
    pass


# -----------------------------------------------------------------------------
# Utilities
# -----------------------------------------------------------------------------

def generate_stable_point_id(document_id: str, chunk_identifier: str | int) -> str:
    """
    Generate deterministic, idempotent UUIDv5 point ID for Qdrant.
    Guarantees that re-indexing the same document chunk targets the exact same vector point ID.
    """
    return str(uuid.uuid5(uuid.NAMESPACE_DNS, f"{document_id}_{chunk_identifier}"))


# -----------------------------------------------------------------------------
# Vector Store Service
# -----------------------------------------------------------------------------

class VectorStoreService:
    """
    Enterprise Vector Store Service managing Qdrant vector operations for document chunks.

    Features:
    - Supports local mode (:memory:, local filesystem) and remote deployment (HTTP/HTTPS, API key, gRPC)
    - Dynamic collection vector dimension configuration based on active embedding model
    - Dimension compatibility checks to prevent incompatible vector space mixing
    - Idempotent upserts via stable UUIDv5 point IDs
    - Clean document re-indexing (purging stale chunks to avoid orphan fragments)
    - Strict boundary-enforced search (organization and knowledge-base isolation before retrieval)
    - Safe error handling for connection failures and missing collections
    """

    def __init__(
        self,
        url: Optional[str] = None,
        api_key: Optional[str] = None,
        local_path: Optional[str] = None,
        collection_name: Optional[str] = None,
        dimension: Optional[int] = None,
        distance: Optional[str] = None,
        timeout: Optional[float] = None,
        prefer_grpc: Optional[bool] = None,
        model_name: Optional[str] = None,
        client: Optional[QdrantClient] = None,
        sparse_encoder: Optional[BM25SparseEncoder] = None,
    ):
        self.url = url or getattr(settings, "QDRANT_URL", "http://localhost:6333")
        self.api_key = api_key or getattr(settings, "QDRANT_API_KEY", None)
        self.local_path = local_path or getattr(settings, "QDRANT_LOCAL_PATH", None)
        self.collection_name = collection_name or getattr(settings, "QDRANT_COLLECTION_NAME", "knowledge_chunks")
        self.dimension = dimension if dimension is not None else getattr(settings, "EMBEDDING_DIMENSION", 768)
        self.distance_name = distance or getattr(settings, "QDRANT_DISTANCE", "Cosine")
        self.timeout = timeout if timeout is not None else getattr(settings, "QDRANT_TIMEOUT", 20.0)
        self.prefer_grpc = prefer_grpc if prefer_grpc is not None else getattr(settings, "QDRANT_PREFER_GRPC", False)
        self.model_name = model_name or getattr(settings, "EMBEDDING_MODEL", "text-embedding-004")

        self._client = client
        self._collection_checked = False
        self._has_sparse_index: Optional[bool] = None
        self.sparse_encoder = sparse_encoder or BM25SparseEncoder()
        self.bm25_scorer = BM25Scorer()

    def _resolve_distance(self) -> models.Distance:
        """Resolve distance metric string to Qdrant Distance enum."""
        dist_lower = self.distance_name.lower()
        if dist_lower == "cosine":
            return models.Distance.COSINE
        elif dist_lower == "dot":
            return models.Distance.DOT
        elif dist_lower in ("euclid", "euclidean"):
            return models.Distance.EUCLID
        elif dist_lower == "manhattan":
            return models.Distance.MANHATTAN
        return models.Distance.COSINE

    def get_client(self) -> QdrantClient:
        """Lazily initialize and return the Qdrant client."""
        if self._client is not None:
            return self._client

        try:
            if self.url == ":memory:":
                logger.info("Initializing Qdrant client in in-memory mode (:memory:)")
                self._client = QdrantClient(location=":memory:")
            elif self.local_path:
                logger.info("Initializing Qdrant client in local disk mode at %s", self.local_path)
                self._client = QdrantClient(path=self.local_path)
            else:
                logger.info("Connecting to remote Qdrant at %s", sanitize_error_message(self.url))
                self._client = QdrantClient(
                    url=self.url,
                    api_key=self.api_key,
                    timeout=self.timeout,
                    prefer_grpc=self.prefer_grpc,
                )
            return self._client
        except Exception as exc:
            safe_err = sanitize_error_message(exc)
            logger.error("Failed to connect to Qdrant: %s", safe_err)
            raise VectorStoreConnectionError(f"Could not connect to Qdrant vector store: {safe_err}") from exc

    def _create_collection_schema(self, client: QdrantClient) -> None:
        """Create Qdrant collection with configured dense and IDF-weighted sparse vectors."""
        client.create_collection(
            collection_name=self.collection_name,
            vectors_config=models.VectorParams(
                size=self.dimension,
                distance=self._resolve_distance(),
            ),
            sparse_vectors_config={
                SPARSE_VECTOR_NAME: models.SparseVectorParams(
                    modifier=models.Modifier.IDF,
                )
            },
        )
        self._has_sparse_index = True

    def _collection_supports_sparse(self) -> bool:
        """Return whether the active collection has the configured sparse vector index."""
        if self._has_sparse_index is None:
            self.ensure_collection()
        return bool(self._has_sparse_index)

    def ensure_collection(self, allow_recreate: bool = False) -> bool:
        """
        Verify collection exists and matches active embedding dimensions.
        If missing, creates it.
        If dimension mismatch occurs, raises IncompatibleVectorDimensionError
        (unless allow_recreate is True, in which case it drops and recreates).
        """
        client = self.get_client()
        try:
            collections_resp = client.get_collections()
            existing_names = [c.name for c in collections_resp.collections]

            if self.collection_name not in existing_names:
                # Create collection with configured dimension, distance, and BM25 sparse index
                logger.info(
                    "Creating Qdrant collection '%s' with dimension=%d, distance=%s for model=%s",
                    self.collection_name, self.dimension, self.distance_name, self.model_name
                )
                self._create_collection_schema(client)
                self._collection_checked = True
                return True

            # Collection exists: inspect vector configuration
            coll_info = client.get_collection(self.collection_name)
            vectors_config = coll_info.config.params.vectors
            sparse_cfg = getattr(coll_info.config.params, "sparse_vectors", None)
            self._has_sparse_index = isinstance(sparse_cfg, dict) and SPARSE_VECTOR_NAME in sparse_cfg

            existing_dim: Optional[int] = None
            if isinstance(vectors_config, models.VectorParams):
                existing_dim = vectors_config.size
            elif isinstance(vectors_config, dict):
                # Named vectors
                first_param = next(iter(vectors_config.values()), None)
                if first_param and hasattr(first_param, "size"):
                    existing_dim = first_param.size

            if existing_dim is not None and existing_dim != self.dimension:
                if allow_recreate:
                    logger.warning(
                        "Dimension mismatch in collection '%s' (existing: %d, configured: %d). Recreating collection.",
                        self.collection_name, existing_dim, self.dimension
                    )
                    client.delete_collection(self.collection_name)
                    self._create_collection_schema(client)
                    self._collection_checked = True
                    return True

                msg = (
                    f"Collection '{self.collection_name}' has vector dimension {existing_dim}, "
                    f"which is incompatible with the configured dimension {self.dimension} for model '{self.model_name}'. "
                    f"Incompatible vectors cannot be mixed in the same collection without a migration strategy "
                    f"or setting allow_recreate=True."
                )
                logger.error(msg)
                raise IncompatibleVectorDimensionError(msg)

            self._collection_checked = True
            return False

        except IncompatibleVectorDimensionError:
            raise
        except Exception as exc:
            safe_err = sanitize_error_message(exc)
            logger.error("Failed to ensure collection in Qdrant: %s", safe_err)
            raise VectorStoreConnectionError(f"Failed to access or configure Qdrant collection: {safe_err}") from exc

    def upsert_chunks(
        self,
        chunks: Sequence[EmbeddedChunk],
        document_id: str,
        knowledge_base_id: str,
        organization_id: Optional[str] = None,
        department: Optional[str] = None,
        filename: Optional[str] = None,
        title: Optional[str] = None,
    ) -> int:
        """
        Idempotently upsert embedded chunks into Qdrant using deterministic UUIDv5 point IDs.
        Stores chunk text and complete metadata as point payload.
        """
        if not chunks:
            return 0

        self.ensure_collection()
        client = self.get_client()
        use_sparse = self._collection_supports_sparse()

        points: list[models.PointStruct] = []
        for chunk in chunks:
            # Validate chunk dimension against collection dimension
            if len(chunk.embedding) != self.dimension:
                raise InvalidVectorError(
                    f"Chunk vector dimension {len(chunk.embedding)} does not match collection dimension {self.dimension}"
                )

            # Generate deterministic point ID
            point_id = generate_stable_point_id(document_id, chunk.chunk_id or chunk.chunk_index)
            chunk_text = chunk.text if hasattr(chunk, "text") and chunk.text else chunk.metadata.get("text", "")

            # Assemble rich metadata payload
            payload: dict[str, Any] = {
                "text": chunk_text,
                "document_id": document_id,
                "knowledge_base_id": knowledge_base_id,
                "organization_id": organization_id or chunk.metadata.get("organization_id"),
                "department": department or chunk.metadata.get("department"),
                "visibility": chunk.metadata.get("visibility"),
                "uploaded_by": chunk.metadata.get("uploaded_by"),
                "filename": filename or chunk.metadata.get("filename"),
                "title": title or chunk.metadata.get("title"),
                "chunk_id": chunk.chunk_id,
                "chunk_index": chunk.chunk_index,
                "token_count": chunk.token_count,
                "char_count": chunk.char_count,
                "start_char": chunk.start_char,
                "end_char": chunk.end_char,
                "page_number": chunk.page_number,
                "start_page": chunk.metadata.get("start_page"),
                "end_page": chunk.metadata.get("end_page"),
                "total_chunks": chunk.metadata.get("total_chunks"),
                "embedding_model": chunk.model or self.model_name,
                "embedding_dimension": chunk.dimension or self.dimension,
                "content_hash": chunk.content_hash,
                "custom_metadata": chunk.metadata,
            }

            point_vector: Any = chunk.embedding
            if use_sparse:
                sparse_vec = self.sparse_encoder.encode_document(chunk_text)
                if sparse_vec.indices:
                    point_vector = {
                        "": chunk.embedding,
                        SPARSE_VECTOR_NAME: sparse_vec,
                    }

            points.append(
                models.PointStruct(
                    id=point_id,
                    vector=point_vector,
                    payload=payload,
                )
            )

        try:
            client.upsert(
                collection_name=self.collection_name,
                points=points,
            )
            return len(points)
        except Exception as exc:
            safe_err = sanitize_error_message(exc)
            logger.error("Failed to upsert points into Qdrant: %s", safe_err)
            raise VectorStoreError(f"Failed to upsert points into Qdrant: {safe_err}") from exc

    def upsert_points(self, points: list[models.PointStruct]) -> int:
        """
        Direct upsert of PointStruct objects (for backward compatibility).
        """
        if not points:
            return 0
        self.ensure_collection()
        client = self.get_client()

        for pt in points:
            if hasattr(pt, "vector") and isinstance(pt.vector, list):
                if len(pt.vector) != self.dimension:
                    raise InvalidVectorError(
                        f"Point vector dimension {len(pt.vector)} does not match collection dimension {self.dimension}"
                    )

        try:
            client.upsert(
                collection_name=self.collection_name,
                points=points,
            )
            return len(points)
        except Exception as exc:
            logger.error("Failed to upsert points: %s", str(exc))
            raise VectorStoreError(f"Failed to upsert points: {str(exc)}") from exc

    def reindex_document(
        self,
        document_id: str,
        chunks: Sequence[EmbeddedChunk],
        knowledge_base_id: str,
        organization_id: Optional[str] = None,
        department: Optional[str] = None,
        filename: Optional[str] = None,
        title: Optional[str] = None,
    ) -> int:
        """
        Reindex document safely when document content or length changes.
        Purges any previous points for the document before upserting new chunks,
        preventing orphan vector chunks from remaining in the index.
        """
        # 1. Purge previous points for this document
        self.delete_by_document(document_id)

        # 2. Upsert newly generated chunks
        return self.upsert_chunks(
            chunks=chunks,
            document_id=document_id,
            knowledge_base_id=knowledge_base_id,
            organization_id=organization_id,
            department=department,
            filename=filename,
            title=title,
        )

    @staticmethod
    def _has_empty_auth_target(
        knowledge_base_ids: Optional[list[str]] = None,
        document_ids: Optional[list[str]] = None,
    ) -> bool:
        """
        Return True when caller explicitly passed an empty authorized target list,
        meaning zero targets are accessible and retrieval must return immediately.
        """
        return (knowledge_base_ids is not None and len(knowledge_base_ids) == 0) or (
            document_ids is not None and len(document_ids) == 0
        )

    @staticmethod
    def _build_filter(
        organization_id: Optional[str] = None,
        knowledge_base_ids: Optional[list[str]] = None,
        department: Optional[str] = None,
        document_id: Optional[str] = None,
        document_ids: Optional[list[str]] = None,
    ) -> Optional[models.Filter]:
        """
        Construct mandatory pre-retrieval Qdrant payload filter enforcing tenant,
        knowledge base, department, and document-level access boundaries.
        """
        must_conditions: list[models.FieldCondition] = []

        if organization_id:
            must_conditions.append(
                models.FieldCondition(
                    key="organization_id",
                    match=models.MatchValue(value=organization_id),
                )
            )

        if knowledge_base_ids:
            if len(knowledge_base_ids) == 1:
                must_conditions.append(
                    models.FieldCondition(
                        key="knowledge_base_id",
                        match=models.MatchValue(value=knowledge_base_ids[0]),
                    )
                )
            else:
                must_conditions.append(
                    models.FieldCondition(
                        key="knowledge_base_id",
                        match=models.MatchAny(any=knowledge_base_ids),
                    )
                )

        if department:
            must_conditions.append(
                models.FieldCondition(
                    key="department",
                    match=models.MatchValue(value=department),
                )
            )

        if document_id:
            must_conditions.append(
                models.FieldCondition(
                    key="document_id",
                    match=models.MatchValue(value=document_id),
                )
            )
        elif document_ids:
            if len(document_ids) == 1:
                must_conditions.append(
                    models.FieldCondition(
                        key="document_id",
                        match=models.MatchValue(value=document_ids[0]),
                    )
                )
            else:
                must_conditions.append(
                    models.FieldCondition(
                        key="document_id",
                        match=models.MatchAny(any=document_ids),
                    )
                )

        return models.Filter(must=must_conditions) if must_conditions else None

    @staticmethod
    def _points_to_results(
        points: Sequence[Any],
        *,
        score_channel: Optional[str] = None,
    ) -> list[VectorSearchResult]:
        """Convert Qdrant ScoredPoint/Record objects into structured VectorSearchResult models."""
        results: list[VectorSearchResult] = []
        for hit in points:
            payload = getattr(hit, "payload", None) or {}
            raw_score = getattr(hit, "score", 0.0)
            score = float(raw_score) if raw_score is not None else 0.0
            dense_score = score if score_channel == "dense" else None
            sparse_score = score if score_channel == "sparse" else None
            sources = [score_channel] if score_channel else []

            results.append(
                VectorSearchResult(
                    point_id=str(hit.id),
                    score=score,
                    document_id=payload.get("document_id", ""),
                    knowledge_base_id=payload.get("knowledge_base_id", ""),
                    text=payload.get("text", ""),
                    organization_id=payload.get("organization_id"),
                    department=payload.get("department"),
                    chunk_id=payload.get("chunk_id"),
                    chunk_index=payload.get("chunk_index"),
                    total_chunks=payload.get("total_chunks"),
                    filename=payload.get("filename"),
                    title=payload.get("title"),
                    page_number=payload.get("page_number"),
                    start_page=payload.get("start_page"),
                    end_page=payload.get("end_page"),
                    start_char=payload.get("start_char"),
                    end_char=payload.get("end_char"),
                    token_count=payload.get("token_count"),
                    dense_score=dense_score,
                    sparse_score=sparse_score,
                    retrieval_sources=sources,
                    metadata=payload.get("custom_metadata", payload),
                )
            )
        return results

    @staticmethod
    def _raise_search_error(exc: Exception) -> None:
        """Translate Qdrant client exceptions into typed VectorStoreError subclasses."""
        safe_err = sanitize_error_message(exc)
        logger.error("Vector search failed: %s", safe_err)
        lower_err = safe_err.lower()
        if (
            isinstance(exc, (ConnectionError, TimeoutError))
            or "connect" in lower_err
            or "timeout" in lower_err
            or "refused" in lower_err
            or "unavailable" in lower_err
        ):
            raise VectorStoreConnectionError(f"Qdrant vector store unavailable: {safe_err}") from exc
        raise VectorStoreError(f"Vector search failed: {safe_err}") from exc

    def _query_dense_points(
        self,
        client: QdrantClient,
        query_vector: list[float],
        query_filter: Optional[models.Filter],
        limit: int,
        score_threshold: Optional[float] = None,
    ) -> list[Any]:
        """Execute dense similarity query against Qdrant with query_points/search compatibility."""
        if hasattr(client, "query_points"):
            query_res = client.query_points(
                collection_name=self.collection_name,
                query=query_vector,
                query_filter=query_filter,
                limit=limit,
                score_threshold=score_threshold,
            )
            if hasattr(query_res, "points") and isinstance(query_res.points, list):
                return query_res.points
            if isinstance(query_res, list):
                return query_res
            if hasattr(client, "search"):
                return client.search(
                    collection_name=self.collection_name,
                    query_vector=query_vector,
                    query_filter=query_filter,
                    limit=limit,
                    score_threshold=score_threshold,
                )
            return []

        return client.search(
            collection_name=self.collection_name,
            query_vector=query_vector,
            query_filter=query_filter,
            limit=limit,
            score_threshold=score_threshold,
        )

    def _query_sparse_points(
        self,
        client: QdrantClient,
        sparse_vector: models.SparseVector,
        query_filter: Optional[models.Filter],
        limit: int,
        score_threshold: Optional[float] = None,
    ) -> list[Any]:
        """Execute sparse keyword query against Qdrant sparse vector index."""
        query_res = client.query_points(
            collection_name=self.collection_name,
            query=sparse_vector,
            using=SPARSE_VECTOR_NAME,
            query_filter=query_filter,
            limit=limit,
            score_threshold=score_threshold,
            with_payload=True,
        )
        if hasattr(query_res, "points") and isinstance(query_res.points, list):
            return query_res.points
        if isinstance(query_res, list):
            return query_res
        return []

    def _scroll_filtered_results(
        self,
        client: QdrantClient,
        query_filter: Optional[models.Filter],
        max_records: int = 2560,
    ) -> list[VectorSearchResult]:
        """
        Fetch pre-filtered points via Qdrant scroll for legacy single-vector collections
        that do not yet carry a sparse index. Always applies query_filter before loading text.
        """
        if not hasattr(client, "scroll"):
            return []

        collected: list[Any] = []
        offset = None
        batch_size = 256
        while len(collected) < max_records:
            scroll_res = client.scroll(
                collection_name=self.collection_name,
                scroll_filter=query_filter,
                limit=min(batch_size, max_records - len(collected)),
                offset=offset,
                with_payload=True,
                with_vectors=False,
            )
            if isinstance(scroll_res, tuple) and len(scroll_res) == 2:
                records, next_offset = scroll_res
            else:
                records, next_offset = getattr(scroll_res, "points", []) or [], None
            if not records:
                break
            collected.extend(records)
            if next_offset is None:
                break
            offset = next_offset

        return self._points_to_results(collected)

    def search(
        self,
        query_vector: list[float],
        organization_id: Optional[str] = None,
        knowledge_base_ids: Optional[list[str]] = None,
        department: Optional[str] = None,
        document_id: Optional[str] = None,
        document_ids: Optional[list[str]] = None,
        limit: int = 5,
        score_threshold: Optional[float] = None,
    ) -> list[VectorSearchResult]:
        """
        Perform dense similarity search in Qdrant with strict pre-retrieval boundary enforcement.

        Enforces tenant (organization_id), access (knowledge_base_ids), department, and document-level
        (document_ids) filters at the database level BEFORE vector retrieval, ensuring zero unauthorized data leakage.
        """
        if len(query_vector) != self.dimension:
            raise InvalidVectorError(
                f"Query vector dimension {len(query_vector)} does not match collection dimension {self.dimension}"
            )

        if self._has_empty_auth_target(knowledge_base_ids=knowledge_base_ids, document_ids=document_ids):
            logger.debug("Caller has empty authorized target list. Returning empty search result.")
            return []

        self.ensure_collection()
        client = self.get_client()
        query_filter = self._build_filter(
            organization_id=organization_id,
            knowledge_base_ids=knowledge_base_ids,
            department=department,
            document_id=document_id,
            document_ids=document_ids,
        )

        try:
            search_results = self._query_dense_points(
                client=client,
                query_vector=query_vector,
                query_filter=query_filter,
                limit=limit,
                score_threshold=score_threshold,
            )
            return self._points_to_results(search_results)
        except VectorStoreConnectionError:
            raise
        except Exception as exc:
            self._raise_search_error(exc)

    def sparse_search(
        self,
        query_text: str,
        organization_id: Optional[str] = None,
        knowledge_base_ids: Optional[list[str]] = None,
        department: Optional[str] = None,
        document_id: Optional[str] = None,
        document_ids: Optional[list[str]] = None,
        extra_keywords: Optional[Sequence[str]] = None,
        limit: int = 20,
        score_threshold: Optional[float] = None,
    ) -> list[VectorSearchResult]:
        """
        Perform BM25 sparse keyword search in Qdrant with strict pre-retrieval access filtering.

        Uses Qdrant's native IDF-weighted sparse index when available, and falls back to strictly
        filter-enforced BM25 scoring over pre-filtered chunks on legacy single-vector collections.
        """
        if limit <= 0:
            return []
        if self._has_empty_auth_target(knowledge_base_ids=knowledge_base_ids, document_ids=document_ids):
            logger.debug("Caller has empty authorized target list. Returning empty sparse result.")
            return []

        sparse_query_vec = self.sparse_encoder.encode_query(query_text, extra_keywords=extra_keywords)
        if not sparse_query_vec.indices:
            return []

        self.ensure_collection()
        client = self.get_client()
        query_filter = self._build_filter(
            organization_id=organization_id,
            knowledge_base_ids=knowledge_base_ids,
            department=department,
            document_id=document_id,
            document_ids=document_ids,
        )

        try:
            if self._collection_supports_sparse() and hasattr(client, "query_points"):
                raw_points = self._query_sparse_points(
                    client=client,
                    sparse_vector=sparse_query_vec,
                    query_filter=query_filter,
                    limit=limit,
                    score_threshold=score_threshold,
                )
                return self._points_to_results(raw_points, score_channel="sparse")

            candidates = self._scroll_filtered_results(client, query_filter=query_filter)
            scored = self.bm25_scorer.score_results(
                query_text=query_text,
                candidates=candidates,
                limit=limit,
                extra_keywords=extra_keywords,
            )
            if score_threshold is not None:
                scored = [r for r in scored if (r.sparse_score or r.score) >= score_threshold]
            return scored
        except VectorStoreConnectionError:
            raise
        except Exception as exc:
            self._raise_search_error(exc)

    def hybrid_search(
        self,
        query_text: str,
        query_vector: list[float],
        organization_id: Optional[str] = None,
        knowledge_base_ids: Optional[list[str]] = None,
        department: Optional[str] = None,
        document_id: Optional[str] = None,
        document_ids: Optional[list[str]] = None,
        extra_keywords: Optional[Sequence[str]] = None,
        limit: Optional[int] = None,
        dense_limit: Optional[int] = None,
        sparse_limit: Optional[int] = None,
        dense_weight: Optional[float] = None,
        sparse_weight: Optional[float] = None,
        rrf_k: Optional[int] = None,
        dense_score_threshold: Optional[float] = None,
        sparse_score_threshold: Optional[float] = None,
    ) -> list[VectorSearchResult]:
        """
        Perform Hybrid Search combining dense Gemini embeddings and BM25 sparse keyword retrieval,
        enforcing mandatory pre-retrieval tenant/KB/department/document filters on both channels and
        combining candidates with Weighted Reciprocal Rank Fusion (RRF).
        """
        if len(query_vector) != self.dimension:
            raise InvalidVectorError(
                f"Query vector dimension {len(query_vector)} does not match collection dimension {self.dimension}"
            )

        if self._has_empty_auth_target(knowledge_base_ids=knowledge_base_ids, document_ids=document_ids):
            logger.debug("Caller has empty authorized target list. Returning empty hybrid result.")
            return []

        target_limit = int(limit if limit is not None else getattr(settings, "RAG_TOP_K", 5))
        if target_limit <= 0:
            return []

        w_dense = float(dense_weight if dense_weight is not None else getattr(settings, "HYBRID_DENSE_WEIGHT", 0.65))
        w_sparse = float(sparse_weight if sparse_weight is not None else getattr(settings, "HYBRID_SPARSE_WEIGHT", 0.35))
        k_rrf = int(rrf_k if rrf_k is not None else getattr(settings, "HYBRID_RRF_K", 60))
        eff_dense_limit = (
            max(1, int(dense_limit))
            if dense_limit is not None
            else max(target_limit, int(getattr(settings, "HYBRID_DENSE_LIMIT", 20)))
        )
        eff_sparse_limit = (
            max(1, int(sparse_limit))
            if sparse_limit is not None
            else max(target_limit, int(getattr(settings, "HYBRID_SPARSE_LIMIT", 20)))
        )

        # Validate fusion parameters before calling Qdrant
        if w_dense < 0.0 or w_sparse < 0.0 or k_rrf < 1 or (w_dense == 0.0 and w_sparse == 0.0):
            raise ValueError("Invalid hybrid fusion weights or rrf_k configuration")

        self.ensure_collection()
        client = self.get_client()
        use_sparse_index = self._collection_supports_sparse()
        query_filter = self._build_filter(
            organization_id=organization_id,
            knowledge_base_ids=knowledge_base_ids,
            department=department,
            document_id=document_id,
            document_ids=document_ids,
        )
        sparse_query_vec = (
            self.sparse_encoder.encode_query(query_text, extra_keywords=extra_keywords)
            if w_sparse > 0.0
            else models.SparseVector(indices=[], values=[])
        )

        dense_results: list[VectorSearchResult] = []
        sparse_results: list[VectorSearchResult] = []

        try:
            can_batch_native = (
                use_sparse_index
                and w_dense > 0.0
                and w_sparse > 0.0
                and bool(sparse_query_vec.indices)
                and hasattr(client, "query_batch_points")
            )
            executed_batch = False

            if can_batch_native:
                batch_resp = client.query_batch_points(
                    collection_name=self.collection_name,
                    requests=[
                        models.QueryRequest(
                            query=query_vector,
                            filter=query_filter,
                            limit=eff_dense_limit,
                            score_threshold=dense_score_threshold,
                            with_payload=True,
                        ),
                        models.QueryRequest(
                            query=sparse_query_vec,
                            using=SPARSE_VECTOR_NAME,
                            filter=query_filter,
                            limit=eff_sparse_limit,
                            score_threshold=sparse_score_threshold,
                            with_payload=True,
                        ),
                    ],
                )
                if (
                    isinstance(batch_resp, Sequence)
                    and len(batch_resp) == 2
                    and hasattr(batch_resp[0], "points")
                    and isinstance(batch_resp[0].points, list)
                    and hasattr(batch_resp[1], "points")
                    and isinstance(batch_resp[1].points, list)
                ):
                    dense_results = self._points_to_results(batch_resp[0].points, score_channel="dense")
                    sparse_results = self._points_to_results(batch_resp[1].points, score_channel="sparse")
                    executed_batch = True

            if not executed_batch:
                if w_dense > 0.0:
                    raw_dense = self._query_dense_points(
                        client=client,
                        query_vector=query_vector,
                        query_filter=query_filter,
                        limit=eff_dense_limit,
                        score_threshold=dense_score_threshold,
                    )
                    dense_results = self._points_to_results(raw_dense, score_channel="dense")

                if w_sparse > 0.0 and sparse_query_vec.indices:
                    if use_sparse_index and hasattr(client, "query_points"):
                        raw_sparse = self._query_sparse_points(
                            client=client,
                            sparse_vector=sparse_query_vec,
                            query_filter=query_filter,
                            limit=eff_sparse_limit,
                            score_threshold=sparse_score_threshold,
                        )
                        sparse_results = self._points_to_results(raw_sparse, score_channel="sparse")
                    else:
                        candidates = self._scroll_filtered_results(client, query_filter=query_filter)
                        sparse_results = self.bm25_scorer.score_results(
                            query_text=query_text,
                            candidates=candidates,
                            limit=eff_sparse_limit,
                            extra_keywords=extra_keywords,
                        )
                        if sparse_score_threshold is not None:
                            sparse_results = [
                                r for r in sparse_results if (r.sparse_score or r.score) >= sparse_score_threshold
                            ]

            return weighted_reciprocal_rank_fusion(
                dense_hits=dense_results,
                sparse_hits=sparse_results,
                dense_weight=w_dense,
                sparse_weight=w_sparse,
                rrf_k=k_rrf,
                limit=target_limit,
            )
        except VectorStoreConnectionError:
            raise
        except Exception as exc:
            self._raise_search_error(exc)

    def delete_by_document(self, document_id: str) -> bool:
        """
        Delete all vector points belonging to a specific document.
        """
        self.ensure_collection()
        client = self.get_client()
        try:
            client.delete(
                collection_name=self.collection_name,
                points_selector=models.Filter(
                    must=[
                        models.FieldCondition(
                            key="document_id",
                            match=models.MatchValue(value=document_id),
                        )
                    ]
                ),
            )
            return True
        except Exception as exc:
            safe_err = sanitize_error_message(exc)
            logger.error("Failed to delete points for document %s: %s", document_id, safe_err)
            raise VectorStoreError(f"Failed to delete points for document {document_id}: {safe_err}") from exc

    def delete_by_knowledge_base(self, knowledge_base_id: str) -> bool:
        """
        Delete all vector points belonging to an entire knowledge base.
        """
        self.ensure_collection()
        client = self.get_client()
        try:
            client.delete(
                collection_name=self.collection_name,
                points_selector=models.Filter(
                    must=[
                        models.FieldCondition(
                            key="knowledge_base_id",
                            match=models.MatchValue(value=knowledge_base_id),
                        )
                    ]
                ),
            )
            return True
        except Exception as exc:
            safe_err = sanitize_error_message(exc)
            logger.error("Failed to delete points for knowledge base %s: %s", knowledge_base_id, safe_err)
            raise VectorStoreError(f"Failed to delete points for knowledge base {knowledge_base_id}: {safe_err}") from exc

    def get_collection_metadata(self) -> CollectionMetadata:
        """
        Retrieve metadata and status of the active Qdrant collection.
        """
        client = self.get_client()
        try:
            coll_info = client.get_collection(self.collection_name)
            vectors_config = coll_info.config.params.vectors

            dim = self.dimension
            distance = self.distance_name
            if isinstance(vectors_config, models.VectorParams):
                dim = vectors_config.size
                distance = vectors_config.distance.name if hasattr(vectors_config.distance, "name") else str(vectors_config.distance)

            return CollectionMetadata(
                collection_name=self.collection_name,
                dimension=dim,
                distance=distance,
                points_count=coll_info.points_count or 0,
                status=coll_info.status.name if hasattr(coll_info.status, "name") else str(coll_info.status),
                embedding_model=self.model_name,
            )
        except Exception as exc:
            logger.error("Failed to get collection metadata: %s", str(exc))
            raise VectorStoreError(f"Failed to get collection metadata: {str(exc)}") from exc


# Global instance
vector_store_service = VectorStoreService()
