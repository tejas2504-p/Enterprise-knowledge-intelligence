import mongoose from 'mongoose';

export const DEPARTMENT_STATUSES = ['active', 'archived'];

const departmentSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, 'Department name is required'],
      trim: true,
      maxlength: [100, 'Department name cannot exceed 100 characters'],
    },
    slug: {
      type: String,
      required: [true, 'Department slug is required'],
      lowercase: true,
      trim: true,
    },
    organization: {
      type: String,
      required: [true, 'Organization identifier is required for department'],
      trim: true,
      index: true,
    },
    organizationRef: {
      type: mongoose.Schema.ObjectId,
      ref: 'Organization',
      default: null,
      index: true,
    },
    description: {
      type: String,
      trim: true,
      maxlength: [500, 'Description cannot exceed 500 characters'],
      default: '',
    },
    departmentHead: {
      type: mongoose.Schema.ObjectId,
      ref: 'User',
      default: null,
      index: true,
    },
    status: {
      type: String,
      enum: DEPARTMENT_STATUSES,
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
  },
  {
    timestamps: true,
  }
);

departmentSchema.pre('validate', function syncDepartmentDefaults(next) {
  if (!this.slug && this.name) {
    this.slug = String(this.name)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80);
  }

  if (this.isModified('status')) {
    this.isActive = this.status === 'active';
  } else if (this.isModified('isActive')) {
    this.status = this.isActive ? 'active' : 'archived';
  } else if (!this.status) {
    this.status = this.isActive === false ? 'archived' : 'active';
  } else {
    this.isActive = this.status === 'active';
  }

  next();
});

departmentSchema.index({ organization: 1, slug: 1 }, { unique: true });

const Department = mongoose.model('Department', departmentSchema);

export default Department;
