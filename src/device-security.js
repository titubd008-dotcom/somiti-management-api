import { createHash, createHmac } from 'node:crypto';

import { ApiError } from './errors.js';

const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:\+[0-9A-Za-z.-]+)?$/;
const BRANCH_CODE_PATTERN = /^[A-Z0-9]{1,8}$/;

export function parseAppVersion(value) {
  if (typeof value !== 'string') return null;
  const match = VERSION_PATTERN.exec(value.trim());
  if (!match) return null;
  const parts = match.slice(1).map(Number);
  return parts.every(Number.isSafeInteger) ? parts : null;
}

export function isVersionAtLeast(candidate, minimum) {
  const candidateParts = parseAppVersion(candidate);
  const minimumParts = parseAppVersion(minimum);
  if (!candidateParts || !minimumParts) return false;
  for (let index = 0; index < 3; index += 1) {
    if (candidateParts[index] !== minimumParts[index]) {
      return candidateParts[index] > minimumParts[index];
    }
  }
  return true;
}

export function requireMinimumAppVersion(minimumVersion) {
  if (!parseAppVersion(minimumVersion)) {
    throw new Error('MIN_APP_VERSION must use numeric major.minor.patch format.');
  }
  return function minimumAppVersionMiddleware(request, _response, next) {
    const appVersion = request.get('x-app-version');
    if (!appVersion) {
      return next(new ApiError(428, 'APP_VERSION_REQUIRED', 'X-App-Version is required for writes.'));
    }
    if (!parseAppVersion(appVersion)) {
      return next(new ApiError(400, 'INVALID_APP_VERSION', 'X-App-Version must use major.minor.patch format.'));
    }
    if (!isVersionAtLeast(appVersion, minimumVersion)) {
      return next(new ApiError(426, 'APP_UPDATE_REQUIRED', `This API requires app version ${minimumVersion} or newer.`));
    }
    request.appVersion = appVersion;
    return next();
  };
}

export function requireRegisteredDevice(Device) {
  return async function registeredDeviceMiddleware(request, _response, next) {
    try {
      const deviceCode = request.get('x-device-code')?.trim();
      if (!deviceCode || !/^D[0-9]{3,}$/.test(deviceCode)) {
        return next(new ApiError(403, 'DEVICE_REQUIRED', 'A registered X-Device-Code is required for writes.'));
      }

      const device = await Device.findOne({
        societyCode: request.scope.societyCode,
        firebaseUid: request.auth.uid,
        deviceCode,
      });
      if (!device || device.status !== 'active') {
        return next(new ApiError(403, 'DEVICE_REVOKED_OR_UNKNOWN', 'This device is not active for this account.'));
      }
      if (!request.scope.branchUuids.includes(device.branchUuid)) {
        return next(new ApiError(403, 'DEVICE_BRANCH_FORBIDDEN', 'This device is outside your current branch scope.'));
      }
      request.device = device;
      return next();
    } catch (error) {
      return next(error);
    }
  };
}

export function hashStableDeviceIdentity(secret, stableIdentity) {
  if (typeof secret !== 'string' || Buffer.byteLength(secret, 'utf8') < 32) {
    throw new Error('DEVICE_ID_HMAC_SECRET must contain at least 32 UTF-8 bytes.');
  }
  if (typeof stableIdentity !== 'string' ||
      stableIdentity.trim().length < 16 ||
      stableIdentity.trim().length > 256) {
    throw new ApiError(400, 'INVALID_DEVICE_IDENTITY', 'stableDeviceId must contain 16 to 256 characters.');
  }
  return createHmac('sha256', secret).update(stableIdentity.trim()).digest('hex');
}

export function branchCodeFromClaims(claims, branchUuid) {
  const value = claims?.branchCodes?.[branchUuid];
  if (typeof value !== 'string') {
    throw new ApiError(403, 'BRANCH_CODE_REQUIRED', 'This branch has no server-issued branch code.');
  }
  const code = value.trim().toUpperCase();
  if (!BRANCH_CODE_PATTERN.test(code)) {
    throw new ApiError(403, 'INVALID_BRANCH_CODE', 'The server-issued branch code is invalid.');
  }
  return code;
}

