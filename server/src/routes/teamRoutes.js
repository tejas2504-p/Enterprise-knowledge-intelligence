import express from 'express';
import {
  addTeamMember,
  assignTeamLead,
  createTeam,
  deleteTeam,
  getTeamById,
  getTeamMembers,
  listTeams,
  removeTeamMember,
  updateTeam,
} from '../controllers/teamController.js';
import { protect } from '../middleware/authMiddleware.js';

const router = express.Router();

router.use(protect);

router.route('/').get(listTeams).post(createTeam);
router.route('/:id').get(getTeamById).patch(updateTeam).delete(deleteTeam);

router.patch('/:id/lead', assignTeamLead);
router.route('/:id/members').get(getTeamMembers).post(addTeamMember);
router.delete('/:id/members/:userId', removeTeamMember);

export default router;
