// ProjectTracker/controllers/projectController.js
//
// Projects, phases and tasks.
//
// WHO CAN DO WHAT
//   Owner (Aselar account holder): everything. Only the owner creates and
//                                  edits projects and phases.
//   Manager:    add/edit tasks and assign people, read everything incl. money.
//   Accountant: read everything incl. money (expenses come later).
//   Foreman / Worker: read only what is assigned to them (their tasks, the
//                     project and phase outlines). Money fields are hidden.
//
// RULES ENFORCED HERE
//   - Max concurrent projects per account (MAX_CONCURRENT_PROJECTS, default 5).
//     Only planning / active / on_hold projects use a slot.
//   - Phases need a target end date. Late/overdue flags are calculated from it.
//   - Phase budgets can never add up to more than the project budget.
//   - Task progress is NOT editable here. It only changes through submitted
//     daily reports (coming next).
//   - Nothing is deleted. Projects are cancelled, phases put on hold.
//
// CONVENTIONS
//   - Money: whole numbers of thebe (P1.00 = 100), as in the rest of Aselar.
//   - Dates: 'YYYY-MM-DD' strings. A target day ends at 24:00 local time
//     (LOCAL_UTC_OFFSET_HOURS, default 2 for Africa/Gaborone).
//   - EVERY query filters by req.business (set by the auth middleware).

const { mongoose } = require('../../Shared/config'); // adjust path if needed
const {
  Project,
  Phase,
  Task,
  ProjectMember,
  COST_CATEGORIES,
  MAX_CONCURRENT_PROJECTS,
  COUNTED_PROJECT_STATUSES,
} = require('../models/projectModels');

const DAY_MS = 24 * 60 * 60 * 1000;
const LOCAL_UTC_OFFSET_HOURS = Number(process.env.LOCAL_UTC_OFFSET_HOURS ?? 2);

const PROJECT_STATUSES = Project.schema.path('status').enumValues;
const PHASE_STATUSES = Phase.schema.path('status').enumValues;
// 'done' is deliberately missing: it is set when a report brings progress to 100
const TASK_STATUSES_SETTABLE = ['not_started', 'in_progress', 'blocked'];
const TASK_STATUSES_ALL = Task.schema.path('status').enumValues;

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

// Wraps a handler so errors become clean JSON responses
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
const roleOf = (req) => (req.user ? 'owner' : req.member.role);
const canSeeMoney = (req) => ['owner', 'manager', 'accountant'].includes(roleOf(req));
const isFieldWorker = (req) => !!req.member && ['foreman', 'worker'].includes(req.member.role);

const money = (project, thebe) => project.currency + ' ' + (thebe / 100).toFixed(2);

function textField(value, label, { required = false, max = 200 } = {}) {
  if (value === undefined) {
    need(!required, label + ' is required');
    return undefined;
  }
  need(typeof value === 'string', label + ' must be text');
  const t = value.trim();
  need(!required || t.length > 0, label + ' is required');
  need(t.length <= max, label + ' is too long (max ' + max + ' characters)');
  return t;
}

function moneyField(value, label, { required = false } = {}) {
  if (value === undefined) {
    need(!required, label + ' is required');
    return undefined;
  }
  need(Number.isInteger(value) && value >= 0, label + ' must be a whole number of thebe (P1.00 = 100)');
  return value;
}

function dateField(value, label, { required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    need(!required, label + ' is required');
    return value === undefined ? undefined : null; // null = clear it
  }
  need(
    typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value),
    label + ' must be a date like 2026-03-31'
  );
  const d = new Date(value + 'T00:00:00.000Z');
  need(!isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value, label + ' is not a valid date');
  return d;
}

function idField(value, label) {
  need(isValidId(value), label + ' is not a valid id');
  return value;
}

// The moment a target day is over (24:00 local time)
function endOfTargetDay(date) {
  return new Date(date.getTime() + DAY_MS - LOCAL_UTC_OFFSET_HOURS * 60 * 60 * 1000);
}

