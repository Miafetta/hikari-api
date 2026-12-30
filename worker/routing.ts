import { isIP } from "node:net";

export function routing(env: NodeJS.ProcessEnv) {
  const domain = env.HIKARI_CUSTOM_DOMAIN;
  const origin = env.HIKARI_ROUTE_ORIGIN;
  if (domain) {
    if (origin || env.HIKARI_MIGRATION_ORIGIN) {
      throw new Error(
        "Unset HIKARI_ROUTE_ORIGIN and HIKARI_MIGRATION_ORIGIN when using HIKARI_CUSTOM_DOMAIN",
      );
    }
    const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
    if (
      domain.length > 253 ||
      !domain.includes(".") ||
      isIP(domain) ||
      !domain.split(".").every((part) => label.test(part))
    ) {
      throw new Error("HIKARI_CUSTOM_DOMAIN must be a hostname like api.example.com");
    }
  }
  return { domains: domain ? [domain] : [], pattern: origin ? origin + "/hikari/*" : undefined };
}