export function formatBusinessNumber(branchCode, deviceCode, sequence) {
  if (!BRANCH_CODE_PATTERN.test(branchCode) ||
      !/^D[0-9]{3,}$/.test(deviceCode) ||
      !Number.isSafeInteger(sequence) || sequence < 1) {
    throw new Error('Cannot format a business number from invalid sequence data.');
  }
  return `${branchCode}-${deviceCode}-${String(sequence).padStart(6, '0')}`;
}

export function assertDeviceNumber(value, device, field) {
  const number = typeof value === 'string' ? value.trim() : '';
  const expectedPrefix = `${device.branchCode}-${device.deviceCode}-`;
  const sequence = number.startsWith(expectedPrefix)
    ? number.slice(expectedPrefix.length)
    : '';
  if (!/^\d{6,}$/.test(sequence) || !/[1-9]/.test(sequence)) {
    throw new ApiError(
      400,
      'INVALID_BUSINESS_NUMBER',
      `${field} must use ${expectedPrefix}<six-digit sequence> format.`,
    );
  }
  return number;
}

export async function consumeNumberReservation(
  NumberReservation,
  request,
  number,
  entityType,
  consumedByUuid,
  session,
) {
  const filter = {
    societyCode: request.scope.societyCode,
    branchUuid: request.device.branchUuid,
    number,
    entityType,
    status: 'reserved',
  };
  const reservation = await NumberReservation.findOneAndUpdate(
    filter,
    { $set: { status: 'consumed', consumedByUuid, consumedAt: new Date() } },
    { new: true, session, runValidators: true },
  );
  if (!reservation) {
    let existingQuery = NumberReservation.findOne({
      societyCode: request.scope.societyCode,
      number,
    });
    if (session) existingQuery = existingQuery.session(session);
    const existing = await existingQuery;
    if (existing?.status === 'consumed') {
      throw new ApiError(409, 'NUMBER_ALREADY_USED', 'This number has already been used.');
    }
    throw new ApiError(409, 'NUMBER_NOT_RESERVED', 'The number was not reserved for this device and record type.');
  }
  return reservation;
}

export function createMongoRateLimit(RateLimitBucket, {
  limit = 120,
  windowMs = 60_000,
} = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 ||
      !Number.isSafeInteger(windowMs) || windowMs < 1000) {
    throw new Error('Rate-limit configuration is invalid.');
  }
  return async function mongoRateLimitMiddleware(request, response, next) {
    try {
      const uid = request.auth?.uid;
      if (typeof uid !== 'string' || uid.length === 0) {
        return next(new ApiError(401, 'INVALID_TOKEN', 'The Firebase token has no user identity.'));
      }
      const windowStart = Math.floor(Date.now() / windowMs) * windowMs;
      const bucketId = createHash('sha256')
        .update(`${request.scope?.societyCode ?? request.auth.societyCode ?? ''}:${uid}:${windowStart}`)
        .digest('hex');
      const update = {
        $inc: { count: 1 },
        $setOnInsert: { expiresAt: new Date(windowStart + (windowMs * 2)) },
      };
      let bucket;
      try {
        bucket = await RateLimitBucket.findOneAndUpdate(
          { _id: bucketId },
          update,
          { upsert: true, new: true, setDefaultsOnInsert: true },
        );
      } catch (error) {
        if (error?.code !== 11000) throw error;
        for (let attempt = 0; attempt < 3 && !bucket; attempt += 1) {
          bucket = await RateLimitBucket.findOneAndUpdate(
            { _id: bucketId },
            { $inc: { count: 1 } },
            { new: true },
          );
          if (!bucket && attempt < 2) {
            await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
          }
        }
        if (!bucket) throw error;
      }

      response.set('RateLimit-Limit', String(limit));
      response.set('RateLimit-Remaining', String(Math.max(0, limit - bucket.count)));
      if (bucket.count > limit) {
        response.set('Retry-After', String(Math.max(
          1,
          Math.ceil((windowStart + windowMs - Date.now()) / 1000),
        )));
        return response.status(429).json({
          error: { code: 'RATE_LIMITED', message: 'Too many requests; retry after the current time window.' },
        });
      }
      return next();
    } catch (error) {
      return next(error);
    }
  };
}
