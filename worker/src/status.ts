type Raw = Record<string, unknown>;
type Aliases = Record<string, string | null>;
export type Address = { province: string | null; city: string | null; district: string | null };
export type Coordinates = { lat: number; lon: number };
export type Options = {
  device_aliases?: Record<string, string>;
  network_aliases?: Aliases;
  private_values?: string[];
  max_raw_value_length?: number;
  online_threshold_seconds?: number;
  output_timezone?: string;
  cache_ttl_seconds?: number;
  timeout_seconds?: number;
};

const networks: Aliases = {
  nr: "5G", nr_sa: "5G", nr_nsa: "5G", lte: "4G", iwlan: "Wi-Fi Calling", unknown: null,
};
const fields = [
  "model", "battery_raw", "window_raw", "wifi_raw", "net_raw", "location_raw",
  "current_app_package", "current_app_name",
];

export function object(value: unknown): value is Raw {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validate(body: unknown): Raw | null {
  if (!object(body) || (body.data != null && !object(body.data))) return null;
  if (fields.some(key => body[key] != null && typeof body[key] !== "string")) return null;
  return body.data ?? body;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function network(raw: string | null, overrides: Aliases = {}) {
  const aliases = new Map(Object.entries(networks));
  for (const [key, value] of Object.entries(overrides)) aliases.set(key.toLowerCase(), value);
  const types = new Set<string>();
  for (const part of raw?.split(/[,/|\s]+/) ?? []) {
    const key = part.toLowerCase();
    const mapped = aliases.has(key) ? aliases.get(key) : part;
    if (mapped) types.add(mapped);
  }
  return [...types].join(" | ") || null;
}

function battery(raw: string) {
  const level = /^\s*level:\s*(\d{1,3})\s*$/im.exec(raw)?.[1];
  const powered = [...raw.matchAll(/^\s*(?:AC|USB|Wireless|Dock)\s+powered:\s*(true|false)\s*$/gim)];
  const status = /^\s*status:\s*(\d+)\s*$/im.exec(raw)?.[1];
  let charging: boolean | null = powered.length ? false : null;
  if (status) charging = status === "2" || status === "5";
  if (powered.some(match => match[1].toLowerCase() === "true")) charging = true;
  return { battery_level: level ? Math.min(100, Number(level)) : null, battery_charging: charging };
}

function coordinates(raw: string): Coordinates | null {
  const patterns = [
    /lat(?:itude)?[=: ]+([+-]?\d{1,2}(?:\.\d+)?).*?(?:lon(?:gitude)?|lng)[=: ]+([+-]?\d{1,3}(?:\.\d+)?)/is,
    /([+-]?\d{1,2}(?:\.\d+)?)\s*,\s*([+-]?\d{1,3}(?:\.\d+)?)/,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(raw);
    if (!match) continue;
    const lat = Number(match[1]), lon = Number(match[2]);
    if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180) return { lat, lon };
  }
  return null;
}

export function emptyAddress(): Address {
  return { province: null, city: null, district: null };
}

function parseLocation(raw: Raw, clean: (v: unknown) => string | null) {
  const fromFields = (v: Raw): Address => ({
    province: clean(v.province), city: clean(v.city), district: clean(v.district),
  });
  const direct = fromFields(raw);
  if (direct.province || direct.city || direct.district) return { address: direct };
  const label = clean(raw.location_text);
  if (!label && object(raw.location)) return { address: fromFields(raw.location) };
  if (label || typeof raw.location === "string") {
    const value = label ?? clean(raw.location);
    if (!value) return { address: emptyAddress() };
    const parts = value.length <= 128 &&
      /^(.+?(?:省|自治区|特别行政区|市))?(.+?(?:市|自治州|地区|盟))?(.+?(?:区|县|市|旗))?$/.exec(value);
    const address = parts
      ? { province: parts[1] || null, city: parts[2] || null, district: parts[3] || null }
      : { ...emptyAddress(), district: value };
    return { address };
  }
  return { address: emptyAddress(), point: coordinates(clean(raw.location_raw) ?? "") };
}

// The point is kept separate so it can never be serialized as part of public data.
export function normalize(input: Raw, options: Options) {
  const hidden = new Set((options.private_values ?? ["none"]).map(s => s.toLowerCase()));
  const clean = (v: unknown) => {
    const s = text(v).trim();
    return s && !hidden.has(s.toLowerCase()) ? s : null;
  };
  const max = Math.max(100, options.max_raw_value_length ?? 20000);
  const raw: Raw = Object.create(null);
  for (const [key, v] of Object.entries(input)) {
    if (typeof v === "string" && v.length > max) {
      const chars = Array.from(v);
      raw[key] = chars.length > max ? chars.slice(0, max).join("") + "\n...[truncated]" : v;
    } else raw[key] = v;
  }
  const values = Object.values(raw).filter(v => v != null && (typeof v !== "string" || v.trim()));
  if (values.length && values.every(v => typeof v === "string" && hidden.has(v.trim().toLowerCase()))) {
    return { data: null, point: null };
  }

  const model = clean(raw.model);
  const aliases = options.device_aliases ?? {};
  const wifi = text(raw.wifi_raw);
  const ssid = /\bSSID:\s*"?([^",\n]+)"?/i.exec(wifi)?.[1];
  const { address, point } = parseLocation(raw, clean);
  return {
    data: {
      device_name: model && Object.hasOwn(aliases, model) ? aliases[model] : model,
      ...battery(text(raw.battery_raw)),
      wifi_connected: wifi ? /Wifi\s+is\s+connected/i.test(wifi) : null,
      wifi_ssid: clean(ssid?.replace(/^<+|>+$/g, "")),
      network_type: network(clean(raw.net_raw), options.network_aliases),
      current_app: clean(raw.current_app_name),
      ...address,
    },
    point,
  };
}

export function timestamp(ms: number, offset = "+08:00") {
  const parts = /^([+-])(\d{2}):?(\d{2})$/.exec(offset.trim());
  if (!parts || Number(parts[2]) > 23 || Number(parts[3]) > 59) return new Date(ms).toISOString();
  const minutes = (Number(parts[2]) * 60 + Number(parts[3])) * (parts[1] === "-" ? -1 : 1);
  if (!minutes) return new Date(ms).toISOString();
  return new Date(ms + minutes * 60000).toISOString().slice(0, -1) + parts[1] + parts[2] + ":" + parts[3];
}
