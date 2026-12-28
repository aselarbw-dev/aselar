// ProjectTracker/models/projectModels.js
//
// Models for the Aselar Project Tracker service (construction, civil works,
// architecture and other service businesses).
//
// RULES USED HERE (same as the rest of Aselar):
//  - One shared mongoose instance (shared/auth/config).
//  - Money is stored as INTEGER THEBE (P1.00 = 100). Never floats.
//  - Every document carries `business` (the owner account id). EVERY query in
//    the controllers must filter by `business` so one client can never see
//    another client's projects.
//  - No cross-service model imports. `User` is referenced by name only.
//  - Records that act as evidence (DailyReport, Expense) are never edited or
//    deleted. Corrections are new records (amendments) or a void flag.
//
// NEW IN THIS VERSION
//  - Phase: endDate (target date) is required, plus completedAt (actual).
//  - Task: completedAt (actual).
//  - Photos: mimeType is lowercased and restricted to a known list; the
//    original upload's type and hash are kept next to the stored (JPEG) copy.
//  - ProjectMember: phone is required and normalised; PIN fields for the
//    phone + PIN login (hash only, never the PIN itself).
//  - Constants for the "max concurrent projects" rule (enforced in the
//    project controller, not in the schema).
//  - Expense: can be recorded (and voided) by the owner as well as by a
//    project member; the void also records who did it.
//
// DEPENDENCY: npm install bcryptjs

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
// shared/auth/config.js exports { mongoose, connectDB, ... }, so destructure it.
// Adjust the path to where the shared folder sits from this file. Keep the
// letter case exactly as on disk (Render runs Linux, which is case-sensitive).
const { mongoose } = require('../../Shared/config');
const { Schema } = mongoose;

// ---------------------------------------------------------------------------
// Constants (exported so controllers use the same values)
// ---------------------------------------------------------------------------

// One account can run at most this many projects at once. Kept in one place
// so it can later be tied to a plan tier. Override with MAX_CONCURRENT_PROJECTS.
const MAX_CONCURRENT_PROJECTS = Number(process.env.MAX_CONCURRENT_PROJECTS) || 5;
// Only these statuses use up a project slot. Completed/cancelled free it.
const COUNTED_PROJECT_STATUSES = ['planning', 'active', 'on_hold'];

const COST_CATEGORIES = [
  'materials',
  'labour',
  'equipment',
  'subcontractor',
  'transport',
  'permits',
  'other',
];

const MEMBER_ROLES = ['manager', 'foreman', 'worker', 'accountant'];

// Image types we accept. The upload code detects the REAL type from the
// file's first bytes (never from the extension or the phone's claim) and
// stores it here in lowercase. .jpg and .jpeg are both image/jpeg.
const ALLOWED_PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

const PIN_LENGTH = 6;
const PIN_REGEX = new RegExp('^\\d{' + PIN_LENGTH + '}$');
const PIN_BCRYPT_COST = 10;
// Used to burn the same time when a phone number is unknown, so login timing
// does not reveal which phone numbers exist.
const DUMMY_PIN_HASH = bcrypt.hashSync('dummy-pin-value', PIN_BCRYPT_COST);

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

// Integer thebe field (rejects 12.5, "abc", negatives)
const thebe = (extra = {}) => ({
  type: Number,
  min: 0,
  validate: {
    validator: Number.isInteger,
    message: '{PATH} must be a whole number of thebe',
  },
  ...extra,
});

// Cleans a phone number so the same number is always stored the same way.
//  - "+267 71 234 567" -> "+26771234567"
//  - "0027 71234567"   -> "+2771234567"
//  - local "71234567"  -> "+26771234567" only if DEFAULT_COUNTRY_CODE=267 is
//    set in .env (nothing country-specific is hard-coded). Without it the
//    digits are stored as typed.
// Returns '' when the number is not usable (7-15 digits required).
function normalizePhone(raw) {
  if (raw === undefined || raw === null) return '';
  let p = String(raw).trim().replace(/[\s\-().]/g, '');
  if (p.startsWith('00')) p = '+' + p.slice(2);
  const hasPlus = p.startsWith('+');
  const digits = p.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return '';
  if (hasPlus) return '+' + digits;

  const cc = String(process.env.DEFAULT_COUNTRY_CODE || '').replace(/\D/g, '');
  if (cc) return '+' + cc + digits.replace(/^0+/, '');
  return digits;
}

