const crypto = require('crypto');
const axios = require('axios');
const sharp = require('sharp');

const MAX_PHOTO_BYTES = 2 * 1024 * 1024; // 2 MB

/**
 * Validates actual image magic bytes for JPG, PNG, and WEBP.
 */
function detectImageMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'png';
  }
  // WEBP: RIFF....WEBP
  if (
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'webp';
  }
  return null;
}

async function uploadToCloudinaryIfConfigured(webpBuffer) {
  const rawUrl = (process.env.CLOUDINARY_URL || '').trim();
  if (!rawUrl || !rawUrl.startsWith('cloudinary://')) return null;

  try {
    const parsed = new URL(rawUrl);
    const cloudName = parsed.hostname;
    const apiKey = decodeURIComponent(parsed.username);
    const apiSecret = decodeURIComponent(parsed.password);
    if (!cloudName || !apiKey || !apiSecret) return null;

    const timestamp = Math.floor(Date.now() / 1000);
    const folder = 'sr_library/admins';
    const sigBase = `folder=${folder}&timestamp=${timestamp}${apiSecret}`;
    const signature = crypto.createHash('sha1').update(sigBase).digest('hex');

    const dataUri = `data:image/webp;base64,${webpBuffer.toString('base64')}`;
    const form = new URLSearchParams();
    form.append('file', dataUri);
    form.append('api_key', apiKey);
    form.append('timestamp', String(timestamp));
    form.append('folder', folder);
    form.append('signature', signature);

    const res = await axios.post(
      `https://api.cloudinary.com/v1_1/${cloudName}/image/upload`,
      form.toString(),
      {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 15000,
      }
    );
    if (res.data?.secure_url) return res.data.secure_url;
  } catch (err) {
    console.warn('⚠️ Cloudinary upload failed, falling back to MongoDB storage:', err.message);
  }
  return null;
}

/**
 * Validates and compresses an admin profile photo to 300x300 square WebP.
 * Never writes to local ephemeral disk; stores in Cloudinary if configured or MongoDB data URI.
 */
async function processAdminProfilePhoto(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('Empty image file received.');
  }
  if (buffer.length > MAX_PHOTO_BYTES) {
    throw new Error('Profile photo exceeds the 2 MB maximum size limit.');
  }

  const magicType = detectImageMagic(buffer);
  if (!magicType) {
    throw new Error('Invalid image file. Only genuine JPG, PNG, or WebP images are allowed.');
  }

  const meta = await sharp(buffer).metadata();
  if (!['jpeg', 'png', 'webp'].includes(String(meta.format || '').toLowerCase())) {
    throw new Error('Unsupported image format. Please upload JPG, PNG, or WebP.');
  }

  const squareWebp = await sharp(buffer)
    .rotate()
    .resize(300, 300, { fit: 'cover', position: 'centre' })
    .webp({ quality: 82 })
    .toBuffer();

  const cloudinaryUrl = await uploadToCloudinaryIfConfigured(squareWebp);
  if (cloudinaryUrl) {
    return cloudinaryUrl;
  }

  return `data:image/webp;base64,${squareWebp.toString('base64')}`;
}

module.exports = {
  MAX_PHOTO_BYTES,
  detectImageMagic,
  processAdminProfilePhoto,
};
