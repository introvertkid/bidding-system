import { randomUUID } from 'node:crypto';
import {
  apiRequest,
  createAuction,
  createDbPool,
  DEFAULT_BASE_URL,
  placeBid,
  placeDeposit,
  registerUser,
  runInvariantI6,
  serverDate,
  serverNowMs,
  sleep,
  syncServerClock,
  waitForBackendHealthy,
} from './helpers.mjs';

const COUNT = Number(process.env.G5B_ITERATIONS ?? 100);
const BASE_URL = DEFAULT_BASE_URL;

async function truncateAll(pool) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      await pool.query('DELETE FROM outbox_events');
      await pool.query('DELETE FROM offers');
      await pool.query('DELETE FROM settlements');
      await pool.query('DELETE FROM invoices');
      await pool.query('DELETE FROM deposits');
      await pool.query('DELETE FROM bids');
      await pool.query('DELETE FROM auctions');
      await pool.query('DELETE FROM products');
      await pool.query('DELETE FROM users');
      return;
    } catch (err) {
      if (attempt === 5) throw err;
      await sleep(150);
    }
  }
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

async function scheduleAt(targetServerMs, fn) {
  const wait = targetServerMs - serverNowMs();
  if (wait > 0) await sleep(wait);
  return fn();
}

/**
 * Cặp 1: Một bid chống bắn tỉa và cron đóng phiên, trong khoảng 50ms quanh endTime (100 lần)
 */
