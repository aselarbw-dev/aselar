// ProjectTracker/controllers/expenseController.js
//
// Project expenses: recorded against a phase and a cost category, checked
// against the budget, with an optional receipt photo.
//
// WHO
//   Record:  owner, manager, accountant
//   Read:    owner, manager, accountant
//   Void:    owner, accountant (a manager cannot undo money entries)
//   Foremen and workers have no access to expenses at all.
//
// RULES
//   - Money is a whole number of thebe (P1.00 = 100), at least 1.
//   - An expense is NEVER edited or deleted. A wrong entry is voided (with a
//     reason, who and when) and entered again correctly. Voided entries stay
//     on record but are left out of every total.
//   - Spending over a budget is NOT blocked, because real projects overrun and
//     the books must show the truth. Instead the response carries warnings,
//     and the summary flags phases and categories that are over budget or
//     burning money faster than the work progresses.
//   - Expenses are accepted on planning, active, on-hold and completed
//     projects (final supplier bills arrive late), not on cancelled ones.
//   - The expense date cannot be in the future.
//
// REQUEST FORMAT for POST /
//   JSON, or multipart/form-data when attaching a receipt (field "receipt").
//   phaseId, category, description, amount (thebe), expenseDate (YYYY-MM-DD,
//   optional, defaults to today).

const { mongoose } = require('../../Shared/config'); // adjust path if needed
const { Project, Phase, Task, Expense, COST_CATEGORIES } = require('../models/projectModels');
const storage = require('../services/storage');
const { processPhoto, PhotoRejected } = require('../services/imagePipeline');

const APP_TIMEZONE = process.env.APP_TIMEZONE || 'Africa/Gaborone';
// A phase is flagged when its % of budget spent is this many points ahead of its % of work done
const BURN_GAP_POINTS = Number(process.env.EFFICIENCY_BURN_GAP) || 15;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const need = (condition, message, status = 400) => {
  if (!condition) throw new HttpError(status, message);
};

const wrap = (label, fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ message: err.message });
    if (err && err.name === 'ValidationError') {
      const first = Object.values(err.errors)[0];
      return res.status(400).json({ message: first ? first.message : 'Invalid data' });
    }
    console.error(label + ' error:', err && err.message);
    return res.status(500).json({ message: 'Something went wrong' });
  }
};

const isValidId = (id) => mongoose.Types.ObjectId.isValid(id);
const todayLocal = () => new Date().toLocaleDateString('en-CA', { timeZone: APP_TIMEZONE }); // YYYY-MM-DD
const money = (project, thebe) => project.currency + ' ' + (thebe / 100).toFixed(2);
const pct = (part, whole) => (whole > 0 ? Math.round((part * 100) / whole) : null);

function textField(value, label, { required = false, max = 200 } = {}) {
  if (value === undefined || value === null) {
    need(!required, label + ' is required');
    return undefined;
  }
  need(typeof value === 'string', label + ' must be text');
  const t = value.trim();
  need(!required || t.length > 0, label + ' is required');
  need(t.length <= max, label + ' is too long (max ' + max + ' characters)');
  return t.length ? t : undefined;
}

// Accepts a JSON number, or digits as text (multipart sends everything as text)
function amountField(value) {
  let n = value;
  if (typeof n === 'string' && /^\d+$/.test(n)) n = Number(n);
  need(
    Number.isInteger(n) && n >= 1 && n <= 100000000000,
    'Amount must be a whole number of thebe greater than 0 (P1.00 = 100)'
  );
  return n;
}

function dateText(value) {
  if (value === undefined || value === null || value === '') return todayLocal();
  need(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value), 'expenseDate must be a date like 2027-01-31');
  const d = new Date(value + 'T00:00:00.000Z');
  need(!isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value, 'expenseDate is not a valid date');
  need(value <= todayLocal(), 'The expense date cannot be in the future');
  return value;
}

async function getProject(req) {
  need(isValidId(req.params.projectId), 'Project not found', 404);
  if (req.member) need(String(req.member.project) === String(req.params.projectId), 'Project not found', 404);
  const project = await Project.findOne({ _id: req.params.projectId, business: req.business });
  need(project, 'Project not found', 404);
  return project;
}

