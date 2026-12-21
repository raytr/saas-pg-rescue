-- Targeted PostgreSQL Optimization Pass (run AFTER capturing baseline BEFORE metrics)

-- 1. Composite covering index for workspace revenue dashboards (eliminates Seq Scan + heap fetches)
CREATE INDEX IF NOT EXISTS idx_invoices_ws_status_issued_cov
  ON invoices (workspace_id, status, issued_at DESC)
  INCLUDE (amount_cents, customer_email);

-- 2. Partial index for hot operational queue: only overdue/pending invoices (~18% of table)
CREATE INDEX IF NOT EXISTS idx_invoices_actionable_due
  ON invoices (workspace_id, issued_at DESC)
  INCLUDE (amount_cents, status, customer_email)
  WHERE status IN ('pending', 'overdue');

-- 3. Composite index for cursor pagination over invoices (issued_at DESC, id DESC)
CREATE INDEX IF NOT EXISTS idx_invoices_cursor_ws
  ON invoices (workspace_id, issued_at DESC, id DESC);

-- 4. Composite index for API usage analytics & p95 latency rollups
CREATE INDEX IF NOT EXISTS idx_usage_events_ws_created_cov
  ON usage_events (workspace_id, created_at DESC)
  INCLUDE (event_type, latency_ms, status_code);

-- 5. Partial index for error-rate monitoring (5xx / 4xx)
CREATE INDEX IF NOT EXISTS idx_usage_events_errors
  ON usage_events (workspace_id, created_at DESC)
  WHERE status_code >= 400;

-- 6. Retention index for safe batched cleanup of stale audit logs (>90 days)
CREATE INDEX IF NOT EXISTS idx_audit_logs_created
  ON audit_logs (created_at);

ANALYZE workspaces;
ANALYZE users;
ANALYZE invoices;
ANALYZE usage_events;
ANALYZE audit_logs;
