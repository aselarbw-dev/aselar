// ProjectTracker/index.js
//
// Entry point for the Aselar Project Tracker service.
//
// Run locally (PowerShell, from the ProjectTracker folder):
//    node index.js
//
// Required .env values:
//    MONGO_URI=...            (same Atlas connection string as your other services)
//    JWT_SECRET=...           (same secret as the rest of Aselar, so owner tokens work)
// Optional .env values:
//    PORT=5016                (Render sets this itself in production)
//    CORS_ORIGINS=http://localhost:5173,https://your-frontend.vercel.app
//    DEFAULT_COUNTRY_CODE=267
//    MEMBER_JWT_EXPIRES_IN=1d
//    MAX_CONCURRENT_PROJECTS=5
//    STORAGE_DRIVER=local     (local for testing, s3 once the AWS keys are in)
//    REPORT_MIN_PHOTOS=1      (photos required per daily report)
//
// PORT: 5016 is just the default here (Invoice runs on 5004, Taxation on
// 5015). Check that no other Aselar service already uses it, and change the
// default below if it does.

require('dotenv').config();

const express = require('express');
const cors = require('cors');
// Adjust this path to where the shared folder sits from this file. Keep the
// letter case exactly as on disk (Render runs Linux, which is case-sensitive).
const { connectDB, mongoose } = require('../Shared/config');

const app = express();
const PORT = process.env.PORT || 5016;

// Render sits behind a proxy. Needed so the login rate limit sees the real IP.
app.set('trust proxy', 1);
const memberAuthRoutes = require('./routes/memberAuthRoutes');
const projectRoutes = require('./routes/projectRoutes');
const reportRoutes = require('./routes/reportRoutes');
const expenseRoutes = require('./routes/expenseRoutes');
const { localFileHandler } = require('./services/storage');
// ---------------------------------------------------------------------------
// CORS: only the frontends you list are allowed to call this service
// ---------------------------------------------------------------------------
const allowedOrigins = (process.env.CORS_ORIGINS || 'http://localhost:5173')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

app.use(
  cors({
    origin(origin, callback) {
      // No origin = server-to-server calls, curl, Postman
      if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
      return callback(new Error('Not allowed by CORS'));
    },
    credentials: true,
  })
);

// ---------------------------------------------------------------------------
// Body parsing (photo uploads will use multipart later, not these parsers)
// ---------------------------------------------------------------------------
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// ---------------------------------------------------------------------------
// Health check (no database call, so Render can ping it cheaply)
// ---------------------------------------------------------------------------
app.get('/health', (req, res) => {
  res.json({
    service: 'project-tracker',
    status: 'ok',
    dbState: mongoose.connection.readyState, // 1 = connected
    time: new Date().toISOString(),
  });
});

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
app.use('/api/project-members', memberAuthRoutes);
app.use('/api/projects', projectRoutes);
app.use('/api/projects/:projectId/reports', reportRoutes);
app.use('/api/projects/:projectId/expenses', expenseRoutes);
// Signed photo links when STORAGE_DRIVER=local (does nothing on the s3 driver)
app.get('/api/files/local', localFileHandler);
// Next: report links, audit report

// ---------------------------------------------------------------------------
// 404 and error handling
// ---------------------------------------------------------------------------
app.use((req, res) => {
  res.status(404).json({ message: 'Route not found' });
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err && err.message === 'Not allowed by CORS') {
    return res.status(403).json({ message: 'Origin not allowed' });
  }
  // Bad JSON body
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ message: 'Invalid JSON in request body' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ message: 'Request body too large' });
  }
  console.error('Unhandled error:', err && err.message);
  return res.status(500).json({ message: 'Something went wrong' });
});

// ---------------------------------------------------------------------------
// Start. The server starts listening first and connects to the database in
// the background (your auth middleware also connects on demand), so Render
// sees the port open quickly even when Atlas is slow on a cold start.
// ---------------------------------------------------------------------------
const server = app.listen(PORT, () => {
  console.log('Project Tracker service running on port ' + PORT);
});

connectDB().catch((err) => {
  console.error('Initial database connection failed (will retry on first request):', err.message);
});

// ---------------------------------------------------------------------------
// Shutdown and safety nets
// ---------------------------------------------------------------------------
const shutdown = (signal) => {
  console.log(signal + ' received, shutting down');
  server.close(async () => {
    try {
      await mongoose.connection.close();
    } catch (err) {
      console.error('Error closing database connection:', err.message);
    }
    process.exit(0);
  });
  // Force exit if something hangs
  setTimeout(() => process.exit(1), 10000).unref();
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection:', reason && reason.message ? reason.message : reason);
});