// Late / overdue flags from a target date
function scheduleInfo(targetDate, isDone, completedAt) {
  if (!targetDate) return {};
  const due = endOfTargetDay(targetDate);
  if (isDone && completedAt) {
    const late = completedAt > due;
    return { completedLate: late, daysLate: late ? Math.ceil((completedAt - due) / DAY_MS) : 0 };
  }
  const now = new Date();
  if (!isDone && now > due) return { isOverdue: true, daysOverdue: Math.ceil((now - due) / DAY_MS) };
  return { isOverdue: false, daysOverdue: 0 };
}

// ---------------------------------------------------------------------------
// Input parsing for the nested bits
// ---------------------------------------------------------------------------
function parseClient(input) {
  if (input === undefined) return undefined;
  need(input && typeof input === 'object', 'client must be an object');
  const out = {};
  if (input.name !== undefined) out.name = textField(input.name, 'Client name', { max: 150 });
  if (input.phone !== undefined) out.phone = textField(input.phone, 'Client phone', { max: 30 });
  if (input.email !== undefined) {
    const e = textField(input.email, 'Client email', { max: 150 });
    need(e === '' || /^\S+@\S+\.\S+$/.test(e), 'Client email is not valid');
    out.email = e.toLowerCase();
  }
  return out;
}

function parseReminders(input) {
  if (input === undefined) return undefined;
  need(input && typeof input === 'object', 'reminders must be an object');
  const out = {};
  if (input.dailyReportTime !== undefined) {
    need(/^([01]\d|2[0-3]):[0-5]\d$/.test(input.dailyReportTime), 'dailyReportTime must be like 17:00');
    out.dailyReportTime = input.dailyReportTime;
  }
  ['email', 'sms'].forEach((k) => {
    if (input[k] !== undefined) {
      need(typeof input[k] === 'boolean', 'reminders.' + k + ' must be true or false');
      out[k] = input[k];
    }
  });
  if (input.budgetAlertPercent !== undefined) {
    need(
      Number.isInteger(input.budgetAlertPercent) &&
        input.budgetAlertPercent >= 1 &&
        input.budgetAlertPercent <= 100,
      'budgetAlertPercent must be a whole number from 1 to 100'
    );
    out.budgetAlertPercent = input.budgetAlertPercent;
  }
  return out;
}

function parseBudgetLines(lines) {
  need(Array.isArray(lines), 'budgetLines must be a list');
  need(lines.length <= 50, 'A phase can have at most 50 cost lines');
  return lines.map((l, i) => {
    need(l && typeof l === 'object', 'Cost line ' + (i + 1) + ' is not valid');
    need(
      COST_CATEGORIES.includes(l.category),
      'Cost line ' + (i + 1) + ': category must be one of ' + COST_CATEGORIES.join(', ')
    );
    return {
      category: l.category,
      description: textField(l.description, 'Cost line ' + (i + 1) + ' description', { max: 200 }),
      amount: moneyField(l.amount, 'Cost line ' + (i + 1) + ' amount', { required: true }),
    };
  });
}

// ---------------------------------------------------------------------------
// Rules that need the database
// ---------------------------------------------------------------------------

// Project slots. excludeId lets a project that is already counted be edited.
async function assertProjectSlot(business, excludeId) {
  const filter = { business, status: { $in: COUNTED_PROJECT_STATUSES } };
  if (excludeId) filter._id = { $ne: excludeId };
  const used = await Project.countDocuments(filter);
  need(
    used < MAX_CONCURRENT_PROJECTS,
    'You can run at most ' + MAX_CONCURRENT_PROJECTS + ' projects at once. Complete or cancel one first.',
    409
  );
}

async function phaseBudgetTotal(project, excludePhaseId) {
  const match = { project: project._id, business: project.business };
  if (excludePhaseId) match._id = { $ne: excludePhaseId };
  const rows = await Phase.aggregate([{ $match: match }, { $group: { _id: null, total: { $sum: '$budget' } } }]);
  return rows.length ? rows[0].total : 0;
}

function assertProjectOpen(project) {
  need(
    ['planning', 'active', 'on_hold'].includes(project.status),
    'This project is ' + project.status + ' and can no longer be changed',
    409
  );
}

