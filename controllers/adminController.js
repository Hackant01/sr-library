const Admin = require('../models/Admin');
const Student = require('../models/Student');
const Payment = require('../models/Payment');
const Seat = require('../models/Seat');
const Booking = require('../models/Booking');
const EmailLog = require('../models/EmailLog');
const Plan = require('../models/Plan');
const ActivityLog = require('../models/ActivityLog');
const LibrarySettings = require('../models/LibrarySettings');
const jwt = require('jsonwebtoken');
const generateStudentId = require('../utils/generateStudentId');
const { logActivity } = require('../services/activityService');
const {
  sendWelcomeEmail,
  sendPaymentConfirmationEmail,
  sendStudentIdEmail,
  sendRejectionEmail,
  sendTempPasswordEmail,
  retryEmailLog,
  isEmailConfigured,
  verifyEmailConnection,
  sendTestEmail,
  sanitizeEmailUiError,
} = require('../services/emailService');
const crypto = require('crypto');
const { runPlanExpiryReminders, previewPlanExpiryReminders } = require('../services/reminderService');
const { processAdminProfilePhoto } = require('../utils/imageProcessor');
const { encryptIdProof, decryptIdProof, maskIdProof, extractIdLast4 } = require('../utils/idCrypto');

// ─── Admin Login ────────────────────────────────────────────────────────────
const getLogin = (req, res) => {
  if (req.cookies?.adminToken) {
    try {
      jwt.verify(req.cookies.adminToken, process.env.JWT_SECRET);
      return res.redirect('/admin/dashboard');
    } catch (_) { /* expired */ }
  }
  res.render('admin/login', { error: null, title: 'Admin Login' });
};

const postLogin = async (req, res) => {
  try {
    const rawIdentifier = (req.body.email || req.body.identifier || req.body.username || '').trim().toLowerCase();
    const { password } = req.body;

    if (!rawIdentifier || !password) {
      return res.render('admin/login', {
        error: 'Email or username and password are required',
        title: 'Admin Login',
      });
    }

    const admin = await Admin.findOne({
      $or: [{ email: rawIdentifier }, { username: rawIdentifier }],
    });
    if (!admin || admin.isActive === false) {
      return res.render('admin/login', {
        error: 'Invalid login credentials or account inactive',
        title: 'Admin Login',
      });
    }

    const isMatch = await admin.comparePassword(password);
    if (!isMatch) {
      return res.render('admin/login', {
        error: 'Invalid login credentials',
        title: 'Admin Login',
      });
    }

    // Update last login
    admin.lastLogin = new Date();
    await admin.save({ validateBeforeSave: false });
    await logActivity({
      admin,
      req,
      action: 'admin_login',
      entityType: 'admin',
      entityId: admin._id,
      entityLabel: admin.email,
      details: `${admin.name} logged into the admin panel`,
    });

    // Create JWT with tokenVersion for deterministic cross-session revocation
    const token = jwt.sign(
      { id: admin._id, role: admin.role, tv: admin.tokenVersion || 0 },
      process.env.JWT_SECRET,
      { expiresIn: '8h' }
    );

    res.cookie('adminToken', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 8 * 60 * 60 * 1000, // 8 hours
    });

    res.redirect('/admin/dashboard');
  } catch (err) {
    console.error('Admin login error:', err);
    res.render('admin/login', { error: 'Server error. Please try again.', title: 'Admin Login' });
  }
};

const postLogout = (req, res) => {
  res.clearCookie('adminToken');
  res.redirect('/admin/login');
};

// ─── Dashboard ───────────────────────────────────────────────────────────────
const getDashboard = async (req, res) => {
  try {
    const existingStudentIds = await Student.find({ isDeleted: { $ne: true } }).distinct('_id');

    const [
      totalStudents,
      activeStudents,
      pendingCashPayments,
      pendingApprovals,
      pendingCashStudents,
      recentStudents,
      paymentAggregation,
      pendingDuesAgg,
      seats,
      activeBookings,
      recentBookings,
    ] = await Promise.all([
      Student.countDocuments({ isDeleted: { $ne: true } }),
      Student.countDocuments({ isDeleted: { $ne: true }, accountStatus: 'active' }),
      Student.countDocuments({ isDeleted: { $ne: true }, paymentMethod: 'cash', paymentStatus: 'pending' }),
      Student.countDocuments({ isDeleted: { $ne: true }, approvalStatus: 'pending' }),
      Student.find({ isDeleted: { $ne: true }, paymentMethod: 'cash', paymentStatus: 'pending' })
        .sort({ createdAt: -1 })
        .limit(10)
        .select('fullName email mobile studentId createdAt joiningDate paymentMethod paymentStatus approvalStatus accountStatus'),
      Student.find({ isDeleted: { $ne: true } })
        .sort({ createdAt: -1 })
        .limit(10)
        .select('fullName email mobile studentId createdAt joiningDate paymentMethod paymentStatus approvalStatus accountStatus'),
      Payment.aggregate([
        { $match: { status: 'paid', student: { $in: existingStudentIds } } },
        {
          $group: {
            _id: '$paymentMethod',
            totalRevenue: { $sum: '$amount' },
            count: { $sum: 1 },
          },
        },
      ]),
      Payment.aggregate([
        { $match: { status: { $in: ['pending', 'due'] }, student: { $in: existingStudentIds } } },
        {
          $group: {
            _id: null,
            totalAmount: { $sum: '$amount' },
            count: { $sum: 1 },
          },
        },
      ]),
      Seat.find().select('seatNumber status currentBooking currentStudent').lean(),
      Booking.countDocuments({ status: 'active', student: { $in: existingStudentIds } }),
      Booking.find({ student: { $in: existingStudentIds } })
        .sort({ createdAt: -1 })
        .limit(8)
        .populate('seat student'),
    ]);

    const existingIdSet = new Set(existingStudentIds.map(String));

    const totalSeats = seats.length;
    const lockedSeats = seats.filter((s) => s.status === 'locked' || s.status === 'maintenance').length;
    const occupiedSeats = seats.filter(
      (s) => s.status === 'occupied' && s.currentStudent && existingIdSet.has(String(s.currentStudent))
    ).length;
    const availableSeats = Math.max(0, totalSeats - lockedSeats - occupiedSeats);

    let onlineRevenue = 0;
    let onlinePayments = 0;
    let cashRevenue = 0;
    let cashPayments = 0;

    paymentAggregation.forEach((item) => {
      if (item._id === 'online') {
        onlineRevenue = item.totalRevenue || 0;
        onlinePayments = item.count || 0;
      } else if (item._id === 'cash') {
        cashRevenue = item.totalRevenue || 0;
        cashPayments = item.count || 0;
      }
    });

    const totalRevenue = onlineRevenue + cashRevenue;
    const totalPaidRegistrations = onlinePayments + cashPayments;
    const pendingDuesAmount = pendingDuesAgg[0]?.totalAmount || 0;
    const pendingDuesCount = pendingDuesAgg[0]?.count || 0;

    res.render('admin/dashboard', {
      title: 'Dashboard',
      admin: req.admin,
      stats: {
        totalStudents,
        activeStudents,
        pendingCashPayments,
        pendingDuesAmount,
        pendingDuesCount,
        onlinePayments,
        cashPayments,
        onlineRevenue,
        cashRevenue,
        totalRevenue,
        totalPaidCount: totalPaidRegistrations,
        pendingApprovals,
        totalSeats,
        availableSeats,
        occupiedSeats,
        maintenanceSeats: lockedSeats,
        activeBookings,
      },
      pendingCashStudents,
      recentStudents,
      recentBookings,
      libraryName: process.env.LIBRARY_NAME || 'SR Library',
    });
  } catch (err) {
    console.error('Dashboard error:', err);
    res.status(500).render('error', { message: 'Failed to load dashboard', title: 'Error' });
  }
};

// ─── Student List ────────────────────────────────────────────────────────────
const getStudents = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = parseInt(req.query.limit, 10) || 15;
    const skip = (page - 1) * limit;
    const search = (req.query.search || '').trim();
    const status = req.query.status || '';
    const method = req.query.method || '';
    const payment = req.query.payment || '';
    const approval = req.query.approval || '';
    const sortBy = req.query.sort || '-createdAt';

    const query = {};
    if (status === 'archived') {
      query.$or = [{ isDeleted: true }, { accountStatus: 'archived' }];
    } else {
      query.isDeleted = { $ne: true };
      if (status) query.accountStatus = status;
    }

    if (search) {
      const rx = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const searchCond = {
        $or: [
          { fullName: rx },
          { email: rx },
          { mobile: rx },
          { studentId: rx },
        ],
      };
      if (query.$or) {
        query.$and = [{ $or: query.$or }, searchCond];
        delete query.$or;
      } else {
        query.$or = searchCond.$or;
      }
    }
    if (method) query.paymentMethod = method;
    if (payment) query.paymentStatus = payment;
    if (approval) query.approvalStatus = approval;

    let sortObj = { createdAt: -1 };
    if (sortBy === 'createdAt') sortObj = { createdAt: 1 };
    else if (sortBy === 'fullName') sortObj = { fullName: 1 };
    else if (sortBy === '-fullName') sortObj = { fullName: -1 };
    else if (sortBy === '-joiningDate') sortObj = { joiningDate: -1 };
    else if (sortBy === 'joiningDate') sortObj = { joiningDate: 1 };

    const [students, total, plans, seats, activeBookings] = await Promise.all([
      Student.find(query)
        .sort(sortObj)
        .skip(skip)
        .limit(limit)
        .select('-password -resetOtpHash')
        .lean(),
      Student.countDocuments(query),
      Plan.find({ isArchived: { $ne: true }, isActive: true }).sort({ durationDays: 1, price: 1 }).lean(),
      Seat.find().sort({ seatNumber: 1 }).lean(),
      Booking.find({ status: 'active' }).select('student seat seatNumber').lean(),
    ]);

    const seatByStudent = {};
    activeBookings.forEach((b) => {
      if (b.student) seatByStudent[String(b.student)] = b.seatNumber;
    });

    const totalPages = Math.ceil(total / limit);

    res.render('admin/students', {
      title: 'Students',
      admin: req.admin,
      isSuperAdmin: req.admin?.role === 'superadmin',
      students,
      seatByStudent,
      plans,
      seats,
      total,
      page,
      totalPages,
      limit,
      search,
      status,
      method,
      payment,
      approval,
      sortBy,
      libraryName: process.env.LIBRARY_NAME || 'SR Library',
    });
  } catch (err) {
    console.error('Get students error:', err);
    res.status(500).render('error', { message: 'Failed to load students', title: 'Error' });
  }
};

