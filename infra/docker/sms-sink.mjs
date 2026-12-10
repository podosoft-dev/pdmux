// Dev/test SMS sink — the "Mailpit for SMS". The app posts outgoing SMS here
// (via SMS_WEBHOOK_URL) instead of a real provider, and tests read them back
// over REST. It also captures any request posted to /hooks/<name> (for example
// operator-notification webhooks and a Pushover stand-in) for GET /hooks.
// /hooks/telegram/bot<token>/<method> is a Telegram Bot API stand-in: calls are
// recorded as `telegram/<method>` (never the token), and getUpdates serves the
// updates a test posts to /telegram/updates.
// Development only; never runs in production (see the `dev` profile in
// docker-compose.yml). It uses Bun-compatible standard library APIs and runs
// on the same pinned Bun Alpine runtime as generated applications.
import { createServer } from "node:http";

const PORT = Number(process.env.PORT ?? 8095);
/** @type {{to: string, body: string, receivedAt: string}[]} */
let messages = [];
/** @type {{name: string, contentType: string, headers: Record<string, string>, body: string, receivedAt: string}[]} */
let hooks = [];
const MAX_HOOKS = 200;
/** @type {{update_id: number}[]} */
let telegramUpdates = [];
let nextUpdateId = 1;
let telegramMessageId = 1;

/** The Bot API's answer to `method`; getUpdates is answered from telegramUpdates. */
const telegramResult = (method, body) => {
  if (method === "getUpdates") {
    const offset = typeof body.offset === "number" ? body.offset : 0;
    return telegramUpdates.filter((update) => update.update_id >= offset);
  }
  if (method === "getMe") return { id: 1, is_bot: true, first_name: "Sink", username: "podokit_sink_bot" };
  if (method === "answerCallbackQuery") return true;
  return { message_id: telegramMessageId++, chat: { id: body.chat_id ?? 0 }, date: Math.floor(Date.now() / 1000) };
};

const send = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

createServer((req, res) => {
  const { method, url } = req;
  if (method === "GET" && url === "/readyz") return send(res, 200, { status: "ok" });
  if (method === "GET" && url === "/messages") return send(res, 200, messages);
  if (method === "DELETE" && url === "/messages") {
    messages = [];
    return send(res, 200, { cleared: true });
  }
  if (method === "GET" && url === "/hooks") return send(res, 200, hooks);
  if (url === "/telegram/updates" && method === "DELETE") {
    telegramUpdates = [];
    return send(res, 200, { cleared: true });
  }
  if (url === "/telegram/updates" && method === "POST") {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let update = {};
      try {
        update = raw ? JSON.parse(raw) : {};
      } catch {
        return send(res, 400, { error: "invalid JSON" });
      }
      const queued = { ...update, update_id: nextUpdateId++ };
      telegramUpdates.push(queued);
      telegramUpdates = telegramUpdates.slice(-MAX_HOOKS);
      send(res, 201, queued);
    });
    return;
  }
  const telegram = method === "POST" ? /^\/hooks\/telegram\/bot[^/]+\/(\w+)$/.exec(url ?? "") : null;
  if (telegram) {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }
      const name = `telegram/${telegram[1]}`;
      // getUpdates is polled every second or so; recording it would push out the rest.
      if (telegram[1] !== "getUpdates") {
        hooks.unshift({ name, contentType: req.headers["content-type"] ?? "", headers: {}, body: raw, receivedAt: new Date().toISOString() });
        hooks = hooks.slice(0, MAX_HOOKS);
      }
      send(res, 200, { ok: true, result: telegramResult(telegram[1], body) });
    });
    return;
  }
  if (method === "DELETE" && url === "/hooks") {
    hooks = [];
    return send(res, 200, { cleared: true });
  }
  if (method === "POST" && url?.startsWith("/hooks/")) {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const name = url.slice("/hooks/".length);
      // Keep only PodoKit's own headers (a signed webhook's timestamp and signature).
      const headers = Object.fromEntries(
        Object.entries(req.headers).filter(([key, value]) => key.startsWith("x-podokit-") && typeof value === "string"),
      );
      hooks.unshift({ name, contentType: req.headers["content-type"] ?? "", headers, body: raw, receivedAt: new Date().toISOString() });
      hooks = hooks.slice(0, MAX_HOOKS);
      // Pushover answers {"status":1}; any 2xx JSON satisfies a generic webhook.
      send(res, 200, { status: 1 });
    });
    return;
  }
  if (method === "POST" && url === "/sms") {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let payload = {};
      try {
        payload = raw ? JSON.parse(raw) : {};
      } catch {
        payload = { body: raw };
      }
      messages.unshift({ to: payload.to ?? payload.phoneNumber ?? "", body: payload.body ?? payload.code ?? raw, receivedAt: new Date().toISOString() });
      send(res, 202, { accepted: true });
    });
    return;
  }
  send(res, 404, { error: "not found" });
}).listen(PORT, () => console.log(`[sms-sink] listening on ${PORT}`));
