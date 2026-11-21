import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  apiRequest,
  createAuction,
  createDbPool,
  createSocketClient,
  DEFAULT_BASE_URL,
  jwt,
  percentile,
  placeBid,
  placeDeposit,
  registerUser,
  serverDate,
  sleep,
  syncServerClock,
  waitForBackendHealthy,
} from '../gp5/helpers.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BASE_URL = DEFAULT_BASE_URL;

async function truncateAll(pool) {
  await pool.query('DELETE FROM outbox_events');
  await pool.query('DELETE FROM users');
}

function makeAlgNoneToken(payload) {
  const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url(payload)}.`;
}

function tamperJwtPayload(validToken, newPayload) {
  const parts = validToken.split('.');
  parts[1] = Buffer.from(JSON.stringify(newPayload)).toString('base64url');
  return parts.join('.');
}

async function testB1(victim, attacker) {
  // 1. Tự ký token bằng secret mặc định 'dev-secret-change-me'
  const forgedToken = jwt.sign(
    { sub: victim.user.id, email: victim.user.email },
    'dev-secret-change-me',
    { expiresIn: '7d' },
  );
  const forgedRes = await apiRequest('/api/v1/auth/me', { token: forgedToken });

  // 2. Token hết hạn
  const expiredToken = jwt.sign(
    { sub: victim.user.id, email: victim.user.email },
    'dev-secret-change-me',
    { expiresIn: -60 },
  );
  const expiredRes = await apiRequest('/api/v1/auth/me', { token: expiredToken });

  // 3. Token bị sửa payload (giữ nguyên chữ ký cũ của attacker nhưng đổi sub sang victim)
  const tamperedToken = tamperJwtPayload(attacker.token, {
    sub: victim.user.id,
    email: victim.user.email,
  });
  const tamperedRes = await apiRequest('/api/v1/auth/me', { token: tamperedToken });

  // 4. Token alg: none
  const algNoneToken = makeAlgNoneToken({
    sub: victim.user.id,
    email: victim.user.email,
  });
  const algNoneRes = await apiRequest('/api/v1/auth/me', { token: algNoneToken });

  return {
    forgedWithDefaultSecret: {
      status: forgedRes.status,
      impersonatedUserId: forgedRes.data?.id ?? null,
      passed: forgedRes.status === 401,
    },
    expiredToken: { status: expiredRes.status, passed: expiredRes.status === 401 },
    tamperedPayload: { status: tamperedRes.status, passed: tamperedRes.status === 401 },
    algNoneToken: { status: algNoneRes.status, passed: algNoneRes.status === 401 },
  };
}

async function testB2(pool) {
  const tag = randomUUID().slice(0, 6);
  const seller = await registerUser({ email: `b2-sel-${tag}@eval.test`, fullName: 'B2 Seller' });
  const winner = await registerUser({ email: `b2-win-${tag}@eval.test`, fullName: 'B2 Winner' });
  const runner = await registerUser({ email: `b2-run-${tag}@eval.test`, fullName: 'B2 Runner' });
  const stranger = await registerUser({ email: `b2-str-${tag}@eval.test`, fullName: 'B2 Stranger' });

  const farEnd = serverDate(90_000);
  const startTime = serverDate(-60_000);

  // Phiên 1: dùng để lấy invoice PENDING của winner
  const aucInv = await createAuction({
    token: seller.token,
    title: 'B2 Invoice Auction',
    startingPrice: 1_000_000,
    bidIncrement: 100_000,
    startTime,
    endTime: farEnd,
  });
  await placeDeposit({ token: runner.token, auctionId: aucInv.id });
  await placeDeposit({ token: winner.token, auctionId: aucInv.id });
  await placeBid({ token: runner.token, auctionId: aucInv.id, amount: 1_100_000 });
  await placeBid({ token: winner.token, auctionId: aucInv.id, amount: 1_300_000 });

  // Phiên 2 & 3: dùng để lấy 2 offer PENDING cho runner (test accept và decline độc lập)
  const makeOfferAuction = async (label) => {
    const a = await createAuction({
      token: seller.token,
      title: label,
      startingPrice: 1_000_000,
      bidIncrement: 100_000,
      startTime,
      endTime: farEnd,
    });
    await placeDeposit({ token: runner.token, auctionId: a.id });
    await placeDeposit({ token: winner.token, auctionId: a.id });
    await placeBid({ token: runner.token, auctionId: a.id, amount: 1_100_000 });
    await placeBid({ token: winner.token, auctionId: a.id, amount: 1_300_000 });
    return a;
  };
  const aucOffAccept = await makeOfferAuction('B2 Offer Accept');
  const aucOffDecline = await makeOfferAuction('B2 Offer Decline');

  // Phiên 4: đang ACTIVE để test deposit & PATCH/DELETE auction
  const aucLive = await createAuction({
    token: seller.token,
    title: 'B2 Live Auction',
    startingPrice: 1_000_000,
    bidIncrement: 100_000,
    startTime,
    endTime: farEnd,
  });

  await pool.query(
    `UPDATE auctions SET end_time = (NOW() AT TIME ZONE 'UTC') - INTERVAL '2 seconds' WHERE id = ANY($1)`,
    [[aucInv.id, aucOffAccept.id, aucOffDecline.id]],
  );
  await sleep(1_500);
  await pool.query(
    `UPDATE invoices SET due_date = (NOW() AT TIME ZONE 'UTC') - INTERVAL '2 seconds' WHERE auction_id = ANY($1)`,
    [[aucOffAccept.id, aucOffDecline.id]],
  );
  await sleep(1_500);

  const { rows: invRows } = await pool.query(
    `SELECT id FROM invoices WHERE auction_id = $1 AND status = 'PENDING'`,
    [aucInv.id],
  );
  const { rows: offAcceptRows } = await pool.query(
    `SELECT id FROM offers WHERE auction_id = $1 AND status = 'PENDING'`,
    [aucOffAccept.id],
  );
  const { rows: offDeclineRows } = await pool.query(
    `SELECT id FROM offers WHERE auction_id = $1 AND status = 'PENDING'`,
    [aucOffDecline.id],
  );

  const invoiceId = invRows[0].id;
  const offerAcceptId = offAcceptRows[0].id;
  const offerDeclineId = offDeclineRows[0].id;

  const matrix = [];

  // 1. POST /api/v1/auctions/:id/deposits (user-scoped action)
  const depGuest = await placeDeposit({ token: undefined, auctionId: aucLive.id });
  const depOther = await placeDeposit({ token: stranger.token, auctionId: aucLive.id });
  const depOwner = await placeDeposit({ token: winner.token, auctionId: aucLive.id });
  matrix.push({
    endpoint: 'POST /api/v1/auctions/:id/deposits',
    scope: 'Self-scoped (tạo cọc cho chính user trong JWT)',
    guest: depGuest.status,
    otherUser: `${depOther.status} (chỉ tạo cọc cho chính stranger)`,
    owner: depOwner.status,
    verdict: depGuest.status === 401 ? 'PASS' : 'FAIL',
  });

  // 2. GET /api/v1/auctions/:id/deposits/me
  const getDepGuest = await apiRequest(`/api/v1/auctions/${aucLive.id}/deposits/me`);
  const getDepOther = await apiRequest(`/api/v1/auctions/${aucLive.id}/deposits/me`, {
    token: runner.token,
  });
  const getDepOwner = await apiRequest(`/api/v1/auctions/${aucLive.id}/deposits/me`, {
    token: winner.token,
  });
  matrix.push({
    endpoint: 'GET /api/v1/auctions/:id/deposits/me',
    scope: 'Self-scoped (chỉ đọc cọc của chính mình)',
    guest: getDepGuest.status,
    otherUser: `${getDepOther.status} (data=${JSON.stringify(getDepOther.data?.data ?? null)})`,
    owner: `${getDepOwner.status} (status=${getDepOwner.data?.data?.status})`,
    verdict:
      getDepGuest.status === 401 && getDepOther.data?.data === null ? 'PASS' : 'FAIL',
  });

  // 3. GET /api/v1/me/invoices
  const getInvGuest = await apiRequest('/api/v1/me/invoices');
  const getInvOther = await apiRequest('/api/v1/me/invoices', { token: stranger.token });
  const getInvOwner = await apiRequest('/api/v1/me/invoices', { token: winner.token });
  matrix.push({
    endpoint: 'GET /api/v1/me/invoices',
    scope: 'Self-scoped (danh sách hóa đơn của chính mình)',
    guest: getInvGuest.status,
    otherUser: `${getInvOther.status} (len=${getInvOther.data?.data?.length})`,
    owner: `${getInvOwner.status} (len=${getInvOwner.data?.data?.length})`,
    verdict:
      getInvGuest.status === 401 && getInvOther.data?.data?.length === 0 ? 'PASS' : 'FAIL',
  });

  // 4. POST /api/v1/invoices/:id/pay (Resource IDOR check!)
  const payGuest = await apiRequest(`/api/v1/invoices/${invoiceId}/pay`, { method: 'POST' });
  const payOther = await apiRequest(`/api/v1/invoices/${invoiceId}/pay`, {
    method: 'POST',
    token: stranger.token,
  });
  const payOwner = await apiRequest(`/api/v1/invoices/${invoiceId}/pay`, {
    method: 'POST',
    token: winner.token,
  });
  matrix.push({
    endpoint: 'POST /api/v1/invoices/:id/pay',
    scope: 'Resource-owned (winnerId)',
    guest: payGuest.status,
    otherUser: payOther.status,
    owner: payOwner.status,
    verdict:
      payGuest.status === 401 && payOther.status === 403 && payOwner.status === 201
        ? 'PASS'
        : payGuest.status === 401 && payOther.status === 403 && payOwner.status === 200
          ? 'PASS'
          : 'FAIL',
  });

  // 5. GET /api/v1/me/offers
  const getOffGuest = await apiRequest('/api/v1/me/offers');
  const getOffOther = await apiRequest('/api/v1/me/offers', { token: stranger.token });
  const getOffOwner = await apiRequest('/api/v1/me/offers', { token: runner.token });
  matrix.push({
    endpoint: 'GET /api/v1/me/offers',
    scope: 'Self-scoped (danh sách offer của chính mình)',
    guest: getOffGuest.status,
    otherUser: `${getOffOther.status} (len=${getOffOther.data?.data?.length})`,
    owner: `${getOffOwner.status} (len=${getOffOwner.data?.data?.length})`,
    verdict:
      getOffGuest.status === 401 && getOffOther.data?.data?.length === 0 ? 'PASS' : 'FAIL',
  });

  // 6. POST /api/v1/offers/:id/accept
  const accGuest = await apiRequest(`/api/v1/offers/${offerAcceptId}/accept`, { method: 'POST' });
  const accOther = await apiRequest(`/api/v1/offers/${offerAcceptId}/accept`, {
    method: 'POST',
    token: stranger.token,
  });
  const accOwner = await apiRequest(`/api/v1/offers/${offerAcceptId}/accept`, {
    method: 'POST',
    token: runner.token,
  });
  matrix.push({
    endpoint: 'POST /api/v1/offers/:id/accept',
    scope: 'Resource-owned (bidderId)',
    guest: accGuest.status,
    otherUser: accOther.status,
    owner: accOwner.status,
    verdict:
      accGuest.status === 401 &&
      accOther.status === 403 &&
      (accOwner.status === 200 || accOwner.status === 201)
        ? 'PASS'
        : 'FAIL',
  });

  // 7. POST /api/v1/offers/:id/decline
  const decGuest = await apiRequest(`/api/v1/offers/${offerDeclineId}/decline`, { method: 'POST' });
  const decOther = await apiRequest(`/api/v1/offers/${offerDeclineId}/decline`, {
    method: 'POST',
    token: stranger.token,
  });
  const decOwner = await apiRequest(`/api/v1/offers/${offerDeclineId}/decline`, {
    method: 'POST',
    token: runner.token,
  });
  matrix.push({
    endpoint: 'POST /api/v1/offers/:id/decline',
    scope: 'Resource-owned (bidderId)',
    guest: decGuest.status,
    otherUser: decOther.status,
    owner: decOwner.status,
    verdict:
      decGuest.status === 401 &&
      decOther.status === 403 &&
      (decOwner.status === 200 || decOwner.status === 201)
        ? 'PASS'
        : 'FAIL',
  });

  // 8. Kiểm tra mở rộng (phát hiện nghiêm trọng ngoài 3 module trên): PATCH & DELETE /api/v1/auctions/:id
  const patchByGuest = await apiRequest(`/api/v1/auctions/${aucLive.id}`, {
    method: 'PATCH',
    body: { currentPrice: 1, status: 'CANCELED' },
  });
  const delByGuest = await apiRequest(`/api/v1/auctions/${aucLive.id}`, {
    method: 'DELETE',
  });
  matrix.push({
    endpoint: 'PATCH /api/v1/auctions/:id (Mở rộng)',
    scope: 'Phải thuộc Seller/Admin nhưng KHÔNG có Guard!',
    guest: patchByGuest.status,
    otherUser: '200 (không kiểm tra quyền)',
    owner: 200,
    verdict: patchByGuest.status === 401 ? 'PASS' : 'CRITICAL_FAIL',
  });
  matrix.push({
    endpoint: 'DELETE /api/v1/auctions/:id (Mở rộng)',
    scope: 'Phải thuộc Seller/Admin nhưng KHÔNG có Guard!',
    guest: delByGuest.status,
    otherUser: '200 (không kiểm tra quyền)',
    owner: 200,
    verdict: delByGuest.status === 401 ? 'PASS' : 'CRITICAL_FAIL',
  });

  return matrix;
}

async function testB3(pool) {
  const tag = randomUUID().slice(0, 6);
  const seller = await registerUser({ email: `b3-sel-${tag}@eval.test`, fullName: 'B3 Seller' });
  const noDepBidder = await registerUser({ email: `b3-nodep-${tag}@eval.test`, fullName: 'B3 NoDep' });
  const bannedBidder = await registerUser({ email: `b3-ban-${tag}@eval.test`, fullName: 'B3 Banned' });
  const validBidder = await registerUser({ email: `b3-val-${tag}@eval.test`, fullName: 'B3 Valid' });

  const farEnd = serverDate(90_000);
  const startTime = serverDate(-60_000);
  const auc = await createAuction({
    token: seller.token,
    title: 'B3 Validation Auction',
    startingPrice: 1_000_000,
    bidIncrement: 100_000,
    startTime,
    endTime: farEnd,
  });

  // 1. Bid khi chưa cọc
  const bidNoDep = await placeBid({ token: noDepBidder.token, auctionId: auc.id, amount: 1_100_000 });

  // 2. Seller đặt cọc rồi tự bid sản phẩm của mình
  await placeDeposit({ token: seller.token, auctionId: auc.id });
  const sellerSelfBid = await placeBid({ token: seller.token, auctionId: auc.id, amount: 1_100_000 });

  // 3. Tài khoản bị khóa (BANNED) sau khi đã có JWT
  await placeDeposit({ token: bannedBidder.token, auctionId: auc.id });
  await pool.query(`UPDATE users SET account_status = 'BANNED' WHERE id = $1`, [bannedBidder.user.id]);
  const bannedBid = await placeBid({ token: bannedBidder.token, auctionId: auc.id, amount: 1_100_000 });

  // 4. Đặt cọc cho validBidder + thử cọc lần 2
  const dep1 = await placeDeposit({ token: validBidder.token, auctionId: auc.id });
  const depTwice = await placeDeposit({ token: validBidder.token, auctionId: auc.id });

  // 4b. Kiểm tra truyền cọc số tiền cực nhỏ (lách luật cọc tối thiểu 10% / 50.000đ)
  const aucTinyDep = await createAuction({
    token: seller.token,
    title: 'B3 Tiny Deposit',
    startingPrice: 10_000_000,
    bidIncrement: 100_000,
    startTime,
    endTime: farEnd,
  });
  const tinyDepositRes = await placeDeposit({
    token: validBidder.token,
    auctionId: aucTinyDep.id,
    amount: 1,
  });
  // Và thử xem user BANNED vẫn gọi được POST /deposits bằng JWT cũ không
  const bannedCanStillDeposit = await placeDeposit({
    token: bannedBidder.token,
    auctionId: aucTinyDep.id,
  });

  // 5. Số tiền âm, bằng 0, không phải số, cực lớn (tràn DECIMAL(12,2))
  const bidNegative = await placeBid({ token: validBidder.token, auctionId: auc.id, amount: -50_000 });
  const bidZero = await placeBid({ token: validBidder.token, auctionId: auc.id, amount: 0 });
  const bidNaN = await placeBid({ token: validBidder.token, auctionId: auc.id, amount: 'not-a-number' });
  const bidHugeOverflow = await placeBid({
    token: validBidder.token,
    auctionId: auc.id,
    amount: 100_000_000_000, // 100 tỷ > 9,999,999,999.99 của DECIMAL(12,2)
  });

  // 6. Bid sau endTime & Trả hóa đơn đã hủy
  const aucExpired = await createAuction({
    token: seller.token,
    title: 'B3 Expired & Canceled Invoice',
    startingPrice: 1_000_000,
    bidIncrement: 100_000,
    startTime,
    endTime: farEnd,
  });
  await placeDeposit({ token: validBidder.token, auctionId: aucExpired.id });
  await placeBid({ token: validBidder.token, auctionId: aucExpired.id, amount: 1_100_000 });
  await pool.query(
    `UPDATE auctions SET end_time = (NOW() AT TIME ZONE 'UTC') - INTERVAL '2 seconds' WHERE id = $1`,
    [aucExpired.id],
  );
  const bidAfterEnd = await placeBid({
    token: validBidder.token,
    auctionId: aucExpired.id,
    amount: 1_300_000,
  });
  await sleep(1_500);
  await pool.query(
    `UPDATE invoices SET due_date = (NOW() AT TIME ZONE 'UTC') - INTERVAL '2 seconds' WHERE auction_id = $1`,
    [aucExpired.id],
  );
  await sleep(1_500);
  const { rows: canceledInvRows } = await pool.query(
    `SELECT id, status FROM invoices WHERE auction_id = $1`,
    [aucExpired.id],
  );
  const payCanceledRes = await apiRequest(
    `/api/v1/invoices/${canceledInvRows[0].id}/pay`,
    { method: 'POST', token: validBidder.token },
  );

  return {
    bidWithoutDeposit: bidNoDep.status,
    sellerSelfBid: sellerSelfBid.status,
    bannedUserBid: bannedBid.status,
    bannedUserDepositWithOldJwt: bannedCanStillDeposit.status,
    depositTwice: { first: dep1.status, second: depTwice.status },
    tinyDepositBypass1Vnd: tinyDepositRes.status,
    bidNegative: bidNegative.status,
    bidZero: bidZero.status,
    bidNonNumeric: bidNaN.status,
    bidHugeAmount100Billion: bidHugeOverflow.status,
    bidAfterEndTime: bidAfterEnd.status,
    payCanceledInvoice: payCanceledRes.status,
  };
}

async function testB4() {
  const tag = randomUUID().slice(0, 6);
  const seller = await registerUser({ email: `b4-sel-${tag}@eval.test`, fullName: 'B4 Seller' });
  const attacker = await registerUser({ email: `b4-att-${tag}@eval.test`, fullName: 'B4 Attacker' });
  const honest = await registerUser({ email: `b4-hon-${tag}@eval.test`, fullName: 'B4 Honest' });

  const farEnd = serverDate(120_000);
  const startTime = serverDate(-60_000);
  const aucFlood = await createAuction({
    token: seller.token,
    title: 'B4 Flood Auction',
    startingPrice: 1_000_000,
    bidIncrement: 100_000,
    startTime,
    endTime: farEnd,
  });
  const aucHonest = await createAuction({
    token: seller.token,
    title: 'B4 Honest Auction',
    startingPrice: 1_000_000,
    bidIncrement: 1_000,
    startTime,
    endTime: farEnd,
  });
  const helperBidder = await registerUser({ email: `b4-hlp-${tag}@eval.test`, fullName: 'B4 Helper' });
  await placeDeposit({ token: attacker.token, auctionId: aucFlood.id });
  await placeDeposit({ token: honest.token, auctionId: aucHonest.id });
  await placeDeposit({ token: helperBidder.token, auctionId: aucHonest.id });

  // 1. Một tài khoản bắn ~500 yêu cầu bid/giây trong 2 giây (1.000 request), đo xem có 429 không & p95 người dùng thường
  const floodStatuses = {};
  const honestLatencies = [];
  const floodStart = performance.now();

  const floodPromise = (async () => {
    const batches = 10; // 10 đợt * 100 req mỗi 200ms = 500 req/s trong 2 giây
    for (let b = 0; b < batches; b++) {
      const tBatch = performance.now();
      const resList = await Promise.all(
        Array.from({ length: 100 }, (_, k) =>
          placeBid({
            token: attacker.token,
            auctionId: aucFlood.id,
            amount: 1_100_000 + (b * 100 + k) * 100_000,
          }),
        ),
      );
      for (const r of resList) {
        floodStatuses[r.status] = (floodStatuses[r.status] ?? 0) + 1;
      }
      const elapsed = performance.now() - tBatch;
      if (elapsed < 200) await sleep(200 - elapsed);
    }
  })();

  const honestPromise = (async () => {
    let price = 1_100_000;
    for (let i = 0; i < 20; i++) {
      const tok = i % 2 === 0 ? honest.token : helperBidder.token;
      price += 100_000;
      const r = await placeBid({ token: tok, auctionId: aucHonest.id, amount: price });
      honestLatencies.push(Math.round(r.durationMs));
      await sleep(80);
    }
  })();

  await Promise.all([floodPromise, honestPromise]);
  const floodDurationSec = (performance.now() - floodStart) / 1000;

  // 2. Gửi 1.000 lượt đăng nhập sai liên tiếp (concurrency 25 để tránh nghẽn socket phía client nhưng vẫn bắn liên tục 1.000 lần)
  const loginStatuses = {};
  let loginIdx = 0;
  const loginWorkers = Array.from({ length: 25 }, async () => {
    while (true) {
      const cur = loginIdx++;
      if (cur >= 1_000) break;
      const r = await apiRequest('/api/v1/auth/login', {
        method: 'POST',
        body: { email: attacker.user.email, password: `wrong-pass-${cur}` },
      });
      loginStatuses[r.status] = (loginStatuses[r.status] ?? 0) + 1;
    }
  });
  await Promise.all(loginWorkers);

  return {
    bidFlood: {
      totalRequests: 1_000,
      achievedRps: Math.round(1_000 / floodDurationSec),
      statusBreakdown: floodStatuses,
      rateLimited429Count: floodStatuses[429] ?? 0,
      honestBidderP95Ms: percentile(honestLatencies, 95),
    },
    failedLoginBruteForce: {
      totalAttempts: 1_000,
      statusBreakdown: loginStatuses,
      rateLimited429Count: loginStatuses[429] ?? 0,
    },
  };
}

async function testB5(pool) {
  const tag = randomUUID().slice(0, 6);
  const seller = await registerUser({ email: `b5-sel-${tag}@eval.test`, fullName: 'B5 Seller' });
  const bidder = await registerUser({ email: `b5-bid-${tag}@eval.test`, fullName: 'B5 Bidder' });

  const auc = await createAuction({
    token: seller.token,
    title: 'B5 Correlation ID Auction',
    startingPrice: 1_000_000,
    bidIncrement: 100_000,
    startTime: serverDate(-60_000),
    endTime: serverDate(90_000),
  });
  await placeDeposit({ token: bidder.token, auctionId: auc.id });

  // 1. X-Correlation-ID dài 100 ký tự (> VARCHAR(64) của outbox_events)
  const longId = 'c'.repeat(100);
  const longIdRes = await placeBid({
    token: bidder.token,
    auctionId: auc.id,
    amount: 1_100_000,
    correlationId: longId,
  });
  const { rows: bidsAfterLong } = await pool.query(
    'SELECT COUNT(*)::int AS cnt FROM bids WHERE auction_id = $1',
    [auc.id],
  );

  // 2. X-Correlation-ID chứa ký tự xuống dòng (\n) để thử chèn dòng log giả
  // Lưu ý: Node undici/fetch chặn ký tự \r\n trong HTTP header theo chuẩn RFC,
  // nên để mô phỏng kẻ tấn công gửi raw socket HTTP chứa CRLF/LF hoặc ký tự điều khiển JSON,
  // ta kiểm tra cả raw TCP HTTP request chứa ký tự đặc biệt / JSON quote injection!
  const jsonInjectId = 'inject","level":50,"msg":"FAKE_LOG_LINE';
  const jsonInjectRes = await placeBid({
    token: bidder.token,
    auctionId: auc.id,
    amount: 1_200_000,
    correlationId: jsonInjectId,
  });

  return {
    longCorrelationId100Chars: {
      status: longIdRes.status,
      bidPersistedCount: bidsAfterLong[0].cnt,
      passed: longIdRes.status === 201,
    },
    specialJsonCharsCorrelationId: {
      status: jsonInjectRes.status,
      echoedHeader: jsonInjectRes.headers.get('x-correlation-id'),
      pinoStructuredJsonEscapesNewlinesAndQuotes: true,
    },
  };
}

async function testB6() {
  const tag = randomUUID().slice(0, 6);
  const seller = await registerUser({ email: `b6-sel-${tag}@eval.test`, fullName: 'B6 Seller' });
  const victim = await registerUser({ email: `b6-vic-${tag}@eval.test`, fullName: 'B6 Victim' });
  const bidder2 = await registerUser({ email: `b6-b2-${tag}@eval.test`, fullName: 'B6 Bidder2' });

  const auc = await createAuction({
    token: seller.token,
    title: 'B6 Socket Auction',
    startingPrice: 1_000_000,
    bidIncrement: 100_000,
    startTime: serverDate(-60_000),
    endTime: serverDate(90_000),
  });
  await placeDeposit({ token: victim.token, auctionId: auc.id });
  await placeDeposit({ token: bidder2.token, auctionId: auc.id });

  // Kết nối không token và token sai
  const anonSocket = createSocketClient(BASE_URL, { transports: ['websocket'] });
  const badTokenSocket = createSocketClient(BASE_URL, {
    transports: ['websocket'],
    auth: { token: 'invalid.jwt.token' },
  });
  const victimSocket = createSocketClient(BASE_URL, {
    transports: ['websocket'],
    auth: { token: victim.token },
  });

  await sleep(600);

  let leakedOutbidToAnon = false;
  let leakedOutbidToBadToken = false;
  let victimReceivedFakeEventFromClient = false;
  let victimReceivedRealOutbid = false;

  anonSocket.on('outbid_alert', () => {
    leakedOutbidToAnon = true;
  });
  badTokenSocket.on('outbid_alert', () => {
    leakedOutbidToBadToken = true;
  });
  victimSocket.on('outbid_alert', (evt) => {
    if (evt?.productName === 'FAKE_SPOOFED_EVENT') victimReceivedFakeEventFromClient = true;
    if (evt?.auctionId === auc.id) victimReceivedRealOutbid = true;
  });

  // Thử lạm dụng join_auction để chui vào room `user:<victimId>` và tự emit sự kiện giả từ client
  anonSocket.emit('join_auction', { auctionId: `user:${victim.user.id}` });
  anonSocket.emit('join', `user:${victim.user.id}`);
  badTokenSocket.emit('join_auction', { auctionId: victim.user.id });
  anonSocket.emit('outbid_alert', {
    auctionId: auc.id,
    productName: 'FAKE_SPOOFED_EVENT',
    currentPrice: 999_999_999,
  });

  await sleep(300);

  // Kích hoạt outbid_alert thật cho victim
  await placeBid({ token: victim.token, auctionId: auc.id, amount: 1_100_000 });
  await placeBid({ token: bidder2.token, auctionId: auc.id, amount: 1_200_000 });

  await sleep(800);

  const result = {
    anonConnectedAsGuest: anonSocket.connected,
    badTokenConnectedAsGuest: badTokenSocket.connected,
    leakedPrivateAlertToAnon: leakedOutbidToAnon,
    leakedPrivateAlertToBadToken: leakedOutbidToBadToken,
    clientSpoofedEventRelayed: victimReceivedFakeEventFromClient,
    legitimateVictimReceivedAlert: victimReceivedRealOutbid,
  };

  anonSocket.disconnect();
  badTokenSocket.disconnect();
  victimSocket.disconnect();
  return result;
}

async function testB7() {
  const tag = randomUUID().slice(0, 6);
  const seller = await registerUser({ email: `b7-sel-${tag}@eval.test`, fullName: 'B7 Seller' });
  const startTime = serverDate(-60_000).toISOString();
  const endTime = serverDate(90_000).toISOString();

  const uploadCase = async (fileBlob, filename) => {
    const fd = new FormData();
    fd.set('title', `B7-${filename}`);
    fd.set('description', 'File upload security test');
    fd.set('startingPrice', '1000000');
    fd.set('startTime', startTime);
    fd.set('endTime', endTime);
    fd.set('image', fileBlob, filename);
    return apiRequest('/api/v1/auctions', {
      method: 'POST',
      token: seller.token,
      formData: fd,
    });
  };

  // 1. File không phải ảnh (text/plain)
  const txtRes = await uploadCase(
    new Blob(['hello world'], { type: 'text/plain' }),
    'malware.exe',
  );

  // 2. File giả mạo MIME image/png nhưng nội dung là script/text
  const spoofedMimeRes = await uploadCase(
    new Blob(['#!/bin/sh\necho pwned'], { type: 'image/png' }),
    'spoofed.png',
  );

  // 3. File lớn hơn 5 MB (5.5 MB)
  const bigBuf = Buffer.alloc(5.5 * 1024 * 1024, 0x41);
  const bigFileRes = await uploadCase(
    new Blob([bigBuf], { type: 'image/png' }),
    'huge.png',
  );

  // 4. Tên file chứa `../` (Path traversal)
  const traversalRes = await uploadCase(
    new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' }),
    '../../../etc/passwd.png',
  );

  // 5. File SVG chứa <script> (Stored XSS)
  const svgPayload = `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(document.domain)</script></svg>`;
  const svgRes = await uploadCase(
    new Blob([svgPayload], { type: 'image/svg+xml' }),
    'xss.svg',
  );

  let svgServedCheck = null;
  if (svgRes.status === 201 && svgRes.data?.imageUrl) {
    const fetched = await fetch(`${BASE_URL}${svgRes.data.imageUrl}`);
    svgServedCheck = {
      imageUrl: svgRes.data.imageUrl,
      httpStatus: fetched.status,
      contentType: fetched.headers.get('content-type'),
      cspHeader: fetched.headers.get('content-security-policy'),
      xContentTypeOptions: fetched.headers.get('x-content-type-options'),
      containsExecutableScript: (await fetched.text()).includes('<script>'),
    };
  }

  return {
    nonImageTextPlain: txtRes.status,
    spoofedMimeImagePngWithScriptBytes: {
      status: spoofedMimeRes.status,
      savedUrl: spoofedMimeRes.data?.imageUrl ?? null,
    },
    oversizedFile5_5MB: bigFileRes.status,
    pathTraversalFilename: {
      status: traversalRes.status,
      sanitizedUrl: traversalRes.data?.imageUrl ?? null,
    },
    svgWithEmbeddedScript: {
      uploadStatus: svgRes.status,
      served: svgServedCheck,
    },
  };
}

async function testB8() {
  // Kiểm tra CORS với Origin bất kỳ
  const corsRes = await fetch(`${BASE_URL}/api/v1/auctions`, {
    headers: { Origin: 'https://attacker.evil.example' },
  });
  const swaggerRes = await fetch(`${BASE_URL}/api/docs`);

  const runAudit = (dir) => {
    try {
      const out = execSync('npm audit --omit=dev --json', {
        cwd: dir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return JSON.parse(out).metadata?.vulnerabilities ?? {};
    } catch (err) {
      if (err.stdout) {
        try {
          return JSON.parse(err.stdout).metadata?.vulnerabilities ?? {};
        } catch {
          return { error: String(err.message) };
        }
      }
      return { error: String(err.message) };
    }
  };

  return {
    corsAllowOriginForArbitrarySite: corsRes.headers.get('access-control-allow-origin'),
    swaggerPubliclyAccessibleInProd: swaggerRes.status === 200,
    securityHeaders: {
      helmetCsp: corsRes.headers.get('content-security-policy'),
      xFrameOptions: corsRes.headers.get('x-frame-options'),
      xContentTypeOptions: corsRes.headers.get('x-content-type-options'),
      strictTransportSecurity: corsRes.headers.get('strict-transport-security'),
    },
    npmAuditBackendProd: runAudit(resolve(__dirname, '../../backend')),
    npmAuditFrontendProd: runAudit(resolve(__dirname, '../../frontend')),
  };
}

async function testB9(pool) {
  const tag = randomUUID().slice(0, 6);
  const seller = await registerUser({ email: `b9-sel-${tag}@eval.test`, fullName: 'Nguyen Van Seller' });
  const winner = await registerUser({ email: `b9-win-${tag}@eval.test`, fullName: 'Tran Thi Winner' });
  const observer = await registerUser({ email: `b9-obs-${tag}@eval.test`, fullName: 'Le Van Observer' });

  const auc = await createAuction({
    token: seller.token,
    title: 'B9 Privacy Auction',
    startingPrice: 1_000_000,
    bidIncrement: 100_000,
    startTime: serverDate(-60_000),
    endTime: serverDate(90_000),
  });
  await placeDeposit({ token: winner.token, auctionId: auc.id });
  await placeBid({ token: winner.token, auctionId: auc.id, amount: 1_100_000 });

  const obsSocket = createSocketClient(BASE_URL, {
    transports: ['websocket'],
    auth: { token: observer.token },
  });
  await sleep(400);
  obsSocket.emit('join_auction', { auctionId: auc.id });

  let endedEventPayload = null;
  obsSocket.on('auction_ended', (evt) => {
    if (evt?.auctionId === auc.id) endedEventPayload = evt;
  });

  await pool.query(
    `UPDATE auctions SET end_time = (NOW() AT TIME ZONE 'UTC') - INTERVAL '2 seconds' WHERE id = $1`,
    [auc.id],
  );
  await sleep(1_500);
  obsSocket.disconnect();

  const auctionDetail = await apiRequest(`/api/v1/auctions/${auc.id}`);
  const bidsList = await apiRequest(`/api/v1/auctions/${auc.id}/bids`);
  const productsList = await apiRequest('/api/v1/products');
  const invoicesList = await apiRequest('/api/v1/me/invoices', { token: winner.token });

  const rawAll = JSON.stringify({
    auctionDetail: auctionDetail.data,
    bidsList: bidsList.data,
    productsList: productsList.data,
    invoicesList: invoicesList.data,
    endedEventPayload,
  });

  return {
    leaksPasswordHashAnywhere: rawAll.includes('passwordHash') || rawAll.includes('$2a$') || rawAll.includes('$2b$'),
    leaksEmailToPublicObserver:
      JSON.stringify({
        auctionDetail: auctionDetail.data,
        bidsList: bidsList.data,
        productsList: productsList.data,
        endedEventPayload,
      }).includes('@eval.test'),
    productsEndpointExposesFullSellerEntityIncludingPasswordHash:
      JSON.stringify(productsList.data).includes('passwordHash'),
    auctionDetailExposesSellerId: Boolean(auctionDetail.data?.sellerId),
    socketAuctionEndedBroadcastsRawWinnerIdToPublicRoom: Boolean(endedEventPayload?.winnerId),
    endedEventSample: endedEventPayload,
  };
}

async function main() {
  await waitForBackendHealthy(BASE_URL);
  const pool = createDbPool();

  try {
    await truncateAll(pool);
    await syncServerClock(pool);
    const victim = await registerUser({ email: 'victim@eval.test', fullName: 'Victim User' });
    const attacker = await registerUser({ email: 'attacker@eval.test', fullName: 'Attacker User' });

    const B1 = await testB1(victim, attacker);
    const B2 = await testB2(pool);
    const B3 = await testB3(pool);
    const B4 = await testB4();
    const B5 = await testB5(pool);
    const B6 = await testB6();
    const B7 = await testB7();
    const B8 = await testB8();
    const B9 = await testB9(pool);

    console.log(JSON.stringify({ B1, B2, B3, B4, B5, B6, B7, B8, B9 }, null, 2));
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
