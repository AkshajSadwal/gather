// Usage: node backend/scripts/export-reco-training-data.js exports/reco-training.jsonl
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createHmac } = require('node:crypto');
const prisma = require('../src/config/prisma');
const { deriveTrainingLabels, LABEL_THRESHOLDS } = require('../src/services/recoEvents');

const BATCH_SIZE = 250;
const ACTION_LABEL_MATURITY_MS = 7 * 86400000;

function exportPseudonyms(scope, secret) {
  if (typeof scope !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(scope) || Buffer.byteLength(secret || '') < 32) {
    throw new Error('Configure a valid RECO_EXPORT_SCOPE and a private RECO_EXPORT_KEY of at least 32 bytes.');
  }
  return (kind, id) => createHmac('sha256', secret).update(JSON.stringify(['gather-export-v2', scope, kind, id])).digest('hex').slice(0, 32);
}

function withExportIds(snapshot, ids) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  return { ...snapshot, categorical: { ...snapshot.categorical, ...ids } };
}

function exportTrainingLabels(impression, actions, thresholds, now = Date.now()) {
  const matured = impression.servedAt.getTime() <= now - ACTION_LABEL_MATURITY_MS;
  const lastLike = actions.findLast((type) => type === 'LIKE' || type === 'UNLIKE');
  const lastFollow = actions.findLast((type) => type === 'CREATOR_FOLLOW' || type === 'CREATOR_UNFOLLOW');
  const observedWatch = Boolean(impression.seenAt && impression.watchMs > 0 && impression.videoDurationMs > 0);
  const views = deriveTrainingLabels(impression, thresholds);
  const labels = {
    ...views,
    is_click: 0,
    is_like: Number(lastLike === 'LIKE'),
    is_follow: Number(lastFollow === 'CREATOR_FOLLOW'),
    is_comment: Number(actions.includes('COMMENT')),
    is_forward: Number(actions.includes('SHARE')),
    is_hate: Number(actions.includes('NOT_INTERESTED')),
    is_profile_enter: Number(actions.includes('PROFILE_OPEN'))
  };
  return {
    labels,
    labelsAvailable: {
      is_click: false,
      is_like: matured || lastLike !== undefined,
      is_follow: matured || lastFollow !== undefined,
      is_comment: matured || Boolean(labels.is_comment),
      is_forward: matured || Boolean(labels.is_forward),
      is_hate: matured || Boolean(labels.is_hate),
      long_view: observedWatch,
      is_profile_enter: matured || Boolean(labels.is_profile_enter),
      complete_view: observedWatch,
      short_view: observedWatch
    },
    watchLogSeconds: observedWatch ? Math.log1p(impression.watchMs / 1000) : 0,
    watchLabelAvailable: observedWatch
  };
}

