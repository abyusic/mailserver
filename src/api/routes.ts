/**
 * === API ROUTES ===
 * Tumhare mail server ke sab endpoints yahan defined hain.
 * 
 * Endpoints:
 * POST /api/send              → Email bhejo
 * GET  /api/templates         → Saved messages
 * GET  /api/status            → Quota status dekho
 * POST /api/config/strategy   → Strategy change karo
 * POST /api/config/provider   → Provider settings change karo
 * GET  /api/health            → Health check
 */

import { randomUUID } from "node:crypto";
import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { SmartRouter } from "../router";
import { QuotaTracker } from "../quota";
import { ActivityLogger } from "../tracking";
import { ContactStore } from "../contacts";
import { MessageStore } from "../messages";
import { SUPPORTED_PROVIDERS } from "../providers";
import { config } from "../config";
import {
  ActivityEventType,
  ActivityLevel,
  ContactRole,
  MailHistoryRecord,
  SendEmailRequest,
  RoutingStrategy,
} from "../config/types";
import { authMiddleware } from "./middleware";

/** Route options type — Fastify ke liye */
interface SendBody {
  from: string;
  to?: string | string[];
  /** Optional sirf isliye ki `template` ise supply kar sakta hai — handler
   *  ke validation tak pahunchte pahunchte ye set hona hi chahiye. */
  subject?: string;
  html?: string;
  text?: string;
  replyTo?: string;
  /** Group ka naam ya id — iske saare members ko bhej dega */
  group?: string;
  /**
   * Saved message ka naam ya id — uska subject/body use ho jaayega.
   * Request mein jo explicitly diya hai wo jeetta hai (template sirf khaali
   * jagah bharta hai), toh ek saved message ko override bhi kar sakte ho.
   */
  template?: string;
}

interface StrategyBody {
  strategy: RoutingStrategy;
}

interface ProviderConfigBody {
  provider: string;
  enabled?: boolean;
  priority?: number;
}

/** GET /api/mails ke query params */
interface MailsQuery {
  limit?: string;
  provider?: string;
  status?: string;
  since?: string;
}

/** GET /api/activity ke query params */
interface ActivityQuery {
  limit?: string;
  type?: string;
  level?: string;
  provider?: string;
  since?: string;
}

/**
 * Valid activity event types — query param validate karne ke liye.
 * (Types file compile ke baad gayab ho jaati hai, isliye runtime list yahan hai)
 */
const ACTIVITY_EVENT_TYPES: readonly ActivityEventType[] = [
  "email.sent",
  "email.failed",
  "email.rejected",
  "provider.attempt_failed",
  "provider.skipped",
  "provider.toggled",
  "provider.priority_changed",
  "strategy.changed",
  "quota.snapshot",
  "server.started",
  "server.stopped",
  "error",
];

const ACTIVITY_LEVELS: readonly ActivityLevel[] = ["info", "warn", "error"];

/** Jab Supabase configured nahi hai toh ye message jaata hai */
const SUPABASE_REQUIRED_ERROR =
  "Ye endpoint Supabase pe chalta hai. .env mein SUPABASE_URL aur SUPABASE_SERVICE_KEY set karo (setup: supabase/schema.sql).";

/** POST /api/contacts ka body */
interface ContactBody {
  email: string;
  name?: string;
  role?: ContactRole;
}

/** POST /api/groups ka body */
interface GroupBody {
  name: string;
  description?: string;
}

/** POST /api/groups/:id/members ka body */
interface GroupMembersBody {
  emails?: string[];
  email?: string;
}

/** POST /api/templates ka body */
interface TemplateBody {
  name: string;
  subject?: string;
  bodyPlain?: string;
  bodyHtml?: string;
}

const CONTACT_ROLES: readonly ContactRole[] = ["from", "to", "both"];

/**
 * Sab routes register karo Fastify app pe
 */
