// ProjectTracker/routes/expenseRoutes.js
//
// Mounted at /api/projects/:projectId/expenses in index.js
//
//   POST /                    record an expense (JSON, or multipart with a "receipt" file)
//   GET  /                    list (filters: phase, category, status, from, to, page, limit)
//   GET  /summary             budget vs spend per phase and category, with flags
//   GET  /:expenseId          one expense with a short-lived signed receipt link
//   POST /:expenseId/void     void an expense (owner and accountant only)
//
// Owners always pass requireRole. Members need one of the listed roles.
// Foremen and workers are refused everywhere here.

const express = require('express');
const multer = require('multer');
const { protectAny, requireRole } = require('../middleware/projectAuth');
const {
  createExpense,
  listExpenses,
  getExpense,
  voidExpense,
  expenseSummary,
} = require('../controllers/expenseController');

const router = express.Router({ mergeParams: true });

const MAX_RECEIPT_BYTES = 8 * 1024 * 1024;

// One optional file in the field "receipt". Plain JSON requests pass straight through.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_RECEIPT_BYTES, files: 1, fields: 20, fieldSize: 100 * 1024 },
});

function receiveReceipt(req, res, next) {
  upload.single('receipt')(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ message: 'The receipt photo must be ' + MAX_RECEIPT_BYTES / 1024 / 1024 + ' MB or smaller' });
      }
      if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
        return res.status(400).json({ message: 'Send one receipt photo, in the field named "receipt"' });
      }
      return res.status(400).json({ message: 'Upload problem: ' + err.message });
    }
    console.error('Upload error:', err && err.message);
    return res.status(400).json({ message: 'The upload could not be read' });
  });
}

const canRecord = requireRole('manager', 'accountant');

router.post('/', protectAny, canRecord, receiveReceipt, createExpense);

// "/summary" must come before "/:expenseId"
router.get('/summary', protectAny, canRecord, expenseSummary);
router.get('/', protectAny, canRecord, listExpenses);
router.get('/:expenseId', protectAny, canRecord, getExpense);

// Owner and accountant only
router.post('/:expenseId/void', protectAny, requireRole('accountant'), voidExpense);

module.exports = router;