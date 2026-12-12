// Taxation/services/periodService.js
// Business logic for VAT periods: which period a date falls in, generating periods from the
// VAT profile, readiness checks, and status transitions with guards and an audit trail.
//
// Period rules (Botswana, confirmed): Category A periods end Jan/Mar/May/Jul/Sep/Nov,
// Category B end Feb/Apr/Jun/Aug/Oct/Dec, Category C is monthly. Due date = period end +
// profile.deadlineDays (28). Period boundaries are local midnight, not UTC midnight, so a
// sale at 00:30 on the 1st lands in the right period.
//
// Changing category: a profile's `category` is the one its first period was created with.
// Later changes are kept in profile.categoryChanges, each effective from the first day of a
// period, and the category in effect on any date comes from categoryAt(). Periods that already
// exist are never rebuilt. A change may only start where a period starts under BOTH the old and
// the new category (so there is no gap and no overlap), and only after the current period ends.
// Moving directly between A and B is not offered: their periods start in different months.

const { VatProfile, VatPeriod, VatLine } = require("../models/vatModels");

// An error the controllers can turn into a clean HTTP response.
class ServiceError extends Error {
  constructor(message, status = 400, details) {
    super(message);
    this.name = "ServiceError";
    this.status = status;
    this.details = details;
  }
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MAX_PERIODS = 36; // safety cap when backfilling from firstPeriodStart
const CATEGORIES = ["A", "B", "C"];
const MAX_AHEAD_DAYS = 550; // how far ahead a category change may be scheduled (about 18 months)

// Local time zone offsets (no daylight saving). Botswana is UTC+2 (CAT), which is also the
// default. Move this into the country pack when more countries are added.
const TZ_OFFSET_HOURS = { BW: 2 };
const DEFAULT_TZ_OFFSET_HOURS = 2;
const tzOffsetMs = (countryCode) =>
  (TZ_OFFSET_HOURS[countryCode] ?? DEFAULT_TZ_OFFSET_HOURS) * HOUR_MS;

// ---------------------------------------------------------------------------
// pure period maths
// ---------------------------------------------------------------------------

// The period (start, end) that contains `date` for the given category.
// start = local midnight on day 1; end = the last millisecond of the last local day.
function periodBounds(date, category, countryCode) {
  const off = tzOffsetMs(countryCode);
  const local = new Date(date.getTime() + off); // UTC getters now read local wall-clock time
  const y = local.getUTCFullYear();
  const m = local.getUTCMonth(); // 0-11

  let startY = y;
  let startM = m;
  let endY = y;
  let endM = m;

  if (category === "A" || category === "B") {
    const month1 = m + 1; // 1-12
    const endsOnOdd = category === "A"; // A ends on odd months, B on even months
    const isEndMonth = (month1 % 2 === 1) === endsOnOdd;

    let end1 = isEndMonth ? month1 : month1 + 1;
    endY = y;
    if (end1 > 12) {
      end1 -= 12;
      endY = y + 1;
    }
    let start1 = end1 - 1;
    startY = endY;
    if (start1 < 1) {
      start1 = 12;
      startY = endY - 1;
    }
    startM = start1 - 1;
    endM = end1 - 1;
  }

  const start = new Date(Date.UTC(startY, startM, 1) - off);
  const end = new Date(Date.UTC(endY, endM + 1, 1) - off - 1);
  return { start, end };
}

// Due date = end of the last local day of the period + deadlineDays.
const dueDateFor = (periodEnd, deadlineDays) =>
  new Date(periodEnd.getTime() + deadlineDays * DAY_MS);

// Adds days-to-due information (handy for the "days left" banner).
function withDueInfo(period, now = new Date()) {
  const p = typeof period.toObject === "function" ? period.toObject() : period;
  const msLeft = new Date(p.dueDate).getTime() - now.getTime();
  return {
    ...p,
    daysToDue: Math.ceil(msLeft / DAY_MS),
    isOverdue: msLeft < 0 && p.status !== "filed",
  };
}

// Lines can only be added or edited while the period is open or in review.
const isEditable = (status) => status === "open" || status === "in_review";

// ---------------------------------------------------------------------------
// filing category over time
// ---------------------------------------------------------------------------

// The profile's category changes, oldest first. Older profiles have none.
const sortedChanges = (profile) =>
  [...(profile.categoryChanges || [])].sort(
    (a, b) => new Date(a.effectiveFrom).getTime() - new Date(b.effectiveFrom).getTime()
  );

// The filing category in effect at an instant.
function categoryAt(profile, date) {
  const time = new Date(date).getTime();
  let category = profile.category;
  for (const change of sortedChanges(profile)) {
    if (new Date(change.effectiveFrom).getTime() <= time) category = change.category;
    else break;
  }
  return category;
}

// The change that has been scheduled but has not started yet, or null.
function pendingChange(profile, now = new Date()) {
  return sortedChanges(profile).find((c) => new Date(c.effectiveFrom).getTime() > now.getTime()) || null;
}

// A YYYY-MM-DD typed by a person -> local midnight of that day (an instant), or null if it is
// not a real date.
function parseLocalDate(value, countryCode) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || "").trim());
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const utc = new Date(Date.UTC(y, m - 1, d));
  if (utc.getUTCFullYear() !== y || utc.getUTCMonth() !== m - 1 || utc.getUTCDate() !== d) return null;
  return new Date(utc.getTime() - tzOffsetMs(countryCode));
}

