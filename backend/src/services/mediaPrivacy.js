const fs = require('node:fs/promises');
const { stripJpegMetadata } = require('../utils/jpegPrivacy');
const { stripPngMetadata } = require('../utils/pngPrivacy');
const { stripGifMetadata, stripWebpMetadata } = require('../utils/animatedImagePrivacy');
const { stripWebmMetadata } = require('../utils/webmPrivacy');
const { stripMp4Metadata } = require('../utils/mp4Privacy');

const images = new Map([
  ['image/jpeg', stripJpegMetadata], ['image/png', stripPngMetadata],
  ['image/gif', stripGifMetadata], ['image/webp', stripWebpMetadata]
]);

async function prepareMediaFile(filePath, type, originalSize) {
  if (type === 'video/mp4' || type === 'video/quicktime') return stripMp4Metadata(filePath);
  if (type === 'video/webm') return stripWebmMetadata(filePath);
  const sanitize = images.get(type);
  if (!sanitize) return originalSize;
  const sanitized = sanitize(await fs.readFile(filePath));
  await fs.writeFile(filePath, sanitized);
  return sanitized.length;
}

module.exports = { prepareMediaFile };
