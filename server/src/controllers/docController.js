import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import KnowledgeBase from '../models/KnowledgeBase.js';
import Document from '../models/Document.js';
import User from '../models/User.js';
import { storageProvider } from '../services/storageProvider.js';
import { documentProcessingService } from '../services/documentProcessingService.js';
import { deleteDocumentFromAI } from '../services/aiServiceClient.js';
import { recordAuditLog } from '../services/auditService.js';
import {
  canUserDeleteDocument,
  canUserManageDocument,
  canUserReadDocument,
  canUserUploadToKB,
  canUserViewKB,
  isDeptAdmin,
  isOrganizationActive,
  isSuperAdmin,
  sameOrganization,
} from '../utils/accessControl.js';
import { resolveUserActiveOrganization } from '../utils/organizationContext.js';

const DOC_ACL_ACCESS_LEVELS = ['read', 'manage'];

// @desc    Upload document to a KB
// @route   POST /api/knowledge-bases/:knowledgeBaseId/documents
// @access  Private
export const uploadDocument = async (req, res, next) => {
  try {
    const { knowledgeBaseId } = req.params;

    if (!knowledgeBaseId) {
      res.status(400);
      throw new Error('Knowledge Base ID is required');
    }

    if (!req.file) {
      res.status(400);
      throw new Error('Please upload a file');
    }

    // Check if KB exists and user is authorized
    const kb = await KnowledgeBase.findById(knowledgeBaseId);
    if (!kb) {
      if (fs.existsSync(req.file.path)) {
        fs.unlinkSync(req.file.path);
      }
      res.status(404);
      throw new Error('Knowledge Base not found');
    }

    if (!canUserUploadToKB(req.user, kb)) {
      if (fs.existsSync(req.file.path)) {
        fs.unlinkSync(req.file.path);
      }
      await recordAuditLog({
        req,
        action: 'kb.access_denied',
        resourceType: 'knowledge_base',
        resourceId: kb._id,
        organization: kb.organization,
        department: kb.department,
        outcome: 'denied',
        reason: 'Not authorized to upload documents to Knowledge Base',
      });
      res.status(403);
      throw new Error('Not authorized to upload documents to this Knowledge Base');
    }

    const activeOrgDoc = await resolveUserActiveOrganization({
      organization: kb.organization || req.user?.organization || null,
      organizationRef: kb.organizationRef || req.user?.organizationRef || null,
    });

    if (activeOrgDoc && !isOrganizationActive(activeOrgDoc) && !isSuperAdmin(req.user)) {
      if (fs.existsSync(req.file.path)) {
        fs.unlinkSync(req.file.path);
      }
      res.status(403);
      throw new Error('Not authorized: organization is suspended or archived');
    }

    if (activeOrgDoc?.settings) {
      const maxSizeMb = Number(activeOrgDoc.settings.maxDocumentSizeMb);
      if (Number.isFinite(maxSizeMb) && maxSizeMb > 0 && req.file.size > maxSizeMb * 1024 * 1024) {
        if (fs.existsSync(req.file.path)) {
          fs.unlinkSync(req.file.path);
        }
        res.status(400);
        throw new Error(`File exceeds organization maximum size limit of ${maxSizeMb} MB`);
      }

      const ext = path.extname(req.file.originalname).toLowerCase().replace('.', '');
      const allowedTypes = activeOrgDoc.settings.allowedFileTypes;
      if (
        ext &&
        Array.isArray(allowedTypes) &&
        allowedTypes.length > 0 &&
        !allowedTypes.map((t) => String(t).toLowerCase()).includes(ext)
      ) {
        if (fs.existsSync(req.file.path)) {
          fs.unlinkSync(req.file.path);
        }
        res.status(400);
        throw new Error(`File type .${ext} is not permitted by organization settings`);
      }
    }

    // Process storage using modular provider
    let fileInfo;
    try {
      fileInfo = await storageProvider.uploadFile(
        req.file.path, // Temp file path
        req.file.originalname,
        req.file.mimetype
      );
    } catch (storageError) {
      if (fs.existsSync(req.file.path)) {
        fs.unlinkSync(req.file.path);
      }
      res.status(500);
      throw new Error('Failed to store file: ' + storageError.message);
    }

    try {
      const allowedVisibilities = ['private', 'public', 'restricted'];
      const visibility = allowedVisibilities.includes(req.body?.visibility)
        ? req.body.visibility
        : kb.visibility === 'private'
          ? 'private'
          : 'public';

      // Create Document record inheriting KB metadata
      const doc = await Document.create({
        title: req.body.title || req.file.originalname,
        originalFileName: req.file.originalname,
        fileType: path.extname(req.file.originalname).toLowerCase().replace('.', ''),
        mimeType: req.file.mimetype,
        fileSize: req.file.size,
        storageProvider: fileInfo.provider,
        storageKey: fileInfo.storageKey,
        url: fileInfo.url,
        knowledgeBase: kb._id,
        organization: activeOrgDoc?.slug || kb.organization || req.user?.organization || null,
        organizationRef: kb.organizationRef || activeOrgDoc?._id || req.user?.organizationRef || null,
        department: kb.department || null,
        visibility,
        uploadedBy: req.user._id,
        processingStatus: 'uploaded',
      });

      // Update Knowledge Base stats
      kb.documentCount += 1;
      kb.totalSize += req.file.size;
      await kb.save();

      // Trigger asynchronous text extraction processing (Phase 2)
      documentProcessingService.processDocument(doc._id).catch((err) => {
        console.error('Background processing error:', err);
      });

      await recordAuditLog({
        req,
        action: 'document.uploaded',
        resourceType: 'document',
        resourceId: doc._id,
        organization: doc.organization,
        department: doc.department,
        outcome: 'allowed',
        details: {
          knowledgeBaseId: kb._id.toString(),
          visibility: doc.visibility,
          originalFileName: doc.originalFileName,
        },
      });

      res.status(201).json({
        status: 'success',
        data: doc,
      });
    } catch (dbError) {
      await storageProvider.deleteFile(fileInfo.storageKey);
      res.status(500);
      throw new Error('Failed to save document metadata: ' + dbError.message);
    }
  } catch (error) {
    if (req.file && fs.existsSync(req.file.path)) {
      try {
        fs.unlinkSync(req.file.path);
      } catch (e) {}
    }
    next(error);
  }
};

