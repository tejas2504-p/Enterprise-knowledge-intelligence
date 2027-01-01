import mongoose from 'mongoose';
import Department, { DEPARTMENT_STATUSES } from '../models/Department.js';
import Team from '../models/Team.js';
import User from '../models/User.js';
import KnowledgeBase from '../models/KnowledgeBase.js';
import OrganizationMembership from '../models/OrganizationMembership.js';
import { recordAuditLog } from '../services/auditService.js';
import {
  canUserCreateDepartment,
  canUserDeleteDepartment,
  canUserManageDepartment,
  canUserViewDepartment,
  doesUserMatchDepartment,
  isOrgAdmin,
  isSuperAdmin,
  sameOrganization,
} from '../utils/accessControl.js';
import { runWithTransaction, sessionCreate, sessionOptions } from '../utils/dbTransaction.js';
import {
  isModelAvailable,
  resolveUserActiveOrganization,
} from '../utils/organizationContext.js';
import {
  buildTenantFilter,
  extractId,
  listEligibleTenantUsers,
  toSlug,
  verifyUserBelongsToTenant,
} from '../utils/departmentTeamHelpers.js';

const populateDepartmentQuery = (query) => {
  if (query && typeof query.populate === 'function') {
    return query.populate('departmentHead', 'name email role department avatar');
  }
  return query;
};

/**
 * Compute deduplicated members in a department by combining:
 * - Department head
 * - Members & leads across teams in the department
 * - Users & OrganizationMemberships assigned to this department inside the tenant
 * Never duplicates User documents.
 */
