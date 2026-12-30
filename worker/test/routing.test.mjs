import assert from "node:assert/strict";
import test from "node:test";
import { routing } from "../routing.ts";

const domain = { HIKARI_CUSTOM_DOMAIN: "api.example.com" };
const route = { HIKARI_ROUTE_ORIGIN: "https://api.example.com" };
const migration = { HIKARI_MIGRATION_ORIGIN: route.HIKARI_ROUTE_ORIGIN };

test("custom domain owns the hostname without a path trigger", () => {
  assert.deepEqual(routing({ ...domain, HIKARI_MIGRATION_ORIGIN: "" }), {
    domains: ["api.example.com"],
    pattern: undefined,
  });
  assert.throws(() => routing({ ...domain, ...route }), /HIKARI_ROUTE_ORIGIN/);
  assert.throws(() => routing({ ...domain, ...migration }), /HIKARI_MIGRATION_ORIGIN/);
});

test("reject malformed custom domains", () => {
  for (const value of [
    "https://api.example.com", "api.example.com/hikari/*", "api.example.com:443",
    "*.example.com", "api..example.com", "-api.example.com", " api.example.com",
    "127.0.0.1", "a".repeat(64) + ".example.com",
  ]) {
    assert.throws(() => routing({ HIKARI_CUSTOM_DOMAIN: value }), /HIKARI_CUSTOM_DOMAIN/);
  }
});

test("local builds and optional migration route", () => {
  assert.deepEqual(routing({}), { domains: [], pattern: undefined });
  for (const env of [route, { ...route, ...migration }]) {
    assert.deepEqual(routing(env), { domains: [], pattern: "https://api.example.com/hikari/*" });
  }
});
