const jwt = require('jsonwebtoken');
const Admin = require('../models/Admin');
const Student = require('../models/Student');
const Payment = require('../models/Payment');
const Seat = require('../models/Seat');

/**
 * Middleware to protect admin routes using JWT stored in cookie
 */
const adminAuth = async (req, res, next) => {
  const isApiRequest = req.xhr || 
    req.path.startsWith('/api/') ||
    req.path.endsWith('/approve') || 
    req.path.endsWith('/reject') || 
    req.path.endsWith('/delete') || 
    req.path.endsWith('/archive') ||
    req.path.endsWith('/restore') ||
    req.path.endsWith('/deactivate') || 
    req.path.endsWith('/activate') || 
    req.path.endsWith('/mark-cash-paid') || 
    req.path.endsWith('/assign-id') || 
    req.path.endsWith('/resend-email') ||
    req.path.endsWith('/reset-password') ||
    req.path.endsWith('/edit') ||
    req.path.endsWith('/status') ||
    req.path.endsWith('/cancel') ||
    req.path.endsWith('/retry') ||
    req.path.endsWith('/emails/test') ||
    req.path.endsWith('/emails/verify') ||
    req.path.endsWith('/emails/send-expiry-reminders') ||
    req.path.includes('/settings/email-toggles') ||
    req.path.includes('/settings/profile') ||
    req.path.includes('/settings/password') ||
    req.path.includes('/settings/admins') ||
    req.path.includes('/settings/shift-slots') ||
    req.path.includes('/students/import') ||
    req.path.includes('/seats/add') ||
    req.path.includes('/seats/bulk-add') ||
    req.path.includes('/seats/suggest') ||
    req.path.includes('/seats/assign-bulk') ||
    req.path.includes('/payments/inactive-pending-audit') ||
    req.path.includes('/payments/void-inactive-pending') ||
    Boolean(req.headers.accept && req.headers.accept.includes('application/json')) ||
    Boolean(req.headers['content-type'] && req.headers['content-type'].includes('application/json'));

  try {
    const token = req.cookies?.adminToken;

    if (!token) {
      if (isApiRequest) {
        return res.status(401).json({ success: false, message: 'Admin session expired. Please log in again.' });
      }
      return res.redirect('/admin/login');
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const admin = await Admin.findById(decoded.id).select('-password');

    if (!admin || admin.isActive === false) {
      res.clearCookie('adminToken');
      if (isApiRequest) {
        return res.status(401).json({ success: false, message: 'Admin account inactive or not found. Please log in again.' });
      }
      return res.redirect('/admin/login');
    }

    if (typeof decoded.tv === 'number' && decoded.tv !== (admin.tokenVersion || 0)) {
      res.clearCookie('adminToken');
      if (isApiRequest) {
        return res.status(401).json({ success: false, message: 'Session invalidated after password change. Please log in again.' });
      }
      return res.redirect('/admin/login');
    }

    req.admin = admin;
    res.locals.admin = admin;
    res.locals.isSuperAdmin = admin.role === 'superadmin';
    if (req.method === 'GET' && !isApiRequest) {
      try {
        const [existingIds, totalSeatsCount] = await Promise.all([
          Student.find({ isDeleted: { $ne: true } }).distinct('_id'),
          Seat.countDocuments(),
        ]);
        res.locals.pendingCount = await Payment.countDocuments({
          status: { $in: ['pending', 'due'] },
          isVoided: { $ne: true },
          student: { $in: existingIds },
        });
        res.locals.totalSeatsCount = totalSeatsCount;
      } catch (_) {
        res.locals.pendingCount = 0;
        res.locals.totalSeatsCount = 0;
      }
    }
    next();
  } catch (error) {
    res.clearCookie('adminToken');
    if (isApiRequest) {
      return res.status(401).json({ success: false, message: 'Session expired. Please log in again.' });
    }
    return res.redirect('/admin/login');
  }
};

const requireSuperAdmin = (req, res, next) => {
  if (req.admin && req.admin.role === 'superadmin') return next();
  return res.status(403).json({
    success: false,
    message: 'Super Admin permission required for this action.',
  });
};

/**
 * Middleware to protect student routes using session (and invalidate old sessions after password reset)
 */
const studentAuth = async (req, res, next) => {
  try {
    if (!req.session?.studentId) {
      return res.redirect('/student/login');
    }
    const student = await Student.findById(req.session.studentId).select('passwordChangedAt accountStatus isDeleted');
    if (!student || student.isDeleted || student.accountStatus !== 'active') {
      req.session.destroy(() => {});
      return res.redirect('/student/login');
    }
    if (student.passwordChangedAt && req.session.loginAt && student.passwordChangedAt.getTime() > req.session.loginAt) {
      req.session.destroy(() => {});
      return res.redirect('/student/login?reset=expired');
    }
    next();
  } catch (_) {
    return res.redirect('/student/login');
  }
};

module.exports = { adminAuth, requireSuperAdmin, studentAuth };
