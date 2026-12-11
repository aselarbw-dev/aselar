// Taxation/services/invoiceSyncService.js
// Makes a VAT period match the invoices and purchases in the Invoice service.
//
// For one period it: fetches the invoice feed, turns each invoice into one VAT line per VAT
// class (standard, zero, exempt), then creates, updates or removes lines so the period mirrors
// the invoices exactly. It finishes by re-running verification and cross-checking the line
// totals against the invoice totals.
//
// Rules
// - Only periods that are open or in review are touched. Exported and filed periods are frozen.
// - A business whose profile says dataSource "import" is refused: its lines come from an
//   imported file, and mixing the two sources would count sales and purchases twice.
//   A missing dataSource (older profiles) counts as "invoices".
// - A period that already holds imported lines (not rejected) is refused for the same reason,
//   whatever the business setting says. Rejecting those lines is how a person deliberately
//   switches that period over to invoices. Manual lines do not block: they are adjustments.
// - A line you REJECTED is never touched or recreated.
// - New lines are marked "confirmed" automatically unless verification finds a blocker (they
//   come from your own system). Warnings stay visible. Updated lines keep their review status.
// - A line made from an invoice is changed by changing the invoice, not by editing the line:
//   the next sync puts the invoice's figures back.
// - Safe to run any number of times (button or cron): same invoices in, same lines out.

const { VatProfile, VatPeriod, VatLine } = require("../models/vatModels");
const { ServiceError, isEditable } = require("./periodService");
const { buildLine } = require("./lineBuilder");
const { flagsForNewLines, verifyPeriod } = require("./verificationService");
const { unresolvedBlockers } = require("./verificationRules");
const { periodToFeedRange, fetchInvoiceFeed } = require("./invoiceFeedClient");

// Put in the error's details so callers (the nightly job) can tell "skipped on purpose"
// from a real failure.
const PERIOD_HAS_IMPORTS = "PERIOD_HAS_IMPORTS";

const CLASS_FIELDS = [
  ["standard", "standardRatedAmount"],
  ["zero", "zeroRatedAmount"],
  ["exempt", "exemptAmount"],
];

// Fields compared to decide whether an existing line has to be updated.
const TRACKED = [
  "invoiceNumber",
  "counterpartyName",
  "counterpartyTin",
  "description",
  "supplyType",
  "country",
  "currency",
  "fxRate",
  "amountExclThebe",
  "vatThebe",
  "originalAmountMinor",
  "claimable",
];

const toThebe = (pula) => Math.round(Number(pula || 0) * 100);
const pulaStr = (pula) => Number(pula || 0).toFixed(2);
const norm = (v) => (v === undefined || v === null || v === "" ? "" : String(v));
const lineKey = (sourceId, vatClass) => `${sourceId}|${vatClass}`;

// Imported purchases: with reverse charge they are imported services, otherwise imported goods.
function supplyTypeOf(item) {
  if (item.direction !== "input" || item.purchaseType !== "imported") return "local";
  return item.reverseCharge ? "imported_services" : "imported_goods";
}

// ---------------------------------------------------------------------------
// one feed item -> up to three VAT lines (pure: no database)
// ---------------------------------------------------------------------------
function itemToLines(item, profile) {
  const lines = [];
  const skipped = [];
  const isInput = item.direction === "input";

  // BURS wants the supplier's own invoice number on purchases, not our internal PUR- number.
  const invoiceNumber = isInput ? item.supplierInvoiceNumber : item.invoiceNumber;
  const skip = (reason, message, errors) =>
    skipped.push({
      sourceId: item.sourceId,
      invoiceNumber: item.invoiceNumber,
      reason,
      message,
      ...(errors ? { errors } : {}),
    });

  // An invoice with no VAT charged and no category (made before categories existed) cannot be
  // classified without guessing, so it is reported instead of being put in a return.
  const unclassified = Number(item.unclassifiedAmount) || 0;
  if (unclassified > 0) {
    skip(
      "UNCLASSIFIED",
      `Invoice ${item.invoiceNumber} has P${unclassified.toFixed(2)} with no VAT category (it predates VAT categories). It is not in the return.`
    );
  } else if (unclassified < 0) {
    skip("AMOUNT_MISMATCH", `Invoice ${item.invoiceNumber}: the VAT categories add up to more than the invoice total.`);
  }

  const classes = CLASS_FIELDS.filter(([, field]) => Number(item[field]) > 0);

  for (const [vatClass, field] of classes) {
    const input = {
      direction: item.direction,
      docType: "invoice",
      amount: pulaStr(item[field]),
      amountIncludesVat: false, // feed amounts never include VAT, whatever the profile says
      currency: "BWP", // feed amounts are already in pula
      vatClass,
      supplyType: supplyTypeOf(item),
      invoiceNumber,
      invoiceDate: item.date ? String(item.date).slice(0, 10) : undefined,
      counterpartyName: item.counterpartyName,
      counterpartyTin: item.counterpartyTin,
      description: `Aselar ${item.invoiceNumber}`,
      claimable: true,
            country: item.supplierCountry || undefined, // imported purchases: where the supplier is based
    };
    // The VAT the invoice calculated. VAT only arises on the standard-rated part. With reverse
    // charge the VAT is self-assessed, and the builder stores it in the same field.
    if (vatClass === "standard") {
      input.vatAmount = pulaStr(item.reverseCharge ? item.reverseChargeVat : item.vat);
    }

    const built = buildLine(input, { profile });
    if (!built.ok) {
      skip("INVALID", `Invoice ${item.invoiceNumber} (${vatClass}) could not be turned into a line.`, built.errors);
      continue;
    }

    const line = built.line;
    // Keep the original currency for reference. The amounts above are already in pula.
    if (item.currency && item.currency !== "BWP" && Number(item.exchangeRate) > 0) {
      line.currency = item.currency;
      line.fxRate = Number(item.exchangeRate);
      if (classes.length === 1 && Number(item.foreignSubtotal) > 0) {
        line.originalAmountMinor = toThebe(item.foreignSubtotal);
      }
    }

    lines.push({
      key: lineKey(item.sourceId, vatClass),
      sourceId: item.sourceId,
      vatClass,
      sourceVersion: item.sourceVersion || undefined,
      line,
    });
  }

  return { lines, skipped };
}

