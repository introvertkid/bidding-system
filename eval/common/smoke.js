
import { check, fail, sleep } from 'k6';

import {
  login,
  getAuctions,
  getAuction,
  getBidHistory,
  placeBid,
  uuid,
} from './k6-helpers.js';

const seed = JSON.parse(open('./seed-data.json'));

export const options = {
  vus: 1,
  iterations: 1,

  thresholds: {
    checks: ['rate==1'],
    read_errors: ['rate==0'],
    bid_errors: ['rate==0'],
  },

  summaryTrendStats: [
    'avg',
    'min',
    'med',
    'max',
    'p(95)',
    'p(99)',
  ],
};

export default function () {
  // 1. Select bidder
  const bidderIndex = Number(__ENV.BIDDER_INDEX || 0);
  const bidder = seed.bidders[bidderIndex];

  if (!bidder) {
    fail(`Invalid BIDDER_INDEX: ${bidderIndex}`);
  }

  console.log(`Using bidder index: ${bidderIndex}`);

  // 2. Login
  const token = login(
    bidder.email,
    bidder.password,
  );

  // 3. Read auction list
  getAuctions();

  // 4. Read auction details
  const detail = getAuction(seed.auctionId);

  if (detail.status !== 200) {
    fail(`Cannot read auction: ${detail.status}`);
  }

  const auction = detail.json();

  if (auction.status !== 'LIVE') {
    fail(`Auction is not LIVE: ${auction.status}`);
  }

  // 5. Read bid history
  getBidHistory(seed.auctionId);

  // 6. Prepare bid
  const amount = Number(auction.minNextBid);
  const initialCount = Number(auction.bidCount);
  const key = uuid();

  if (!Number.isFinite(amount) || amount <= 0) {
    fail(`Invalid bid amount: ${amount}`);
  }

  if (!Number.isInteger(initialCount) || initialCount < 0) {
    fail(`Invalid initial bid count: ${auction.bidCount}`);
  }

  console.log(`Auction ID: ${seed.auctionId}`);
  console.log(`Initial bid count: ${initialCount}`);
  console.log(`Bid amount: ${amount}`);
  console.log(`Idempotency-Key: ${key}`);

  // 7. Submit first bid
  const first = placeBid(
    seed.auctionId,
    token,
    amount,
    key,
  );

  check(first.response, {
    'first bid returns 201': (r) => r.status === 201,
  });

  if (!first.success) {
    fail(
      `First bid failed: ${first.response.status} - ` +
      first.response.body,
    );
  }

  // 8. Retry with the same idempotency key
  const retry = placeBid(
    seed.auctionId,
    token,
    amount,
    key,
  );

  console.log(`First bid status: ${first.response.status}`);
  console.log(`Retry bid status: ${retry.response.status}`);

  check(retry.response, {
    'retry returns success': (r) =>
      [200, 201].includes(r.status),

    'retry returns same bid ID': (r) => {
      const firstId = first.response.json('data.bidId');
      const retryId = r.json('data.bidId');

      return Boolean(firstId) && firstId === retryId;
    },
  });

  if (!retry.success) {
    fail(
      `Retry failed: ${retry.response.status} - ` +
      retry.response.body,
    );
  }

  // 9. Wait for eventual consistency
  const expectedCount = initialCount + 1;
  const startedAt = Date.now();

  let updated = getAuction(seed.auctionId);

  while (
    (
      Number(updated.json('bidCount')) !== expectedCount ||
      Number(updated.json('currentBid')) !== amount
    ) &&
    Date.now() - startedAt < 5000
  ) {
    sleep(0.1);
    updated = getAuction(seed.auctionId);
  }

  console.log(
    `State convergence check: ${Date.now() - startedAt} ms`,
  );

  console.log(`Expected bid count: ${expectedCount}`);
  console.log(`Actual bid count: ${updated.json('bidCount')}`);
  console.log(`Expected price: ${amount}`);
  console.log(`Actual price: ${updated.json('currentBid')}`);

  // 10. Verify final state
  check(updated, {
    'auction price is correct': (r) =>
      Number(r.json('currentBid')) === amount,

    'only one new bid created': (r) =>
      Number(r.json('bidCount')) === expectedCount,
  });

  // 11. Verify bid history endpoint
  getBidHistory(seed.auctionId);
}