// ─── Student Detail ──────────────────────────────────────────────────────────
const getStudentDetail = async (req, res) => {
  try {
    const student = await Student.findById(req.params.id).select('-password -resetOtpHash');
    if (!student) {
      return res.status(404).render('error', { message: 'Student not found', title: 'Not Found' });
    }

    const emailQuery = [{ student: student._id }];
    if (student.studentId) emailQuery.push({ studentId: student.studentId });
    if (student.email) emailQuery.push({ recipientEmail: student.email.toLowerCase() });

    const [payments, bookings, emailLogs, plans, seats] = await Promise.all([
      Payment.find({ student: student._id }).populate('cashVerifiedBy', 'name email').sort({ createdAt: -1 }),
      Booking.find({ student: student._id }).populate('seat').sort({ createdAt: -1 }),
      EmailLog.find({ $or: emailQuery }).sort({ createdAt: -1 }).lean(),
      Plan.find({ isArchived: { $ne: true }, isActive: true }).sort({ durationDays: 1, price: 1 }).lean(),
      Seat.find().sort({ seatNumber: 1 }).lean(),
    ]);

    const payment = payments[0] || null;
    const activeBooking = bookings.find((b) => b.status === 'active') || null;
    const isSuperAdmin = req.admin?.role === 'superadmin';
    const maskedIdProof = maskIdProof(student.idProofNumber, student.idProofLast4);
    const fullIdProof = isSuperAdmin ? decryptIdProof(student.idProofNumber) : '';

    res.render('admin/student-details', {
      title: `${student.fullName}`,
      admin: req.admin,
      isSuperAdmin,
      student,
      maskedIdProof,
      fullIdProof,
      payment,
      payments,
      bookings,
      activeBooking,
      emailLogs,
      plans,
      seats,
      activeTab: req.query.tab || 'overview',
      libraryName: process.env.LIBRARY_NAME || 'SR Library',
    });
  } catch (err) {
    console.error('Get student detail error:', err);
    res.status(500).render('error', { message: 'Failed to load student details', title: 'Error' });
  }
};

// ─── Assign Student ID ───────────────────────────────────────────────────────
const assignStudentId = async (req, res) => {
  try {
    const student = await Student.findById(req.params.id);
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student not found' });
    }

    if (student.paymentStatus !== 'paid') {
      return res.status(400).json({ success: false, message: 'Payment not completed for this student' });
    }

    if (student.studentId) {
      return res.status(400).json({ success: false, message: 'Student ID already assigned' });
    }

    const newStudentId = await generateStudentId();
    student.studentId = newStudentId;
    student.accountStatus = 'active';
    await student.save();

    // Send email
    try {
      await sendStudentIdEmail(student);
      student.emailStatus = 'sent';
      await student.save();
    } catch (emailErr) {
      console.error('Email send failed:', emailErr.message);
      student.emailStatus = 'failed';
      await student.save();
    }

    res.json({
      success: true,
      message: `Student ID ${newStudentId} assigned successfully`,
      studentId: newStudentId,
      emailStatus: student.emailStatus,
    });
  } catch (err) {
    console.error('Assign student ID error:', err);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Mark Cash Payment Received ──────────────────────────────────────────────
const markCashPaymentReceived = async (req, res) => {
  try {
    const student = await Student.findById(req.params.id);
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student not found' });
    }

    if (student.paymentMethod !== 'cash') {
      return res.status(400).json({ success: false, message: 'This student is not registered for cash payment' });
    }

    if (student.paymentStatus === 'paid' && student.accountStatus === 'active') {
      return res.status(400).json({ success: false, message: 'Cash payment has already been verified for this student' });
    }

    // Ensure student has a student ID
    if (!student.studentId) {
      student.studentId = await generateStudentId();
    }

    student.paymentStatus = 'paid';
    student.approvalStatus = 'approved';
    student.accountStatus = 'active';
    await student.save({ validateModifiedOnly: true });

    // Find or create Payment record
    let payment = await Payment.findOne({ student: student._id });
    if (!payment) {
      payment = new Payment({
        student: student._id,
        amount: 150,
        currency: 'INR',
        paymentMethod: 'cash',
      });
    }

    payment.paymentMethod = 'cash';
    payment.status = 'paid';
    payment.amount = 150;
    payment.paymentDate = new Date();
    payment.cashPaymentDate = new Date();
    payment.cashVerifiedBy = req.admin._id;
    payment.cashVerificationNote = req.body?.note || '₹150 cash payment received and verified at library counter';
    await payment.save();

    student.paymentId = payment._id;

    // 1. Automatically trigger Payment Confirmation Email
    try {
      const payEmailResult = await sendPaymentConfirmationEmail(student, payment, { triggerEvent: 'cash_verified' });
      // If student hasn't had their welcome email accepted yet, also trigger/retry welcome email
      const existingWelcome = await EmailLog.findOne({ studentId: student.studentId, emailType: 'welcome', status: 'accepted' });
      if (!existingWelcome) {
        await sendWelcomeEmail(student, { triggerEvent: 'registration', forceResend: true });
      }
      student.emailStatus = payEmailResult.success ? 'sent' : 'failed';
      await student.save({ validateModifiedOnly: true });
    } catch (emailErr) {
      console.error('Email send failed on cash verification:', emailErr.message);
      student.emailStatus = 'failed';
      await student.save({ validateModifiedOnly: true });
    }

    res.json({
      success: true,
      message: `₹150 cash payment received & verified! Account activated for ${student.fullName} (${student.studentId}). Payment confirmation email triggered.`,
      studentId: student.studentId,
      emailStatus: student.emailStatus,
    });
  } catch (err) {
    console.error('Mark cash payment received error:', err);
    res.status(500).json({ success: false, message: 'Server error verifying cash payment' });
  }
};

