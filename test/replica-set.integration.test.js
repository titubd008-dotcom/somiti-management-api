import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';
import request from 'supertest';

import { createApp } from '../src/app.js';
import { apiModels } from '../src/models.js';

const mongoUri = process.env.MONGODB_TEST_URI;
const branchUuid = 'a4d16ea6-4ad0-4b1f-b28b-91a05587d2e0';
const firebaseUid = 'phase-b-integration-user';
const societyCode = `T${process.pid}`.slice(0, 32);
const claims = {
  uid: firebaseUid,
  societyCode,
  role: 'admin',
  branchUuids: [branchUuid],
  branchCodes: { [branchUuid]: 'BR1' },
};

test('replica-set loan and device integration', { skip: !mongoUri }, async (t) => {
  const dbName = 'somiti_management_test';
  let connected = false;
  t.after(async () => {
    if (!connected) return;
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  await mongoose.connect(mongoUri, { dbName, serverSelectionTimeoutMS: 15000 });
  connected = true;
  await Promise.all(Object.values(apiModels).map((model) => model.createIndexes()));

  const app = createApp({
    firebaseAuth: { verifyIdToken: async () => claims },
    models: apiModels,
    mongooseInstance: mongoose,
    minimumAppVersion: '1.0.0',
    deviceIdentitySecret: 'phase-b-test-secret-0123456789abcdef',
    rateLimitPerMinute: 10000,
  });

  const register = (stableDeviceId) => request(app)
    .post('/v1/devices/register')
    .set('Authorization', 'Bearer integration-token')
    .set('X-App-Version', '1.0.0')
    .send({ branchUuid, stableDeviceId });

  const registered = await register('stable-hardware-identity-123456');
  assert.equal(registered.status, 201);
  const deviceCode = registered.body.data.deviceCode;
  assert.equal(deviceCode, 'D001');

  const reinstalled = await register('stable-hardware-identity-123456');
  assert.equal(reinstalled.status, 200);
  assert.equal(reinstalled.body.data.deviceCode, deviceCode);
  assert.equal(reinstalled.body.replayed, true);
  const secondDevice = await register('stable-hardware-identity-987654');
  assert.equal(secondDevice.status, 201);
  assert.equal(secondDevice.body.data.deviceCode, 'D002');

  const headers = (idempotencyKey, code = deviceCode) => ({
    Authorization: 'Bearer integration-token',
    'X-App-Version': '1.0.0',
    'X-Device-Code': code,
    'Idempotency-Key': idempotencyKey,
  });

  const nextNumber = await request(app)
    .post('/v1/numbers/next')
    .set(headers(randomUUID()))
    .send({ entityType: 'loan' });
  assert.equal(nextNumber.status, 201);
  assert.equal(nextNumber.body.data.number, 'BR1-D001-000001');
  const nextNumberRetry = await request(app)
    .post('/v1/numbers/next')
    .set(headers(randomUUID()))
    .send({ entityType: 'loan' });
  assert.equal(nextNumberRetry.body.data.number, 'BR1-D001-000002');
  const thirdNumber = await request(app)
    .post('/v1/numbers/next')
    .set(headers(randomUUID()))
    .send({ entityType: 'loan', count: 3 });
  assert.equal(thirdNumber.status, 201);
  assert.deepEqual(thirdNumber.body.data.numbers, [
    'BR1-D001-000003',
    'BR1-D001-000004',
    'BR1-D001-000005',
  ]);
  const receiptNumbers = await request(app)
    .post('/v1/numbers/next')
    .set(headers(randomUUID()))
    .send({ entityType: 'receipt', count: 2 });
  assert.deepEqual(receiptNumbers.body.data.numbers, [
    'BR1-D001-000006',
    'BR1-D001-000007',
  ]);

  const memberUuid = randomUUID();
  await apiModels.Member.create({
    _id: memberUuid,
    societyCode,
    branchUuid,
    memberNumber: `M-${memberUuid.slice(0, 8)}`,
    name: 'Integration Member',
    mobile: '01700000000',
    joiningDate: new Date('2026-01-01T00:00:00.000Z'),
    createdByUid: firebaseUid,
    updatedByUid: firebaseUid,
  });

  await t.test('changes feed paginates without dropping tied timestamps', async () => {
    const updatedAt = new Date('2100-01-01T00:00:00.000Z');
    const fixtures = Array.from({ length: 205 }, (_, index) => {
      const uuid = randomUUID();
      return {
        _id: uuid,
        societyCode,
        branchUuid,
        memberNumber: `PAGE-${String(index).padStart(3, '0')}`,
        name: `Paged Member ${index}`,
        mobile: `017${String(index).padStart(8, '0')}`,
        joiningDate: updatedAt,
        createdByUid: firebaseUid,
        updatedByUid: firebaseUid,
        createdAt: updatedAt,
        updatedAt,
      };
    });
    await apiModels.Member.collection.insertMany(fixtures);

    const observed = [];
    let since = '2099-01-01T00:00:00.000Z';
    let hasMore = true;
    let pageCount = 0;
    while (hasMore) {
      const response = await request(app)
        .get('/v1/changes')
        .set('Authorization', 'Bearer integration-token')
        .query({ since, limit: 100 });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      observed.push(...response.body.data.map((change) => change.entityUuid));
      since = response.body.cursor;
      hasMore = response.body.hasMore;
      pageCount += 1;
      assert.ok(pageCount <= 3, 'pagination should finish within three pages');
    }

    assert.equal(pageCount, 3);
    assert.equal(observed.length, 205);
    assert.equal(new Set(observed).size, 205);
    assert.deepEqual(new Set(observed), new Set(fixtures.map((row) => row._id)));
  });

  async function createLoan({ totalPaise = 10000, loanNumber = nextNumber.body.data.number } = {}) {
    const loanUuid = randomUUID();
    const installmentUuid = randomUUID();
    const response = await request(app)
      .post('/v1/loans')
      .set(headers(randomUUID()))
      .send({
        uuid: loanUuid,
        memberUuid,
        loanNumber,
        principalPaise: totalPaise,
        totalPayablePaise: totalPaise,
        disbursedAt: '2026-12-01T00:00:00.000Z',
        installments: [{
          uuid: installmentUuid,
          installmentNumber: 1,
          dueDate: '2027-01-01T00:00:00.000Z',
          dueAmountPaise: totalPaise,
        }],
      });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    return { loanUuid, installmentUuid };
  }

  await t.test('concurrent retries store one payment and one audit event', async () => {
    const { loanUuid, installmentUuid } = await createLoan();
    const paymentUuid = randomUUID();
    const operationId = randomUUID();
    const body = {
      uuid: paymentUuid,
      installmentUuid,
      amountPaise: 2500,
      receiptNumber: receiptNumbers.body.data.numbers[0],
      clientOccurredAt: '2026-12-08T09:00:00.000Z',
    };
    const sendPayment = () => request(app)
      .post(`/v1/loans/${loanUuid}/payments`)
      .set(headers(operationId))
      .send(body);
    const sendFromSecondDevice = () => request(app)
      .post(`/v1/loans/${loanUuid}/payments`)
      .set(headers(operationId, secondDevice.body.data.deviceCode))
      .send(body);
    const responses = await Promise.all([sendPayment(), sendFromSecondDevice()]);
    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 201]);

    assert.equal(await apiModels.LoanPaymentLedger.countDocuments({ societyCode, operationId }), 1);
    assert.equal(await apiModels.AuditLog.countDocuments({
      societyCode,
      operationId,
      action: 'loan.payment.posted',
    }), 1);
    const installment = await apiModels.LoanInstallment.findById(installmentUuid);
    assert.equal(installment.paidAmountPaise, 2500n);
    const loan = await apiModels.Loan.findById(loanUuid);
    assert.equal(loan.outstandingPaise, 7500n);
  });

  await t.test('a failure after ledger work rolls back all payment writes', async () => {
    const { loanUuid, installmentUuid } = await createLoan({
      totalPaise: 8000,
      loanNumber: 'BR1-D001-000003',
    });
    const paymentUuid = randomUUID();
    const operationId = randomUUID();
    await apiModels.AuditLog.create({
      _id: randomUUID(),
      societyCode,
      branchUuid,
      operationId,
      action: 'loan.payment.posted',
      entityType: 'loanPaymentLedger',
      entityUuid: randomUUID(),
      actorUid: firebaseUid,
      actorRole: 'admin',
      deviceCode,
      details: { fixture: true },
    });

    const response = await request(app)
      .post(`/v1/loans/${loanUuid}/payments`)
      .set(headers(operationId))
      .send({
        uuid: paymentUuid,
        installmentUuid,
        amountPaise: 2000,
        receiptNumber: receiptNumbers.body.data.numbers[1],
        clientOccurredAt: '2026-12-08T09:05:00.000Z',
      });
    assert.equal(response.status, 409);
    assert.equal(await apiModels.LoanPaymentLedger.countDocuments({
      societyCode,
      operationId,
    }), 0);
    const installment = await apiModels.LoanInstallment.findById(installmentUuid);
    assert.equal(installment.paidAmountPaise, 0n);
    const loan = await apiModels.Loan.findById(loanUuid);
    assert.equal(loan.outstandingPaise, 8000n);
  });

  await t.test('admin revoke makes subsequent writes from that device fail', async () => {
    const revokeResponse = await request(app)
      .post(`/v1/devices/${deviceCode}/revoke`)
      .set(headers(randomUUID()))
      .send({ reason: 'integration test' });
    assert.equal(revokeResponse.status, 200);
    assert.equal(revokeResponse.body.data.status, 'revoked');
    assert.equal(revokeResponse.body.replayed, false);

    const rejected = await request(app)
      .post('/v1/numbers/next')
      .set(headers(randomUUID()))
      .send({ entityType: 'loan' });
    assert.equal(rejected.status, 403);
    assert.equal(rejected.body.error.code, 'DEVICE_REVOKED_OR_UNKNOWN');
  });
});