// ---------------------------------------------------------------------------
// 1. PROJECT
// ---------------------------------------------------------------------------
const projectSchema = new Schema(
  {
    business: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },

    name: { type: String, required: true, trim: true, maxlength: 150 },
    description: { type: String, trim: true, maxlength: 2000 },
    location: { type: String, trim: true, maxlength: 250 },

    // The person who paid for the work
    client: {
      name: { type: String, trim: true, maxlength: 150 },
      phone: { type: String, trim: true, maxlength: 30 },
      email: { type: String, trim: true, lowercase: true, maxlength: 150 },
    },

    budgetTotal: thebe({ required: true }),
    currency: { type: String, default: 'BWP', uppercase: true, maxlength: 3 },

    startDate: { type: Date, required: true },
    endDate: { type: Date }, // overall target completion date

    status: {
      type: String,
      enum: ['planning', 'active', 'on_hold', 'completed', 'cancelled'],
      default: 'planning',
      index: true,
    },

    // Reminder behaviour (used by the nightly cron later). SMS is off by
    // default because it costs money; email and WhatsApp are the defaults.
    reminders: {
      dailyReportTime: { type: String, default: '17:00' }, // Africa/Gaborone, HH:mm
      email: { type: Boolean, default: true },
      sms: { type: Boolean, default: false },
      budgetAlertPercent: { type: Number, default: 80, min: 1, max: 100 },
    },
  },
  { timestamps: true }
);
projectSchema.index({ business: 1, status: 1, createdAt: -1 });

// ---------------------------------------------------------------------------
// 2. PHASE  (e.g. Foundation, Walls, Roofing, Finishing)
// ---------------------------------------------------------------------------
const budgetLineSchema = new Schema(
  {
    category: { type: String, enum: COST_CATEGORIES, required: true },
    description: { type: String, trim: true, maxlength: 200 },
    amount: thebe({ required: true }),
  },
  { _id: true }
);

const phaseSchema = new Schema(
  {
    business: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },

    name: { type: String, required: true, trim: true, maxlength: 150 },
    order: { type: Number, default: 0 }, // display / sequence order

    startDate: { type: Date },
    // TARGET: the date this phase must be finished by. Required, because
    // without it a phase can never be flagged as late.
    endDate: { type: Date, required: true },
    // ACTUAL: set automatically when status becomes 'completed'.
    completedAt: { type: Date },

    // Cost breakdown for this phase
    budgetLines: [budgetLineSchema],
    // Total for the phase. Always recalculated from budgetLines when lines exist.
    budget: thebe({ default: 0 }),

    status: {
      type: String,
      enum: ['not_started', 'in_progress', 'completed', 'on_hold'],
      default: 'not_started',
    },
  },
  { timestamps: true }
);
phaseSchema.index({ project: 1, order: 1 });
phaseSchema.index({ business: 1, endDate: 1 }); // "phases due this month"

// Hooks below take no `next` and just return. That works on every Mongoose
// version (Mongoose 9 removed next() in hooks).
phaseSchema.pre('validate', function () {
  if (this.budgetLines && this.budgetLines.length > 0) {
    this.budget = this.budgetLines.reduce((sum, l) => sum + (l.amount || 0), 0);
  }
  if (this.startDate && this.endDate && this.endDate < this.startDate) {
    this.invalidate('endDate', 'Phase target date cannot be before its start date');
  }
});

phaseSchema.pre('save', function () {
  if (this.isModified('status')) {
    if (this.status === 'completed' && !this.completedAt) this.completedAt = new Date();
    if (this.status !== 'completed') this.completedAt = undefined;
  }
});

