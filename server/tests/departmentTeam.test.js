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
import Department from '../src/models/Department.js';
import Team from '../src/models/Team.js';
import KnowledgeBase from '../src/models/KnowledgeBase.js';
import AuditLog from '../src/models/AuditLog.js';

const buildTestApp = () => {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api', routes);
  app.use(notFound);
  app.use(errorHandler);
  return app;
};

describe('Department and Team Management APIs & RBAC', () => {
  const app = buildTestApp();
  const JWT_SECRET = process.env.JWT_SECRET || 'your_jwt_secret_key_here';

  const orgAId = new mongoose.Types.ObjectId();
  const orgBId = new mongoose.Types.ObjectId();

  const orgAdminAId = new mongoose.Types.ObjectId();
  const deptAdminEngId = new mongoose.Types.ObjectId();
  const deptHeadEngId = new mongoose.Types.ObjectId();
  const memberAId = new mongoose.Types.ObjectId();
  const outsiderBId = new mongoose.Types.ObjectId();

  const engDeptId = new mongoose.Types.ObjectId();
  const salesDeptId = new mongoose.Types.ObjectId();
  const orgBDeptId = new mongoose.Types.ObjectId();
  const teamAlphaId = new mongoose.Types.ObjectId();

  const signToken = (userId) =>
    jwt.sign({ userId: userId.toString() }, JWT_SECRET, { expiresIn: '1h' });

  const orgADoc = {
    _id: orgAId,
    name: 'Org Alpha',
    slug: 'org-a',
    status: 'active',
    isActive: true,
  };

  const orgAdminA = {
    _id: orgAdminAId,
    name: 'Alice OrgAdmin',
    email: 'alice@orga.io',
    role: 'org_admin',
    organization: 'org-a',
    organizationRef: orgAId,
    department: null,
    isActive: true,
  };

  const deptAdminEng = {
    _id: deptAdminEngId,
    name: 'Dan DeptAdmin',
    email: 'dan@orga.io',
    role: 'dept_admin',
    organization: 'org-a',
    organizationRef: orgAId,
    department: 'engineering',
    departmentRef: engDeptId,
    isActive: true,
  };

  const deptHeadEng = {
    _id: deptHeadEngId,
    name: 'Helen Head',
    email: 'helen@orga.io',
    role: 'user',
    organization: 'org-a',
    organizationRef: orgAId,
    department: 'engineering',
    departmentRef: engDeptId,
    isActive: true,
  };

  const memberA = {
    _id: memberAId,
    name: 'Bob Member',
    email: 'bob@orga.io',
    role: 'user',
    organization: 'org-a',
    organizationRef: orgAId,
    department: 'engineering',
    isActive: true,
  };

  const outsiderB = {
    _id: outsiderBId,
    name: 'Eve OrgB',
    email: 'eve@orgb.io',
    role: 'org_admin',
    organization: 'org-b',
    organizationRef: orgBId,
    department: 'finance',
    isActive: true,
  };

  const engDept = {
    _id: engDeptId,
    name: 'Engineering',
    slug: 'engineering',
    description: 'Platform engineering',
    organization: 'org-a',
    organizationRef: orgAId,
    departmentHead: deptHeadEngId,
    status: 'active',
    isActive: true,
    save: jest.fn(async function () {
      return this;
    }),
  };

  const salesDept = {
    _id: salesDeptId,
    name: 'Sales',
    slug: 'sales',
    description: 'Enterprise sales',
    organization: 'org-a',
    organizationRef: orgAId,
    departmentHead: null,
    status: 'active',
    isActive: true,
    save: jest.fn(async function () {
      return this;
    }),
  };

  const orgBDept = {
    _id: orgBDeptId,
    name: 'Finance',
    slug: 'finance',
    description: 'Org B finance',
    organization: 'org-b',
    organizationRef: orgBId,
    departmentHead: outsiderBId,
    status: 'active',
    isActive: true,
  };

  let auditEvents = [];

  beforeEach(() => {
    auditEvents = [];
    jest.restoreAllMocks();

    jest.spyOn(AuditLog, 'create').mockImplementation(async (entry) => {
      auditEvents.push(entry);
      return entry;
    });

    jest.spyOn(User, 'findById').mockImplementation((id) => {
      const map = {
        [orgAdminAId.toString()]: orgAdminA,
        [deptAdminEngId.toString()]: deptAdminEng,
        [deptHeadEngId.toString()]: deptHeadEng,
        [memberAId.toString()]: memberA,
        [outsiderBId.toString()]: outsiderB,
      };
      const found = map[id?.toString()] || null;
      return {
        select: jest.fn().mockResolvedValue(found),
        then: (resolve, reject) => Promise.resolve(found).then(resolve, reject),
      };
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('1. Department Lifecycle, Permissions & Safe Deletion', () => {
    test('POST /api/departments creates department with head for org_admin and rejects standard users & cross-org heads', async () => {
      jest.spyOn(Organization, 'findOne').mockResolvedValue(orgADoc);
      jest.spyOn(Organization, 'findById').mockResolvedValue(orgADoc);
      jest.spyOn(OrganizationMembership, 'findOne').mockResolvedValue(null);

      // Standard user blocked
      const userRes = await request(app)
        .post('/api/departments')
        .set('Authorization', `Bearer ${signToken(memberAId)}`)
        .send({ name: 'Design' });
      expect(userRes.status).toBe(403);
      expect(auditEvents.some((e) => e.action === 'department.create.denied')).toBe(true);

      // Dept admin blocked from creating new departments
      const deptAdminRes = await request(app)
        .post('/api/departments')
        .set('Authorization', `Bearer ${signToken(deptAdminEngId)}`)
        .send({ name: 'Design' });
      expect(deptAdminRes.status).toBe(403);

      // Cross-organization departmentHead rejected
      jest.spyOn(Department, 'findOne').mockResolvedValue(null);
      const crossOrgHeadRes = await request(app)
        .post('/api/departments')
        .set('Authorization', `Bearer ${signToken(orgAdminAId)}`)
        .send({ name: 'Design', departmentHead: outsiderBId.toString() });
      expect(crossOrgHeadRes.status).toBe(403);

      // Org admin succeeds
      const createSpy = jest.spyOn(Department, 'create').mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        name: 'Product Design',
        slug: 'product-design',
        description: 'UX systems',
        organization: 'org-a',
        organizationRef: orgAId,
        departmentHead: deptHeadEngId,
        status: 'active',
        isActive: true,
        populate: jest.fn().mockResolvedValue(true),
      });

      const okRes = await request(app)
        .post('/api/departments')
        .set('Authorization', `Bearer ${signToken(orgAdminAId)}`)
        .send({
          name: 'Product Design',
          description: 'UX systems',
          departmentHead: deptHeadEngId.toString(),
        });

      expect(okRes.status).toBe(201);
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Product Design',
          slug: 'product-design',
          organization: 'org-a',
          organizationRef: orgAId,
          departmentHead: deptHeadEngId,
          status: 'active',
        })
      );
    });

    test('GET /api/departments & :id enforce organization isolation and deduplicate department members', async () => {
      jest.spyOn(Department, 'find').mockReturnValue({
        sort: jest.fn().mockReturnValue({
          populate: jest.fn().mockResolvedValue([engDept, salesDept, orgBDept]),
        }),
      });
      jest.spyOn(Team, 'find').mockResolvedValue([
        { _id: teamAlphaId, name: 'Core API', department: engDeptId, status: 'active' },
      ]);

      const listRes = await request(app)
        .get('/api/departments')
        .set('Authorization', `Bearer ${signToken(memberAId)}`);

      expect(listRes.status).toBe(200);
      expect(listRes.body.count).toBe(2);
      expect(listRes.body.data.map((d) => d.name)).toEqual(['Engineering', 'Sales']);

      // Cross-org GET /api/departments/:id denied
      jest.spyOn(Department, 'findById').mockReturnValueOnce({
        populate: jest.fn().mockResolvedValue(orgBDept),
      });
      const deniedRes = await request(app)
        .get(`/api/departments/${orgBDeptId.toString()}`)
        .set('Authorization', `Bearer ${signToken(memberAId)}`);
      expect(deniedRes.status).toBe(403);

      // Deduplicated members returned when user is both departmentHead, teamLead, and member
      jest.spyOn(Department, 'findById').mockReturnValueOnce({
        populate: jest.fn().mockResolvedValue({ ...engDept, departmentHead: deptHeadEng }),
      });
      jest.spyOn(Team, 'find').mockReturnValueOnce({
        sort: jest.fn().mockReturnValue({
          populate: jest.fn().mockReturnValue({
            populate: jest.fn().mockResolvedValue([
              {
                _id: teamAlphaId,
                name: 'Core API',
                status: 'active',
                teamLead: deptHeadEng,
                members: [deptHeadEng, memberA],
              },
            ]),
          }),
        }),
      });
      jest.spyOn(User, 'find').mockReturnValueOnce({
        select: jest.fn().mockResolvedValue([deptHeadEng, memberA, deptAdminEng]),
      });

      const detailRes = await request(app)
        .get(`/api/departments/${engDeptId.toString()}`)
        .set('Authorization', `Bearer ${signToken(memberAId)}`);

      expect(detailRes.status).toBe(200);
      expect(detailRes.body.data.members).toHaveLength(3);
      const headEntry = detailRes.body.data.members.find(
        (m) => m._id === deptHeadEngId.toString()
      );
      expect(headEntry.isDepartmentHead).toBe(true);
      expect(headEntry.teams).toHaveLength(1);
    });

    test('PATCH & POST /archive update/archive safely and enforce dept_admin scope', async () => {
      // Dept admin of Engineering cannot update Sales
      jest.spyOn(Department, 'findById').mockResolvedValueOnce({ ...salesDept });
      const crossDeptDeny = await request(app)
        .patch(`/api/departments/${salesDeptId.toString()}`)
        .set('Authorization', `Bearer ${signToken(deptAdminEngId)}`)
        .send({ description: 'Unauthorized edit' });
      expect(crossDeptDeny.status).toBe(403);

      // Dept admin cannot change status of own department to archived (requires org_admin/super_admin)
      jest.spyOn(Department, 'findById').mockResolvedValueOnce({ ...engDept });
      const archiveDeny = await request(app)
        .patch(`/api/departments/${engDeptId.toString()}`)
        .set('Authorization', `Bearer ${signToken(deptAdminEngId)}`)
        .send({ status: 'archived' });
      expect(archiveDeny.status).toBe(403);

      // Dept admin CAN update description of own department
      const mutableEng = {
        ...engDept,
        save: jest.fn(async function () {
          return this;
        }),
        populate: jest.fn(async function () {
          return this;
        }),
      };
      jest.spyOn(Department, 'findById').mockResolvedValueOnce(mutableEng);
      const deptAdminEdit = await request(app)
        .patch(`/api/departments/${engDeptId.toString()}`)
        .set('Authorization', `Bearer ${signToken(deptAdminEngId)}`)
        .send({ description: 'Updated engineering charter' });
      expect(deptAdminEdit.status).toBe(200);
      expect(mutableEng.description).toBe('Updated engineering charter');

      // Org admin archiving cascades archived status to active teams
      const archiveDept = {
        ...engDept,
        save: jest.fn(async function () {
          return this;
        }),
      };
      jest.spyOn(Department, 'findById').mockResolvedValueOnce(archiveDept);
      const teamArchiveSpy = jest
        .spyOn(Team, 'updateMany')
        .mockResolvedValue({ modifiedCount: 2 });

      const archiveOk = await request(app)
        .post(`/api/departments/${engDeptId.toString()}/archive`)
        .set('Authorization', `Bearer ${signToken(orgAdminAId)}`);
      expect(archiveOk.status).toBe(200);
      expect(archiveOk.body.data.status).toBe('archived');
      expect(teamArchiveSpy).toHaveBeenCalledWith(
        { department: engDeptId, status: 'active' },
        { $set: { status: 'archived' } },
        {}
      );
    });

    test('DELETE /api/departments/:id blocks accidental delete with active teams and cascades cleanly with force=true', async () => {
      jest.spyOn(Department, 'findById').mockResolvedValue({ ...engDept });
      jest.spyOn(Team, 'countDocuments').mockResolvedValue(1);
      jest.spyOn(KnowledgeBase, 'countDocuments').mockResolvedValue(1);

      const safeBlocked = await request(app)
        .delete(`/api/departments/${engDeptId.toString()}`)
        .set('Authorization', `Bearer ${signToken(orgAdminAId)}`);
      expect(safeBlocked.status).toBe(409);
      expect(safeBlocked.body.data).toEqual({ teamCount: 1, knowledgeBaseCount: 1 });

      const teamDel = jest.spyOn(Team, 'deleteMany').mockResolvedValue({ deletedCount: 1 });
      const userDetach = jest.spyOn(User, 'updateMany').mockResolvedValue({ modifiedCount: 2 });
      const kbDetach = jest.spyOn(KnowledgeBase, 'updateMany').mockResolvedValue({ modifiedCount: 1 });
      const deptDel = jest.spyOn(Department, 'deleteOne').mockResolvedValue({ deletedCount: 1 });

      const forcedDel = await request(app)
        .delete(`/api/departments/${engDeptId.toString()}?force=true`)
        .set('Authorization', `Bearer ${signToken(orgAdminAId)}`);
      expect(forcedDel.status).toBe(200);
      expect(teamDel).toHaveBeenCalled();
      expect(userDetach).toHaveBeenCalled();
      expect(kbDetach).toHaveBeenCalled();
      expect(deptDel).toHaveBeenCalled();
    });
  });

  describe('2. Team Creation, Leadership, Memberships & Cross-Org Guards', () => {
    test('POST /api/teams creates team inside department, blocks wrong-dept admin, archived dept, and cross-org members', async () => {
      jest.spyOn(Organization, 'findOne').mockResolvedValue(orgADoc);
      jest.spyOn(Organization, 'findById').mockResolvedValue(orgADoc);
      jest.spyOn(OrganizationMembership, 'findOne').mockResolvedValue(null);

      // Dept admin of Engineering cannot create team inside Sales
      jest.spyOn(Department, 'findById').mockResolvedValueOnce({ ...salesDept });
      const wrongDeptRes = await request(app)
        .post('/api/teams')
        .set('Authorization', `Bearer ${signToken(deptAdminEngId)}`)
        .send({ name: 'Closers', department: salesDeptId.toString() });
      expect(wrongDeptRes.status).toBe(403);

      // Cannot create team inside archived department
      jest.spyOn(Department, 'findById').mockResolvedValueOnce({ ...engDept, status: 'archived' });
      const archivedRes = await request(app)
        .post('/api/teams')
        .set('Authorization', `Bearer ${signToken(orgAdminAId)}`)
        .send({ name: 'API Core', department: engDeptId.toString() });
      expect(archivedRes.status).toBe(400);

      // Cannot assign cross-org user as team member
      jest.spyOn(Department, 'findById').mockResolvedValueOnce({ ...engDept });
      jest.spyOn(Team, 'findOne').mockResolvedValueOnce(null);
      const crossOrgMember = await request(app)
        .post('/api/teams')
        .set('Authorization', `Bearer ${signToken(deptAdminEngId)}`)
        .send({
          name: 'API Core',
          department: engDeptId.toString(),
          members: [outsiderBId.toString()],
        });
      expect(crossOrgMember.status).toBe(403);

      // Duplicate members in payload rejected
      jest.spyOn(Department, 'findById').mockResolvedValueOnce({ ...engDept });
      jest.spyOn(Team, 'findOne').mockResolvedValueOnce(null);
      const dupPayload = await request(app)
        .post('/api/teams')
        .set('Authorization', `Bearer ${signToken(deptAdminEngId)}`)
        .send({
          name: 'API Core',
          department: engDeptId.toString(),
          teamLead: deptHeadEngId.toString(),
          members: [deptHeadEngId.toString()],
        });
      expect(dupPayload.status).toBe(409);

      // Department admin of Engineering successfully creates team with teamLead + member
      jest.spyOn(Department, 'findById').mockResolvedValueOnce({ ...engDept });
      jest.spyOn(Team, 'findOne').mockResolvedValueOnce(null);
      const createSpy = jest.spyOn(Team, 'create').mockResolvedValue({
        _id: teamAlphaId,
        name: 'API Core',
        slug: 'api-core',
        organization: 'org-a',
        organizationRef: orgAId,
        department: engDeptId,
        teamLead: deptHeadEngId,
        members: [deptHeadEngId, memberAId],
        status: 'active',
      });

      const okRes = await request(app)
        .post(`/api/departments/${engDeptId.toString()}/teams`)
        .set('Authorization', `Bearer ${signToken(deptAdminEngId)}`)
        .send({
          name: 'API Core',
          description: 'Backend API team',
          teamLead: deptHeadEngId.toString(),
          members: [memberAId.toString()],
        });

      expect(okRes.status).toBe(201);
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'API Core',
          organization: 'org-a',
          department: engDeptId,
          teamLead: deptHeadEngId,
          members: [deptHeadEngId, memberAId],
        })
      );
    });

    test('POST/DELETE /api/teams/:id/members prevent duplicates and cross-org users, and PATCH /:id/lead enforces dept admin', async () => {
      jest.spyOn(Organization, 'findOne').mockResolvedValue(orgADoc);
      jest.spyOn(Organization, 'findById').mockResolvedValue(orgADoc);
      jest.spyOn(OrganizationMembership, 'findOne').mockResolvedValue(null);

      const baseTeam = () => ({
        _id: teamAlphaId,
        name: 'API Core',
        slug: 'api-core',
        organization: 'org-a',
        organizationRef: orgAId,
        department: engDeptId,
        teamLead: deptHeadEngId,
        members: [deptHeadEngId],
        status: 'active',
        save: jest.fn(async function () {
          return this;
        }),
      });

      // Adding duplicate member -> 409 Conflict
      jest.spyOn(Team, 'findById').mockResolvedValueOnce(baseTeam());
      jest.spyOn(Department, 'findById').mockResolvedValueOnce({ ...engDept });
      const dupRes = await request(app)
        .post(`/api/teams/${teamAlphaId.toString()}/members`)
        .set('Authorization', `Bearer ${signToken(deptHeadEngId)}`)
        .send({ userId: deptHeadEngId.toString() });
      expect(dupRes.status).toBe(409);

      // Adding cross-organization member -> 403 Forbidden
      jest.spyOn(Team, 'findById').mockResolvedValueOnce(baseTeam());
      jest.spyOn(Department, 'findById').mockResolvedValueOnce({ ...engDept });
      const crossAdd = await request(app)
        .post(`/api/teams/${teamAlphaId.toString()}/members`)
        .set('Authorization', `Bearer ${signToken(deptAdminEngId)}`)
        .send({ userId: outsiderBId.toString() });
      expect(crossAdd.status).toBe(403);

      // Adding valid member succeeds
      const mutableTeam = baseTeam();
      jest.spyOn(Team, 'findById').mockResolvedValueOnce(mutableTeam);
      jest.spyOn(Department, 'findById').mockResolvedValueOnce({ ...engDept });
      const addOk = await request(app)
        .post(`/api/teams/${teamAlphaId.toString()}/members`)
        .set('Authorization', `Bearer ${signToken(deptAdminEngId)}`)
        .send({ userId: memberAId.toString() });
      expect(addOk.status).toBe(200);
      expect(mutableTeam.members.map((m) => m.toString())).toEqual([
        deptHeadEngId.toString(),
        memberAId.toString(),
      ]);

      // Assigning teamLead by plain member -> 403
      jest.spyOn(Team, 'findById').mockResolvedValueOnce(mutableTeam);
      jest.spyOn(Department, 'findById').mockResolvedValueOnce({ ...engDept });
      const leadDeny = await request(app)
        .patch(`/api/teams/${teamAlphaId.toString()}/lead`)
        .set('Authorization', `Bearer ${signToken(memberAId)}`)
        .send({ userId: memberAId.toString() });
      expect(leadDeny.status).toBe(403);

      // Dept admin assigns memberA as new lead (does NOT duplicate memberA in members!)
      jest.spyOn(Team, 'findById').mockResolvedValueOnce(mutableTeam);
      jest.spyOn(Department, 'findById').mockResolvedValueOnce({ ...engDept });
      const leadOk = await request(app)
        .patch(`/api/teams/${teamAlphaId.toString()}/lead`)
        .set('Authorization', `Bearer ${signToken(deptAdminEngId)}`)
        .send({ userId: memberAId.toString() });
      expect(leadOk.status).toBe(200);
      expect(mutableTeam.teamLead.toString()).toBe(memberAId.toString());
      expect(mutableTeam.members).toHaveLength(2);

      // Removing teamLead from members clears teamLead safely
      jest.spyOn(Team, 'findById').mockResolvedValueOnce(mutableTeam);
      jest.spyOn(Department, 'findById').mockResolvedValueOnce({ ...engDept });
      const removeOk = await request(app)
        .delete(`/api/teams/${teamAlphaId.toString()}/members/${memberAId.toString()}`)
        .set('Authorization', `Bearer ${signToken(deptAdminEngId)}`);
      expect(removeOk.status).toBe(200);
      expect(mutableTeam.teamLead).toBeNull();
      expect(mutableTeam.members.map((m) => m.toString())).toEqual([deptHeadEngId.toString()]);
    });
  });
});