// ─── Approve Student ───────────────────────────────────────────────────────────
const approveStudent = async (req, res) => {
  try {
    const student = await Student.findById(req.params.id);
    if (!student) return res.status(404).json({ success: false, message: 'Student not found' });

    // Generate Student ID if not present
    if (!student.studentId) {
      student.studentId = await generateStudentId();
    }

    student.paymentStatus = 'paid';
    student.approvalStatus = 'approved';
    student.accountStatus = 'active';
    await student.save();

    // Update or create payment record
    let payment = await Payment.findOne({ student: student._id });
    if (!payment) {
      payment = new Payment({
        student: student._id,
        amount: 150,
        currency: 'INR',
        paymentMethod: student.paymentMethod || 'online',
      });
    }
    payment.status = 'paid';
    payment.paymentDate = new Date();
    if (student.paymentMethod === 'cash') {
      payment.cashPaymentDate = new Date();
      if (req.admin?._id) payment.cashVerifiedBy = req.admin._id;
      payment.cashVerificationNote = payment.cashVerificationNote || 'Approved and verified by admin';
    }
    await payment.save();
    student.paymentId = payment._id;
    await student.save();

    // Send Student ID & Login Details Email
    let emailSent = false;
    try {
      await sendStudentIdEmail(student);
      student.emailStatus = 'sent';
      emailSent = true;
      await student.save();
    } catch (emailErr) {
      console.error('Approval email send failed:', emailErr.message);
      student.emailStatus = 'failed';
      await student.save();
    }

    res.json({
      success: true,
      message: emailSent
        ? `Student approved! Account active and email sent with Student ID (${student.studentId}).`
        : `Student approved! Account active with Student ID (${student.studentId}).`,
      studentId: student.studentId,
      emailStatus: student.emailStatus,
    });
  } catch (err) {
    console.error('Approve student error:', err);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Reject Student ────────────────────────────────────────────────────────────
const rejectStudent = async (req, res) => {
  try {
    const student = await Student.findById(req.params.id);
    if (!student) return res.status(404).json({ success: false, message: 'Student not found' });

    const reason = req.body?.reason || 'Verification requirements not met';
    student.approvalStatus = 'rejected';
    student.accountStatus = 'rejected';
    await student.save();

    try {
      await sendRejectionEmail(student, reason);
    } catch (emailErr) {
      console.error('Rejection email send failed:', emailErr.message);
    }

    res.json({
      success: true,
      message: `Student application has been rejected.`,
    });
  } catch (err) {
    console.error('Reject student error:', err);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Activate Student ────────────────────────────────────────────────────────
const activateStudent = async (req, res) => {
  try {
    const student = await Student.findById(req.params.id);
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student record not found' });
    }

    student.accountStatus = 'active';
    await student.save({ validateModifiedOnly: true });

    res.json({
      success: true,
      message: `Account activated for ${student.fullName}. The student can now log in.`,
      accountStatus: 'active',
    });
  } catch (err) {
    console.error('Activate student error:', err);
    res.status(500).json({ success: false, message: err.message || 'Server error activating student' });
  }
};

// ─── Deactivate Student ──────────────────────────────────────────────────────
const deactivateStudent = async (req, res) => {
  try {
    const student = await Student.findById(req.params.id);
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student record not found' });
    }

    student.accountStatus = 'inactive';
    await student.save({ validateModifiedOnly: true });

    res.json({
      success: true,
      message: `Account deactivated for ${student.fullName}. The student can no longer log in.`,
      accountStatus: 'inactive',
    });
  } catch (err) {
    console.error('Deactivate student error:', err);
    res.status(500).json({ success: false, message: err.message || 'Server error deactivating student' });
  }
};

// ─── Free Seat & Cancel Active Bookings Helper ───────────────────────────────
const releaseStudentSeatsAndBookings = async (studentId, cancelNote = 'Student removed/archived by admin') => {
  const activeBookings = await Booking.find({ student: studentId, status: 'active' });
  for (const b of activeBookings) {
    if (b.seat) {
      await Seat.findByIdAndUpdate(b.seat, {
        status: 'available',
        currentBooking: null,
        currentStudent: null,
      });
    }
  }
  await Seat.updateMany(
    { currentStudent: studentId },
    { status: 'available', currentBooking: null, currentStudent: null }
  );
  await Booking.updateMany(
    { student: studentId, status: 'active' },
    { status: 'cancelled', notes: cancelNote }
  );
};

// ─── Delete / Archive Student ────────────────────────────────────────────────
const deleteStudent = async (req, res) => {
  try {
    const mode = req.body?.mode === 'permanent' ? 'permanent' : 'archive';
    const student = await Student.findById(req.params.id);
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student not found or already deleted' });
    }

    if (mode === 'permanent') {
      if (req.admin?.role !== 'superadmin') {
        return res.status(403).json({
          success: false,
          message: 'Only a Super Admin can permanently delete a student. You may archive the record instead.',
        });
      }
      const expectedConfirm = (student.studentId || student.email || '').trim();
      const typedConfirm = String(req.body?.confirmStudentId || '').trim();
      if (!expectedConfirm || typedConfirm.toLowerCase() !== expectedConfirm.toLowerCase()) {
        return res.status(400).json({
          success: false,
          message: `Confirmation failed. Please type "${expectedConfirm}" exactly to permanently delete.`,
        });
      }

      await releaseStudentSeatsAndBookings(student._id, 'Student permanently deleted by Super Admin');
      await Payment.updateMany(
        { student: student._id },
        { $set: { cashVerificationNote: `Account permanently deleted (${student.studentId || student.fullName}): payment retained for audit` } }
      );
      await Student.findByIdAndDelete(student._id);

      await logActivity({
        req,
        action: 'student_deleted',
        entityType: 'student',
        entityId: student._id,
        entityLabel: `${student.fullName} (${student.studentId || 'No ID'})`,
        details: `Permanently deleted student; freed seat and cancelled active bookings`,
      });

      return res.json({
        success: true,
        mode: 'permanent',
        message: `Student "${student.fullName}" (${student.studentId || 'N/A'}) permanently deleted.`,
      });
    }

    // Soft delete (Archive)
    await releaseStudentSeatsAndBookings(student._id, 'Student archived by admin');
    await Student.findByIdAndUpdate(student._id, {
      $set: {
        isDeleted: true,
        deletedAt: new Date(),
        deletedBy: req.admin?._id || null,
        accountStatus: 'archived',
      },
    });

    await logActivity({
      req,
      action: 'student_archived',
      entityType: 'student',
      entityId: student._id,
      entityLabel: `${student.fullName} (${student.studentId || 'No ID'})`,
      details: `Archived student (restorable), freed assigned seat and cancelled active bookings`,
    });

    res.json({
      success: true,
      mode: 'archive',
      message: `Student "${student.fullName}" (${student.studentId || 'N/A'}) archived successfully.`,
    });
  } catch (err) {
    console.error('Delete student error:', err);
    res.status(500).json({ success: false, message: err.message || 'Server error deleting student' });
  }
};

// ─── Restore Archived Student ────────────────────────────────────────────────
const restoreStudent = async (req, res) => {
  try {
    const student = await Student.findByIdAndUpdate(
      req.params.id,
      { $set: { isDeleted: false, deletedAt: null, deletedBy: null, accountStatus: 'active' } },
      { new: true }
    );
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student not found' });
    }

    await logActivity({
      req,
      action: 'student_restored',
      entityType: 'student',
      entityId: student._id,
      entityLabel: `${student.fullName} (${student.studentId || 'No ID'})`,
      details: `Restored archived student to active status`,
    });

    res.json({ success: true, message: `Student "${student.fullName}" restored successfully.` });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message || 'Failed to restore student' });
  }
};

// ─── Admin Fallback: Reset Student Password ──────────────────────────────────
const resetStudentPassword = async (req, res) => {
  try {
    const student = await Student.findById(req.params.id);
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student not found' });
    }

    const tempPassword = 'SR' + crypto.randomBytes(4).toString('hex').toUpperCase();
    student.password = tempPassword;
    student.passwordChangedAt = new Date();
    student.resetOtpHash = null;
    student.resetOtpExpiresAt = null;
    student.resetOtpAttempts = 0;
    student.resetOtpLockedUntil = null;
    await student.save({ validateModifiedOnly: true });

    let emailed = false;
    let emailMessage = '';
    if (req.body?.sendEmail && student.email) {
      const emailRes = await sendTempPasswordEmail(student, tempPassword);
      emailed = Boolean(emailRes.success);
      emailMessage = emailRes.message || '';
    }

    await logActivity({
      req,
      action: 'student_password_reset',
      entityType: 'student',
      entityId: student._id,
      entityLabel: `${student.fullName} (${student.studentId || 'No ID'})`,
      details: `Admin generated temporary password${emailed ? ' and emailed to student' : ''}`,
    });

    res.json({
      success: true,
      tempPassword,
      emailed,
      emailMessage,
      message: emailed
        ? `Temporary password generated and emailed to ${student.email}.`
        : `Temporary password generated for ${student.fullName}. Copy it now—it will not be shown again.`,
    });
  } catch (err) {
    console.error('Reset student password error:', err);
    res.status(500).json({ success: false, message: err.message || 'Error resetting password' });
  }
};

// ─── Print Registration Form ─────────────────────────────────────────────────
const printStudentForm = async (req, res) => {
  try {
    const student = await Student.findById(req.params.id).select('-password');
    if (!student) {
      return res.status(404).render('error', {
        title: 'Student Not Found',
        message: 'Could not find the requested student record to print.',
      });
    }

    const payment = await Payment.findOne({ student: student._id }).populate('cashVerifiedBy', 'name email');
    const maskedIdProof = maskIdProof(student.idProofNumber, student.idProofLast4);

    res.render('admin/print-form', {
      title: `Membership Form - ${student.fullName} (${student.studentId || 'LIB'})`,
      student,
      maskedIdProof,
      payment,
      libraryName: process.env.LIBRARY_NAME || 'SR SELF STUDY ZONE & LIBRARY',
    });
  } catch (err) {
    console.error('Print form error:', err);
    res.status(500).render('error', {
      title: 'Server Error',
      message: 'Failed to generate registration form for printing.',
    });
  }
};

// ─── Payments Dashboard ───────────────────────────────────────────────────────
const getPayments = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 15;
    const skip = (page - 1) * limit;
    const method = req.query.method || '';
    const status = req.query.status || '';

    const query = {};
    if (method) query.paymentMethod = method;
    if (status) query.status = status;

    const [
      payments,
      total,
      paymentAggregation,
      pendingCashPayments,
    ] = await Promise.all([
      Payment.find(query)
        .populate('student', 'fullName email mobile studentId')
        .populate('cashVerifiedBy', 'name email')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
      Payment.countDocuments(query),
      Payment.aggregate([
        { $match: { status: 'paid' } },
        {
          $group: {
            _id: '$paymentMethod',
            totalRevenue: { $sum: '$amount' },
            count: { $sum: 1 },
          },
        },
      ]),
      Student.countDocuments({ paymentMethod: 'cash', paymentStatus: 'pending' }),
    ]);

    let onlineRevenue = 0;
    let onlineCount = 0;
    let cashRevenue = 0;
    let cashCount = 0;

    paymentAggregation.forEach((item) => {
      if (item._id === 'online') {
        onlineRevenue = item.totalRevenue || 0;
        onlineCount = item.count || 0;
      } else if (item._id === 'cash') {
        cashRevenue = item.totalRevenue || 0;
        cashCount = item.count || 0;
      }
    });

    const totalRevenue = onlineRevenue + cashRevenue;
    const totalPaidCount = onlineCount + cashCount;
    const totalPages = Math.ceil(total / limit);

    res.render('admin/payments', {
      title: 'Payment Dashboard & Records',
      admin: req.admin,
      payments,
      total,
      page,
      totalPages,
      limit,
      method,
      status,
      stats: {
        totalRevenue,
        onlineRevenue,
        cashRevenue,
        pendingCashPayments,
        totalPaidCount,
        onlineCount,
        cashCount,
      },
      libraryName: process.env.LIBRARY_NAME || 'SR Library',
    });
  } catch (err) {
    console.error('Get payments error:', err);
    res.status(500).render('error', { title: 'Error', message: 'Failed to load payments' });
  }
};

