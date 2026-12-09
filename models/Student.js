const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const studentSchema = new mongoose.Schema(
  {
    studentId: {
      type: String,
      unique: true,
      sparse: true,
      trim: true,
    },
    fullName: {
      type: String,
      required: [true, 'Full name is required'],
      trim: true,
    },
    parentName: {
      type: String,
      trim: true,
      default: '',
    },
    dateOfBirth: {
      type: Date,
      default: null,
    },
    gender: {
      type: String,
      enum: ['male', 'female', 'other', ''],
      default: 'male',
    },
    mobile: {
      type: String,
      required: [true, 'Mobile number is required'],
      unique: true,
      trim: true,
    },
    email: {
      type: String,
      unique: true,
      sparse: true,
      lowercase: true,
      trim: true,
    },
    password: {
      type: String,
      default: null,
    },
    address: {
      type: String,
      trim: true,
      default: '',
    },
    emergencyContact: {
      type: String,
      trim: true,
      default: '',
    },
    idProofType: {
      type: String,
      trim: true,
      default: 'Aadhaar Card',
    },
    idProofNumber: {
      type: String,
      trim: true,
      default: '',
    },
    idProofLast4: {
      type: String,
      trim: true,
      default: '',
    },
    educationLevel: {
      type: String,
      trim: true,
      default: '',
    },
    preparingFor: {
      type: String,
      trim: true,
      default: '',
    },
    membershipSlot: {
      type: String,
      trim: true,
      default: 'Full Day Slot (Unlimited)',
    },
    subscriptionPlan: {
      type: String,
      trim: true,
      default: '1 Month Plan',
    },
    slotTiming: {
      type: String,
      trim: true,
      default: '6:00 AM - 10:00 PM (Full Day)',
    },
    declarationAccepted: {
      type: Boolean,
      default: true,
    },
    // Legacy optional fields for backward compatibility with existing records
    city: {
      type: String,
      trim: true,
      default: '',
    },
    state: {
      type: String,
      trim: true,
      default: '',
    },
    pincode: {
      type: String,
      trim: true,
      default: '',
    },
    college: {
      type: String,
      trim: true,
      default: '',
    },
    course: {
      type: String,
      trim: true,
      default: '',
    },
    semester: {
      type: String,
      trim: true,
      default: '',
    },
    joiningDate: {
      type: Date,
      default: Date.now,
    },
    registrationDate: {
      type: Date,
      default: Date.now,
    },
    profilePhoto: {
      type: String,
      default: null,
    },
    registrationFee: {
      type: Number,
      default: 150,
    },
    paymentMethod: {
      type: String,
      enum: ['online', 'cash'],
      default: 'online',
    },
    paymentStatus: {
      type: String,
      enum: ['pending', 'paid', 'due', 'needs_review', 'failed', 'none'],
      default: 'pending',
    },
    balanceDue: {
      type: Number,
      default: 0,
    },
    isImported: {
      type: Boolean,
      default: false,
    },
    importBatchId: {
      type: String,
      default: '',
    },
    expiryReminderApproved: {
      type: Boolean,
      default: false,
    },
    approvalStatus: {
      type: String,
      enum: ['pending', 'approved', 'rejected'],
      default: 'pending',
    },
    accountStatus: {
      type: String,
      enum: ['pending', 'active', 'inactive', 'rejected', 'expired', 'archived'],
      default: 'pending',
    },
    emailStatus: {
      type: String,
      enum: ['pending', 'sent', 'failed'],
      default: 'pending',
    },
    paymentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Payment',
      default: null,
    },
    planId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Plan',
      default: null,
    },
    planStartDate: {
      type: Date,
      default: null,
    },
    planEndDate: {
      type: Date,
      default: null,
    },
    totalFee: {
      type: Number,
      default: 150,
    },
    notes: {
      type: String,
      trim: true,
      default: '',
    },
    isDeleted: {
      type: Boolean,
      default: false,
    },
    deletedAt: {
      type: Date,
      default: null,
    },
    deletedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Admin',
      default: null,
    },
    // Self-service password reset OTP & session invalidation
    resetOtpHash: {
      type: String,
      default: null,
    },
    resetOtpExpiresAt: {
      type: Date,
      default: null,
    },
    resetOtpAttempts: {
      type: Number,
      default: 0,
    },
    resetOtpLockedUntil: {
      type: Date,
      default: null,
    },
    resetOtpLastSentAt: {
      type: Date,
      default: null,
    },
    resetOtpUsed: {
      type: Boolean,
      default: false,
    },
    passwordChangedAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

// Hash password before saving (skip if password is null/unset e.g. CSV import)
studentSchema.pre('save', async function (next) {
  if (this.email === '') this.email = undefined;
  if (!this.isModified('password') || !this.password) return next();
  const salt = await bcrypt.genSalt(12);
  this.password = await bcrypt.hash(this.password, salt);
  next();
});

// Compare password
studentSchema.methods.comparePassword = async function (candidatePassword) {
  if (!this.password || !candidatePassword) return false;
  return bcrypt.compare(candidatePassword, this.password);
};

// Remove password and sensitive reset hash from JSON output
studentSchema.methods.toJSON = function () {
  const obj = this.toObject();
  delete obj.password;
  delete obj.resetOtpHash;
  return obj;
};

module.exports = mongoose.model('Student', studentSchema);
