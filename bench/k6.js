import http from 'k6/http';
import { check, sleep } from 'k6';

// Optional reproducible k6 script for developers with k6 installed.
// Usage: k6 run -e BASE_URL=http://127.0.0.1:4001 -e TOKEN=<jwt> bench/k6.js
export const options = {
  vus: 15,
  duration: '20s',
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<50'],
  },
};

export default function () {
  const baseUrl = __ENV.BASE_URL || 'http://127.0.0.1:4001';
  const token = __ENV.TOKEN || '';
  const res = http.get(`${baseUrl}/api/v1/dashboard?workspaceId=1`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  check(res, { 'status is 200': (r) => r.status === 200 });
  sleep(0.1);
}
