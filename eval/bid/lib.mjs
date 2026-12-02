// Thư viện dùng chung cho các thí nghiệm luồng đặt giá (K0, GP1–GP4).
// Dùng lại hàm đăng ký/tạo phiên/đặt cọc của eval/gp5/helpers.mjs, thêm:
// điều khiển docker compose, client HTTP giữ kết nối, sinh tải theo tốc độ cố định, thống kê.
import { exec, execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createAuction,
  pg,
  placeDeposit,
  Redis,
  registerUser,
  sleep,
} from '../gp5/helpers.mjs';

export { sleep, randomUUID };

const __dirname = dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = resolve(__dirname, '../..');
export const RAW_DIR = resolve(__dirname, '../results/raw');
const COMPOSE_FILE = resolve(__dirname, 'docker-compose.bid.yml');
const PROJECT = 'bidding_eval_bid';
const INVARIANTS_SQL = resolve(__dirname, '../sql/invariants.sql');

export const BASE_URL = 'http://127.0.0.1:13200';
export const DB_CONFIG = {
  host: '127.0.0.1',
  port: 15436,
  user: 'admin',
  password: 'password123',
  database: 'bidding_db',
};
export const REDIS_CONFIG = { host: '127.0.0.1', port: 16380 };

export const log = (...args) => console.error(`[${new Date().toISOString()}]`, ...args);

// ---------------------------------------------------------------- docker

