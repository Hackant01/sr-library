const axios = require('axios');
const nodemailer = require('nodemailer');
const { getEmailConfig } = require('../config/env');

const extractBrevoError = (err) => {
  if (!err) return 'Unknown Brevo API error';
  if (err.response) {
    const status = err.response.status;
    const data = err.response.data;
    const detail =
      (data && (data.message || data.error || data.code)) ||
      (typeof data === 'string' ? data : '') ||
      err.message;
    return `HTTP ${status}: ${detail}`;
  }
  if (err.code) {
    return `[${err.code}] ${err.message}`;
  }
  return err.message || 'Brevo request failed';
};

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

// ─── Optional Legacy SMTP Provider ──────────────────────────────────────────
const createSmtpTransporter = (cfg = getEmailConfig()) => {
  return nodemailer.createTransport({
    host: cfg.smtp.host,
    port: cfg.smtp.port,
    secure: cfg.smtp.secure,
    requireTLS: !cfg.smtp.secure,
    auth: {
      user: cfg.smtp.user,
      pass: cfg.smtp.pass,
    },
    tls: {
      rejectUnauthorized: false,
    },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 20000,
  });
};

const verifySmtpConnection = async (cfg = getEmailConfig()) => {
  if (!cfg.smtp.isConfigured) {
    return {
      provider: 'smtp',
      configured: false,
      verified: false,
      badgeText: 'SMTP: Not configured',
      host: cfg.smtp.host,
      port: cfg.smtp.port,
      user: cfg.smtp.user,
      from: cfg.from,
      fromEmail: cfg.fromEmail,
      replyTo: cfg.replyTo,
      message: 'SMTP credentials not configured (SMTP_USER / SMTP_PASS or EMAIL_USER / EMAIL_PASSWORD).',
      checkedAt: new Date().toISOString(),
    };
  }
  try {
    const transporter = createSmtpTransporter(cfg);
    await transporter.verify();
    return {
      provider: 'smtp',
      configured: true,
      verified: true,
      badgeText: `SMTP: Connected (${cfg.smtp.host}:${cfg.smtp.port})`,
      host: cfg.smtp.host,
      port: cfg.smtp.port,
      user: cfg.smtp.user,
      from: cfg.from,
      fromEmail: cfg.fromEmail,
      replyTo: cfg.replyTo,
      message: `SMTP connection verified successfully (${cfg.smtp.host}:${cfg.smtp.port}).`,
      checkedAt: new Date().toISOString(),
    };
  } catch (err) {
    const fullError = formatSmtpError(err);
    return {
      provider: 'smtp',
      configured: true,
      verified: false,
      badgeText: 'SMTP: Error',
      host: cfg.smtp.host,
      port: cfg.smtp.port,
      user: cfg.smtp.user,
      from: cfg.from,
      fromEmail: cfg.fromEmail,
      replyTo: cfg.replyTo,
      errorCode: err.code || err.responseCode || null,
      message: `SMTP connection failed: ${fullError}`,
      checkedAt: new Date().toISOString(),
    };
  }
};

const sendViaSmtp = async ({ to, subject, text, html, attachments = [] }, cfg = getEmailConfig()) => {
  if (!cfg.smtp.isConfigured) {
    const missing = [];
    if (!cfg.smtp.user) missing.push('SMTP_USER');
    if (!cfg.smtp.pass) missing.push('SMTP_PASS');
    const errorMsg = `SMTP credentials not configured (${missing.join(', ') || 'SMTP_USER / SMTP_PASS'}).`;
    return { success: false, notConfigured: true, provider: 'smtp', error: errorMsg, message: errorMsg };
  }

  try {
    const transporter = createSmtpTransporter(cfg);
    const mailOptions = {
      from: cfg.from || `"${cfg.fromName}" <${cfg.smtp.user}>`,
      to,
      replyTo: cfg.replyTo || cfg.smtp.user,
      subject,
      text,
      html,
    };
    if (Array.isArray(attachments) && attachments.length > 0) {
      mailOptions.attachments = attachments;
    }

    const info = await transporter.sendMail(mailOptions);
    return {
      success: true,
      provider: 'smtp',
      messageId: info.messageId || 'accepted-by-smtp',
      message: `Email accepted by SMTP for ${to}`,
    };
  } catch (err) {
    const fullError = formatSmtpError(err);
    return {
      success: false,
      provider: 'smtp',
      error: fullError,
      message: `Email sending failed: ${fullError}`,
    };
  }
};

