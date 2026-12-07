// Photo storage.
// If SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are set, photos go to a public Supabase Storage
// bucket (SUPABASE_BUCKET, default "sedrion-photos") so they survive Render restarts/redeploys.
// Otherwise they are saved to public/uploads (fine for local development only).
const fs = require('fs');
const path = require('path');

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const BUCKET = process.env.SUPABASE_BUCKET || 'sedrion-photos';
const uploadDir = path.join(__dirname, 'public', 'uploads');

function isRemote() {
  return Boolean(SUPABASE_URL && SERVICE_KEY);
}

// Checks the file's first bytes instead of trusting the browser-supplied MIME type.
function detectImageType(filePath) {
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.alloc(12);
  try {
    fs.readSync(fd, buf, 0, 12, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: '.jpg', mime: 'image/jpeg' };
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { ext: '.png', mime: 'image/png' };
  }
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return { ext: '.webp', mime: 'image/webp' };
  }
  return null;
}

function removeTemp(filePath) {
  try { if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch { /* ignore */ }
}

// Takes a multer temp file, validates it, stores it, and returns its public URL.
// Throws an error with .status = 400 if the file is not a JPEG/PNG/WebP image.
async function savePhoto(file, baseName) {
  const type = detectImageType(file.path);
  if (!type) {
    removeTemp(file.path);
    const err = new Error('Use a JPEG, PNG, or WebP photo.');
    err.status = 400;
    throw err;
  }
  const filename = `${baseName}${type.ext}`;

  if (isRemote()) {
    try {
      const body = fs.readFileSync(file.path);
      const response = await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}/${encodeURIComponent(filename)}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${SERVICE_KEY}`,
          apikey: SERVICE_KEY,
          'Content-Type': type.mime,
          'x-upsert': 'false',
        },
        body,
      });
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`Supabase Storage upload failed (${response.status}): ${text.slice(0, 200)}`);
      }
      return `${SUPABASE_URL}/storage/v1/object/public/${BUCKET}/${encodeURIComponent(filename)}`;
    } finally {
      removeTemp(file.path);
    }
  }

  fs.renameSync(file.path, path.join(uploadDir, filename));
  return `/uploads/${filename}`;
}

// Deletes a photo previously returned by savePhoto. Unknown URLs are ignored.
async function deletePhoto(url) {
  if (!url) return;
  const remotePrefix = `${SUPABASE_URL}/storage/v1/object/public/${BUCKET}/`;
  if (isRemote() && url.startsWith(remotePrefix)) {
    const name = decodeURIComponent(url.slice(remotePrefix.length));
    const response = await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}/${encodeURIComponent(name)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${SERVICE_KEY}`, apikey: SERVICE_KEY },
    });
    if (!response.ok && response.status !== 404) {
      console.error(`[storage] Delete failed (${response.status}) for ${name}`);
    }
    return;
  }
  if (url.startsWith('/uploads/')) {
    const name = path.basename(url);
    const filePath = path.join(uploadDir, name);
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  }
}

module.exports = { isRemote, savePhoto, deletePhoto, removeTemp, uploadDir };
