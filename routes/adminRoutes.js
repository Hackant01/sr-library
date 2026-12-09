const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const multer = require('multer');
const adminController = require('../controllers/adminController');
const importController = require('../controllers/importController');
const { adminAuth, requireSuperAdmin } = require('../middleware/adminAuth');

// Rate limiters
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: 'Too many login attempts. Please try again later.',
});

const passwordChangeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many password change attempts. Please try again in 15 minutes.' },
});

// Memory-only uploads (Render disk is ephemeral — never write to local disk)
const photoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 },
});

const csvUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
});

const handleMulterUpload = (mw) => (req, res, next) => {
  mw(req, res, (err) => {
    if (err) {
      const msg = err.code === 'LIMIT_FILE_SIZE'
        ? 'Uploaded file exceeds the allowed size limit.'
        : (err.message || 'File upload failed.');
      return res.status(400).json({ success: false, message: msg });
    }
    next();
  });
};

// Public routes
router.get('/login', adminController.getLogin);
router.post('/login', loginLimiter, adminController.postLogin);
router.post('/logout', adminController.postLogout);

// Protected routes
router.get('/dashboard', adminAuth, adminController.getDashboard);
router.get('/students', adminAuth, adminController.getStudents);

// CSV Import (Super Admin Only — before /students/:id parameterized route!)
router.get('/students/import', adminAuth, requireSuperAdmin, importController.getImportCsvPage);
router.post(
  '/students/import/dry-run',
  adminAuth,
  requireSuperAdmin,
  handleMulterUpload(csvUpload.fields([{ name: 'file1', maxCount: 1 }, { name: 'file2', maxCount: 1 }])),
  importController.dryRunImportCsv
);
router.get('/students/import/dry-run/:token/csv', adminAuth, requireSuperAdmin, importController.downloadDryRunCsv);
router.post('/students/import/confirm', adminAuth, requireSuperAdmin, importController.confirmImportCsv);

router.get('/seats', adminAuth, adminController.getSeats);
router.post('/seats/add', adminAuth, adminController.addSeatAdmin);
router.post('/seats/bulk-add', adminAuth, adminController.bulkAddSeatsAdmin);
router.get('/seats/suggest', adminAuth, adminController.suggestSeatsAdmin);
router.post('/seats/assign-bulk', adminAuth, adminController.bulkAssignSeatsAdmin);
router.post('/seats/:id/status', adminAuth, adminController.updateSeatStatus);
router.get('/bookings', adminAuth, adminController.getBookings);
router.post('/bookings/:id/cancel', adminAuth, adminController.cancelBooking);
router.get('/api/seats', adminAuth, adminController.getSeatsApi);
router.get('/payments', adminAuth, adminController.getPayments);
router.get('/payments/inactive-pending-audit', adminAuth, requireSuperAdmin, adminController.getInactivePendingAudit);
router.post('/payments/void-inactive-pending', adminAuth, requireSuperAdmin, adminController.voidInactivePendingAdmin);
router.get('/students/:id', adminAuth, adminController.getStudentDetail);
router.get('/api/students/:id', adminAuth, adminController.getStudentJson);
router.get('/students/:id/print', adminAuth, adminController.printStudentForm);
router.post('/students/:id/assign-id', adminAuth, adminController.assignStudentId);
router.post('/students/:id/approve', adminAuth, adminController.approveStudent);
router.post('/students/:id/mark-cash-paid', adminAuth, adminController.markCashPaymentReceived);
router.post('/students/:id/reject', adminAuth, adminController.rejectStudent);
router.post('/students/:id/activate', adminAuth, adminController.activateStudent);
router.post('/students/:id/deactivate', adminAuth, adminController.deactivateStudent);
router.post('/students/:id/delete', adminAuth, adminController.deleteStudent);
router.post('/students/:id/restore', adminAuth, adminController.restoreStudent);
router.post('/students/:id/reset-password', adminAuth, adminController.resetStudentPassword);
router.post('/students/:id/edit', adminAuth, adminController.updateStudent);
router.post('/students/:id/resend-email', adminAuth, adminController.resendEmail);

// Email notifications backend
router.get('/emails/verify', adminAuth, adminController.verifySmtp);
router.post('/emails/test', adminAuth, adminController.sendTestEmailAdmin);
router.get('/emails/expiry-reminders/preview', adminAuth, adminController.previewExpiryRemindersAdmin);
router.post('/emails/send-expiry-reminders', adminAuth, adminController.triggerExpiryReminders);
router.post('/emails/:id/retry', adminAuth, adminController.retryEmail);

// Plans, Reports, Activity Log, Settings & Admin Account
router.get('/plans', adminAuth, adminController.getPlansPage);
router.get('/reports', adminAuth, adminController.getReportsPage);
router.get('/activity-log', adminAuth, adminController.getActivityLogPage);
router.get('/settings', adminAuth, adminController.getSettingsPage);
router.post('/settings/email-toggles', adminAuth, adminController.updateEmailToggles);
router.post('/settings/shift-slots', adminAuth, adminController.updateShiftSlotsAdmin);
router.post(
  '/settings/profile',
  adminAuth,
  handleMulterUpload(photoUpload.single('profilePhoto')),
  adminController.updateAdminProfile
);
router.post('/settings/password', adminAuth, passwordChangeLimiter, adminController.changeAdminPassword);
router.post('/settings/admins', adminAuth, requireSuperAdmin, adminController.createAdminUser);
router.post('/settings/admins/:id/toggle-active', adminAuth, requireSuperAdmin, adminController.toggleAdminActive);
router.get('/profile', adminAuth, (req, res) => res.redirect('/admin/settings'));

module.exports = router;
