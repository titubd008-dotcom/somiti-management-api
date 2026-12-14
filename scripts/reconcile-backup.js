import fs from 'node:fs/promises';
import path from 'node:path';

import 'dotenv/config';
import mongoose from 'mongoose';

function requiredEnvironment(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

async function main() {
  const backupPath = process.argv[2];
  if (!backupPath) throw new Error('Usage: npm run reconcile:backup -- <backup.json>');
  const absolutePath = path.resolve(backupPath);
  const backup = JSON.parse((await fs.readFile(absolutePath)).toString('utf8'));
  const societySettingsRows = Array.isArray(backup.tables?.society_settings)
    ? backup.tables.society_settings
    : [];
  const societySettings = societySettingsRows.length === 1
    ? societySettingsRows[0]
    : null;
  const societyCode = String(
    backup.societyCode ?? societySettings?.society_code ?? '',
  ).trim().toUpperCase();
  if (!societyCode) throw new Error('Invalid backup bundle: missing society identity.');
  const backupId = String(backup.backupId ?? path.basename(absolutePath));

  await mongoose.connect(requiredEnvironment('MONGODB_URI'), {
    dbName: requiredEnvironment('MONGODB_DB'),
    serverSelectionTimeoutMS: 10000,
  });

  const reconciliation = mongoose.connection.collection('migration_reconciliation');
  const mismatches = [];
  for (const [tableName, rows] of Object.entries(backup.tables)) {
    if (!Array.isArray(rows)) {
      mismatches.push({ tableName, reason: 'invalid_source_rows' });
      continue;
    }
    const record = await reconciliation.findOne({ societyCode, backupId, tableName });
    if (!record || record.sourceCount !== rows.length ||
        record.importedCount !== rows.length || record.status !== 'matched') {
      mismatches.push({
        tableName,
        sourceCount: rows.length,
        mongoCount: record?.importedCount ?? 0,
        status: record?.status ?? 'missing',
      });
    }
  }

  console.log(JSON.stringify({
    status: mismatches.length === 0 ? 'matched' : 'mismatch',
    societyCode,
    backupId,
    mismatchCount: mismatches.length,
    mismatches,
  }, null, 2));
  await mongoose.disconnect();
  if (mismatches.length > 0) process.exitCode = 2;
}

main().catch((error) => {
  console.error(`[reconcile] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
