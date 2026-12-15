import express from 'express';

import { isUuid, requireSocietyAccess } from './firebase-auth.js';
import { ApiError } from './errors.js';
import { resolveIdempotentReplay, stableHash } from './idempotency.js';
import { createDeviceRouter } from './device-routes.js';
import { createLoanRouter } from './loan-routes.js';
import { createNumberRouter } from './number-routes.js';
import {
  consumeNumberReservation,
  createMongoRateLimit,
  requireMinimumAppVersion,
  requireRegisteredDevice,
} from './device-security.js';

const ADMIN_ROLES = ['system_admin', 'super_admin', 'admin'];
const MEMBER_READ_ROLES = [...ADMIN_ROLES, 'manager', 'collection_officer'];
const ACCOUNT_READ_ROLES = [...ADMIN_ROLES, 'manager', 'collection_officer', 'accountant'];
const TRANSACTION_READ_ROLES = [...ADMIN_ROLES, 'manager', 'collection_officer', 'accountant'];
const TRANSACTION_WRITE_ROLES = [...ADMIN_ROLES, 'manager', 'collection_officer'];
const LOAN_READ_ROLES = [...ADMIN_ROLES, 'manager', 'collection_officer', 'accountant'];
const ALL_ROLES = [
  'system_admin', 'super_admin', 'admin', 'manager', 'collection_officer', 'accountant',
];

function assertUuid(value, field) {
  if (!isUuid(value)) {
    throw new ApiError(400, 'INVALID_UUID', `${field} must be a valid UUID.`);
  }
}

function assertBranch(scope, branchUuid) {
  if (!isUuid(branchUuid) || !scope.branchUuids.includes(branchUuid)) {
    throw new ApiError(403, 'BRANCH_FORBIDDEN', 'The requested branch is outside your access scope.');
  }
}

function assertDeviceBranch(request, branchUuid) {
  assertBranch(request.scope, branchUuid);
  if (request.device.branchUuid !== branchUuid) {
    throw new ApiError(403, 'DEVICE_BRANCH_FORBIDDEN', 'This device can only write to its registered branch.');
  }
}

function assertBodySociety(scope, body) {
  if (body.societyCode !== undefined &&
      String(body.societyCode).trim().toUpperCase() !== scope.societyCode) {
    throw new ApiError(403, 'SOCIETY_FORBIDDEN', 'The requested society is outside your access scope.');
  }
}

function requireText(value, field, maxLength = 200) {
  if (typeof value !== 'string' || value.trim().length === 0 ||
      value.trim().length > maxLength) {
    throw new ApiError(400, 'INVALID_DATA', `${field} is required and must be at most ${maxLength} characters.`);
  }
  return value.trim();
}

function optionalText(value, field, maxLength = 500) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > maxLength) {
    throw new ApiError(400, 'INVALID_DATA', `${field} must be text of at most ${maxLength} characters.`);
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

function requireVersion(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ApiError(400, 'INVALID_VERSION', 'expectedVersion must be a positive integer.');
  }
  return value;
}

function requirePaise(value) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ApiError(400, 'INVALID_AMOUNT', 'amountPaise must be a positive safe integer.');
  }
  return BigInt(value);
}

function requireNonNegativePaise(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ApiError(400, 'INVALID_AMOUNT', `${field} must be a non-negative safe integer.`);
  }
  return BigInt(value);
}

function requireLegacyId(value, field = 'legacyId') {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ApiError(400, 'INVALID_LEGACY_ID', `${field} must be a positive integer.`);
  }
  return value;
}

function requireIdempotencyKey(request) {
  const key = request.get('idempotency-key');
  if (!isUuid(key)) {
    throw new ApiError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'A UUID Idempotency-Key header is required.');
  }
  return key;
}

function serialize(document) {
  return document.toJSON();
}

function parseChangeCursor(value, collections) {
  if (value === undefined) {
    return { type: 'timestamp', updatedAt: new Date(0) };
  }
  if (typeof value !== 'string') {
    throw new ApiError(400, 'INVALID_CURSOR', 'since must be an ISO-8601 timestamp or change cursor.');
  }
  if (!value.startsWith('v1.')) {
    const updatedAt = new Date(value);
    if (Number.isNaN(updatedAt.getTime())) {
      throw new ApiError(400, 'INVALID_CURSOR', 'since must be an ISO-8601 timestamp or change cursor.');
    }
    return { type: 'timestamp', updatedAt };
  }
  try {
    const decoded = JSON.parse(Buffer.from(value.slice(3), 'base64url').toString('utf8'));
    const updatedAt = new Date(decoded.updatedAt);
    const collectionIndex = collections.findIndex(([entityType]) => entityType === decoded.entityType);
    if (decoded.version !== 1 ||
        Number.isNaN(updatedAt.getTime()) ||
        collectionIndex < 0 ||
        typeof decoded.entityUuid !== 'string' ||
        decoded.entityUuid.length === 0) {
      throw new Error('Invalid cursor fields.');
    }
    return {
      type: 'change',
      updatedAt,
      entityType: decoded.entityType,
      entityUuid: decoded.entityUuid,
      collectionIndex,
    };
  } catch {
    throw new ApiError(400, 'INVALID_CURSOR', 'since is not a valid change cursor.');
  }
}

