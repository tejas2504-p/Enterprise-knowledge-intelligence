import mongoose from 'mongoose';
import KnowledgeBase from '../models/KnowledgeBase.js';
import Document from '../models/Document.js';
import User from '../models/User.js';
import { deleteKnowledgeBaseFromAI } from '../services/aiServiceClient.js';
import { documentProcessingService } from '../services/documentProcessingService.js';
import { recordAuditLog } from '../services/auditService.js';
import {
  canUserModifyKB,
  canUserViewKB,
  isDeptAdmin,
  isOrganizationActive,
  isOrgAdmin,
  isSuperAdmin,
  sameOrganization,
} from '../utils/accessControl.js';
import {
  getEffectiveOrgSettings,
  resolveUserActiveOrganization,
} from '../utils/organizationContext.js';

const KB_PERMISSION_ROLES = ['viewer', 'editor', 'manager'];

const sanitizeAllowedDepartments = (raw) => {
  if (!Array.isArray(raw)) return [];
  const cleaned = raw
    .filter((d) => typeof d === 'string' && d.trim())
    .map((d) => d.trim());
  return [...new Set(cleaned)];
};

// @desc    Create a new knowledge base
// @route   POST /api/knowledge-bases
// @access  Private
export const createKB = async (req, res, next) => {
  try {
    const {
      name,
      description,
      organization,
      department,
      allowedDepartments,
      visibility,
      status,
    } = req.body;

    // Anti-spoofing: non-super-admins cannot assign a KB to a different/arbitrary organization
    const requestedOrg =
      organization !== undefined && organization !== null && String(organization).trim() !== ''
        ? String(organization).trim()
        : null;

    if (!isSuperAdmin(req.user) && requestedOrg && requestedOrg !== req.user.organization) {
      await recordAuditLog({
        req,
        action: 'kb.access_denied',
        resourceType: 'knowledge_base',
        organization: req.user.organization || null,
        department: req.user.department || null,
        outcome: 'denied',
        reason: 'Attempted to create KB outside assigned organization',
        details: { requestedOrganization: requestedOrg },
      });
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized: cannot create a Knowledge Base outside your organization',
      });
    }

    const effectiveOrg = isSuperAdmin(req.user)
      ? requestedOrg
      : (req.user.organization || null);

    const activeOrgDoc = await resolveUserActiveOrganization(
      effectiveOrg
        ? { organization: effectiveOrg, organizationRef: req.user.organizationRef }
        : req.user
    );

    if (activeOrgDoc && !isOrganizationActive(activeOrgDoc) && !isSuperAdmin(req.user)) {
      await recordAuditLog({
        req,
        action: 'kb.access_denied',
        resourceType: 'knowledge_base',
        organization: activeOrgDoc.slug || effectiveOrg,
        department: req.user.department || null,
        outcome: 'denied',
        reason: 'Organization is suspended or archived',
      });
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized: organization is suspended or archived',
      });
    }

    if (activeOrgDoc) {
      const orgSettings = getEffectiveOrgSettings(activeOrgDoc);
      if (
        orgSettings.allowMemberKbCreation === false &&
        !isSuperAdmin(req.user) &&
        !isOrgAdmin(req.user) &&
        !isDeptAdmin(req.user)
      ) {
        await recordAuditLog({
          req,
          action: 'kb.access_denied',
          resourceType: 'knowledge_base',
          organization: activeOrgDoc.slug || effectiveOrg,
          department: req.user.department || null,
          outcome: 'denied',
          reason: 'Organization policy restricts Knowledge Base creation to admins',
        });
        return res.status(403).json({
          status: 'fail',
          message: 'Organization policy restricts Knowledge Base creation to administrators',
        });
      }
    }

    const requestedDept =
      department !== undefined ? (department ? String(department).trim() : null) : undefined;

    if (
      isDeptAdmin(req.user) &&
      requestedDept !== undefined &&
      requestedDept !== (req.user.department || null)
    ) {
      await recordAuditLog({
        req,
        action: 'kb.access_denied',
        resourceType: 'knowledge_base',
        organization: effectiveOrg,
        department: req.user.department || null,
        outcome: 'denied',
        reason: 'Department admin cannot create KB for a different department',
      });
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized: department admin can only create Knowledge Bases in their own department',
      });
    }

    if (
      !isSuperAdmin(req.user) &&
      !isOrgAdmin(req.user) &&
      visibility === 'department' &&
      requestedDept &&
      req.user.department &&
      requestedDept !== req.user.department
    ) {
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized: cannot create a department KB for another department',
      });
    }

    const resolvedVisibility =
      visibility || activeOrgDoc?.settings?.defaultKbVisibility || 'private';

    const kbPayload = {
      name: name.trim(),
      description: description !== undefined ? description.trim() : '',
      organization: activeOrgDoc?.slug || effectiveOrg,
      organizationRef: activeOrgDoc?._id || req.user.organizationRef || null,
      department: requestedDept !== undefined ? requestedDept : (req.user.department || null),
      visibility: resolvedVisibility,
      status: status || 'active',
      owner: req.user._id,
    };

    if (Array.isArray(allowedDepartments)) {
      kbPayload.allowedDepartments = sanitizeAllowedDepartments(allowedDepartments);
    }

    const kb = await KnowledgeBase.create(kbPayload);

    // Populate owner info for consistent response
    await kb.populate('owner', 'name email department avatar');

    await recordAuditLog({
      req,
      action: 'kb.created',
      resourceType: 'knowledge_base',
      resourceId: kb._id,
      organization: kb.organization,
      department: kb.department,
      outcome: 'allowed',
      details: { visibility: kb.visibility, name: kb.name },
    });

    res.status(201).json({
      status: 'success',
      data: kb,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get all accessible knowledge bases
// @route   GET /api/knowledge-bases
// @access  Private
export const getKBs = async (req, res, next) => {
  try {
    // 1. Determine base visibility / access conditions based on user role and permissions
    let accessCondition;
    if (isSuperAdmin(req.user) || (isOrgAdmin(req.user) && !req.user.organization && !req.user.organizationRef)) {
      accessCondition = {};
    } else if (isOrgAdmin(req.user)) {
      const orgClauses = [
        { organization: null },
        { owner: req.user._id },
      ];
      if (req.user.organizationRef) {
        orgClauses.unshift({ organizationRef: req.user.organizationRef });
      }
      if (req.user.organization) {
        orgClauses.unshift({ organization: req.user.organization });
      }
      accessCondition = { $or: orgClauses };
    } else {
      const allowedConditions = [
        { owner: req.user._id },
        { 'permissions.user': req.user._id },
        { visibility: 'organization' },
      ];

      if (req.user.department) {
        allowedConditions.push(
          { visibility: 'department', department: req.user.department },
          { visibility: 'department', allowedDepartments: req.user.department }
        );
      }

      if (req.user.organization || req.user.organizationRef) {
        const tenantClauses = [
          { organization: null },
          { owner: req.user._id },
        ];
        if (req.user.organizationRef) {
          tenantClauses.unshift({ organizationRef: req.user.organizationRef });
        }
        if (req.user.organization) {
          tenantClauses.unshift({ organization: req.user.organization });
        }
        accessCondition = {
          $and: [
            { $or: allowedConditions },
            { $or: tenantClauses },
          ],
        };
      } else {
        accessCondition = { $or: allowedConditions };
      }
    }

    // 2. Build filters safely from query parameters (guarding against NoSQL operator injection & ReDoS)
    const filterConditions = {};

    if (typeof req.query.visibility === 'string' && req.query.visibility.trim()) {
      filterConditions.visibility = req.query.visibility.trim();
    }

    if (typeof req.query.status === 'string' && req.query.status.trim()) {
      filterConditions.status = req.query.status.trim();
    }

    if (typeof req.query.department === 'string' && req.query.department.trim()) {
      filterConditions.department = req.query.department.trim();
    }

    if (typeof req.query.organization === 'string' && req.query.organization.trim()) {
      const requestedOrgFilter = req.query.organization.trim();
      if (!isSuperAdmin(req.user) && req.user.organization && requestedOrgFilter !== req.user.organization) {
        return res.status(200).json({
          status: 'success',
          count: 0,
          data: [],
        });
      }
      filterConditions.organization = requestedOrgFilter;
    }

    if (req.query.owner === 'me') {
      filterConditions.owner = req.user._id;
    }

    if (typeof req.query.search === 'string' && req.query.search.trim()) {
      const escaped = req.query.search
        .trim()
        .slice(0, 120)
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const searchRegex = new RegExp(escaped, 'i');
      filterConditions.$or = [
        { name: searchRegex },
        { description: searchRegex },
      ];
    }

    // 3. Combine access condition with filter conditions
    let query;
    if (Object.keys(accessCondition).length > 0 && Object.keys(filterConditions).length > 0) {
      query = { $and: [accessCondition, filterConditions] };
    } else if (Object.keys(accessCondition).length > 0) {
      query = accessCondition;
    } else {
      query = filterConditions;
    }

    const kbs = await KnowledgeBase.find(query)
      .sort('-createdAt')
      .populate('owner', 'name email department avatar');

    const visibleKbs = Array.isArray(kbs)
      ? kbs.filter((kb) => canUserViewKB(req.user, kb))
      : [];

    res.status(200).json({
      status: 'success',
      count: visibleKbs.length,
      data: visibleKbs,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get single knowledge base
// @route   GET /api/knowledge-bases/:id
// @access  Private
export const getKB = async (req, res, next) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        status: 'fail',
        message: 'Invalid Knowledge Base ID format',
      });
    }

    const kb = await KnowledgeBase.findById(id).populate('owner', 'name email department avatar');

    if (!kb) {
      return res.status(404).json({
        status: 'fail',
        message: 'Knowledge Base not found',
      });
    }

    // Check read permissions
    if (!canUserViewKB(req.user, kb)) {
      await recordAuditLog({
        req,
        action: 'kb.access_denied',
        resourceType: 'knowledge_base',
        resourceId: kb._id,
        organization: kb.organization,
        department: kb.department,
        outcome: 'denied',
        reason: 'Not authorized to access Knowledge Base',
      });
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized to access this Knowledge Base',
      });
    }

    res.status(200).json({
      status: 'success',
      data: kb,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Update knowledge base
// @route   PATCH /api/knowledge-bases/:id
// @access  Private
export const updateKB = async (req, res, next) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        status: 'fail',
        message: 'Invalid Knowledge Base ID format',
      });
    }

    const kb = await KnowledgeBase.findById(id);

    if (!kb) {
      return res.status(404).json({
        status: 'fail',
        message: 'Knowledge Base not found',
      });
    }

    // Check modification permission
    if (!canUserModifyKB(req.user, kb)) {
      await recordAuditLog({
        req,
        action: 'kb.access_denied',
        resourceType: 'knowledge_base',
        resourceId: kb._id,
        organization: kb.organization,
        department: kb.department,
        outcome: 'denied',
        reason: 'Not authorized to modify Knowledge Base',
      });
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized to modify this Knowledge Base',
      });
    }

    const {
      name,
      description,
      organization,
      department,
      allowedDepartments,
      visibility,
      status,
    } = req.body;

    if (organization !== undefined && !isSuperAdmin(req.user)) {
      const targetOrg = organization ? organization.trim() : null;
      const expectedOrg = req.user.organization || kb.organization || null;
      if (targetOrg !== expectedOrg) {
        await recordAuditLog({
          req,
          action: 'kb.access_denied',
          resourceType: 'knowledge_base',
          resourceId: kb._id,
          organization: kb.organization,
          department: kb.department,
          outcome: 'denied',
          reason: 'Cannot transfer Knowledge Base across organizations',
          details: { requestedOrganization: targetOrg },
        });
        return res.status(403).json({
          status: 'fail',
          message: 'Not authorized: cannot transfer Knowledge Base across organizations',
        });
      }
    }

    if (
      department !== undefined &&
      isDeptAdmin(req.user) &&
      (department ? department.trim() : null) !== (req.user.department || null)
    ) {
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized: department admin cannot reassign Knowledge Base to another department',
      });
    }

    if (name !== undefined) kb.name = name.trim();
    if (description !== undefined) kb.description = description ? description.trim() : '';
    if (organization !== undefined && isSuperAdmin(req.user)) {
      const cleanOrg = organization ? organization.trim() : null;
      kb.organization = cleanOrg;
      const resolved = cleanOrg ? await resolveUserActiveOrganization({ organization: cleanOrg }) : null;
      kb.organizationRef = resolved?._id || null;
    }
    if (department !== undefined) kb.department = department ? department.trim() : null;
    if (allowedDepartments !== undefined) {
      kb.allowedDepartments = sanitizeAllowedDepartments(allowedDepartments);
    }
    if (visibility !== undefined) kb.visibility = visibility;
    if (status !== undefined) kb.status = status;

    await kb.save();
    await kb.populate('owner', 'name email department avatar');

    await recordAuditLog({
      req,
      action: 'kb.updated',
      resourceType: 'knowledge_base',
      resourceId: kb._id,
      organization: kb.organization,
      department: kb.department,
      outcome: 'allowed',
      details: { visibility: kb.visibility, department: kb.department, status: kb.status },
    });

    res.status(200).json({
      status: 'success',
      data: kb,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Delete knowledge base
// @route   DELETE /api/knowledge-bases/:id
// @access  Private
export const deleteKB = async (req, res, next) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        status: 'fail',
        message: 'Invalid Knowledge Base ID format',
      });
    }

    const kb = await KnowledgeBase.findById(id);

    if (!kb) {
      return res.status(404).json({
        status: 'fail',
        message: 'Knowledge Base not found',
      });
    }

    // Check modification/deletion permission
    if (!canUserModifyKB(req.user, kb)) {
      await recordAuditLog({
        req,
        action: 'kb.access_denied',
        resourceType: 'knowledge_base',
        resourceId: kb._id,
        organization: kb.organization,
        department: kb.department,
        outcome: 'denied',
        reason: 'Not authorized to delete Knowledge Base',
      });
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized to delete this Knowledge Base',
      });
    }

    // Delete associated documents
    await Document.deleteMany({ knowledgeBase: kb._id });

    // Clean up in external AI service if configured
    try {
      await deleteKnowledgeBaseFromAI(kb._id.toString());
    } catch (e) {
      console.warn('Failed to delete knowledge base from AI service:', e.message);
    }

    await kb.deleteOne();

    await recordAuditLog({
      req,
      action: 'kb.deleted',
      resourceType: 'knowledge_base',
      resourceId: kb._id,
      organization: kb.organization,
      department: kb.department,
      outcome: 'allowed',
      details: { name: kb.name },
    });

    res.status(200).json({
      status: 'success',
      message: 'Knowledge Base deleted successfully',
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Trigger re-indexing of all processed documents in a Knowledge Base
// @route   POST /api/knowledge-bases/:id/index
// @access  Private
export const indexKBDocuments = async (req, res, next) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        status: 'fail',
        message: 'Invalid Knowledge Base ID format',
      });
    }

    const kb = await KnowledgeBase.findById(id);
    if (!kb) {
      return res.status(404).json({
        status: 'fail',
        message: 'Knowledge Base not found',
      });
    }

    if (!canUserModifyKB(req.user, kb)) {
      await recordAuditLog({
        req,
        action: 'kb.access_denied',
        resourceType: 'knowledge_base',
        resourceId: kb._id,
        organization: kb.organization,
        department: kb.department,
        outcome: 'denied',
        reason: 'Not authorized to trigger indexing on Knowledge Base',
      });
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized to manage this Knowledge Base',
      });
    }

    const docs = await Document.find({
      knowledgeBase: kb._id,
      processingStatus: 'processed',
    });

    const docIds = docs.map((d) => d._id.toString());
    const results = await documentProcessingService.batchIndexDocuments(docIds);

    await recordAuditLog({
      req,
      action: 'kb.reindexed',
      resourceType: 'knowledge_base',
      resourceId: kb._id,
      organization: kb.organization,
      department: kb.department,
      outcome: 'allowed',
      details: { documentCount: docIds.length },
    });

    res.status(200).json({
      status: 'success',
      data: results,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Update Knowledge Base permissions & visibility ACLs
// @route   PATCH /api/knowledge-bases/:id/permissions
// @access  Private (owner, manager, dept_admin of dept KB, org_admin, super_admin)
export const updateKBPermissions = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        status: 'fail',
        message: 'Invalid Knowledge Base ID format',
      });
    }

    const kb = await KnowledgeBase.findById(id);
    if (!kb) {
      return res.status(404).json({
        status: 'fail',
        message: 'Knowledge Base not found',
      });
    }

    if (!canUserModifyKB(req.user, kb)) {
      await recordAuditLog({
        req,
        action: 'kb.access_denied',
        resourceType: 'knowledge_base',
        resourceId: kb._id,
        organization: kb.organization,
        department: kb.department,
        outcome: 'denied',
        reason: 'Not authorized to manage Knowledge Base permissions',
      });
      return res.status(403).json({
        status: 'fail',
        message: 'Not authorized to manage permissions for this Knowledge Base',
      });
    }

    const { visibility, department, allowedDepartments, permissions } = req.body || {};

    if (visibility !== undefined) {
      if (!['private', 'department', 'organization'].includes(visibility)) {
        return res.status(400).json({
          status: 'fail',
          message: 'Invalid visibility. Must be private, department, or organization',
        });
      }
      kb.visibility = visibility;
    }

    if (department !== undefined) {
      const nextDept = department ? String(department).trim() : null;
      if (isDeptAdmin(req.user) && nextDept !== (req.user.department || null)) {
        return res.status(403).json({
          status: 'fail',
          message: 'Not authorized: department admin cannot reassign Knowledge Base outside their department',
        });
      }
      kb.department = nextDept;
    }

    if (allowedDepartments !== undefined) {
      if (!Array.isArray(allowedDepartments) || allowedDepartments.some((d) => typeof d !== 'string')) {
        return res.status(400).json({
          status: 'fail',
          message: 'allowedDepartments must be an array of strings',
        });
      }
      kb.allowedDepartments = sanitizeAllowedDepartments(allowedDepartments);
    }

    if (permissions !== undefined) {
      if (!Array.isArray(permissions)) {
        return res.status(400).json({
          status: 'fail',
          message: 'permissions must be an array of { user, role } entries',
        });
      }

      const normalizedMap = new Map();
      for (const entry of permissions) {
        const rawUserId = entry?.user?._id || entry?.user;
        const role = entry?.role || 'viewer';
        if (!rawUserId || !mongoose.Types.ObjectId.isValid(rawUserId)) {
          return res.status(400).json({
            status: 'fail',
            message: 'Every permission entry must include a valid user ObjectId',
          });
        }
        if (!KB_PERMISSION_ROLES.includes(role)) {
          return res.status(400).json({
            status: 'fail',
            message: `Invalid KB permission role "${role}". Allowed: ${KB_PERMISSION_ROLES.join(', ')}`,
          });
        }
        normalizedMap.set(rawUserId.toString(), { user: rawUserId.toString(), role });
      }

      const userIds = [...normalizedMap.keys()];
      if (userIds.length > 0) {
        const targetUsers = await User.find({ _id: { $in: userIds } }).select('_id organization department');
        const foundMap = new Map(targetUsers.map((u) => [u._id.toString(), u]));

        for (const uid of userIds) {
          const targetUser = foundMap.get(uid);
          if (!targetUser) {
            return res.status(400).json({
              status: 'fail',
              message: `Referenced user "${uid}" does not exist`,
            });
          }
          if (!isSuperAdmin(req.user)) {
            if (
              (kb.organization && targetUser.organization !== kb.organization) ||
              (!kb.organization && !sameOrganization(req.user, targetUser.organization))
            ) {
              await recordAuditLog({
                req,
                action: 'kb.permissions_denied',
                resourceType: 'knowledge_base',
                resourceId: kb._id,
                organization: kb.organization,
                department: kb.department,
                outcome: 'denied',
                reason: 'Cross-organization ACL assignment blocked',
                details: { targetUserId: uid, targetOrganization: targetUser.organization || null },
              });
              return res.status(403).json({
                status: 'fail',
                message: 'Not authorized: cannot grant Knowledge Base access to users from another organization',
              });
            }
          }
        }
      }

      kb.permissions = [...normalizedMap.values()];
    }

    await kb.save();
    await kb.populate('owner', 'name email department avatar');

    await recordAuditLog({
      req,
      action: 'kb.permissions_updated',
      resourceType: 'knowledge_base',
      resourceId: kb._id,
      organization: kb.organization,
      department: kb.department,
      outcome: 'allowed',
      details: {
        visibility: kb.visibility,
        department: kb.department,
        allowedDepartments: kb.allowedDepartments || [],
        permissionsCount: Array.isArray(kb.permissions) ? kb.permissions.length : 0,
      },
    });

    res.status(200).json({
      status: 'success',
      data: kb,
    });
  } catch (error) {
    next(error);
  }
};
