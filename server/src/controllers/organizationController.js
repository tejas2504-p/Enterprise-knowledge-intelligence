import mongoose from 'mongoose';
import Organization, {
  ORGANIZATION_STATUSES,
  mergeOrganizationSettings,
} from '../models/Organization.js';
import OrganizationMembership, {
  ORGANIZATION_MEMBERSHIP_ROLES,
  ORGANIZATION_MEMBERSHIP_STATUSES,
} from '../models/OrganizationMembership.js';
import User from '../models/User.js';
import KnowledgeBase from '../models/KnowledgeBase.js';
import Document from '../models/Document.js';
import Conversation from '../models/Conversation.js';
import Message from '../models/Message.js';
import Department from '../models/Department.js';
import { deleteKnowledgeBaseFromAI } from '../services/aiServiceClient.js';
import { recordAuditLog } from '../services/auditService.js';
import {
  isOrganizationActive,
  isSuperAdmin,
  mapMembershipRoleToUserRole,
  ROLES,
} from '../utils/accessControl.js';
import { runWithTransaction, sessionCreate, sessionOptions } from '../utils/dbTransaction.js';
import { toOrgSlug } from '../utils/orgMigration.js';
import {
  findOrganizationByIdentifier,
  getEffectiveOrgSettings,
  getUserOrganizationWorkspaces,
  isModelAvailable,
  verifyUserOrganizationAccess,
} from '../utils/organizationContext.js';

const SAFE_DOMAIN_REGEX =
  /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/i;

const isSafeLogoUrl = (logo) => {
  if (logo === undefined || logo === null || logo === '') return true;
  if (typeof logo !== 'string') return false;
  const trimmed = logo.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('/')) return !trimmed.startsWith('//');
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
};

const validateAndSanitizeSettings = (rawSettings) => {
  if (rawSettings === undefined) return { valid: true, value: undefined };
  if (!rawSettings || typeof rawSettings !== 'object' || Array.isArray(rawSettings)) {
    return { valid: false, message: 'Organization settings must be an object' };
  }

  const out = {};
  if (rawSettings.defaultKbVisibility !== undefined) {
    if (!['private', 'department', 'organization'].includes(rawSettings.defaultKbVisibility)) {
      return { valid: false, message: 'Invalid defaultKbVisibility setting' };
    }
    out.defaultKbVisibility = rawSettings.defaultKbVisibility;
  }
  if (rawSettings.allowMemberKbCreation !== undefined) {
    out.allowMemberKbCreation = Boolean(rawSettings.allowMemberKbCreation);
  }
  if (rawSettings.maxDocumentSizeMb !== undefined) {
    const num = Number(rawSettings.maxDocumentSizeMb);
    if (!Number.isFinite(num) || num < 1 || num > 250) {
      return { valid: false, message: 'maxDocumentSizeMb must be between 1 and 250' };
    }
    out.maxDocumentSizeMb = Math.round(num);
  }
  if (rawSettings.allowedFileTypes !== undefined) {
    if (!Array.isArray(rawSettings.allowedFileTypes) || rawSettings.allowedFileTypes.length === 0) {
      return { valid: false, message: 'allowedFileTypes must be a non-empty array' };
    }
    const cleanTypes = [
      ...new Set(
        rawSettings.allowedFileTypes
          .filter((t) => typeof t === 'string' && /^[a-z0-9]{1,12}$/i.test(t.trim()))
          .map((t) => t.trim().toLowerCase())
      ),
    ];
    if (cleanTypes.length === 0) {
      return { valid: false, message: 'allowedFileTypes contains no valid extensions' };
    }
    out.allowedFileTypes = cleanTypes;
  }
  if (rawSettings.ragTopK !== undefined) {
    const num = Number(rawSettings.ragTopK);
    if (!Number.isInteger(num) || num < 1 || num > 30) {
      return { valid: false, message: 'ragTopK must be an integer between 1 and 30' };
    }
    out.ragTopK = num;
  }
  if (rawSettings.ragSimilarityThreshold !== undefined) {
    const num = Number(rawSettings.ragSimilarityThreshold);
    if (!Number.isFinite(num) || num < 0 || num > 1) {
      return { valid: false, message: 'ragSimilarityThreshold must be between 0 and 1' };
    }
    out.ragSimilarityThreshold = num;
  }
  if (rawSettings.enableHybridSearch !== undefined) {
    out.enableHybridSearch = Boolean(rawSettings.enableHybridSearch);
  }
  if (rawSettings.enableReranking !== undefined) {
    out.enableReranking = Boolean(rawSettings.enableReranking);
  }
  if (rawSettings.enableQueryUnderstanding !== undefined) {
    out.enableQueryUnderstanding = Boolean(rawSettings.enableQueryUnderstanding);
  }
  if (rawSettings.retentionDays !== undefined) {
    const num = Number(rawSettings.retentionDays);
    if (!Number.isInteger(num) || num < 1 || num > 3650) {
      return { valid: false, message: 'retentionDays must be an integer between 1 and 3650' };
    }
    out.retentionDays = num;
  }
  return { valid: true, value: out };
};

