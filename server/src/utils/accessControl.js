/**
 * Enterprise Role-Based Access Control (RBAC) & Resource-Level Permission Engine.
 *
 * Role hierarchy:
 * - super_admin : Platform-wide governance across all organizations and resources
 * - org_admin   : Full administration strictly within assigned organization (alias for legacy 'admin')
 * - dept_admin  : Department administration strictly within assigned organization + department
 * - user        : Standard user with owner / ACL / org-wide / department-scoped access
 */

export const ROLES = {
  SUPER_ADMIN: 'super_admin',
  ORG_ADMIN: 'org_admin',
  DEPT_ADMIN: 'dept_admin',
  USER: 'user',
};

export const mapMembershipRoleToUserRole = (membershipRole) => {
  const clean = String(membershipRole || '').trim().toLowerCase();
  if (clean === 'owner' || clean === 'org_admin') return ROLES.ORG_ADMIN;
  if (clean === 'dept_admin') return ROLES.DEPT_ADMIN;
  return ROLES.USER;
};

export const isOrganizationActive = (org) => {
  if (!org) return true;
  if (typeof org.status === 'string') {
    return org.status === 'active';
  }
  return org.isActive !== false;
};

const extractId = (val) => {
  if (!val) return null;
  if (typeof val === 'string') return val;
  if (val._id) return val._id.toString();
  if (typeof val.toString === 'function') return val.toString();
  return null;
};

export const normalizeRole = (rawRole) => {
  if (!rawRole || typeof rawRole !== 'string') return ROLES.USER;
  const clean = rawRole.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (clean === 'super_admin') return ROLES.SUPER_ADMIN;
  if (clean === 'org_admin' || clean === 'admin' || clean === 'organization_admin') {
    return ROLES.ORG_ADMIN;
  }
  if (clean === 'dept_admin' || clean === 'department_admin') {
    return ROLES.DEPT_ADMIN;
  }
  return ROLES.USER;
};

export const isSuperAdmin = (user) => normalizeRole(user?.role) === ROLES.SUPER_ADMIN;
export const isOrgAdmin = (user) => normalizeRole(user?.role) === ROLES.ORG_ADMIN;
export const isDeptAdmin = (user) => normalizeRole(user?.role) === ROLES.DEPT_ADMIN;
export const isAdmin = (user) => isSuperAdmin(user) || isOrgAdmin(user);

/**
 * Enforce strict multi-tenant organization boundary.
 * Only super_admin bypasses organization isolation.
 * Supports both legacy string slugs (`organization`) and immutable ObjectId refs (`organizationRef`).
 */
export const sameOrganization = (user, resourceOrOrg, parentOrOrg = null) => {
  if (!user) return false;
  if (isSuperAdmin(user)) return true;

  const parseTenant = (val) => {
    if (!val) return { slug: null, ref: null };
    if (typeof val === 'string') {
      const clean = val.trim().toLowerCase();
      return { slug: clean || null, ref: null };
    }
    if (val._bsontype === 'ObjectId' || val.constructor?.name === 'ObjectId') {
      return { slug: null, ref: extractId(val) };
    }
    const slug =
      typeof val.organization === 'string' && val.organization.trim()
        ? val.organization.trim().toLowerCase()
        : typeof val.slug === 'string' && val.slug.trim()
          ? val.slug.trim().toLowerCase()
          : null;
    const ref = extractId(val.organizationRef || (val.slug !== undefined ? val._id : null));
    return { slug, ref };
  };

  const res = parseTenant(resourceOrOrg);
  const par = parseTenant(parentOrOrg);
  const effectiveSlug = res.slug || par.slug || null;
  const effectiveRef = res.ref || par.ref || null;

  if (!effectiveSlug && !effectiveRef) {
    return true;
  }

  const userSlug =
    typeof user.organization === 'string' && user.organization.trim()
      ? user.organization.trim().toLowerCase()
      : null;
  const userRef = extractId(user.organizationRef);

  if (effectiveRef && userRef) {
    return effectiveRef === userRef;
  }
  if (effectiveSlug && userSlug) {
    return effectiveSlug === userSlug;
  }
  return false;
};

export const matchesTenant = sameOrganization;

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

