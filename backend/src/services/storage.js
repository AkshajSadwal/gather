const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { uploadDir, storage } = require('../config/env');
const { prepareMediaFile } = require('./mediaPrivacy');
const { HttpError } = require('../utils/http');
const { ensureBucket, putFile, deleteObject, parseReference, presignGet } = require('./minio');

const imageTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const videoTypes = new Set(['video/mp4', 'video/webm', 'video/quicktime']);
const allowedPrefixes = new Set(['avatars', 'posts', 'stories', 'reels', 'misc']);

async function identify(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (buffer.subarray(0, 4).toString() === 'RIFF' && buffer.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  if (buffer.subarray(0, 6).toString().startsWith('GIF8')) return 'image/gif';
  if (buffer.length > 12 && buffer.subarray(4, 8).toString() === 'ftyp') return buffer.subarray(8, 12).toString() === 'qt  ' ? 'video/quicktime' : 'video/mp4';
  if (buffer.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return 'video/webm';
  return null;
}

async function readHeader(filePath, length = 64 * 1024) {
  const handle = await fs.open(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function cleanupTempUploads(maxAgeMs = 24 * 60 * 60 * 1000) {
  await fs.mkdir(path.join(uploadDir, '.tmp'), { recursive: true });
  const now = Date.now();
  const entries = await fs.readdir(path.join(uploadDir, '.tmp'), { withFileTypes: true });
  await Promise.all(entries.filter((entry) => entry.isFile()).map(async (entry) => {
    const filePath = path.join(uploadDir, '.tmp', entry.name);
    try {
      const stat = await fs.stat(filePath);
      if (now - stat.mtimeMs > maxAgeMs) await fs.rm(filePath, { force: true });
    } catch { /* A concurrent upload may have already removed the file. */ }
  }));
}

async function persistUpload(file, prefix = 'misc') {
  if (!allowedPrefixes.has(prefix)) prefix = 'misc';
  try {
    const actualType = await identify(await readHeader(file.path));
    if (!actualType || actualType !== file.mimetype || (!imageTypes.has(actualType) && !videoTypes.has(actualType))) {
      throw new HttpError(400, 'INVALID_MEDIA', 'The uploaded file is not a supported image or video.');
    }
    const isVideo = videoTypes.has(actualType);
    const limit = isVideo ? 120 * 1024 * 1024 : 12 * 1024 * 1024;
    if (file.size > limit) throw new HttpError(413, 'FILE_TOO_LARGE', `Maximum size is ${isVideo ? 120 : 12} MB.`);

    const sizeBytes = await prepareMediaFile(file.path, actualType, file.size);
    const extension = actualType === 'image/jpeg' ? '.jpg' : `.${actualType.split('/')[1].replace('quicktime', 'mov')}`;
    const objectKey = `${prefix}/${crypto.randomUUID()}${extension}`;
    let writeAttempted = false;
    try {
      await ensureBucket();
      writeAttempted = true;
      await putFile(file.path, objectKey, actualType);
    } catch {
      if (writeAttempted) {
        try { await deleteObject(objectKey); }
        catch {
          const { queueMediaDeletion } = require('./mediaDeletion');
          await queueMediaDeletion(require('../config/prisma'), [`s3://${storage.bucket}/${objectKey}`])
            .catch(() => console.error('[media-storage] incomplete object cleanup could not be queued'));
        }
      }
      console.error('[media-storage] upload failed');
      throw new HttpError(503, 'MEDIA_STORAGE_UNAVAILABLE', 'Media storage is temporarily unavailable.');
    }
    return { url: `s3://${storage.bucket}/${objectKey}`, objectKey, type: isVideo ? 'VIDEO' : 'IMAGE', mimeType: actualType, sizeBytes };
  } finally {
    await fs.rm(file.path, { force: true }).catch(() => console.error('[media-storage] temporary file cleanup failed'));
  }
}

async function removeLocal(reference) {
  if (typeof reference !== 'string') return;
  const parsed = parseReference(reference);
  if (parsed) {
    await deleteObject(parsed.key);
    return;
  }
  if (!reference.startsWith('/uploads/')) return;
  const filename = path.basename(reference);
  if (!filename || filename === '.' || filename === '..') return;
  await fs.rm(path.join(uploadDir, filename), { force: true });
}

async function getSignedUrl(reference) {
  const parsed = parseReference(reference);
  if (!parsed) throw new HttpError(404, 'MEDIA_NOT_FOUND', 'That media could not be found.');
  try {
    return await presignGet(reference);
  } catch {
    console.error('[media-storage] signing failed');
    throw new HttpError(503, 'MEDIA_STORAGE_UNAVAILABLE', 'Media storage is temporarily unavailable.');
  }
}

module.exports = { persistUpload, removeLocal, getSignedUrl, identify, imageTypes, videoTypes, cleanupTempUploads };
