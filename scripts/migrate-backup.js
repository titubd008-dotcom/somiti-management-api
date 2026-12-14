import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

import 'dotenv/config';
import mongoose from 'mongoose';

function requiredEnvironment(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

async function main() {
  const backupPath = process.argv[2];
  if (!backupPath) throw new Error('Usage: npm run migrate:backup -- <backup.json>');

  const mongoUri = requiredEnvironment('MONGODB_URI');
  const mongoDb = requiredEnvironment('MONGODB_DB');
  const absolutePath = path.resolve(process.argv[2]);
  const bytes = await fs.readFile(absolutePath);
  const backup = JSON.parse(bytes.toString('utf8'));

  if (!backup.tables || typeof backup.tables !== 'object') {
    throw new Error('Invalid backup bundle: missing tables.');
  }

  const societySettingsRows = Array.isArray(backup.tables.society_settings)
    ? backup.tables.society_settings
    : [];
  const societySettings = societySettingsRows.length === 1
    ? societySettingsRows[0]
    : null;
  const societyCode = String(
    backup.societyCode ?? societySettings?.society_code ?? '',
  ).trim().toUpperCase();
  const societyName = String(
    backup.societyName ?? societySettings?.society_name ?? '',
  ).trim();
  if (!societyCode || !societyName) {
    throw new Error('Invalid backup bundle: missing society identity.');
  }

  await mongoose.connect(mongoUri, {
    dbName: mongoDb,
    serverSelectionTimeoutMS: 10000,
  });

  const connection = mongoose.connection;
  const importRun = connection.collection('migration_runs');
  const rawRows = connection.collection('migration_raw_rows');
  const reconciliation = connection.collection('migration_reconciliation');
  const backupId = String(backup.backupId ?? path.basename(absolutePath));
  const checksum = sha256(bytes);

  await rawRows.createIndex(
    { societyCode: 1, backupId: 1, tableName: 1, sourceRowKey: 1 },
    { unique: true, name: 'migration_raw_rows_unique' },
  );
  await reconciliation.createIndex(
    { societyCode: 1, backupId: 1, tableName: 1 },
    { unique: true, name: 'migration_reconciliation_unique' },
  );

  await importRun.updateOne(
    { societyCode, backupId },
    {
      $set: {
        societyCode,
        societyName: String(backup.societyName).trim(),
        backupId,
        sourceChecksumSha256: checksum,
        status: 'running',
        startedAt: new Date(),
      },
      $setOnInsert: { createdAt: new Date() },
    },
    { upsert: true },
  );

  const summary = {};
  try {
    for (const [tableName, rows] of Object.entries(backup.tables)) {
      if (!Array.isArray(rows)) throw new Error(`Invalid table data: ${tableName}`);
      summary[tableName] = rows.length;

      const operations = rows.map((row, index) => {
        const rawKey = row.id ?? row.uuid ?? row.backupId ??
          row.transaction_uuid ?? row.member_uuid ?? `${index}`;
        return {
          updateOne: {
            filter: {
              societyCode,
              backupId,
              tableName,
              sourceRowKey: String(rawKey),
            },
            update: {
              $set: {
                societyCode,
                backupId,
                tableName,
                sourceRowKey: String(rawKey),
                sourceRowIndex: index,
                row,
                importedAt: new Date(),
              },
            },
            upsert: true,
          },
        };
      });

      for (let offset = 0; offset < operations.length; offset += 1000) {
        await rawRows.bulkWrite(operations.slice(offset, offset + 1000), {
          ordered: false,
        });
      }

      await reconciliation.updateOne(
        { societyCode, backupId, tableName },
        {
          $set: {
            societyCode,
            backupId,
            tableName,
            sourceCount: rows.length,
            importedCount: rows.length,
            status: 'matched',
            reconciledAt: new Date(),
          },
        },
        { upsert: true },
      );
    }

    await importRun.updateOne(
      { societyCode, backupId },
      {
        $set: {
          status: 'completed',
          completedAt: new Date(),
          sourceTableCount: Object.keys(backup.tables).length,
          sourceRowCount: Object.values(summary).reduce((sum, count) => sum + count, 0),
          summary,
        },
      },
    );

    console.log(JSON.stringify({
      status: 'completed',
      societyCode,
      backupId,
      sourceTableCount: Object.keys(backup.tables).length,
      sourceRowCount: Object.values(summary).reduce((sum, count) => sum + count, 0),
    }, null, 2));
  } catch (error) {
    await importRun.updateOne(
      { societyCode, backupId },
      {
        $set: {
          status: 'failed',
          failedAt: new Date(),
          error: error instanceof Error ? error.message : String(error),
        },
      },
    );
    throw error;
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error) => {
  console.error(`[migration] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
