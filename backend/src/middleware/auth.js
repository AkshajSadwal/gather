const { createHash, timingSafeEqual } = require('node:crypto');
const { decode } = require('@auth/core/jwt');
const { authSecret, nodeEnv } = require('../config/env');
const { HttpError } = require('../utils/http');
const prisma = require('../config/prisma');

const USER_CACHE_TTL_MS = 30 * 1000;
const sessionUserCache = new Map();
const prismaSessionUserLookup = (userId) => prisma.user.findUnique({ where: { id: userId }, select: { id: true, passwordChangedAt: true } });
let sessionUserLookup = prismaSessionUserLookup;

async function existingSessionUser(userId) {
  const cached = sessionUserCache.get(userId);
  if (cached && cached.expiresAt > Date.now()) return cached.user;
  const user = await sessionUserLookup(userId);
  if (sessionUserCache.size > 5000) sessionUserCache.clear();
  sessionUserCache.set(userId, { user, expiresAt: Date.now() + USER_CACHE_TTL_MS });
  return user;
}

function invalidateSessionUserCache(userId) {
  sessionUserCache.delete(userId);
}

function setSessionUserLookup(lookup) {
  if (lookup !== null && typeof lookup !== 'function') throw new TypeError('Session user lookup must be a function or null.');
  sessionUserLookup = lookup || prismaSessionUserLookup;
  sessionUserCache.clear();
}

function resetSessionUserLookup() {
  setSessionUserLookup(null);
}

// This must exactly match the session cookie name configured by Auth.js in
// frontend/auth.js. Do not accept legacy NextAuth v4 cookie names here: doing
// so can let a stale cookie from another app/session identify the wrong user.
const SESSION_COOKIE_NAME = nodeEnv === 'production'
  ? '__Secure-authjs.session-token'
  : 'authjs.session-token';

function getCookie(req, name = SESSION_COOKIE_NAME) {
  const chunks = new Map();
  let direct;
  try {
    for (const cookie of String(req.headers.cookie || '').split(';')) {
      const part = cookie.trim();
      if (part.startsWith(`${name}=`)) {
        if (direct !== undefined) return null;
        direct = decodeURIComponent(part.slice(name.length + 1));
      } else if (part.startsWith(`${name}.`)) {
        const separator = part.indexOf('=');
        if (separator < 0) return null;
        const index = part.slice(name.length + 1, separator);
        if (!/^(0|[1-9][0-9]?)$/.test(index) || chunks.has(Number(index))) return null;
        chunks.set(Number(index), decodeURIComponent(part.slice(separator + 1)));
      }
    }
  } catch { return null; }
  if (direct !== undefined) return chunks.size ? null : direct || null;
  const ordered = Array.from({ length: chunks.size }, (_, index) => chunks.get(index));
  return ordered.length && ordered.every(Boolean) ? ordered.join('') : null;
}

async function sessionUserFromCookie(cookieHeader) {
  if (!authSecret) throw new Error('AUTH_SECRET is not configured');
  const token = getCookie({ headers: { cookie: cookieHeader } });
  if (!token) return null;

  try {
    const payload = await decode({ token, secret: authSecret, salt: SESSION_COOKIE_NAME });
    const userId = payload?.sub;
    if (typeof userId === 'string' && userId.trim()) {
      const databaseUser = await existingSessionUser(userId);
      if (!databaseUser) return null;
      const authAt = Number(payload.authAt) || null;
      const changedAtMs = databaseUser.passwordChangedAt ? new Date(databaseUser.passwordChangedAt).getTime() : null;
      const authAtMs = authAt ? (authAt > 1_000_000_000_000 ? authAt : authAt * 1000) : null;
      if (changedAtMs && (!authAtMs || authAtMs < changedAtMs)) return null;
      const user = { id: userId, name: payload.name, username: payload.username, authAt };
      const binding = typeof payload.sessionId === 'string' ? payload.sessionId : token;
      Object.defineProperty(user, 'sessionBinding', { value: createHash('sha256').update(binding).digest('hex') });
      return user;
    }
  } catch { /* Invalid, expired, or malformed session cookie. */ }
  return null;
}

async function requireAuth(req, _res, next) {
  try {
    const user = await sessionUserFromCookie(req.headers.cookie);
    if (!user) throw new HttpError(401, 'UNAUTHENTICATED', 'Please sign in to continue.');
    req.user = user;
    next();
  } catch (error) {
    next(error);
  }
}

function requireInternal(req, _res, next) {
  const expected = process.env.INTERNAL_AUTH_SECRET;
  const provided = req.get('x-internal-auth');
  const actualBytes = Buffer.from(provided || '');
  const expectedBytes = Buffer.from(expected || '');
  if (!expected || actualBytes.length !== expectedBytes.length || !timingSafeEqual(actualBytes, expectedBytes)) {
    return next(new HttpError(401, 'UNAUTHENTICATED', 'Internal request authentication failed.'));
  }
  next();
}

module.exports = { requireAuth, requireInternal, sessionUserFromCookie, invalidateSessionUserCache, setSessionUserLookup, resetSessionUserLookup, getCookie, SESSION_COOKIE_NAME };
