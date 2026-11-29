const EmailLog = require('../models/EmailLog');
const LibrarySettings = require('../models/LibrarySettings');
const { getEmailConfig } = require('../config/env');
const {
  sendEmail,
  verifyProviderConnection,
  createSmtpTransporter,
} = require('./emailProvider');

const isEmailConfigured = () => getEmailConfig().isConfigured;

const getSenderAddress = () => {
  const cfg = getEmailConfig();
  return cfg.from || `"${cfg.fromName}" <${cfg.fromEmail || 'noreply@srlibrary.co.in'}>`;
};

const createTransporter = () => createSmtpTransporter(getEmailConfig());

const formatDate = (d) => {
  try {
    return new Date(d || Date.now()).toLocaleDateString('en-IN', {
      day: '2-digit',
      month: 'long',
      year: 'numeric',
    });
  } catch (_) {
    return new Date().toLocaleDateString('en-IN');
  }
};

const escapeHtml = (val) =>
  String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/**
 * Core helper that creates or updates an EmailLog and dispatches via active email provider (Brevo default, SMTP optional).
 * Never throws on provider failure so caller's main action (registration, Mark Cash Paid, etc.) never crashes.
 */
const dispatchAndLogEmail = async ({
  existingLog = null,
  student = null,
  studentId = '',
  recipientEmail,
  recipientName = 'Student',
  emailType,
  triggerEvent,
  subject,
  text,
  html,
  attachments = [],
  meta = {},
}) => {
  const cfg = getEmailConfig();
  const cleanEmail = String(recipientEmail || '').toLowerCase().trim();
  const cleanName = student?.fullName || recipientName || 'Student';

  if (!cleanEmail) {
    return { success: false, message: 'Recipient email address is missing.' };
  }

  let emailLog = existingLog;
  try {
    const mergedMeta = { ...(emailLog?.meta || {}), ...meta, provider: cfg.provider };
    if (emailLog) {
      emailLog.attemptCount = (emailLog.attemptCount || 0) + 1;
      emailLog.lastAttemptAt = new Date();
      emailLog.status = 'sending';
      emailLog.subject = subject;
      emailLog.meta = mergedMeta;
    } else {
      emailLog = new EmailLog({
        student: student?._id || null,
        studentId: student?.studentId || studentId || '',
        recipientEmail: cleanEmail,
        recipientName: cleanName,
        emailType,
        triggerEvent,
        subject,
        status: 'sending',
        attemptCount: 1,
        lastAttemptAt: new Date(),
        meta: mergedMeta,
      });
    }
    await emailLog.save();
  } catch (logErr) {
    console.error('❌ [EmailService] Failed to save initial EmailLog:', logErr.message);
  }

  const result = await sendEmail({
    to: cleanEmail,
    toName: cleanName,
    subject,
    text,
    html,
    attachments,
  });

  if (result.success) {
    console.log(`✉️ [EmailService:${result.provider}] ${emailType} accepted for ${cleanEmail} (MessageId: ${result.messageId})`);
    if (emailLog) {
      emailLog.status = 'accepted';
      emailLog.messageId = result.messageId || `accepted-by-${result.provider}`;
      emailLog.errorInfo = null;
      emailLog.lastAttemptAt = new Date();
      await emailLog.save().catch(() => {});
    }
    return {
      success: true,
      provider: result.provider,
      messageId: result.messageId,
      emailLogId: emailLog?._id || null,
      message: result.message,
    };
  }

  console.error(`❌ [EmailService:${result.provider || cfg.provider}] ${emailType} failed for ${cleanEmail}:`, result.error || result.message);
  if (emailLog) {
    emailLog.status = 'failed';
    emailLog.errorInfo = result.error || result.message || 'Email delivery failed';
    emailLog.lastAttemptAt = new Date();
    await emailLog.save().catch(() => {});
  }

  return {
    success: false,
    notConfigured: Boolean(result.notConfigured),
    provider: result.provider || cfg.provider,
    error: result.error || result.message,
    emailLogId: emailLog?._id || null,
    message: result.message,
  };
};

