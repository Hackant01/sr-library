const mongoose = require('mongoose');

const bookingSchema = new mongoose.Schema(
  {
    bookingId: {
      type: String,
      unique: true,
      required: true,
    },
    student: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Student',
      required: true,
    },
    studentName: {
      type: String,
      required: true,
    },
    studentMobile: {
      type: String,
      required: true,
    },
    studentEmail: {
      type: String,
      default: '',
    },
    seat: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Seat',
      default: null,
    },
    seatNumber: {
      type: String,
      default: '',
    },
    bookingDate: {
      type: Date,
      default: Date.now,
    },
    startDate: {
      type: Date,
      default: Date.now,
    },
    endDate: {
      type: Date,
      default: null,
    },
    slot: {
      type: String,
      default: 'Full Day (6:00 AM - 11:00 PM)',
    },
    shiftStart: {
      type: String,
      trim: true,
      default: '',
    },
    shiftEnd: {
      type: String,
      trim: true,
      default: '',
    },
    planId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Plan',
      default: null,
    },
    plan: {
      type: String,
      default: 'Monthly Membership',
    },
    duration: {
      type: String,
      default: '1 Month',
    },
    amount: {
      type: Number,
      default: 1000,
    },
    paymentStatus: {
      type: String,
      enum: ['paid', 'pending', 'included_in_membership'],
      default: 'included_in_membership',
    },
    status: {
      type: String,
      enum: ['active', 'expired', 'completed', 'cancelled'],
      default: 'active',
    },
    notes: {
      type: String,
      default: '',
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model('Booking', bookingSchema);
