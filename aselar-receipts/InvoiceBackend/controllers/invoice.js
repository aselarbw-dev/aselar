const { mongoose } = require('../../Shared/config');
const { connectDB } = require('../../Shared/config');
const asyncHandler = require("express-async-handler")

const VAT_RATE = 0.14;
const TAX_CATEGORIES = ['standard', 'zero', 'exempt'];

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

// parseAmount unchanged
const parseAmount = (totalSumStr) => {
  if (!totalSumStr) return 0;
  return parseFloat(totalSumStr.toString().replace(/[^0-9.-]+/g, '')) || 0;
};

// ───────────── NEW: exchange rates ─────────────
const rateCache = {}; // { USD: { rate, at } }
const RATE_TTL_MS = 60 * 60 * 1000; // 1 hour

// Returns BWP per 1 unit of `ccy`
const getRateToBWP = async (ccy) => {
  if (ccy === 'BWP') return 1;

  const hit = rateCache[ccy];
  if (hit && Date.now() - hit.at < RATE_TTL_MS) return hit.rate;

  const res = await fetch(`https://open.er-api.com/v6/latest/${ccy}`);
  if (!res.ok) throw new Error(`Rate service returned ${res.status}`);
  const data = await res.json();
  const rate = data && data.rates && data.rates.BWP;
  if (data.result !== 'success' || !rate) throw new Error(`No BWP rate available for ${ccy}`);

  rateCache[ccy] = { rate, at: Date.now() };
  return rate;
};

// ───────────── NEW: tax calculation (single source of truth) ─────────────
// Mirrors the calculation in the Invoice form preview.
const calculateInvoiceTotals = (lines, rate, isReverseCharge) => {
  let standard = 0, zero = 0, exempt = 0, vatSum = 0, foreign = 0;

  const processed = lines.map((line) => {
    foreign += line.field3 * line.field4;
    const net = round2(line.field3 * line.field4 * rate);
    let lineVat = 0;

    if (line.taxCategory === 'standard') {
      standard += net;
      lineVat = round2(net * VAT_RATE);
      vatSum += lineVat;
    } else if (line.taxCategory === 'zero') {
      zero += net;
    } else {
      exempt += net;
    }
    return { ...line, lineNet: net, lineVat };
  });

  const subtotal = round2(standard + zero + exempt);
  const vat = isReverseCharge ? 0 : round2(vatSum);
  const reverseChargeVat = isReverseCharge ? round2(vatSum) : 0;

  return {
    lines: processed,
    standardRatedAmount: round2(standard),
    zeroRatedAmount: round2(zero),
    exemptAmount: round2(exempt),
    foreignSubtotal: round2(foreign),
    subtotal,
    vat,
    reverseChargeVat,
    total: round2(subtotal + vat),
  };
};

// Old invoices have no `direction` – treat them as output
const directionFilter = (direction) => {
  if (direction === 'input') return { direction: 'input' };
  if (direction === 'output') return { direction: { $ne: 'input' } };
  return {};
};

// deriveInvoiceFields – prioritize populated receiver, then counterparty snapshot
const deriveInvoiceFields = (inv) => {
  const status = inv.status || 'pending';

  // Log populated receiver
  console.log(`🔍 Deriving for inv ${inv._id}: raw receiver = ${JSON.stringify(inv.receiver)}`); // Debug

  let customerName = inv.receiver?.companyName || inv.counterpartyName || 'No Company Assigned';

  let dueDate = inv.dueDate;
  if (!dueDate && inv.createdAt) {
    const created = new Date(inv.createdAt);
    dueDate = new Date(created.getTime() + (30 * 24 * 60 * 60 * 1000));
  }
  if (!dueDate) dueDate = new Date();

  const parsedAddition = parseAmount(inv.addition);
  const parsedVat = parseAmount(inv.vat);

  const derived = { 
    ...inv, 
    status, 
    customerName, 
    dueDate: dueDate.toISOString(),
    parsedAddition, 
    parsedVat 
  };
  console.log(`✅ Derived ${inv._id}: customerName="${derived.customerName}", phone="${inv.receiver?.phone || 'N/A'}"`); // Debug
  return derived;
};

// getAgingBucket & isOutstanding unchanged
const getAgingBucket = (dueDate) => {
  const now = new Date('2025-11-29'); // Updated to current date
  const daysPastDue = Math.floor((now.getTime() - new Date(dueDate).getTime()) / (1000 * 60 * 60 * 24));
  if (daysPastDue <= 0) return 'Current (0-30)';
  if (daysPastDue <= 30) return '1-30';
  if (daysPastDue <= 60) return '31-60';
  if (daysPastDue <= 90) return '61-90';
  return 'Over 90';
};