// Weighted progress per phase and overall, from task progress
async function taskProgress(project) {
  const rows = await Task.aggregate([
    { $match: { project: project._id, business: project.business } },
    {
      $group: {
        _id: '$phase',
        weight: { $sum: '$weight' },
        weighted: { $sum: { $multiply: ['$weight', '$progress'] } },
        tasks: { $sum: 1 },
        done: { $sum: { $cond: [{ $eq: ['$status', 'done'] }, 1, 0] } },
      },
    },
  ]);
  const byPhase = new Map();
  let weight = 0;
  let weighted = 0;
  rows.forEach((r) => {
    byPhase.set(String(r._id), {
      taskCount: r.tasks,
      tasksDone: r.done,
      progress: r.weight ? Math.round(r.weighted / r.weight) : 0,
    });
    weight += r.weight;
    weighted += r.weighted;
  });
  return { byPhase, overall: weight ? Math.round(weighted / weight) : 0 };
}

// Finds a project the caller may see. Returns null (-> 404) otherwise, so the
// existence of other accounts' projects is never revealed.
async function findAccessibleProject(req, projectId) {
  if (!isValidId(projectId)) return null;
  if (req.member && String(req.member.project) !== String(projectId)) return null;
  return Project.findOne({ _id: projectId, business: req.business });
}

async function getProjectOr404(req, projectId) {
  const project = await findAccessibleProject(req, projectId);
  need(project, 'Project not found', 404);
  return project;
}

// Every person assigned must be on THIS project and not removed
async function validateAssignees(project, ids) {
  need(Array.isArray(ids), 'assignedTo must be a list of member ids');
  const unique = [...new Set(ids.map(String))];
  unique.forEach((id) => idField(id, 'assignedTo member id'));
  if (unique.length === 0) return [];
  const found = await ProjectMember.find({
    _id: { $in: unique },
    project: project._id,
    business: project.business,
    status: { $ne: 'removed' },
  }).select('_id');
  need(found.length === unique.length, 'Everyone assigned must be an active member of this project');
  return unique;
}

// ---------------------------------------------------------------------------
// Response shapers (hide money from foremen and workers)
// ---------------------------------------------------------------------------
function shapeProject(req, project, extra = {}) {
  const obj = project.toObject();
  if (!canSeeMoney(req)) {
    delete obj.budgetTotal;
    delete obj.client;
  }
  return { ...obj, ...extra };
}

function shapePhase(req, phase, stats) {
  const obj = phase.toObject();
  if (!canSeeMoney(req)) {
    delete obj.budget;
    delete obj.budgetLines;
  }
  return {
    ...obj,
    ...scheduleInfo(obj.endDate, obj.status === 'completed', obj.completedAt),
    taskCount: stats ? stats.taskCount : 0,
    tasksDone: stats ? stats.tasksDone : 0,
    progress: stats ? stats.progress : 0,
  };
}

function shapeTask(task) {
  const obj = task.toObject();
  return { ...obj, ...scheduleInfo(obj.plannedEnd, obj.status === 'done', obj.completedAt) };
}

// ===========================================================================
// PROJECTS
// ===========================================================================

// OWNER: create
exports.createProject = wrap('createProject', async (req, res) => {
  const business = req.user._id;
  const b = req.body || {};

  const name = textField(b.name, 'Project name', { required: true, max: 150 });
  const budgetTotal = moneyField(b.budgetTotal, 'Project budget', { required: true });
  const startDate = dateField(b.startDate, 'Start date', { required: true });
  const endDate = dateField(b.endDate, 'End date');
  need(!endDate || endDate >= startDate, 'End date cannot be before the start date');

  const status = b.status === undefined ? 'planning' : b.status;
  need(['planning', 'active'].includes(status), 'A new project starts as planning or active');

  await assertProjectSlot(business);

  const project = await Project.create({
    business,
    createdBy: req.user._id,
    name,
    description: textField(b.description, 'Description', { max: 2000 }),
    location: textField(b.location, 'Location', { max: 250 }),
    client: parseClient(b.client),
    budgetTotal,
    startDate,
    endDate: endDate || undefined,
    status,
    reminders: parseReminders(b.reminders),
  });

  res.status(201).json({ project: shapeProject(req, project) });
});