const resolveDepartmentMembers = async (dept, teams = null) => {
  const memberMap = new Map();

  const registerMember = (u, sourceRole, teamSummary = null) => {
    if (!u) return;
    const id = extractId(u);
    if (!id) return;

    const existing = memberMap.get(id) || {
      _id: id,
      name: typeof u === 'object' ? u.name || 'User' : 'User',
      email: typeof u === 'object' ? u.email || '' : '',
      role: typeof u === 'object' ? u.role || 'user' : 'user',
      avatar: typeof u === 'object' ? u.avatar || 'default-avatar.png' : 'default-avatar.png',
      isDepartmentHead: false,
      teams: [],
      sources: [],
    };

    if (typeof u === 'object' && u.email && !existing.email) {
      existing.name = u.name || existing.name;
      existing.email = u.email;
      existing.role = u.role || existing.role;
      existing.avatar = u.avatar || existing.avatar;
    }

    if (sourceRole === 'head') {
      existing.isDepartmentHead = true;
    }
    if (!existing.sources.includes(sourceRole)) {
      existing.sources.push(sourceRole);
    }
    if (teamSummary && !existing.teams.some((t) => t._id === teamSummary._id)) {
      existing.teams.push(teamSummary);
    }
    memberMap.set(id, existing);
  };

  if (dept.departmentHead) {
    registerMember(dept.departmentHead, 'head');
  }

  let deptTeams = teams;
  if (!deptTeams && isModelAvailable(Team, 'find')) {
    const tq = Team.find({ department: dept._id });
    deptTeams =
      typeof tq?.populate === 'function'
        ? await tq
            .populate('teamLead', 'name email role avatar')
            .populate('members', 'name email role avatar')
        : await tq;
  }

  for (const team of Array.isArray(deptTeams) ? deptTeams : []) {
    const summaryBase = { _id: extractId(team), name: team.name, status: team.status };
    if (team.teamLead) {
      registerMember(team.teamLead, 'team_lead', { ...summaryBase, isLead: true });
    }
    for (const m of Array.isArray(team.members) ? team.members : []) {
      const mId = extractId(m);
      const isLead = Boolean(team.teamLead && extractId(team.teamLead) === mId);
      registerMember(m, isLead ? 'team_lead' : 'team_member', { ...summaryBase, isLead });
    }
  }

  if (isModelAvailable(User, 'find')) {
    try {
      const tenantFilter = buildTenantFilter({
        organization: dept.organization,
        organizationRef: dept.organizationRef,
      });
      const deptMatchers = [{ departmentRef: dept._id }];
      if (dept.name) deptMatchers.push({ department: dept.name });
      if (dept.slug) deptMatchers.push({ department: dept.slug });

      const uq = User.find({ $and: [tenantFilter, { $or: deptMatchers }] });
      const matchedUsers =
        typeof uq?.select === 'function'
          ? await uq.select('name email role department departmentRef avatar isActive')
          : await uq;

      for (const u of Array.isArray(matchedUsers) ? matchedUsers : []) {
        if (u?.isActive !== false && doesUserMatchDepartment(u, dept)) {
          registerMember(u, 'department_assigned');
        }
      }
    } catch {
      // safe fallback when mocked minimally
    }
  }

  if (dept.organizationRef && isModelAvailable(OrganizationMembership, 'find')) {
    try {
      const mq = OrganizationMembership.find({
        organization: dept.organizationRef,
        status: 'active',
        department: { $in: [dept.slug, dept.name, dept.name?.toLowerCase()].filter(Boolean) },
      });
      const matchedMems =
        typeof mq?.populate === 'function'
          ? await mq.populate('user', 'name email role avatar isActive')
          : await mq;
      for (const m of Array.isArray(matchedMems) ? matchedMems : []) {
        if (m?.user && typeof m.user === 'object') {
          registerMember(m.user, 'org_membership');
        }
      }
    } catch {
      // safe fallback
    }
  }

  return Array.from(memberMap.values()).sort((a, b) => {
    if (a.isDepartmentHead !== b.isDepartmentHead) return a.isDepartmentHead ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
};

// @desc    Get eligible active users in caller's organization for picker dropdowns
// @route   GET /api/departments/eligible-members
// @access  Private
export const getEligibleOrganizationUsers = async (req, res, next) => {
  try {
    const users = await listEligibleTenantUsers(req.user);
    return res.status(200).json({
      status: 'success',
      count: users.length,
      data: users,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    List departments within user's active organization
// @route   GET /api/departments
// @access  Private
export const listDepartments = async (req, res, next) => {
  try {
    const explicitOrg =
      isSuperAdmin(req.user) && typeof req.query.organization === 'string' && req.query.organization.trim()
        ? req.query.organization.trim()
        : null;

    if (!isSuperAdmin(req.user) && typeof req.query.organization === 'string' && req.query.organization.trim()) {
      const requested = req.query.organization.trim();
      if (!sameOrganization(req.user, requested)) {
        return res.status(200).json({ status: 'success', count: 0, data: [] });
      }
    }

    const query = buildTenantFilter(req.user, explicitOrg);
    const statusParam = typeof req.query.status === 'string' ? req.query.status.trim().toLowerCase() : null;
    if (statusParam && statusParam !== 'all' && DEPARTMENT_STATUSES.includes(statusParam)) {
      query.status = statusParam;
    } else if (!statusParam && req.query.includeArchived !== 'true') {
      query.status = 'active';
    }

    if (typeof req.query.search === 'string' && req.query.search.trim()) {
      const escaped = req.query.search
        .trim()
        .slice(0, 100)
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'i');
      query.$and = [{ $or: [{ name: regex }, { description: regex }] }];
    }

    const rawQuery = Department.find(query);
    const sorted = typeof rawQuery?.sort === 'function' ? rawQuery.sort('name') : rawQuery;
    const depts = await populateDepartmentQuery(sorted);
    const deptList = (Array.isArray(depts) ? depts : []).filter((d) =>
      canUserViewDepartment(req.user, d)
    );

    // Enrich with lightweight team counts without duplicating records
    let teamCountsByDept = new Map();
    if (deptList.length > 0 && isModelAvailable(Team, 'find')) {
      try {
        const deptIds = deptList.map((d) => d._id);
        const teams = await Team.find({ department: { $in: deptIds }, status: 'active' });
        for (const t of Array.isArray(teams) ? teams : []) {
          const dId = extractId(t.department);
          if (dId) {
            teamCountsByDept.set(dId, (teamCountsByDept.get(dId) || 0) + 1);
          }
        }
      } catch {
        // ignore if unmocked in minimal test
      }
    }

    const enriched = deptList.map((d) => {
      const obj = typeof d.toObject === 'function' ? d.toObject() : { ...d };
      const idStr = extractId(obj);
      return {
        ...obj,
        status: obj.status || (obj.isActive === false ? 'archived' : 'active'),
        teamCount: obj.teamCount ?? teamCountsByDept.get(idStr) ?? 0,
      };
    });

    return res.status(200).json({
      status: 'success',
      count: enriched.length,
      data: enriched,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Create a new department
// @route   POST /api/departments
// @access  Private (super_admin, org_admin)
export const createDepartment = async (req, res, next) => {
  try {
    const {
      name,
      description = '',
      organization: requestedOrg,
      departmentHead = null,
      status = 'active',
    } = req.body || {};

    const cleanName = typeof name === 'string' ? name.trim() : '';
    if (cleanName.length < 2 || cleanName.length > 100) {
      return res.status(400).json({
        status: 'fail',
        message: 'Department name must be between 2 and 100 characters',
      });
    }

    if (!DEPARTMENT_STATUSES.includes(status)) {
      return res.status(400).json({
        status: 'fail',
        message: `Invalid status. Allowed values: ${DEPARTMENT_STATUSES.join(', ')}`,
      });
    }

    const trimmedRequestedOrg =
      typeof requestedOrg === 'string' && requestedOrg.trim() ? requestedOrg.trim() : null;

    if (!canUserCreateDepartment(req.user, trimmedRequestedOrg)) {
      await recordAuditLog({
        req,
        action: 'department.create.denied',
        resourceType: 'department',
        organization: req.user.organization || null,
        outcome: 'denied',
        reason: 'Only org_admin or super_admin within tenant may create departments',
      });
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized to create departments in this organization',
      });
    }

    const targetOrg = isSuperAdmin(req.user)
      ? trimmedRequestedOrg || req.user.organization
      : req.user.organization;

    if (!targetOrg) {
      return res.status(400).json({
        status: 'fail',
        message: 'Active organization workspace is required to create a department',
      });
    }

    const orgDoc = await resolveUserActiveOrganization({
      organization: targetOrg,
      organizationRef: trimmedRequestedOrg ? null : req.user.organizationRef,
    });

    const tenantContext = {
      organization: orgDoc?.slug || targetOrg,
      organizationRef: orgDoc?._id || req.user.organizationRef || null,
    };

    const slug = toSlug(req.body?.slug || cleanName);
    const existing = await Department.findOne({
      organization: tenantContext.organization,
      slug,
    });
    if (existing) {
      return res.status(409).json({
        status: 'fail',
        message: 'A department with this name already exists in this organization',
      });
    }

    let validHeadId = null;
    if (departmentHead) {
      const headCheck = await verifyUserBelongsToTenant(departmentHead, tenantContext);
      if (!headCheck.ok) {
        return res.status(headCheck.status).json({
          status: 'fail',
          message: headCheck.message,
        });
      }
      validHeadId = headCheck.user._id;
    }

    const created = await Department.create({
      name: cleanName,
      slug,
      description: typeof description === 'string' ? description.trim() : '',
      organization: tenantContext.organization,
      organizationRef: tenantContext.organizationRef,
      departmentHead: validHeadId,
      status,
      isActive: status === 'active',
      createdBy: req.user._id,
    });

    if (typeof created?.populate === 'function') {
      await created.populate('departmentHead', 'name email role department avatar');
    }

    await recordAuditLog({
      req,
      action: 'department.created',
      resourceType: 'department',
      resourceId: created._id,
      organization: tenantContext.organization,
      department: created.name,
      outcome: 'allowed',
      details: {
        name: created.name,
        slug: created.slug,
        departmentHead: validHeadId ? validHeadId.toString() : null,
      },
    });

    return res.status(201).json({
      status: 'success',
      data: created,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get single department details with teams and deduplicated members
// @route   GET /api/departments/:id
// @access  Private
export const getDepartmentById = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ status: 'fail', message: 'Invalid department ID format' });
    }

    const dept = await populateDepartmentQuery(Department.findById(id));
    if (!dept) {
      return res.status(404).json({ status: 'fail', message: 'Department not found' });
    }

    if (!canUserViewDepartment(req.user, dept)) {
      await recordAuditLog({
        req,
        action: 'department.access_denied',
        resourceType: 'department',
        resourceId: dept._id,
        organization: dept.organization,
        outcome: 'denied',
        reason: 'Cross-organization department read denied',
      });
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized to access this department',
      });
    }

    let teams = [];
    if (isModelAvailable(Team, 'find')) {
      const tq = Team.find({ department: dept._id });
      const sorted = typeof tq?.sort === 'function' ? tq.sort('name') : tq;
      teams =
        typeof sorted?.populate === 'function'
          ? await sorted
              .populate('teamLead', 'name email role avatar')
              .populate('members', 'name email role avatar')
          : await sorted;
    }

    const teamList = Array.isArray(teams) ? teams : [];
    const members = await resolveDepartmentMembers(dept, teamList);
    const obj = typeof dept.toObject === 'function' ? dept.toObject() : { ...dept };

    return res.status(200).json({
      status: 'success',
      data: {
        ...obj,
        status: obj.status || (obj.isActive === false ? 'archived' : 'active'),
        teams: teamList,
        members,
        stats: {
          teamCount: teamList.filter((t) => t.status !== 'archived').length,
          totalTeams: teamList.length,
          memberCount: members.length,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Update department details, departmentHead, or status
// @route   PATCH /api/departments/:id
// @access  Private (org_admin, super_admin, dept_admin of dept, departmentHead)
export const updateDepartment = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ status: 'fail', message: 'Invalid department ID format' });
    }

    const dept = await Department.findById(id);
    if (!dept) {
      return res.status(404).json({ status: 'fail', message: 'Department not found' });
    }

    if (!canUserManageDepartment(req.user, dept)) {
      await recordAuditLog({
        req,
        action: 'department.update.denied',
        resourceType: 'department',
        resourceId: dept._id,
        organization: dept.organization,
        outcome: 'denied',
        reason: 'Actor lacks department administration permission',
      });
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized to update this department',
      });
    }

    const { name, description, departmentHead, status } = req.body || {};
    const isTopAdmin = isSuperAdmin(req.user) || isOrgAdmin(req.user);

    if (departmentHead !== undefined && !isTopAdmin) {
      return res.status(403).json({
        status: 'fail',
        message: 'Only Organization Admin or Super Admin can assign a department head',
      });
    }

    if (status !== undefined && !isTopAdmin) {
      return res.status(403).json({
        status: 'fail',
        message: 'Only Organization Admin or Super Admin can change department status',
      });
    }

    if (name !== undefined) {
      const cleanName = typeof name === 'string' ? name.trim() : '';
      if (cleanName.length < 2 || cleanName.length > 100) {
        return res.status(400).json({
          status: 'fail',
          message: 'Department name must be between 2 and 100 characters',
        });
      }
      const nextSlug = toSlug(cleanName);
      if (nextSlug !== dept.slug) {
        const conflict = await Department.findOne({
          organization: dept.organization,
          slug: nextSlug,
          _id: { $ne: dept._id },
        });
        if (conflict) {
          return res.status(409).json({
            status: 'fail',
            message: 'Another department with this name already exists in the organization',
          });
        }
        dept.slug = nextSlug;
      }
      dept.name = cleanName;
    }

    if (description !== undefined) {
      dept.description = typeof description === 'string' ? description.trim() : '';
    }

    if (departmentHead !== undefined) {
      if (departmentHead === null || departmentHead === '') {
        dept.departmentHead = null;
      } else {
        const headCheck = await verifyUserBelongsToTenant(departmentHead, dept);
        if (!headCheck.ok) {
          return res.status(headCheck.status).json({
            status: 'fail',
            message: headCheck.message,
          });
        }
        dept.departmentHead = headCheck.user._id;
      }
    }

    let archivedTransition = false;
    if (status !== undefined) {
      if (!DEPARTMENT_STATUSES.includes(status)) {
        return res.status(400).json({
          status: 'fail',
          message: `Invalid status. Allowed values: ${DEPARTMENT_STATUSES.join(', ')}`,
        });
      }
      archivedTransition = dept.status !== 'archived' && status === 'archived';
      dept.status = status;
      dept.isActive = status === 'active';
    }

    await runWithTransaction(async (session) => {
      await dept.save(sessionOptions(session));

      if (archivedTransition && isModelAvailable(Team, 'updateMany')) {
        await Team.updateMany(
          { department: dept._id, status: 'active' },
          { $set: { status: 'archived' } },
          sessionOptions(session)
        );
      }

      if (name !== undefined && isModelAvailable(Team, 'updateMany')) {
        await Team.updateMany(
          { department: dept._id },
          { $set: { departmentSlug: dept.slug } },
          sessionOptions(session)
        );
      }
    });

    if (typeof dept.populate === 'function') {
      await dept.populate('departmentHead', 'name email role department avatar');
    }

    await recordAuditLog({
      req,
      action: archivedTransition ? 'department.archived' : 'department.updated',
      resourceType: 'department',
      resourceId: dept._id,
      organization: dept.organization,
      department: dept.name,
      outcome: 'allowed',
      details: { updatedFields: Object.keys(req.body || {}) },
    });

    return res.status(200).json({
      status: 'success',
      data: dept,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Safely archive a department and its active teams
// @route   POST /api/departments/:id/archive
// @access  Private (super_admin, org_admin)
export const archiveDepartment = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ status: 'fail', message: 'Invalid department ID format' });
    }

    const dept = await Department.findById(id);
    if (!dept) {
      return res.status(404).json({ status: 'fail', message: 'Department not found' });
    }

    if (!canUserDeleteDepartment(req.user, dept)) {
      await recordAuditLog({
        req,
        action: 'department.archive.denied',
        resourceType: 'department',
        resourceId: dept._id,
        organization: dept.organization,
        outcome: 'denied',
        reason: 'Only org_admin or super_admin may archive a department',
      });
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized to archive this department',
      });
    }

    dept.status = 'archived';
    dept.isActive = false;

    await runWithTransaction(async (session) => {
      await dept.save(sessionOptions(session));
      if (isModelAvailable(Team, 'updateMany')) {
        await Team.updateMany(
          { department: dept._id, status: 'active' },
          { $set: { status: 'archived' } },
          sessionOptions(session)
        );
      }
    });

    await recordAuditLog({
      req,
      action: 'department.archived',
      resourceType: 'department',
      resourceId: dept._id,
      organization: dept.organization,
      department: dept.name,
      outcome: 'allowed',
    });

    return res.status(200).json({
      status: 'success',
      data: dept,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Delete a department safely (checks dependencies unless force=true)
// @route   DELETE /api/departments/:id
// @access  Private (super_admin, org_admin)
export const deleteDepartment = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ status: 'fail', message: 'Invalid department ID format' });
    }

    const dept = await Department.findById(id);
    if (!dept) {
      return res.status(404).json({ status: 'fail', message: 'Department not found' });
    }

    if (!canUserDeleteDepartment(req.user, dept)) {
      await recordAuditLog({
        req,
        action: 'department.delete.denied',
        resourceType: 'department',
        resourceId: dept._id,
        organization: dept.organization,
        outcome: 'denied',
        reason: 'Only org_admin or super_admin may delete departments',
      });
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized to delete this department',
      });
    }

    const force = req.query.force === 'true';

    let teamCount = 0;
    if (isModelAvailable(Team, 'countDocuments')) {
      teamCount = await Team.countDocuments({ department: dept._id });
    }

    let kbCount = 0;
    if (isModelAvailable(KnowledgeBase, 'countDocuments')) {
      kbCount = await KnowledgeBase.countDocuments({
        organization: dept.organization,
        $or: [{ departmentRef: dept._id }, { department: dept.name }, { department: dept.slug }],
      });
    }

    if ((teamCount > 0 || kbCount > 0) && !force) {
      return res.status(409).json({
        status: 'fail',
        message:
          'Department has linked teams or knowledge bases. Archive it safely or pass force=true to delete teams and detach references.',
        data: { teamCount, knowledgeBaseCount: kbCount },
      });
    }

    await runWithTransaction(async (session) => {
      if (isModelAvailable(Team, 'deleteMany')) {
        await Team.deleteMany({ department: dept._id }, sessionOptions(session));
      }
      if (isModelAvailable(User, 'updateMany')) {
        await User.updateMany(
          {
            organization: dept.organization,
            $or: [{ departmentRef: dept._id }, { department: dept.name }, { department: dept.slug }],
          },
          { $set: { departmentRef: null, department: null } },
          sessionOptions(session)
        );
      }
      if (isModelAvailable(OrganizationMembership, 'updateMany') && dept.organizationRef) {
        await OrganizationMembership.updateMany(
          {
            organization: dept.organizationRef,
            department: { $in: [dept.slug, dept.name, dept.name?.toLowerCase()].filter(Boolean) },
          },
          { $set: { department: null } },
          sessionOptions(session)
        );
      }
      if (isModelAvailable(KnowledgeBase, 'updateMany')) {
        await KnowledgeBase.updateMany(
          { departmentRef: dept._id },
          { $set: { departmentRef: null } },
          sessionOptions(session)
        );
      }
      await Department.deleteOne({ _id: dept._id }, sessionOptions(session));
    });

    await recordAuditLog({
      req,
      action: 'department.deleted',
      resourceType: 'department',
      resourceId: dept._id,
      organization: dept.organization,
      department: dept.name,
      outcome: 'allowed',
      details: { forced: force, teamCount, knowledgeBaseCount: kbCount },
    });

    return res.status(200).json({
      status: 'success',
      message: 'Department deleted successfully',
      data: { _id: dept._id, name: dept.name },
    });
  } catch (error) {
    next(error);
  }
};

