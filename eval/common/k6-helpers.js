
import http from 'k6/http';
import { check } from 'k6';
import { Trend, Rate, Counter } from 'k6/metrics';
import { randomBytes } from 'k6/crypto';

export const BASE_URL =
  __ENV.EVAL_BASE_URL || 'http://127.0.0.1:13300';

export const readLatency = new Trend('read_latency', true);
export const bidLatency = new Trend('bid_latency', true);

export const readErrors = new Rate('read_errors');
export const bidErrors = new Rate('bid_errors');

export const bidSuccess = new Counter('bid_success');
export const bidConflict = new Counter('bid_conflict');
export const bidRejected = new Counter('bid_rejected');

export function uuid() {
  const bytes = new Uint8Array(randomBytes(16));

  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  const hex = Array.from(bytes, (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');

  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

function headers(token, extra = {}) {
  return {
    'Content-Type': 'application/json',
    ...(token
      ? { Authorization: `Bearer ${token}` }
      : {}),
    ...extra,
  };
}

// Login and retrieve JWT token
export function login(email, password) {
  const res = http.post(
    `${BASE_URL}/api/v1/auth/login`,
    JSON.stringify({ email, password }),
    {
      headers: headers(),
      tags: { endpoint: 'login' },
    },
  );

  const ok = check(res, {
    'login returns 200': (r) => r.status === 200,
  });

  if (!ok) {
    throw new Error(`Login failed: HTTP ${res.status}`);
  }

  const token = res.json('accessToken');

  if (!token) {
    throw new Error('Login response has no accessToken');
  }

  return token;
}

function read(path, endpoint, token) {
  const res = http.get(`${BASE_URL}/api/v1${path}`, {
    headers: headers(token),
    tags: { endpoint },
    timeout: '15s',
  });

  readLatency.add(res.timings.duration, { endpoint });
  readErrors.add(res.status !== 200, { endpoint });

  check(res, {
    [`${endpoint} returns 200`]: (r) => r.status === 200,
  });

  return res;
}

// Auction list - G4e
export function getAuctions(token) {
  return read('/auctions', 'auction_list', token);
}

// Auction detail - S1 to S6
export function getAuction(auctionId, token) {
  return read(
    `/auctions/${auctionId}`,
    'auction_detail',
    token,
  );
}

// Bid history - G4e and initial page load
export function getBidHistory(auctionId, token) {
  return read(
    `/auctions/${auctionId}/bids`,
    'bid_history',
    token,
  );
}

// Submit a bid with an idempotency key
export function placeBid(
  auctionId,
  token,
  amount,
  idempotencyKey = uuid(),
) {
  const res = http.post(
    `${BASE_URL}/api/v1/auctions/${auctionId}/bids`,
    JSON.stringify({ amount }),
    {
      headers: headers(token, {
        'Idempotency-Key': idempotencyKey,
        'X-Correlation-ID': uuid(),
      }),
      tags: { endpoint: 'place_bid' },
      timeout: '15s',
      responseCallback: http.expectedStatuses(
        200, 201, 400, 409,
      ),
    },
  );

  bidLatency.add(res.timings.duration);

  const success = [200, 201].includes(res.status);
  const conflict = res.status === 409;
  const rejected = res.status === 400;

  bidSuccess.add(success ? 1 : 0);
  bidConflict.add(conflict ? 1 : 0);
  bidRejected.add(rejected ? 1 : 0);

  bidErrors.add(
    !success && !conflict && !rejected,
  );

  return {
    response: res,
    idempotencyKey,
    success,
    conflict,
    rejected,
  };
}
