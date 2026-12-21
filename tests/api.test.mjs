import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { createApp, pool, TtlCache } from '../src/server.mjs';

const JWT_SECRET = process.env.JWT_SECRET || 'dev-only-change-in-production-secret-32b';

test('TtlCache hits, expires, and invalidates prefix', async () => {
  const c = new TtlCache(40);
  c.set('ws:1:dash', { ok: true });
  assert.deepEqual(c.get('ws:1:dash'), { ok: true });
  c.invalidatePrefix('ws:1');
  assert.equal(c.get('ws:1:dash'), null);
  c.set('temp', 123, 25);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(c.get('temp'), null);
});

test('Hardened API enforces JWT auth, RBAC, Zod validation, and cursor pagination', async () => {
  const app = createApp({ skipRateLimit: true });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // 1. Unauthenticated request blocked
    const rUnauth = await fetch(`${base}/api/v1/dashboard`);
    assert.equal(rUnauth.status, 401);

    // 2. Viewer token allowed on read dashboard, forbidden on admin retention endpoint
    const viewerToken = jwt.sign({ sub: 3, workspaceId: 1, email: 'viewer@demo.local', role: 'viewer' }, JWT_SECRET);
    const adminToken = jwt.sign({ sub: 2, workspaceId: 1, email: 'admin@demo.local', role: 'admin' }, JWT_SECRET);

    const rDash = await fetch(`${base}/api/v1/dashboard?workspaceId=1`, { headers: { Authorization: `Bearer ${viewerToken}` } });
    assert.equal(rDash.status, 200);
    const dash = await rDash.json();
    assert.equal(dash.mode, 'optimized_cached');

    const rForbidden = await fetch(`${base}/api/v1/admin/retention-preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${viewerToken}` },
    });
    assert.equal(rForbidden.status, 403);

    const rAdmin = await fetch(`${base}/api/v1/admin/retention-preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(rAdmin.status, 200);

    // 3. Zod validation blocks bad query param
    const rBad = await fetch(`${base}/api/v1/invoices?limit=9999`, { headers: { Authorization: `Bearer ${viewerToken}` } });
    assert.equal(rBad.status, 400);

    // 4. Cursor pagination returns nextCursor cleanly
    const rPage1 = await fetch(`${base}/api/v1/invoices?workspaceId=1&limit=5`, { headers: { Authorization: `Bearer ${viewerToken}` } });
    assert.equal(rPage1.status, 200);
    const p1 = await rPage1.json();
    assert.equal(p1.items.length, 5);
    assert.ok(p1.nextCursor?.cursorId);

    const rPage2 = await fetch(
      `${base}/api/v1/invoices?workspaceId=1&limit=5&cursorIssuedAt=${encodeURIComponent(p1.nextCursor.cursorIssuedAt)}&cursorId=${p1.nextCursor.cursorId}`,
      { headers: { Authorization: `Bearer ${viewerToken}` } }
    );
    assert.equal(rPage2.status, 200);
    const p2 = await rPage2.json();
    assert.notEqual(p2.items[0].id, p1.items[0].id);
  } finally {
    server.close();
  }
});

test.after(async () => {
  await pool.end();
});
