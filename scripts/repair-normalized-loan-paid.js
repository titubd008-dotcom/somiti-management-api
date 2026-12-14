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

function totalByLoan(rows, amountField) {
  const totals = new Map();
  for (const row of rows) {
    const loanId = String(row.loan_id);
    totals.set(loanId, (totals.get(loanId) ?? 0n) + paise(row[amountField]));
  }
  return totals;
}

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const backupPath = args.find((argument) => argument !== '--apply');
  if (!backupPath) {
    throw new Error('Usage: npm run repair:normalized-loan-paid -- <backup.json> [--apply]');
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

  const loans = Array.isArray(tables.loans) ? tables.loans : [];
  const installments = Array.isArray(tables.loan_installments)
    ? tables.loan_installments
    : [];
  const ledger = Array.isArray(tables.loan_payment_ledger)
    ? tables.loan_payment_ledger
    : [];
  const installmentPaid = totalByLoan(installments, 'paid_amount');
  const ledgerPaid = totalByLoan(ledger, 'amount');
  const entries = loans.map((row) => {
    const loanId = String(row.id);
    const derivedPaid = installmentPaid.get(loanId) ?? paise(row.paid_amount ?? 0);
    if (derivedPaid !== (ledgerPaid.get(loanId) ?? 0n)) {
      throw new Error('Source loan installments and payment ledger do not reconcile.');
    }
    const totalPayable = paise(row.total_payable) > 0n
      ? paise(row.total_payable)
      : paise(row.loan_amount);
    const outstanding = paise(row.outstanding_principal);
    if (derivedPaid + outstanding !== totalPayable) {
      throw new Error('Source loan paid and outstanding amounts do not equal total payable.');
    }
    return {
      _id: uuidFrom(row.uuid ?? `loan:${row.id}`),
      sourcePaidPaise: paise(row.paid_amount ?? 0),
      derivedPaidPaise: derivedPaid,
      totalPayablePaise: totalPayable,
      outstandingPaise: outstanding,
    };
  });

  await mongoose.connect(requiredEnvironment('MONGODB_URI'), {
    dbName: requiredEnvironment('MONGODB_DB'),
    serverSelectionTimeoutMS: 10000,
  });
  try {
    const db = mongoose.connection.db;
    const collection = db.collection('loans');
    const changes = [];
    let currentTotalPaise = 0n;
    let derivedTotalPaise = 0n;
    for (const entry of entries) {
      const current = await collection.findOne(
        { _id: entry._id, societyCode },
        { projection: { paidPaise: 1, totalPayablePaise: 1, outstandingPaise: 1 } },
      );
      if (!current) throw new Error('A source loan is missing from MongoDB.');
      const currentPaid = asBigInt(current.paidPaise);
      if (asBigInt(current.totalPayablePaise) !== entry.totalPayablePaise ||
          asBigInt(current.outstandingPaise) !== entry.outstandingPaise) {
        throw new Error('A loan total or outstanding balance differs from the source snapshot.');
      }
      if (currentPaid !== entry.sourcePaidPaise &&
          currentPaid !== entry.derivedPaidPaise) {
        throw new Error('A loan paid balance changed since the source snapshot.');
      }
      currentTotalPaise += currentPaid;
      derivedTotalPaise += entry.derivedPaidPaise;
      if (currentPaid !== entry.derivedPaidPaise) {
        changes.push({ ...entry, currentPaidPaise: currentPaid });
      }
    }

    if (apply && changes.length > 0) {
      const correctionId = `loan-paid-v1:${societyCode}:${path.basename(absolutePath)}`;
      const session = await mongoose.startSession();
      try {
        await session.withTransaction(async () => {
          const correction = await db.collection('migration_normalized_corrections')
            .findOne({ _id: correctionId }, { session });
          if (correction) {
            throw new Error('This correction is already recorded; rerun reconciliation.');
          }
          for (const entry of changes) {
            const current = await collection.findOne(
              { _id: entry._id, societyCode },
              { session, projection: { paidPaise: 1 } },
            );
            if (!current || asBigInt(current.paidPaise) !== entry.currentPaidPaise) {
              throw new Error('A loan changed during correction; no changes were committed.');
            }
            const result = await collection.updateOne(
              { _id: entry._id, societyCode },
              { $set: { paidPaise: entry.derivedPaidPaise } },
              { session },
            );
            if (result.modifiedCount !== 1) {
              throw new Error('A loan correction did not update exactly one record.');
            }
          }
          await db.collection('migration_normalized_corrections').insertOne({
            _id: correctionId,
            societyCode,
            backupId: path.basename(absolutePath),
            collection: 'loans',
            field: 'paidPaise',
            changedCount: changes.length,
            previousTotalPaise: currentTotalPaise.toString(),
            correctedTotalPaise: derivedTotalPaise.toString(),
            completedAt: new Date(),
          }, { session });
        });
      } finally {
        await session.endSession();
      }
    }

    console.log(JSON.stringify({
      status: changes.length === 0 ? 'matched' : apply ? 'corrected' : 'correction_required',
      applied: apply && changes.length > 0,
      societyCode,
      backupId: path.basename(absolutePath),
      loanCount: entries.length,
      changedCount: changes.length,
      currentPaidPaise: currentTotalPaise.toString(),
      derivedPaidPaise: derivedTotalPaise.toString(),
      correctionRequiresReplicaSet: changes.length > 0,
    }, null, 2));
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error) => {
  console.error(`[loan-paid-repair] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
