process.env.AUTH_SECRET ||= 'closeout-test-secret-synthetic-accounts-only';
process.env.FRONTEND_URL ||= 'http://localhost:3000';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { gzipSync } = require('node:zlib');
const http = require('node:http');
const { encode } = require('@auth/core/jwt');
const { generateKeyPair, SignJWT } = require('jose');
const request = require('supertest');
const app = require('../backend/src/app');
const prisma = require('../backend/src/config/prisma');
const { PrismaClient } = require('@prisma/client');
const { sessionUserFromCookie } = require('../backend/src/middleware/auth');
const { createGoogleDeletionService, verifyGoogleIdentity } = require('../backend/src/services/googleDeletion');
const { lockRecoAccount } = require('../backend/src/services/recoConsent');
const { recordReelEvent, setReelEventDependenciesForTests, resetReelEventDependenciesForTests } = require('../backend/src/services/recoEvents');

const clientId = 'synthetic-google-client';

test('Google proof requires a signed fresh auth_time, mapped subject, nonce and audience', async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const wholeSeconds = Math.floor(Date.now() / 1000);
  const now = new Date((wholeSeconds + 2) * 1000);
  const intent = { subject: 'mapped-subject', nonce: 'expected-nonce',
    createdAt: new Date(wholeSeconds * 1000), expiresAt: new Date((wholeSeconds + 20) * 1000) };
  const sign = (claims = {}, audience = clientId) => new SignJWT({
    sub: intent.subject, nonce: intent.nonce, auth_time: wholeSeconds + 1, ...claims
  }).setProtectedHeader({ alg: 'RS256' }).setAudience(audience).setIssuer('https://accounts.google.com')
    .setIssuedAt(wholeSeconds + 1).setExpirationTime(wholeSeconds + 10).sign(privateKey);
  const verify = (signed, point = now) => verifyGoogleIdentity(signed, { clientId }, intent, publicKey, point);
  assert.equal(await verify(await sign()), intent.subject);
  for (const [claims, aud] of [
    [{ sub: 'different-subject' }], [{ nonce: 'different-nonce' }],
    [{ auth_time: wholeSeconds - 1 }], [{ auth_time: undefined }], [{ auth_time: wholeSeconds + 3 }], [{}, 'wrong-aud']
  ]) {
    await assert.rejects(verify(await sign(claims, aud)), { code: 'PROVIDER_REAUTH_REQUIRED' });
  }
  await assert.rejects(verify(await sign(), intent.expiresAt), { code: 'PROVIDER_REAUTH_REQUIRED' });
});

function rawBody(server, body, type, gzip) {
  const bytes = gzip ? gzipSync(body) : Buffer.from(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      method: 'POST', host: 'localhost', port: server.address().port, path: '/api/auth/signup',
      headers: { 'content-type': type, 'content-length': bytes.length, ...(gzip ? { 'content-encoding': 'gzip' } : {}) }
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve([res.statusCode, JSON.parse(Buffer.concat(chunks))]));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(bytes);
  });
}

test('patched parsers accept plain and gzip payloads and enforce the parsed limit', async (t) => {
  const server = app.listen(0);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  for (const gzip of [false, true]) {
    for (const [body, type] of [['{}', 'application/json'], ['username=fixture', 'application/x-www-form-urlencoded']]) {
      const [status, result] = await rawBody(server, body, type, gzip);
      assert.equal(status, 400);
      assert.equal(result.error.code, 'VALIDATION_ERROR');
    }
  }
  for (const [body, type] of [
    [JSON.stringify({ input: 'a'.repeat(1024 * 1024) }), 'application/json'],
    ['input=' + 'a'.repeat(1024 * 1024), 'application/x-www-form-urlencoded']
  ]) {
    const [status, result] = await rawBody(server, body, type, true);
    assert.equal(status, 413);
    assert.equal(result.error.code, 'BODY_TOO_LARGE');
  }
});

async function accountFixture(t, data) {
  const user = await prisma.user.create({ data: { username: 'close_' + randomUUID().replaceAll('-', '').slice(0, 18), ...data } });
  t.after(() => prisma.user.deleteMany({ where: { id: user.id } }));
  const token = await encode({ token: { sub: user.id, sessionId: randomUUID() }, secret: process.env.AUTH_SECRET, salt: 'authjs.session-token' });
  const cookie = `authjs.session-token=${encodeURIComponent(token)}`;
  return { user, cookie, act: (method, path) => request(app)[method](path).set('Cookie', cookie).set('Origin', process.env.FRONTEND_URL) };
}

