import { jest, describe, it, expect, beforeAll, afterEach } from '@jest/globals';
import fs from 'fs/promises';
import mongoose from 'mongoose';
import request from 'supertest';
import express from 'express';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';

import User from '../src/models/User.js';
import KnowledgeBase from '../src/models/KnowledgeBase.js';
import Document from '../src/models/Document.js';
import routes from '../src/routes/index.js';
import { notFound, errorHandler } from '../src/middleware/errorMiddleware.js';
import { documentProcessingService } from '../src/services/documentProcessingService.js';
import { aiClient } from '../src/services/aiServiceClient.js';

const buildTestApp = () => {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api', routes);
  app.use(notFound);
  app.use(errorHandler);
  return app;
};

describe('Phase 2 -> Python RAG Ingestion Connection Integration', () => {
  const app = buildTestApp();
  const JWT_SECRET = process.env.JWT_SECRET || 'your_jwt_secret_key_here';

  const ownerId = new mongoose.Types.ObjectId();
  const kbId = new mongoose.Types.ObjectId();
  const pdfDocId = new mongoose.Types.ObjectId();
  const emptyDocId = new mongoose.Types.ObjectId();

  const authUser = {
    _id: ownerId,
    name: 'Eng User',
    email: 'eng@acme.com',
    role: 'user',
    department: 'Engineering',
    organization: 'org_acme',
    isActive: true,
  };

  const signJwt = (userId) => jwt.sign({ userId }, JWT_SECRET);

  beforeAll(() => {
    process.env.SERVICE_API_KEY = process.env.SERVICE_API_KEY || 'test_internal_ingestion_key';
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('reuses Phase 2 extractedText for PDF/DOCX without re-extracting files and preserves ACL metadata', async () => {
    const readFileSpy = jest.spyOn(fs, 'readFile');
    const processedPdfDoc = {
      _id: pdfDocId,
      title: 'Architecture Spec',
      originalFileName: 'arch_spec.pdf',
      mimeType: 'application/pdf',
      fileSize: 4096,
      storageKey: 'nonexistent_on_purpose.pdf',
      knowledgeBase: {
        _id: kbId,
        organization: 'org_acme',
        department: 'Platform',
        visibility: 'department',
      },
      uploadedBy: ownerId,
      visibility: 'restricted',
      processingStatus: 'processed',
      extractedText: 'Extracted PDF text already persisted by Phase 2.',
      pageCount: 5,
      indexingStatus: 'pending',
      save: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(Document, 'findById').mockReturnValue({
      populate: jest.fn().mockResolvedValue(processedPdfDoc),
    });

    const aiPostSpy = jest.spyOn(aiClient, 'post').mockResolvedValue({
      data: { status: 'success', document_id: pdfDocId.toString(), chunks_indexed: 3 },
    });

    const result = await documentProcessingService.indexExistingDocument(pdfDocId.toString());

    expect(readFileSpy).not.toHaveBeenCalled();
    expect(aiPostSpy).toHaveBeenCalledWith(
      '/documents/index',
      expect.objectContaining({
        document_id: pdfDocId.toString(),
        knowledge_base_id: kbId.toString(),
        organization_id: 'org_acme',
        department: 'Platform',
        text: 'Extracted PDF text already persisted by Phase 2.',
        metadata: expect.objectContaining({
          visibility: 'restricted',
          kb_visibility: 'department',
          uploaded_by: ownerId.toString(),
        }),
      })
    );
    expect(result.processingStatus).toBe('processed');
    expect(result.indexingStatus).toBe('indexed');
    expect(result.chunksCount).toBe(3);
    expect(result.indexedAt).toBeInstanceOf(Date);
    expect(result.indexingError).toBeNull();
  });

  it('does not re-extract empty already-processed DOCX files and preserves failure safety', async () => {
    const readFileSpy = jest.spyOn(fs, 'readFile');
    const processedEmptyDoc = {
      _id: emptyDocId,
      title: 'Blank Scan',
      originalFileName: 'blank_scan.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      fileSize: 512,
      storageKey: 'missing_blank.docx',
      knowledgeBase: { _id: kbId, organization: 'org_acme', department: 'Legal' },
      uploadedBy: ownerId,
      visibility: 'private',
      processingStatus: 'processed',
      extractedText: '',
      indexingStatus: 'pending',
      save: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(Document, 'findById').mockReturnValue({
      populate: jest.fn().mockResolvedValue(processedEmptyDoc),
    });

    jest.spyOn(aiClient, 'post').mockRejectedValue(
      new Error(`Upstream key leaked ${process.env.SERVICE_API_KEY} while indexing`)
    );

    await expect(
      documentProcessingService.indexExistingDocument(emptyDocId.toString())
    ).rejects.toThrow();

    expect(readFileSpy).not.toHaveBeenCalled();
    expect(processedEmptyDoc.processingStatus).toBe('processed');
    expect(processedEmptyDoc.indexingStatus).toBe('failed');
    expect(processedEmptyDoc.indexingError).toContain('[REDACTED_SECRET]');
    expect(processedEmptyDoc.indexingError).not.toContain(process.env.SERVICE_API_KEY);
  });

  it('handles batch indexing partial failures and supports retrying failed documents safely', async () => {
    const docOkId = new mongoose.Types.ObjectId();
    const docFailId = new mongoose.Types.ObjectId();

    const docOk = {
      _id: docOkId,
      title: 'Doc OK',
      originalFileName: 'ok.txt',
      mimeType: 'text/plain',
      fileSize: 100,
      knowledgeBase: { _id: kbId, organization: 'org_acme', department: 'Engineering' },
      uploadedBy: ownerId,
      visibility: 'public',
      processingStatus: 'processed',
      extractedText: 'Valid extracted document text.',
      indexingStatus: 'pending',
      save: jest.fn().mockResolvedValue(true),
    };

    const docFail = {
      _id: docFailId,
      title: 'Doc Fail',
      originalFileName: 'fail.txt',
      mimeType: 'text/plain',
      fileSize: 120,
      knowledgeBase: { _id: kbId, organization: 'org_acme', department: 'Engineering' },
      uploadedBy: ownerId,
      visibility: 'private',
      processingStatus: 'processed',
      extractedText: 'Document experiencing transient rate limit.',
      indexingStatus: 'pending',
      save: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(Document, 'find').mockReturnValue({
      populate: jest.fn().mockResolvedValue([docOk, docFail]),
    });

    const batchSpy = jest.spyOn(aiClient, 'post').mockResolvedValue({
      data: {
        status: 'partial_success',
        total_documents: 2,
        successful_documents: 1,
        failed_documents: 1,
        results: [
          { document_id: docOkId.toString(), status: 'indexed', chunks_indexed: 2 },
          {
            document_id: docFailId.toString(),
            status: 'failed',
            chunks_indexed: 0,
            error: 'Gemini API rate limit exceeded',
          },
        ],
      },
    });

    const batchSummary = await documentProcessingService.batchIndexDocuments([
      docOkId.toString(),
      docFailId.toString(),
    ]);

    expect(batchSpy).toHaveBeenCalledWith(
      '/documents/batch-index',
      expect.objectContaining({
        documents: expect.arrayContaining([
          expect.objectContaining({ document_id: docOkId.toString(), organization_id: 'org_acme' }),
          expect.objectContaining({ document_id: docFailId.toString(), organization_id: 'org_acme' }),
        ]),
      })
    );
    expect(batchSummary.indexed).toBe(1);
    expect(batchSummary.failed).toBe(1);
    expect(docOk.indexingStatus).toBe('indexed');
    expect(docFail.indexingStatus).toBe('failed');
    expect(docFail.indexingError).toContain('rate limit');

    // Retry failed documents idempotently
    jest.spyOn(Document, 'find').mockImplementationOnce(() => ({
      select: jest.fn().mockResolvedValue([{ _id: docFailId }]),
    })).mockImplementationOnce(() => ({
      populate: jest.fn().mockResolvedValue([docFail]),
    }));

    batchSpy.mockResolvedValueOnce({
      data: {
        status: 'success',
        total_documents: 1,
        successful_documents: 1,
        failed_documents: 0,
        results: [{ document_id: docFailId.toString(), status: 'indexed', chunks_indexed: 2 }],
      },
    });

    const retrySummary = await documentProcessingService.retryFailedDocuments(kbId.toString());
    expect(retrySummary.indexed).toBe(1);
    expect(retrySummary.failed).toBe(0);
    expect(docFail.indexingStatus).toBe('indexed');
    expect(docFail.indexingError).toBeNull();
  });

  it('triggers AI vector deletion when DELETE /api/documents/:id is called', async () => {
    const deleteSpy = jest.spyOn(aiClient, 'delete').mockResolvedValue({
      data: { status: 'success', deleted_chunks: 4 },
    });

    jest.spyOn(User, 'findById').mockReturnValue({
      select: jest.fn().mockResolvedValue(authUser),
    });

    const mockKb = {
      _id: kbId,
      owner: ownerId,
      organization: 'org_acme',
      documentCount: 1,
      totalSize: 200,
      save: jest.fn().mockResolvedValue(true),
    };
    const mockDoc = {
      _id: pdfDocId,
      knowledgeBase: kbId,
      uploadedBy: ownerId,
      fileSize: 200,
      storageKey: null,
      url: null,
      deleteOne: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(KnowledgeBase, 'findById').mockResolvedValue(mockKb);
    jest.spyOn(Document, 'findById').mockResolvedValue(mockDoc);

    const res = await request(app)
      .delete(`/api/documents/${pdfDocId.toString()}`)
      .set('Authorization', `Bearer ${signJwt(ownerId)}`);

    expect(res.statusCode).toBe(200);
    expect(deleteSpy).toHaveBeenCalledWith(`/documents/${pdfDocId.toString()}`);
    expect(mockDoc.deleteOne).toHaveBeenCalled();
  });
});
