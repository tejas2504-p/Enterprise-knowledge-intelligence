import mongoose from 'mongoose';
import Department from '../models/Department.js';
import Team, { TEAM_STATUSES } from '../models/Team.js';
import { recordAuditLog } from '../services/auditService.js';
import {
  canUserAssignTeamLead,
  canUserDeleteDepartment,
  canUserManageDepartment,
  canUserManageTeam,
  isSuperAdmin,
  sameOrganization,
} from '../utils/accessControl.js';
import {
  buildTenantFilter,
  extractId,
  toSlug,
  verifyUserBelongsToTenant,
} from '../utils/departmentTeamHelpers.js';
import { isModelAvailable } from '../utils/organizationContext.js';

const populateTeamQuery = (query) => {
  if (query && typeof query.populate === 'function') {
    return query
      .populate('department', 'name slug status organization organizationRef departmentHead')
      .populate('teamLead', 'name email role department avatar')
      .populate('members', 'name email role department avatar');
  }
  return query;
};

const populateTeamById = async (id, fallback) => {
  if (!id || !isModelAvailable(Team, 'findById')) return fallback;
  try {
    const res = await populateTeamQuery(Team.findById(id));
    return res || fallback;
  } catch {
    return fallback;
  }
};

// @desc    List teams scoped cleanly to active tenant and optional department filter
// @route   GET /api/teams  |  GET /api/departments/:departmentId/teams
// @access  Private
export const listTeams = async (req, res, next) => {
  try {
    const deptFilterId = req.params?.departmentId || req.query?.departmentId || null;

    if (deptFilterId) {
      if (!mongoose.Types.ObjectId.isValid(deptFilterId)) {
        return res.status(400).json({ status: 'fail', message: 'Invalid department ID format' });
      }
      const dept = await Department.findById(deptFilterId);
      if (!dept) {
        return res.status(404).json({ status: 'fail', message: 'Department not found' });
      }
      if (!sameOrganization(req.user, dept)) {
        return res.status(403).json({
          status: 'fail',
          message: 'Not authorized to access teams in another organization',
        });
      }
    }

    const explicitOrg =
      isSuperAdmin(req.user) && typeof req.query?.organization === 'string' && req.query.organization.trim()
        ? req.query.organization.trim()
        : null;

    const query = buildTenantFilter(req.user, explicitOrg);
    if (deptFilterId) {
      query.department = deptFilterId;
    }

    const statusParam = typeof req.query?.status === 'string' ? req.query.status.trim().toLowerCase() : null;
    if (statusParam && statusParam !== 'all' && TEAM_STATUSES.includes(statusParam)) {
      query.status = statusParam;
    } else if (!statusParam && req.query?.includeArchived !== 'true') {
      query.status = 'active';
    }

    if (typeof req.query?.search === 'string' && req.query.search.trim()) {
      const escaped = req.query.search
        .trim()
        .slice(0, 100)
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'i');
      query.$and = [{ $or: [{ name: regex }, { description: regex }] }];
    }

    const rawQuery = Team.find(query);
    const sorted = typeof rawQuery?.sort === 'function' ? rawQuery.sort('name') : rawQuery;
    const teams = await populateTeamQuery(sorted);

    const visibleTeams = (Array.isArray(teams) ? teams : []).filter((team) =>
      sameOrganization(req.user, team, team.department)
    );

    return res.status(200).json({
      status: 'success',
      count: visibleTeams.length,
      data: visibleTeams,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Create a team inside an authorized active department
// @route   POST /api/teams  |  POST /api/departments/:departmentId/teams
// @access  Private (super_admin, org_admin, dept_admin of dept, departmentHead)
export const createTeam = async (req, res, next) => {
  try {
    const departmentId = req.params?.departmentId || req.body?.department;
    const {
      name,
      description = '',
      teamLead = null,
      members = [],
      status = 'active',
    } = req.body || {};

    const cleanName = typeof name === 'string' ? name.trim() : '';
    if (cleanName.length < 2 || cleanName.length > 100) {
      return res.status(400).json({
        status: 'fail',
        message: 'Team name must be between 2 and 100 characters',
      });
    }

    if (!departmentId || !mongoose.Types.ObjectId.isValid(departmentId)) {
      return res.status(400).json({
        status: 'fail',
        message: 'Valid department ID is required',
      });
    }

    if (!TEAM_STATUSES.includes(status)) {
      return res.status(400).json({
        status: 'fail',
        message: `Invalid status. Allowed values: ${TEAM_STATUSES.join(', ')}`,
      });
    }

    const dept = await Department.findById(departmentId);
    if (!dept) {
      return res.status(404).json({ status: 'fail', message: 'Department not found' });
    }

    if (!canUserManageDepartment(req.user, dept)) {
      await recordAuditLog({
        req,
        action: 'team.create.denied',
        resourceType: 'team',
        organization: dept.organization,
        department: dept.name,
        outcome: 'denied',
        reason: 'Actor lacks department administration permissions for target department',
      });
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized to create teams in this department',
      });
    }

    if (dept.status === 'archived') {
      return res.status(400).json({
        status: 'fail',
        message: 'Cannot create a team inside an archived department',
      });
    }

    const slug = toSlug(req.body?.slug || cleanName);
    const conflict = await Team.findOne({ department: dept._id, slug });
    if (conflict) {
      return res.status(409).json({
        status: 'fail',
        message: 'A team with this name already exists in this department',
      });
    }

    // Validate teamLead and members against same-organization constraint (prevent duplicates & cross-org)
    const verifiedMemberIds = [];
    const seenMemberKeys = new Set();

    let verifiedLeadId = null;
    if (teamLead) {
      const leadCheck = await verifyUserBelongsToTenant(teamLead, dept);
      if (!leadCheck.ok) {
        return res.status(leadCheck.status).json({
          status: 'fail',
          message: leadCheck.message,
        });
      }
      verifiedLeadId = leadCheck.user._id;
      seenMemberKeys.add(verifiedLeadId.toString());
      verifiedMemberIds.push(verifiedLeadId);
    }

    const rawMembers = Array.isArray(members) ? members : [];
    for (const rawId of rawMembers) {
      const idStr = rawId ? String(rawId).trim() : '';
      if (!idStr) continue;
      if (seenMemberKeys.has(idStr)) {
        return res.status(409).json({
          status: 'fail',
          message: 'Duplicate team member assignments are not allowed',
        });
      }
      const memberCheck = await verifyUserBelongsToTenant(idStr, dept);
      if (!memberCheck.ok) {
        return res.status(memberCheck.status).json({
          status: 'fail',
          message: memberCheck.message,
        });
      }
      seenMemberKeys.add(idStr);
      verifiedMemberIds.push(memberCheck.user._id);
    }

    const created = await Team.create({
      name: cleanName,
      slug,
      description: typeof description === 'string' ? description.trim() : '',
      organization: dept.organization,
      organizationRef: dept.organizationRef || req.user.organizationRef || null,
      department: dept._id,
      departmentSlug: dept.slug,
      teamLead: verifiedLeadId,
      members: verifiedMemberIds,
      status,
      createdBy: req.user._id,
    });

    const populated = await populateTeamById(created._id, created);

    await recordAuditLog({
      req,
      action: 'team.created',
      resourceType: 'team',
      resourceId: created._id,
      organization: dept.organization,
      department: dept.name,
      outcome: 'allowed',
      details: {
        name: created.name,
        departmentId: dept._id.toString(),
        teamLead: verifiedLeadId ? verifiedLeadId.toString() : null,
        memberCount: verifiedMemberIds.length,
      },
    });

    return res.status(201).json({
      status: 'success',
      data: populated || created,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get single team details
// @route   GET /api/teams/:id
// @access  Private
export const getTeamById = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ status: 'fail', message: 'Invalid team ID format' });
    }

    const team = await populateTeamQuery(Team.findById(id));
    if (!team) {
      return res.status(404).json({ status: 'fail', message: 'Team not found' });
    }

    if (!sameOrganization(req.user, team, team.department)) {
      await recordAuditLog({
        req,
        action: 'team.access_denied',
        resourceType: 'team',
        resourceId: team._id,
        organization: team.organization,
        outcome: 'denied',
        reason: 'Cross-organization team read denied',
      });
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized to access this team',
      });
    }

    return res.status(200).json({
      status: 'success',
      data: team,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Update team metadata, department (same org), teamLead, or status
// @route   PATCH /api/teams/:id
// @access  Private (super_admin, org_admin, dept_admin of dept, departmentHead, teamLead for metadata)
export const updateTeam = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ status: 'fail', message: 'Invalid team ID format' });
    }

    const team = await Team.findById(id);
    if (!team) {
      return res.status(404).json({ status: 'fail', message: 'Team not found' });
    }

    const dept = await Department.findById(team.department);
    if (!canUserManageTeam(req.user, team, dept)) {
      await recordAuditLog({
        req,
        action: 'team.update.denied',
        resourceType: 'team',
        resourceId: team._id,
        organization: team.organization,
        outcome: 'denied',
        reason: 'Actor lacks team or department administration permissions',
      });
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized to update this team',
      });
    }

    const { name, description, department: nextDeptId, teamLead, status } = req.body || {};

    let targetDept = dept;
    if (nextDeptId !== undefined && extractId(nextDeptId) !== extractId(team.department)) {
      if (!mongoose.Types.ObjectId.isValid(nextDeptId)) {
        return res.status(400).json({ status: 'fail', message: 'Invalid target department ID' });
      }
      const nextDept = await Department.findById(nextDeptId);
      if (!nextDept) {
        return res.status(404).json({ status: 'fail', message: 'Target department not found' });
      }
      if (!sameOrganization(req.user, nextDept) || !sameOrganization(nextDept, team)) {
        return res.status(403).json({
          status: 'fail',
          message: 'Cross-organization team reassignment is forbidden',
        });
      }
      if (!canUserManageDepartment(req.user, nextDept)) {
        return res.status(403).json({
          status: 'fail',
          message: 'Not authorized to move team into target department',
        });
      }
      if (nextDept.status === 'archived') {
        return res.status(400).json({
          status: 'fail',
          message: 'Cannot move team into an archived department',
        });
      }
      targetDept = nextDept;
      team.department = nextDept._id;
      team.departmentSlug = nextDept.slug;
    }

    if (name !== undefined) {
      const cleanName = typeof name === 'string' ? name.trim() : '';
      if (cleanName.length < 2 || cleanName.length > 100) {
        return res.status(400).json({
          status: 'fail',
          message: 'Team name must be between 2 and 100 characters',
        });
      }
      const nextSlug = toSlug(cleanName);
      const conflict = await Team.findOne({
        department: targetDept._id,
        slug: nextSlug,
        _id: { $ne: team._id },
      });
      if (conflict) {
        return res.status(409).json({
          status: 'fail',
          message: 'Another team with this name already exists in the department',
        });
      }
      team.name = cleanName;
      team.slug = nextSlug;
    } else if (nextDeptId !== undefined) {
      const conflict = await Team.findOne({
        department: targetDept._id,
        slug: team.slug,
        _id: { $ne: team._id },
      });
      if (conflict) {
        return res.status(409).json({
          status: 'fail',
          message: 'A team with this name already exists in the target department',
        });
      }
    }

    if (description !== undefined) {
      team.description = typeof description === 'string' ? description.trim() : '';
    }

    if (teamLead !== undefined) {
      if (!canUserAssignTeamLead(req.user, targetDept)) {
        return res.status(403).json({
          status: 'fail',
          message: 'Only department or organization administrators can assign team leaders',
        });
      }
      if (teamLead === null || teamLead === '') {
        team.teamLead = null;
      } else {
        const leadCheck = await verifyUserBelongsToTenant(teamLead, targetDept || team);
        if (!leadCheck.ok) {
          return res.status(leadCheck.status).json({
            status: 'fail',
            message: leadCheck.message,
          });
        }
        team.teamLead = leadCheck.user._id;
        const alreadyMember = (team.members || []).some(
          (m) => extractId(m) === extractId(leadCheck.user._id)
        );
        if (!alreadyMember) {
          team.members.push(leadCheck.user._id);
        }
      }
    }

    if (status !== undefined) {
      if (!canUserManageDepartment(req.user, targetDept)) {
        return res.status(403).json({
          status: 'fail',
          message: 'Only department or organization administrators can change team status',
        });
      }
      if (!TEAM_STATUSES.includes(status)) {
        return res.status(400).json({
          status: 'fail',
          message: `Invalid status. Allowed values: ${TEAM_STATUSES.join(', ')}`,
        });
      }
      team.status = status;
    }

    await team.save();
    const updated = await populateTeamById(team._id, team);

    await recordAuditLog({
      req,
      action: 'team.updated',
      resourceType: 'team',
      resourceId: team._id,
      organization: team.organization,
      department: targetDept?.name || team.departmentSlug,
      outcome: 'allowed',
      details: { updatedFields: Object.keys(req.body || {}) },
    });

    return res.status(200).json({
      status: 'success',
      data: updated || team,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Delete or archive a team safely (never deletes User or Organization records)
// @route   DELETE /api/teams/:id
// @access  Private (super_admin, org_admin, dept_admin of dept, departmentHead)
export const deleteTeam = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ status: 'fail', message: 'Invalid team ID format' });
    }

    const team = await Team.findById(id);
    if (!team) {
      return res.status(404).json({ status: 'fail', message: 'Team not found' });
    }

    const dept = await Department.findById(team.department);
    const canDelete = dept
      ? canUserManageDepartment(req.user, dept)
      : canUserDeleteDepartment(req.user, team);

    if (!canDelete) {
      await recordAuditLog({
        req,
        action: 'team.delete.denied',
        resourceType: 'team',
        resourceId: team._id,
        organization: team.organization,
        outcome: 'denied',
        reason: 'Actor lacks permission to remove team',
      });
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized to delete this team',
      });
    }

    if (req.query.mode === 'archive') {
      team.status = 'archived';
      await team.save();
      await recordAuditLog({
        req,
        action: 'team.archived',
        resourceType: 'team',
        resourceId: team._id,
        organization: team.organization,
        department: dept?.name || team.departmentSlug,
        outcome: 'allowed',
      });
      return res.status(200).json({
        status: 'success',
        message: 'Team archived successfully',
        data: team,
      });
    }

    await Team.deleteOne({ _id: team._id });

    await recordAuditLog({
      req,
      action: 'team.deleted',
      resourceType: 'team',
      resourceId: team._id,
      organization: team.organization,
      department: dept?.name || team.departmentSlug,
      outcome: 'allowed',
      details: { name: team.name },
    });

    return res.status(200).json({
      status: 'success',
      message: 'Team deleted successfully',
      data: { _id: team._id, name: team.name },
    });
  } catch (error) {
    next(error);
  }
};