const buildWelcomeContent = (student) => {
  const { libraryName } = getEmailConfig();
  const subject = `Welcome to ${libraryName} | Your Student ID`;
  const regDateStr = formatDate(student.registrationDate || student.createdAt);
  const isPaid = student.paymentStatus === 'paid';
  const feeAmount = student.registrationFee || 150;
  const paymentStatusText = isPaid
    ? 'Paid'
    : student.paymentMethod === 'cash'
      ? `Pending Cash Payment (₹${feeAmount})`
      : `Pending Online Payment (₹${feeAmount})`;
  const accountStatusText =
    student.accountStatus === 'active'
      ? 'Active & Approved'
      : student.accountStatus === 'inactive'
        ? 'Inactive'
        : 'Pending Approval';

  const text = `Hello ${student.fullName},

Congratulations! Your registration at ${libraryName} has been completed successfully.

Welcome to ${libraryName}! We are happy to have you as a member of our study community.

Your Registration Details
Student Name: ${student.fullName}
Student ID: ${student.studentId || 'Pending'}
Registration Date: ${regDateStr}
Payment Status: ${paymentStatusText}
Account Status: ${accountStatusText}

Please keep your Student ID safe for future reference.

You can log in to your student portal to view your membership information and book an available study seat.

For any assistance, please contact the ${libraryName} team (+91 8103485288 / srselfstudyzone@gmail.com).

Warm regards,
${libraryName} Team
`;

  const html = `
<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0"/><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a;line-height:1.6;">
  <div style="max-width:600px;margin:24px auto;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e2e8f0;">
    <div style="background:linear-gradient(135deg,#0d1b6e 0%,#1a237e 60%,#283593 100%);padding:34px 30px;text-align:center;color:#ffffff;">
      <h1 style="margin:0;font-size:24px;font-weight:800;">${escapeHtml(libraryName)}</h1>
      <p style="margin:8px 0 0;color:#ffd600;font-size:13px;font-weight:700;text-transform:uppercase;letter-spacing:1px;">Official Registration Confirmation</p>
    </div>
    <div style="padding:30px;">
      <div style="font-size:18px;font-weight:700;margin-bottom:12px;">Hello ${escapeHtml(student.fullName)},</div>
      <p style="font-size:15px;color:#334155;">Congratulations! Your registration at <strong>${escapeHtml(libraryName)}</strong> has been completed successfully.</p>
      <div style="background:#eff6ff;border:2px solid #3b82f6;border-radius:12px;padding:18px;text-align:center;margin:22px 0;">
        <div style="font-size:11px;text-transform:uppercase;letter-spacing:1.5px;color:#1d4ed8;font-weight:700;margin-bottom:4px;">Your Official Student ID</div>
        <div style="font-size:30px;font-weight:800;color:#1e1b4b;font-family:Consolas,Monaco,monospace;letter-spacing:2px;">${escapeHtml(student.studentId || 'PENDING')}</div>
      </div>
      <table style="width:100%;border-collapse:collapse;margin-bottom:20px;">
        <tr><td style="padding:9px 0;border-bottom:1px solid #f1f5f9;color:#64748b;font-weight:600;">Student Name</td><td style="padding:9px 0;border-bottom:1px solid #f1f5f9;font-weight:700;">${escapeHtml(student.fullName)}</td></tr>
        <tr><td style="padding:9px 0;border-bottom:1px solid #f1f5f9;color:#64748b;font-weight:600;">Student ID</td><td style="padding:9px 0;border-bottom:1px solid #f1f5f9;font-weight:700;font-family:monospace;">${escapeHtml(student.studentId || 'Pending')}</td></tr>
        <tr><td style="padding:9px 0;border-bottom:1px solid #f1f5f9;color:#64748b;font-weight:600;">Registration Date</td><td style="padding:9px 0;border-bottom:1px solid #f1f5f9;font-weight:700;">${escapeHtml(regDateStr)}</td></tr>
        <tr><td style="padding:9px 0;border-bottom:1px solid #f1f5f9;color:#64748b;font-weight:600;">Payment Status</td><td style="padding:9px 0;border-bottom:1px solid #f1f5f9;font-weight:700;">${escapeHtml(paymentStatusText)}</td></tr>
        <tr><td style="padding:9px 0;color:#64748b;font-weight:600;">Account Status</td><td style="padding:9px 0;font-weight:700;">${escapeHtml(accountStatusText)}</td></tr>
      </table>
      <div style="background:#f8fafc;border-left:4px solid #1a237e;padding:14px 16px;border-radius:6px;font-size:14px;color:#334155;">
        <strong>Important:</strong> Keep your Student ID safe for portal login and seat reservations.
      </div>
      <p style="margin-top:24px;font-size:15px;">Warm regards,<br/><strong>${escapeHtml(libraryName)} Team</strong></p>
    </div>
    <div style="background:#f8fafc;padding:20px;text-align:center;border-top:1px solid #e2e8f0;color:#64748b;font-size:12px;">
      <strong>${escapeHtml(libraryName)} Self Study Zone</strong> • Shahdol, Madhya Pradesh • +91 8103485288
    </div>
  </div>
</body>
</html>`;

  return { subject, text, html };
};

