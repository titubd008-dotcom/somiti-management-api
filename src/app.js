import cors from 'cors';
import express from 'express';
import helmet from 'helmet';

import { requireFirebaseAuth } from './firebase-auth.js';
import { errorHandler } from './errors.js';
import { createApiRouter } from './routes.js';

export function createApp({
  firebaseAuth,
  models,
  mongooseInstance,
  allowedOrigins = [],
  minimumAppVersion,
  deviceIdentitySecret,
  rateLimitPerMinute,
}) {
  const app = express();
  app.disable('x-powered-by');
  app.use(helmet());
  app.use(cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
      return callback(new Error('Origin is not allowed by CORS.'));
    },
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Authorization', 'Content-Type', 'Idempotency-Key', 'X-Device-Code', 'X-App-Version',
    ],
    maxAge: 600,
  }));
  app.use(express.json({ limit: '256kb', strict: true }));

  app.get('/health', (_request, response) => response.json({ status: 'ok' }));
  app.get('/ready', (_request, response) => {
    const ready = mongooseInstance.connection.readyState === 1;
    return response.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'not_ready',
    });
  });

  app.use('/v1', requireFirebaseAuth(firebaseAuth), createApiRouter({
    models,
    mongooseInstance,
    minimumAppVersion,
    deviceIdentitySecret,
    rateLimitPerMinute,
  }));
  app.use((_request, _response, next) => {
    next(Object.assign(new Error('Route not found.'), { status: 404, code: 'NOT_FOUND' }));
  });
  app.use((error, request, response, next) => {
    if (error.status === 404 && error.code === 'NOT_FOUND') {
      return response.status(404).json({
        error: { code: 'NOT_FOUND', message: 'The requested route does not exist.' },
      });
    }
    return errorHandler(error, request, response, next);
  });
  return app;
}

