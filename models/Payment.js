const mongoose = require('mongoose');

const paymentSchema = new mongoose.Schema(
  {
    student: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Student',
      required: true,
    },
    amount: {
      type: Number,
      required: true,
      default: 150,
    },
    currency: {
      type: String,
      default: 'INR',
    },
    paymentMethod: {
      type: String,
      enum: ['online', 'cash'],
      required: true,
      default: 'online',
    },
    status: {
      type: String,
      enum: ['pending', 'paid', 'due', 'needs_review', 'failed', 'refunded', 'cancelled'],
      default: 'pending',
    },
    plan: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Plan',
      default: null,
    },
    planName: {
      type: String,
      trim: true,
      default: '',
    },
    booking: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Booking',
      default: null,
    },
    receiptNumber: {
      type: String,
      trim: true,
      default: '',
    },
    isPartial: {
      type: Boolean,
      default: false,
    },
    notes: {
      type: String,
      trim: true,
      default: '',
    },
    recordedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Admin',
      default: null,
    },
    refundedAt: {
      type: Date,
      default: null,
    },
    refundReason: {
      type: String,
      trim: true,
      default: '',
    },
    refundedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Admin',
      default: null,
    },
    isVoided: {
      type: Boolean,
      default: false,
    },
    voidedAt: {
      type: Date,
      default: null,
    },
    voidedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Admin',
      default: null,
    },
    voidReason: {
      type: String,
      trim: true,
      default: '',
    },
    // Online gateway fields
    orderId: {
      type: String,
      sparse: true,
      default: null,
    },
    paymentId: {
      type: String,
      sparse: true,
      default: null,
    },
    signature: {
      type: String,
      default: null,
    },
    razorpayOrderId: {
      type: String,
      sparse: true,
      default: null,
    },
    razorpayPaymentId: {
      type: String,
      sparse: true,
      default: null,
    },
    razorpaySignature: {
      type: String,
      default: null,
    },
    paymentDate: {
      type: Date,
      default: null,
    },
    // Cash payment verification fields
    cashPaymentDate: {
      type: Date,
      default: null,
    },
    cashVerifiedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Admin',
      default: null,
    },
    cashVerificationNote: {
      type: String,
      default: '',
    },
    gatewayResponse: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model('Payment', paymentSchema);
