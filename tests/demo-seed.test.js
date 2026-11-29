const assert = require('node:assert/strict');
const { test } = require('node:test');
const { demoDatasource } = require('../prisma/seed');

test('demo seed requires opt-in and an explicitly disposable loopback target', () => {
  const DATABASE_URL = 'postgresql://demo:fixture@localhost:55432/gather_demo_test?schema=public';
  assert.equal(demoDatasource({ GATHER_SEED_DEMO: 'true', DATABASE_URL }), DATABASE_URL);
  assert.throws(() => demoDatasource({ DATABASE_URL }), /requires GATHER_SEED_DEMO/);
  for (const target of [
    DATABASE_URL.replace('localhost', 'database.example.test'),
    DATABASE_URL.replace('gather_demo_test', 'gather_prod'),
    DATABASE_URL + '&host=database.example.test',
    DATABASE_URL.replace('schema=public', 'schema=private')
  ]) assert.throws(() => demoDatasource({ GATHER_SEED_DEMO: 'true', DATABASE_URL: target }), /requires a loopback/);
  assert.throws(() => demoDatasource({ GATHER_SEED_DEMO: 'true', DATABASE_URL, NODE_ENV: 'production' }), /outside production/);
});
