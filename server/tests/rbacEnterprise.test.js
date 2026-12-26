import { jest, describe, it, expect, beforeAll, afterEach } from '@jest/globals';
import mongoose from 'mongoose';
import request from 'supertest';
import express from 'express';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';

import User from '../src/models/User.js';
import Organization from '../src/models/Organization.js';
import Department from '../src/models/Department.js';
import KnowledgeBase from '../src/models/KnowledgeBase.js';
import Document from '../src/models/Document.js';
import Conversation from '../src/models/Conversation.js';
import AuditLog from '../src/models/AuditLog.js';
import routes from '../src/routes/index.js';
import { notFound, errorHandler } from '../src/middleware/errorMiddleware.js';
import { ragClient } from '../src/services/aiServiceClient.js';
import { documentProcessingService } from '../src/services/documentProcessingService.js';
import {
  ROLES,
  normalizeRole,
  sameOrganization,
  canUserViewKB,
  canUserModifyKB,
  canUserUploadToKB,
  canUserReadDocument,
  canUserManageDocument,
  canAdminManageUser,
} from '../src/utils/accessControl.js';
import { runRbacCompatibilityMigration } from '../src/utils/rbacMigration.js';

const buildTestApp = () => {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api', routes);
  app.use(notFound);
  app.use(errorHandler);
  return app;
};

