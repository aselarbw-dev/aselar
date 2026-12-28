// ProjectTracker/controllers/reportController.js
//
// Daily reports with photo evidence.
//
// WHO
//   Submit:  project members (manager, foreman, worker). The report belongs to
//            the member who files it. Owners are not project members, so they
//            read reports but do not file them.
//   Read:    owner, manager, accountant see every report on the project.
//            Foremen and workers see only their own.
//   Status:  owner and manager see who has and has not filed on a given day.
//
// EVIDENCE RULES
//   - The report date is calculated by the SERVER (APP_TIMEZONE, default
//     Africa/Gaborone). Nothing can be back-dated.
//   - Photos get the server receive time, a hash of the original upload and a
//     hash of the stored copy. Reports are never edited. A mistake is fixed by
//     an amendment (a new report that points at the original, with a reason).
//   - One original report per member per project per day.
//   - The report, the task progress it changes and the phase status are saved
//     in ONE database transaction: all of it or none of it.
//   - Task progress only goes up through normal reports. Lowering it needs an
//     amendment. Foremen and workers can only report on tasks assigned to them.
//
// REQUEST FORMAT (multipart/form-data)
//   workSummary    text, required
//   issues         text, optional
//   workersOnSite  whole number, optional
//   taskUpdates    JSON text, e.g. [{"taskId":"...","progress":60,"note":"..."}]
//   photoMeta      JSON text, one entry per photo in the same order, e.g.
//                  [{"caption":"Slab","deviceCapturedAt":"2027-01-10T09:30:00Z",
//                    "gps":{"lat":-24.65,"lng":25.9,"accuracyM":12}}]
//   photos         the image files (field name "photos")
//   amends         (amendment only) id of the report being corrected
//   amendReason    (amendment only) why, required with amends

const { mongoose } = require('../../Shared/config'); // adjust path if needed
const { Project, Task, Phase, ProjectMember, DailyReport } = require('../models/projectModels');
const storage = require('../services/storage');
const { processPhoto, PhotoRejected } = require('../services/imagePipeline');

const APP_TIMEZONE = process.env.APP_TIMEZONE || 'Africa/Gaborone';
const MIN_PHOTOS = process.env.REPORT_MIN_PHOTOS === undefined ? 1 : Number(process.env.REPORT_MIN_PHOTOS);
const MAX_PHOTOS = 8; // keep in sync with the upload limit in routes/reportRoutes.js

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
const canSeeAllReports = (req) => !!req.user || ['manager', 'accountant'].includes(req.member.role);

// Runs `work(session)` as one all-or-nothing database transaction. If the
// database is a standalone server without transaction support (some local
// setups), it falls back to running the same steps without a transaction.
async function runAtomically(work) {
  let session = null;
  try {
    session = await mongoose.startSession();
    await session.withTransaction(async () => {
      await work(session);
    });
  } catch (err) {
    const noTransactions = err && (err.code === 20 || /replica set|Transaction numbers/i.test(err.message || ''));
    if (!noTransactions) throw err;
    console.warn('Transactions are not supported by this database. Saving without one (dev only).');
    await work(null);
  } finally {
    if (session) await session.endSession();
  }
}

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

// Multipart sends everything as text, so JSON parts arrive as strings
function jsonField(value, label) {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch (e) {
    throw new HttpError(400, label + ' is not valid JSON');
  }
}

function parsePhotoMeta(meta, fileCount) {
  if (meta === undefined) return [];
  need(Array.isArray(meta), 'photoMeta must be a list');
  need(meta.length <= fileCount, 'photoMeta has more entries than photos');
  return meta.map((m, i) => {
    const label = 'photoMeta ' + (i + 1);
    need(m && typeof m === 'object', label + ' is not valid');
    const out = { caption: textField(m.caption, label + ' caption', { max: 200 }) };

    if (m.deviceCapturedAt !== undefined && m.deviceCapturedAt !== null) {
      const d = new Date(m.deviceCapturedAt);
      need(!isNaN(d.getTime()), label + ' deviceCapturedAt is not a valid date');
      out.deviceCapturedAt = d;
    }

    if (m.gps !== undefined && m.gps !== null) {
      const lat = Number(m.gps.lat);
      const lng = Number(m.gps.lng);
      need(
        Number.isFinite(lat) && lat >= -90 && lat <= 90 && Number.isFinite(lng) && lng >= -180 && lng <= 180,
        label + ' GPS position is not valid'
      );
      out.gps = { lat, lng };
      if (m.gps.accuracyM !== undefined) {
        const acc = Number(m.gps.accuracyM);
        need(Number.isFinite(acc) && acc >= 0, label + ' GPS accuracy is not valid');
        out.gps.accuracyM = acc;
      }
    }
    return out;
  });
}