// An instant -> its local calendar day as YYYY-MM-DD.
const toLocalYmd = (instant, countryCode) =>
  new Date(new Date(instant).getTime() + tzOffsetMs(countryCode)).toISOString().slice(0, 10);

// True when `date` is exactly the first moment of a period under `category`.
const isPeriodStart = (date, category, countryCode) =>
  periodBounds(date, category, countryCode).start.getTime() === date.getTime();

// Period starts, in the category in effect now, from `minStart` up to the scheduling limit.
// These are the only dates a change can begin on (further narrowed to the new category's own
// period starts by categoryOptions). Pure: no database.
function candidateStarts(profile, minStart, now = new Date()) {
  const countryCode = profile.countryCode;
  const category = categoryAt(profile, now);
  const limit = now.getTime() + MAX_AHEAD_DAYS * DAY_MS;

  const first = periodBounds(minStart, category, countryCode);
  // If minStart falls inside a period, the first date a change can start on is the next period.
  let start = first.start.getTime() < minStart.getTime() ? new Date(first.end.getTime() + 1) : first.start;

  const starts = [];
  for (let i = 0; i < 60 && start.getTime() <= limit; i += 1) {
    starts.push(start);
    start = new Date(periodBounds(start, category, countryCode).end.getTime() + 1);
  }
  return starts;
}

// Which categories the business can move to, and the dates each can start on.
// Empty while a change is already scheduled, or before any period exists.
async function categoryOptions(profile, now = new Date()) {
  if (pendingChange(profile, now)) return [];

  const lastPeriod = await VatPeriod.findOne({ business: profile.business }).sort({ periodEnd: -1 }).select("periodEnd");
  if (!lastPeriod) return [];

  const countryCode = profile.countryCode;
  const current = categoryAt(profile, now);
  const currentPeriod = periodBounds(now, current, countryCode);
  // The first instant no existing (or current) period covers.
  const minStart = new Date(Math.max(lastPeriod.periodEnd.getTime(), currentPeriod.end.getTime()) + 1);
  const starts = candidateStarts(profile, minStart, now);

  return CATEGORIES.filter((c) => c !== current && (c === "C" || current === "C")) // never A <-> B directly
    .map((c) => ({ category: c, dates: starts.filter((d) => isPeriodStart(d, c, countryCode)) }))
    .filter((option) => option.dates.length > 0);
}

// Everything the settings screen needs about the filing category.
async function categoryState({ business, now = new Date() }) {
  const profile = await VatProfile.findOne({ business }).lean();
  if (!profile) throw new ServiceError("Set up your VAT profile first", 409);

  const pending = pendingChange(profile, now);
  const options = await categoryOptions(profile, now);
  const ymd = (d) => toLocalYmd(d, profile.countryCode);

  return {
    initial: profile.category,
    current: categoryAt(profile, now),
    pending: pending ? { category: pending.category, effectiveFrom: ymd(pending.effectiveFrom) } : null,
    options: options.map((o) => ({ category: o.category, dates: o.dates.map(ymd) })),
  };
}

