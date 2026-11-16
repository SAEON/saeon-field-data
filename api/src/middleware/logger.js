// Structured JSON logging (pino). One line per event on stdout, optionally mirrored to LOG_FILE.
//   LOG_LEVEL  trace | debug | info (default) | warn | error
//   LOG_FILE   absolute path; when set, logs are also appended there
// log.info(msg, ctx) / log.warn / log.error keep the call shape used across the API.

const crypto   = require('crypto');
const pino     = require('pino');
const pinoHttp = require('pino-http');

const level = process.env.LOG_LEVEL || 'info';

const streams = [{ stream: process.stdout }];
if (process.env.LOG_FILE) {
  streams.push({ stream: pino.destination({ dest: process.env.LOG_FILE, mkdir: true, sync: false }) });
}

const logger = pino(
  {
    level,
    base: { service: 'fds-api' },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: ['req.headers.cookie', 'req.headers.authorization', 'password', '*.password', '*.csrf_token'],
    serializers: { err: pino.stdSerializers.err },
  },
  pino.multistream(streams)
);

function write(lvl, msg, ctx) {
  if (ctx && typeof ctx === 'object') logger[lvl](ctx, msg);
  else logger[lvl](msg);
}

const log = {
  debug(msg, ctx) { write('debug', msg, ctx); },
  info(msg, ctx)  { write('info',  msg, ctx); },
  warn(msg, ctx)  { write('warn',  msg, ctx); },
  error(msg, ctx) { write('error', msg, ctx); },
};

const IGNORED = new Set(['/health', '/api/health']);

const httpLogger = pinoHttp({
  logger,
  genReqId(req, res) {
    const id = req.headers['x-request-id'] || crypto.randomUUID();
    res.setHeader('X-Request-Id', id);
    return id;
  },
  autoLogging: { ignore: (req) => IGNORED.has(req.url.split('?')[0]) },
  customLogLevel(req, res, err) {
    if (err || res.statusCode >= 500) return 'error';
    if (res.statusCode >= 400) return 'warn';
    return 'info';
  },
  customSuccessMessage: (req, res) => `${req.method} ${(req.originalUrl || req.url).split('?')[0]} ${res.statusCode}`,
  customErrorMessage:   (req, res) => `${req.method} ${(req.originalUrl || req.url).split('?')[0]} ${res.statusCode}`,
  customProps: (req) => ({ user_id: req.user?.id, role: req.user?.roles?.[0] }),
  serializers: {
    req: (req) => ({ id: req.id, method: req.method, url: (req.originalUrl || req.url).split('?')[0], ip: req.remoteAddress }),
    res: (res) => ({ status: res.statusCode }),
  },
});

module.exports = { log, requestLogger: httpLogger, logger };