const isOrgManager = (user, membership) => {
  if (isSuperAdmin(user)) return true;
  return Boolean(
    membership &&
      membership.status === 'active' &&
      (membership.role === 'owner' || membership.role === 'org_admin')
  );
};

const buildTenantMatchFilter = (org) => ({
  $or: [{ organizationRef: org._id }, { organization: org.slug }, { organization: org.name }],
});

const reassignUserFallbackWorkspace = async (userId, session = null) => {
  const userDoc = await User.findById(userId, null, sessionOptions(session));
  if (!userDoc) return null;

  let nextMembership = null;
  if (isModelAvailable(OrganizationMembership, 'findOne')) {
    nextMembership = await OrganizationMembership.findOne(
      { user: userId, status: 'active' },
      null,
      sessionOptions(session)
    );
  }

  if (nextMembership) {
    const nextOrg = await Organization.findById(
      nextMembership.organization,
      null,
      sessionOptions(session)
    );
    if (nextOrg && isOrganizationActive(nextOrg)) {
      userDoc.organization = nextOrg.slug || nextOrg.name;
      userDoc.organizationRef = nextOrg._id;
      if (!isSuperAdmin(userDoc)) {
        userDoc.role = mapMembershipRoleToUserRole(nextMembership.role);
        userDoc.department = nextMembership.department ?? null;
      }
      await userDoc.save(sessionOptions(session));
      return userDoc;
    }
  }

  userDoc.organization = null;
  userDoc.organizationRef = null;
  userDoc.department = null;
  if (!isSuperAdmin(userDoc)) {
    userDoc.role = ROLES.USER;
  }
  await userDoc.save(sessionOptions(session));
  return userDoc;
};