const buildPaymentContent = (student, payment) => {
  const { libraryName } = getEmailConfig();
  const subject = `Payment Receipt — ${libraryName}`;
  const amountStr = `₹${payment.amount || 150}`;
  const methodStr = payment.paymentMethod === 'cash' ? 'Cash at Library Desk' : 'Online (Gateway / UPI)';
  const payDateStr = formatDate(payment.paymentDate || payment.cashPaymentDate || payment.createdAt || Date.now());
  const refStr =
    payment.receiptNumber ||
    payment.paymentId ||
    payment.razorpayPaymentId ||
    payment.orderId ||
    `RCPT-${String(payment._id || Date.now()).slice(-6).toUpperCase()}`;

  const text = `Hello ${student.fullName},

Your payment for ${libraryName} has been successfully confirmed.

Payment Details:
Student Name: ${student.fullName}
Student ID: ${student.studentId || 'N/A'}
Amount Paid: ${amountStr}
Payment Method: ${methodStr}
Payment Date: ${payDateStr}
Transaction/Receipt Reference: ${refStr}

Thank you for choosing ${libraryName}.

Regards,
${libraryName} Team
`;

  const html = `
<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0"/><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a;line-height:1.6;">
  <div style="max-width:600px;margin:24px auto;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e2e8f0;">
    <div style="background:linear-gradient(135deg,#15803d 0%,#166534 100%);padding:30px;text-align:center;color:#ffffff;">
      <h1 style="margin:0;font-size:23px;font-weight:800;">Payment Received</h1>
      <p style="margin:6px 0 0;color:#bbf7d0;font-size:13px;font-weight:600;text-transform:uppercase;letter-spacing:1px;">${escapeHtml(libraryName)} • Official Receipt</p>
    </div>
    <div style="padding:30px;">
      <p style="font-size:17px;font-weight:700;margin-top:0;">Hello ${escapeHtml(student.fullName)},</p>
      <p style="font-size:15px;color:#334155;">Your payment for <strong>${escapeHtml(libraryName)}</strong> has been confirmed.</p>
      <div style="text-align:center;margin:20px 0;">
        <span style="display:inline-block;background:#dcfce7;color:#166534;font-size:12px;font-weight:700;padding:4px 14px;border-radius:20px;">✓ PAYMENT CONFIRMED</span>
        <div style="font-size:36px;font-weight:800;color:#15803d;margin-top:8px;">${escapeHtml(amountStr)}</div>
      </div>
      <table style="width:100%;border-collapse:collapse;margin-bottom:20px;">
        <tr><td style="padding:9px 0;border-bottom:1px solid #f1f5f9;color:#64748b;font-weight:600;">Student Name</td><td style="padding:9px 0;border-bottom:1px solid #f1f5f9;font-weight:700;">${escapeHtml(student.fullName)}</td></tr>
        <tr><td style="padding:9px 0;border-bottom:1px solid #f1f5f9;color:#64748b;font-weight:600;">Student ID</td><td style="padding:9px 0;border-bottom:1px solid #f1f5f9;font-weight:700;font-family:monospace;">${escapeHtml(student.studentId || 'N/A')}</td></tr>
        <tr><td style="padding:9px 0;border-bottom:1px solid #f1f5f9;color:#64748b;font-weight:600;">Amount Paid</td><td style="padding:9px 0;border-bottom:1px solid #f1f5f9;font-weight:700;color:#15803d;">${escapeHtml(amountStr)}</td></tr>
        <tr><td style="padding:9px 0;border-bottom:1px solid #f1f5f9;color:#64748b;font-weight:600;">Payment Method</td><td style="padding:9px 0;border-bottom:1px solid #f1f5f9;font-weight:700;">${escapeHtml(methodStr)}</td></tr>
        <tr><td style="padding:9px 0;border-bottom:1px solid #f1f5f9;color:#64748b;font-weight:600;">Payment Date</td><td style="padding:9px 0;border-bottom:1px solid #f1f5f9;font-weight:700;">${escapeHtml(payDateStr)}</td></tr>
        <tr><td style="padding:9px 0;color:#64748b;font-weight:600;">Receipt / Txn Ref</td><td style="padding:9px 0;font-weight:700;font-family:monospace;font-size:12.5px;">${escapeHtml(refStr)}</td></tr>
      </table>
      <p style="margin-top:24px;font-size:15px;">Regards,<br/><strong>${escapeHtml(libraryName)} Team</strong></p>
    </div>
    <div style="background:#f8fafc;padding:20px;text-align:center;border-top:1px solid #e2e8f0;color:#64748b;font-size:12px;">
      <strong>${escapeHtml(libraryName)} Self Study Zone</strong> • Shahdol, Madhya Pradesh
    </div>
  </div>
</body>
</html>`;

  return { subject, text, html, refStr };
};