// ---------------------------------------------------------------------------
// 3. TASK  (what progress is measured against)
// ---------------------------------------------------------------------------
const taskSchema = new Schema(
  {
    business: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    phase: { type: Schema.Types.ObjectId, ref: 'Phase', required: true, index: true },

    title: { type: String, required: true, trim: true, maxlength: 200 },
    plannedStart: { type: Date },
    plannedEnd: { type: Date },
    completedAt: { type: Date }, // actual, set automatically when status = 'done'

    // Bigger tasks count more towards phase/project progress
    weight: { type: Number, default: 1, min: 1 },

    // 0-100. Only changed through submitted daily reports (service layer).
    progress: { type: Number, default: 0, min: 0, max: 100 },

    assignedTo: [{ type: Schema.Types.ObjectId, ref: 'ProjectMember' }],

    status: {
      type: String,
      enum: ['not_started', 'in_progress', 'done', 'blocked'],
      default: 'not_started',
    },
  },
  { timestamps: true }
);
taskSchema.index({ project: 1, phase: 1 });

taskSchema.pre('save', function () {
  if (this.isModified('status')) {
    if (this.status === 'done' && !this.completedAt) this.completedAt = new Date();
    if (this.status !== 'done') this.completedAt = undefined;
  }
});

// ---------------------------------------------------------------------------
// 4. PROJECT MEMBER  (team on a project, with a role, phone + PIN login)
// ---------------------------------------------------------------------------
// A member can be an existing seller/user (user set) or someone registered
// just for the project. Login is phone + 6-digit PIN, so no SMS is needed.
// The PIN is only ever stored as a bcrypt hash.
//
// One PIN per person per business: a worker added to a second project of the
// same business (same phone) keeps the same PIN, so they remember only one.
const projectMemberSchema = new Schema(
  {
    business: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },

    user: { type: Schema.Types.ObjectId, ref: 'User' }, // optional link to an account

    name: { type: String, required: true, trim: true, maxlength: 120 },
    phone: { type: String, required: true, trim: true, maxlength: 30, set: normalizePhone },
    email: { type: String, trim: true, lowercase: true, maxlength: 150 },

    role: { type: String, enum: MEMBER_ROLES, default: 'worker' },

    // invited = created, has not logged in yet
    status: { type: String, enum: ['invited', 'active', 'removed'], default: 'invited' },

    // --- PIN login ---
    pinHash: { type: String, select: false }, // never returned unless asked for
    mustChangePin: { type: Boolean, default: true }, // true until they pick their own
    pinChangedAt: { type: Date }, // tokens issued before this stop working
    failedAttempts: { type: Number, default: 0 },
    lockedUntil: { type: Date },
    lastLoginAt: { type: Date },
  },
  { timestamps: true }
);
projectMemberSchema.index({ project: 1, status: 1 });
projectMemberSchema.index({ business: 1, phone: 1 });
projectMemberSchema.index({ phone: 1, status: 1 }); // used by login

// Hashes a PIN (throws if it is not exactly PIN_LENGTH digits)
projectMemberSchema.statics.hashPin = async function (plainPin) {
  if (!PIN_REGEX.test(String(plainPin))) {
    throw new Error('PIN must be exactly ' + PIN_LENGTH + ' digits');
  }
  return bcrypt.hash(String(plainPin), PIN_BCRYPT_COST);
};

// Spends the same time as a real check (used for unknown phone numbers)
projectMemberSchema.statics.burnTime = async function (plainPin) {
  await bcrypt.compare(String(plainPin), DUMMY_PIN_HASH);
};

// The document must have been loaded with .select('+pinHash')
projectMemberSchema.methods.checkPin = async function (plainPin) {
  if (!this.pinHash) return false;
  return bcrypt.compare(String(plainPin), this.pinHash);
};

projectMemberSchema.methods.isLocked = function () {
  return !!this.lockedUntil && this.lockedUntil > new Date();
};

