import mongoose from 'mongoose';
import User from '../models/User.js';
import Organization from '../models/Organization.js';
import Department from '../models/Department.js';
import AuditLog from '../models/AuditLog.js';
import {
  canAdminManageUser,
  isDeptAdmin,
  isOrgAdmin,
  isSuperAdmin,
  normalizeRole,
  ROLES,
} from '../utils/accessControl.js';
import { recordAuditLog } from '../services/auditService.js';
import { runRbacCompatibilityMigration } from '../utils/rbacMigration.js';

const toSlug = (val) =>
  String(val || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'default';

const ALLOWED_INPUT_ROLES = new Set([
  'super_admin',
  'org_admin',
  'dept_admin',
  'user',
  'admin',
]);

// @desc    List users scoped cleanly by administrator role
// @route   GET /api/admin/users
// @access  Private (super_admin, org_admin, dept_admin)
export const listUsers = async (req, res, next) => {
  try {
    const query = {};
    if (isSuperAdmin(req.user)) {
      if (typeof req.query.organization === 'string' && req.query.organization.trim()) {
        query.organization = req.query.organization.trim();
      }
      if (typeof req.query.department === 'string' && req.query.department.trim()) {
        query.department = req.query.department.trim();
      }
    } else if (isOrgAdmin(req.user)) {
      query.organization = req.user.organization || null;
      if (typeof req.query.department === 'string' && req.query.department.trim()) {
        query.department = req.query.department.trim();
      }
    } else if (isDeptAdmin(req.user)) {
      query.organization = req.user.organization || null;
      query.department = req.user.department || '__none__';
    } else {
      return res.status(403).json({ status: 'fail', message: 'Not authorized to list users' });
    }

    const users = await User.find(query)
      .select('-password')
      .sort('-createdAt')
      .limit(100);

    res.status(200).json({
      status: 'success',
      count: users.length,
      data: users,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Update a user's RBAC role, department, organization, active flag, or extra permissions
// @route   PATCH /api/admin/users/:id/role
// @access  Private (super_admin, org_admin, dept_admin scoped)
export const updateUserRoleAndPermissions = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ status: 'fail', message: 'Invalid User ID format' });
    }

    const targetUser = await User.findById(id).select('-password');
    if (!targetUser) {
      return res.status(404).json({ status: 'fail', message: 'User not found' });
    }

    const { role, department, organization, isActive, extraPermissions } = req.body || {};

    if (role !== undefined && !ALLOWED_INPUT_ROLES.has(role)) {
      return res.status(400).json({
        status: 'fail',
        message: `Invalid role "${role}". Allowed: super_admin, org_admin, dept_admin, user`,
      });
    }

    const normalizedNewRole = role !== undefined ? normalizeRole(role) : null;
    const allowed = canAdminManageUser(req.user, targetUser, {
      newRole: normalizedNewRole,
      newOrganization: organization,
    });

    if (!allowed) {
      await recordAuditLog({
        req,
        action: 'user.role_update_denied',
        resourceType: 'user',
        resourceId: targetUser._id,
        organization: targetUser.organization || req.user.organization,
        outcome: 'denied',
        reason: 'Actor lacks privilege or tenant scope to update target user role/org',
        details: { attemptedRole: role, attemptedOrganization: organization },
      });
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized to modify permissions or role for this user',
      });
    }

    const previousState = {
      role: targetUser.role,
      department: targetUser.department,
      organization: targetUser.organization,
      isActive: targetUser.isActive,
    };

    if (normalizedNewRole !== null) {
      targetUser.role = normalizedNewRole;
    }
    if (department !== undefined) {
      const nextDept = department ? String(department).trim() : null;
      if (isDeptAdmin(req.user) && nextDept !== (req.user.department || null)) {
        return res.status(403).json({
          status: 'fail',
          message: 'Department Admin cannot reassign a user to another department',
        });
      }
      targetUser.department = nextDept;
    }
    if (organization !== undefined && isSuperAdmin(req.user)) {
      targetUser.organization = organization ? String(organization).trim() : null;
    }
    if (isActive !== undefined && typeof isActive === 'boolean') {
      targetUser.isActive = isActive;
    }
    if (Array.isArray(extraPermissions)) {
      if (!isSuperAdmin(req.user) && !isOrgAdmin(req.user)) {
        return res.status(403).json({
          status: 'fail',
          message: 'Not authorized to grant extra permissions',
        });
      }
      targetUser.extraPermissions = extraPermissions
        .filter((p) => typeof p === 'string' && p.trim())
        .map((p) => p.trim())
        .slice(0, 25);
    }

    await targetUser.save();

    await recordAuditLog({
      req,
      action: 'user.role_updated',
      resourceType: 'user',
      resourceId: targetUser._id,
      organization: targetUser.organization || req.user.organization,
      department: targetUser.department || req.user.department,
      outcome: 'allowed',
      details: {
        previous: previousState,
        updated: {
          role: targetUser.role,
          department: targetUser.department,
          organization: targetUser.organization,
          isActive: targetUser.isActive,
        },
      },
    });

    res.status(200).json({
      status: 'success',
      data: targetUser,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Create a tenant organization (Super Admin only)
// @route   POST /api/admin/organizations
// @access  Private (super_admin)
export const createOrganization = async (req, res, next) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({
        status: 'fail',
        message: 'Only Super Admin can create organizations',
      });
    }

    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const slug = toSlug(req.body?.slug || name);
    const description = typeof req.body?.description === 'string' ? req.body.description.trim() : '';

    if (!name) {
      return res.status(400).json({ status: 'fail', message: 'Organization name is required' });
    }

    const existing = await Organization.findOne({ slug });
    if (existing) {
      return res.status(400).json({ status: 'fail', message: 'Organization slug already exists' });
    }

    const org = await Organization.create({
      name,
      slug,
      description,
      createdBy: req.user._id,
    });

    await recordAuditLog({
      req,
      action: 'organization.created',
      resourceType: 'organization',
      resourceId: org._id,
      organization: org.slug,
      outcome: 'allowed',
      details: { name: org.name, slug: org.slug },
    });

    res.status(201).json({ status: 'success', data: org });
  } catch (error) {
    next(error);
  }
};

