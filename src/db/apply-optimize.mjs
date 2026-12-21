import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres@127.0.0.1:54329/saas_rescue';

async function main() {
  const sql = await fs.readFile(path.resolve(__dirname, '../../db/optimize.sql'), 'utf8');
  const pool = new pg.Pool({ connectionString: DATABASE_URL });
  try {
    const start = performance.now();
    await pool.query(sql);
    console.log(`Applied db/optimize.sql + ANALYZE in ${(performance.now() - start).toFixed(0)} ms.`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
