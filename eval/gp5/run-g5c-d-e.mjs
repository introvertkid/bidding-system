import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  createAuction,
  createDbPool,
  createSocketClient,
  DEFAULT_BASE_URL,
  DEFAULT_REPLICA_URL,
  median,
  percentile,
  placeBid,
  placeDeposit,
  registerUser,
  runInvariantI6,
  serverDate,
  sleep,
  syncServerClock,
  waitForBackendHealthy,
} from './helpers.mjs';

const modeArg = process.argv.find((a) => a.startsWith('--mode='));
const MODE = modeArg ? modeArg.split('=')[1] : process.env.EVAL_MODE ?? 'g5e';

async function truncateAll(pool) {
  await pool.query('DELETE FROM outbox_events');
  await pool.query('DELETE FROM users');
}

async function mapPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const cur = idx++;
      results[cur] = await fn(items[cur], cur);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

/**
 * G5c: CRASH_POINT=saga_before_commit, backend tự khởi động lại, lặp 50 lần
 */
async function runG5c(pool) {
  const iterations = Number(process.env.G5C_ITERATIONS ?? 50);
  await waitForBackendHealthy(DEFAULT_BASE_URL);
  await truncateAll(pool);
  await syncServerClock(pool);

  const tag = randomUUID().slice(0, 6);
  const seller = await registerUser({ email: `sc-${tag}@eval.test`, fullName: 'Seller G5c' });
  const winner = await registerUser({ email: `wc-${tag}@eval.test`, fullName: 'Winner G5c' });

  const socket = createSocketClient(DEFAULT_BASE_URL, {
    transports: ['websocket'],
    auth: { token: winner.token },
    reconnection: true,
    reconnectionDelay: 150,
    reconnectionDelayMax: 500,
  });

  const waitSocketConnected = async (timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (socket.connected) return;
      await sleep(100);
    }
    throw new Error('Socket failed to connect within timeout');
  };

  let phantomNotifications = 0;
  let recoveredCorrectly = 0;
  const recoveryTimesMs = [];

  try {
    for (let i = 0; i < iterations; i++) {
      await waitForBackendHealthy(DEFAULT_BASE_URL, 60_000);
      await waitSocketConnected(20_000);
      await sleep(100);

      const farEnd = serverDate(90_000);
      const startTime = serverDate(-60_000);
      const auction = await createAuction({
        token: seller.token,
        title: `G5c-${i}`,
        startingPrice: 1_000_000,
        bidIncrement: 100_000,
        startTime,
        endTime: farEnd,
      });
      await placeDeposit({ token: winner.token, auctionId: auction.id });
      await placeBid({ token: winner.token, auctionId: auction.id, amount: 1_100_000 });

      socket.emit('join_auction', { auctionId: auction.id });

      // Lắng nghe mọi thông báo invoice_created cho phiên này (dùng để bắt phantom notification nếu có)
      const receivedInvoices = [];
      const invoiceHandler = (evt) => {
        if (evt?.auctionId === auction.id) {
          receivedInvoices.push(evt);
        }
      };
      socket.on('invoice_created', invoiceHandler);

      let crashDetectedAt = null;
      const crashOrEmitPromise = new Promise((resolve) => {
        const timer = setTimeout(() => resolve('timeout'), 15_000);
        const onDisconnect = () => {
          if (!crashDetectedAt) crashDetectedAt = performance.now();
          clearTimeout(timer);
          socket.off('invoice_created', onInvoice);
          resolve('disconnected');
        };
        const onInvoice = (evt) => {
          if (evt?.auctionId === auction.id) {
            if (!crashDetectedAt) crashDetectedAt = performance.now();
            clearTimeout(timer);
            socket.off('disconnect', onDisconnect);
            socket.off('invoice_created', onInvoice);
            resolve('invoice');
          }
        };
        socket.once('disconnect', onDisconnect);
        socket.on('invoice_created', onInvoice);
      });

      // Nếu backend crash trước khi phát socket (hành vi Phase 2 đúng), chủ động kick docker start để tránh Docker exponential backoff
      const kickRestartTimer = setTimeout(() => {
        try {
          execSync('docker start bidding_eval_mt-backend-1', { stdio: 'ignore' });
        } catch {
          // ignore
        }
      }, 1_800);

      // Đẩy end_time về quá khứ để kích hoạt closeExpiredAuctions -> process.exit(1) trước commit
      await pool.query(
        `UPDATE auctions SET end_time = (NOW() AT TIME ZONE 'UTC') - INTERVAL '2 seconds' WHERE id = $1`,
        [auction.id],
      );

      await crashOrEmitPromise;

      // Đợi 100ms để process.exit(1) hoàn tất cắt kết nối DB (transaction rollback), trước khi container mới kịp boot xong
      await sleep(100);

      // Kiểm tra mọi thông báo đã nhận: nếu nhận được invoice_created mà DB chưa commit -> phantom notification!
      if (receivedInvoices.length > 0) {
        const [{ rows: invCheck }, { rows: aucCheck }] = await Promise.all([
          pool.query('SELECT COUNT(*)::int AS cnt FROM invoices WHERE id = $1', [
            receivedInvoices[0].invoiceId,
          ]),
          pool.query('SELECT status FROM auctions WHERE id = $1', [auction.id]),
        ]);

        if (invCheck[0].cnt === 0 || aucCheck[0]?.status !== 'ENDED') {
          phantomNotifications++;
        }
      }

      // Chờ container tự khởi động lại (restart: always) và cron quét bù commit thành công
      const recDeadline = Date.now() + 45_000;
      let recovered = false;
      while (Date.now() < recDeadline) {
        const { rows } = await pool.query(
          `SELECT a.status, (SELECT COUNT(*)::int FROM invoices i WHERE i.auction_id = a.id AND i.status = 'PENDING') AS inv_cnt
             FROM auctions a WHERE a.id = $1`,
          [auction.id],
        );
        if (rows[0]?.status === 'ENDED' && rows[0]?.inv_cnt === 1) {
          recovered = true;
          clearTimeout(kickRestartTimer);
          recoveryTimesMs.push(
            Math.round(performance.now() - (crashDetectedAt ?? performance.now())),
          );
          break;
        }
        await sleep(250);
      }
      clearTimeout(kickRestartTimer);
      socket.off('invoice_created', invoiceHandler);
      if (recovered) recoveredCorrectly++;
    }

    const i6 = await runInvariantI6(pool);
    console.log(
      JSON.stringify(
        {
          mode: 'G5c',
          iterations,
          phantomNotifications,
          recoveredCorrectly,
          recoveryMedianMs: median(recoveryTimesMs),
          recoveryP95Ms: percentile(recoveryTimesMs, 95),
          i6,
        },
        null,
        2,
      ),
    );
  } finally {
    socket.disconnect();
  }
}

