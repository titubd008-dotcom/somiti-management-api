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

function repairText(value) {
  if (typeof value !== 'string') return value;
  if (!value.includes('Ã') && !value.includes('�')) return value;
  try {
    const decoded = Buffer.from(value, 'latin1').toString('utf8');
    return decoded.includes('�') ? value : decoded;
  } catch {
    return value;
  }
}

function dateFrom(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  if (Number.isFinite(number) && number > 0) {
    return new Date(number > 100000000000 ? number : number * 1000);
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function paise(value) {
  if (value === null || value === undefined || value === '') return 0n;
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error(`Invalid money value: ${value}`);
  return BigInt(Math.round(number * 100));
}

const LEGACY_IMPORT_TIMESTAMP = new Date(1);

async function replaceMany(collection, rows) {
  if (rows.length === 0) return 0;
  for (let offset = 0; offset < rows.length; offset += 500) {
    await collection.bulkWrite(rows.slice(offset, offset + 500).map((row) => ({
      replaceOne: {
        filter: { _id: row._id },
        replacement: {
          ...row,
          createdAt: row.createdAt ?? row.updatedAt ?? LEGACY_IMPORT_TIMESTAMP,
          updatedAt: row.updatedAt ?? row.createdAt ?? LEGACY_IMPORT_TIMESTAMP,
        },
        upsert: true,
      },
    })), { ordered: false });
  }
  return rows.length;
}

async function main() {
  const backupPath = process.argv[2];
  if (!backupPath) throw new Error('Usage: npm run migrate:normalized-extra -- <backup.json>');
  const absolutePath = path.resolve(backupPath);
  const backup = JSON.parse((await fs.readFile(absolutePath)).toString('utf8'));
  const tables = backup.tables;
  if (!tables || typeof tables !== 'object') throw new Error('Invalid backup: tables missing');
  const settingsRows = Array.isArray(tables.society_settings) ? tables.society_settings : [];
  const settings = settingsRows.length === 1 ? settingsRows[0] : null;
  const societyCode = String(backup.societyCode ?? settings?.society_code ?? '').trim().toUpperCase();
  const societyName = repairText(String(backup.societyName ?? settings?.society_name ?? '').trim());
  if (!societyCode || !societyName) throw new Error('Missing society identity');

  await mongoose.connect(required('MONGODB_URI'), {
    dbName: required('MONGODB_DB'),
    serverSelectionTimeoutMS: 10000,
  });
  const db = mongoose.connection.db;
  const branchUuid = uuidFrom(`society:${societyCode}:default`);
  await db.collection('branches').updateOne(
    { _id: branchUuid },
    { $setOnInsert: { societyCode, branchCode: societyCode.slice(0, 8) || 'BR1', branchName: societyName, status: 'active', createdAt: new Date() } },
    { upsert: true },
  );

  const memberUuidById = new Map();
  for (const row of Array.isArray(tables.members) ? tables.members : []) {
    memberUuidById.set(String(row.id), uuidFrom(row.uuid ?? `member:${row.id}`));
  }

  const loanSchemes = (Array.isArray(tables.loan_schemes) ? tables.loan_schemes : []).map((row) => ({
    _id: uuidFrom(row.uuid ?? `loan-scheme:${row.id}`),
    societyCode,
    schemeName: repairText(String(row.scheme_name).trim()),
    serviceChargeRatePercent: Number(row.service_charge_rate_percent ?? 0),
    rateMethod: row.rate_method === 'declining' ? 'declining' : 'flat',
    maxDurationMonths: Number(row.max_duration_months) || 1,
    minPrincipalPaise: row.min_loan_amount == null ? null : paise(row.min_loan_amount),
    maxPrincipalPaise: row.max_loan_amount == null ? null : paise(row.max_loan_amount),
    status: row.status === 'inactive' ? 'inactive' : 'active',
    legacyId: Number(row.id),
    createdByUid: row.created_by ?? 'legacy-migration',
  }));

  const fdrAccounts = (Array.isArray(tables.fdr_accounts) ? tables.fdr_accounts : []).map((row) => {
    const memberUuid = memberUuidById.get(String(row.member_id));
    if (!memberUuid) throw new Error(`FDR ${row.id} references unknown member ${row.member_id}`);
    return {
      _id: uuidFrom(row.uuid ?? `fdr:${row.id}`),
      societyCode,
      branchUuid,
      memberUuid,
      accountNumber: String(row.fdr_account_number).trim(),
      principalPaise: paise(row.principal_amount),
      maturityAmountPaise: paise(row.maturity_amount),
      startDate: dateFrom(row.start_date) ?? new Date(0),
      maturityDate: dateFrom(row.maturity_date) ?? new Date(0),
      durationMonths: Number(row.duration_months) || 1,
      profitRatePercent: Number(row.profit_rate_percent ?? 0),
      fdrStatus: ['active', 'matured', 'renewed', 'closed'].includes(row.fdr_status) ? row.fdr_status : 'active',
      legacyId: Number(row.id),
      createdByUid: row.created_by ?? 'legacy-migration',
      updatedByUid: row.updated_by ?? row.created_by ?? 'legacy-migration',
      version: Number.isSafeInteger(row.version) ? row.version : 1,
      deletedAt: row.status === 'deleted' ? new Date() : null,
    };
  });

  const dailyCollections = (Array.isArray(tables.daily_collections) ? tables.daily_collections : []).map((row) => {
    const memberUuid = memberUuidById.get(String(row.member_id));
    if (!memberUuid) throw new Error(`Daily collection ${row.id} references unknown member ${row.member_id}`);
    const savingsPaise = paise(row.savings_amount);
    const dpsPaise = paise(row.dps_amount);
    const loanPaise = paise(row.loan_installment_amount);
    return {
      _id: uuidFrom(row.uuid ?? `daily-collection:${row.id}`),
      societyCode,
      branchUuid,
      memberUuid,
      receiptNumber: String(row.receipt_number).trim(),
      collectionDate: dateFrom(row.collection_date) ?? new Date(0),
      collectionTime: /^\d{2}:\d{2}:\d{2}$/.test(row.collection_time ?? '') ? row.collection_time : '00:00:00',
      savingsPaise,
      dpsPaise,
      loanInstallmentPaise: loanPaise,
      totalPaise: savingsPaise + dpsPaise + loanPaise,
      transactionStatus: ['posted', 'voided', 'reversed', 'cancelled'].includes(row.transaction_status) ? row.transaction_status : 'posted',
      deviceCode: String(row.device_id ?? 'legacy-migration').slice(0, 128),
      legacyId: Number(row.id),
      createdByUid: row.created_by ?? 'legacy-migration',
    };
  });

  const holidays = (Array.isArray(tables.collection_holidays) ? tables.collection_holidays : []).map((row) => ({
    _id: uuidFrom(`collection-holiday:${row.id}`),
    societyCode,
    branchUuid,
    holidayDate: dateFrom(row.holiday_date) ?? new Date(0),
    title: repairText(String(row.title ?? '').trim()) || `Holiday ${row.id}`,
    status: row.status === 'inactive' ? 'inactive' : 'active',
    legacyId: Number(row.id),
    createdByUid: row.created_by ?? 'legacy-migration',
  }));

  const centralLedger = (Array.isArray(tables.central_collection_ledger) ? tables.central_collection_ledger : []).map((row) => {
    const memberUuid = row.member_id == null ? null : memberUuidById.get(String(row.member_id));
    if (row.member_id != null && !memberUuid) throw new Error(`Central ledger ${row.id} references unknown member ${row.member_id}`);
    return {
      _id: uuidFrom(`central-collection:${row.id}`),
      societyCode,
      branchUuid,
      transactionId: String(row.transaction_id).trim(),
      businessDate: dateFrom(row.business_date) ?? new Date(0),
      transactionTime: /^\d{2}:\d{2}:\d{2}$/.test(row.transaction_time ?? '') ? row.transaction_time : '00:00:00',
      memberUuid: memberUuid ?? undefined,
      memberName: repairText(row.member_name ?? null),
      collectionType: String(row.collection_type).trim(),
      sourceModule: String(row.source_module).trim(),
      referenceId: row.reference_id == null ? undefined : String(row.reference_id),
      amountPaise: paise(row.amount),
      collectorName: repairText(row.collector_name ?? null),
      paymentMethod: String(row.payment_method ?? 'cash').trim(),
      notes: repairText(row.notes ?? null),
      transactionStatus: ['posted', 'voided', 'reversed', 'cancelled'].includes(row.transaction_status) ? row.transaction_status : 'posted',
      reversalOfTransactionId: row.reversal_of_id == null ? undefined : String(row.reversal_of_id),
      deviceCode: String(row.device_id ?? 'legacy-migration').slice(0, 128),
      legacyId: Number(row.id),
    };
  });

  const memberRiskStatus = (Array.isArray(tables.member_risk_status) ? tables.member_risk_status : []).map((row) => {
    const memberUuid = memberUuidById.get(String(row.member_id));
    if (!memberUuid) throw new Error(`Member risk ${row.member_id} references unknown member`);
    const statusCode = ['normal', 'low_risk', 'medium_risk', 'high_risk', 'critical'].includes(row.status_code)
      ? row.status_code
      : 'normal';
    return {
      _id: memberUuid,
      societyCode,
      branchUuid,
      memberUuid,
      statusCode,
      overdueInstallments: Number(row.overdue_installments) || 0,
      manualOverride: Number(row.manual_override) === 1,
      updatedByUid: row.updated_by ?? null,
      legacyMemberId: Number(row.member_id),
    };
  });

  const cashMovements = (Array.isArray(tables.cash_movements) ? tables.cash_movements : []).map((row) => {
    const memberUuid = row.member_id == null ? null : memberUuidById.get(String(row.member_id));
    if (row.member_id != null && !memberUuid) throw new Error(`Cash movement ${row.id} references unknown member ${row.member_id}`);
    return {
      _id: uuidFrom(`cash-movement:${row.id}`),
      societyCode,
      branchUuid,
      memberUuid,
      movementType: row.movement_type === 'out' ? 'out' : 'in',
      category: repairText(String(row.category).trim()),
      amountPaise: paise(row.amount),
      movementDate: dateFrom(row.movement_date) ?? new Date(0),
      description: repairText(row.description ?? null),
      sourceTable: String(row.source_table).trim(),
      sourceRecord: String(row.source_record).trim(),
      status: ['posted', 'voided', 'reversed'].includes(row.status) ? row.status : 'posted',
      legacyId: Number(row.id),
      createdByUid: row.user_id == null ? 'legacy-migration' : `legacy-user:${row.user_id}`,
    };
  });

  const auditLogs = (Array.isArray(tables.audit_logs) ? tables.audit_logs : []).map((row) => ({
    _id: uuidFrom(row.uuid ?? `legacy-audit:${row.id}`),
    societyCode,
    branchUuid,
    operationId: uuidFrom(`legacy-audit-operation:${row.id}`),
    action: repairText(String(row.action).trim()).slice(0, 80),
    entityType: String(row.target_table ?? 'legacy').trim().slice(0, 40),
    entityUuid: uuidFrom(row.uuid ?? `legacy-audit:${row.id}`),
    actorUid: row.user_id == null ? 'legacy-migration' : `legacy-user:${row.user_id}`,
    actorRole: 'legacy',
    deviceCode: String(row.device_id ?? 'legacy-migration').slice(0, 128),
    details: {
      legacyId: Number(row.id),
      userName: repairText(row.user_name ?? null),
      targetRecord: repairText(row.target_record ?? null),
      oldValueJson: row.old_value_json ?? null,
      newValueJson: row.new_value_json ?? null,
      actionDate: dateFrom(row.action_date),
      actionTime: row.action_time ?? null,
    },
  }));

  const syncQueueConflicts = (Array.isArray(tables.sync_queue) ? tables.sync_queue : []).map((row) => ({
    _id: Number(row.id),
    societyCode,
    branchUuid,
    entityType: String(row.entity_type).trim(),
    entityUuid: String(row.entity_uuid).trim(),
    operation: String(row.operation).trim(),
    attemptCount: Number(row.attempt_count) || 0,
    nextAttemptAt: dateFrom(row.next_attempt_at),
    syncStatus: String(row.sync_status).trim(),
    lastError: repairText(row.last_error ?? null),
    deviceCode: String(row.device_id ?? 'legacy-migration').slice(0, 128),
  }));

  const transactionSequences = (Array.isArray(tables.transaction_sequence) ? tables.transaction_sequence : []).map((row) => ({
    _id: societyCode,
    societyCode,
    branchUuid,
    nextValue: Number(row.next_value) || 1,
    legacyId: Number(row.id),
  }));

  const counts = {
    loanSchemes: await replaceMany(db.collection('loanSchemes'), loanSchemes),
    fdrAccounts: await replaceMany(db.collection('fdrAccounts'), fdrAccounts),
    dailyCollections: await replaceMany(db.collection('dailyCollections'), dailyCollections),
    collectionHolidays: await replaceMany(db.collection('collectionHolidays'), holidays),
    centralCollectionLedger: await replaceMany(db.collection('centralCollectionLedger'), centralLedger),
    memberRiskStatus: await replaceMany(db.collection('memberRiskStatus'), memberRiskStatus),
    cashMovements: await replaceMany(db.collection('cashMovements'), cashMovements),
    legacyAuditLogs: await replaceMany(db.collection('auditLogs'), auditLogs),
    legacySyncQueueConflicts: await replaceMany(db.collection('legacySyncQueueConflicts'), syncQueueConflicts),
    transactionSequences: await replaceMany(db.collection('transactionSequences'), transactionSequences),
  };
  await db.collection('migration_normalized_extra_runs').replaceOne(
    { backupId: path.basename(absolutePath) },
    { backupId: path.basename(absolutePath), societyCode, status: 'completed', completedAt: new Date(), counts },
    { upsert: true },
  );
  console.log(JSON.stringify({ status: 'completed', societyCode, counts }, null, 2));
  await mongoose.disconnect();
}

main().catch((error) => {
  console.error(`[normalized-extra-migration] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
