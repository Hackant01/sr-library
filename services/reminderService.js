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

async function collectDueBookings() {
  const now = new Date();
  const threeDaysFromNow = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000);
  const activeBookings = await Booking.find({ status: 'active' }).populate('student');
  const dueItems = [];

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

    const expiryKey = `${student._id}_${new Date(endDate).toISOString().slice(0, 10)}`;
    const alreadySent = await EmailLog.findOne({
      emailType: 'expiry_reminder',
      'meta.expiryKey': expiryKey,
      status: { $in: ['accepted', 'sending', 'queued'] },
    }).lean();

    dueItems.push({
      booking,
      student,
      endDate,
      endMs,
      expiryKey,
      alreadySent: Boolean(alreadySent),
      isUnconfirmedImported: Boolean(student.isImported && !student.expiryReminderApproved),
    });
  }

  return { totalChecked: activeBookings.length, dueItems, now };
}

/**
 * Dry preview showing how many regular vs unconfirmed-imported students would receive reminders.
 */
const previewPlanExpiryReminders = async () => {
  try {
    const { totalChecked, dueItems } = await collectDueBookings();
    const pending = dueItems.filter((i) => !i.alreadySent);
    const importedDueCount = pending.filter((i) => i.isUnconfirmedImported).length;
    const regularDueCount = pending.length - importedDueCount;
    return {
      checked: totalChecked,
      dueTotal: pending.length,
      importedDueCount,
      regularDueCount,
      alreadySentCount: dueItems.length - pending.length,
    };
  } catch (err) {
    console.error('⚠️ [ReminderService] Preview error:', err.message);
    return { checked: 0, dueTotal: 0, importedDueCount: 0, regularDueCount: 0, alreadySentCount: 0 };
  }
};

/**
 * Checks active bookings/students whose plan expires within the next 3 days
 * and sends an idempotent expiry reminder email once per expiry cycle.
 * Never mass-emails imported students unless explicitly confirmed by an admin.
 */
const runPlanExpiryReminders = async ({ confirmImported = false } = {}) => {
  const results = { checked: 0, due: 0, sent: 0, skipped: 0, skippedImported: 0, failed: 0 };

  try {
    const { totalChecked, dueItems, now } = await collectDueBookings();
    results.checked = totalChecked;
    results.due = dueItems.length;

    const approvedStudentIds = [];

    for (const item of dueItems) {
      if (item.alreadySent) {
        results.skipped += 1;
        continue;
      }

      if (item.isUnconfirmedImported && !confirmImported) {
        results.skippedImported += 1;
        continue;
      }

      if (item.isUnconfirmedImported && confirmImported) {
        approvedStudentIds.push(item.student._id);
      }

      const daysRemaining = Math.max(0, Math.ceil((item.endMs - now.getTime()) / (24 * 60 * 60 * 1000)));
      const res = await sendPlanExpiryReminderEmail(
        item.student,
        {
          planName: item.booking.plan || item.student.subscriptionPlan || 'Monthly Plan',
          endDate: item.endDate,
          daysRemaining,
          seatNumber: item.booking.seatNumber || 'Unassigned',
          expiryKey: item.expiryKey,
        },
        { triggerEvent: 'expiry_scheduler' }
      );

      if (res.success) results.sent += 1;
      else results.failed += 1;
    }

    if (approvedStudentIds.length > 0) {
      await Student.updateMany(
        { _id: { $in: approvedStudentIds } },
        { $set: { expiryReminderApproved: true } }
      );
    }
  } catch (err) {
    console.error('⚠️ [ReminderService] Error running expiry reminders:', err.message);
  }

  return results;
};

module.exports = {
  parsePlanDays,
  previewPlanExpiryReminders,
  runPlanExpiryReminders,
};
