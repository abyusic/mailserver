#!/usr/bin/env node
/**
 * === ENSURE REDIS ===
 * `npm run dev` se pehle automatically chalta hai (npm ka "predev" hook).
 *
 * Kaam simple hai:
 *   1. REDIS_URL padho (.env se)
 *   2. Check karo Redis already chal raha hai ya nahi
 *   3. Nahi chal raha? Start kar do (Homebrew service ya plain redis-server)
 *   4. Ready hone tak wait karo, phir dev server ko chalne do
 *
 * Idempotent hai — Redis already up hai toh kuch nahi karta, turant exit.
 *
 * Remote Redis (Docker, cloud) ke case mein ye kuch start nahi karta —
 * sirf batata hai. Kisi aur ki machine ka Redis manage karna hamara kaam nahi.
 */

const net = require("node:net");
const { spawnSync } = require("node:child_process");

require("dotenv").config();

const DEFAULT_REDIS_URL = "redis://localhost:6379";

/** Local hosts — inhe hum khud start kar sakte hain */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "0.0.0.0", ""]);

/** Redis ka default port — brew service isi pe chalti hai */
const DEFAULT_REDIS_PORT = 6379;

/** Redis start hone ke baad ready hone ka max wait */
const READY_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 250;

/** Ek PING attempt ka timeout */
const PING_TIMEOUT_MS = 1_000;

/** REDIS_URL se host aur port nikalo */
function parseRedisUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return {
      host: url.hostname || "127.0.0.1",
      port: Number(url.port) || 6379,
    };
  } catch {
    console.error(`[Redis] REDIS_URL parse nahi hui: "${rawUrl}"`);
    console.error(`[Redis] Format aisa hona chahiye: redis://localhost:6379`);
    process.exit(1);
  }
}

/**
 * Redis zinda hai ya nahi — raw TCP pe inline PING bhej ke check karte hain.
 * redis-cli installed hone ki zarurat nahi.
 *
 * Koi bhi reply (+PONG, ya -NOAUTH jab password set ho) matlab server up hai.
 */
function ping({ host, port }) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;

    const finish = (isUp) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(isUp);
    };

    socket.setTimeout(PING_TIMEOUT_MS);
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
    socket.once("data", () => finish(true)); // kuch bhi aaya = server zinda hai

    socket.connect(port, host, () => socket.write("PING\r\n"));
  });
}

/** Command available hai ya nahi */
function hasCommand(command) {
  return spawnSync("which", [command], { stdio: "ignore" }).status === 0;
}

/** Homebrew mein redis formula installed hai? */
function hasBrewRedis() {
  if (!hasCommand("brew")) return false;
  return spawnSync("brew", ["list", "--versions", "redis"], { stdio: "ignore" }).status === 0;
}

/**
 * Redis start karne ki koshish karo.
 * Returns: kis tarike se start kiya (ya null agar koi tarika nahi mila)
 */
function startRedis(port) {
  // Pehli choice: Homebrew service — par SIRF default port pe.
  // brew service apni redis.conf se port leti hai (6379), humare REDIS_URL se nahi.
  // Custom port maanga hai toh brew galat port pe start karegi aur hum
  // readiness ka wait karte reh jaayenge. Us case mein seedha redis-server.
  if (port === DEFAULT_REDIS_PORT && hasBrewRedis()) {
    console.log("[Redis] Homebrew service restart kar rahe hain...");
    // "restart" isliye ki service "started" dikh sakti hai par process mara ho —
    // us case mein "start" kuch nahi karta.
    const result = spawnSync("brew", ["services", "restart", "redis"], { stdio: "inherit" });
    if (result.status === 0) return "brew services";
    console.warn("[Redis] brew services fail hui, plain redis-server try karte hain...");
  }

  // Doosri choice: seedha redis-server background mein
  if (hasCommand("redis-server")) {
    console.log(`[Redis] redis-server background mein start kar rahe hain (port ${port})...`);
    const result = spawnSync(
      "redis-server",
      ["--port", String(port), "--daemonize", "yes"],
      { stdio: "inherit" }
    );
    if (result.status === 0) return "redis-server --daemonize";
  }

  return null;
}

/** Redis ready hone tak poll karo */
async function waitUntilReady(target) {
  const deadline = Date.now() + READY_TIMEOUT_MS;

  while (Date.now() < deadline) {
    if (await ping(target)) return true;
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }

  return false;
}

/** Redis installed hi nahi hai — install instructions do */
function printInstallHelp() {
  console.error("");
  console.error("[Redis] Redis machine pe mila hi nahi. Install kar lo:");
  console.error("");
  console.error("  macOS:          brew install redis");
  console.error("  Ubuntu/Debian:  sudo apt install redis-server");
  console.error("  Docker:         docker compose up -d redis");
  console.error("");
  console.error("  Ya phir .env mein REDIS_URL kisi chal rahe Redis pe point karo.");
  console.error("");
}

async function main() {
  const rawUrl = process.env.REDIS_URL || DEFAULT_REDIS_URL;
  const target = parseRedisUrl(rawUrl);

  // Already chal raha hai? Bas nikal jao.
  if (await ping(target)) {
    console.log(`[Redis] Already running at ${target.host}:${target.port} ✓`);
    return;
  }

  // Remote Redis hum start nahi kar sakte — sirf bata dete hain.
  if (!LOCAL_HOSTS.has(target.host)) {
    console.warn(`[Redis] ${target.host}:${target.port} reachable nahi hai.`);
    console.warn("[Redis] Ye remote host hai, isliye hum ise start nahi kar rahe.");
    console.warn("[Redis] Docker use kar rahe ho toh: docker compose up -d redis");
    return; // Fail nahi karte — app khud connection error report karega
  }

  console.log(`[Redis] ${target.host}:${target.port} pe kuch nahi chal raha, start karte hain...`);

  const method = startRedis(target.port);

  if (!method) {
    printInstallHelp();
    process.exit(1);
  }

  if (await waitUntilReady(target)) {
    console.log(`[Redis] Started via ${method} — ready at ${target.host}:${target.port} ✓`);
    return;
  }

  console.error("");
  console.error(`[Redis] Start ho gaya (${method}) par ${READY_TIMEOUT_MS / 1000}s mein ready nahi hua.`);
  console.error("[Redis] Logs dekho: brew services info redis");
  console.error("");
  process.exit(1);
}

main().catch((err) => {
  console.error("[Redis] Unexpected error:", err instanceof Error ? err.message : err);
  process.exit(1);
});
