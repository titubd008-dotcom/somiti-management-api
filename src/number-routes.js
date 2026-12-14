import express from 'express';
import { randomUUID } from 'node:crypto';

import { ApiError } from './errors.js';
import { requireSocietyAccess } from './firebase-auth.js';
import { formatBusinessNumber } from './device-security.js';

const NUMBER_ROLES = [
  'system_admin', 'super_admin', 'admin', 'manager', 'collection_officer',
];

export function createNumberRouter({ models, mongooseInstance }) {
  const router = express.Router();
  const { NumberCounter, NumberReservation } = models;

  router.post(
    '/numbers/next',
    requireSocietyAccess(NUMBER_ROLES),
    async (request, response) => {
      const { entityType } = request.body ?? {};
      const count = request.body?.count ?? 1;
      if (!['receipt', 'account', 'loan'].includes(entityType)) {
        throw new ApiError(400, 'INVALID_NUMBER_TYPE', 'entityType must be receipt, account, or loan.');
      }
      if (!Number.isSafeInteger(count) || count < 1 || count > 1000) {
        throw new ApiError(400, 'INVALID_NUMBER_COUNT', 'count must be an integer from 1 to 1000.');
      }

      const counterFilter = {
        societyCode: request.scope.societyCode,
        branchUuid: request.device.branchUuid,
        deviceCode: request.device.deviceCode,
      };
      let counter;
      let numbers;
      let allocated = false;
      for (let attempt = 0; attempt < 3 && !allocated; attempt += 1) {
        const session = await mongooseInstance.startSession();
        try {
          await session.withTransaction(async () => {
            counter = await NumberCounter.findOneAndUpdate(
              counterFilter,
              {
                $inc: { sequence: count },
                $setOnInsert: counterFilter,
              },
              { new: true, upsert: true, setDefaultsOnInsert: true, session },
            );
            const firstSequence = counter.sequence - count + 1;
            numbers = Array.from({ length: count }, (_value, index) => {
              const sequence = firstSequence + index;
              return {
                _id: randomUUID(),
                societyCode: request.scope.societyCode,
                branchUuid: request.device.branchUuid,
                deviceCode: request.device.deviceCode,
                number: formatBusinessNumber(
                  request.device.branchCode,
                  request.device.deviceCode,
                  sequence,
                ),
                entityType,
                sequence,
                status: 'reserved',
              };
            });
            await NumberReservation.insertMany(numbers, { session, ordered: true });
          });
          allocated = true;
        } catch (error) {
          if (error?.code !== 11000 || attempt === 2) throw error;
          await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
        } finally {
          await session.endSession();
        }
      }
      if (!allocated) {
        throw new Error('Business number reservation did not commit.');
      }

      const firstSequence = counter.sequence - count + 1;
      const formattedNumbers = numbers.map((reservation) => reservation.number);
      return response.status(201).json({
        data: {
          entityType,
          branchUuid: request.device.branchUuid,
          deviceCode: request.device.deviceCode,
          firstSequence,
          lastSequence: counter.sequence,
          number: formattedNumbers[0],
          numbers: formattedNumbers,
        },
      });
    },
  );
  return router;
}
