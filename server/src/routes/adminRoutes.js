import express from 'express';
import {
  listUsers,
  updateUserRoleAndPermissions,
  createOrganization,
  listOrganizations,
  createDepartment,
  listDepartments,
  listAuditLogs,
  triggerRbacMigration,
} from '../controllers/adminController.js';
import { protect, authorizeRoles } from '../middleware/authMiddleware.js';
import { ROLES } from '../utils/accessControl.js';

const router = express.Router();

router.use(protect);

router.get('/users', authorizeRoles(ROLES.SUPER_ADMIN, ROLES.ORG_ADMIN, ROLES.DEPT_ADMIN), listUsers);
router.patch(
  '/users/:id/role',
  authorizeRoles(ROLES.SUPER_ADMIN, ROLES.ORG_ADMIN, ROLES.DEPT_ADMIN),
  updateUserRoleAndPermissions
);

router
  .route('/organizations')
  .get(authorizeRoles(ROLES.SUPER_ADMIN, ROLES.ORG_ADMIN), listOrganizations)
  .post(authorizeRoles(ROLES.SUPER_ADMIN), createOrganization);

router
  .route('/departments')
  .get(listDepartments)
  .post(authorizeRoles(ROLES.SUPER_ADMIN, ROLES.ORG_ADMIN), createDepartment);

router.get(
  '/audit-logs',
  authorizeRoles(ROLES.SUPER_ADMIN, ROLES.ORG_ADMIN, ROLES.DEPT_ADMIN),
  listAuditLogs
);

router.post('/migrate-rbac', authorizeRoles(ROLES.SUPER_ADMIN), triggerRbacMigration);

export default router;
