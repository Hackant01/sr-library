const nodemailer = require('nodemailer');
const EmailLog = require('../models/EmailLog');
const { getSmtpConfig } = require('../config/env');

const isEmailConfigured = () => getSmtpConfig().isConfigured;

const getSenderAddress = () => {
  const cfg = getSmtpConfig();
  return cfg.from || `"${cfg.fromName}" <${cfg.user || 'srselfstudyzone@gmail.com'}>`;
};

const getReplyToAddress = () => getSmtpConfig().replyTo;

const createTransporter = () => {
  const cfg = getSmtpConfig();
  return nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure, // true for 465 (SSL), false for 587 (STARTTLS)
    requireTLS: !cfg.secure,
    auth: {
      user: cfg.user,
      pass: cfg.pass,
    },
    tls: {
      rejectUnauthorized: false,
    },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 20000,
  });
};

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

const formatSmtpError = (err) => {
  if (!err) return 'Unknown SMTP error';
  const parts = [];
  if (err.code) parts.push(`[${err.code}]`);
  if (err.responseCode) parts.push(`(SMTP ${err.responseCode})`);
  parts.push(err.message || 'SMTP send error');
  if (err.response && !String(err.message || '').includes(err.response)) {
    parts.push(`— ${err.response}`);
  }
  return parts.join(' ');
};

/**
 * Core helper that creates or updates an EmailLog and dispatches the email safely.
 * Never throws on SMTP failure so the caller's main action never crashes.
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
  const cfg = getSmtpConfig();
  const cleanEmail = String(recipientEmail || '').toLowerCase().trim();

  if (!cleanEmail) {
    return { success: false, message: 'Recipient email address is missing.' };
  }

  let emailLog = existingLog;
  try {
    if (emailLog) {
      emailLog.attemptCount = (emailLog.attemptCount || 0) + 1;
      emailLog.lastAttemptAt = new Date();
      emailLog.status = 'sending';
      emailLog.subject = subject;
      if (meta && Object.keys(meta).length > 0) {
        emailLog.meta = { ...(emailLog.meta || {}), ...meta };
      }
    } else {
      emailLog = new EmailLog({
        student: student?._id || null,
        studentId: student?.studentId || studentId || '',
        recipientEmail: cleanEmail,
        recipientName: student?.fullName || recipientName || 'Student',
        emailType,
        triggerEvent,
        subject,
        status: 'sending',
        attemptCount: 1,
        lastAttemptAt: new Date(),
        meta,
      });
    }
    await emailLog.save();
  } catch (logErr) {
    console.error('❌ [EmailService] Failed to save initial EmailLog:', logErr.message);
  }

  if (!cfg.isConfigured) {
    const missing = [];
    if (!cfg.user) missing.push('SMTP_USER');
    if (!cfg.pass) missing.push('SMTP_PASS');
    const errorMsg = `SMTP credentials not configured in .env or environment (${missing.join(', ') || 'SMTP_USER / SMTP_PASS'}). Set up a Gmail App Password to enable live email sending.`;
    console.warn(`⚠️ [EmailService] ${errorMsg}`);

    if (emailLog) {
      emailLog.status = 'failed';
      emailLog.errorInfo = errorMsg;
      emailLog.lastAttemptAt = new Date();
      await emailLog.save().catch(() => {});
    }

    return {
      success: false,
      notConfigured: true,
      emailLogId: emailLog?._id || null,
      message: errorMsg,
      error: errorMsg,
    };
  }

  try {
    const transporter = createTransporter();
    const mailOptions = {
      from: getSenderAddress(),
      to: cleanEmail,
      replyTo: getReplyToAddress(),
      subject,
      text,
      html,
    };
    if (Array.isArray(attachments) && attachments.length > 0) {
      mailOptions.attachments = attachments;
    }

    const info = await transporter.sendMail(mailOptions);
    console.log(`✉️ [EmailService] ${emailType} accepted for ${cleanEmail} (MessageId: ${info.messageId})`);

    if (emailLog) {
      emailLog.status = 'accepted';
      emailLog.messageId = info.messageId || 'accepted-by-smtp';
      emailLog.errorInfo = null;
      emailLog.lastAttemptAt = new Date();
      await emailLog.save().catch(() => {});
    }

    return {
      success: true,
      messageId: info.messageId,
      emailLogId: emailLog?._id || null,
      message: `Email accepted by SMTP provider for ${cleanEmail}`,
    };
  } catch (err) {
    const fullError = formatSmtpError(err);
    console.error(`❌ [EmailService] ${emailType} failed for ${cleanEmail}:`, fullError);

    if (emailLog) {
      emailLog.status = 'failed';
      emailLog.errorInfo = fullError;
      emailLog.lastAttemptAt = new Date();
      await emailLog.save().catch(() => {});
    }

    return {
      success: false,
      error: fullError,
      emailLogId: emailLog?._id || null,
      message: `Email sending failed: ${fullError}`,
    };
  }
};

const buildWelcomeContent = (student) => {
  const { libraryName } = getSmtpConfig();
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
  const { libraryName } = getSmtpConfig();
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
  const { libraryName } = getSmtpConfig();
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

/**
 * 1. AUTOMATIC WELCOME & STUDENT ID EMAIL
 */
