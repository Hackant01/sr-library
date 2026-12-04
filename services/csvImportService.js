const crypto = require('crypto');
const mongoose = require('mongoose');
const Student = require('../models/Student');
const Booking = require('../models/Booking');
const Payment = require('../models/Payment');
const Plan = require('../models/Plan');
const ActivityLog = require('../models/ActivityLog');
const { reserveStudentIds, peekNextStudentIds } = require('../utils/generateStudentId');
const { encryptIdProof, extractIdLast4 } = require('../utils/idCrypto');
const { sendWelcomeEmail } = require('./emailService');

// In-memory staging cache for Dry Run previews (NEVER writes to MongoDB during Dry Run)
const previewCache = new Map();
const PREVIEW_TTL_MS = 30 * 60 * 1000;

function cleanupExpiredPreviews() {
  const now = Date.now();
  for (const [token, entry] of previewCache.entries()) {
    if (now - entry.createdAt > PREVIEW_TTL_MS) {
      previewCache.delete(token);
    }
  }
}

/**
 * Pure RFC-4180 CSV parser supporting quoted commas, newlines, escaped "" quotes, and BOM.
 */
function parseCsvText(rawText) {
  const text = String(rawText || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      row.push(field.trim());
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field.trim());
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field.trim());
    if (row.some((c) => c !== '')) rows.push(row);
  }

  if (rows.length === 0) return { headers: [], records: [] };
  const headers = rows[0].map((h) => h.trim());
  const records = rows.slice(1).map((vals, idx) => {
    const obj = { __rowNumber: idx + 2 };
    headers.forEach((h, colIdx) => {
      obj[h] = vals[colIdx] !== undefined ? vals[colIdx].trim() : '';
    });
    return obj;
  });
  return { headers, records };
}

