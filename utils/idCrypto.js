const crypto = require('crypto');

const PREFIX = 'enc:v1:';

const getEncryptionKey = () => {
  const secret = process.env.ID_ENCRYPTION_KEY || process.env.JWT_SECRET || 'sr_library_default_id_key_2026';
  return crypto.createHash('sha256').update(String(secret)).digest();
};

const extractIdLast4 = (value) => {
  const clean = String(value || '').replace(/\s+/g, '').trim();
  if (!clean) return '';
  return clean.slice(-4);
};

const encryptIdProof = (plainValue) => {
  const clean = String(plainValue || '').trim();
  if (!clean) return '';
  if (clean.startsWith(PREFIX)) return clean;
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
};

const decryptIdProof = (storedValue) => {
  const raw = String(storedValue || '').trim();
  if (!raw) return '';
  if (!raw.startsWith(PREFIX)) return raw;
  try {
    const parts = raw.slice(PREFIX.length).split(':');
    if (parts.length !== 3) return '';
    const [ivHex, tagHex, dataHex] = parts;
    const key = getEncryptionKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(dataHex, 'hex')),
      decipher.final(),
    ]);
    return decrypted.toString('utf8');
  } catch (_) {
    return '';
  }
};

const maskIdProof = (storedValue, last4Hint = '') => {
  const decrypted = decryptIdProof(storedValue);
  const clean = decrypted.replace(/\s+/g, '');
  const last4 = clean ? clean.slice(-4) : String(last4Hint || '').trim().slice(-4);
  if (!last4) return '';
  const maskLen = Math.max(4, clean.length ? clean.length - 4 : 8);
  return 'X'.repeat(Math.min(12, maskLen)) + last4;
};

module.exports = {
  encryptIdProof,
  decryptIdProof,
  maskIdProof,
  extractIdLast4,
};
