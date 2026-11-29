process.env.AUTH_SECRET ||= 'unit-test-secret-that-must-never-be-used-in-production';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const backendRequire = createRequire(path.resolve(__dirname, '../backend/package.json'));
const { encode } = backendRequire('@auth/core/jwt');
const { normalizeEmail, normalizeUsername, validUsername } = require('../backend/src/utils/normalize');
const { identify } = require('../backend/src/services/storage');
const { sessionUserFromCookie, SESSION_COOKIE_NAME, setSessionUserLookup, resetSessionUserLookup } = require('../backend/src/middleware/auth');
const { MediasoupService } = require('../backend/src/services/mediasoupService');
const { reportSchema, REPORT_REASONS } = require('../backend/src/utils/reportSchema');
const { isSupportedReaction } = require('../backend/src/utils/messageRules');
const { clientEventSchema, deriveCompleted, affinityDecay, clampOccurredAt, deriveTrainingLabels, eventWeight } = require('../backend/src/services/recoEvents');
const { shapePost } = require('../backend/src/controllers/postController');

test('account identifiers normalize consistently and usernames are validated', () => {
  assert.equal(normalizeUsername('  Ｍaya.Name  '), 'maya.name');
  assert.equal(normalizeEmail('  Person@Example.Test '), 'person@example.test');
  assert.equal(validUsername('a.b_123'), true);
  assert.equal(validUsername('ab'), false);
  assert.equal(validUsername('.starting'), false);
  assert.equal(validUsername('double..dot'), false);
});

test('post shaping is available as a safe callback for hashtag listings', () => {
  const post = shapePost({ id: 'post-1', likes: [{ id: 'like-1' }], bookmarks: [] });
  assert.equal(post.isLiked, true);
  assert.equal(post.isBookmarked, false);
  assert.equal(post.likes, undefined);
});

test('message reaction emoji validation accepts only the supported set', () => {
  assert.equal(isSupportedReaction('❤️'), true);
  assert.equal(isSupportedReaction('👍'), true);
  assert.equal(isSupportedReaction('🧨'), false);
  assert.equal(isSupportedReaction(''), false);
  assert.equal(isSupportedReaction(null), false);
});

test('media signature checks recognize supported formats and reject fake image bytes', async () => {
  assert.equal(await identify(Buffer.from([0xff, 0xd8, 0xff, 0x00])), 'image/jpeg');
  assert.equal(await identify(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), 'image/png');
  assert.equal(await identify(Buffer.from('RIFFxxxxWEBP')), 'image/webp');
  assert.equal(await identify(Buffer.from('000000186674797069736f6d00000000', 'hex')), 'video/mp4');
  assert.equal(await identify(Buffer.from('plain text is not media')), null);
});

test('backend accepts only the active Auth.js session cookie and its subject', async (t) => {
  setSessionUserLookup(async (id) => ({ id, passwordChangedAt: null }));
  t.after(resetSessionUserLookup);
  const name = SESSION_COOKIE_NAME;
  const token = await encode({ token: { sub: 'user-unit-1', email: 'unit@example.test' }, secret: process.env.AUTH_SECRET, salt: name, maxAge: 3600 });
  const valid = await sessionUserFromCookie(`${name}=${encodeURIComponent(token)}`);
  assert.equal(valid.id, 'user-unit-1');
  const [start, end] = [token.slice(0, 100), token.slice(100)];
  const chunks = `${name}.1=${end}; ${name}.0=${start}`;
  assert.equal((await sessionUserFromCookie(chunks))?.id, 'user-unit-1');
  assert.equal(await sessionUserFromCookie(`${name}.0=${start}; ${name}.2=${end}`), null);
  assert.equal(await sessionUserFromCookie(`${name}=${token}; ${chunks}`), null);
  assert.equal(await sessionUserFromCookie(`${name}=not-a-token`), null);
  assert.equal(await sessionUserFromCookie(`${name}=%E0%A4%A`), null);

  const expired = await encode({ token: { sub: 'user-unit-2' }, secret: process.env.AUTH_SECRET, salt: name, maxAge: -120 });
  assert.equal(await sessionUserFromCookie(`${name}=${encodeURIComponent(expired)}`), null);

  // Legacy cookie names must never be accepted. This is the regression case
  // for cross-account identity confusion caused by stale cookies.
  const legacyName = name === 'authjs.session-token' ? 'next-auth.session-token' : 'authjs.session-token';
  const legacyToken = await encode({ token: { sub: 'wrong-user' }, secret: process.env.AUTH_SECRET, salt: legacyName, maxAge: 3600 });
  assert.equal(await sessionUserFromCookie(`${legacyName}=${encodeURIComponent(legacyToken)}`), null);

  // Even if a stale legacy cookie and the current cookie are both present,
  // the active cookie remains the only identity source.
  const activeToken = await encode({ token: { sub: 'right-user' }, secret: process.env.AUTH_SECRET, salt: name, maxAge: 3600 });
  const mixedCookies = `${legacyName}=${encodeURIComponent(legacyToken)}; ${name}=${encodeURIComponent(activeToken)}`;
  const mixed = await sessionUserFromCookie(mixedCookies);
  assert.equal(mixed.id, 'right-user');
});

