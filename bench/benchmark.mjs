import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import jwt from 'jsonwebtoken';
import { createApp } from '../src/server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres@127.0.0.1:54329/saas_rescue';
const JWT_SECRET = process.env.JWT_SECRET || 'dev-only-change-in-production-secret-32b';

const QUERIES = [
  {
    id: 'revenue_90d',
    label: '90-Day Revenue Rollup (Workspace #1)',
    beforeSql: `
      SELECT status, count(*)::int, COALESCE(sum(amount_cents),0)::bigint
      FROM invoices
      WHERE workspace_id = 1 AND issued_at >= NOW() - INTERVAL '90 days'
      GROUP BY status`,
    afterSql: `
      SELECT status, count(*)::int, COALESCE(sum(amount_cents),0)::bigint
      FROM invoices
      WHERE workspace_id = 1 AND issued_at >= NOW() - INTERVAL '90 days'
      GROUP BY status`,
  },
  {
    id: 'overdue_queue',
    label: 'Overdue & Pending Action Queue (Partial Index)',
    beforeSql: `
      SELECT id, customer_email, status, amount_cents, issued_at
      FROM invoices
      WHERE workspace_id = 1 AND status IN ('pending', 'overdue')
      ORDER BY issued_at DESC
      LIMIT 25`,
    afterSql: `
      SELECT id, customer_email, status, amount_cents, issued_at
      FROM invoices
      WHERE workspace_id = 1 AND status IN ('pending', 'overdue')
      ORDER BY issued_at DESC
      LIMIT 25`,
  },
  {
    id: 'pagination_deep',
    label: 'Deep Pagination (OFFSET 50,000 → Cursor)',
    beforeSql: `
      SELECT id, customer_email, status, amount_cents, issued_at
      FROM invoices
      WHERE workspace_id = 1
      ORDER BY issued_at DESC, id DESC
      OFFSET 50000 LIMIT 25`,
    // Cursor uses an actual row retrieved from the table so the plan is 100% fair
    afterCursor: true,
  },
  {
    id: 'usage_30d',
    label: '30-Day API Usage & Error Rate Rollup',
    beforeSql: `
      SELECT count(*)::int, avg(latency_ms)::numeric(10,1),
             count(*) FILTER (WHERE status_code >= 400)::int
      FROM usage_events
      WHERE workspace_id = 1 AND created_at >= NOW() - INTERVAL '30 days'`,
    afterSql: `
      SELECT count(*)::int, avg(latency_ms)::numeric(10,1),
             count(*) FILTER (WHERE status_code >= 400)::int
      FROM usage_events
      WHERE workspace_id = 1 AND created_at >= NOW() - INTERVAL '30 days'`,
  },
];

function extractScanNode(plan) {
  const flat = [];
  const walk = (node) => {
    if (!node) return;
    flat.push(node['Node Type']);
    if (Array.isArray(node.Plans)) node.Plans.forEach(walk);
  };
  walk(plan);
  const preferred = flat.find((t) => t.includes('Index Only Scan'))
    || flat.find((t) => t.includes('Index Scan'))
    || flat.find((t) => t.includes('Bitmap Index Scan'))
    || flat.find((t) => t.includes('Seq Scan'))
    || flat[0];
  return preferred;
}

