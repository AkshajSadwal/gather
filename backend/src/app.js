const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { randomUUID } = require('node:crypto');
const { requireMutationOrigin } = require('./middleware/requestOrigin');
const { frontendUrl, uploadDir, nodeEnv, storage } = require('./config/env');
const api = require('./routes');
const mediaAccess = require('./middleware/mediaAccess');
const { HttpError } = require('./utils/http');

const app = express();
app.disable('x-powered-by');
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors({ origin: frontendUrl, credentials: true, methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'] }));
app.use('/api', requireMutationOrigin(frontendUrl));
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false, limit: '1mb' }));
app.use('/uploads', mediaAccess, express.static(uploadDir, { dotfiles: 'deny', cacheControl: false }));

app.get('/health/live', (_req, res) => res.status(200).json({ status: 'ok', service: 'backend', timestamp: new Date().toISOString() }));

app.get('/health/ready', async (_req, res) => {
  let database = 'unavailable';
  let mediaStorage = storage.enabled ? 'unavailable' : 'disabled';
  try { await require('./config/prisma').$queryRaw`SELECT 1`; database = 'connected'; } catch { /* status remains unavailable */ }
  if (storage.enabled) { try { mediaStorage = (await require('./services/minio').check()) ? 'connected' : 'unavailable'; } catch { mediaStorage = 'unavailable'; } }
  const ready = database === 'connected' && (!storage.enabled || mediaStorage === 'connected');
  res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'not-ready', database, mediaStorage, timestamp: new Date().toISOString() });
});

app.get('/health', async (_req, res) => {
  let database = 'unavailable';
  let mediaStorage = storage.enabled ? 'unavailable' : 'disabled';
  try { await require('./config/prisma').$queryRaw`SELECT 1`; database = 'connected'; } catch { /* status remains unavailable */ }
  if (storage.enabled) { try { mediaStorage = (await require('./services/minio').check()) ? 'connected' : 'unavailable'; } catch { mediaStorage = 'unavailable'; } }
  const healthy = database === 'connected' && (!storage.enabled || mediaStorage === 'connected');
  res.status(healthy ? 200 : 503).json({ status: healthy ? 'ok' : 'degraded', database, mediaStorage, timestamp: new Date().toISOString() });
});
app.use('/api', api);
app.use((_req, _res, next) => next(new HttpError(404, 'NOT_FOUND', 'That endpoint does not exist.')));
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (error?.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: { code: 'FILE_TOO_LARGE', message: 'The upload is too large.' } });
  if (error?.type === 'entity.too.large') return res.status(413).json({ error: { code: 'BODY_TOO_LARGE', message: 'The request body is too large.' } });
  if (error?.type === 'entity.parse.failed') return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'The request body is invalid.' } });
  if (error instanceof HttpError) return res.status(error.status).json({ error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) } });
  if (error?.code === 'P2002') return res.status(409).json({ error: { code: 'CONFLICT', message: 'That value is already in use.' } });
  const requestId = randomUUID();
  res.set('X-Request-ID', requestId);
  const errorClass = ['Error', 'TypeError', 'PrismaClientKnownRequestError', 'PrismaClientInitializationError'].includes(error?.name) ? error.name : 'UnexpectedError';
  console.error('[request]', { requestId, method: req.method, errorClass });
  return res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Something went wrong. Please try again.' } });
});

module.exports = app;
