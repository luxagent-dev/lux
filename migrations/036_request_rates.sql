BEGIN;
CREATE TABLE IF NOT EXISTS lux_request_rates (
  owner text NOT NULL,
  bucket text NOT NULL CHECK (bucket IN ('read','write')),
  window_start timestamptz NOT NULL,
  count integer NOT NULL DEFAULT 0,
  PRIMARY KEY (owner,bucket,window_start)
);
CREATE INDEX IF NOT EXISTS lux_request_rates_window ON lux_request_rates(window_start);
INSERT INTO lux_migrations(version) VALUES(36) ON CONFLICT DO NOTHING;
COMMIT;
