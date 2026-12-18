// ProjectTracker/controllers/memberAuthController.js
//
// Phone + PIN login for project members. No SMS involved:
//  - The owner creates a member; the response shows a temporary 6-digit PIN
//    ONCE. The owner gives it to the worker in person or over WhatsApp.
//  - The worker logs in with phone + PIN and must pick their own PIN first.
//  - One PIN per person per business: if the same phone is added to another
//    project of the same business, the existing PIN is reused.
//
// Endpoints (see routes/memberAuthRoutes.js):
//   POST /                  owner   createMember
//   POST /:id/reset-pin     owner   resetMemberPin
//   POST /login             public  memberLogin
//   POST /change-pin        member  changePin
//   GET  /me                member  getMe
//   POST /switch            member  switchProject

const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { mongoose } = require('../../Shared/config'); // adjust path if needed
const {
  Project,
  ProjectMember,
  MEMBER_ROLES,
  PIN_LENGTH,
  PIN_REGEX,
  normalizePhone,
} = require('../models/projectModels');

const MAX_FAILED_ATTEMPTS = 5;
const LOCK_MINUTES = 15;
const MEMBER_TOKEN_EXPIRES_IN = process.env.MEMBER_JWT_EXPIRES_IN || '1d';

const isValidId = (id) => mongoose.Types.ObjectId.isValid(id);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Rejects easy-to-guess PINs: 000000, 123456, 654321, 123123, 121212 ...
function isWeakPin(pin) {
  if (/^(\d)\1+$/.test(pin)) return true; // all the same digit
  if ('0123456789'.includes(pin) || '9876543210'.includes(pin)) return true; // sequence
  const half = pin.length / 2;
  if (Number.isInteger(half) && pin.slice(0, half) === pin.slice(half)) return true; // 123123
  return false;
}

// Random PIN from the crypto generator (never Math.random)
function generatePin() {
  let pin;
  do {
    pin = String(crypto.randomInt(0, 10 ** PIN_LENGTH)).padStart(PIN_LENGTH, '0');
  } while (isWeakPin(pin));
  return pin;
}

function signMemberToken(member) {
  return jwt.sign(
    { memberId: member._id.toString(), type: 'member' },
    process.env.JWT_SECRET,
    { expiresIn: MEMBER_TOKEN_EXPIRES_IN }
  );
}

function publicMember(member) {
  return {
    id: member._id,
    name: member.name,
    phone: member.phone,
    role: member.role,
    project: member.project,
    business: member.business,
    mustChangePin: member.mustChangePin,
  };
}

// Counts a wrong PIN and locks the record after too many
async function registerFailure(member) {
  const next = (member.failedAttempts || 0) + 1;
  if (next >= MAX_FAILED_ATTEMPTS) {
    await ProjectMember.updateOne(
      { _id: member._id },
      { $set: { failedAttempts: 0, lockedUntil: new Date(Date.now() + LOCK_MINUTES * 60 * 1000) } }
    );
  } else {
    await ProjectMember.updateOne({ _id: member._id }, { $set: { failedAttempts: next } });
  }
}

const INVALID_LOGIN = { message: 'Invalid phone number or PIN' };
const LOCKED_MESSAGE = {
  message: 'Too many wrong attempts. Try again in a few minutes, or ask your manager to reset your PIN.',
};

