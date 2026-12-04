const Student = require('../models/Student');
const Counter = require('../models/Counter');

/**
 * Extracts highest numeric suffix from existing student IDs matching prefix (e.g. LIB20260012 -> 12).
 */
const getHighestExistingSeq = async (prefix) => {
  const students = await Student.find(
    { studentId: { $regex: `^${prefix}\\d+` } },
    { studentId: 1 }
  ).lean();

  let maxNum = 0;
  const rx = new RegExp(`^${prefix}(\\d+)$`);
  for (const s of students) {
    if (!s.studentId) continue;
    const match = String(s.studentId).match(rx);
    if (match) {
      const num = parseInt(match[1], 10);
      if (!isNaN(num) && num > maxNum) maxNum = num;
    }
  }
  return maxNum;
};

/**
 * Peeks next `count` IDs without mutating database state (safe for Dry Run previews).
 */
const peekNextStudentIds = async (count = 1, year = new Date().getFullYear()) => {
  const prefix = `LIB${year}`;
  const [maxExisting, counterDoc] = await Promise.all([
    getHighestExistingSeq(prefix),
    Counter.findById(prefix).lean(),
  ]);
  const floor = Math.max(maxExisting, counterDoc?.seq || 0);
  const existingSet = new Set(
    (await Student.find({ studentId: { $regex: `^${prefix}\\d+` } }, { studentId: 1 }).lean())
      .map((s) => s.studentId)
  );
  const ids = [];
  let cursor = floor;
  while (ids.length < count) {
    cursor += 1;
    const candidate = `${prefix}${String(cursor).padStart(4, '0')}`;
    if (!existingSet.has(candidate)) {
      ids.push(candidate);
      existingSet.add(candidate);
    }
  }
  return ids;
};

/**
 * Atomically reserves `count` unique sequential Student IDs using a MongoDB Counter.
 * Never reuses or duplicates an existing ID.
 */
const reserveStudentIds = async (count = 1, year = new Date().getFullYear()) => {
  if (count <= 0) return [];
  const prefix = `LIB${year}`;
  const maxExisting = await getHighestExistingSeq(prefix);

  // Raise counter floor atomically so counter is always >= max existing numeric suffix
  await Counter.findOneAndUpdate(
    { _id: prefix },
    { $max: { seq: maxExisting } },
    { upsert: true }
  );

  // Atomically allocate a contiguous range of `count` IDs
  const updated = await Counter.findOneAndUpdate(
    { _id: prefix },
    { $inc: { seq: count } },
    { upsert: true, new: true }
  );

  const startSeq = updated.seq - count + 1;
  const existingSet = new Set(
    (await Student.find({ studentId: { $regex: `^${prefix}\\d+` } }, { studentId: 1 }).lean())
      .map((s) => s.studentId)
  );

  const allocated = [];
  let seqCursor = startSeq;
  while (allocated.length < count) {
    const candidate = `${prefix}${String(seqCursor).padStart(4, '0')}`;
    if (!existingSet.has(candidate)) {
      allocated.push(candidate);
      existingSet.add(candidate);
      seqCursor += 1;
    } else {
      // Advance counter safely if an external gap/collision occurred
      const extra = await Counter.findOneAndUpdate(
        { _id: prefix },
        { $inc: { seq: 1 } },
        { upsert: true, new: true }
      );
      seqCursor = Math.max(seqCursor + 1, extra.seq);
    }
  }

  return allocated;
};

/**
 * Generates one unique Student ID in the format: LIB + YEAR + 4-digit padded sequence.
 */
const generateStudentId = async () => {
  const [id] = await reserveStudentIds(1);
  return id;
};

module.exports = generateStudentId;
module.exports.generateStudentId = generateStudentId;
module.exports.reserveStudentIds = reserveStudentIds;
module.exports.peekNextStudentIds = peekNextStudentIds;
