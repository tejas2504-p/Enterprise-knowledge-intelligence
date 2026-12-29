/**
 * Configurable in-memory HTTP rate limiter protecting auth & AI endpoints
 * without external Redis coupling in local/single-instance deployments.
 */
export const createRateLimiter = ({
  windowMs = 60_000,
  max = 120,
  message = 'Too many requests, please try again later.',
  forceInTest = false,
} = {}) => {
  const buckets = new Map();

  return (req, res, next) => {
    if (!forceInTest && process.env.NODE_ENV === 'test') {
      return next();
    }

    const now = Date.now();
    const key =
      (req.user?._id ? `user:${req.user._id.toString()}` : null) ||
      req.ip ||
      req.headers?.['x-forwarded-for'] ||
      'unknown';

    let entry = buckets.get(key);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(key, entry);
    }

    entry.count += 1;
    const remaining = Math.max(0, max - entry.count);
    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(entry.resetAt / 1000)));

    // Periodic bounded cleanup preventing unbounded map memory growth
    if (buckets.size > 10_000) {
      for (const [k, v] of buckets.entries()) {
        if (now >= v.resetAt) buckets.delete(k);
      }
    }

    if (entry.count > max) {
      const retrySec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retrySec));
      return res.status(429).json({
        status: 'fail',
        message,
      });
    }

    return next();
  };
};
