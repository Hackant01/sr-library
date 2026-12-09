const Student = require('../models/Student');
const Seat = require('../models/Seat');
const Booking = require('../models/Booking');
const Payment = require('../models/Payment');
const Plan = require('../models/Plan');
const LibrarySettings = require('../models/LibrarySettings');
const { logActivity } = require('./activityService');

function parseTimeToMinutes(hhmm) {
  const m = String(hhmm || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = parseInt(m[1], 10);
  const min = parseInt(m[2], 10);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

function hasShiftTimingsDefined(shiftSlots = {}) {
  const keys = ['fourHour', 'sixHour', 'eightHour'];
  return keys.some((k) => {
    const s = parseTimeToMinutes(shiftSlots?.[k]?.start);
    const e = parseTimeToMinutes(shiftSlots?.[k]?.end);
    return s !== null && e !== null && e > s;
  });
}

function resolveBookingWindow(slotLabel = '', shiftSlots = {}, explicitStart = '', explicitEnd = '') {
  const slotLower = String(slotLabel || '').toLowerCase();
  if (slotLower.includes('full day') || slotLower.includes('unlimited') || (!slotLower.includes('4') && !slotLower.includes('6') && !slotLower.includes('8'))) {
    // Full Day Reserved (or unspecified) always claims whole seat
    if (explicitStart && explicitEnd && !slotLower.includes('full day')) {
      const s = parseTimeToMinutes(explicitStart);
      const e = parseTimeToMinutes(explicitEnd);
      if (s !== null && e !== null && e > s) return { isFullDay: false, startMin: s, endMin: e, startStr: explicitStart, endStr: explicitEnd };
    }
    return { isFullDay: true, startMin: 0, endMin: 1440, startStr: '06:00', endStr: '23:00' };
  }

  let startStr = String(explicitStart || '').trim();
  let endStr = String(explicitEnd || '').trim();
  if (!startStr || !endStr) {
    let cfg = null;
    if (slotLower.includes('4')) cfg = shiftSlots?.fourHour;
    else if (slotLower.includes('6')) cfg = shiftSlots?.sixHour;
    else if (slotLower.includes('8')) cfg = shiftSlots?.eightHour;
    if (cfg?.start && cfg?.end) {
      startStr = cfg.start;
      endStr = cfg.end;
    }
  }

  const s = parseTimeToMinutes(startStr);
  const e = parseTimeToMinutes(endStr);
  if (s !== null && e !== null && e > s) {
    return { isFullDay: false, startMin: s, endMin: e, startStr, endStr };
  }
  return { isFullDay: false, startMin: null, endMin: null, startStr: '', endStr: '' };
}

function canShareSeat(existingBookingsOnSeat = [], incomingSlotLabel = '', shiftSlots = {}, incomingStart = '', incomingEnd = '') {
  if (!existingBookingsOnSeat || existingBookingsOnSeat.length === 0) {
    return { allowed: true };
  }
  if (!hasShiftTimingsDefined(shiftSlots) && !(incomingStart && incomingEnd)) {
    return { allowed: false, reason: 'Seat is already occupied (1 student per seat until Shift Slots timings are configured in Settings).' };
  }
  const incWin = resolveBookingWindow(incomingSlotLabel, shiftSlots, incomingStart, incomingEnd);
  if (incWin.isFullDay) {
    return { allowed: false, reason: 'Full Day Reserved requires an empty seat and cannot share.' };
  }
  if (incWin.startMin === null || incWin.endMin === null) {
    return { allowed: false, reason: 'Incoming slot timing is not defined in Settings > Shift Slots.' };
  }

  for (const ex of existingBookingsOnSeat) {
    const exWin = resolveBookingWindow(ex.slot, shiftSlots, ex.shiftStart, ex.shiftEnd);
    if (exWin.isFullDay) {
      return { allowed: false, reason: `Seat is held by ${ex.studentName} on a Full Day Reserved plan.` };
    }
    if (exWin.startMin === null || exWin.endMin === null) {
      return { allowed: false, reason: `Existing occupant ${ex.studentName} (${ex.slot}) has no defined time window.` };
    }
    if (incWin.startMin < exWin.endMin && exWin.startMin < incWin.endMin) {
      return {
        allowed: false,
        reason: `Time range (${incWin.startStr}–${incWin.endStr}) overlaps with ${ex.studentName} (${ex.slot}: ${exWin.startStr}–${exWin.endStr}).`,
      };
    }
  }
  return { allowed: true, window: incWin };
}

function naturalSeatSort(a, b) {
  const na = Number(a.seatNumber);
  const nb = Number(b.seatNumber);
  if (!Number.isNaN(na) && !Number.isNaN(nb)) return na - nb;
  return String(a.seatNumber).localeCompare(String(b.seatNumber), undefined, { numeric: true });
}

/**
 * Normalizes legacy 'booked' status and reconciles seat occupied/available states
 * against active Booking records containing a seat reference.
 */
async function normalizeSeatsAndSync() {
  await Seat.updateMany(
    { status: 'booked', currentBooking: null },
    { $set: { status: 'available', currentStudent: null } }
  );
  await Seat.updateMany(
    { status: 'booked', currentBooking: { $ne: null } },
    { $set: { status: 'occupied' } }
  );

  const [seats, activeSeatBookings] = await Promise.all([
    Seat.find().lean(),
    Booking.find({ status: 'active', seat: { $ne: null } })
      .populate('student', 'fullName studentId mobile email subscriptionPlan membershipSlot paymentStatus balanceDue accountStatus')
      .lean(),
  ]);

  const bookingsBySeat = new Map();
  for (const b of activeSeatBookings) {
    const key = String(b.seat);
    if (!bookingsBySeat.has(key)) bookingsBySeat.set(key, []);
    bookingsBySeat.get(key).push(b);
  }

  const bulkOps = [];
  for (const seat of seats) {
    const list = bookingsBySeat.get(String(seat._id)) || [];
    const isNonBookable = ['locked', 'maintenance', 'disabled'].includes(seat.status);
    if (list.length > 0 && seat.status !== 'occupied' && !isNonBookable) {
      bulkOps.push({
        updateOne: {
          filter: { _id: seat._id },
          update: {
            $set: {
              status: 'occupied',
              currentBooking: list[0]._id,
              currentStudent: list[0].student?._id || list[0].student || null,
            },
          },
        },
      });
    } else if (list.length === 0 && seat.status === 'occupied') {
      bulkOps.push({
        updateOne: {
          filter: { _id: seat._id },
          update: {
            $set: {
              status: 'available',
              currentBooking: null,
              currentStudent: null,
            },
          },
        },
      });
    }
  }
  if (bulkOps.length > 0) {
    await Seat.bulkWrite(bulkOps);
  }
}

/**
 * Single source of truth for seats + multi-occupant bookings + waiting active students.
 */
async function getWaitingStudentsData() {
  const [activeStudents, activeBookings] = await Promise.all([
    Student.find({
      isDeleted: { $ne: true },
      accountStatus: 'active',
      approvalStatus: 'approved',
    })
      .select('fullName studentId mobile email membershipSlot subscriptionPlan planStartDate planEndDate joiningDate createdAt paymentStatus balanceDue accountStatus approvalStatus')
      .sort({ fullName: 1 })
      .lean(),
    Booking.find({ status: 'active' })
      .populate('seat', 'seatNumber section')
      .lean(),
  ]);

  const activeStudentIds = new Set(activeStudents.map((s) => String(s._id)));
  const seatedStudentIds = new Set();
  const bookingByStudentId = new Map();

  for (const b of activeBookings) {
    const sid = String(b.student);
    bookingByStudentId.set(sid, b);
    if (b.seat || (b.seatNumber && String(b.seatNumber).trim() !== '')) {
      seatedStudentIds.add(sid);
    }
  }

  const allWaiting = [];
  const waitingNeedsSeat = [];
  let unreservedCount = 0;

  for (const s of activeStudents) {
    const sid = String(s._id);
    if (seatedStudentIds.has(sid)) continue;

    const existingBk = bookingByStudentId.get(sid) || null;
    const slotText = existingBk?.slot || s.membershipSlot || '';
    const planText = existingBk?.plan || s.subscriptionPlan || '';
    const isUnreserved = /unreserved/i.test(`${slotText} ${planText}`);

    const entry = {
      _id: s._id,
      fullName: s.fullName,
      studentId: s.studentId || 'Pending',
      mobile: s.mobile,
      email: s.email || '',
      membershipSlot: slotText || 'Full Day Reserved',
      subscriptionPlan: planText || '1 Month Plan',
      planStartDate: existingBk?.startDate || s.planStartDate || s.joiningDate || null,
      planEndDate: existingBk?.endDate || s.planEndDate || null,
      joiningDate: s.joiningDate || s.createdAt,
      paymentStatus: s.paymentStatus || 'pending',
      balanceDue: s.balanceDue || 0,
      isUnreserved,
      hasActiveBooking: Boolean(existingBk),
      activeBooking: existingBk
        ? {
            _id: existingBk._id,
            bookingId: existingBk.bookingId,
            plan: existingBk.plan,
            slot: existingBk.slot,
            startDate: existingBk.startDate,
            endDate: existingBk.endDate,
            paymentStatus: existingBk.paymentStatus,
            duration: existingBk.duration,
            amount: existingBk.amount,
          }
        : null,
    };

    allWaiting.push(entry);
    if (isUnreserved) {
      unreservedCount += 1;
    } else {
      waitingNeedsSeat.push(entry);
    }
  }

  const validActiveBookingsCount = activeBookings.filter((b) => activeStudentIds.has(String(b.student))).length;

  return {
    allWaiting,
    waitingNeedsSeat,
    unreservedCount,
    seatedStudentIds,
    bookingByStudentId,
    activeBookingsCount: validActiveBookingsCount,
  };
}

/**
 * Single source of truth for Dashboard, Sidebar badge, Payments summary & Seats counts.
 */
async function getConsistentDashboardStats() {
  await normalizeSeatsAndSync();

  const existingStudentIds = await Student.find({ isDeleted: { $ne: true } }).distinct('_id');
  const existingIdSet = new Set(existingStudentIds.map(String));

  const [
    totalStudents,
    activeStudents,
    pendingApprovals,
    paymentPaidAgg,
    paymentDueAgg,
    seats,
    activeSeatBookings,
    activeBookingsCount,
    waitingData,
  ] = await Promise.all([
    Student.countDocuments({ isDeleted: { $ne: true } }),
    Student.countDocuments({ isDeleted: { $ne: true }, accountStatus: 'active' }),
    Student.countDocuments({ isDeleted: { $ne: true }, approvalStatus: 'pending' }),
    Payment.aggregate([
      { $match: { status: 'paid', isVoided: { $ne: true }, student: { $in: existingStudentIds } } },
      {
        $group: {
          _id: '$paymentMethod',
          totalRevenue: { $sum: '$amount' },
          count: { $sum: 1 },
        },
      },
    ]),
    Payment.aggregate([
      { $match: { status: { $in: ['pending', 'due'] }, isVoided: { $ne: true }, student: { $in: existingStudentIds } } },
      {
        $group: {
          _id: null,
          totalAmount: { $sum: '$amount' },
          count: { $sum: 1 },
        },
      },
    ]),
    Seat.find().select('seatNumber status currentBooking currentStudent').lean(),
    Booking.find({ status: 'active', seat: { $ne: null }, student: { $in: existingStudentIds } })
      .select('seat')
      .lean(),
    Booking.countDocuments({ status: 'active', student: { $in: existingStudentIds } }),
    getWaitingStudentsData(),
  ]);

  const seatsHoldingBooking = new Set(activeSeatBookings.map((b) => String(b.seat)));
  const totalSeats = seats.length;
  const lockedSeats = seats.filter((s) => ['locked', 'maintenance', 'disabled'].includes(s.status)).length;
  const occupiedSeats = seats.filter((s) => seatsHoldingBooking.has(String(s._id))).length;
  const availableSeats = Math.max(0, totalSeats - lockedSeats - occupiedSeats);

  let onlineRevenue = 0;
  let onlinePayments = 0;
  let cashRevenue = 0;
  let cashPayments = 0;

  paymentPaidAgg.forEach((item) => {
    if (item._id === 'online') {
      onlineRevenue = item.totalRevenue || 0;
      onlinePayments = item.count || 0;
    } else if (item._id === 'cash') {
      cashRevenue = item.totalRevenue || 0;
      cashPayments = item.count || 0;
    }
  });

  const totalRevenue = onlineRevenue + cashRevenue;
  const totalPaidCount = onlinePayments + cashPayments;
  const pendingDuesAmount = paymentDueAgg[0]?.totalAmount || 0;
  const pendingDuesCount = paymentDueAgg[0]?.count || 0;

  return {
    existingStudentIds,
    existingIdSet,
    totalStudents,
    activeStudents,
    pendingApprovals,
    pendingCashPayments: pendingDuesCount,
    pendingDuesCount,
    pendingDuesAmount,
    onlinePayments,
    cashPayments,
    onlineRevenue,
    cashRevenue,
    totalRevenue,
    totalPaidCount,
    totalSeats,
    availableSeats,
    occupiedSeats,
    maintenanceSeats: lockedSeats,
    activeBookings: activeBookingsCount,
    seatedBookingsCount: activeSeatBookings.length,
    seatNeedsAllotmentCount: waitingData.waitingNeedsSeat.length,
    seatWaitingCount: waitingData.waitingNeedsSeat.length,
    unreservedActiveCount: waitingData.unreservedCount,
  };
}

/**
 * Core Seat Assignment helper:
 * - Preserves existing active booking dates, plan, payment, and status (ONLY sets seat + optional shift window)
 * - Creates a booking WITHOUT creating any Payment record if active student has none (e.g. Laxmi Singh)
 * - Prevents double-booking and checks Shift Slots overlap when configured
 */
async function assignSeatToStudentCore({
  seatId,
  studentId,
  planId = '',
  planName = '',
  startDate = '',
  endDate = '',
  paymentStatus = '',
  shiftStart = '',
  shiftEnd = '',
  notes = '',
  req = null,
}) {
  const [seat, student, settings] = await Promise.all([
    Seat.findById(seatId),
    /^[0-9a-fA-F]{24}$/.test(String(studentId))
      ? Student.findById(studentId)
      : Student.findOne({ studentId: String(studentId).toUpperCase().trim() }),
    LibrarySettings.getSettings(),
  ]);

  if (!seat) {
    return { ok: false, status: 404, message: 'Seat not found.' };
  }
  if (['locked', 'maintenance', 'disabled'].includes(seat.status)) {
    return {
      ok: false,
      status: 409,
      message: `Seat ${seat.seatNumber} is currently ${seat.status} and cannot be assigned.`,
    };
  }
  if (!student || student.isDeleted) {
    return { ok: false, status: 404, message: 'Selected student not found.' };
  }

  const existingStudentActiveBookings = await Booking.find({ student: student._id, status: 'active' });
  const existingWithSeat = existingStudentActiveBookings.find(
    (b) => (b.seat && String(b.seat) !== String(seat._id)) || (b.seatNumber && b.seatNumber !== seat.seatNumber)
  );
  if (existingWithSeat) {
    return {
      ok: false,
      status: 409,
      message: `${student.fullName} already holds Seat ${existingWithSeat.seatNumber}. Free or change that seat first.`,
    };
  }

  const existingUnseatedBooking = existingStudentActiveBookings.find((b) => !b.seat && !b.seatNumber) || null;
  const incomingSlot = existingUnseatedBooking?.slot || student.membershipSlot || 'Full Day Reserved';
  const shiftSlots = settings?.shiftSlots || {};

  // Check current active bookings on target seat (supports slot sharing when timings are configured)
  const bookingsOnTargetSeat = await Booking.find({ seat: seat._id, status: 'active' }).lean();
  const alreadyOnSameSeat = bookingsOnTargetSeat.some((b) => String(b.student) === String(student._id));
  if (alreadyOnSameSeat) {
    return { ok: false, status: 409, message: `${student.fullName} is already assigned to Seat ${seat.seatNumber}.` };
  }

  const shareCheck = canShareSeat(bookingsOnTargetSeat, incomingSlot, shiftSlots, shiftStart, shiftEnd);
  if (!shareCheck.allowed) {
    return { ok: false, status: 409, message: shareCheck.reason || `Seat ${seat.seatNumber} is already occupied.` };
  }

  const resolvedWindow = shareCheck.window || resolveBookingWindow(incomingSlot, shiftSlots, shiftStart, shiftEnd);

  let booking = null;
  if (existingUnseatedBooking) {
    // ONLY assign seat to existing active booking — never overwrite its dates, plan, payment, or status!
    existingUnseatedBooking.seat = seat._id;
    existingUnseatedBooking.seatNumber = seat.seatNumber;
    if (!existingUnseatedBooking.shiftStart && resolvedWindow.startStr) {
      existingUnseatedBooking.shiftStart = resolvedWindow.startStr;
      existingUnseatedBooking.shiftEnd = resolvedWindow.endStr;
    }
    booking = await existingUnseatedBooking.save();
  } else {
    // Active student with no active booking yet (e.g. Laxmi Singh): create Booking from student's plan/dates, NO Payment created
    let planDoc = null;
    if (planId) planDoc = await Plan.findById(planId).catch(() => null);
    if (!planDoc && planName) planDoc = await Plan.findOne({ name: String(planName).trim() }).catch(() => null);
    if (!planDoc && student.planId) planDoc = await Plan.findById(student.planId).catch(() => null);
    if (!planDoc && student.subscriptionPlan) {
      planDoc = await Plan.findOne({ name: student.subscriptionPlan }).catch(() => null);
    }

    const startDt = startDate
      ? new Date(startDate)
      : (student.planStartDate || student.joiningDate || new Date());
    const durationDays = planDoc?.durationDays || 30;
    const endDt = endDate
      ? new Date(endDate)
      : (student.planEndDate || new Date(startDt.getTime() + durationDays * 24 * 60 * 60 * 1000));

    const bookingCode = 'BK' + Date.now().toString().slice(-6) + Math.random().toString(36).substring(2, 5).toUpperCase();
    booking = await Booking.create({
      bookingId: bookingCode,
      student: student._id,
      studentName: student.fullName,
      studentMobile: student.mobile,
      studentEmail: student.email || '',
      seat: seat._id,
      seatNumber: seat.seatNumber,
      bookingDate: startDt,
      startDate: startDt,
      endDate: endDt,
      slot: incomingSlot,
      shiftStart: resolvedWindow.startStr || '',
      shiftEnd: resolvedWindow.endStr || '',
      planId: planDoc?._id || student.planId || null,
      plan: planDoc?.name || planName || student.subscriptionPlan || '1 Month Plan',
      duration: planDoc?.durationLabel || `${durationDays} Days`,
      amount: student.totalFee || planDoc?.price || 0,
      paymentStatus: student.paymentStatus === 'paid' ? 'paid' : (student.paymentStatus === 'due' || student.paymentStatus === 'pending' ? 'pending' : 'included_in_membership'),
      status: 'active',
      notes: notes || 'Assigned seat to existing student (no payment record created)',
    });

    await Student.findByIdAndUpdate(student._id, {
      $set: {
        planStartDate: student.planStartDate || startDt,
        planEndDate: student.planEndDate || endDt,
      },
    });
  }

  // Re-check atomic occupancy state before updating Seat so concurrent requests cannot race
  const seatStatusUpdate = {
    status: 'occupied',
    lockReason: '',
  };
  if (!seat.currentBooking) {
    seatStatusUpdate.currentBooking = booking._id;
    seatStatusUpdate.currentStudent = student._id;
  }

  if (bookingsOnTargetSeat.length === 0) {
    const claimed = await Seat.findOneAndUpdate(
      { _id: seat._id, status: 'available' },
      { $set: { ...seatStatusUpdate, currentBooking: booking._id, currentStudent: student._id } },
      { new: true }
    );
    if (!claimed) {
      // Roll back newly created booking if seat was grabbed concurrently
      if (!existingUnseatedBooking && booking?._id) {
        await Booking.findByIdAndDelete(booking._id).catch(() => {});
      } else if (existingUnseatedBooking) {
        await Booking.findByIdAndUpdate(existingUnseatedBooking._id, { $set: { seat: null, seatNumber: '' } }).catch(() => {});
      }
      return { ok: false, status: 409, message: `Seat ${seat.seatNumber} was just assigned to someone else. Refresh and pick another seat.` };
    }
  } else {
    await Seat.findByIdAndUpdate(seat._id, { $set: seatStatusUpdate });
  }

  await logActivity({
    req,
    action: 'booking_created',
    entityType: 'seat',
    entityId: seat._id,
    entityLabel: `Seat ${seat.seatNumber} → ${student.fullName}`,
    details: `Assigned Seat ${seat.seatNumber} to ${student.fullName} (${student.studentId || 'Pending ID'}), plan: ${booking.plan}`,
  });

  return {
    ok: true,
    status: 200,
    seatNumber: seat.seatNumber,
    studentName: student.fullName,
    booking,
    message: `Seat ${seat.seatNumber} assigned to ${student.fullName} (${booking.plan}).`,
  };
}

/**
 * Preview-only bulk seat auto-suggestion (Full Day Reserved first, by joining date, skipping locked/disabled/occupied).
 * Writes NOTHING to MongoDB.
 */
async function suggestSeatsPreview() {
  await normalizeSeatsAndSync();
  const [seats, waitingData] = await Promise.all([
    Seat.find({ status: 'available' }).lean(),
    getWaitingStudentsData(),
  ]);

  const freeSeats = seats.sort(naturalSeatSort);
  const candidates = [...waitingData.waitingNeedsSeat].sort((a, b) => {
    const aFull = /full day/i.test(`${a.membershipSlot} ${a.subscriptionPlan}`) ? 0 : 1;
    const bFull = /full day/i.test(`${b.membershipSlot} ${b.subscriptionPlan}`) ? 0 : 1;
    if (aFull !== bFull) return aFull - bFull;
    const ja = a.joiningDate ? new Date(a.joiningDate).getTime() : Number.MAX_SAFE_INTEGER;
    const jb = b.joiningDate ? new Date(b.joiningDate).getTime() : Number.MAX_SAFE_INTEGER;
    if (ja !== jb) return ja - jb;
    return a.fullName.localeCompare(b.fullName);
  });

  const pairCount = Math.min(candidates.length, freeSeats.length);
  const suggestions = [];
  for (let i = 0; i < pairCount; i += 1) {
    const stu = candidates[i];
    const seat = freeSeats[i];
    suggestions.push({
      studentObjId: stu._id,
      studentId: stu.studentId,
      fullName: stu.fullName,
      mobile: stu.mobile,
      slot: stu.membershipSlot,
      plan: stu.subscriptionPlan,
      joiningDate: stu.joiningDate,
      endDate: stu.planEndDate,
      seatId: seat._id,
      seatNumber: seat.seatNumber,
      section: seat.section,
    });
  }

  return {
    suggestions,
    totalWaiting: candidates.length,
    availableSeatsCount: freeSeats.length,
    unassignedDueToCapacity: Math.max(0, candidates.length - freeSeats.length),
    freeSeatsList: freeSeats.map((s) => ({ _id: s._id, seatNumber: s.seatNumber, section: s.section })),
  };
}

module.exports = {
  parseTimeToMinutes,
  hasShiftTimingsDefined,
  resolveBookingWindow,
  canShareSeat,
  naturalSeatSort,
  normalizeSeatsAndSync,
  getWaitingStudentsData,
  getConsistentDashboardStats,
  assignSeatToStudentCore,
  suggestSeatsPreview,
};
