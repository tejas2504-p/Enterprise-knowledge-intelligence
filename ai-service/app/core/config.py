from pydantic_settings import BaseSettings, SettingsConfigDict

class Settings(BaseSettings):
    SERVICE_API_KEY: str = "internal_service_key_dev"
    QDRANT_URL: str = "http://localhost:6333"
    QDRANT_API_KEY: str | None = None
    QDRANT_LOCAL_PATH: str | None = None
    QDRANT_COLLECTION_NAME: str = "knowledge_chunks"
    QDRANT_DISTANCE: str = "Cosine"
    QDRANT_TIMEOUT: float = 20.0
    QDRANT_PREFER_GRPC: bool = False
    EMBEDDING_PROVIDER: str = "gemini"
    LLM_PROVIDER: str = "openai"
    OPENAI_API_KEY: str | None = None
    GEMINI_API_KEY: str | None = None
    EMBEDDING_MODEL: str = "text-embedding-004"
    EMBEDDING_DIMENSION: int = 768
    EMBEDDING_TASK_TYPE: str = "RETRIEVAL_DOCUMENT"
    EMBEDDING_BATCH_SIZE: int = 64
    EMBEDDING_TIMEOUT: float = 30.0
    EMBEDDING_MAX_RETRIES: int = 4
    EMBEDDING_BACKOFF_FACTOR: float = 1.5
    EMBEDDING_MIN_BACKOFF: float = 0.5
    EMBEDDING_MAX_BACKOFF: float = 10.0
    
    # RAG Generation Configuration
    GEMINI_GENERATION_MODEL: str = "gemini-2.5-flash"
    RAG_TOP_K: int = 5
    RAG_SIMILARITY_THRESHOLD: float = 0.65
    RAG_TEMPERATURE: float = 0.0
    RAG_MAX_OUTPUT_TOKENS: int = 2048
    RAG_GENERATION_TIMEOUT: float = 30.0
    RAG_GENERATION_MAX_RETRIES: int = 2

    # Query Understanding & Rewriting Configuration (Phase 4)
    QUERY_UNDERSTANDING_ENABLED: bool = True
    QUERY_UNDERSTANDING_MODEL: str | None = None
    QUERY_UNDERSTANDING_TIMEOUT: float = 15.0
    QUERY_UNDERSTANDING_MAX_TOKENS: int = 768
    QUERY_UNDERSTANDING_MAX_RETRIES: int = 1
    QUERY_MAX_ALTERNATIVE_QUERIES: int = 3
    QUERY_MAX_SUB_QUERIES: int = 4
    QUERY_MAX_HISTORY_TURNS: int = 6
    CONVERSATION_HISTORY_WINDOW: int = 6
    CONVERSATION_SUMMARY_MAX_CHARS: int = 600
    CONVERSATION_SUMMARIZATION_ENABLED: bool = True

    # Hybrid Search & Sparse BM25 Configuration (Phase 4)
    HYBRID_SEARCH_ENABLED: bool = True
    HYBRID_DENSE_WEIGHT: float = 0.65
    HYBRID_SPARSE_WEIGHT: float = 0.35
    HYBRID_RRF_K: int = 60
    HYBRID_DENSE_LIMIT: int = 20
    HYBRID_SPARSE_LIMIT: int = 20
    HYBRID_SPARSE_MIN_SCORE: float = 0.2
    BM25_K1: float = 1.5
    BM25_B: float = 0.75
    BM25_VOCAB_SIZE: int = 2_097_152
    BM25_AVG_DOC_LENGTH: float = 120.0

    # Cross-Encoder Reranking Configuration (Phase 4)
    RERANKER_ENABLED: bool = True
    RERANKER_MODEL: str = "cross-encoder/ms-marco-MiniLM-L-6-v2"
    RERANKER_PROVIDER: str = "auto"  # "auto", "local_cross_encoder", "http_service", "local_lexical", "none"
    RERANKER_ENDPOINT_URL: str | None = None
    RERANKER_API_KEY: str | None = None
    RERANKER_ALLOW_EXTERNAL: bool = False
    RERANKER_EXTERNAL_APPROVED: bool = False
    RERANKER_TRUSTED_INTERNAL_HOSTS: list[str] = [
        "localhost",
        "127.0.0.1",
        "::1",
        "reranker",
        "tei-reranker",
        "ai-reranker",
    ]
    RERANKER_CANDIDATE_COUNT: int = 15
    RERANKER_SCORE_THRESHOLD: float = 0.35
    RERANKER_TIMEOUT: float = 5.0
    RERANKER_BATCH_SIZE: int = 16
    RERANKER_MAX_PASSAGE_CHARS: int = 2000
    RERANKER_DEVICE: str | None = None

    # RAG Evaluation Framework Configuration
    EVAL_MODE: str = "offline"  # "offline", "mock", "gemini_judge", "ragas"
    EVAL_JUDGE_MODEL: str | None = None
    EVAL_EMBEDDING_MODEL: str | None = None
    EVAL_ALLOW_EXTERNAL: bool = False
    EVAL_EXTERNAL_APPROVED: bool = False
    EVAL_ALLOW_PRIVATE_EXTERNAL: bool = False
    EVAL_MAX_SAMPLES: int = 50
    EVAL_MAX_API_CALLS: int = 100
    EVAL_TOP_K: int = 3
    EVAL_SIMILARITY_THRESHOLD: float = 0.25
    EVAL_RERANK_CANDIDATE_COUNT: int = 12
    EVAL_RERANK_SCORE_THRESHOLD: float = 0.35
    EVAL_INCLUDE_RAGAS: bool = True
    EVAL_OUTPUT_DIR: str = "evaluation_reports"
    
    MONGODB_URI: str | None = None
    
    # Text Chunking Engine Configuration
    CHUNK_SIZE: int = 800
    CHUNK_OVERLAP: int = 120
    CHUNK_MIN_SIZE: int = 20
    CHUNK_ID_PREFIX: str = "chunk"
    TOKENIZER_STRATEGY: str = "tiktoken"  # "tiktoken" or "words"
    TIKTOKEN_ENCODING: str = "cl100k_base"
    CHUNK_SEPARATORS: list[str] = [
        "\f",         # Form feed / PDF page break
        "\n\n",       # Paragraph break
        "\n",         # Line break
        ". ",         # Sentence break
        "! ", 
        "? ", 
        "; ", 
        ", ",         # Clause break
        " ",          # Word break
        ""            # Character fallback
    ]
    CHUNK_KEEP_SEPARATORS: bool = True
    MONGODB_DB_NAME: str = "enterprise_knowledge"
    
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

settings = Settings()