// OWNER + MEMBERS: list (members see only their own project)
exports.listProjects = wrap('listProjects', async (req, res) => {
  const filter = { business: req.business };
  if (req.member) filter._id = req.member.project;
  if (req.query.status) {
    need(PROJECT_STATUSES.includes(req.query.status), 'Unknown status filter');
    filter.status = req.query.status;
  }

  const projects = await Project.find(filter).sort({ createdAt: -1 }).limit(100);
  const out = { projects: projects.map((p) => shapeProject(req, p)) };

  if (req.user) {
    const used = await Project.countDocuments({
      business: req.business,
      status: { $in: COUNTED_PROJECT_STATUSES },
    });
    out.slots = { used, max: MAX_CONCURRENT_PROJECTS };
  }
  res.json(out);
});

// OWNER + MEMBERS: one project with progress
exports.getProject = wrap('getProject', async (req, res) => {
  const project = await getProjectOr404(req, req.params.projectId);
  const progress = await taskProgress(project);
  const extra = { progress: progress.overall, ...scheduleInfo(project.endDate, project.status === 'completed') };

  if (canSeeMoney(req)) {
    const allocated = await phaseBudgetTotal(project);
    extra.budgetAllocated = allocated;
    extra.budgetUnallocated = project.budgetTotal - allocated;
  }
  res.json({ project: shapeProject(req, project, extra) });
});

// OWNER: update
exports.updateProject = wrap('updateProject', async (req, res) => {
  need(isValidId(req.params.projectId), 'Project not found', 404);
  const project = await Project.findOne({ _id: req.params.projectId, business: req.business });
  need(project, 'Project not found', 404);
  const b = req.body || {};

  const name = textField(b.name, 'Project name', { max: 150 });
  if (name !== undefined) {
    need(name.length > 0, 'Project name is required');
    project.name = name;
  }
  const description = textField(b.description, 'Description', { max: 2000 });
  if (description !== undefined) project.description = description;
  const location = textField(b.location, 'Location', { max: 250 });
  if (location !== undefined) project.location = location;

  const client = parseClient(b.client);
  if (client) Object.entries(client).forEach(([k, v]) => project.set('client.' + k, v));
  const reminders = parseReminders(b.reminders);
  if (reminders) Object.entries(reminders).forEach(([k, v]) => project.set('reminders.' + k, v));

  const startDate = dateField(b.startDate, 'Start date');
  if (startDate) project.startDate = startDate;
  const endDate = dateField(b.endDate, 'End date');
  if (endDate !== undefined) project.endDate = endDate || undefined;
  need(!project.endDate || project.endDate >= project.startDate, 'End date cannot be before the start date');

  // The budget can never drop below what is already given out to phases
  const budgetTotal = moneyField(b.budgetTotal, 'Project budget');
  if (budgetTotal !== undefined) {
    const allocated = await phaseBudgetTotal(project);
    need(
      budgetTotal >= allocated,
      'Budget cannot be less than the ' + money(project, allocated) + ' already given to phases',
      409
    );
    project.budgetTotal = budgetTotal;
  }

  if (b.status !== undefined && b.status !== project.status) {
    need(PROJECT_STATUSES.includes(b.status), 'Status must be one of ' + PROJECT_STATUSES.join(', '));
    // Re-opening, or moving into a counted status, needs a free slot
    const wasCounted = COUNTED_PROJECT_STATUSES.includes(project.status);
    const willCount = COUNTED_PROJECT_STATUSES.includes(b.status);
    if (willCount && !wasCounted) await assertProjectSlot(req.business, project._id);
    project.status = b.status;
  }

  await project.save();
  res.json({ project: shapeProject(req, project) });
});

// ===========================================================================
// PHASES
// ===========================================================================

// OWNER + MEMBERS: list with progress and late flags
exports.listPhases = wrap('listPhases', async (req, res) => {
  const project = await getProjectOr404(req, req.params.projectId);
  const phases = await Phase.find({ project: project._id, business: req.business }).sort({
    order: 1,
    createdAt: 1,
  });
  const progress = await taskProgress(project);
  res.json({ phases: phases.map((p) => shapePhase(req, p, progress.byPhase.get(String(p._id)))) });
});