/**
 * G5d: Chạy 2 bản backend, cho 100 phiên hết giờ cùng lúc (và sau đó quá hạn thanh toán cùng lúc)
 */
async function runG5d(pool) {
  const count = Number(process.env.G5D_COUNT ?? 100);
  await Promise.all([
    waitForBackendHealthy(DEFAULT_BASE_URL),
    waitForBackendHealthy(DEFAULT_REPLICA_URL),
  ]);
  await truncateAll(pool);
  await syncServerClock(pool);

  const tag = randomUUID().slice(0, 6);
  const seller = await registerUser({ email: `sd-${tag}@eval.test`, fullName: 'Seller G5d' });
  const runner = await registerUser({ email: `rd-${tag}@eval.test`, fullName: 'Runner G5d' });
  const winner = await registerUser({ email: `wd-${tag}@eval.test`, fullName: 'Winner G5d' });

  const farEnd = serverDate(120_000);
  const startTime = serverDate(-60_000);

  const auctionIds = await mapPool(Array.from({ length: count }, (_, i) => i), 20, async (i) => {
    const baseUrl = i % 2 === 0 ? DEFAULT_BASE_URL : DEFAULT_REPLICA_URL;
    const a = await createAuction(
      {
        token: seller.token,
        title: `G5d-${i}`,
        startingPrice: 1_000_000,
        bidIncrement: 100_000,
        startTime,
        endTime: farEnd,
      },
      baseUrl,
    );
    await placeDeposit({ token: runner.token, auctionId: a.id }, baseUrl);
    await placeDeposit({ token: winner.token, auctionId: a.id }, baseUrl);
    await placeBid({ token: runner.token, auctionId: a.id, amount: 1_100_000 }, baseUrl);
    await placeBid({ token: winner.token, auctionId: a.id, amount: 1_300_000 }, baseUrl);
    return a.id;
  });

  // Cho cả 100 phiên hết giờ tại cùng một thời điểm
  await pool.query(
    `UPDATE auctions SET end_time = (NOW() AT TIME ZONE 'UTC') - INTERVAL '1 second' WHERE id = ANY($1)`,
    [auctionIds],
  );

  // Chờ cả 2 replica quét đóng phiên
  await sleep(7_000);

  const i6AfterClose = await runInvariantI6(pool);
  const { rows: dupInvRows } = await pool.query(
    `SELECT COUNT(*)::int AS total_invoices,
            COUNT(*) FILTER (WHERE cnt > 1)::int AS auctions_with_dup_invoices,
            COALESCE(SUM(cnt - 1) FILTER (WHERE cnt > 1), 0)::int AS extra_invoices
       FROM (
         SELECT auction_id, COUNT(*)::int AS cnt
           FROM invoices
          WHERE auction_id = ANY($1)
          GROUP BY auction_id
       ) t`,
    [auctionIds],
  );

  // Tiếp tục cho các hóa đơn quá hạn cùng lúc để đo luôn số Offer bị tạo trùng khi 2 replica cùng chạy handleOverdueInvoices
  await pool.query(
    `UPDATE invoices SET due_date = (NOW() AT TIME ZONE 'UTC') - INTERVAL '1 second' WHERE auction_id = ANY($1)`,
    [auctionIds],
  );
  await sleep(7_000);

  const i6AfterOverdue = await runInvariantI6(pool);
  const { rows: dupOffRows } = await pool.query(
    `SELECT COUNT(*)::int AS total_offers,
            COUNT(*) FILTER (WHERE cnt > 1)::int AS auctions_with_dup_offers,
            COALESCE(SUM(cnt - 1) FILTER (WHERE cnt > 1), 0)::int AS extra_offers
       FROM (
         SELECT auction_id, COUNT(*)::int AS cnt
           FROM offers
          WHERE auction_id = ANY($1)
          GROUP BY auction_id
       ) t`,
    [auctionIds],
  );

  console.log(
    JSON.stringify(
      {
        mode: 'G5d',
        auctions: count,
        invoiceDuplicates: dupInvRows[0],
        offerDuplicates: dupOffRows[0],
        i6AfterClose,
        i6AfterOverdue,
      },
      null,
      2,
    ),
  );
}