// @desc    List organizations visible to actor
// @route   GET /api/admin/organizations
// @access  Private (super_admin, org_admin)
export const listOrganizations = async (req, res, next) => {
  try {
    const query = isSuperAdmin(req.user)
      ? {}
      : { slug: req.user.organization ? toSlug(req.user.organization) : '__none__' };
    const orgs = await Organization.find(query).sort('name');
    res.status(200).json({ status: 'success', count: orgs.length, data: orgs });
  } catch (error) {
    next(error);
  }
};

// @desc    Create a department within an organization
// @route   POST /api/admin/departments
// @access  Private (super_admin, org_admin)
export const createDepartment = async (req, res, next) => {
  try {
    if (!isSuperAdmin(req.user) && !isOrgAdmin(req.user)) {
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized to create departments',
      });
    }

    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const requestedOrg =
      typeof req.body?.organization === 'string' && req.body.organization.trim()
        ? req.body.organization.trim()
        : null;

    if (!name) {
      return res.status(400).json({ status: 'fail', message: 'Department name is required' });
    }

    const targetOrg = isSuperAdmin(req.user)
      ? requestedOrg || req.user.organization
      : req.user.organization;

    if (!targetOrg) {
      return res.status(400).json({
        status: 'fail',
        message: 'Organization is required for department creation',
      });
    }

    if (!isSuperAdmin(req.user) && requestedOrg && requestedOrg !== req.user.organization) {
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized to create departments in another organization',
      });
    }

    const slug = toSlug(req.body?.slug || name);
    const existing = await Department.findOne({ organization: targetOrg, slug });
    if (existing) {
      return res.status(400).json({
        status: 'fail',
        message: 'Department already exists in this organization',
      });
    }

    const dept = await Department.create({
      name,
      slug,
      organization: targetOrg,
      description: typeof req.body?.description === 'string' ? req.body.description.trim() : '',
      createdBy: req.user._id,
    });

    await recordAuditLog({
      req,
      action: 'department.created',
      resourceType: 'department',
      resourceId: dept._id,
      organization: targetOrg,
      department: dept.name,
      outcome: 'allowed',
      details: { name: dept.name, slug: dept.slug },
    });

    res.status(201).json({ status: 'success', data: dept });
  } catch (error) {
    next(error);
  }
};

