import { createApp, runScheduledCleanup } from './app.js';
import type { Env } from './types.js';
import { syncUpstreamModelPrices } from './upstreamPrices.js';

const app = createApp();

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> {
    return app.fetch(request, env, ctx);
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const nowMs = controller.scheduledTime || Date.now();
    ctx.waitUntil(
      Promise.allSettled([
        runScheduledCleanup(env.DB, nowMs),
        syncUpstreamModelPrices(env.DB, {
          nowMs,
          fetchImpl: env.UPSTREAM_PRICE_SYNC_FETCH,
        }),
      ]),
    );
  },
};