// @desc    View members of a specific team
// @route   GET /api/teams/:id/members
// @access  Private
export const getTeamMembers = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ status: 'fail', message: 'Invalid team ID format' });
    }

    const team = await populateTeamQuery(Team.findById(id));
    if (!team) {
      return res.status(404).json({ status: 'fail', message: 'Team not found' });
    }

    if (!sameOrganization(req.user, team, team.department)) {
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized to view members of this team',
      });
    }

    const leadId = extractId(team.teamLead);
    const list = (Array.isArray(team.members) ? team.members : []).map((m) => {
      const obj = typeof m?.toObject === 'function' ? m.toObject() : typeof m === 'object' ? { ...m } : { _id: m };
      return {
        ...obj,
        isTeamLead: Boolean(leadId && extractId(obj) === leadId),
      };
    });

    return res.status(200).json({
      status: 'success',
      count: list.length,
      teamLead: team.teamLead || null,
      data: list,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Add member to a team (prevents duplicate & cross-org memberships)
// @route   POST /api/teams/:id/members
// @access  Private (super_admin, org_admin, dept_admin of dept, departmentHead, teamLead)
export const addTeamMember = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { userId } = req.body || {};
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ status: 'fail', message: 'Invalid team ID format' });
    }

    const team = await Team.findById(id);
    if (!team) {
      return res.status(404).json({ status: 'fail', message: 'Team not found' });
    }

    const dept = await Department.findById(team.department);
    if (!canUserManageTeam(req.user, team, dept)) {
      await recordAuditLog({
        req,
        action: 'team.member_add.denied',
        resourceType: 'team',
        resourceId: team._id,
        organization: team.organization,
        outcome: 'denied',
        reason: 'Actor lacks permission to add team members',
      });
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized to manage members of this team',
      });
    }

    if (team.status === 'archived' || dept?.status === 'archived') {
      return res.status(400).json({
        status: 'fail',
        message: 'Cannot add members to an archived team or department',
      });
    }

    const memberCheck = await verifyUserBelongsToTenant(userId, dept || team);
    if (!memberCheck.ok) {
      return res.status(memberCheck.status).json({
        status: 'fail',
        message: memberCheck.message,
      });
    }

    const targetIdStr = extractId(memberCheck.user._id);
    const alreadyExists = (team.members || []).some((m) => extractId(m) === targetIdStr);
    if (alreadyExists) {
      return res.status(409).json({
        status: 'fail',
        message: 'User is already a member of this team',
      });
    }

    team.members.push(memberCheck.user._id);
    await team.save();

    const updated = await populateTeamQuery(Team.findById(team._id)).catch(() => team);

    await recordAuditLog({
      req,
      action: 'team.member_added',
      resourceType: 'team',
      resourceId: team._id,
      organization: team.organization,
      department: dept?.name || team.departmentSlug,
      outcome: 'allowed',
      details: { targetUserId: targetIdStr },
    });

    return res.status(200).json({
      status: 'success',
      data: updated || team,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Remove a member from a team
// @route   DELETE /api/teams/:id/members/:userId
// @access  Private (super_admin, org_admin, dept_admin of dept, departmentHead, teamLead)
export const removeTeamMember = async (req, res, next) => {
  try {
    const { id, userId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({ status: 'fail', message: 'Invalid ID format' });
    }

    const team = await Team.findById(id);
    if (!team) {
      return res.status(404).json({ status: 'fail', message: 'Team not found' });
    }

    const dept = await Department.findById(team.department);
    if (!canUserManageTeam(req.user, team, dept)) {
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized to remove members from this team',
      });
    }

    const existingIndex = (team.members || []).findIndex((m) => extractId(m) === userId);
    if (existingIndex === -1) {
      return res.status(404).json({
        status: 'fail',
        message: 'User is not a member of this team',
      });
    }

    team.members.splice(existingIndex, 1);
    if (team.teamLead && extractId(team.teamLead) === userId) {
      team.teamLead = null;
    }

    await team.save();
    const updated = await populateTeamById(team._id, team);

    await recordAuditLog({
      req,
      action: 'team.member_removed',
      resourceType: 'team',
      resourceId: team._id,
      organization: team.organization,
      department: dept?.name || team.departmentSlug,
      outcome: 'allowed',
      details: { targetUserId: userId },
    });

    return res.status(200).json({
      status: 'success',
      data: updated || team,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Assign or clear team leader (enforces same-org & dept admin permissions)
// @route   PATCH /api/teams/:id/lead
// @access  Private (super_admin, org_admin, dept_admin of dept, departmentHead)
export const assignTeamLead = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { userId } = req.body || {};
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ status: 'fail', message: 'Invalid team ID format' });
    }

    const team = await Team.findById(id);
    if (!team) {
      return res.status(404).json({ status: 'fail', message: 'Team not found' });
    }

    const dept = await Department.findById(team.department);
    if (!canUserAssignTeamLead(req.user, dept)) {
      await recordAuditLog({
        req,
        action: 'team.lead_assign.denied',
        resourceType: 'team',
        resourceId: team._id,
        organization: team.organization,
        outcome: 'denied',
        reason: 'Actor lacks department administration permission to assign team lead',
      });
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized to assign team leaders in this department',
      });
    }

    if (userId === null || userId === '') {
      team.teamLead = null;
    } else {
      const leadCheck = await verifyUserBelongsToTenant(userId, dept || team);
      if (!leadCheck.ok) {
        return res.status(leadCheck.status).json({
          status: 'fail',
          message: leadCheck.message,
        });
      }
      team.teamLead = leadCheck.user._id;
      const alreadyMember = (team.members || []).some(
        (m) => extractId(m) === extractId(leadCheck.user._id)
      );
      if (!alreadyMember) {
        team.members.push(leadCheck.user._id);
      }
    }

    await team.save();
    const updated = await populateTeamById(team._id, team);

    await recordAuditLog({
      req,
      action: 'team.lead_assigned',
      resourceType: 'team',
      resourceId: team._id,
      organization: team.organization,
      department: dept?.name || team.departmentSlug,
      outcome: 'allowed',
      details: { teamLeadId: team.teamLead ? team.teamLead.toString() : null },
    });

    return res.status(200).json({
      status: 'success',
      data: updated || team,
    });
  } catch (error) {
    next(error);
  }
};
