const jwt = require('jsonwebtoken');
const Admin = require('../models/Admin');
const Student = require('../models/Student');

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
    req.path.endsWith('/retry') ||
    req.path.endsWith('/emails/test') ||
    req.path.endsWith('/emails/verify') ||
    req.path.endsWith('/emails/send-expiry-reminders') ||
    req.path.includes('/settings/email-toggles') ||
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

    req.admin = admin;
    if (req.method === 'GET' && !isApiRequest) {
      try {
        res.locals.pendingCount = await Student.countDocuments({
          paymentMethod: 'cash',
          paymentStatus: 'pending',
          isDeleted: { $ne: true },
        });
      } catch (_) {
        res.locals.pendingCount = 0;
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
 * Middleware to protect student routes using session
 */
const studentAuth = (req, res, next) => {
  if (!req.session?.studentId) {
    return res.redirect('/student/login');
  }
  next();
};

module.exports = { adminAuth, requireSuperAdmin, studentAuth };