async function runPair1(pool) {
  await truncateAll(pool);
  await syncServerClock(pool);
  const tag = randomUUID().slice(0, 6);
  const seller = await registerUser({ email: `s1-${tag}@eval.test`, fullName: 'Seller 1' });
  const b1 = await registerUser({ email: `b1-${tag}@eval.test`, fullName: 'Bidder 1' });
  const b2 = await registerUser({ email: `b2-${tag}@eval.test`, fullName: 'Bidder 2' });

  // Lưu ý: BidsService kéo dài 60s nếu đặt giá trong 60s cuối!
  // Do đó để tạo phiên ACTIVE có endTime cụ thể mà không bị kéo dài lúc setup,
  // ta tạo phiên kết thúc sau 90s, b1 bid (không chạm cửa sổ 60s), sau đó dời end_time trong DB về mốc mục tiêu!
  const farEnd = serverDate(90_000);
  const startTime = serverDate(-60_000);

  const auctions = await mapPool(Array.from({ length: COUNT }, (_, i) => i), 20, async (i) => {
    const a = await createAuction({
      token: seller.token,
      title: `G5b-C1-${i}`,
      startingPrice: 1_000_000,
      bidIncrement: 100_000,
      startTime,
      endTime: farEnd,
    });
    await placeDeposit({ token: b1.token, auctionId: a.id });
    await placeDeposit({ token: b2.token, auctionId: a.id });
    await placeBid({ token: b1.token, auctionId: a.id, amount: 1_100_000 });
    return { idx: i, id: a.id };
  });

  // Căn mốc endTime cách hiện tại 1.500ms..2.500ms để bắn 100 bid chống bắn tỉa đúng cửa sổ [-50ms, +50ms] quanh endTime
  await syncServerClock(pool);
  const baseTarget = serverNowMs() + 1_500;
  const targets = auctions.map((a, i) => {
    const endMs = baseTarget + Math.floor(i / 5) * 50;
    const offsetMs = (i % 11) * 9 - 45; // rải đều [-45ms, +45ms] quanh endTime
    return { ...a, endMs, bidAtMs: endMs + offsetMs };
  });

  await Promise.all(
    targets.map((t) =>
      pool.query(
        `UPDATE auctions SET end_time = (TO_TIMESTAMP($1::double precision / 1000.0) AT TIME ZONE 'UTC') WHERE id = $2`,
        [t.endMs, t.id],
      ),
    ),
  );

  const bidResponses = await Promise.all(
    targets.map((t) =>
      scheduleAt(t.bidAtMs, () =>
        placeBid({ token: b2.token, auctionId: t.id, amount: 1_200_000 }),
      ),
    ),
  );

  // Chờ các phiên đã hết hạn đóng xong hoàn toàn (tối đa 6s) trước khi kiểm tra I6
  const closeDeadline = Date.now() + 6_000;
  while (Date.now() < closeDeadline) {
    const { rows: openRows } = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM auctions WHERE status IN ('ACTIVE', 'UPCOMING') AND end_time <= (NOW() AT TIME ZONE 'UTC')`,
    );
    if (openRows[0].cnt === 0) break;
    await sleep(150);
  }
  await sleep(200);

  // Đếm xung đột trực tiếp: b2 nhận 201 Created (anti-sniper thành công) nhưng phiên vẫn bị cron đóng ENDED hoặc lệch hóa đơn!
  const { rows: dbRows } = await pool.query(
    `SELECT a.id, a.status, a.highest_bidder_id, a.current_price, a.end_time,
            s.winner_id AS settlement_winner,
            (SELECT COUNT(*)::int FROM invoices i WHERE i.auction_id = a.id) AS inv_count
       FROM auctions a
       LEFT JOIN settlements s ON s.auction_id = a.id`,
  );
  const dbById = new Map(dbRows.map((r) => [r.id, r]));

  let bid201ButClosedPrematurely = 0;
  let bid201Count = 0;
  for (let i = 0; i < targets.length; i++) {
    const res = bidResponses[i];
    const row = dbById.get(targets[i].id);
    if (res.status === 201) {
      bid201Count++;
      if (row.status === 'ENDED') {
        bid201ButClosedPrematurely++;
      }
    }
  }

  const i6 = await runInvariantI6(pool);
  return {
    total: COUNT,
    bid201Count,
    bid400Or409Count: bidResponses.filter((r) => r.status >= 400 && r.status < 500).length,
    bid201ButClosedPrematurely,
    i6,
  };
}

/**
 * Cặp 2: Thanh toán hóa đơn và cron xử lý quá hạn, trong khoảng 50ms quanh dueDate (100 lần)
 */
async function runPair2(pool) {
  await truncateAll(pool);
  await syncServerClock(pool);
  const tag = randomUUID().slice(0, 6);
  const seller = await registerUser({ email: `s2-${tag}@eval.test`, fullName: 'Seller 2' });
  const b1 = await registerUser({ email: `r2-${tag}@eval.test`, fullName: 'Runner 2' });
  const b2 = await registerUser({ email: `w2-${tag}@eval.test`, fullName: 'Winner 2' });

  const farEnd = serverDate(90_000);
  const startTime = serverDate(-60_000);

  const auctions = await mapPool(Array.from({ length: COUNT }, (_, i) => i), 20, async (i) => {
    const a = await createAuction({
      token: seller.token,
      title: `G5b-C2-${i}`,
      startingPrice: 1_000_000,
      bidIncrement: 100_000,
      startTime,
      endTime: farEnd,
    });
    await placeDeposit({ token: b1.token, auctionId: a.id });
    await placeDeposit({ token: b2.token, auctionId: a.id });
    await placeBid({ token: b1.token, auctionId: a.id, amount: 1_100_000 });
    await placeBid({ token: b2.token, auctionId: a.id, amount: 1_300_000 });
    return a.id;
  });

  // Cho cả 100 phiên hết hạn ngay để cron tạo đủ 100 hóa đơn PENDING
  await pool.query(
    `UPDATE auctions SET end_time = (NOW() AT TIME ZONE 'UTC') - INTERVAL '2 seconds'`,
  );
  for (let w = 0; w < 40; w++) {
    const { rows } = await pool.query(`SELECT COUNT(*)::int AS cnt FROM invoices WHERE status = 'PENDING'`);
    if (rows[0].cnt >= COUNT) break;
    await sleep(100);
  }

  const { rows: invoices } = await pool.query(
    `SELECT id, auction_id FROM invoices WHERE status = 'PENDING'`,
  );

  // Căn due_date cách hiện tại ~1.500ms..3.500ms (tối đa 3 request payInvoice đồng thời mỗi 50ms để tránh kẹt pg.Pool max=10)
  await syncServerClock(pool);
  const baseDue = serverNowMs() + 1_500;
  const targets = invoices.map((inv, i) => {
    const dueMs = baseDue + Math.floor(i / 3) * 55;
    const offsetMs = (i % 11) * 5 - 30; // [-30ms, +20ms] quanh due_date
    return { ...inv, dueMs, payAtMs: dueMs + offsetMs };
  });

  await Promise.all(
    targets.map((t) =>
      pool.query(
        `UPDATE invoices SET due_date = (TO_TIMESTAMP($1::double precision / 1000.0) AT TIME ZONE 'UTC') WHERE id = $2`,
        [t.dueMs, t.id],
      ),
    ),
  );

  const payResponses = await Promise.all(
    targets.map((t) =>
      scheduleAt(t.payAtMs, () =>
        apiRequest(`/api/v1/invoices/${t.id}/pay`, {
          method: 'POST',
          token: b2.token,
        }),
      ),
    ),
  );

  await sleep(800);
  const i6 = await runInvariantI6(pool);
  return {
    total: targets.length,
    pay200or201: payResponses.filter((r) => r.status === 200 || r.status === 201).length,
    pay400: payResponses.filter((r) => r.status === 400).length,
    i6,
  };
}

/**
 * Cặp 3: Hai yêu cầu nhận cùng một offer gửi đồng thời (100 lần)
 */
async function runPair3(pool) {
  await truncateAll(pool);
  await syncServerClock(pool);
  const tag = randomUUID().slice(0, 6);
  const seller = await registerUser({ email: `s3-${tag}@eval.test`, fullName: 'Seller 3' });
  const runner = await registerUser({ email: `r3-${tag}@eval.test`, fullName: 'Runner 3' });
  const winner = await registerUser({ email: `w3-${tag}@eval.test`, fullName: 'Winner 3' });

  const farEnd = serverDate(90_000);
  const startTime = serverDate(-60_000);

  await mapPool(Array.from({ length: COUNT }, (_, i) => i), 20, async (i) => {
    const a = await createAuction({
      token: seller.token,
      title: `G5b-C3-${i}`,
      startingPrice: 1_000_000,
      bidIncrement: 100_000,
      startTime,
      endTime: farEnd,
    });
    await placeDeposit({ token: runner.token, auctionId: a.id });
    await placeDeposit({ token: winner.token, auctionId: a.id });
    await placeBid({ token: runner.token, auctionId: a.id, amount: 1_100_000 });
    await placeBid({ token: winner.token, auctionId: a.id, amount: 1_300_000 });
  });

  await pool.query(
    `UPDATE auctions SET end_time = (NOW() AT TIME ZONE 'UTC') - INTERVAL '2 seconds'`,
  );
  for (let w = 0; w < 40; w++) {
    const { rows } = await pool.query(`SELECT COUNT(*)::int AS cnt FROM invoices WHERE status = 'PENDING'`);
    if (rows[0].cnt >= COUNT) break;
    await sleep(100);
  }
  await pool.query(
    `UPDATE invoices SET due_date = (NOW() AT TIME ZONE 'UTC') - INTERVAL '2 seconds'`,
  );
  for (let w = 0; w < 40; w++) {
    const { rows } = await pool.query(`SELECT COUNT(*)::int AS cnt FROM offers WHERE status = 'PENDING'`);
    if (rows[0].cnt >= COUNT) break;
    await sleep(100);
  }

  const { rows: offers } = await pool.query(
    `SELECT id, auction_id FROM offers WHERE status = 'PENDING'`,
  );

  // Gửi đồng thời 2 request POST /offers/:id/accept cho từng offer (4 cặp = 8 kết nối < pg.Pool max=10 để không xếp hàng chờ pool)
  let bothSucceededCount = 0;
  await mapPool(offers, 4, async (off) => {
    const [r1, r2] = await Promise.all([
      apiRequest(`/api/v1/offers/${off.id}/accept`, {
        method: 'POST',
        token: runner.token,
      }),
      apiRequest(`/api/v1/offers/${off.id}/accept`, {
        method: 'POST',
        token: runner.token,
      }),
    ]);
    const ok1 = r1.status === 200 || r1.status === 201;
    const ok2 = r2.status === 200 || r2.status === 201;
    if (ok1 && ok2) bothSucceededCount++;
  });

  await sleep(300);
  const i6 = await runInvariantI6(pool);
  return {
    total: offers.length,
    bothAccepted2xx: bothSucceededCount,
    i6,
  };
}

/**
 * Cặp 4: Nhận offer và cron xử lý offer hết hạn, trong khoảng 50ms quanh expiresAt (100 lần)
 */
async function runPair4(pool) {
  await truncateAll(pool);
  await syncServerClock(pool);
  const tag = randomUUID().slice(0, 6);
  const seller = await registerUser({ email: `s4-${tag}@eval.test`, fullName: 'Seller 4' });
  const r2 = await registerUser({ email: `r4b-${tag}@eval.test`, fullName: 'Runner 4B' });
  const r1 = await registerUser({ email: `r4a-${tag}@eval.test`, fullName: 'Runner 4A' });
  const winner = await registerUser({ email: `w4-${tag}@eval.test`, fullName: 'Winner 4' });

  const farEnd = serverDate(90_000);
  const startTime = serverDate(-60_000);

  await mapPool(Array.from({ length: COUNT }, (_, i) => i), 20, async (i) => {
    const a = await createAuction({
      token: seller.token,
      title: `G5b-C4-${i}`,
      startingPrice: 1_000_000,
      bidIncrement: 100_000,
      startTime,
      endTime: farEnd,
    });
    await placeDeposit({ token: r2.token, auctionId: a.id });
    await placeDeposit({ token: r1.token, auctionId: a.id });
    await placeDeposit({ token: winner.token, auctionId: a.id });
    await placeBid({ token: r2.token, auctionId: a.id, amount: 1_100_000 });
    await placeBid({ token: r1.token, auctionId: a.id, amount: 1_200_000 });
    await placeBid({ token: winner.token, auctionId: a.id, amount: 1_400_000 });
  });

  await pool.query(
    `UPDATE auctions SET end_time = (NOW() AT TIME ZONE 'UTC') - INTERVAL '2 seconds'`,
  );
  for (let w = 0; w < 40; w++) {
    const { rows } = await pool.query(`SELECT COUNT(*)::int AS cnt FROM invoices WHERE status = 'PENDING'`);
    if (rows[0].cnt >= COUNT) break;
    await sleep(100);
  }
  await pool.query(
    `UPDATE invoices SET due_date = (NOW() AT TIME ZONE 'UTC') - INTERVAL '2 seconds'`,
  );
  for (let w = 0; w < 40; w++) {
    const { rows } = await pool.query(`SELECT COUNT(*)::int AS cnt FROM offers WHERE status = 'PENDING'`);
    if (rows[0].cnt >= COUNT) break;
    await sleep(100);
  }

  const { rows: offers } = await pool.query(
    `SELECT id, auction_id FROM offers WHERE status = 'PENDING'`,
  );

  await syncServerClock(pool);
  const baseExp = serverNowMs() + 1_500;
  const targets = offers.map((off, i) => {
    const expMs = baseExp + Math.floor(i / 5) * 50;
    const offsetMs = (i % 12) * 5 - 45; // [-45ms, +10ms]
    return { ...off, expMs, acceptAtMs: expMs + offsetMs };
  });

  await Promise.all(
    targets.map((t) =>
      pool.query(
        `UPDATE offers SET expires_at = (TO_TIMESTAMP($1::double precision / 1000.0) AT TIME ZONE 'UTC') WHERE id = $2`,
        [t.expMs, t.id],
      ),
    ),
  );

  const acceptResponses = await Promise.all(
    targets.map((t) =>
      scheduleAt(t.acceptAtMs, () =>
        apiRequest(`/api/v1/offers/${t.id}/accept`, {
          method: 'POST',
          token: r1.token,
        }),
      ),
    ),
  );

  await sleep(800);
  const i6 = await runInvariantI6(pool);
  return {
    total: targets.length,
    accept2xx: acceptResponses.filter((r) => r.status === 200 || r.status === 201).length,
    accept400: acceptResponses.filter((r) => r.status === 400).length,
    i6,
  };
}

async function main() {
  await waitForBackendHealthy(BASE_URL);
  const pool = createDbPool();
  try {
    const pair1 = await runPair1(pool);
    const pair2 = await runPair2(pool);
    const pair3 = await runPair3(pool);
    const pair4 = await runPair4(pool);
    console.log(JSON.stringify({ pair1, pair2, pair3, pair4 }, null, 2));
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
