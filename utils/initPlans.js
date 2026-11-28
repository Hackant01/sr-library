const Plan = require('../models/Plan');

const DEFAULT_PLANS = [
  { name: '4 Hours - 1 Month', durationDays: 30, durationLabel: '1 Month', price: 500, seatType: 'standard', slotLabel: '4 Hours Slot', description: '4 hours daily study access for 1 month' },
  { name: '4 Hours - 2 Months', durationDays: 60, durationLabel: '2 Months', price: 900, seatType: 'standard', slotLabel: '4 Hours Slot', description: '4 hours daily study access for 2 months' },
  { name: '4 Hours - 3 Months', durationDays: 90, durationLabel: '3 Months', price: 1300, seatType: 'standard', slotLabel: '4 Hours Slot', description: '4 hours daily study access for 3 months' },
  { name: '6 Hours - 1 Month', durationDays: 30, durationLabel: '1 Month', price: 700, seatType: 'standard', slotLabel: '6 Hours Slot', description: '6 hours daily study access for 1 month' },
  { name: '6 Hours - 2 Months', durationDays: 60, durationLabel: '2 Months', price: 1300, seatType: 'standard', slotLabel: '6 Hours Slot', description: '6 hours daily study access for 2 months' },
  { name: '6 Hours - 3 Months', durationDays: 90, durationLabel: '3 Months', price: 1900, seatType: 'standard', slotLabel: '6 Hours Slot', description: '6 hours daily study access for 3 months' },
  { name: '8 Hours - 1 Month', durationDays: 30, durationLabel: '1 Month', price: 900, seatType: 'standard', slotLabel: '8 Hours Slot', description: '8 hours daily study access for 1 month' },
  { name: '8 Hours - 2 Months', durationDays: 60, durationLabel: '2 Months', price: 1700, seatType: 'standard', slotLabel: '8 Hours Slot', description: '8 hours daily study access for 2 months' },
  { name: '8 Hours - 3 Months', durationDays: 90, durationLabel: '3 Months', price: 2500, seatType: 'standard', slotLabel: '8 Hours Slot', description: '8 hours daily study access for 3 months' },
  { name: 'Full Day Unreserved - 1 Month', durationDays: 30, durationLabel: '1 Month', price: 1000, seatType: 'standard', slotLabel: 'Full Day (6:00 AM - 11:00 PM)', description: 'Full day unreserved study desk for 1 month' },
  { name: 'Full Day Reserved - 1 Month', durationDays: 30, durationLabel: '1 Month', price: 1100, seatType: 'reserved_cabin', slotLabel: 'Full Day (6:00 AM - 11:00 PM)', description: 'Full day dedicated reserved desk for 1 month' },
  { name: 'Full Day Reserved - 3 Months', durationDays: 90, durationLabel: '3 Months', price: 3000, seatType: 'reserved_cabin', slotLabel: 'Full Day (6:00 AM - 11:00 PM)', description: 'Full day dedicated reserved desk for 3 months' },
];

const initPlans = async () => {
  try {
    const count = await Plan.countDocuments();
    if (count === 0) {
      await Plan.insertMany(DEFAULT_PLANS);
      console.log(`✅ Seeded ${DEFAULT_PLANS.length} default SR Library plans.`);
    }
  } catch (err) {
    console.warn('⚠️ Plan initialization note:', err.message);
  }
};

module.exports = initPlans;