const isOutstanding = (dueDate, status) => {
  const now = new Date('2025-11-29');
  const daysPastDue = Math.floor((now.getTime() - new Date(dueDate).getTime()) / (1000 * 60 * 60 * 24));
  return status !== 'paid' && daysPastDue > 30;
};

// ───────────── NEW: GET /rate/:currency ─────────────
const getExchangeRate = asyncHandler(async (req, res) => {
  const ccy = String(req.params.currency || '').toUpperCase();
  if (!/^[A-Z]{3}$/.test(ccy)) {
    return res.status(400).json({ message: 'Invalid currency code' });
  }
  try {
    const rate = await getRateToBWP(ccy);
    res.status(200).json({ currency: ccy, rate, base: 'BWP per 1 unit', source: 'open.er-api.com' });
  } catch (error) {
    console.error('Exchange rate error:', error);
    res.status(502).json({ message: `Could not fetch rate for ${ccy}. Enter it manually.` });
  }
});

// Invoice create – now handles output (sales) and input (purchases)
const invoice = asyncHandler(async (req, res) => {
  console.log('👤 User from middleware:', req.user ? `ID: ${req.user._id}` : 'MISSING');
  console.log('📊 DB Connection State:', mongoose.connection.readyState);

  const {
    fields,
    direction: rawDirection,
    date,
    counterpartyName,
    counterpartyTin,
    supplierInvoiceNumber,
    currency,
    exchangeRate,
    rateSource,
    purchaseType: rawPurchaseType,
    reverseCharge,
    supplierCountry,
    customsVat,
  } = req.body;

  try {
    await connectDB();

    const Invoice = require("../models/invoiceModel.js");

    // ── Validate ──
    if (!Array.isArray(fields) || fields.length === 0) {
      return res.status(400).json({ message: 'An invoice needs at least one entry' });
    }

    const direction = rawDirection === 'input' ? 'input' : 'output';
    const purchaseType = direction === 'input' && rawPurchaseType === 'imported' ? 'imported' : 'local';
    const isReverseCharge = direction === 'input' && purchaseType === 'imported' && !!reverseCharge;

    const cpName = (counterpartyName || '').toString().trim();
    const cpTin = (counterpartyTin || '').toString().trim();

    if (direction === 'input' && (!cpName || !cpTin)) {
      return res.status(400).json({ message: 'Supplier name and supplier TIN are required for input invoices' });
    }

    // NEW: the supplier's country is kept for imported purchases only
    const cpCountry = direction === 'input' && purchaseType === 'imported' ? (supplierCountry || '').toString().trim() : '';
    if (cpCountry.length > 80) {
      return res.status(400).json({ message: 'Supplier country is too long (maximum 80 characters)' });
    }

    const invoiceDate = date ? new Date(date) : new Date();
    if (isNaN(invoiceDate.getTime())) {
      return res.status(400).json({ message: 'Invalid invoice date' });
    }

    const lines = fields.map((f) => ({
      field1: (f.field1 || '').toString().trim(),
      field2: (f.field2 || '').toString().trim(),
      field3: Number(f.field3),
      field4: Number(f.field4),
      taxCategory: f.taxCategory || 'standard',
    }));

    for (const line of lines) {
      if (!(line.field3 > 0) || !(line.field4 >= 0)) {
        return res.status(400).json({ message: 'Each entry needs a quantity above 0 and a valid price' });
      }
      if (!TAX_CATEGORIES.includes(line.taxCategory)) {
        return res.status(400).json({ message: `Invalid tax category: ${line.taxCategory}` });
      }
    }

    // ── Currency ──
    const ccy = (currency || 'BWP').toString().toUpperCase();
    if (!/^[A-Z]{3}$/.test(ccy)) {
      return res.status(400).json({ message: 'Invalid currency code' });
    }

    let rate = 1;
    let src = 'none';
    if (ccy !== 'BWP') {
      if (Number(exchangeRate) > 0) {
        rate = Number(exchangeRate);
        src = rateSource === 'api' ? 'api' : 'manual';
      } else {
        rate = await getRateToBWP(ccy);
        src = 'api';
      }
    }

    // ── Totals (BWP) ──
    const t = calculateInvoiceTotals(lines, rate, isReverseCharge);

    // ── NEW: VAT actually paid at customs (imported goods without reverse charge only) ──
    // It replaces the 14% estimate in the stored VAT and total. Left empty = not entered (null);
    // 0 = customs charged no VAT. Ignored for anything that is not imported goods.
    let customs = null;
    const customsApplies = direction === 'input' && purchaseType === 'imported' && !isReverseCharge;
    const customsEntered = customsVat !== undefined && customsVat !== null && String(customsVat).trim() !== '';
    if (customsApplies && customsEntered) {
      const n = Number(customsVat);
      if (!Number.isFinite(n) || n < 0) {
        return res.status(400).json({ message: 'Customs VAT must be zero or a positive amount' });
      }
      if (n > 0 && t.standardRatedAmount <= 0) {
        return res.status(400).json({ message: 'Customs VAT can only be entered when at least one entry is standard-rated' });
      }
      if (n > t.subtotal) {
        return res.status(400).json({ message: 'Customs VAT cannot be more than the value of the goods' });
      }
      customs = round2(n);
      t.vat = customs;
      t.total = round2(t.subtotal + customs);
    }

    const newInvoice = await Invoice.create({
      fields: t.lines,
      direction,
      date: invoiceDate,
      counterpartyName: cpName,
      counterpartyTin: cpTin,
      supplierInvoiceNumber: direction === 'input' ? (supplierInvoiceNumber || '').toString().trim() : undefined,
      currency: ccy,
      exchangeRate: rate,
      rateSource: src,
      foreignSubtotal: t.foreignSubtotal,
      purchaseType,
      reverseCharge: isReverseCharge,
      reverseChargeVat: t.reverseChargeVat,
      supplierCountry: cpCountry || undefined,
      customsVat: customs,
      standardRatedAmount: t.standardRatedAmount,
      zeroRatedAmount: t.zeroRatedAmount,
      exemptAmount: t.exemptAmount,
      addition: t.subtotal.toFixed(2),
      vat: t.vat.toFixed(2),
      totalSum: t.total.toFixed(2),
      user: req.user._id,
            businessName: req.user.businessName,
      businessTin: req.user.businessTin,
      businessVatNumber: req.user.vatRegistrationNumber
    });

    res.status(201).json(newInvoice);
  } catch (error) {
    console.error("Error creating invoice:", error);
    res.status(400).json({ message: error.message });
  }
});

