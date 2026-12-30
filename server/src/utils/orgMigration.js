import User from '../models/User.js';
import Organization from '../models/Organization.js';
import OrganizationMembership from '../models/OrganizationMembership.js';
import Department from '../models/Department.js';
import KnowledgeBase from '../models/KnowledgeBase.js';
import Document from '../models/Document.js';
import Conversation from '../models/Conversation.js';
import Message from '../models/Message.js';
import { normalizeRole, ROLES } from './accessControl.js';

export const toOrgSlug = (value) =>
  String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'default-org';

const mapUserRoleToMembershipRole = (userRole, hasOwnerAlready) => {
  const canonical = normalizeRole(userRole);
  if (canonical === ROLES.ORG_ADMIN) {
    return hasOwnerAlready ? 'org_admin' : 'owner';
  }
  if (canonical === ROLES.DEPT_ADMIN) {
    return 'dept_admin';
  }
  return 'member';
};

/**
 * Idempotent multi-tenant organization and membership backfill migration.
 * Safe to run multiple times without overwriting existing user passwords, JWTs, or custom settings.
 */
export const runOrganizationBackfillMigration = async ({
  defaultOrganization = null,
  createMemberships = true,
} = {}) => {
  const summary = {
    organizationsCreated: 0,
    organizationsUpdated: 0,
    membershipsCreated: 0,
    usersUpdated: 0,
    kbsUpdated: 0,
    departmentsUpdated: 0,
    documentsUpdated: 0,
    conversationsUpdated: 0,
    messagesUpdated: 0,
  };

  if (defaultOrganization) {
    const defSlug = toOrgSlug(defaultOrganization);
    const res = await User.updateMany(
      { $or: [{ organization: null }, { organization: '' }, { organization: { $exists: false } }] },
      { $set: { organization: defSlug } }
    );
    summary.usersUpdated += res?.modifiedCount || 0;
  }

  const findSafe = async (Model, selectFields = null) => {
    const q = Model.find({});
    if (selectFields && typeof q?.select === 'function') {
      return await q.select(selectFields);
    }
    return await q;
  };

  const [users, kbs, departments, docs, conversations] = await Promise.all([
    findSafe(User, '_id name email role organization organizationRef department'),
    findSafe(KnowledgeBase),
    findSafe(Department),
    findSafe(Document),
    findSafe(Conversation),
  ]);

  const userList = Array.isArray(users) ? users : [];
  const kbList = Array.isArray(kbs) ? kbs : [];
  const deptList = Array.isArray(departments) ? departments : [];
  const docList = Array.isArray(docs) ? docs : [];
  const convList = Array.isArray(conversations) ? conversations : [];

  const orgCache = new Map();

  const registerOrgKey = (key, org) => {
    if (!key || !org) return;
    orgCache.set(String(key).trim().toLowerCase(), org);
    orgCache.set(toOrgSlug(key), org);
  };

  const existingOrgs = await Organization.find({});
  for (const org of Array.isArray(existingOrgs) ? existingOrgs : []) {
    if (org?.slug) registerOrgKey(org.slug, org);
    if (org?.name) registerOrgKey(org.name, org);
  }

  const ensureOrganization = async (rawName, preferredOwnerId = null) => {
    const clean = String(rawName || '').trim();
    if (!clean) return null;
    const slug = toOrgSlug(clean);
    const cached = orgCache.get(clean.toLowerCase()) || orgCache.get(slug);
    if (cached) {
      if (!cached.owner && preferredOwnerId) {
        cached.owner = preferredOwnerId;
        if (typeof cached.save === 'function') {
          await cached.save();
          summary.organizationsUpdated += 1;
        }
      }
      return cached;
    }

    let org = await Organization.findOne({ $or: [{ slug }, { name: clean }] });
    if (!org) {
      org = await Organization.create({
        name: clean,
        slug,
        owner: preferredOwnerId || null,
        createdBy: preferredOwnerId || null,
        status: 'active',
        isActive: true,
      });
      summary.organizationsCreated += 1;
    }
    registerOrgKey(clean, org);
    registerOrgKey(slug, org);
    return org;
  };

  // Discover all distinct legacy organization values across entities
  for (const kb of kbList) {
    if (kb?.organization) {
      await ensureOrganization(kb.organization, kb.owner || null);
    }
  }
  for (const u of userList) {
    if (u?.organization) {
      const preferredOwner = normalizeRole(u.role) === ROLES.ORG_ADMIN ? u._id : null;
      await ensureOrganization(u.organization, preferredOwner);
    }
  }
  for (const d of deptList) {
    if (d?.organization) {
      await ensureOrganization(d.organization, d.createdBy || null);
    }
  }
  for (const doc of docList) {
    if (doc?.organization) {
      await ensureOrganization(doc.organization, doc.uploadedBy || null);
    }
  }
  for (const conv of convList) {
    if (conv?.organization) {
      await ensureOrganization(conv.organization, conv.user || null);
    }
  }

  // Backfill User.organizationRef and OrganizationMembership records
  for (const u of userList) {
    if (!u?.organization) continue;
    const org = await ensureOrganization(u.organization);
    if (!org) continue;

    if (!u.organizationRef || String(u.organizationRef) !== String(org._id)) {
      const updateRes = await User.updateMany(
        { _id: u._id, $or: [{ organizationRef: null }, { organizationRef: { $exists: false } }] },
        { $set: { organizationRef: org._id } }
      );
      summary.usersUpdated += updateRes?.modifiedCount || 0;
    }

    if (createMemberships) {
      const existingMembership = await OrganizationMembership.findOne({
        organization: org._id,
        user: u._id,
      });
      if (!existingMembership) {
        const assignedRole = mapUserRoleToMembershipRole(u.role, Boolean(org.owner));
        await OrganizationMembership.create({
          organization: org._id,
          organizationSlug: org.slug || toOrgSlug(org.name),
          user: u._id,
          role: assignedRole,
          department: u.department || null,
          status: 'active',
        });
        summary.membershipsCreated += 1;

        if (assignedRole === 'owner' && !org.owner) {
          await Organization.updateMany(
            { _id: org._id, owner: null },
            { $set: { owner: u._id } }
          );
          org.owner = u._id;
          summary.organizationsUpdated += 1;
        }
      }
    }
  }

  // Backfill KnowledgeBase.organizationRef
  for (const kb of kbList) {
    if (!kb?.organization) continue;
    const org = await ensureOrganization(kb.organization, kb.owner || null);
    if (!org) continue;

    if (!kb.organizationRef || String(kb.organizationRef) !== String(org._id)) {
      const res = await KnowledgeBase.updateMany(
        { _id: kb._id, $or: [{ organizationRef: null }, { organizationRef: { $exists: false } }] },
        { $set: { organizationRef: org._id } }
      );
      summary.kbsUpdated += res?.modifiedCount || 0;
    }

    // Backfill Documents belonging to this KB when org string or ref is missing
    const docOrgUpdate = await Document.updateMany(
      {
        knowledgeBase: kb._id,
        $or: [
          { organization: null },
          { organization: { $exists: false } },
          { organizationRef: null },
          { organizationRef: { $exists: false } },
        ],
      },
      { $set: { organization: kb.organization, organizationRef: org._id } }
    );
    summary.documentsUpdated += docOrgUpdate?.modifiedCount || 0;

    // Backfill Conversations belonging to this KB
    const convOrgUpdate = await Conversation.updateMany(
      {
        knowledgeBase: kb._id,
        $or: [
          { organization: null },
          { organization: { $exists: false } },
          { organizationRef: null },
          { organizationRef: { $exists: false } },
        ],
      },
      { $set: { organization: kb.organization, organizationRef: org._id } }
    );
    summary.conversationsUpdated += convOrgUpdate?.modifiedCount || 0;

    // Backfill Messages belonging to this KB
    const msgOrgUpdate = await Message.updateMany(
      {
        knowledgeBase: kb._id,
        $or: [
          { organization: null },
          { organization: { $exists: false } },
          { organizationRef: null },
          { organizationRef: { $exists: false } },
        ],
      },
      { $set: { organization: kb.organization, organizationRef: org._id } }
    );
    summary.messagesUpdated += msgOrgUpdate?.modifiedCount || 0;
  }

  // Backfill any remaining Documents/Conversations/Departments that carry an org string directly
  for (const [orgKey, org] of orgCache.entries()) {
    if (!org?._id || !orgKey) continue;
    const deptRes = await Department.updateMany(
      {
        organization: orgKey,
        $or: [{ organizationRef: null }, { organizationRef: { $exists: false } }],
      },
      { $set: { organizationRef: org._id } }
    );
    summary.departmentsUpdated += deptRes?.modifiedCount || 0;

    const docRes = await Document.updateMany(
      {
        organization: orgKey,
        $or: [{ organizationRef: null }, { organizationRef: { $exists: false } }],
      },
      { $set: { organizationRef: org._id } }
    );
    summary.documentsUpdated += docRes?.modifiedCount || 0;

    const convRes = await Conversation.updateMany(
      {
        organization: orgKey,
        $or: [{ organizationRef: null }, { organizationRef: { $exists: false } }],
      },
      { $set: { organizationRef: org._id } }
    );
    summary.conversationsUpdated += convRes?.modifiedCount || 0;

    const msgRes = await Message.updateMany(
      {
        organization: orgKey,
        $or: [{ organizationRef: null }, { organizationRef: { $exists: false } }],
      },
      { $set: { organizationRef: org._id } }
    );
    summary.messagesUpdated += msgRes?.modifiedCount || 0;
  }

  return summary;
};