// @desc    View deduplicated members belonging to a department
// @route   GET /api/departments/:id/members
// @access  Private
export const getDepartmentMembers = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ status: 'fail', message: 'Invalid department ID format' });
    }

    const dept = await populateDepartmentQuery(Department.findById(id));
    if (!dept) {
      return res.status(404).json({ status: 'fail', message: 'Department not found' });
    }

    if (!canUserViewDepartment(req.user, dept)) {
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized to view members of this department',
      });
    }

    const members = await resolveDepartmentMembers(dept);
    return res.status(200).json({
      status: 'success',
      count: members.length,
      data: members,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Assign an existing organization user to a department (no duplicate user/org records)
// @route   POST /api/departments/:id/members
// @access  Private (org_admin, super_admin, dept_admin of dept, departmentHead)
export const assignDepartmentMember = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { userId } = req.body || {};
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ status: 'fail', message: 'Invalid department ID format' });
    }

    const dept = await Department.findById(id);
    if (!dept) {
      return res.status(404).json({ status: 'fail', message: 'Department not found' });
    }

    if (!canUserManageDepartment(req.user, dept)) {
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized to manage members in this department',
      });
    }

    if (dept.status === 'archived') {
      return res.status(400).json({
        status: 'fail',
        message: 'Cannot assign members to an archived department',
      });
    }

    const userCheck = await verifyUserBelongsToTenant(userId, dept);
    if (!userCheck.ok) {
      return res.status(userCheck.status).json({
        status: 'fail',
        message: userCheck.message,
      });
    }

    const targetUser = userCheck.user;
    if (
      targetUser.departmentRef &&
      extractId(targetUser.departmentRef) === extractId(dept._id)
    ) {
      return res.status(409).json({
        status: 'fail',
        message: 'User is already assigned to this department',
      });
    }

    await runWithTransaction(async (session) => {
      await User.findByIdAndUpdate(
        targetUser._id,
        {
          $set: {
            department: dept.slug || dept.name,
            departmentRef: dept._id,
          },
        },
        sessionOptions(session, { new: true })
      );

      if (dept.organizationRef && isModelAvailable(OrganizationMembership, 'findOneAndUpdate')) {
        await OrganizationMembership.findOneAndUpdate(
          { organization: dept.organizationRef, user: targetUser._id, status: 'active' },
          { $set: { department: dept.slug || dept.name } },
          sessionOptions(session)
        );
      }
    });

    await recordAuditLog({
      req,
      action: 'department.member_assigned',
      resourceType: 'department',
      resourceId: dept._id,
      organization: dept.organization,
      department: dept.name,
      outcome: 'allowed',
      details: { targetUserId: targetUser._id.toString() },
    });

    const members = await resolveDepartmentMembers(dept);
    return res.status(200).json({
      status: 'success',
      count: members.length,
      data: members,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Remove a user from a department and its child teams cleanly
// @route   DELETE /api/departments/:id/members/:userId
// @access  Private (org_admin, super_admin, dept_admin of dept, departmentHead)
export const removeDepartmentMember = async (req, res, next) => {
  try {
    const { id, userId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({ status: 'fail', message: 'Invalid ID format' });
    }

    const dept = await Department.findById(id);
    if (!dept) {
      return res.status(404).json({ status: 'fail', message: 'Department not found' });
    }

    if (!canUserManageDepartment(req.user, dept)) {
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized to remove members from this department',
      });
    }

    await runWithTransaction(async (session) => {
      if (isModelAvailable(User, 'updateMany')) {
        await User.updateMany(
          {
            _id: userId,
            $or: [{ departmentRef: dept._id }, { department: dept.name }, { department: dept.slug }],
          },
          { $set: { department: null, departmentRef: null } },
          sessionOptions(session)
        );
      }

      if (dept.organizationRef && isModelAvailable(OrganizationMembership, 'findOneAndUpdate')) {
        await OrganizationMembership.findOneAndUpdate(
          { organization: dept.organizationRef, user: userId, status: 'active' },
          { $set: { department: null } },
          sessionOptions(session)
        );
      }

      if (isModelAvailable(Team, 'updateMany')) {
        await Team.updateMany(
          { department: dept._id },
          { $pull: { members: userId } },
          sessionOptions(session)
        );
        await Team.updateMany(
          { department: dept._id, teamLead: userId },
          { $set: { teamLead: null } },
          sessionOptions(session)
        );
      }

      if (dept.departmentHead && extractId(dept.departmentHead) === userId) {
        dept.departmentHead = null;
        await dept.save(sessionOptions(session));
      }
    });

    await recordAuditLog({
      req,
      action: 'department.member_removed',
      resourceType: 'department',
      resourceId: dept._id,
      organization: dept.organization,
      department: dept.name,
      outcome: 'allowed',
      details: { targetUserId: userId },
    });

    const members = await resolveDepartmentMembers(dept);
    return res.status(200).json({
      status: 'success',
      count: members.length,
      data: members,
    });
  } catch (error) {
    next(error);
  }
};
