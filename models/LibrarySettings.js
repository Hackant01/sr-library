const mongoose = require('mongoose');

const librarySettingsSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      unique: true,
      default: 'default',
    },
    libraryName: {
      type: String,
      trim: true,
      default: 'SR Library',
    },
    address: {
      type: String,
      trim: true,
      default: 'Shahdol, Madhya Pradesh',
    },
    phone: {
      type: String,
      trim: true,
      default: '+91 8103485288',
    },
    email: {
      type: String,
      trim: true,
      default: 'srselfstudyzone@gmail.com',
    },
    timings: {
      type: String,
      trim: true,
      default: '6:00 AM - 11:00 PM (Open Daily)',
    },
    registrationFee: {
      type: Number,
      default: 150,
      min: 0,
    },
    emailToggles: {
      welcomeEmail: { type: Boolean, default: true },
      paymentReceiptEmail: { type: Boolean, default: true },
      expiryReminderEmail: { type: Boolean, default: true },
    },
    shiftSlots: {
      fourHour: {
        start: { type: String, trim: true, default: '' },
        end: { type: String, trim: true, default: '' },
      },
      sixHour: {
        start: { type: String, trim: true, default: '' },
        end: { type: String, trim: true, default: '' },
      },
      eightHour: {
        start: { type: String, trim: true, default: '' },
        end: { type: String, trim: true, default: '' },
      },
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Admin',
      default: null,
    },
  },
  { timestamps: true }
);

librarySettingsSchema.statics.getSettings = async function () {
  let doc = await this.findOne({ key: 'default' });
  if (!doc) {
    doc = await this.create({
      key: 'default',
      libraryName: process.env.LIBRARY_NAME || 'SR Library',
    });
  }
  return doc;
};

module.exports = mongoose.model('LibrarySettings', librarySettingsSchema);
