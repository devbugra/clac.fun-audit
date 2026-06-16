// Load .env before any other import so module-level process.env reads
// (e.g. config/monad.config.ts) see the values during local dev.
// On Render the env vars are set by the platform, so dotenv is a no-op there.
import 'dotenv/config';

import { NestFactory } from '@nestjs/core';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { ValidationPipe } from '@nestjs/common';
import helmet from 'helmet';
import { join } from 'path';
import { mkdirSync } from 'fs';
import express from 'express';
import { AppModule } from './app.module';

// The on-chain indexer talks to a rate-limited public RPC; a transient
// subscribe/read rejection there must never take the whole API process down.
// Log it loudly instead of letting Node exit on an unhandled rejection
// (the default on Node 22). The real fix lives in the indexer, but this is the
// backstop that keeps the HTTP/WS API serving when the RPC misbehaves.
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason);
});

/** NestJS bootstrap — clac.fun API. */
async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  const uploadsDir = join(process.cwd(), 'uploads');
  mkdirSync(uploadsDir, { recursive: true });

  app.use(
    helmet({
      // Upload gorselleri frontend tarafinda farkli origin'den de render edilebilsin.
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidUnknownValues: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );
  const allowedOrigins = (process.env.CORS_ORIGINS || 'https://clac.fun')
    .split(',')
    .map((o) => o.trim().replace(/\/$/, ''))
    .filter(Boolean);
  console.log('[cors] allowedOrigins =', allowedOrigins);

  app.enableCors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      // Normalize trailing slash before comparison so a typo in env var
      // (e.g. `https://clac.fun/`) doesn't silently block every request.
      const normalized = origin.replace(/\/$/, '');
      if (allowedOrigins.includes(normalized)) return callback(null, true);
      // Reject by returning false rather than throwing — throwing causes
      // express-cors to omit all CORS response headers, including
      // Access-Control-Allow-Origin, which produces the cryptic browser
      // error "No 'Access-Control-Allow-Origin' header is present".
      console.warn('[cors] blocked origin:', origin);
      callback(null, false);
    },
    credentials: true,
    // Admin panel requests carry an `x-admin-password` header; browsers
    // send a preflight OPTIONS for any custom header so we must whitelist
    // it explicitly (default would mirror Access-Control-Request-Headers,
    // but being explicit avoids ambiguity behind proxies / CDNs).
    allowedHeaders: ['Content-Type', 'Authorization', 'x-admin-password'],
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  });
  app.use('/uploads', express.static(uploadsDir));
  app.useWebSocketAdapter(new IoAdapter(app));
  app.setGlobalPrefix('api');

  await app.listen(process.env.PORT ?? 3001);
  console.log('clac.fun backend running on http://localhost:3001');
}
bootstrap();
