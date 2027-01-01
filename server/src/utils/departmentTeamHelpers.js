import mongoose from 'mongoose';
import User from '../models/User.js';
import OrganizationMembership from '../models/OrganizationMembership.js';
import { sameOrganization, isSuperAdmin } from './accessControl.js';
import { isModelAvailable, resolveUserActiveOrganization } from './organizationContext.js';

export const toSlug = (val) =>
  String(val || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);

export const extractId = (val) => {
  if (!val) return null;
  if (typeof val === 'string') return val;
  if (val._id) return val._id.toString();
  if (typeof val.toString === 'function') return val.toString();
  return null;
};

/**
 * Build MongoDB query filter matching records scoped to an organization slug or ObjectId ref.
 */
export const buildTenantFilter = (user, explicitOrg = null) => {
  if (isSuperAdmin(user) && !explicitOrg) {
    if (!user?.organization && !user?.organizationRef) {
      return {};
    }
  }

  const targetSlug = explicitOrg
    ? String(explicitOrg).trim()
    : user?.organization || null;
  const targetRef = explicitOrg ? null : user?.organizationRef || null;

  if (!targetSlug && !targetRef) {
    return { organization: '__none__' };
  }

  const clauses = [];
  if (targetRef) {
    clauses.push({ organizationRef: targetRef });
  }
  if (targetSlug) {
    clauses.push({ organization: targetSlug });
  }
  return clauses.length === 1 ? clauses[0] : { $or: clauses };
};

/**
 * Verify that `targetUserId` exists, is active, and belongs to `tenantContext`
 * WITHOUT creating or duplicating any User or Organization documents.
 */
export const verifyUserBelongsToTenant = async (targetUserId, tenantContext) => {
  if (!targetUserId || !mongoose.Types.ObjectId.isValid(targetUserId)) {
    return { ok: false, status: 400, message: 'Invalid user ID format', user: null };
  }

  const userQuery = User.findById(targetUserId);
  const targetUser =
    typeof userQuery?.select === 'function'
      ? await userQuery.select('-password')
      : await userQuery;

  if (!targetUser) {
    return { ok: false, status: 404, message: 'Target user not found', user: null };
  }

  if (targetUser.isActive === false) {
    return { ok: false, status: 400, message: 'Target user account is inactive', user: null };
  }

  const orgDoc = await resolveUserActiveOrganization(tenantContext);

  if (orgDoc && isModelAvailable(OrganizationMembership, 'findOne')) {
    const membership = await OrganizationMembership.findOne({
      organization: orgDoc._id,
      user: targetUser._id,
    });
    if (membership) {
      if (membership.status !== 'active') {
        return {
          ok: false,
          status: 403,
          message: 'User does not have an active membership in this organization',
          user: null,
        };
      }
      return { ok: true, status: 200, user: targetUser, membership };
    }
  }

  const hasUserTenant = Boolean(targetUser.organization || targetUser.organizationRef);
  if (!hasUserTenant || !sameOrganization(targetUser, tenantContext)) {
    return {
      ok: false,
      status: 403,
      message: 'Cross-organization assignment is forbidden: user belongs to another organization',
      user: null,
    };
  }

  return { ok: true, status: 200, user: targetUser, membership: null };
};

/**
 * List deduplicated safe user profiles belonging to the caller's organization.
 */
export const listEligibleTenantUsers = async (tenantContext) => {
  const seen = new Map();

  const addUser = (u) => {
    if (!u || u.isActive === false) return;
    const id = extractId(u);
    if (!id || seen.has(id)) return;
    seen.set(id, {
      _id: id,
      name: u.name || 'User',
      email: u.email || '',
      role: u.role || 'user',
      department: u.department || null,
      departmentRef: u.departmentRef ? extractId(u.departmentRef) : null,
      avatar: u.avatar || 'default-avatar.png',
    });
  };

  const orgDoc = await resolveUserActiveOrganization(tenantContext);

  if (orgDoc && isModelAvailable(OrganizationMembership, 'find')) {
    try {
      const memQuery = OrganizationMembership.find({
        organization: orgDoc._id,
        status: 'active',
      });
      const memberships =
        typeof memQuery?.populate === 'function'
          ? await memQuery.populate('user', 'name email role department departmentRef avatar isActive')
          : await memQuery;

      for (const m of Array.isArray(memberships) ? memberships : []) {
        if (m?.user && typeof m.user === 'object' && m.user.email) {
          addUser({
            ...m.user,
            role: m.role === 'owner' || m.role === 'org_admin' ? 'org_admin' : m.user.role,
            department: m.department ?? m.user.department ?? null,
          });
        }
      }
    } catch {
      // ignore if mocked minimally
    }
  }

  if (isModelAvailable(User, 'find')) {
    const filter = buildTenantFilter(tenantContext);
    const userQuery = User.find({ ...filter, isActive: true });
    const users =
      typeof userQuery?.select === 'function'
        ? await userQuery.select('name email role department departmentRef avatar isActive')
        : await userQuery;
    for (const u of Array.isArray(users) ? users : []) {
      addUser(u);
    }
  }

  return Array.from(seen.values()).sort((a, b) => a.name.localeCompare(b.name));
};
