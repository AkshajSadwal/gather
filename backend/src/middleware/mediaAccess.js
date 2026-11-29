const path = require('node:path');
const prisma = require('../config/prisma');
const { sessionUserFromCookie } = require('./auth');
const { isBlockedBetween } = require('../services/blocks');
const { isAdminId } = require('./admin');

function createMediaAuthorizer({ db = prisma, blockedBetween = isBlockedBetween } = {}) {
  async function canViewAuthor(authorId, visibility, userId) {
    if (authorId === userId) return true;
    if (userId && await blockedBetween(userId, authorId)) return false;
    if (visibility !== 'PRIVATE') return true;
    if (!userId) return false;
    const follow = await db.follow.findUnique({ where: { followerId_followedId: { followerId: userId, followedId: authorId } }, select: { accepted: true } });
    return Boolean(follow?.accepted);
  }

  return async function authorizeMediaReference(reference, userId, admin = false) {
    const [posts, stories, reels, avatar] = await Promise.all([
      db.postMedia.findMany({ where: { url: reference }, select: { post: { select: { id: true, authorId: true, archivedAt: true, author: { select: { profile: { select: { visibility: true } } } } } } } }),
      db.storyMedia.findMany({ where: { url: reference }, select: { story: { select: { authorId: true, audience: true, expiresAt: true, author: { select: { profile: { select: { visibility: true } } } } } } } }),
      db.reelMedia.findMany({ where: { url: reference }, select: { reel: { select: { authorId: true, post: { select: { archivedAt: true } }, author: { select: { profile: { select: { visibility: true } } } } } } } }),
      db.user.findFirst({ where: { OR: [{ image: reference }, { profile: { is: { avatarUrl: reference } } }] }, select: { id: true, profile: { select: { visibility: true } } } })
    ]);
    const checks = [
      ...posts.map(async (entry) => ((entry.post.archivedAt === null || entry.post.authorId === userId) && await canViewAuthor(entry.post.authorId, entry.post.author.profile?.visibility, userId)) || (admin && Boolean(await db.report.findFirst({ where: { targetType: 'POST', targetId: entry.post.id, status: 'OPEN' }, select: { id: true } })))),
      ...stories.map(async (entry) => {
        if (entry.story.expiresAt <= new Date()) return false;
        if (entry.story.audience === 'CLOSE_FRIENDS' && entry.story.authorId !== userId) {
          if (!userId || !await db.closeFriend.findUnique({ where: { ownerId_friendId: { ownerId: entry.story.authorId, friendId: userId } }, select: { id: true } })) return false;
        }
        return canViewAuthor(entry.story.authorId, entry.story.author.profile?.visibility, userId);
      }),
      ...reels.map((entry) => (entry.reel.post?.archivedAt == null || entry.reel.authorId === userId) && canViewAuthor(entry.reel.authorId, entry.reel.author.profile?.visibility, userId)),
      ...(avatar ? [canViewAuthor(avatar.id, avatar.profile?.visibility, userId)] : [])
    ];
    if (!checks.length) return { exists: false, allowed: false };
    return { exists: true, allowed: (await Promise.all(checks)).some(Boolean) };
  };
}

const authorizeMediaReference = createMediaAuthorizer();

async function mediaAccess(req, res, next) {
  try {
    const filename = path.basename(req.path.slice(1));
    if (!filename || filename !== req.path.slice(1)) return res.status(404).json({ error: { code: 'MEDIA_NOT_FOUND', message: 'That media could not be found.' } });
    const url = `/uploads/${filename}`;
    const user = await sessionUserFromCookie(req.headers.cookie);
    const result = await authorizeMediaReference(url, user?.id, isAdminId(user?.id));
    if (!result.exists) return res.status(404).json({ error: { code: 'MEDIA_NOT_FOUND', message: 'That media could not be found.' } });
    if (!result.allowed) return res.status(403).json({ error: { code: 'MEDIA_PRIVATE', message: 'You do not have access to this media.' } });
    res.set('Cache-Control', 'private, no-store');
    next();
  } catch (error) { next(error); }
}

module.exports = mediaAccess;
module.exports.authorizeMediaReference = authorizeMediaReference;
module.exports.createMediaAuthorizer = createMediaAuthorizer;
