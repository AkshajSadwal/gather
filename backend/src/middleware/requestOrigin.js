const { HttpError } = require('../utils/http');

const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);

function requireMutationOrigin(frontendUrl) {
  const expected = new URL(frontendUrl).origin;
  return (req, _res, next) => {
    if (safeMethods.has(req.method)) return next();
    const origin = req.get('origin');
    // Auth.js calls the credentials and internal endpoints without a browser cookie.
    if (origin === expected || (!origin && !req.get('cookie'))) return next();
    return next(new HttpError(403, 'ORIGIN_FORBIDDEN', 'This request origin is not allowed.'));
  };
}

module.exports = { requireMutationOrigin };
