import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

import 'dotenv/config';
import mongoose from 'mongoose';

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function uuidFrom(value) {
  const source = String(value ?? crypto.randomUUID());
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(source)) {
    return source.toLowerCase();
  }
  const hash = crypto.createHash('sha1').update(source).digest();
  const bytes = [...hash.subarray(0, 16)];
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Buffer.from(bytes).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function paise(value) {
  if (value === null || value === undefined || value === '') return 0n;
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error(`Invalid money value: ${value}`);
  return BigInt(Math.round(number * 100));
}

async function countCollection(db, societyCode, collectionName, filter = {}) {
  return db.collection(collectionName).countDocuments({ societyCode, ...filter });
}

async function paiseSum(db, societyCode, collectionName, field) {
  const rows = await db.collection(collectionName).find(
    { societyCode },
    { projection: { [field]: 1 } },
  ).toArray();
  return rows.reduce((total, row) => {
    const value = row[field];
    return total + (typeof value === 'bigint'
      ? value
      : BigInt(value === null || value === undefined ? 0 : value.toString()));
  }, 0n);
}

async function main() {
  const backupPath = process.argv[2];
  if (!backupPath) throw new Error('Usage: npm run reconcile:normalized-extra -- <backup.json>');
  const absolutePath = path.resolve(backupPath);
  const backup = JSON.parse((await fs.readFile(absolutePath)).toString('utf8'));
  const tables = backup.tables;
  const settingsRows = Array.isArray(tables.society_settings) ? tables.society_settings : [];
  const societyCode = String(backup.societyCode ?? settingsRows[0]?.society_code ?? '').trim().toUpperCase();
  if (!societyCode) throw new Error('Missing society identity');

  await mongoose.connect(required('MONGODB_URI'), {
    dbName: required('MONGODB_DB'),
    serverSelectionTimeoutMS: 10000,
  });
  try {
    const db = mongoose.connection.db;
    const expectedCounts = {
      loanSchemes: tables.loan_schemes?.length ?? 0,
      fdrAccounts: tables.fdr_accounts?.length ?? 0,
      dailyCollections: tables.daily_collections?.length ?? 0,
      collectionHolidays: tables.collection_holidays?.length ?? 0,
      centralCollectionLedger: tables.central_collection_ledger?.length ?? 0,
      memberRiskStatus: tables.member_risk_status?.length ?? 0,
      cashMovements: tables.cash_movements?.length ?? 0,
      auditLogs: tables.audit_logs?.length ?? 0,
      legacySyncQueueConflicts: tables.sync_queue?.length ?? 0,
      transactionSequences: tables.transaction_sequence?.length ?? 0,
    };
    const mongoCounts = {
      loanSchemes: await countCollection(db, societyCode, 'loanSchemes'),
      fdrAccounts: await countCollection(db, societyCode, 'fdrAccounts'),
      dailyCollections: await countCollection(db, societyCode, 'dailyCollections'),
      collectionHolidays: await countCollection(db, societyCode, 'collectionHolidays'),
      centralCollectionLedger: await countCollection(db, societyCode, 'centralCollectionLedger'),
      memberRiskStatus: await countCollection(db, societyCode, 'memberRiskStatus'),
      cashMovements: await countCollection(db, societyCode, 'cashMovements'),
      auditLogs: await countCollection(db, societyCode, 'auditLogs'),
      legacySyncQueueConflicts: await countCollection(db, societyCode, 'legacySyncQueueConflicts'),
      transactionSequences: await countCollection(db, societyCode, 'transactionSequences'),
    };
    const mismatches = Object.keys(expectedCounts).filter((name) =>
      expectedCounts[name] !== mongoCounts[name]);

    const sourceDailyTotal = (tables.daily_collections ?? []).reduce(
      (total, row) => total + paise(row.savings_amount) + paise(row.dps_amount) + paise(row.loan_installment_amount),
      0n,
    );
    const mongoDailyTotal = await paiseSum(db, societyCode, 'dailyCollections', 'totalPaise');
    const sourceCentralTotal = (tables.central_collection_ledger ?? []).reduce(
      (total, row) => total + paise(row.amount),
      0n,
    );
    const mongoCentralTotal = await paiseSum(db, societyCode, 'centralCollectionLedger', 'amountPaise');
    const sourceFdrPrincipal = (tables.fdr_accounts ?? []).reduce(
      (total, row) => total + paise(row.principal_amount),
      0n,
    );
    const mongoFdrPrincipal = await paiseSum(db, societyCode, 'fdrAccounts', 'principalPaise');
    const sourceCash = (tables.cash_movements ?? []).reduce(
      (total, row) => total + paise(row.amount),
      0n,
    );
    const mongoCash = await paiseSum(db, societyCode, 'cashMovements', 'amountPaise');

    const moneyMatched =
      sourceDailyTotal === mongoDailyTotal &&
      sourceCentralTotal === mongoCentralTotal &&
      sourceFdrPrincipal === mongoFdrPrincipal &&
      sourceCash === mongoCash;
    const status = mismatches.length === 0 && moneyMatched ? 'matched' : 'mismatch';
    console.log(JSON.stringify({
      status,
      societyCode,
      backupId: path.basename(absolutePath),
      mismatchCount: mismatches.length,
      mismatchedCollections: mismatches,
      counts: { expected: expectedCounts, mongo: mongoCounts },
      money: {
        dailyCollections: { sourcePaise: sourceDailyTotal.toString(), mongoPaise: mongoDailyTotal.toString() },
        centralCollectionLedger: { sourcePaise: sourceCentralTotal.toString(), mongoPaise: mongoCentralTotal.toString() },
        fdrPrincipal: { sourcePaise: sourceFdrPrincipal.toString(), mongoPaise: mongoFdrPrincipal.toString() },
        cashMovements: { sourcePaise: sourceCash.toString(), mongoPaise: mongoCash.toString() },
      },
    }, null, 2));
    if (status !== 'matched') process.exitCode = 2;
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error) => {
  console.error(`[normalized-extra-reconciliation] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
