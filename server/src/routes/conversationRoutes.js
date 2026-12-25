import express from 'express';
import {
  createConversation,
  getConversations,
  getConversationById,
  updateConversation,
  deleteConversation,
  postConversationMessage,
} from '../controllers/ragController.js';
import { protect } from '../middleware/authMiddleware.js';

const router = express.Router();

router.use(protect);

router.route('/')
  .post(createConversation)
  .get(getConversations);

router.route('/:id')
  .get(getConversationById)
  .patch(updateConversation)
  .delete(deleteConversation);

router.post('/:id/messages', postConversationMessage);

export default router;