const isDocExplicitlyDenied = (user, doc) => {
  if (!Array.isArray(doc?.deniedUsers)) return false;
  const uid = extractId(user?._id);
  if (!uid) return false;
  return doc.deniedUsers.some((entry) => extractId(entry) === uid);
};

export const canUserViewKB = (user, kb) => {
  if (!user || !kb) return false;
  if (!sameOrganization(user, kb)) return false;

  if (isSuperAdmin(user) || isOrgAdmin(user)) return true;

  const uid = extractId(user._id);
  const ownerId = extractId(kb.owner);
  if (ownerId && uid && ownerId === uid) return true;

  if (findKbAclRole(user, kb)) return true;

  if (kb.visibility === 'organization') return true;

  if (kb.visibility === 'department' && user.department) {
    if (kb.department === user.department) return true;
    if (Array.isArray(kb.allowedDepartments) && kb.allowedDepartments.includes(user.department)) {
      return true;
    }
  }

  return false;
};

export const canUserModifyKB = (user, kb) => {
  if (!user || !kb) return false;
  if (!sameOrganization(user, kb)) return false;

  if (isSuperAdmin(user) || isOrgAdmin(user)) return true;

  const uid = extractId(user._id);
  const ownerId = extractId(kb.owner);
  if (ownerId && uid && ownerId === uid) return true;

  if (findKbAclRole(user, kb) === 'manager') return true;

  if (
    isDeptAdmin(user) &&
    user.department &&
    kb.department === user.department &&
    kb.visibility === 'department'
  ) {
    return true;
  }

  return false;
};

export const canUserUploadToKB = (user, kb) => {
  if (!canUserViewKB(user, kb)) return false;
  if (canUserModifyKB(user, kb)) return true;

  const aclRole = findKbAclRole(user, kb);
  if (aclRole === 'editor' || aclRole === 'manager') return true;

  return false;
};

export const canUserReadDocument = (user, doc, kb) => {
  if (!user || !doc || !kb) return false;

  // Permission inheritance: access to parent KB is mandatory before inspecting child documents
  if (!canUserViewKB(user, kb)) return false;
  if (!sameOrganization(user, doc, kb)) return false;

  if (isSuperAdmin(user) || isOrgAdmin(user)) return true;

  const uid = extractId(user._id);
  const uploaderId = extractId(doc.uploadedBy);
  const kbOwnerId = extractId(kb.owner);
  const kbAcl = findKbAclRole(user, kb);

  // Explicit per-user deny takes precedence over normal visibility unless super/org admin
  if (isDocExplicitlyDenied(user, doc) && kbOwnerId !== uid) {
    return false;
  }

  if ((uid && uploaderId === uid) || (uid && kbOwnerId === uid) || kbAcl === 'manager') {
    return true;
  }

  const docAcl = findDocAclAccess(user, doc);
  if (docAcl === 'read' || docAcl === 'manage') {
    return true;
  }

  if (doc.visibility === 'restricted') {
    return false;
  }

  if (doc.inheritKbPermissions === false && doc.visibility === 'private') {
    return false;
  }

  const effectiveDocDept = doc.department || kb.department || null;
  if (isDeptAdmin(user) && user.department && effectiveDocDept === user.department) {
    return true;
  }

  const kbAllowedByDeptShare =
    kb.visibility === 'department' &&
    Boolean(user.department) &&
    Array.isArray(kb.allowedDepartments) &&
    kb.allowedDepartments.includes(user.department);
  const hasExplicitKbAccess = Boolean(kbAcl) || kbAllowedByDeptShare;

  if (
    doc.department &&
    kb.visibility !== 'organization' &&
    doc.department !== user.department &&
    (!hasExplicitKbAccess || doc.department !== kb.department)
  ) {
    return false;
  }

  return true;
};

