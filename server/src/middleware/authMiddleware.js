import jwt from 'jsonwebtoken';
import User from '../models/User.js';
import { isAdmin, normalizeRole, ROLES } from '../utils/accessControl.js';
import {
  applyTenantContextToRequestUser,
  verifyUserOrganizationAccess,
} from '../utils/organizationContext.js';

export const protect = async (req, res, next) => {
  let token;

  // Read JWT from Authorization header (Bearer token) or 'jwt' cookie.
  // Never trust client-supplied x-user-id, role, department, or organization headers.
  if (req.headers?.authorization && req.headers.authorization.startsWith('Bearer ')) {
    token = req.headers.authorization.split(' ')[1];
  } else if (req.cookies?.jwt) {
    token = req.cookies.jwt;
  }

  if (token) {
    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET || 'your_jwt_secret_key_here');

      // Always load authoritative user record (role, department, organization) from MongoDB
      req.user = await User.findById(decoded.userId).select('-password');

      if (!req.user) {
        res.status(401);
        throw new Error('Not authorized, user not found');
      }

      if (!req.user.isActive) {
        res.status(401);
        throw new Error('Not authorized, account is inactive');
      }

      // Optional multi-tenant context switch header must pass verified DB membership check.
      const requestedOrgHeader = req.headers?.['x-organization-id'];
      if (typeof requestedOrgHeader === 'string' && requestedOrgHeader.trim()) {
        const verification = await verifyUserOrganizationAccess(req.user, requestedOrgHeader.trim(), {
          req,
          requireActive: true,
          auditOnDeny: true,
          action: 'organization.header_switch',
        });

        if (!verification.allowed) {
          res.status(verification.status || 403);
          return next(new Error(verification.message || 'Not authorized for requested organization'));
        }

        applyTenantContextToRequestUser(req.user, verification.organization, verification.membership);
        req.organizationContext = {
          organization: verification.organization,
          membership: verification.membership,
          source: 'header',
        };
      }

      next();
    } catch (error) {
      console.error('Auth verification error:', error.message);
      if (!res.statusCode || res.statusCode < 400) {
        res.status(401);
      }
      next(new Error(error.message === 'Not authorized, account is inactive' ? error.message : 'Not authorized, token failed'));
    }
  } else {
    res.status(401);
    next(new Error('Not authorized, no token'));
  }
};

export const admin = (req, res, next) => {
  if (req.user && isAdmin(req.user)) {
    next();
  } else {
    res.status(403);
    next(new Error('Not authorized as an admin'));
  }
};

export const authorizeRoles = (...allowedRoles) => {
  const normalizedAllowed = new Set(allowedRoles.map((r) => normalizeRole(r)));
  return (req, res, next) => {
    if (!req.user) {
      res.status(401);
      return next(new Error('Not authorized, authentication required'));
    }
    const effective = normalizeRole(req.user.role);
    if (normalizedAllowed.has(effective) || effective === ROLES.SUPER_ADMIN) {
      return next();
    }
    res.status(403);
    return next(new Error('Not authorized for this resource or role'));
  };
};
