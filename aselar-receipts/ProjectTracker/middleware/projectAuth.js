// ProjectTracker/middleware/projectAuth.js
//
// Auth for the Project Tracker service.
//
//  - Owners (Aselar account holders) keep using your existing `protect`.
//  - Project members (phone + PIN login) use a separate token type:
//        { memberId, type: 'member' }   signed with the same JWT_SECRET.
//    It has NO `id` field, so your existing `protect` rejects it as
//    "Invalid token". A worker's token can never open an owner-only route.
//
// After these run, controllers can rely on:
//    req.business  -> the owner account id (use it in EVERY query)
//    req.user      -> set for owners only
//    req.member    -> set for members only (full ProjectMember document)

const jwt = require('jsonwebtoken');
// Adjust these two paths to where the shared folder sits from here.
const { protect } = require('../../Shared/protect');
const { connectDB, isConnected } = require('../../Shared/config');
const { ProjectMember } = require('../models/projectModels');

const getBearer = (req) => {
  const header = req.headers.authorization;
  return header && header.startsWith('Bearer ') ? header.split(' ')[1] : null;
};

// Builds a member-only middleware. Members who still have a temporary PIN
// (mustChangePin) are blocked everywhere except the change-PIN route.
const buildMemberAuth = ({ allowPinChangePending }) => async (req, res, next) => {
  try {
    const token = getBearer(req);
    if (!token) {
      return res.status(401).json({ message: 'Not authorized, please login' });
    }

    if (!isConnected()) await connectDB();

    let verified;
    try {
      verified = jwt.verify(token, process.env.JWT_SECRET);
    } catch (err) {
      return res.status(401).json({ message: 'Invalid or expired token' });
    }

    if (verified.type !== 'member' || !verified.memberId) {
      return res.status(401).json({ message: 'Invalid token' });
    }

    const member = await ProjectMember.findById(verified.memberId);
    if (!member || member.status === 'removed') {
      return res.status(401).json({ message: 'Not authorized, please login' });
    }

    // A PIN change or reset ends all older sessions
    if (member.pinChangedAt) {
      const changedAtSeconds = Math.floor(member.pinChangedAt.getTime() / 1000);
      if (verified.iat < changedAtSeconds) {
        return res.status(401).json({ message: 'PIN changed, please login again' });
      }
    }

    if (member.mustChangePin && !allowPinChangePending) {
      return res.status(403).json({
        message: 'Please change your temporary PIN first',
        code: 'PIN_CHANGE_REQUIRED',
      });
    }

    req.member = member;
    req.business = member.business;
    next();
  } catch (error) {
    console.error('Member auth error:', error.message);
    if (error.name === 'MongoNetworkError' || error.name === 'MongooseServerSelectionError') {
      return res.status(503).json({ message: 'Database service unavailable' });
    }
    return res.status(401).json({ message: 'Authentication failed' });
  }
};

// Members only (blocked until they have changed the temporary PIN)
const protectMember = buildMemberAuth({ allowPinChangePending: false });

// Members only, but allowed through while the PIN is still temporary.
// Use this ONLY on the change-PIN route.
const protectMemberForPinChange = buildMemberAuth({ allowPinChangePending: true });

// Owner OR member. Looks at the token type only to decide which checker to
// run; the real verification happens inside the checker.
const protectAny = (req, res, next) => {
  const token = getBearer(req);
  const decoded = token ? jwt.decode(token) : null;

  if (decoded && decoded.type === 'member') {
    return protectMember(req, res, next);
  }

  // Owner path: your existing protect (also handles the DB connection)
  return protect(req, res, () => {
    req.business = req.user._id;
    next();
  });
};

// Owner only (an Aselar account holder, not a project member)
const protectOwner = (req, res, next) =>
  protect(req, res, () => {
    req.business = req.user._id;
    next();
  });

// Owners always pass. Members pass only if their role is in the list.
// Usage: router.post('/x', protectAny, requireRole('manager', 'foreman'), handler)
const requireRole = (...roles) => (req, res, next) => {
  if (req.user) return next();
  if (req.member && roles.includes(req.member.role)) return next();
  return res.status(403).json({ message: 'You do not have permission to do this' });
};

module.exports = {
  protectMember,
  protectMemberForPinChange,
  protectAny,
  protectOwner,
  requireRole,
};