// Who is doing this: a project member or the owner
function actorFields(req, memberKey, userKey, nameKey) {
  if (req.member) return { [memberKey]: req.member._id, [nameKey]: req.member.name };
  const name = String(req.user.name || req.user.email || 'Owner').slice(0, 120);
  return { [userKey]: req.user._id, [nameKey]: name };
}

async function shapeExpense(expense, { withReceiptUrl = false } = {}) {
  const obj = expense.toObject();
  const receipt = obj.receiptPhoto;
  const hasReceipt = !!(receipt && receipt.storageKey);
  obj.hasReceipt = hasReceipt;
  if (hasReceipt && withReceiptUrl) {
    obj.receiptPhoto = {
      mimeType: receipt.mimeType,
      sha256: receipt.sha256,
      receivedAt: receipt.receivedAt,
      url: await storage.getSignedUrl(receipt.storageKey),
    };
  } else {
    delete obj.receiptPhoto; // the storage key stays private
  }
  return obj;
}

// Recorded (not voided) spend grouped by phase and category
function spendByPhaseAndCategory(project) {
  return Expense.aggregate([
    { $match: { project: project._id, business: project.business, status: 'recorded' } },
    { $group: { _id: { phase: '$phase', category: '$category' }, spent: { $sum: '$amount' } } },
  ]);
}

// Weighted work progress per phase and overall (from task progress)
async function progressByPhase(project) {
  const rows = await Task.aggregate([
    { $match: { project: project._id, business: project.business } },
    {
      $group: {
        _id: '$phase',
        weight: { $sum: '$weight' },
        weighted: { $sum: { $multiply: ['$weight', '$progress'] } },
      },
    },
  ]);
  const byPhase = new Map();
  let weight = 0;
  let weighted = 0;
  rows.forEach((r) => {
    byPhase.set(String(r._id), r.weight ? Math.round(r.weighted / r.weight) : 0);
    weight += r.weight;
    weighted += r.weighted;
  });
  return { byPhase, overall: weight ? Math.round(weighted / weight) : 0 };
}

// Warnings after recording an expense
function budgetWarnings(project, phase, category, rows) {
  const warnings = [];
  let phaseSpent = 0;
  let categorySpent = 0;
  let projectSpent = 0;
  rows.forEach((r) => {
    projectSpent += r.spent;
    if (String(r._id.phase) === String(phase._id)) {
      phaseSpent += r.spent;
      if (r._id.category === category) categorySpent += r.spent;
    }
  });

  const categoryBudget = phase.budgetLines.filter((l) => l.category === category).reduce((s, l) => s + l.amount, 0);
  if (categorySpent > categoryBudget) {
    warnings.push({
      type: 'category_over_budget',
      message:
        '"' + category + '" spending in ' + phase.name + ' is ' + money(project, categorySpent) +
        ', over its budget of ' + money(project, categoryBudget),
    });
  }
  if (phaseSpent > phase.budget) {
    warnings.push({
      type: 'phase_over_budget',
      message: phase.name + ' has spent ' + money(project, phaseSpent) + ', over its budget of ' + money(project, phase.budget),
    });
  }
  if (projectSpent > project.budgetTotal) {
    warnings.push({
      type: 'project_over_budget',
      message: 'The project has spent ' + money(project, projectSpent) + ', over its budget of ' + money(project, project.budgetTotal),
    });
  } else {
    const alertAt = (project.reminders && project.reminders.budgetAlertPercent) || 80;
    const used = pct(projectSpent, project.budgetTotal);
    if (used !== null && used >= alertAt) {
      warnings.push({ type: 'budget_alert', message: 'The project has used ' + used + '% of its budget' });
    }
  }
  return { warnings, phaseSpent, projectSpent };
}

