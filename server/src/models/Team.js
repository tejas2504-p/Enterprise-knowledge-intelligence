import mongoose from 'mongoose';

export const TEAM_STATUSES = ['active', 'archived'];

const teamSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, 'Team name is required'],
      trim: true,
      maxlength: [100, 'Team name cannot exceed 100 characters'],
    },
    slug: {
      type: String,
      required: [true, 'Team slug is required'],
      lowercase: true,
      trim: true,
    },
    description: {
      type: String,
      trim: true,
      maxlength: [500, 'Description cannot exceed 500 characters'],
      default: '',
    },
    organization: {
      type: String,
      required: [true, 'Organization identifier is required for team'],
      trim: true,
      index: true,
    },
    organizationRef: {
      type: mongoose.Schema.ObjectId,
      ref: 'Organization',
      default: null,
      index: true,
    },
    department: {
      type: mongoose.Schema.ObjectId,
      ref: 'Department',
      required: [true, 'Department reference is required for team'],
      index: true,
    },
    departmentSlug: {
      type: String,
      lowercase: true,
      trim: true,
      default: null,
      index: true,
    },
    teamLead: {
      type: mongoose.Schema.ObjectId,
      ref: 'User',
      default: null,
      index: true,
    },
    members: {
      type: [
        {
          type: mongoose.Schema.ObjectId,
          ref: 'User',
        },
      ],
      default: [],
    },
    status: {
      type: String,
      enum: TEAM_STATUSES,
      default: 'active',
      index: true,
    },
    createdBy: {
      type: mongoose.Schema.ObjectId,
      ref: 'User',
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

teamSchema.pre('validate', function syncTeamDefaults(next) {
  if (!this.slug && this.name) {
    this.slug = String(this.name)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80);
  }

  if (Array.isArray(this.members)) {
    const seen = new Set();
    const deduped = [];
    for (const memberId of this.members) {
      if (!memberId) continue;
      const key = memberId.toString();
      if (!seen.has(key)) {
        seen.add(key);
        deduped.push(memberId);
      }
    }
    this.members = deduped;
  }

  next();
});

teamSchema.index({ department: 1, slug: 1 }, { unique: true });
teamSchema.index({ organization: 1, department: 1, status: 1 });
teamSchema.index({ members: 1 });

const Team = mongoose.model('Team', teamSchema);

export default Team;