function parseTaskUpdates(raw) {
  if (raw === undefined) return [];
  need(Array.isArray(raw), 'taskUpdates must be a list');
  need(raw.length <= 100, 'Too many task updates in one report');
  const seen = new Set();
  return raw.map((u, i) => {
    const label = 'Task update ' + (i + 1);
    need(u && typeof u === 'object', label + ' is not valid');
    need(isValidId(u.taskId), label + ': taskId is not valid');
    need(!seen.has(String(u.taskId)), label + ': the same task appears twice');
    seen.add(String(u.taskId));
    need(Number.isInteger(u.progress) && u.progress >= 0 && u.progress <= 100, label + ': progress must be a whole number from 0 to 100');
    return { taskId: String(u.taskId), progress: u.progress, note: textField(u.note, label + ' note', { max: 500 }) };
  });
}

async function getProjectForMember(req) {
  need(isValidId(req.params.projectId) && String(req.member.project) === String(req.params.projectId), 'Project not found', 404);
  const project = await Project.findOne({ _id: req.member.project, business: req.business });
  need(project, 'Project not found', 404);
  return project;
}

// Owners and members: members only ever reach their own project
async function getProjectForReading(req) {
  need(isValidId(req.params.projectId), 'Project not found', 404);
  if (req.member) need(String(req.member.project) === String(req.params.projectId), 'Project not found', 404);
  const project = await Project.findOne({ _id: req.params.projectId, business: req.business });
  need(project, 'Project not found', 404);
  return project;
}

async function shapeReport(report, { withPhotoUrls = false } = {}) {
  const obj = report.toObject();
  if (withPhotoUrls) {
    obj.photos = await Promise.all(
      obj.photos.map(async (p) => {
        const { storageKey, ...rest } = p; // the storage key stays private
        return { ...rest, url: await storage.getSignedUrl(storageKey) };
      })
    );
  } else {
    obj.photoCount = obj.photos.length;
    delete obj.photos;
  }
  return obj;
}