// ─── Resend Email ─────────────────────────────────────────────────────────────
const resendEmail = async (req, res) => {
  try {
    const student = await Student.findById(req.params.id);
    if (!student) return res.status(404).json({ success: false, message: 'Student not found' });

    if (!student.studentId) {
      student.studentId = await generateStudentId();
      await student.save();
    }

    const emailResult = await sendWelcomeEmail(student, { triggerEvent: 'admin_resend', forceResend: true });
    if (emailResult && emailResult.notConfigured) {
      student.emailStatus = 'failed';
      await student.save({ validateModifiedOnly: true });
      return res.status(503).json({
        success: false,
        notConfigured: true,
        message: 'Email service is temporarily unavailable. Please try again later.',
      });
    }

    if (!emailResult.success) {
      student.emailStatus = 'failed';
      await student.save({ validateModifiedOnly: true });
      return res.status(500).json({
        success: false,
        message: sanitizeEmailUiError(emailResult.error || emailResult.message),
      });
    }

    student.emailStatus = 'sent';
    await student.save({ validateModifiedOnly: true });

    res.json({ success: true, message: `Welcome email sent successfully to ${student.email}` });
  } catch (err) {
    console.error('Resend email error:', err);
    res.status(500).json({ success: false, message: 'Email could not be delivered. Try Retry.' });
  }
};

// ─── Get Student JSON (for Edit Modals) ──────────────────────────────────────
const getStudentJson = async (req, res) => {
  try {
    const studentDoc = await Student.findById(req.params.id).select('-password -resetOtpHash').lean();
    if (!studentDoc) {
      return res.status(404).json({ success: false, message: 'Student not found' });
    }
    const isSuperAdmin = req.admin?.role === 'superadmin';
    const maskedId = maskIdProof(studentDoc.idProofNumber, studentDoc.idProofLast4);
    studentDoc.idProofNumber = isSuperAdmin
      ? decryptIdProof(studentDoc.idProofNumber)
      : maskedId;
    studentDoc.maskedIdProof = maskedId;

    const [activeBooking, plans, seats] = await Promise.all([
      Booking.findOne({ student: studentDoc._id, status: 'active' }).populate('seat').lean(),
      Plan.find({ isArchived: { $ne: true }, isActive: true }).sort({ durationDays: 1, price: 1 }).lean(),
      Seat.find().sort({ seatNumber: 1 }).select('seatNumber section status currentStudent').lean(),
    ]);
    res.json({ success: true, student: studentDoc, activeBooking, plans, seats });
  } catch (err) {
    console.error('getStudentJson error:', err);
    res.status(500).json({ success: false, message: err.message || 'Error fetching student details' });
  }
};

// ─── Edit Student (Admin — Partial Update, Optional Legacy Fields) ───────────
const updateStudent = async (req, res) => {
  try {
    const student = await Student.findById(req.params.id);
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student not found' });
    }

    const body = req.body || {};
    const updateFields = {};
    const unsetFields = {};
    const changedLabels = [];

    if (body.fullName !== undefined) {
      const fullName = String(body.fullName).trim();
      if (fullName.length < 2) {
        return res.status(400).json({ success: false, message: 'Full name must be at least 2 characters.' });
      }
      if (fullName !== student.fullName) changedLabels.push('name');
      updateFields.fullName = fullName;
    }

    if (body.mobile !== undefined) {
      const cleanedMobile = String(body.mobile).trim().replace(/\D/g, '');
      if (cleanedMobile.length !== 10) {
        return res.status(400).json({ success: false, message: 'Mobile number must be exactly 10 digits.' });
      }
      if (cleanedMobile !== student.mobile) {
        const dupMobile = await Student.findOne({ mobile: cleanedMobile, _id: { $ne: student._id } });
        if (dupMobile) {
          return res.status(400).json({
            success: false,
            message: `Mobile "${cleanedMobile}" is already in use by ${dupMobile.studentId || dupMobile.fullName}.`,
          });
        }
        changedLabels.push('mobile');
      }
      updateFields.mobile = cleanedMobile;
    }

    if (body.email !== undefined) {
      const cleanedEmail = String(body.email).toLowerCase().trim();
      if (!cleanedEmail) {
        if (student.email) {
          unsetFields.email = '';
          changedLabels.push('email cleared');
        }
      } else {
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanedEmail)) {
          return res.status(400).json({ success: false, message: 'Please provide a valid email address (or leave blank).' });
        }
        if (cleanedEmail !== (student.email || '')) {
          const dupEmail = await Student.findOne({ email: cleanedEmail, _id: { $ne: student._id } });
          if (dupEmail) {
            return res.status(400).json({
              success: false,
              message: `Email "${cleanedEmail}" is already in use by ${dupEmail.studentId || dupEmail.fullName}.`,
            });
          }
          changedLabels.push('email');
        }
        updateFields.email = cleanedEmail;
      }
    }

    if (body.emergencyContact !== undefined) {
      const ec = String(body.emergencyContact).trim();
      if (ec) {
        const ecClean = ec.replace(/\D/g, '');
        if (ecClean.length !== 10) {
          return res.status(400).json({ success: false, message: 'Emergency contact must be a 10-digit number (or left blank).' });
        }
        updateFields.emergencyContact = ecClean;
      } else {
        updateFields.emergencyContact = '';
      }
    }

    if (body.parentName !== undefined) updateFields.parentName = String(body.parentName).trim();
    if (body.dateOfBirth !== undefined) {
      updateFields.dateOfBirth = body.dateOfBirth ? new Date(body.dateOfBirth) : null;
    }
    if (body.gender !== undefined) {
      if (body.gender && !['male', 'female', 'other'].includes(body.gender)) {
        return res.status(400).json({ success: false, message: 'Invalid gender selection.' });
      }
      updateFields.gender = body.gender || 'male';
    }
    if (body.address !== undefined) updateFields.address = String(body.address).trim();
    if (body.idProofType !== undefined) updateFields.idProofType = String(body.idProofType).trim();
    if (body.idProofNumber !== undefined) {
      const rawIdVal = String(body.idProofNumber).trim();
      if (!rawIdVal) {
        updateFields.idProofNumber = '';
        updateFields.idProofLast4 = '';
      } else if (!/^X{4,}/i.test(rawIdVal)) {
        // Never overwrite stored encrypted ID proof with a masked placeholder
        updateFields.idProofNumber = encryptIdProof(rawIdVal);
        updateFields.idProofLast4 = extractIdLast4(rawIdVal);
        changedLabels.push('ID proof');
      }
    }
    if (body.educationLevel !== undefined) updateFields.educationLevel = String(body.educationLevel).trim();
    if (body.preparingFor !== undefined) updateFields.preparingFor = String(body.preparingFor).trim();
    if (body.membershipSlot !== undefined) updateFields.membershipSlot = String(body.membershipSlot).trim();
    if (body.slotTiming !== undefined) updateFields.slotTiming = String(body.slotTiming).trim();
    if (body.notes !== undefined) updateFields.notes = String(body.notes).trim();

    if (body.joiningDate !== undefined && body.joiningDate) {
      const jd = new Date(body.joiningDate);
      if (isNaN(jd.getTime())) {
        return res.status(400).json({ success: false, message: 'Invalid joining date.' });
      }
      updateFields.joiningDate = jd;
    }

    const requestedStatus = body.accountStatus !== undefined ? body.accountStatus : body.status;
    if (requestedStatus !== undefined && requestedStatus !== '') {
      const allowedStatuses = ['pending', 'active', 'inactive', 'rejected', 'expired', 'archived'];
      if (!allowedStatuses.includes(requestedStatus)) {
        return res.status(400).json({ success: false, message: 'Invalid account status.' });
      }
      updateFields.accountStatus = requestedStatus;
      updateFields.isDeleted = requestedStatus === 'archived';
      if (requestedStatus !== student.accountStatus) changedLabels.push('status');
    }

    // Plan selection (supports subscriptionPlan string or planId)
    let matchedPlan = null;
    const requestedPlan = body.plan !== undefined ? body.plan : body.subscriptionPlan;
    if (body.planId) {
      matchedPlan = await Plan.findById(body.planId).catch(() => null);
    }
    if (!matchedPlan && requestedPlan) {
      matchedPlan = await Plan.findOne({ name: String(requestedPlan).trim() }).catch(() => null);
    }
    if (requestedPlan !== undefined) {
      updateFields.subscriptionPlan = matchedPlan ? matchedPlan.name : String(requestedPlan).trim();
      if (matchedPlan) {
        updateFields.planId = matchedPlan._id;
        updateFields.totalFee = matchedPlan.price + (student.registrationFee || 150);
        const startD = updateFields.joiningDate || student.planStartDate || student.joiningDate || new Date();
        updateFields.planStartDate = startD;
        updateFields.planEndDate = new Date(new Date(startD).getTime() + matchedPlan.durationDays * 24 * 60 * 60 * 1000);
      }
      if (updateFields.subscriptionPlan !== student.subscriptionPlan) changedLabels.push('plan');
    }

    // Apply partial update with $set/$unset so missing legacy fields never cause validation errors
    const updateOp = {};
    if (Object.keys(updateFields).length > 0) updateOp.$set = updateFields;
    if (Object.keys(unsetFields).length > 0) updateOp.$unset = unsetFields;
    const updatedStudent = await Student.findByIdAndUpdate(
      student._id,
      updateOp,
      { new: true, runValidators: true, context: 'query' }
    ).select('-password -resetOtpHash');

    // Seat assignment / change / unassignment if seatId was sent
    const requestedSeat = body.seatId !== undefined ? body.seatId : body.seat;
    if (requestedSeat !== undefined) {
      const seatVal = String(requestedSeat || '').trim();
      const currentActiveBooking = await Booking.findOne({ student: student._id, status: 'active' });

      if (!seatVal || seatVal === 'none') {
        if (currentActiveBooking) {
          currentActiveBooking.status = 'cancelled';
          currentActiveBooking.notes = 'Seat unassigned during student edit';
          await currentActiveBooking.save();
          if (currentActiveBooking.seat) {
            await Seat.findByIdAndUpdate(currentActiveBooking.seat, {
              status: 'available',
              currentBooking: null,
              currentStudent: null,
            });
          }
          changedLabels.push('seat unassigned');
        }
      } else {
        const seatQuery = /^[0-9a-fA-F]{24}$/.test(seatVal)
          ? { _id: seatVal }
          : { seatNumber: seatVal.toUpperCase() };
        const targetSeat = await Seat.findOne(seatQuery);
        if (!targetSeat) {
          return res.status(404).json({ success: false, message: 'Selected seat not found.' });
        }

        const alreadyOnThisSeat =
          currentActiveBooking && String(currentActiveBooking.seat) === String(targetSeat._id);

        if (!alreadyOnThisSeat) {
          // Atomically claim target seat ONLY if available (prevents double booking)
          const claimedSeat = await Seat.findOneAndUpdate(
            { _id: targetSeat._id, status: 'available' },
            { status: 'occupied', currentStudent: updatedStudent._id },
            { new: true }
          );
          if (!claimedSeat) {
            return res.status(409).json({
              success: false,
              message: `Seat ${targetSeat.seatNumber} is currently ${targetSeat.status} and cannot be assigned.`,
            });
          }

          if (currentActiveBooking) {
            currentActiveBooking.status = 'completed';
            await currentActiveBooking.save();
            if (currentActiveBooking.seat) {
              await Seat.findByIdAndUpdate(currentActiveBooking.seat, {
                status: 'available',
                currentBooking: null,
                currentStudent: null,
              });
            }
          }

          const bookingCode = 'BK' + Date.now().toString().slice(-6) + Math.random().toString(36).substring(2, 5).toUpperCase();
          const startDate = updatedStudent.planStartDate || updatedStudent.joiningDate || new Date();
          const endDate = updatedStudent.planEndDate || new Date(new Date(startDate).getTime() + 30 * 24 * 60 * 60 * 1000);
          const newBooking = await Booking.create({
            bookingId: bookingCode,
            student: updatedStudent._id,
            studentName: updatedStudent.fullName,
            studentMobile: updatedStudent.mobile,
            studentEmail: updatedStudent.email,
            seat: claimedSeat._id,
            seatNumber: claimedSeat.seatNumber,
            bookingDate: new Date(),
            startDate,
            endDate,
            slot: updatedStudent.membershipSlot || 'Full Day (6:00 AM - 11:00 PM)',
            planId: matchedPlan?._id || updatedStudent.planId || null,
            plan: updatedStudent.subscriptionPlan || '1 Month Plan',
            duration: matchedPlan?.durationLabel || '1 Month',
            amount: matchedPlan?.price || 1000,
            status: 'active',
            notes: 'Assigned via Student Edit',
          });

          claimedSeat.currentBooking = newBooking._id;
          await claimedSeat.save();
          changedLabels.push(`seat ${claimedSeat.seatNumber}`);
        }
      }
    }

    // Sync student details in Booking documents
    await Booking.updateMany(
      { student: updatedStudent._id, status: 'active' },
      {
        studentName: updatedStudent.fullName,
        studentMobile: updatedStudent.mobile,
        studentEmail: updatedStudent.email,
        plan: updatedStudent.subscriptionPlan,
      }
    ).catch(() => {});

    await logActivity({
      req,
      action: 'student_updated',
      entityType: 'student',
      entityId: updatedStudent._id,
      entityLabel: `${updatedStudent.fullName} (${updatedStudent.studentId || 'No ID'})`,
      details: `Updated student fields${changedLabels.length ? ': ' + changedLabels.join(', ') : ''}`,
    });

    res.json({
      success: true,
      message: `Student details for "${updatedStudent.fullName}" updated successfully!`,
      student: updatedStudent,
    });
  } catch (err) {
    console.error('Update student error:', err);
    res.status(500).json({ success: false, message: err.message || 'Server error updating student details' });
  }
};