// ---------------------------------------------------------------------------
// 5. DAILY REPORT  (evidence: created once, never edited)
// ---------------------------------------------------------------------------
// A report is created only when the member SUBMITS it, so every field is
// immutable. `submittedAt` is stamped by the server, never taken from the
// phone. To correct a mistake, submit a new report with isAmendment = true
// and `amends` pointing at the original.
const photoSchema = new Schema(
  {
    storageKey: { type: String, required: true }, // S3 object key (private bucket)

    // The STORED copy (normally the JPEG we converted to)
    mimeType: {
      type: String,
      enum: ALLOWED_PHOTO_TYPES,
      lowercase: true,
      trim: true,
      default: 'image/jpeg',
    },
    sha256: { type: String, required: true }, // hash of the stored file
    sizeBytes: { type: Number },

    // What the phone ACTUALLY uploaded (type detected from the file's bytes)
    originalMimeType: {
      type: String,
      enum: ALLOWED_PHOTO_TYPES,
      lowercase: true,
      trim: true,
      required: true,
    },
    originalSha256: { type: String, required: true }, // hash of the upload as received
    originalSizeBytes: { type: Number },

    caption: { type: String, trim: true, maxlength: 200 },

    // Server clock at the moment the upload arrived (this is the proof)
    receivedAt: { type: Date, required: true, default: Date.now },
    // What the phone claimed (kept for comparison only, not trusted)
    deviceCapturedAt: { type: Date },

    gps: {
      lat: { type: Number },
      lng: { type: Number },
      accuracyM: { type: Number },
    },
  },
  { _id: true }
);

const taskUpdateSchema = new Schema(
  {
    task: { type: Schema.Types.ObjectId, ref: 'Task', required: true },
    progress: { type: Number, required: true, min: 0, max: 100 }, // progress after this report
    note: { type: String, trim: true, maxlength: 500 },
  },
  { _id: false }
);

const dailyReportSchema = new Schema(
  {
    business: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true, immutable: true },
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true, immutable: true },
    phase: { type: Schema.Types.ObjectId, ref: 'Phase', immutable: true },

    author: { type: Schema.Types.ObjectId, ref: 'ProjectMember', required: true, index: true, immutable: true },
    authorName: { type: String, required: true, immutable: true }, // snapshot, survives renames

    // 'YYYY-MM-DD' in Africa/Gaborone, calculated by the server
    reportDate: { type: String, required: true, index: true, immutable: true },
    submittedAt: { type: Date, required: true, default: Date.now, immutable: true },

    workSummary: { type: String, required: true, trim: true, maxlength: 3000, immutable: true },
    issues: { type: String, trim: true, maxlength: 2000, immutable: true },
    workersOnSite: { type: Number, min: 0, immutable: true },

    taskUpdates: { type: [taskUpdateSchema], immutable: true },
    photos: { type: [photoSchema], immutable: true },

    isAmendment: { type: Boolean, default: false, immutable: true },
    amends: { type: Schema.Types.ObjectId, ref: 'DailyReport', immutable: true },
    amendReason: { type: String, trim: true, maxlength: 500, immutable: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

// One original report per member per project per day (amendments are allowed
// as extra records)
dailyReportSchema.index(
  { project: 1, author: 1, reportDate: 1 },
  { unique: true, partialFilterExpression: { isAmendment: false } }
);

// Block deletion of evidence at the model level
['deleteOne', 'deleteMany', 'findOneAndDelete'].forEach((op) => {
  dailyReportSchema.pre(op, function () {
    throw new Error('Daily reports cannot be deleted. Submit an amendment instead.');
  });
});

// ---------------------------------------------------------------------------
// 6. EXPENSE  (money spent, against a phase and cost category)
// ---------------------------------------------------------------------------
// Amount and details are immutable. A wrong entry is VOIDED (kept, but
// excluded from totals), then re-entered correctly.
const expenseSchema = new Schema(
  {
    business: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true, immutable: true },
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true, immutable: true },
    phase: { type: Schema.Types.ObjectId, ref: 'Phase', required: true, index: true, immutable: true },

    category: { type: String, enum: COST_CATEGORIES, required: true, immutable: true },
    description: { type: String, required: true, trim: true, maxlength: 300, immutable: true },
    amount: thebe({ required: true, immutable: true }),
    expenseDate: { type: Date, required: true, immutable: true },

    // Who recorded it: a project member, OR the owner (an Aselar account holder)
    recordedBy: { type: Schema.Types.ObjectId, ref: 'ProjectMember', immutable: true },
    recordedByUser: { type: Schema.Types.ObjectId, ref: 'User', immutable: true },
    recordedByName: { type: String, required: true, immutable: true },

    receiptPhoto: {
      storageKey: { type: String, immutable: true },
      mimeType: { type: String, enum: ALLOWED_PHOTO_TYPES, lowercase: true, immutable: true },
      sha256: { type: String, immutable: true },
      receivedAt: { type: Date, immutable: true },
    },

    // Only these fields may change after creation
    status: { type: String, enum: ['recorded', 'voided'], default: 'recorded', index: true },
    voidedAt: { type: Date },
    voidedBy: { type: Schema.Types.ObjectId, ref: 'ProjectMember' },
    voidedByUser: { type: Schema.Types.ObjectId, ref: 'User' },
    voidedByName: { type: String, trim: true, maxlength: 120 },
    voidReason: { type: String, trim: true, maxlength: 300 },
  },
  { timestamps: true }
);
expenseSchema.index({ project: 1, phase: 1, status: 1 });
expenseSchema.index({ project: 1, expenseDate: -1 });

