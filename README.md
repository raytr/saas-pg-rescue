# SaaS Prototype Rescue & PostgreSQL Benchmark *(Sample Project)*

![SaaS Prototype Rescue & PostgreSQL Benchmark Cover](docs/slide-1-cover.png)

A reproducible before-and-after rescue of an unoptimized SaaS analytics MVP seeded with **600,000 realistic rows** (`250,000` invoices, `300,000` API usage events, `50,000` audit logs — `88 MB`) on **PostgreSQL 18.4**.

## Architecture & Live Console

![Architecture Overview](docs/slide-2-architecture.png)
![Live Benchmark Console](docs/slide-3-dashboard.png)

## Measured Results (`bench/results.json`)

| Workload | Before (No Composite/Partial Indexes) | After (Targeted Indexes + Cursor) | Speedup |
|---|---|---|---:|
| Deep Pagination (`OFFSET 50,000` → Cursor) | `19.00 ms` (`Seq Scan`) | **`0.01 ms`** (`Index Scan`) | **1,900×** |
| Overdue & Pending Action Queue | `8.31 ms` (`Seq Scan`) | **`0.01 ms`** (`Index Scan`) | **831×** |
| 30-Day API Usage Rollup | `8.78 ms` (`Seq Scan`) | **`2.16 ms`** (`Bitmap Index Scan`) | **4.1×** |
| 90-Day Revenue Rollup | `8.85 ms` (`Seq Scan`) | **`4.23 ms`** (`Bitmap Index Scan`) | **2.1×** |

**HTTP Load Test (15 concurrent clients, 150 requests, 0% errors):**
- Legacy N+1 uncached dashboard: **p95 `366.55 ms`** (`65.8 req/s`)
- Hardened indexed cursor API (zero cache): **p95 `6.57 ms`** (`3,537.8 req/s`) — **55.8× lower p95**
- Hardened dashboard + TTL cache: **p50 `2.03 ms` · p95 `20.1 ms`** (`3,672.9 req/s`)

> *Note:* Local benchmark uses an in-memory Redis-compatible TTL cache; `docker-compose.yml` provisions PostgreSQL + Redis.

## Run Locally
```bash
npm install
npm run db:schema && npm run db:seed
npm run bench
npm test
npm run build:web && npm start
```