// ===========================================================================
// SUBMIT (members)
// ===========================================================================
exports.submitReport = wrap('submitReport', async (req, res) => {
  const receivedAt = new Date(); // the server's clock is the proof of time
  const member = req.member;
  const project = await getProjectForMember(req);
  need(
    ['planning', 'active'].includes(project.status),
    'Reports cannot be filed while the project is ' + project.status,
    409
  );

  const b = req.body || {};
  const files = req.files || [];
  const reportDate = todayLocal();

  // --- Text fields ---
  const workSummary = textField(b.workSummary, 'Work summary', { required: true, max: 3000 });
  const issues = textField(b.issues, 'Issues', { max: 2000 });

  let workersOnSite;
  if (b.workersOnSite !== undefined && b.workersOnSite !== '') {
    workersOnSite = Number(b.workersOnSite);
    need(Number.isInteger(workersOnSite) && workersOnSite >= 0 && workersOnSite <= 10000, 'workersOnSite must be a whole number');
  }

  // --- Photos: need at least MIN_PHOTOS ---
  need(files.length >= MIN_PHOTOS, 'Attach at least ' + MIN_PHOTOS + ' photo' + (MIN_PHOTOS === 1 ? '' : 's') + ' taken today');
  need(files.length <= MAX_PHOTOS, 'Attach at most ' + MAX_PHOTOS + ' photos per report');
  const photoMeta = parsePhotoMeta(jsonField(b.photoMeta, 'photoMeta'), files.length);

  // --- Amendment or original? ---
  let original = null;
  const isAmendment = !!b.amends;
  let amendReason;
  if (isAmendment) {
    need(isValidId(b.amends), 'amends is not a valid report id');
    amendReason = textField(b.amendReason, 'Reason for the amendment', { required: true, max: 500 });
    original = await DailyReport.findOne({ _id: b.amends, project: project._id, business: req.business });
    need(original, 'The report you are amending was not found', 404);
    need(
      String(original.author) === String(member._id) || member.role === 'manager',
      'Only the author or a manager can amend a report',
      403
    );
  } else {
    const existing = await DailyReport.findOne({
      project: project._id,
      author: member._id,
      reportDate,
      isAmendment: false,
    }).select('_id');
    need(!existing, 'You already filed a report today. To correct it, submit an amendment.', 409);
  }

  // --- Task updates ---
  const updates = parseTaskUpdates(jsonField(b.taskUpdates, 'taskUpdates'));
  const tasks = updates.length
    ? await Task.find({ _id: { $in: updates.map((u) => u.taskId) }, project: project._id, business: req.business })
    : [];
  need(tasks.length === updates.length, 'One or more tasks were not found on this project', 404);
  const taskById = new Map(tasks.map((t) => [String(t._id), t]));

  updates.forEach((u) => {
    const task = taskById.get(u.taskId);
    if (['foreman', 'worker'].includes(member.role)) {
      need(task.assignedTo.some((id) => String(id) === String(member._id)), 'You can only report on tasks assigned to you', 403);
    }
    if (!isAmendment) {
      need(
        u.progress >= task.progress,
        '"' + task.title + '" is already at ' + task.progress + '%. Progress cannot go down in a normal report. Submit an amendment to correct it.',
        409
      );
    }
  });

  // --- Process every photo first, so a bad file fails before anything is saved ---
  const processed = [];
  for (let i = 0; i < files.length; i++) {
    try {
      processed.push(await processPhoto(files[i].buffer));
    } catch (err) {
      if (err instanceof PhotoRejected) throw new HttpError(400, 'Photo ' + (i + 1) + ' ' + err.message);
      throw err;
    }
  }

  // --- Upload, then build the photo records ---
  const photos = [];
  for (let i = 0; i < processed.length; i++) {
    const p = processed[i];
    const meta = photoMeta[i] || {};
    const storageKey = storage.buildKey(String(req.business), String(project._id), reportDate);
    await storage.putObject(storageKey, p.buffer, p.mimeType);
    photos.push({
      storageKey,
      mimeType: p.mimeType,
      sha256: p.sha256,
      sizeBytes: p.sizeBytes,
      originalMimeType: p.originalMimeType,
      originalSha256: p.originalSha256,
      originalSizeBytes: p.originalSizeBytes,
      caption: meta.caption,
      receivedAt,
      deviceCapturedAt: meta.deviceCapturedAt,
      gps: meta.gps,
    });
  }

  // --- Save everything or nothing ---
  const phaseIds = [...new Set(tasks.map((t) => String(t.phase)))];
  const payload = {
    business: req.business,
    project: project._id,
    phase: phaseIds.length === 1 ? phaseIds[0] : undefined,
    author: member._id,
    authorName: member.name,
    reportDate,
    submittedAt: receivedAt,
    workSummary,
    issues,
    workersOnSite,
    taskUpdates: updates.map((u) => ({ task: u.taskId, progress: u.progress, note: u.note })),
    photos,
    isAmendment,
    amends: original ? original._id : undefined,
    amendReason,
  };

  let report;
  try {
    await runAtomically(async (session) => {
      const opts = session ? { session } : {};
      const [created] = await DailyReport.create([payload], opts);
      report = created;

      for (const u of updates) {
        const task = taskById.get(u.taskId);

        // New status from the new progress
        let status = task.status;
        if (u.progress >= 100) status = 'done';
        else if (task.status === 'done') status = 'in_progress'; // an amendment lowered it
        else if (u.progress > 0 && ['not_started', 'blocked'].includes(task.status)) status = 'in_progress';

        const set = { progress: u.progress };
        const update = { $set: set };
        if (status !== task.status) set.status = status;
        if (status === 'done' && task.status !== 'done') set.completedAt = receivedAt;
        if (status !== 'done' && task.status === 'done') update.$unset = { completedAt: '' };

        // A normal report may only move progress forward. The filter makes this
        // safe even if two reports arrive at the same moment.
        const filter = { _id: task._id, project: project._id, business: req.business };
        if (!isAmendment) filter.progress = { $lte: u.progress };

        const result = await Task.updateOne(filter, update, opts);
        if (result.matchedCount === 0) {
          throw new HttpError(409, '"' + task.title + '" was updated by someone else while you were reporting. Refresh and try again.');
        }
      }

      if (phaseIds.length) {
        await Phase.updateMany(
          { _id: { $in: phaseIds }, business: req.business, status: 'not_started' },
          { $set: { status: 'in_progress' } },
          opts
        );
      }
    });
  } catch (err) {
    // The photos are already in storage but no report points at them.
    // Harmless (private, unreferenced), but logged so they can be cleaned up.
    console.error('ORPHANED_PHOTOS (no report was saved):', JSON.stringify(photos.map((p) => p.storageKey)));
    // Two taps at the same moment: the unique index stops the second one
    if (err && err.code === 11000) {
      throw new HttpError(409, 'You already filed a report today. To correct it, submit an amendment.');
    }
    throw err;
  }

  res.status(201).json({ report: await shapeReport(report, { withPhotoUrls: true }) });
});