// getInvoice – latest invoice, or a specific one with ?id=
const getInvoice = asyncHandler(async (req, res) => {
  console.log('👤 User from middleware:', req.user ? `ID: ${req.user._id}` : 'MISSING');
  try {
    await connectDB();

    const Invoice = require("../models/invoiceModel.js");
    const { id } = req.query;

    let found;
    if (id) {
      if (!mongoose.isValidObjectId(id)) {
        return res.status(400).json({ message: "Invalid invoice id" });
      }
      found = await Invoice.findOne({ _id: id, user: req.user._id });
    } else {
      found = await Invoice.findOne({ user: req.user._id }).sort({ createdAt: -1 });
    }

    if (!found) {
      return res.status(404).json({ message: "No invoices found" });
    }

    res.status(200).json(found);
  } catch (error) {
    console.error("Error fetching the invoice:", error);
    res.status(500).json({ message: "Error fetching the invoice" });
  }
});

// getAllInvoices – optional ?direction=input|output filter
const getAllInvoices = asyncHandler(async (req, res) => {
  console.log('👤 User from middleware:', req.user ? `ID: ${req.user._id}` : 'MISSING');
  try {
    await connectDB();

    const Invoice = require("../models/invoiceModel.js");

    const invoices = await Invoice.find({ user: req.user._id, ...directionFilter(req.query.direction) }).sort({ createdAt: -1 });

    if (!invoices.length) {
      return res.status(404).json({ message: "No invoices found" });
    }

    res.status(200).json(invoices);
  } catch (error) {
    console.error("Error fetching invoices:", error);
    res.status(500).json({ message: "Error fetching invoices" });
  }
});

