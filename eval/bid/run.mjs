// Chạy các thí nghiệm luồng đặt giá. Dùng: node eval/bid/run.mjs <tên> [<tên> ...]
// Tên: g1b g2 k0a k0b steady outage crash relay idle g4a g4cd g4f
// Mỗi thí nghiệm tự dựng môi trường sạch với bộ cờ của nó và ghi eval/results/raw/<tên>.json
import { execSync } from 'node:child_process';
import * as L from './lib.mjs';

const { log, sleep, randomUUID } = L;
const RUNS = Number(process.env.RUNS ?? 3);

const shuffle = (arr) => {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

/** Phân loại mã trả về của bid */
function bidCodes(results) {
  const codes = L.countBy(results, (r) => r.status);
  const total = results.length;
  const ok = results.filter((r) => r.status === 201);
  const lat = ok.map((r) => r.ms);
  return {
    total,
    codes,
    rate409: total ? (codes['409'] ?? 0) / total : 0,
    rate400: total ? (codes['400'] ?? 0) / total : 0,
    serverFailRate: total ? results.filter((r) => L.isServerFailure(r.status)).length / total : 0,
    p50: L.pct(lat, 50),
    p95: L.pct(lat, 95),
    p99: L.pct(lat, 99),
    p95All: L.pct(results.map((r) => r.ms), 95),
  };
}

/** Một lượt bid kiểu K0a: đọc giá qua API rồi đặt giá hiện tại + 1..3 bước */
async function readThenBid(ctx) {
  const b = pick(ctx.bidders);
  const g = await L.getAuction(ctx.auctionId);
  const min = g.data?.minNextBid ?? ctx.startingPrice;
  const amount = min + Math.floor(Math.random() * 3) * ctx.bidIncrement;
  return L.bid({ token: b.token, auctionId: ctx.auctionId, amount });
}

/** Lấy mẫu kết nối DB của backend mỗi 500 ms */
function sampleConnections(pool) {
  const samples = [];
  let stop = false;
  const loop = (async () => {
    while (!stop) {
      try {
        const { rows } = await pool.query(
          `SELECT
             COUNT(*) FILTER (WHERE state = 'active')::int AS active,
             COUNT(*) FILTER (WHERE state LIKE 'idle in transaction%')::int AS idle_in_tx,
             COUNT(*) FILTER (WHERE wait_event_type = 'Lock')::int AS waiting_lock,
             COUNT(*)::int AS total
           FROM pg_stat_activity
           WHERE datname = 'bidding_db' AND backend_type = 'client backend'
             AND application_name <> 'eval'`,
        );
        samples.push(rows[0]);
      } catch {
        // bỏ qua mẫu lỗi
      }
      await sleep(500);
    }
  })();
  return async () => {
    stop = true;
    await loop;
    const field = (k) => samples.map((s) => s[k]);
    const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
    return {
      samples: samples.length,
      busyMax: Math.max(0, ...samples.map((s) => s.active + s.idle_in_tx)),
      busyAvg: avg(samples.map((s) => s.active + s.idle_in_tx)),
      waitingLockMax: Math.max(0, ...field('waiting_lock')),
      waitingLockAvg: avg(field('waiting_lock')),
      backendConnsMax: Math.max(0, ...field('total')),
    };
  };
}

// ================================================================ K0a (+ G4b)

async function k0aRun(flags) {
  await L.freshEnv({ ...flags, EVAL_RECORD_PROCESSED: 'false' });
  const ctx = await L.setupAuction({ bidders: 100 });
  const pool = L.dbPool(3);
  // khởi động 30 giây không tính số (mục 2.1), ở mức tải thật
  log('  warm-up 30s');
  await Promise.all([
    L.openLoop({ rps: 20, durationMs: 30_000, task: () => readThenBid(ctx) }),
    L.openLoop({ rps: 200, durationMs: 30_000, task: () => L.getAuction(ctx.auctionId) }),
  ]);
  const before = (await L.invariants(pool)).bid_count;
  log('  đo 60s');
  const stopSampling = sampleConnections(pool);
  const [bids, reads] = await Promise.all([
    L.openLoop({ rps: 20, durationMs: 60_000, task: () => readThenBid(ctx) }),
    L.openLoop({ rps: 200, durationMs: 60_000, task: () => L.getAuction(ctx.auctionId) }),
  ]);
  const conns = await stopSampling();
  await sleep(5_000);
  const inv = await L.invariants(pool);
  await pool.end();
  const ok201 = bids.filter((r) => r.status === 201 && !r.replayed).length;
  return {
    flags,
    bid: bidCodes(bids),
    successPerSec: ok201 / 60,
    read: {
      total: reads.length,
      p95: L.pct(reads.map((r) => r.ms), 95),
      p99: L.pct(reads.map((r) => r.ms), 99),
      failRate: reads.filter((r) => r.status !== 200).length / reads.length,
    },
    conns,
    invariants: inv,
    i3: { db: inv.bid_count - before, client201: ok201, match: inv.bid_count - before === ok201 },
  };
}

async function k0a() {
  const out = { optimistic: [], pessimistic: [] };
  for (const mode of ['optimistic', 'pessimistic']) {
    for (let r = 1; r <= RUNS; r++) {
      log(`K0a ${mode} lần ${r}/${RUNS}`);
      out[mode].push(await k0aRun({ BID_LOCK_MODE: mode }));
      L.saveRaw('k0a', out);
    }
  }
  // G4b: cùng tải với cache tắt (phương án optimistic); phần cache bật dùng lại K0a optimistic
  out.optimistic_cache_off = [];
  for (let r = 1; r <= RUNS; r++) {
    log(`G4b cache tắt lần ${r}/${RUNS}`);
    out.optimistic_cache_off.push(await k0aRun({ BID_LOCK_MODE: 'optimistic', CACHE_ENABLED: 'false' }));
    L.saveRaw('k0a', out);
  }
}

/** Đo lại sau khi sửa: chỉ phương án optimistic, cache bật (cấu hình mặc định) */
async function k0afix() {
  const out = { optimistic: [] };
  for (let r = 1; r <= RUNS; r++) {
    log(`K0a (sau sửa) optimistic lần ${r}/${RUNS}`);
    out.optimistic.push(await k0aRun({ BID_LOCK_MODE: 'optimistic' }));
    L.saveRaw('k0a', out);
  }
}

// ================================================================ K0b

async function k0bRun(flags, { rounds = 100, retry = false } = {}) {
  await L.freshEnv({ ...flags, EVAL_RECORD_PROCESSED: 'false' });
  const ctx = await L.setupAuction({ bidders: 51 });
  const pool = L.dbPool(3);
  const perRound = [];
  for (let round = 0; round < rounds; round++) {
    const { price, leader } = await L.dbAuction(pool, ctx.auctionId);
    const base = leader ? price : ctx.startingPrice - ctx.bidIncrement;
    const people = ctx.bidders.filter((b) => b.id !== leader).slice(0, 50);
    const ks = shuffle(Array.from({ length: 50 }, (_, i) => i + 1));
    const t0 = performance.now();
    const res = await Promise.all(
      people.map(async (b, i) => {
        const amount = base + ks[i] * ctx.bidIncrement;
        const key = randomUUID();
        let attempts = 0;
        let r;
        // retry: client tự gửi lại sau 409 (key mới vì đây là lần bấm mới), tối đa 20 lần
        do {
          attempts++;
          r = await L.bid({ token: b.token, auctionId: ctx.auctionId, amount, key: retry ? randomUUID() : key });
        } while (retry && r.status === 409 && attempts < 20);
        return { k: ks[i], amount, status: r.status, ms: r.ms, attempts };
      }),
    );
    const highest = res.find((x) => x.k === 50);
    const after = await L.dbAuction(pool, ctx.auctionId);
    perRound.push({
      success: res.filter((x) => x.status === 201).length,
      codes: L.countBy(res, 'status'),
      highestWon: after.price === highest.amount,
      highestStatus: highest.status,
      lat: res.map((x) => x.ms),
      attemptsOfSuccessful: res.filter((x) => x.status === 201).map((x) => x.attempts),
      attemptsAll: res.map((x) => x.attempts),
      roundMs: performance.now() - t0,
    });
  }
  const inv = await L.invariants(pool);
  await pool.end();
  const allLat = perRound.flatMap((p) => p.lat);
  const totals = {};
  for (const p of perRound) for (const [k, v] of Object.entries(p.codes)) totals[k] = (totals[k] ?? 0) + v;
  return {
    flags,
    retry,
    rounds,
    successPerRound: L.summarize(perRound.map((p) => p.success)),
    successPerRoundMean: perRound.reduce((a, p) => a + p.success, 0) / rounds,
    highestWonRate: perRound.filter((p) => p.highestWon).length / rounds,
    codes: totals,
    p95: L.pct(allLat, 95),
    p99: L.pct(allLat, 99),
    attemptsMean: perRound.flatMap((p) => p.attemptsAll).reduce((a, b) => a + b, 0) / (rounds * 50),
    roundMsMedian: L.pct(perRound.map((p) => p.roundMs), 50),
    invariants: inv,
  };
}

async function k0b() {
  const out = { optimistic: [], pessimistic: [], optimistic_retry: [] };
  for (const [name, flags, opts] of [
    ['optimistic', { BID_LOCK_MODE: 'optimistic' }, {}],
    ['pessimistic', { BID_LOCK_MODE: 'pessimistic' }, {}],
    ['optimistic_retry', { BID_LOCK_MODE: 'optimistic' }, { retry: true }],
  ]) {
    for (let r = 1; r <= RUNS; r++) {
      log(`K0b ${name} lần ${r}/${RUNS}`);
      out[name].push(await k0bRun(flags, opts));
      L.saveRaw('k0b', out);
    }
  }
}

// ================================================================ GP2: G2a–G2c

/** Theo dõi giá và người dẫn đầu ở phía client để chọn bidder hợp lệ */
async function nextBid(pool, ctx) {
  const { price, leader } = await L.dbAuction(pool, ctx.auctionId);
  const amount = leader ? price + ctx.bidIncrement : ctx.startingPrice;
  const bidder = ctx.bidders.find((b) => b.id !== leader);
  return { amount, bidder };
}

async function g2Suite(flags) {
  await L.freshEnv({ ...flags, EVAL_RECORD_PROCESSED: 'false' });
  const ctx = await L.setupAuction({ bidders: 3 });
  const pool = L.dbPool(3);
  const bidCount = async () => (await L.invariants(pool)).bid_count;

  // G2a: gửi lại nguyên yêu cầu đã thành công
  const g2a = [];
  const b0 = await bidCount();
  let firstOk = 0;
  for (let i = 0; i < 200; i++) {
    const { amount, bidder } = await nextBid(pool, ctx);
    const key = randomUUID();
    const r1 = await L.bid({ token: bidder.token, auctionId: ctx.auctionId, amount, key });
    if (r1.status !== 201) {
      g2a.push({ first: r1.status });
      continue;
    }
    firstOk++;
    const r2 = await L.bid({ token: bidder.token, auctionId: ctx.auctionId, amount, key });
    g2a.push({
      first: 201,
      retry: r2.status,
      replayed: r2.replayed,
      sameBody: JSON.stringify(r2.data) === JSON.stringify(r1.data),
      retryMessage: r2.status === 201 ? undefined : r2.data?.message,
    });
  }
  const g2aBids = (await bidCount()) - b0;

  // G2b: 10 yêu cầu cùng key gửi đồng thời
  const g2b = [];
  for (let i = 0; i < 100; i++) {
    const { amount, bidder } = await nextBid(pool, ctx);
    const key = randomUUID();
    const before = await bidCount();
    const res = await Promise.all(
      Array.from({ length: 10 }, () => L.bid({ token: bidder.token, auctionId: ctx.auctionId, amount, key })),
    );
    g2b.push({
      codes: L.countBy(res, (r) => (r.status === 201 && r.replayed ? '201-replay' : r.status)),
      created: (await bidCount()) - before,
    });
  }

  // G2c: cùng key, số tiền khác
  const g2c = [];
  for (let i = 0; i < 100; i++) {
    const { amount, bidder } = await nextBid(pool, ctx);
    const key = randomUUID();
    const r1 = await L.bid({ token: bidder.token, auctionId: ctx.auctionId, amount, key });
    const r2 = await L.bid({ token: bidder.token, auctionId: ctx.auctionId, amount: amount + ctx.bidIncrement, key });
    g2c.push({ first: r1.status, second: r2.status, message: r2.data?.message });
  }
  const inv = await L.invariants(pool);
  await pool.end();

  const retried = g2a.filter((x) => x.first === 201);
  const g2bTotals = {};
  for (const t of g2b) for (const [k, v] of Object.entries(t.codes)) g2bTotals[k] = (g2bTotals[k] ?? 0) + v;
  return {
    flags,
    g2a: {
      attempts: 200,
      firstOk,
      retryCodes: L.countBy(retried, 'retry'),
      retry201SameBodyRate: retried.filter((x) => x.retry === 201 && x.sameBody).length / retried.length,
      retryMessages: L.countBy(retried.filter((x) => x.retryMessage), 'retryMessage'),
      bidsCreated: g2aBids,
      duplicateBids: g2aBids - firstOk,
    },
    g2b: {
      trials: 100,
      codes: g2bTotals,
      fiveXX: Object.entries(g2bTotals).filter(([k]) => Number(k) >= 500).reduce((a, [, v]) => a + v, 0),
      createdPerTrial: L.countBy(g2b, 'created'),
    },
    g2c: {
      trials: 100,
      firstCodes: L.countBy(g2c, 'first'),
      secondCodes: L.countBy(g2c, 'second'),
      rate422: g2c.filter((x) => x.second === 422).length / g2c.length,
      messages: L.countBy(g2c, 'message'),
    },
    invariants: inv,
  };
}

async function g2() {
  const out = {};
  for (const [name, flags] of [
    ['enabled', { IDEMPOTENCY_ENABLED: 'true' }],
    ['disabled', { IDEMPOTENCY_ENABLED: 'false' }],
  ]) {
    log(`G2a–c idempotency ${name}`);
    out[name] = await g2Suite(flags);
    L.saveRaw('g2', out);
  }
}

// ================================================================ G1b

async function g1b() {
  await L.freshEnv({ LOG_LEVEL: 'info' });
  const ctx = await L.setupAuction({ bidders: 2, endInMs: 70_000 });
  const pool = L.dbPool(2);
  const ids = ['eval-g1b-first-bid', 'eval-g1b-second-bid'];
  const r1 = await L.bid({ token: ctx.bidders[0].token, auctionId: ctx.auctionId, amount: ctx.startingPrice, headers: { 'X-Correlation-ID': ids[0] } });
  const r2 = await L.bid({ token: ctx.bidders[1].token, auctionId: ctx.auctionId, amount: ctx.startingPrice + ctx.bidIncrement, headers: { 'X-Correlation-ID': ids[1] } });
  // chờ phiên hết giờ để Saga chạy (SETTLEMENT_POLL_MS=1000)
  log('  chờ phiên hết giờ để xem log Saga');
  await sleep(80_000);
  const logs = L.composeOutput('logs --no-color --no-log-prefix backend');
  await pool.end();
  const lines = logs.split(/\r?\n/).filter(Boolean);
  const parsed = lines.map((l) => {
    try {
      return JSON.parse(l);
    } catch {
      return { raw: l };
    }
  });
  const withId = (id) =>
    parsed
      .filter((p) => p.correlationId === id)
      .map((p) => ({ context: p.context ?? (p.req ? 'pino-http' : undefined), msg: p.msg }));
  const mentionsAuction = parsed.filter((p) => JSON.stringify(p).includes(ctx.auctionId));
  return L.saveRaw('g1b', {
    responses: [r1.status, r2.status],
    responseCorrelationIds: [r1.correlationId, r2.correlationId],
    linesWithFirstId: withId(ids[0]),
    linesWithSecondId: withId(ids[1]),
    linesMentioningAuction: mentionsAuction.map((p) => ({
      context: p.context,
      msg: p.msg,
      correlationId: p.correlationId ?? null,
    })),
  });
}

// ================================================================ tải ổn định: chi phí GP2 + độ trễ GP3

async function steadyRun(flags) {
  await L.freshEnv(flags);
  const ctx = await L.setupAuction({ bidders: 100 });
  const pool = L.dbPool(3);
  await L.openLoop({ rps: 20, durationMs: 15_000, task: () => readThenBid(ctx) }); // khởi động
  const t0 = await pool.query('SELECT clock_timestamp()::timestamp AS t');
  const bids = await L.openLoop({ rps: 20, durationMs: 60_000, task: () => readThenBid(ctx) });
  await sleep(3_000);
  const { rows } = await pool.query(
    `SELECT EXTRACT(EPOCH FROM (MIN(e.processed_at) - b.created_at)) * 1000 AS ms
     FROM bids b JOIN eval_processed_events e ON e.bid_id = b.id
     WHERE b.created_at >= $1 GROUP BY b.id, b.created_at`,
    [t0.rows[0].t],
  );
  const lag = rows.map((r) => Number(r.ms));
  const loss = await L.eventLoss(pool, [ctx.auctionId]);
  await pool.end();
  return {
    flags,
    bid: bidCodes(bids),
    commitToWorker: { n: lag.length, p50: L.pct(lag, 50), p95: L.pct(lag, 95), max: L.pct(lag, 100) },
    loss,
  };
}

async function steady() {
  const out = { idem_on_outbox: [], idem_off_outbox: [], idem_on_direct: [] };
  const cfg = {
    idem_on_outbox: { IDEMPOTENCY_ENABLED: 'true', EVENT_PUBLISH_MODE: 'outbox' },
    idem_off_outbox: { IDEMPOTENCY_ENABLED: 'false', EVENT_PUBLISH_MODE: 'outbox' },
    idem_on_direct: { IDEMPOTENCY_ENABLED: 'true', EVENT_PUBLISH_MODE: 'direct' },
  };
  for (let r = 1; r <= RUNS; r++) {
    for (const name of Object.keys(cfg)) {
      log(`steady ${name} lần ${r}/${RUNS}`);
      out[name].push(await steadyRun(cfg[name]));
      L.saveRaw('steady', out);
    }
  }
}

// ================================================================ G2e + G3b: Redis chết 10 giây

async function outageRun(flags) {
  await L.freshEnv(flags);
  const ctx = await L.setupAuction({ bidders: 100 });
  const pool = L.dbPool(3);
  const killAt = 10_000;
  const startAt = 20_000;
  let tRedisBack = null;
  const chaos = (async () => {
    await sleep(killAt);
    await L.composeAsync('kill redis');
    log('  Redis đã chết');
    await sleep(startAt - killAt);
    await L.composeAsync('start redis');
    tRedisBack = Date.now();
    log('  Redis đã bật lại');
  })();
  // Không đọc giá qua API (đọc thẳng DB) để lượt bid không hỏng vì phần đọc
  const bids = await L.openLoop({
    rps: 20,
    durationMs: 40_000,
    task: async () => {
      const b = pick(ctx.bidders);
      const { price, leader } = await L.dbAuction(pool, ctx.auctionId);
      const amount = (leader ? price : ctx.startingPrice - ctx.bidIncrement) + (1 + Math.floor(Math.random() * 3)) * ctx.bidIncrement;
      return L.bid({ token: b.token, auctionId: ctx.auctionId, amount, timeoutMs: 10_000 });
    },
  });
  await chaos;
  const inWindow = bids.filter((r) => r.tSend >= killAt && r.tSend < startAt);
  const outside = bids.filter((r) => r.tSend < killAt);

  // chờ phát bù: tối đa 60 giây
  let caughtUpMs = null;
  for (let i = 0; i < 300; i++) {
    const loss = await L.eventLoss(pool, [ctx.auctionId]);
    const pending = (await L.invariants(pool)).I5_outbox_pending;
    if (loss.lost === 0 && pending === 0) {
      caughtUpMs = Date.now() - tRedisBack;
      break;
    }
    await sleep(200);
  }
  await sleep(5_000);
  const loss = await L.eventLoss(pool, [ctx.auctionId]);
  const inv = await L.invariants(pool);
  const redis = L.redisClient();
  const cache = await L.cacheVersionMismatch(pool, redis, [ctx.auctionId]);
  redis.disconnect();
  await pool.end();
  return {
    flags,
    window: { total: inWindow.length, codes: L.countBy(inWindow, 'status'), failRate: inWindow.filter((r) => L.isServerFailure(r.status)).length / inWindow.length },
    beforeOutage: { codes: L.countBy(outside, 'status') },
    all: bidCodes(bids),
    loss,
    caughtUpMsAfterRedisBack: caughtUpMs,
    invariants: inv,
    cache,
  };
}

async function outage() {
  const out = { idem_on_outbox: [], idem_off_outbox: [], idem_off_direct: [] };
  const cfg = {
    idem_on_outbox: { IDEMPOTENCY_ENABLED: 'true', EVENT_PUBLISH_MODE: 'outbox' },
    idem_off_outbox: { IDEMPOTENCY_ENABLED: 'false', EVENT_PUBLISH_MODE: 'outbox' },
    idem_off_direct: { IDEMPOTENCY_ENABLED: 'false', EVENT_PUBLISH_MODE: 'direct' },
  };
  for (let r = 1; r <= RUNS; r++) {
    for (const name of Object.keys(cfg)) {
      log(`outage ${name} lần ${r}/${RUNS}`);
      out[name].push(await outageRun(cfg[name]));
      L.saveRaw('outage', out);
    }
  }
}

// ================================================================ G2d + G3a: chết sau commit

/** Đóng vai supervisor: thấy backend chết thì start lại ngay, chờ sẵn sàng */
async function restartAfterCrash() {
  for (let i = 0; i < 100; i++) {
    const state = L.composeOutput('ps -a --format "{{.State}}" backend').trim();
    if (state.includes('exited')) break;
    await sleep(50);
  }
  L.compose('start backend');
  await L.waitHealthy(60_000);
}

async function crashSuite(flags, { trials, retryAfterMs }) {
  const env = { ...flags, BACKEND_RESTART: 'no' };
  await L.freshEnv({ ...env, CRASH_POINT: '' });
  const ctx = await L.setupAuction({ bidders: 3 });
  // bật điểm chết sau khi đã tạo xong dữ liệu
  L.compose('up -d backend', { ...env, CRASH_POINT: 'after_bid_commit' });
  await L.waitHealthy();
  const pool = L.dbPool(3);
  const out = [];
  for (let i = 0; i < trials; i++) {
    const { amount, bidder } = await nextBid(pool, ctx);
    const key = randomUUID();
    const tSend = Date.now();
    const r1 = await L.bid({ token: bidder.token, auctionId: ctx.auctionId, amount, key, timeoutMs: 10_000 });
    await restartAfterCrash();
    const tReady = Date.now();
    const { rows } = await pool.query(
      'SELECT id FROM bids WHERE auction_id = $1 AND bidder_id = $2 AND amount = $3',
      [ctx.auctionId, bidder.id, amount],
    );
    const bidId = rows[0]?.id;
    let processedAfterReadyMs = null;
    if (bidId) {
      for (let t = 0; t < 50; t++) {
        const e = await pool.query(
          'SELECT EXTRACT(EPOCH FROM MIN(processed_at)) * 1000 AS at FROM eval_processed_events WHERE bid_id = $1',
          [bidId],
        );
        if (e.rows[0].at != null) {
          // đồng hồ DB và máy đo cùng máy, lệch không đáng kể so với đơn vị đo
          processedAfterReadyMs = Math.round(Number(e.rows[0].at) - tReady);
          break;
        }
        await sleep(200);
      }
    }
    let retry = null;
    if (retryAfterMs != null) {
      const wait = tSend + retryAfterMs - Date.now();
      if (wait > 0) await sleep(wait);
      const r2 = await L.bid({ token: bidder.token, auctionId: ctx.auctionId, amount, key, timeoutMs: 10_000 });
      retry = { status: r2.status, message: r2.data?.message, replayed: r2.replayed };
      if (r2.status === 'neterr') await restartAfterCrash();
    }
    out.push({
      bidId,
      firstResponse: r1.status,
      committed: Boolean(bidId),
      eventProcessed: processedAfterReadyMs != null,
      processedAfterReadyMs,
      restartMs: tReady - tSend,
      retry,
    });
    log(`  lần ${i + 1}/${trials}: commit=${Boolean(bidId)} processed=${processedAfterReadyMs} retry=${retry?.status ?? '-'}`);
  }
  // Quét lại sau 35 giây: job đang dở khi process chết chỉ được BullMQ nhận lại sau stalledInterval 30 giây
  const unseen = out.filter((x) => x.committed && !x.eventProcessed).map((x) => x.bidId);
  let stillLostAfter35s = null;
  if (unseen.length) {
    log(`  ${unseen.length} sự kiện chưa thấy, chờ 35 giây rồi kiểm lại`);
    await sleep(35_000);
    const { rows } = await pool.query(
      'SELECT COUNT(DISTINCT bid_id)::int AS n FROM eval_processed_events WHERE bid_id = ANY($1)',
      [unseen],
    );
    stillLostAfter35s = unseen.length - rows[0].n;
  } else {
    stillLostAfter35s = 0;
  }
  const inv = await L.invariants(pool);
  await pool.end();
  const committed = out.filter((x) => x.committed);
  return {
    flags,
    trials,
    stillLostAfter35s,
    retryAfterMs,
    committed: committed.length,
    lost: committed.filter((x) => !x.eventProcessed).length,
    processedAfterReadyMs: L.summarize(committed.filter((x) => x.eventProcessed).map((x) => x.processedAfterReadyMs)),
    restartMs: L.summarize(out.map((x) => x.restartMs)),
    retryCodes: retryAfterMs != null ? L.countBy(out, (x) => x.retry?.status) : null,
    retryMessages: retryAfterMs != null ? L.countBy(out, (x) => x.retry?.message) : null,
    invariants: inv,
    detail: out,
  };
}

async function crash() {
  const out = {};
  const N = Number(process.env.CRASH_TRIALS ?? 20);
  log('crash: outbox + idempotency, gửi lại sau 5 giây');
  out.outbox_retry5s = await crashSuite({ EVENT_PUBLISH_MODE: 'outbox' }, { trials: N, retryAfterMs: 5_000 });
  L.saveRaw('crash', out);
  log('crash: direct');
  out.direct = await crashSuite({ EVENT_PUBLISH_MODE: 'direct' }, { trials: N, retryAfterMs: null });
  L.saveRaw('crash', out);
  log('crash: outbox + idempotency, gửi lại sau 40 giây');
  out.outbox_retry40s = await crashSuite({ EVENT_PUBLISH_MODE: 'outbox' }, { trials: Math.ceil(N / 2), retryAfterMs: 40_000 });
  L.saveRaw('crash', out);
}

// ================================================================ chi phí GP3: thông lượng relay, tải nền

async function relay() {
  const out = [];
  for (let r = 1; r <= RUNS; r++) {
    log(`relay 10.000 sự kiện lần ${r}/${RUNS}`);
    await L.freshEnv({});
    const pool = L.dbPool(3);
    await pool.query(`
      INSERT INTO outbox_events (correlation_id, aggregate_type, aggregate_id, event_type, payload)
      SELECT 'relay-' || g, 'AUCTION', a, 'BID_PLACED', jsonb_build_object(
        'auctionId', a, 'version', 1, 'highestBidderId', gen_random_uuid(), 'productName', 'relay',
        'update', jsonb_build_object('auctionId', a, 'currentPrice', 1, 'minNextBid', 2,
          'highestBidderName', 'x', 'totalBids', 1, 'endTime', now()::text,
          'bid', jsonb_build_object('id', gen_random_uuid(), 'bidderName', 'x', 'amount', 1,
            'status', 'VALID', 'createdAt', now()::text)))
      FROM generate_series(1, 10000) g, LATERAL (SELECT gen_random_uuid() AS a) x`);
    const t0 = Date.now();
    const timeline = [];
    let relayDoneMs = null;
    let workerDoneMs = null;
    while (Date.now() - t0 < 300_000) {
      const { rows } = await pool.query(
        `SELECT (SELECT COUNT(*) FROM outbox_events WHERE status = 'PENDING')::int AS pending,
                (SELECT COUNT(*) FROM eval_processed_events)::int AS processed`,
      );
      const ms = Date.now() - t0;
      timeline.push({ ms, ...rows[0] });
      if (relayDoneMs == null && rows[0].pending === 0) relayDoneMs = ms;
      if (rows[0].processed >= 10_000) {
        workerDoneMs = ms;
        break;
      }
      await sleep(250);
    }
    await pool.end();
    out.push({
      events: 10_000,
      relayDoneMs,
      relayEventsPerSec: relayDoneMs ? 10_000 / (relayDoneMs / 1000) : null,
      batchHoldMsEstimate: relayDoneMs ? (relayDoneMs / 100) : null,
      workerDoneMs,
      workerEventsPerSec: workerDoneMs ? 10_000 / (workerDoneMs / 1000) : null,
      timeline: timeline.filter((_, i) => i % 4 === 0),
    });
    L.saveRaw('relay', out);
  }
}

async function idle() {
  const out = {};
  for (const [name, flags] of [
    ['relay_only', { SETTLEMENT_POLL_MS: '0' }],
    ['relay_and_saga_default', { SETTLEMENT_POLL_MS: '5000' }],
  ]) {
    log(`idle ${name}`);
    await L.freshEnv(flags);
    const pool = L.dbPool(2);
    await sleep(5_000);
    await pool.query('SELECT pg_stat_statements_reset()');
    await sleep(30_000);
    const { rows } = await pool.query(
      `SELECT query, calls::int FROM pg_stat_statements
       WHERE query NOT ILIKE '%pg_stat_statements%' ORDER BY calls DESC LIMIT 15`,
    );
    const total = rows.reduce((a, r) => a + r.calls, 0);
    out[name] = { seconds: 30, totalCalls: total, queriesPerSec: total / 30, top: rows.map((r) => ({ calls: r.calls, query: r.query.slice(0, 160) })) };
    await pool.end();
    L.saveRaw('idle', out);
  }
}

// ================================================================ G4a: tăng dần tải đọc

async function g4aRun(flags) {
  await L.freshEnv({ ...flags, EVAL_RECORD_PROCESSED: 'false' });
  const ctx = await L.setupAuction({ bidders: 3 });
  for (let i = 0; i < 3; i++) {
    await L.bid({ token: ctx.bidders[i].token, auctionId: ctx.auctionId, amount: ctx.startingPrice + i * ctx.bidIncrement });
  }
  await sleep(1_000);
  const pool = L.dbPool(2);
  const redis = L.redisClient();
  const stats = async () => {
    const info = await redis.info('stats');
    const get = (k) => Number(info.match(new RegExp(`${k}:(\\d+)`))?.[1] ?? 0);
    return { reads: await L.auctionReadQueryCalls(pool), all: await L.totalQueryCalls(pool), hits: get('keyspace_hits'), misses: get('keyspace_misses') };
  };
  const steps = [];
  for (const rps of [50, 100, 200, 400, 600, 800, 1000, 1500, 2000]) {
    const s0 = await stats();
    const res = await L.openLoop({ rps, durationMs: 15_000, task: () => L.getAuction(ctx.auctionId, 5_000), maxInFlight: 2000 });
    const s1 = await stats();
    const ok = res.filter((r) => r.status === 200);
    const step = {
      rps,
      sent: res.length,
      achievedRps: ok.length / 15,
      p50: L.pct(res.map((r) => r.ms), 50),
      p95: L.pct(res.map((r) => r.ms), 95),
      errorRate: (res.length - ok.length) / res.length,
      detailQueriesPerSec: (s1.reads - s0.reads) / 15,
      allQueriesPerSec: (s1.all - s0.all) / 15,
      redisHitRatio: s1.hits - s0.hits + (s1.misses - s0.misses) ? (s1.hits - s0.hits) / (s1.hits - s0.hits + s1.misses - s0.misses) : null,
    };
    steps.push(step);
    log(`  ${rps} rps: p95=${L.round(step.p95)} ms, lỗi=${L.round(step.errorRate * 100)}%`);
    if (step.p95 > 2_000 || step.errorRate > 0.2) break;
    await sleep(2_000);
  }
  redis.disconnect();
  await pool.end();
  const passing = steps.filter((s) => s.p95 < 100 && s.errorRate < 0.01);
  return { flags, steps, maxRpsUnder100ms: passing.length ? Math.max(...passing.map((s) => s.rps)) : 0 };
}

async function g4a() {
  const out = { cache_on: [], cache_off: [] };
  for (let r = 1; r <= RUNS; r++) {
    for (const [name, flags] of [['cache_on', { CACHE_ENABLED: 'true' }], ['cache_off', { CACHE_ENABLED: 'false' }]]) {
      log(`G4a ${name} lần ${r}/${RUNS}`);
      out[name].push(await g4aRun(flags));
      L.saveRaw('g4a', out);
    }
  }
}

// ================================================================ G4c + G4d

async function g4cRun(flags, trials) {
  await L.freshEnv({ ...flags, EVAL_RECORD_PROCESSED: 'false' });
  const ctx = await L.setupAuction({ bidders: 3 });
  const pool = L.dbPool(2);
  const res = [];
  let lastSeen = { bidCount: -1 };
  let regress = 0;
  for (let i = 0; i < trials; i++) {
    const { amount, bidder } = await nextBid(pool, ctx);
    const r = await L.bid({ token: bidder.token, auctionId: ctx.auctionId, amount });
    if (r.status !== 201) continue;
    const t0 = performance.now();
    let seenMs = null;
    let polls = 0;
    while (performance.now() - t0 < 5_000) {
      const g = await L.getAuction(ctx.auctionId);
      polls++;
      const bc = g.data?.bidCount ?? -1;
      if (bc < lastSeen.bidCount) regress++;
      lastSeen = { bidCount: Math.max(bc, lastSeen.bidCount) };
      if (g.data?.currentBid >= amount) {
        seenMs = performance.now() - t0;
        break;
      }
      await sleep(20);
    }
    res.push({ seenMs, staleOnFirstRead: polls > 1 || seenMs == null });
  }
  await pool.end();
  const seen = res.filter((x) => x.seenMs != null).map((x) => x.seenMs);
  return {
    flags,
    trials: res.length,
    neverSeenIn5s: res.filter((x) => x.seenMs == null).length,
    p50: L.pct(seen, 50),
    p95: L.pct(seen, 95),
    max: L.pct(seen, 100),
    staleOnFirstReadRate: res.filter((x) => x.staleOnFirstRead).length / res.length,
    versionRegressions: regress,
  };
}

async function g4dRun() {
  await L.freshEnv({ EVAL_RECORD_PROCESSED: 'false' });
  const ctx = await L.setupAuction({ bidders: 2 });
  await L.bid({ token: ctx.bidders[0].token, auctionId: ctx.auctionId, amount: ctx.startingPrice });
  await sleep(500);
  const pool = L.dbPool(2);
  const redis = L.redisClient();
  const trials = [];
  for (let i = 0; i < 20; i++) {
    await redis.del(`cache:auction:${ctx.auctionId}`);
    const q0 = await L.auctionReadQueryCalls(pool);
    const res = await Promise.all(Array.from({ length: 200 }, () => L.getAuction(ctx.auctionId, 10_000)));
    const q1 = await L.auctionReadQueryCalls(pool);
    trials.push({
      dbDetailQueries: q1 - q0,
      p95: L.pct(res.map((r) => r.ms), 95),
      fiveXX: res.filter((r) => L.isServerFailure(r.status)).length,
    });
    await sleep(500);
  }
  redis.disconnect();
  await pool.end();
  return {
    trials: trials.length,
    dbDetailQueriesPerTrial: L.summarize(trials.map((t) => t.dbDetailQueries)),
    p95: L.summarize(trials.map((t) => t.p95)),
    fiveXXTotal: trials.reduce((a, t) => a + t.fiveXX, 0),
  };
}

async function g4cd() {
  const out = {};
  log('G4c cache bật, 500 lần');
  out.g4c_cache_on = await g4cRun({ CACHE_ENABLED: 'true' }, 500);
  L.saveRaw('g4cd', out);
  log('G4c cache tắt (tham chiếu), 100 lần');
  out.g4c_cache_off = await g4cRun({ CACHE_ENABLED: 'false' }, 100);
  L.saveRaw('g4cd', out);
  log('G4d');
  out.g4d = await g4dRun();
  L.saveRaw('g4cd', out);
}

// ================================================================ G4f: runner-up nhận offer, cache còn người thắng cũ

async function g4f() {
  await L.freshEnv({ INVOICE_DUE_MS: '10000', OFFER_TTL_MS: '60000', SETTLEMENT_POLL_MS: '1000', EVAL_RECORD_PROCESSED: 'false' });
  const pool = L.dbPool(3);
  const N = 5;
  const trials = await Promise.all(
    Array.from({ length: N }, async (_, i) => {
      await sleep(i * 500);
      const ctx = await L.setupAuction({ bidders: 2, endInMs: 75_000 });
      const [runnerUp, winner] = ctx.bidders;
      await L.bid({ token: runnerUp.token, auctionId: ctx.auctionId, amount: ctx.startingPrice });
      await L.bid({ token: winner.token, auctionId: ctx.auctionId, amount: ctx.startingPrice + ctx.bidIncrement });
      await L.getAuction(ctx.auctionId);
      // chờ offer cho runner-up (phiên hết giờ + quá hạn thanh toán 10 giây)
      let offer = null;
      const deadline = Date.now() + 180_000;
      while (!offer && Date.now() < deadline) {
        const r = await L.http('/api/v1/me/offers', { token: runnerUp.token });
        offer = (r.data?.data ?? []).find((o) => o.auctionId === ctx.auctionId && o.status === 'PENDING') ?? null;
        if (!offer) await sleep(1_000);
      }
      if (!offer) return { auctionId: ctx.auctionId, error: 'không có offer' };
      const before = await L.getAuction(ctx.auctionId);
      const acc = await L.http(`/api/v1/offers/${offer.id}/accept`, { method: 'POST', token: runnerUp.token });
      const tAccept = Date.now();
      const db = await L.dbAuction(pool, ctx.auctionId);
      let staleMs = null;
      let lastView = before.data;
      while (Date.now() - tAccept < 360_000) {
        const g = await L.getAuction(ctx.auctionId);
        lastView = g.data;
        if (g.data?.winnerName !== before.data?.winnerName || g.data?.currentBid !== before.data?.currentBid) {
          staleMs = Date.now() - tAccept;
          break;
        }
        await sleep(500);
      }
      return {
        auctionId: ctx.auctionId,
        acceptStatus: acc.status,
        dbLeaderIsRunnerUp: db.leader === runnerUp.id,
        viewBefore: { winnerName: before.data?.winnerName, currentBid: before.data?.currentBid, status: before.data?.status },
        viewAfter: { winnerName: lastView?.winnerName, currentBid: lastView?.currentBid, status: lastView?.status },
        staleMs,
      };
    }),
  );
  await pool.end();
  L.saveRaw('g4f', { trials });
}

// ================================================================

async function crashverify() {
  log('crashverify: outbox, 30 lần, có quét lại sau 35 giây');
  L.saveRaw('crash_verify', await crashSuite({ EVENT_PUBLISH_MODE: 'outbox' }, { trials: 30, retryAfterMs: null }));
}

const EXPERIMENTS = { k0afix, crashverify, g1b, g2, k0a, k0b, steady, outage, crash, relay, idle, g4a, g4cd, g4f };
const names = process.argv.slice(2);
if (!names.length || names.some((n) => !EXPERIMENTS[n])) {
  console.error(`Dùng: node eval/bid/run.mjs <${Object.keys(EXPERIMENTS).join('|')}> ...`);
  process.exit(1);
}
execSync('docker compose version', { stdio: 'ignore' });
for (const n of names) {
  const t0 = Date.now();
  log(`===== ${n} =====`);
  await EXPERIMENTS[n]();
  log(`===== ${n} xong sau ${Math.round((Date.now() - t0) / 1000)} giây =====`);
}
L.compose('down -v --remove-orphans');
process.exit(0);
