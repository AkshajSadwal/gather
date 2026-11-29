const { HttpError } = require('../utils/http');
const prisma = require('../config/prisma');

function isAdminId(id) {
  const configured = String(process.env.ADMIN_USER_IDS || '').split(',').map((value) => value.trim()).filter(Boolean);
  return Boolean(typeof id === 'string' && configured.includes(id));
}

function createRequireAdmin(findUserById = (id) => prisma.user.findUnique({ where: { id }, select: { username: true } })) {
  return async function requireAdmin(req, _res, next) {
    if (!isAdminId(req.user?.id)) return next(new HttpError(403, 'FORBIDDEN', 'Administrator access is required.'));
    try {
      const account = await findUserById(req.user.id);
      if (!account) return next(new HttpError(403, 'FORBIDDEN', 'Administrator access is required.'));
      req.user.username = account.username;
      next();
    } catch (error) {
      next(error);
    }
  };
}

const requireAdmin = createRequireAdmin();
module.exports = { isAdminId, requireAdmin, createRequireAdmin };