test('session lookup rejects an unknown user without connecting to the database', async (t) => {
  setSessionUserLookup(async () => null);
  t.after(resetSessionUserLookup);
  const name = SESSION_COOKIE_NAME;
  const token = await encode({ token: { sub: 'unknown-unit-user' }, secret: process.env.AUTH_SECRET, salt: name, maxAge: 3600 });
  assert.equal(await sessionUserFromCookie(`${name}=${encodeURIComponent(token)}`), null);
});

test('session lookup rejects missing or stale authAt after a password change', async (t) => {
  const authAt = Math.floor(Date.now() / 1000) - 60;
  setSessionUserLookup(async (id) => ({ id, passwordChangedAt: new Date((authAt + 10) * 1000) }));
  t.after(resetSessionUserLookup);
  const name = SESSION_COOKIE_NAME;
  const stale = await encode({ token: { sub: 'stale-unit-user', authAt }, secret: process.env.AUTH_SECRET, salt: name, maxAge: 3600 });
  const missing = await encode({ token: { sub: 'missing-auth-at-user' }, secret: process.env.AUTH_SECRET, salt: name, maxAge: 3600 });
  assert.equal(await sessionUserFromCookie(`${name}=${encodeURIComponent(stale)}`), null);
  assert.equal(await sessionUserFromCookie(`${name}=${encodeURIComponent(missing)}`), null);
});

test('session lookup accepts authAt later than passwordChangedAt', async (t) => {
  const authAt = Math.floor(Date.now() / 1000);
  setSessionUserLookup(async (id) => ({ id, passwordChangedAt: new Date((authAt - 10) * 1000) }));
  t.after(resetSessionUserLookup);
  const name = SESSION_COOKIE_NAME;
  const token = await encode({ token: { sub: 'fresh-unit-user', authAt }, secret: process.env.AUTH_SECRET, salt: name, maxAge: 3600 });
  const user = await sessionUserFromCookie(`${name}=${encodeURIComponent(token)}`);
  assert.equal(user.id, 'fresh-unit-user');
});

test('mediasoup worker creates one room with deduplicated send and receive transports and closes cleanly', async () => {
  const config = { workerCount: 1, rtcMinPort: 41040, rtcMaxPort: 41100, listenIp: '127.0.0.1', enableUdp: true, enableTcp: true, preferUdp: true };
  const io = { to: () => ({ emit: () => {} }) };
  const service = new MediasoupService({ io, config });
  try {
    await service.ready;
    const [room, duplicateRoom] = await Promise.all([service.getOrCreateRoom('unit-call'), service.getOrCreateRoom('unit-call')]);
    assert.equal(room, duplicateRoom);
    assert.ok(room.router.rtpCapabilities.codecs.some((codec) => codec.mimeType === 'audio/opus'));
    const peer = room.getOrCreatePeer('unit-user', 'unit-socket');
    const [send, duplicateSend, receive] = await Promise.all([
      peer.createTransport(room.router, 'unit-call', 'send', config),
      peer.createTransport(room.router, 'unit-call', 'send', config),
      peer.createTransport(room.router, 'unit-call', 'recv', config)
    ]);
    assert.equal(send, duplicateSend);
    assert.notEqual(send.id, receive.id);
    assert.equal(send.appData.direction, 'send');
    assert.equal(receive.appData.direction, 'recv');
    assert.ok(send.iceParameters.usernameFragment);
    await service.closeRoom('unit-call');
    assert.equal(service.rooms.has('unit-call'), false);
    assert.equal(room.closed, true);
  } finally {
    await service.close();
  }
});

