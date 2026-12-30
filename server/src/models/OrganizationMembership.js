import mongoose from 'mongoose';

export const ORGANIZATION_MEMBERSHIP_ROLES = ['owner', 'org_admin', 'dept_admin', 'member'];
export const ORGANIZATION_MEMBERSHIP_STATUSES = ['active', 'invited', 'suspended'];

const organizationMembershipSchema = new mongoose.Schema(
  {
    organization: {
      type: mongoose.Schema.ObjectId,
      ref: 'Organization',
      required: [true, 'Organization reference is required'],
      index: true,
    },
    organizationSlug: {
      type: String,
      lowercase: true,
      trim: true,
      default: null,
      index: true,
    },
    user: {
      type: mongoose.Schema.ObjectId,
      ref: 'User',
      required: [true, 'User reference is required'],
      index: true,
    },
    role: {
      type: String,
      enum: ORGANIZATION_MEMBERSHIP_ROLES,
      default: 'member',
      index: true,
    },
    department: {
      type: String,
      trim: true,
      lowercase: true,
      default: null,
    },
    status: {
      type: String,
      enum: ORGANIZATION_MEMBERSHIP_STATUSES,
      default: 'active',
      index: true,
    },
    invitedBy: {
      type: mongoose.Schema.ObjectId,
      ref: 'User',
      default: null,
    },
    joinedAt: {
      type: Date,
      default: Date.now,
    },
  },
  {
    timestamps: true,
  }
);

organizationMembershipSchema.index({ organization: 1, user: 1 }, { unique: true });
organizationMembershipSchema.index({ user: 1, status: 1 });
organizationMembershipSchema.index({ organizationSlug: 1, user: 1 });

const OrganizationMembership = mongoose.model(
  'OrganizationMembership',
  organizationMembershipSchema
);

export default OrganizationMembership;
