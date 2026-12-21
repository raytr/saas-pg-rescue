import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import jwt from 'jsonwebtoken';
import pg from 'pg';
import { z } from 'zod';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres@127.0.0.1:54329/saas_rescue';
const JWT_SECRET = process.env.JWT_SECRET || 'dev-only-change-in-production-secret-32b';
const PORT = Number(process.env.PORT || 4001);

export const pool = new pg.Pool({
  connectionString: DATABASE_URL,
  max: 20,
  idleTimeoutMillis: 30000,
});

// Redis-compatible TTL cache layer (swap with ioredis client in docker-compose production mode)
export class TtlCache {
  constructor(defaultTtlMs = 15000) {
    this.store = new Map();
    this.defaultTtlMs = defaultTtlMs;
    this.hits = 0;
    this.misses = 0;
  }
  get(key) {
    const entry = this.store.get(key);
    if (!entry) { this.misses++; return null; }
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      this.misses++;
      return null;
    }
    this.hits++;
    return entry.value;
  }
  set(key, value, ttlMs = this.defaultTtlMs) {
    this.store.set(key, { value, expiresAt: Date.now() + ttlMs });
  }
  invalidatePrefix(prefix) {
    for (const k of this.store.keys()) {
      if (k.startsWith(prefix)) this.store.delete(k);
    }
  }
  stats() {
    const total = this.hits + this.misses;
    return { entries: this.store.size, hits: this.hits, misses: this.misses, hitRate: total ? +(this.hits / total * 100).toFixed(1) : 0 };
  }
}

export const cache = new TtlCache(15000);

// Sliding-window rate limiter middleware
const buckets = new Map();
export function rateLimit({ windowMs = 60000, max = 120 } = {}) {
  return (req, res, next) => {
    const key = `${req.ip}:${req.baseUrl}${req.path}`;
    const now = Date.now();
    const list = (buckets.get(key) || []).filter((t) => now - t < windowMs);
    if (list.length >= max) {
      res.setHeader('Retry-After', String(Math.ceil(windowMs / 1000)));
      return res.status(429).json({ error: 'Rate limit exceeded. Try again shortly.' });
    }
    list.push(now);
    buckets.set(key, list);
    next();
  };
}

// JWT + RBAC middleware
export function requireAuth(allowedRoles = ['owner', 'admin', 'member', 'viewer']) {
  return (req, res, next) => {
    const header = req.headers.authorization || '';
    if (!header.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Missing Bearer token' });
    }
    try {
      const payload = jwt.verify(header.slice(7), JWT_SECRET);
      if (!allowedRoles.includes(payload.role)) {
        return res.status(403).json({ error: 'Insufficient permissions for this resource' });
      }
      req.user = payload;
      next();
    } catch {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }
  };
}

