import 'dotenv/config';
import { applicationDefault, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

async function main() {
  if (getApps().length === 0) {
    initializeApp({
      credential: applicationDefault(),
      projectId: required('FIREBASE_PROJECT_ID'),
    });
  }
  const users = [];
  let pageToken;
  do {
    const page = await getAuth().listUsers(1000, pageToken);
    for (const user of page.users) {
      users.push({
        uid: user.uid,
        displayName: user.displayName ?? null,
        emailMasked: user.email
          ? `${String(user.email).slice(0, 2)}***@${String(user.email).split('@')[1] ?? 'hidden'}`
          : null,
        disabled: user.disabled,
        currentClaims: user.customClaims ?? {},
      });
    }
    pageToken = page.pageToken;
  } while (pageToken);

  console.log(JSON.stringify({
    status: 'users_listed',
    userCount: users.length,
    users,
  }, null, 2));
}

main().catch((error) => {
  console.error(`[claims-list] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
