const { createHash, randomBytes } = require('node:crypto');
const { createRemoteJWKSet, jwtVerify } = require('jose');
const prisma = require('../config/prisma');
const { HttpError } = require('../utils/http');

const issuer = 'https://accounts.google.com';
const keys = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
const lifetimeMs = 5 * 60_000;
const callbackPath = '/api/users/me/google-deletion/callback';
const randomChallenge = () => randomBytes(32).toString('base64url');
const validState = /^[A-Za-z0-9_-]{43}$/;

function googleConfig() {
  const { GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: clientSecret, GOOGLE_DELETION_REDIRECT_URI: redirectUri } = process.env;
  if (!clientId || !clientSecret || !redirectUri) throw new HttpError(503, 'GOOGLE_REAUTH_UNAVAILABLE', 'Google account deletion verification is not configured.');
  const url = new URL(redirectUri);
  const local = process.env.NODE_ENV !== 'production' && url.hostname === 'localhost' && url.protocol === 'http:';
  if ((!local && url.protocol !== 'https:') || url.pathname !== callbackPath || url.search || url.hash || url.username || url.password) {
    throw new HttpError(503, 'GOOGLE_REAUTH_UNAVAILABLE', 'Google account deletion verification is not configured.');
  }
  return { clientId, clientSecret, redirectUri };
}

function verificationError() {
  return new HttpError(403, 'PROVIDER_REAUTH_REQUIRED', 'Verify the same Google account with a fresh sign-in to continue.');
}

async function verifyGoogleIdentity(idToken, config, intent, resolveKey = keys, now = new Date()) {
  let payload;
  try {
    ({ payload } = await jwtVerify(idToken, resolveKey, {
      issuer: [issuer, 'accounts.google.com'], audience: config.clientId, algorithms: ['RS256'],
      requiredClaims: ['sub', 'iat', 'exp', 'auth_time', 'nonce'],
      currentDate: now
    }));
  } catch { throw verificationError(); }
  const authenticatedAt = payload.auth_time * 1000;
  if (payload.sub !== intent.subject || payload.nonce !== intent.nonce
      || ((payload.azp !== undefined || Array.isArray(payload.aud) && payload.aud.length > 1) && payload.azp !== config.clientId)
      || !Number.isSafeInteger(payload.auth_time) || authenticatedAt < intent.createdAt.getTime()
      || authenticatedAt > now.getTime() || authenticatedAt > payload.iat * 1000 || now >= intent.expiresAt) {
    throw verificationError();
  }
  return payload.sub;
}

async function exchangeGoogleCode(code, config, intent) {
  let result;
  try {
    const response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      body: new URLSearchParams({
        code, grant_type: 'authorization_code', client_id: config.clientId, client_secret: config.clientSecret,
        redirect_uri: config.redirectUri, code_verifier: intent.verifier
      }),
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) throw verificationError();
    result = await response.json();
  } catch { throw verificationError(); }
  return verifyGoogleIdentity(result.id_token, config, intent);
}

function sessionScope(user) {
  if (!user.sessionBinding) throw verificationError();
  return { userId: user.id, sessionBinding: user.sessionBinding };
}

function createGoogleDeletionService({ db = prisma, getConfig = googleConfig, exchange = exchangeGoogleCode } = {}) {
  async function begin(user, confirmUsername) {
    const config = getConfig();
    const scope = sessionScope(user);
    const nonce = randomChallenge();
    const state = randomChallenge();
    const verifier = randomChallenge();
    await db.$transaction(async (tx) => {
      const [account] = await tx.$queryRaw`SELECT username, "passwordHash" FROM "User" WHERE id = ${user.id} FOR UPDATE`;
      if (!account || account.passwordHash !== null) throw verificationError();
      if (account.username !== confirmUsername) throw new HttpError(400, 'USERNAME_CONFIRMATION_MISMATCH', 'Type your username exactly to confirm account deletion.');
      const identities = await tx.oAuthIdentity.findMany({ where: { userId: user.id, provider: 'google' }, take: 2, select: { providerAccountId: true } });
      if (identities.length !== 1) throw verificationError();
      await tx.googleDeletionIntent.deleteMany({ where: scope });
      const createdAt = new Date();
      await tx.googleDeletionIntent.create({ data: {
        ...scope, id: state, nonce, verifier, subject: identities[0].providerAccountId,
        createdAt, expiresAt: new Date(createdAt.getTime() + lifetimeMs)
      } });
    });
    const authorization = new URL('/o/oauth2/v2/auth', issuer);
    authorization.search = new URLSearchParams({
      client_id: config.clientId, redirect_uri: config.redirectUri, response_type: 'code', scope: 'openid',
      state, nonce, code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      claims: JSON.stringify({ id_token: { auth_time: { essential: true } } })
    }).toString();
    return authorization.href;
  }

  async function complete(user, state, code) {
    if (typeof state !== 'string' || !validState.test(state)) throw verificationError();
    const scope = { ...sessionScope(user), id: state, verifiedAt: null };
    const intent = await db.googleDeletionIntent.findFirst({ where: { ...scope, expiresAt: { gt: new Date() } } });
    if (!intent) throw verificationError();
    if (!code) {
      await db.googleDeletionIntent.deleteMany({ where: scope });
      return false;
    }
    const subject = await exchange(code, getConfig(), intent);
    if (subject !== intent.subject) throw verificationError();
    const now = new Date();
    const updated = await db.googleDeletionIntent.updateMany({
      where: { ...scope, expiresAt: { gt: now } }, data: { verifiedAt: now, verifier: '' }
    });
    if (updated.count !== 1) throw verificationError();
    return true;
  }

  async function cancel(user) {
    await db.googleDeletionIntent.deleteMany({ where: sessionScope(user) });
  }

  return { begin, complete, cancel };
}

async function consumeGoogleDeletion(tx, user) {
  const identities = await tx.oAuthIdentity.findMany({ where: { userId: user.id, provider: 'google' }, take: 2, select: { providerAccountId: true } });
  if (identities.length !== 1) throw verificationError();
  const removed = await tx.googleDeletionIntent.deleteMany({ where: {
    ...sessionScope(user), subject: identities[0].providerAccountId,
    verifiedAt: { not: null }, expiresAt: { gt: new Date() }
  } });
  if (removed.count !== 1) throw verificationError();
}

module.exports = { createGoogleDeletionService, consumeGoogleDeletion, verifyGoogleIdentity };