export function createApp({ skipRateLimit = false } = {}) {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '1mb' }));

  const limiter = skipRateLimit ? (_req, _res, next) => next() : rateLimit({ windowMs: 60000, max: 300 });

  app.get('/api/health', async (_req, res) => {
    const db = await pool.query('SELECT NOW() AS ts, current_database() AS db');
    res.json({ status: 'ok', database: db.rows[0].db, timestamp: db.rows[0].ts, cache: cache.stats() });
  });

  // Auth login endpoint (validates credentials with Zod, issues short-lived JWT)
  const loginSchema = z.object({ email: z.string().email(), password: z.string().min(4) });
  app.post('/api/v1/auth/login', limiter, async (req, res, next) => {
    try {
      const parsed = loginSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: 'Invalid payload', details: parsed.error.flatten() });
      const hash = crypto.createHash('sha256').update(`demo-salt:${parsed.data.password}`).digest('hex');
      const result = await pool.query(
        'SELECT id, workspace_id, email, role FROM users WHERE email = $1 AND password_hash = $2',
        [parsed.data.email, hash]
      );
      if (result.rowCount === 0) return res.status(401).json({ error: 'Invalid email or password' });
      const user = result.rows[0];
      const token = jwt.sign({ sub: user.id, workspaceId: user.workspace_id, email: user.email, role: user.role }, JWT_SECRET, { expiresIn: '2h' });
      res.json({ token, user });
    } catch (err) { next(err); }
  });

  // Public read of the real measured benchmark report for the live React dashboard
  app.get('/api/v1/benchmark-results', async (_req, res, next) => {
    try {
      const raw = await fs.readFile(path.resolve(__dirname, '../bench/results.json'), 'utf8');
      res.json(JSON.parse(raw));
    } catch {
      res.status(404).json({ error: 'Run npm run bench first to generate real results.json' });
    }
  });

  // Legacy unoptimized endpoint (kept for reproducible BEFORE comparison in dashboard/bench)
  app.get('/api/v1/legacy/dashboard', async (req, res, next) => {
    try {
      const workspaceId = Number(req.query.workspaceId || 1);
      // Intentional anti-pattern #1: separate queries per status (N+1 style) + uncached full scan
      const statuses = ['paid', 'pending', 'overdue', 'void'];
      const breakdown = {};
      for (const s of statuses) {
        const r = await pool.query(
          `SELECT count(*)::int AS cnt, COALESCE(sum(amount_cents),0)::bigint AS total
           FROM invoices WHERE workspace_id = $1 AND status = $2 AND issued_at >= NOW() - INTERVAL '90 days'`,
          [workspaceId, s]
        );
        breakdown[s] = { count: r.rows[0].cnt, totalCents: Number(r.rows[0].total) };
      }
      const events = await pool.query(
        `SELECT count(*)::int AS total_calls,
                avg(latency_ms)::numeric(10,1) AS avg_latency,
                sum(CASE WHEN status_code >= 400 THEN 1 ELSE 0 END)::int AS errors
         FROM usage_events WHERE workspace_id = $1 AND created_at >= NOW() - INTERVAL '30 days'`,
        [workspaceId]
      );
      res.json({ mode: 'legacy_unoptimized', workspaceId, breakdown, events: events.rows[0] });
    } catch (err) { next(err); }
  });

  // Hardened & optimized dashboard summary (single-query rollup + Redis-compatible TTL cache + Zod)
  const wsQuerySchema = z.object({ workspaceId: z.coerce.number().int().positive().default(1) });
  app.get('/api/v1/dashboard', limiter, requireAuth(['owner', 'admin', 'member', 'viewer']), async (req, res, next) => {
    try {
      const parsed = wsQuerySchema.safeParse(req.query);
      if (!parsed.success) return res.status(400).json({ error: 'Invalid workspaceId' });
      const { workspaceId } = parsed.data;
      const cacheKey = `dashboard:ws:${workspaceId}`;
      const cached = cache.get(cacheKey);
      if (cached) return res.json({ ...cached, cacheStatus: 'HIT' });

      const [invRes, evRes, wsRes] = await Promise.all([
        pool.query(
          `SELECT
             status,
             count(*)::int AS cnt,
             COALESCE(sum(amount_cents), 0)::bigint AS total_cents
           FROM invoices
           WHERE workspace_id = $1 AND issued_at >= NOW() - INTERVAL '90 days'
           GROUP BY status`,
          [workspaceId]
        ),
        pool.query(
          `SELECT
             count(*)::int AS total_calls,
             COALESCE(percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms), 0)::numeric(10,1) AS p95_latency,
             COALESCE(avg(latency_ms), 0)::numeric(10,1) AS avg_latency,
             count(*) FILTER (WHERE status_code >= 400)::int AS errors
           FROM usage_events
           WHERE workspace_id = $1 AND created_at >= NOW() - INTERVAL '30 days'`,
          [workspaceId]
        ),
        pool.query('SELECT id, name, plan, region FROM workspaces WHERE id = $1', [workspaceId]),
      ]);

      const breakdown = { paid: { count: 0, totalCents: 0 }, pending: { count: 0, totalCents: 0 }, overdue: { count: 0, totalCents: 0 }, void: { count: 0, totalCents: 0 } };
      for (const row of invRes.rows) {
        breakdown[row.status] = { count: row.cnt, totalCents: Number(row.total_cents) };
      }
      const payload = {
        mode: 'optimized_cached',
        workspace: wsRes.rows[0] || { id: workspaceId, name: `Workspace ${workspaceId}`, plan: 'pro', region: 'us-east' },
        breakdown,
        events: evRes.rows[0],
        generatedAt: new Date().toISOString(),
      };
      cache.set(cacheKey, payload, 15000);
      res.json({ ...payload, cacheStatus: 'MISS' });
    } catch (err) { next(err); }
  });

  // Cursor-paginated invoices endpoint (replaces slow OFFSET pagination)
  const listSchema = z.object({
    workspaceId: z.coerce.number().int().positive().default(1),
    status: z.enum(['all', 'paid', 'pending', 'overdue', 'void']).default('all'),
    limit: z.coerce.number().int().min(1).max(100).default(15),
    cursorIssuedAt: z.string().datetime().optional(),
    cursorId: z.coerce.number().int().positive().optional(),
  });
  app.get('/api/v1/invoices', limiter, requireAuth(['owner', 'admin', 'member', 'viewer']), async (req, res, next) => {
    try {
      const parsed = listSchema.safeParse(req.query);
      if (!parsed.success) return res.status(400).json({ error: 'Invalid query parameters', details: parsed.error.flatten() });
      const { workspaceId, status, limit, cursorIssuedAt, cursorId } = parsed.data;

      const params = [workspaceId];
      let where = 'WHERE workspace_id = $1';
      if (status !== 'all') {
        params.push(status);
        where += ` AND status = $${params.length}`;
      }
      if (cursorIssuedAt && cursorId) {
        params.push(cursorIssuedAt, cursorId);
        where += ` AND (issued_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::bigint)`;
      }
      params.push(limit + 1);

      const { rows } = await pool.query(
        `SELECT id::text, customer_email, status, amount_cents, currency, issued_at, paid_at
         FROM invoices ${where}
         ORDER BY issued_at DESC, id DESC
         LIMIT $${params.length}`,
        params
      );
      const hasMore = rows.length > limit;
      const items = hasMore ? rows.slice(0, limit) : rows;
      const last = items[items.length - 1];
      res.json({
        items,
        hasMore,
        nextCursor: hasMore && last ? { cursorIssuedAt: last.issued_at, cursorId: last.id } : null,
      });
    } catch (err) { next(err); }
  });

  // Admin-only retention cleanup dry-run (RBAC protected)
  app.post('/api/v1/admin/retention-preview', limiter, requireAuth(['owner', 'admin']), async (_req, res, next) => {
    try {
      const r = await pool.query(`SELECT count(*)::int AS stale_logs FROM audit_logs WHERE created_at < NOW() - INTERVAL '90 days'`);
      res.json({ staleLogsOlderThan90Days: r.rows[0].stale_logs, retentionPolicyDays: 90, dryRun: true });
    } catch (err) { next(err); }
  });

  // Serve built React UI if present
  const webDist = path.resolve(__dirname, '../web/dist');
  app.use(express.static(webDist));
  app.get('/{*splat}', async (req, res, next) => {
    if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
    try {
      await fs.access(path.join(webDist, 'index.html'));
      res.sendFile(path.join(webDist, 'index.html'));
    } catch {
      next();
    }
  });

  // Structured error handler (never leaks stack traces to clients)
  app.use((err, _req, res, _next) => {
    console.error('[API Error]', err.message);
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const app = createApp();
  app.listen(PORT, () => console.log(`SaaS Rescue API listening on http://127.0.0.1:${PORT}`));
}