const buildExpiryReminderContent = (student, planDetails = {}) => {
  const { libraryName } = getEmailConfig();
  const planName = planDetails.planName || student.subscriptionPlan || 'Study Plan';
  const endDateStr = formatDate(planDetails.endDate);
  const daysLeft = planDetails.daysRemaining !== undefined ? planDetails.daysRemaining : 3;
  const seatNumber = planDetails.seatNumber || 'Assigned Desk';
  const subject = `Membership Renewal Reminder (${daysLeft} Days Left) — ${libraryName}`;

  const text = `Hello ${student.fullName},

This is a friendly reminder that your ${libraryName} membership plan (${planName}) is due to expire on ${endDateStr} (${daysLeft} day(s) remaining).

Student ID: ${student.studentId || 'N/A'}
Seat: ${seatNumber}
Plan: ${planName}
Expiry Date: ${endDateStr}

Please renew your plan at the library desk or contact us to avoid interruption to your study seat reservation.

Regards,
${libraryName} Team (+91 8103485288)
`;

  const html = `
<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0"/><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a;line-height:1.6;">
  <div style="max-width:600px;margin:24px auto;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e2e8f0;">
    <div style="background:linear-gradient(135deg,#b45309 0%,#d97706 100%);padding:28px 30px;text-align:center;color:#ffffff;">
      <h1 style="margin:0;font-size:22px;font-weight:800;">Plan Renewal Reminder</h1>
      <p style="margin:6px 0 0;color:#fef3c7;font-size:13px;font-weight:600;">${escapeHtml(libraryName)}</p>
    </div>
    <div style="padding:30px;">
      <p style="font-size:17px;font-weight:700;margin-top:0;">Hello ${escapeHtml(student.fullName)},</p>
      <p style="font-size:15px;color:#334155;">Your study membership plan <strong>${escapeHtml(planName)}</strong> will expire in <strong>${escapeHtml(daysLeft)} day(s)</strong> on <strong>${escapeHtml(endDateStr)}</strong>.</p>
      <table style="width:100%;border-collapse:collapse;margin:20px 0;">
        <tr><td style="padding:8px 0;border-bottom:1px solid #f1f5f9;color:#64748b;font-weight:600;">Student ID</td><td style="padding:8px 0;border-bottom:1px solid #f1f5f9;font-weight:700;font-family:monospace;">${escapeHtml(student.studentId || 'N/A')}</td></tr>
        <tr><td style="padding:8px 0;border-bottom:1px solid #f1f5f9;color:#64748b;font-weight:600;">Plan</td><td style="padding:8px 0;border-bottom:1px solid #f1f5f9;font-weight:700;">${escapeHtml(planName)}</td></tr>
        <tr><td style="padding:8px 0;border-bottom:1px solid #f1f5f9;color:#64748b;font-weight:600;">Seat</td><td style="padding:8px 0;border-bottom:1px solid #f1f5f9;font-weight:700;">${escapeHtml(seatNumber)}</td></tr>
        <tr><td style="padding:8px 0;color:#64748b;font-weight:600;">Expiry Date</td><td style="padding:8px 0;font-weight:700;color:#b45309;">${escapeHtml(endDateStr)}</td></tr>
      </table>
      <p style="font-size:14px;color:#334155;">Please renew your membership before the expiry date to retain your seat.</p>
      <p style="margin-top:24px;font-size:15px;">Warm regards,<br/><strong>${escapeHtml(libraryName)} Team</strong></p>
    </div>
  </div>
</body>
</html>`;

  return { subject, text, html };
};