// @desc    List departments scoped by actor's role & tenant
// @route   GET /api/admin/departments
// @access  Private (super_admin, org_admin, dept_admin, user)
export const listDepartments = async (req, res, next) => {
  try {
    const query = {};
    if (!isSuperAdmin(req.user)) {
      query.organization = req.user.organization || null;
      if (isDeptAdmin(req.user) && req.user.department) {
        query.name = req.user.department;
      }
    } else if (req.query.organization) {
      query.organization = req.query.organization;
    }

    const depts = await Department.find(query).sort('name');
    res.status(200).json({ status: 'success', count: depts.length, data: depts });
  } catch (error) {
    next(error);
  }
};

// @desc    Retrieve audit trail logs scoped cleanly to actor's role & tenant boundary
// @route   GET /api/admin/audit-logs
// @access  Private (super_admin, org_admin, dept_admin)
export const listAuditLogs = async (req, res, next) => {
  try {
    const query = {};
    if (isSuperAdmin(req.user)) {
      if (typeof req.query.organization === 'string' && req.query.organization.trim()) {
        query.organization = req.query.organization.trim();
      }
      if (typeof req.query.department === 'string' && req.query.department.trim()) {
        query.department = req.query.department.trim();
      }
    } else if (isOrgAdmin(req.user)) {
      query.organization = req.user.organization || null;
      if (typeof req.query.department === 'string' && req.query.department.trim()) {
        query.department = req.query.department.trim();
      }
    } else if (isDeptAdmin(req.user)) {
      query.organization = req.user.organization || null;
      query.department = req.user.department || '__none__';
    } else {
      return res.status(403).json({ status: 'fail', message: 'Not authorized to view audit logs' });
    }

    if (typeof req.query.action === 'string' && req.query.action.trim()) {
      query.action = req.query.action.trim();
    }
    if (typeof req.query.resourceType === 'string' && req.query.resourceType.trim()) {
      query.resourceType = req.query.resourceType.trim();
    }
    if (typeof req.query.outcome === 'string' && req.query.outcome.trim()) {
      query.outcome = req.query.outcome.trim();
    }

    const limit = Math.min(200, Math.max(1, Number.parseInt(req.query.limit || '50', 10) || 50));
    const logs = await AuditLog.find(query).sort('-createdAt').limit(limit);

    res.status(200).json({
      status: 'success',
      count: logs.length,
      data: logs,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Run idempotent legacy RBAC compatibility migration (Super Admin only)
// @route   POST /api/admin/migrate-rbac
// @access  Private (super_admin)
export const triggerRbacMigration = async (req, res, next) => {
  try {
    if (!isSuperAdmin(req.user)) {
      return res.status(403).json({
        status: 'fail',
        message: 'Only Super Admin can run RBAC migrations',
      });
    }

    const summary = await runRbacCompatibilityMigration({
      mapLegacyAdmin: req.body?.mapLegacyAdmin !== false,
      defaultOrganization:
        typeof req.body?.defaultOrganization === 'string' && req.body.defaultOrganization.trim()
          ? req.body.defaultOrganization.trim()
          : null,
      includeOrganizationBackfill: Boolean(req.body?.includeOrganizationBackfill),
    });

    await recordAuditLog({
      req,
      action: 'rbac.migration_executed',
      resourceType: 'organization',
      organization: req.user.organization,
      outcome: 'allowed',
      details: summary,
    });

    res.status(200).json({ status: 'success', data: summary });
  } catch (error) {
    next(error);
  }
};
