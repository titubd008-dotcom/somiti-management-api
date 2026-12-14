import express from 'express';
import { randomUUID } from 'node:crypto';

import { ApiError } from './errors.js';
import { isUuid, requireSocietyAccess } from './firebase-auth.js';
import { resolveIdempotentReplay, stableHash } from './idempotency.js';
import { consumeNumberReservation } from './device-security.js';

const ADMIN_ROLES = ['system_admin', 'super_admin', 'admin'];
const LOAN_READ_ROLES = [...ADMIN_ROLES, 'manager', 'collection_officer', 'accountant'];
const LOAN_CREATE_ROLES = [...ADMIN_ROLES, 'manager'];
const PAYMENT_ROLES = [...ADMIN_ROLES, 'manager', 'collection_officer'];
const REVERSAL_ROLES = [...ADMIN_ROLES, 'manager'];
export const MAX_LOAN_PAYMENT_BATCH = 50;
const MAX_INSTALLMENTS = 600;

function assertUuid(value, field) {
  if (!isUuid(value)) throw new ApiError(400, 'INVALID_UUID', `${field} must be a valid UUID.`);
}

function assertBranch(scope, branchUuid) {
  if (!isUuid(branchUuid) || !scope.branchUuids.includes(branchUuid)) {
    throw new ApiError(403, 'BRANCH_FORBIDDEN', 'The requested branch is outside your access scope.');
  }
}

function requireText(value, field, maxLength = 200) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.trim().length > maxLength) {
    throw new ApiError(400, 'INVALID_DATA', `${field} is required and must be at most ${maxLength} characters.`);
  }
  return value.trim();
}

function requireDate(value, field) {
  const date = new Date(value);
  if (value === undefined || value === null || Number.isNaN(date.getTime())) {
    throw new ApiError(400, 'INVALID_DATE', `${field} must be a valid date.`);
  }
  return date;
}

function requirePaise(value, field = 'amountPaise') {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ApiError(400, 'INVALID_AMOUNT', `${field} must be a positive safe integer in paisa.`);
  }
  return BigInt(value);
}

function requireIdempotencyKey(request) {
  const operationId = request.get('idempotency-key');
  if (!isUuid(operationId)) {
    throw new ApiError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'A UUID Idempotency-Key header is required.');
  }
  return operationId;
}

export function assertBatchSize(payments) {
  if (!Array.isArray(payments) || payments.length === 0) {
    throw new ApiError(400, 'INVALID_BATCH', 'payments must be a non-empty array.');
  }
  if (payments.length > MAX_LOAN_PAYMENT_BATCH) {
    throw new ApiError(
      413,
      'BATCH_TOO_LARGE',
      `A loan-payment batch may contain at most ${MAX_LOAN_PAYMENT_BATCH} entries.`,
    );
  }
}

function normalizePayment(entry, {
  scope,
  actorUid,
  actorRole,
  device,
  operationId = entry.operationId,
}) {
  assertUuid(entry.uuid, 'uuid');
  assertUuid(operationId, 'operationId');
  assertUuid(entry.loanUuid, 'loanUuid');
  assertUuid(entry.installmentUuid, 'installmentUuid');
  assertBranch(scope, device.branchUuid);
  const amountPaise = requirePaise(entry.amountPaise);
  const receiptNumber = requireText(entry.receiptNumber, 'receiptNumber', 80);
  const clientOccurredAt = requireDate(entry.clientOccurredAt, 'clientOccurredAt');
  const requestHash = stableHash({
    uuid: entry.uuid,
    operationId,
    societyCode: scope.societyCode,
    branchUuid: device.branchUuid,
    loanUuid: entry.loanUuid,
    installmentUuid: entry.installmentUuid,
    receiptNumber,
    amountPaise: amountPaise.toString(),
    clientOccurredAt: clientOccurredAt.toISOString(),
    actorUid,
  });
  return {
    uuid: entry.uuid,
    operationId,
    loanUuid: entry.loanUuid,
    installmentUuid: entry.installmentUuid,
    receiptNumber,
    amountPaise,
    clientOccurredAt,
    requestHash,
    societyCode: scope.societyCode,
    branchUuid: device.branchUuid,
    createdByUid: actorUid,
    actorRole,
    branchCode: device.branchCode,
    deviceCode: device.deviceCode,
  };
}

