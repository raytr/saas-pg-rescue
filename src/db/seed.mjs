import crypto from 'node:crypto';
import pg from 'pg';

const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres@127.0.0.1:54329/saas_rescue';
const INVOICE_COUNT = Number(process.env.SEED_INVOICES || 250000);
const EVENT_COUNT = Number(process.env.SEED_EVENTS || 300000);
const WORKSPACE_COUNT = 25;

const hashPassword = (pw) => crypto.createHash('sha256').update(`demo-salt:${pw}`).digest('hex');

async function main() {
  const pool = new pg.Pool({ connectionString: DATABASE_URL });
  const t0 = performance.now();
  try {
    console.log(`Seeding ${WORKSPACE_COUNT} workspaces, ${INVOICE_COUNT.toLocaleString()} invoices, ${EVENT_COUNT.toLocaleString()} usage events...`);

    await pool.query(`
      INSERT INTO workspaces (slug, name, plan, region, created_at)
      SELECT
        'ws-' || g,
        CASE WHEN g = 1 THEN 'Acme Cloud Analytics' ELSE 'Workspace ' || g END,
        (ARRAY['free','starter','pro','enterprise'])[1 + (g % 4)],
        (ARRAY['us-east','eu-central','ap-southeast'])[1 + (g % 3)],
        NOW() - (g * INTERVAL '12 days')
      FROM generate_series(1, $1) AS g
      ON CONFLICT (slug) DO NOTHING;
    `, [WORKSPACE_COUNT]);

    await pool.query(`
      INSERT INTO users (workspace_id, email, password_hash, role)
      VALUES
        (1, 'owner@demo.local', $1, 'owner'),
        (1, 'admin@demo.local', $2, 'admin'),
        (1, 'viewer@demo.local', $3, 'viewer')
      ON CONFLICT (email) DO NOTHING;
    `, [hashPassword('owner123'), hashPassword('admin123'), hashPassword('viewer123')]);

    // Seed 250,000 invoices with skewed realistic distribution (~30% in workspace 1 so queries hit substantial data)
    await pool.query(`
      INSERT INTO invoices (workspace_id, customer_email, status, amount_cents, currency, issued_at, paid_at, metadata)
      SELECT
        CASE WHEN g % 3 = 0 THEN 1 ELSE 1 + (g % $2) END,
        'billing+' || (g % 18000) || '@customer-' || (g % 200) || '.example',
        CASE
          WHEN g % 20 = 0 THEN 'overdue'
          WHEN g % 10 = 0 THEN 'pending'
          WHEN g % 33 = 0 THEN 'void'
          ELSE 'paid'
        END,
        (1500 + (g * 73 % 48500)),
        'USD',
        NOW() - ((g % 365) * INTERVAL '1 day') - ((g % 86400) * INTERVAL '1 second'),
        CASE WHEN g % 10 IN (0) OR g % 20 = 0 OR g % 33 = 0 THEN NULL
             ELSE NOW() - ((g % 365) * INTERVAL '1 day') + INTERVAL '2 hours' END,
        jsonb_build_object('source', (ARRAY['stripe','invoice_portal','api'])[1 + (g % 3)], 'tier', (ARRAY['basic','growth','scale'])[1 + (g % 3)])
      FROM generate_series(1, $1) AS g;
    `, [INVOICE_COUNT, WORKSPACE_COUNT]);

    // Seed 300,000 API usage events
    await pool.query(`
      INSERT INTO usage_events (workspace_id, event_type, endpoint, latency_ms, status_code, created_at)
      SELECT
        CASE WHEN g % 3 = 0 THEN 1 ELSE 1 + (g % $2) END,
        (ARRAY['api.call','webhook.dispatch','report.export','auth.login','ai.extract'])[1 + (g % 5)],
        (ARRAY['/api/v1/metrics','/api/v1/invoices','/api/v1/webhooks','/api/v1/extract','/api/v1/auth'])[1 + (g % 5)],
        CASE WHEN g % 19 = 0 THEN 380 + (g % 900) ELSE 18 + (g % 140) END,
        CASE WHEN g % 37 = 0 THEN 500 WHEN g % 17 = 0 THEN 429 WHEN g % 23 = 0 THEN 404 ELSE 200 END,
        NOW() - ((g % 180) * INTERVAL '1 day') - ((g % 86400) * INTERVAL '1 second')
      FROM generate_series(1, $1) AS g;
    `, [EVENT_COUNT, WORKSPACE_COUNT]);

    // Seed 50,000 audit logs (including >90 days old rows for retention demo)
    await pool.query(`
      INSERT INTO audit_logs (workspace_id, actor_email, action, created_at)
      SELECT
        1 + (g % $1),
        'user' || (g % 50) || '@demo.local',
        (ARRAY['invoice.viewed','token.rotated','export.csv','role.updated','webhook.replayed'])[1 + (g % 5)],
        NOW() - ((g % 240) * INTERVAL '1 day')
      FROM generate_series(1, 50000) AS g;
    `, [WORKSPACE_COUNT]);

    await pool.query('ANALYZE;');
    const counts = await pool.query(`
      SELECT
        (SELECT count(*) FROM invoices)::int AS invoices,
        (SELECT count(*) FROM usage_events)::int AS usage_events,
        (SELECT count(*) FROM audit_logs)::int AS audit_logs,
        pg_size_pretty(pg_database_size(current_database())) AS db_size;
    `);
    console.log('Seed complete:', counts.rows[0], `in ${((performance.now() - t0) / 1000).toFixed(2)}s`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