// Schedules a change of filing category from the first day of a period.
async function scheduleCategoryChange({ business, category, effectiveFrom, userId, now = new Date() }) {
  const profile = await VatProfile.findOne({ business });
  if (!profile) throw new ServiceError("Set up your VAT profile first", 409);

  if (!CATEGORIES.includes(category)) throw new ServiceError('category must be "A", "B" or "C"', 400);

  const pending = pendingChange(profile, now);
  if (pending) {
    throw new ServiceError(
      `A change to Category ${pending.category} is already scheduled from ${toLocalYmd(pending.effectiveFrom, profile.countryCode)}. Cancel it first to schedule another.`,
      409
    );
  }

  const current = categoryAt(profile, now);
  if (category === current) throw new ServiceError(`You already file as Category ${current}.`, 409);
  if (category !== "C" && current !== "C") {
    throw new ServiceError(
      "Moving directly between Category A and Category B is not supported here, because their periods start in different months. Please contact Aselar.",
      409
    );
  }

  const effective = parseLocalDate(effectiveFrom, profile.countryCode);
  if (!effective) throw new ServiceError("effectiveFrom must be a real date written as YYYY-MM-DD", 400);

  // Make sure every period up to the current one exists, so none is created later under the
  // wrong category.
  await syncPeriods(profile, now);

  const options = await categoryOptions(profile, now);
  const option = options.find((o) => o.category === category);
  if (!option) {
    throw new ServiceError("There is no date this change can start on yet. Open your periods list first.", 409);
  }
  if (!option.dates.some((d) => d.getTime() === effective.getTime())) {
    const allowed = option.dates
      .slice(0, 6)
      .map((d) => toLocalYmd(d, profile.countryCode))
      .join(", ");
    throw new ServiceError(
      `A change to Category ${category} can only start on the first day of a period, after your current period ends. Possible dates: ${allowed}.`,
      400
    );
  }

  // Match on how many changes the profile had when we looked, so two requests cannot both win.
  const count = (profile.categoryChanges || []).length;
  const unchanged =
    count === 0
      ? { $or: [{ categoryChanges: { $exists: false } }, { categoryChanges: { $size: 0 } }] }
      : { categoryChanges: { $size: count } };

  const result = await VatProfile.updateOne(
    { _id: profile._id, business, ...unchanged },
    { $push: { categoryChanges: { category, effectiveFrom: effective, requestedAt: new Date(), requestedBy: userId } } }
  );
  if (!result.matchedCount) {
    throw new ServiceError("Your VAT settings were changed by someone else. Please refresh and try again.", 409);
  }

  return { category, effectiveFrom: toLocalYmd(effective, profile.countryCode) };
}

// Cancels the scheduled change. Only possible before it starts: no period has been created
// under the new category until then.
async function cancelCategoryChange({ business, now = new Date() }) {
  const profile = await VatProfile.findOne({ business });
  if (!profile) throw new ServiceError("Set up your VAT profile first", 409);

  const pending = pendingChange(profile, now);
  if (!pending) throw new ServiceError("There is no scheduled category change to cancel", 404);

  await VatProfile.updateOne(
    { _id: profile._id, business },
    { $pull: { categoryChanges: { effectiveFrom: pending.effectiveFrom } } }
  );
  return { cancelled: { category: pending.category, effectiveFrom: toLocalYmd(pending.effectiveFrom, profile.countryCode) } };
}

// ---------------------------------------------------------------------------
// generating periods
// ---------------------------------------------------------------------------

// Makes sure every period from the profile's firstPeriodStart (or the current one, if unset)
// up to the period containing `now` exists. Safe to call repeatedly (also from the cron job).
// The first period receives the profile's opening credit; carrying credit forward between
// periods is handled when totals are reconciled.
// Each period is built with the category in effect on its first day (see categoryAt), so a
// scheduled category change takes over exactly where the old category's last period ends.
async function syncPeriods(profile, now = new Date()) {
  const { business, countryCode, deadlineDays } = profile;
  const anchor = profile.firstPeriodStart || now;

  const boundsAt = (instant) => periodBounds(instant, categoryAt(profile, instant), countryCode);

  let cursor = boundsAt(anchor);
  const target = boundsAt(now);

  let index = 0;
  let created = 0;

  while (cursor.start <= target.start) {
    if (index >= MAX_PERIODS) {
      throw new ServiceError(
        `firstPeriodStart is too far back (limit is ${MAX_PERIODS} periods). Set a more recent start date.`,
        400
      );
    }

    try {
      const result = await VatPeriod.updateOne(
        { business, periodStart: cursor.start },
        {
          $setOnInsert: {
            periodEnd: cursor.end,
            dueDate: dueDateFor(cursor.end, deadlineDays),
            status: "open",
            version: 1,
            openingCreditThebe: index === 0 ? profile.openingCreditThebe || 0 : 0,
          },
        },
        { upsert: true }
      );
      if (result.upsertedCount) created += 1;
    } catch (err) {
      // Two requests created the same period at once: the unique index stopped one. Fine.
      if (err.code !== 11000) throw err;
    }

    cursor = boundsAt(new Date(cursor.end.getTime() + 1));
    index += 1;
  }

  return { created };
}

// ---------------------------------------------------------------------------
// readiness and summary
// ---------------------------------------------------------------------------