function encodeChangeCursor(change) {
  return `v1.${Buffer.from(JSON.stringify({
    version: 1,
    updatedAt: new Date(change.updatedAt).toISOString(),
    entityType: change.entityType,
    entityUuid: change.entityUuid,
  })).toString('base64url')}`;
}

function branchFilter(scope, requestedBranch) {
  if (requestedBranch !== undefined) {
    assertBranch(scope, requestedBranch);
    return requestedBranch;
  }
  return { $in: scope.branchUuids };
}

function createMemberPayload(body, scope, actorUid) {
  assertBodySociety(scope, body);
  assertUuid(body.uuid, 'uuid');
  assertBranch(scope, body.branchUuid);

  const payload = {
    _id: body.uuid,
    societyCode: scope.societyCode,
    branchUuid: body.branchUuid,
    memberNumber: requireText(body.memberNumber, 'memberNumber', 80),
    name: requireText(body.name, 'name', 160),
    mobile: requireText(body.mobile, 'mobile', 32),
    joiningDate: requireDate(body.joiningDate, 'joiningDate'),
    createdByUid: actorUid,
    updatedByUid: actorUid,
  };

  for (const field of [
    'fatherName', 'motherName', 'spouseName', 'nid', 'alternateMobile',
    'occupation', 'address', 'village', 'union', 'upazila', 'district',
  ]) {
    const value = optionalText(body[field], field);
    if (value !== undefined) payload[field] = value;
  }
  if (body.dateOfBirth !== undefined) {
    payload.dateOfBirth = body.dateOfBirth === null
      ? null
      : requireDate(body.dateOfBirth, 'dateOfBirth');
  }
  if (body.memberCategory !== undefined) {
    payload.memberCategory = optionalText(body.memberCategory, 'memberCategory', 80);
  }
  if (body.memberStatus !== undefined) {
    if (!['active', 'inactive', 'suspended', 'closed'].includes(body.memberStatus)) {
      throw new ApiError(400, 'INVALID_STATUS', 'memberStatus is invalid.');
    }
    payload.memberStatus = body.memberStatus;
  }
  return payload;
}

function createAccountPayload(body, scope, actorUid) {
  assertBodySociety(scope, body);
  assertUuid(body.uuid, 'uuid');
  assertBranch(scope, body.branchUuid);
  assertUuid(body.memberUuid, 'memberUuid');

  return {
    _id: body.uuid,
    societyCode: scope.societyCode,
    branchUuid: body.branchUuid,
    accountNumber: requireText(body.accountNumber, 'accountNumber', 80),
    memberUuid: body.memberUuid,
    accountType: requireText(body.accountType ?? 'general', 'accountType', 40),
    balancePaise: 0n,
    openedDate: requireDate(body.openedDate, 'openedDate'),
    createdByUid: actorUid,
    updatedByUid: actorUid,
  };
}

function samePayload(document, payload) {
  const mutableProjectionFields = new Set([
    'balancePaise', 'updatedByUid', 'version', 'deletedAt',
  ]);
  return Object.entries(payload).every(([key, value]) => {
    if (key.startsWith('_') || mutableProjectionFields.has(key)) return true;
    const existing = document[key];
    if (existing instanceof Date && value instanceof Date) {
      return existing.getTime() === value.getTime();
    }
    if (existing === undefined && value === null) return true;
    return existing === value;
  });
}

