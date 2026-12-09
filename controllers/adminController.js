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
const {
  naturalSeatSort,
  normalizeSeatsAndSync,
  getWaitingStudentsData,
  getConsistentDashboardStats,
  assignSeatToStudentCore,
  suggestSeatsPreview,
  canShareSeat,
} = require('../services/seatService');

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
    const stats = await getConsistentDashboardStats();

    const [
      pendingDuePayments,
      recentStudents,
      recentBookings,
    ] = await Promise.all([
      Payment.find({
        status: { $in: ['pending', 'due'] },
        isVoided: { $ne: true },
        student: { $in: stats.existingStudentIds },
      })
        .populate('student', 'fullName email mobile studentId createdAt joiningDate paymentMethod paymentStatus approvalStatus accountStatus balanceDue')
        .sort({ createdAt: -1 })
        .limit(10)
        .lean(),
      Student.find({ isDeleted: { $ne: true } })
        .sort({ createdAt: -1 })
        .limit(10)
        .select('fullName email mobile studentId createdAt joiningDate paymentMethod paymentStatus approvalStatus accountStatus'),
      Booking.find({ student: { $in: stats.existingStudentIds } })
        .sort({ createdAt: -1 })
        .limit(8)
        .populate('seat student'),
    ]);

    const pendingCashStudents = pendingDuePayments
      .filter((p) => p.student)
      .map((p) => ({
        _id: p.student._id,
        paymentRecordId: p._id,
        fullName: p.student.fullName,
        email: p.student.email,
        mobile: p.student.mobile,
        studentId: p.student.studentId,
        createdAt: p.createdAt || p.student.createdAt,
        amount: p.amount || p.student.balanceDue || 0,
        paymentStatus: p.status,
      }));

    res.render('admin/dashboard', {
      title: 'Dashboard',
      admin: req.admin,
      stats,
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
    if (payment) {
      if (payment === 'pending') query.paymentStatus = { $in: ['pending', 'due'] };
      else query.paymentStatus = payment;
    }
    if (approval) query.approvalStatus = approval;

    let sortObj = { createdAt: -1 };
    if (sortBy === 'createdAt') sortObj = { createdAt: 1 };
    else if (sortBy === 'fullName') sortObj = { fullName: 1 };
    else if (sortBy === '-fullName') sortObj = { fullName: -1 };
    else if (sortBy === '-joiningDate') sortObj = { joiningDate: -1 };
    else if (sortBy === 'joiningDate') sortObj = { joiningDate: 1 };

    const [students, total, plans, rawSeats, activeBookings] = await Promise.all([
      Student.find(query)
        .sort(sortObj)
        .skip(skip)
        .limit(limit)
        .select('-password -resetOtpHash')
        .lean(),
      Student.countDocuments(query),
      Plan.find({ isArchived: { $ne: true }, isActive: true }).sort({ durationDays: 1, price: 1 }).lean(),
      Seat.find().lean(),
      Booking.find({ status: 'active' }).select('student seat seatNumber').lean(),
    ]);

    const seats = rawSeats.sort(naturalSeatSort);
    const availableSeatsList = seats.filter((s) => s.status === 'available');
    const seatByStudent = {};
    const seatIdByStudent = {};
    activeBookings.forEach((b) => {
      if (b.student && b.seatNumber) {
        seatByStudent[String(b.student)] = b.seatNumber;
        if (b.seat) seatIdByStudent[String(b.student)] = String(b.seat);
      }
    });

    const totalPages = Math.ceil(total / limit);

    res.render('admin/students', {
      title: 'Students',
      admin: req.admin,
      isSuperAdmin: req.admin?.role === 'superadmin',
      students,
      seatByStudent,
      seatIdByStudent,
      availableSeatsList,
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

    const [payments, bookings, emailLogs, plans, rawSeats] = await Promise.all([
      Payment.find({ student: student._id, isVoided: { $ne: true } }).populate('cashVerifiedBy', 'name email').sort({ createdAt: -1 }),
      Booking.find({ student: student._id }).populate('seat').sort({ createdAt: -1 }),
      EmailLog.find({ $or: emailQuery }).sort({ createdAt: -1 }).lean(),
      Plan.find({ isArchived: { $ne: true }, isActive: true }).sort({ durationDays: 1, price: 1 }).lean(),
      Seat.find().lean(),
    ]);

    const seats = rawSeats.sort(naturalSeatSort);
    const availableSeatsList = seats.filter((s) => s.status === 'available');
    const payment = payments[0] || null;
    const activeBooking = bookings.find((b) => b.status === 'active') || null;
    const isUnreserved = /unreserved/i.test(`${activeBooking?.slot || student.membershipSlot || ''} ${activeBooking?.plan || student.subscriptionPlan || ''}`);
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
      isUnreserved,
      emailLogs,
      plans,
      seats,
      availableSeatsList,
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

    if (student.paymentMethod !== 'cash' && student.paymentStatus !== 'due') {
      return res.status(400).json({ success: false, message: 'This student is not registered for cash payment' });
    }

    const pendingPayDoc = await Payment.findOne({
      student: student._id,
      status: { $in: ['pending', 'due'] },
      isVoided: { $ne: true },
    }).sort({ createdAt: -1 });

    if (student.paymentStatus === 'paid' && student.accountStatus === 'active' && !pendingPayDoc) {
      return res.status(400).json({ success: false, message: 'Cash payment has already been verified for this student' });
    }

    // Ensure student has a student ID
    if (!student.studentId) {
      student.studentId = await generateStudentId();
    }

    const verifiedAmount = pendingPayDoc && Number(pendingPayDoc.amount) > 0 ? Number(pendingPayDoc.amount) : 150;

    student.paymentMethod = student.paymentMethod || 'cash';
    student.paymentStatus = 'paid';
    student.approvalStatus = 'approved';
    student.accountStatus = 'active';
    student.balanceDue = 0;
    student.amountPaid = Math.max(Number(student.amountPaid || 0), verifiedAmount);
    await student.save({ validateModifiedOnly: true });

    // Find or create Payment record
    let payment = pendingPayDoc || await Payment.findOne({ student: student._id, isVoided: { $ne: true } });
    if (!payment) {
      payment = new Payment({
        student: student._id,
        amount: verifiedAmount,
        currency: 'INR',
        paymentMethod: 'cash',
      });
    }

    payment.paymentMethod = 'cash';
    payment.status = 'paid';
    payment.amount = verifiedAmount;
    payment.paymentDate = new Date();
    payment.cashPaymentDate = new Date();
    payment.cashVerifiedBy = req.admin._id;
    payment.cashVerificationNote = req.body?.note || `₹${verifiedAmount} cash payment received and verified at library counter`;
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
  await Booking.updateMany(
    { student: studentId, status: 'active' },
    { status: 'cancelled', notes: cancelNote }
  );
  await normalizeSeatsAndSync();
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

    const dashStats = await getConsistentDashboardStats();

    const query = {
      isVoided: { $ne: true },
      student: { $in: dashStats.existingStudentIds },
    };
    if (method) query.paymentMethod = method;
    if (status) {
      if (status === 'pending') query.status = { $in: ['pending', 'due'] };
      else query.status = status;
    }

    const [payments, total] = await Promise.all([
      Payment.find(query)
        .populate('student', 'fullName email mobile studentId')
        .populate('cashVerifiedBy', 'name email')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
      Payment.countDocuments(query),
    ]);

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
        totalRevenue: dashStats.totalRevenue,
        onlineRevenue: dashStats.onlineRevenue,
        cashRevenue: dashStats.cashRevenue,
        pendingCashPayments: dashStats.pendingDuesCount,
        pendingDuesAmount: dashStats.pendingDuesAmount,
        totalPaidCount: dashStats.totalPaidCount,
        onlineCount: dashStats.onlinePayments,
        cashCount: dashStats.cashPayments,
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
        if (currentActiveBooking && currentActiveBooking.seat) {
          currentActiveBooking.seat = null;
          currentActiveBooking.seatNumber = '';
          currentActiveBooking.notes = 'Seat unassigned during student edit';
          await currentActiveBooking.save();
          await normalizeSeatsAndSync();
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
          const assignRes = await assignSeatToStudentCore({
            seatId: targetSeat._id,
            studentId: updatedStudent._id,
            planId: matchedPlan?._id || body.planId || undefined,
            planName: updatedStudent.subscriptionPlan || undefined,
            startDate: body.joiningDate || body.planStartDate || undefined,
            endDate: updatedStudent.planEndDate || undefined,
            notes: 'Assigned via Student Edit',
            req,
          });
          if (!assignRes.ok) {
            return res.status(assignRes.status || 409).json({
              success: false,
              message: assignRes.message || `Seat ${targetSeat.seatNumber} could not be assigned.`,
            });
          }
          changedLabels.push(`seat ${assignRes.seatNumber || targetSeat.seatNumber}`);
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

// ─── Seat Management (Shared Live State Helper) ─────────────────────────────
const buildSeatsLivePayload = async () => {
  await normalizeSeatsAndSync();

  const [rawSeats, activeSeatBookings, waitingData, plans, settings, dashStats] = await Promise.all([
    Seat.find()
      .populate({
        path: 'currentBooking',
        select: 'bookingId studentName studentMobile studentEmail bookingDate startDate endDate slot shiftStart shiftEnd plan paymentStatus status',
      })
      .populate('currentStudent', 'fullName studentId mobile email subscriptionPlan membershipSlot paymentStatus accountStatus')
      .lean(),
    Booking.find({ status: 'active', seat: { $ne: null } })
      .populate('student', 'fullName studentId mobile email subscriptionPlan membershipSlot paymentStatus balanceDue accountStatus isDeleted')
      .lean(),
    getWaitingStudentsData(),
    Plan.find({ isArchived: { $ne: true }, isActive: true }).sort({ durationDays: 1, price: 1 }).lean(),
    LibrarySettings.getSettings(),
    getConsistentDashboardStats(),
  ]);

  const bookingsBySeat = {};
  for (const b of activeSeatBookings) {
    if (!b.seat) continue;
    const key = String(b.seat);
    if (!bookingsBySeat[key]) bookingsBySeat[key] = [];
    bookingsBySeat[key].push({
      _id: b._id,
      bookingId: b.bookingId,
      studentObjId: b.student?._id || b.student,
      studentName: b.student?.fullName || b.studentName,
      studentId: b.student?.studentId || '',
      studentMobile: b.student?.mobile || b.studentMobile,
      plan: b.plan || b.student?.subscriptionPlan || '1 Month Plan',
      slot: b.slot || b.student?.membershipSlot || 'Full Day Reserved',
      shiftStart: b.shiftStart || '',
      shiftEnd: b.shiftEnd || '',
      startDate: b.startDate || b.bookingDate,
      endDate: b.endDate,
      paymentStatus: b.student?.paymentStatus || b.paymentStatus || 'paid',
    });
  }

  const seats = rawSeats.sort(naturalSeatSort).map((s) => {
    const occList = bookingsBySeat[String(s._id)] || [];
    return { ...s, occupants: occList };
  });

  const existingNums = seats
    .map((s) => parseInt(s.seatNumber, 10))
    .filter((n) => !Number.isNaN(n) && n > 0);
  let nextSeat = 1;
  const numSet = new Set(existingNums);
  while (numSet.has(nextSeat)) nextSeat += 1;

  const baseBlocks = [
    'Block 1 (Front Hall)',
    'Block 2 (Mid Hall)',
    'Block 3 (Opposite Door)',
    'Block 4 (Back Hall)',
    'Left Wall',
    'Extra Seats',
  ];
  const dynamicBlocks = [...new Set([...baseBlocks, ...seats.map((s) => s.section).filter(Boolean)])];

  const availableSeatsList = seats.filter((s) => s.status === 'available');
  const waitingStudents = waitingData.allWaiting;

  return {
    seats,
    availableSeatsList,
    studentsWithoutSeat: waitingData.waitingNeedsSeat,
    allWaitingStudents: waitingStudents,
    unreservedCount: waitingData.unreservedCount,
    plans,
    shiftSlots: settings?.shiftSlots || {},
    distinctBlocks: dynamicBlocks,
    nextSuggestedSeatNumber: String(nextSeat),
    stats: {
      totalSeats: dashStats.totalSeats,
      availableSeats: dashStats.availableSeats,
      occupiedSeats: dashStats.occupiedSeats,
      maintenanceSeats: dashStats.maintenanceSeats,
      seatWaitingCount: dashStats.seatWaitingCount,
      unreservedActiveCount: dashStats.unreservedActiveCount,
      activeBookings: dashStats.activeBookings,
      totalStudents: dashStats.totalStudents,
      activeStudents: dashStats.activeStudents,
    },
  };
};

const getSeats = async (req, res) => {
  try {
    const payload = await buildSeatsLivePayload();
    res.render('admin/seats', {
      title: 'Seats',
      admin: req.admin,
      isSuperAdmin: req.admin?.role === 'superadmin',
      ...payload,
      highlightSeat: String(req.query.seat || '').trim().toUpperCase(),
      initialStatusFilter: String(req.query.status || '').trim().toLowerCase(),
      libraryName: process.env.LIBRARY_NAME || 'SR Library',
    });
  } catch (err) {
    console.error('Get seats error:', err);
    res.status(500).render('error', { title: 'Error', message: 'Failed to load seats management' });
  }
};

// ─── Update Seat Status, Assign, Change Seat, Lock/Unlock, Extend, Edit, Delete
const updateSeatStatus = async (req, res) => {
  try {
    const body = req.body || {};
    const action = body.action || (body.reassignStudentId ? 'assign' : '');
    const seat = await Seat.findById(req.params.id);
    if (!seat) return res.status(404).json({ success: false, message: 'Seat not found' });

    // 1. ASSIGN STUDENT (Preserves existing active booking; no payment created if none exists)
    if (action === 'assign') {
      const targetStudentId = body.studentId || body.reassignStudentId;
      if (!targetStudentId) {
        return res.status(400).json({ success: false, message: 'Please select a student to assign.' });
      }
      const outcome = await assignSeatToStudentCore({
        seatId: seat._id,
        studentId: targetStudentId,
        planId: body.planId,
        planName: body.planName,
        startDate: body.startDate,
        endDate: body.endDate,
        paymentStatus: body.paymentStatus,
        shiftStart: body.shiftStart,
        shiftEnd: body.shiftEnd,
        notes: body.notes,
        req,
      });
      if (!outcome.ok) {
        return res.status(outcome.status || 400).json({ success: false, message: outcome.message });
      }
      const liveState = await buildSeatsLivePayload();
      return res.json({
        success: true,
        message: outcome.message,
        seatNumber: outcome.seatNumber,
        status: 'occupied',
        liveState,
      });
    }

    // 2. CHANGE SEAT (Move specific or current active booking to another eligible seat)
    if (action === 'change_seat') {
      const targetSeatId = body.targetSeatId;
      if (!targetSeatId) {
        return res.status(400).json({ success: false, message: 'Select a target seat.' });
      }
      if (String(targetSeatId) === String(seat._id)) {
        return res.status(400).json({ success: false, message: 'Student is already on this seat.' });
      }

      const bookingToMove = body.bookingId
        ? await Booking.findOne({ _id: body.bookingId, seat: seat._id, status: 'active' })
        : await Booking.findOne({ seat: seat._id, status: 'active' });
      if (!bookingToMove) {
        return res.status(404).json({ success: false, message: 'Active booking on this seat not found.' });
      }

      const [targetSeat, settings, bookingsOnTarget] = await Promise.all([
        Seat.findById(targetSeatId),
        LibrarySettings.getSettings(),
        Booking.find({ seat: targetSeatId, status: 'active' }).lean(),
      ]);
      if (!targetSeat || ['locked', 'maintenance', 'disabled'].includes(targetSeat.status)) {
        return res.status(409).json({ success: false, message: 'Target seat is unavailable or locked.' });
      }
      const shareCheck = canShareSeat(bookingsOnTarget, bookingToMove.slot, settings?.shiftSlots || {}, bookingToMove.shiftStart, bookingToMove.shiftEnd);
      if (!shareCheck.allowed) {
        return res.status(409).json({ success: false, message: shareCheck.reason || 'Selected target seat is already occupied.' });
      }

      const oldSeatNum = seat.seatNumber;
      bookingToMove.seat = targetSeat._id;
      bookingToMove.seatNumber = targetSeat.seatNumber;
      await bookingToMove.save();

      await normalizeSeatsAndSync();

      await logActivity({
        req,
        action: 'booking_seat_changed',
        entityType: 'seat',
        entityId: targetSeat._id,
        entityLabel: `Seat ${oldSeatNum} → Seat ${targetSeat.seatNumber}`,
        details: `Moved ${bookingToMove.studentName} from Seat ${oldSeatNum} to Seat ${targetSeat.seatNumber}`,
      });

      const liveState = await buildSeatsLivePayload();
      return res.json({
        success: true,
        message: `Moved ${bookingToMove.studentName} from Seat ${oldSeatNum} to Seat ${targetSeat.seatNumber}.`,
        liveState,
      });
    }

    // 3. EXTEND / RENEW CURRENT OCCUPANCY
    if (action === 'extend') {
      const targetBkId = body.bookingId || seat.currentBooking;
      const booking = targetBkId
        ? await Booking.findById(targetBkId)
        : await Booking.findOne({ seat: seat._id, status: 'active' });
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

      const liveState = await buildSeatsLivePayload();
      return res.json({
        success: true,
        message: `Seat ${seat.seatNumber} booking extended by ${extraDays} days.`,
        liveState,
      });
    }

    // 4. FREE / UNLOCK / ENABLE SEAT
    if (action === 'free' || body.status === 'available' || action === 'unlock' || action === 'enable') {
      const wasLocked = ['locked', 'maintenance', 'disabled'].includes(seat.status);
      if (action === 'free') {
        if (body.bookingId) {
          await Booking.findOneAndUpdate({ _id: body.bookingId, seat: seat._id, status: 'active' }, { status: 'completed' });
        } else {
          await Booking.updateMany({ seat: seat._id, status: 'active' }, { status: 'completed' });
        }
      }
      const remainingOnSeat = await Booking.find({ seat: seat._id, status: 'active' }).lean();
      if (remainingOnSeat.length > 0) {
        seat.status = 'occupied';
        seat.currentBooking = remainingOnSeat[0]._id;
        seat.currentStudent = remainingOnSeat[0].student;
      } else {
        seat.status = 'available';
        seat.currentBooking = null;
        seat.currentStudent = null;
      }
      seat.lockReason = '';
      await seat.save();

      await logActivity({
        req,
        action: 'seat_updated',
        entityType: 'seat',
        entityId: seat._id,
        entityLabel: `Seat ${seat.seatNumber}`,
        details: wasLocked
          ? `Enabled/Unlocked Seat ${seat.seatNumber}`
          : `Freed occupant from Seat ${seat.seatNumber}`,
      });

      const liveState = await buildSeatsLivePayload();
      return res.json({
        success: true,
        message: wasLocked
          ? `Seat ${seat.seatNumber} is now Available.`
          : `Seat ${seat.seatNumber} updated (${seat.status}).`,
        seatNumber: seat.seatNumber,
        status: seat.status,
        liveState,
      });
    }

    // 5. LOCK / DISABLE SEAT
    if (action === 'lock' || action === 'disable' || body.status === 'locked' || body.status === 'maintenance' || body.status === 'disabled') {
      const activeCount = await Booking.countDocuments({ seat: seat._id, status: 'active' });
      if (activeCount > 0) {
        return res.status(409).json({
          success: false,
          message: `Seat ${seat.seatNumber} currently has ${activeCount} active occupant(s). Free the seat first.`,
        });
      }
      const nextStatus = (action === 'disable' || body.status === 'disabled')
        ? 'disabled'
        : (body.status === 'maintenance' ? 'maintenance' : 'locked');
      seat.status = nextStatus;
      seat.lockReason = String(body.lockReason || body.notes || '').trim() || (nextStatus === 'disabled' ? 'Disabled by admin' : 'Locked by admin');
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

      const liveState = await buildSeatsLivePayload();
      return res.json({
        success: true,
        message: `Seat ${seat.seatNumber} marked ${nextStatus} (${seat.lockReason}).`,
        seatNumber: seat.seatNumber,
        status: seat.status,
        liveState,
      });
    }

    // 6. EDIT SEAT METADATA (Rename, Move Block, Label)
    if (action === 'edit') {
      const newNum = String(body.seatNumber || seat.seatNumber).trim().toUpperCase();
      const newSection = String(body.section || seat.section).trim() || 'Extra Seats';
      const newLabel = body.label !== undefined ? String(body.label).trim() : (seat.label || '');
      if (!newNum) {
        return res.status(400).json({ success: false, message: 'Seat number is required.' });
      }
      if (newNum !== seat.seatNumber) {
        const dup = await Seat.findOne({ seatNumber: newNum, _id: { $ne: seat._id } });
        if (dup) {
          return res.status(409).json({ success: false, message: `Seat ${newNum} already exists.` });
        }
        await Booking.updateMany({ seat: seat._id }, { $set: { seatNumber: newNum } });
      }
      const oldNum = seat.seatNumber;
      seat.seatNumber = newNum;
      seat.section = newSection;
      seat.label = newLabel;
      await seat.save();

      await logActivity({
        req,
        action: 'seat_updated',
        entityType: 'seat',
        entityId: seat._id,
        entityLabel: `Seat ${oldNum} → ${newNum}`,
        details: `Updated seat metadata (Number: ${newNum}, Block: ${newSection}${newLabel ? ', Label: ' + newLabel : ''})`,
      });

      const liveState = await buildSeatsLivePayload();
      return res.json({
        success: true,
        message: `Seat ${newNum} updated (${newSection}).`,
        liveState,
      });
    }

    // 7. DELETE SEAT (Allowed ONLY when seat has NO active booking and NO booking history)
    if (action === 'delete') {
      const historyCount = await Booking.countDocuments({ seat: seat._id });
      if (historyCount > 0 || seat.status === 'occupied') {
        return res.status(400).json({
          success: false,
          message: `Seat ${seat.seatNumber} has booking history (${historyCount} record(s)) and cannot be deleted. Disable it instead.`,
        });
      }
      const deletedNum = seat.seatNumber;
      await Seat.findByIdAndDelete(seat._id);

      await logActivity({
        req,
        action: 'seat_deleted',
        entityType: 'seat',
        entityId: seat._id,
        entityLabel: `Seat ${deletedNum}`,
        details: `Deleted empty Seat ${deletedNum} (zero booking history)`,
      });

      const liveState = await buildSeatsLivePayload();
      return res.json({
        success: true,
        message: `Seat ${deletedNum} permanently deleted.`,
        liveState,
      });
    }

    return res.status(400).json({ success: false, message: 'Invalid seat action.' });
  } catch (err) {
    console.error('Update seat status error:', err);
    res.status(500).json({ success: false, message: 'Failed to update seat: ' + err.message });
  }
};

const addSeatAdmin = async (req, res) => {
  try {
    const seatNumber = String(req.body?.seatNumber || '').trim().toUpperCase();
    const section = String(req.body?.section || 'Extra Seats').trim() || 'Extra Seats';
    const label = String(req.body?.label || '').trim();
    const status = req.body?.status === 'locked' ? 'locked' : 'available';

    if (!seatNumber || seatNumber.length > 16) {
      return res.status(400).json({ success: false, message: 'Please provide a valid seat number (1-16 characters).' });
    }
    const existing = await Seat.findOne({ seatNumber });
    if (existing) {
      return res.status(409).json({ success: false, message: `Seat ${seatNumber} already exists.` });
    }

    const created = await Seat.create({
      seatNumber,
      section,
      label,
      status,
      lockReason: status === 'locked' ? 'Locked on creation' : '',
    });

    await logActivity({
      req,
      action: 'seat_created',
      entityType: 'seat',
      entityId: created._id,
      entityLabel: `Seat ${seatNumber}`,
      details: `Added Seat ${seatNumber} in ${section}${label ? ' (' + label + ')' : ''}`,
    });

    const liveState = await buildSeatsLivePayload();
    res.status(201).json({
      success: true,
      message: `Seat ${seatNumber} added to ${section}.`,
      seat: created,
      liveState,
    });
  } catch (err) {
    console.error('Add seat error:', err);
    res.status(500).json({ success: false, message: err.message || 'Failed to add seat' });
  }
};

const bulkAddSeatsAdmin = async (req, res) => {
  try {
    const fromNum = parseInt(req.body?.fromNumber, 10);
    const toNum = parseInt(req.body?.toNumber, 10);
    const section = String(req.body?.section || 'Extra Seats').trim() || 'Extra Seats';
    const labelPrefix = String(req.body?.label || '').trim();

    if (Number.isNaN(fromNum) || Number.isNaN(toNum) || fromNum < 1 || toNum < fromNum) {
      return res.status(400).json({ success: false, message: 'Enter a valid ascending seat range (From <= To, >= 1).' });
    }
    if (toNum - fromNum + 1 > 100) {
      return res.status(400).json({ success: false, message: 'Cannot add more than 100 seats in one batch.' });
    }

    const candidates = [];
    for (let n = fromNum; n <= toNum; n += 1) {
      candidates.push(String(n));
    }
    const existingSet = new Set(
      (await Seat.find({ seatNumber: { $in: candidates } }, 'seatNumber').lean()).map((s) => s.seatNumber)
    );
    const toInsert = candidates
      .filter((num) => !existingSet.has(num))
      .map((num) => ({
        seatNumber: num,
        section,
        label: labelPrefix,
        status: 'available',
      }));

    if (toInsert.length === 0) {
      return res.status(409).json({ success: false, message: `All seats in range ${fromNum}–${toNum} already exist.` });
    }

    await Seat.insertMany(toInsert);
    await logActivity({
      req,
      action: 'seat_bulk_created',
      entityType: 'seat',
      entityId: `${fromNum}-${toNum}`,
      entityLabel: `Seats ${fromNum}–${toNum}`,
      details: `Added ${toInsert.length} seats in ${section} (skipped ${candidates.length - toInsert.length} existing)`,
    });

    const liveState = await buildSeatsLivePayload();
    res.status(201).json({
      success: true,
      message: `Added ${toInsert.length} new seat(s) to ${section}${existingSet.size > 0 ? ` (${existingSet.size} existing skipped)` : ''}.`,
      createdCount: toInsert.length,
      liveState,
    });
  } catch (err) {
    console.error('Bulk add seats error:', err);
    res.status(500).json({ success: false, message: err.message || 'Failed to add multiple seats' });
  }
};

const suggestSeatsAdmin = async (req, res) => {
  try {
    const preview = await suggestSeatsPreview();
    res.json({ success: true, ...preview });
  } catch (err) {
    console.error('Suggest seats preview error:', err);
    res.status(500).json({ success: false, message: 'Failed to generate seat suggestions.' });
  }
};

const bulkAssignSeatsAdmin = async (req, res) => {
  try {
    const items = Array.isArray(req.body?.assignments) ? req.body.assignments : [];
    if (items.length === 0) {
      return res.status(400).json({ success: false, message: 'No seat assignments selected.' });
    }

    let assignedCount = 0;
    const errors = [];
    for (const item of items) {
      if (!item?.studentId || !item?.seatId) continue;
      const r = await assignSeatToStudentCore({
        seatId: item.seatId,
        studentId: item.studentId,
        notes: 'Bulk auto-suggestion allotment',
        req,
      });
      if (r.ok) assignedCount += 1;
      else errors.push(r.message);
    }

    await logActivity({
      req,
      action: 'seat_bulk_assigned',
      entityType: 'seat',
      entityId: 'bulk',
      entityLabel: `Bulk Seat Allotment (${assignedCount})`,
      details: `Confirmed bulk allotment of ${assignedCount} student(s)${errors.length ? `; ${errors.length} skipped` : ''}`,
    });

    const liveState = await buildSeatsLivePayload();
    res.json({
      success: assignedCount > 0,
      assignedCount,
      errors,
      message: `Allotted ${assignedCount} seat(s)${errors.length ? `. ${errors.length} skipped (${errors[0]})` : '.'}`,
      liveState,
    });
  } catch (err) {
    console.error('Bulk assign seats error:', err);
    res.status(500).json({ success: false, message: 'Bulk seat assignment failed: ' + err.message });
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

    const dashStats = await getConsistentDashboardStats();
    const seatFilter = (req.query.seat || '').trim();

    const query = {
      student: { $in: dashStats.existingStudentIds },
    };
    if (status) query.status = status;
    if (seatFilter) query.seatNumber = seatFilter;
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

    const baseStudentFilter = { student: { $in: dashStats.existingStudentIds } };
    const [bookings, total, totalActive, totalCompleted, totalCancelled] = await Promise.all([
      Booking.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate('seat student'),
      Booking.countDocuments(query),
      Booking.countDocuments({ ...baseStudentFilter, status: 'active' }),
      Booking.countDocuments({ ...baseStudentFilter, status: 'completed' }),
      Booking.countDocuments({ ...baseStudentFilter, status: 'cancelled' }),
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
      seatFilter,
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

    if (booking.seat) {
      await normalizeSeatsAndSync();
    }

    const liveState = await buildSeatsLivePayload();
    res.json({
      success: true,
      message: `Booking ${booking.bookingId} cancelled and seat ${booking.seatNumber || 'assignment'} released.`,
      liveState,
    });
  } catch (err) {
    console.error('Cancel booking error:', err);
    res.status(500).json({ success: false, message: 'Failed to cancel booking' });
  }
};

// ─── Seats API (JSON for Admin — Full Live Sync) ─────────────────────────────
const getSeatsApi = async (req, res) => {
  try {
    const payload = await buildSeatsLivePayload();
    res.json({ success: true, ...payload });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

const getReportsPage = async (req, res) => {
  try {
    const stats = await getConsistentDashboardStats();
    res.render('admin/reports', {
      title: 'Reports',
      admin: req.admin,
      stats,
      libraryName: process.env.LIBRARY_NAME || 'SR Library',
    });
  } catch (err) {
    res.status(500).render('error', { title: 'Error', message: 'Failed to load reports' });
  }
};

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

const updateShiftSlotsAdmin = async (req, res) => {
  try {
    const body = req.body || {};
    const validateSlot = (label, start, end) => {
      const s = String(start || '').trim();
      const e = String(end || '').trim();
      if (!s && !e) return { start: '', end: '' };
      if (!/^\d{2}:\d{2}$/.test(s) || !/^\d{2}:\d{2}$/.test(e)) {
        throw new Error(`${label}: please provide both Start and End time in HH:MM format.`);
      }
      if (s >= e) {
        throw new Error(`${label}: End time must be later than Start time.`);
      }
      return { start: s, end: e };
    };

    const nextShiftSlots = {
      fourHour: validateSlot('4 Hour Slot', body.fourHourStart, body.fourHourEnd),
      sixHour: validateSlot('6 Hour Slot', body.sixHourStart, body.sixHourEnd),
      eightHour: validateSlot('8 Hour Slot', body.eightHourStart, body.eightHourEnd),
    };

    const settings = await LibrarySettings.getSettings();
    settings.shiftSlots = nextShiftSlots;
    settings.updatedBy = req.admin._id;
    await settings.save();

    await logActivity({
      req,
      action: 'settings_updated',
      entityType: 'settings',
      entityId: settings._id,
      entityLabel: 'Shift Slots Timings',
      details: `Updated Shift Slots: 4H=${nextShiftSlots.fourHour.start || 'unset'}-${nextShiftSlots.fourHour.end || ''}, 6H=${nextShiftSlots.sixHour.start || 'unset'}-${nextShiftSlots.sixHour.end || ''}, 8H=${nextShiftSlots.eightHour.start || 'unset'}-${nextShiftSlots.eightHour.end || ''}`,
    });

    res.json({
      success: true,
      shiftSlots: nextShiftSlots,
      message: 'Shift slot timings saved. Non-overlapping shift sharing rules are now updated.',
    });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message || 'Failed to update shift slots.' });
  }
};

const getInactivePendingAudit = async (req, res) => {
  try {
    const [inactivePendingStudents, inactiveOrOrphanPendingPayments] = await Promise.all([
      Student.find({
        isDeleted: { $ne: true },
        isImported: true,
        accountStatus: { $ne: 'active' },
        paymentStatus: 'pending',
      })
        .select('studentId fullName accountStatus paymentStatus balanceDue isImported')
        .sort({ studentId: 1 })
        .lean(),
      Payment.find({
        status: { $in: ['pending', 'due'] },
        isVoided: { $ne: true },
      })
        .populate('student', 'studentId fullName accountStatus isDeleted isImported')
        .lean(),
    ]);

    const extraPendingPayments = inactiveOrOrphanPendingPayments.filter(
      (p) => !p.student || p.student.isDeleted || p.student.accountStatus !== 'active'
    );

    res.json({
      success: true,
      inactivePendingStudentsCount: inactivePendingStudents.length,
      extraPendingPaymentsCount: extraPendingPayments.length,
      inactivePendingStudents,
      extraPendingPayments,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to audit inactive pending records.' });
  }
};

const voidInactivePendingAdmin = async (req, res) => {
  try {
    const reason = String(req.body?.reason || 'Voided auto-created pending status/record for inactive or orphan record').trim();
    const [stuRes, allPendingPays] = await Promise.all([
      Student.updateMany(
        {
          isDeleted: { $ne: true },
          isImported: true,
          accountStatus: { $ne: 'active' },
          paymentStatus: 'pending',
        },
        { $set: { paymentStatus: 'none' } }
      ),
      Payment.find({ status: { $in: ['pending', 'due'] }, isVoided: { $ne: true } })
        .populate('student', 'accountStatus isDeleted')
        .lean(),
    ]);

    const toVoidIds = allPendingPays
      .filter((p) => !p.student || p.student.isDeleted || p.student.accountStatus !== 'active')
      .map((p) => p._id);

    let voidedPaymentsCount = 0;
    if (toVoidIds.length > 0) {
      const pRes = await Payment.updateMany(
        { _id: { $in: toVoidIds } },
        {
          $set: {
            isVoided: true,
            voidedAt: new Date(),
            voidedBy: req.admin._id,
            voidReason: reason,
            notes: reason,
          },
        }
      );
      voidedPaymentsCount = pRes.modifiedCount || 0;
    }

    await logActivity({
      req,
      action: 'payments_voided_inactive',
      entityType: 'payment',
      entityId: 'batch-void',
      entityLabel: 'Voided Inactive Pending Records',
      details: `Cleared pending flag on ${stuRes.modifiedCount || 0} inactive imported student(s) and soft-voided ${voidedPaymentsCount} inactive/orphan pending payment(s).`,
    });

    res.json({
      success: true,
      clearedStudentsCount: stuRes.modifiedCount || 0,
      voidedPaymentsCount,
      message: `Voided ${voidedPaymentsCount} pending payment record(s) and cleared pending flag on ${stuRes.modifiedCount || 0} inactive student(s).`,
    });
  } catch (err) {
    console.error('Void inactive pending error:', err);
    res.status(500).json({ success: false, message: 'Failed to void inactive pending records.' });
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
  addSeatAdmin,
  bulkAddSeatsAdmin,
  suggestSeatsAdmin,
  bulkAssignSeatsAdmin,
  getBookings,
  cancelBooking,
  getSeatsApi,
  getPlansPage,
  getReportsPage,
  getActivityLogPage,
  getSettingsPage,
  updateEmailToggles,
  updateShiftSlotsAdmin,
  getInactivePendingAudit,
  voidInactivePendingAdmin,
  updateAdminProfile,
  changeAdminPassword,
  createAdminUser,
  toggleAdminActive,
};
