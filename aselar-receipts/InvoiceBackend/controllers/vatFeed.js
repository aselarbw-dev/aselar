const crypto = require('crypto');
const asyncHandler = require('express-async-handler');
const { mongoose, connectDB } = require('../../Shared/config');

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

const parseAmount = (str) => {
  if (str === undefined || str === null || str === '') return 0;
  return parseFloat(str.toString().replace(/[^0-9.-]+/g, '')) || 0;
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_RANGE_DAYS = 400;

// from/to are YYYY-MM-DD, both inclusive. Boundaries are UTC midnight.
const parseRange = (from, to) => {
  if (!DATE_RE.test(from || '') || !DATE_RE.test(to || '')) {
    return { error: 'from and to are required as YYYY-MM-DD' };
  }
  const start = new Date(`${from}T00:00:00.000Z`);
  const endExclusive = new Date(`${to}T00:00:00.000Z`);
  if (isNaN(start.getTime()) || isNaN(endExclusive.getTime())) {
    return { error: 'Invalid date' };
  }
  endExclusive.setUTCDate(endExclusive.getUTCDate() + 1);
  if (endExclusive <= start) return { error: '"to" must not be before "from"' };
  if ((endExclusive - start) / 86400000 > MAX_RANGE_DAYS) {
    return { error: `Range is too long (max ${MAX_RANGE_DAYS} days)` };
  }
  return { start, endExclusive };
};

// One feed item per invoice / purchase record, all amounts in BWP
const toFeedItem = (inv) => {
  const direction = inv.direction === 'input' ? 'input' : 'output'; // old invoices = output
  const net = round2(parseAmount(inv.addition));
  const vat = round2(parseAmount(inv.vat));
  const total = round2(parseAmount(inv.totalSum));

  let standard = round2(inv.standardRatedAmount || 0);
  let zero = round2(inv.zeroRatedAmount || 0);
  let exempt = round2(inv.exemptAmount || 0);

  // Legacy invoices (made before per-line VAT categories) have no breakdown.
  // If they charged VAT, the whole net was standard rated; otherwise leave it unclassified.
  let legacy = false;
  if (round2(standard + zero + exempt) === 0 && net > 0) {
    legacy = true;
    if (vat > 0) standard = net;
  }
  const unclassifiedAmount = round2(net - (standard + zero + exempt));

  return {
    sourceId: String(inv._id),
    sourceVersion: inv.updatedAt ? new Date(inv.updatedAt).toISOString() : null,
    direction,
    invoiceNumber: inv.invoiceNumber || '',
    supplierInvoiceNumber: inv.supplierInvoiceNumber || '',
    date: inv.date ? new Date(inv.date).toISOString() : null,
    counterpartyName: inv.counterpartyName || inv.receiver?.companyName || '',
    counterpartyTin: inv.counterpartyTin || '',
    currency: inv.currency || 'BWP',
    exchangeRate: inv.exchangeRate || 1,
    foreignSubtotal: round2(inv.foreignSubtotal || 0),
    purchaseType: inv.purchaseType || 'local',
    reverseCharge: !!inv.reverseCharge,
    reverseChargeVat: round2(inv.reverseChargeVat || 0),
    // NEW: imported purchases. The supplier's country, and the VAT actually paid at customs
    // (null = not entered, in which case `vat` is the 14% estimate; when entered, `vat` equals it).
    supplierCountry: inv.supplierCountry || '',
    customsVat: inv.customsVat === null || inv.customsVat === undefined ? null : round2(inv.customsVat),
    standardRatedAmount: standard,
    zeroRatedAmount: zero,
    exemptAmount: exempt,
    unclassifiedAmount: Math.abs(unclassifiedAmount) > 0.01 ? unclassifiedAmount : 0,
    net,
    vat,
    total,
    legacy,
  };
};

const emptyTotals = () => ({
  count: 0, net: 0, standardRated: 0, zeroRated: 0, exempt: 0, vat: 0, reverseChargeVat: 0,
});

const buildFeed = async (userId, start, endExclusive) => {
  await connectDB();
  const Invoice = require('../models/invoiceModel.js');

  const docs = await Invoice.find({
    user: userId,
    date: { $gte: start, $lt: endExclusive },
  })
    .populate('receiver', 'companyName')
    .sort({ date: 1, createdAt: 1 })
    .lean();

  const items = docs.map(toFeedItem);

  const summary = { output: emptyTotals(), input: emptyTotals() };
  for (const it of items) {
    const s = summary[it.direction];
    s.count += 1;
    s.net += it.net;
    s.standardRated += it.standardRatedAmount;
    s.zeroRated += it.zeroRatedAmount;
    s.exempt += it.exemptAmount;
    s.vat += it.vat;
    s.reverseChargeVat += it.reverseChargeVat;
  }
  for (const dir of ['output', 'input']) {
    for (const k of Object.keys(summary[dir])) {
      if (k !== 'count') summary[dir][k] = round2(summary[dir][k]);
    }
  }

  return { items, summary };
};

const respond = async (res, userId, from, to) => {
  const range = parseRange(from, to);
  if (range.error) return res.status(400).json({ message: range.error });

  try {
    const { items, summary } = await buildFeed(userId, range.start, range.endExclusive);
    res.status(200).json({
      from,
      to,
      generatedAt: new Date().toISOString(),
      count: items.length,
      summary,
      items,
    });
  } catch (error) {
    console.error('VAT feed error:', error);
    res.status(500).json({ message: 'Failed to build VAT feed' });
  }
};

// GET /vat-feed?from=YYYY-MM-DD&to=YYYY-MM-DD  (logged-in user, JWT via protect)
const getVatFeed = asyncHandler(async (req, res) => {
  await respond(res, req.user._id, req.query.from, req.query.to);
});

// GET /internal/vat-feed?userId=...&from=...&to=...  (service-to-service, for the cron job)
const keyMatches = (provided) => {
  const expected = process.env.INTERNAL_SERVICE_KEY;
  if (!expected || !provided) return false;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

const getVatFeedInternal = asyncHandler(async (req, res) => {
  if (!process.env.INTERNAL_SERVICE_KEY) {
    return res.status(503).json({ message: 'Internal feed is not configured' });
  }
  if (!keyMatches(req.get('x-internal-key'))) {
    return res.status(401).json({ message: 'Invalid internal key' });
  }
  const { userId, from, to } = req.query;
  if (!mongoose.isValidObjectId(userId)) {
    return res.status(400).json({ message: 'Invalid userId' });
  }
  await respond(res, userId, from, to);
});

module.exports = { getVatFeed, getVatFeedInternal };