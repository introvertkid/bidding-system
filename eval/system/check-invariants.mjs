import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const requireBackend = createRequire(resolve(__dirname, '../../backend/package.json'));
const { Pool } = requireBackend('pg');
const Redis = requireBackend('ioredis');

function parseArgs(argv) {
  const args = {};
  for (const token of argv) {
    if (!token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    if (eq === -1) {
      args[token.slice(2)] = 'true';
    } else {
      args[token.slice(2, eq)] = token.slice(eq + 1);
    }
  }
  return args;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const waitMs = Number(args['wait-ms'] ?? 5000);
  const dbPort = Number(args['db-port'] ?? process.env.EVAL_DB_PORT ?? 15437);
  const redisPort = Number(args['redis-port'] ?? process.env.EVAL_REDIS_PORT ?? 16381);
  const bidAccepted =
    args['bid-accepted'] !== undefined ? Number(args['bid-accepted']) : null;
  const baselineBids =
    args['baseline-bids'] !== undefined ? Number(args['baseline-bids']) : 0;

  let auctionId = args['auction-id'] ?? null;
  if (!auctionId) {
    const seedPath = resolve(__dirname, '../common/seed-data.json');
    const seed = JSON.parse(readFileSync(seedPath, 'utf8'));
    auctionId = seed.auctionId;
  }

  if (waitMs > 0) {
    await sleep(waitMs);
  }

  const sql = readFileSync(resolve(__dirname, '../sql/invariants.sql'), 'utf8');
  const pool = new Pool({
    host: process.env.EVAL_DB_HOST ?? '127.0.0.1',
    port: dbPort,
    user: process.env.EVAL_DB_USER ?? 'admin',
    password: process.env.EVAL_DB_PASSWORD ?? 'password123',
    database: process.env.EVAL_DB_NAME ?? 'bidding_db',
  });
  const redis = new Redis({
    host: process.env.EVAL_REDIS_HOST ?? '127.0.0.1',
    port: redisPort,
    lazyConnect: true,
    maxRetriesPerRequest: 2,
  });

  try {
    await redis.connect();
    const { rows } = await pool.query(sql);
    const map = Object.fromEntries(rows.map((r) => [r.invariant_id, Number(r.violations)]));

    const auctionRes = await pool.query(
      'SELECT version, current_price FROM auctions WHERE id = $1',
      [auctionId],
    );
    const dbAuction = auctionRes.rows[0] ?? null;

    const cacheKey = `cache:auction:${auctionId}`;
    const cached = await redis.hgetall(cacheKey);
    const cachePresent = Boolean(cached && Object.keys(cached).length > 0);
    const cachedVersion = cachePresent && cached.version !== undefined ? Number(cached.version) : null;
    const dbVersion = dbAuction ? Number(dbAuction.version) : null;

    const i5CacheMismatch =
      cachePresent && dbVersion !== null && cachedVersion !== dbVersion ? 1 : 0;

    const bidCount = map.bid_count ?? 0;
    const newBidsDuringRun = bidCount - baselineBids;
    const i3Mismatch =
      bidAccepted !== null && Number.isFinite(bidAccepted)
        ? Math.abs(newBidsDuringRun - bidAccepted)
        : null;

    const invariants = {
      I1_more_than_one_valid_bid: map.I1_more_than_one_valid_bid ?? 0,
      I2_price_or_leader_mismatch: map.I2_price_or_leader_mismatch ?? 0,
      I3_bid_count_mismatch: i3Mismatch,
      I4_bid_outbox_mismatch: map.I4_bid_outbox_mismatch ?? 0,
      I5_outbox_pending: map.I5_outbox_pending ?? 0,
      I5_cache_version_mismatch: i5CacheMismatch,
    };

    const totalViolations =
      invariants.I1_more_than_one_valid_bid +
      invariants.I2_price_or_leader_mismatch +
      (invariants.I3_bid_count_mismatch ?? 0) +
      invariants.I4_bid_outbox_mismatch +
      invariants.I5_outbox_pending +
      invariants.I5_cache_version_mismatch;

    const output = {
      checkedAt: new Date().toISOString(),
      auctionId,
      bidCount,
      baselineBids,
      newBidsDuringRun,
      bidAcceptedExpected: bidAccepted,
      dbAuction: dbAuction
        ? {
            version: dbVersion,
            currentPrice: Number(dbAuction.current_price),
          }
        : null,
      cache: {
        key: cacheKey,
        present: cachePresent,
        version: cachedVersion,
      },
      invariants,
      totalViolations,
      passed: totalViolations === 0,
    };

    if (args.out) {
      writeFileSync(resolve(args.out), JSON.stringify(output, null, 2), 'utf8');
    }

    console.log(JSON.stringify(output, null, 2));
    if (totalViolations > 0) {
      process.exitCode = 1;
    }
  } finally {
    await redis.quit().catch(() => {});
    await pool.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error('CHECK INVARIANTS FAILED:', err);
  process.exitCode = 1;
});
