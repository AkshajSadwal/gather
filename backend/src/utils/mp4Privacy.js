const fs = require('node:fs/promises');
const { HttpError } = require('./http');
const { validDimensions } = require('./imageDimensions');

const invalid = () => new HttpError(400, 'INVALID_MEDIA_CONTENT', 'The video container is incomplete or malformed.');
const containers = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf', 'mvex', 'moof', 'traf', 'mfra']);
const metadata = new Set(['udta', 'meta', 'uuid', 'free', 'skip', 'XMP_', 'loci', '©xyz']);

async function stripMp4Metadata(filePath) {
  const file = await fs.open(filePath, 'r+');
  const changes = [];
  let boxCount = 0;
  let movie = false;
  let media = false;
  let video = false;
  try {
    const { size } = await file.stat();
    async function read(offset, size) {
      const buffer = Buffer.allocUnsafe(size);
      const { bytesRead } = await file.read(buffer, 0, size, offset);
      if (bytesRead !== size) throw invalid();
      return buffer;
    }

    async function visit(start, end, parent, depth, track = null) {
      if (depth > 12) throw invalid();
      for (let offset = start; offset < end;) {
        if (++boxCount > 16000 || end - offset < 8) throw invalid();
        const header = await read(offset, 8);
        let length = header.readUInt32BE(0);
        const type = header.toString('latin1', 4, 8);
        let headerBytes = 8;
        if (length === 1) {
          if (end - offset < 16) throw invalid();
          const extended = (await read(offset + 8, 8)).readBigUInt64BE();
          if (extended > BigInt(end - offset)) throw invalid();
          length = Number(extended);
          headerBytes = 16;
        }
        if (length === 0 && !parent) length = end - offset;
        if (length < headerBytes || length > end - offset) throw invalid();
        const payload = offset + headerBytes;
        const next = offset + length;
        const payloadBytes = next - payload;
        if (!parent && offset === 0 && (type !== 'ftyp' || payloadBytes < 8 || payloadBytes % 4)) throw invalid();
        if (!parent && type === 'mdat' && payloadBytes > 0) media = true;
        if (!parent && type === 'moov') {
          if (movie) throw invalid();
          movie = true;
        }
        if (metadata.has(type)) {
          changes.push({ typeOffset: offset + 4, start: payload, end: next });
        } else if (type === 'trak' && parent === 'moov') {
          const childTrack = {};
          await visit(payload, next, type, depth + 1, childTrack);
          if (childTrack.video) {
            if (!childTrack.dimensions || !validDimensions(...childTrack.dimensions)) throw invalid();
            video = true;
          }
        } else if (containers.has(type)) {
          await visit(payload, next, type, depth + 1, track);
        } else if (type === 'hdlr' && track && parent === 'mdia') {
          if (payloadBytes < 24) throw invalid();
          const handler = await read(payload + 8, 4);
          track.video = handler.toString('ascii') === 'vide';
          if (payloadBytes > 24) changes.push({ start: payload + 24, end: next });
        } else if (['mvhd', 'tkhd', 'mdhd'].includes(type)) {
          if (payloadBytes < 12) throw invalid();
          const version = (await read(payload, 1))[0];
          const timesLength = version === 0 ? 8 : version === 1 ? 16 : 0;
          if (!timesLength || payloadBytes < 4 + timesLength) throw invalid();
          changes.push({ start: payload + 4, end: payload + 4 + timesLength });
          if (type === 'tkhd' && track && parent === 'trak') {
            if (payloadBytes < (version === 0 ? 84 : 96)) throw invalid();
            const dimensions = await read(next - 8, 8);
            track.dimensions = [dimensions.readUInt32BE(0) / 65536, dimensions.readUInt32BE(4) / 65536];
          }
        }
        offset = next;
      }
    }
    await visit(0, size, null, 0);
    if (!movie || !media || !video) throw invalid();

    async function write(buffer, byteCount, offset) {
      if ((await file.write(buffer, 0, byteCount, offset)).bytesWritten !== byteCount) throw new Error('Partial media write');
    }
    // Retain box lengths and media offsets so tracks, AV chunks and orientation matrices stay intact.
    const empty = Buffer.alloc(64 * 1024);
    const free = Buffer.from('free');
    for (const change of changes) {
      if (change.typeOffset !== undefined) await write(free, free.length, change.typeOffset);
      for (let offset = change.start; offset < change.end; offset += empty.length) {
        await write(empty, Math.min(empty.length, change.end - offset), offset);
      }
    }
    return size;
  } finally { await file.close(); }
}

module.exports = { stripMp4Metadata };
