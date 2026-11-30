const { validDimensions } = require('./imageDimensions');
const { HttpError } = require('./http');
const exif = Buffer.from('Exif\0\0', 'ascii');

function orientationFromExif(data) {
  if (!data.subarray(0, 6).equals(exif) || data.length < 14) return null;
  const tiff = data.subarray(6);
  const order = tiff.toString('ascii', 0, 2);
  if (order !== 'II' && order !== 'MM') return null;
  const u16 = (offset) => order === 'II' ? tiff.readUInt16LE(offset) : tiff.readUInt16BE(offset);
  const u32 = (offset) => order === 'II' ? tiff.readUInt32LE(offset) : tiff.readUInt32BE(offset);
  if (u16(2) !== 42) return null;
  const ifd = u32(4);
  if (ifd < 8 || ifd + 2 > tiff.length) return null;
  const count = u16(ifd);
  if (ifd + 2 + count * 12 > tiff.length) return null;
  for (let entry = ifd + 2; entry < ifd + 2 + count * 12; entry += 12) {
    if (u16(entry) === 0x0112 && u16(entry + 2) === 3 && u32(entry + 4) === 1) {
      const value = u16(entry + 8);
      return value >= 1 && value <= 8 ? value : null;
    }
  }
  return null;
}

function stripJpegMetadata(buffer) {
  const invalid = () => new HttpError(400, 'INVALID_MEDIA_CONTENT', 'The JPEG file is incomplete or malformed.');
  if (buffer.length < 4 || buffer.readUInt16BE(0) !== 0xffd8) throw invalid();
  const parts = [];
  let offset = 2;
  let orientation = null;
  let scanned = false;
  let hasFrame = false;
  for (let count = 0; offset < buffer.length && count < 50000; count += 1) {
    const start = offset;
    if (buffer[offset++] !== 0xff) throw invalid();
    while (buffer[offset] === 0xff) offset += 1;
    const marker = buffer[offset++];
    if (marker === 0xd9 && scanned && hasFrame) {
      const orientationTag = Buffer.from('ffe100224578696600004d4d002a00000008000101120003000000010000000000000000', 'hex');
      if (orientation) orientationTag.writeUInt16BE(orientation, 28);
      return Buffer.concat([buffer.subarray(0, 2), ...(orientation ? [orientationTag] : []), ...parts, buffer.subarray(start, offset)]);
    }
    if (offset + 2 > buffer.length || marker === 0 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) throw invalid();
    const length = buffer.readUInt16BE(offset);
    if (length < 2 || offset + length > buffer.length) throw invalid();
    const data = buffer.subarray(offset + 2, offset + length);
    offset += length;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (data.length < 6 || !validDimensions(data.readUInt16BE(3), data.readUInt16BE(1))) throw invalid();
      hasFrame = true;
    }
    if (marker === 0xe1 && !orientation) orientation = orientationFromExif(data);
    if (marker === 0xe0 && data.length === 14 && data.toString('ascii', 0, 5) === 'JFIF\0'
        || marker === 0xe2 && data.toString('ascii', 0, 12) === 'ICC_PROFILE\0'
        || marker === 0xee && data.length === 12 && data.toString('ascii', 0, 5) === 'Adobe'
        || marker < 0xe0 || marker > 0xef && marker !== 0xfe) {
      parts.push(buffer.subarray(start, offset));
    }
    if (marker === 0xda) {
      scanned = true;
      const scanStart = offset;
      while (offset < buffer.length) {
        offset = buffer.indexOf(0xff, offset);
        if (offset < 0) throw invalid();
        let next = offset + 1;
        while (buffer[next] === 0xff) next += 1;
        const code = buffer[next];
        if (code === 0 || (code >= 0xd0 && code <= 0xd7)) offset = next + 1;
        else break;
      }
      parts.push(buffer.subarray(scanStart, offset));
    }
  }
  throw invalid();
}

function tiffOrientation(data) {
  return orientationFromExif(data.subarray(0, 6).equals(exif) ? data : Buffer.concat([exif, data]));
}

function orientationTiff(orientation) {
  const tiff = Buffer.from('4d4d002a00000008000101120003000000010000000000000000', 'hex');
  tiff.writeUInt16BE(orientation, 18);
  return tiff;
}

module.exports = { stripJpegMetadata, tiffOrientation, orientationTiff };
