const path = require('path');
const dotenv = require('dotenv');

// Load .env from project root without overwriting already-set hosting/production env vars
const envPath = path.resolve(__dirname, '..', '.env');
dotenv.config({ path: envPath });

const PLACEHOLDER_VALUES = new Set([
  '',
  'your_email@gmail.com',
  'your_gmail_app_password',
  'your_app_password',
  'your-app-password',
  'changeme',
]);

const clean = (val) => (typeof val === 'string' ? val.trim() : '');

const getSmtpConfig = () => {
  const libraryName = clean(process.env.LIBRARY_NAME) || 'SR Library';
  const host = clean(process.env.SMTP_HOST) || clean(process.env.EMAIL_HOST) || 'smtp.gmail.com';
  const rawPort = clean(process.env.SMTP_PORT) || clean(process.env.EMAIL_PORT) || '587';
  const port = parseInt(rawPort, 10) || 587;
  const user = clean(process.env.SMTP_USER) || clean(process.env.EMAIL_USER);
  const rawPass = process.env.SMTP_PASS || process.env.EMAIL_PASSWORD || '';
  const pass = String(rawPass).replace(/\s+/g, '').trim();
  const fromRaw = clean(process.env.SMTP_FROM) || clean(process.env.EMAIL_FROM);
  const fromName = clean(process.env.EMAIL_FROM_NAME) || `${libraryName} Management`;
  const replyTo = clean(process.env.EMAIL_REPLY_TO) || user || 'srselfstudyzone@gmail.com';
  const secureEnv = clean(process.env.SMTP_SECURE || process.env.EMAIL_SECURE).toLowerCase();
  const secure = port === 465 || secureEnv === 'true';

  let from = '';
  if (fromRaw && fromRaw.includes('@')) {
    from = fromRaw.includes('<') ? fromRaw : `"${fromName}" <${fromRaw}>`;
  } else if (user) {
    from = `"${fromName}" <${user}>`;
  }

  const hasValidHost = Boolean(host);
  const hasValidUser = Boolean(user) && !PLACEHOLDER_VALUES.has(user.toLowerCase());
  const hasValidPass = Boolean(pass) && !PLACEHOLDER_VALUES.has(pass.toLowerCase());

  return {
    envPath,
    libraryName,
    host,
    port,
    secure,
    user,
    pass,
    from,
    fromName,
    replyTo,
    isConfigured: hasValidHost && hasValidUser && hasValidPass,
  };
};

module.exports = {
  envPath,
  getSmtpConfig,
};