// ===========================================================================
// READ
// ===========================================================================
exports.listReports = wrap('listReports', async (req, res) => {
  const project = await getProjectForReading(req);
  const filter = { project: project._id, business: req.business };

  if (!canSeeAllReports(req)) {
    filter.author = req.member._id; // foremen and workers: own reports only
  } else if (req.query.author) {
    need(isValidId(req.query.author), 'author is not a valid id');
    filter.author = req.query.author;
  }
  if (req.query.date) {
    need(/^\d{4}-\d{2}-\d{2}$/.test(req.query.date), 'date must be like 2027-01-31');
    filter.reportDate = req.query.date;
  }

  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 100);
  const reports = await DailyReport.find(filter).sort({ reportDate: -1, submittedAt: -1 }).limit(limit);
  res.json({ reports: await Promise.all(reports.map((r) => shapeReport(r))) });
});

exports.getReport = wrap('getReport', async (req, res) => {
  const project = await getProjectForReading(req);
  need(isValidId(req.params.reportId), 'Report not found', 404);

  const report = await DailyReport.findOne({ _id: req.params.reportId, project: project._id, business: req.business });
  need(report && (canSeeAllReports(req) || String(report.author) === String(req.member._id)), 'Report not found', 404);

  res.json({ report: await shapeReport(report, { withPhotoUrls: true }) });
});

// Who has filed on a day and who is missing (owner and manager)
exports.reportStatus = wrap('reportStatus', async (req, res) => {
  const project = await getProjectForReading(req);
  const date = req.query.date || todayLocal();
  need(/^\d{4}-\d{2}-\d{2}$/.test(date), 'date must be like 2027-01-31');

  const [members, reports] = await Promise.all([
    ProjectMember.find({
      project: project._id,
      business: req.business,
      status: { $ne: 'removed' },
      role: { $in: ['manager', 'foreman', 'worker'] },
    }).select('name role'),
    DailyReport.find({ project: project._id, business: req.business, reportDate: date }).select('author submittedAt'),
  ]);

  const filedBy = new Map();
  reports.forEach((r) => {
    const key = String(r.author);
    if (!filedBy.has(key) || r.submittedAt < filedBy.get(key)) filedBy.set(key, r.submittedAt);
  });

  const filed = [];
  const missing = [];
  members.forEach((m) => {
    const entry = { memberId: m._id, name: m.name, role: m.role };
    if (filedBy.has(String(m._id))) filed.push({ ...entry, submittedAt: filedBy.get(String(m._id)) });
    else missing.push(entry);
  });

  res.json({ date, filed, missing });
});