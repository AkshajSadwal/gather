const { validDimensions } = require('./imageDimensions');
const { tiffOrientation, orientationTiff } = require('./jpegPrivacy');
const { HttpError } = require('./http');
const retained = new Set([
  'IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP',
  'sBIT', 'bKGD', 'pHYs', 'acTL', 'fcTL', 'fdAT'
]);

// PNG uses the standard CRC-32 polynomial in its small regenerated EXIF chunk.
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function stripPngMetadata(buffer) {
  const invalid = () => new HttpError(400, 'INVALID_MEDIA_CONTENT', 'The PNG file is incomplete or malformed.');
  if (buffer.length < 45) throw invalid();
  const parts = [buffer.subarray(0, 8)];
  let offset = 8;
  let hasImage = false;
  let sawOrientation = false;
  let count = 0;
  while (offset + 12 <= buffer.length && ++count <= 50000) {
    const size = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const end = offset + size + 12;
    if (end > buffer.length || !/^[A-Za-z]{4}$/.test(type)) throw invalid();
    if (count === 1 && (type !== 'IHDR' || size !== 13 || !validDimensions(buffer.readUInt32BE(offset + 8), buffer.readUInt32BE(offset + 12)))) throw invalid();
    if (type === 'eXIf' && !sawOrientation && !hasImage && size <= 65536) {
      const orientation = tiffOrientation(buffer.subarray(offset + 8, end - 4));
      if (orientation) {
        const tiff = orientationTiff(orientation);
        const chunk = Buffer.alloc(12 + tiff.length);
        chunk.writeUInt32BE(tiff.length);
        chunk.write('eXIf', 4);
        tiff.copy(chunk, 8);
        chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
        parts.push(chunk);
        sawOrientation = true;
      }
    }
    if (type === 'IDAT') hasImage = true;
    if (retained.has(type) || /^[A-Z]/.test(type)) parts.push(buffer.subarray(offset, end));
    if (type === 'IEND') {
      if (!hasImage || size !== 0) throw invalid();
      return Buffer.concat(parts);
    }
    offset = end;
  }
  throw invalid();
}

module.exports = { stripPngMetadata };
