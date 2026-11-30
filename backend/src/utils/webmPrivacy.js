const fs = require('node:fs/promises');
const { validDimensions } = require('./imageDimensions');
const { HttpError } = require('./http');

const ID = {
  header: 0x1a45dfa3, docType: 0x4282, segment: 0x18538067, cluster: 0x1f43b675,
  info: 0x1549a966, tracks: 0x1654ae6b, entry: 0xae, video: 0xe0,
  trackType: 0x83, width: 0xb0, height: 0xba, seek: 0x114d9b74, cues: 0x1c53bb6b,
  tags: 0x1254c367, chapters: 0x1043a770, attachments: 0x1941a469, void: 0xec, crc: 0xbf
};
const segmentElements = new Set([ID.cluster, ID.info, ID.tracks, ID.seek, ID.cues, ID.tags, ID.chapters, ID.attachments]);
const invalid = () => new HttpError(400, 'INVALID_MEDIA_CONTENT', 'The WebM container is incomplete or malformed.');

async function stripWebmMetadata(filePath) {
  const file = await fs.open(filePath, 'r+');
  const changes = [];
  try {
    const { size } = await file.stat();
    let elements = 0;
    let documentType;
    let videoTracks = 0;
    let clusters = 0;
    async function read(offset, length) {
      const buffer = Buffer.allocUnsafe(length);
      if ((await file.read(buffer, 0, length, offset)).bytesRead !== length) throw invalid();
      return buffer;
    }
    async function element(offset, limit) {
      if (++elements > 100000 || limit - offset < 2) throw invalid();
      const header = await read(offset, Math.min(12, limit - offset));
      const widths = (byte) => byte ? 8 - Math.floor(Math.log2(byte)) : 9;
      const idWidth = widths(header[0]);
      const width = widths(header[idWidth]);
      if (idWidth > 4 || width > 8 || idWidth + width > header.length) throw invalid();
      const type = header.readUIntBE(0, idWidth);
      let length = BigInt(header[idWidth] & (0xff >> width));
      for (let index = 1; index < width; index += 1) length = (length << 8n) | BigInt(header[idWidth + index]);
      const data = offset + idWidth + width;
      const unknown = length === (1n << BigInt(width * 7)) - 1n;
      if (!unknown && length > BigInt(limit - data)) throw invalid();
      return { offset, type, data, unknown, next: unknown ? limit : data + Number(length) };
    }
    async function number(box) {
      const length = box.next - box.data;
      if (length < 1 || length > 4) throw invalid();
      return (await read(box.data, length)).readUIntBE(0, length);
    }
    function redact(box) {
      // Keep the whole element's width so seek and cue offsets still point to their original data.
      const total = box.next - box.offset;
      for (let width = 1; width <= 8; width += 1) {
        const length = BigInt(total - 1 - width);
        const high = 1n << BigInt(width * 7);
        if (length < 0) break;
        if (length < high - 1n) {
          const header = Buffer.alloc(1 + width);
          header[0] = ID.void;
          let encoded = high | length;
          for (let index = width; index >= 1; index -= 1) {
            header[index] = Number(encoded & 0xffn);
            encoded >>= 8n;
          }
          changes.push({ ...box, header });
          return;
        }
      }
      throw invalid();
    }
    async function scan(start, end, parent, track) {
      for (let offset = start; offset < end;) {
        const node = await element(offset, end);
        const { type, data, next, unknown } = node;
        if (unknown && !(parent === ID.segment && type === ID.cluster)) throw invalid();
        if ([ID.crc, ID.void, ID.tags, ID.chapters, ID.attachments].includes(type)
            || (parent === ID.info && [0x7ba9, 0x4461].includes(type))
            || (parent === ID.entry && type === 0x536e)) {
          redact(node);
        } else if (parent === ID.header && type === ID.docType) {
          if (next - data !== 4) throw invalid();
          documentType = (await read(data, 4)).toString('ascii');
        } else if (parent === ID.segment && type === ID.cluster) {
          if (next <= data) throw invalid();
          clusters += 1;
          if (unknown) {
            // MediaRecorder often leaves the Cluster size unknown. Walk child headers to the next sibling.
            let childOffset = data;
            while (childOffset < end) {
              const child = await element(childOffset, end);
              if (segmentElements.has(child.type)) break;
              if (child.unknown) throw invalid();
              if (child.type === ID.crc || child.type === ID.void) redact(child);
              childOffset = child.next;
            }
            offset = childOffset;
            continue;
          }
        } else if (parent === ID.segment && [ID.info, ID.tracks].includes(type)) {
          await scan(data, next, type);
        } else if (parent === ID.tracks && type === ID.entry) {
          const entry = {};
          await scan(data, next, type, entry);
          if (entry.type === 1) {
            if (!validDimensions(entry.width, entry.height)) throw invalid();
            videoTracks += 1;
          }
        } else if (track && parent === ID.entry && type === ID.trackType) {
          track.type = await number(node);
        } else if (track && parent === ID.entry && type === ID.video) {
          await scan(data, next, type, track);
        } else if (track && parent === ID.video && type === ID.width) {
          track.width = await number(node);
        } else if (track && parent === ID.video && type === ID.height) {
          track.height = await number(node);
        }
        offset = next;
      }
    }
    const header = await element(0, size);
    if (header.type !== ID.header || header.unknown || header.next === size) throw invalid();
    await scan(header.data, header.next, ID.header);
    const segment = await element(header.next, size);
    if (documentType !== 'webm' || segment.type !== ID.segment || segment.next !== size) throw invalid();
    await scan(segment.data, segment.next, ID.segment);
    if (!videoTracks || !clusters) throw invalid();
    const zeros = Buffer.alloc(64 * 1024);
    async function write(buffer, length, offset) {
      if ((await file.write(buffer, 0, length, offset)).bytesWritten !== length) throw new Error('Partial media write');
    }
    for (const change of changes) {
      await write(change.header, change.header.length, change.offset);
      for (let offset = change.offset + change.header.length; offset < change.next; offset += zeros.length) {
        await write(zeros, Math.min(zeros.length, change.next - offset), offset);
      }
    }
    return size;
  } finally { await file.close(); }
}
module.exports = { stripWebmMetadata };
