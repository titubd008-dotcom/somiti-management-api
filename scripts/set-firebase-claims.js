import fs from 'node:fs/promises';
import path from 'node:path';
import 'dotenv/config';
import { applicationDefault, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

const ALLOWED_ROLES = new Set([
  'system_admin',
  'super_admin',
  'admin',
  'manager',
  'collection_officer',
  'accountant',
]);
const PRIVILEGED_ROLES = new Set(['system_admin', 'super_admin']);

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function uuid(value) {
  return typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

async function main() {
  const mappingPath = process.argv[2];
  if (!mappingPath) throw new Error('Usage: npm run claims:set -- <claims.json>');
  const flags = process.argv.slice(3);
  if (flags.some((flag) => flag !== '--confirm-privileged')) {
    throw new Error('Only --confirm-privileged is supported after the claims file path.');
  }
  const confirmPrivileged = flags.includes('--confirm-privileged');
  const mapping = JSON.parse((await fs.readFile(path.resolve(mappingPath))).toString('utf8'));
  if (!Array.isArray(mapping.users)) throw new Error('claims.json must contain { users: [...] }');

  const seenUids = new Set();
  const users = mapping.users.map((user) => {
    if (!user || typeof user !== 'object' || Array.isArray(user) ||
        typeof user.uid !== 'string' || !user.uid.trim()) {
      throw new Error('Each claims user requires uid');
    }
    if (seenUids.has(user.uid)) throw new Error(`Duplicate claims mapping for uid ${user.uid}`);
    seenUids.add(user.uid);
    const societyCode = String(user.societyCode ?? '').trim().toUpperCase();
    const role = String(user.role ?? '').trim().toLowerCase();
    const branchUuids = Array.isArray(user.branchUuids) ? [...new Set(user.branchUuids)] : [];
    const branchCodes = user.branchCodes && typeof user.branchCodes === 'object'
      ? user.branchCodes
      : {};
    if (!societyCode || !role || branchUuids.length === 0 ||
        branchUuids.some((branchUuid) => !uuid(branchUuid))) {
      throw new Error(`Invalid claims mapping for uid ${user.uid}`);
    }
    if (!ALLOWED_ROLES.has(role)) {
      throw new Error(`Unsupported role in claims mapping for uid ${user.uid}`);
    }
    if (PRIVILEGED_ROLES.has(role) && !confirmPrivileged) {
      throw new Error(
        'Privileged roles require --confirm-privileged after independently verifying every UID.',
      );
    }
    for (const branchUuid of branchUuids) {
      if (!/^[A-Z0-9]{1,8}$/.test(branchCodes[branchUuid] ?? '')) {
        throw new Error(`Missing branch code for ${branchUuid}`);
      }
    }
    return { uid: user.uid, societyCode, role, branchUuids, branchCodes };
  });

  if (getApps().length === 0) {
    initializeApp({
      credential: applicationDefault(),
      projectId: required('FIREBASE_PROJECT_ID'),
    });
  }
  const auth = getAuth();
  for (const user of users) {
    await auth.getUser(user.uid);
  }
  const results = [];
  for (const user of users) {
    await auth.setCustomUserClaims(user.uid, {
      societyCode: user.societyCode,
      role: user.role,
      branchUuids: user.branchUuids,
      branchCodes: user.branchCodes,
    });
    results.push({
      uid: user.uid,
      societyCode: user.societyCode,
      role: user.role,
      branchCount: user.branchUuids.length,
    });
  }
  console.log(JSON.stringify({ status: 'completed', usersUpdated: results.length, results }, null, 2));
}

main().catch((error) => {
  console.error(`[claims] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
