import mongoose from 'mongoose';

export const ORGANIZATION_STATUSES = ['active', 'suspended', 'archived'];

export const DEFAULT_ORGANIZATION_SETTINGS = Object.freeze({
  defaultKbVisibility: 'organization',
  allowMemberKbCreation: true,
  maxDocumentSizeMb: 25,
  allowedFileTypes: ['pdf', 'docx', 'txt', 'md'],
  ragTopK: 5,
  ragSimilarityThreshold: 0.35,
  enableHybridSearch: true,
  enableReranking: true,
  enableQueryUnderstanding: true,
  retentionDays: 365,
});

export const mergeOrganizationSettings = (currentSettings = {}, patchSettings = {}) => {
  const base =
    currentSettings && typeof currentSettings === 'object' && !Array.isArray(currentSettings)
      ? currentSettings
      : {};
  const patch =
    patchSettings && typeof patchSettings === 'object' && !Array.isArray(patchSettings)
      ? patchSettings
      : {};

  return {
    ...DEFAULT_ORGANIZATION_SETTINGS,
    ...base,
    ...patch,
  };
};

const organizationSettingsSchema = new mongoose.Schema(
  {
    defaultKbVisibility: {
      type: String,
      enum: ['private', 'department', 'organization'],
      default: DEFAULT_ORGANIZATION_SETTINGS.defaultKbVisibility,
    },
    allowMemberKbCreation: {
      type: Boolean,
      default: DEFAULT_ORGANIZATION_SETTINGS.allowMemberKbCreation,
    },
    maxDocumentSizeMb: {
      type: Number,
      min: 1,
      max: 250,
      default: DEFAULT_ORGANIZATION_SETTINGS.maxDocumentSizeMb,
    },
    allowedFileTypes: {
      type: [String],
      default: () => [...DEFAULT_ORGANIZATION_SETTINGS.allowedFileTypes],
    },
    ragTopK: {
      type: Number,
      min: 1,
      max: 30,
      default: DEFAULT_ORGANIZATION_SETTINGS.ragTopK,
    },
    ragSimilarityThreshold: {
      type: Number,
      min: 0,
      max: 1,
      default: DEFAULT_ORGANIZATION_SETTINGS.ragSimilarityThreshold,
    },
    enableHybridSearch: {
      type: Boolean,
      default: DEFAULT_ORGANIZATION_SETTINGS.enableHybridSearch,
    },
    enableReranking: {
      type: Boolean,
      default: DEFAULT_ORGANIZATION_SETTINGS.enableReranking,
    },
    enableQueryUnderstanding: {
      type: Boolean,
      default: DEFAULT_ORGANIZATION_SETTINGS.enableQueryUnderstanding,
    },
    retentionDays: {
      type: Number,
      min: 1,
      max: 3650,
      default: DEFAULT_ORGANIZATION_SETTINGS.retentionDays,
    },
  },
  {
    _id: false,
    minimize: false,
    strict: false,
  }
);

const organizationSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, 'Organization name is required'],
      trim: true,
      maxlength: [120, 'Organization name cannot exceed 120 characters'],
    },
    slug: {
      type: String,
      required: [true, 'Organization slug is required'],
      unique: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    description: {
      type: String,
      trim: true,
      maxlength: [500, 'Description cannot exceed 500 characters'],
      default: '',
    },
    logo: {
      type: String,
      trim: true,
      maxlength: [500, 'Logo URL cannot exceed 500 characters'],
      default: '',
    },
    domain: {
      type: String,
      trim: true,
      lowercase: true,
      maxlength: [253, 'Domain cannot exceed 253 characters'],
      default: undefined,
      index: { unique: true, sparse: true },
    },
    owner: {
      type: mongoose.Schema.ObjectId,
      ref: 'User',
      default: null,
      index: true,
    },
    status: {
      type: String,
      enum: ORGANIZATION_STATUSES,
      default: 'active',
      index: true,
    },
    isActive: {
      type: Boolean,
      default: true,
      index: true,
    },
    createdBy: {
      type: mongoose.Schema.ObjectId,
      ref: 'User',
      default: null,
    },
    settings: {
      type: organizationSettingsSchema,
      default: () => ({ ...DEFAULT_ORGANIZATION_SETTINGS }),
    },
  },
  {
    timestamps: true,
  }
);

organizationSchema.pre('validate', function syncOrganizationDefaults(next) {
  if (!this.slug && this.name) {
    this.slug = String(this.name)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80);
  }

  if (this.domain === '' || this.domain === null) {
    this.domain = undefined;
  }

  if (!this.owner && this.createdBy) {
    this.owner = this.createdBy;
  }

  if (this.isModified('status')) {
    this.isActive = this.status === 'active';
  } else if (this.isModified('isActive')) {
    this.status = this.isActive ? 'active' : 'suspended';
  } else if (!this.status) {
    this.status = this.isActive === false ? 'suspended' : 'active';
  } else {
    this.isActive = this.status === 'active';
  }

  next();
});

const Organization = mongoose.model('Organization', organizationSchema);

export default Organization;