/**
 * G5e: 100 phiên hết giờ cùng lúc trên 1 bản backend + đo tải nền của cron khi rỗi
 */
async function runG5e(pool) {
  const count = Number(process.env.G5E_COUNT ?? 100);
  await waitForBackendHealthy(DEFAULT_BASE_URL);
  await truncateAll(pool);
  await syncServerClock(pool);

  // Đo chi phí tải nền (mục 8.6) trong 15 giây rỗi trước khi tạo phiên
  const { rows: statBefore } = await pool.query(
    `SELECT xact_commit, xact_rollback, tup_returned, tup_fetched
       FROM pg_stat_database WHERE datname = current_database()`,
  );
  const idleMeasureMs = 15_000;
  await sleep(idleMeasureMs);
  const { rows: statAfter } = await pool.query(
    `SELECT xact_commit, xact_rollback, tup_returned, tup_fetched
       FROM pg_stat_database WHERE datname = current_database()`,
  );
  const idleTxPerSec =
    (Number(statAfter[0].xact_commit) - Number(statBefore[0].xact_commit)) /
    (idleMeasureMs / 1_000);

  const tag = randomUUID().slice(0, 6);
  const seller = await registerUser({ email: `se-${tag}@eval.test`, fullName: 'Seller G5e' });
  const loser = await registerUser({ email: `le-${tag}@eval.test`, fullName: 'Loser G5e' });
  const winner = await registerUser({ email: `we-${tag}@eval.test`, fullName: 'Winner G5e' });

  const farEnd = serverDate(120_000);
  const startTime = serverDate(-60_000);

  const auctionIds = await mapPool(Array.from({ length: count }, (_, i) => i), 20, async (i) => {
    const a = await createAuction({
      token: seller.token,
      title: `G5e-${i}`,
      startingPrice: 1_000_000,
      bidIncrement: 100_000,
      startTime,
      endTime: farEnd,
    });
    await placeDeposit({ token: loser.token, auctionId: a.id });
    await placeDeposit({ token: winner.token, auctionId: a.id });
    await placeBid({ token: loser.token, auctionId: a.id, amount: 1_100_000 });
    await placeBid({ token: winner.token, auctionId: a.id, amount: 1_300_000 });
    return a.id;
  });

  // Đặt mốc end_time đồng loạt ở NOW() + 3 giây để đo chính xác độ trễ từ endTime -> invoice.created_at
  await pool.query(
    `UPDATE auctions SET end_time = (NOW() AT TIME ZONE 'UTC') + INTERVAL '3 seconds' WHERE id = ANY($1)`,
    [auctionIds],
  );

  const waitDeadline = Date.now() + 20_000;
  while (Date.now() < waitDeadline) {
    const { rows } = await pool.query(
      'SELECT COUNT(*)::int AS cnt FROM invoices WHERE auction_id = ANY($1)',
      [auctionIds],
    );
    if (rows[0].cnt >= count) break;
    await sleep(100);
  }

  const { rows: latRows } = await pool.query(
    `SELECT EXTRACT(EPOCH FROM (i.created_at - a.end_time)) * 1000.0 AS latency_ms,
            EXTRACT(EPOCH FROM (MAX(i.created_at) OVER () - MIN(i.created_at) OVER ())) * 1000.0 AS batch_processing_span_ms
       FROM invoices i
       JOIN auctions a ON a.id = i.auction_id
      WHERE a.id = ANY($1)
      ORDER BY i.created_at ASC`,
    [auctionIds],
  );

  const latencies = latRows.map((r) => Math.round(Number(r.latency_ms)));
  const batchSpanMs = latRows.length ? Math.round(Number(latRows[0].batch_processing_span_ms)) : 0;
  const i6 = await runInvariantI6(pool);

  console.log(
    JSON.stringify(
      {
        mode: 'G5e',
        auctions: count,
        invoicesCreated: latencies.length,
        minLatencyMs: Math.min(...latencies),
        medianLatencyMs: Math.round(median(latencies)),
        p95LatencyMs: Math.round(percentile(latencies, 95)),
        maxLatencyMs: Math.max(...latencies),
        batchProcessingSpanMs: batchSpanMs,
        idleTotalDbTxPerSec: Number(idleTxPerSec.toFixed(2)),
        estimatedSagaCronQueriesPerSec: 0.6, // 3 @Interval(5000ms) = 3/5 = 0.6 SELECT/s (OutboxRelay 200ms chiếm ~5 tx/s)
        i6,
      },
      null,
      2,
    ),
  );
}

async function main() {
  const pool = createDbPool();
  try {
    if (MODE === 'g5c') await runG5c(pool);
    else if (MODE === 'g5d') await runG5d(pool);
    else await runG5e(pool);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