// ---------------------------------------------------------------------------
// OWNER: create a member (returns the temporary PIN once)
// ---------------------------------------------------------------------------
exports.createMember = async (req, res) => {
  try {
    const business = req.user._id;
    const { projectId, name, phone, email, role } = req.body;

    if (!projectId || !isValidId(projectId)) {
      return res.status(400).json({ message: 'A valid projectId is required' });
    }
    if (!name || !String(name).trim()) {
      return res.status(400).json({ message: 'Member name is required' });
    }
    const cleanPhone = normalizePhone(phone);
    if (!cleanPhone) {
      return res.status(400).json({ message: 'A valid phone number is required' });
    }
    if (role && !MEMBER_ROLES.includes(role)) {
      return res.status(400).json({ message: 'Invalid role. Use: ' + MEMBER_ROLES.join(', ') });
    }

    const project = await Project.findOne({ _id: projectId, business }).select('_id name');
    if (!project) {
      return res.status(404).json({ message: 'Project not found' });
    }

    const duplicate = await ProjectMember.findOne({
      project: project._id,
      phone: cleanPhone,
      status: { $ne: 'removed' },
    }).select('_id');
    if (duplicate) {
      return res.status(409).json({ message: 'This phone number is already on this project' });
    }

    // Same person already in another project of this business? Reuse their PIN.
    const sibling = await ProjectMember.findOne({
      business,
      phone: cleanPhone,
      status: { $ne: 'removed' },
      pinHash: { $exists: true },
    }).select('+pinHash mustChangePin pinChangedAt');

    let pinHash;
    let mustChangePin;
    let pinChangedAt;
    let temporaryPin = null;

    if (sibling && sibling.pinHash) {
      pinHash = sibling.pinHash;
      mustChangePin = sibling.mustChangePin;
      pinChangedAt = sibling.pinChangedAt;
    } else {
      temporaryPin = generatePin();
      pinHash = await ProjectMember.hashPin(temporaryPin);
      mustChangePin = true;
      pinChangedAt = new Date();
    }

    const member = await ProjectMember.create({
      business,
      project: project._id,
      name: String(name).trim(),
      phone: cleanPhone,
      email: email || undefined,
      role: role || 'worker',
      status: 'invited',
      pinHash,
      mustChangePin,
      pinChangedAt,
    });

    return res.status(201).json({
      member: publicMember(member),
      // Shown ONCE. Only the hash is stored, so it cannot be shown again.
      temporaryPin,
      pinReused: !temporaryPin,
      note: temporaryPin
        ? 'Give this PIN to the member in person or on WhatsApp. They must change it on first login.'
        : 'This person already has a PIN from another project of yours. They log in with the same PIN.',
    });
  } catch (error) {
    console.error('createMember error:', error.message);
    return res.status(500).json({ message: 'Could not create the member' });
  }
};

// ---------------------------------------------------------------------------
// OWNER: reset a member's PIN (new temporary PIN, shown once)
// Applies to every project of this business that has the same phone number.
// ---------------------------------------------------------------------------
exports.resetMemberPin = async (req, res) => {
  try {
    const business = req.user._id;
    const { id } = req.params;
    if (!isValidId(id)) {
      return res.status(400).json({ message: 'Invalid member id' });
    }

    const member = await ProjectMember.findOne({ _id: id, business });
    if (!member || member.status === 'removed') {
      return res.status(404).json({ message: 'Member not found' });
    }

    const temporaryPin = generatePin();
    const pinHash = await ProjectMember.hashPin(temporaryPin);

    const result = await ProjectMember.updateMany(
      { business, phone: member.phone, status: { $ne: 'removed' } },
      {
        $set: {
          pinHash,
          mustChangePin: true,
          pinChangedAt: new Date(), // ends any session the old PIN had
          failedAttempts: 0,
          lockedUntil: null,
        },
      }
    );

    return res.json({
      temporaryPin, // shown ONCE
      appliesToProjects: result.modifiedCount,
      note: 'Give this PIN to the member in person or on WhatsApp. They must change it on next login.',
    });
  } catch (error) {
    console.error('resetMemberPin error:', error.message);
    return res.status(500).json({ message: 'Could not reset the PIN' });
  }
};

// ---------------------------------------------------------------------------
// PUBLIC: member login with phone + PIN
// ---------------------------------------------------------------------------
exports.memberLogin = async (req, res) => {
  try {
    const phone = normalizePhone(req.body.phone);
    const pin = String(req.body.pin || '');

    if (!phone || !PIN_REGEX.test(pin)) {
      return res.status(400).json({ message: 'Enter your phone number and ' + PIN_LENGTH + '-digit PIN' });
    }

    // The same phone can sit on several projects (same PIN within one business)
    const candidates = await ProjectMember.find({
      phone,
      status: { $in: ['invited', 'active'] },
    }).select('+pinHash');

    if (candidates.length === 0) {
      await ProjectMember.burnTime(pin); // same timing as a real check
      return res.status(401).json(INVALID_LOGIN);
    }

    const unlocked = candidates.filter((m) => !m.isLocked());
    if (unlocked.length === 0) {
      return res.status(429).json(LOCKED_MESSAGE);
    }

    const matches = [];
    for (const m of unlocked) {
      if (await m.checkPin(pin)) matches.push(m);
    }

    if (matches.length === 0) {
      await Promise.all(unlocked.map(registerFailure));
      return res.status(401).json(INVALID_LOGIN);
    }

    // Most recently used membership first, then newest
    matches.sort(
      (a, b) =>
        (b.lastLoginAt ? b.lastLoginAt.getTime() : 0) - (a.lastLoginAt ? a.lastLoginAt.getTime() : 0) ||
        b.createdAt - a.createdAt
    );
    const primary = matches[0];

    const ids = matches.map((m) => m._id);
    await ProjectMember.updateMany(
      { _id: { $in: ids } },
      { $set: { failedAttempts: 0, lockedUntil: null, lastLoginAt: new Date() } }
    );
    await ProjectMember.updateMany({ _id: { $in: ids }, status: 'invited' }, { $set: { status: 'active' } });

    const projects = await Project.find({ _id: { $in: matches.map((m) => m.project) } }).select('name status');
    const projectById = new Map(projects.map((p) => [p._id.toString(), p]));

    const memberships = matches.map((m) => {
      const p = projectById.get(m.project.toString());
      return {
        memberId: m._id,
        projectId: m.project,
        projectName: p ? p.name : null,
        projectStatus: p ? p.status : null,
        role: m.role,
      };
    });

    return res.json({
      token: signMemberToken(primary),
      member: publicMember(primary),
      memberships, // lets the app offer "switch project"
      mustChangePin: primary.mustChangePin,
    });
  } catch (error) {
    console.error('memberLogin error:', error.message);
    return res.status(500).json({ message: 'Login failed, please try again' });
  }
};

