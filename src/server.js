import 'dotenv/config';

import { applicationDefault, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import mongoose from 'mongoose';

import { createApp } from './app.js';
import { apiModels } from './models.js';

function requiredEnvironment(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

async function start() {
  const firebaseProjectId = requiredEnvironment('FIREBASE_PROJECT_ID');
  const mongoUri = requiredEnvironment('MONGODB_URI');
  const mongoDb = requiredEnvironment('MONGODB_DB');
  const minimumAppVersion = requiredEnvironment('MIN_APP_VERSION');
  const deviceIdentitySecret = requiredEnvironment('DEVICE_ID_HMAC_SECRET');
  if (Buffer.byteLength(deviceIdentitySecret, 'utf8') < 32) {
    throw new Error('DEVICE_ID_HMAC_SECRET must contain at least 32 UTF-8 bytes.');
  }
  const rateLimitPerMinute = Number.parseInt(process.env.API_RATE_LIMIT_PER_MINUTE ?? '120', 10);
  if (!Number.isSafeInteger(rateLimitPerMinute) || rateLimitPerMinute < 1) {
    throw new Error('API_RATE_LIMIT_PER_MINUTE must be a positive integer.');
  }
  const port = Number.parseInt(process.env.PORT ?? '3000', 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be a valid TCP port.');
  }

  if (getApps().length === 0) {
    initializeApp({
      credential: applicationDefault(),
      projectId: firebaseProjectId,
    });
  }

  await mongoose.connect(mongoUri, {
    dbName: mongoDb,
    serverSelectionTimeoutMS: 10000,
    autoIndex: process.env.NODE_ENV !== 'production',
  });

  if (process.env.NODE_ENV === 'production') {
    try {
      await apiModels.LoanScheme.collection.dropIndex(
        'loan_schemes_society_name_uq',
      );
    } catch (error) {
      if (error?.code !== 27) throw error;
    }
  }

  await Promise.all(Object.values(apiModels).map((model) => model.createIndexes()));

  const allowedOrigins = (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  const app = createApp({
    firebaseAuth: getAuth(),
    models: apiModels,
    mongooseInstance: mongoose,
    allowedOrigins,
    minimumAppVersion,
    deviceIdentitySecret,
    rateLimitPerMinute,
  });
  const server = app.listen(port, () => {
    console.info(`[api] listening on port ${port}`);
  });

  const shutdown = async (signal) => {
    console.info(`[api] received ${signal}; shutting down`);
    server.close(async () => {
      await mongoose.disconnect();
      process.exit(0);
    });
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

start().catch((error) => {
  console.error('[api] startup failed', error);
  process.exitCode = 1;
});

