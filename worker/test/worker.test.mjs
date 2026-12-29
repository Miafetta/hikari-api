import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Miniflare, Response } from "miniflare";

const output = ".cloudflare/output/v1/workers/default";
const worker = JSON.parse(readFileSync(output + "/worker.config.json", "utf8"));
const contents = readFileSync(output + "/bundle/index.js", "utf8");
const schema = readFileSync("migrations/0001_status.sql", "utf8");
const host = "https://status.example";
const blog = "https://blog.example";
const secret = "test-only";
const hidden = {
  model: "none", battery_raw: "none", wifi_raw: "none", net_raw: "none",
  location_raw: "none", current_app_name: "none", current_app_package: "none",
};
const located = { model: "A", location_raw: "last location=Location[fused 30.123456,120.567890 hAcc=10]" };

async function setup(t, overrides = {}, outbound = () => Response.error()) {
  const bindings = {
    HIKARI_API_UPLOAD_TOKEN: secret, HIKARI_API_CORS_ORIGINS: blog, ...overrides,
  };
  const env = { DB: { type: "d1", id: "local" } };
  for (const [name, value] of Object.entries(bindings)) {
    if (value != null) env[name] = { type: "text", value };
  }
  const mf = new Miniflare({
    cf: false,
    enableDevRegistry: false,
    workers: [{
      config: {
        name: "test", compatibilityDate: worker.compatibilityDate, env,
        manifest: {
          mainModule: "index.js",
          modules: { "index.js": { type: "esm", contents } },
        },
      },
      dev: { outboundService: { type: "fetcher", handler: outbound } },
    }],
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("DB");
  await db.prepare(schema).run();
  const call = (path, init) => mf.dispatchFetch(host + "/hikari/" + path, init);
  const get = async () => (await call("status")).json();
  const post = (data, auth = "Bearer " + secret) => call("upload", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(auth && { Authorization: auth }) },
    body: typeof data === "string" ? data : JSON.stringify(data),
  });
  return { db, call, get, post, mf };
}

test("empty store, health, CORS and method boundaries", async t => {
  const { call, get } = await setup(t);
  assert.deepEqual(await get(), { online: false, updated_at: null, data: null });
  assert.deepEqual(await (await call("health")).json(), { ok: true });
  const resp = await call("status", { headers: { Origin: blog } });
  assert.equal(resp.headers.get("Access-Control-Allow-Origin"), blog);
  assert.equal(resp.headers.get("Cache-Control"), "no-store");
  const foreign = await call("status", { headers: { Origin: "https://other.example" } });
  assert.equal(foreign.headers.get("Access-Control-Allow-Origin"), null);
  assert.equal((await call("upload", { method: "OPTIONS", headers: { Origin: blog } })).status, 204);
  assert.equal((await call("upload")).status, 405);
  assert.equal((await call("other")).status, 404);
});

test("invalid credentials, malformed bodies and oversized uploads never write", async t => {
  const { post, get } = await setup(t);
  for (const header of ["", "Basic " + secret, "Bearer wrong", "Bearer  " + secret]) {
    assert.equal((await post({}, header)).status, 401);
  }
  for (const body of ["{", [], null, { data: true }, { battery_raw: 1 }]) {
    assert.equal((await post(body)).status, 422);
  }
  assert.equal((await post({ model: "x".repeat(1024 * 1024) })).status, 413);
  assert.equal((await get()).updated_at, null);
});

test("Android status, timestamps, privacy, wrapped input and expiration", async t => {
  const { db, post, get } = await setup(t, {
    HIKARI_API_OPTIONS: JSON.stringify({ device_aliases: { A: "Demo" }, network_aliases: { "3g": "UMTS" } }),
  });
  const r = await post({
    ...located, battery_raw: "status: 3\n  level: 87\n USB powered: true",
    wifi_raw: 'Wifi is connected\nWifiInfo: SSID: "Cafe", BSSID: internal',
    net_raw: "LTE,NR/NR_NSA|Unknown 3G", current_app_name: "Music", current_app_package: "hidden.pkg",
  }, "bearer " + secret);
  assert.equal(r.status, 200);
  const receipt = await r.json();
  assert.ok(receipt.ok);
  assert.match(receipt.id, /^[a-f0-9]{32}$/);
  assert.match(receipt.received_at, /Z$/);
  const status = await get();
  assert.equal(status.online, true);
  assert.match(status.updated_at, /\+08:00$/);
  assert.equal(Date.parse(status.updated_at), Date.parse(receipt.received_at));
  assert.deepEqual(status.data, {
    device_name: "Demo", battery_level: 87, battery_charging: true, wifi_connected: true,
    wifi_ssid: "Cafe", network_type: "4G | 5G | UMTS", current_app: "Music",
    province: null, city: null, district: null,
  });
  const row = await db.prepare("SELECT * FROM hikari_status").first();
  assert.doesNotMatch(JSON.stringify(row), /hidden\.pkg|30\.123456|internal|location_raw|_raw|test-only/);
  await post({ client_ip: "192.0.2.1", data: { model: "B", location_text: "浙江省杭州市西湖区" } });
  const { data } = await get();
  assert.deepEqual([data.province, data.city, data.district], ["浙江省", "杭州市", "西湖区"]);
  assert.equal(data.current_app, null);
  assert.equal(data.wifi_ssid, null);
  await db.prepare("UPDATE hikari_status SET received_ms = received_ms - 1801000").run();
  assert.equal((await get()).online, false);
  assert.equal((await get()).data.device_name, "B");
  await post(hidden);
  const privateStatus = await get();
  assert.equal(privateStatus.data, null);
  assert.ok(privateStatus.online && privateStatus.updated_at);
  assert.equal((await db.prepare("SELECT COUNT(*) as n FROM hikari_status").first()).n, 1);
});

