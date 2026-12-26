import mongoose from 'mongoose';
import AuditLog from '../models/AuditLog.js';

const SENSITIVE_KEYS = /password|token|secret|api_?key|authorization/i;

const sanitizeAuditValue = (val) => {
  if (val === null || val === undefined) return val;
  if (typeof val === 'string') {
    return val
      .replace(/AIza[0-9A-Za-z_-]+/g, '[REDACTED_KEY]')
      .replace(/mongodb\+srv:\/\/[^\s]+/gi, '[REDACTED_URI]')
      .slice(0, 400);
  }
  if (Array.isArray(val)) {
    return val.slice(0, 25).map(sanitizeAuditValue);
  }
  if (typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (SENSITIVE_KEYS.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeAuditValue(v);
      }
    }
    return out;
  }
  return val;
};

const canPersistAuditLog = () =>
  typeof AuditLog?.create === 'function' &&
  (mongoose.connection.readyState === 1 || Boolean(AuditLog.create?.mock));

/**
 * Record an immutable RBAC permission change, document access, or denial audit event.
 * Never throws or interrupts business requests if auditing storage is unavailable,
 * and skips Mongoose command buffering cleanly when DB is disconnected in unit tests.
 */
export const recordAuditLog = async ({
  req = null,
  actor = null,
  action,
  resourceType,
  resourceId = null,
  organization = null,
  department = null,
  outcome = 'allowed',
  reason = null,
  details = {},
}) => {
  if (!canPersistAuditLog() || !action || !resourceType) return null;

  try {
    const effectiveActor = actor || req?.user || null;
    const entry = {
      actor: effectiveActor?._id || null,
      actorRole: effectiveActor?.role || 'unknown',
      actorEmail: effectiveActor?.email || null,
      organization: organization ?? effectiveActor?.organization ?? null,
      department: department ?? effectiveActor?.department ?? null,
      action,
      resourceType,
      resourceId: resourceId ? resourceId.toString() : null,
      outcome,
      reason: reason ? sanitizeAuditValue(String(reason)) : null,
      details: sanitizeAuditValue(details),
      ipAddress: req?.ip || req?.headers?.['x-forwarded-for'] || null,
      userAgent: typeof req?.headers?.['user-agent'] === 'string'
        ? req.headers['user-agent'].slice(0, 200)
        : null,
    };
    return await AuditLog.create(entry);
  } catch (err) {
    console.warn('Audit log write skipped:', err.message);
    return null;
  }
};
