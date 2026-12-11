import { Hono } from 'hono';
import { SCHEMA_VERSION, toUtcIso } from './defaults.js';
import { jsonError, securityHeadersMiddleware, type RouteDeps } from './middleware.js';
import { createAnchorRoutes } from './routes/anchor.js';
import { createAuthRoutes } from './routes/auth.js';
import { createConfigRoutes } from './routes/config.js';
import { runScheduledCleanup, type CronCleanupStats } from './routes/cron.js';
import { createDeviceRoutes } from './routes/devices.js';
import { createGroupRoutes } from './routes/groups.js';
import { createIngestRoutes } from './routes/ingest.js';
import { createMemberRoutes } from './routes/members.js';
import { createPersonRoutes } from './routes/persons.js';
import { createProfileRoutes } from './routes/profile.js';
import { createWindowRoutes } from './routes/windows.js';
import type { Env } from './types.js';

export { runScheduledCleanup, type CronCleanupStats };

export interface AppOptions {
  now?: () => Date;
  fetchImpl?: typeof fetch;
}

export function createApp(options: AppOptions = {}) {
  const deps: RouteDeps = {
    getNow: options.now ?? (() => new Date()),
    fetchImpl: options.fetchImpl ?? fetch,
  };

  const app = new Hono<{ Bindings: Env }>();

  app.use('*', securityHeadersMiddleware);

  app.onError((err, c) => {
    console.error('Unhandled hub error:', err);
    return jsonError(c, 500, 'internal_error', 'Internal server error');
  });

  app.get('/v1/health', (c) => {
    return c.json({
      ok: true,
      service: 'agy-fairshare-hub',
      version: SCHEMA_VERSION,
      server_time_utc: toUtcIso(deps.getNow()),
    });
  });

  app.route('/', createAuthRoutes(deps));
  app.route('/', createIngestRoutes(deps));
  app.route('/', createAnchorRoutes(deps));
  app.route('/', createGroupRoutes(deps));
  app.route('/', createPersonRoutes(deps));
  app.route('/', createMemberRoutes(deps));
  app.route('/', createDeviceRoutes(deps));
  app.route('/', createProfileRoutes(deps));
  app.route('/', createConfigRoutes(deps));
  app.route('/', createWindowRoutes(deps));

  app.all('/v1/*', (c) => {
    return jsonError(c, 404, 'not_found', `Route not found: ${c.req.method} ${c.req.path}`);
  });

  app.all('*', async (c) => {
    if (c.env.ASSETS) {
      return c.env.ASSETS.fetch(c.req.raw);
    }
    return c.text('Not Found', 404);
  });

  return app;
}