test("Amap uses only the latest location, keeps stale data on errors and clears it in private mode", async t => {
  const calls = [];
  let failure = false;
  const { db, get, post } = await setup(t, { AMAP_KEY: "mock-key" }, request => {
    calls.push(new URL(request.url));
    if (failure) return Response.json({ status: "0" });
    return Response.json({
      status: "1", regeocode: { addressComponent: { province: "上海市", city: [], district: ["浦东新区"] } },
    });
  });
  assert.equal((await post(located)).status, 200);
  assert.equal((await get()).data.city, "上海市");
  assert.equal(calls[0].host, "restapi.amap.com");
  assert.equal(calls[0].searchParams.get("location"), "120.567890,30.123456");
  await post({ ...located, model: "Next" });
  assert.equal((await get()).data.device_name, "Next");
  assert.equal(calls.length, 1);
  failure = true;
  await db.prepare("UPDATE hikari_status SET expires_ms = 0").run();
  await post(located);
  await post(located);
  assert.equal(calls.length, 2);
  assert.equal((await get()).data.district, "浦东新区");
  await post({ location_raw: "lat=31.2345 lon=121.6789" });
  assert.equal(calls.length, 3);
  assert.equal((await get()).data.city, null);
  await post(hidden);
  const row = await db.prepare("SELECT * FROM hikari_status").first();
  assert.equal(row.data, null);
  assert.equal(row.geo_key, null);
  assert.equal(row.retry_ms, 0);
  assert.equal(calls.length, 3);
});

test("a slow geocoder cannot undo a newer privacy update", { timeout: 10000 }, async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { get, post } = await setup(t, { AMAP_KEY: "test" }, async () => {
    started.resolve();
    await release.promise;
    return Response.json({ status: "1", regeocode: { addressComponent: { city: "Test" } } });
  });
  const slow = post(located);
  await started.promise;
  try {
    assert.equal((await post(hidden)).status, 200);
  } finally {
    release.resolve();
  }
  assert.equal((await slow).status, 200);
  assert.equal((await get()).data, null);
});

test("no secret fails closed without an explicit migration origin", async t => {
  const { post } = await setup(t, { HIKARI_API_UPLOAD_TOKEN: null });
  assert.equal((await post(located)).status, 503);
});

test("handover forwards to the same origin only until first local write", async t => {
  const calls = [];
  const { get, post, db, mf } = await setup(t, {
    HIKARI_API_UPLOAD_TOKEN: null, HIKARI_MIGRATION_ORIGIN: host,
  }, async request => {
    calls.push([request.method, request.url, await request.text(), request.headers.get("Authorization")]);
    return Response.json({ upstream: true });
  });
  assert.equal((await get()).upstream, true);
  assert.equal((await (await post(hidden)).json()).upstream, true);
  assert.deepEqual(calls[1], ["POST", host + "/hikari/upload", JSON.stringify(hidden), "Bearer " + secret]);
  const other = await mf.dispatchFetch("https://other.example/hikari/upload", { method: "POST" });
  assert.equal(other.status, 503);
  await db.prepare("INSERT INTO hikari_status (slot, upload_id, received_ms) VALUES (1, 'id', 1)").run();
  assert.equal((await post(located)).status, 503);
  assert.equal((await get()).data, null);
  assert.equal(calls.length, 2);
});

test("with a configured secret, preserve the old status until a valid upload", async t => {
  const { get, post } = await setup(t, { HIKARI_MIGRATION_ORIGIN: host }, () => Response.json({ old: true }));
  assert.ok((await get()).old);
  assert.equal((await post({}, "Bearer invalid")).status, 401);
  assert.ok((await get()).old);
  assert.equal((await post({ model: "new" })).status, 200);
  assert.equal((await get()).data.device_name, "new");
});

test("a broken database is not reported as a successful save or a reason to forward uploads", async t => {
  let forwarded = 0;
  const { db, post, call } = await setup(t, { HIKARI_MIGRATION_ORIGIN: host }, () => {
    forwarded++;
    return Response.json({ old: true });
  });
  await db.prepare("DROP TABLE hikari_status").run();
  assert.equal((await post(hidden)).status, 503);
  assert.equal((await call("status")).status, 503);
  assert.equal(forwarded, 0);
});

test("custom privacy, time zone, truncation and direct address take precedence", async t => {
  let requests = 0;
  const { post, get } = await setup(t, {
    HIKARI_API_OPTIONS: JSON.stringify({
      private_values: ["hidden", "none"], output_timezone: "-0330", max_raw_value_length: 100,
    }),
    AMAP_KEY: "example",
  }, () => { requests++; return Response.error(); });
  await post({
    ...located, location: { province: "A", district: "B" }, model: "😀".repeat(120),
    current_app_name: "HiDDen", battery_raw: "level: 115\nstatus: 5",
  });
  const { data, updated_at } = await get();
  assert.match(updated_at, /-03:30$/);
  assert.equal(data.device_name, "😀".repeat(100) + "\n...[truncated]");
  assert.equal(data.current_app, null);
  assert.equal(data.district, "B");
  assert.equal(data.battery_level, 100);
  assert.equal(data.battery_charging, true);
  assert.equal(requests, 0);
  await post({ data: { model: "HIDDEN", net_raw: "none" } });
  assert.equal((await get()).data, null);
});
