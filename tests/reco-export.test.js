const { test } = require('node:test');
const assert = require('node:assert/strict');
const { exportPseudonyms, withExportIds, exportTrainingLabels } = require('../backend/scripts/export-reco-training-data');

test('offline pseudonyms are consistent inside their scope and replace legacy snapshot IDs', () => {
  const key = 'synthetic-key-only-for-export-tests';
  const cohort = exportPseudonyms('one', key);
  const viewer = cohort('viewer', 'example-id');
  assert.equal(cohort('viewer', 'example-id'), viewer);
  assert.notEqual(cohort('creator', 'example-id'), viewer);
  assert.notEqual(exportPseudonyms('two', key)('viewer', 'example-id'), viewer);
  assert.throws(() => exportPseudonyms('one', ''), /RECO_EXPORT_KEY/);
  const snapshot = { categorical: { user_id: 'legacy', tab: 'REELS' }, numeric: { n: 1 } };
  assert.deepEqual(withExportIds(snapshot, { user_id: viewer }), { ...snapshot, categorical: { user_id: viewer, tab: 'REELS' } });
  assert.equal(snapshot.categorical.user_id, 'legacy');
});

test('offline labels preserve last-action semantics and use the configured watch thresholds', () => {
  const impression = {
    servedAt: new Date('2026-01-01T00:00:00Z'),
    seenAt: new Date('2026-01-01T00:00:01Z'),
    visibleMs: 1800,
    watchMs: 6000,
    videoDurationMs: 10000
  };
  const thresholds = { skipVisibleMs: 2000, shortViewRatio: 0.1, longViewRatio: 0.5, completeRatio: 0.95 };
  const actions = ['LIKE', 'UNLIKE', 'CREATOR_FOLLOW', 'COMMENT', 'PROFILE_OPEN'];
  const now = Date.parse('2026-01-02T00:00:00Z');
  assert.deepEqual(exportTrainingLabels(impression, actions, thresholds, now), {
    labels: {
      skip: true, short_view: false, long_view: true, complete_view: false,
      is_click: 0, is_like: 0, is_follow: 1, is_comment: 1, is_forward: 0, is_hate: 0, is_profile_enter: 1
    },
    labelsAvailable: {
      is_click: false, is_like: true, is_follow: true, is_comment: true, is_forward: false, is_hate: false,
      long_view: true, is_profile_enter: true, complete_view: true, short_view: true
    },
    watchLogSeconds: Math.log1p(6),
    watchLabelAvailable: true
  });
});
