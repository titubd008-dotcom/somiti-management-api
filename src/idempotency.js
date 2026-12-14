import { createHash } from 'node:crypto';

import { ApiError } from './errors.js';

export function stableHash(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function resolveIdempotentReplay(existing, {
  requestHash,
  actorUid,
}) {
  if (!existing) return null;

  if (existing.requestHash !== requestHash ||
      existing.createdByUid !== actorUid) {
    throw new ApiError(
      409,
      'IDEMPOTENCY_KEY_REUSED',
      'This idempotency key was already used for a different request.',
    );
  }

  return existing;
}

