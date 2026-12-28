// Shared/laybuyGrace.js  (used by both the Categories and CategoryReceipts services)
const GRACE_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;
const GABORONE_MS = 2 * 60 * 60 * 1000; // UTC+2, no daylight saving
// Lay-buys already overdue before go-live get a full 14 days from this date
const START_DATE = new Date(process.env.LAYBUY_FORFEIT_START || '2026-12-28');

// End of the 14th day after the due date, Gaborone time
const graceEndFor = (dueDate) => {
  const base = new Date(Math.max(new Date(dueDate).getTime(), START_DATE.getTime()) + GABORONE_MS);
  return new Date(Date.UTC(
    base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate() + GRACE_DAYS, 23, 59, 59, 999
  ) - GABORONE_MS);
};

module.exports = { graceEndFor, GRACE_DAYS, DAY_MS };