function paymentScope(context, entry) {
  const { scope, models, session } = context;
  return Promise.all([
    models.Loan.findOne({
      _id: entry.loanUuid,
      societyCode: scope.societyCode,
      branchUuid: entry.branchUuid,
      deletedAt: null,
    }).session(session),
    models.LoanInstallment.findOne({
      _id: entry.installmentUuid,
      societyCode: scope.societyCode,
      branchUuid: entry.branchUuid,
      loanUuid: entry.loanUuid,
    }).session(session),
  ]);
}

function makeAudit({
  entry,
  action,
  entityType,
  entityUuid,
  details,
}) {
  return {
    _id: randomUUID(),
    societyCode: entry.societyCode,
    branchUuid: entry.branchUuid,
    operationId: entry.operationId,
    action,
    entityType,
    entityUuid,
    actorUid: entry.createdByUid,
    actorRole: entry.actorRole,
    deviceCode: entry.deviceCode,
    details,
  };
}

async function applyPaymentBatch({ entries, scope, models, mongooseInstance, actorUid, actorRole }) {
  const session = await mongooseInstance.startSession();
  let results = [];
  let replayedCount = 0;
  try {
    await session.withTransaction(async () => {
      results = [];
      replayedCount = 0;
      const context = { scope, models, session };
      const orderedEntries = [...entries].sort((a, b) =>
        `${a.loanUuid}:${a.installmentUuid}:${a.operationId}`.localeCompare(
          `${b.loanUuid}:${b.installmentUuid}:${b.operationId}`,
        ));

      for (const entry of orderedEntries) {
        const existing = await models.LoanPaymentLedger.findOne({
          societyCode: scope.societyCode,
          operationId: entry.operationId,
        }).session(session);
        const replay = resolveIdempotentReplay(existing, {
          requestHash: entry.requestHash,
          actorUid,
        });
        if (replay) {
          results.push(replay);
          replayedCount += 1;
          continue;
        }

        await consumeNumberReservation(models.NumberReservation, {
          scope: { societyCode: entry.societyCode },
          device: { branchUuid: entry.branchUuid, deviceCode: entry.deviceCode },
        }, entry.receiptNumber, 'receipt', entry.uuid, session);

        const [loan, installment] = await paymentScope(context, entry);
        if (!loan || !installment) {
          throw new ApiError(404, 'LOAN_INSTALLMENT_NOT_FOUND', 'The loan or installment is not available in this branch.');
        }
        if (loan.loanStatus !== 'active') {
          throw new ApiError(409, 'LOAN_NOT_ACTIVE', 'Payments can only be applied to an active loan.');
        }

        const installmentPaid = BigInt(installment.paidAmountPaise);
        const installmentDue = BigInt(installment.dueAmountPaise);
        const installmentAfter = installmentPaid + entry.amountPaise;
        if (installmentAfter > installmentDue) {
          throw new ApiError(409, 'INSTALLMENT_OVERPAYMENT', 'The payment exceeds the installment balance.');
        }
        const installmentUpdated = await models.LoanInstallment.findOneAndUpdate(
          {
            _id: installment._id,
            societyCode: scope.societyCode,
            paidAmountPaise: installment.paidAmountPaise,
          },
          {
            $inc: { paidAmountPaise: entry.amountPaise },
            $set: { installmentStatus: installmentAfter === installmentDue ? 'paid' : 'partial' },
          },
          { new: true, session, runValidators: true },
        );
        if (!installmentUpdated) {
          throw new ApiError(409, 'INSTALLMENT_CONFLICT', 'The installment changed; refresh and retry.');
        }

        const outstanding = BigInt(loan.outstandingPaise);
        if (entry.amountPaise > outstanding) {
          throw new ApiError(409, 'LOAN_OVERPAYMENT', 'The payment exceeds the remaining loan balance.');
        }
        const outstandingAfter = outstanding - entry.amountPaise;
        const loanUpdated = await models.Loan.findOneAndUpdate(
          {
            _id: loan._id,
            societyCode: scope.societyCode,
            outstandingPaise: loan.outstandingPaise,
            loanStatus: 'active',
          },
          {
            $inc: {
              paidPaise: entry.amountPaise,
              outstandingPaise: -entry.amountPaise,
              version: 1,
            },
            $set: {
              loanStatus: outstandingAfter === 0n ? 'paid' : 'active',
              updatedByUid: actorUid,
            },
          },
          { new: true, session, runValidators: true },
        );
        if (!loanUpdated) {
          throw new ApiError(409, 'LOAN_CONFLICT', 'The loan changed; refresh and retry.');
        }

        const [ledger] = await models.LoanPaymentLedger.create([{
          _id: entry.uuid,
          societyCode: entry.societyCode,
          branchUuid: entry.branchUuid,
          loanUuid: entry.loanUuid,
          installmentUuid: entry.installmentUuid,
          operationId: entry.operationId,
          requestHash: entry.requestHash,
          receiptNumber: entry.receiptNumber,
          entryType: 'payment',
          amountPaise: entry.amountPaise,
          clientOccurredAt: entry.clientOccurredAt,
          createdByUid: actorUid,
          actorRole,
          deviceCode: entry.deviceCode,
        }], { session });
        await models.AuditLog.create([makeAudit({
          entry,
          action: 'loan.payment.posted',
          entityType: 'loanPaymentLedger',
          entityUuid: ledger._id,
          details: {
            loanUuid: entry.loanUuid,
            installmentUuid: entry.installmentUuid,
            receiptNumber: entry.receiptNumber,
            amountPaise: entry.amountPaise.toString(),
          },
        })], { session });
        results.push(ledger);
      }
    });
  } catch (error) {
    if (error?.code === 11000) {
      const records = await Promise.all(entries.map((entry) => models.LoanPaymentLedger.findOne({
        societyCode: scope.societyCode,
        operationId: entry.operationId,
      })));
      if (records.every(Boolean)) {
        for (let index = 0; index < records.length; index += 1) {
          resolveIdempotentReplay(records[index], {
            requestHash: entries[index].requestHash,
            actorUid,
          });
        }
        return { records, replayedCount: records.length };
      }
      throw new ApiError(409, 'DUPLICATE_RECORD', 'A loan payment conflicts with an existing ledger record.');
    }
    throw error;
  } finally {
    await session.endSession();
  }
  return { records: results, replayedCount };
}

