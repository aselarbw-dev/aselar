// controllers/laybuyForfeitController.js  (CATEGORIES service)
const { mongoose, connectDB } = require('../../Shared/config');
const { graceEndFor, GRACE_DAYS, DAY_MS } = require('../../Shared/laybuyGrace');
const NewReceipt = require('../../CategoryReceipts/models/inventoryReceipts.js');
const Category = require('../models/categories.js');
const StockMovement = require('../models/StockMovement.js');
const ReturnRecord = require('../models/returnRecord.js');
const { logMovements } = require('../utils/logMovement');

// Find the stock item behind one receipt line. Returns null rather than guess.
const findStockItem = (categories, saleRows, line) => {
  const byId = (itemId) => {
    for (const category of categories) {
      const item = itemId && category.items.find((i) => String(i._id) === String(itemId));
      if (item) return { category, item };
    }
    return null;
  };

  // 1. the id saved on the receipt line
  const direct = byId(line.itemId);
  if (direct) return direct;

  // 2. older receipts: the SALE rows in the stock ledger for this sale
  const ids = [...new Set(saleRows.filter((r) => r.itemName === line.name).map((r) => String(r.itemId)))];
  if (ids.length === 1 && byId(ids[0])) return byId(ids[0]);

  // 3. exact name, only when exactly one item has it
  const matches = [];
  categories.forEach((category) =>
    category.items.forEach((item) => item.name === line.name && matches.push({ category, item })));
  return matches.length === 1 ? matches[0] : null;
};

// Puts the goods of one forfeited lay-buy back into stock
const restock = async (receipt, userId) => {
  const categories = await Category.find({ user: userId }).lean();
  const saleRows = receipt.saleRef
    ? await StockMovement.find({ user: userId, type: 'SALE', refId: receipt.saleRef }).lean()
    : [];

  // anything already returned through the Returns screen is not added twice
  const returned = new Map();
  const records = await ReturnRecord.find({ originalReceiptId: receipt._id }).lean();
  records.forEach((rec) => rec.returnedItems.forEach((i) =>
    returned.set(i.name, (returned.get(i.name) || 0) + i.quantity)));

  const entries = [];
  const failed = [];
  const ref = String(receipt.receiptsNumber || receipt._id);

  for (const line of receipt.items) {
    const alreadyBack = Math.min(returned.get(line.name) || 0, line.quantity);
    returned.set(line.name, (returned.get(line.name) || 0) - alreadyBack);
    const quantity = line.quantity - alreadyBack;
    if (quantity <= 0) continue;

    try {
      const match = findStockItem(categories, saleRows, line);
      if (!match) { failed.push(line.name); continue; }

      // $inc is atomic, so a sale happening at the same moment is not overwritten
      const updated = await Category.findOneAndUpdate(
        { _id: match.category._id, user: userId, 'items._id': match.item._id },
        { $inc: { 'items.$.quantity': quantity } },
        { new: true }
      );
      if (!updated) { failed.push(line.name); continue; }

      const item = updated.items.id(match.item._id);
      entries.push({
        user: userId,
        categoryId: updated._id,
        categoryName: updated.name,
        itemId: item._id,
        itemName: item.name,
        barcode: item.barcode || '',
        type: 'RETURN',
        qtyChange: quantity,
        balanceBefore: item.quantity - quantity,
        balanceAfter: item.quantity,
        unitPrice: line.price,
        unitCost: item.costPrice,
        refType: 'RETURN',
        refId: ref,
        performedBy: 'System',
        note: 'Lay-buy expired: not cleared within the 2-week allowance',
      });

      await Category.updateOne(
        { _id: updated._id, 'items._id': item._id },
        { $set: { 'items.$.lowStock': item.quantity <= 10 } }
      );
    } catch (error) {
      console.error(`Lay-buy restock failed for ${line.name}:`, error.message);
      failed.push(line.name);
    }
  }

  if (entries.length) await logMovements(entries);

  await NewReceipt.updateOne(
    { _id: receipt._id },
    { $set: { 'laybuy.restockFailed': failed, 'laybuy.restockedAt': failed.length ? null : new Date() } }
  );
};

// Expires and restocks this account's unpaid lay-buys. Safe to run repeatedly.
const sweepForUser = async (userId) => {
  const now = new Date();
  const open = {
    saleType: 'laybuy',
    'laybuy.status': { $in: ['active', 'overdue'] },
    'laybuy.balanceRemaining': { $gt: 0 },
  };
  // TEST ONLY: set LAYBUY_TEST_RECEIPT to one receipt number to expire it immediately
  const testReceipt = (process.env.LAYBUY_TEST_RECEIPT || '').trim().toUpperCase();
   // const testReceipt = "RC-4DF5D134"   ; // TEMPORARY: type your receipt number here, in capitals

  
  const pastDue = { 'laybuy.dueDate': { $lt: new Date(now.getTime() - (GRACE_DAYS - 1) * DAY_MS) } };

  const candidates = await NewReceipt.find({
    ...open,
    createdBy: userId,
    $or: testReceipt ? [pastDue, { receiptsNumber: testReceipt }] : [pastDue],
  }).lean();

  let count = 0;
  for (const receipt of candidates) {
    const isTest = !!testReceipt && receipt.receiptsNumber === testReceipt;
    const graceEndsAt = isTest ? now : graceEndFor(receipt.laybuy.dueDate);
    if (!isTest && graceEndsAt >= now) continue;

    // claim it first: only the request that flips the status may restock
    const claim = await NewReceipt.updateOne(
      { ...open, _id: receipt._id },
      { $set: { 'laybuy.status': 'forfeited', 'laybuy.graceEndsAt': graceEndsAt, 'laybuy.forfeitedAt': now } }
    );
    if (!claim.modifiedCount) continue;

    count += 1;
    try {
      await restock(receipt, userId);
    } catch (error) {
      console.error(`Lay-buy restock failed for receipt ${receipt._id}:`, error.message);
    }
  }
  return count;
};

// GET /laybuy-forfeits
const getForfeitedLaybuys = async (req, res) => {
  try {
    await connectDB();
    const newlyForfeited = await sweepForUser(req.user._id);
    const data = await NewReceipt.find({ createdBy: req.user._id, 'laybuy.status': 'forfeited' })
      .select('receiptsNumber createdAt items total cashPaid laybuy.dueDate laybuy.graceEndsAt laybuy.forfeitedAt laybuy.balanceRemaining laybuy.restockedAt laybuy.restockFailed')
      .sort({ 'laybuy.forfeitedAt': -1 })
      .limit(200)
      .lean();
    return res.json({ success: true, newlyForfeited, data });
  } catch (error) {
    console.error('Error loading forfeited lay-buys:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

// PUT /laybuy-forfeits/:id/restocked  (only for items the system could not add itself)
const markRestocked = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid receipt ID' });
    }
    await connectDB();
    const result = await NewReceipt.updateOne(
      { _id: req.params.id, createdBy: req.user._id, 'laybuy.status': 'forfeited', 'laybuy.restockedAt': null },
      { $set: { 'laybuy.restockedAt': new Date(), 'laybuy.restockFailed': [] } }
    );
    if (!result.modifiedCount) {
      return res.status(404).json({ success: false, message: 'Not found or already in stock' });
    }
    return res.json({ success: true });
  } catch (error) {
    console.error('Error marking lay-buy restocked:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

module.exports = { getForfeitedLaybuys, markRestocked };