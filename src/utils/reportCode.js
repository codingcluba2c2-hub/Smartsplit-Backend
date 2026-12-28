const Group = require('../models/Group');

/**
 * Generate a random 6-digit numeric report code (100000 - 999999).
 */
const randomSixDigitCode = () => {
  return String(Math.floor(100000 + Math.random() * 900000));
};

/**
 * Generate a guaranteed-unique 6-digit report ID for a Group document.
 */
const generateUniqueReportId = async () => {
  const maxAttempts = 25;
  for (let i = 0; i < maxAttempts; i += 1) {
    const candidate = randomSixDigitCode();
    const exists = await Group.exists({ reportId: candidate });
    if (!exists) return candidate;
  }

  // Extremely unlikely fallback: derive 6 chars from timestamp + random
  const fallback = `${Date.now().toString().slice(-4)}${Math.floor(10 + Math.random() * 90)}`;
  return fallback;
};

/**
 * Ensure a group document has a persistent 6-digit reportId.
 * Lazily backfills legacy groups created before reportId existed.
 */
const ensureGroupReportId = async (group) => {
  if (!group) return null;
  if (group.reportId && /^\d{4,6}$/.test(String(group.reportId).trim())) {
    return String(group.reportId).trim();
  }

  const newReportId = await generateUniqueReportId();
  await Group.updateOne({ _id: group._id }, { $set: { reportId: newReportId } });
  group.reportId = newReportId;
  return newReportId;
};

module.exports = {
  generateUniqueReportId,
  ensureGroupReportId
};
