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

function repairText(value) {
  if (typeof value !== 'string') return value;
  if (!value.includes('Ã') && !value.includes('à¦') && !value.includes('�')) return value;
  try {
    const decoded = Buffer.from(value, 'latin1').toString('utf8');
    if (!decoded.includes('�') && decoded !== value) return decoded;
  } catch {}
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

function dateFrom(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'string') {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return new Date(number > 100000000000 ? number : number * 1000);
}

function paise(value) {
  if (value === null || value === undefined || value === '') return 0n;
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error(`Invalid money value: ${value}`);
  return BigInt(Math.round(number * 100));
}

function canonicalHash(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

const LEGACY_IMPORT_TIMESTAMP = new Date(1);

async function replaceMany(collection, rows) {
  if (rows.length === 0) return 0;
  for (let offset = 0; offset < rows.length; offset += 500) {
    const operations = rows.slice(offset, offset + 500).map((row) => ({
      replaceOne: {
        filter: { _id: row._id },
        replacement: {
          ...row,
          createdAt: row.createdAt ?? row.updatedAt ?? LEGACY_IMPORT_TIMESTAMP,
          updatedAt: row.updatedAt ?? row.createdAt ?? LEGACY_IMPORT_TIMESTAMP,
        },
        upsert: true,
      },
    }));
    await collection.bulkWrite(operations, { ordered: false });
  }
  return rows.length;
}

async function main() {
  const backupPath = process.argv[2];
  if (!backupPath) throw new Error('Usage: npm run migrate:normalized -- <backup.json>');
  const absolutePath = path.resolve(backupPath);
  const backup = JSON.parse((await fs.readFile(absolutePath)).toString('utf8'));
  const tables = backup.tables;
  if (!tables || typeof tables !== 'object') throw new Error('Invalid backup: tables missing');

  const societySettingsRows = Array.isArray(tables.society_settings) ? tables.society_settings : [];
  const societySettings = societySettingsRows.length === 1 ? societySettingsRows[0] : null;
  const societyCode = String(backup.societyCode ?? societySettings?.society_code ?? '').trim().toUpperCase();
  const societyName = repairText(String(backup.societyName ?? societySettings?.society_name ?? '').trim());
  if (!societyCode || !societyName) throw new Error('Missing society identity');

  await mongoose.connect(required('MONGODB_URI'), {
    dbName: required('MONGODB_DB'),
    serverSelectionTimeoutMS: 10000,
  });
  const db = mongoose.connection.db;
  const branchUuid = uuidFrom(`society:${societyCode}:default`);
  await db.collection('branches').replaceOne(
    { _id: branchUuid },
    {
      _id: branchUuid,
      societyCode,
      branchCode: societyCode.slice(0, 8) || 'BR1',
      branchName: societyName,
      status: 'active',
      createdAt: new Date(),
    },
    { upsert: true },
  );

  const memberRows = Array.isArray(tables.members) ? tables.members : [];
  const memberUuidById = new Map();
  const members = memberRows.map((row) => {
    const memberUuid = uuidFrom(row.uuid ?? `member:${row.id}`);
    memberUuidById.set(String(row.id), memberUuid);
    return {
      _id: memberUuid,
      societyCode,
      branchUuid,
      memberNumber: String(row.member_number ?? `SOM-${String(row.id).padStart(6, '0')}`).trim(),
      name: repairText(String(row.name ?? '').trim()) || `Member ${row.id}`,
      fatherName: repairText(row.father_name ?? null),
      motherName: repairText(row.mother_name ?? null),
      spouseName: repairText(row.spouse_name ?? null),
      dateOfBirth: dateFrom(row.date_of_birth),
      nid: row.nid ?? null,
      mobile: String(row.mobile ?? '').trim(),
      alternateMobile: row.alternate_mobile ?? null,
      occupation: repairText(row.occupation ?? null),
      address: repairText(row.address ?? null),
      village: repairText(row.village ?? null),
      union: repairText(row.union ?? null),
      upazila: repairText(row.upazila ?? null),
      district: repairText(row.district ?? null),
      joiningDate: dateFrom(row.joining_date, new Date(0)),
      memberCategory: repairText(row.member_category ?? null),
      photoStorageKey: row.photo_path ?? null,
      signatureStorageKey: row.signature_path ?? null,
      memberStatus: ['active', 'inactive', 'suspended', 'closed'].includes(row.member_status)
        ? row.member_status
        : 'active',
      createdByUid: row.created_by ?? 'legacy-migration',
      updatedByUid: row.updated_by ?? row.created_by ?? 'legacy-migration',
      version: Number.isSafeInteger(row.version) ? row.version : 1,
      deletedAt: row.status === 'deleted' ? dateFrom(row.updated_at, new Date()) : null,
    };
  });

  const accountRows = Array.isArray(tables.savings_accounts) ? tables.savings_accounts : [];
  const accountUuidById = new Map();
  const savingsAccounts = accountRows.map((row) => {
    const uuid = uuidFrom(row.uuid ?? `savings-account:${row.id}`);
    accountUuidById.set(String(row.id), uuid);
    const memberUuid = memberUuidById.get(String(row.member_id));
    if (!memberUuid) throw new Error(`Savings account ${row.id} references unknown member ${row.member_id}`);
    return {
      _id: uuid,
      societyCode,
      branchUuid,
      accountNumber: String(row.account_number).trim(),
      memberUuid,
      accountType: repairText(String(row.account_type ?? 'general').trim()) || 'general',
      balancePaise: paise(row.balance),
      openedDate: dateFrom(row.opened_date, new Date(0)),
      closedDate: dateFrom(row.closed_date),
      accountStatus: row.account_status === 'closed' ? 'closed' : 'active',
      createdByUid: row.created_by ?? 'legacy-migration',
      updatedByUid: row.updated_by ?? row.created_by ?? 'legacy-migration',
      version: Number.isSafeInteger(row.version) ? row.version : 1,
      deletedAt: row.status === 'deleted' ? dateFrom(row.updated_at, new Date()) : null,
    };
  });

  const transactionRows = Array.isArray(tables.savings_transactions) ? tables.savings_transactions : [];
  const savingsTransactions = transactionRows.map((row) => {
    const uuid = uuidFrom(row.uuid ?? `savings-transaction:${row.id}`);
    const accountUuid = accountUuidById.get(String(row.account_id));
    const memberUuid = memberUuidById.get(String(row.member_id));
    if (!accountUuid) throw new Error(`Savings transaction ${row.id} references unknown account ${row.account_id}`);
    if (!memberUuid) throw new Error(`Savings transaction ${row.id} references unknown member ${row.member_id}`);
    const raw = JSON.stringify(row);
    return {
      _id: uuid,
      societyCode,
      branchUuid,
      operationId: uuid,
      requestHash: canonicalHash(raw),
      accountUuid,
      memberUuid,
      transactionNumber: String(row.transaction_number ?? `MIG-S-${row.id}`).trim(),
      transactionDate: dateFrom(row.transaction_date, new Date(0)),
      transactionTime: /^\d{2}:\d{2}:\d{2}$/.test(row.transaction_time ?? '')
        ? row.transaction_time
        : '00:00:00',
      amountPaise: paise(row.amount),
      transactionType: row.transaction_type === 'withdrawal' ? 'withdrawal' : 'deposit',
      transactionStatus: ['posted', 'reversal'].includes(row.transaction_status)
        ? row.transaction_status
        : 'posted',
      reversalOfUuid: row.reversal_of_id != null
        ? uuidFrom(`savings-transaction:${row.reversal_of_id}`)
        : null,
      notes: repairText(row.notes ?? null),
      createdByUid: row.created_by ?? 'legacy-migration',
      actorRole: 'admin',
      deviceId: String(row.device_id ?? 'legacy-migration').slice(0, 128),
      clientOccurredAt: dateFrom(row.transaction_date, new Date(0)),
    };
  });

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

  const loanRows = Array.isArray(tables.loans) ? tables.loans : [];
  const loanUuidById = new Map();
  const loans = loanRows.map((row) => {
    const uuid = uuidFrom(row.uuid ?? `loan:${row.id}`);
    loanUuidById.set(String(row.id), uuid);
    const memberUuid = memberUuidById.get(String(row.member_id));
    if (!memberUuid) throw new Error(`Loan ${row.id} references unknown member ${row.member_id}`);
    const principalPaise = paise(row.loan_amount);
    const totalPaise = paise(row.total_payable);
    const disbursedAt = dateFrom(row.distribution_date ?? row.apapproval_date ?? row.approval_date ?? row.application_date, new Date(0));
    return {
      _id: uuid,
      societyCode,
      branchUuid,
      memberUuid,
      operationId: uuid,
      requestHash: canonicalHash(JSON.stringify(row)),
      loanNumber: String(row.loan_number ?? `LN-MIG-${row.id}`).trim(),
      principalPaise,
      totalPayablePaise: totalPaise > 0n ? totalPaise : principalPaise,
      paidPaise: paidPaiseByLoanId.get(String(row.id)) ?? paise(row.paid_amount ?? 0),
      outstandingPaise: paise(row.outstanding_principal),
      disbursedAt,
      loanStatus: ['completed', 'closed'].includes(row.loan_status) ? 'paid' : 'active',
      createdByUid: row.created_by ?? 'legacy-migration',
      updatedByUid: row.updated_by ?? row.created_by ?? 'legacy-migration',
      version: Number.isSafeInteger(row.version) ? row.version : 1,
      deletedAt: row.status === 'deleted' ? dateFrom(row.updated_at, new Date()) : null,
    };
  });

  const installmentUuidById = new Map();
  const installments = installmentRows.map((row) => {
    const uuid = uuidFrom(row.uuid ?? `loan-installment:${row.id}`);
    installmentUuidById.set(String(row.id), uuid);
    const loanUuid = loanUuidById.get(String(row.loan_id));
    if (!loanUuid) throw new Error(`Loan installment ${row.id} references unknown loan ${row.loan_id}`);
    const dueAmount = paise(row.due_amount);
    const paidAmount = paise(row.paid_amount);
    const status = paidAmount >= dueAmount && dueAmount > 0n
      ? 'paid'
      : paidAmount > 0n
        ? 'partial'
        : 'open';
    return {
      _id: uuid,
      societyCode,
      branchUuid,
      loanUuid,
      installmentNumber: Number(row.installment_no) || 1,
      dueDate: dateFrom(row.due_date, new Date(0)),
      dueAmountPaise: dueAmount,
      paidAmountPaise: paidAmount,
      installmentStatus: status,
      createdByUid: row.created_by ?? 'legacy-migration',
    };
  });

  const ledgerRows = Array.isArray(tables.loan_payment_ledger) ? tables.loan_payment_ledger : [];
  const ledger = ledgerRows.map((row, index) => {
    const loanUuid = loanUuidById.get(String(row.loan_id));
    const installmentUuid = installmentUuidById.get(String(row.installment_id));
    if (!loanUuid) throw new Error(`Loan ledger ${row.id ?? index} references unknown loan ${row.loan_id}`);
    if (!installmentUuid) throw new Error(`Loan ledger ${row.id ?? index} references unknown installment ${row.installment_id}`);
    const uuid = uuidFrom(row.transaction_uuid ?? `loan-payment:${row.id ?? index}`);
    return {
      _id: uuid,
      societyCode,
      branchUuid,
      loanUuid,
      installmentUuid,
      operationId: uuid,
      requestHash: canonicalHash(JSON.stringify(row)),
      receiptNumber: `MIG-${String(row.id ?? index + 1).padStart(8, '0')}`,
      entryType: row.status === 'reversed' ? 'reversal' : 'payment',
      amountPaise: paise(row.amount),
      reversalOfUuid: undefined,
      reason: row.notes ? repairText(String(row.notes)) : undefined,
      clientOccurredAt: dateFrom(row.payment_date, dateFrom(row.created_at, new Date(0))),
      createdByUid: 'legacy-migration',
      actorRole: 'admin',
      deviceCode: 'D001',
    };
  });

  const counts = {
    members: await replaceMany(db.collection('members'), members),
    savingsAccounts: await replaceMany(db.collection('savingsAccounts'), savingsAccounts),
    savingsTransactions: await replaceMany(db.collection('savingsTransactions'), savingsTransactions),
    loans: await replaceMany(db.collection('loans'), loans),
    loanInstallments: await replaceMany(db.collection('loanInstallments'), installments),
    loanPaymentLedger: await replaceMany(db.collection('loanPaymentLedger'), ledger),
  };

  await db.collection('migration_normalized_runs').replaceOne(
    { backupId: path.basename(absolutePath) },
    {
      backupId: path.basename(absolutePath),
      societyCode,
      societyName,
      status: 'completed',
      completedAt: new Date(),
      counts,
    },
    { upsert: true },
  );
  console.log(JSON.stringify({ status: 'completed', societyCode, counts }, null, 2));
  await mongoose.disconnect();
}

main().catch((error) => {
  console.error(`[normalized-migration] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
