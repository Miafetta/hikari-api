CREATE TABLE IF NOT EXISTS hikari_status (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  upload_id TEXT NOT NULL,
  received_ms INTEGER NOT NULL,
  data TEXT CHECK (data IS NULL OR json_valid(data)),
  geo_key TEXT,
  expires_ms INTEGER NOT NULL DEFAULT 0,
  retry_ms INTEGER NOT NULL DEFAULT 0
);