// The update needed to bring an existing line in step with the invoice, or null if none.
function diffLine(existing, next, sourceVersion) {
  const set = {};
  const unset = {};

  for (const field of TRACKED) {
    if (norm(existing[field]) === norm(next[field])) continue;
    if (norm(next[field]) === "") unset[field] = 1;
    else set[field] = next[field];
  }

  const oldTime = existing.invoiceDate ? new Date(existing.invoiceDate).getTime() : null;
  const newTime = next.invoiceDate ? next.invoiceDate.getTime() : null;
  if (oldTime !== newTime) {
    if (newTime === null) unset.invoiceDate = 1;
    else set.invoiceDate = next.invoiceDate;
  }

  if (!Object.keys(set).length && !Object.keys(unset).length) return null;
  if (sourceVersion) set.sourceVersion = sourceVersion;

  const update = { $set: set };
  if (Object.keys(unset).length) update.$unset = unset;
  return update;
}

// ---------------------------------------------------------------------------
// the sync
// ---------------------------------------------------------------------------
async function syncPeriodFromInvoices({ business, periodId, userId }) {
  const period = await VatPeriod.findOne({ _id: periodId, business });
  if (!period) throw new ServiceError("Period not found", 404);

  if (!isEditable(period.status)) {
    throw new ServiceError(
      `This period is "${period.status}", so it cannot be synced. Move it back to in_review first.`,
      409
    );
  }

  const profile = await VatProfile.findOne({ business });
  if (!profile) throw new ServiceError("Set up your VAT profile first", 409);

  // A business that works from an imported file must not also get invoice lines.
  if (profile.dataSource === "import") {
    throw new ServiceError(
      'This business uses an imported file as its VAT source, so it cannot be synced from invoices. Change the data source to "invoices" in the VAT settings first.',
      409
    );
  }

  // A period that already holds imported lines must not also get invoice lines: the same sales
  // and purchases would be counted twice. Rejected imports do not count, so rejecting them is
  // the deliberate way to switch a period over to invoices.
  const importedLines = await VatLine.countDocuments({
    business,
    period: period._id,
    source: "import",
    reviewStatus: { $ne: "rejected" },
  });
  if (importedLines > 0) {
    throw new ServiceError(
      `This period already has ${importedLines} line${importedLines === 1 ? "" : "s"} imported from a file, so it cannot also be synced from invoices (the same sales and purchases would be counted twice). To use invoices for this period, reject the imported lines first.`,
      409,
      { reason: PERIOD_HAS_IMPORTS, importedLines }
    );
  }

  // 1. Fetch. If this fails nothing has been changed.
  const range = periodToFeedRange(period);
  const feed = await fetchInvoiceFeed({ business, from: range.from, to: range.to });

  // 2. What the period should contain.
  const desired = new Map();
  const skipped = [];
  for (const item of feed.items) {
    const result = itemToLines(item, profile);
    skipped.push(...result.skipped);
    for (const d of result.lines) desired.set(d.key, d);
  }

  // 3. What it contains now. Lines made from these invoices are also looked up in OTHER
  //    periods (possible when the filing category was changed and periods overlap), so one
  //    invoice is never claimed twice.
  const sourceIds = [...new Set(feed.items.map((i) => i.sourceId))];
  const existingDocs = await VatLine.find({
    business,
    source: "aselar",
    $or: [{ period: period._id }, { sourceRef: { $in: sourceIds } }],
  }).lean();

  const existingByKey = new Map();
  for (const ex of existingDocs) existingByKey.set(lineKey(ex.sourceRef, ex.vatClass), ex);

  // 4. Work out the changes.
  const toCreate = [];
  const toUpdate = [];
  const toRemove = [];
  let unchanged = 0;
  let rejectedKept = 0;

  for (const d of desired.values()) {
    const ex = existingByKey.get(d.key);
    if (!ex) {
      toCreate.push(d);
      continue;
    }
    if (String(ex.period) !== String(period._id)) {
      skipped.push({
        sourceId: d.sourceId,
        invoiceNumber: d.line.invoiceNumber,
        reason: "IN_OTHER_PERIOD",
        message: `Invoice ${d.line.invoiceNumber} is already claimed in another period.`,
      });
      continue;
    }
    if (ex.reviewStatus === "rejected") {
      rejectedKept += 1;
      continue;
    }
    const change = diffLine(ex, d.line, d.sourceVersion);
    if (change) toUpdate.push({ id: ex._id, change });
    else unchanged += 1;
  }

  // Lines in this period whose invoice (or VAT class) no longer exists in the feed.
  for (const ex of existingDocs) {
    if (String(ex.period) !== String(period._id)) continue;
    if (desired.has(lineKey(ex.sourceRef, ex.vatClass))) continue;
    if (ex.reviewStatus === "rejected") {
      rejectedKept += 1;
      continue;
    }
    toRemove.push(ex._id);
  }

  // 5. Apply.
  let created = 0;
  let raced = 0;

  if (toCreate.length) {
    // One verification pass for the whole batch (duplicates inside the batch are caught).
    const flagLists = await flagsForNewLines({
      business,
      lines: toCreate.map((d) => ({ ...d.line, sourceRef: d.sourceId })),
      profile,
      period,
    });

    for (let i = 0; i < toCreate.length; i += 1) {
      const d = toCreate[i];
      const flags = flagLists[i];
      const reviewStatus = unresolvedBlockers(flags).length ? "pending" : "confirmed";
      try {
        await VatLine.create({
          ...d.line,
          business,
          period: period._id,
          source: "aselar",
          sourceRef: d.sourceId,
          sourceVersion: d.sourceVersion,
          reviewStatus,
          flags,
          createdBy: userId,
        });
        created += 1;
      } catch (err) {
        // Another sync created the same line a moment ago: the unique index stopped this one.
        if (err.code === 11000) raced += 1;
        else throw err;
      }
    }
  }

  for (const u of toUpdate) {
    await VatLine.updateOne({ _id: u.id, business, period: period._id }, u.change);
  }

  let removed = 0;
  if (toRemove.length) {
    const result = await VatLine.deleteMany({
      _id: { $in: toRemove },
      business,
      period: period._id,
      source: "aselar",
      reviewStatus: { $ne: "rejected" },
    });
    removed = result.deletedCount || 0;
  }

  const updated = toUpdate.length;
  const changed = created + updated + removed;

  // 6. Record it, then re-check every line (flags change when lines come and go).
  let verification = null;
  if (changed) {
    const entry = {
      at: new Date(),
      action: "sync",
      note: `From invoices: ${created} added, ${updated} updated, ${removed} removed`,
    };
    if (userId) entry.by = userId;
    await VatPeriod.updateOne({ _id: period._id, business }, { $push: { auditLog: entry } });
    verification = await verifyPeriod({ business, periodId: period._id });
  }

  // 7. Cross-check: do the lines add up to the invoices? (Rejected lines are included, so a
  //    difference means an invoice is missing from the return, not that someone rejected a line.)
  const sums = await VatLine.aggregate([
    { $match: { business: period.business, period: period._id, source: "aselar" } },
    { $group: { _id: "$direction", net: { $sum: "$amountExclThebe" }, vat: { $sum: "$vatThebe" } } },
  ]);
  const crossCheck = { ok: true };
  for (const direction of ["output", "input"]) {
    const s = (feed.summary && feed.summary[direction]) || {};
    const lineSum = sums.find((x) => x._id === direction) || { net: 0, vat: 0 };
    const invoiceNet = toThebe(s.net);
    // Reverse-charge VAT is kept on the line's VAT field, so compare it with VAT + reverse charge.
    const invoiceVat = toThebe(s.vat) + toThebe(s.reverseChargeVat);
    const ok = lineSum.net === invoiceNet && lineSum.vat === invoiceVat;
    if (!ok) crossCheck.ok = false;
    crossCheck[direction] = {
      ok,
      invoiceNet: invoiceNet / 100,
      lineNet: lineSum.net / 100,
      invoiceVat: invoiceVat / 100,
      lineVat: lineSum.vat / 100,
    };
  }

  return {
    period: { id: period._id, status: period.status, from: range.from, to: range.to },
    invoicesInFeed: feed.count,
    created,
    updated,
    removed,
    unchanged,
    rejectedKept,
    alreadyCreatedByAnotherSync: raced,
    skipped, // invoices that could not become lines, with the reason
    crossCheck,
    verification,
  };
}

module.exports = { syncPeriodFromInvoices, itemToLines, PERIOD_HAS_IMPORTS };