test('Google deletion consumes proof from the same session and accepts nullable password hashes', async (t) => {
  if (!process.env.DATABASE_URL) return t.skip('Disposable PostgreSQL required.');
  const { user, cookie, act } = await accountFixture(t, { oauthIdentities: { create: {
    provider: 'google', providerAccountId: randomUUID()
  } } });
  const session = await sessionUserFromCookie(cookie);
  const flow = createGoogleDeletionService({
    getConfig: () => ({ clientId, redirectUri: 'http://localhost:4000/api/users/me/google-deletion/callback' }),
    exchange: async (code, _config, intent) => code === 'matched-fixture' ? intent.subject : 'different-account'
  });
  const start = async () => new URL(await flow.begin(session, user.username)).searchParams.get('state');
  await act('delete', '/api/users/me').send({ confirmUsername: user.username }).expect(403);
  let state = await start();
  await assert.rejects(flow.complete({ id: user.id, sessionBinding: 'other-session' }, state, 'matched-fixture'), { code: 'PROVIDER_REAUTH_REQUIRED' });
  await assert.rejects(flow.complete(session, state, 'wrong-account'), { code: 'PROVIDER_REAUTH_REQUIRED' });
  assert.equal(await flow.complete(session, state, null), false);
  await assert.rejects(flow.complete(session, state, 'matched-fixture'), { code: 'PROVIDER_REAUTH_REQUIRED' });
  state = await start();
  await prisma.googleDeletionIntent.update({ where: { id: state }, data: { expiresAt: new Date(0) } });
  await assert.rejects(flow.complete(session, state, 'matched-fixture'), { code: 'PROVIDER_REAUTH_REQUIRED' });
  state = await start();
  assert.equal(await flow.complete(session, state, 'matched-fixture'), true);
  await assert.rejects(flow.complete(session, state, 'matched-fixture'), { code: 'PROVIDER_REAUTH_REQUIRED' });
  await act('delete', '/api/users/me/google-deletion').expect(200);
  await act('delete', '/api/users/me').send({ confirmUsername: user.username }).expect(403);
  state = await start();
  await flow.complete(session, state, 'matched-fixture');
  await act('delete', '/api/users/me').send({ confirmUsername: user.username }).expect(200);
  assert.equal(await prisma.user.findUnique({ where: { id: user.id } }), null);
  await act('delete', '/api/users/me').send({ confirmUsername: user.username }).expect(401);
});

function barrier() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test('queued events recheck consent and reset ordering under a real user-row lock', async (t) => {
  if (!process.env.DATABASE_URL) return t.skip('Disposable PostgreSQL required.');
  const { user, act } = await accountFixture(t, { personalizedRecs: true });
  const separateConnection = new PrismaClient();
  await separateConnection.$connect();
  t.after(() => separateConnection.$disconnect());
  async function writerRace(update) {
    const held = barrier();
    const waiting = barrier();
    const writer = prisma.$transaction(async (tx) => {
      await lockRecoAccount(tx, user.id);
      held.resolve();
      await waiting.promise;
      await tx.user.update({ where: { id: user.id }, data: update() });
    });
    await held.promise;
    setReelEventDependenciesForTests({ prisma: {
      $transaction: (fn) => separateConnection.$transaction((tx) => fn(new Proxy(tx, {
        get(target, key, receiver) {
          if (key !== '$queryRaw') return Reflect.get(target, key, receiver);
          return (...args) => {
            waiting.resolve();
            return target.$queryRaw(...args);
          };
        }
      })))
    } });
    try {
      const event = recordReelEvent(user.id, { type: 'LIKE' });
      const [result] = await Promise.all([event, writer]);
      return result;
    } finally { resetReelEventDependenciesForTests(); }
  }
  assert.deepEqual(await writerRace(() => ({ personalizedRecs: false })), { accepted: false, disabled: true });
  await act('patch', '/api/users/me/reco-settings').send({ personalizedRecs: true }).expect(200);
  assert.deepEqual(await writerRace(() => ({ recsResetAt: new Date() })), { accepted: false, rejected: true });
  await act('post', '/api/reco/reset').expect(200);
  assert.equal(await prisma.reelEvent.count({ where: { userId: user.id } }), 0);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal((await recordReelEvent(user.id, { type: 'LIKE' })).accepted, true);
  await act('post', '/api/reco/reset').expect(200);
  assert.equal(await prisma.reelEvent.count({ where: { userId: user.id } }), 0);
});
