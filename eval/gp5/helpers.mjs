import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const requireBackend = createRequire(resolve(__dirname, '../../backend/package.json'));
const requireFrontend = createRequire(resolve(__dirname, '../../frontend/package.json'));

export const pg = requireBackend('pg');
export const Redis = requireBackend('ioredis');
export const jwt = requireBackend('jsonwebtoken');
export const { io: createSocketClient } = requireFrontend('socket.io-client');

export const DEFAULT_BASE_URL = process.env.EVAL_BASE_URL ?? 'http://127.0.0.1:13100';
export const DEFAULT_REPLICA_URL = process.env.EVAL_REPLICA_URL ?? 'http://127.0.0.1:13101';
export const DEFAULT_DB_CONFIG = {
  host: process.env.EVAL_DB_HOST ?? '127.0.0.1',
  port: Number(process.env.EVAL_DB_PORT ?? 15435),
  user: process.env.EVAL_DB_USER ?? 'admin',
  password: process.env.EVAL_DB_PASSWORD ?? 'password123',
  database: process.env.EVAL_DB_NAME ?? 'bidding_db',
};
export const DEFAULT_REDIS_CONFIG = {
  host: process.env.EVAL_REDIS_HOST ?? '127.0.0.1',
  port: Number(process.env.EVAL_REDIS_PORT ?? 6380),
};

const I6_SQL_PATH = resolve(__dirname, '../sql/invariants_i6.sql');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let clockOffsetMs = 0;

export async function syncServerClock(pool) {
  const t0 = Date.now();
  const { rows } = await pool.query(
    'SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::double precision AS now_ms',
  );
  const rttHalf = (Date.now() - t0) / 2;
  clockOffsetMs = Math.round(Number(rows[0].now_ms) - (t0 + rttHalf));
  return clockOffsetMs;
}

export function serverNowMs() {
  return Date.now() + clockOffsetMs;
}

export function serverDate(addMs = 0) {
  return new Date(serverNowMs() + addMs);
}

export function createDbPool(overrides = {}) {
  return new pg.Pool({ ...DEFAULT_DB_CONFIG, ...overrides, max: 10 });
}

export async function runInvariantI6(pool) {
  const sql = readFileSync(I6_SQL_PATH, 'utf8');
  const { rows } = await pool.query(sql);
  const summary = rows.find((r) => r.invariant_id === 'I6');
  const breakdown = Object.fromEntries(
    rows
      .filter((r) => r.invariant_id !== 'I6')
      .map((r) => [r.invariant_id, Number(r.violations)]),
  );
  return {
    totalViolations: Number(summary?.violations ?? 0),
    breakdown,
  };
}

export async function waitForBackendHealthy(baseUrl = DEFAULT_BASE_URL, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/v1/auctions`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (res.ok) return true;
    } catch {
      // retry
    }
    await sleep(300);
  }
  throw new Error(`Backend at ${baseUrl} did not become healthy within ${timeoutMs}ms`);
}

export async function apiRequest(
  path,
  {
    method = 'GET',
    token,
    body,
    formData,
    headers = {},
    baseUrl = DEFAULT_BASE_URL,
    timeoutMs = 15_000,
  } = {},
) {
  const reqHeaders = { Connection: 'close', ...headers };
  if (token) reqHeaders.Authorization = `Bearer ${token}`;
  let payload;
  if (formData) {
    payload = formData;
  } else if (body !== undefined) {
    reqHeaders['Content-Type'] = reqHeaders['Content-Type'] ?? 'application/json';
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }

  const t0 = performance.now();
  let res;
  try {
    res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: reqHeaders,
      body: payload,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new Error(`HTTP ${method} ${path} failed: ${err?.message ?? err}`);
  }
  const durationMs = performance.now() - t0;
  const text = await res.text();
  let data = text;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // keep raw text
  }
  return { status: res.status, headers: res.headers, data, durationMs };
}

export async function registerUser({ email, fullName, password = 'Password123!' }, baseUrl) {
  const res = await apiRequest('/api/v1/auth/register', {
    method: 'POST',
    body: { email, fullName, password },
    baseUrl,
  });
  if (res.status !== 201 && res.status !== 200) {
    throw new Error(`Register failed (${res.status}): ${JSON.stringify(res.data)}`);
  }
  return {
    token: res.data.accessToken,
    user: res.data.user,
    password,
  };
}

export async function createAuction(
  {
    token,
    title,
    description = 'Sản phẩm phục vụ kiểm chứng ATAM GP5',
    startingPrice = 1_000_000,
    bidIncrement = 100_000,
    startTime,
    endTime,
  },
  baseUrl,
) {
  const fd = new FormData();
  fd.set('title', title);
  fd.set('description', description);
  fd.set('startingPrice', String(startingPrice));
  fd.set('bidIncrement', String(bidIncrement));
  fd.set('startTime', startTime.toISOString());
  fd.set('endTime', endTime.toISOString());

  const res = await apiRequest('/api/v1/auctions', {
    method: 'POST',
    token,
    formData: fd,
    baseUrl,
  });
  if (res.status !== 201 && res.status !== 200) {
    throw new Error(`Create auction failed (${res.status}): ${JSON.stringify(res.data)}`);
  }
  return res.data;
}

export async function placeDeposit({ token, auctionId, amount }, baseUrl) {
  return apiRequest(`/api/v1/auctions/${auctionId}/deposits`, {
    method: 'POST',
    token,
    body: amount !== undefined ? { amount } : {},
    baseUrl,
  });
}

export async function placeBid(
  { token, auctionId, amount, idempotencyKey = randomUUID(), correlationId },
  baseUrl,
) {
  const headers = { 'Idempotency-Key': idempotencyKey };
  if (correlationId !== undefined) headers['X-Correlation-ID'] = correlationId;
  return apiRequest(`/api/v1/auctions/${auctionId}/bids`, {
    method: 'POST',
    token,
    headers,
    body: { amount },
    baseUrl,
  });
}

export function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

export function summarizeRuns(values) {
  if (!values.length) return { median: 0, min: 0, max: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  return {
    median: median(sorted),
    min: sorted[0],
    max: sorted[sorted.length - 1],
  };
}