// ─── Email Backend Diagnostics & Retry ────────────────────────────────────────
const escapeRegex = (str) => String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ─── Check Email Service Status (Sanitized, no provider details exposed) ─────
const verifySmtp = async (req, res) => {
  try {
    const status = await verifyEmailConnection();
    res.json({
      success: Boolean(status.verified),
      message: status.verified ? 'Email notifications ready.' : 'Email service is temporarily unavailable.',
    });
  } catch (err) {
    console.error('Verify email service error:', err);
    res.status(500).json({
      success: false,
      message: 'Email service check failed.',
    });
  }
};

// ─── Send Test Email (Admin — Sanitized UI Message) ──────────────────────────
const sendTestEmailAdmin = async (req, res) => {
  try {
    const rawRecipient = (req.body?.recipientEmail || '').trim();
    if (!rawRecipient || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawRecipient)) {
      return res.status(400).json({ success: false, message: 'Please enter a valid recipient email address.' });
    }

    const result = await sendTestEmail(rawRecipient);
    const statusCode = result.success ? 200 : (result.notConfigured ? 503 : 500);
    if (result.success) {
      return res.status(200).json({
        success: true,
        message: `Test email sent to ${rawRecipient}.`,
        emailLogId: result.emailLogId,
      });
    }
    res.status(statusCode).json({
      success: false,
      message: result.notConfigured
        ? 'Email service is temporarily unavailable. Please try again later.'
        : sanitizeEmailUiError(result.error || result.message),
    });
  } catch (err) {
    console.error('Send test email error:', err);
    res.status(500).json({ success: false, message: 'Email could not be delivered. Please try again.' });
  }
};

// ─── Preview Plan Expiry Reminders Count ─────────────────────────────────────
const previewExpiryRemindersAdmin = async (req, res) => {
  try {
    const preview = await previewPlanExpiryReminders();
    res.json({ success: true, ...preview });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Could not preview expiry reminders.' });
  }
};

// ─── Trigger Plan Expiry Reminders Manually ──────────────────────────────────
const triggerExpiryReminders = async (req, res) => {
  try {
    const confirmImported = Boolean(req.body?.confirmImported);
    const summary = await runPlanExpiryReminders({ confirmImported });
    let msg = `Checked ${summary.checked} active booking(s): ${summary.due} due within 3 days, ${summary.sent} sent, ${summary.skipped} already notified`;
    if (summary.skippedImported > 0) {
      msg += `, ${summary.skippedImported} imported skipped (confirmation required)`;
    }
    if (summary.failed > 0) {
      msg += `, ${summary.failed} failed`;
    }
    res.json({
      success: true,
      summary,
      message: msg + '.',
    });
  } catch (err) {
    console.error('Trigger expiry reminders error:', err);
    res.status(500).json({ success: false, message: 'Failed to run expiry reminders.' });
  }
};

// ─── Retry Email Sending (Sanitized UI Errors) ───────────────────────────────
const retryEmail = async (req, res) => {
  try {
    const logId = req.params.id;
    const result = await retryEmailLog(logId);
    const statusCode = result.success ? 200 : (result.notConfigured ? 503 : 200);
    if (result.success) {
      return res.status(200).json({
        success: true,
        message: 'Email sent successfully.',
      });
    }
    res.status(statusCode).json({
      success: false,
      message: sanitizeEmailUiError(result.error || result.message),
    });
  } catch (err) {
    console.error('Retry email error:', err);
    res.status(500).json({ success: false, message: 'Email could not be delivered. Try Retry.' });
  }
};

// ─── Seat Management ─────────────────────────────────────────────────────────
const normalizeSeatsAndSync = async () => {
  // Fix any invalid legacy 'booked' status seats with no active booking
  await Seat.updateMany(
    { status: 'booked', currentBooking: null },
    { $set: { status: 'available', currentStudent: null } }
  );
  // If any seat had 'booked' with an active booking, normalize status to 'occupied'
  await Seat.updateMany(
    { status: 'booked', currentBooking: { $ne: null } },
    { $set: { status: 'occupied' } }
  );
};

