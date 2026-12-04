const mongoose = require('mongoose');

const activityLogSchema = new mongoose.Schema(
  {
    admin: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Admin',
      default: null,
    },
    adminName: {
      type: String,
      trim: true,
      default: 'System',
    },
    adminEmail: {
      type: String,
      trim: true,
      default: '',
    },
    adminRole: {
      type: String,
      trim: true,
      default: '',
    },
    action: {
      type: String,
      required: true,
      trim: true,
    },
    entityType: {
      type: String,
      enum: ['admin', 'student', 'seat', 'booking', 'payment', 'plan', 'email', 'settings', 'import', 'system'],
      default: 'system',
    },
    entityId: {
      type: String,
      default: '',
    },
    entityLabel: {
      type: String,
      trim: true,
      default: '',
    },
    details: {
      type: String,
      trim: true,
      default: '',
    },
    meta: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    ipAddress: {
      type: String,
      default: '',
    },
  },
  { timestamps: true }
);

activityLogSchema.index({ createdAt: -1 });
activityLogSchema.index({ action: 1 });
activityLogSchema.index({ entityType: 1 });

module.exports = mongoose.model('ActivityLog', activityLogSchema);
