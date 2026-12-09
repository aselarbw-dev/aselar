// Taxation/services/vatScheduler.js
// The nightly VAT job. For every active business it:
//   1. creates any missing periods up to the current one,
//   2. syncs each open or in-review period from the Invoice service,
//   3. refreshes the period's cached reconciliation totals.
// Step 2 is skipped (not treated as an error) in two cases, because syncing invoices into the
// same periods would count everything twice:
//   - the business's profile says dataSource "import", or
//   - the period already holds lines imported from a file.
// Steps 1 and 3 still run. A missing dataSource (older profiles) counts as "invoices".
// It never changes a period's status: moving a period to in_review, ready or filed stays a
// decision for a person. Exported and filed periods are never touched.
//
// Safe to run any number of times, or from two servers at once: periods are created with an
// upsert, and the sync is idempotent (the unique index stops duplicate lines).
//
// Env vars (all optional):
//   VAT_CRON_ENABLED   "false" turns the nightly schedule off (default: on)
//   VAT_CRON_SCHEDULE  cron expression (default "0 2 * * *" = every night at 02:00)
//   INTERNAL_SERVICE_KEY  also protects the manual trigger endpoint below

const crypto = require("crypto");
const cron = require("node-cron");

const { VatProfile, VatPeriod } = require("../models/vatModels");
const { syncPeriods } = require("./periodService");
const { syncPeriodFromInvoices, PERIOD_HAS_IMPORTS } = require("./invoiceSyncService");
const { reconcilePeriod } = require("./reconcileService");

const TIMEZONE = "Africa/Gaborone";
const MAX_PERIODS_PER_BUSINESS = 6; // most recent open/in-review periods refreshed per night

let running = false;

// One business. Errors are caught here so one failing business never stops the others.
async function runForBusiness(profile) {
  const usesImport = profile.dataSource === "import";
  const result = {
    business: String(profile.business),
    dataSource: usesImport ? "import" : "invoices",
    periodsCreated: 0,
    periods: [],
    error: null,
  };

  try {
    const { created } = await syncPeriods(profile);
    result.periodsCreated = created;

    const periods = await VatPeriod.find({
      business: profile.business,
      status: { $in: ["open", "in_review"] },
    })
      .sort({ periodStart: -1 })
      .limit(MAX_PERIODS_PER_BUSINESS);

    for (const period of periods) {
      const entry = { periodId: String(period._id), status: period.status, error: null };
      try {
        if (usesImport) {
          entry.syncSkipped = "data source is import";
        } else {
          try {
            const sync = await syncPeriodFromInvoices({ business: profile.business, periodId: period._id });
            entry.created = sync.created;
            entry.updated = sync.updated;
            entry.removed = sync.removed;
            entry.skipped = sync.skipped.length;
            entry.crossCheckOk = sync.crossCheck.ok;
            entry.blockers = sync.verification ? sync.verification.blockers : null;
          } catch (err) {
            // A period holding imported lines is skipped on purpose, not a failure.
            if (err.details && err.details.reason === PERIOD_HAS_IMPORTS) {
              entry.syncSkipped = "period has imported lines";
            } else {
              throw err;
            }
          }
        }

        // Refreshes the totals stored on the period (the period screen reads these).
        await reconcilePeriod({ business: profile.business, periodId: period._id });
      } catch (err) {
        entry.error = err.message;
      }
      result.periods.push(entry);
    }
  } catch (err) {
    result.error = err.message;
  }

  return result;
}

// Every active business, one after another. Returns a summary (also logged, without any names).
async function runAll() {
  if (running) {
    const err = new Error("The VAT job is already running");
    err.code = "ALREADY_RUNNING";
    throw err;
  }
  running = true;

  const startedAt = new Date();
  try {
    const profiles = await VatProfile.find({ active: true }).lean();
    const results = [];
    for (const profile of profiles) results.push(await runForBusiness(profile));

    const failed = results.filter((r) => r.error || r.periods.some((p) => p.error)).length;
    const mismatched = results.filter((r) => r.periods.some((p) => p.crossCheckOk === false)).length;
    const importBusinesses = results.filter((r) => r.dataSource === "import").length;
    const periodsSkipped = results.reduce((n, r) => n + r.periods.filter((p) => p.syncSkipped).length, 0);
    const summary = {
      startedAt,
      finishedAt: new Date(),
      businesses: results.length,
      importBusinesses,
      periodsSkipped,
      failed,
      crossCheckMismatches: mismatched,
      results,
    };
    console.log(
      `VAT job finished: ${summary.businesses} businesses (${importBusinesses} on import), ${periodsSkipped} periods skipped, ${failed} with errors, ${mismatched} with cross-check mismatches`
    );
    return summary;
  } finally {
    running = false;
  }
}

// Starts the nightly schedule. Returns the task, or null when it is switched off or invalid.
function startScheduler() {
  if (process.env.VAT_CRON_ENABLED === "false") {
    console.log("VAT nightly job is switched off (VAT_CRON_ENABLED=false)");
    return null;
  }
  const schedule = process.env.VAT_CRON_SCHEDULE || "0 2 * * *";
  if (!cron.validate(schedule)) {
    console.error(`VAT nightly job not started: "${schedule}" is not a valid cron expression`);
    return null;
  }
  const task = cron.schedule(
    schedule,
    () => {
      runAll().catch((err) => console.error("VAT nightly job failed:", err.message));
    },
    { timezone: TIMEZONE }
  );
  console.log(`VAT nightly job scheduled: "${schedule}" (${TIMEZONE})`);
  return task;
}

// ---------------------------------------------------------------------------
// manual trigger: POST /internal/run-vat-sync with the x-internal-key header.
// Useful for testing now, and for an external scheduler (see the notes on Render).
// ---------------------------------------------------------------------------
const keyMatches = (provided) => {
  const expected = process.env.INTERNAL_SERVICE_KEY;
  if (!expected || !provided) return false;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

async function runHandler(req, res) {
  if (!process.env.INTERNAL_SERVICE_KEY) {
    return res.status(503).json({ message: "The manual trigger is not configured" });
  }
  if (!keyMatches(req.get("x-internal-key"))) {
    return res.status(401).json({ message: "Invalid internal key" });
  }
  try {
    res.json(await runAll());
  } catch (err) {
    if (err.code === "ALREADY_RUNNING") return res.status(409).json({ message: err.message });
    console.error("VAT manual run failed:", err.message);
    res.status(500).json({ message: "The VAT job failed" });
  }
}

module.exports = { startScheduler, runAll, runHandler };