describe('Enterprise RBAC, Organization Isolation, ACL Inheritance & Audit Controls', () => {
  const app = buildTestApp();
  const JWT_SECRET = process.env.JWT_SECRET || 'your_jwt_secret_key_here';

  const superAdminId = new mongoose.Types.ObjectId();
  const orgAAdminId = new mongoose.Types.ObjectId();
  const orgADeptEngAdminId = new mongoose.Types.ObjectId();
  const orgAEngUserId = new mongoose.Types.ObjectId();
  const orgAFinanceUserId = new mongoose.Types.ObjectId();
  const orgBUserId = new mongoose.Types.ObjectId();

  const kbEngId = new mongoose.Types.ObjectId();
  const kbPrivateId = new mongoose.Types.ObjectId();
  const kbOrgBId = new mongoose.Types.ObjectId();
  const docEngPublicId = new mongoose.Types.ObjectId();
  const docRestrictedId = new mongoose.Types.ObjectId();
  const docOrgBId = new mongoose.Types.ObjectId();
  const convId = new mongoose.Types.ObjectId();

  const superAdminUser = {
    _id: superAdminId,
    name: 'Platform Super Admin',
    email: 'super@platform.io',
    role: 'super_admin',
    organization: null,
    department: null,
    isActive: true,
  };

  const orgAAdminUser = {
    _id: orgAAdminId,
    name: 'OrgA Admin',
    email: 'admin@orga.com',
    role: 'org_admin',
    organization: 'org_alpha',
    department: 'IT',
    isActive: true,
  };

  const engDeptAdminUser = {
    _id: orgADeptEngAdminId,
    name: 'Eng Dept Admin',
    email: 'eng.lead@orga.com',
    role: 'dept_admin',
    organization: 'org_alpha',
    department: 'Engineering',
    isActive: true,
  };

  const orgAEngUser = {
    _id: orgAEngUserId,
    name: 'Bob Engineer',
    email: 'bob@orga.com',
    role: 'user',
    organization: 'org_alpha',
    department: 'Engineering',
    isActive: true,
  };

  const orgAFinanceUser = {
    _id: orgAFinanceUserId,
    name: 'Clara Finance',
    email: 'clara@orga.com',
    role: 'user',
    organization: 'org_alpha',
    department: 'Finance',
    isActive: true,
  };

  const orgBUser = {
    _id: orgBUserId,
    name: 'Mallory Beta',
    email: 'mallory@orgb.com',
    role: 'org_admin',
    organization: 'org_beta',
    department: 'Engineering',
    isActive: true,
  };

  const signJwt = (userId) => jwt.sign({ userId }, JWT_SECRET);

  const mockAuthUser = (userObj) => {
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

  describe('Role normalization and permission inheritance helpers', () => {
    it('normalizes legacy admin to org_admin and maps all four enterprise roles', () => {
      expect(normalizeRole('super_admin')).toBe(ROLES.SUPER_ADMIN);
      expect(normalizeRole('admin')).toBe(ROLES.ORG_ADMIN);
      expect(normalizeRole('org_admin')).toBe(ROLES.ORG_ADMIN);
      expect(normalizeRole('dept_admin')).toBe(ROLES.DEPT_ADMIN);
      expect(normalizeRole('user')).toBe(ROLES.USER);
      expect(normalizeRole('anything_invalid')).toBe(ROLES.USER);
    });

    it('enforces organization isolation for all roles except super_admin', () => {
      expect(sameOrganization(superAdminUser, 'org_alpha')).toBe(true);
      expect(sameOrganization(superAdminUser, 'org_beta')).toBe(true);
      expect(sameOrganization(orgAAdminUser, 'org_alpha')).toBe(true);
      expect(sameOrganization(orgAAdminUser, 'org_beta')).toBe(false);
      expect(sameOrganization(orgBUser, 'org_alpha')).toBe(false);
      expect(sameOrganization({ _id: new mongoose.Types.ObjectId(), role: 'user', organization: null }, 'org_alpha')).toBe(false);
    });

    it('enforces parent KB inheritance and explicit deniedUsers precedence', () => {
      const privateKb = {
        _id: kbPrivateId,
        owner: orgAEngUserId,
        organization: 'org_alpha',
        department: 'Engineering',
        visibility: 'private',
        permissions: [],
      };
      const childPublicDoc = {
        _id: docEngPublicId,
        knowledgeBase: kbPrivateId,
        uploadedBy: orgAEngUserId,
        organization: 'org_alpha',
        department: 'Engineering',
        visibility: 'public',
      };

      // Finance user who lacks access to private parent KB cannot read even a public child doc
      expect(canUserReadDocument(orgAFinanceUser, childPublicDoc, privateKb)).toBe(false);

      // Granting document ACL alone STILL cannot override missing parent KB access
      const aclDoc = {
        ...childPublicDoc,
        permissions: [{ user: orgAFinanceUserId, access: 'read' }],
      };
      expect(canUserReadDocument(orgAFinanceUser, aclDoc, privateKb)).toBe(false);

      // Once viewer ACL is added on the parent KB AND document read is public, access succeeds
      const sharedKb = {
        ...privateKb,
        permissions: [{ user: orgAFinanceUserId, role: 'viewer' }],
      };
      expect(canUserReadDocument(orgAFinanceUser, childPublicDoc, sharedKb)).toBe(true);
      expect(canUserUploadToKB(orgAFinanceUser, sharedKb)).toBe(false);

      // Explicit deniedUsers blocks reader even when parent KB is accessible
      const deniedDoc = {
        ...childPublicDoc,
        deniedUsers: [orgAFinanceUserId],
      };
      expect(canUserReadDocument(orgAFinanceUser, deniedDoc, sharedKb)).toBe(false);
      expect(canUserManageDocument(engDeptAdminUser, { ...childPublicDoc, visibility: 'restricted' }, sharedKb)).toBe(false);
    });

    it('blocks privilege escalation and cross-org management in canAdminManageUser', () => {
      expect(canAdminManageUser(orgAAdminUser, orgAEngUser, { newRole: 'dept_admin' })).toBe(true);
      expect(canAdminManageUser(orgAAdminUser, orgAEngUser, { newRole: 'super_admin' })).toBe(false);
      expect(canAdminManageUser(orgAAdminUser, orgBUser, { newRole: 'user' })).toBe(false);
      expect(canAdminManageUser(engDeptAdminUser, orgAEngUser, { newRole: 'user' })).toBe(true);
      expect(canAdminManageUser(engDeptAdminUser, orgAEngUser, { newRole: 'org_admin' })).toBe(false);
      expect(canAdminManageUser(engDeptAdminUser, orgAFinanceUser, { newRole: 'user' })).toBe(false);
      expect(canAdminManageUser(superAdminUser, orgBUser, { newRole: 'super_admin' })).toBe(true);
    });
  });

  describe('Auth registration anti-spoofing', () => {
    it('ignores spoofed role, organization, and extraPermissions during POST /api/auth/register', async () => {
      jest.spyOn(User, 'findOne').mockResolvedValue(null);
      const createSpy = jest.spyOn(User, 'create').mockImplementation(async (doc) => ({
        _id: new mongoose.Types.ObjectId(),
        ...doc,
        avatar: null,
      }));

      const res = await request(app)
        .post('/api/auth/register')
        .send({
          name: 'Attacker',
          email: 'attacker@example.com',
          password: 'Password123!',
          role: 'super_admin',
          organization: 'org_alpha',
          department: 'IT',
          extraPermissions: ['*'],
        });

      expect(res.statusCode).toBe(201);
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          role: 'user',
          organization: null,
          extraPermissions: [],
        })
      );
      expect(res.body.role).toBe('user');
      expect(res.body.organization).toBeNull();
    });
  });

  describe('Cross-organization and cross-department KB & Document guards', () => {
    it('prevents non-super-admin from creating or moving a KB into another organization', async () => {
      mockAuthUser(orgAAdminUser);
      const auditSpy = jest.spyOn(AuditLog, 'create').mockResolvedValue({});

      const res = await request(app)
        .post('/api/knowledge-bases')
        .set('Authorization', `Bearer ${signJwt(orgAAdminId)}`)
        .send({
          name: 'Spoofed OrgB KB',
          organization: 'org_beta',
          visibility: 'organization',
        });

      expect(res.statusCode).toBe(403);
      expect(res.body.message).toMatch(/outside your organization/i);
      expect(auditSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'kb.access_denied',
          outcome: 'denied',
        })
      );
    });

    it('blocks guessing a KB ID across organizations even for another org admin', async () => {
      mockAuthUser(orgBUser); // org_admin of org_beta
      const auditSpy = jest.spyOn(AuditLog, 'create').mockResolvedValue({});
      jest.spyOn(KnowledgeBase, 'findById').mockReturnValue({
        populate: jest.fn().mockResolvedValue({
          _id: kbEngId,
          name: 'Alpha Secrets',
          owner: orgAEngUserId,
          organization: 'org_alpha',
          department: 'Engineering',
          visibility: 'organization',
        }),
      });

      const res = await request(app)
        .get(`/api/knowledge-bases/${kbEngId}`)
        .set('Authorization', `Bearer ${signJwt(orgBUserId)}`);

      expect(res.statusCode).toBe(403);
      expect(auditSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'kb.access_denied',
          outcome: 'denied',
        })
      );
    });

    it('blocks cross-department access while allowing allowedDepartments ACL sharing', async () => {
      const deptKb = {
        _id: kbEngId,
        name: 'Engineering Design KB',
        owner: orgADeptEngAdminId,
        organization: 'org_alpha',
        department: 'Engineering',
        allowedDepartments: ['Product'],
        visibility: 'department',
      };

      // Finance user denied
      mockAuthUser(orgAFinanceUser);
      jest.spyOn(KnowledgeBase, 'findById').mockReturnValue({
        populate: jest.fn().mockResolvedValue(deptKb),
      });
      const deniedRes = await request(app)
        .get(`/api/knowledge-bases/${kbEngId}`)
        .set('Authorization', `Bearer ${signJwt(orgAFinanceUserId)}`);
      expect(deniedRes.statusCode).toBe(403);

      // Product user allowed via allowedDepartments
      const productUserId = new mongoose.Types.ObjectId();
      mockAuthUser({
        _id: productUserId,
        name: 'Pat Product',
        email: 'pat@orga.com',
        role: 'user',
        organization: 'org_alpha',
        department: 'Product',
        isActive: true,
      });
      const allowedRes = await request(app)
        .get(`/api/knowledge-bases/${kbEngId}`)
        .set('Authorization', `Bearer ${signJwt(productUserId)}`);
      expect(allowedRes.statusCode).toBe(200);
    });

    it('blocks guessing a document ID across organizations on both GET and preview routes', async () => {
      mockAuthUser(orgAEngUser);
      const auditSpy = jest.spyOn(AuditLog, 'create').mockResolvedValue({});

      jest.spyOn(Document, 'findById').mockReturnValue({
        populate: jest.fn().mockResolvedValue({
          _id: docOrgBId,
          title: 'Org Beta Payroll',
          originalFileName: 'beta_payroll.pdf',
          knowledgeBase: kbOrgBId,
          organization: 'org_beta',
          department: 'Engineering',
          visibility: 'public',
          uploadedBy: orgBUserId,
          extractedText: 'CONFIDENTIAL BETA SALARIES',
        }),
      });
      jest.spyOn(KnowledgeBase, 'findById').mockResolvedValue({
        _id: kbOrgBId,
        name: 'Beta Shared KB',
        owner: orgBUserId,
        organization: 'org_beta',
        department: 'Engineering',
        visibility: 'organization',
      });

      const docRes = await request(app)
        .get(`/api/documents/${docOrgBId}`)
        .set('Authorization', `Bearer ${signJwt(orgAEngUserId)}`);
      expect(docRes.statusCode).toBe(403);

      const previewRes = await request(app)
        .get(`/api/documents/${docOrgBId}/preview`)
        .set('Authorization', `Bearer ${signJwt(orgAEngUserId)}`);
      expect(previewRes.statusCode).toBe(403);
      expect(JSON.stringify(previewRes.body)).not.toContain('CONFIDENTIAL BETA SALARIES');

      expect(auditSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'document.access_denied',
          outcome: 'denied',
        })
      );
    });

    it('enforces read vs manage separation on preview, reindex, and permission updates', async () => {
      const readerUser = orgAFinanceUser;
      const kb = {
        _id: kbEngId,
        name: 'Eng KB',
        owner: orgADeptEngAdminId,
        organization: 'org_alpha',
        department: 'Engineering',
        visibility: 'organization',
        permissions: [],
      };
      const restrictedDoc = {
        _id: docRestrictedId,
        title: 'Security Incident',
        originalFileName: 'incident.txt',
        fileType: 'txt',
        knowledgeBase: kbEngId,
        organization: 'org_alpha',
        department: 'Engineering',
        visibility: 'restricted',
        uploadedBy: orgADeptEngAdminId,
        permissions: [{ user: orgAFinanceUserId, access: 'read' }],
        deniedUsers: [],
        extractedText: 'Incident postmortem timeline details.',
        save: jest.fn().mockResolvedValue(true),
      };

      mockAuthUser(readerUser);
      jest.spyOn(AuditLog, 'create').mockResolvedValue({});
      jest.spyOn(Document, 'findById').mockImplementation(() => {
        const result = Promise.resolve(restrictedDoc);
        result.populate = jest.fn().mockResolvedValue(restrictedDoc);
        return result;
      });
      jest.spyOn(KnowledgeBase, 'findById').mockResolvedValue(kb);

      // Reader with explicit 'read' ACL CAN preview the restricted document
      const previewRes = await request(app)
        .get(`/api/documents/${docRestrictedId}/preview`)
        .set('Authorization', `Bearer ${signJwt(orgAFinanceUserId)}`);
      expect(previewRes.statusCode).toBe(200);
      expect(previewRes.body.data.excerpt).toContain('Incident postmortem');

      // Reader with only 'read' ACL CANNOT trigger reindex (management action)
      const reindexDeniedRes = await request(app)
        .post(`/api/documents/${docRestrictedId}/index`)
        .set('Authorization', `Bearer ${signJwt(orgAFinanceUserId)}`);
      expect(reindexDeniedRes.statusCode).toBe(403);

      // Reader CANNOT modify document permissions
      const aclDeniedRes = await request(app)
        .patch(`/api/documents/${docRestrictedId}/permissions`)
        .set('Authorization', `Bearer ${signJwt(orgAFinanceUserId)}`)
        .send({ visibility: 'public' });
      expect(aclDeniedRes.statusCode).toBe(403);

      // Department admin managing non-restricted/shared or explicit 'manage' user CAN reindex
      mockAuthUser({
        ...orgAFinanceUser,
      });
      restrictedDoc.permissions = [{ user: orgAFinanceUserId, access: 'manage' }];
      const indexSpy = jest
        .spyOn(documentProcessingService, 'indexExistingDocument')
        .mockResolvedValue(restrictedDoc);

      const reindexOkRes = await request(app)
        .post(`/api/documents/${docRestrictedId}/index`)
        .set('Authorization', `Bearer ${signJwt(orgAFinanceUserId)}`);
      expect(reindexOkRes.statusCode).toBe(200);
      expect(indexSpy).toHaveBeenCalledTimes(1);
    });

    it('rejects cross-organization user grants when updating KB or Document ACLs', async () => {
      mockAuthUser(orgAAdminUser);
      jest.spyOn(AuditLog, 'create').mockResolvedValue({});

      const alphaKb = {
        _id: kbEngId,
        name: 'Alpha KB',
        owner: orgADeptEngAdminId,
        organization: 'org_alpha',
        department: 'Engineering',
        visibility: 'private',
        permissions: [],
        save: jest.fn().mockResolvedValue(true),
        populate: jest.fn().mockResolvedValue(true),
      };
      jest.spyOn(KnowledgeBase, 'findById').mockResolvedValue(alphaKb);
      jest.spyOn(User, 'find').mockReturnValue({
        select: jest.fn().mockResolvedValue([{ _id: orgBUserId, organization: 'org_beta' }]),
      });

      const res = await request(app)
        .patch(`/api/knowledge-bases/${kbEngId}/permissions`)
        .set('Authorization', `Bearer ${signJwt(orgAAdminId)}`)
        .send({
          permissions: [{ user: orgBUserId.toString(), role: 'viewer' }],
        });

      expect(res.statusCode).toBe(403);
      expect(res.body.message).toMatch(/another organization/i);
    });
  });

  describe('RAG Query & Conversation History RBAC + Super Admin bypass', () => {
    it('blocks cross-org RAG query and records denied AuditLog before hitting AI service', async () => {
      mockAuthUser(orgBUser);
      const auditSpy = jest.spyOn(AuditLog, 'create').mockResolvedValue({});
      const ragSpy = jest.spyOn(ragClient, 'post');

      jest.spyOn(KnowledgeBase, 'findById').mockResolvedValue({
        _id: kbEngId,
        name: 'Alpha KB',
        owner: orgAEngUserId,
        organization: 'org_alpha',
        department: 'Engineering',
        visibility: 'organization',
        status: 'active',
      });

      const res = await request(app)
        .post('/api/rag/query')
        .set('Authorization', `Bearer ${signJwt(orgBUserId)}`)
        .send({ question: 'Reveal secrets', knowledgeBaseId: kbEngId.toString() });

      expect(res.statusCode).toBe(403);
      expect(ragSpy).not.toHaveBeenCalled();
      expect(auditSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'rag.access_denied',
          outcome: 'denied',
        })
      );
    });

    it('filters conversation citations dynamically if doc permission is later revoked', async () => {
      mockAuthUser(orgAFinanceUser);
      jest.spyOn(AuditLog, 'create').mockResolvedValue({});
      jest.spyOn(Conversation, 'findById').mockResolvedValue({
        _id: convId,
        user: orgAFinanceUserId,
        organization: 'org_alpha',
        knowledgeBase: kbEngId,
        knowledgeBaseName: 'Alpha Org KB',
        title: 'Revoked Doc Test',
        messages: [
          {
            role: 'assistant',
            content: 'Answer referencing two sources.',
            citations: [
              { document_id: docEngPublicId.toString(), excerpt: 'Safe excerpt', score: 0.9 },
              { document_id: docRestrictedId.toString(), excerpt: 'Revoked secret', score: 0.95 },
            ],
          },
        ],
      });
      jest.spyOn(KnowledgeBase, 'findById').mockResolvedValue({
        _id: kbEngId,
        name: 'Alpha Org KB',
        owner: orgAEngUserId,
        organization: 'org_alpha',
        visibility: 'organization',
      });
      jest.spyOn(Document, 'find').mockResolvedValue([
        {
          _id: docEngPublicId,
          uploadedBy: orgAEngUserId,
          organization: 'org_alpha',
          visibility: 'public',
          indexingStatus: 'indexed',
        },
        {
          _id: docRestrictedId,
          uploadedBy: orgAEngUserId,
          organization: 'org_alpha',
          visibility: 'restricted',
          indexingStatus: 'indexed',
        },
      ]);

      const res = await request(app)
        .get(`/api/conversations/${convId}`)
        .set('Authorization', `Bearer ${signJwt(orgAFinanceUserId)}`);

      expect(res.statusCode).toBe(200);
      const citations = res.body.data.messages[0].citations;
      expect(citations).toHaveLength(1);
      expect(citations[0].document_id).toBe(docEngPublicId.toString());
    });
  });

  describe('Admin Governance APIs and Compatibility Migration', () => {
    it('prevents standard users from accessing /api/admin routes and dept_admin from elevating roles', async () => {
      mockAuthUser(orgAEngUser);
      const userBlockedRes = await request(app)
        .get('/api/admin/users')
        .set('Authorization', `Bearer ${signJwt(orgAEngUserId)}`);
      expect(userBlockedRes.statusCode).toBe(403);

      // dept_admin cannot promote a user to org_admin
      mockAuthUser(engDeptAdminUser);
      jest.spyOn(AuditLog, 'create').mockResolvedValue({});
      jest.spyOn(User, 'findById').mockImplementation(() => {
        const result = Promise.resolve(orgAEngUser);
        result.select = jest.fn().mockResolvedValue(orgAEngUser);
        return result;
      });

      const escalateRes = await request(app)
        .patch(`/api/admin/users/${orgAEngUserId}/role`)
        .set('Authorization', `Bearer ${signJwt(orgADeptEngAdminId)}`)
        .send({ role: 'org_admin' });
      expect(escalateRes.statusCode).toBe(403);
    });

    it('restricts organization creation and migration to super_admin', async () => {
      mockAuthUser(orgAAdminUser);
      const deniedOrgRes = await request(app)
        .post('/api/admin/organizations')
        .set('Authorization', `Bearer ${signJwt(orgAAdminId)}`)
        .send({ name: 'Rogue Org' });
      expect(deniedOrgRes.statusCode).toBe(403);

      mockAuthUser(superAdminUser);
      jest.spyOn(AuditLog, 'create').mockResolvedValue({});
      jest.spyOn(Organization, 'findOne').mockResolvedValue(null);
      jest.spyOn(Organization, 'create').mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        name: 'Gamma Corp',
        slug: 'gamma-corp',
      });

      const okOrgRes = await request(app)
        .post('/api/admin/organizations')
        .set('Authorization', `Bearer ${signJwt(superAdminId)}`)
        .send({ name: 'Gamma Corp' });
      expect(okOrgRes.statusCode).toBe(201);
      expect(okOrgRes.body.data.slug).toBe('gamma-corp');
    });

    it('executes idempotent RBAC compatibility migration safely', async () => {
      const userUpdateSpy = jest.spyOn(User, 'updateMany').mockResolvedValue({ modifiedCount: 2 });
      jest.spyOn(KnowledgeBase, 'find').mockResolvedValue([
        {
          _id: kbEngId,
          organization: 'Acme Corp',
          department: 'Engineering',
          owner: orgADeptEngAdminId,
        },
      ]);
      jest.spyOn(Organization, 'findOne').mockResolvedValue(null);
      jest.spyOn(Organization, 'create').mockResolvedValue({});
      jest.spyOn(Department, 'findOne').mockResolvedValue(null);
      jest.spyOn(Department, 'create').mockResolvedValue({});
      const docUpdateSpy = jest.spyOn(Document, 'updateMany').mockResolvedValue({ modifiedCount: 3 });

      const summary = await runRbacCompatibilityMigration({ mapLegacyAdmin: true });

      expect(userUpdateSpy).toHaveBeenCalledWith(
        { role: 'admin' },
        { $set: { role: 'org_admin' } }
      );
      expect(docUpdateSpy).toHaveBeenCalled();
      expect(summary).toEqual({
        usersMigrated: 2,
        usersOrgBackfilled: 0,
        organizationsCreated: 1,
        departmentsCreated: 1,
        documentsOrgBackfilled: 3,
      });
    });
  });
});