// @desc    Get authorized documents for a KB
// @route   GET /api/knowledge-bases/:knowledgeBaseId/documents
// @access  Private
export const getDocumentsByKB = async (req, res, next) => {
  try {
    const { knowledgeBaseId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(knowledgeBaseId)) {
      res.status(400);
      throw new Error('Invalid Knowledge Base ID format');
    }

    const kb = await KnowledgeBase.findById(knowledgeBaseId);
    if (!kb) {
      res.status(404);
      throw new Error('Knowledge Base not found');
    }

    if (!canUserViewKB(req.user, kb)) {
      await recordAuditLog({
        req,
        action: 'kb.access_denied',
        resourceType: 'knowledge_base',
        resourceId: kb._id,
        organization: kb.organization,
        department: kb.department,
        outcome: 'denied',
        reason: 'Not authorized to list documents in Knowledge Base',
      });
      res.status(403);
      throw new Error('Not authorized to access this Knowledge Base');
    }

    const docs = await Document.find({ knowledgeBase: knowledgeBaseId })
      .sort('-createdAt')
      .populate('uploadedBy', 'name email');

    const authorizedDocs = docs.filter((doc) => canUserReadDocument(req.user, doc, kb));

    res.status(200).json({
      status: 'success',
      count: authorizedDocs.length,
      data: authorizedDocs,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get single document
// @route   GET /api/documents/:id
// @access  Private
export const getDocument = async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      res.status(400);
      throw new Error('Invalid Document ID format');
    }

    const doc = await Document.findById(req.params.id).populate('uploadedBy', 'name email');

    if (!doc) {
      res.status(404);
      throw new Error('Document not found');
    }

    const kb = await KnowledgeBase.findById(doc.knowledgeBase);
    if (!kb) {
      res.status(404);
      throw new Error('Associated Knowledge Base not found');
    }

    if (!canUserReadDocument(req.user, doc, kb)) {
      await recordAuditLog({
        req,
        action: 'document.access_denied',
        resourceType: 'document',
        resourceId: doc._id,
        organization: doc.organization || kb.organization,
        department: doc.department || kb.department,
        outcome: 'denied',
        reason: 'Not authorized to read Document',
      });
      res.status(403);
      throw new Error('Not authorized to access this Document');
    }

    await recordAuditLog({
      req,
      action: 'document.accessed',
      resourceType: 'document',
      resourceId: doc._id,
      organization: doc.organization || kb.organization,
      department: doc.department || kb.department,
      outcome: 'allowed',
      details: { knowledgeBaseId: kb._id.toString() },
    });

    res.status(200).json({
      status: 'success',
      data: doc,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Preview authorized document / source citation excerpt
// @route   GET /api/documents/:id/preview
// @access  Private
export const previewDocument = async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      res.status(400);
      throw new Error('Invalid Document ID format');
    }

    const doc = await Document.findById(req.params.id).populate('uploadedBy', 'name email');
    if (!doc) {
      res.status(404);
      throw new Error('Document not found');
    }

    const kb = await KnowledgeBase.findById(doc.knowledgeBase);
    if (!kb) {
      res.status(404);
      throw new Error('Associated Knowledge Base not found');
    }

    if (!canUserReadDocument(req.user, doc, kb)) {
      await recordAuditLog({
        req,
        action: 'document.access_denied',
        resourceType: 'document',
        resourceId: doc._id,
        organization: doc.organization || kb.organization,
        department: doc.department || kb.department,
        outcome: 'denied',
        reason: 'Not authorized to preview document source citation',
      });
      res.status(403);
      throw new Error('Not authorized to preview this Document');
    }

    await recordAuditLog({
      req,
      action: 'document.citation_previewed',
      resourceType: 'document',
      resourceId: doc._id,
      organization: doc.organization || kb.organization,
      department: doc.department || kb.department,
      outcome: 'allowed',
      details: { knowledgeBaseId: kb._id.toString() },
    });

    const fullText = typeof doc.extractedText === 'string' ? doc.extractedText : '';
    const maxPreviewChars = 1200;

    res.status(200).json({
      status: 'success',
      data: {
        _id: doc._id,
        title: doc.title,
        originalFileName: doc.originalFileName,
        fileType: doc.fileType,
        pageCount: doc.pageCount || null,
        knowledgeBase: kb._id,
        knowledgeBaseName: kb.name,
        organization: doc.organization || kb.organization || null,
        department: doc.department || kb.department || null,
        visibility: doc.visibility,
        indexingStatus: doc.indexingStatus,
        excerpt: fullText.slice(0, maxPreviewChars),
        truncated: fullText.length > maxPreviewChars,
        totalCharacters: fullText.length,
      },
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Manage document read/manage permissions, inheritance, and explicit denials
// @route   PATCH /api/documents/:id/permissions
// @access  Private (doc uploader, doc 'manage' ACL, KB owner/manager, dept_admin, org_admin, super_admin)
export const updateDocumentPermissions = async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      res.status(400);
      throw new Error('Invalid Document ID format');
    }

    const doc = await Document.findById(req.params.id);
    if (!doc) {
      res.status(404);
      throw new Error('Document not found');
    }

    const kb = await KnowledgeBase.findById(doc.knowledgeBase);
    if (!kb) {
      res.status(404);
      throw new Error('Associated Knowledge Base not found');
    }

    if (!canUserManageDocument(req.user, doc, kb)) {
      await recordAuditLog({
        req,
        action: 'document.access_denied',
        resourceType: 'document',
        resourceId: doc._id,
        organization: doc.organization || kb.organization,
        department: doc.department || kb.department,
        outcome: 'denied',
        reason: 'Not authorized to manage Document permissions',
      });
      res.status(403);
      throw new Error('Not authorized to manage permissions for this Document');
    }

    const { visibility, department, inheritKbPermissions, permissions, deniedUsers } = req.body || {};

    if (visibility !== undefined) {
      if (!['private', 'public', 'restricted'].includes(visibility)) {
        res.status(400);
        throw new Error('Invalid visibility. Must be private, public, or restricted');
      }
      doc.visibility = visibility;
    }

    if (inheritKbPermissions !== undefined) {
      if (typeof inheritKbPermissions !== 'boolean') {
        res.status(400);
        throw new Error('inheritKbPermissions must be a boolean');
      }
      doc.inheritKbPermissions = inheritKbPermissions;
    }

    if (department !== undefined) {
      const nextDept = department ? String(department).trim() : null;
      if (isDeptAdmin(req.user) && nextDept !== (req.user.department || null)) {
        res.status(403);
        throw new Error('Not authorized: department admin cannot reassign Document outside their department');
      }
      doc.department = nextDept;
    }

    const effectiveOrg = doc.organization || kb.organization || null;

    if (permissions !== undefined) {
      if (!Array.isArray(permissions)) {
        res.status(400);
        throw new Error('permissions must be an array of { user, access } entries');
      }

      const aclMap = new Map();
      for (const entry of permissions) {
        const rawUserId = entry?.user?._id || entry?.user;
        const access = entry?.access || 'read';
        if (!rawUserId || !mongoose.Types.ObjectId.isValid(rawUserId)) {
          res.status(400);
          throw new Error('Every document permission entry must include a valid user ObjectId');
        }
        if (!DOC_ACL_ACCESS_LEVELS.includes(access)) {
          res.status(400);
          throw new Error(`Invalid access level "${access}". Allowed: ${DOC_ACL_ACCESS_LEVELS.join(', ')}`);
        }
        aclMap.set(rawUserId.toString(), { user: rawUserId.toString(), access });
      }

      const aclUserIds = [...aclMap.keys()];
      if (aclUserIds.length > 0) {
        const targetUsers = await User.find({ _id: { $in: aclUserIds } }).select('_id organization');
        const userMap = new Map(targetUsers.map((u) => [u._id.toString(), u]));
        for (const uid of aclUserIds) {
          const targetUser = userMap.get(uid);
          if (!targetUser) {
            res.status(400);
            throw new Error(`Referenced user "${uid}" does not exist`);
          }
          if (!isSuperAdmin(req.user)) {
            if (
              (effectiveOrg && targetUser.organization !== effectiveOrg) ||
              (!effectiveOrg && !sameOrganization(req.user, targetUser.organization))
            ) {
              await recordAuditLog({
                req,
                action: 'document.permissions_denied',
                resourceType: 'document',
                resourceId: doc._id,
                organization: effectiveOrg,
                department: doc.department || kb.department,
                outcome: 'denied',
                reason: 'Cross-organization Document ACL assignment blocked',
                details: { targetUserId: uid, targetOrganization: targetUser.organization || null },
              });
              res.status(403);
              throw new Error('Not authorized: cannot grant document permissions across organization boundaries');
            }
          }
        }
      }

      doc.permissions = [...aclMap.values()];
    }

    if (deniedUsers !== undefined) {
      if (!Array.isArray(deniedUsers)) {
        res.status(400);
        throw new Error('deniedUsers must be an array of user ObjectIds');
      }
      const uniqueDenied = [];
      const seenDenied = new Set();
      for (const rawId of deniedUsers) {
        const uid = rawId?._id ? rawId._id.toString() : rawId ? rawId.toString() : '';
        if (!uid || !mongoose.Types.ObjectId.isValid(uid)) {
          res.status(400);
          throw new Error('Every entry in deniedUsers must be a valid user ObjectId');
        }
        if (!seenDenied.has(uid)) {
          seenDenied.add(uid);
          uniqueDenied.push(uid);
        }
      }
      doc.deniedUsers = uniqueDenied;
    }

    await doc.save();

    await recordAuditLog({
      req,
      action: 'document.permissions_updated',
      resourceType: 'document',
      resourceId: doc._id,
      organization: effectiveOrg,
      department: doc.department || kb.department,
      outcome: 'allowed',
      details: {
        visibility: doc.visibility,
        inheritKbPermissions: doc.inheritKbPermissions,
        permissionsCount: Array.isArray(doc.permissions) ? doc.permissions.length : 0,
        deniedUsersCount: Array.isArray(doc.deniedUsers) ? doc.deniedUsers.length : 0,
      },
    });

    res.status(200).json({
      status: 'success',
      data: doc,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Delete document
// @route   DELETE /api/documents/:id
// @access  Private
export const deleteDocument = async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      res.status(400);
      throw new Error('Invalid Document ID format');
    }

    const doc = await Document.findById(req.params.id);

    if (!doc) {
      res.status(404);
      throw new Error('Document not found');
    }

    const kb = await KnowledgeBase.findById(doc.knowledgeBase);

    if (!canUserDeleteDocument(req.user, doc, kb)) {
      await recordAuditLog({
        req,
        action: 'document.access_denied',
        resourceType: 'document',
        resourceId: doc._id,
        organization: doc.organization || kb?.organization,
        department: doc.department || kb?.department,
        outcome: 'denied',
        reason: 'Not authorized to delete Document',
      });
      res.status(403);
      throw new Error('Not authorized to delete this Document');
    }

    // Remove file from storage provider
    if (doc.storageKey) {
      await storageProvider.deleteFile(doc.storageKey);
    } else if (doc.url && fs.existsSync(doc.url)) {
      try {
        fs.unlinkSync(doc.url);
      } catch (e) {
        console.error('Error deleting file:', e);
      }
    }

    // Remove from AI Service / Vector DB
    try {
      await deleteDocumentFromAI(doc._id.toString());
    } catch (e) {
      console.error('Failed to delete document from AI service:', e.message);
    }

    await doc.deleteOne();

    if (kb) {
      kb.documentCount = Math.max(0, kb.documentCount - 1);
      kb.totalSize = Math.max(0, kb.totalSize - doc.fileSize);
      await kb.save();
    }

    await recordAuditLog({
      req,
      action: 'document.deleted',
      resourceType: 'document',
      resourceId: doc._id,
      organization: doc.organization || kb?.organization,
      department: doc.department || kb?.department,
      outcome: 'allowed',
      details: { knowledgeBaseId: kb?._id?.toString() || null, originalFileName: doc.originalFileName },
    });

    res.status(200).json({
      status: 'success',
      message: 'Document deleted successfully',
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Trigger re-indexing of an existing processed document
// @route   POST /api/documents/:id/index
// @access  Private
export const reindexDocument = async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      res.status(400);
      throw new Error('Invalid Document ID format');
    }

    const doc = await Document.findById(req.params.id);

    if (!doc) {
      res.status(404);
      throw new Error('Document not found');
    }

    const kb = await KnowledgeBase.findById(doc.knowledgeBase);
    if (!kb) {
      res.status(404);
      throw new Error('Associated Knowledge Base not found');
    }

    if (!canUserManageDocument(req.user, doc, kb)) {
      await recordAuditLog({
        req,
        action: 'document.access_denied',
        resourceType: 'document',
        resourceId: doc._id,
        organization: doc.organization || kb.organization,
        department: doc.department || kb.department,
        outcome: 'denied',
        reason: 'Not authorized to reindex Document',
      });
      res.status(403);
      throw new Error('Not authorized to manage this Document');
    }

    const updatedDoc = await documentProcessingService.indexExistingDocument(doc._id);

    await recordAuditLog({
      req,
      action: 'document.reindexed',
      resourceType: 'document',
      resourceId: doc._id,
      organization: doc.organization || kb.organization,
      department: doc.department || kb.department,
      outcome: 'allowed',
    });

    res.status(200).json({
      status: 'success',
      data: updatedDoc,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Batch re-index multiple documents
// @route   POST /api/documents/batch-index
// @access  Private
export const batchIndexDocuments = async (req, res, next) => {
  try {
    const { document_ids } = req.body;

    if (!document_ids || !Array.isArray(document_ids) || document_ids.length === 0) {
      res.status(400);
      throw new Error('Please provide an array of document_ids');
    }

    const docs = await Document.find({ _id: { $in: document_ids } }).populate('knowledgeBase');
    const authorizedIds = docs
      .filter((doc) => doc.knowledgeBase && canUserManageDocument(req.user, doc, doc.knowledgeBase))
      .map((doc) => doc._id.toString());

    if (authorizedIds.length === 0) {
      await recordAuditLog({
        req,
        action: 'document.access_denied',
        resourceType: 'document',
        outcome: 'denied',
        reason: 'Not authorized to batch-index any requested documents',
        details: { requestedCount: document_ids.length },
      });
      res.status(403);
      throw new Error('Not authorized to index any of the specified documents');
    }

    const results = await documentProcessingService.batchIndexDocuments(authorizedIds);

    await recordAuditLog({
      req,
      action: 'document.batch_reindexed',
      resourceType: 'document',
      outcome: 'allowed',
      details: { requestedCount: document_ids.length, authorizedCount: authorizedIds.length },
    });

    res.status(200).json({
      status: 'success',
      data: results,
    });
  } catch (error) {
    next(error);
  }
};
