
import { randomUUID } from 'node:crypto';
import { writeFileSync, renameSync } from 'node:fs';

import {
  registerUser,
  createAuction,
  placeDeposit,
  waitForBackendHealthy,
  createDbPool,
  syncServerClock,
  serverDate,
} from '../gp5/helpers.mjs';

// Evaluation configuration
const BASE_URL =
  process.env.EVAL_BASE_URL || 'http://127.0.0.1:13300';

const BIDDER_COUNT = Number(process.env.BIDDERS || 100);
const VIEWER_COUNT = Number(process.env.VIEWERS || 1000);
const CONCURRENCY = 8;

const STARTING_PRICE = 1_000_000;
const BID_INCREMENT = 10_000;
const PASSWORD = 'Password123!';

const RUN_ID = randomUUID().slice(0, 12);

const OUTPUT = new URL('./seed-data.json', import.meta.url);
const TEMP = new URL('./seed-data.json.tmp', import.meta.url);

async function mapLimit(count, limit, task) {
  const results = new Array(count);
  let next = 0;

  await Promise.all(
    Array.from(
      { length: Math.min(count, limit) },
      async () => {
        while (next < count) {
          const index = next++;
          results[index] = await task(index);
        }
      },
    ),
  );

  return results;
}

async function createUser(role, index) {
  const email =
    `ly-${RUN_ID}-${role}-${index}@eval.local`;

  const result = await registerUser(
    {
      email,
      fullName: `Eval ${role} ${index}`,
      password: PASSWORD,
    },
    BASE_URL,
  );

  return {
    id: result.user.id,
    email,
    token: result.token,
    password: PASSWORD,
  };
}

async function main() {
  if (
    !Number.isInteger(BIDDER_COUNT) ||
    BIDDER_COUNT < 1 ||
    !Number.isInteger(VIEWER_COUNT) ||
    VIEWER_COUNT < 1
  ) {
    throw new Error('Invalid bidder or viewer count');
  }

  console.log('=== EVALUATION DATA SEED ===');
  console.log(`Backend: ${BASE_URL}`);
  console.log(`Bidders: ${BIDDER_COUNT}`);
  console.log(`Viewers: ${VIEWER_COUNT}`);

  await waitForBackendHealthy(BASE_URL);

  const pool = createDbPool({
    port: Number(process.env.EVAL_DB_PORT || 15437),
  });

  try {
    await syncServerClock(pool);

    await pool.query(
      'CREATE EXTENSION IF NOT EXISTS pg_stat_statements',
    );

    await pool.query(`
      CREATE TABLE IF NOT EXISTS eval_processed_events (
        id bigserial PRIMARY KEY,
        bid_id uuid NOT NULL,
        processed_at timestamp NOT NULL
      )
    `);

    console.log('Backend and database are ready.');

    // Step 1: Create seller
    console.log('[1/4] Creating seller...');

    const seller = await createUser('seller', 1);

    // Step 2: Create bidder accounts
    console.log('[2/4] Creating bidder accounts...');

    let created = 0;

    const bidders = await mapLimit(
      BIDDER_COUNT,
      CONCURRENCY,
      async (index) => {
        const bidder = await createUser(
          'bidder',
          index + 1,
        );

        created++;

        if (created % 10 === 0 || created === BIDDER_COUNT) {
          console.log(`Created ${created}/${BIDDER_COUNT}`);
        }

        return bidder;
      },
    );

    // Step 3: Create auction
    console.log('[3/4] Creating auction...');

    const auction = await createAuction(
      {
        token: seller.token,
        title: `System Evaluation ${RUN_ID}`,
        description: 'Auction for S1-S6 and G4e evaluation',
        startingPrice: STARTING_PRICE,
        bidIncrement: BID_INCREMENT,
        startTime: serverDate(-1000),
        endTime: serverDate(2 * 60 * 60 * 1000),
      },
      BASE_URL,
    );

    console.log(`Auction ID: ${auction.id}`);

    // Step 4: Deposit for all bidders
    console.log('[4/4] Creating bidder deposits...');

    let deposited = 0;

    await mapLimit(
      BIDDER_COUNT,
      CONCURRENCY,
      async (index) => {
        const result = await placeDeposit(
          {
            token: bidders[index].token,
            auctionId: auction.id,
          },
          BASE_URL,
        );

        if (![200, 201].includes(result.status)) {
          throw new Error(
            `Deposit failed: ${result.status} ` +
            JSON.stringify(result.data),
          );
        }

        deposited++;

        if (
          deposited % 10 === 0 ||
          deposited === BIDDER_COUNT
        ) {
          console.log(
            `Deposited ${deposited}/${BIDDER_COUNT}`,
          );
        }
      },
    );

    const seedData = {
      createdAt: new Date().toISOString(),
      baseUrl: BASE_URL,
      auctionId: auction.id,
      startingPrice: STARTING_PRICE,
      bidIncrement: BID_INCREMENT,
      viewerCount: VIEWER_COUNT,
      bidderCount: BIDDER_COUNT,
      seller,
      bidders,
    };

    writeFileSync(
      TEMP,
      JSON.stringify(seedData, null, 2),
      'utf8',
    );

    renameSync(TEMP, OUTPUT);

    console.log('\n=== SEED SUCCESS ===');
    console.log(`Auction: ${auction.id}`);
    console.log(`Seller: 1`);
    console.log(`Bidders: ${bidders.length}`);
    console.log(`Successful deposits: ${deposited}`);
    console.log(`Target viewers: ${VIEWER_COUNT}`);
    console.log('Output: eval/common/seed-data.json');
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error('SEED FAILED:', error.message);
  process.exitCode = 1;
});
