// Categories service: controllers/stockValuation.js  (read-only report)
const { connectDB } = require('../../Shared/config');
const Category = require('../models/categories.js');
const StockMovement = require('../models/StockMovement.js');

const OFFSET = '+02:00'; // Botswana. Make this a business setting when you expand.
const money = (n) => Math.round((Number(n) || 0) * 100) / 100;

const getStockValuation = async (req, res) => {
  try {
    const today = new Date(Date.now() + 2 * 3600 * 1000).toISOString().slice(0, 10);
    const date = String(req.query.date || today);
    const start = new Date(`${date}T00:00:00${OFFSET}`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(start.getTime()) || date > today) {
      return res.status(400).json({ message: 'Choose a valid date, today or earlier' });
    }
    const end = new Date(start.getTime() + 24 * 3600 * 1000);
    await connectDB();

    const [categories, movements] = await Promise.all([
      Category.find({ user: req.user._id.toString() }).select('name customCode items').lean(),
      StockMovement.find({ user: req.user._id, createdAt: { $gte: start } })
        .sort({ createdAt: 1, _id: 1 })
        .lean(),
    ]);

    const byItem = new Map();
    movements.forEach((m) => {
      const key = String(m.itemId);
      if (!byItem.has(key)) byItem.set(key, []);
      byItem.get(key).push(m);
    });

    // item = null means it has since been deleted
    const buildRow = (key, categoryName, item, createdAt, categoryCode = '') => {
      const since = byItem.get(key) || [];
      const day = since.filter((m) => m.createdAt < end);
      const after = since.find((m) => m.createdAt >= end);
      if (!since.length && createdAt && createdAt >= end) return null; // did not exist yet

      const current = item ? Number(item.quantity) || 0 : 0;
      const opening = since.length ? since[0].balanceBefore : current;
      const closing = after ? after.balanceBefore : current;

      let stockIn = 0, sold = 0, adjusted = 0;
      day.forEach((m) => {
        if (m.type === 'SALE') sold -= m.qtyChange;
        else if (m.qtyChange > 0) stockIn += m.qtyChange;
        else adjusted += m.qtyChange;
      });
      if (!item && !day.length && !opening && !closing) return null;

      const snap = since[0] || {};
      const price = Number(item ? item.sellingPrice : snap.unitPrice) || 0;
      const cost = Number(item ? item.costPrice : snap.unitCost) || 0;

      return {
        category: categoryName,
        item: item ? item.name : `${snap.itemName} (deleted)`,
        unit: item?.unit || '',
        barcode: (item ? item.barcode : snap.barcode) || '',
        customCode: item?.customCode || '',
        categoryCode,
        price: money(price),
        cost: money(cost),
        openingQty: opening,
        stockIn,
        sold,
        adjusted,
        closingQty: closing,
        openingValue: money(opening * price),
        closingValue: money(closing * price),
        closingCostValue: money(closing * cost),
      };
    };

    const rows = [];
    const seen = new Set();
    categories.forEach((cat) => {
      cat.items.forEach((item) => {
        const key = String(item._id);
        seen.add(key);
        const row = buildRow(key, cat.name, item, item._id.getTimestamp(), cat.customCode || '');
        if (row) rows.push(row);
      });
    });
    byItem.forEach((list, key) => {
      if (seen.has(key)) return;
      const row = buildRow(key, list[0].categoryName, null);
      if (row) rows.push(row);
    });

    rows.sort((a, b) => a.category.localeCompare(b.category) || a.item.localeCompare(b.item));
    res.json({ date, rows });
  } catch (error) {
    console.error('Stock valuation error:', error);
    res.status(500).json({ message: 'Failed to build stock valuation' });
  }
};

module.exports = { getStockValuation };