// OWNER: create
exports.createPhase = wrap('createPhase', async (req, res) => {
  const project = await getProjectOr404(req, req.params.projectId);
  assertProjectOpen(project);
  const b = req.body || {};

  const name = textField(b.name, 'Phase name', { required: true, max: 150 });
  const startDate = dateField(b.startDate, 'Start date');
  const endDate = dateField(b.endDate, 'Target end date', { required: true });
  need(!startDate || endDate >= startDate, 'Target end date cannot be before the start date');

  let budgetLines = [];
  let budget = 0;
  if (b.budgetLines !== undefined) {
    budgetLines = parseBudgetLines(b.budgetLines);
    budget = budgetLines.reduce((sum, l) => sum + l.amount, 0);
  } else if (b.budget !== undefined) {
    budget = moneyField(b.budget, 'Phase budget');
  }

  const allocated = await phaseBudgetTotal(project);
  need(
    allocated + budget <= project.budgetTotal,
    'Phase budgets would exceed the project budget by ' + money(project, allocated + budget - project.budgetTotal),
    409
  );

  let order = b.order;
  if (order === undefined) {
    const last = await Phase.findOne({ project: project._id, business: req.business }).sort({ order: -1 }).select('order');
    order = last ? last.order + 1 : 1;
  }
  need(Number.isInteger(order) && order >= 0, 'order must be a whole number');

  const phase = await Phase.create({
    business: req.business,
    project: project._id,
    name,
    order,
    startDate: startDate || undefined,
    endDate,
    budgetLines,
    budget,
  });

  res.status(201).json({ phase: shapePhase(req, phase) });
});

// OWNER: update
exports.updatePhase = wrap('updatePhase', async (req, res) => {
  const project = await getProjectOr404(req, req.params.projectId);
  assertProjectOpen(project);
  need(isValidId(req.params.phaseId), 'Phase not found', 404);
  const phase = await Phase.findOne({ _id: req.params.phaseId, project: project._id, business: req.business });
  need(phase, 'Phase not found', 404);
  const b = req.body || {};

  const name = textField(b.name, 'Phase name', { max: 150 });
  if (name !== undefined) {
    need(name.length > 0, 'Phase name is required');
    phase.name = name;
  }

  const startDate = dateField(b.startDate, 'Start date');
  if (startDate !== undefined) phase.startDate = startDate || undefined;
  const endDate = dateField(b.endDate, 'Target end date');
  need(endDate !== null, 'Target end date is required');
  if (endDate) phase.endDate = endDate;
  need(!phase.startDate || phase.endDate >= phase.startDate, 'Target end date cannot be before the start date');

  if (b.order !== undefined) {
    need(Number.isInteger(b.order) && b.order >= 0, 'order must be a whole number');
    phase.order = b.order;
  }

  // Budget: either replace the cost lines, or set a plain total when there are no lines
  let newBudget = phase.budget;
  if (b.budgetLines !== undefined) {
    const lines = parseBudgetLines(b.budgetLines);
    phase.budgetLines = lines;
    newBudget = lines.reduce((sum, l) => sum + l.amount, 0);
    if (lines.length === 0 && b.budget !== undefined) newBudget = moneyField(b.budget, 'Phase budget');
  } else if (b.budget !== undefined) {
    need(phase.budgetLines.length === 0, 'This phase has cost lines. Edit the lines instead of the total.');
    newBudget = moneyField(b.budget, 'Phase budget');
  }
  if (newBudget !== phase.budget || b.budgetLines !== undefined) {
    const others = await phaseBudgetTotal(project, phase._id);
    need(
      others + newBudget <= project.budgetTotal,
      'Phase budgets would exceed the project budget by ' + money(project, others + newBudget - project.budgetTotal),
      409
    );
    phase.budget = newBudget;
  }

  if (b.status !== undefined) {
    need(PHASE_STATUSES.includes(b.status), 'Status must be one of ' + PHASE_STATUSES.join(', '));
    phase.status = b.status; // completedAt is handled by the model
  }

  await phase.save();
  res.json({ phase: shapePhase(req, phase) });
});

// ===========================================================================
// TASKS
// ===========================================================================

// OWNER + MEMBERS: foremen and workers only see tasks assigned to them
exports.listTasks = wrap('listTasks', async (req, res) => {
  const project = await getProjectOr404(req, req.params.projectId);
  const filter = { project: project._id, business: req.business };

  if (req.query.phase) filter.phase = idField(req.query.phase, 'phase');
  if (req.query.status) {
    need(TASK_STATUSES_ALL.includes(req.query.status), 'Unknown status filter');
    filter.status = req.query.status;
  }
  if (isFieldWorker(req)) filter.assignedTo = req.member._id;

  const tasks = await Task.find(filter)
    .sort({ plannedEnd: 1, createdAt: 1 })
    .limit(500)
    .populate('assignedTo', 'name role');
  res.json({ tasks: tasks.map(shapeTask) });
});