// What stops a period becoming "ready": lines still to review, or unresolved blockers.
// Rejected lines are excluded from the return, so they never block it.
async function readinessCheck(business, periodId) {
  const notRejected = { business, period: periodId, reviewStatus: { $ne: "rejected" } };

  const [pendingLines, blockerLines] = await Promise.all([
    VatLine.countDocuments({ business, period: periodId, reviewStatus: "pending" }),
    VatLine.countDocuments({
      ...notRejected,
      flags: { $elemMatch: { severity: "blocker", resolved: false } },
    }),
  ]);

  return { pendingLines, blockerLines, canMarkReady: pendingLines === 0 && blockerLines === 0 };
}

// One period with its line counts and readiness, for the period screen.
async function getPeriodSummary(business, periodId) {
  const period = await VatPeriod.findOne({ _id: periodId, business });
  if (!period) throw new ServiceError("Period not found", 404);

  const grouped = await VatLine.aggregate([
    { $match: { business: period.business, period: period._id } },
    { $group: { _id: { direction: "$direction", status: "$reviewStatus" }, n: { $sum: 1 } } },
  ]);

  const lines = {
    output: { pending: 0, confirmed: 0, rejected: 0 },
    input: { pending: 0, confirmed: 0, rejected: 0 },
  };
  for (const g of grouped) {
    if (lines[g._id.direction] && g._id.status in lines[g._id.direction]) {
      lines[g._id.direction][g._id.status] += g.n;
    }
  }

  const readiness = await readinessCheck(period.business, period._id);
  return {
    period: withDueInfo(period),
    lines,
    readiness: { ...readiness, editable: isEditable(period.status) },
  };
}

// ---------------------------------------------------------------------------
// status transitions
// ---------------------------------------------------------------------------

// open -> in_review -> ready -> exported -> filed. Exported and filed periods can be reopened
// (back to in_review) with a reason, which bumps the version.
const TRANSITIONS = {
  open: ["in_review"],
  in_review: ["ready"],
  ready: ["in_review", "exported"],
  exported: ["filed", "in_review"],
  filed: ["in_review"],
};

async function transitionPeriod({ business, periodId, to, userId, note, internal = false }) {
  const period = await VatPeriod.findOne({ _id: periodId, business });
  if (!period) throw new ServiceError("Period not found", 404);

  const from = period.status;
  if (!(TRANSITIONS[from] || []).includes(to)) {
    throw new ServiceError(`A period that is "${from}" cannot move to "${to}"`, 409);
  }
  // "exported" is only set by the export flow, never directly by a client.
  if (to === "exported" && !internal) {
    throw new ServiceError("A period becomes exported when you create an export", 400);
  }

  const reopening = to === "in_review" && (from === "exported" || from === "filed");
  const cleanNote = typeof note === "string" ? note.trim().slice(0, 500) : "";
  if (reopening && !cleanNote) {
    throw new ServiceError("Please give a reason for reopening this period", 400);
  }

  if (to === "ready" || to === "exported") {
    const readiness = await readinessCheck(business, period._id);
    if (!readiness.canMarkReady) {
      throw new ServiceError("Review pending lines and resolve blockers first", 409, {
        pendingLines: readiness.pendingLines,
        blockerLines: readiness.blockerLines,
      });
    }
  }

  const entry = { at: new Date(), by: userId, action: reopening ? "reopen" : "transition", from, to };
  if (cleanNote) entry.note = cleanNote;

  const update = { $set: { status: to }, $push: { auditLog: entry } };
  if (to === "filed") update.$set.filedAt = new Date();
  if (reopening) {
    update.$inc = { version: 1 };
    if (from === "filed") update.$unset = { filedAt: 1 };
  }

  // Matching on the old status stops two requests racing each other.
  const updated = await VatPeriod.findOneAndUpdate(
    { _id: period._id, business, status: from },
    update,
    { new: true }
  );
  if (!updated) {
    throw new ServiceError("This period was changed by someone else. Please refresh and try again.", 409);
  }
  return withDueInfo(updated);
}

// For the export service to call once a snapshot has been created.
const markExported = (business, periodId, userId) =>
  transitionPeriod({ business, periodId, to: "exported", userId, internal: true });

module.exports = {
  ServiceError,
  TRANSITIONS,
  periodBounds,
  dueDateFor,
  withDueInfo,
  isEditable,
  categoryAt,
  candidateStarts,
  categoryState,
  scheduleCategoryChange,
  cancelCategoryChange,
  toLocalYmd,
  syncPeriods,
  readinessCheck,
  getPeriodSummary,
  transitionPeriod,
  markExported,
};