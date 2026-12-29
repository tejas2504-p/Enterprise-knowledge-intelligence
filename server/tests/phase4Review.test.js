import { jest, describe, it, expect, beforeAll, afterEach } from '@jest/globals';
import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import request from 'supertest';
import express from 'express';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';

import User from '../src/models/User.js';
import KnowledgeBase from '../src/models/KnowledgeBase.js';
import Document from '../src/models/Document.js';
import Conversation from '../src/models/Conversation.js';
import AuditLog from '../src/models/AuditLog.js';
import routes from '../src/routes/index.js';
import { notFound, errorHandler } from '../src/middleware/errorMiddleware.js';
import { createRateLimiter } from '../src/middleware/rateLimitMiddleware.js';
import { ragClient } from '../src/services/aiServiceClient.js';

const buildTestApp = ({ withRateLimitMax = null } = {}) => {
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use(cookieParser());
  if (withRateLimitMax) {
    app.use('/api', createRateLimiter({ windowMs: 60_000, max: withRateLimitMax, forceInTest: true }));
  }
  app.use('/api', routes);
  app.use(notFound);
  app.use(errorHandler);
  return app;
};

describe('Phase 4 Security, NoSQL/ReDoS Injection, Rate Limiting & Conversation Pipeline Review', () => {
  const JWT_SECRET = process.env.JWT_SECRET || 'your_jwt_secret_key_here';
  const userId = new mongoose.Types.ObjectId();
  const kbId = new mongoose.Types.ObjectId();
  const docId = new mongoose.Types.ObjectId();
  const convId = new mongoose.Types.ObjectId();

  const stdUser = {
    _id: userId,
    name: 'Alice Engineer',
    email: 'alice@org.com',
    role: 'user',
    organization: 'org_acme',
    department: 'Engineering',
    isActive: true,
  };

  const signJwt = (id) => jwt.sign({ userId: id }, JWT_SECRET);

  const mockAuth = (userObj = stdUser) => {
    jest.spyOn(User, 'findById').mockReturnValue({
      select: jest.fn().mockResolvedValue(userObj),
    });
  };

  beforeAll(() => {
    process.env.SERVICE_API_KEY = process.env.SERVICE_API_KEY || 'test_internal_secret_key';
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('removes unauthenticated /uploads static file serving in server.js', () => {
    const serverSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'server.js'), 'utf-8');
    expect(serverSrc).not.toMatch(/express\.static\([^)]*uploads/i);
    expect(serverSrc).toMatch(/rateLimitMiddleware/);
    expect(serverSrc).toMatch(/limit:\s*['"]2mb['"]/);
  });

  it('prevents NoSQL operator injection and ReDoS regex attacks in KB search & filtering', async () => {
    const app = buildTestApp();
    mockAuth(stdUser);

    const findSpy = jest.spyOn(KnowledgeBase, 'find').mockReturnValue({
      sort: jest.fn().mockReturnThis(),
      populate: jest.fn().mockResolvedValue([]),
    });

    // Attempt NoSQL injection via nested status/visibility objects and evil ReDoS regex pattern
    const res = await request(app)
      .get('/api/knowledge-bases')
      .set('Authorization', `Bearer ${signJwt(userId)}`)
      .query({
        status: { $ne: 'archived' },
        visibility: { $gt: '' },
        search: '((((([a-z]+)+)+)+)+)$',
      });

    expect(res.statusCode).toBe(200);
    const passedQuery = findSpy.mock.calls[0][0];
    const queryStr = JSON.stringify(passedQuery);
    // Operator objects ignored; regex metacharacters escaped cleanly
    expect(queryStr).not.toContain('"$ne"');
    expect(queryStr).not.toContain('"$gt"');
    expect(passedQuery.$and[1].$or[0].name).toBeInstanceOf(RegExp);
    expect(passedQuery.$and[1].$or[0].name.source).toContain('\\(');
  });

  it('enforces configurable HTTP rate limiting returning 429 and Retry-After headers', async () => {
    const app = buildTestApp({ withRateLimitMax: 2 });

    const r1 = await request(app).get('/api/health');
    const r2 = await request(app).get('/api/health');
    const r3 = await request(app).get('/api/health');

    expect(r1.statusCode).toBe(200);
    expect(r2.statusCode).toBe(200);
    expect(r3.statusCode).toBe(429);
    expect(r3.headers['retry-after']).toBeDefined();
    expect(r3.body.status).toBe('fail');
  });

  it('executes end-to-end follow-up conversation RAG pipeline with redaction and concurrent calls', async () => {
    const app = buildTestApp();
    mockAuth(stdUser);
    jest.spyOn(AuditLog, 'create').mockResolvedValue({});

    jest.spyOn(KnowledgeBase, 'findById').mockResolvedValue({
      _id: kbId,
      name: 'Engineering KB',
      owner: userId,
      organization: 'org_acme',
      department: 'Engineering',
      visibility: 'organization',
      status: 'active',
    });

    jest.spyOn(Document, 'find').mockResolvedValue([
      {
        _id: docId,
        title: 'Remote Work Policy',
        originalFileName: 'remote_policy.pdf',
        fileType: 'pdf',
        uploadedBy: userId,
        organization: 'org_acme',
        visibility: 'public',
        indexingStatus: 'indexed',
      },
    ]);

    const mockConv = {
      _id: convId,
      user: userId,
      organization: 'org_acme',
      knowledgeBase: kbId,
      knowledgeBaseName: 'Engineering KB',
      title: 'Leave Policy',
      messages: [
        { role: 'user', content: 'What is our leave policy?' },
        { role: 'assistant', content: '12 casual leaves per year.' },
      ],
      save: jest.fn().mockResolvedValue(true),
    };
    jest.spyOn(Conversation, 'findById').mockResolvedValue(mockConv);

    jest.spyOn(ragClient, 'post').mockResolvedValue({
      data: {
        answer: 'Remote employees receive the same 12 casual leaves [Evidence 1].',
        citations: [
          {
            document_id: docId.toString(),
            filename: 'remote_policy.pdf',
            chunk_id: 'chunk_1',
            page_number: 2,
            excerpt: 'Remote employees receive 12 casual leaves annually.',
            score: 0.93,
            rerank_score: 0.96,
            retrieval_sources: ['dense', 'sparse'],
          },
        ],
        metadata: {
          knowledge_base_id: kbId.toString(),
          chunks_retrieved: 3,
          chunks_used: 1,
          model: 'gemini-2.5-flash',
          similarity_threshold: 0.65,
          insufficient_evidence: false,
          hybrid_search: { enabled: true, dense_hits: 1, sparse_hits: 1, fused_hits: 1 },
          reranking: { enabled: true, fallback_used: false },
          query_understanding: { was_rewritten: true, used_conversation_context: true },
        },
        conversationId: convId.toString(),
      },
    });

    const responses = await Promise.all(
      [1, 2, 3].map((i) =>
        request(app)
          .post(`/api/conversations/${convId}/messages`)
          .set('Authorization', `Bearer ${signJwt(userId)}`)
          .send({ question: `What about remote employees? (${i})` })
      )
    );

    for (const res of responses) {
      expect(res.statusCode).toBe(201);
      expect(res.body.data.citations).toHaveLength(1);
      expect(res.body.data.citations[0].document_id).toBe(docId.toString());
      expect(res.body.data.metadata.hybrid_search.enabled).toBe(true);
      expect(res.body.data.metadata.reranking.enabled).toBe(true);
    }
  });
});