// ─── Brevo HTTPS API Provider (Default) ─────────────────────────────────────
const verifyBrevoConnection = async (cfg = getEmailConfig()) => {
  if (!cfg.brevo.isConfigured) {
    return {
      provider: 'brevo',
      configured: false,
      verified: false,
      badgeText: 'Brevo: Not configured',
      from: cfg.from,
      fromEmail: cfg.fromEmail,
      replyTo: cfg.replyTo,
      message: 'BREVO_API_KEY is missing in environment variables.',
      checkedAt: new Date().toISOString(),
    };
  }

  try {
    const res = await axios.get(`${cfg.brevo.apiBaseUrl}/account`, {
      headers: {
        'api-key': cfg.brevo.apiKey,
        Accept: 'application/json',
      },
      timeout: 12000,
    });

    const accountEmail = res.data?.email || '';
    const companyName = res.data?.companyName || '';
    return {
      provider: 'brevo',
      configured: true,
      verified: true,
      badgeText: 'Brevo: Connected',
      accountEmail,
      companyName,
      from: cfg.from,
      fromEmail: cfg.fromEmail,
      replyTo: cfg.replyTo,
      message: `Brevo: Connected (Sender: ${cfg.fromEmail}${accountEmail ? `, Account: ${accountEmail}` : ''})`,
      checkedAt: new Date().toISOString(),
    };
  } catch (err) {
    const detail = extractBrevoError(err);
    return {
      provider: 'brevo',
      configured: true,
      verified: false,
      badgeText: `Brevo: ${detail}`,
      from: cfg.from,
      fromEmail: cfg.fromEmail,
      replyTo: cfg.replyTo,
      errorCode: err.response?.status || err.code || null,
      message: `Brevo API error: ${detail}`,
      checkedAt: new Date().toISOString(),
    };
  }
};

const sendViaBrevo = async ({ to, toName, subject, text, html, attachments = [] }, cfg = getEmailConfig()) => {
  if (!cfg.brevo.isConfigured) {
    const errorMsg = 'BREVO_API_KEY is not configured in environment variables.';
    return { success: false, notConfigured: true, provider: 'brevo', error: errorMsg, message: errorMsg };
  }

  if (!cfg.fromEmail) {
    const errorMsg = 'EMAIL_FROM is not configured (e.g. noreply@srlibrary.co.in).';
    return { success: false, notConfigured: true, provider: 'brevo', error: errorMsg, message: errorMsg };
  }

  const recipient = { email: to };
  if (toName && String(toName).trim()) {
    recipient.name = String(toName).trim();
  }

  const payload = {
    sender: {
      name: cfg.fromName || 'SR Library',
      email: cfg.fromEmail,
    },
    to: [recipient],
    subject,
    htmlContent: html || `<pre>${text || ''}</pre>`,
  };

  if (text && String(text).trim()) {
    payload.textContent = text;
  }

  if (cfg.replyTo) {
    payload.replyTo = { email: cfg.replyTo };
  }

  if (Array.isArray(attachments) && attachments.length > 0) {
    const formattedAttachments = attachments
      .filter((att) => att && att.filename && att.content)
      .map((att) => ({
        name: att.filename,
        content: Buffer.isBuffer(att.content)
          ? att.content.toString('base64')
          : Buffer.from(String(att.content)).toString('base64'),
      }));
    if (formattedAttachments.length > 0) {
      payload.attachment = formattedAttachments;
    }
  }

  try {
    const res = await axios.post(`${cfg.brevo.apiBaseUrl}/smtp/email`, payload, {
      headers: {
        'api-key': cfg.brevo.apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      timeout: 15000,
    });

    const messageId =
      res.data?.messageId ||
      (Array.isArray(res.data?.messageIds) ? res.data.messageIds[0] : null) ||
      'accepted-by-brevo';

    return {
      success: true,
      provider: 'brevo',
      messageId,
      message: `Email accepted by Brevo for ${to}`,
    };
  } catch (err) {
    const detail = extractBrevoError(err);
    return {
      success: false,
      provider: 'brevo',
      error: detail,
      message: `Brevo email failed: ${detail}`,
    };
  }
};

// ─── Unified Provider Interface ─────────────────────────────────────────────
const verifyProviderConnection = async () => {
  const cfg = getEmailConfig();
  if (cfg.provider === 'smtp') {
    return verifySmtpConnection(cfg);
  }
  return verifyBrevoConnection(cfg);
};

const sendEmail = async (params) => {
  const cfg = getEmailConfig();
  if (cfg.provider === 'smtp') {
    return sendViaSmtp(params, cfg);
  }
  return sendViaBrevo(params, cfg);
};

module.exports = {
  sendEmail,
  verifyProviderConnection,
  sendViaBrevo,
  verifyBrevoConnection,
  sendViaSmtp,
  verifySmtpConnection,
  createSmtpTransporter,
};