const getSeats = async (req, res) => {
  try {
    await normalizeSeatsAndSync();

    const [rawSeats, activeBookings, allStudents, plans] = await Promise.all([
      Seat.find()
        .populate({
          path: 'currentBooking',
          select: 'bookingId studentName studentMobile studentEmail bookingDate startDate endDate slot plan paymentStatus status',
        })
        .populate('currentStudent', 'fullName studentId mobile email subscriptionPlan paymentStatus accountStatus')
        .lean(),
      Booking.find({ status: 'active' }).select('student seat seatNumber').lean(),
      Student.find({ isDeleted: { $ne: true }, accountStatus: { $in: ['active', 'pending'] } })
        .select('fullName studentId mobile email subscriptionPlan paymentStatus accountStatus')
        .sort({ fullName: 1 })
        .lean(),
      Plan.find({ isArchived: { $ne: true }, isActive: true }).sort({ durationDays: 1, price: 1 }).lean(),
    ]);

    const seats = rawSeats.sort((a, b) => Number(a.seatNumber) - Number(b.seatNumber));
    const totalSeats = seats.length;
    const availableSeats = seats.filter((s) => s.status === 'available').length;
    const occupiedSeats = seats.filter((s) => s.status === 'occupied').length;
    const lockedSeats = seats.filter((s) => s.status === 'locked' || s.status === 'maintenance').length;

    const seatedStudentIds = new Set(activeBookings.map((b) => String(b.student)));
    const studentsWithoutSeat = allStudents.filter((st) => !seatedStudentIds.has(String(st._id)));
    const availableSeatsList = seats.filter((s) => s.status === 'available');

    res.render('admin/seats', {
      title: 'Seats',
      admin: req.admin,
      seats,
      studentsWithoutSeat,
      availableSeatsList,
      plans,
      stats: {
        totalSeats,
        availableSeats,
        occupiedSeats,
        maintenanceSeats: lockedSeats,
      },
      libraryName: process.env.LIBRARY_NAME || 'SR Library',
    });
  } catch (err) {
    console.error('Get seats error:', err);
    res.status(500).render('error', { title: 'Error', message: 'Failed to load seats management' });
  }
};

// ─── Update Seat Status, Assign, Change Seat, Lock/Unlock, Extend ───────────
const updateSeatStatus = async (req, res) => {
  try {
    const body = req.body || {};
    const action = body.action || (body.reassignStudentId ? 'assign' : '');
    const seat = await Seat.findById(req.params.id);
    if (!seat) return res.status(404).json({ success: false, message: 'Seat not found' });

    // 1. ASSIGN STUDENT TO AVAILABLE SEAT (Double-booking protected)
    if (action === 'assign') {
      const targetStudentId = body.studentId || body.reassignStudentId;
      if (!targetStudentId) {
        return res.status(400).json({ success: false, message: 'Please select a student to assign.' });
      }
      const student = /^[0-9a-fA-F]{24}$/.test(String(targetStudentId))
        ? await Student.findById(targetStudentId)
        : await Student.findOne({ studentId: String(targetStudentId).toUpperCase().trim() });

      if (!student || student.isDeleted) {
        return res.status(404).json({ success: false, message: 'Selected student not found.' });
      }

      const existingStudentBooking = await Booking.findOne({ student: student._id, status: 'active' });
      if (existingStudentBooking && String(existingStudentBooking.seat) !== String(seat._id)) {
        return res.status(409).json({
          success: false,
          message: `${student.fullName} already holds Seat ${existingStudentBooking.seatNumber}. Free or change that seat first.`,
        });
      }

      // Atomic claim: prevents race-condition double booking
      const claimedSeat = await Seat.findOneAndUpdate(
        { _id: seat._id, status: 'available' },
        { status: 'occupied', currentStudent: student._id, lockReason: '' },
        { new: true }
      );
      if (!claimedSeat) {
        return res.status(409).json({
          success: false,
          message: `Seat ${seat.seatNumber} is no longer available (current status: ${seat.status}).`,
        });
      }

      let planDoc = null;
      if (body.planId) planDoc = await Plan.findById(body.planId).catch(() => null);
      if (!planDoc && body.planName) planDoc = await Plan.findOne({ name: String(body.planName).trim() }).catch(() => null);
      if (!planDoc && student.subscriptionPlan) {
        planDoc = await Plan.findOne({ name: student.subscriptionPlan }).catch(() => null);
      }

      const startDate = body.startDate ? new Date(body.startDate) : new Date();
      const durationDays = planDoc?.durationDays || 30;
      const endDate = body.endDate
        ? new Date(body.endDate)
        : new Date(startDate.getTime() + durationDays * 24 * 60 * 60 * 1000);

      const bookingCode = 'BK' + Date.now().toString().slice(-6) + Math.random().toString(36).substring(2, 5).toUpperCase();
      const booking = await Booking.create({
        bookingId: bookingCode,
        student: student._id,
        studentName: student.fullName,
        studentMobile: student.mobile,
        studentEmail: student.email,
        seat: claimedSeat._id,
        seatNumber: claimedSeat.seatNumber,
        bookingDate: new Date(),
        startDate,
        endDate,
        slot: student.membershipSlot || planDoc?.slotLabel || 'Full Day (6:00 AM - 11:00 PM)',
        planId: planDoc?._id || student.planId || null,
        plan: planDoc?.name || body.planName || student.subscriptionPlan || '1 Month Plan',
        duration: planDoc?.durationLabel || `${durationDays} Days`,
        amount: planDoc?.price || 1000,
        paymentStatus: ['paid', 'pending', 'included_in_membership'].includes(body.paymentStatus)
          ? body.paymentStatus
          : 'included_in_membership',
        status: 'active',
        notes: body.notes || 'Assigned from Seat Management',
      });

      claimedSeat.currentBooking = booking._id;
      await claimedSeat.save();

      await Student.findByIdAndUpdate(student._id, {
        $set: {
          planId: planDoc?._id || student.planId || null,
          subscriptionPlan: booking.plan,
          planStartDate: startDate,
          planEndDate: endDate,
        },
      });

      await logActivity({
        req,
        action: 'booking_created',
        entityType: 'seat',
        entityId: claimedSeat._id,
        entityLabel: `Seat ${claimedSeat.seatNumber} → ${student.fullName}`,
        details: `Assigned Seat ${claimedSeat.seatNumber} to ${student.fullName} (${student.studentId || 'Pending ID'}), plan: ${booking.plan}`,
      });

      return res.json({
        success: true,
        message: `Seat ${claimedSeat.seatNumber} assigned to ${student.fullName} (${booking.plan}).`,
        seatNumber: claimedSeat.seatNumber,
        status: 'occupied',
      });
    }

    // 2. CHANGE SEAT (Move current active booking to another available seat)
    if (action === 'change_seat') {
      const targetSeatId = body.targetSeatId;
      if (!targetSeatId) {
        return res.status(400).json({ success: false, message: 'Select a target available seat.' });
      }
      if (String(targetSeatId) === String(seat._id)) {
        return res.status(400).json({ success: false, message: 'Student is already on this seat.' });
      }

      const targetSeat = await Seat.findOneAndUpdate(
        { _id: targetSeatId, status: 'available' },
        { status: 'occupied', currentStudent: seat.currentStudent, currentBooking: seat.currentBooking, lockReason: '' },
        { new: true }
      );
      if (!targetSeat) {
        return res.status(409).json({ success: false, message: 'Selected target seat is no longer available.' });
      }

      if (seat.currentBooking) {
        await Booking.findByIdAndUpdate(seat.currentBooking, {
          $set: { seat: targetSeat._id, seatNumber: targetSeat.seatNumber },
        });
      }

      const oldSeatNum = seat.seatNumber;
      seat.status = 'available';
      seat.currentBooking = null;
      seat.currentStudent = null;
      await seat.save();

      await logActivity({
        req,
        action: 'booking_seat_changed',
        entityType: 'seat',
        entityId: targetSeat._id,
        entityLabel: `Seat ${oldSeatNum} → Seat ${targetSeat.seatNumber}`,
        details: `Moved active booking from Seat ${oldSeatNum} to Seat ${targetSeat.seatNumber}`,
      });

      return res.json({
        success: true,
        message: `Moved occupant from Seat ${oldSeatNum} to Seat ${targetSeat.seatNumber}.`,
      });
    }

    // 3. EXTEND / RENEW CURRENT OCCUPANCY
    if (action === 'extend') {
      if (!seat.currentBooking) {
        return res.status(400).json({ success: false, message: 'No active booking found on this seat.' });
      }
      const booking = await Booking.findById(seat.currentBooking);
      if (!booking) {
        return res.status(404).json({ success: false, message: 'Active booking record not found.' });
      }
      const extraDays = Math.max(1, parseInt(body.extraDays, 10) || 30);
      const baseEnd = booking.endDate && new Date(booking.endDate) > new Date() ? new Date(booking.endDate) : new Date();
      const newEndDate = new Date(baseEnd.getTime() + extraDays * 24 * 60 * 60 * 1000);
      booking.endDate = newEndDate;
      if (body.planName) booking.plan = String(body.planName).trim();
      await booking.save();

      if (booking.student) {
        await Student.findByIdAndUpdate(booking.student, { $set: { planEndDate: newEndDate } });
      }

      await logActivity({
        req,
        action: 'booking_extended',
        entityType: 'booking',
        entityId: booking._id,
        entityLabel: `Seat ${seat.seatNumber} (${booking.studentName})`,
        details: `Extended seat validity by ${extraDays} days until ${newEndDate.toISOString().slice(0, 10)}`,
      });

      return res.json({
        success: true,
        message: `Seat ${seat.seatNumber} booking extended by ${extraDays} days.`,
      });
    }

    // 4. FREE SEAT (Complete active booking & mark seat available)
    if (action === 'free' || body.status === 'available' || action === 'unlock') {
      const wasLocked = seat.status === 'locked' || seat.status === 'maintenance';
      if (seat.currentBooking) {
        await Booking.findByIdAndUpdate(seat.currentBooking, { status: 'completed' });
      }
      seat.status = 'available';
      seat.currentBooking = null;
      seat.currentStudent = null;
      seat.lockReason = '';
      await seat.save();

      await logActivity({
        req,
        action: 'seat_updated',
        entityType: 'seat',
        entityId: seat._id,
        entityLabel: `Seat ${seat.seatNumber}`,
        details: wasLocked ? `Unlocked Seat ${seat.seatNumber}` : `Freed Seat ${seat.seatNumber} and completed active booking`,
      });

      return res.json({
        success: true,
        message: wasLocked
          ? `Seat ${seat.seatNumber} unlocked and marked Available.`
          : `Seat ${seat.seatNumber} freed and marked Available.`,
        seatNumber: seat.seatNumber,
        status: seat.status,
      });
    }

    // 5. LOCK SEAT / UPDATE LOCK REASON
    if (action === 'lock' || body.status === 'locked' || body.status === 'maintenance') {
      if (seat.status === 'occupied' && seat.currentBooking) {
        return res.status(409).json({
          success: false,
          message: `Seat ${seat.seatNumber} is currently occupied. Free the seat before locking it.`,
        });
      }
      const nextStatus = body.status === 'maintenance' ? 'maintenance' : 'locked';
      seat.status = nextStatus;
      seat.lockReason = String(body.lockReason || body.notes || '').trim() || 'Locked by admin';
      seat.currentBooking = null;
      seat.currentStudent = null;
      await seat.save();

      await logActivity({
        req,
        action: 'seat_updated',
        entityType: 'seat',
        entityId: seat._id,
        entityLabel: `Seat ${seat.seatNumber}`,
        details: `Seat ${seat.seatNumber} ${nextStatus}: ${seat.lockReason}`,
      });

      return res.json({
        success: true,
        message: `Seat ${seat.seatNumber} locked (${seat.lockReason}).`,
        seatNumber: seat.seatNumber,
        status: seat.status,
      });
    }

    return res.status(400).json({ success: false, message: 'Invalid seat action.' });
  } catch (err) {
    console.error('Update seat status error:', err);
    res.status(500).json({ success: false, message: 'Failed to update seat: ' + err.message });
  }
};