// ===========================================================================
// RECORD
// ===========================================================================
exports.createExpense = wrap('createExpense', async (req, res) => {
  const project = await getProject(req);
  need(project.status !== 'cancelled', 'This project is cancelled and no longer accepts expenses', 409);
  const b = req.body || {};

  need(isValidId(b.phaseId), 'phaseId is required');
  const phase = await Phase.findOne({ _id: b.phaseId, project: project._id, business: req.business }).select(
    'name budget budgetLines'
  );
  need(phase, 'Phase not found on this project', 404);

  need(COST_CATEGORIES.includes(b.category), 'category must be one of ' + COST_CATEGORIES.join(', '));
  const description = textField(b.description, 'Description', { required: true, max: 300 });
  const amount = amountField(b.amount);
  const expenseDay = dateText(b.expenseDate);

  // Optional receipt photo (same checks and conversion as report photos)
  let receiptPhoto;
  if (req.file) {
    let processed;
    try {
      processed = await processPhoto(req.file.buffer);
    } catch (err) {
      if (err instanceof PhotoRejected) throw new HttpError(400, 'Receipt photo ' + err.message);
      throw err;
    }
    const storageKey = storage.buildKey(String(req.business), String(project._id), todayLocal());
    await storage.putObject(storageKey, processed.buffer, processed.mimeType);
    receiptPhoto = {
      storageKey,
      mimeType: processed.mimeType,
      sha256: processed.sha256,
      receivedAt: new Date(),
    };
  }

  let expense;
  try {
    expense = await Expense.create({
      business: req.business,
      project: project._id,
      phase: phase._id,
      category: b.category,
      description,
      amount,
      expenseDate: new Date(expenseDay + 'T00:00:00.000Z'),
      ...actorFields(req, 'recordedBy', 'recordedByUser', 'recordedByName'),
      receiptPhoto,
    });
  } catch (err) {
    if (receiptPhoto) console.error('ORPHANED_PHOTOS (no expense was saved):', JSON.stringify([receiptPhoto.storageKey]));
    throw err;
  }

  const rows = await spendByPhaseAndCategory(project);
  const { warnings, phaseSpent, projectSpent } = budgetWarnings(project, phase, b.category, rows);

  res.status(201).json({
    expense: await shapeExpense(expense),
    warnings,
    totals: { phaseSpent, projectSpent },
  });
});

