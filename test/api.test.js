import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import request from 'supertest';

import { requireFirebaseAuth, requireSocietyAccess } from '../src/firebase-auth.js';
import { errorHandler } from '../src/errors.js';
import { resolveIdempotentReplay, stableHash } from '../src/idempotency.js';
import {
  Loan,
  LoanInstallment,
  LoanPaymentLedger,
  NumberReservation,
  SavingsTransaction,
} from '../src/models.js';
import {
  assertDeviceNumber,
  branchCodeFromClaims,
  consumeNumberReservation,
  createMongoRateLimit,
  formatBusinessNumber,
  hashStableDeviceIdentity,
  isVersionAtLeast,
  requireMinimumAppVersion,
  requireRegisteredDevice,
} from '../src/device-security.js';
import { assertBatchSize, MAX_LOAN_PAYMENT_BATCH } from '../src/loan-routes.js';

const claims = {
  uid: 'firebase-user-1',
  societyCode: 'PAH',
  role: 'collection_officer',
  branchUuids: ['a4d16ea6-4ad0-4b1f-b28b-91a05587d2e0'],
};

function authTestApp(verifyIdToken) {
  const app = express();
  app.get(
    '/protected',
    requireFirebaseAuth({ verifyIdToken }),
    requireSocietyAccess(['collection_officer']),
    (request, response) => response.json({
      uid: request.auth.uid,
      scope: request.scope,
    }),
  );
  app.use(errorHandler);
  return app;
}

test('requires a valid Firebase token and returns verified society/branch scope', async () => {
  const app = authTestApp(async (token, checkRevoked) => {
    assert.equal(token, 'valid-token');
    assert.equal(checkRevoked, true);
    return claims;
  });

  const missing = await request(app).get('/protected');
  assert.equal(missing.status, 401);

  const accepted = await request(app)
    .get('/protected')
    .set('Authorization', 'Bearer valid-token');
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.uid, claims.uid);
  assert.equal(accepted.body.scope.societyCode, 'PAH');
  assert.deepEqual(accepted.body.scope.branchUuids, claims.branchUuids);
});

test('rejects users with no server-issued society/role/branch claims', async () => {
  const app = authTestApp(async () => ({ uid: claims.uid }));
  const response = await request(app)
    .get('/protected')
    .set('Authorization', 'Bearer valid-token');
  assert.equal(response.status, 403);
  assert.equal(response.body.error.code, 'ACCESS_CLAIMS_REQUIRED');
});

test('accepts a retry with the same idempotency key payload and rejects reuse for another payload', () => {
  const body = { accountUuid: 'account-1', amountPaise: 2500 };
  const requestHash = stableHash(body);
  const existing = { requestHash, createdByUid: claims.uid, uuid: 'transaction-1' };

  assert.equal(
    resolveIdempotentReplay(existing, { requestHash, actorUid: claims.uid }),
    existing,
  );
  assert.throws(
    () => resolveIdempotentReplay(existing, {
      requestHash: stableHash({ ...body, amountPaise: 2501 }),
      actorUid: claims.uid,
    }),
    { status: 409, code: 'IDEMPOTENCY_KEY_REUSED' },
  );
});

test('stores savings money as integer paise and serializes the phone UUID', () => {
  const transaction = new SavingsTransaction({
    _id: '8d2b63d7-727e-4abe-9e28-4c5ec8e417e6',
    societyCode: 'PAH',
    branchUuid: 'a4d16ea6-4ad0-4b1f-b28b-91a05587d2e0',
    operationId: 'bcc117b3-f4c1-43ab-88ac-2aa82182c934',
    requestHash: 'a'.repeat(64),
    accountUuid: '78e712c0-2206-4d12-8d86-4b56f6069acf',
    memberUuid: '5fc504d3-1535-435b-a41e-803644c96e64',
    transactionNumber: 'COL01-TX-00001',
    transactionDate: new Date('2026-12-08T08:00:00.000Z'),
    transactionTime: '14:00:00',
    amountPaise: 12550n,
    transactionType: 'deposit',
    transactionStatus: 'posted',
    createdByUid: claims.uid,
    actorRole: 'collection_officer',
    deviceId: 'device-01',
    clientOccurredAt: new Date('2026-12-08T08:00:00.000Z'),
  });

  assert.equal(transaction.validateSync(), undefined);
  const json = transaction.toJSON();
  assert.equal(json.uuid, transaction._id);
  assert.equal(json._id, undefined);
  assert.equal(json.amountPaise, 12550);
  assert.equal(Number.isSafeInteger(json.amountPaise), true);
});

test('loan collections use paise fields, immutable ledger data, and society-scoped unique indexes', () => {
  const ledger = new LoanPaymentLedger({
    _id: '8d2b63d7-727e-4abe-9e28-4c5ec8e417e6',
    societyCode: 'PAH',
    branchUuid: claims.branchUuids[0],
    loanUuid: '78e712c0-2206-4d12-8d86-4b56f6069acf',
    installmentUuid: '5fc504d3-1535-435b-a41e-803644c96e64',
    operationId: 'bcc117b3-f4c1-43ab-88ac-2aa82182c934',
    requestHash: 'a'.repeat(64),
    receiptNumber: 'BR1-D027-000125',
    entryType: 'payment',
    amountPaise: 12550n,
    clientOccurredAt: new Date('2026-12-08T08:00:00.000Z'),
    createdByUid: claims.uid,
    actorRole: 'collection_officer',
    deviceCode: 'D027',
  });

  assert.equal(ledger.validateSync(), undefined);
  assert.equal(Loan.schema.path('principalPaise').instance, 'BigInt');
  assert.equal(LoanInstallment.schema.path('dueAmountPaise').instance, 'BigInt');
  assert.equal(LoanPaymentLedger.schema.path('amountPaise').instance, 'BigInt');
  assert.equal(NumberReservation.schema.path('number').options.immutable, true);
  assert.ok(LoanPaymentLedger.schema.indexes().some(([index, options]) =>
    index.societyCode === 1 && index.receiptNumber === 1 && options.unique === true));
});

