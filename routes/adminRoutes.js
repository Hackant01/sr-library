const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const adminController = require('../controllers/adminController');
const { adminAuth } = require('../middleware/adminAuth');

// Rate limiter for admin login
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10,
  message: 'Too many login attempts. Please try again later.',
});

// Public routes
router.get('/login', adminController.getLogin);
router.post('/login', loginLimiter, adminController.postLogin);
router.post('/logout', adminController.postLogout);

// Protected routes
router.get('/dashboard', adminAuth, adminController.getDashboard);
router.get('/students', adminAuth, adminController.getStudents);
router.get('/seats', adminAuth, adminController.getSeats);
router.post('/seats/:id/status', adminAuth, adminController.updateSeatStatus);
router.get('/bookings', adminAuth, adminController.getBookings);
router.post('/bookings/:id/cancel', adminAuth, adminController.cancelBooking);
router.get('/api/seats', adminAuth, adminController.getSeatsApi);
router.get('/payments', adminAuth, adminController.getPayments);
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
// Email backend actions (used by Settings Email Card & Student Email History tab)
router.get('/emails/verify', adminAuth, adminController.verifySmtp);
router.post('/emails/test', adminAuth, adminController.sendTestEmailAdmin);
router.post('/emails/send-expiry-reminders', adminAuth, adminController.triggerExpiryReminders);
router.post('/emails/:id/retry', adminAuth, adminController.retryEmail);

// Plans, Reports, Activity Log, Settings
router.get('/plans', adminAuth, adminController.getPlansPage);
router.get('/reports', adminAuth, adminController.getReportsPage);
router.get('/activity-log', adminAuth, adminController.getActivityLogPage);
router.get('/settings', adminAuth, adminController.getSettingsPage);
router.post('/settings/email-toggles', adminAuth, adminController.updateEmailToggles);
router.get('/profile', adminAuth, (req, res) => res.redirect('/admin/settings'));

module.exports = router;