async function exportTrainingData(outputPath) {
  const opaqueId = exportPseudonyms(process.env.RECO_EXPORT_SCOPE, process.env.RECO_EXPORT_KEY);
  const thresholds = { ...LABEL_THRESHOLDS };
  const options = new Map([['--skip-visible-ms', 'skipVisibleMs'], ['--short-view-ratio', 'shortViewRatio'], ['--long-view-ratio', 'longViewRatio'], ['--complete-view-ratio', 'completeRatio']]);
  for (let index = 3; index < process.argv.length; index += 2) {
    const key = options.get(process.argv[index]);
    const value = Number(process.argv[index + 1]);
    if (!key || !Number.isFinite(value) || value < 0 || (key !== 'skipVisibleMs' && value > 1)) throw new Error('Invalid label threshold option.');
    thresholds[key] = value;
  }
  if (thresholds.shortViewRatio > thresholds.longViewRatio || thresholds.longViewRatio > thresholds.completeRatio) throw new Error('View ratio thresholds must be ordered short <= long <= complete.');
  const target = path.resolve(outputPath);
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const output = await fsp.open(target, 'wx', 0o600);
  let complete = false;
  let cursor;
  let exported = 0;
  try {
    while (true) {
      const impressions = await prisma.reelImpression.findMany({
        where: { seenAt: { not: null }, user: { personalizedRecs: true } },
        orderBy: [{ servedAt: 'asc' }, { id: 'asc' }],
        take: BATCH_SIZE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        include: { user: { select: { personalizedRecs: true, recsResetAt: true } } }
      });
      if (!impressions.length) break;
      cursor = impressions.at(-1).id;
      const impressionIds = impressions.map((row) => row.id);
      const reelIds = [...new Set(impressions.map((row) => row.reelId))];
      const maxServedAt = impressions.at(-1).servedAt;
      const [events, stats] = await Promise.all([
        prisma.reelEvent.findMany({ where: { impressionId: { in: impressionIds } }, select: { impressionId: true, type: true, occurredAt: true } }),
        prisma.reelStatsDaily.findMany({ where: { reelId: { in: reelIds }, day: { lt: new Date(Date.UTC(maxServedAt.getUTCFullYear(), maxServedAt.getUTCMonth(), maxServedAt.getUTCDate())) } }, select: { reelId: true, day: true, impressions: true, views: true, watchMsSum: true, completes: true, likes: true, saves: true, shares: true, comments: true, follows: true }, orderBy: { day: 'asc' } })
      ]);
      const eventsByImpression = new Map();
      for (const event of events) {
        const list = eventsByImpression.get(event.impressionId) || [];
        list.push(event);
        eventsByImpression.set(event.impressionId, list);
      }
      for (const impression of impressions) {
        if (!impression.user.personalizedRecs || (impression.user.recsResetAt && impression.user.recsResetAt > impression.servedAt)) continue;
        const dayStart = new Date(Date.UTC(impression.servedAt.getUTCFullYear(), impression.servedAt.getUTCMonth(), impression.servedAt.getUTCDate()));
        const priorStats = stats.filter((row) => row.reelId === impression.reelId && row.day < dayStart);
        const eventRows = (eventsByImpression.get(impression.id) || []).sort((a, b) => a.occurredAt - b.occurredAt);
        const actions = eventRows.map((event) => event.type);
        const { labels, labelsAvailable, watchLogSeconds, watchLabelAvailable } =
          exportTrainingLabels(impression, actions, thresholds);
        const record = {
          impressionKey: opaqueId('impression', impression.id),
          viewerKey: opaqueId('viewer', impression.userId),
          reelKey: opaqueId('reel', impression.reelId),
          creatorKey: impression.creatorId ? opaqueId('creator', impression.creatorId) : null,
          schemaVersion: impression.featureSchemaVersion || 'legacy-r5',
          labelSchemaVersion: 'gather-labels-v2',
          idSchemaVersion: 'gather-export-v2',
          requestKey: opaqueId('request', impression.requestId),
          retrievalModelVersion: impression.retrievalModelVersion,
          rankingModelVersion: impression.rankingModelVersion,
          // These snapshots are captured with the impression; never join current profile/catalog state into history.
          userFeatures: withExportIds(impression.userFeaturesSnapshot, { user_id: opaqueId('viewer', impression.userId) }),
          reelFeatures: withExportIds(impression.reelFeaturesSnapshot, {
            reel_id: opaqueId('reel', impression.reelId),
            'video:creator_id': impression.creatorId ? opaqueId('creator', impression.creatorId) : '__MISSING__'
          }),
          servedAt: impression.servedAt.toISOString(),
          seenAt: impression.seenAt?.toISOString() || null,
          position: impression.position,
          candidateSource: impression.candidateSource,
          watchMs: impression.watchMs,
          visibleMs: impression.visibleMs,
          videoDurationMs: impression.videoDurationMs,
          completed: impression.completed,
          labels,
          labelsAvailable,
          watchLogSeconds,
          watchLabelAvailable,
          // Impression-linked actions are supervised outcomes; prior stats are limited to days before servedAt below.
          actions: [...new Set(actions)],
          statsBeforeServedDay: priorStats.reduce((total, row) => ({
            impressions: total.impressions + row.impressions,
            views: total.views + row.views,
            watchMsSum: total.watchMsSum + Number(row.watchMsSum),
            completes: total.completes + row.completes,
            likes: total.likes + row.likes,
            saves: total.saves + row.saves,
            shares: total.shares + row.shares,
            comments: total.comments + row.comments,
            follows: total.follows + row.follows
          }), { impressions: 0, views: 0, watchMsSum: 0, completes: 0, likes: 0, saves: 0, shares: 0, comments: 0, follows: 0 })
        };
        await output.writeFile(`${JSON.stringify(record)}\n`);
        exported += 1;
      }
      if (impressions.length < BATCH_SIZE) break;
    }
    await output.sync();
    complete = true;
    console.log(`[reco-export] records=${exported} output=${target}`);
  } finally {
    try {
      await output.close();
      if (!complete) await fsp.rm(target, { force: true });
    } finally { await prisma.$disconnect(); }
  }
}

module.exports = { exportPseudonyms, withExportIds, exportTrainingLabels };

if (require.main === module && !process.argv[2]) {
  console.error('Usage: node backend/scripts/export-reco-training-data.js <output.jsonl> [--skip-visible-ms 2000] [--short-view-ratio 0.25] [--long-view-ratio 0.75] [--complete-view-ratio 0.9]');
  process.exitCode = 2;
} else if (require.main === module) {
  exportTrainingData(process.argv[2]).catch((error) => {
    console.error('[reco-export] failed. Check the export configuration and destination.');
    process.exitCode = 1;
  });
}