// Exactly one kind of recorder is required
expenseSchema.pre('validate', function () {
  if (!this.recordedBy && !this.recordedByUser) {
    this.invalidate('recordedBy', 'An expense must be recorded by a project member or the owner');
  }
});

['deleteOne', 'deleteMany', 'findOneAndDelete'].forEach((op) => {
  expenseSchema.pre(op, function () {
    throw new Error('Expenses cannot be deleted. Void the entry instead.');
  });
});

// ---------------------------------------------------------------------------
// 7. REPORT LINK  (shareable client link, v1: snapshot that burns on open)
// ---------------------------------------------------------------------------
// Only the HASH of the token is stored. The raw token exists once, in the
// link sent to the client. The link is consumed when the client taps
// "Open report" on the landing page (not on page load), so WhatsApp / email
// link previews cannot use it up.
const reportLinkSchema = new Schema(
  {
    business: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },

    kind: { type: String, enum: ['daily_report', 'audit_report'], required: true },
    reportRef: { type: Schema.Types.ObjectId }, // DailyReport id (audit reports later)

    tokenHash: { type: String, required: true, unique: true },
    expiresAt: { type: Date, required: true },

    status: {
      type: String,
      enum: ['active', 'used', 'expired', 'revoked'],
      default: 'active',
      index: true,
    },

    sentVia: { type: String, enum: ['whatsapp', 'email', 'sms', 'manual'] },
    sentTo: { type: String, trim: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },

    // First confirmed open, plus a log of every attempt
    openedAt: { type: Date },
    accessLog: [
      {
        at: { type: Date, default: Date.now },
        ipHash: { type: String },
        userAgent: { type: String, maxlength: 300 },
        outcome: { type: String, enum: ['opened', 'blocked_expired', 'blocked_used', 'blocked_revoked'] },
      },
    ],
  },
  { timestamps: true }
);

// Creates a raw token (put in the link) and its hash (save in the database)
reportLinkSchema.statics.generateToken = function () {
  const token = crypto.randomBytes(32).toString('hex');
  return { token, tokenHash: this.hashToken(token) };
};

reportLinkSchema.statics.hashToken = function (token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
};

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------
const Project = mongoose.models.Project || mongoose.model('Project', projectSchema);
const Phase = mongoose.models.Phase || mongoose.model('Phase', phaseSchema);
const Task = mongoose.models.Task || mongoose.model('Task', taskSchema);
const ProjectMember =
  mongoose.models.ProjectMember || mongoose.model('ProjectMember', projectMemberSchema);
const DailyReport =
  mongoose.models.DailyReport || mongoose.model('DailyReport', dailyReportSchema);
const Expense = mongoose.models.Expense || mongoose.model('Expense', expenseSchema);
const ReportLink =
  mongoose.models.ReportLink || mongoose.model('ReportLink', reportLinkSchema);

module.exports = {
  Project,
  Phase,
  Task,
  ProjectMember,
  DailyReport,
  Expense,
  ReportLink,
  // constants and helpers
  COST_CATEGORIES,
  MEMBER_ROLES,
  ALLOWED_PHOTO_TYPES,
  MAX_CONCURRENT_PROJECTS,
  COUNTED_PROJECT_STATUSES,
  PIN_LENGTH,
  PIN_REGEX,
  normalizePhone,
};