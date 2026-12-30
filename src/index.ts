/**
 * === MAIN ENTRY POINT ===
 * Yahan se server start hota hai. Ye sab cheezein connect karta hai:
 * - Config load karo
 * - Redis se connect ho
 * - QuotaTracker banao
 * - SmartRouter banao
 * - API routes register karo
 * - Server start karo
 * 
 * Run karne ke liye: npm run dev (development) ya npm start (production)
 */

import path from "path";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { config } from "./config";
import { QuotaTracker } from "./quota";
import { SmartRouter } from "./router";
import { ActivityLogger } from "./tracking";
import { ContactStore } from "./contacts";
import { MessageStore } from "./messages";
import { registerRoutes } from "./api";

async function main() {
  // ---------- ASCII Art (kyunki kyun nahi) ----------
  // Provider naam config se hi aate hain — naya provider add karo toh banner
  // khud update ho jaata hai. Pehle list hardcoded thi aur stale ho jaati thi.
  const bannerWidth = 42;
  const bannerRow = (text: string) => `  ║${text.padEnd(bannerWidth)}║`;

  // Naam ek line mein na aayein toh agli line pe wrap kar do
  const providerRows: string[] = [];
  let currentRow = "";
  for (const name of config.router.providers.map((p) => p.name.toUpperCase())) {
    const merged = currentRow === "" ? name : `${currentRow} • ${name}`;
    if (merged.length > bannerWidth - 4) {   // 3 space indent + 1 space breathing room
      providerRows.push(bannerRow(`   ${currentRow}`));
      currentRow = name;
    } else {
      currentRow = merged;
    }
  }
  if (currentRow !== "") providerRows.push(bannerRow(`   ${currentRow}`));

  console.log(
    [
      "",
      `  ╔${"═".repeat(bannerWidth)}╗`,
      bannerRow("   📧 MULTI-PROVIDER MAIL SERVER"),
      ...providerRows,
      `  ╚${"═".repeat(bannerWidth)}╝`,
      "",
    ].join("\n")
  );

  // ---------- 1. Fastify App Create ----------
  const app = Fastify({
    logger: {
      level: "info",
      transport: {
        target: "pino-pretty",  // Agar installed nahi hai toh error aayega, optional hai
        options: { colorize: true },
      },
    },
  });

  // ---------- 1b. Empty JSON bodies allowed ----------
  // Fastify's default JSON parser rejects a request that declares
  // "Content-Type: application/json" but sends no body, with a 400
  // FST_ERR_CTP_EMPTY_JSON_BODY ("Bad Request"). DELETE calls legitimately
  // have no body, and most HTTP clients (browser fetch wrappers, axios) set
  // that header on every request — so DELETE /api/contacts/:id and friends
  // would fail before ever reaching their handler.
  //
  // Treat an empty body as {} instead. Malformed JSON still errors as usual,
  // and handlers that need fields keep validating them.
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser<string>(
    "application/json",
    { parseAs: "string" },
    (_request, body, done) => {
      if (typeof body !== "string" || body.trim() === "") return done(null, {});

      try {
        done(null, JSON.parse(body));
      } catch (error) {
        // Fastify's built-in parser tags parse failures as 400. A bare Error
        // would be treated as an unhandled 500, so set it explicitly.
        const badJson: Error & { statusCode?: number } = new Error(
          error instanceof Error ? error.message : "Body is not valid JSON"
        );
        badJson.statusCode = 400;
        done(badJson, undefined);
      }
    }
  );

  // ---------- 2. Quota Tracker (Redis) ----------
  console.log("[Boot] Connecting to Redis...");
  const quotaTracker = new QuotaTracker(config.redisUrl);
  console.log("[Boot] Redis connected ✓");

  // ---------- 3. Activity Logger (Supabase) ----------
  // Supabase optional hai — configured nahi hai toh ye no-op ban jaata hai
  // aur app pehle ki tarah Redis-only mode mein chalta hai.
  const activityLogger = new ActivityLogger(config.supabase);

  // Saved addresses + mailing groups (same Supabase, alag concern)
  const contactStore = new ContactStore(config.supabase);

  // Saved messages — contacts recipients yaad rakhte hain, ye content
  const messageStore = new MessageStore(config.supabase);

  // ---------- 4. Smart Router ----------
  console.log("[Boot] Initializing Smart Router...");
  const router = new SmartRouter(
    config.router.providers,
    quotaTracker,
    config.router.strategy,
    activityLogger
  );
  console.log("[Boot] Router ready ✓");

  // ---------- 5. Saved Settings Restore (Supabase) ----------
  // Dashboard se strategy / provider order badla tha? Restart pe wapas laao.
  if (activityLogger.isPersistingSettings) {
    const savedSettings = await activityLogger.loadSettings();
    if (savedSettings) {
      const applied = router.applySettings(savedSettings);
      if (applied.length > 0) {
        console.log(`[Boot] Restored saved settings: ${applied.join(", ")} ✓`);
      } else {
        console.log("[Boot] Saved settings match .env defaults, nothing to restore");
      }
    }
  }

  // ---------- 6. Serve Dashboard (Static Files) ----------
  await app.register(fastifyStatic, {
    root: path.join(__dirname, "..", "public"),
    prefix: "/",
  });
  console.log("[Boot] Dashboard UI registered ✓");

  // ---------- 7. Register API Routes ----------
  registerRoutes(app, router, quotaTracker, activityLogger, contactStore, messageStore);
  console.log("[Boot] API routes registered ✓");

  // ---------- 8. Quota Snapshots (Supabase) ----------
  // Redis counters midnight ko reset ho jaate hain, toh history gayab.
  // Periodic snapshot Supabase mein chala jaata hai — trend dekh sakte ho.
  let snapshotTimer: NodeJS.Timeout | undefined;
  const snapshotMinutes = config.supabase.snapshotIntervalMinutes;

  const captureQuotaSnapshot = async (): Promise<void> => {
    try {
      const providers = router.getProviders().map((p) => ({
        name: p.name,
        dailyLimit: p.dailyLimit,
        monthlyLimit: p.monthlyLimit,
      }));
      const statuses = await quotaTracker.getAllStatus(providers);
      activityLogger.recordQuotaSnapshot(statuses);
    } catch (err) {
      // Snapshot fail hona koi bada issue nahi — server chalta rahe
      console.error(
        "[Snapshot] Quota snapshot failed:",
        err instanceof Error ? err.message : err
      );
    }
  };

  if (activityLogger.isEnabled && snapshotMinutes > 0) {
    await captureQuotaSnapshot(); // ek baseline snapshot boot pe
    snapshotTimer = setInterval(captureQuotaSnapshot, snapshotMinutes * 60_000);
    snapshotTimer.unref(); // ye timer process ko zinda na rakhe
    console.log(`[Boot] Quota snapshots every ${snapshotMinutes} min ✓`);
  }

  // ---------- 9. Start Server ----------
  try {
    await app.listen({ port: config.port, host: "0.0.0.0" });
    // Ye live values hain — saved settings restore hui ho toh wo dikhengi
    const activeProviders = [...router.getProviders()]
      .sort((a, b) => a.priority - b.priority)
      .filter((p) => p.enabled)
      .map((p) => p.name);

    console.log(`
  ✅ Server running at http://localhost:${config.port}
  
  Dashboard: http://localhost:${config.port}  (browser mein kholo)

  API Endpoints:
    POST /api/send              → Email bhejo (to / group / template)
    GET  /api/mails             → Recent email history
    GET  /api/activity          → Activity log (Supabase)
    GET  /api/stats             → Delivery stats (Supabase)
    GET  /api/contacts          → Saved addresses
    GET  /api/groups            → Mailing groups
    GET  /api/templates         → Saved messages
    GET  /api/status            → Quota check karo
    POST /api/config/strategy   → Strategy change karo
    POST /api/config/provider   → Provider settings
    GET  /api/health            → Health check

  Strategy: ${router.getStrategy()}
  Providers: ${activeProviders.join(", ") || "(koi nahi — credentials check karo)"}
  Storage:   Redis${activityLogger.isEnabled ? " + Supabase" : " only (Supabase off)"}
    `);

    activityLogger.log({
      eventType: "server.started",
      message: `Mailserver started on port ${config.port}`,
      metadata: {
        port: config.port,
        strategy: router.getStrategy(),
        activeProviders,
        persistSettings: activityLogger.isPersistingSettings,
      },
    });
  } catch (err) {
    console.error("[Boot] Server start failed:", err);
    process.exit(1);
  }

  // ---------- 10. Graceful Shutdown ----------
  // Ctrl+C ya kill signal aaye toh properly band karo
  let shuttingDown = false;

  const shutdown = async () => {
    if (shuttingDown) return; // Do baar Ctrl+C dabaya toh dobara na chale
    shuttingDown = true;

    console.log("\n[Shutdown] Shutting down gracefully...");

    if (snapshotTimer) clearInterval(snapshotTimer);

    await app.close();

    // Supabase: last log likho, phir pending writes ka wait karo
    activityLogger.log({
      eventType: "server.stopped",
      message: "Mailserver shutting down",
      metadata: { uptimeSeconds: Math.round(process.uptime()) },
    });
    await activityLogger.flush();

    await quotaTracker.disconnect();
    console.log("[Shutdown] Done. Bye! 👋");
    process.exit(0);
  };

  process.on("SIGINT", shutdown);   // Ctrl+C
  process.on("SIGTERM", shutdown);  // Docker stop / kill
}

// Start!
main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
