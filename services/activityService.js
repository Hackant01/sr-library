const ActivityLog = require('../models/ActivityLog');

const logActivity = async ({
  req = null,
  admin = null,
  action,
  entityType = 'system',
  entityId = '',
  entityLabel = '',
  details = '',
  meta = {},
}) => {
  try {
    const actor = admin || req?.admin || null;
    const ipAddress = req
      ? String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim()
      : '';

    await ActivityLog.create({
      admin: actor?._id || null,
      adminName: actor?.name || 'System',
      adminEmail: actor?.email || '',
      adminRole: actor?.role || '',
      action,
      entityType,
      entityId: entityId ? String(entityId) : '',
      entityLabel,
      details,
      meta,
      ipAddress,
    });
  } catch (err) {
    console.warn('⚠️ ActivityLog write skipped:', err.message);
  }
};

module.exports = { logActivity };
