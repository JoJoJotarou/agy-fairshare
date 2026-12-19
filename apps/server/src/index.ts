import { createApp, runScheduledCleanup } from './app.js';
import { repriceActiveGroupsUnpricedEvents } from './reprice.js';
import type { Env, UpstreamPriceCatalog } from './types.js';
import { syncUpstreamModelPrices } from './upstreamPrices.js';

const app = createApp();

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> {
    return app.fetch(request, env, ctx);
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const nowMs = controller.scheduledTime || Date.now();
    ctx.waitUntil(
      (async () => {
        let cleanupCalls = 40;
        try {
          const stats = await runScheduledCleanup(env.DB, nowMs);
          cleanupCalls = stats?.d1_calls ?? 40;
        } catch (err) {
          console.error('runScheduledCleanup error:', err);
        }

        let syncCalls = 3;
        let catalog: UpstreamPriceCatalog | null = null;
        try {
          const syncRes = await syncUpstreamModelPrices(env.DB, {
            nowMs,
            fetchImpl: env.UPSTREAM_PRICE_SYNC_FETCH,
          });
          syncCalls = syncRes?.d1Calls ?? 3;
          catalog = syncRes?.catalog ?? null;
        } catch (err) {
          console.error('syncUpstreamModelPrices error:', err);
        }

        const remainingBudget = 46 - cleanupCalls - syncCalls;
        if (catalog && remainingBudget >= 8) {
          try {
            await repriceActiveGroupsUnpricedEvents(env.DB, {
              nowMs,
              upstreamCatalog: catalog,
              maxD1Calls: remainingBudget,
            });
          } catch (err) {
            console.error('repriceActiveGroupsUnpricedEvents error:', err);
          }
        }
      })(),
    );
  },
};
