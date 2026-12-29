export const ROLES = {
  SUPER_ADMIN: 'super_admin',
  ORG_ADMIN: 'org_admin',
  DEPT_ADMIN: 'dept_admin',
  USER: 'user',
};

const extractId = (val) => {
  if (!val) return null;
  if (typeof val === 'string') return val;
  if (val._id) return String(val._id);
  return String(val);
};

export const normalizeRole = (rawRole) => {
  if (!rawRole || typeof rawRole !== 'string') return ROLES.USER;
  const clean = rawRole.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (clean === 'super_admin') return ROLES.SUPER_ADMIN;
  if (clean === 'org_admin' || clean === 'admin' || clean === 'organization_admin') {
    return ROLES.ORG_ADMIN;
  }
  if (clean === 'dept_admin' || clean === 'department_admin') return ROLES.DEPT_ADMIN;
  return ROLES.USER;
};

export const formatRoleLabel = (rawRole) => {
  const role = normalizeRole(rawRole);
  if (role === ROLES.SUPER_ADMIN) return 'Super Admin';
  if (role === ROLES.ORG_ADMIN) return 'Org Admin';
  if (role === ROLES.DEPT_ADMIN) return 'Dept Admin';
  return 'Standard User';
};

export const isAdminRole = (user) => {
  const role = normalizeRole(user?.role);
  return role === ROLES.SUPER_ADMIN || role === ROLES.ORG_ADMIN;
};

export const sameOrganization = (user, resourceOrg) => {
  if (!user) return false;
  if (normalizeRole(user.role) === ROLES.SUPER_ADMIN) return true;
  if (!resourceOrg) return true;
  return Boolean(user.organization && user.organization === resourceOrg);
};

const findKbAclRole = (user, kb) => {
  if (!Array.isArray(kb?.permissions)) return null;
  const uid = extractId(user?._id);
  if (!uid) return null;
  const match = kb.permissions.find((entry) => extractId(entry?.user) === uid);
  return match?.role || null;
};

const findDocAclAccess = (user, doc) => {
  if (!Array.isArray(doc?.permissions)) return null;
  const uid = extractId(user?._id);
  if (!uid) return null;
  const match = doc.permissions.find((entry) => extractId(entry?.user) === uid);
  return match?.access || null;
};

export const canModifyKb = (user, kb) => {
  if (!user || !kb) return false;
  if (!sameOrganization(user, kb.organization)) return false;
  if (isAdminRole(user)) return true;

  const uid = extractId(user._id);
  const ownerId = extractId(kb.owner);
  if (uid && ownerId && uid === ownerId) return true;

  if (findKbAclRole(user, kb) === 'manager') return true;

  if (
    normalizeRole(user.role) === ROLES.DEPT_ADMIN &&
    user.department &&
    kb.department === user.department &&
    kb.visibility === 'department'
  ) {
    return true;
  }

  return false;
};

export const canUploadToKb = (user, kb) => {
  if (!user || !kb) return false;
  if (canModifyKb(user, kb)) return true;
  const acl = findKbAclRole(user, kb);
  return acl === 'editor' || acl === 'manager';
};

export const canDeleteDocument = (user, doc, kb = null) => {
  if (!user || !doc) return false;
  if (!sameOrganization(user, doc.organization || kb?.organization)) return false;
  if (isAdminRole(user)) return true;

  const uid = extractId(user._id);
  if (uid && extractId(doc.uploadedBy) === uid) return true;
  if (kb && canModifyKb(user, kb)) return true;
  if (findDocAclAccess(user, doc) === 'manage') return true;

  const effDept = doc.department || kb?.department;
  if (
    normalizeRole(user.role) === ROLES.DEPT_ADMIN &&
    user.department &&
    effDept === user.department &&
    doc.visibility !== 'restricted' &&
    doc.visibility !== 'private'
  ) {
    return true;
  }

  return false;
};
