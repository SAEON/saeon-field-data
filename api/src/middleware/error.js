const { log } = require('./logger');

module.exports = function errorHandler(err, req, res, next) {
  const status = err.status || 500;
  if (status >= 500) {
    log.error(`${req.method} ${req.path} - unhandled error`, {
      request_id: req.id,
      user_id: req.user?.id,
      status,
      err,
    });
  }
  res.status(status).json({ error: err.message || 'Internal server error' });
};