// getAgingReport – receivables only (output invoices)
const getAgingReport = asyncHandler(async (req, res) => {
  console.log('👤 User from middleware:', req.user ? `ID: ${req.user._id}` : 'MISSING');
  try {
    await connectDB();

    const Invoice = require("../models/invoiceModel.js");
    
    // Fetch with populate
    const invoices = await Invoice.find({ user: req.user._id, ...directionFilter('output') })
      .populate('receiver', 'companyName phone')
      .select('receiver counterpartyName totalSum dueDate status _id invoiceNumber addition vat')
      .lean();

    console.log(`📋 Fetched ${invoices.length} raw invoices`); // Debug
    invoices.forEach((inv, i) => {
      console.log(`Inv ${i+1}/${invoices.length} (${inv._id}): receiver populated? ${!!inv.receiver}`); // Debug
      if (inv.receiver) {
        console.log(`   → Company: ${inv.receiver.companyName}, Phone: ${inv.receiver.phone}`); // Debug
      }
    });

    if (invoices.length === 0) {
      return res.json({ 
        report: [], 
        summary: { grandTotal: 0, bucketTotals: {} }, 
        currentDate: '2025-11-29',
        note: 'No invoices. Create one!' 
      });
    }

    const processedInvoices = invoices
      .map(deriveInvoiceFields)
      .filter(derived => derived.status !== 'paid' && parseAmount(derived.totalSum) > 0);

    console.log(`🔄 ${processedInvoices.length} valid unpaid invoices`); // Debug

    if (processedInvoices.length === 0) {
      return res.json({ 
        report: [], 
        summary: { grandTotal: 0, bucketTotals: {} }, 
        currentDate: '2025-11-29',
        note: 'No unpaid invoices.' 
      });
    }

    // Group by customerName (from populated receiver)
    const report = processedInvoices.reduce((acc, inv) => {
      const amount = parseAmount(inv.totalSum);
      const bucket = getAgingBucket(inv.dueDate);
      const customer = inv.customerName; // Derived from receiver.companyName
      if (!acc[customer]) {
        acc[customer] = {
          customerName: customer,
          totalOutstanding: 0,
          buckets: {
            'Current (0-30)': 0,
            '1-30': 0,
            '31-60': 0,
            '61-90': 0,
            'Over 90': 0,
          },
          invoices: [],
        };
      }
      acc[customer].buckets[bucket] += amount;
      acc[customer].totalOutstanding += amount;
      acc[customer].invoices.push({ 
        ...inv, 
        bucket, 
        isOutstanding: isOutstanding(inv.dueDate, inv.status),
        parsedAmount: amount,
        parsedAddition: inv.parsedAddition,
        parsedVat: inv.parsedVat,
        receiverCompany: inv.receiver?.companyName || 'N/A',
        receiverPhone: inv.receiver?.phone || 'N/A'
      });
      return acc;
    }, {});

    const reportArray = Object.values(report);

    const grandTotal = reportArray.reduce((sum, cust) => sum + cust.totalOutstanding, 0);
    const bucketTotals = reportArray.reduce((acc, cust) => {
      Object.keys(cust.buckets).forEach(bucket => {
        acc[bucket] = (acc[bucket] || 0) + cust.buckets[bucket];
      });
      return acc;
    }, {});

    res.json({
      report: reportArray,
      summary: { grandTotal, bucketTotals },
      currentDate: '2025-11-29',
      note: `Loaded ${processedInvoices.length} unpaid. Check server logs for populate debug.`
    });
  } catch (error) {
    console.error('Aging report error:', error);
    res.status(500).json({ error: 'Failed to fetch aging report' });
  }
});

// Original markAsPaid (unchanged)
const markAsPaid = asyncHandler(async (req, res) => {
  console.log('👤 User from middleware:', req.user ? `ID: ${req.user._id}` : 'MISSING');
  try {
    await connectDB();

    const Invoice = require("../models/invoiceModel.js");
    const { id } = req.params;
    const invoice = await Invoice.findOne({ _id: id, user: req.user._id });

    if (!invoice) {
      return res.status(404).json({ error: 'Invoice not found or access denied' });
    }

    const updatedInvoice = await Invoice.findByIdAndUpdate(
      id,
      { 
        status: 'paid', 
        paidDate: new Date() 
      },
      { new: true }
    ).select('totalSum status paidDate invoiceNumber');

    res.json({ message: 'Invoice marked as paid', invoice: updatedInvoice });
  } catch (error) {
    console.error('Mark paid error:', error);
    res.status(500).json({ error: 'Failed to update invoice' });
  }
});

// Delete invoice (unchanged)
const deleteInvoice = asyncHandler(async (req, res) => {
  const { id } = req.params;
  
  try {
    console.log('🗑️ Delete request started');
    console.log('📋 Invoice ID:', id);
    console.log('👤 User from middleware:', req.user ? `ID: ${req.user._id}` : 'MISSING');
  
    await connectDB(); // Ensure database connection
    const Invoice = require("../models/invoiceModel.js");
    
    // Find the invoice first to check if it exists and belongs to the user
    const invoiceToDelete = await Invoice.findById(id);
    
    if (!invoiceToDelete) {
      console.log('❌ Invoice not found');
      return res.status(404).json({ message: "Invoice not found" });
    }
  
    console.log('📋 Found invoice user:', invoiceToDelete.user);
    console.log('🔐 Current user:', req.user._id);
  
    // Check if the invoice belongs to the current user
    if (invoiceToDelete.user && req.user && invoiceToDelete.user.toString() !== req.user._id.toString()) {
      console.log('🚫 Authorization failed - user mismatch');
      return res.status(403).json({ message: "Not authorized to delete this invoice" });
    }
  
    // Delete the invoice
    await Invoice.findByIdAndDelete(id);
    
    console.log('✅ Invoice deleted successfully');
    res.status(200).json({ 
      message: "Invoice deleted successfully",
      deletedInvoiceId: id 
    });
  } catch (error) {
    console.error("❌ Error deleting invoice:", error);
    res.status(500).json({ message: "Error deleting invoice", error: error.message });
  }
});

module.exports = { invoice, getAllInvoices, getInvoice, markAsPaid, getAgingReport, deleteInvoice, getExchangeRate };