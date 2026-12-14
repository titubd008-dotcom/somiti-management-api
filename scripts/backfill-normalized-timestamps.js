import 'dotenv/config';
import mongoose from 'mongoose';
import { apiModels } from '../src/models.js';

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

const feedModels = [
  apiModels.Member,
  apiModels.SavingsAccount,
  apiModels.SavingsTransaction,
  apiModels.Loan,
  apiModels.LoanInstallment,
  apiModels.LoanPaymentLedger,
  apiModels.LoanScheme,
  apiModels.FdrAccount,
  apiModels.DailyCollection,
  apiModels.CollectionHoliday,
  apiModels.CentralCollectionLedger,
  apiModels.MemberRiskStatus,
  apiModels.CashMovement,
];
const apply = process.argv.includes('--apply');
const fallbackTimestamp = new Date(1);

async function main() {
  await mongoose.connect(required('MONGODB_URI'), {
    dbName: required('MONGODB_DB'),
    serverSelectionTimeoutMS: 10000,
  });
  const database = mongoose.connection.db;
  for (const model of feedModels) {
    const collection = database.collection(model.collection.collectionName);
    const missingTimestamp = {
      $or: [
        { createdAt: { $exists: false } },
        { createdAt: null },
        { updatedAt: { $exists: false } },
        { updatedAt: null },
      ],
    };
    const missingCount = await collection.countDocuments(missingTimestamp);
    if (apply && missingCount > 0) {
      await collection.updateMany(missingTimestamp, [{
        $set: {
          createdAt: {
            $ifNull: ['$createdAt', { $ifNull: ['$updatedAt', fallbackTimestamp] }],
          },
          updatedAt: {
            $ifNull: ['$updatedAt', { $ifNull: ['$createdAt', fallbackTimestamp] }],
          },
        },
      }]);
    }
    console.info(`${model.collection.collectionName}: ${missingCount} missing timestamps${apply ? ' backfilled' : ''}`);
  }
}

main()
  .catch((error) => {
    console.error('[backfill-normalized-timestamps] failed', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect();
  });
