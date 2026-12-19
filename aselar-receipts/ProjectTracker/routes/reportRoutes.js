// ProjectTracker/routes/reportRoutes.js
//
// Mounted at /api/projects/:projectId/reports in index.js
//
//   POST /          members file a report (multipart/form-data, field "photos")
//   GET  /          list reports (owner/manager/accountant: all, others: own)
//   GET  /status    who filed and who is missing for a day (owner, manager)
//   GET  /:reportId one report with short-lived signed photo links
//
// DEPENDENCY: npm install multer

const express = require('express');
const multer = require('multer');
const { protectMember, protectAny, requireRole } = require('../middleware/projectAuth');
const { submitReport, listReports, getReport, reportStatus } = require('../controllers/reportController');

// mergeParams lets this router see :projectId from the parent path
const router = express.Router({ mergeParams: true });

// Photos are kept in memory while we process them, so the limits protect the
// server. Phone photos are usually 2-6 MB. The app should shrink them before
// upload (also saves mobile data).
const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
const MAX_PHOTOS = 8; // keep in sync with MAX_PHOTOS in reportController.js

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_PHOTO_BYTES, files: MAX_PHOTOS, fields: 20, fieldSize: 200 * 1024 },
});

// Turns multer's errors into clear JSON messages
function receivePhotos(req, res, next) {
  upload.array('photos', MAX_PHOTOS)(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ message: 'Each photo must be ' + MAX_PHOTO_BYTES / 1024 / 1024 + ' MB or smaller' });
      }
      if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
        return res.status(400).json({ message: 'Send at most ' + MAX_PHOTOS + ' photos, in the field named "photos"' });
      }
      return res.status(400).json({ message: 'Upload problem: ' + err.message });
    }
    console.error('Upload error:', err && err.message);
    return res.status(400).json({ message: 'The upload could not be read' });
  });
}

// Auth runs BEFORE the upload is read, so strangers cannot push large files
router.post('/', protectMember, requireRole('manager', 'foreman', 'worker'), receivePhotos, submitReport);

// "/status" must come before "/:reportId"
router.get('/status', protectAny, requireRole('manager'), reportStatus);
router.get('/', protectAny, listReports);
router.get('/:reportId', protectAny, getReport);

module.exports = router;