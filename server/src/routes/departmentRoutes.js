import express from 'express';
import {
  archiveDepartment,
  assignDepartmentMember,
  createDepartment,
  deleteDepartment,
  getDepartmentById,
  getDepartmentMembers,
  getEligibleOrganizationUsers,
  listDepartments,
  removeDepartmentMember,
  updateDepartment,
} from '../controllers/departmentController.js';
import { createTeam, listTeams } from '../controllers/teamController.js';
import { protect } from '../middleware/authMiddleware.js';

const router = express.Router();

router.use(protect);

router.get('/eligible-members', getEligibleOrganizationUsers);
router.route('/').get(listDepartments).post(createDepartment);

router.route('/:id').get(getDepartmentById).patch(updateDepartment).delete(deleteDepartment);
router.post('/:id/archive', archiveDepartment);

router.route('/:id/members').get(getDepartmentMembers).post(assignDepartmentMember);
router.delete('/:id/members/:userId', removeDepartmentMember);

router.route('/:departmentId/teams').get(listTeams).post(createTeam);

export default router;
