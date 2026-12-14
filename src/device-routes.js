import express from 'express';

import { randomUUID } from 'node:crypto';

import { ApiError } from './errors.js';
import { isUuid, requireSocietyAccess } from './firebase-auth.js';
import {
  branchCodeFromClaims,
  hashStableDeviceIdentity,
} from './device-security.js';

const DEVICE_ROLES = [
  'system_admin', 'super_admin', 'admin', 'manager', 'collection_officer', 'accountant',
];
const ADMIN_ROLES = ['system_admin', 'super_admin', 'admin'];

function assertBranch(scope, branchUuid) {
  if (!isUuid(branchUuid) || !scope.branchUuids.includes(branchUuid)) {
    throw new ApiError(403, 'BRANCH_FORBIDDEN', 'The requested branch is outside your access scope.');
  }
}

function safeDevice(device) {
  return {
    deviceCode: device.deviceCode,
    branchUuid: device.branchUuid,
    branchCode: device.branchCode,
    status: device.status,
    registeredAt: device.registeredAt,
    revokedAt: device.revokedAt,
  };
}

export function createDeviceRouter({
  models,
  mongooseInstance,
  deviceIdentitySecret,
}) {
  const router = express.Router();
  const { Device, DeviceCodeCounter } = models;

  router.post(
    '/devices/register',
    requireSocietyAccess(DEVICE_ROLES),
    async (request, response) => {
      const { scope } = request;
      const branchUuid = request.body?.branchUuid;
      assertBranch(scope, branchUuid);
      const branchCode = branchCodeFromClaims(request.auth, branchUuid);
      const stableIdentityHash = hashStableDeviceIdentity(
        deviceIdentitySecret,
        request.body?.stableDeviceId,
      );
      const identityFilter = {
        societyCode: scope.societyCode,
        firebaseUid: request.auth.uid,
        stableIdentityHash,
      };

      const existing = await Device.findOne(identityFilter);
      if (existing) {
        if (existing.branchUuid !== branchUuid) {
          throw new ApiError(409, 'DEVICE_BRANCH_CONFLICT', 'This device is already registered to another branch.');
        }
        if (existing.status !== 'active') {
          throw new ApiError(403, 'DEVICE_REVOKED', 'This device was revoked and must be re-authorized by an administrator.');
        }
        return response.status(200).json({ data: safeDevice(existing), replayed: true });
      }

      let created;
      for (let attempt = 0; attempt < 3 && !created; attempt += 1) {
        const session = await mongooseInstance.startSession();
        try {
          await session.withTransaction(async () => {
            const counter = await DeviceCodeCounter.findOneAndUpdate(
              { societyCode: scope.societyCode },
              { $inc: { sequence: 1 }, $setOnInsert: { societyCode: scope.societyCode } },
              { new: true, upsert: true, session, setDefaultsOnInsert: true },
            );
            const deviceCode = `D${String(counter.sequence).padStart(3, '0')}`;
            [created] = await Device.create([{
              _id: randomUUID(),
              societyCode: scope.societyCode,
              firebaseUid: request.auth.uid,
              branchUuid,
              branchCode,
              deviceCode,
              stableIdentityHash,
              status: 'active',
            }], { session });
          });
        } catch (error) {
          created = undefined;
          if (error?.code === 11000) {
            const raced = await Device.findOne(identityFilter);
            if (raced) {
              if (raced.branchUuid !== branchUuid) {
                throw new ApiError(409, 'DEVICE_BRANCH_CONFLICT', 'This device is already registered to another branch.');
              }
              if (raced.status !== 'active') {
                throw new ApiError(403, 'DEVICE_REVOKED', 'This device was revoked and must be re-authorized by an administrator.');
              }
              return response.status(200).json({ data: safeDevice(raced), replayed: true });
            }
            if (attempt < 2) continue;
          }
          throw error;
        } finally {
          await session.endSession();
        }
      }
      if (!created) throw new Error('Device registration did not create or recover a device record.');
      return response.status(201).json({ data: safeDevice(created), replayed: false });
    },
  );

  router.get('/devices', requireSocietyAccess(ADMIN_ROLES), async (request, response) => {
    const branchUuid = request.query.branchUuid;
    if (branchUuid !== undefined) assertBranch(request.scope, branchUuid);
    const devices = await Device.find({
      societyCode: request.scope.societyCode,
      branchUuid: branchUuid ?? { $in: request.scope.branchUuids },
    }).sort({ registeredAt: -1, deviceCode: 1 }).limit(200);
    return response.json({ data: devices.map(safeDevice) });
  });

  router.post(
    '/devices/:deviceCode/revoke',
    requireSocietyAccess(ADMIN_ROLES),
    async (request, response) => {
      const deviceCode = request.params.deviceCode;
      const target = await Device.findOne({
        societyCode: request.scope.societyCode,
        deviceCode,
        branchUuid: { $in: request.scope.branchUuids },
      });
      if (!target) throw new ApiError(404, 'DEVICE_NOT_FOUND', 'Device not found in your branch scope.');

      const reason = request.body?.reason;
      if (reason !== undefined &&
          (typeof reason !== 'string' || reason.trim().length > 300)) {
        throw new ApiError(400, 'INVALID_DATA', 'reason must be text of at most 300 characters.');
      }
      const replayed = target.status === 'revoked';
      if (!replayed) {
        target.status = 'revoked';
        target.revokedAt = new Date();
        target.revokedByUid = request.auth.uid;
        target.revokeReason = reason?.trim() || null;
        await target.save();
      }
      return response.json({ data: safeDevice(target), replayed });
    },
  );

  return router;
}
