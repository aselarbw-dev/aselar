// ProjectTracker/routes/memberAuthRoutes.js
//
// Mount in the service index.js:
//    app.set('trust proxy', 1);   // needed on Render so the rate limit sees the real IP
//    app.use('/api/project-members', require('./routes/memberAuthRoutes'));
//
// DEPENDENCY: npm install express-rate-limit

const express = require('express');
// Works with old and new versions of express-rate-limit
const rateLimitModule = require('express-rate-limit');
const rateLimit = rateLimitModule.rateLimit || rateLimitModule;
const {
  protectOwner,
  protectMember,
  protectMemberForPinChange,
} = require('../middleware/projectAuth');
const {
  createMember,
  resetMemberPin,
  memberLogin,
  changePin,
  getMe,
  switchProject,
} = require('../controllers/memberAuthController');

const router = express.Router();

// Slows down guessing from one device/IP. The per-member lockout in the
// controller is the second line of defence.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many login attempts from this device. Try again later.' },
});

// Public
router.post('/login', loginLimiter, memberLogin);

// Member (logged in with phone + PIN)
router.post('/change-pin', protectMemberForPinChange, changePin);
router.get('/me', protectMember, getMe);
router.post('/switch', protectMember, switchProject);

// Owner (Aselar account holder)
router.post('/', protectOwner, createMember);
router.post('/:id/reset-pin', protectOwner, resetMemberPin);

module.exports = router;