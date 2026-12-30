import { bindings, defineConfig, triggers } from "cf/config";
import { routing } from "./routing.ts";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Account-specific IDs and hostnames stay outside the repository.
const databaseId = process.env.HIKARI_D1_ID;
const { domains, pattern } = routing(process.env);
const blog = process.env.HIKARI_API_CORS_ORIGINS ?? "";

export default defineConfig({
  worker: {
    name: "hikari-api",
    compatibilityDate: "2026-12-29",
    entrypoint,
    workersDev: false,
    previewUrls: false,
    domains,
    triggers: pattern ? [triggers.fetch({ pattern })] : [],
    observability: {
      enabled: true,
      redactQueryString: true,
      logs: { enabled: true, invocationLogs: false },
      traces: { enabled: true, headSamplingRate: 0.01 },
    },
    env: {
      DB: bindings.d1({ name: "hikari-api", id: databaseId }),
      HIKARI_API_UPLOAD_TOKEN: bindings.secret(),
      HIKARI_API_CORS_ORIGINS: bindings.text(blog),
      HIKARI_MIGRATION_ORIGIN: bindings.text(
        process.env.HIKARI_MIGRATION_ORIGIN ?? "",
      ),
      HIKARI_API_OPTIONS: bindings.text(process.env.HIKARI_API_OPTIONS ?? "{}"),
      ...(process.env.HIKARI_ENABLE_AMAP === "1" && { AMAP_KEY: bindings.secret() }),
    },
  },
});