// ─── Booking Management ───────────────────────────────────────────────────────
const getBookings = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 15;
    const skip = (page - 1) * limit;
    const search = (req.query.search || '').trim();
    const status = req.query.status || '';
    const date = req.query.date || '';

    const query = {};
    if (status) query.status = status;
    if (search) {
      query.$or = [
        { studentName: { $regex: search, $options: 'i' } },
        { studentMobile: { $regex: search, $options: 'i' } },
        { seatNumber: { $regex: search, $options: 'i' } },
        { bookingId: { $regex: search, $options: 'i' } },
      ];
    }
    if (date) {
      const startOfDay = new Date(date);
      startOfDay.setHours(0, 0, 0, 0);
      const endOfDay = new Date(date);
      endOfDay.setHours(23, 59, 59, 999);
      query.bookingDate = { $gte: startOfDay, $lte: endOfDay };
    }

    const [bookings, total, totalActive, totalCompleted, totalCancelled] = await Promise.all([
      Booking.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate('seat student'),
      Booking.countDocuments(query),
      Booking.countDocuments({ status: 'active' }),
      Booking.countDocuments({ status: 'completed' }),
      Booking.countDocuments({ status: 'cancelled' }),
    ]);

    const totalPages = Math.ceil(total / limit);

    res.render('admin/bookings', {
      title: 'Booking Management',
      admin: req.admin,
      bookings,
      total,
      page,
      totalPages,
      limit,
      search,
      status,
      date,
      stats: {
        totalActive,
        totalCompleted,
        totalCancelled,
      },
      libraryName: process.env.LIBRARY_NAME || 'SR Library',
    });
  } catch (err) {
    console.error('Get bookings error:', err);
    res.status(500).render('error', { title: 'Error', message: 'Failed to load bookings' });
  }
};

// ─── Cancel Booking (Admin) ───────────────────────────────────────────────────
const cancelBooking = async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id);
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });

    booking.status = 'cancelled';
    await booking.save();

    // Free up seat
    if (booking.seat) {
      await Seat.findByIdAndUpdate(booking.seat, {
        status: 'available',
        currentBooking: null,
        currentStudent: null,
      });
    }

    res.json({
      success: true,
      message: `Booking ${booking.bookingId} cancelled and seat ${booking.seatNumber} is now available.`,
    });
  } catch (err) {
    console.error('Cancel booking error:', err);
    res.status(500).json({ success: false, message: 'Failed to cancel booking' });
  }
};

