const bcrypt = require('bcryptjs');
const { z } = require('zod');
const prisma = require('../config/prisma');
const { HttpError, ok } = require('../utils/http');
const { frontendUrl } = require('../config/env');
const { createGoogleDeletionService, consumeGoogleDeletion } = require('../services/googleDeletion');
const googleDeletion = createGoogleDeletionService();
const { queueMediaDeletion } = require('../services/mediaDeletion');
const { invalidateSessionUserCache } = require('../middleware/auth');

const passwordSchema = z.string().min(8).max(72);

async function changePassword(req, res) {
  const parsed = z.object({ currentPassword: z.string().min(1).max(72), newPassword: passwordSchema }).strict().safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, 'VALIDATION_ERROR', 'New passwords must be 8–72 characters.');
  if (Buffer.byteLength(parsed.data.newPassword, 'utf8') > 72) throw new HttpError(400, 'INVALID_PASSWORD', 'Passwords must be 72 bytes or fewer.');
  const user = await prisma.user.findUnique({ where: { id: req.user.id }, select: { passwordHash: true } });
  if (!user?.passwordHash) throw new HttpError(400, 'PASSWORD_NOT_CONFIGURED', 'This account uses Google sign-in and does not have a password.');
  if (!await bcrypt.compare(parsed.data.currentPassword, user.passwordHash)) throw new HttpError(401, 'INVALID_CURRENT_PASSWORD', 'Your current password is incorrect.');
  const passwordHash = await bcrypt.hash(parsed.data.newPassword, 12);
  await prisma.user.update({ where: { id: req.user.id }, data: { passwordHash, passwordChangedAt: new Date() } });
  invalidateSessionUserCache(req.user.id);
  global.io?.in(`user:${req.user.id}`).disconnectSockets(true);
  return ok(res, { changed: true, reauthRequired: true });
}

async function deleteAccount(req, res) {
  const parsed = z.object({ confirmUsername: z.string().trim().min(3).max(30), password: z.string().max(72).optional() }).strict().safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, 'VALIDATION_ERROR', 'Confirm your username to delete this account.');
  const user = await prisma.user.findUnique({ where: { id: req.user.id }, select: { id: true, username: true, passwordHash: true, image: true, profile: { select: { avatarUrl: true } } } });
  if (!user) throw new HttpError(404, 'USER_NOT_FOUND', 'That account could not be found.');
  if (parsed.data.confirmUsername !== user.username) throw new HttpError(400, 'USERNAME_CONFIRMATION_MISMATCH', 'Type your username exactly to confirm account deletion.');
  if (user.passwordHash !== null) {
    if (!parsed.data.password) throw new HttpError(400, 'PASSWORD_REQUIRED', 'Enter your password to delete this account.');
    if (!await bcrypt.compare(parsed.data.password, user.passwordHash)) throw new HttpError(401, 'INVALID_CURRENT_PASSWORD', 'Your password is incorrect.');
  }

  const queued = await prisma.$transaction(async (tx) => {
    // Lock the account row first so FK-backed writes cannot insert new owned records between capture and deletion.
    const [locked] = await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${user.id} AND "passwordHash" IS NOT DISTINCT FROM ${user.passwordHash} AND username = ${user.username} FOR UPDATE`;
    if (!locked) throw new HttpError(409, 'ACCOUNT_CHANGED', 'Your account changed. Confirm deletion again.');
    if (user.passwordHash === null) await consumeGoogleDeletion(tx, req.user);
    const current = await tx.user.findUnique({ where: { id: user.id }, select: { image: true, profile: { select: { avatarUrl: true } } } });
    const [posts, reels, stories] = await Promise.all([
      tx.postMedia.findMany({ where: { post: { is: { authorId: user.id } } }, select: { url: true } }),
      tx.reelMedia.findMany({ where: { reel: { is: { authorId: user.id } } }, select: { url: true } }),
      tx.storyMedia.findMany({ where: { story: { is: { authorId: user.id } } }, select: { url: true } })
    ]);
    const count = await queueMediaDeletion(tx, [current.image, current.profile?.avatarUrl, ...[...posts, ...reels, ...stories].map((item) => item.url)]);
    await tx.user.delete({ where: { id: user.id } });
    return count;
  });
  invalidateSessionUserCache(user.id);
  global.io?.in(`user:${user.id}`).disconnectSockets(true);
  return ok(res, { deleted: true, mediaCleanupPending: queued > 0 });
}

async function beginGoogleDeletion(req, res) {
  const parsed = z.object({ confirmUsername: z.string().trim().min(3).max(30) }).strict().safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, 'VALIDATION_ERROR', 'Confirm your username to delete this account.');
  const authorizationUrl = await googleDeletion.begin(req.user, parsed.data.confirmUsername);
  res.set('Cache-Control', 'no-store');
  return ok(res, { authorizationUrl });
}

async function finishGoogleDeletion(req, res) {
  const redirect = new URL('/settings', frontendUrl);
  let status = 'failed';
  try {
    const code = typeof req.query.code === 'string' && req.query.code.length <= 2048 ? req.query.code : null;
    const completed = await googleDeletion.complete(req.user, req.query.state, req.query.error ? null : code);
    status = completed ? 'ready' : 'cancelled';
  } catch { /* Keep provider codes and secrets out of responses. */ }
  redirect.searchParams.set('googleDeletion', status);
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  return res.redirect(303, redirect.href);
}

async function cancelGoogleDeletion(req, res) {
  await googleDeletion.cancel(req.user);
  return ok(res, { cancelled: true });
}

module.exports = { changePassword, deleteAccount, beginGoogleDeletion, finishGoogleDeletion, cancelGoogleDeletion };
