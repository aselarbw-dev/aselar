// ProjectTracker/services/storage.js
//
// Where report photos are kept. Two drivers, chosen by env:
//
//   STORAGE_DRIVER=local   photos go to a folder on this machine. For
//                          development and testing only (Render's disk is wiped
//                          on every deploy).
//   STORAGE_DRIVER=s3      photos go to your private S3 bucket.
//
// If STORAGE_DRIVER is not set, it uses 's3' when S3_BUCKET is set, otherwise
// 'local'.
//
// Photos are never public. The API hands out short-lived signed links
// (default 10 minutes, PHOTO_URL_TTL_SECONDS) and nothing else.
//
// S3 settings (only needed for the s3 driver):
//   AWS_REGION=eu-north-1
//   S3_BUCKET=your-bucket-name
//   AWS_ACCESS_KEY_ID=...   AWS_SECRET_ACCESS_KEY=...
//   npm install @aws-sdk/client-s3 @aws-sdk/s3-request-presigner
//
// Local driver settings (optional):
//   LOCAL_STORAGE_DIR=./.local-uploads   (add this folder to .gitignore)
//   PUBLIC_API_URL=http://localhost:5016 (base of the links it hands out)

const crypto = require('crypto');
const fs = require('fs/promises');
const path = require('path');

const DRIVER = (process.env.STORAGE_DRIVER || (process.env.S3_BUCKET ? 's3' : 'local')).toLowerCase();
const URL_TTL_SECONDS = Number(process.env.PHOTO_URL_TTL_SECONDS) || 600;
const LOCAL_DIR = path.resolve(process.env.LOCAL_STORAGE_DIR || path.join(__dirname, '..', '.local-uploads'));

// Every key this service creates looks like:
//   <businessId>/<projectId>/<YYYY-MM-DD>/<uuid>.jpg
const KEY_PATTERN = /^[a-f0-9]{24}\/[a-f0-9]{24}\/\d{4}-\d{2}-\d{2}\/[a-f0-9-]{36}\.jpg$/;

console.log('Photo storage driver: ' + DRIVER);

function buildKey(business, project, reportDate) {
  return business + '/' + project + '/' + reportDate + '/' + crypto.randomUUID() + '.jpg';
}

// ---------------------------------------------------------------------------
// S3 driver (AWS SDK is loaded only when this driver is used)
// ---------------------------------------------------------------------------
let s3Client = null;
function getS3() {
  if (!s3Client) {
    const { S3Client } = require('@aws-sdk/client-s3');
    if (!process.env.S3_BUCKET) throw new Error('S3_BUCKET is not set');
    s3Client = new S3Client({ region: process.env.AWS_REGION });
  }
  return s3Client;
}

// ---------------------------------------------------------------------------
// Local driver helpers
// ---------------------------------------------------------------------------
function sign(key, expires) {
  return crypto.createHmac('sha256', process.env.JWT_SECRET || '').update(key + '.' + expires).digest('hex');
}

function localPath(key) {
  const full = path.resolve(LOCAL_DIR, key);
  if (!full.startsWith(LOCAL_DIR + path.sep)) throw new Error('Invalid storage key');
  return full;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

// Saves a file. Never overwrites an existing key.
async function putObject(key, buffer, contentType) {
  if (!KEY_PATTERN.test(key)) throw new Error('Invalid storage key');

  if (DRIVER === 's3') {
    const { PutObjectCommand } = require('@aws-sdk/client-s3');
    await getS3().send(
      new PutObjectCommand({
        Bucket: process.env.S3_BUCKET,
        Key: key,
        Body: buffer,
        ContentType: contentType,
      })
    );
    return;
  }

  const full = localPath(key);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, buffer, { flag: 'wx' });
}

// Returns a temporary link the browser can use directly in an <img> tag
async function getSignedUrl(key) {
  if (DRIVER === 's3') {
    const { GetObjectCommand } = require('@aws-sdk/client-s3');
    const { getSignedUrl: presign } = require('@aws-sdk/s3-request-presigner');
    return presign(getS3(), new GetObjectCommand({ Bucket: process.env.S3_BUCKET, Key: key }), {
      expiresIn: URL_TTL_SECONDS,
    });
  }

  const expires = Math.floor(Date.now() / 1000) + URL_TTL_SECONDS;
  const base = process.env.PUBLIC_API_URL || 'http://localhost:' + (process.env.PORT || 5016);
  return (
    base +
    '/api/files/local?key=' +
    encodeURIComponent(key) +
    '&exp=' +
    expires +
    '&sig=' +
    sign(key, expires)
  );
}

// Express handler for GET /api/files/local (local driver only)
async function localFileHandler(req, res) {
  try {
    if (DRIVER !== 'local') return res.status(404).json({ message: 'Not found' });

    const key = String(req.query.key || '');
    const expires = Number(req.query.exp);
    const sig = String(req.query.sig || '');

    if (!KEY_PATTERN.test(key) || !Number.isFinite(expires)) {
      return res.status(400).json({ message: 'Invalid link' });
    }
    if (expires < Math.floor(Date.now() / 1000)) {
      return res.status(410).json({ message: 'This link has expired' });
    }

    const expected = Buffer.from(sign(key, expires));
    const given = Buffer.from(sig);
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
      return res.status(403).json({ message: 'Invalid link' });
    }

    const data = await fs.readFile(localPath(key));
    res.set({
      'Content-Type': 'image/jpeg',
      'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    });
    return res.send(data);
  } catch (err) {
    if (err && err.code === 'ENOENT') return res.status(404).json({ message: 'File not found' });
    console.error('localFileHandler error:', err && err.message);
    return res.status(500).json({ message: 'Could not read the file' });
  }
}

module.exports = { DRIVER, buildKey, putObject, getSignedUrl, localFileHandler };