const isAutoEmailEnabled = async (toggleKey) => {
  try {
    const settings = await LibrarySettings.getSettings();
    if (!settings?.emailToggles) return true;
    return settings.emailToggles[toggleKey] !== false;
  } catch (_) {
    return true;
  }
};

const sendWelcomeEmail = async (student, options = {}) => {
  if (!student || !student.email) {
    return { success: false, message: 'Invalid student or missing email address.' };
  }

  const triggerEvent = options.triggerEvent || 'registration';
  const forceResend = Boolean(options.forceResend);

  if (triggerEvent === 'registration' && !forceResend && !options.existingLog) {
    const enabled = await isAutoEmailEnabled('welcomeEmail');
    if (!enabled) {
      return { success: false, skippedBySetting: true, message: 'Automatic welcome emails are disabled in Settings.' };
    }
  }

  if (!forceResend && !options.existingLog) {
    const existingSent = await EmailLog.findOne({
      studentId: student.studentId,
      emailType: 'welcome',
      $or: [
        { status: { $in: ['accepted', 'sending', 'queued'] } },
        { createdAt: { $gte: new Date(Date.now() - 2 * 60 * 1000) } },
      ],
    });

    if (existingSent) {
      return {
        success: true,
        duplicatePrevented: true,
        message: 'Welcome email was already sent or recently attempted for this recipient.',
        emailLogId: existingSent._id,
      };
    }
  }

  const { subject, text, html } = buildWelcomeContent(student);

  return dispatchAndLogEmail({
    existingLog: options.existingLog || null,
    student,
    studentId: student.studentId || '',
    recipientEmail: student.email,
    recipientName: student.fullName || 'Student',
    emailType: 'welcome',
    triggerEvent,
    subject,
    text,
    html,
    meta: {
      paymentStatus: student.paymentStatus,
      paymentMethod: student.paymentMethod,
      accountStatus: student.accountStatus,
      registrationDate: student.registrationDate || student.createdAt,
    },
  });
};

const sendPaymentConfirmationEmail = async (student, payment, options = {}) => {
  if (!student || !student.email) {
    return { success: false, message: 'Invalid student or missing email address.' };
  }

  const triggerEvent = options.triggerEvent || (payment?.paymentMethod === 'cash' ? 'cash_verified' : 'online_payment');
  const forceResend = Boolean(options.forceResend);

  if ((triggerEvent === 'cash_verified' || triggerEvent === 'online_payment') && !forceResend && !options.existingLog) {
    const enabled = await isAutoEmailEnabled('paymentReceiptEmail');
    if (!enabled) {
      return { success: false, skippedBySetting: true, message: 'Automatic payment receipt emails are disabled in Settings.' };
    }
  }

  if (!forceResend && !options.existingLog && payment && payment._id) {
    const existingSent = await EmailLog.findOne({
      recipientEmail: student.email.toLowerCase().trim(),
      emailType: 'payment_confirmation',
      'meta.paymentId': String(payment._id),
      $or: [
        { status: { $in: ['accepted', 'sending', 'queued'] } },
        { createdAt: { $gte: new Date(Date.now() - 2 * 60 * 1000) } },
      ],
    });

    if (existingSent) {
      return {
        success: true,
        duplicatePrevented: true,
        message: 'Payment confirmation was already sent or recently attempted for this transaction.',
        emailLogId: existingSent._id,
      };
    }
  }

  const { subject, text, html, refStr } = buildPaymentContent(student, payment || {});

  return dispatchAndLogEmail({
    existingLog: options.existingLog || null,
    student,
    studentId: student.studentId || '',
    recipientEmail: student.email,
    recipientName: student.fullName || 'Student',
    emailType: 'payment_confirmation',
    triggerEvent,
    subject,
    text,
    html,
    attachments: options.attachments || [],
    meta: {
      paymentId: payment?._id ? String(payment._id) : null,
      amount: payment?.amount || 150,
      paymentMethod: payment?.paymentMethod || 'online',
      reference: refStr,
    },
  });
};

