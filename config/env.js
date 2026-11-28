const path = require('path');
const dotenv = require('dotenv');

// Load .env from project root without overwriting already-set hosting/production env vars (e.g. Render)
const envPath = path.resolve(__dirname, '..', '.env');
dotenv.config({ path: envPath });

const PLACEHOLDER_VALUES = new Set([
  '',
  'your_email@gmail.com',
  'your_gmail_app_password',
  'your_app_password',
  'your-app-password',
  'your_brevo_api_key',
  'your_brevo_v3_api_key',
  'changeme',
]);

const clean = (val) => (typeof val === 'string' ? val.trim() : '');

const parseEmailAddress = (raw, fallbackName = 'SR Library') => {
  const val = clean(raw);
  if (!val) return { name: fallbackName, email: '' };
  const angleMatch = val.match(/^(?:"?([^"]*)"?\s*)?<([^>\s]+@[^>\s]+)>$/);
  if (angleMatch) {
    return {
      name: clean(angleMatch[1]) || fallbackName,
      email: clean(angleMatch[2]).toLowerCase(),
    };
  }
  return { name: fallbackName, email: val.toLowerCase() };
};

const getEmailConfig = () => {
  const libraryName = clean(process.env.LIBRARY_NAME) || 'SR Library';
  const rawProvider = clean(process.env.EMAIL_PROVIDER).toLowerCase();
  const provider = rawProvider === 'smtp' ? 'smtp' : 'brevo';

  const brevoApiKey = clean(process.env.BREVO_API_KEY);
  const hasValidBrevoKey =
    Boolean(brevoApiKey) && !PLACEHOLDER_VALUES.has(brevoApiKey.toLowerCase());

  // SMTP config (optional fallback provider)
  const smtpHost = clean(process.env.SMTP_HOST) || clean(process.env.EMAIL_HOST) || 'smtp.gmail.com';
  const rawPort = clean(process.env.SMTP_PORT) || clean(process.env.EMAIL_PORT) || '587';
  const smtpPort = parseInt(rawPort, 10) || 587;
  const smtpUser = clean(process.env.SMTP_USER) || clean(process.env.EMAIL_USER);
  const rawPass = process.env.SMTP_PASS || process.env.EMAIL_PASSWORD || '';
  const smtpPass = String(rawPass).replace(/\s+/g, '').trim();
  const secureEnv = clean(process.env.SMTP_SECURE || process.env.EMAIL_SECURE).toLowerCase();
  const smtpSecure = smtpPort === 465 || secureEnv === 'true';

  const hasValidSmtpUser = Boolean(smtpUser) && !PLACEHOLDER_VALUES.has(smtpUser.toLowerCase());
  const hasValidSmtpPass = Boolean(smtpPass) && !PLACEHOLDER_VALUES.has(smtpPass.toLowerCase());
  const isSmtpConfigured = Boolean(smtpHost) && hasValidSmtpUser && hasValidSmtpPass;

  // Sender & Reply-To
  const fromName = clean(process.env.EMAIL_FROM_NAME) || libraryName || 'SR Library';
  const rawFrom = clean(process.env.EMAIL_FROM) || clean(process.env.SMTP_FROM);
  const parsedFrom = parseEmailAddress(rawFrom, fromName);
  const defaultSenderEmail = provider === 'brevo' ? 'noreply@srlibrary.co.in' : smtpUser;
  const fromEmail = parsedFrom.email && parsedFrom.email.includes('@')
    ? parsedFrom.email
    : defaultSenderEmail;
  const from = fromEmail ? `"${parsedFrom.name || fromName}" <${fromEmail}>` : '';

  const rawReplyTo = clean(process.env.EMAIL_REPLY_TO);
  const parsedReplyTo = parseEmailAddress(rawReplyTo, fromName);
  const replyTo = parsedReplyTo.email && parsedReplyTo.email.includes('@')
    ? parsedReplyTo.email
    : '';

  return {
    envPath,
    libraryName,
    provider,
    fromName: parsedFrom.name || fromName,
    fromEmail,
    from,
    replyTo,
    brevo: {
      apiKey: brevoApiKey,
      isConfigured: hasValidBrevoKey,
      apiBaseUrl: 'https://api.brevo.com/v3',
    },
    smtp: {
      host: smtpHost,
      port: smtpPort,
      secure: smtpSecure,
      user: smtpUser,
      pass: smtpPass,
      isConfigured: isSmtpConfigured,
    },
    isConfigured: provider === 'brevo' ? hasValidBrevoKey : isSmtpConfigured,
  };
};

// Backward-compatible helper for any callers expecting getSmtpConfig()
const getSmtpConfig = () => {
  const cfg = getEmailConfig();
  return {
    envPath: cfg.envPath,
    libraryName: cfg.libraryName,
    host: cfg.smtp.host,
    port: cfg.smtp.port,
    secure: cfg.smtp.secure,
    user: cfg.smtp.user,
    pass: cfg.smtp.pass,
    from: cfg.from,
    fromName: cfg.fromName,
    replyTo: cfg.replyTo || cfg.smtp.user || 'srselfstudyzone@gmail.com',
    isConfigured: cfg.smtp.isConfigured,
  };
};

module.exports = {
  envPath,
  getEmailConfig,
  getSmtpConfig,
};