const sendWelcomeEmail = async (student, options = {}) => {
  if (!student || !student.email) {
    return { success: false, message: 'Invalid student or missing email address.' };
  }

  const triggerEvent = options.triggerEvent || 'registration';
  const forceResend = Boolean(options.forceResend);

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

/**
 * 2. AUTOMATIC PAYMENT CONFIRMATION / RECEIPT EMAIL
 */
const sendPaymentConfirmationEmail = async (student, payment, options = {}) => {
  if (!student || !student.email) {
    return { success: false, message: 'Invalid student or missing email address.' };
  }

  const triggerEvent = options.triggerEvent || (payment?.paymentMethod === 'cash' ? 'cash_verified' : 'online_payment');
  const forceResend = Boolean(options.forceResend);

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

/**
 * 3. PLAN EXPIRY REMINDER EMAIL (3 days before)
 */
const sendPlanExpiryReminderEmail = async (student, planDetails = {}, options = {}) => {
  if (!student || !student.email) {
    return { success: false, message: 'Invalid student or missing email address.' };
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

/**
 * 4. REJECTION EMAIL
 */
const sendRejectionEmail = async (student, reason = '', options = {}) => {
  if (!student || !student.email) {
    return { success: false, message: 'Invalid student or missing email address.' };
  }
  const { libraryName } = getSmtpConfig();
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

/**
 * 5. RETRY / RESEND EMAIL LOG (Updates the exact log record in place)
 */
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

  const { libraryName } = getSmtpConfig();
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

/**
 * 6. REAL LIVE SMTP CONNECTION VERIFICATION (transporter.verify())
 */
const verifyEmailConnection = async () => {
  const cfg = getSmtpConfig();
  if (!cfg.isConfigured) {
    return {
      configured: false,
      verified: false,
      host: cfg.host,
      port: cfg.port,
      user: cfg.user,
      from: cfg.from,
      message: 'SMTP credentials not configured in environment (SMTP_USER / SMTP_PASS or EMAIL_USER / EMAIL_PASSWORD).',
      checkedAt: new Date().toISOString(),
    };
  }
  try {
    const transporter = createTransporter();
    await transporter.verify();
    return {
      configured: true,
      verified: true,
      host: cfg.host,
      port: cfg.port,
      user: cfg.user,
      from: cfg.from,
      message: `SMTP connection verified successfully (${cfg.host}:${cfg.port}).`,
      checkedAt: new Date().toISOString(),
    };
  } catch (err) {
    const fullError = formatSmtpError(err);
    return {
      configured: true,
      verified: false,
      host: cfg.host,
      port: cfg.port,
      user: cfg.user,
      from: cfg.from,
      errorCode: err.code || err.responseCode || null,
      message: `SMTP connection failed: ${fullError}`,
      checkedAt: new Date().toISOString(),
    };
  }
};

/**
 * 7. SEND TEST EMAIL (Logged in EmailLog so admin can audit & retry)
 */
const sendTestEmail = async (recipientEmail, options = {}) => {
  const cfg = getSmtpConfig();
  const targetEmail = (recipientEmail || cfg.user || 'srselfstudyzone@gmail.com').trim();
  const subject = `SMTP Test Email — ${cfg.libraryName}`;
  const timestamp = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });

  const text = `Hello,

This is a real test email confirming that SMTP is correctly configured with ${cfg.libraryName} using ${cfg.host} on port ${cfg.port}.

Timestamp: ${timestamp} IST
Sender: ${getSenderAddress()}
Recipient: ${targetEmail}
`;

  const html = `
    <div style="font-family:sans-serif;max-width:550px;margin:20px auto;border:1px solid #e2e8f0;border-radius:12px;padding:24px;background:#ffffff;">
      <h2 style="color:#1e3a8a;margin-top:0;">SMTP Test Successful</h2>
      <p>This is a real test email confirming that SMTP is operating properly with <strong>${escapeHtml(cfg.libraryName)}</strong>.</p>
      <div style="background:#eff6ff;border-left:4px solid #3b82f6;padding:12px;margin:16px 0;font-size:14px;color:#1e293b;">
        <strong>Configuration Details:</strong><br/>
        &bull; Host: <code>${escapeHtml(cfg.host)}</code><br/>
        &bull; Port: <code>${escapeHtml(cfg.port)} (${cfg.secure ? 'SSL' : 'STARTTLS'})</code><br/>
        &bull; From: <code>${escapeHtml(getSenderAddress())}</code><br/>
        &bull; Sent to: <code>${escapeHtml(targetEmail)}</code><br/>
        &bull; Timestamp: <code>${escapeHtml(timestamp)} IST</code>
      </div>
      <p style="color:#64748b;font-size:13px;">Everything is ready for automatic registration, payment receipt, and plan expiry reminder emails.</p>
    </div>
  `;

  return dispatchAndLogEmail({
    existingLog: options.existingLog || null,
    recipientEmail: targetEmail,
    recipientName: 'Admin SMTP Test',
    emailType: 'custom',
    triggerEvent: options.triggerEvent || 'admin_test',
    subject,
    text,
    html,
    meta: { isTest: true, host: cfg.host, port: cfg.port },
  });
};

module.exports = {
  isEmailConfigured,
  verifyEmailConnection,
  sendWelcomeEmail,
  sendPaymentConfirmationEmail,
  sendPlanExpiryReminderEmail,
  retryEmailLog,
  sendStudentIdEmail,
  sendRejectionEmail,
  sendTestEmail,
  createTransporter,
  getSenderAddress,
};
