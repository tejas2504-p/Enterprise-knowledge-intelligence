import User from '../models/User.js';
import Organization from '../models/Organization.js';
import Department from '../models/Department.js';
import KnowledgeBase from '../models/KnowledgeBase.js';
import Document from '../models/Document.js';
import { runOrganizationBackfillMigration } from './orgMigration.js';

const toSlug = (val) =>
  String(val || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'default';

/**
 * Idempotent migration helper to upgrade legacy records to enterprise RBAC safely
 * without invalidating passwords, JWT sessions, or existing user access:
 * - Maps legacy role='admin' -> 'org_admin' (optional when mapLegacyAdmin=true)
 * - Ensures referenced Organization & Department documents exist
 * - Backfills missing Document.organization from parent KnowledgeBase.organization
 */
export const runRbacCompatibilityMigration = async ({
  mapLegacyAdmin = true,
  defaultOrganization = null,
  includeOrganizationBackfill = false,
} = {}) => {
  const summary = {
    usersMigrated: 0,
    usersOrgBackfilled: 0,
    organizationsCreated: 0,
    departmentsCreated: 0,
    documentsOrgBackfilled: 0,
  };

  if (mapLegacyAdmin) {
    const res = await User.updateMany(
      { role: 'admin' },
      { $set: { role: 'org_admin' } }
    );
    summary.usersMigrated = res?.modifiedCount || 0;
  }

  if (defaultOrganization) {
    const orgRes = await User.updateMany(
      { organization: null },
      { $set: { organization: defaultOrganization } }
    );
    summary.usersOrgBackfilled = orgRes?.modifiedCount || 0;
  }

  // Ensure Organization and Department lookup documents exist for active tenant strings
  const kbs = await KnowledgeBase.find({});
  for (const kb of Array.isArray(kbs) ? kbs : []) {
    if (kb.organization) {
      const slug = toSlug(kb.organization);
      const existingOrg = await Organization.findOne({ slug });
      if (!existingOrg) {
        await Organization.create({
          name: kb.organization,
          slug,
          createdBy: kb.owner || null,
        });
        summary.organizationsCreated += 1;
      }

      if (kb.department) {
        const deptSlug = toSlug(kb.department);
        const existingDept = await Department.findOne({
          organization: kb.organization,
          slug: deptSlug,
        });
        if (!existingDept) {
          await Department.create({
            name: kb.department,
            slug: deptSlug,
            organization: kb.organization,
            createdBy: kb.owner || null,
          });
          summary.departmentsCreated += 1;
        }
      }

      const docRes = await Document.updateMany(
        { knowledgeBase: kb._id, $or: [{ organization: null }, { organization: { $exists: false } }] },
        { $set: { organization: kb.organization } }
      );
      summary.documentsOrgBackfilled += docRes?.modifiedCount || 0;
    }
  }

  if (includeOrganizationBackfill) {
    summary.organizationBackfill = await runOrganizationBackfillMigration({
      defaultOrganization,
    });
  }

  return summary;
};