// ─── Seats API (JSON for Admin) ───────────────────────────────────────────────
const getSeatsApi = async (req, res) => {
  try {
    const seats = await Seat.find().sort({ seatNumber: 1 });
    res.json({ success: true, seats });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ─── Plans, Reports, Activity Log, Settings ──────────────────────────────────
const getPlansPage = async (req, res) => {
  try {
    const plans = await Plan.find({ isArchived: { $ne: true } }).sort({ durationDays: 1, price: 1 }).lean();
    res.render('admin/plans', {
      title: 'Plans & Packages',
      admin: req.admin,
      plans,
      libraryName: process.env.LIBRARY_NAME || 'SR Library',
    });
  } catch (err) {
    console.error('Get plans error:', err);
    res.status(500).render('error', { title: 'Error', message: 'Failed to load plans' });
  }
};

const getReportsPage = async (req, res) => {
  try {
    res.render('admin/reports', {
      title: 'Reports',
      admin: req.admin,
      libraryName: process.env.LIBRARY_NAME || 'SR Library',
    });
  } catch (err) {
    res.status(500).render('error', { title: 'Error', message: 'Failed to load reports' });
  }
};

const getActivityLogPage = async (req, res) => {
  try {
    const logs = await ActivityLog.find().sort({ createdAt: -1 }).limit(50).lean();
    res.render('admin/activity-log', {
      title: 'Activity Log',
      admin: req.admin,
      logs,
      libraryName: process.env.LIBRARY_NAME || 'SR Library',
    });
  } catch (err) {
    res.status(500).render('error', { title: 'Error', message: 'Failed to load activity log' });
  }
};

const getSettingsPage = async (req, res) => {
  try {
    const isSuperAdmin = req.admin?.role === 'superadmin';
    const [settings, admins] = await Promise.all([
      LibrarySettings.getSettings(),
      isSuperAdmin
        ? Admin.find().select('-password').sort({ createdAt: 1 }).lean()
        : Promise.resolve([]),
    ]);

    res.render('admin/settings', {
      title: 'Settings',
      admin: req.admin,
      settings,
      admins,
      libraryName: settings.libraryName || process.env.LIBRARY_NAME || 'SR Library',
    });
  } catch (err) {
    console.error('Get settings error:', err);
    res.status(500).render('error', { title: 'Error', message: 'Failed to load settings' });
  }
};

const updateAdminProfile = async (req, res) => {
  try {
    const admin = await Admin.findById(req.admin._id);
    if (!admin) {
      return res.status(404).json({ success: false, message: 'Admin account not found.' });
    }

    const body = req.body || {};
    const name = String(body.name || '').trim();
    const username = String(body.username || '').trim().toLowerCase();
    const email = String(body.email || '').trim().toLowerCase();
    const phone = String(body.phone || '').trim();
    const currentPassword = String(body.currentPassword || '');
    const removePhoto = body.removePhoto === 'true' || body.removePhoto === true;

    const fieldErrors = {};
    if (name.length < 2) fieldErrors.name = 'Full name must be at least 2 characters.';
    if (!/^[a-z0-9_]{4,20}$/.test(username)) {
      fieldErrors.username = 'Username must be 4–20 lowercase letters, numbers, or underscore.';
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      fieldErrors.email = 'Please enter a valid email address.';
    }
    if (phone && !/^\+?\d{10,13}$/.test(phone.replace(/[\s-]/g, ''))) {
      fieldErrors.phone = 'Enter a valid 10-digit phone number.';
    }

    if (Object.keys(fieldErrors).length > 0) {
      return res.status(400).json({ success: false, message: 'Please fix highlighted errors.', fieldErrors });
    }

    const emailChanged = email !== (admin.email || '').toLowerCase();
    const usernameChanged = username !== (admin.username || '').toLowerCase();

    if (emailChanged || usernameChanged) {
      if (!currentPassword) {
        return res.status(400).json({
          success: false,
          message: 'Current password is required to change email or username.',
          fieldErrors: { profileCurrentPassword: 'Current password is required to change email or username.' },
        });
      }
      const pwdOk = await admin.comparePassword(currentPassword);
      if (!pwdOk) {
        return res.status(401).json({
          success: false,
          message: 'Current password is incorrect.',
          fieldErrors: { profileCurrentPassword: 'Current password is incorrect.' },
        });
      }
    }

    const dupUsername = await Admin.findOne({ username, _id: { $ne: admin._id } });
    if (dupUsername) {
      return res.status(400).json({
        success: false,
        message: 'Username is already taken.',
        fieldErrors: { username: 'This username is already taken.' },
      });
    }

    const dupEmail = await Admin.findOne({ email, _id: { $ne: admin._id } });
    if (dupEmail) {
      return res.status(400).json({
        success: false,
        message: 'Email address is already in use.',
        fieldErrors: { email: 'This email is already registered to another admin.' },
      });
    }

    const changes = [];
    if (name !== admin.name) { admin.name = name; changes.push('name'); }
    if (usernameChanged) { admin.username = username; changes.push('username'); }
    if (emailChanged) { admin.email = email; changes.push('email'); }
    if (phone !== (admin.phone || '')) { admin.phone = phone; changes.push('phone'); }

    if (req.file && req.file.buffer) {
      try {
        admin.profilePhoto = await processAdminProfilePhoto(req.file.buffer);
        changes.push('profile photo updated');
      } catch (photoErr) {
        return res.status(400).json({
          success: false,
          message: photoErr.message,
          fieldErrors: { profilePhoto: photoErr.message },
        });
      }
    } else if (removePhoto && admin.profilePhoto) {
      admin.profilePhoto = '';
      changes.push('profile photo removed');
    }

    await admin.save();

    await logActivity({
      admin,
      req,
      action: 'admin_profile_updated',
      entityType: 'admin',
      entityId: admin._id,
      entityLabel: `${admin.name} (@${admin.username || admin.email})`,
      details: `Updated own profile (${changes.length ? changes.join(', ') : 'no fields changed'})`,
    });

    res.json({
      success: true,
      message: 'Profile updated successfully.',
      admin: admin.toJSON(),
    });
  } catch (err) {
    console.error('Update admin profile error:', err);
    res.status(500).json({ success: false, message: err.message || 'Failed to update profile.' });
  }
};

const changeAdminPassword = async (req, res) => {
  try {
    const currentPassword = String(req.body?.currentPassword || '');
    const newPassword = String(req.body?.newPassword || '');
    const confirmPassword = String(req.body?.confirmPassword || '');

    const fieldErrors = {};
    if (!currentPassword) fieldErrors.pwdCurrent = 'Current password is required.';
    if (newPassword.length < 8) fieldErrors.pwdNew = 'New password must be at least 8 characters.';
    if (newPassword !== confirmPassword) fieldErrors.pwdConfirm = 'Passwords do not match.';

    if (Object.keys(fieldErrors).length > 0) {
      return res.status(400).json({ success: false, message: 'Please fix password errors.', fieldErrors });
    }

    const admin = await Admin.findById(req.admin._id);
    if (!admin) {
      return res.status(404).json({ success: false, message: 'Admin account not found.' });
    }

    const isMatch = await admin.comparePassword(currentPassword);
    if (!isMatch) {
      return res.status(401).json({
        success: false,
        message: 'Current password is incorrect.',
        fieldErrors: { pwdCurrent: 'Current password is incorrect.' },
      });
    }

    // Hash via pre-save bcrypt hook and bump tokenVersion so all other sessions are logged out
    admin.password = newPassword;
    admin.passwordChangedAt = new Date();
    admin.tokenVersion = (admin.tokenVersion || 0) + 1;
    await admin.save();

    // Refresh cookie for current session so current admin stays logged in while others are evicted
    const newToken = jwt.sign(
      { id: admin._id, role: admin.role, tv: admin.tokenVersion },
      process.env.JWT_SECRET,
      { expiresIn: '8h' }
    );
    res.cookie('adminToken', newToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 8 * 60 * 60 * 1000,
    });

    await logActivity({
      admin,
      req,
      action: 'admin_password_changed',
      entityType: 'admin',
      entityId: admin._id,
      entityLabel: `${admin.name} (${admin.email})`,
      details: `${admin.name} changed account password (other active sessions signed out)`,
    });

    res.json({
      success: true,
      message: 'Password updated! All other active sessions have been signed out.',
    });
  } catch (err) {
    console.error('Change admin password error:', err);
    res.status(500).json({ success: false, message: 'Failed to update password.' });
  }
};

const createAdminUser = async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    const username = String(req.body?.username || '').trim().toLowerCase();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const phone = String(req.body?.phone || '').trim();
    const role = ['superadmin', 'staff'].includes(req.body?.role) ? req.body.role : 'staff';
    const password = String(req.body?.password || '');

    if (name.length < 2) return res.status(400).json({ success: false, message: 'Name must be at least 2 characters.' });
    if (!/^[a-z0-9_]{4,20}$/.test(username)) {
      return res.status(400).json({ success: false, message: 'Username must be 4–20 lowercase letters, numbers, or underscore.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, message: 'Valid email is required.' });
    }
    if (password.length < 8) {
      return res.status(400).json({ success: false, message: 'Password must be at least 8 characters.' });
    }

    const dup = await Admin.findOne({ $or: [{ email }, { username }] });
    if (dup) {
      return res.status(400).json({
        success: false,
        message: dup.email === email ? 'Email is already registered.' : 'Username is already taken.',
      });
    }

    const created = await Admin.create({
      name,
      username,
      email,
      phone,
      role,
      password,
      isActive: true,
    });

    await logActivity({
      req,
      action: 'admin_user_created',
      entityType: 'admin',
      entityId: created._id,
      entityLabel: `${created.name} (@${created.username})`,
      details: `Created new ${role} account for ${created.email}`,
    });

    res.status(201).json({
      success: true,
      message: `Admin account "${created.name}" created successfully.`,
      admin: created.toJSON(),
    });
  } catch (err) {
    console.error('Create admin user error:', err);
    res.status(500).json({ success: false, message: err.message || 'Failed to create admin user.' });
  }
};

const toggleAdminActive = async (req, res) => {
  try {
    if (String(req.params.id) === String(req.admin._id)) {
      return res.status(400).json({ success: false, message: 'You cannot deactivate your own account.' });
    }
    const target = await Admin.findById(req.params.id);
    if (!target) {
      return res.status(404).json({ success: false, message: 'Admin user not found.' });
    }
    target.isActive = !(target.isActive !== false);
    if (!target.isActive) {
      target.tokenVersion = (target.tokenVersion || 0) + 1;
    }
    await target.save();

    await logActivity({
      req,
      action: target.isActive ? 'admin_user_activated' : 'admin_user_deactivated',
      entityType: 'admin',
      entityId: target._id,
      entityLabel: `${target.name} (${target.email})`,
      details: `${target.isActive ? 'Activated' : 'Deactivated'} admin account`,
    });

    res.json({
      success: true,
      isActive: target.isActive,
      message: `Admin "${target.name}" has been ${target.isActive ? 'activated' : 'deactivated'}.`,
    });
  } catch (err) {
    console.error('Toggle admin active error:', err);
    res.status(500).json({ success: false, message: 'Failed to update admin status.' });
  }
};

const updateEmailToggles = async (req, res) => {
  try {
    const settings = await LibrarySettings.getSettings();
    settings.emailToggles = {
      welcomeEmail: Boolean(req.body.welcomeEmail),
      paymentReceiptEmail: Boolean(req.body.paymentReceiptEmail),
      expiryReminderEmail: Boolean(req.body.expiryReminderEmail),
    };
    settings.updatedBy = req.admin._id;
    await settings.save();

    await logActivity({
      req,
      action: 'settings_updated',
      entityType: 'settings',
      entityId: settings._id,
      entityLabel: 'Email Notification Toggles',
      details: `Welcome: ${settings.emailToggles.welcomeEmail}, Receipt: ${settings.emailToggles.paymentReceiptEmail}, Expiry Reminder: ${settings.emailToggles.expiryReminderEmail}`,
    });

    res.json({ success: true, message: 'Email notification preferences updated.', emailToggles: settings.emailToggles });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to update email preferences: ' + err.message });
  }
};

module.exports = {
  getLogin,
  postLogin,
  postLogout,
  getDashboard,
  getStudents,
  getPayments,
  getStudentDetail,
  printStudentForm,
  assignStudentId,
  markCashPaymentReceived,
  approveStudent,
  rejectStudent,
  activateStudent,
  deactivateStudent,
  deleteStudent,
  restoreStudent,
  resetStudentPassword,
  resendEmail,
  updateStudent,
  getStudentJson,
  verifySmtp,
  sendTestEmailAdmin,
  previewExpiryRemindersAdmin,
  triggerExpiryReminders,
  retryEmail,
  getSeats,
  updateSeatStatus,
  getBookings,
  cancelBooking,
  getSeatsApi,
  getPlansPage,
  getReportsPage,
  getActivityLogPage,
  getSettingsPage,
  updateEmailToggles,
  updateAdminProfile,
  changeAdminPassword,
  createAdminUser,
  toggleAdminActive,
};