test('report payloads require exactly one target, a known reason, and bounded details', () => {
  assert.equal(reportSchema.safeParse({ targetType: 'USER', targetId: 'abc123', reason: 'SPAM' }).success, true);
  assert.equal(reportSchema.safeParse({ targetType: 'COMMENT', targetId: 'comment1', reason: 'INAPPROPRIATE', details: 'why' }).success, true);
  assert.equal(reportSchema.safeParse({ targetId: 'abc123', reason: 'SPAM' }).success, false);
  assert.equal(reportSchema.safeParse({ targetType: 'STORY', targetId: 'abc123', reason: 'SPAM' }).success, false);
  assert.equal(reportSchema.safeParse({ targetType: 'POST', targetId: 'abc123', reason: 'BOGUS' }).success, false);
  assert.equal(reportSchema.safeParse({ targetType: 'POST', targetId: 'abc123', reason: 'SPAM', details: 'x'.repeat(501) }).success, false);
  assert.equal(reportSchema.parse({ targetType: 'USER', targetId: 'abc123', reason: 'SPAM', details: '  padded  ' }).details, 'padded');
  assert.equal(reportSchema.parse({ targetType: 'POST', targetId: 'abc123', reason: 'SPAM' }).details, '');
  assert.equal(REPORT_REASONS.length, 5);
});

test('reel recommendation event validation and labels are bounded and deterministic', () => {
  const valid = { eventId: 'evt-1', type: 'WATCH_END', reelId: 'reel-1', payload: { watchMs: 9000, videoDurationMs: 10000, visibleMs: 4000 } };
  assert.equal(clientEventSchema.safeParse(valid).success, true);
  assert.equal(clientEventSchema.safeParse({ ...valid, type: 'IMPRESSION_VIEWABLE', requestId: 'req-1', payload: { visibleMs: 1000 } }).success, true);
  assert.equal(clientEventSchema.safeParse({ ...valid, type: 'WATCH_PROGRESS', payload: { watchMs: 5000, videoDurationMs: 10000 } }).success, true);
  assert.equal(clientEventSchema.safeParse({ ...valid, type: 'REPORT' }).success, false);
  assert.equal(clientEventSchema.safeParse({ ...valid, payload: { watchMs: -1 } }).success, false);
  assert.equal(deriveCompleted(8999, 10000), false);
  assert.equal(deriveCompleted(9000, 10000), true);
  assert.equal(eventWeight('WATCH_END', valid.payload), 0.5);
  assert.equal(affinityDecay(8, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-15T00:00:00Z')), 4);
  assert.equal(deriveTrainingLabels({ watchMs: 1000, visibleMs: 1000, videoDurationMs: 10000 }).skip, true);
  const receivedAt = new Date('2026-11-12T12:00:00Z');
  assert.deepEqual(clampOccurredAt(new Date('2026-11-10T12:00:00Z'), receivedAt), { occurredAt: receivedAt, clamped: true });
});

test('presence requires a conversation plus privacy and block eligibility in both directions', async () => {
  const { visiblePresenceContacts } = require('../backend/src/services/presence');
  const contacts = ['allowed', 'blocked', 'private', 'mutual'].map((userId) => ({
    userId, user: { profile: { visibility: ['private', 'mutual'].includes(userId) ? 'PRIVATE' : 'PUBLIC' } }
  }));
  const db = {
    conversationParticipant: { findMany: async () => [{ conversation: { participants: contacts } }] },
    block: { findMany: async () => [{ blockerId: 'blocked', blockedId: 'viewer' }] },
    follow: { findMany: async () => [
      { followerId: 'allowed', followedId: 'viewer' },
      { followerId: 'private', followedId: 'viewer' },
      { followerId: 'mutual', followedId: 'viewer' },
      { followerId: 'viewer', followedId: 'mutual' }
    ] },
    user: { findUnique: async () => ({ profile: { visibility: 'PRIVATE' } }) }
  };
  assert.deepEqual(await visiblePresenceContacts(db, 'viewer'), ['allowed', 'mutual']);
});
