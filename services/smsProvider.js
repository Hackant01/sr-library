const axios = require('axios');

const getSmsConfig = () => {
  const raw = (process.env.SMS_PROVIDER || 'none').trim().toLowerCase();
  const provider = ['none', 'fast2sms', 'msg91'].includes(raw) ? raw : 'none';
  return {
    provider,
    fast2smsApiKey: (process.env.FAST2SMS_API_KEY || '').trim(),
    msg91AuthKey: (process.env.MSG91_AUTH_KEY || '').trim(),
    msg91TemplateId: (process.env.MSG91_TEMPLATE_ID || '').trim(),
  };
};

/**
 * Optional SMS OTP provider abstraction.
 * Default SMS_PROVIDER=none (Email OTP only).
 */
const sendOtpSms = async (mobile, otp, studentName = 'Student') => {
  const cfg = getSmsConfig();
  const cleanMobile = String(mobile || '').replace(/\D/g, '').slice(-10);

  if (!cleanMobile || cleanMobile.length !== 10) {
    return { sent: false, skipped: true, provider: cfg.provider, reason: 'Invalid mobile number' };
  }

  if (cfg.provider === 'none') {
    return { sent: false, skipped: true, provider: 'none' };
  }

  if (cfg.provider === 'fast2sms') {
    if (!cfg.fast2smsApiKey) {
      return { sent: false, skipped: true, provider: 'fast2sms', reason: 'FAST2SMS_API_KEY not set' };
    }
    try {
      const res = await axios.post(
        'https://www.fast2sms.com/dev/bulkV2',
        {
          route: 'otp',
          variables_values: String(otp),
          numbers: cleanMobile,
        },
        {
          headers: {
            authorization: cfg.fast2smsApiKey,
            'Content-Type': 'application/json',
          },
          timeout: 10000,
        }
      );
      return { sent: Boolean(res.data?.return), provider: 'fast2sms', response: res.data };
    } catch (err) {
      console.warn('⚠️ [SMS:fast2sms] Failed:', err.message);
      return { sent: false, provider: 'fast2sms', error: err.message };
    }
  }

  if (cfg.provider === 'msg91') {
    if (!cfg.msg91AuthKey || !cfg.msg91TemplateId) {
      return { sent: false, skipped: true, provider: 'msg91', reason: 'MSG91_AUTH_KEY or MSG91_TEMPLATE_ID not set' };
    }
    try {
      const res = await axios.post(
        'https://control.msg91.com/api/v5/otp',
        {
          template_id: cfg.msg91TemplateId,
          mobile: `91${cleanMobile}`,
          otp: String(otp),
          name: studentName,
        },
        {
          headers: {
            authkey: cfg.msg91AuthKey,
            'Content-Type': 'application/json',
          },
          timeout: 10000,
        }
      );
      return { sent: res.data?.type === 'success', provider: 'msg91', response: res.data };
    } catch (err) {
      console.warn('⚠️ [SMS:msg91] Failed:', err.message);
      return { sent: false, provider: 'msg91', error: err.message };
    }
  }

  return { sent: false, skipped: true, provider: cfg.provider };
};

module.exports = {
  getSmsConfig,
  sendOtpSms,
};
