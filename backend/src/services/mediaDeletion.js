const prisma = require('../config/prisma');
const { removeLocal } = require('./storage');
const { parseReference } = require('./minio');

function managedReference(reference) {
  return typeof reference === 'string' && (/^s3:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9/_\-.]+$/.test(reference)
    || /^\/uploads\/[A-Za-z0-9_.-]+$/.test(reference)) && !reference.includes('..');
}

async function queueMediaDeletion(tx, references) {
  const data = [...new Set(references)].filter(managedReference).map((reference) => ({ reference }));
  if (data.length) await tx.mediaDeletion.createMany({ data, skipDuplicates: true });
  return data.length;
}

let running = false;
async function removeManagedMedia(reference) {
  if (reference.startsWith('s3://') && !parseReference(reference)) throw new Error('Media bucket is unavailable.');
  await removeLocal(reference);
}

async function processMediaDeletions(db = prisma, remove = removeManagedMedia) {
  if (running) return;
  running = true;
  try {
    const jobs = await db.mediaDeletion.findMany({ where: { retryAt: { lte: new Date() } }, orderBy: { retryAt: 'asc' }, take: 50 });
    for (const { reference, attempts } of jobs) {
      try {
        const matches = await Promise.all([
          db.postMedia.findFirst({ where: { url: reference }, select: { id: true } }),
          db.storyMedia.findFirst({ where: { url: reference }, select: { id: true } }),
          db.reelMedia.findFirst({ where: { url: reference }, select: { id: true } }),
          db.user.findFirst({ where: { OR: [{ image: reference }, { profile: { is: { avatarUrl: reference } } }] }, select: { id: true } })
        ]);
        if (!matches.some(Boolean)) await remove(reference);
        await db.mediaDeletion.deleteMany({ where: { reference } });
      } catch {
        await db.mediaDeletion.updateMany({ where: { reference }, data: {
          attempts: { increment: 1 },
          retryAt: new Date(Date.now() + Math.min(1440, 2 ** Math.min(attempts, 11)) * 60000)
        } });
        console.warn('[media-deletion] cleanup deferred');
      }
    }
  } finally { running = false; }
}

module.exports = { queueMediaDeletion, processMediaDeletions };