export const canUserManageDocument = (user, doc, kb) => {
  if (!user || !doc) return false;
  if (!sameOrganization(user, doc, kb)) return false;

  if (isSuperAdmin(user) || isOrgAdmin(user)) return true;

  if (kb && !canUserViewKB(user, kb)) return false;
  if (isDocExplicitlyDenied(user, doc)) return false;

  const uid = extractId(user._id);
  const uploaderId = extractId(doc.uploadedBy);
  const kbOwnerId = extractId(kb?.owner);
  const kbAcl = kb ? findKbAclRole(user, kb) : null;

  if ((uid && uploaderId === uid) || (uid && kbOwnerId === uid) || kbAcl === 'manager') {
    return true;
  }

  if (findDocAclAccess(user, doc) === 'manage') {
    return true;
  }

  const effectiveDept = doc.department || kb?.department || null;
  if (
    isDeptAdmin(user) &&
    user.department &&
    effectiveDept === user.department &&
    doc.visibility !== 'restricted' &&
    doc.visibility !== 'private'
  ) {
    return true;
  }

  return false;
};

export const canUserDeleteDocument = canUserManageDocument;

export const canAdminManageUser = (actor, targetUser, { newRole = null, newOrganization = undefined } = {}) => {
  if (!actor || !targetUser) return false;
  if (isSuperAdmin(actor)) return true;

  if (!sameOrganization(actor, targetUser)) return false;

  if (newOrganization !== undefined && newOrganization !== actor.organization) {
    return false;
  }

  const canonicalTargetRole = normalizeRole(targetUser.role);
  if (canonicalTargetRole === ROLES.SUPER_ADMIN) {
    return false;
  }

  const canonicalNewRole = newRole ? normalizeRole(newRole) : null;
  if (canonicalNewRole === ROLES.SUPER_ADMIN) {
    return false;
  }

  if (isOrgAdmin(actor)) {
    return true;
  }

  if (isDeptAdmin(actor)) {
    if (!actor.department || targetUser.department !== actor.department) return false;
    if (canonicalTargetRole === ROLES.ORG_ADMIN) return false;
    if (canonicalNewRole && (canonicalNewRole === ROLES.ORG_ADMIN || canonicalNewRole === ROLES.SUPER_ADMIN)) {
      return false;
    }
    return true;
  }

  return false;
};

export const doesUserMatchDepartment = (user, dept) => {
  if (!user || !dept) return false;
  if (user.departmentRef && dept._id && extractId(user.departmentRef) === extractId(dept._id)) {
    return true;
  }
  const userDept = typeof user.department === 'string' ? user.department.trim().toLowerCase() : null;
  if (!userDept) return false;
  const deptName = typeof dept.name === 'string' ? dept.name.trim().toLowerCase() : null;
  const deptSlug = typeof dept.slug === 'string' ? dept.slug.trim().toLowerCase() : null;
  return Boolean((deptName && userDept === deptName) || (deptSlug && userDept === deptSlug));
};

export const isDepartmentHead = (user, dept) => {
  if (!user?._id || !dept?.departmentHead) return false;
  return extractId(user._id) === extractId(dept.departmentHead);
};

export const isTeamLead = (user, team) => {
  if (!user?._id || !team?.teamLead) return false;
  return extractId(user._id) === extractId(team.teamLead);
};

export const canUserCreateDepartment = (user, targetOrg = null) => {
  if (!user) return false;
  if (isSuperAdmin(user)) return true;
  if (!isOrgAdmin(user)) return false;
  if (targetOrg && !sameOrganization(user, targetOrg)) return false;
  return true;
};

export const canUserViewDepartment = (user, dept) => {
  if (!user || !dept) return false;
  return sameOrganization(user, dept);
};

export const canUserManageDepartment = (user, dept) => {
  if (!user || !dept) return false;
  if (!sameOrganization(user, dept)) return false;
  if (isSuperAdmin(user) || isOrgAdmin(user)) return true;
  if (isDeptAdmin(user) && doesUserMatchDepartment(user, dept)) return true;
  if (isDepartmentHead(user, dept)) return true;
  return false;
};

export const canUserDeleteDepartment = (user, dept) => {
  if (!user || !dept) return false;
  if (!sameOrganization(user, dept)) return false;
  return isSuperAdmin(user) || isOrgAdmin(user);
};

export const canUserAssignTeamLead = (user, dept) => canUserManageDepartment(user, dept);

export const canUserManageTeam = (user, team, dept = null) => {
  if (!user || !team) return false;
  if (!sameOrganization(user, team, dept)) return false;
  if (dept && canUserManageDepartment(user, dept)) return true;
  if (!dept && (isSuperAdmin(user) || isOrgAdmin(user))) return true;
  if (isTeamLead(user, team)) return true;
  return false;
};