export function createLoanRouter({ models, mongooseInstance }) {
  const router = express.Router();

  router.get('/loans', requireSocietyAccess(LOAN_READ_ROLES), async (request, response) => {
    const filter = {
      societyCode: request.scope.societyCode,
      branchUuid: { $in: request.scope.branchUuids },
      deletedAt: null,
    };
    if (request.query.branchUuid !== undefined) {
      assertBranch(request.scope, request.query.branchUuid);
      filter.branchUuid = request.query.branchUuid;
    }
    const limit = Math.min(Math.max(Number.parseInt(request.query.limit ?? '50', 10) || 50, 1), 100);
    const loans = await models.Loan.find(filter).sort({ disbursedAt: -1, _id: 1 }).limit(limit);
    return response.json({ data: loans.map((loan) => loan.toJSON()) });
  });

  router.get('/loans/:uuid/installments', requireSocietyAccess(LOAN_READ_ROLES), async (request, response) => {
    assertUuid(request.params.uuid, 'loanUuid');
    const loan = await models.Loan.findOne({
      _id: request.params.uuid,
      societyCode: request.scope.societyCode,
      branchUuid: { $in: request.scope.branchUuids },
      deletedAt: null,
    });
    if (!loan) throw new ApiError(404, 'LOAN_NOT_FOUND', 'Loan not found.');
    const installments = await models.LoanInstallment.find({
      societyCode: request.scope.societyCode,
      loanUuid: loan._id,
    }).sort({ installmentNumber: 1 }).limit(MAX_INSTALLMENTS);
    return response.json({ data: installments.map((item) => item.toJSON()) });
  });

  router.get('/loans/:uuid/ledger', requireSocietyAccess(LOAN_READ_ROLES), async (request, response) => {
    assertUuid(request.params.uuid, 'loanUuid');
    const limit = Math.min(Math.max(Number.parseInt(request.query.limit ?? '50', 10) || 50, 1), 100);
    const ledger = await models.LoanPaymentLedger.find({
      societyCode: request.scope.societyCode,
      branchUuid: { $in: request.scope.branchUuids },
      loanUuid: request.params.uuid,
    }).sort({ createdAt: -1, _id: 1 }).limit(limit);
    return response.json({ data: ledger.map((entry) => entry.toJSON()) });
  });

  router.post('/loans', requireSocietyAccess(LOAN_CREATE_ROLES), async (request, response) => {
    const { scope, auth, device } = request;
    const body = request.body ?? {};
    assertUuid(body.uuid, 'uuid');
    assertUuid(body.memberUuid, 'memberUuid');
    assertBranch(scope, device.branchUuid);
    const loanNumber = requireText(body.loanNumber, 'loanNumber', 80);
    const principalPaise = requirePaise(body.principalPaise, 'principalPaise');
    const totalPayablePaise = requirePaise(body.totalPayablePaise, 'totalPayablePaise');
    if (totalPayablePaise < principalPaise) {
      throw new ApiError(400, 'INVALID_LOAN_TOTAL', 'totalPayablePaise cannot be less than principalPaise.');
    }
    const operationId = requireIdempotencyKey(request);
    const disbursedAt = requireDate(body.disbursedAt, 'disbursedAt');
    if (!Array.isArray(body.installments) || body.installments.length === 0) {
      throw new ApiError(400, 'INVALID_INSTALLMENTS', 'installments must be a non-empty array.');
    }
    if (body.installments.length > MAX_INSTALLMENTS) {
      throw new ApiError(413, 'TOO_MANY_INSTALLMENTS', `A loan may have at most ${MAX_INSTALLMENTS} installments.`);
    }

    const installmentNumbers = new Set();
    const installments = body.installments.map((entry) => {
      assertUuid(entry.uuid, 'installment.uuid');
      if (!Number.isSafeInteger(entry.installmentNumber) || entry.installmentNumber < 1 ||
          installmentNumbers.has(entry.installmentNumber)) {
        throw new ApiError(400, 'INVALID_INSTALLMENT_NUMBER', 'Installment numbers must be unique positive integers.');
      }
      installmentNumbers.add(entry.installmentNumber);
      return {
        uuid: entry.uuid,
        installmentNumber: entry.installmentNumber,
        dueDate: requireDate(entry.dueDate, 'installment.dueDate'),
        dueAmountPaise: requirePaise(entry.dueAmountPaise, 'installment.dueAmountPaise'),
      };
    }).sort((a, b) => a.installmentNumber - b.installmentNumber);
    if (installmentNumbers.size !== installments.length ||
        [...installmentNumbers].sort((a, b) => a - b).some((number, index) => number !== index + 1)) {
      throw new ApiError(400, 'INVALID_INSTALLMENT_SEQUENCE', 'Installment numbers must start at 1 and be sequential.');
    }
    const scheduledTotal = installments.reduce((sum, item) => sum + item.dueAmountPaise, 0n);
    if (scheduledTotal !== totalPayablePaise) {
      throw new ApiError(400, 'INSTALLMENT_TOTAL_MISMATCH', 'The installment total must equal totalPayablePaise.');
    }

    const requestHash = stableHash({
      uuid: body.uuid,
      societyCode: scope.societyCode,
      branchUuid: device.branchUuid,
      memberUuid: body.memberUuid,
      loanNumber,
      principalPaise: principalPaise.toString(),
      totalPayablePaise: totalPayablePaise.toString(),
      disbursedAt: disbursedAt.toISOString(),
      installments: installments.map((item) => ({
        ...item,
        dueDate: item.dueDate.toISOString(),
        dueAmountPaise: item.dueAmountPaise.toString(),
      })),
      actorUid: auth.uid,
      deviceCode: device.deviceCode,
    });
    const existing = await models.Loan.findOne({
      societyCode: scope.societyCode,
      operationId,
    });
    const replay = resolveIdempotentReplay(existing, {
      requestHash,
      actorUid: auth.uid,
    });
    if (replay) return response.status(200).json({ data: replay.toJSON(), replayed: true });

    const session = await mongooseInstance.startSession();
    let loan;
    let replayed = false;
    try {
      await session.withTransaction(async () => {
        replayed = false;
        const duplicate = await models.Loan.findOne({
          societyCode: scope.societyCode,
          operationId,
        }).session(session);
        const duplicateReplay = resolveIdempotentReplay(duplicate, {
          requestHash,
          actorUid: auth.uid,
        });
        if (duplicateReplay) {
          loan = duplicateReplay;
          replayed = true;
          return;
        }
        await consumeNumberReservation(
          models.NumberReservation,
          request,
          loanNumber,
          'loan',
          body.uuid,
          session,
        );
        const member = await models.Member.findOne({
          _id: body.memberUuid,
          societyCode: scope.societyCode,
          branchUuid: device.branchUuid,
          deletedAt: null,
        }).session(session);
        if (!member) throw new ApiError(404, 'MEMBER_NOT_FOUND', 'The member does not exist in this society and branch.');

        [loan] = await models.Loan.create([{
          _id: body.uuid,
          societyCode: scope.societyCode,
          branchUuid: device.branchUuid,
          memberUuid: body.memberUuid,
          operationId,
          requestHash,
          loanNumber,
          principalPaise,
          totalPayablePaise,
          paidPaise: 0n,
          outstandingPaise: totalPayablePaise,
          disbursedAt,
          loanStatus: 'active',
          createdByUid: auth.uid,
          updatedByUid: auth.uid,
        }], { session });
        await models.LoanInstallment.insertMany(installments.map((item) => ({
          _id: item.uuid,
          societyCode: scope.societyCode,
          branchUuid: device.branchUuid,
          loanUuid: loan._id,
          installmentNumber: item.installmentNumber,
          dueDate: item.dueDate,
          dueAmountPaise: item.dueAmountPaise,
          paidAmountPaise: 0n,
          installmentStatus: 'open',
          createdByUid: auth.uid,
        })), { session, ordered: true });
        await models.AuditLog.create([{
          _id: randomUUID(),
          societyCode: scope.societyCode,
          branchUuid: device.branchUuid,
          operationId,
          action: 'loan.created',
          entityType: 'loan',
          entityUuid: loan._id,
          actorUid: auth.uid,
          actorRole: scope.role,
          deviceCode: device.deviceCode,
          details: {
            loanNumber,
            principalPaise: principalPaise.toString(),
            totalPayablePaise: totalPayablePaise.toString(),
            installmentCount: installments.length,
          },
        }], { session });
      });
    } catch (error) {
      if (error?.code === 11000) {
        const duplicate = await models.Loan.findOne({ societyCode: scope.societyCode, operationId });
        const duplicateReplay = resolveIdempotentReplay(duplicate, {
          requestHash,
          actorUid: auth.uid,
        });
        if (duplicateReplay) {
          return response.status(200).json({ data: duplicateReplay.toJSON(), replayed: true });
        }
      }
      throw error;
    } finally {
      await session.endSession();
    }
    return response.status(replayed ? 200 : 201).json({
      data: loan.toJSON(),
      replayed,
    });
  });

  router.post('/loans/:uuid/payments', requireSocietyAccess(PAYMENT_ROLES), async (request, response) => {
    assertUuid(request.params.uuid, 'loanUuid');
    const operationId = requireIdempotencyKey(request);
    const entry = normalizePayment({
      ...request.body,
      loanUuid: request.params.uuid,
    }, {
      scope: request.scope,
      actorUid: request.auth.uid,
      actorRole: request.scope.role,
      device: request.device,
      operationId,
    });
    const result = await applyPaymentBatch({
      entries: [entry],
      scope: request.scope,
      models,
      mongooseInstance,
      actorUid: request.auth.uid,
      actorRole: request.scope.role,
    });
    return response.status(result.replayedCount === 1 ? 200 : 201).json({
      data: result.records[0].toJSON(),
      replayed: result.replayedCount === 1,
    });
  });

  router.post('/loan-payments/batch', requireSocietyAccess(PAYMENT_ROLES), async (request, response) => {
    const payments = request.body?.payments;
    assertBatchSize(payments);
    const entries = payments.map((payment) => normalizePayment(payment, {
      scope: request.scope,
      actorUid: request.auth.uid,
      actorRole: request.scope.role,
      device: request.device,
    }));
    const operationIds = new Set(entries.map((entry) => entry.operationId));
    const ledgerUuids = new Set(entries.map((entry) => entry.uuid));
    if (operationIds.size !== entries.length || ledgerUuids.size !== entries.length) {
      throw new ApiError(400, 'DUPLICATE_BATCH_ENTRY', 'A batch cannot repeat operation IDs or ledger UUIDs.');
    }
    const result = await applyPaymentBatch({
      entries,
      scope: request.scope,
      models,
      mongooseInstance,
      actorUid: request.auth.uid,
      actorRole: request.scope.role,
    });
    return response.status(result.replayedCount === entries.length ? 200 : 201).json({
      data: result.records.map((record) => record.toJSON()),
      replayed: result.replayedCount === entries.length,
      replayedCount: result.replayedCount,
    });
  });

  router.post('/loan-payments/:uuid/reverse', requireSocietyAccess(REVERSAL_ROLES), async (request, response) => {
    assertUuid(request.params.uuid, 'ledgerUuid');
    assertUuid(request.body?.uuid, 'uuid');
    const operationId = requireIdempotencyKey(request);
    const reason = requireText(request.body?.reason, 'reason', 300);
    const receiptNumber = requireText(request.body?.receiptNumber, 'receiptNumber', 80);
    const reversalUuid = request.body.uuid;
    const sourceUuid = request.params.uuid;
    const actorUid = request.auth.uid;
    const { scope, device } = request;
    const requestHash = stableHash({
      societyCode: scope.societyCode,
      sourceUuid,
      reversalUuid,
      operationId,
      reason,
      receiptNumber,
      actorUid,
    });

    const session = await mongooseInstance.startSession();
    let reversal;
    let replayed = false;
    try {
      await session.withTransaction(async () => {
        replayed = false;
        const existing = await models.LoanPaymentLedger.findOne({
          societyCode: scope.societyCode,
          operationId,
        }).session(session);
        const replay = resolveIdempotentReplay(existing, { requestHash, actorUid });
        if (replay) {
          reversal = replay;
          replayed = true;
          return;
        }
        await consumeNumberReservation(
          models.NumberReservation,
          request,
          receiptNumber,
          'receipt',
          reversalUuid,
          session,
        );
        const original = await models.LoanPaymentLedger.findOne({
          _id: sourceUuid,
          societyCode: scope.societyCode,
          branchUuid: { $in: scope.branchUuids },
          entryType: 'payment',
        }).session(session);
        if (!original) throw new ApiError(404, 'PAYMENT_NOT_FOUND', 'Original payment not found.');
        if (original.branchUuid !== device.branchUuid) {
          throw new ApiError(403, 'DEVICE_BRANCH_FORBIDDEN', 'This device cannot reverse a payment from another branch.');
        }
        if (await models.LoanPaymentLedger.exists({
          societyCode: scope.societyCode,
          reversalOfUuid: original._id,
        }).session(session)) {
          throw new ApiError(409, 'PAYMENT_ALREADY_REVERSED', 'This payment already has a reversal.');
        }
        const [loan, installment] = await Promise.all([
          models.Loan.findOne({
            _id: original.loanUuid,
            societyCode: scope.societyCode,
            branchUuid: original.branchUuid,
            deletedAt: null,
          }).session(session),
          models.LoanInstallment.findOne({
            _id: original.installmentUuid,
            societyCode: scope.societyCode,
            loanUuid: original.loanUuid,
          }).session(session),
        ]);
        if (!loan || !installment || loan.loanStatus === 'closed') {
          throw new ApiError(409, 'REVERSAL_NOT_ALLOWED', 'This loan payment cannot be reversed.');
        }
        const amount = BigInt(original.amountPaise);
        const paid = BigInt(installment.paidAmountPaise);
        if (paid < amount) {
          throw new ApiError(409, 'REVERSAL_BALANCE_CONFLICT', 'The installment balance no longer supports this reversal.');
        }
        const paidAfter = paid - amount;
        const installmentUpdated = await models.LoanInstallment.findOneAndUpdate(
          { _id: installment._id, paidAmountPaise: installment.paidAmountPaise },
          {
            $inc: { paidAmountPaise: -amount },
            $set: { installmentStatus: paidAfter === 0n ? 'open' : 'partial' },
          },
          { new: true, session, runValidators: true },
        );
        if (!installmentUpdated) {
          throw new ApiError(409, 'INSTALLMENT_CONFLICT', 'The installment changed; refresh and retry.');
        }
        const loanPaid = BigInt(loan.paidPaise);
        if (loanPaid < amount) throw new ApiError(409, 'REVERSAL_BALANCE_CONFLICT', 'The loan balance no longer supports this reversal.');
        const updatedLoan = await models.Loan.findOneAndUpdate(
          { _id: loan._id, paidPaise: loan.paidPaise, outstandingPaise: loan.outstandingPaise },
          {
            $inc: { paidPaise: -amount, outstandingPaise: amount, version: 1 },
            $set: {
              loanStatus: 'active',
              updatedByUid: actorUid,
            },
          },
          { new: true, session, runValidators: true },
        );
        if (!updatedLoan) throw new ApiError(409, 'LOAN_CONFLICT', 'The loan changed; refresh and retry.');

        const [created] = await models.LoanPaymentLedger.create([{
          _id: reversalUuid,
          societyCode: scope.societyCode,
          branchUuid: original.branchUuid,
          loanUuid: original.loanUuid,
          installmentUuid: original.installmentUuid,
          operationId,
          requestHash,
          receiptNumber,
          entryType: 'reversal',
          amountPaise: amount,
          reversalOfUuid: original._id,
          reason,
          clientOccurredAt: new Date(),
          createdByUid: actorUid,
          actorRole: scope.role,
          deviceCode: device.deviceCode,
        }], { session });
        await models.AuditLog.create([makeAudit({
          entry: {
            societyCode: scope.societyCode,
            branchUuid: original.branchUuid,
            operationId,
            createdByUid: actorUid,
            actorRole: scope.role,
            deviceCode: device.deviceCode,
          },
          action: 'loan.payment.reversed',
          entityType: 'loanPaymentLedger',
          entityUuid: created._id,
          details: {
            originalPaymentUuid: original._id,
            loanUuid: original.loanUuid,
            installmentUuid: original.installmentUuid,
            amountPaise: amount.toString(),
            receiptNumber,
            reason,
          },
        })], { session });
        reversal = created;
      });
    } catch (error) {
      if (error?.code === 11000) {
        const duplicate = await models.LoanPaymentLedger.findOne({
          societyCode: scope.societyCode,
          operationId,
        });
        const replay = resolveIdempotentReplay(duplicate, { requestHash, actorUid });
        if (replay) {
          return response.status(200).json({ data: replay.toJSON(), replayed: true });
        }
        throw new ApiError(409, 'PAYMENT_ALREADY_REVERSED', 'This payment was reversed by another request.');
      }
      throw error;
    } finally {
      await session.endSession();
    }
    return response.status(replayed ? 200 : 201).json({
      data: reversal.toJSON(),
      replayed,
    });
  });

  return router;
}