// ===========================================================================
// READ
// ===========================================================================
exports.listExpenses = wrap('listExpenses', async (req, res) => {
  const project = await getProject(req);
  const q = req.query;
  const filter = { project: project._id, business: req.business };

  if (q.phase) {
    need(isValidId(q.phase), 'phase is not a valid id');
    filter.phase = q.phase;
  }
  if (q.category) {
    need(COST_CATEGORIES.includes(q.category), 'Unknown category filter');
    filter.category = q.category;
  }
  if (q.status) {
    need(['recorded', 'voided'].includes(q.status), 'status must be recorded or voided');
    filter.status = q.status;
  }
  if (q.from || q.to) {
    filter.expenseDate = {};
    if (q.from) {
      need(/^\d{4}-\d{2}-\d{2}$/.test(q.from), 'from must be a date like 2027-01-31');
      filter.expenseDate.$gte = new Date(q.from + 'T00:00:00.000Z');
    }
    if (q.to) {
      need(/^\d{4}-\d{2}-\d{2}$/.test(q.to), 'to must be a date like 2027-01-31');
      filter.expenseDate.$lte = new Date(q.to + 'T00:00:00.000Z');
    }
  }

  const limit = Math.min(Math.max(parseInt(q.limit, 10) || 50, 1), 100);
  const page = Math.max(parseInt(q.page, 10) || 1, 1);

  const [expenses, total] = await Promise.all([
    Expense.find(filter)
      .sort({ expenseDate: -1, createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    Expense.countDocuments(filter),
  ]);

  res.json({ expenses: await Promise.all(expenses.map((e) => shapeExpense(e))), page, limit, total });
});

exports.getExpense = wrap('getExpense', async (req, res) => {
  const project = await getProject(req);
  need(isValidId(req.params.expenseId), 'Expense not found', 404);
  const expense = await Expense.findOne({ _id: req.params.expenseId, project: project._id, business: req.business });
  need(expense, 'Expense not found', 404);
  res.json({ expense: await shapeExpense(expense, { withReceiptUrl: true }) });
});

// ===========================================================================
// VOID (owner and accountant)
// ===========================================================================
exports.voidExpense = wrap('voidExpense', async (req, res) => {
  const project = await getProject(req);
  need(isValidId(req.params.expenseId), 'Expense not found', 404);
  const reason = textField((req.body || {}).reason, 'Reason', { required: true, max: 300 });

  const expense = await Expense.findOne({ _id: req.params.expenseId, project: project._id, business: req.business });
  need(expense, 'Expense not found', 404);
  need(expense.status === 'recorded', 'This expense is already voided', 409);

  const set = {
    status: 'voided',
    voidedAt: new Date(),
    voidReason: reason,
    ...actorFields(req, 'voidedBy', 'voidedByUser', 'voidedByName'),
  };
  // The status condition makes a double-tap harmless
  const updated = await Expense.findOneAndUpdate({ _id: expense._id, status: 'recorded' }, { $set: set }, { new: true });
  need(updated, 'This expense is already voided', 409);

  res.json({ expense: await shapeExpense(updated) });
});

// ===========================================================================
// SUMMARY: budget vs spend per phase and category, with efficiency flags
// ===========================================================================
exports.expenseSummary = wrap('expenseSummary', async (req, res) => {
  const project = await getProject(req);

  const [phases, rows, progress] = await Promise.all([
    Phase.find({ project: project._id, business: req.business }).sort({ order: 1, createdAt: 1 }),
    spendByPhaseAndCategory(project),
    progressByPhase(project),
  ]);

  const spentByPhase = new Map();
  const spentByPhaseCategory = new Map();
  let projectSpent = 0;
  rows.forEach((r) => {
    const ph = String(r._id.phase);
    projectSpent += r.spent;
    spentByPhase.set(ph, (spentByPhase.get(ph) || 0) + r.spent);
    spentByPhaseCategory.set(ph + '|' + r._id.category, r.spent);
  });

  let allocated = 0;
  const phaseRows = phases.map((phase) => {
    const id = String(phase._id);
    const spent = spentByPhase.get(id) || 0;
    const percentSpent = pct(spent, phase.budget);
    const progressPercent = progress.byPhase.get(id) || 0;
    allocated += phase.budget;

    const categories = COST_CATEGORIES.map((category) => {
      const budget = phase.budgetLines.filter((l) => l.category === category).reduce((s, l) => s + l.amount, 0);
      const catSpent = spentByPhaseCategory.get(id + '|' + category) || 0;
      return { category, budget, spent: catSpent, remaining: budget - catSpent, overBudget: catSpent > budget };
    }).filter((c) => c.budget > 0 || c.spent > 0);

    return {
      phaseId: phase._id,
      name: phase.name,
      status: phase.status,
      budget: phase.budget,
      spent,
      remaining: phase.budget - spent,
      percentSpent,
      progress: progressPercent,
      overBudget: spent > phase.budget,
      // Burning money faster than the work is moving
      spendingAheadOfProgress: percentSpent !== null && percentSpent - progressPercent >= BURN_GAP_POINTS,
      categories,
    };
  });

  const projectPercent = pct(projectSpent, project.budgetTotal);
  const alertAt = (project.reminders && project.reminders.budgetAlertPercent) || 80;

  res.json({
    currency: project.currency,
    project: {
      budgetTotal: project.budgetTotal,
      allocatedToPhases: allocated,
      unallocated: project.budgetTotal - allocated,
      spent: projectSpent,
      remaining: project.budgetTotal - projectSpent,
      percentSpent: projectPercent,
      progress: progress.overall,
      overBudget: projectSpent > project.budgetTotal,
      budgetAlert: projectPercent !== null && projectPercent >= alertAt,
      spendingAheadOfProgress: projectPercent !== null && projectPercent - progress.overall >= BURN_GAP_POINTS,
    },
    phases: phaseRows,
  });
});