export function compose(args, env = {}) {
  execSync(`docker compose -p ${PROJECT} -f "${COMPOSE_FILE}" ${args}`, {
    cwd: ROOT_DIR,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
}

/** Bản không chặn event loop, dùng khi đang sinh tải */
export function composeAsync(args) {
  return new Promise((res, rej) =>
    exec(`docker compose -p ${PROJECT} -f "${COMPOSE_FILE}" ${args}`, { cwd: ROOT_DIR }, (err) =>
      err ? rej(err) : res(),
    ),
  );
}

export function composeOutput(args) {
  return execSync(`docker compose -p ${PROJECT} -f "${COMPOSE_FILE}" ${args}`, {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    maxBuffer: 200 * 1024 * 1024,
  });
}

/** Dựng lại môi trường sạch với bộ cờ cho trước, chờ backend sẵn sàng, tạo bảng đo */
export async function freshEnv(flags = {}) {
  log('freshEnv', JSON.stringify(flags));
  compose('down -v --remove-orphans');
  // --build: luôn đo đúng mã nguồn hiện tại (lớp cache của Docker làm lần build lại rất nhanh)
  compose('up -d --build', flags);
  await waitHealthy();
  const pool = dbPool();
  await pool.query(`CREATE EXTENSION IF NOT EXISTS pg_stat_statements`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS eval_processed_events (
      id bigserial PRIMARY KEY,
      bid_id uuid NOT NULL,
      processed_at timestamp NOT NULL
    )`);
  await pool.end();
}

export async function waitHealthy(timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE_URL}/api/v1/auctions`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (res.ok) return;
    } catch {
      // chưa lên
    }
    await sleep(200);
  }
  throw new Error('backend không sẵn sàng');
}

export const dbPool = (max = 10) => new pg.Pool({ ...DB_CONFIG, max, application_name: 'eval' });
export const redisClient = () =>
  new Redis({ ...REDIS_CONFIG, maxRetriesPerRequest: 1, lazyConnect: false });

// ---------------------------------------------------------------- HTTP

/** fetch giữ kết nối (keep-alive mặc định của undici), đo thời gian, không ném lỗi HTTP */
export async function http(path, { method = 'GET', token, body, headers = {}, timeoutMs = 15_000 } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const t0 = performance.now();
  try {
    const res = await fetch(`${BASE_URL}${path}`, {
      method,
      headers: h,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let data = text;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      // giữ nguyên chuỗi
    }
    return {
      status: res.status,
      ms: performance.now() - t0,
      data,
      replayed: res.headers.get('idempotent-replayed') === 'true',
      correlationId: res.headers.get('x-correlation-id'),
    };
  } catch (err) {
    const timeout = err?.name === 'TimeoutError';
    return { status: timeout ? 'timeout' : 'neterr', ms: performance.now() - t0, error: String(err?.cause?.code ?? err) };
  }
}

export const bid = ({ token, auctionId, amount, key = randomUUID(), headers = {}, timeoutMs }) =>
  http(`/api/v1/auctions/${auctionId}/bids`, {
    method: 'POST',
    token,
    body: { amount },
    headers: { 'Idempotency-Key': key, ...headers },
    timeoutMs,
  });

export const getAuction = (auctionId, timeoutMs) => http(`/api/v1/auctions/${auctionId}`, { timeoutMs });

// ---------------------------------------------------------------- dữ liệu

let userSeq = 0;
const runTag = Date.now().toString(36);

export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

export async function newUsers(n) {
  return mapLimit(Array.from({ length: n }), 8, async () => {
    const i = ++userSeq;
    const u = await registerUser(
      { email: `bid-${runTag}-${i}@eval.local`, fullName: `Nguoi Dau Gia ${i}` },
      BASE_URL,
    );
    return { token: u.token, id: u.user.id };
  });
}

/**
 * Tạo một phiên đang diễn ra cùng n người đã đặt cọc.
 * endInMs mặc định 2 giờ để không chạm luật chống bắn tỉa.
 */
export async function setupAuction({
  bidders = 10,
  startingPrice = 1_000_000,
  bidIncrement = 10_000,
  endInMs = 2 * 60 * 60 * 1000,
  seller,
  users,
} = {}) {
  const [s] = seller ? [seller] : await newUsers(1);
  const auction = await createAuction(
    {
      token: s.token,
      title: `Phien do ${runTag}-${++userSeq}`,
      startingPrice,
      bidIncrement,
      startTime: new Date(Date.now() - 1_000),
      endTime: new Date(Date.now() + endInMs),
    },
    BASE_URL,
  );
  const people = users ?? (await newUsers(bidders));
  await mapLimit(people, 8, async (u) => {
    const r = await placeDeposit({ token: u.token, auctionId: auction.id }, BASE_URL);
    if (r.status !== 201 && r.status !== 200) throw new Error(`deposit ${r.status} ${JSON.stringify(r.data)}`);
  });
  return { auctionId: auction.id, seller: s, bidders: people, bidIncrement, startingPrice };
}

/** Giá và người dẫn đầu đọc thẳng từ DB (không qua cache) */
export async function dbAuction(pool, auctionId) {
  const { rows } = await pool.query(
    'SELECT current_price::float8 AS price, highest_bidder_id AS leader, version FROM auctions WHERE id = $1',
    [auctionId],
  );
  return rows[0];
}

// ---------------------------------------------------------------- sinh tải

/**
 * Gọi task theo tốc độ cố định (open-loop): không chờ response trước mới gửi tiếp.
 * Trả mảng kết quả kèm thời điểm gửi tương đối (tSend, ms).
 */
export async function openLoop({ rps, durationMs, task, maxInFlight = 4000 }) {
  const interval = 1000 / rps;
  const start = performance.now();
  const results = [];
  const inflight = new Set();
  for (let i = 0; ; i++) {
    const offset = i * interval;
    if (offset >= durationMs) break;
    const wait = start + offset - performance.now();
    if (wait > 1) await sleep(wait);
    if (inflight.size >= maxInFlight) {
      results.push({ tSend: offset, status: 'dropped', ms: 0 });
      continue;
    }
    const p = Promise.resolve()
      .then(() => task(i))
      .then((r) => results.push({ tSend: offset, ...r }))
      .catch((e) => results.push({ tSend: offset, status: 'clienterr', error: String(e), ms: 0 }))
      .finally(() => inflight.delete(p));
    inflight.add(p);
  }
  await Promise.all(inflight);
  return results;
}

// ---------------------------------------------------------------- thống kê

export function pct(values, p) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

export const round = (x, d = 1) => (x == null ? null : Math.round(x * 10 ** d) / 10 ** d);

export function summarize(values) {
  if (!values.length) return { median: null, min: null, max: null };
  const s = [...values].sort((a, b) => a - b);
  return { median: pct(s, 50), min: s[0], max: s[s.length - 1] };
}

export function countBy(items, key) {
  const out = {};
  for (const it of items) {
    const k = String(typeof key === 'function' ? key(it) : it[key]);
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

export const is5xx = (s) => typeof s === 'number' && s >= 500;
export const isServerFailure = (s) => is5xx(s) || s === 'timeout' || s === 'neterr';

// ---------------------------------------------------------------- bất biến

export async function invariants(pool) {
  const { rows } = await pool.query(readFileSync(INVARIANTS_SQL, 'utf8'));
  return Object.fromEntries(rows.map((r) => [r.invariant_id, Number(r.violations)]));
}

/** Số sự kiện mất/trùng theo eval_processed_events (mục 6.2) */
export async function eventLoss(pool, auctionIds) {
  const { rows } = await pool.query(
    `SELECT
       (SELECT COUNT(*) FROM bids WHERE auction_id = ANY($1))::int AS committed,
       (SELECT COUNT(DISTINCT e.bid_id) FROM eval_processed_events e JOIN bids b ON b.id = e.bid_id
         WHERE b.auction_id = ANY($1))::int AS distinct_processed,
       (SELECT COUNT(*) FROM eval_processed_events e JOIN bids b ON b.id = e.bid_id
         WHERE b.auction_id = ANY($1))::int AS processed_rows`,
    [auctionIds],
  );
  const r = rows[0];
  return { ...r, lost: r.committed - r.distinct_processed, duplicates: r.processed_rows - r.distinct_processed };
}

/** Phần I5 ngoài SQL: version trong cache bằng version trong DB (chỉ xét key còn tồn tại) */
export async function cacheVersionMismatch(pool, redis, auctionIds) {
  let mismatched = 0;
  let checked = 0;
  for (const id of auctionIds) {
    const v = await redis.hget(`cache:auction:${id}`, 'version');
    if (v == null) continue;
    checked++;
    const { version } = await dbAuction(pool, id);
    if (Number(v) !== Number(version)) mismatched++;
  }
  return { checked, mismatched };
}

// ---------------------------------------------------------------- ghi kết quả

/** RAW_SUFFIX (ví dụ `_fix`) để lần đo lại không ghi đè số liệu trước khi sửa */
export function saveRaw(name, data) {
  mkdirSync(RAW_DIR, { recursive: true });
  const file = `${name}${process.env.RAW_SUFFIX ?? ''}.json`;
  writeFileSync(resolve(RAW_DIR, file), JSON.stringify(data, null, 2));
  log(`đã ghi raw/${file}`);
}

export function readRaw(name) {
  return JSON.parse(readFileSync(resolve(RAW_DIR, `${name}.json`), 'utf8'));
}

/** Lấy pg_stat_statements: tổng số lần gọi các câu đọc chi tiết phiên */
export async function auctionReadQueryCalls(pool) {
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(calls), 0)::bigint AS calls FROM pg_stat_statements
     WHERE query ILIKE '%FROM "auctions" "auction" INNER JOIN "products"%'`,
  );
  return Number(rows[0].calls);
}

export async function totalQueryCalls(pool) {
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(calls), 0)::bigint AS calls FROM pg_stat_statements
     WHERE query NOT ILIKE '%pg_stat_statements%'`,
  );
  return Number(rows[0].calls);
}
