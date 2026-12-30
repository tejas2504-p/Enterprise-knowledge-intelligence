import mongoose from 'mongoose';
import Organization, { mergeOrganizationSettings } from '../models/Organization.js';
import OrganizationMembership from '../models/OrganizationMembership.js';
import {
  isOrganizationActive,
  isSuperAdmin,
  mapMembershipRoleToUserRole,
  normalizeRole,
  ROLES,
} from './accessControl.js';
import { recordAuditLog } from '../services/auditService.js';

export const isModelAvailable = (Model, method = 'findOne') =>
  Boolean(
    Model &&
      typeof Model[method] === 'function' &&
      (mongoose.connection?.readyState === 1 || Model[method].mock)
  );

export const findOrganizationByIdentifier = async (identifier) => {
  if (!identifier) return null;
  const raw = String(identifier).trim();
  if (!raw) return null;

  if (mongoose.isValidObjectId(raw) && isModelAvailable(Organization, 'findById')) {
    const byId = await Organization.findById(raw);
    if (byId) return byId;
  }

  if (isModelAvailable(Organization, 'findOne')) {
    const lower = raw.toLowerCase();
    const bySlugOrName = await Organization.findOne({
      $or: [{ slug: lower }, { name: raw }],
    });
    if (bySlugOrName) return bySlugOrName;
  }

  return null;
};

/**
 * Resolve Organization record for the user's current active tenant context (if DB or mock available).
 */
export const resolveUserActiveOrganization = async (user) => {
  if (!user) return null;
  if (user.organizationRef) {
    const byRef = await findOrganizationByIdentifier(user.organizationRef);
    if (byRef) return byRef;
  }
  if (user.organization) {
    return findOrganizationByIdentifier(user.organization);
  }
  return null;
};

export const getEffectiveOrgSettings = (org) => {
  return mergeOrganizationSettings(org?.settings || {}, {});
};

/**
 * Verify that `user` is permitted to access / operate inside `orgIdentifier` via verified DB membership.
 * Never trusts client-supplied organization IDs or roles without a live membership / super_admin check.
 */
export const verifyUserOrganizationAccess = async (
  user,
  orgIdentifier,
  { req = null, requireActive = true, auditOnDeny = true, action = 'organization.access' } = {}
) => {
  const org = await findOrganizationByIdentifier(orgIdentifier);
  if (!org) {
    return {
      allowed: false,
      status: 404,
      message: 'Organization not found',
      organization: null,
      membership: null,
      effectiveRole: null,
    };
  }

  const active = isOrganizationActive(org);
  if (requireActive && !active && !isSuperAdmin(user)) {
    if (auditOnDeny) {
      await recordAuditLog({
        req,
        actor: user,
        action: `${action}.denied`,
        resourceType: 'organization',
        resourceId: org._id,
        organization: org.slug || org.name,
        outcome: 'denied',
        reason: `Organization is ${org.status || 'inactive'}`,
      });
    }
    return {
      allowed: false,
      status: 403,
      message: 'Organization is suspended or archived',
      organization: org,
      membership: null,
      effectiveRole: null,
    };
  }

  if (isSuperAdmin(user)) {
    return {
      allowed: true,
      status: 200,
      message: 'Allowed',
      organization: org,
      membership: null,
      effectiveRole: ROLES.SUPER_ADMIN,
    };
  }

  if (!isModelAvailable(OrganizationMembership, 'findOne')) {
    return {
      allowed: false,
      status: 403,
      message: 'Not authorized to access this organization',
      organization: org,
      membership: null,
      effectiveRole: null,
    };
  }

  const membership = await OrganizationMembership.findOne({
    organization: org._id,
    user: user._id,
  });

  if (!membership || membership.status !== 'active') {
    if (auditOnDeny) {
      await recordAuditLog({
        req,
        actor: user,
        action: `${action}.denied`,
        resourceType: 'organization',
        resourceId: org._id,
        organization: org.slug || org.name,
        outcome: 'denied',
        reason: membership
          ? `Membership status is ${membership.status}`
          : 'User is not a member of the target organization',
      });
    }
    return {
      allowed: false,
      status: 403,
      message: 'Not authorized: active membership required for this organization',
      organization: org,
      membership: membership || null,
      effectiveRole: null,
    };
  }

  return {
    allowed: true,
    status: 200,
    message: 'Allowed',
    organization: org,
    membership,
    effectiveRole: mapMembershipRoleToUserRole(membership.role),
  };
};

/**
 * List active organization workspaces attached to a user (safe in disconnected unit tests).
 */
export const getUserOrganizationWorkspaces = async (user) => {
  if (!user?._id || !isModelAvailable(OrganizationMembership, 'find')) {
    return [];
  }

  try {
    const query = OrganizationMembership.find({
      user: user._id,
      status: 'active',
    });
    const memberships =
      typeof query?.populate === 'function'
        ? await query.populate('organization', 'name slug description logo domain status isActive settings owner')
        : await query;

    if (!Array.isArray(memberships)) return [];

    return memberships
      .filter((m) => m?.organization)
      .map((m) => {
        const org = m.organization;
        const orgIdStr = org?._id ? org._id.toString() : String(org);
        const orgSlug = org?.slug || m.organizationSlug || null;
        const isCurrent =
          (user.organizationRef && org?._id && user.organizationRef.toString() === orgIdStr) ||
          (user.organization && orgSlug && user.organization === orgSlug);

        return {
          _id: orgIdStr,
          name: org?.name || orgSlug,
          slug: orgSlug,
          logo: org?.logo || '',
          status: org?.status || (org?.isActive === false ? 'suspended' : 'active'),
          membershipRole: m.role,
          effectiveRole: isSuperAdmin(user) ? ROLES.SUPER_ADMIN : mapMembershipRoleToUserRole(m.role),
          department: m.department ?? user.department ?? null,
          isCurrent: Boolean(isCurrent),
        };
      });
  } catch {
    return [];
  }
};

export const applyTenantContextToRequestUser = (user, organization, membership = null) => {
  if (!user || !organization) return;
  user.organization = organization.slug || organization.name;
  user.organizationRef = organization._id;

  if (!isSuperAdmin(user) && membership) {
    user.role = mapMembershipRoleToUserRole(membership.role);
    if (membership.department !== undefined && membership.department !== null) {
      user.department = membership.department;
    }
  } else if (normalizeRole(user.role) === ROLES.SUPER_ADMIN) {
    user.role = ROLES.SUPER_ADMIN;
  }
};
