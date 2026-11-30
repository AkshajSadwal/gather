const { HttpError } = require('./http');
const { validDimensions } = require('./imageDimensions');
const { tiffOrientation, orientationTiff } = require('./jpegPrivacy');

const invalid = () => new HttpError(400, 'INVALID_MEDIA_CONTENT', 'The image is incomplete, oversized, or malformed.');
const MAX_ANIMATION_PIXELS = 300_000_000;

function stripGifMetadata(buffer) {
  if (buffer.length < 14 || !['GIF87a', 'GIF89a'].includes(buffer.toString('ascii', 0, 6))) throw invalid();
  const width = buffer.readUInt16LE(6);
  const height = buffer.readUInt16LE(8);
  if (!validDimensions(width, height)) throw invalid();
  const colorTableSize = (flags) => flags & 0x80 ? 3 * (2 ** ((flags & 7) + 1)) : 0;
  let offset = 13 + colorTableSize(buffer[10]);
  let frames = 0;
  let pixels = 0;
  let blocks = 0;
  const parts = [buffer.subarray(0, offset)];

  function subBlocks() {
    const start = offset;
    for (;;) {
      if (offset >= buffer.length || ++blocks > 100000) throw invalid();
      const length = buffer[offset++];
      if (!length) break;
      offset += length;
    }
    return buffer.subarray(start, offset);
  }

  while (offset < buffer.length && ++blocks <= 100000) {
    const start = offset;
    const marker = buffer[offset++];
    if (marker === 0x3b && frames) return Buffer.concat([...parts, buffer.subarray(start, offset)]);
    if (marker === 0x21) {
      if (offset >= buffer.length) throw invalid();
      const label = buffer[offset++];
      const sub = subBlocks();
      const loop = label === 0xff && sub[0] === 11 && sub.length === 17 && sub[12] === 3 && sub[13] === 1
        && ['NETSCAPE2.0', 'ANIMEXTS1.0'].includes(sub.toString('ascii', 1, 12));
      if (label === 0xf9) {
        if (sub.length !== 6 || sub[0] !== 4) throw invalid();
        parts.push(buffer.subarray(start, offset));
      } else if (loop || label === 0x01) {
        parts.push(buffer.subarray(start, offset));
      }
      continue;
    }
    if (marker !== 0x2c || offset + 9 > buffer.length) throw invalid();
    const left = buffer.readUInt16LE(offset);
    const top = buffer.readUInt16LE(offset + 2);
    const frameWidth = buffer.readUInt16LE(offset + 4);
    const frameHeight = buffer.readUInt16LE(offset + 6);
    if (!validDimensions(frameWidth, frameHeight) || left + frameWidth > width || top + frameHeight > height) throw invalid();
    pixels += frameWidth * frameHeight;
    if (++frames > 1000 || pixels > MAX_ANIMATION_PIXELS) throw invalid();
    offset += 9 + colorTableSize(buffer[offset + 8]);
    if (offset >= buffer.length || buffer[offset] < 2 || buffer[offset] > 8) throw invalid();
    offset += 1;
    if (subBlocks().length < 3) throw invalid();
    parts.push(buffer.subarray(start, offset));
  }
  throw invalid();
}

function webpFrameSize(type, data) {
  if (type === 'VP8 ' && data.length >= 10 && !(data[0] & 1) && data.subarray(3, 6).equals(Buffer.from([0x9d, 1, 0x2a]))) {
    return [data.readUInt16LE(6) & 0x3fff, data.readUInt16LE(8) & 0x3fff];
  }
  if (type === 'VP8L' && data.length >= 5 && data[0] === 0x2f && !(data[4] & 0xe0)) {
    const bits = data.readUInt32LE(1);
    return [(bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1];
  }
  throw invalid();
}

function stripWebpMetadata(buffer) {
  if (buffer.length < 20 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WEBP'
      || buffer.readUInt32LE(4) + 8 !== buffer.length) throw invalid();
  const parts = [];
  let extended;
  let width;
  let height;
  let orientation;
  let frames = 0;
  let pixels = 0;
  let animation = false;
  let count = 0;
  function* chunks(start, limit) {
    while (start < limit) {
      if (start + 8 > limit || ++count > 5000) throw invalid();
      const type = buffer.toString('ascii', start, start + 4);
      const size = buffer.readUInt32LE(start + 4);
      const end = start + 8 + size + (size & 1);
      if (end > limit) throw invalid();
      yield { type, data: buffer.subarray(start + 8, end - (size & 1)), raw: buffer.subarray(start, end), offset: start + 8 };
      start = end;
    }
  }
  for (const { type, data, raw, offset } of chunks(12, buffer.length)) {
    if (type === 'VP8X') {
      if (extended || count !== 1 || data.length !== 10) throw invalid();
      width = data.readUIntLE(4, 3) + 1;
      height = data.readUIntLE(7, 3) + 1;
      if (!validDimensions(width, height)) throw invalid();
      extended = Buffer.from(raw);
      animation = Boolean(data[0] & 2);
      extended[8] &= ~0x0c; // EXIF and XMP are rebuilt or removed.
      parts.push(extended);
    } else if (type === 'EXIF' && extended && !orientation && data.length <= 65536) {
      orientation = tiffOrientation(data);
    } else if (type === 'ANMF') {
      if (!animation || data.length < 16) throw invalid();
      const x = data.readUIntLE(0, 3) * 2;
      const y = data.readUIntLE(3, 3) * 2;
      const w = data.readUIntLE(6, 3) + 1;
      const h = data.readUIntLE(9, 3) + 1;
      pixels += w * h;
      if (!validDimensions(w, h) || x + w > width || y + h > height || ++frames > 1000 || pixels > MAX_ANIMATION_PIXELS) throw invalid();
      let payloads = 0;
      for (const child of chunks(offset + 16, offset + data.length)) {
        if (child.type === 'ALPH') continue;
        const [fw, fh] = webpFrameSize(child.type, child.data);
        if (++payloads !== 1 || fw !== w || fh !== h) throw invalid();
      }
      if (!payloads) throw invalid();
      parts.push(raw);
    } else if (type === 'VP8 ' || type === 'VP8L') {
      const [w, h] = webpFrameSize(type, data);
      if (!validDimensions(w, h) || animation || ++frames !== 1 || (extended && (w !== width || h !== height))) throw invalid();
      parts.push(raw);
    } else if (['ICCP', 'ALPH', 'ANIM'].includes(type)) {
      parts.push(raw);
    }
  }
  if (!frames || (animation && !parts.some((chunk) => chunk.toString('ascii', 0, 4) === 'ANIM'))) throw invalid();
  if (orientation) {
    const tiff = orientationTiff(orientation);
    const chunk = Buffer.alloc(8 + tiff.length + (tiff.length & 1));
    chunk.write('EXIF', 0);
    chunk.writeUInt32LE(tiff.length, 4);
    tiff.copy(chunk, 8);
    extended[8] |= 8;
    parts.push(chunk);
  }
  const header = Buffer.from(buffer.subarray(0, 12));
  header.writeUInt32LE(4 + parts.reduce((sum, chunk) => sum + chunk.length, 0), 4);
  return Buffer.concat([header, ...parts]);
}

module.exports = { stripGifMetadata, stripWebpMetadata };
