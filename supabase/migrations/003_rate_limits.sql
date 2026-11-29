-- 003: durable, atomic rate limiting and faucet idempotency (replaces per-instance in-memory counters).
-- Safe to run more than once. Only the service role touches these tables (RLS on, no policies).

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket text PRIMARY KEY,
  window_start timestamptz NOT NULL DEFAULT now(),
  count integer NOT NULL DEFAULT 0
);
ALTER TABLE rate_limits ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS faucet_grants (
  pubkey text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE faucet_grants ENABLE ROW LEVEL SECURITY;

-- One atomic statement: no read-then-write race between serverless instances.
CREATE OR REPLACE FUNCTION bump_rate_limit(p_bucket text, p_limit int, p_window_seconds int)
RETURNS TABLE(allowed boolean, remaining int, reset_in int) AS $$
DECLARE
  v_count integer;
  v_start timestamptz;
BEGIN
  INSERT INTO rate_limits AS rl (bucket, window_start, count)
  VALUES (p_bucket, now(), 1)
  ON CONFLICT (bucket) DO UPDATE SET
    count = CASE WHEN rl.window_start < now() - make_interval(secs => p_window_seconds) THEN 1 ELSE rl.count + 1 END,
    window_start = CASE WHEN rl.window_start < now() - make_interval(secs => p_window_seconds) THEN now() ELSE rl.window_start END
  RETURNING rl.count, rl.window_start INTO v_count, v_start;

  allowed := v_count <= p_limit;
  remaining := GREATEST(0, p_limit - v_count);
  reset_in := GREATEST(0, CEIL(EXTRACT(EPOCH FROM (v_start + make_interval(secs => p_window_seconds) - now()))))::int;
  RETURN NEXT;
END;
$$ LANGUAGE plpgsql;

REVOKE ALL ON FUNCTION bump_rate_limit(text, int, int) FROM PUBLIC, anon, authenticated;