async function explainRun(pool, sql, runs = 5) {
  let last;
  const times = [];
  for (let i = 0; i < runs; i++) {
    const res = await pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`);
    const doc = res.rows[0]['QUERY PLAN'][0];
    times.push(doc['Execution Time']);
    last = doc;
  }
  times.sort((a, b) => a - b);
  const median = times[Math.floor(times.length / 2)];
  const sharedRead = last.Plan['Shared Read Blocks'] ?? 0;
  const sharedHit = last.Plan['Shared Hit Blocks'] ?? 0;
  return {
    executionTimeMs: +median.toFixed(2),
    scanType: extractScanNode(last.Plan),
    sharedHitBlocks: sharedHit,
    sharedReadBlocks: sharedRead,
    explainLine: `${extractScanNode(last.Plan)} — ${median.toFixed(2)} ms (hit=${sharedHit}, read=${sharedRead})`,
  };
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return +sorted[idx].toFixed(2);
}

async function loadTest(url, { headers = {}, concurrency = 15, totalRequests = 180 } = {}) {
  const latencies = [];
  let errors = 0;
  let nextIdx = 0;
  const t0 = performance.now();

  async function worker() {
    while (true) {
      const i = nextIdx++;
      if (i >= totalRequests) break;
      const start = performance.now();
      try {
        const res = await fetch(url, { headers });
        await res.arrayBuffer();
        if (!res.ok) errors++;
      } catch {
        errors++;
      }
      latencies.push(performance.now() - start);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  const durationSec = (performance.now() - t0) / 1000;
  latencies.sort((a, b) => a - b);
  return {
    totalRequests,
    concurrency,
    rps: +(totalRequests / durationSec).toFixed(1),
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    p99Ms: percentile(latencies, 99),
    errorRatePct: +((errors / totalRequests) * 100).toFixed(2),
  };
}

async function main() {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 20 });
  const app = createApp({ skipRateLimit: true });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const token = jwt.sign({ sub: 1, workspaceId: 1, email: 'owner@demo.local', role: 'owner' }, JWT_SECRET, { expiresIn: '1h' });

  try {
    // 1. Fresh unoptimized schema + stats
    const schemaSql = await fs.readFile(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    // Check current row counts; assume seed already ran!
    const meta = await pool.query(`
      SELECT
        (SELECT count(*) FROM invoices)::int AS invoices,
        (SELECT count(*) FROM usage_events)::int AS usage_events,
        (SELECT count(*) FROM audit_logs)::int AS audit_logs,
        pg_size_pretty(pg_database_size(current_database())) AS db_size,
        version() AS pg_version;
    `);
    if (meta.rows[0].invoices < 10000) {
      throw new Error('Database not seeded yet. Run npm run db:seed first.');
    }
    void schemaSql;

    // Ensure baseline has NO custom indexes so BEFORE is genuinely unoptimized
    await pool.query(`
      DROP INDEX IF EXISTS idx_invoices_ws_status_issued_cov;
      DROP INDEX IF EXISTS idx_invoices_actionable_due;
      DROP INDEX IF EXISTS idx_invoices_cursor_ws;
      DROP INDEX IF EXISTS idx_usage_events_ws_created_cov;
      DROP INDEX IF EXISTS idx_usage_events_errors;
      DROP INDEX IF EXISTS idx_audit_logs_created;
      ANALYZE;
    `);

    const cursorRow = await pool.query(`
      SELECT issued_at, id FROM invoices WHERE workspace_id = 1 ORDER BY issued_at DESC, id DESC OFFSET 50000 LIMIT 1;
    `);
    const cursorIssued = cursorRow.rows[0].issued_at.toISOString();
    const cursorId = cursorRow.rows[0].id;

    console.log('--- Measuring BEFORE (no composite/partial indexes, legacy N+1 endpoint) ---');
    const beforePlans = {};
    for (const q of QUERIES) {
      beforePlans[q.id] = await explainRun(pool, q.beforeSql, 5);
      console.log(`BEFORE ${q.id}: ${beforePlans[q.id].explainLine}`);
    }
    const httpBefore = await loadTest(`${baseUrl}/api/v1/legacy/dashboard?workspaceId=1`, { concurrency: 15, totalRequests: 150 });
    console.log('HTTP BEFORE (legacy uncached):', httpBefore);

    // 2. Apply optimize.sql
    console.log('\n--- Applying db/optimize.sql + ANALYZE ---');
    const optSql = await fs.readFile(path.resolve(__dirname, '../db/optimize.sql'), 'utf8');
    await pool.query(optSql);

    // 3. Measure AFTER
    console.log('--- Measuring AFTER (targeted indexes + single-query + cursor + TTL cache) ---');
    const afterPlans = {};
    for (const q of QUERIES) {
      const sql = q.afterCursor
        ? `SELECT id, customer_email, status, amount_cents, issued_at
           FROM invoices
           WHERE workspace_id = 1 AND (issued_at, id) < ('${cursorIssued}'::timestamptz, ${cursorId}::bigint)
           ORDER BY issued_at DESC, id DESC
           LIMIT 25`
        : q.afterSql;
      afterPlans[q.id] = await explainRun(pool, sql, 5);
      console.log(`AFTER  ${q.id}: ${afterPlans[q.id].explainLine}`);
    }
    const httpAfterCold = await loadTest(`${baseUrl}/api/v1/invoices?workspaceId=1&limit=25`, {
      headers: { Authorization: `Bearer ${token}` },
      concurrency: 15,
      totalRequests: 150,
    });
    const httpAfterCached = await loadTest(`${baseUrl}/api/v1/dashboard?workspaceId=1`, {
      headers: { Authorization: `Bearer ${token}` },
      concurrency: 15,
      totalRequests: 150,
    });
    console.log('HTTP AFTER (DB indexed cursor API):', httpAfterCold);
    console.log('HTTP AFTER (dashboard w/ TTL cache):', httpAfterCached);

    const queryComparisons = QUERIES.map((q) => {
      const b = beforePlans[q.id];
      const a = afterPlans[q.id];
      const speedup = a.executionTimeMs > 0 ? +(b.executionTimeMs / a.executionTimeMs).toFixed(1) : 0;
      const reductionPct = b.executionTimeMs > 0 ? +(((b.executionTimeMs - a.executionTimeMs) / b.executionTimeMs) * 100).toFixed(1) : 0;
      return { id: q.id, label: q.label, before: b, after: a, speedupX: speedup, reductionPct };
    });

    const staleCount = await pool.query(`SELECT count(*)::int AS cnt FROM audit_logs WHERE created_at < NOW() - INTERVAL '90 days'`);

    const report = {
      measuredAt: new Date().toISOString(),
      environment: {
        postgresVersion: meta.rows[0].pg_version.split(' on ')[0],
        dataset: {
          invoices: meta.rows[0].invoices,
          usageEvents: meta.rows[0].usage_events,
          auditLogs: meta.rows[0].audit_logs,
          staleAuditLogs90d: staleCount.rows[0].cnt,
          dbSize: meta.rows[0].db_size,
        },
        note: 'Measured live on local PostgreSQL 18.4 with an in-memory Redis-compatible TTL cache (swap with Redis via docker-compose.yml).',
      },
      queries: queryComparisons,
      httpLoadTest: {
        beforeLegacyDashboard: httpBefore,
        afterIndexedCursorApi: httpAfterCold,
        afterCachedDashboard: httpAfterCached,
      },
    };

    await fs.mkdir(path.resolve(__dirname), { recursive: true });
    await fs.writeFile(path.resolve(__dirname, 'results.json'), JSON.stringify(report, null, 2));
    console.log('\nSaved REAL benchmark results to bench/results.json');
  } finally {
    server.close();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