const sendPlanExpiryReminderEmail = async (student, planDetails = {}, options = {}) => {
  if (!student || !student.email) {
    return { success: false, message: 'Invalid student or missing email address.' };
  }

  if ((options.triggerEvent || 'expiry_scheduler') === 'expiry_scheduler' && !options.existingLog && !options.forceSend) {
    const enabled = await isAutoEmailEnabled('expiryReminderEmail');
    if (!enabled) {
      return { success: false, skippedBySetting: true, message: 'Automatic expiry reminder emails are disabled in Settings.' };
    }
  }

  const { subject, text, html } = buildExpiryReminderContent(student, planDetails);

  return dispatchAndLogEmail({
    existingLog: options.existingLog || null,
    student,
    studentId: student.studentId || '',
    recipientEmail: student.email,
    recipientName: student.fullName || 'Student',
    emailType: 'expiry_reminder',
    triggerEvent: options.triggerEvent || 'expiry_scheduler',
    subject,
    text,
    html,
    meta: {
      planName: planDetails.planName || student.subscriptionPlan || '',
      endDate: planDetails.endDate || null,
      daysRemaining: planDetails.daysRemaining ?? 3,
      seatNumber: planDetails.seatNumber || '',
      expiryKey: planDetails.expiryKey || '',
    },
  });
};

const sendRejectionEmail = async (student, reason = '', options = {}) => {
  if (!student || !student.email) {
    return { success: false, message: 'Invalid student or missing email address.' };
  }
  const { libraryName } = getEmailConfig();
  const subject = `Registration Application Update — ${libraryName}`;
  const cleanReason = reason || 'Application did not meet verification criteria.';
  const html = `
    <div style="font-family:sans-serif;max-width:550px;margin:20px auto;border:1px solid #e2e8f0;border-radius:12px;padding:24px;">
      <h2 style="color:#b91c1c;">Application Update — ${escapeHtml(libraryName)}</h2>
      <p>Dear <strong>${escapeHtml(student.fullName)}</strong>,</p>
      <p>Your registration application could not be approved at this time.</p>
      <p style="background:#fef2f2;border-left:4px solid #ef4444;padding:12px;">${escapeHtml(cleanReason)}</p>
      <p>Please visit the library reception desk for assistance.</p>
    </div>
  `;
  const text = `Dear ${student.fullName},\n\nYour application could not be approved at this time.\nReason: ${cleanReason}\n\n${libraryName} Team`;

  return dispatchAndLogEmail({
    existingLog: options.existingLog || null,
    student,
    studentId: student.studentId || '',
    recipientEmail: student.email,
    recipientName: student.fullName || 'Student',
    emailType: 'rejection',
    triggerEvent: options.triggerEvent || 'admin_manual',
    subject,
    text,
    html,
    meta: { reason: cleanReason },
  });
};

const retryEmailLog = async (logId) => {
  const log = await EmailLog.findById(logId).populate('student');
  if (!log) {
    return { success: false, message: 'Email log not found.' };
  }

  const fallbackStudent = log.student || {
    _id: null,
    studentId: log.studentId || '',
    fullName: log.recipientName || 'Student',
    email: log.recipientEmail,
    paymentStatus: log.meta?.paymentStatus || 'paid',
    paymentMethod: log.meta?.paymentMethod || 'online',
    accountStatus: log.meta?.accountStatus || 'active',
    registrationDate: log.meta?.registrationDate || log.createdAt,
    subscriptionPlan: log.meta?.planName || '',
  };

  if (log.emailType === 'welcome') {
    return sendWelcomeEmail(fallbackStudent, {
      triggerEvent: 'retry',
      forceResend: true,
      existingLog: log,
    });
  }

  if (log.emailType === 'payment_confirmation') {
    const Payment = require('../models/Payment');
    let payment = null;
    if (log.meta && log.meta.paymentId) {
      payment = await Payment.findById(log.meta.paymentId).catch(() => null);
    }
    if (!payment && log.student) {
      payment = await Payment.findOne({ student: log.student._id }).sort({ createdAt: -1 }).catch(() => null);
    }
    if (!payment) {
      payment = {
        _id: log.meta?.paymentId || log._id,
        amount: log.meta?.amount || 150,
        paymentMethod: log.meta?.paymentMethod || 'online',
        paymentDate: log.createdAt,
        receiptNumber: log.meta?.reference || '',
      };
    }
    return sendPaymentConfirmationEmail(fallbackStudent, payment, {
      triggerEvent: 'retry',
      forceResend: true,
      existingLog: log,
    });
  }

  if (log.emailType === 'expiry_reminder') {
    return sendPlanExpiryReminderEmail(
      fallbackStudent,
      {
        planName: log.meta?.planName || fallbackStudent.subscriptionPlan,
        endDate: log.meta?.endDate,
        daysRemaining: log.meta?.daysRemaining ?? 3,
        seatNumber: log.meta?.seatNumber || 'Assigned Desk',
        expiryKey: log.meta?.expiryKey || '',
      },
      { triggerEvent: 'retry', existingLog: log }
    );
  }

  if (log.emailType === 'rejection') {
    return sendRejectionEmail(fallbackStudent, log.meta?.reason || '', {
      triggerEvent: 'retry',
      existingLog: log,
    });
  }

  if (log.emailType === 'custom' && log.meta?.isTest) {
    return sendTestEmail(log.recipientEmail, { existingLog: log, triggerEvent: 'retry' });
  }

  const { libraryName } = getEmailConfig();
  return dispatchAndLogEmail({
    existingLog: log,
    student: log.student || null,
    studentId: log.studentId || '',
    recipientEmail: log.recipientEmail,
    recipientName: log.recipientName || 'Student',
    emailType: log.emailType || 'custom',
    triggerEvent: 'retry',
    subject: log.subject || `Notification — ${libraryName}`,
    text: `Notification from ${libraryName} regarding ${log.emailType}.`,
    html: `<p>Notification from <strong>${escapeHtml(libraryName)}</strong> regarding ${escapeHtml(log.emailType)}.</p>`,
  });
};

