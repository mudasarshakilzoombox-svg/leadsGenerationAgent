import { RequestMethod } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { type ApiEnv, initSentry } from '@lga/core';
import { Logger } from 'nestjs-pino';
import { mountBullBoard } from './admin/bull-board.js';
import { mountApiDocs } from './openapi/serve.js';

import { API_PREFIX } from './api-prefix.js';

export { API_PREFIX };

/** HTTP-level setup shared by main.ts and tests, so tests exercise the real pipeline. */
export function configureApp(app: NestExpressApplication, env: ApiEnv): void {
  // Error tracking first, so start-up failures after this point are reported (off without a DSN).
  initSentry('api', env);

  app.useLogger(app.get(Logger));
  app.flushLogs();

  // Only nginx on the private network may set X-Forwarded-* (client IP for rate limits and logs).
  app.set('trust proxy', env.TRUST_PROXY);
  app.disable('x-powered-by');
  app.disable('etag');

  // Body limits (docs/architecture/03-api.md). CSV uploads will stream through a dedicated route.
  // Webhook signatures cover the exact bytes, so those bodies are never parsed (ADR-0069).
  app.useBodyParser('raw', {
    limit: '256kb',
    type: (req: { url?: string }) => (req.url ?? '').startsWith('/webhooks/'),
  });
  app.useBodyParser('json', { limit: '1mb' });
  app.useBodyParser('urlencoded', { limit: '64kb', extended: false });

  // Health endpoints stay unversioned for load balancers and uptime monitors; so do unsubscribe links
  // and provider webhooks.
  app.setGlobalPrefix(API_PREFIX, {
    exclude: [
      { path: 'health/live', method: RequestMethod.GET },
      { path: 'health/ready', method: RequestMethod.GET },
      // Unsubscribe links sit at /u/:token on the links domain and the app host (ADR-0062).
      { path: 'u/:token', method: RequestMethod.GET },
      { path: 'u/:token', method: RequestMethod.POST },
      { path: 'webhooks/stripe', method: RequestMethod.POST },
    ],
  });

  // Queue dashboard (Super Admin + IP allowlist), registered before Nest's own routes.
  mountBullBoard(app, env);
  // OpenAPI from the shared contracts at /api/docs, outside production (03-api §1).
  mountApiDocs(app, env);

  app.enableShutdownHooks();
}
