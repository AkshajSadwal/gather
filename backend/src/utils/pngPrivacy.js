const { HttpError } = require('./http');
const retained = new Set([
  'IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP',
  'sBIT', 'bKGD', 'pHYs', 'acTL', 'fcTL', 'fdAT'
]);

function stripPngMetadata(buffer) {
  const invalid = () => new HttpError(400, 'INVALID_MEDIA_CONTENT', 'The PNG file is incomplete or malformed.');
  if (buffer.length < 45) throw invalid();
  const parts = [buffer.subarray(0, 8)];
  let offset = 8;
  let hasImage = false;
  let count = 0;
  while (offset + 12 <= buffer.length && ++count <= 50000) {
    const size = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const end = offset + size + 12;
    if (end > buffer.length || !/^[A-Za-z]{4}$/.test(type)) throw invalid();
    if (count === 1 && (type !== 'IHDR' || size !== 13)) throw invalid();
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
