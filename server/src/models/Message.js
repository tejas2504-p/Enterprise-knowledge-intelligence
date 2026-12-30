import mongoose from 'mongoose';

const messageCitationSchema = new mongoose.Schema(
  {
    document_id: { type: String, required: true },
    filename: { type: String, default: null },
    title: { type: String, default: null },
    fileType: { type: String, default: null },
    chunk_id: { type: String, default: null },
    page_number: { type: Number, default: null },
    excerpt: { type: String, required: true },
    score: { type: Number, required: true },
    dense_score: { type: Number, default: null },
    sparse_score: { type: Number, default: null },
    rerank_score: { type: Number, default: null },
    retrieval_sources: { type: [String], default: [] },
  },
  { _id: false }
);

const messageModelSchema = new mongoose.Schema(
  {
    conversation: {
      type: mongoose.Schema.ObjectId,
      ref: 'Conversation',
      required: true,
      index: true,
    },
    user: {
      type: mongoose.Schema.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    organization: {
      type: String,
      trim: true,
      default: null,
      index: true,
    },
    organizationRef: {
      type: mongoose.Schema.ObjectId,
      ref: 'Organization',
      default: null,
      index: true,
    },
    knowledgeBase: {
      type: mongoose.Schema.ObjectId,
      ref: 'KnowledgeBase',
      required: true,
      index: true,
    },
    role: {
      type: String,
      enum: ['user', 'assistant'],
      required: true,
    },
    content: {
      type: String,
      required: true,
    },
    citations: {
      type: [messageCitationSchema],
      default: [],
    },
    rewrittenQuery: {
      type: String,
      default: null,
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    insufficientEvidence: {
      type: Boolean,
      default: false,
    },
  },
  {
    timestamps: true,
  }
);

messageModelSchema.index({ conversation: 1, createdAt: 1 });
messageModelSchema.index({ user: 1, conversation: 1, createdAt: -1 });

const Message = mongoose.model('Message', messageModelSchema);

export default Message;