const sendStudentIdEmail = async (student) => {
  return sendWelcomeEmail(student, { triggerEvent: 'admin_resend', forceResend: true });
};

const verifyEmailConnection = async () => verifyProviderConnection();

const sendTestEmail = async (recipientEmail, options = {}) => {
  const cfg = getEmailConfig();
  const targetEmail = (recipientEmail || cfg.replyTo || cfg.smtp.user || cfg.fromEmail || 'srselfstudyzone@gmail.com').trim();
  const subject = `Email Provider Test (${cfg.provider.toUpperCase()}) — ${cfg.libraryName}`;
  const timestamp = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });

  const providerDesc =
    cfg.provider === 'brevo'
      ? 'Brevo HTTPS API (https://api.brevo.com/v3/smtp/email)'
      : `SMTP (${cfg.smtp.host}:${cfg.smtp.port})`;

  const text = `Hello,

This is a real test email confirming that email delivery is correctly configured for ${cfg.libraryName} using ${providerDesc}.

Timestamp: ${timestamp} IST
Sender: ${getSenderAddress()}
Reply-To: ${cfg.replyTo || 'Not set'}
Recipient: ${targetEmail}
`;

  const html = `
    <div style="font-family:sans-serif;max-width:550px;margin:20px auto;border:1px solid #e2e8f0;border-radius:12px;padding:24px;background:#ffffff;">
      <h2 style="color:#1e3a8a;margin-top:0;">Email Test Successful</h2>
      <p>This is a real test email confirming that <strong>${escapeHtml(providerDesc)}</strong> is working properly with <strong>${escapeHtml(cfg.libraryName)}</strong>.</p>
      <div style="background:#eff6ff;border-left:4px solid #3b82f6;padding:12px;margin:16px 0;font-size:14px;color:#1e293b;">
        <strong>Configuration Details:</strong><br/>
        &bull; Provider: <code>${escapeHtml(cfg.provider.toUpperCase())}</code><br/>
        &bull; Sender: <code>${escapeHtml(getSenderAddress())}</code><br/>
        &bull; Reply-To: <code>${escapeHtml(cfg.replyTo || 'N/A')}</code><br/>
        &bull; Sent to: <code>${escapeHtml(targetEmail)}</code><br/>
        &bull; Timestamp: <code>${escapeHtml(timestamp)} IST</code>
      </div>
      <p style="color:#64748b;font-size:13px;">Everything is ready for automatic registration, payment receipt, and plan expiry reminder emails.</p>
    </div>
  `;

  return dispatchAndLogEmail({
    existingLog: options.existingLog || null,
    recipientEmail: targetEmail,
    recipientName: 'Admin Email Test',
    emailType: 'custom',
    triggerEvent: options.triggerEvent || 'admin_test',
    subject,
    text,
    html,
    meta: { isTest: true, provider: cfg.provider, sender: cfg.fromEmail },
  });
};

