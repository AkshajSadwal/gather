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
  const image = Buffer.from('ffda0008010100003f0031ff0032ffd033ffd9', 'hex');
  const result = stripJpegMetadata(Buffer.concat([Buffer.from('ffd8', 'hex'), metadata, image]));
  assert.equal(result.readUInt16BE(30), 6);
  assert.deepEqual(result.subarray(38), image);
  assert.throws(() => stripJpegMetadata(result.subarray(0, -1)), { code: 'INVALID_MEDIA_CONTENT' });
});
