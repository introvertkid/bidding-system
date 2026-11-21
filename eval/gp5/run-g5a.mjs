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

const PER_PATH = Number(process.env.G5A_ITERATIONS ?? 20);
const BASE_URL = DEFAULT_BASE_URL;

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

async function main() {
  await waitForBackendHealthy(BASE_URL);
  const pool = createDbPool();

  try {
    const clockSkewMs = await syncServerClock(pool);
    const tag = randomUUID().slice(0, 8);
    const seller = await registerUser({
      email: `seller-${tag}@eval.test`,
      fullName: 'Eval Seller',
    });
    const b1 = await registerUser({
      email: `b1-${tag}@eval.test`,
      fullName: 'Bidder One',
    });
    const b2 = await registerUser({
      email: `b2-${tag}@eval.test`,
      fullName: 'Bidder Two',
    });
    const b3 = await registerUser({
      email: `b3-${tag}@eval.test`,
      fullName: 'Bidder Three',
    });

    const specs = [];
    for (let path = 1; path <= 8; path++) {
      for (let k = 0; k < PER_PATH; k++) {
        specs.push({ path, k });
      }
    }

    // Tạo phiên với endTime xa (90s) để toàn bộ tạo phiên, đặt cọc và đặt giá đi qua API thật
    // không chạm cửa sổ anti-sniper 60s; sau khi đặt giá xong kéo end_time về NOW() + 1s để bắt đầu Saga ngay.
    const startTime = serverDate(-60_000);
    const farEndTime = serverDate(90_000);

    const created = await mapPool(specs, 10, async ({ path, k }) => {
      const auction = await createAuction({
        token: seller.token,
        title: `G5a-P${path}-${k}-${tag}`,
        startingPrice: 1_000_000,
        bidIncrement: 100_000,
        startTime,
        endTime: farEndTime,
      });

      if (path === 1 || path === 2 || path === 6) {
        await placeDeposit({ token: b1.token, auctionId: auction.id });
        await placeDeposit({ token: b2.token, auctionId: auction.id });
        await placeBid({ token: b1.token, auctionId: auction.id, amount: 1_100_000 });
        await placeBid({ token: b2.token, auctionId: auction.id, amount: 1_300_000 });
      } else if (path === 3 || path === 4 || path === 5) {
        await placeDeposit({ token: b1.token, auctionId: auction.id });
        await placeDeposit({ token: b2.token, auctionId: auction.id });
        await placeDeposit({ token: b3.token, auctionId: auction.id });
        await placeBid({ token: b1.token, auctionId: auction.id, amount: 1_100_000 });
        await placeBid({ token: b2.token, auctionId: auction.id, amount: 1_200_000 });
        await placeBid({ token: b3.token, auctionId: auction.id, amount: 1_400_000 });
      } else if (path === 7) {
        await placeDeposit({ token: b1.token, auctionId: auction.id });
      }

      return { path, k, auctionId: auction.id };
    });

    const byAuctionId = new Map(created.map((item) => [item.auctionId, item]));
    const handledInvoices = new Set();
    const handledOffers = new Set();

    // Cho toàn bộ 160 phiên chạm mốc hết giờ sau 1 giây để bước vào sơ đồ trạng thái hậu đấu giá 5.3.C
    await pool.query(
      `UPDATE auctions SET end_time = (NOW() AT TIME ZONE 'UTC') + INTERVAL '1 second' WHERE id = ANY($1)`,
      [created.map((c) => c.auctionId)],
    );
    await syncServerClock(pool);

    // INVOICE_DUE_MS=10000, OFFER_TTL_MS=5000, SETTLEMENT_POLL_MS=1000
    const loopDeadline = serverNowMs() + 33_000;
    while (serverNowMs() < loopDeadline) {
      const [invB2Res, invB1Res, offB2Res, offB1Res] = await Promise.all([
        apiRequest('/api/v1/me/invoices', { token: b2.token }),
        apiRequest('/api/v1/me/invoices', { token: b1.token }),
        apiRequest('/api/v1/me/offers', { token: b2.token }),
        apiRequest('/api/v1/me/offers', { token: b1.token }),
      ]);

      const actions = [];

      for (const inv of invB2Res.data?.data ?? []) {
        if (inv.status !== 'PENDING' || handledInvoices.has(inv.id)) continue;
        const meta = byAuctionId.get(inv.auctionId);
        if (meta?.path === 1) {
          handledInvoices.add(inv.id);
          actions.push(() =>
            apiRequest(`/api/v1/invoices/${inv.id}/pay`, {
              method: 'POST',
              token: b2.token,
              body: {},
            }),
          );
        }
      }

      for (const off of offB2Res.data?.data ?? []) {
        if (off.status !== 'PENDING' || handledOffers.has(off.id)) continue;
        const meta = byAuctionId.get(off.auctionId);
        if (meta?.path === 3 || meta?.path === 5) {
          handledOffers.add(off.id);
          actions.push(() =>
            apiRequest(`/api/v1/offers/${off.id}/decline`, {
              method: 'POST',
              token: b2.token,
              body: {},
            }),
          );
        }
      }

      for (const off of offB1Res.data?.data ?? []) {
        if (off.status !== 'PENDING' || handledOffers.has(off.id)) continue;
        const meta = byAuctionId.get(off.auctionId);
        if (meta && [2, 3, 4, 6].includes(meta.path)) {
          handledOffers.add(off.id);
          actions.push(() =>
            apiRequest(`/api/v1/offers/${off.id}/accept`, {
              method: 'POST',
              token: b1.token,
              body: {},
            }),
          );
        }
      }

      for (const inv of invB1Res.data?.data ?? []) {
        if (inv.status !== 'PENDING' || handledInvoices.has(inv.id)) continue;
        const meta = byAuctionId.get(inv.auctionId);
        if (meta && [2, 3, 4].includes(meta.path)) {
          handledInvoices.add(inv.id);
          actions.push(() =>
            apiRequest(`/api/v1/invoices/${inv.id}/pay`, {
              method: 'POST',
              token: b1.token,
              body: {},
            }),
          );
        }
      }

      if (actions.length) {
        // Lưu ý phát hiện thực nghiệm: >= 10 request payInvoice đồng thời sẽ gây self-deadlock pg.Pool (max=10)
        // vì InvoicesService.payInvoice mở transaction giữ 1 kết nối rồi gọi DepositsService.refundWinner đòi kết nối thứ 2!
        await mapPool(actions, 4, (fn) => fn());
      }
      await sleep(600);
    }

    await sleep(2_500);

    const auctionIds = created.map((c) => c.auctionId);
    const [auctionsRes, settlementsRes, invoicesRes, offersRes, depositsRes] =
      await Promise.all([
        pool.query('SELECT id, status, highest_bidder_id, current_price FROM auctions WHERE id = ANY($1)', [auctionIds]),
        pool.query('SELECT auction_id, status, winner_id, failure_reason FROM settlements WHERE auction_id = ANY($1)', [auctionIds]),
        pool.query('SELECT auction_id, winner_id, status FROM invoices WHERE auction_id = ANY($1)', [auctionIds]),
        pool.query('SELECT auction_id, bidder_id, status FROM offers WHERE auction_id = ANY($1)', [auctionIds]),
        pool.query('SELECT auction_id, user_id, status FROM deposits WHERE auction_id = ANY($1)', [auctionIds]),
      ]);

    const aucMap = new Map(auctionsRes.rows.map((r) => [r.id, r]));
    const setMap = new Map(settlementsRes.rows.map((r) => [r.auction_id, r]));
    const groupBy = (rows) => {
      const m = new Map();
      for (const r of rows) {
        if (!m.has(r.auction_id)) m.set(r.auction_id, []);
        m.get(r.auction_id).push(r);
      }
      return m;
    };
    const invMap = groupBy(invoicesRes.rows);
    const offMap = groupBy(offersRes.rows);
    const depMap = groupBy(depositsRes.rows);

    const pathSummary = {};
    for (let p = 1; p <= 8; p++) {
      pathSummary[p] = { total: 0, passed: 0, sampleActual: null, runnerUpUnforfeited: 0 };
    }

    for (const item of created) {
      const { path, auctionId } = item;
      const a = aucMap.get(auctionId);
      const s = setMap.get(auctionId);
      const invs = invMap.get(auctionId) ?? [];
      const offs = offMap.get(auctionId) ?? [];
      const deps = depMap.get(auctionId) ?? [];

      let ok = false;
      if (path === 1) {
        ok =
          a?.status === 'ENDED' &&
          s?.status === 'SETTLED' &&
          invs.length === 1 &&
          invs[0].status === 'PAID' &&
          deps.every((d) => d.status === 'REFUNDED');
      } else if (path === 2) {
        ok =
          a?.status === 'ENDED' &&
          a?.highest_bidder_id === b1.user.id &&
          s?.status === 'SETTLED' &&
          invs.some((i) => i.winner_id === b2.user.id && i.status === 'CANCELED') &&
          invs.some((i) => i.winner_id === b1.user.id && i.status === 'PAID') &&
          deps.some((d) => d.user_id === b2.user.id && d.status === 'FORFEITED') &&
          offs.some((o) => o.bidder_id === b1.user.id && o.status === 'ACCEPTED');
      } else if (path === 3) {
        ok =
          a?.status === 'ENDED' &&
          a?.highest_bidder_id === b1.user.id &&
          s?.status === 'SETTLED' &&
          offs.some((o) => o.bidder_id === b2.user.id && o.status === 'DECLINED') &&
          offs.some((o) => o.bidder_id === b1.user.id && o.status === 'ACCEPTED') &&
          invs.some((i) => i.winner_id === b1.user.id && i.status === 'PAID');
      } else if (path === 4) {
        ok =
          a?.status === 'ENDED' &&
          a?.highest_bidder_id === b1.user.id &&
          s?.status === 'SETTLED' &&
          offs.some((o) => o.bidder_id === b2.user.id && o.status === 'EXPIRED') &&
          offs.some((o) => o.bidder_id === b1.user.id && o.status === 'ACCEPTED') &&
          invs.some((i) => i.winner_id === b1.user.id && i.status === 'PAID');
      } else if (path === 5) {
        ok =
          a?.status === 'FAILED' &&
          s?.status === 'FAILED' &&
          offs.some((o) => o.bidder_id === b2.user.id && o.status === 'DECLINED') &&
          offs.some((o) => o.bidder_id === b1.user.id && o.status === 'EXPIRED');
      } else if (path === 6) {
        ok =
          a?.status === 'FAILED' &&
          s?.status === 'FAILED' &&
          invs.filter((i) => i.status === 'CANCELED').length === 2;
        const b1Dep = deps.find((d) => d.user_id === b1.user.id);
        if (b1Dep?.status !== 'FORFEITED') {
          pathSummary[path].runnerUpUnforfeited++;
        }
      } else if (path === 7) {
        ok =
          a?.status === 'FAILED' &&
          s?.status === 'FAILED' &&
          deps.length === 1 &&
          deps[0].status === 'REFUNDED';
      } else if (path === 8) {
        ok = a?.status === 'FAILED' && s?.status === 'FAILED';
      }

      pathSummary[path].total++;
      if (ok) {
        pathSummary[path].passed++;
      } else if (!pathSummary[path].sampleActual) {
        pathSummary[path].sampleActual = {
          auctionStatus: a?.status ?? null,
          settlementStatus: s?.status ?? null,
          invoices: invs.map((i) => i.status),
          offers: offs.map((o) => o.status),
          deposits: deps.map((d) => d.status),
        };
      }
    }

    const i6 = await runInvariantI6(pool);
    console.log(JSON.stringify({ clockSkewMs, perPath: PER_PATH, pathSummary, i6 }, null, 2));
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