const sendTempPasswordEmail = async (student, tempPassword) => {
  if (!student || !student.email) {
    return { success: false, message: 'Student email is missing.' };
  }
  const { libraryName } = getEmailConfig();
  const subject = `Password Reset — ${libraryName}`;
  const text = `Hello ${student.fullName},

An administrator has reset your ${libraryName} student portal password.

Temporary Password: ${tempPassword}
Student ID: ${student.studentId || 'N/A'}

Please log in at the student portal and change your password immediately.

Regards,
${libraryName} Team`;

  const html = `
    <div style="font-family:sans-serif;max-width:550px;margin:20px auto;border:1px solid #e2e8f0;border-radius:12px;padding:24px;background:#fff;">
      <h2 style="color:#1a237e;margin-top:0;">Password Reset — ${escapeHtml(libraryName)}</h2>
      <p>Hello <strong>${escapeHtml(student.fullName)}</strong>,</p>
      <p>Your student portal password has been reset by the library administrator.</p>
      <div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:10px;padding:16px;text-align:center;margin:18px 0;">
        <div style="font-size:11px;text-transform:uppercase;color:#1d4ed8;font-weight:700;">Temporary Password</div>
        <div style="font-size:22px;font-weight:800;font-family:monospace;color:#1e1b4b;margin-top:4px;">${escapeHtml(tempPassword)}</div>
      </div>
      <p style="font-size:13.5px;color:#475569;">Please log in and update your password right away.</p>
    </div>
  `;

  return dispatchAndLogEmail({
    student,
    studentId: student.studentId || '',
    recipientEmail: student.email,
    recipientName: student.fullName || 'Student',
    emailType: 'custom',
    triggerEvent: 'admin_manual',
    subject,
    text,
    html,
    meta: { passwordResetByAdmin: true },
  });
};

const sendPasswordResetOtpEmail = async (student, otp) => {
  if (!student || !student.email) {
    return { success: false, message: 'No email address on record for this student.' };
  }
  const { libraryName } = getEmailConfig();
  const subject = `Password Reset OTP (${otp}) — ${libraryName}`;
  const text = `Hello ${student.fullName},

Your one-time verification code (OTP) to reset your ${libraryName} student portal password is:

${otp}

This OTP is valid for 10 minutes and can be used only once.
If you did not request a password reset, please ignore this email.

Regards,
${libraryName} Team`;

  const html = `
    <div style="font-family:sans-serif;max-width:550px;margin:20px auto;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;background:#fff;">
      <div style="background:linear-gradient(135deg,#0d1b6e,#1a237e);color:#fff;padding:24px;text-align:center;">
        <h2 style="margin:0;font-size:20px;">Password Reset OTP</h2>
        <p style="margin:4px 0 0;font-size:12.5px;color:#cbd5e1;">${escapeHtml(libraryName)} Student Portal</p>
      </div>
      <div style="padding:26px;">
        <p>Hello <strong>${escapeHtml(student.fullName)}</strong>,</p>
        <p style="color:#334155;font-size:14px;">Use the 6-digit verification code below to reset your password:</p>
        <div style="background:#eff6ff;border:2px dashed #3b82f6;border-radius:12px;padding:18px;text-align:center;margin:20px 0;">
          <div style="font-size:32px;font-weight:800;font-family:monospace;letter-spacing:6px;color:#1e1b4b;">${escapeHtml(otp)}</div>
          <div style="font-size:12px;color:#1d4ed8;margin-top:6px;">Valid for 10 minutes • Single use</div>
        </div>
        <p style="font-size:12.5px;color:#64748b;">If you did not request this, you can safely ignore this email.</p>
      </div>
    </div>
  `;

  return dispatchAndLogEmail({
    student,
    studentId: student.studentId || '',
    recipientEmail: student.email,
    recipientName: student.fullName || 'Student',
    emailType: 'custom',
    triggerEvent: 'admin_manual',
    subject,
    text,
    html,
    meta: { passwordResetOtp: true },
  });
};

module.exports = {
  isEmailConfigured,
  verifyEmailConnection,
  sendWelcomeEmail,
  sendPaymentConfirmationEmail,
  sendPlanExpiryReminderEmail,
  sendTempPasswordEmail,
  sendPasswordResetOtpEmail,
  retryEmailLog,
  sendStudentIdEmail,
  sendRejectionEmail,
  sendTestEmail,
  createTransporter,
  getSenderAddress,
};
