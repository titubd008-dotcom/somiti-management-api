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

function asBigInt(value) {
  if (typeof value === 'bigint') return value;
  if (value === null || value === undefined) throw new Error('Missing migrated money value.');
  return BigInt(value.toString());
}

function sourceRows(tables, tableName, mapRow) {
  const rows = tables[tableName] ?? [];
  if (!Array.isArray(rows)) throw new Error(`Invalid source rows for ${tableName}.`);
  return rows.map(mapRow);
}

const batches = (values, size) => {
  const result = [];
  for (let index = 0; index < values.length; index += size) {
    result.push(values.slice(index, index + size));
  }
  return result;
};

async function reconcileCollection(db, societyCode, name, entries) {
  const ids = entries.map((entry) => entry.id);
  const duplicateSourceIds = ids.length - new Set(ids).size;
  const fields = [...new Set(entries.flatMap((entry) => Object.keys(entry.money)))];
  const projection = Object.fromEntries([...fields.map((field) => [field, 1]), ['_id', 1]]);
  const documents = [];
  for (const idBatch of batches([...new Set(ids)], 500)) {
    if (idBatch.length === 0) continue;
    documents.push(...await db.collection(name).find({
      _id: { $in: idBatch },
      societyCode,
    }, { projection }).toArray());
  }

  const byId = new Map(documents.map((document) => [document._id, document]));
  const expectedTotals = Object.fromEntries(fields.map((field) => [field, 0n]));
  const actualTotals = Object.fromEntries(fields.map((field) => [field, 0n]));
  let missingCount = 0;
  let moneyMismatchCount = 0;
  for (const entry of entries) {
    const document = byId.get(entry.id);
    if (!document) {
      missingCount += 1;
      continue;
    }
    for (const [field, expectedValue] of Object.entries(entry.money)) {
      const expected = BigInt(expectedValue);
      expectedTotals[field] += expected;
      if (document[field] === null || document[field] === undefined) {
        moneyMismatchCount += 1;
        continue;
      }
      const actual = asBigInt(document[field]);
      actualTotals[field] += actual;
      if (actual !== expected) moneyMismatchCount += 1;
    }
  }

  const money = Object.fromEntries(fields.map((field) => [field, {
    sourcePaise: expectedTotals[field].toString(),
    mongoPaise: actualTotals[field].toString(),
  }]));
  return {
    collection: name,
    sourceCount: entries.length,
    matchedCount: documents.length,
    missingCount,
    duplicateSourceIds,
    moneyMismatchCount,
    money,
    status: missingCount === 0 && duplicateSourceIds === 0 && moneyMismatchCount === 0
      ? 'matched'
      : 'mismatch',
  };
}

async function main() {
  const backupPath = process.argv[2];
  if (!backupPath) {
    throw new Error('Usage: npm run reconcile:normalized -- <backup.json>');
  }
  const absolutePath = path.resolve(backupPath);
  const backup = JSON.parse((await fs.readFile(absolutePath)).toString('utf8'));
  const tables = backup.tables;
  if (!tables || typeof tables !== 'object') throw new Error('Invalid backup: tables missing');

  const settingsRows = Array.isArray(tables.society_settings) ? tables.society_settings : [];
  const settings = settingsRows.length === 1 ? settingsRows[0] : null;
  const societyCode = String(backup.societyCode ?? settings?.society_code ?? '')
    .trim()
    .toUpperCase();
  if (!societyCode) throw new Error('Invalid backup bundle: missing society identity.');
  const installmentRows = Array.isArray(tables.loan_installments)
    ? tables.loan_installments
    : [];
  const paidPaiseByLoanId = new Map();
  for (const row of installmentRows) {
    const loanId = String(row.loan_id);
    paidPaiseByLoanId.set(
      loanId,
      (paidPaiseByLoanId.get(loanId) ?? 0n) + paise(row.paid_amount),
    );
  }

  const collections = [
    {
      name: 'members',
      entries: sourceRows(tables, 'members', (row) => ({
        id: uuidFrom(row.uuid ?? `member:${row.id}`),
        money: {},
      })),
    },
    {
      name: 'savingsAccounts',
      entries: sourceRows(tables, 'savings_accounts', (row) => ({
        id: uuidFrom(row.uuid ?? `savings-account:${row.id}`),
        money: { balancePaise: paise(row.balance) },
      })),
    },
    {
      name: 'savingsTransactions',
      entries: sourceRows(tables, 'savings_transactions', (row) => ({
        id: uuidFrom(row.uuid ?? `savings-transaction:${row.id}`),
        money: { amountPaise: paise(row.amount) },
      })),
    },
    {
      name: 'loans',
      entries: sourceRows(tables, 'loans', (row) => ({
        id: uuidFrom(row.uuid ?? `loan:${row.id}`),
        money: {
          principalPaise: paise(row.loan_amount),
          totalPayablePaise: paise(row.total_payable) > 0n
            ? paise(row.total_payable)
            : paise(row.loan_amount),
          paidPaise: paidPaiseByLoanId.get(String(row.id)) ?? paise(row.paid_amount ?? 0),
          outstandingPaise: paise(row.outstanding_principal),
        },
      })),
    },
    {
      name: 'loanInstallments',
      entries: sourceRows(tables, 'loan_installments', (row) => ({
        id: uuidFrom(row.uuid ?? `loan-installment:${row.id}`),
        money: {
          dueAmountPaise: paise(row.due_amount),
          paidAmountPaise: paise(row.paid_amount),
        },
      })),
    },
    {
      name: 'loanPaymentLedger',
      entries: sourceRows(tables, 'loan_payment_ledger', (row, index) => ({
        id: uuidFrom(row.transaction_uuid ?? `loan-payment:${row.id ?? index}`),
        money: { amountPaise: paise(row.amount) },
      })),
    },
  ];

  await mongoose.connect(requiredEnvironment('MONGODB_URI'), {
    dbName: requiredEnvironment('MONGODB_DB'),
    serverSelectionTimeoutMS: 10000,
  });
  try {
    const db = mongoose.connection.db;
    const results = [];
    for (const collection of collections) {
      results.push(await reconcileCollection(
        db,
        societyCode,
        collection.name,
        collection.entries,
      ));
    }
    const branchUuid = uuidFrom(`society:${societyCode}:default`);
    const syntheticBranchExists = Boolean(await db.collection('branches').findOne({
      _id: branchUuid,
      societyCode,
    }, { projection: { _id: 1 } }));
    const mismatches = results.filter((result) => result.status !== 'matched').length;
    console.log(JSON.stringify({
      status: mismatches === 0 && syntheticBranchExists ? 'matched' : 'mismatch',
      backupId: path.basename(absolutePath),
      societyCode,
      syntheticDefaultBranchExists: syntheticBranchExists,
      branchMappingWarning: 'The importer assigns all imported records to one synthetic default branch.',
      mismatchCount: mismatches + (syntheticBranchExists ? 0 : 1),
      collections: results,
    }, null, 2));
    if (mismatches > 0 || !syntheticBranchExists) process.exitCode = 2;
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error) => {
  console.error(`[normalized-reconciliation] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
