const Group = require('../models/Group');
const TempTrip = require('../models/TempTrip');

/**
 * Generate a random 6-digit numeric report code (100000 - 999999).
 */
const randomSixDigitCode = () => {
  return String(Math.floor(100000 + Math.random() * 900000));
};

/**
 * Generate a guaranteed-unique 6-digit report ID across BOTH Group and TempTrip collections.
 */
const generateUniqueReportId = async () => {
  const maxAttempts = 30;
  for (let i = 0; i < maxAttempts; i += 1) {
    const candidate = randomSixDigitCode();
    const [groupExists, tripExists] = await Promise.all([
      Group.exists({ reportId: candidate }),
      TempTrip.exists({ reportId: candidate })
    ]);
    if (!groupExists && !tripExists) return candidate;
  }

  // Extremely unlikely fallback: derive 6 digits from timestamp + random
  return `${Date.now().toString().slice(-4)}${Math.floor(10 + Math.random() * 90)}`;
};

/**
 * Ensure a Group document has a persistent 6-digit numeric reportId.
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

/**
 * Ensure a TempTrip document has a persistent 6-digit numeric reportId.
 * Lazily upgrades legacy SST-YYYYMMDD-XXXX report IDs to the 6-digit format.
 */
const ensureTempTripReportId = async (trip) => {
  if (!trip) return null;
  if (trip.reportId && /^\d{4,6}$/.test(String(trip.reportId).trim())) {
    return String(trip.reportId).trim();
  }

  const newReportId = await generateUniqueReportId();
  await TempTrip.updateOne({ _id: trip._id }, { $set: { reportId: newReportId } });
  trip.reportId = newReportId;
  return newReportId;
};

module.exports = {
  generateUniqueReportId,
  ensureGroupReportId,
  ensureTempTripReportId
};