test('compares app versions and rejects writes from obsolete app versions', async () => {
  assert.equal(isVersionAtLeast('1.2.0+9', '1.1.9'), true);
  assert.equal(isVersionAtLeast('1.2.0', '1.2.0'), true);
  assert.equal(isVersionAtLeast('1.1.9', '1.2.0'), false);

  const app = express();
  app.post('/write', requireMinimumAppVersion('1.2.0'), (_request, response) => {
    response.sendStatus(204);
  });
  app.use(errorHandler);

  const obsolete = await request(app).post('/write').set('X-App-Version', '1.1.9');
  assert.equal(obsolete.status, 426);
  assert.equal(obsolete.body.error.code, 'APP_UPDATE_REQUIRED');
  const current = await request(app).post('/write').set('X-App-Version', '1.2.0+9');
  assert.equal(current.status, 204);
});

test('hashes stable device identity and uses server-claimed branch codes for numbers', () => {
  const stableDeviceId = 'platform-stable-id-123456789';
  const hash = hashStableDeviceIdentity('x'.repeat(32), stableDeviceId);
  assert.match(hash, /^[a-f0-9]{64}$/);
  assert.notEqual(hash, stableDeviceId);
  assert.equal(hashStableDeviceIdentity('x'.repeat(32), stableDeviceId), hash);
  assert.equal(
    branchCodeFromClaims({ branchCodes: { [claims.branchUuids[0]]: 'br1' } }, claims.branchUuids[0]),
    'BR1',
  );
  const device = { branchCode: 'BR1', deviceCode: 'D027' };
  assert.equal(formatBusinessNumber('BR1', 'D027', 125), 'BR1-D027-000125');
  assert.equal(assertDeviceNumber('BR1-D027-000125', device, 'loanNumber'), 'BR1-D027-000125');
  assert.throws(() => assertDeviceNumber('BR2-D027-000125', device, 'loanNumber'), {
    code: 'INVALID_BUSINESS_NUMBER',
  });
});

test('rejects writes from a revoked registered device', async () => {
  const app = express();
  app.post(
    '/write',
    (request, _response, next) => {
      request.auth = claims;
      next();
    },
    (request, _response, next) => {
      request.scope = { societyCode: 'PAH', branchUuids: claims.branchUuids };
      next();
    },
    requireRegisteredDevice({
      findOne: async () => ({
        status: 'revoked',
        branchUuid: claims.branchUuids[0],
      }),
    }),
    (_request, response) => response.sendStatus(204),
  );
  app.use(errorHandler);
  const response = await request(app)
    .post('/write')
    .set('X-Device-Code', 'D027');
  assert.equal(response.status, 403);
  assert.equal(response.body.error.code, 'DEVICE_REVOKED_OR_UNKNOWN');
});

test('limits loan payment batches to the configured maximum', () => {
  assert.doesNotThrow(() => assertBatchSize(Array.from({ length: MAX_LOAN_PAYMENT_BATCH })));
  assert.throws(
    () => assertBatchSize(Array.from({ length: MAX_LOAN_PAYMENT_BATCH + 1 })),
    { status: 413, code: 'BATCH_TOO_LARGE' },
  );
});

test('consumes each reserved business number exactly once', async () => {
  const requestContext = {
    scope: { societyCode: 'PAH' },
    device: { branchUuid: claims.branchUuids[0], deviceCode: 'D027' },
  };
  const reservation = { status: 'reserved' };
  const NumberReservation = {
    findOneAndUpdate: async (filter, update) => {
      assert.equal(filter.societyCode, 'PAH');
      assert.equal(filter.branchUuid, claims.branchUuids[0]);
      if (reservation.status !== 'reserved') return null;
      assert.equal(filter.entityType, 'receipt');
      reservation.status = update.$set.status;
      return reservation;
    },
    findOne: async () => reservation,
  };
  await consumeNumberReservation(
    NumberReservation,
    requestContext,
    'BR1-D027-000125',
    'receipt',
    '8d2b63d7-727e-4abe-9e28-4c5ec8e417e6',
  );
  assert.equal(reservation.status, 'consumed');
  await assert.rejects(
    consumeNumberReservation(
      NumberReservation,
      requestContext,
      'BR1-D027-000125',
      'receipt',
      '8d2b63d7-727e-4abe-9e28-4c5ec8e417e6',
    ),
    { code: 'NUMBER_ALREADY_USED' },
  );
});

test('enforces a shared-window request limit via the Mongo bucket model', async () => {
  let count = 0;
  const RateLimitBucket = {
    findOneAndUpdate: async () => ({ count: ++count }),
  };
  const app = express();
  app.use((request, _response, next) => {
    request.auth = claims;
    next();
  });
  app.use(createMongoRateLimit(RateLimitBucket, { limit: 1, windowMs: 60_000 }));
  app.get('/', (_request, response) => response.sendStatus(204));

  const accepted = await request(app).get('/');
  assert.equal(accepted.status, 204);
  const limited = await request(app).get('/');
  assert.equal(limited.status, 429);
  assert.equal(limited.body.error.code, 'RATE_LIMITED');
});