export function registerRoutes(
  app: FastifyInstance,
  router: SmartRouter,
  quotaTracker: QuotaTracker,
  activityLogger: ActivityLogger,
  contactStore: ContactStore,
  messageStore: MessageStore
): void {
  /**
   * Supabase-backed endpoints (contacts, groups, saved messages) ke liye
   * common error handling.
   * Supabase hi configured nahi hai toh 503 (setup instructions ke saath),
   * warna 502 + server log.
   *
   * `store` batata hai kis store ka haal dekhna hai — default contactStore,
   * saved messages ke liye messageStore pass karo.
   */
  const failStore = (
    request: FastifyRequest,
    reply: FastifyReply,
    error: unknown,
    context: string,
    store: { isEnabled: boolean } = contactStore
  ) => {
    if (!store.isEnabled) {
      return reply.status(503).send({ success: false, error: SUPABASE_REQUIRED_ERROR });
    }

    request.log.error({ err: error }, context);

    return reply.status(502).send({
      success: false,
      error: error instanceof Error ? error.message : context,
    });
  };

  // ==========================================
  // POST /api/send — EMAIL BHEJO
  // ==========================================
  // Ye main endpoint hai. Isko call karo email bhejne ke liye.
  //
  // Request body:
  // {
  //   "from": "Abhishek <hello@yourdomain.com>",
  //   "to": "someone@gmail.com",        ← string ya array
  //   "subject": "Hello!",
  //   "html": "<h1>Hi</h1>",            ← optional
  //   "text": "Hi",                      ← optional (plain text fallback)
  //   "replyTo": "reply@yourdomain.com", ← optional
  //   "template": "welcome-mail"         ← optional (saved message ka naam/id)
  // }
  //
  // Response:
  // { "success": true, "messageId": "...", "provider": "brevo", "timestamp": "..." }

  app.post<{ Body: SendBody }>("/api/send", {
    preHandler: authMiddleware,
    handler: async (request, reply) => {
      // `let` kyunki `template` diya ho toh subject/html/text isi jagah fill
      // hote hain — aage ka poora flow inhi variables ko padhta hai.
      let { from, to, subject, html, text, replyTo, group, template } = request.body;

      // ---------- Saved message expansion ----------
      // Template sirf wo khaane bharta hai jo request mein khaali hain, toh
      // "saved message bhejo par subject badal do" bhi kaam karta hai.
      let usedTemplate: { name: string } | undefined;

      if (template) {
        try {
          const saved = await messageStore.resolveTemplate(template);

          if (!saved) {
            return reply.status(404).send({
              success: false,
              error: `"${template}" naam/id ki koi saved message nahi mili.`,
            });
          }

          subject = subject || saved.subject;
          html = html || saved.bodyHtml;
          text = text || saved.bodyPlain;
          usedTemplate = { name: saved.name };
        } catch (error) {
          return failStore(
            request,
            reply,
            error,
            "Saved message load nahi ho payi",
            messageStore
          );
        }
      }

      // ---------- Group expansion ----------
      // `group` diya hai toh uske saare members recipients mein add ho jaate hain.
      // Direct `to` ke saath bhi mila sakte ho — dono merge ho jaayenge.
      let recipients: string[] = to === undefined ? [] : Array.isArray(to) ? [...to] : [to];
      let expandedGroup: { name: string; count: number } | undefined;

      if (group) {
        try {
          const resolved = await contactStore.resolveGroupEmails(group);

          if (!resolved) {
            return reply.status(404).send({
              success: false,
              error: `"${group}" naam/id ka koi group nahi mila.`,
            });
          }

          if (resolved.emails.length === 0) {
            return reply.status(400).send({
              success: false,
              error: `Group "${resolved.name}" khaali hai — pehle isme emails add karo.`,
            });
          }

          recipients.push(...resolved.emails);
          expandedGroup = { name: resolved.name, count: resolved.emails.length };
        } catch (error) {
          return failStore(request, reply, error, "Group expand nahi ho paya");
        }
      }

      // Duplicates hata do (group + manual `to` overlap kar sakte hain).
      // Case-insensitive, kyunki A@X.com aur a@x.com same inbox hai.
      const seen = new Set<string>();
      recipients = recipients.filter((entry) => {
        const key = String(entry ?? "").trim().toLowerCase();
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      });

      // Basic validation
      if (!from || recipients.length === 0 || !subject) {
        const error = "Missing required fields: from, to (ya group), subject sab chahiye!";
        activityLogger.log({
          eventType: "email.rejected",
          level: "warn",
          message: error,
          metadata: {
            subject: subject ?? null,
            hasFrom: Boolean(from),
            recipientCount: recipients.length,
            group: group ?? null,
          },
        });
        return reply.status(400).send({ success: false, error });
      }

      if (!html && !text) {
        const error = "html ya text mein se ek toh dena padega — email mein kuch toh likho!";
        activityLogger.log({
          eventType: "email.rejected",
          level: "warn",
          message: error,
          metadata: { subject },
        });
        return reply.status(400).send({ success: false, error });
      }

      const emailRequest: SendEmailRequest = {
        from,
        to: recipients,
        subject,
        html,
        text,
        replyTo,
      };

      // Smart Router bhej dega best available provider se
      const result = await router.send(emailRequest);

      const historyRecord: MailHistoryRecord = {
        id: randomUUID(),
        from,
        to: recipients,
        subject,
        provider: result.provider,
        messageId: result.messageId,
        status: result.success ? "delivered" : "failed",
        error: result.error,
        timestamp: result.timestamp,
        // Router ka decision trail — kaun try hua, kya fail hua, kitna time laga
        strategy: result.routing?.strategy,
        attemptCount: result.routing?.attempts.length,
        durationMs: result.routing?.totalDurationMs,
        attempts: result.routing?.attempts,
        skipped: result.routing?.skipped,
        recipientCount: recipients.length,
      };

      // Supabase: permanent record + activity trail.
      // Fire-and-forget hai — await nahi karte, isliye email speed pe koi asar nahi.
      activityLogger.recordSend(historyRecord);

      // Addresses yaad rakh lo taaki agli baar dropdown mein mil jaayein.
      // Sirf successful sends pe — warna typo'd addresses bhi save ho jaate.
      if (result.success) {
        contactStore.captureFromSend(from, recipients);
      }

      // Redis: recent history (fast path + Supabase ka fallback).
      // History write fail hone se actual send response fail nahi hona chahiye.
      try {
        await quotaTracker.recordMail(historyRecord);
      } catch (error) {
        request.log.error({ err: error }, "Could not save mail history");
      }

      // Recipient count response mein bhej dete hain — quota isi hisaab se
      // kata hai, toh caller ko dikhna chahiye.
      const response = {
        ...result,
        recipientCount: recipients.length,
        ...(expandedGroup ? { group: expandedGroup } : {}),
        ...(usedTemplate ? { template: usedTemplate } : {}),
      };

      if (result.success) {
        return reply.status(200).send(response);
      } else {
        return reply.status(503).send(response); // 503 = service unavailable
      }
    },
  });

  // ==========================================
  // GET /api/mails — EMAIL HISTORY
  // ==========================================
  // Supabase configured hai toh wahan se padhta hai — poori history milti hai
  // aur provider/status/since se filter bhi kar sakte ho.
  // Supabase off ya down ho toh Redis ke last 100 records pe fallback.
  //
  // Query params: ?limit=100 &provider=brevo &status=failed &since=2026-09-01T00:00:00Z

  app.get<{ Querystring: MailsQuery }>("/api/mails", {
    preHandler: authMiddleware,
    handler: async (request, reply) => {
      const { limit, provider, status, since } = request.query;
      const requestedLimit = Number(limit || 100);

      if (status && status !== "delivered" && status !== "failed") {
        return reply.status(400).send({
          success: false,
          error: 'status "delivered" ya "failed" hona chahiye',
        });
      }

      const statusFilter: "delivered" | "failed" | undefined =
        status === "delivered" || status === "failed" ? status : undefined;

      if (activityLogger.isEnabled) {
        try {
          const mails = await activityLogger.getMails({
            limit: requestedLimit,
            provider,
            status: statusFilter,
            since,
          });
          return reply.send({ mails, source: "supabase" });
        } catch (error) {
          // Supabase down? Dashboard blank na ho — Redis se de do
          request.log.error(
            { err: error },
            "Supabase mail history failed, falling back to Redis"
          );
        }
      }

      const mails = await quotaTracker.getRecentMails(requestedLimit);
      return reply.send({ mails, source: "redis" });
    },
  });

  // ==========================================
  // GET /api/activity — ACTIVITY LOG (Supabase)
  // ==========================================
  // Sab kuch jo hua: emails, provider skips, config changes, errors, boot.
  //
  // Query params:
  //   ?limit=100
  //   &type=email.failed        ← event type se filter
  //   &level=error              ← info | warn | error
  //   &provider=brevo
  //   &since=2026-09-01T00:00:00Z
  //
  // Response: { "activity": [{ id, createdAt, eventType, level, message, ... }] }

  app.get<{ Querystring: ActivityQuery }>("/api/activity", {
    preHandler: authMiddleware,
    handler: async (request, reply) => {
      if (!activityLogger.isEnabled) {
        return reply.status(503).send({ success: false, error: SUPABASE_REQUIRED_ERROR });
      }

      const { limit, type, level, provider, since } = request.query;

      // Filters validate karo — galat value pe clear error do
      if (type && !ACTIVITY_EVENT_TYPES.includes(type as ActivityEventType)) {
        return reply.status(400).send({
          success: false,
          error: `Invalid type. Options: ${ACTIVITY_EVENT_TYPES.join(", ")}`,
        });
      }

      if (level && !ACTIVITY_LEVELS.includes(level as ActivityLevel)) {
        return reply.status(400).send({
          success: false,
          error: `Invalid level. Options: ${ACTIVITY_LEVELS.join(", ")}`,
        });
      }

      try {
        const activity = await activityLogger.getActivity({
          limit: Number(limit || 100),
          eventType: type as ActivityEventType | undefined,
          level: level as ActivityLevel | undefined,
          provider,
          since,
        });
        return reply.send({ activity });
      } catch (error) {
        request.log.error({ err: error }, "Activity log query failed");
        return reply.status(502).send({
          success: false,
          error: "Activity log padha nahi ja saka. Supabase connection check karo.",
        });
      }
    },
  });

  // ==========================================
  // GET /api/stats — DELIVERY STATS (Supabase)
  // ==========================================
  // Pichhle N din ka delivered/failed breakdown — total, per provider, per day.
  //
  // Query param: ?days=7  (1 se 365 tak)

  app.get<{ Querystring: { days?: string } }>("/api/stats", {
    preHandler: authMiddleware,
    handler: async (request, reply) => {
      if (!activityLogger.isEnabled) {
        return reply.status(503).send({ success: false, error: SUPABASE_REQUIRED_ERROR });
      }

      try {
        const stats = await activityLogger.getStats(Number(request.query.days || 7));
        return reply.send(stats);
      } catch (error) {
        request.log.error({ err: error }, "Stats query failed");
        return reply.status(502).send({
          success: false,
          error:
            "Stats nikal nahi paye. Check karo ki supabase/schema.sql chal chuki hai (get_mail_stats function chahiye).",
        });
      }
    },
  });

  // ==========================================
  // GET /api/contacts — SAVED ADDRESSES
  // ==========================================
  // Dashboard dropdown isi se bharta hai.
  // ?role=from → sirf sender addresses (+ "both" wale)
  // ?role=to   → sirf recipients (+ "both" wale)

  app.get<{ Querystring: { role?: string } }>("/api/contacts", {
    preHandler: authMiddleware,
    handler: async (request, reply) => {
      const { role } = request.query;

      if (role && !CONTACT_ROLES.includes(role as ContactRole)) {
        return reply.status(400).send({
          success: false,
          error: `Invalid role. Options: ${CONTACT_ROLES.join(", ")}`,
        });
      }

      try {
        const contacts = await contactStore.listContacts(role as ContactRole | undefined);
        return reply.send({ contacts });
      } catch (error) {
        return failStore(request, reply, error, "Contacts load nahi ho paye");
      }
    },
  });

  // ==========================================
  // POST /api/contacts — ADD / UPDATE ADDRESS
  // ==========================================
  // Body: { "email": "a@x.com", "name": "Ann", "role": "to" }
  // Email already exist karti hai toh update ho jaati hai (role merge hota hai).

  app.post<{ Body: ContactBody }>("/api/contacts", {
    preHandler: authMiddleware,
    handler: async (request, reply) => {
      const { email, name, role } = request.body ?? {};

      if (!email || typeof email !== "string") {
        return reply.status(400).send({ success: false, error: "email dena padega." });
      }

      if (role && !CONTACT_ROLES.includes(role)) {
        return reply.status(400).send({
          success: false,
          error: `Invalid role. Options: ${CONTACT_ROLES.join(", ")}`,
        });
      }

      try {
        const contact = await contactStore.upsertContact({ email, name, role });
        return reply.send({ success: true, contact });
      } catch (error) {
        // Invalid email user ki galti hai (400), server ki nahi (502)
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes("valid nahi hai")) {
          return reply.status(400).send({ success: false, error: message });
        }
        return failStore(request, reply, error, "Contact save nahi hua");
      }
    },
  });

  // ==========================================
  // DELETE /api/contacts/:id — REMOVE ADDRESS
  // ==========================================
  // Contact ke saath uski group memberships bhi chali jaati hain.

  app.delete<{ Params: { id: string } }>("/api/contacts/:id", {
    preHandler: authMiddleware,
    handler: async (request, reply) => {
      try {
        const deleted = await contactStore.deleteContact(request.params.id);

        if (!deleted) {
          return reply.status(404).send({ success: false, error: "Aisa koi contact nahi mila." });
        }

        return reply.send({ success: true, message: "Contact delete ho gaya" });
      } catch (error) {
        return failStore(request, reply, error, "Contact delete nahi hua");
      }
    },
  });

  // ==========================================
  // GET /api/groups — GROUPS + MEMBERS
  // ==========================================

  app.get("/api/groups", {
    preHandler: authMiddleware,
    handler: async (request, reply) => {
      try {
        const groups = await contactStore.listGroups();
        return reply.send({ groups });
      } catch (error) {
        return failStore(request, reply, error, "Groups load nahi ho paye");
      }
    },
  });

  // ==========================================
  // POST /api/groups — CREATE GROUP
  // ==========================================
  // Body: { "name": "team", "description": "Core team" }

  app.post<{ Body: GroupBody }>("/api/groups", {
    preHandler: authMiddleware,
    handler: async (request, reply) => {
      const { name, description } = request.body ?? {};

      if (!name || typeof name !== "string" || !name.trim()) {
        return reply.status(400).send({ success: false, error: "Group ka naam dena padega." });
      }

      try {
        const group = await contactStore.createGroup(name, description);
        return reply.send({ success: true, group });
      } catch (error) {
        // Duplicate naam user ki galti hai (409), server ki nahi
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes("already exist")) {
          return reply.status(409).send({ success: false, error: message });
        }
        return failStore(request, reply, error, "Group create nahi hua");
      }
    },
  });

  // ==========================================
  // DELETE /api/groups/:id — DELETE GROUP
  // ==========================================
  // Sirf group jaata hai — contacts safe rehte hain.

  app.delete<{ Params: { id: string } }>("/api/groups/:id", {
    preHandler: authMiddleware,
    handler: async (request, reply) => {
      try {
        const deleted = await contactStore.deleteGroup(request.params.id);

        if (!deleted) {
          return reply.status(404).send({ success: false, error: "Aisa koi group nahi mila." });
        }

        return reply.send({ success: true, message: "Group delete ho gaya" });
      } catch (error) {
        return failStore(request, reply, error, "Group delete nahi hua");
      }
    },
  });

  // ==========================================
  // POST /api/groups/:id/members — ADD EMAILS
  // ==========================================
  // Body: { "emails": ["a@x.com", "b@y.com"] }  ya  { "email": "a@x.com" }
  // Jo emails contact nahi hain wo automatically ban jaayengi.

  app.post<{ Params: { id: string }; Body: GroupMembersBody }>("/api/groups/:id/members", {
    preHandler: authMiddleware,
    handler: async (request, reply) => {
      const { emails, email } = request.body ?? {};

      const list = Array.isArray(emails) ? emails : email ? [email] : [];

      if (list.length === 0) {
        return reply.status(400).send({
          success: false,
          error: "emails array ya email dena padega.",
        });
      }

      try {
        const added = await contactStore.addGroupMembers(request.params.id, list);
        return reply.send({
          success: true,
          message: `${added.length} contact(s) group mein add ho gaye`,
          contacts: added,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes("valid nahi hai")) {
          return reply.status(400).send({ success: false, error: message });
        }
        if (message.includes("koi group nahi mila")) {
          return reply.status(404).send({ success: false, error: message });
        }
        return failStore(request, reply, error, "Group members add nahi hue");
      }
    },
  });

  // ==========================================
  // DELETE /api/groups/:id/members/:contactId — REMOVE MEMBER
  // ==========================================
  // Contact delete nahi hota, sirf group se nikalta hai.

  app.delete<{ Params: { id: string; contactId: string } }>(
    "/api/groups/:id/members/:contactId",
    {
      preHandler: authMiddleware,
      handler: async (request, reply) => {
        try {
          const removed = await contactStore.removeGroupMember(
            request.params.id,
            request.params.contactId
          );

          if (!removed) {
            return reply
              .status(404)
              .send({ success: false, error: "Ye contact is group mein nahi hai." });
          }

          return reply.send({ success: true, message: "Group se nikal diya" });
        } catch (error) {
          return failStore(request, reply, error, "Group member remove nahi hua");
        }
      },
    }
  );

  // ==========================================
  // GET /api/templates — SAVED MESSAGES
  // ==========================================
  // Jo messages naam ke neeche save ki hui hain, naam se sorted.
  // Dashboard ka "Saved Messages" panel isi se bharta hai.

  app.get("/api/templates", {
    preHandler: authMiddleware,
    handler: async (request, reply) => {
      try {
        const templates = await messageStore.listTemplates();
        return reply.send({ templates });
      } catch (error) {
        return failStore(request, reply, error, "Saved messages load nahi hui", messageStore);
      }
    },
  });

  // ==========================================
  // POST /api/templates — SAVE / OVERWRITE MESSAGE
  // ==========================================
  // Body: { "name": "welcome-mail", "subject": "Hi!", "bodyPlain": "...", "bodyHtml": "<h1>Hi</h1>" }
  //
  // Usi naam se dobara save karoge toh purani overwrite ho jaayegi — duplicate
  // nahi banta. subject/bodyPlain/bodyHtml sab optional hain, par teeno khaali
  // nahi ho sakte.

  app.post<{ Body: TemplateBody }>("/api/templates", {
    preHandler: authMiddleware,
    handler: async (request, reply) => {
      const { name, subject, bodyPlain, bodyHtml } = request.body ?? {};

      if (!name || typeof name !== "string" || !name.trim()) {
        return reply.status(400).send({ success: false, error: "Message ka naam dena padega." });
      }

      // Teeno khaali? Save karne layak kuch nahi hai.
      const hasContent = [subject, bodyPlain, bodyHtml].some(
        (value) => typeof value === "string" && value.trim() !== ""
      );

      if (!hasContent) {
        return reply.status(400).send({
          success: false,
          error: "Message khaali hai — subject ya body mein kuch toh likho.",
        });
      }

      try {
        const saved = await messageStore.saveTemplate({ name, subject, bodyPlain, bodyHtml });
        return reply.send({ success: true, template: saved });
      } catch (error) {
        return failStore(request, reply, error, "Message save nahi hui", messageStore);
      }
    },
  });

  // ==========================================
  // DELETE /api/templates/:id — REMOVE MESSAGE
  // ==========================================

  app.delete<{ Params: { id: string } }>("/api/templates/:id", {
    preHandler: authMiddleware,
    handler: async (request, reply) => {
      try {
        const deleted = await messageStore.deleteTemplate(request.params.id);

        if (!deleted) {
          return reply
            .status(404)
            .send({ success: false, error: "Aisi koi saved message nahi mili." });
        }

        return reply.send({ success: true, message: "Message delete ho gayi" });
      } catch (error) {
        return failStore(request, reply, error, "Message delete nahi hui", messageStore);
      }
    },
  });

  // ==========================================
  // GET /api/status — QUOTA STATUS
  // ==========================================
  // Dekho ki sab providers ka aaj ka quota kitna bacha hai.
  //
  // Response:
  // {
  //   "strategy": "priority",
  //   "providers": [
  //     { "provider": "brevo", "dailyUsed": 45, "dailyLimit": 300, ... },
  //     ...
  //   ]
  // }

  app.get("/api/status", {
    preHandler: authMiddleware,
    handler: async (_request, reply) => {
      // Use live provider configs from router (reflects toggle + priority changes)
      const liveProviders = router.getProviders();

      // Sort by priority for display
      const sorted = [...liveProviders].sort((a, b) => a.priority - b.priority);

      const providers = sorted.map((p) => ({
        name: p.name,
        dailyLimit: p.dailyLimit,
        monthlyLimit: p.monthlyLimit,
      }));

      const statuses = await quotaTracker.getAllStatus(providers);

      // Merge enabled status into quota status
      const merged = statuses.map((s, i) => ({
        ...s,
        enabled: sorted[i].enabled,
        priority: sorted[i].priority,
      }));

      return reply.send({
        strategy: router.getStrategy(),
        providers: merged,
        totalDailyRemaining: merged
          .filter((s) => s.enabled)
          .reduce((sum, s) => sum + Math.max(0, s.dailyLimit - s.dailyUsed), 0),
        totalMonthlyRemaining: merged
          .filter((s) => s.enabled)
          .reduce((sum, s) => sum + Math.max(0, s.monthlyLimit - s.monthlyUsed), 0),
      });
    },
  });

  // ==========================================
  // POST /api/config/strategy — STRATEGY CHANGE
  // ==========================================
  // Runtime pe routing strategy switch karo.
  //
  // Request body: { "strategy": "round-robin" }
  // Options: "priority" | "round-robin" | "failover"

  app.post<{ Body: StrategyBody }>("/api/config/strategy", {
    preHandler: authMiddleware,
    handler: async (request, reply) => {
      const { strategy } = request.body;

      const validStrategies: RoutingStrategy[] = ["priority", "round-robin", "failover"];
      if (!strategy || !validStrategies.includes(strategy)) {
        return reply.status(400).send({
          success: false,
          error: `Invalid strategy. Options: ${validStrategies.join(", ")}`,
        });
      }

      router.changeStrategy(strategy);

      return reply.send({
        success: true,
        message: `Strategy changed to: ${strategy}`,
        currentStrategy: strategy,
      });
    },
  });

  // ==========================================
  // POST /api/config/provider — PROVIDER SETTINGS
  // ==========================================
  // Provider enable/disable karo ya priority change karo.
  //
  // Request body:
  // { "provider": "resend", "enabled": false }
  // { "provider": "brevo", "priority": 2 }
  // { "provider": "mailjet", "enabled": true, "priority": 1 }

  app.post<{ Body: ProviderConfigBody }>("/api/config/provider", {
    preHandler: authMiddleware,
    handler: async (request, reply) => {
      const { provider, enabled, priority } = request.body;

      if (!provider) {
        return reply.status(400).send({
          success: false,
          error: `provider naam toh dena padega! Options: ${SUPPORTED_PROVIDERS.join(", ")}`,
        });
      }

      let changed = false;

      if (typeof enabled === "boolean") {
        changed = router.toggleProvider(provider, enabled) || changed;
      }

      if (typeof priority === "number") {
        changed = router.updatePriority(provider, priority) || changed;
      }

      if (!changed) {
        return reply.status(404).send({
          success: false,
          error: `Provider "${provider}" nahi mila. Options: ${SUPPORTED_PROVIDERS.join(", ")}`,
        });
      }

      return reply.send({
        success: true,
        message: `Provider ${provider} updated`,
        providers: router.getProviders().map((p) => ({
          name: p.name,
          priority: p.priority,
          enabled: p.enabled,
        })),
      });
    },
  });

  // ==========================================
  // GET /api/health — HEALTH CHECK
  // ==========================================
  // Server alive hai ya nahi + providers configured hain ya nahi + Redis kaam kar raha hai ya nahi.
  // Ye public hai — auth nahi lagta.

  app.get("/api/health", async (_request, reply) => {
    // Check Redis connectivity
    let redisOk = false;
    try {
      const providers = config.router.providers.map((p) => ({
        name: p.name,
        dailyLimit: p.dailyLimit,
        monthlyLimit: p.monthlyLimit,
      }));
      await quotaTracker.getAllStatus(providers);
      redisOk = true;
    } catch {
      redisOk = false;
    }

    // Check Supabase — configured nahi hai toh null (fail nahi, bas off hai)
    const supabaseOk = activityLogger.isEnabled ? await activityLogger.healthCheck() : null;

    // Check which providers are configured (have credentials)
    const providerStatuses = config.router.providers.map((p) => ({
      name: p.name,
      enabled: p.enabled,
      configured: p.credentials.pass !== "",  // credentials set hai ya nahi
    }));

    const configuredCount = providerStatuses.filter((p) => p.configured && p.enabled).length;

    // Supabase configured hai par reachable nahi → degraded
    const healthy = redisOk && configuredCount > 0 && supabaseOk !== false;

    return reply.send({
      status: healthy ? "ok" : "degraded",
      server: true,
      redis: redisOk,
      supabase: supabaseOk,          // true = ok, false = configured par down, null = off
      supabaseEnabled: activityLogger.isEnabled,
      providers: providerStatuses,
      configuredProviders: configuredCount,
      totalProviders: providerStatuses.length,
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
    });
  });
}
