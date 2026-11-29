const assert = require('node:assert/strict');
const { test } = require('node:test');
const { requireMutationOrigin } = require('../backend/src/middleware/requestOrigin');

test('cookie mutations require the configured origin while reads and server requests still work', () => {
  const origin = 'http://localhost:3000';
  const validate = requireMutationOrigin(origin);
  function check(method, headers) {
    let result;
    validate({ method, get: (name) => headers[name] }, null, (error) => { result = error?.code || 'allowed'; });
    return result;
  }
  assert.equal(check('POST', { origin, cookie: 'fixture' }), 'allowed');
  assert.equal(check('POST', { cookie: 'fixture' }), 'ORIGIN_FORBIDDEN');
  assert.equal(check('DELETE', { origin: 'https://outside.example.test', cookie: 'fixture' }), 'ORIGIN_FORBIDDEN');
  assert.equal(check('POST', {}), 'allowed');
  assert.equal(check('GET', { cookie: 'fixture' }), 'allowed');
});