function normalizeHeaderKey(h) {
  return String(h || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function getField(row, candidates) {
  const keys = Object.keys(row);
  for (const cand of candidates) {
    if (row[cand] !== undefined) return String(row[cand]).trim();
  }
  const candNorms = candidates.map(normalizeHeaderKey);
  for (const k of keys) {
    if (candNorms.includes(normalizeHeaderKey(k))) {
      return String(row[k]).trim();
    }
  }
  return '';
}

/**
 * Strictly parses DD/MM/YYYY or DD/MM/YYYY HH:MM:SS (never US MM/DD/YYYY).
 */
function parseIndianDate(raw, { isDob = false, isPlanDate = true } = {}) {
  const clean = String(raw || '').trim();
  if (!clean) return { empty: true, valid: false, isOdd: false, date: null, raw: '' };

  const match = clean.match(
    /^(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{2,4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?)?$/i
  );
  if (!match) {
    return { empty: false, valid: false, isOdd: true, date: null, raw: clean, reason: `Invalid DD/MM/YYYY date format "${clean}"` };
  }

  const day = parseInt(match[1], 10);
  const month = parseInt(match[2], 10);
  let year = parseInt(match[3], 10);
  if (year < 100) year += year >= 50 ? 1900 : 2000;

  let hour = match[4] ? parseInt(match[4], 10) : 0;
  const minute = match[5] ? parseInt(match[5], 10) : 0;
  const second = match[6] ? parseInt(match[6], 10) : 0;
  const ampm = (match[7] || '').toUpperCase();
  if (ampm === 'PM' && hour < 12) hour += 12;
  if (ampm === 'AM' && hour === 12) hour = 0;

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return { empty: false, valid: false, isOdd: true, date: null, raw: clean, reason: `Impossible DD/MM/YYYY calendar value "${clean}"` };
  }

  // Construct UTC normalized date at exact Y-M-D so timezone shifts do not flip calendar date
  const dt = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return { empty: false, valid: false, isOdd: true, date: null, raw: clean, reason: `Non-existent date "${clean}"` };
  }

  const currentYear = new Date().getUTCFullYear();
  if (isDob) {
    if (year < 1945 || year > currentYear - 5) {
      return { empty: false, valid: true, isOdd: true, date: dt, raw: clean, reason: `Odd birth year (${year}) in "${clean}"` };
    }
  } else if (isPlanDate) {
    if (year < 2020 || year > currentYear + 2) {
      return { empty: false, valid: true, isOdd: true, date: dt, raw: clean, reason: `Odd/likely typo year (${year}) in "${clean}"` };
    }
  }

  return { empty: false, valid: true, isOdd: false, date: dt, raw: clean, reason: '' };
}

function normalizeMobile(raw) {
  const str = String(raw || '').trim();
  if (!str) return { empty: true, valid: false, mobile: '', raw: '' };
  let digits = str.replace(/\D/g, '');
  if (digits.length > 10 && digits.startsWith('91')) {
    digits = digits.slice(2);
  }
  while (digits.length > 10 && digits.startsWith('0')) {
    digits = digits.slice(1);
  }
  const valid = /^[6-9]\d{9}$/.test(digits);
  return {
    empty: false,
    valid,
    mobile: valid ? digits : '',
    raw: str,
  };
}

function toTitleCase(raw) {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const lettersOnly = clean.replace(/[^A-Za-z]/g, '');
  const isAllCapsOrLower =
    lettersOnly.length >= 2 && (clean === clean.toUpperCase() || clean === clean.toLowerCase());

  if (!isAllCapsOrLower) {
    // Still capitalize first letter cleanly while preserving intentional mixed casing
    return clean
      .split(' ')
      .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ''))
      .join(' ');
  }

  return clean
    .toLowerCase()
    .split(' ')
    .map((word) => word.replace(/(^|['-])([a-z])/g, (_, sep, ch) => sep + ch.toUpperCase()))
    .join(' ');
}

function normalizeEmail(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  if (!clean || ['na', 'n/a', 'none', 'nil', '-', '--'].includes(clean)) {
    return { empty: true, valid: true, email: '' };
  }
  const valid = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(clean);
  return { empty: false, valid, email: valid ? clean : '', raw: clean };
}

function normalizeGender(raw) {
  const g = String(raw || '').trim().toLowerCase();
  if (!g) return '';
  if (g.startsWith('f') || g.includes('girl') || g.includes('woman')) return 'female';
  if (g.startsWith('m') || g.includes('boy') || g.includes('man')) return 'male';
  return 'other';
}

function parseSlotDuration(monthRaw, subPlanRaw) {
  const raw = String(monthRaw || subPlanRaw || '').trim();
  if (!raw) return { durationDays: 30, durationLabel: '1 Month' };
  const lower = raw.toLowerCase();
  const numMatch = lower.match(/(\d+)/);
  const num = numMatch ? parseInt(numMatch[1], 10) : 1;

  if (lower.includes('year')) {
    const yrs = Math.max(1, num);
    return { durationDays: yrs * 365, durationLabel: `${yrs} Year${yrs > 1 ? 's' : ''}` };
  }
  if (lower.includes('day')) {
    const days = Math.max(1, num);
    return { durationDays: days, durationLabel: `${days} Day${days > 1 ? 's' : ''}` };
  }
  const months = Math.max(1, num);
  return { durationDays: months * 30, durationLabel: `${months} Month${months > 1 ? 's' : ''}` };
}

function normalizeSlotName(raw) {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!clean) return 'Full Day Reserved';
  return toTitleCase(clean);
}

function parseFeesAndStatus(feeStatusRaw, feesRaw) {
  const statusClean = String(feeStatusRaw || '').trim().toLowerCase();
  const feesOriginal = String(feesRaw || '').trim();
  const feesClean = feesOriginal.replace(/[₹,\s]/g, '').replace(/^rs\.?/i, '');
  const isPlainNumber = /^\d+(?:\.\d{1,2})?$/.test(feesClean);
  const numericAmount = isPlainNumber ? Math.round(Number(feesClean) * 100) / 100 : null;

  const isPaid = /\bpaid\b|^done$|^yes$|^ok$/i.test(statusClean);
  const isDue = /\bdue\b|\bpending\b|\bunpaid\b/i.test(statusClean);

  if (!isPlainNumber || (!isPaid && !isDue)) {
    return {
      status: 'needs_review',
      amount: numericAmount || 0,
      rawFees: feesOriginal,
      rawStatus: feeStatusRaw,
      reason: !isPlainNumber
        ? `Non-numeric Fees "${feesOriginal || '(blank)'}"`
        : `Unrecognized Fee Status "${feeStatusRaw || '(blank)'}"`,
    };
  }

  return {
    status: isPaid ? 'paid' : 'due',
    amount: numericAmount,
    rawFees: feesOriginal,
    rawStatus: feeStatusRaw,
    reason: '',
  };
}

function levenshtein(a, b) {
  const s1 = a.toLowerCase().trim();
  const s2 = b.toLowerCase().trim();
  if (!s1.length) return s2.length;
  if (!s2.length) return s1.length;
  const dp = Array.from({ length: s1.length + 1 }, () => new Array(s2.length + 1).fill(0));
  for (let i = 0; i <= s1.length; i++) dp[i][0] = i;
  for (let j = 0; j <= s2.length; j++) dp[0][j] = j;
  for (let i = 1; i <= s1.length; i++) {
    for (let j = 1; j <= s2.length; j++) {
      const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[s1.length][s2.length];
}

function nameSimilarity(a, b) {
  const n1 = String(a || '').toLowerCase().replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const n2 = String(b || '').toLowerCase().replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!n1 || !n2) return 0;
  if (n1 === n2) return 1;
  const maxLen = Math.max(n1.length, n2.length);
  const levScore = 1 - levenshtein(n1, n2) / maxLen;
  const t1 = new Set(n1.split(' ').filter((w) => w.length > 1));
  const t2 = new Set(n2.split(' ').filter((w) => w.length > 1));
  let overlap = 0;
  t1.forEach((w) => { if (t2.has(w)) overlap += 1; });
  const tokenScore = t1.size + t2.size > 0 ? (2 * overlap) / (t1.size + t2.size) : 0;
  return Math.max(levScore, tokenScore);
}

function findBestFuzzyMatch(targetName, candidates) {
  let best = null;
  for (const c of candidates) {
    const score = nameSimilarity(targetName, c.fullName || c.name);
    if (score >= 0.58 && (!best || score > best.score)) {
      best = {
        name: c.fullName || c.name,
        mobile: c.mobile,
        source: c.source || 'file1',
        score: Math.round(score * 100),
      };
    }
  }
  return best;
}

function csvEscape(val) {
  const s = String(val ?? '');
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/**
 * Ensures Student.email index in MongoDB is sparse so imported students without email do not collide.
 */
async function ensureSparseEmailIndex() {
  try {
    const indexes = await Student.collection.indexes();
    const emailIdx = indexes.find((idx) => idx.name === 'email_1');
    if (emailIdx && !emailIdx.sparse) {
      await Student.collection.dropIndex('email_1');
      await Student.syncIndexes();
    }
  } catch (err) {
    console.warn('⚠️ Index check warning:', err.message);
  }
}

/**
 * DRY RUN (Read-only): parses both CSVs, validates all rules, and produces full preview report.
 * Writes NOTHING to MongoDB.
 */
async function runImportDryRun(file1Buffer, file2Buffer, adminId) {
  cleanupExpiredPreviews();

  const file1 = parseCsvText(file1Buffer.toString('utf8'));
  const file2 = parseCsvText(file2Buffer.toString('utf8'));

  if (file1.records.length === 0) {
    throw new Error('File 1 (Registration responses CSV) contains no data rows.');
  }

  const [existingStudents, existingPlans] = await Promise.all([
    Student.find({}, 'studentId fullName mobile email accountStatus').lean(),
    Plan.find({ isArchived: { $ne: true } }).lean(),
  ]);

  const existingMobileMap = new Map();
  const existingEmailSet = new Set();
  for (const s of existingStudents) {
    const m = normalizeMobile(s.mobile);
    if (m.valid) existingMobileMap.set(m.mobile, s);
    else if (s.mobile) existingMobileMap.set(String(s.mobile).trim(), s);
    if (s.email) existingEmailSet.add(String(s.email).toLowerCase().trim());
  }

  const existingPlanMap = new Map();
  for (const p of existingPlans) {
    const key = `${normalizeSlotName(p.slotLabel || p.name).toLowerCase()}::${p.durationDays}`;
    existingPlanMap.set(key, p);
  }

  // Parse File 2 first into mobile map
  const file2ByMobile = new Map();
  const invalidFile2Mobiles = [];
  const file2Duplicates = [];

  for (const row of file2.records) {
    const name = toTitleCase(getField(row, ['Name', 'Full Name', 'Student Name']));
    const mob = normalizeMobile(getField(row, ['Number', 'Mobile', 'Phone', 'Contact Number']));
    const joiningDt = parseIndianDate(getField(row, ['Joining Date', 'Joining date']), { isDob: false, isPlanDate: true });
    const monthStr = getField(row, ['month', 'Month', 'Duration']);
    const startDt = parseIndianDate(getField(row, ['Date Start', 'Start Date']), { isDob: false, isPlanDate: true });
    const endDt = parseIndianDate(getField(row, ['Date End', 'End Date']), { isDob: false, isPlanDate: true });
    const feeStatusRaw = getField(row, ['Fee Status', 'Payment Status', 'Status']);
    const feesRaw = getField(row, ['Fees', 'Fee', 'Amount']);
    const parsedFees = parseFeesAndStatus(feeStatusRaw, feesRaw);

    const parsedF2 = {
      rowNumber: row.__rowNumber,
      name,
      mobileRaw: getField(row, ['Number', 'Mobile', 'Phone', 'Contact Number']),
      mobile: mob.mobile,
      joiningDt,
      monthStr,
      startDt,
      endDt,
      feeStatusRaw,
      feesRaw,
      parsedFees,
      matched: false,
    };

    if (!mob.valid) {
      invalidFile2Mobiles.push({
        source: 'File 2',
        rowNumber: row.__rowNumber,
        name: name || '-',
        rawMobile: parsedF2.mobileRaw || '(blank)',
      });
      continue;
    }

    if (file2ByMobile.has(mob.mobile)) {
      file2Duplicates.push({
        rowNumber: row.__rowNumber,
        mobile: mob.mobile,
        name,
        existingName: file2ByMobile.get(mob.mobile).name,
      });
      continue;
    }

    file2ByMobile.set(mob.mobile, parsedF2);
  }

  // Process File 1
  const seenFile1ByMobile = new Map();
  const candidatesForFuzzy = existingStudents.map((s) => ({ fullName: s.fullName, mobile: s.mobile, source: 'database' }));

  const report = {
    totalFile1Rows: file1.records.length,
    totalFile2Rows: file2.records.length,
    studentsToCreateCount: 0,
    matchedCount: 0,
    unmatchedFile2: [],
    duplicatesSkipped: [],
    duplicateMobilesInFile1: [],
    invalidMobiles: [...invalidFile2Mobiles],
    invalidEmails: [],
    invalidOrOddDates: [],
    missingEmailRows: [],
    missingEmergencyRows: [],
    missingIdProofRows: [],
    needsReviewRows: [],
    newPlansToCreate: [],
    expectedCounts: {
      active: 0,
      inactive: 0,
      expired: 0,
      paid: 0,
      due: 0,
      needsReview: 0,
      withoutEmail: 0,
    },
    expectedTotalRevenue: 0,
    expectedPendingDues: 0,
    previewRows: [],
  };

  const pendingPlanKeys = new Map();
  const toCreateList = [];

  for (let idx = 0; idx < file1.records.length; idx += 1) {
    const row = file1.records[idx];
    const rowNum = row.__rowNumber;
    const rawName = getField(row, ['Full Name', 'Name']);
    const fullName = toTitleCase(rawName);
    const parentName = toTitleCase(getField(row, ['Parent/Guardian Name', 'Parent Name', 'Guardian Name']));
    const dobParsed = parseIndianDate(getField(row, ['Date of Birth', 'DOB']), { isDob: true, isPlanDate: false });
    const gender = normalizeGender(getField(row, ['Gender']));
    const address = getField(row, ['Address', 'Residential Address']);
    const mobileRaw = getField(row, ['Contact Number', 'Mobile', 'Phone', 'Number']);
    const mob = normalizeMobile(mobileRaw);
    const emergencyRaw = getField(row, ['Emergency Contact Number', 'Emergency Contact']);
    const emergMob = normalizeMobile(emergencyRaw);
    const emailRaw = getField(row, ['Email Address', 'Email']);
    const emailParsed = normalizeEmail(emailRaw);
    const idProofRaw = getField(row, ['ID Proof (Aadhar Card No)', 'ID Proof', 'Aadhar Card No', 'ID Proof Number']);
    const educationLevel = getField(row, ['Education Level', 'Education']);
    const preparingFor = getField(row, ['Preparing For', 'Exam']);
    const slotRaw = getField(row, ['Membership Slots', 'Membership Slot', 'Slot']);
    const subPlanRaw = getField(row, ['Subscription Plan', 'Plan']);
    const joinRaw = getField(row, ['Joining date', 'Joining Date']);
    const joinParsed = parseIndianDate(joinRaw, { isDob: false, isPlanDate: true });
    const tsRaw = getField(row, ['Timestamp', 'Submitted At']);
    const tsParsed = parseIndianDate(tsRaw, { isDob: false, isPlanDate: true });

    if (!mob.valid) {
      report.invalidMobiles.push({
        source: 'File 1',
        rowNumber: rowNum,
        name: fullName || '(blank)',
        rawMobile: mobileRaw || '(blank)',
      });
      report.needsReviewRows.push({
        rowNumber: rowNum,
        name: fullName || '(blank)',
        mobile: mobileRaw || '(blank)',
        reason: 'Invalid or missing 10-digit mobile number (must start with 6-9)',
      });
      continue;
    }

    candidatesForFuzzy.push({ fullName, mobile: mob.mobile, source: 'file1' });

    // Check internal File 1 duplicates
    if (seenFile1ByMobile.has(mob.mobile)) {
      const prev = seenFile1ByMobile.get(mob.mobile);
      if (prev.fullName.toLowerCase() !== fullName.toLowerCase()) {
        report.duplicateMobilesInFile1.push({
          rowNumber: rowNum,
          mobile: mob.mobile,
          name: fullName,
          firstRowNumber: prev.rowNumber,
          firstName: prev.fullName,
        });
        report.needsReviewRows.push({
          rowNumber: rowNum,
          name: fullName,
          mobile: mob.mobile,
          reason: `Same mobile as File 1 row ${prev.rowNumber} ("${prev.fullName}") with different name`,
        });
      } else {
        report.duplicatesSkipped.push({
          source: 'File 1 duplicate',
          rowNumber: rowNum,
          name: fullName,
          mobile: mob.mobile,
          reason: `Duplicate entry in File 1 (first seen row ${prev.rowNumber})`,
        });
      }
      continue;
    }

    seenFile1ByMobile.set(mob.mobile, { rowNumber: rowNum, fullName });

    // Check File 2 match even if existing in DB (remember NEVER mutate existing DB students!)
    const f2Match = file2ByMobile.get(mob.mobile) || null;
    if (f2Match) f2Match.matched = true;

    // Check DB duplicate (mobile or valid email)
    if (existingMobileMap.has(mob.mobile)) {
      const existing = existingMobileMap.get(mob.mobile);
      report.duplicatesSkipped.push({
        source: 'Already in DB (mobile)',
        rowNumber: rowNum,
        name: fullName,
        mobile: mob.mobile,
        existingId: existing.studentId || '',
        reason: `Matches existing database student "${existing.fullName}" (${existing.studentId || 'No ID'}) — left untouched`,
      });
      continue;
    }

    if (emailParsed.valid && !emailParsed.empty && existingEmailSet.has(emailParsed.email)) {
      report.duplicatesSkipped.push({
        source: 'Already in DB (email)',
        rowNumber: rowNum,
        name: fullName,
        mobile: mob.mobile,
        reason: `Email ${emailParsed.email} already exists in database — left untouched`,
      });
      continue;
    }

    // Track missing optional fields & odd dates
    if (emailParsed.empty || !emailParsed.valid) {
      if (!emailParsed.valid) {
        report.invalidEmails.push({
          rowNumber: rowNum,
          name: fullName,
          mobile: mob.mobile,
          rawEmail: emailRaw,
        });
        report.needsReviewRows.push({
          rowNumber: rowNum,
          name: fullName,
          mobile: mob.mobile,
          reason: `Malformed email "${emailRaw}" (imported without email)`,
        });
      } else {
        report.missingEmailRows.push({ rowNumber: rowNum, name: fullName, mobile: mob.mobile });
      }
    }

    if (!emergencyRaw) {
      report.missingEmergencyRows.push({ rowNumber: rowNum, name: fullName, mobile: mob.mobile });
    }
    if (!idProofRaw) {
      report.missingIdProofRows.push({ rowNumber: rowNum, name: fullName, mobile: mob.mobile });
    }

    const rowFlags = [];
    if (!dobParsed.empty && (!dobParsed.valid || dobParsed.isOdd)) {
      report.invalidOrOddDates.push({ rowNumber: rowNum, name: fullName, mobile: mob.mobile, field: 'Date of Birth', raw: dobParsed.raw, reason: dobParsed.reason });
      rowFlags.push(dobParsed.reason);
    }
    if (!tsParsed.empty && (!tsParsed.valid || tsParsed.isOdd)) {
      report.invalidOrOddDates.push({ rowNumber: rowNum, name: fullName, mobile: mob.mobile, field: 'Timestamp', raw: tsParsed.raw, reason: tsParsed.reason });
      rowFlags.push(tsParsed.reason);
    }
    if (!joinParsed.empty && (!joinParsed.valid || joinParsed.isOdd)) {
      report.invalidOrOddDates.push({ rowNumber: rowNum, name: fullName, mobile: mob.mobile, field: 'File 1 Joining date', raw: joinParsed.raw, reason: joinParsed.reason });
      rowFlags.push(joinParsed.reason);
    }

    // Effective joining date (prefer File 2 Joining Date when valid, else File 1 Joining date, else Timestamp)
    let effectiveJoiningDate = new Date();
    if (f2Match && !f2Match.joiningDt.empty && f2Match.joiningDt.valid) {
      if (f2Match.joiningDt.isOdd) {
        report.invalidOrOddDates.push({ rowNumber: f2Match.rowNumber, name: fullName, mobile: mob.mobile, field: 'File 2 Joining Date', raw: f2Match.joiningDt.raw, reason: f2Match.joiningDt.reason });
        rowFlags.push(f2Match.joiningDt.reason);
      } else {
        effectiveJoiningDate = f2Match.joiningDt.date;
      }
    } else if (joinParsed.valid && !joinParsed.isOdd) {
      effectiveJoiningDate = joinParsed.date;
    } else if (tsParsed.valid && !tsParsed.isOdd) {
      effectiveJoiningDate = tsParsed.date;
    }

    const todayStartUtc = new Date();
    todayStartUtc.setUTCHours(0, 0, 0, 0);

    const slotLabel = normalizeSlotName(slotRaw);
    let accountStatus = 'inactive';
    const approvalStatus = 'approved';
    let bookingData = null;
    let paymentData = null;
    let planToUse = null;
    let notes = '';

    if (f2Match) {
      report.matchedCount += 1;
      const startDt = f2Match.startDt;
      const endDt = f2Match.endDt;

      if (!startDt.empty && (!startDt.valid || startDt.isOdd)) {
        report.invalidOrOddDates.push({ rowNumber: f2Match.rowNumber, name: fullName, mobile: mob.mobile, field: 'Date Start', raw: startDt.raw, reason: startDt.reason });
        rowFlags.push(startDt.reason);
      }
      if (!endDt.empty && (!endDt.valid || endDt.isOdd)) {
        report.invalidOrOddDates.push({ rowNumber: f2Match.rowNumber, name: fullName, mobile: mob.mobile, field: 'Date End', raw: endDt.raw, reason: endDt.reason });
        rowFlags.push(endDt.reason);
      }

      const { durationDays, durationLabel } = parseSlotDuration(f2Match.monthStr, subPlanRaw);
      const planKey = `${slotLabel.toLowerCase()}::${durationDays}`;
      const matchedPlan = existingPlanMap.get(planKey);
      if (matchedPlan) {
        planToUse = matchedPlan;
      } else if (pendingPlanKeys.has(planKey)) {
        planToUse = pendingPlanKeys.get(planKey);
      } else {
        const newPlanSpec = {
          tempKey: planKey,
          name: `${slotLabel} - ${durationLabel}`,
          durationDays,
          durationLabel,
          slotLabel,
          price: 0,
          isActive: false,
        };
        pendingPlanKeys.set(planKey, newPlanSpec);
        report.newPlansToCreate.push(newPlanSpec);
        planToUse = newPlanSpec;
      }

      const hasValidEnd = endDt.valid && endDt.date;
      const isCurrentOrFuture = hasValidEnd && endDt.date.getTime() >= todayStartUtc.getTime();

      if (isCurrentOrFuture) {
        accountStatus = 'active';
        report.expectedCounts.active += 1;
        bookingData = {
          startDate: startDt.valid ? startDt.date : effectiveJoiningDate,
          endDate: endDt.date,
          slot: slotLabel,
          duration: durationLabel,
          planName: planToUse.name,
          existingPlanId: matchedPlan ? matchedPlan._id : null,
          pendingPlanKey: matchedPlan ? null : planKey,
          amount: f2Match.parsedFees.amount || 0,
          status: 'active',
        };
      } else {
        accountStatus = 'expired';
        report.expectedCounts.expired += 1;
        notes = 'Imported from registration sheet, no active plan';
        if (endDt.valid && startDt.valid) {
          bookingData = {
            startDate: startDt.date,
            endDate: endDt.date,
            slot: slotLabel,
            duration: durationLabel,
            planName: planToUse.name,
            existingPlanId: matchedPlan ? matchedPlan._id : null,
            pendingPlanKey: matchedPlan ? null : planKey,
            amount: f2Match.parsedFees.amount || 0,
            status: 'expired',
          };
        }
      }

      const pf = f2Match.parsedFees;
      if (pf.status === 'paid') {
        report.expectedCounts.paid += 1;
        report.expectedTotalRevenue += pf.amount;
        paymentData = {
          status: 'paid',
          amount: pf.amount,
          paymentDate: startDt.valid ? startDt.date : effectiveJoiningDate,
          planName: planToUse.name,
          existingPlanId: matchedPlan ? matchedPlan._id : null,
          pendingPlanKey: matchedPlan ? null : planKey,
          notes: 'Imported verified cash payment from active list CSV',
        };
      } else if (pf.status === 'due') {
        report.expectedCounts.due += 1;
        report.expectedPendingDues += pf.amount;
        paymentData = {
          status: 'due',
          amount: pf.amount,
          paymentDate: startDt.valid ? startDt.date : null,
          planName: planToUse.name,
          existingPlanId: matchedPlan ? matchedPlan._id : null,
          pendingPlanKey: matchedPlan ? null : planKey,
          notes: `Imported due balance (₹${pf.amount}) from active list CSV`,
        };
      } else {
        report.expectedCounts.needsReview += 1;
        rowFlags.push(pf.reason);
        paymentData = {
          status: 'needs_review',
          amount: 0,
          paymentDate: startDt.valid ? startDt.date : null,
          planName: planToUse.name,
          existingPlanId: matchedPlan ? matchedPlan._id : null,
          pendingPlanKey: matchedPlan ? null : planKey,
          notes: `Needs review: raw fees "${pf.rawFees}", fee status "${pf.rawStatus}"`,
        };
      }
    } else {
      accountStatus = 'inactive';
      report.expectedCounts.inactive += 1;
      notes = 'Imported from registration sheet, no active plan';
    }

    if (rowFlags.length > 0) {
      report.needsReviewRows.push({
        rowNumber: rowNum,
        name: fullName,
        mobile: mob.mobile,
        reason: rowFlags.join('; '),
      });
    }

    const finalEmail = emailParsed.valid && !emailParsed.empty ? emailParsed.email : '';
    if (!finalEmail) report.expectedCounts.withoutEmail += 1;

    const sortTs = tsParsed.valid ? tsParsed.date.getTime() : (joinParsed.valid ? joinParsed.date.getTime() : idx);

    toCreateList.push({
      file1RowNumber: rowNum,
      originalIndex: idx,
      sortTs,
      timestampRaw: tsRaw,
      fullName: fullName || `Student ${mob.mobile}`,
      parentName,
      dateOfBirth: dobParsed.valid ? dobParsed.date : null,
      gender,
      address,
      mobile: mob.mobile,
      emergencyContact: emergMob.valid ? emergMob.mobile : emergencyRaw,
      email: finalEmail,
      idProofPlain: idProofRaw,
      idProofLast4: extractIdLast4(idProofRaw),
      educationLevel,
      preparingFor,
      membershipSlot: slotLabel,
      subscriptionPlan: planToUse ? planToUse.name : (subPlanRaw || '1 Month Plan'),
      joiningDate: effectiveJoiningDate,
      registrationDate: tsParsed.valid ? tsParsed.date : effectiveJoiningDate,
      accountStatus,
      approvalStatus,
      paymentStatus: paymentData ? paymentData.status : 'pending',
      balanceDue: paymentData && paymentData.status === 'due' ? paymentData.amount : 0,
      paymentMethod: 'cash',
      bookingData,
      paymentData,
      planRef: planToUse,
      notes,
      needsReview: rowFlags.length > 0,
      flags: rowFlags,
    });
  }

  // Detect unmatched File 2 rows with fuzzy name suggestions (never auto-merged!)
  for (const f2 of file2ByMobile.values()) {
    if (!f2.matched) {
      const suggestion = findBestFuzzyMatch(f2.name, candidatesForFuzzy);
      report.unmatchedFile2.push({
        rowNumber: f2.rowNumber,
        name: f2.name,
        mobile: f2.mobile,
        feeStatus: f2.feeStatusRaw,
        fees: f2.feesRaw,
        fuzzySuggestion: suggestion,
      });
    }
  }

  for (const dup of file2Duplicates) {
    report.needsReviewRows.push({
      rowNumber: dup.rowNumber,
      name: dup.name,
      mobile: dup.mobile,
      reason: `Duplicate mobile in File 2 (already seen for "${dup.existingName}")`,
    });
  }

  // Sort chronologically by registration Timestamp (oldest first) so newest gets last ID
  toCreateList.sort((a, b) => {
    if (a.sortTs !== b.sortTs) return a.sortTs - b.sortTs;
    return a.originalIndex - b.originalIndex;
  });

  const previewIds = await peekNextStudentIds(toCreateList.length);
  toCreateList.forEach((item, i) => {
    item.projectedStudentId = previewIds[i];
  });

  report.studentsToCreateCount = toCreateList.length;
  report.previewRows = toCreateList.map((item) => ({
    studentId: item.projectedStudentId,
    timestamp: item.timestampRaw,
    fullName: item.fullName,
    mobile: item.mobile,
    email: item.email || '(missing)',
    status: item.accountStatus,
    paymentStatus: item.paymentStatus,
    balanceDue: item.balanceDue,
    paidAmount: item.paymentData?.status === 'paid' ? item.paymentData.amount : 0,
    slot: item.membershipSlot,
    plan: item.subscriptionPlan,
    flags: item.flags,
  }));

  const previewToken = crypto.randomBytes(18).toString('hex');
  previewCache.set(previewToken, {
    createdAt: Date.now(),
    adminId: String(adminId),
    toCreateList,
    report,
  });

  return { previewToken, report };
}

function getStagedPreview(previewToken, adminId) {
  cleanupExpiredPreviews();
  const entry = previewCache.get(previewToken);
  if (!entry || entry.adminId !== String(adminId)) return null;
  return entry;
}

function buildDryRunReportCsv(report) {
  const lines = [];
  lines.push('SECTION,KEY,VALUE,DETAILS');
  lines.push(`Summary,Total File 1 Rows,${report.totalFile1Rows},`);
  lines.push(`Summary,Total File 2 Rows,${report.totalFile2Rows},`);
  lines.push(`Summary,Students To Create,${report.studentsToCreateCount},`);
  lines.push(`Summary,Matched Between Files,${report.matchedCount},`);
  lines.push(`Summary,Unmatched File 2 Rows,${report.unmatchedFile2.length},`);
  lines.push(`Summary,Duplicates Skipped,${report.duplicatesSkipped.length},`);
  lines.push(`Summary,Invalid Mobiles,${report.invalidMobiles.length},`);
  lines.push(`Summary,Invalid Emails,${report.invalidEmails.length},`);
  lines.push(`Summary,Invalid or Odd Dates,${report.invalidOrOddDates.length},`);
  lines.push(`Summary,Missing Email,${report.missingEmailRows.length},`);
  lines.push(`Summary,Missing Emergency Contact,${report.missingEmergencyRows.length},`);
  lines.push(`Summary,Missing ID Proof,${report.missingIdProofRows.length},`);
  lines.push(`Summary,Needs Review,${report.needsReviewRows.length},`);
  lines.push(`Summary,New Plans To Create (Inactive Price 0),${report.newPlansToCreate.length},`);
  lines.push(`Summary,Expected Active,${report.expectedCounts.active},`);
  lines.push(`Summary,Expected Inactive,${report.expectedCounts.inactive},`);
  lines.push(`Summary,Expected Expired,${report.expectedCounts.expired},`);
  lines.push(`Summary,Expected Paid,${report.expectedCounts.paid},`);
  lines.push(`Summary,Expected Due,${report.expectedCounts.due},`);
  lines.push(`Summary,Expected Needs Review Payment,${report.expectedCounts.needsReview},`);
  lines.push(`Summary,Expected Without Email (Admin Reset Required),${report.expectedCounts.withoutEmail},`);
  lines.push(`Summary,Expected Total Revenue INR,${report.expectedTotalRevenue},`);
  lines.push(`Summary,Expected Pending Dues INR,${report.expectedPendingDues},`);

  report.previewRows.forEach((r) => {
    lines.push([
      'ToCreate',
      csvEscape(r.studentId),
      csvEscape(`${r.fullName} (${r.mobile})`),
      csvEscape(`status=${r.status}; payment=${r.paymentStatus}; due=${r.balanceDue}; paid=${r.paidAmount}; email=${r.email}; flags=${(r.flags || []).join('|')}`),
    ].join(','));
  });
  report.unmatchedFile2.forEach((u) => {
    const sug = u.fuzzySuggestion ? `Fuzzy: ${u.fuzzySuggestion.name} (${u.fuzzySuggestion.mobile}, ${u.fuzzySuggestion.score}%)` : 'No fuzzy match';
    lines.push(['UnmatchedFile2', csvEscape(u.mobile), csvEscape(u.name), csvEscape(sug)].join(','));
  });
  report.duplicatesSkipped.forEach((d) => {
    lines.push(['DuplicateSkipped', csvEscape(d.mobile), csvEscape(d.name), csvEscape(d.reason)].join(','));
  });
  report.needsReviewRows.forEach((n) => {
    lines.push(['NeedsReview', csvEscape(n.mobile), csvEscape(n.name), csvEscape(n.reason)].join(','));
  });
  report.newPlansToCreate.forEach((p) => {
    lines.push(['NewInactivePlan', csvEscape(p.name), 'price=0; isActive=false', csvEscape(p.durationLabel)].join(','));
  });

  return lines.join('\r\n');
}

function buildImportedIdListCsv(importedRows) {
  const lines = ['Student ID,Name,Mobile,Status'];
  for (const r of importedRows) {
    lines.push([csvEscape(r.studentId), csvEscape(r.fullName), csvEscape(r.mobile), csvEscape(r.accountStatus)].join(','));
  }
  return lines.join('\r\n');
}

/**
 * Confirms staged Dry Run and imports all students, bookings, payments, and new inactive plans
 * in chunks of 50 inside a MongoDB transaction (with clean idempotency fallback if needed).
 */
async function executeConfirmedImport(previewToken, admin, { sendWelcomeEmails = false } = {}) {
  const entry = getStagedPreview(previewToken, admin._id);
  if (!entry) {
    throw new Error('Dry run preview has expired or is invalid. Please upload the CSVs and run Dry Run again.');
  }

  // Claim token immediately so concurrent double-submits cannot duplicate
  previewCache.delete(previewToken);

  await ensureSparseEmailIndex();

  const { toCreateList, report } = entry;
  const batchId = `IMP-${Date.now()}`;

  // Final idempotency guard against current DB mobiles/emails
  const existing = await Student.find({}, 'mobile email').lean();
  const dbMobiles = new Set(existing.map((s) => normalizeMobile(s.mobile).mobile || s.mobile));
  const dbEmails = new Set(existing.filter((s) => s.email).map((s) => String(s.email).toLowerCase().trim()));

  const finalQueue = toCreateList.filter((item) => {
    if (dbMobiles.has(item.mobile)) return false;
    if (item.email && dbEmails.has(item.email)) return false;
    return true;
  });

  if (finalQueue.length === 0) {
    return {
      batchId,
      createdCount: 0,
      skippedAlreadyExisting: toCreateList.length,
      createdPlansCount: 0,
      importedRows: [],
      idListCsv: buildImportedIdListCsv([]),
      welcomeEmailsAttempted: 0,
      welcomeEmailsSent: 0,
    };
  }

  const allocatedIds = await reserveStudentIds(finalQueue.length);

  const runChunkedWrites = async (session = null) => {
    const sessionOpts = session ? { session } : {};
    const createdPlanMap = new Map();

    // 1. Create any missing inactive plans (price: 0, isActive: false)
    for (const spec of report.newPlansToCreate) {
      let existingPlan = await Plan.findOne({ name: spec.name }).session(session);
      if (!existingPlan) {
        const docs = await Plan.create(
          [{
            name: spec.name,
            durationDays: spec.durationDays,
            durationLabel: spec.durationLabel,
            slotLabel: spec.slotLabel,
            price: 0,
            isActive: false,
            description: 'Auto-created during CSV import (Inactive — set price before activating)',
          }],
          sessionOpts
        );
        existingPlan = docs[0];
      }
      createdPlanMap.set(spec.tempKey, existingPlan._id);
    }

    const CHUNK_SIZE = 50;
    const importedSummary = [];
    const studentsForWelcome = [];

    for (let offset = 0; offset < finalQueue.length; offset += CHUNK_SIZE) {
      const slice = finalQueue.slice(offset, offset + CHUNK_SIZE);

      const studentDocs = slice.map((item, idx) => {
        const studentId = allocatedIds[offset + idx];
        const planId = item.planRef
          ? (item.planRef._id || createdPlanMap.get(item.planRef.tempKey) || null)
          : null;

        const doc = {
          studentId,
          fullName: item.fullName,
          parentName: item.parentName || '',
          dateOfBirth: item.dateOfBirth || null,
          gender: item.gender || '',
          address: item.address || '',
          mobile: item.mobile,
          emergencyContact: item.emergencyContact || '',
          password: null,
          idProofType: item.idProofPlain ? 'Aadhaar Card' : '',
          idProofNumber: item.idProofPlain ? encryptIdProof(item.idProofPlain) : '',
          idProofLast4: item.idProofLast4 || '',
          educationLevel: item.educationLevel || '',
          preparingFor: item.preparingFor || '',
          membershipSlot: item.membershipSlot,
          subscriptionPlan: item.subscriptionPlan,
          slotTiming: item.membershipSlot,
          joiningDate: item.joiningDate,
          registrationDate: item.registrationDate,
          paymentMethod: 'cash',
          paymentStatus: item.paymentStatus,
          balanceDue: item.balanceDue || 0,
          approvalStatus: item.approvalStatus,
          accountStatus: item.accountStatus,
          planId,
          planStartDate: item.bookingData ? item.bookingData.startDate : null,
          planEndDate: item.bookingData ? item.bookingData.endDate : null,
          totalFee: item.paymentData ? item.paymentData.amount : 0,
          notes: item.notes || '',
          isImported: true,
          importBatchId: batchId,
          expiryReminderApproved: false,
          emailStatus: 'pending',
        };
        if (item.email) doc.email = item.email;
        return doc;
      });

      const insertedStudents = await Student.insertMany(studentDocs, { ...sessionOpts, ordered: true });

      const bookingDocs = [];
      const paymentDocs = [];
      const studentLinkBulkOps = [];

      insertedStudents.forEach((stu, idx) => {
        const item = slice[idx];
        importedSummary.push({
          _id: stu._id,
          studentId: stu.studentId,
          fullName: stu.fullName,
          mobile: stu.mobile,
          email: stu.email || '',
          accountStatus: stu.accountStatus,
        });
        if (sendWelcomeEmails && stu.email) {
          studentsForWelcome.push(stu);
        }

        let bookingObjectId = null;
        if (item.bookingData) {
          bookingObjectId = new mongoose.Types.ObjectId();
          const bPlanId =
            item.bookingData.existingPlanId ||
            (item.bookingData.pendingPlanKey ? createdPlanMap.get(item.bookingData.pendingPlanKey) : null) ||
            null;
          bookingDocs.push({
            _id: bookingObjectId,
            bookingId: `BKIMP${stu.studentId.replace(/\D/g, '')}${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
            student: stu._id,
            studentName: stu.fullName,
            studentMobile: stu.mobile,
            studentEmail: stu.email || '',
            seat: null,
            seatNumber: '',
            bookingDate: item.bookingData.startDate,
            startDate: item.bookingData.startDate,
            endDate: item.bookingData.endDate,
            slot: item.bookingData.slot,
            planId: bPlanId,
            plan: item.bookingData.planName,
            duration: item.bookingData.duration,
            amount: item.bookingData.amount || 0,
            paymentStatus: item.paymentData?.status === 'paid' ? 'paid' : 'pending',
            status: item.bookingData.status,
            notes: 'Imported via CSV (seat unassigned)',
          });
        }

        if (item.paymentData) {
          const payObjectId = new mongoose.Types.ObjectId();
          const pPlanId =
            item.paymentData.existingPlanId ||
            (item.paymentData.pendingPlanKey ? createdPlanMap.get(item.paymentData.pendingPlanKey) : null) ||
            null;
          const isPaid = item.paymentData.status === 'paid';
          paymentDocs.push({
            _id: payObjectId,
            student: stu._id,
            amount: item.paymentData.amount,
            currency: 'INR',
            paymentMethod: 'cash',
            status: item.paymentData.status,
            plan: pPlanId,
            planName: item.paymentData.planName,
            booking: bookingObjectId,
            receiptNumber: isPaid ? `RCP-${stu.studentId}` : '',
            paymentDate: item.paymentData.paymentDate || null,
            cashPaymentDate: isPaid ? (item.paymentData.paymentDate || new Date()) : null,
            cashVerifiedBy: isPaid ? admin._id : null,
            cashVerificationNote: isPaid ? item.paymentData.notes : '',
            notes: item.paymentData.notes,
            recordedBy: admin._id,
          });
          studentLinkBulkOps.push({
            updateOne: {
              filter: { _id: stu._id },
              update: { $set: { paymentId: payObjectId } },
            },
          });
        }
      });

      if (bookingDocs.length > 0) {
        await Booking.insertMany(bookingDocs, { ...sessionOpts, ordered: true });
      }
      if (paymentDocs.length > 0) {
        await Payment.insertMany(paymentDocs, { ...sessionOpts, ordered: true });
      }
      if (studentLinkBulkOps.length > 0) {
        await Student.bulkWrite(studentLinkBulkOps, sessionOpts);
      }
    }

    // Single batch ActivityLog entry (NO ID proof numbers logged)
    await ActivityLog.create(
      [{
        admin: admin._id,
        adminName: admin.name,
        adminEmail: admin.email,
        adminRole: admin.role || 'superadmin',
        action: 'students_csv_imported',
        entityType: 'import',
        entityId: batchId,
        entityLabel: `CSV Batch ${batchId}`,
        details: `Imported ${importedSummary.length} students (Active: ${report.expectedCounts.active}, Inactive: ${report.expectedCounts.inactive}, Expired: ${report.expectedCounts.expired}, Paid: ${report.expectedCounts.paid}, Due: ${report.expectedCounts.due}, Needs Review: ${report.expectedCounts.needsReview}, New Plans: ${createdPlanMap.size})`,
      }],
      sessionOpts
    );

    return { importedSummary, createdPlansCount: createdPlanMap.size, studentsForWelcome };
  };

  let txResult = null;
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      txResult = await runChunkedWrites(session);
    });
  } catch (txErr) {
    // Clean standalone fallback if Mongo server doesn't support replica transactions
    if (/Transaction numbers are only allowed on a replica set|does not support transactions/i.test(txErr.message)) {
      txResult = await runChunkedWrites(null);
    } else {
      throw txErr;
    }
  } finally {
    await session.endSession();
  }

  let welcomeEmailsSent = 0;
  if (sendWelcomeEmails && txResult.studentsForWelcome.length > 0) {
    for (const s of txResult.studentsForWelcome) {
      const r = await sendWelcomeEmail(s, { triggerEvent: 'csv_import', forceResend: true });
      if (r.success) welcomeEmailsSent += 1;
    }
  }

  return {
    batchId,
    createdCount: txResult.importedSummary.length,
    skippedAlreadyExisting: toCreateList.length - finalQueue.length,
    createdPlansCount: txResult.createdPlansCount,
    importedRows: txResult.importedSummary,
    idListCsv: buildImportedIdListCsv(txResult.importedSummary),
    welcomeEmailsAttempted: sendWelcomeEmails ? txResult.studentsForWelcome.length : 0,
    welcomeEmailsSent,
    expectedTotalRevenue: report.expectedTotalRevenue,
    expectedPendingDues: report.expectedPendingDues,
    expectedCounts: report.expectedCounts,
  };
}

module.exports = {
  parseCsvText,
  parseIndianDate,
  normalizeMobile,
  toTitleCase,
  normalizeEmail,
  runImportDryRun,
  getStagedPreview,
  buildDryRunReportCsv,
  executeConfirmedImport,
};
