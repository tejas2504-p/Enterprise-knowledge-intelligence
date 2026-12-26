import mongoose from 'mongoose';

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

departmentSchema.index({ organization: 1, slug: 1 }, { unique: true });

const Department = mongoose.model('Department', departmentSchema);

export default Department;
