const { test } = require('node:test');
const assert = require('node:assert/strict');
const { detectMediaType, matchesDeclaredMediaType } = require('../backend/src/utils/mediaSignature');

test('upload signature validation recognizes supported formats and rejects MIME spoofing', () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0x00]);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00]);
  assert.equal(detectMediaType(jpeg), 'image/jpeg');
  assert.equal(detectMediaType(png), 'image/png');
  assert.equal(detectMediaType(webm), 'video/webm');
  assert.equal(matchesDeclaredMediaType(jpeg, 'image/jpeg'), true);
  assert.equal(matchesDeclaredMediaType(jpeg, 'image/png'), false);
  assert.equal(detectMediaType(Buffer.from('not media')), null);
});

test('PNG upload sanitizer discards metadata and trailers while keeping image data', () => {
  const { stripPngMetadata } = require('../backend/src/utils/pngPrivacy');
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aWQAAAAASUVORK5CYII=', 'base64');
  const metadata = Buffer.concat([Buffer.from([0, 0, 0, 7]), Buffer.from('eXIfprivate'), Buffer.alloc(4)]);
  const altered = Buffer.concat([image.subarray(0, 33), metadata, image.subarray(33), Buffer.from('trailer')]);
  assert.deepEqual(stripPngMetadata(altered), image);
  assert.throws(() => stripPngMetadata(image.subarray(0, -1)), { code: 'INVALID_MEDIA_CONTENT' });
});

test('JPEG upload framing strips metadata without re-encoding image data or losing orientation', () => {
  const { stripJpegMetadata } = require('../backend/src/utils/jpegPrivacy');
  const metadata = Buffer.from('ffe100264578696600004d4d002a0000000800010112000300000001000600000000000070726976', 'hex');
  const image = Buffer.concat([require('./media-structure-fixtures.cjs').jpegFrame,
    Buffer.from('ffda0008010100003f0031ff0032ffd033ffd9', 'hex')]);
  const result = stripJpegMetadata(Buffer.concat([Buffer.from('ffd8', 'hex'), metadata, image]));
  assert.equal(result.readUInt16BE(30), 6);
  assert.deepEqual(result.subarray(38), image);
  assert.throws(() => stripJpegMetadata(result.subarray(0, -1)), { code: 'INVALID_MEDIA_CONTENT' });
});

test('GIF preserves loop and frames while discarding comments', () => {
  const { stripGifMetadata } = require('../backend/src/utils/animatedImagePrivacy');
  const single = Buffer.from('47494638396101000100800000000000ffffff2c00000000010001000002024401003b', 'hex');
  const loop = Buffer.concat([Buffer.from('21ff0b', 'hex'), Buffer.from('NETSCAPE2.0'), Buffer.from('0301000000', 'hex')]);
  const frame = single.subarray(19, -1);
  const comment = Buffer.concat([Buffer.from('21fe07', 'hex'), Buffer.from('private'), Buffer.from([0])]);
  const clean = Buffer.concat([single.subarray(0, 19), loop, frame, frame, Buffer.from([0x3b])]);
  assert.deepEqual(stripGifMetadata(Buffer.concat([clean.subarray(0, -1), comment, Buffer.from([0x3b])])), clean);
  assert.throws(() => stripGifMetadata(clean.subarray(0, -1)), { code: 'INVALID_MEDIA_CONTENT' });
});

test('WebP removes XMP, retaining pixels and minimal orientation', () => {
  const { stripWebpMetadata } = require('../backend/src/utils/animatedImagePrivacy');
  const { orientationTiff, tiffOrientation } = require('../backend/src/utils/jpegPrivacy');
  function chunk(type, data) {
    const head = Buffer.alloc(8);
    head.write(type);
    head.writeUInt32LE(data.length, 4);
    return Buffer.concat([head, data, Buffer.alloc(data.length & 1)]);
  }
  const vp8l = chunk('VP8L', Buffer.from('2f00000000', 'hex'));
  const payload = Buffer.concat([chunk('VP8X', Buffer.from('0c000000000000000000', 'hex')),
    vp8l, chunk('EXIF', Buffer.concat([orientationTiff(6), Buffer.from('private')])), chunk('XMP ', Buffer.from('private'))]);
  const header = Buffer.from('RIFF0000WEBP');
  header.writeUInt32LE(4 + payload.length, 4);
  const result = stripWebpMetadata(Buffer.concat([header, payload]));
  assert.equal(result.includes(Buffer.from('private')), false);
  assert.equal(result.includes(vp8l), true);
  assert.equal(tiffOrientation(result.subarray(result.indexOf('EXIF') + 8)), 6);
});

test('video sanitizers discard container metadata without moving sample data', async (t) => {
  const fs = require('node:fs/promises');
  const path = require('node:path');
  const dir = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'gather-video-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const mp4 = require('./media-structure-fixtures.cjs').mp4Fixture(Buffer.from('private'));
  const cluster = Buffer.from('1f43b675ffa38401020304', 'hex');
  const webm = Buffer.concat([
    Buffer.from('1a45dfa3874282847765626d18538067ff1654ae6b8dae8b838101e086b08101ba8101', 'hex'),
    cluster, Buffer.from('1254c36787', 'hex'), Buffer.from('private')
  ]);
  for (const [fileType, prepare, input, sample] of [
    ['mp4', require('../backend/src/utils/mp4Privacy').stripMp4Metadata, mp4, mp4.subarray(mp4.indexOf('mdat'))],
    ['webm', require('../backend/src/utils/webmPrivacy').stripWebmMetadata, webm, cluster],
  ]) {
    const file = path.join(dir, fileType);
    await fs.writeFile(file, input);
    assert.equal(await prepare(file), input.length);
    const result = await fs.readFile(file);
    assert.equal(result.includes(Buffer.from('private')), false);
    assert.equal(result.includes(sample), true);
    await fs.writeFile(file, input.subarray(0, -1));
    await assert.rejects(prepare(file), { code: 'INVALID_MEDIA_CONTENT' });
  }
});
