// ProjectTracker/services/imagePipeline.js
//
// Turns an uploaded photo into the copy we store.
//
//  1. Detects the REAL type from the file's first bytes. The file name and
//     the type the phone claims are ignored (they can be wrong or faked).
//  2. Accepts JPEG, PNG and WebP only. Anything else is rejected with a
//     clear message.
//  3. Hashes the upload exactly as received (originalSha256).
//  4. Converts to JPEG: auto-rotates using the phone's orientation, scales
//     down to MAX_EDGE_PX on the long side, and drops embedded metadata
//     (phone EXIF, location). The server timestamp is our proof of time,
//     not the metadata.
//  5. Hashes the stored JPEG (sha256).
//
// DEPENDENCY: npm install sharp

const crypto = require('crypto');
const sharp = require('sharp');

// Keep in sync with ALLOWED_PHOTO_TYPES in models/projectModels.js
const ALLOWED_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const MAX_EDGE_PX = Number(process.env.PHOTO_MAX_EDGE_PX) || 1600;
const JPEG_QUALITY = Number(process.env.PHOTO_JPEG_QUALITY) || 80;
const MAX_INPUT_PIXELS = 50 * 1000 * 1000; // refuse absurdly large images

// Thrown for problems with the photo itself (shown to the user as a 400)
class PhotoRejected extends Error {}

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

// Looks at the first bytes of the file
function detectImageType(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'image/png';
  }
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

async function processPhoto(buffer) {
  const originalMimeType = detectImageType(buffer);
  if (!originalMimeType || !ALLOWED_TYPES.includes(originalMimeType)) {
    throw new PhotoRejected('is not a supported image. Use JPEG, PNG or WebP.');
  }

  let stored;
  try {
    stored = await sharp(buffer, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' })
      .rotate()
      .resize({ width: MAX_EDGE_PX, height: MAX_EDGE_PX, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: JPEG_QUALITY })
      .toBuffer();
  } catch (err) {
    throw new PhotoRejected('could not be read. The file may be damaged.');
  }

  return {
    buffer: stored,
    mimeType: 'image/jpeg',
    sha256: sha256(stored),
    sizeBytes: stored.length,
    originalMimeType,
    originalSha256: sha256(buffer),
    originalSizeBytes: buffer.length,
  };
}

module.exports = { processPhoto, detectImageType, PhotoRejected, ALLOWED_TYPES };