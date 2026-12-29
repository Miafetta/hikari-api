import { emptyAddress, object, type Address, type Coordinates, type Options } from "./status.ts";

function component(value: unknown): string | null {
  for (const item of Array.isArray(value) ? value : [value]) {
    if (typeof item === "string" && item.trim()) return item.trim();
  }
  return null;
}

async function lookup(point: Coordinates, key: string, timeout: number): Promise<Address | null> {
  const url = new URL("https://restapi.amap.com/v3/geocode/regeo");
  url.searchParams.set("key", key);
  url.searchParams.set("location", point.lon.toFixed(6) + "," + point.lat.toFixed(6));
  url.searchParams.set("extensions", "base");
  url.searchParams.set("output", "JSON");
  try {
    const response = await fetch(url, {
      redirect: "error", signal: AbortSignal.timeout(timeout), cache: "no-store",
    });
    if (!response.ok) return null;
    const body: unknown = await response.json();
    if (!object(body) || String(body.status) !== "1" || !object(body.regeocode)) return null;
    const parts = body.regeocode.addressComponent;
    if (!object(parts)) return null;
    const province = component(parts.province);
    const district = component(parts.district);
    let city = component(parts.city);
    if (!city && province && ["北京市", "天津市", "上海市", "重庆市"].includes(province)) city = province;
    return province || city || district ? { province, city, district } : null;
  } catch {
    // The URL and fetch errors can contain the API key and coordinates.
    return null;
  }
}

export const noLookup = { key: null, expires: 0, retry: 0 };

export async function reverse(
  db: D1Database, point: Coordinates, apiKey: string, options: Options, now: number,
) {
  // Key the single cache entry by the same four-decimal cell as the Python service.
  const cell = point.lat.toFixed(4) + "," + point.lon.toFixed(4);
  const encoder = new TextEncoder();
  const mac = await crypto.subtle.importKey(
    "raw", encoder.encode(apiKey), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const digest = await crypto.subtle.sign("HMAC", mac, encoder.encode("hikari-geo:" + cell));
  const key = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  const cached = await db.prepare(
    "SELECT data, expires_ms, retry_ms FROM hikari_status WHERE slot = 1 AND geo_key = ?",
  ).bind(key).first<{ data: string; expires_ms: number; retry_ms: number }>();
  const previous: Address = cached ? JSON.parse(cached.data) : emptyAddress();
  const { province, city, district } = previous;
  const address = { province, city, district };
  const expires = cached?.expires_ms ?? 0;
  const retry = cached?.retry_ms ?? 0;
  if (expires > now || retry > now) return { address, key, expires, retry };

  const timeout = Math.round(Math.min(5, Math.max(0.5, options.timeout_seconds ?? 5)) * 1000);
  const fresh = await lookup(point, apiKey, timeout);
  if (!fresh) {
    console.warn({ event: "geocode_unavailable" });
    return { address, key, expires, retry: now + timeout * 2 };
  }
  const ttl = Math.max(60, options.cache_ttl_seconds ?? 86400) * 1000;
  return { address: fresh, key, expires: now + ttl, retry: 0 };
}