// @desc    Create a new organization and owner membership
// @route   POST /api/organizations
// @access  Private
export const createOrganization = async (req, res, next) => {
  try {
    const {
      name,
      slug: rawSlug,
      description = '',
      logo = '',
      domain,
      settings,
      switchOnCreate = true,
    } = req.body;

    if (!name || typeof name !== 'string' || name.trim().length < 2) {
      return res.status(400).json({
        status: 'fail',
        message: 'Organization name must be at least 2 characters long',
      });
    }

    if (!isSafeLogoUrl(logo)) {
      return res.status(400).json({
        status: 'fail',
        message: 'Logo must be a valid http(s) URL or relative path',
      });
    }

    let cleanDomain;
    if (domain !== undefined && domain !== null && String(domain).trim() !== '') {
      const normalizedDomain = String(domain).trim().toLowerCase();
      if (!SAFE_DOMAIN_REGEX.test(normalizedDomain)) {
        return res.status(400).json({
          status: 'fail',
          message: 'Invalid organization domain format',
        });
      }
      cleanDomain = normalizedDomain;
    }

    const settingsValidation = validateAndSanitizeSettings(settings);
    if (!settingsValidation.valid) {
      return res.status(400).json({
        status: 'fail',
        message: settingsValidation.message,
      });
    }

    const cleanName = name.trim();
    const slug = toOrgSlug(rawSlug || cleanName);

    const existingConflict = await Organization.findOne(
      cleanDomain
        ? { $or: [{ slug }, { domain: cleanDomain }] }
        : { slug }
    );
    if (existingConflict) {
      return res.status(409).json({
        status: 'fail',
        message:
          cleanDomain && existingConflict.domain === cleanDomain
            ? 'An organization with this domain already exists'
            : 'An organization with this slug already exists',
      });
    }

    const previousUserSnapshot = {
      organization: req.user.organization ?? null,
      organizationRef: req.user.organizationRef ?? null,
      role: req.user.role,
      department: req.user.department ?? null,
    };

    let createdOrg = null;
    let createdMembership = null;
    let userWorkspaceUpdated = false;

    await runWithTransaction(
      async (session) => {
        createdOrg = await sessionCreate(
          Organization,
          {
            name: cleanName,
            slug,
            description: typeof description === 'string' ? description.trim() : '',
            logo: typeof logo === 'string' ? logo.trim() : '',
            ...(cleanDomain ? { domain: cleanDomain } : {}),
            owner: req.user._id,
            createdBy: req.user._id,
            status: 'active',
            isActive: true,
            settings: mergeOrganizationSettings({}, settingsValidation.value || {}),
          },
          session
        );

        createdMembership = await sessionCreate(
          OrganizationMembership,
          {
            organization: createdOrg._id,
            organizationSlug: createdOrg.slug || slug,
            user: req.user._id,
            role: 'owner',
            department: null,
            status: 'active',
            invitedBy: req.user._id,
          },
          session
        );

        if (switchOnCreate !== false) {
          const updateFields = {
            organization: createdOrg.slug || slug,
            organizationRef: createdOrg._id,
          };
          if (!isSuperAdmin(req.user)) {
            updateFields.role = ROLES.ORG_ADMIN;
            updateFields.department = null;
          }
          await User.findByIdAndUpdate(
            req.user._id,
            { $set: updateFields },
            sessionOptions(session, { new: true })
          );
          userWorkspaceUpdated = true;
        }
      },
      async () => {
        // Compensation rollback if standalone Mongo failed after partial writes
        if (createdMembership?._id) {
          await OrganizationMembership.deleteOne({ _id: createdMembership._id }).catch(() => {});
        }
        if (createdOrg?._id) {
          await Organization.deleteOne({ _id: createdOrg._id }).catch(() => {});
        }
        if (userWorkspaceUpdated) {
          await User.findByIdAndUpdate(req.user._id, {
            $set: previousUserSnapshot,
          }).catch(() => {});
        }
      }
    );

    await recordAuditLog({
      req,
      action: 'organization.created',
      resourceType: 'organization',
      resourceId: createdOrg?._id,
      organization: createdOrg?.slug || slug,
      outcome: 'allowed',
      details: { name: cleanName, slug, domain: cleanDomain || null },
    });

    return res.status(201).json({
      status: 'success',
      data: {
        organization: createdOrg,
        membership: createdMembership,
        activeOrganization:
          switchOnCreate !== false ? createdOrg.slug || slug : req.user.organization || null,
      },
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get organizations accessible to the authenticated user
// @route   GET /api/organizations
// @access  Private
export const getOrganizations = async (req, res, next) => {
  try {
    if (isSuperAdmin(req.user)) {
      const filter = {};
      if (req.query.status && ORGANIZATION_STATUSES.includes(req.query.status)) {
        filter.status = req.query.status;
      } else if (req.query.includeArchived !== 'true') {
        filter.status = { $ne: 'archived' };
      }

      const orgs = await Organization.find(filter).sort({ createdAt: -1 });
      const items = (Array.isArray(orgs) ? orgs : []).map((org) => {
        const obj = typeof org.toObject === 'function' ? org.toObject() : { ...org };
        const isCurrent =
          (req.user.organizationRef &&
            obj._id &&
            req.user.organizationRef.toString() === obj._id.toString()) ||
          (req.user.organization && obj.slug === req.user.organization);
        return {
          ...obj,
          settings: getEffectiveOrgSettings(obj),
          membershipRole: 'super_admin',
          isCurrent: Boolean(isCurrent),
        };
      });

      return res.status(200).json({
        status: 'success',
        count: items.length,
        activeOrganization: req.user.organization || null,
        activeOrganizationRef: req.user.organizationRef || null,
        data: items,
      });
    }

    const membershipsQuery = OrganizationMembership.find({
      user: req.user._id,
      status: 'active',
    });
    const memberships =
      typeof membershipsQuery?.populate === 'function'
        ? await membershipsQuery.populate('organization')
        : await membershipsQuery;

    const results = [];
    const seenIds = new Set();

    for (const m of Array.isArray(memberships) ? memberships : []) {
      const org = m?.organization?._id
        ? m.organization
        : m?.organization
          ? await findOrganizationByIdentifier(m.organization)
          : null;
      if (!org) continue;
      if (org.status === 'archived' && req.query.includeArchived !== 'true') continue;

      const obj = typeof org.toObject === 'function' ? org.toObject() : { ...org };
      const idStr = obj._id?.toString();
      if (idStr) seenIds.add(idStr);

      const isCurrent =
        (req.user.organizationRef && idStr && req.user.organizationRef.toString() === idStr) ||
        (req.user.organization && (obj.slug === req.user.organization || obj.name === req.user.organization));

      results.push({
        ...obj,
        settings: getEffectiveOrgSettings(obj),
        membershipRole: m.role,
        membershipStatus: m.status,
        department: m.department ?? null,
        isCurrent: Boolean(isCurrent),
      });
    }

    return res.status(200).json({
      status: 'success',
      count: results.length,
      activeOrganization: req.user.organization || null,
      activeOrganizationRef: req.user.organizationRef || null,
      data: results,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get single organization details (active members or super_admin only)
// @route   GET /api/organizations/:id
// @access  Private
export const getOrganizationById = async (req, res, next) => {
  try {
    const verification = await verifyUserOrganizationAccess(req.user, req.params.id, {
      req,
      requireActive: false,
      auditOnDeny: true,
      action: 'organization.read',
    });

    if (!verification.allowed) {
      return res.status(verification.status).json({
        status: 'fail',
        message: verification.message,
      });
    }

    const org = verification.organization;
    const obj = typeof org.toObject === 'function' ? org.toObject() : { ...org };

    return res.status(200).json({
      status: 'success',
      data: {
        ...obj,
        settings: getEffectiveOrgSettings(obj),
        membershipRole: verification.membership?.role || (isSuperAdmin(req.user) ? 'super_admin' : null),
        effectiveRole: verification.effectiveRole,
      },
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Update organization metadata, status, or tenant settings
// @route   PATCH /api/organizations/:id
// @access  Private (owner, org_admin, super_admin)
export const updateOrganization = async (req, res, next) => {
  try {
    const verification = await verifyUserOrganizationAccess(req.user, req.params.id, {
      req,
      requireActive: false,
      auditOnDeny: true,
      action: 'organization.update',
    });

    if (!verification.allowed) {
      return res.status(verification.status).json({
        status: 'fail',
        message: verification.message,
      });
    }

    if (!isOrgManager(req.user, verification.membership)) {
      await recordAuditLog({
        req,
        action: 'organization.update.denied',
        resourceType: 'organization',
        resourceId: verification.organization._id,
        organization: verification.organization.slug,
        outcome: 'denied',
        reason: 'Only organization owner, org_admin, or super_admin may update organization settings',
      });
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized to update this organization',
      });
    }

    const org = verification.organization;
    const { name, description, logo, domain, status, settings } = req.body;

    if (name !== undefined) {
      if (typeof name !== 'string' || name.trim().length < 2) {
        return res.status(400).json({
          status: 'fail',
          message: 'Organization name must be at least 2 characters long',
        });
      }
      org.name = name.trim();
    }

    if (description !== undefined) {
      org.description = typeof description === 'string' ? description.trim() : '';
    }

    if (logo !== undefined) {
      if (!isSafeLogoUrl(logo)) {
        return res.status(400).json({
          status: 'fail',
          message: 'Logo must be a valid http(s) URL or relative path',
        });
      }
      org.logo = typeof logo === 'string' ? logo.trim() : '';
    }

    if (domain !== undefined) {
      if (domain === null || String(domain).trim() === '') {
        org.domain = undefined;
      } else {
        const cleanDomain = String(domain).trim().toLowerCase();
        if (!SAFE_DOMAIN_REGEX.test(cleanDomain)) {
          return res.status(400).json({
            status: 'fail',
            message: 'Invalid organization domain format',
          });
        }
        const duplicateDomain = await Organization.findOne({
          domain: cleanDomain,
          _id: { $ne: org._id },
        });
        if (duplicateDomain) {
          return res.status(409).json({
            status: 'fail',
            message: 'This domain is already assigned to another organization',
          });
        }
        org.domain = cleanDomain;
      }
    }

    if (status !== undefined) {
      if (!ORGANIZATION_STATUSES.includes(status)) {
        return res.status(400).json({
          status: 'fail',
          message: `Invalid status. Allowed values: ${ORGANIZATION_STATUSES.join(', ')}`,
        });
      }
      org.status = status;
      org.isActive = status === 'active';
    }

    if (settings !== undefined) {
      const settingsValidation = validateAndSanitizeSettings(settings);
      if (!settingsValidation.valid) {
        return res.status(400).json({
          status: 'fail',
          message: settingsValidation.message,
        });
      }
      org.settings = mergeOrganizationSettings(org.settings || {}, settingsValidation.value);
    }

    const saved = await org.save();

    await recordAuditLog({
      req,
      action: 'organization.updated',
      resourceType: 'organization',
      resourceId: saved._id,
      organization: saved.slug,
      outcome: 'allowed',
      details: {
        updatedFields: Object.keys(req.body || {}).filter((k) =>
          ['name', 'description', 'logo', 'domain', 'status', 'settings'].includes(k)
        ),
      },
    });

    const obj = typeof saved.toObject === 'function' ? saved.toObject() : { ...saved };
    return res.status(200).json({
      status: 'success',
      data: {
        ...obj,
        settings: getEffectiveOrgSettings(obj),
      },
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Delete organization and cascade-clean tenant resources
// @route   DELETE /api/organizations/:id
// @access  Private (owner or super_admin)
export const deleteOrganization = async (req, res, next) => {
  try {
    const verification = await verifyUserOrganizationAccess(req.user, req.params.id, {
      req,
      requireActive: false,
      auditOnDeny: true,
      action: 'organization.delete',
    });

    if (!verification.allowed) {
      return res.status(verification.status).json({
        status: 'fail',
        message: verification.message,
      });
    }

    const isOwner = verification.membership?.role === 'owner';
    if (!isSuperAdmin(req.user) && !isOwner) {
      await recordAuditLog({
        req,
        action: 'organization.delete.denied',
        resourceType: 'organization',
        resourceId: verification.organization._id,
        organization: verification.organization.slug,
        outcome: 'denied',
        reason: 'Only the organization owner or a super_admin can delete an organization',
      });
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized: only organization owner or super_admin can delete this organization',
      });
    }

    const org = verification.organization;
    const tenantFilter = buildTenantMatchFilter(org);
    const kbs = await KnowledgeBase.find(tenantFilter);

    // Best-effort cleanup of AI vector store before database deletion
    for (const kb of Array.isArray(kbs) ? kbs : []) {
      if (kb?._id) {
        await deleteKnowledgeBaseFromAI(kb._id.toString()).catch(() => null);
      }
    }

    await runWithTransaction(async (session) => {
      const affectedUsers = await User.find(tenantFilter, null, sessionOptions(session));

      await Message.deleteMany(tenantFilter, sessionOptions(session));
      await Conversation.deleteMany(tenantFilter, sessionOptions(session));
      await Document.deleteMany(tenantFilter, sessionOptions(session));
      await KnowledgeBase.deleteMany(tenantFilter, sessionOptions(session));
      await Department.deleteMany(tenantFilter, sessionOptions(session));
      await OrganizationMembership.deleteMany({ organization: org._id }, sessionOptions(session));
      await Organization.deleteOne({ _id: org._id }, sessionOptions(session));

      for (const u of Array.isArray(affectedUsers) ? affectedUsers : []) {
        await reassignUserFallbackWorkspace(u._id, session);
      }
    });

    await recordAuditLog({
      req,
      action: 'organization.deleted',
      resourceType: 'organization',
      resourceId: org._id,
      organization: org.slug,
      outcome: 'allowed',
      details: { name: org.name, slug: org.slug },
    });

    return res.status(200).json({
      status: 'success',
      message: 'Organization deleted successfully',
      data: { _id: org._id, slug: org.slug },
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get members of an organization
// @route   GET /api/organizations/:id/members
// @access  Private (active org members or super_admin)
export const getOrganizationMembers = async (req, res, next) => {
  try {
    const verification = await verifyUserOrganizationAccess(req.user, req.params.id, {
      req,
      requireActive: false,
      auditOnDeny: true,
      action: 'organization.members.list',
    });

    if (!verification.allowed) {
      return res.status(verification.status).json({
        status: 'fail',
        message: verification.message,
      });
    }

    const query = OrganizationMembership.find({
      organization: verification.organization._id,
    });
    const memberships =
      typeof query?.populate === 'function'
        ? await query.populate('user', 'name email role department avatar isActive')
        : await query;

    const list = Array.isArray(memberships) ? memberships : [];

    return res.status(200).json({
      status: 'success',
      count: list.length,
      data: list,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Add or invite a user to an organization
// @route   POST /api/organizations/:id/members
// @access  Private (owner, org_admin, super_admin)
export const addOrganizationMember = async (req, res, next) => {
  try {
    const verification = await verifyUserOrganizationAccess(req.user, req.params.id, {
      req,
      requireActive: true,
      auditOnDeny: true,
      action: 'organization.members.add',
    });

    if (!verification.allowed) {
      return res.status(verification.status).json({
        status: 'fail',
        message: verification.message,
      });
    }

    if (!isOrgManager(req.user, verification.membership)) {
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized to manage members in this organization',
      });
    }

    const { userId, email, role = 'member', department = null } = req.body;
    if (!ORGANIZATION_MEMBERSHIP_ROLES.includes(role)) {
      return res.status(400).json({
        status: 'fail',
        message: `Invalid membership role. Allowed: ${ORGANIZATION_MEMBERSHIP_ROLES.join(', ')}`,
      });
    }

    if (role === 'owner' && !isSuperAdmin(req.user) && verification.membership?.role !== 'owner') {
      return res.status(403).json({
        status: 'fail',
        message: 'Only an organization owner or super_admin can assign owner role',
      });
    }

    let targetUser = null;
    if (userId && mongoose.isValidObjectId(userId)) {
      targetUser = await User.findById(userId);
    } else if (email && typeof email === 'string') {
      targetUser = await User.findOne({ email: email.trim().toLowerCase() });
    } else {
      return res.status(400).json({
        status: 'fail',
        message: 'Valid userId or email is required',
      });
    }

    if (!targetUser) {
      return res.status(404).json({
        status: 'fail',
        message: 'Target user not found',
      });
    }

    const org = verification.organization;
    const cleanDept = typeof department === 'string' && department.trim() ? department.trim().toLowerCase() : null;

    const existing = await OrganizationMembership.findOne({
      organization: org._id,
      user: targetUser._id,
    });
    if (existing && existing.status === 'active') {
      return res.status(409).json({
        status: 'fail',
        message: 'User is already an active member of this organization',
      });
    }

    let membership = null;
    await runWithTransaction(async (session) => {
      if (existing) {
        existing.role = role;
        existing.department = cleanDept;
        existing.status = 'active';
        existing.invitedBy = req.user._id;
        membership = await existing.save(sessionOptions(session));
      } else {
        membership = await sessionCreate(
          OrganizationMembership,
          {
            organization: org._id,
            organizationSlug: org.slug,
            user: targetUser._id,
            role,
            department: cleanDept,
            status: 'active',
            invitedBy: req.user._id,
          },
          session
        );
      }

      if (!targetUser.organization && !targetUser.organizationRef) {
        const userPatch = {
          organization: org.slug,
          organizationRef: org._id,
          department: cleanDept,
        };
        if (!isSuperAdmin(targetUser)) {
          userPatch.role = mapMembershipRoleToUserRole(role);
        }
        await User.findByIdAndUpdate(
          targetUser._id,
          { $set: userPatch },
          sessionOptions(session)
        );
      }
    });

    await recordAuditLog({
      req,
      action: 'organization.member_added',
      resourceType: 'organization_membership',
      resourceId: membership?._id || targetUser._id,
      organization: org.slug,
      outcome: 'allowed',
      details: { targetUserId: targetUser._id?.toString(), role, department: cleanDept },
    });

    return res.status(existing ? 200 : 201).json({
      status: 'success',
      data: membership,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Update an organization member role, department, or status
// @route   PATCH /api/organizations/:id/members/:userId
// @access  Private (owner, org_admin, super_admin)
export const updateOrganizationMember = async (req, res, next) => {
  try {
    const verification = await verifyUserOrganizationAccess(req.user, req.params.id, {
      req,
      requireActive: true,
      auditOnDeny: true,
      action: 'organization.members.update',
    });

    if (!verification.allowed) {
      return res.status(verification.status).json({
        status: 'fail',
        message: verification.message,
      });
    }

    if (!isOrgManager(req.user, verification.membership)) {
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized to update members in this organization',
      });
    }

    const { userId } = req.params;
    if (!mongoose.isValidObjectId(userId)) {
      return res.status(400).json({ status: 'fail', message: 'Invalid user ID format' });
    }

    const org = verification.organization;
    const member = await OrganizationMembership.findOne({
      organization: org._id,
      user: userId,
    });
    if (!member) {
      return res.status(404).json({
        status: 'fail',
        message: 'Organization membership not found',
      });
    }

    const { role, department, status } = req.body;
    const callerIsOwnerOrSuper = isSuperAdmin(req.user) || verification.membership?.role === 'owner';

    if (member.role === 'owner' && !callerIsOwnerOrSuper) {
      return res.status(403).json({
        status: 'fail',
        message: 'Only an organization owner or super_admin can modify the owner membership',
      });
    }

    if (role !== undefined) {
      if (!ORGANIZATION_MEMBERSHIP_ROLES.includes(role)) {
        return res.status(400).json({
          status: 'fail',
          message: `Invalid membership role. Allowed: ${ORGANIZATION_MEMBERSHIP_ROLES.join(', ')}`,
        });
      }
      if (role === 'owner' && !callerIsOwnerOrSuper) {
        return res.status(403).json({
          status: 'fail',
          message: 'Only an organization owner or super_admin can promote to owner',
        });
      }
      if (member.role === 'owner' && role !== 'owner') {
        const ownerCount = await OrganizationMembership.countDocuments({
          organization: org._id,
          role: 'owner',
          status: 'active',
        });
        if (ownerCount <= 1) {
          return res.status(400).json({
            status: 'fail',
            message: 'Organization must retain at least one active owner',
          });
        }
      }
      member.role = role;
    }

    if (department !== undefined) {
      member.department =
        typeof department === 'string' && department.trim()
          ? department.trim().toLowerCase()
          : null;
    }

    if (status !== undefined) {
      if (!ORGANIZATION_MEMBERSHIP_STATUSES.includes(status)) {
        return res.status(400).json({
          status: 'fail',
          message: `Invalid membership status. Allowed: ${ORGANIZATION_MEMBERSHIP_STATUSES.join(', ')}`,
        });
      }
      if (member.role === 'owner' && status !== 'active') {
        return res.status(400).json({
          status: 'fail',
          message: 'Cannot suspend or deactivate the organization owner',
        });
      }
      member.status = status;
    }

    await runWithTransaction(async (session) => {
      await member.save(sessionOptions(session));

      const targetUser = await User.findById(userId, null, sessionOptions(session));
      const isActiveWorkspace =
        targetUser &&
        ((targetUser.organizationRef && targetUser.organizationRef.toString() === org._id.toString()) ||
          targetUser.organization === org.slug);

      if (targetUser && isActiveWorkspace) {
        if (member.status !== 'active') {
          await reassignUserFallbackWorkspace(targetUser._id, session);
        } else {
          if (!isSuperAdmin(targetUser)) {
            targetUser.role = mapMembershipRoleToUserRole(member.role);
          }
          targetUser.department = member.department ?? null;
          await targetUser.save(sessionOptions(session));
        }
      }
    });

    await recordAuditLog({
      req,
      action: 'organization.member_updated',
      resourceType: 'organization_membership',
      resourceId: member._id,
      organization: org.slug,
      outcome: 'allowed',
      details: { targetUserId: userId, role: member.role, status: member.status },
    });

    return res.status(200).json({
      status: 'success',
      data: member,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Remove a member from an organization (or leave workspace)
// @route   DELETE /api/organizations/:id/members/:userId
// @access  Private (owner, org_admin, super_admin, or self)
export const removeOrganizationMember = async (req, res, next) => {
  try {
    const verification = await verifyUserOrganizationAccess(req.user, req.params.id, {
      req,
      requireActive: false,
      auditOnDeny: true,
      action: 'organization.members.remove',
    });

    if (!verification.allowed) {
      return res.status(verification.status).json({
        status: 'fail',
        message: verification.message,
      });
    }

    const { userId } = req.params;
    if (!mongoose.isValidObjectId(userId)) {
      return res.status(400).json({ status: 'fail', message: 'Invalid user ID format' });
    }

    const isSelf = req.user._id.toString() === userId.toString();
    if (!isSelf && !isOrgManager(req.user, verification.membership)) {
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized to remove members from this organization',
      });
    }

    const org = verification.organization;
    const member = await OrganizationMembership.findOne({
      organization: org._id,
      user: userId,
    });

    if (!member) {
      return res.status(404).json({
        status: 'fail',
        message: 'Organization membership not found',
      });
    }

    if (member.role === 'owner') {
      const ownerCount = await OrganizationMembership.countDocuments({
        organization: org._id,
        role: 'owner',
        status: 'active',
      });
      if (ownerCount <= 1) {
        return res.status(400).json({
          status: 'fail',
          message: 'Cannot remove the sole owner of an organization',
        });
      }
    }

    await runWithTransaction(async (session) => {
      await OrganizationMembership.deleteOne({ _id: member._id }, sessionOptions(session));

      const targetUser = await User.findById(userId, null, sessionOptions(session));
      const isActiveWorkspace =
        targetUser &&
        ((targetUser.organizationRef && targetUser.organizationRef.toString() === org._id.toString()) ||
          targetUser.organization === org.slug);

      if (targetUser && isActiveWorkspace) {
        await reassignUserFallbackWorkspace(targetUser._id, session);
      }
    });

    await recordAuditLog({
      req,
      action: 'organization.member_removed',
      resourceType: 'organization_membership',
      resourceId: member._id,
      organization: org.slug,
      outcome: 'allowed',
      details: { targetUserId: userId, removedBySelf: isSelf },
    });

    return res.status(200).json({
      status: 'success',
      message: 'Member removed from organization successfully',
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Switch user's active organization workspace after verifying membership
// @route   POST /api/organizations/:id/switch  |  POST /api/organizations/switch
// @access  Private
export const switchActiveOrganization = async (req, res, next) => {
  try {
    const targetIdentifier =
      req.params?.id || req.body?.organizationId || req.body?.organization || req.body?.slug;

    if (!targetIdentifier) {
      return res.status(400).json({
        status: 'fail',
        message: 'Target organization identifier is required',
      });
    }

    const verification = await verifyUserOrganizationAccess(req.user, targetIdentifier, {
      req,
      requireActive: true,
      auditOnDeny: true,
      action: 'organization.switch',
    });

    if (!verification.allowed) {
      return res.status(verification.status).json({
        status: 'fail',
        message: verification.message,
      });
    }

    const org = verification.organization;
    const membership = verification.membership;

    const userUpdate = {
      organization: org.slug || org.name,
      organizationRef: org._id,
    };

    if (!isSuperAdmin(req.user) && membership) {
      userUpdate.role = mapMembershipRoleToUserRole(membership.role);
      userUpdate.department = membership.department ?? null;
    }

    const updatedUser = await User.findByIdAndUpdate(
      req.user._id,
      { $set: userUpdate },
      { new: true }
    );

    const organizations = await getUserOrganizationWorkspaces(updatedUser || {
      ...req.user,
      ...userUpdate,
    });

    await recordAuditLog({
      req,
      action: 'organization.switched',
      resourceType: 'organization',
      resourceId: org._id,
      organization: org.slug,
      outcome: 'allowed',
      details: {
        membershipRole: membership?.role || (isSuperAdmin(req.user) ? 'super_admin' : null),
      },
    });

    return res.status(200).json({
      status: 'success',
      data: {
        activeOrganization: org.slug,
        activeOrganizationRef: org._id,
        effectiveRole: verification.effectiveRole,
        organization: {
          _id: org._id,
          name: org.name,
          slug: org.slug,
          logo: org.logo || '',
          status: org.status,
          settings: getEffectiveOrgSettings(org),
        },
        organizations,
      },
    });
  } catch (error) {
    next(error);
  }
};