export function createApiRouter({
  models,
  mongooseInstance,
  minimumAppVersion,
  deviceIdentitySecret,
  rateLimitPerMinute,
}) {
  const router = express.Router();
  const {
    Member,
    SavingsAccount,
    SavingsTransaction,
    LoanScheme,
    FdrAccount,
    DailyCollection,
    CollectionHoliday,
    CentralCollectionLedger,
    MemberRiskStatus,
    CashMovement,
    DpsAccount,
    DpsTransaction,
  } = models;
  const requireVersion = requireMinimumAppVersion(minimumAppVersion);
  const requireDevice = requireRegisteredDevice(models.Device);

  router.use(createMongoRateLimit(models.RateLimitBucket, {
    limit: rateLimitPerMinute,
  }));
  router.use((request, response, next) => {
    if (!['POST', 'PATCH', 'PUT', 'DELETE'].includes(request.method)) return next();
    return requireSocietyAccess(ALL_ROLES)(request, response, (accessError) => {
      if (accessError) return next(accessError);
      return requireVersion(request, response, (versionError) => {
        if (versionError) return next(versionError);
        if (request.method === 'POST' && request.path === '/devices/register') return next();
        return requireDevice(request, response, next);
      });
    });
  });
  router.use(createDeviceRouter({
    models,
    mongooseInstance,
    deviceIdentitySecret,
  }));
  router.use(createNumberRouter({ models, mongooseInstance }));
  router.use(createLoanRouter({ models, mongooseInstance }));

  router.get('/members', requireSocietyAccess(MEMBER_READ_ROLES), async (request, response) => {
    const { scope } = request;
    const filter = {
      societyCode: scope.societyCode,
      branchUuid: branchFilter(scope, request.query.branchUuid),
      deletedAt: null,
    };
    const limit = Math.min(Math.max(Number.parseInt(request.query.limit ?? '50', 10) || 50, 1), 100);
    const rows = await Member.find(filter).sort({ updatedAt: -1, _id: 1 }).limit(limit);
    return response.json({ data: rows.map(serialize) });
  });

  router.get('/members/:uuid', requireSocietyAccess(MEMBER_READ_ROLES), async (request, response) => {
    assertUuid(request.params.uuid, 'uuid');
    const member = await Member.findOne({
      _id: request.params.uuid,
      societyCode: request.scope.societyCode,
      branchUuid: { $in: request.scope.branchUuids },
      deletedAt: null,
    });
    if (!member) throw new ApiError(404, 'MEMBER_NOT_FOUND', 'Member not found.');
    return response.json({ data: serialize(member) });
  });

  router.post('/members', requireSocietyAccess([...ADMIN_ROLES, 'manager']), async (request, response) => {
    const payload = createMemberPayload(request.body, request.scope, request.auth.uid);
    assertDeviceBranch(request, payload.branchUuid);
    const existing = await Member.findById(payload._id);
    if (existing) {
      if (existing.societyCode !== request.scope.societyCode ||
          !request.scope.branchUuids.includes(existing.branchUuid) ||
          !samePayload(existing, payload)) {
        throw new ApiError(409, 'UUID_CONFLICT', 'This UUID already identifies a different or out-of-scope record.');
      }
      return response.status(200).json({ data: serialize(existing), replayed: true });
    }
    const [member] = await Member.create([payload]);
    return response.status(201).json({ data: serialize(member), replayed: false });
  });

  router.patch('/members/:uuid', requireSocietyAccess([...ADMIN_ROLES, 'manager']), async (request, response) => {
    assertUuid(request.params.uuid, 'uuid');
    assertBodySociety(request.scope, request.body);
    const expectedVersion = requireVersion(request.body.expectedVersion);
    const allowed = [
      'name', 'fatherName', 'motherName', 'spouseName', 'nid', 'mobile',
      'alternateMobile', 'occupation', 'address', 'village', 'union',
      'upazila', 'district', 'memberCategory', 'memberStatus',
    ];
    const changes = {};
    for (const field of allowed) {
      if (request.body[field] === undefined) continue;
      if (field === 'memberStatus') {
        if (!['active', 'inactive', 'suspended', 'closed'].includes(request.body[field])) {
          throw new ApiError(400, 'INVALID_STATUS', 'memberStatus is invalid.');
        }
        changes[field] = request.body[field];
      } else {
        changes[field] = requireText(request.body[field], field, field === 'address' ? 500 : 160);
      }
    }
    if (Object.keys(changes).length === 0) {
      throw new ApiError(400, 'EMPTY_UPDATE', 'At least one editable member field is required.');
    }
    const scopeFilter = {
      _id: request.params.uuid,
      societyCode: request.scope.societyCode,
      branchUuid: request.device.branchUuid,
      deletedAt: null,
    };
    const member = await Member.findOneAndUpdate(
      { ...scopeFilter, version: expectedVersion },
      { $set: { ...changes, updatedByUid: request.auth.uid }, $inc: { version: 1 } },
      { new: true, runValidators: true },
    );
    if (member) return response.json({ data: serialize(member) });

    const current = await Member.findOne(scopeFilter);
    if (!current) throw new ApiError(404, 'MEMBER_NOT_FOUND', 'Member not found.');
    if (Object.entries(changes).every(([key, value]) => current[key] === value)) {
      return response.json({ data: serialize(current), replayed: true });
    }
    throw new ApiError(409, 'VERSION_CONFLICT', 'The member changed on another device; refresh before retrying.');
  });

  router.delete('/members/:uuid', requireSocietyAccess(ADMIN_ROLES), async (request, response) => {
    assertUuid(request.params.uuid, 'uuid');
    const filter = {
      _id: request.params.uuid,
      societyCode: request.scope.societyCode,
      branchUuid: request.device.branchUuid,
    };
    const member = await Member.findOne(filter);
    if (!member) throw new ApiError(404, 'MEMBER_NOT_FOUND', 'Member not found.');
    const replayed = Boolean(member.deletedAt);
    if (!replayed) {
      member.deletedAt = new Date();
      member.updatedByUid = request.auth.uid;
      member.version += 1;
      await member.save();
    }
    return response.json({ data: serialize(member), replayed });
  });

  router.get('/savings-accounts', requireSocietyAccess(ACCOUNT_READ_ROLES), async (request, response) => {
    const filter = {
      societyCode: request.scope.societyCode,
      branchUuid: branchFilter(request.scope, request.query.branchUuid),
      deletedAt: null,
    };
    const rows = await SavingsAccount.find(filter)
      .sort({ updatedAt: -1, _id: 1 })
      .limit(Math.min(Math.max(Number.parseInt(request.query.limit ?? '50', 10) || 50, 1), 100));
    return response.json({ data: rows.map(serialize) });
  });

  router.get('/savings-accounts/:uuid', requireSocietyAccess(ACCOUNT_READ_ROLES), async (request, response) => {
    assertUuid(request.params.uuid, 'uuid');
    const account = await SavingsAccount.findOne({
      _id: request.params.uuid,
      societyCode: request.scope.societyCode,
      branchUuid: { $in: request.scope.branchUuids },
      deletedAt: null,
    });
    if (!account) throw new ApiError(404, 'ACCOUNT_NOT_FOUND', 'Savings account not found.');
    return response.json({ data: serialize(account) });
  });

  router.post('/savings-accounts', requireSocietyAccess([...ADMIN_ROLES, 'manager']), async (request, response) => {
    const payload = createAccountPayload(
      request.body,
      request.scope,
      request.auth.uid,
    );
    assertDeviceBranch(request, payload.branchUuid);
    const existing = await SavingsAccount.findById(payload._id);
    if (existing) {
      if (existing.societyCode !== request.scope.societyCode ||
          existing.branchUuid !== request.device.branchUuid ||
          !samePayload(existing, payload)) {
        throw new ApiError(409, 'UUID_CONFLICT', 'This UUID already identifies a different or out-of-scope record.');
      }
      return response.status(200).json({ data: serialize(existing), replayed: true });
    }

    const session = await mongooseInstance.startSession();
    let account;
    let replayed = false;
    try {
      await session.withTransaction(async () => {
        const duplicate = await SavingsAccount.findById(payload._id).session(session);
        if (duplicate) {
          if (duplicate.societyCode !== request.scope.societyCode ||
              duplicate.branchUuid !== request.device.branchUuid ||
              !samePayload(duplicate, payload)) {
            throw new ApiError(409, 'UUID_CONFLICT', 'This UUID already identifies a different or out-of-scope record.');
          }
          account = duplicate;
          replayed = true;
          return;
        }

        await consumeNumberReservation(
          models.NumberReservation,
          request,
          payload.accountNumber,
          'account',
          payload._id,
          session,
        );
        const member = await Member.findOne({
          _id: payload.memberUuid,
          societyCode: request.scope.societyCode,
          branchUuid: payload.branchUuid,
          deletedAt: null,
        }).session(session);
        if (!member) {
          throw new ApiError(404, 'MEMBER_NOT_FOUND', 'The member does not exist in this society and branch.');
        }
        [account] = await SavingsAccount.create([payload], { session });
      });
    } catch (error) {
      if (error?.code === 11000) {
        const duplicate = await SavingsAccount.findById(payload._id);
        if (duplicate && duplicate.societyCode === request.scope.societyCode &&
            duplicate.branchUuid === request.device.branchUuid &&
            samePayload(duplicate, payload)) {
          return response.status(200).json({ data: serialize(duplicate), replayed: true });
        }
      }
      throw error;
    } finally {
      await session.endSession();
    }
    return response.status(replayed ? 200 : 201).json({
      data: serialize(account),
      replayed,
    });
  });

  router.patch('/savings-accounts/:uuid', requireSocietyAccess([...ADMIN_ROLES, 'manager']), async (request, response) => {
    assertUuid(request.params.uuid, 'uuid');
    const expectedVersion = requireVersion(request.body.expectedVersion);
    const changes = {};
    if (request.body.accountStatus !== undefined) {
      if (!['active', 'closed'].includes(request.body.accountStatus)) {
        throw new ApiError(400, 'INVALID_STATUS', 'accountStatus is invalid.');
      }
      changes.accountStatus = request.body.accountStatus;
      changes.closedDate = request.body.accountStatus === 'closed'
        ? requireDate(request.body.closedDate ?? new Date(), 'closedDate')
        : null;
    }
    if (Object.keys(changes).length === 0) {
      throw new ApiError(400, 'EMPTY_UPDATE', 'Only account status may be changed; balance is ledger-controlled.');
    }
    const filter = {
      _id: request.params.uuid,
      societyCode: request.scope.societyCode,
      branchUuid: request.device.branchUuid,
      deletedAt: null,
    };
    const account = await SavingsAccount.findOneAndUpdate(
      { ...filter, version: expectedVersion },
      { $set: { ...changes, updatedByUid: request.auth.uid }, $inc: { version: 1 } },
      { new: true, runValidators: true },
    );
    if (account) return response.json({ data: serialize(account) });
    const current = await SavingsAccount.findOne(filter);
    if (!current) throw new ApiError(404, 'ACCOUNT_NOT_FOUND', 'Savings account not found.');
    if (Object.entries(changes).every(([key, value]) => current[key]?.getTime?.() === value?.getTime?.() ||
        current[key] === value)) {
      return response.json({ data: serialize(current), replayed: true });
    }
    throw new ApiError(409, 'VERSION_CONFLICT', 'The account changed on another device; refresh before retrying.');
  });

  router.delete('/savings-accounts/:uuid', requireSocietyAccess(ADMIN_ROLES), async (request, response) => {
    assertUuid(request.params.uuid, 'uuid');
    const filter = {
      _id: request.params.uuid,
      societyCode: request.scope.societyCode,
      branchUuid: request.device.branchUuid,
    };
    const account = await SavingsAccount.findOne(filter);
    if (!account) throw new ApiError(404, 'ACCOUNT_NOT_FOUND', 'Savings account not found.');
    const replayed = Boolean(account.deletedAt);
    if (!replayed) {
      account.deletedAt = new Date();
      account.updatedByUid = request.auth.uid;
      account.version += 1;
      await account.save();
    }
    return response.json({ data: serialize(account), replayed });
  });

  router.get('/savings-transactions', requireSocietyAccess(TRANSACTION_READ_ROLES), async (request, response) => {
    const filter = {
      societyCode: request.scope.societyCode,
      branchUuid: branchFilter(request.scope, request.query.branchUuid),
    };
    if (request.query.accountUuid !== undefined) {
      assertUuid(request.query.accountUuid, 'accountUuid');
      filter.accountUuid = request.query.accountUuid;
    }
    const rows = await SavingsTransaction.find(filter)
      .sort({ createdAt: -1, _id: 1 })
      .limit(Math.min(Math.max(Number.parseInt(request.query.limit ?? '50', 10) || 50, 1), 100));
    return response.json({ data: rows.map(serialize) });
  });

  router.post('/savings-transactions', requireSocietyAccess(TRANSACTION_WRITE_ROLES), async (request, response) => {
    const { scope } = request;
    assertBodySociety(scope, request.body);
    const operationId = requireIdempotencyKey(request);
    assertUuid(request.body.uuid, 'uuid');
    assertUuid(request.body.accountUuid, 'accountUuid');
    assertUuid(request.body.memberUuid, 'memberUuid');
    assertDeviceBranch(request, request.body.branchUuid);

    const amountPaise = requirePaise(request.body.amountPaise);
    const transactionType = request.body.transactionType;
    if (!['deposit', 'withdrawal'].includes(transactionType)) {
      throw new ApiError(400, 'INVALID_TRANSACTION_TYPE', 'transactionType must be deposit or withdrawal.');
    }
    const transactionDate = requireDate(request.body.transactionDate, 'transactionDate');
    const clientOccurredAt = requireDate(request.body.clientOccurredAt ?? request.body.transactionDate, 'clientOccurredAt');
    const transactionTime = requireText(request.body.transactionTime, 'transactionTime', 8);
    if (!/^\d{2}:\d{2}:\d{2}$/.test(transactionTime)) {
      throw new ApiError(400, 'INVALID_TIME', 'transactionTime must use HH:mm:ss.');
    }
    const deviceId = request.device.deviceCode;
    const transactionNumber = requireText(request.body.transactionNumber, 'transactionNumber', 80);
    const notes = optionalText(request.body.notes, 'notes', 1000);
    const actorUid = request.auth.uid;

    const requestHash = stableHash({
      uuid: request.body.uuid,
      societyCode: scope.societyCode,
      branchUuid: request.body.branchUuid,
      accountUuid: request.body.accountUuid,
      memberUuid: request.body.memberUuid,
      transactionNumber,
      transactionDate: transactionDate.toISOString(),
      transactionTime,
      amountPaise: amountPaise.toString(),
      transactionType,
      actorUid,
      notes: notes ?? null,
    });

    const existing = await SavingsTransaction.findOne({
      societyCode: scope.societyCode,
      operationId,
    });
    const replay = resolveIdempotentReplay(existing, { requestHash, actorUid });
    if (replay) return response.status(200).json({ data: serialize(replay), replayed: true });

    const session = await mongooseInstance.startSession();
    let created;
    let replayed = false;
    try {
      await session.withTransaction(async () => {
        replayed = false;
        const duplicate = await SavingsTransaction.findOne({
          societyCode: scope.societyCode,
          operationId,
        }).session(session);
        const duplicateReplay = resolveIdempotentReplay(duplicate, { requestHash, actorUid });
        if (duplicateReplay) {
          created = duplicateReplay;
          replayed = true;
          return;
        }

        await consumeNumberReservation(
          models.NumberReservation,
          request,
          transactionNumber,
          'receipt',
          request.body.uuid,
          session,
        );
        const account = await SavingsAccount.findOne({
          _id: request.body.accountUuid,
          societyCode: scope.societyCode,
          branchUuid: request.body.branchUuid,
          memberUuid: request.body.memberUuid,
          deletedAt: null,
          accountStatus: 'active',
        }).session(session);
        if (!account) {
          throw new ApiError(404, 'ACCOUNT_NOT_FOUND', 'The active account does not match this society, branch, and member.');
        }

        const signedAmount = transactionType === 'deposit' ? amountPaise : -amountPaise;
        const balanceFilter = {
          _id: account._id,
          societyCode: scope.societyCode,
          branchUuid: request.body.branchUuid,
          deletedAt: null,
          ...(transactionType === 'withdrawal'
            ? { balancePaise: { $gte: amountPaise } }
            : {}),
        };
        const updatedAccount = await SavingsAccount.findOneAndUpdate(
          balanceFilter,
          { $inc: { balancePaise: signedAmount, version: 1 }, $set: { updatedByUid: actorUid } },
          { new: true, session, runValidators: true },
        );
        if (!updatedAccount) {
          throw new ApiError(409, 'INSUFFICIENT_BALANCE', 'The account does not have enough available balance.');
        }

        const [transaction] = await SavingsTransaction.create([{
          _id: request.body.uuid,
          societyCode: scope.societyCode,
          branchUuid: request.body.branchUuid,
          operationId,
          requestHash,
          accountUuid: account._id,
          memberUuid: account.memberUuid,
          transactionNumber,
          transactionDate,
          transactionTime,
          amountPaise,
          transactionType,
          transactionStatus: 'posted',
          notes,
          createdByUid: actorUid,
          actorRole: scope.role,
          deviceId,
          clientOccurredAt,
        }], { session });
        created = transaction;
      });
    } catch (error) {
      if (error?.code === 11000) {
        const duplicate = await SavingsTransaction.findOne({
          societyCode: scope.societyCode,
          operationId,
        });
        const duplicateReplay = resolveIdempotentReplay(duplicate, { requestHash, actorUid });
        if (duplicateReplay) {
          return response.status(200).json({ data: serialize(duplicateReplay), replayed: true });
        }
      }
      throw error;
    } finally {
      await session.endSession();
    }

    return response.status(replayed ? 200 : 201).json({
      data: serialize(created),
      replayed,
    });
  });

  router.get('/loan-schemes', requireSocietyAccess(LOAN_READ_ROLES), async (request, response) => {
    const rows = await LoanScheme.find({
      societyCode: request.scope.societyCode,
    }).sort({ schemeName: 1 }).limit(100);
    return response.json({ data: rows.map(serialize) });
  });

  router.get('/fdr/accounts', requireSocietyAccess(ACCOUNT_READ_ROLES), async (request, response) => {
    const rows = await FdrAccount.find({
      societyCode: request.scope.societyCode,
      branchUuid: branchFilter(request.scope, request.query.branchUuid),
      deletedAt: null,
    }).sort({ accountNumber: 1 }).limit(100);
    return response.json({ data: rows.map(serialize) });
  });

  router.post('/dps/accounts', requireSocietyAccess([...ADMIN_ROLES, 'manager', 'collection_officer']), async (request, response) => {
    const body = request.body ?? {};
    assertBodySociety(request.scope, body);
    assertUuid(body.uuid, 'uuid');
    assertUuid(body.memberUuid, 'memberUuid');
    assertBranch(request.scope, body.branchUuid);
    assertDeviceBranch(request, body.branchUuid);
    requireIdempotencyKey(request);
    const existing = await DpsAccount.findById(body.uuid);
    if (existing) {
      if (existing.societyCode !== request.scope.societyCode ||
          existing.branchUuid !== body.branchUuid) {
        throw new ApiError(409, 'UUID_CONFLICT', 'This DPS UUID is outside the current scope.');
      }
      return response.status(200).json({ data: serialize(existing), replayed: true });
    }
    const installmentAmountPaise = requirePaise(body.installmentAmountPaise);
    const maturityAmountPaise = requireNonNegativePaise(body.maturityAmountPaise, 'maturityAmountPaise');
    const startDate = requireDate(body.startDate, 'startDate');
    const maturityDate = requireDate(body.maturityDate, 'maturityDate');
    const created = await DpsAccount.create({
      _id: body.uuid,
      societyCode: request.scope.societyCode,
      branchUuid: body.branchUuid,
      memberUuid: body.memberUuid,
      accountNumber: requireText(body.accountNumber, 'accountNumber', 80),
      schemeUuid: body.schemeUuid ? (assertUuid(body.schemeUuid, 'schemeUuid'), body.schemeUuid) : undefined,
      installmentAmountPaise,
      durationMonths: requireLegacyId(body.durationMonths, 'durationMonths'),
      frequency: ['monthly', 'weekly'].includes(body.frequency) ? body.frequency : 'monthly',
      profitRatePercent: Number(body.profitRatePercent ?? 0),
      startDate,
      maturityDate,
      maturityAmountPaise,
      dpsStatus: body.dpsStatus ?? 'active',
      legacyId: requireLegacyId(body.legacyId),
      createdByUid: request.auth.uid,
      updatedByUid: request.auth.uid,
    });
    return response.status(201).json({ data: serialize(created), replayed: false });
  });

  router.post('/fdr/accounts', requireSocietyAccess([...ADMIN_ROLES, 'manager', 'accountant']), async (request, response) => {
    const body = request.body ?? {};
    assertBodySociety(request.scope, body);
    assertUuid(body.uuid, 'uuid');
    assertUuid(body.memberUuid, 'memberUuid');
    assertBranch(request.scope, body.branchUuid);
    assertDeviceBranch(request, body.branchUuid);
    const operationId = requireIdempotencyKey(request);
    const payload = {
      _id: body.uuid,
      societyCode: request.scope.societyCode,
      branchUuid: body.branchUuid,
      memberUuid: body.memberUuid,
      accountNumber: requireText(body.accountNumber, 'accountNumber', 80),
      principalPaise: requirePaise(body.principalPaise),
      maturityAmountPaise: requirePaise(body.maturityAmountPaise),
      startDate: requireDate(body.startDate, 'startDate'),
      maturityDate: requireDate(body.maturityDate, 'maturityDate'),
      durationMonths: requireLegacyId(body.durationMonths, 'durationMonths'),
      profitRatePercent: Number(body.profitRatePercent),
      fdrStatus: body.fdrStatus ?? 'active',
      legacyId: requireLegacyId(body.legacyId),
      createdByUid: request.auth.uid,
      updatedByUid: request.auth.uid,
    };
    if (!Number.isFinite(payload.profitRatePercent) || payload.profitRatePercent < 0) {
      throw new ApiError(400, 'INVALID_RATE', 'profitRatePercent must be a non-negative number.');
    }
    const existing = await FdrAccount.findById(payload._id);
    if (existing) {
      if (existing.societyCode !== payload.societyCode ||
          existing.branchUuid !== payload.branchUuid) {
        throw new ApiError(409, 'UUID_CONFLICT', 'This FDR UUID is outside the current scope.');
      }
      return response.status(200).json({ data: serialize(existing), replayed: true });
    }
    const created = await FdrAccount.create(payload);
    return response.status(201).json({ data: serialize(created), replayed: false });
  });

  router.get('/collections/daily', requireSocietyAccess(ACCOUNT_READ_ROLES), async (request, response) => {
    const rows = await DailyCollection.find({
      societyCode: request.scope.societyCode,
      branchUuid: branchFilter(request.scope, request.query.branchUuid),
    }).sort({ collectionDate: -1, _id: 1 }).limit(100);
    return response.json({ data: rows.map(serialize) });
  });

  router.post('/collections/daily', requireSocietyAccess(TRANSACTION_WRITE_ROLES), async (request, response) => {
    const body = request.body ?? {};
    assertBodySociety(request.scope, body);
    assertUuid(body.uuid, 'uuid');
    assertUuid(body.memberUuid, 'memberUuid');
    assertBranch(request.scope, body.branchUuid);
    assertDeviceBranch(request, body.branchUuid);
    requireIdempotencyKey(request);
    const savingsPaise = requireNonNegativePaise(body.savingsPaise, 'savingsPaise');
    const dpsPaise = requireNonNegativePaise(body.dpsPaise, 'dpsPaise');
    const loanInstallmentPaise = requireNonNegativePaise(body.loanInstallmentPaise, 'loanInstallmentPaise');
    const componentTotalPaise = savingsPaise + dpsPaise + loanInstallmentPaise;
    const totalPaise = body.totalPaise === undefined
      ? componentTotalPaise
      : requireNonNegativePaise(body.totalPaise, 'totalPaise');
    if (totalPaise < componentTotalPaise) {
      throw new ApiError(
        400,
        'INVALID_TOTAL',
        'totalPaise cannot be less than the recorded collection components.',
      );
    }
    const existing = await DailyCollection.findById(body.uuid);
    if (existing) {
      if (existing.societyCode !== request.scope.societyCode ||
          existing.branchUuid !== body.branchUuid) {
        throw new ApiError(409, 'UUID_CONFLICT', 'This collection UUID is outside the current scope.');
      }
      return response.status(200).json({ data: serialize(existing), replayed: true });
    }
    const created = await DailyCollection.create({
      _id: body.uuid,
      societyCode: request.scope.societyCode,
      branchUuid: body.branchUuid,
      memberUuid: body.memberUuid,
      receiptNumber: requireText(body.receiptNumber, 'receiptNumber', 80),
      collectionDate: requireDate(body.collectionDate, 'collectionDate'),
      collectionTime: requireText(body.collectionTime, 'collectionTime', 8),
      savingsPaise,
      dpsPaise,
      loanInstallmentPaise,
      totalPaise,
      transactionStatus: body.transactionStatus ?? 'posted',
      deviceCode: request.device.deviceCode,
      legacyId: requireLegacyId(body.legacyId),
      createdByUid: request.auth.uid,
    });
    return response.status(201).json({ data: serialize(created), replayed: false });
  });

  router.get('/collections/holidays', requireSocietyAccess(ALL_ROLES), async (request, response) => {
    const rows = await CollectionHoliday.find({
      societyCode: request.scope.societyCode,
      branchUuid: branchFilter(request.scope, request.query.branchUuid),
    }).sort({ holidayDate: 1 }).limit(200);
    return response.json({ data: rows.map(serialize) });
  });

  router.get('/collections/ledger', requireSocietyAccess(ACCOUNT_READ_ROLES), async (request, response) => {
    const rows = await CentralCollectionLedger.find({
      societyCode: request.scope.societyCode,
      branchUuid: branchFilter(request.scope, request.query.branchUuid),
    }).sort({ businessDate: -1, _id: 1 }).limit(100);
    return response.json({ data: rows.map(serialize) });
  });

  router.get('/members/:uuid/risk', requireSocietyAccess(MEMBER_READ_ROLES), async (request, response) => {
    assertUuid(request.params.uuid, 'uuid');
    const row = await MemberRiskStatus.findOne({
      societyCode: request.scope.societyCode,
      branchUuid: branchFilter(request.scope, request.query.branchUuid),
      memberUuid: request.params.uuid,
    });
    return response.json({ data: row ? serialize(row) : null });
  });

  router.get('/cash-movements', requireSocietyAccess(ACCOUNT_READ_ROLES), async (request, response) => {
    const rows = await CashMovement.find({
      societyCode: request.scope.societyCode,
      branchUuid: branchFilter(request.scope, request.query.branchUuid),
    }).sort({ movementDate: -1, _id: 1 }).limit(100);
    return response.json({ data: rows.map(serialize) });
  });

  router.get('/changes', requireSocietyAccess(ALL_ROLES), async (request, response) => {
    const collections = [
      ['members', Member],
      ['savingsAccounts', SavingsAccount],
      ['savingsTransactions', SavingsTransaction],
      ['dpsAccounts', DpsAccount],
      ['dpsTransactions', DpsTransaction],
      ['loans', models.Loan],
      ['loanInstallments', models.LoanInstallment],
      ['loanPaymentLedger', models.LoanPaymentLedger],
      ['loanSchemes', LoanScheme],
      ['fdrAccounts', FdrAccount],
      ['dailyCollections', DailyCollection],
      ['collectionHolidays', CollectionHoliday],
      ['centralCollectionLedger', CentralCollectionLedger],
      ['memberRiskStatus', MemberRiskStatus],
      ['cashMovements', CashMovement],
    ];
    const cursor = parseChangeCursor(request.query.since, collections);
    const requestedLimit = request.query.limit === undefined
      ? 100
      : Number(request.query.limit);
    if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 200) {
      throw new ApiError(400, 'INVALID_LIMIT', 'limit must be an integer between 1 and 200.');
    }
    const changes = [];
    for (let collectionIndex = 0; collectionIndex < collections.length; collectionIndex += 1) {
      const [entityType, Model] = collections[collectionIndex];
      const filter = {
        societyCode: request.scope.societyCode,
      };
      if (request.scope.branchUuids.length > 0 && Model.schema.paths.branchUuid) {
        filter.branchUuid = { $in: request.scope.branchUuids };
      }
      if (cursor.type === 'timestamp') {
        filter.updatedAt = { $gt: cursor.updatedAt };
      } else if (collectionIndex < cursor.collectionIndex) {
        filter.updatedAt = { $gt: cursor.updatedAt };
      } else if (collectionIndex > cursor.collectionIndex) {
        filter.updatedAt = { $gte: cursor.updatedAt };
      } else {
        filter.$or = [
          { updatedAt: { $gt: cursor.updatedAt } },
          { updatedAt: cursor.updatedAt, _id: { $gt: cursor.entityUuid } },
        ];
      }
      const rows = await Model.find(filter)
        .sort({ updatedAt: 1, _id: 1 })
        .limit(requestedLimit + 1);
      for (const row of rows) {
        changes.push({
          entityType,
          entityUuid: row._id,
          updatedAt: row.updatedAt,
          collectionIndex,
          data: serialize(row),
        });
      }
    }
    changes.sort((left, right) => {
      const leftTime = new Date(left.updatedAt).getTime();
      const rightTime = new Date(right.updatedAt).getTime();
      return leftTime - rightTime ||
        left.collectionIndex - right.collectionIndex ||
        (String(left.entityUuid) < String(right.entityUuid) ? -1 : 1);
    });
    const hasMore = changes.length > requestedLimit;
    const page = changes.slice(0, requestedLimit);
    const lastChange = page[page.length - 1];
    const serverTime = new Date();
    return response.json({
      data: page.map(({ collectionIndex, ...change }) => change),
      cursor: lastChange
        ? encodeChangeCursor(lastChange)
        : request.query.since ?? new Date(0).toISOString(),
      hasMore,
      serverTime: serverTime.toISOString(),
    });
  });

  return router;
}

