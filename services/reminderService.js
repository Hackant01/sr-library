const Booking = require('../models/Booking');
const Student = require('../models/Student');
const EmailLog = require('../models/EmailLog');
const { sendPlanExpiryReminderEmail } = require('./emailService');

/**
 * Computes plan duration in days from a subscriptionPlan string if no explicit endDate exists.
 */
const parsePlanDays = (planStr = '') => {
  const s = String(planStr).toLowerCase();
  const yearMatch = s.match(/(\d+)\s*year/);
  if (yearMatch) return parseInt(yearMatch[1], 10) * 365;
  const monthMatch = s.match(/(\d+)\s*month/);
  if (monthMatch) return parseInt(monthMatch[1], 10) * 30;
  const dayMatch = s.match(/(\d+)\s*day/);
  if (dayMatch) return parseInt(dayMatch[1], 10);
  return 30;
};

/**
 * Checks active bookings/students whose plan expires within the next 3 days
 * and sends an idempotent expiry reminder email once per expiry cycle.
 */
const runPlanExpiryReminders = async () => {
  const now = new Date();
  const threeDaysFromNow = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000);
  const results = { checked: 0, due: 0, sent: 0, skipped: 0, failed: 0 };

  try {
    const activeBookings = await Booking.find({ status: 'active' }).populate('student');
    results.checked = activeBookings.length;

    for (const booking of activeBookings) {
      const student = booking.student;
      if (!student || !student.email || student.isDeleted || student.accountStatus !== 'active') continue;

      let endDate = booking.endDate || student.planEndDate;
      if (!endDate) {
        const start = booking.startDate || booking.bookingDate || student.joiningDate || booking.createdAt;
        if (start) {
          const days = parsePlanDays(booking.plan || student.subscriptionPlan);
          endDate = new Date(new Date(start).getTime() + days * 24 * 60 * 60 * 1000);
        }
      }
      if (!endDate) continue;

      const endMs = new Date(endDate).getTime();
      if (endMs < now.getTime() || endMs > threeDaysFromNow.getTime()) continue;

      results.due += 1;
      const expiryKey = `${student._id}_${new Date(endDate).toISOString().slice(0, 10)}`;

      const alreadySent = await EmailLog.findOne({
        emailType: 'expiry_reminder',
        'meta.expiryKey': expiryKey,
        status: { $in: ['accepted', 'sending', 'queued'] },
      });

      if (alreadySent) {
        results.skipped += 1;
        continue;
      }

      const daysRemaining = Math.max(0, Math.ceil((endMs - now.getTime()) / (24 * 60 * 60 * 1000)));
      const res = await sendPlanExpiryReminderEmail(
        student,
        {
          planName: booking.plan || student.subscriptionPlan || 'Monthly Plan',
          endDate,
          daysRemaining,
          seatNumber: booking.seatNumber,
          expiryKey,
        },
        { triggerEvent: 'expiry_scheduler' }
      );

      if (res.success) results.sent += 1;
      else results.failed += 1;
    }
  } catch (err) {
    console.error('⚠️ [ReminderService] Error running expiry reminders:', err.message);
  }

  return results;
};

module.exports = {
  parsePlanDays,
  runPlanExpiryReminders,
};
