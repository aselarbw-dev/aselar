// Taxation/controllers/Vatcontroller.js
// Request handlers for the VAT service. Business logic will move into a service layer
// as it grows (periods, lines, reconciliation); for now these only talk to the models.
//
// req.user is set by the shared protect middleware.
// Every query is scoped with business: req.user._id.

const { VatProfile, VatPeriod } = require("../models/vatModels");
const periodService = require("../services/periodService");

// Only these fields may be set by the client. `business` always comes from the token,
// and compliance settings (dataPolicy) are deliberately not client-editable.
const PROFILE_FIELDS = [
  "countryCode",
  "vatNumber",
  "category",
  "ratePercent",
  "pricesInclusive",
  "deadlineDays",
  "b2cMode",
  "roundingMode",
  "lateClaimPolicy",
  "openingCreditThebe",
  "firstPeriodStart",
  "dataSource",
];

// These decide how periods are built, so once any period exists they cannot be changed here.
// A later change of category goes through the category change endpoints below.
const LOCKED_FIELDS = ["category", "firstPeriodStart", "openingCreditThebe"];

const DATA_SOURCES = ["invoices", "import"];

const pick = (obj, keys) =>
  keys.reduce((acc, k) => {
    if (obj && obj[k] !== undefined) acc[k] = obj[k];
    return acc;
  }, {});

// A ServiceError becomes a clean JSON reply; anything else goes to the error handler.
const fail = (err, res, next) => {
  if (err instanceof periodService.ServiceError) {
    const body = { message: err.message };
    if (err.details) body.details = err.details;
    return res.status(err.status).json(body);
  }
  return next(err);
};

// Light checks beyond the schema's enum validation. Returns an error string or null.
const checkProfile = (u) => {
  if (u.ratePercent !== undefined) {
    if (
      typeof u.ratePercent !== "number" ||
      !Number.isFinite(u.ratePercent) ||
      u.ratePercent < 0 ||
      u.ratePercent > 100
    ) {
      return "ratePercent must be a number between 0 and 100";
    }
  }
  if (u.deadlineDays !== undefined) {
    if (!Number.isInteger(u.deadlineDays) || u.deadlineDays < 1 || u.deadlineDays > 90) {
      return "deadlineDays must be a whole number between 1 and 90";
    }
  }
  if (u.openingCreditThebe !== undefined) {
    if (!Number.isInteger(u.openingCreditThebe) || u.openingCreditThebe < 0) {
      return "openingCreditThebe must be a whole number of thebe, 0 or more";
    }
  }
  if (u.dataSource !== undefined && !DATA_SOURCES.includes(u.dataSource)) {
    return 'dataSource must be "invoices" or "import"';
  }
  return null;
};

// Is the value the client sent the same as what is stored? (Sending the stored value again is fine.)
const sameValue = (field, sent, stored) => {
  if (field === "firstPeriodStart") {
    const a = new Date(sent).getTime();
    const b = stored ? new Date(stored).getTime() : NaN;
    return Number.isFinite(a) && a === b;
  }
  return sent === stored;
};

// GET /api/vat/ping: proves the auth chain works.
const ping = (req, res) => {
  res.json({ ok: true, business: req.user._id, name: req.user.nameOfBusiness });
};

// GET /api/vat/profile: this business's VAT settings (null until set up).
// `currentCategory` is the filing category in effect today (it differs from `category`, the
// one the first period used, once a category change has started).
const getProfile = async (req, res, next) => {
  try {
    const profile = await VatProfile.findOne({ business: req.user._id }).lean();
    if (!profile) return res.json({ profile: null });
    res.json({ profile: { ...profile, currentCategory: periodService.categoryAt(profile, new Date()) } });
  } catch (err) {
    next(err);
  }
};

// PUT /api/vat/profile: create or update this business's VAT settings.
const updateProfile = async (req, res, next) => {
  try {
    const updates = pick(req.body, PROFILE_FIELDS);
    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ message: "No valid fields to update" });
    }
    const problem = checkProfile(updates);
    if (problem) return res.status(400).json({ message: problem });

    // Once periods exist, the settings that decide how they are built are fixed.
    const periodsExist = await VatPeriod.exists({ business: req.user._id });
    if (periodsExist) {
      const existing = await VatProfile.findOne({ business: req.user._id }).lean();
      if (existing) {
        const locked = LOCKED_FIELDS.filter((f) => updates[f] !== undefined && !sameValue(f, updates[f], existing[f]));
        if (locked.length > 0) {
          return res.status(409).json({
            message:
              "Your filing category, first period and credit brought forward cannot be changed once periods exist. To change your filing category later, schedule a category change instead.",
            details: { locked },
          });
        }
        // Sending the stored value again is harmless: leave it out of the update.
        for (const f of LOCKED_FIELDS) delete updates[f];
        if (Object.keys(updates).length === 0) {
          return res.json({ profile: { ...existing, currentCategory: periodService.categoryAt(existing, new Date()) } });
        }
      }
    }

    const profile = await VatProfile.findOneAndUpdate(
      { business: req.user._id },
      { $set: updates },
      { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true }
    );
       const plain = profile.toObject();
    res.json({ profile: { ...plain, currentCategory: periodService.categoryAt(plain, new Date()) } });
  } catch (err) {
    next(err);
  }
};

// GET /api/vat/profile/category: the category in effect, any change already scheduled, and the
// categories and start dates the business could move to.
const getCategoryState = async (req, res, next) => {
  try {
    res.json(await periodService.categoryState({ business: req.user._id }));
  } catch (err) {
    fail(err, res, next);
  }
};

// POST /api/vat/profile/category-change   body: { category, effectiveFrom: "YYYY-MM-DD" }
const scheduleCategoryChange = async (req, res, next) => {
  try {
    const { category, effectiveFrom } = req.body || {};
    const change = await periodService.scheduleCategoryChange({
      business: req.user._id,
      category,
      effectiveFrom,
      userId: req.user._id,
    });
    res.status(201).json({ change });
  } catch (err) {
    fail(err, res, next);
  }
};

// DELETE /api/vat/profile/category-change: cancels the scheduled change (only before it starts).
const cancelCategoryChange = async (req, res, next) => {
  try {
    res.json(await periodService.cancelCategoryChange({ business: req.user._id }));
  } catch (err) {
    fail(err, res, next);
  }
};

module.exports = {
  ping,
  getProfile,
  updateProfile,
  getCategoryState,
  scheduleCategoryChange,
  cancelCategoryChange,
};