// ---------------------------------------------------------------------------
// MEMBER: change own PIN (also the forced change after a temporary PIN)
// Applies to all of this person's projects in the same business.
// ---------------------------------------------------------------------------
exports.changePin = async (req, res) => {
  try {
    const { currentPin, newPin } = req.body;
    const current = String(currentPin || '');
    const next = String(newPin || '');

    if (!PIN_REGEX.test(current) || !PIN_REGEX.test(next)) {
      return res.status(400).json({ message: 'PINs must be exactly ' + PIN_LENGTH + ' digits' });
    }
    if (next === current) {
      return res.status(400).json({ message: 'Your new PIN must be different from the current one' });
    }
    if (isWeakPin(next)) {
      return res.status(400).json({ message: 'That PIN is too easy to guess. Avoid repeats and sequences.' });
    }

    const member = await ProjectMember.findById(req.member._id).select('+pinHash');
    if (!member) {
      return res.status(401).json({ message: 'Not authorized, please login' });
    }
    if (member.isLocked()) {
      return res.status(429).json(LOCKED_MESSAGE);
    }

    if (!(await member.checkPin(current))) {
      await registerFailure(member);
      return res.status(401).json({ message: 'Current PIN is incorrect' });
    }

    const pinHash = await ProjectMember.hashPin(next);
    await ProjectMember.updateMany(
      { business: member.business, phone: member.phone, status: { $ne: 'removed' } },
      {
        $set: {
          pinHash,
          mustChangePin: false,
          pinChangedAt: new Date(),
          failedAttempts: 0,
          lockedUntil: null,
        },
      }
    );

    // Older tokens stop working, so hand back a fresh one
    const fresh = await ProjectMember.findById(member._id);
    return res.json({
      message: 'PIN changed',
      token: signMemberToken(fresh),
      member: publicMember(fresh),
    });
  } catch (error) {
    console.error('changePin error:', error.message);
    return res.status(500).json({ message: 'Could not change the PIN' });
  }
};

// ---------------------------------------------------------------------------
// MEMBER: who am I
// ---------------------------------------------------------------------------
exports.getMe = async (req, res) => {
  try {
    const project = await Project.findOne({ _id: req.member.project, business: req.business }).select(
      'name status startDate endDate'
    );
    return res.json({ member: publicMember(req.member), project });
  } catch (error) {
    console.error('getMe error:', error.message);
    return res.status(500).json({ message: 'Could not load your profile' });
  }
};

// ---------------------------------------------------------------------------
// MEMBER: switch to another project they belong to (same business, same phone)
// ---------------------------------------------------------------------------
exports.switchProject = async (req, res) => {
  try {
    const { memberId } = req.body;
    if (!memberId || !isValidId(memberId)) {
      return res.status(400).json({ message: 'A valid memberId is required' });
    }

    const target = await ProjectMember.findOne({
      _id: memberId,
      business: req.member.business,
      phone: req.member.phone,
      status: { $in: ['invited', 'active'] },
    });
    if (!target) {
      return res.status(404).json({ message: 'Project membership not found' });
    }

    return res.json({ token: signMemberToken(target), member: publicMember(target) });
  } catch (error) {
    console.error('switchProject error:', error.message);
    return res.status(500).json({ message: 'Could not switch project' });
  }
};