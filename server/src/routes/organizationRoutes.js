import express from 'express';
import {
  addOrganizationMember,
  createOrganization,
  deleteOrganization,
  getOrganizationById,
  getOrganizationMembers,
  getOrganizations,
  removeOrganizationMember,
  switchActiveOrganization,
  updateOrganization,
  updateOrganizationMember,
} from '../controllers/organizationController.js';
import { protect } from '../middleware/authMiddleware.js';

const router = express.Router();

router.use(protect);

router.post('/switch', switchActiveOrganization);
router.route('/').post(createOrganization).get(getOrganizations);

router.post('/:id/switch', switchActiveOrganization);
router
  .route('/:id')
  .get(getOrganizationById)
  .patch(updateOrganization)
  .delete(deleteOrganization);

router
  .route('/:id/members')
  .get(getOrganizationMembers)
  .post(addOrganizationMember);

router
  .route('/:id/members/:userId')
  .patch(updateOrganizationMember)
  .delete(removeOrganizationMember);

export default router;
