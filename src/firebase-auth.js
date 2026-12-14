import { ApiError } from './errors.js';

const SOCIETY_CODE_PATTERN = /^[A-Z0-9][A-Z0-9_-]{0,31}$/;

export function requireFirebaseAuth(firebaseAuth) {
  return async function firebaseAuthMiddleware(request, response, next) {
    const authorization = request.get('authorization') ?? '';
    const match = authorization.match(/^Bearer\s+(.+)$/i);

    if (!match) {
      return response.status(401).json({
        error: { code: 'AUTH_REQUIRED', message: 'A Firebase ID token is required.' },
      });
    }

    try {
      request.auth = await firebaseAuth.verifyIdToken(match[1], true);
      return next();
    } catch {
      return response.status(401).json({
        error: { code: 'INVALID_TOKEN', message: 'The Firebase ID token is invalid or expired.' },
      });
    }
  };
}

export function requireSocietyAccess(allowedRoles) {
  return function societyAccessMiddleware(request, _response, next) {
    const claims = request.auth;
    const societyCode = typeof claims?.societyCode === 'string'
      ? claims.societyCode.trim().toUpperCase()
      : '';
    const role = typeof claims?.role === 'string'
      ? claims.role.trim().toLowerCase()
      : '';
    const branchUuids = Array.isArray(claims?.branchUuids)
      ? [...new Set(claims.branchUuids.filter(isUuid))]
      : [];

    if (!societyCode || !SOCIETY_CODE_PATTERN.test(societyCode) ||
        !role || !Array.isArray(claims?.branchUuids)) {
      return next(new ApiError(
        403,
        'ACCESS_CLAIMS_REQUIRED',
        'This Firebase account is not provisioned with a society, role, and branch scope.',
      ));
    }

    if (!allowedRoles.includes(role)) {
      return next(new ApiError(403, 'ROLE_FORBIDDEN', 'Your role cannot perform this action.'));
    }

    request.scope = { societyCode, role, branchUuids };
    return next();
  };
}

export function isUuid(value) {
  return typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

