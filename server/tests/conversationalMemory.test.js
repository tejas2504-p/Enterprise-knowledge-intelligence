import { jest, describe, it, expect, beforeAll, afterEach } from '@jest/globals';
import mongoose from 'mongoose';
import request from 'supertest';
import express from 'express';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';

import User from '../src/models/User.js';
import KnowledgeBase from '../src/models/KnowledgeBase.js';
import Document from '../src/models/Document.js';
import Conversation from '../src/models/Conversation.js';
import Message from '../src/models/Message.js';
import routes from '../src/routes/index.js';
import { notFound, errorHandler } from '../src/middleware/errorMiddleware.js';
import { ragClient } from '../src/services/aiServiceClient.js';

const buildTestApp = () => {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api', routes);
  app.use(notFound);
  app.use(errorHandler);
  return app;
};

describe('Conversational Memory CRUD, Sliding Window, Summary & Isolation APIs', () => {
  const app = buildTestApp();
  const JWT_SECRET = process.env.JWT_SECRET || 'your_jwt_secret_key_here';

  const aliceId = new mongoose.Types.ObjectId();
  const bobId = new mongoose.Types.ObjectId();
  const orgBetaUserId = new mongoose.Types.ObjectId();
  const kbHrId = new mongoose.Types.ObjectId();
  const kbOtherId = new mongoose.Types.ObjectId();
  const convId = new mongoose.Types.ObjectId();
  const docLeaveId = new mongoose.Types.ObjectId();

  const aliceUser = {
    _id: aliceId,
    name: 'Alice HR',
    email: 'alice@acme.com',
    role: 'user',
    department: 'HR',
    organization: 'org_acme',
    isActive: true,
  };

  const bobUser = {
    _id: bobId,
    name: 'Bob Other',
    email: 'bob@acme.com',
    role: 'user',
    department: 'HR',
    organization: 'org_acme',
    isActive: true,
  };

  const orgBetaUser = {
    _id: orgBetaUserId,
    name: 'Eve Beta',
    email: 'eve@beta.com',
    role: 'user',
    department: 'HR',
    organization: 'org_beta',
    isActive: true,
  };

  const signJwt = (userId) => jwt.sign({ userId }, JWT_SECRET);

  const mockAuth = (userObj) => {
    jest.spyOn(User, 'findById').mockReturnValue({
      select: jest.fn().mockResolvedValue(userObj),
    });
  };

  beforeAll(() => {
    process.env.SERVICE_API_KEY = process.env.SERVICE_API_KEY || 'conv_test_service_secret';
  });

  afterEach(() => {
    delete process.env.CONVERSATION_HISTORY_WINDOW;
    jest.restoreAllMocks();
  });

  it('POST /api/conversations creates a user- and KB-bound conversation and blocks unauthorized KB', async () => {
    mockAuth(aliceUser);
    jest.spyOn(KnowledgeBase, 'findById').mockResolvedValue({
      _id: kbHrId,
      name: 'HR Leave Policies',
      owner: aliceId,
      organization: 'org_acme',
      department: 'HR',
      visibility: 'department',
      status: 'active',
    });

    const createdDoc = {
      _id: convId,
      user: aliceId,
      organization: 'org_acme',
      knowledgeBase: kbHrId,
      knowledgeBaseName: 'HR Leave Policies',
      title: 'Leave Policy Questions',
      contextSummary: '',
      summarizedMessageCount: 0,
      messages: [],
      lastMessageAt: new Date('2026-12-25T10:00:00Z'),
      createdAt: new Date('2026-12-25T10:00:00Z'),
    };
    const createSpy = jest.spyOn(Conversation, 'create').mockResolvedValue(createdDoc);

    const res = await request(app)
      .post('/api/conversations')
      .set('Authorization', `Bearer ${signJwt(aliceId)}`)
      .send({ knowledgeBaseId: kbHrId.toString(), title: 'Leave Policy Questions' });

    expect(res.statusCode).toBe(201);
    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        user: aliceId,
        organization: 'org_acme',
        knowledgeBase: kbHrId,
        title: 'Leave Policy Questions',
      })
    );
    expect(res.body.data.title).toBe('Leave Policy Questions');
    expect(res.body.data.knowledgeBaseName).toBe('HR Leave Policies');

    // Cross-organization user cannot create a conversation bound to org_acme KB
    mockAuth(orgBetaUser);
    const forbiddenRes = await request(app)
      .post('/api/conversations')
      .set('Authorization', `Bearer ${signJwt(orgBetaUserId)}`)
      .send({ knowledgeBaseId: kbHrId.toString() });

    expect(forbiddenRes.statusCode).toBe(403);
  });

  it('POST /api/conversations/:id/messages handles multi-turn follow-ups, sliding window summary & citation persistence', async () => {
    process.env.CONVERSATION_HISTORY_WINDOW = '4';
    mockAuth(aliceUser);

    jest.spyOn(KnowledgeBase, 'findById').mockResolvedValue({
      _id: kbHrId,
      name: 'HR Policies',
      owner: aliceId,
      organization: 'org_acme',
      visibility: 'organization',
      status: 'active',
    });

    jest.spyOn(Document, 'find').mockResolvedValue([
      {
        _id: docLeaveId,
        title: 'Remote Work & Leave Policy',
        originalFileName: 'leave_policy_2026.pdf',
        fileType: 'pdf',
        uploadedBy: aliceId,
        visibility: 'public',
        indexingStatus: 'indexed',
      },
    ]);

    // 4 existing turns (= window size 4). Adding Question 3 expands total to 6,
    // which summarizes the oldest pair on save AND sends bounded recent window + prior turns on subsequent turns.
    const conversation = {
      _id: convId,
      user: aliceId,
      organization: 'org_acme',
      knowledgeBase: kbHrId,
      knowledgeBaseName: 'HR Policies',
      title: 'New Conversation',
      contextSummary: '',
      summarizedMessageCount: 0,
      messages: [
        { role: 'user', content: "What is our company's leave policy?" },
        { role: 'assistant', content: 'Annual, casual, sick, and remote work leave are covered.' },
        { role: 'user', content: 'How many casual leaves are allowed?' },
        { role: 'assistant', content: 'Employees receive 12 casual leaves per year.' },
        { role: 'user', content: 'Are unused casual leaves carried forward?' },
        { role: 'assistant', content: 'Casual leaves expire at year-end and do not carry over.' },
      ],
      save: jest.fn().mockResolvedValue(true),
    };
    jest.spyOn(Conversation, 'findById').mockResolvedValue(conversation);
    const msgCreateSpy = jest.spyOn(Message, 'create').mockResolvedValue([]);

    const aiPostSpy = jest.spyOn(ragClient, 'post').mockResolvedValue({
      data: {
        answer: 'Remote employees follow the same 12-day casual leave entitlement [Evidence 1].',
        citations: [
          {
            document_id: docLeaveId.toString(),
            filename: 'leave_policy_2026.pdf',
            chunk_id: 'c_leave_02',
            page_number: 4,
            excerpt: 'Remote employees remain eligible for 12 casual leaves annually.',
            score: 0.91,
            dense_score: 0.89,
            sparse_score: 5.2,
            rerank_score: 0.96,
            retrieval_sources: ['dense', 'sparse'],
          },
        ],
        metadata: {
          knowledge_base_id: kbHrId.toString(),
          chunks_retrieved: 3,
          chunks_used: 1,
          model: 'gemini-2.5-flash',
          similarity_threshold: 0.65,
          insufficient_evidence: false,
          query_understanding: {
            intent: 'follow_up',
            was_rewritten: true,
            rewrite_strategy: 'contextualized',
            original_question: 'What about employees working remotely?',
            primary_retrieval_query: 'What is the casual leave policy for employees working remotely?',
          },
        },
        conversationId: convId.toString(),
      },
    });

    const res = await request(app)
      .post(`/api/conversations/${convId.toString()}/messages`)
      .set('Authorization', `Bearer ${signJwt(aliceId)}`)
      .send({ question: 'What about employees working remotely?' });

    expect(res.statusCode).toBe(201);
    // Sliding window of 4 sent (recent 4 turns), older turns compacted into conversation_summary!
    const upstreamPayload = aiPostSpy.mock.calls[0][1];
    expect(upstreamPayload.knowledgeBaseId).toBe(kbHrId.toString());
    expect(upstreamPayload.conversation_history).toHaveLength(4);
    expect(upstreamPayload.conversation_summary).toContain("company's leave policy");

    // Citations & metadata preserved on response and synced into Conversation & Message models
    expect(res.body.data.citations).toHaveLength(1);
    expect(res.body.data.citations[0].document_id).toBe(docLeaveId.toString());
    expect(res.body.data.citations[0].rerank_score).toBe(0.96);
    expect(res.body.data.metadata.conversation_memory.history_window_size).toBe(4);
    expect(res.body.data.metadata.conversation_memory.used_conversation_summary).toBe(true);
    expect(conversation.messages).toHaveLength(8);
    expect(conversation.summarizedMessageCount).toBe(4);
    expect(conversation.contextSummary).toContain("company's leave policy");
    expect(conversation.save).toHaveBeenCalled();
    expect(msgCreateSpy).toHaveBeenCalledTimes(1);

    // Mismatched KB in /messages must be blocked cleanly without hitting Python AI service
    const wrongKbRes = await request(app)
      .post(`/api/conversations/${convId.toString()}/messages`)
      .set('Authorization', `Bearer ${signJwt(aliceId)}`)
      .send({
        question: 'Can I query a different KB inside this thread?',
        knowledgeBaseId: kbOtherId.toString(),
      });
    expect(wrongKbRes.statusCode).toBe(400);
  });

  it('PATCH /api/conversations/:id renames conversation and enforces user + org isolation', async () => {
    const aliceConv = {
      _id: convId,
      user: aliceId,
      organization: 'org_acme',
      knowledgeBase: kbHrId,
      knowledgeBaseName: 'HR Policies',
      title: 'Old Title',
      contextSummary: '',
      summarizedMessageCount: 0,
      lastMessageAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
      save: jest.fn().mockResolvedValue(true),
    };
    jest.spyOn(Conversation, 'findById').mockResolvedValue(aliceConv);

    // Bob (another user in same org) gets 403
    mockAuth(bobUser);
    const bobPatch = await request(app)
      .patch(`/api/conversations/${convId.toString()}`)
      .set('Authorization', `Bearer ${signJwt(bobId)}`)
      .send({ title: 'Stolen Title' });
    expect(bobPatch.statusCode).toBe(403);

    // Alice renames cleanly
    mockAuth(aliceUser);
    const alicePatch = await request(app)
      .patch(`/api/conversations/${convId.toString()}`)
      .set('Authorization', `Bearer ${signJwt(aliceId)}`)
      .send({ title: 'Casual & Remote Leave Guidance' });

    expect(alicePatch.statusCode).toBe(200);
    expect(alicePatch.body.data.title).toBe('Casual & Remote Leave Guidance');
    expect(aliceConv.save).toHaveBeenCalled();

    // Empty title rejected with 400
    const badPatch = await request(app)
      .patch(`/api/conversations/${convId.toString()}`)
      .set('Authorization', `Bearer ${signJwt(aliceId)}`)
      .send({ title: '   ' });
    expect(badPatch.statusCode).toBe(400);
  });

  it('DELETE /api/conversations/:id removes Conversation and Message records and enforces privacy', async () => {
    const aliceConv = {
      _id: convId,
      user: aliceId,
      organization: 'org_acme',
      knowledgeBase: kbHrId,
      deleteOne: jest.fn().mockResolvedValue(true),
    };
    jest.spyOn(Conversation, 'findById').mockResolvedValue(aliceConv);
    const deleteMsgsSpy = jest.spyOn(Message, 'deleteMany').mockResolvedValue({ deletedCount: 4 });

    // Cross-org user blocked cleanly
    mockAuth(orgBetaUser);
    const crossOrgDel = await request(app)
      .delete(`/api/conversations/${convId.toString()}`)
      .set('Authorization', `Bearer ${signJwt(orgBetaUserId)}`);
    expect(crossOrgDel.statusCode).toBe(403);
    expect(deleteMsgsSpy).not.toHaveBeenCalled();

    // Owner deletes both Conversation and linked Message records
    mockAuth(aliceUser);
    const ownerDel = await request(app)
      .delete(`/api/conversations/${convId.toString()}`)
      .set('Authorization', `Bearer ${signJwt(aliceId)}`);
    expect(ownerDel.statusCode).toBe(200);
    expect(deleteMsgsSpy).toHaveBeenCalledWith({ conversation: convId });
    expect(aliceConv.deleteOne).toHaveBeenCalled();
  });
});
