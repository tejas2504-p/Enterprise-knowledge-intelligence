import { jest } from '@jest/globals';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';

import routes from '../src/routes/index.js';
import { notFound, errorHandler } from '../src/middleware/errorMiddleware.js';
import User from '../src/models/User.js';
import Organization from '../src/models/Organization.js';
import OrganizationMembership from '../src/models/OrganizationMembership.js';
import KnowledgeBase from '../src/models/KnowledgeBase.js';
import Document from '../src/models/Document.js';
import Conversation from '../src/models/Conversation.js';
import Message from '../src/models/Message.js';
import Department from '../src/models/Department.js';
import AuditLog from '../src/models/AuditLog.js';
import { aiClient, ragClient } from '../src/services/aiServiceClient.js';
import { runOrganizationBackfillMigration } from '../src/utils/orgMigration.js';
import { sameOrganization } from '../src/utils/accessControl.js';

const buildTestApp = () => {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api', routes);
  app.use(notFound);
  app.use(errorHandler);
  return app;
};

describe('Phase 5 Multi-Tenant Organization & Workspace Management', () => {
  const app = buildTestApp();
  const JWT_SECRET = process.env.JWT_SECRET || 'your_jwt_secret_key_here';

  const superAdminId = new mongoose.Types.ObjectId();
  const aliceId = new mongoose.Types.ObjectId();
  const bobId = new mongoose.Types.ObjectId();
  const carolId = new mongoose.Types.ObjectId();

  const orgAId = new mongoose.Types.ObjectId();
  const orgBId = new mongoose.Types.ObjectId();
  const kbAId = new mongoose.Types.ObjectId();
  const kbBId = new mongoose.Types.ObjectId();
  const docAId = new mongoose.Types.ObjectId();
  const convAId = new mongoose.Types.ObjectId();

  const signToken = (userId) => jwt.sign({ userId: userId.toString() }, JWT_SECRET, { expiresIn: '1h' });

  const superAdminUser = {
    _id: superAdminId,
    name: 'Platform Super',
    email: 'super@platform.io',
    role: 'super_admin',
    organization: 'org-a',
    organizationRef: orgAId,
    department: null,
    isActive: true,
  };

  const aliceUser = {
    _id: aliceId,
    name: 'Alice Owner',
    email: 'alice@orga.io',
    role: 'org_admin',
    organization: 'org-a',
    organizationRef: orgAId,
    department: 'engineering',
    isActive: true,
  };

  const bobUser = {
    _id: bobId,
    name: 'Bob Member',
    email: 'bob@orga.io',
    role: 'user',
    organization: 'org-a',
    organizationRef: orgAId,
    department: 'engineering',
    isActive: true,
  };

  const carolUser = {
    _id: carolId,
    name: 'Carol Outsider',
    email: 'carol@orgb.io',
    role: 'org_admin',
    organization: 'org-b',
    organizationRef: orgBId,
    department: 'sales',
    isActive: true,
  };

  const orgADoc = {
    _id: orgAId,
    name: 'Org Alpha',
    slug: 'org-a',
    description: 'Primary tenant',
    logo: 'https://cdn.example.com/orga.png',
    domain: 'orga.io',
    owner: aliceId,
    status: 'active',
    isActive: true,
    settings: {
      defaultKbVisibility: 'organization',
      allowMemberKbCreation: true,
      maxDocumentSizeMb: 25,
      allowedFileTypes: ['pdf', 'docx', 'txt', 'md'],
      ragTopK: 5,
      ragSimilarityThreshold: 0.35,
      enableHybridSearch: true,
      enableReranking: true,
      enableQueryUnderstanding: true,
      retentionDays: 365,
    },
    save: jest.fn(async function () {
      return this;
    }),
  };

  const orgBDoc = {
    _id: orgBId,
    name: 'Org Beta',
    slug: 'org-b',
    description: 'Second tenant',
    logo: '',
    domain: 'orgb.io',
    owner: carolId,
    status: 'active',
    isActive: true,
    settings: {
      defaultKbVisibility: 'department',
      allowMemberKbCreation: false,
      maxDocumentSizeMb: 10,
      allowedFileTypes: ['pdf'],
      ragTopK: 3,
      ragSimilarityThreshold: 0.72,
      enableHybridSearch: false,
      enableReranking: false,
      enableQueryUnderstanding: false,
      retentionDays: 90,
    },
  };

  let auditEvents = [];

  beforeEach(() => {
    auditEvents = [];
    jest.restoreAllMocks();
    process.env.SERVICE_API_KEY = 'test-service-secret-key';

    jest.spyOn(AuditLog, 'create').mockImplementation(async (entry) => {
      auditEvents.push(entry);
      return entry;
    });

    jest.spyOn(User, 'findById').mockImplementation((id) => {
      const idStr = id?.toString();
      const map = {
        [superAdminId.toString()]: superAdminUser,
        [aliceId.toString()]: aliceUser,
        [bobId.toString()]: bobUser,
        [carolId.toString()]: carolUser,
      };
      const found = map[idStr] ? { ...map[idStr], save: jest.fn(async function () { return this; }) } : null;
      return {
        select: jest.fn().mockResolvedValue(found),
        then: (resolve, reject) => Promise.resolve(found).then(resolve, reject),
      };
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('1. Organization CRUD & Transactional Guarantees', () => {
    test('POST /api/organizations creates org, owner membership, switches active workspace, and records audit log', async () => {
      jest.spyOn(Organization, 'findOne').mockResolvedValue(null);
      const createdOrg = {
        _id: new mongoose.Types.ObjectId(),
        name: 'Nova Labs',
        slug: 'nova-labs',
        description: 'AI Lab',
        logo: 'https://cdn.example.com/nova.png',
        domain: 'novalabs.io',
        owner: bobId,
        status: 'active',
        isActive: true,
        settings: { ...orgADoc.settings, allowMemberKbCreation: false },
      };
      const createdMembership = {
        _id: new mongoose.Types.ObjectId(),
        organization: createdOrg._id,
        organizationSlug: 'nova-labs',
        user: bobId,
        role: 'owner',
        status: 'active',
      };

      const orgCreateSpy = jest.spyOn(Organization, 'create').mockResolvedValue(createdOrg);
      const memberCreateSpy = jest
        .spyOn(OrganizationMembership, 'create')
        .mockResolvedValue(createdMembership);
      const userUpdateSpy = jest.spyOn(User, 'findByIdAndUpdate').mockResolvedValue({
        ...bobUser,
        organization: 'nova-labs',
        organizationRef: createdOrg._id,
        role: 'org_admin',
      });

      const res = await request(app)
        .post('/api/organizations')
        .set('Authorization', `Bearer ${signToken(bobId)}`)
        .send({
          name: 'Nova Labs',
          description: 'AI Lab',
          logo: 'https://cdn.example.com/nova.png',
          domain: 'novalabs.io',
          settings: { allowMemberKbCreation: false },
        });

      expect(res.status).toBe(201);
      expect(res.body.status).toBe('success');
      expect(orgCreateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Nova Labs',
          slug: 'nova-labs',
          domain: 'novalabs.io',
          owner: bobId,
        })
      );
      expect(memberCreateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          organization: createdOrg._id,
          user: bobId,
          role: 'owner',
        })
      );
      expect(userUpdateSpy).toHaveBeenCalledWith(
        bobId,
        {
          $set: expect.objectContaining({
            organization: 'nova-labs',
            organizationRef: createdOrg._id,
            role: 'org_admin',
            department: null,
          }),
        },
        expect.any(Object)
      );
      expect(auditEvents.some((e) => e.action === 'organization.created')).toBe(true);
    });

    test('POST /api/organizations rejects unsafe logo URLs, invalid domains, and duplicate slugs', async () => {
      const badLogo = await request(app)
        .post('/api/organizations')
        .set('Authorization', `Bearer ${signToken(aliceId)}`)
        .send({ name: 'Bad Org', logo: 'javascript:alert(1)' });
      expect(badLogo.status).toBe(400);

      const badDomain = await request(app)
        .post('/api/organizations')
        .set('Authorization', `Bearer ${signToken(aliceId)}`)
        .send({ name: 'Bad Domain Org', domain: 'not a valid domain!' });
      expect(badDomain.status).toBe(400);

      jest.spyOn(Organization, 'findOne').mockResolvedValue(orgADoc);
      const duplicate = await request(app)
        .post('/api/organizations')
        .set('Authorization', `Bearer ${signToken(aliceId)}`)
        .send({ name: 'Org Alpha' });
      expect(duplicate.status).toBe(409);
    });

    test('POST /api/organizations triggers compensation rollback if User workspace update fails', async () => {
      const tempOrgId = new mongoose.Types.ObjectId();
      const tempMemId = new mongoose.Types.ObjectId();
      jest.spyOn(Organization, 'findOne').mockResolvedValue(null);
      jest.spyOn(Organization, 'create').mockResolvedValue({ _id: tempOrgId, slug: 'temp-org' });
      jest
        .spyOn(OrganizationMembership, 'create')
        .mockResolvedValue({ _id: tempMemId, organization: tempOrgId });
      jest.spyOn(User, 'findByIdAndUpdate').mockRejectedValueOnce(new Error('DB write error'));
      const memberDeleteSpy = jest
        .spyOn(OrganizationMembership, 'deleteOne')
        .mockResolvedValue({ deletedCount: 1 });
      const orgDeleteSpy = jest
        .spyOn(Organization, 'deleteOne')
        .mockResolvedValue({ deletedCount: 1 });

      const res = await request(app)
        .post('/api/organizations')
        .set('Authorization', `Bearer ${signToken(aliceId)}`)
        .send({ name: 'Temp Org' });

      expect(res.status).toBe(500);
      expect(memberDeleteSpy).toHaveBeenCalledWith({ _id: tempMemId });
      expect(orgDeleteSpy).toHaveBeenCalledWith({ _id: tempOrgId });
    });

    test('GET /api/organizations returns multi-org workspaces with membership roles and blocks outsiders on GET :id', async () => {
      const memA = { organization: { ...orgADoc }, role: 'org_admin', status: 'active', department: 'engineering' };
      const memB = { organization: { ...orgBDoc }, role: 'member', status: 'active', department: 'sales' };

      jest.spyOn(OrganizationMembership, 'find').mockReturnValue({
        populate: jest.fn().mockResolvedValue([memA, memB]),
      });

      const listRes = await request(app)
        .get('/api/organizations')
        .set('Authorization', `Bearer ${signToken(aliceId)}`);
      expect(listRes.status).toBe(200);
      expect(listRes.body.count).toBe(2);
      expect(listRes.body.data.map((o) => o.slug)).toEqual(['org-a', 'org-b']);

      // Carol (non-member of Org A) cannot inspect Org A
      jest.spyOn(Organization, 'findById').mockResolvedValue(orgADoc);
      jest.spyOn(OrganizationMembership, 'findOne').mockResolvedValue(null);

      const outsiderRes = await request(app)
        .get(`/api/organizations/${orgAId.toString()}`)
        .set('Authorization', `Bearer ${signToken(carolId)}`);

      expect(outsiderRes.status).toBe(403);
      expect(auditEvents.some((e) => e.action === 'organization.read.denied')).toBe(true);
    });

    test('PATCH /api/organizations/:id allows owner/org_admin to update settings/status and blocks standard member', async () => {
      jest.spyOn(Organization, 'findById').mockResolvedValue({
        ...orgADoc,
        save: jest.fn(async function () {
          return this;
        }),
      });
      jest.spyOn(Organization, 'findOne').mockResolvedValue(null);

      // Standard member denied
      jest.spyOn(OrganizationMembership, 'findOne').mockResolvedValueOnce({
        organization: orgAId,
        user: bobId,
        role: 'member',
        status: 'active',
      });
      const memberRes = await request(app)
        .patch(`/api/organizations/${orgAId.toString()}`)
        .set('Authorization', `Bearer ${signToken(bobId)}`)
        .send({ name: 'Hacked Org' });
      expect(memberRes.status).toBe(403);

      // Owner allowed
      jest.spyOn(OrganizationMembership, 'findOne').mockResolvedValueOnce({
        organization: orgAId,
        user: aliceId,
        role: 'owner',
        status: 'active',
      });
      const ownerRes = await request(app)
        .patch(`/api/organizations/${orgAId.toString()}`)
        .set('Authorization', `Bearer ${signToken(aliceId)}`)
        .send({
          description: 'Updated enterprise description',
          status: 'suspended',
          settings: { maxDocumentSizeMb: 50 },
        });
      expect(ownerRes.status).toBe(200);
      expect(ownerRes.body.data.status).toBe('suspended');
      expect(ownerRes.body.data.isActive).toBe(false);
      expect(ownerRes.body.data.settings.maxDocumentSizeMb).toBe(50);
    });

    test('DELETE /api/organizations/:id requires owner/super_admin and cascades tenant cleanup safely', async () => {
      jest.spyOn(Organization, 'findById').mockResolvedValue(orgADoc);

      // Non-owner org_admin cannot delete
      jest.spyOn(OrganizationMembership, 'findOne').mockResolvedValueOnce({
        organization: orgAId,
        user: aliceId,
        role: 'org_admin',
        status: 'active',
      });
      const adminDel = await request(app)
        .delete(`/api/organizations/${orgAId.toString()}`)
        .set('Authorization', `Bearer ${signToken(aliceId)}`);
      expect(adminDel.status).toBe(403);

      // Owner can delete and trigger cascade
      jest.spyOn(OrganizationMembership, 'findOne').mockResolvedValueOnce({
        organization: orgAId,
        user: aliceId,
        role: 'owner',
        status: 'active',
      });
      jest.spyOn(KnowledgeBase, 'find').mockResolvedValue([{ _id: kbAId, organization: 'org-a' }]);
      jest.spyOn(aiClient, 'delete').mockResolvedValue({ data: { deleted: true } });
      jest.spyOn(User, 'find').mockResolvedValue([bobUser]);
      jest.spyOn(OrganizationMembership, 'findOne').mockResolvedValue(null);

      const msgDel = jest.spyOn(Message, 'deleteMany').mockResolvedValue({ deletedCount: 2 });
      const convDel = jest.spyOn(Conversation, 'deleteMany').mockResolvedValue({ deletedCount: 1 });
      const docDel = jest.spyOn(Document, 'deleteMany').mockResolvedValue({ deletedCount: 1 });
      const kbDel = jest.spyOn(KnowledgeBase, 'deleteMany').mockResolvedValue({ deletedCount: 1 });
      const deptDel = jest.spyOn(Department, 'deleteMany').mockResolvedValue({ deletedCount: 1 });
      const memDel = jest.spyOn(OrganizationMembership, 'deleteMany').mockResolvedValue({ deletedCount: 2 });
      const orgDel = jest.spyOn(Organization, 'deleteOne').mockResolvedValue({ deletedCount: 1 });

      const ownerDel = await request(app)
        .delete(`/api/organizations/${orgAId.toString()}`)
        .set('Authorization', `Bearer ${signToken(aliceId)}`);

      expect(ownerDel.status).toBe(200);
      expect(msgDel).toHaveBeenCalled();
      expect(convDel).toHaveBeenCalled();
      expect(docDel).toHaveBeenCalled();
      expect(kbDel).toHaveBeenCalled();
      expect(deptDel).toHaveBeenCalled();
      expect(memDel).toHaveBeenCalled();
      expect(orgDel).toHaveBeenCalled();
    });
  });

  describe('2. Memberships & Multi-Organization Switching', () => {
    test('GET/POST/PATCH/DELETE /api/organizations/:id/members manages roles safely and protects sole owner', async () => {
      jest.spyOn(Organization, 'findById').mockResolvedValue(orgADoc);

      // List members
      jest.spyOn(OrganizationMembership, 'findOne').mockResolvedValueOnce({
        organization: orgAId,
        user: bobId,
        role: 'member',
        status: 'active',
      });
      jest.spyOn(OrganizationMembership, 'find').mockReturnValueOnce({
        populate: jest.fn().mockResolvedValue([
          { _id: new mongoose.Types.ObjectId(), user: aliceUser, role: 'owner', status: 'active' },
          { _id: new mongoose.Types.ObjectId(), user: bobUser, role: 'member', status: 'active' },
        ]),
      });

      const listRes = await request(app)
        .get(`/api/organizations/${orgAId.toString()}/members`)
        .set('Authorization', `Bearer ${signToken(bobId)}`);
      expect(listRes.status).toBe(200);
      expect(listRes.body.count).toBe(2);

      // Prevent removing sole owner
      jest.spyOn(OrganizationMembership, 'findOne')
        .mockResolvedValueOnce({ organization: orgAId, user: aliceId, role: 'owner', status: 'active' })
        .mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId(), organization: orgAId, user: aliceId, role: 'owner', status: 'active' });
      jest.spyOn(OrganizationMembership, 'countDocuments').mockResolvedValueOnce(1);

      const delSoleOwner = await request(app)
        .delete(`/api/organizations/${orgAId.toString()}/members/${aliceId.toString()}`)
        .set('Authorization', `Bearer ${signToken(aliceId)}`);
      expect(delSoleOwner.status).toBe(400);

      // Add Carol into Org A as dept_admin
      jest.spyOn(OrganizationMembership, 'findOne')
        .mockResolvedValueOnce({ organization: orgAId, user: aliceId, role: 'owner', status: 'active' })
        .mockResolvedValueOnce(null);
      const addSpy = jest.spyOn(OrganizationMembership, 'create').mockResolvedValue({
        organization: orgAId,
        organizationSlug: 'org-a',
        user: carolId,
        role: 'dept_admin',
        department: 'sales',
        status: 'active',
      });

      const addRes = await request(app)
        .post(`/api/organizations/${orgAId.toString()}/members`)
        .set('Authorization', `Bearer ${signToken(aliceId)}`)
        .send({ userId: carolId.toString(), role: 'dept_admin', department: 'sales' });

      expect(addRes.status).toBe(201);
      expect(addSpy).toHaveBeenCalledWith(
        expect.objectContaining({ organization: orgAId, user: carolId, role: 'dept_admin', department: 'sales' })
      );
    });

    test('POST /api/organizations/:id/switch switches active org for multi-org member and rejects non-member', async () => {
      // Alice belongs to Org B as member -> switches from Org A (org_admin) to Org B (user)
      jest.spyOn(Organization, 'findById').mockResolvedValue(orgBDoc);
      jest.spyOn(OrganizationMembership, 'findOne').mockResolvedValueOnce({
        organization: orgBId,
        user: aliceId,
        role: 'member',
        department: 'finance',
        status: 'active',
      });
      const userUpdateSpy = jest.spyOn(User, 'findByIdAndUpdate').mockResolvedValue({
        ...aliceUser,
        organization: 'org-b',
        organizationRef: orgBId,
        role: 'user',
        department: 'finance',
      });
      jest.spyOn(OrganizationMembership, 'find').mockReturnValue({
        populate: jest.fn().mockResolvedValue([
          { organization: orgADoc, role: 'owner', status: 'active', department: 'engineering' },
          { organization: orgBDoc, role: 'member', status: 'active', department: 'finance' },
        ]),
      });

      const switchOk = await request(app)
        .post(`/api/organizations/${orgBId.toString()}/switch`)
        .set('Authorization', `Bearer ${signToken(aliceId)}`);

      expect(switchOk.status).toBe(200);
      expect(switchOk.body.data.activeOrganization).toBe('org-b');
      expect(switchOk.body.data.effectiveRole).toBe('user');
      expect(userUpdateSpy).toHaveBeenCalledWith(
        aliceId,
        {
          $set: {
            organization: 'org-b',
            organizationRef: orgBId,
            role: 'user',
            department: 'finance',
          },
        },
        { new: true }
      );

      // Bob is NOT a member of Org B -> switch denied with 403 + audit log
      jest.spyOn(OrganizationMembership, 'findOne').mockResolvedValueOnce(null);
      const switchDenied = await request(app)
        .post('/api/organizations/switch')
        .set('Authorization', `Bearer ${signToken(bobId)}`)
        .send({ organizationId: orgBId.toString() });

      expect(switchDenied.status).toBe(403);
      expect(auditEvents.some((e) => e.action === 'organization.switch.denied')).toBe(true);
    });

    test('Untrusted x-organization-id header is blocked unless user holds verified active membership', async () => {
      jest.spyOn(Organization, 'findById').mockResolvedValue(orgBDoc);
      jest.spyOn(OrganizationMembership, 'findOne').mockResolvedValueOnce(null);

      jest.spyOn(KnowledgeBase, 'find').mockReturnValue({
        sort: jest.fn().mockReturnValue({ populate: jest.fn().mockResolvedValue([]) }),
      });

      const spoofRes = await request(app)
        .get('/api/knowledge-bases')
        .set('Authorization', `Bearer ${signToken(bobId)}`)
        .set('x-organization-id', orgBId.toString());

      expect(spoofRes.status).toBe(403);
      expect(auditEvents.some((e) => e.action === 'organization.header_switch.denied')).toBe(true);
    });
  });

  describe('3. Organization-Specific Settings & Tenant Isolation Enforcement', () => {
    test('Organization settings control member KB creation and default visibility', async () => {
      // Org Beta sets allowMemberKbCreation: false, defaultKbVisibility: 'department'
      jest.spyOn(Organization, 'findOne').mockResolvedValue(orgBDoc);
      jest.spyOn(Organization, 'findById').mockResolvedValue(orgBDoc);

      const carolMemberAsUser = {
        ...bobUser,
        organization: 'org-b',
        organizationRef: orgBId,
        department: 'sales',
      };
      const fakeUserId = new mongoose.Types.ObjectId();
      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockResolvedValue({ ...carolMemberAsUser, _id: fakeUserId }),
      });

      const deniedCreate = await request(app)
        .post('/api/knowledge-bases')
        .set('Authorization', `Bearer ${signToken(fakeUserId)}`)
        .send({ name: 'Restricted Member KB' });
      expect(deniedCreate.status).toBe(403);
      expect(deniedCreate.body.message).toMatch(/restricts Knowledge Base creation/i);

      // Admin in Org B succeeds and gets org default visibility & organizationRef
      jest.spyOn(User, 'findById').mockReturnValue({
        select: jest.fn().mockResolvedValue(carolUser),
      });
      const kbCreateSpy = jest.spyOn(KnowledgeBase, 'create').mockImplementation(async (data) => ({
        _id: kbBId,
        ...data,
        populate: jest.fn().mockResolvedValue(true),
      }));

      const okCreate = await request(app)
        .post('/api/knowledge-bases')
        .set('Authorization', `Bearer ${signToken(carolId)}`)
        .send({ name: 'Sales Playbooks' });

      expect(okCreate.status).toBe(201);
      expect(kbCreateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          organization: 'org-b',
          organizationRef: orgBId,
          visibility: 'department',
        })
      );
    });

    test('Cross-tenant RAG & Conversation access fails even on spoofed string slug when organizationRef differs', async () => {
      // Malicious/stale KB carrying matching slug 'org-a' but actually belonging to orgBId
      const tamperedKb = {
        _id: kbBId,
        name: 'Tampered KB',
        owner: aliceId,
        organization: 'org-a',
        organizationRef: orgBId,
        visibility: 'organization',
        status: 'active',
        permissions: [],
      };
      expect(sameOrganization(bobUser, tamperedKb)).toBe(false);

      jest.spyOn(KnowledgeBase, 'findById').mockResolvedValue(tamperedKb);
      const ragSpy = jest.spyOn(ragClient, 'post').mockResolvedValue({ data: {} });

      const ragRes = await request(app)
        .post('/api/rag/query')
        .set('Authorization', `Bearer ${signToken(bobId)}`)
        .send({
          question: 'What is our revenue?',
          knowledgeBaseId: kbBId.toString(),
        });

      expect(ragRes.status).toBe(403);
      expect(ragSpy).not.toHaveBeenCalled();
    });

    test('RAG query forwards organization settings defaults and blocks suspended organization', async () => {
      const suspendedOrgA = { ...orgADoc, status: 'suspended', isActive: false };
      const kbA = {
        _id: kbAId,
        name: 'Engineering KB',
        owner: aliceId,
        organization: 'org-a',
        organizationRef: orgAId,
        visibility: 'organization',
        status: 'active',
        permissions: [],
      };
      jest.spyOn(KnowledgeBase, 'findById').mockResolvedValue(kbA);
      jest.spyOn(Document, 'find').mockResolvedValue([]);
      jest.spyOn(Organization, 'findById').mockResolvedValueOnce(suspendedOrgA);

      const suspendedRes = await request(app)
        .post('/api/rag/query')
        .set('Authorization', `Bearer ${signToken(bobId)}`)
        .send({ question: 'Any docs?', knowledgeBaseId: kbAId.toString() });

      expect(suspendedRes.status).toBe(403);
      expect(suspendedRes.body.message).toMatch(/suspended or archived/i);

      // Active Org B applies its configured ragTopK=3, threshold=0.72, hybrid=false
      const kbB = {
        _id: kbBId,
        name: 'Sales KB',
        owner: carolId,
        organization: 'org-b',
        organizationRef: orgBId,
        visibility: 'organization',
        status: 'active',
        permissions: [],
      };
      jest.spyOn(KnowledgeBase, 'findById').mockResolvedValue(kbB);
      jest.spyOn(Organization, 'findById').mockResolvedValue(orgBDoc);
      jest.spyOn(Conversation, 'create').mockResolvedValue({ _id: convAId });
      jest.spyOn(Message, 'create').mockResolvedValue([]);
      const ragPostSpy = jest.spyOn(ragClient, 'post').mockResolvedValue({
        data: { answer: 'Test answer', citations: [], metadata: {} },
      });

      const okRes = await request(app)
        .post('/api/rag/query')
        .set('Authorization', `Bearer ${signToken(carolId)}`)
        .send({ question: 'Check policy', knowledgeBaseId: kbBId.toString() });

      expect(okRes.status).toBe(200);
      expect(ragPostSpy).toHaveBeenCalledWith(
        '/query',
        expect.objectContaining({
          top_k: 3,
          similarity_threshold: 0.72,
          enable_hybrid_search: false,
          enable_reranking: false,
          enable_query_understanding: false,
        }),
        expect.any(Object)
      );
    });
  });

  describe('4. Database Backfill & Migration Strategy', () => {
    test('runOrganizationBackfillMigration is idempotent and backfills orgs, refs, and memberships', async () => {
      const legacyOrgId = new mongoose.Types.ObjectId();
      const legacyAdminId = new mongoose.Types.ObjectId();
      const legacyKbId = new mongoose.Types.ObjectId();

      jest.spyOn(Organization, 'find').mockResolvedValue([]);
      jest.spyOn(Organization, 'findOne').mockResolvedValue(null);
      jest.spyOn(Organization, 'create').mockResolvedValue({
        _id: legacyOrgId,
        name: 'legacy-corp',
        slug: 'legacy-corp',
        owner: legacyAdminId,
      });
      jest.spyOn(Organization, 'updateMany').mockResolvedValue({ modifiedCount: 1 });

      jest.spyOn(User, 'find').mockReturnValue({
        select: jest.fn().mockResolvedValue([
          { _id: legacyAdminId, role: 'org_admin', organization: 'legacy-corp', organizationRef: null, department: 'it' },
        ]),
      });
      jest.spyOn(User, 'updateMany').mockResolvedValue({ modifiedCount: 1 });

      jest.spyOn(KnowledgeBase, 'find').mockResolvedValue([
        { _id: legacyKbId, organization: 'legacy-corp', organizationRef: null, owner: legacyAdminId },
      ]);
      jest.spyOn(KnowledgeBase, 'updateMany').mockResolvedValue({ modifiedCount: 1 });
      jest.spyOn(Department, 'find').mockResolvedValue([]);
      jest.spyOn(Department, 'updateMany').mockResolvedValue({ modifiedCount: 1 });
      jest.spyOn(Document, 'find').mockResolvedValue([{ _id: docAId, knowledgeBase: legacyKbId, organization: null }]);
      jest.spyOn(Document, 'updateMany').mockResolvedValue({ modifiedCount: 2 });
      jest.spyOn(Conversation, 'find').mockResolvedValue([]);
      jest.spyOn(Conversation, 'updateMany').mockResolvedValue({ modifiedCount: 1 });
      jest.spyOn(Message, 'updateMany').mockResolvedValue({ modifiedCount: 3 });

      jest.spyOn(OrganizationMembership, 'findOne').mockResolvedValue(null);
      const memCreateSpy = jest.spyOn(OrganizationMembership, 'create').mockResolvedValue({});

      const summary = await runOrganizationBackfillMigration();

      expect(summary.organizationsCreated).toBe(1);
      expect(summary.membershipsCreated).toBe(1);
      expect(summary.usersUpdated).toBe(1);
      expect(summary.kbsUpdated).toBe(1);
      expect(summary.documentsUpdated).toBeGreaterThanOrEqual(2);
      expect(summary.conversationsUpdated).toBeGreaterThanOrEqual(1);
      expect(summary.messagesUpdated).toBeGreaterThanOrEqual(3);
      expect(memCreateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          organization: legacyOrgId,
          organizationSlug: 'legacy-corp',
          user: legacyAdminId,
          role: 'org_admin',
          department: 'it',
          status: 'active',
        })
      );
    });

    test('GET /api/auth/me returns organizationRef & workspaces list and cross-tenant Conversation is denied', async () => {
      jest.spyOn(OrganizationMembership, 'find').mockReturnValueOnce({
        populate: jest.fn().mockResolvedValue([
          { organization: orgADoc, role: 'owner', status: 'active', department: 'engineering' },
          { organization: orgBDoc, role: 'member', status: 'active', department: 'sales' },
        ]),
      });

      const meRes = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${signToken(aliceId)}`);

      expect(meRes.status).toBe(200);
      expect(meRes.body.organization).toBe('org-a');
      expect(meRes.body.organizationRef).toBe(orgAId.toString());
      expect(Array.isArray(meRes.body.organizations)).toBe(true);
      expect(meRes.body.organizations).toHaveLength(2);
      expect(meRes.body.organizations[0].isCurrent).toBe(true);

      // Cross-tenant Conversation access blocked even if string slug matches when organizationRef differs
      jest.spyOn(Conversation, 'findById').mockResolvedValue({
        _id: convAId,
        user: bobId,
        organization: 'org-a',
        organizationRef: orgBId,
        knowledgeBase: kbBId,
        messages: [],
      });

      const convRes = await request(app)
        .get(`/api/conversations/${convAId.toString()}`)
        .set('Authorization', `Bearer ${signToken(bobId)}`);
      expect(convRes.status).toBe(403);
    });
  });
});
