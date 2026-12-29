import { noLookup, reverse } from "./geocode.ts";
import { normalize, timestamp, validate, type Options } from "./status.ts";

const routes = new Map([
  ["/hikari/health", "GET"],
  ["/hikari/status", "GET"],
  ["/hikari/upload", "POST"],
]);
const maxBytes = 1024 * 1024;

async function authorized(header: string | null, expected: string) {
  if (!header || !/^Bearer /i.test(header)) return false;
  const digest = (s: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  const [actual, secret] = await Promise.all([digest(header.slice(7)), digest(expected)]);
  return crypto.subtle.timingSafeEqual(actual, secret);
}

async function readUpload(request: Request) {
  if (Number(request.headers.get("content-length")) > maxBytes) return 413;
  if (!request.body) return 422;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0, json = "";
  try {
    for await (const chunk of request.body) {
      size += chunk.byteLength;
      if (size > maxBytes) return 413;
      json += decoder.decode(chunk, { stream: true });
    }
    return validate(JSON.parse(json + decoder.decode())) ?? 422;
  } catch {
    return 422;
  }
}

function response(data: unknown, status = 200) {
  return Response.json(data, { status });
}

async function upload(request: Request, env: Env, options: Options, received: number) {
  if (!await authorized(request.headers.get("Authorization"), env.HIKARI_API_UPLOAD_TOKEN)) {
    return response({ detail: "Invalid upload token." }, 401);
  }
  const raw = await readUpload(request);
  if (raw === 413) return response({ detail: "Upload too large." }, 413);
  if (raw === 422) return response({ detail: "Invalid status JSON." }, 422);

  const id = crypto.randomUUID().replaceAll("-", "");
  const { data, point } = normalize(raw, options);
  const geo = data && point && env.AMAP_KEY
    ? await reverse(env.DB, point, env.AMAP_KEY, options, received)
    : noLookup;
  if (data && "address" in geo) Object.assign(data, geo.address);

  // A slow reverse lookup must never restore an older status after a private upload.
  await env.DB.prepare(
    "INSERT INTO hikari_status (slot, upload_id, received_ms, data, geo_key, expires_ms, retry_ms) " +
    "VALUES (1, ?, ?, ?, ?, ?, ?) ON CONFLICT(slot) DO UPDATE SET " +
    "upload_id = excluded.upload_id, received_ms = excluded.received_ms, data = excluded.data, " +
    "geo_key = excluded.geo_key, expires_ms = excluded.expires_ms, retry_ms = excluded.retry_ms " +
    "WHERE excluded.received_ms > hikari_status.received_ms OR " +
    "(excluded.received_ms = hikari_status.received_ms AND " +
    "(hikari_status.data IS NOT NULL OR excluded.data IS NULL))",
  ).bind(id, received, data && JSON.stringify(data), geo.key, geo.expires, geo.retry).run();
  return response({ ok: true, id, received_at: new Date(received).toISOString() });
}

async function dispatch(request: Request, env: Env) {
  const received = Date.now();
  const url = new URL(request.url);
  const method = routes.get(url.pathname);
  if (!method) return response({ detail: "Not Found" }, 404);
  if (request.method === "OPTIONS") return new Response(null, { status: 204 });
  if (request.method !== method) {
    return Response.json({ detail: "Method Not Allowed" }, { status: 405, headers: { Allow: method } });
  }
  if (url.pathname === "/hikari/health") return response({ ok: true });

  // Optional handover on a proxied HTTPS route. Only the existing, same-host
  // origin can serve requests, and only while the D1 table is still empty.
  const migrating = url.protocol === "https:" && url.origin === env.HIKARI_MIGRATION_ORIGIN;
  const options: Options = JSON.parse(env.HIKARI_API_OPTIONS || "{}");
  if (request.method === "POST") {
    if (!env.HIKARI_API_UPLOAD_TOKEN?.trim()) {
      if (migrating && !await env.DB.prepare("SELECT 1 FROM hikari_status WHERE slot = 1").first()) {
        return fetch(request, { redirect: "manual", cache: "no-store" });
      }
      return response({ detail: "Upload token is required but not configured." }, 503);
    }
    if (env.HIKARI_API_UPLOAD_TOKEN === "change-me") {
      return response({ detail: "Replace the example upload token." }, 503);
    }
    return upload(request, env, options, received);
  }

  const row = await env.DB.prepare(
    "SELECT received_ms, data FROM hikari_status WHERE slot = 1",
  ).first<{ received_ms: number; data: string | null }>();
  if (!row) {
    if (migrating) return fetch(request, { redirect: "manual", cache: "no-store" });
    return response({ online: false, updated_at: null, data: null });
  }
  return response({
    online: Date.now() - row.received_ms <= Math.max(1, options.online_threshold_seconds ?? 1800) * 1000,
    updated_at: timestamp(row.received_ms, options.output_timezone),
    data: row.data === null ? null : JSON.parse(row.data),
  });
}

export default {
  async fetch(request, env) {
    let result: Response;
    try {
      result = await dispatch(request, env);
    } catch {
      console.error({ event: "hikari_request_failed" });
      result = response({ detail: "Service temporarily unavailable." }, 503);
    }
    const headers = new Headers(result.headers);
    headers.set("Cache-Control", "no-store");
    const origin = request.headers.get("Origin");
    const allowed = (env.HIKARI_API_CORS_ORIGINS ?? "").split(",").map(s => s.trim());
    headers.append("Vary", "Origin");
    headers.delete("Access-Control-Allow-Origin");
    if (origin && (allowed.includes("*") || allowed.includes(origin))) {
      headers.set("Access-Control-Allow-Origin", origin);
      headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
    }
    return new Response(result.body, { headers, status: result.status });
  },
} satisfies ExportedHandler<Env>;