// OWNER + MANAGER: create
exports.createTask = wrap('createTask', async (req, res) => {
  const project = await getProjectOr404(req, req.params.projectId);
  assertProjectOpen(project);
  need(isValidId(req.params.phaseId), 'Phase not found', 404);
  const phase = await Phase.findOne({ _id: req.params.phaseId, project: project._id, business: req.business });
  need(phase, 'Phase not found', 404);
  const b = req.body || {};

  const title = textField(b.title, 'Task title', { required: true, max: 200 });
  const plannedStart = dateField(b.plannedStart, 'Planned start');
  const plannedEnd = dateField(b.plannedEnd, 'Planned end');
  need(!plannedStart || !plannedEnd || plannedEnd >= plannedStart, 'Planned end cannot be before planned start');

  let weight = 1;
  if (b.weight !== undefined) {
    need(Number.isInteger(b.weight) && b.weight >= 1 && b.weight <= 100, 'weight must be a whole number from 1 to 100');
    weight = b.weight;
  }

  const assignedTo = b.assignedTo === undefined ? [] : await validateAssignees(project, b.assignedTo);

  const task = await Task.create({
    business: req.business,
    project: project._id,
    phase: phase._id,
    title,
    plannedStart: plannedStart || undefined,
    plannedEnd: plannedEnd || undefined,
    weight,
    assignedTo,
  });

  res.status(201).json({ task: shapeTask(task) });
});

// OWNER + MANAGER: update (also how people are assigned)
exports.updateTask = wrap('updateTask', async (req, res) => {
  const project = await getProjectOr404(req, req.params.projectId);
  assertProjectOpen(project);
  need(isValidId(req.params.taskId), 'Task not found', 404);
  const task = await Task.findOne({ _id: req.params.taskId, project: project._id, business: req.business });
  need(task, 'Task not found', 404);
  const b = req.body || {};

  need(b.progress === undefined, 'Progress is updated through daily reports, not here');
  need(b.status !== 'done', 'A task becomes done when a daily report brings it to 100%');

  const title = textField(b.title, 'Task title', { max: 200 });
  if (title !== undefined) {
    need(title.length > 0, 'Task title is required');
    task.title = title;
  }

  const plannedStart = dateField(b.plannedStart, 'Planned start');
  if (plannedStart !== undefined) task.plannedStart = plannedStart || undefined;
  const plannedEnd = dateField(b.plannedEnd, 'Planned end');
  if (plannedEnd !== undefined) task.plannedEnd = plannedEnd || undefined;
  need(
    !task.plannedStart || !task.plannedEnd || task.plannedEnd >= task.plannedStart,
    'Planned end cannot be before planned start'
  );

  if (b.weight !== undefined) {
    need(Number.isInteger(b.weight) && b.weight >= 1 && b.weight <= 100, 'weight must be a whole number from 1 to 100');
    task.weight = b.weight;
  }

  if (b.status !== undefined) {
    need(TASK_STATUSES_SETTABLE.includes(b.status), 'Status must be one of ' + TASK_STATUSES_SETTABLE.join(', '));
    need(task.status !== 'done', 'A completed task cannot be reopened here');
    task.status = b.status;
  }

  if (b.assignedTo !== undefined) task.assignedTo = await validateAssignees(project, b.assignedTo);

  await task.save();
  const populated = await task.populate('assignedTo', 'name role');
  res.json({ task: shapeTask(populated) });
});

// ===========================================================================
// TEAM LIST (so owners and managers can pick people to assign)
// ===========================================================================
exports.listMembers = wrap('listMembers', async (req, res) => {
  const project = await getProjectOr404(req, req.params.projectId);
  const members = await ProjectMember.find({
    project: project._id,
    business: req.business,
    status: { $ne: 'removed' },
  })
    .select('name phone role status lastLoginAt mustChangePin')
    .sort({ name: 1 });
  res.json({ members });
});