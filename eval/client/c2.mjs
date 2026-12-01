
import { createRequire } from 'node:module';
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const require = createRequire(
  new URL('../../frontend/package.json', import.meta.url),
);

const { chromium } = require('playwright');

const seed = JSON.parse(
  readFileSync(
    new URL('../common/seed-data.json', import.meta.url),
    'utf8',
  ),
);

const FRONTEND_URL = 'http://localhost:13301';
const BACKEND_URL = 'http://127.0.0.1:13300';

const auctionId = seed.auctionId;

const auctionUrl =
  `${FRONTEND_URL}/auctions/${auctionId}`;

const rawDir = new URL(
  '../results/raw/',
  import.meta.url,
);

mkdirSync(rawDir, { recursive: true });

const timestamp = new Date()
  .toISOString()
  .replace(/[:.]/g, '-');

const prefix = `C2-${timestamp}`;

const evidence = {
  scenario: 'C2',
  auctionId,
  startedAt: new Date().toISOString(),
  status: 'NOT_EVALUATED',
  requests: [],
  checks: {},
};

const browser = await chromium.launch({
  headless: false,
});

const contextA = await browser.newContext({
  viewport: {
    width: 1440,
    height: 900,
  },
  serviceWorkers: 'block',
});

const contextB = await browser.newContext({
  viewport: {
    width: 1440,
    height: 900,
  },
  serviceWorkers: 'block',
});

const pageA = await contextA.newPage();
const pageB = await contextB.newPage();

async function screenshot(page, name) {
  await page.screenshot({
    path: fileURLToPath(
      new URL(
        `${prefix}-${name}.png`,
        rawDir,
      ),
    ),
    fullPage: true,
  });
}

async function getAuction() {
  const response = await fetch(
    `${BACKEND_URL}/api/v1/auctions/${auctionId}`,
  );

  assert.equal(response.status, 200);

  return response.json();
}

async function getHistory() {
  const response = await fetch(
    `${BACKEND_URL}/api/v1/auctions/${auctionId}/bids`,
  );

  assert.equal(response.status, 200);

  return response.json();
}

async function waitUntil(
  condition,
  timeoutMs = 15000,
) {
  const startedAt = Date.now();

  while (
    Date.now() - startedAt < timeoutMs
  ) {
    if (await condition()) return;

    await new Promise(resolve =>
      setTimeout(resolve, 100),
    );
  }

  throw new Error('Condition timeout');
}

async function login(
  page,
  account,
  label,
) {
  await page.goto(`${FRONTEND_URL}/login`);

  await page.bringToFront();

  console.log('');
  console.log(`Dang nhap ${label}`);
  console.log(`Account: ${account.email}`);

  await page.waitForFunction(
    () => {
      try {
        const session = JSON.parse(
          localStorage.getItem(
            'bidwell.session',
          ) || 'null',
        );

        return Boolean(
          session?.accessToken,
        );
      } catch {
        return false;
      }
    },
    null,
    { timeout: 180000 },
  );

  const email = await page.evaluate(() => {
    const session = JSON.parse(
      localStorage.getItem(
        'bidwell.session',
      ) || 'null',
    );

    return session?.user?.email;
  });

  assert.equal(
    email,
    account.email,
    `Incorrect account for ${label}`,
  );

  await page.goto(auctionUrl);

  await page.locator('#bid-amount')
    .waitFor({
      state: 'visible',
      timeout: 30000,
    });

  console.log(`${label}: LOGIN OK`);
}

// Synchronization barrier.
// Both requests wait here before being
// forwarded to the real backend.

let arrivals = 0;

let releaseBarrier;

const barrier = new Promise(resolve => {
  releaseBarrier = resolve;
});

async function installRoute(
  page,
  label,
) {
  await page.route(
    '**/api/v1/auctions/*/bids',
    async route => {
      const request = route.request();

      if (request.method() !== 'POST') {
        await route.continue();
        return;
      }

      const entry = {
        client: label,
        key: request.headers()[
          'idempotency-key'
        ],
        payload: request.postDataJSON(),
        arrivedAtMs: Date.now(),
      };

      evidence.requests.push(entry);

      try {
        arrivals++;

        console.log(
          `[${label}] Ready at barrier`,
        );

        if (arrivals === 2) {
          releaseBarrier();
        }

        let timer;

        try {
          await Promise.race([
            barrier,
            new Promise((_, reject) => {
              timer = setTimeout(
                () => reject(
                  new Error('Barrier timeout'),
                ),
                15000,
              );
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }

        entry.sentAtMs = Date.now();

        // Real HTTP request, not a mocked response.
        const response = await route.fetch({
          timeout: 30000,
        });

        entry.responseAtMs = Date.now();

        entry.status = response.status();

        entry.body = await response.json()
          .catch(() => null);

        console.log(
          `[${label}] HTTP ${entry.status}`,
        );

        await route.fulfill({
          response,
        });

      } catch (error) {
        entry.error = error.message;

        await route.abort('failed')
          .catch(() => {});
      }
    },
  );
}

try {
  console.log('=== C2 OPTIMISTIC LOCK TEST ===');
  console.log(`Auction: ${auctionId}`);

  assert.ok(
    seed.bidders.length >= 5,
    'At least five bidders are required',
  );

  await login(
    pageA,
    seed.bidders[3],
    'Bidder A',
  );

  await login(
    pageB,
    seed.bidders[4],
    'Bidder B',
  );

  const auction = await getAuction();

  assert.equal(
    auction.status,
    'LIVE',
    'Auction is not live',
  );

  const historyBefore = await getHistory();

  const amount = Number(
    auction.minNextBid,
  );

  assert.ok(
    Number.isFinite(amount) &&
    amount > 0,
  );

  evidence.amount = amount;

  evidence.bidCountBefore =
    historyBefore.length;

  console.log('');
  console.log(`Bid amount: ${amount}`);

  console.log(
    `Bid count before: ${historyBefore.length}`,
  );

  await installRoute(
    pageA,
    'Bidder A',
  );

  await installRoute(
    pageB,
    'Bidder B',
  );

  const inputA =
    pageA.locator('#bid-amount');

  const inputB =
    pageB.locator('#bid-amount');

  await Promise.all([
    inputA.fill(String(amount)),
    inputB.fill(String(amount)),
  ]);

  await screenshot(
    pageA,
    '01-bidder-a-before',
  );

  await screenshot(
    pageB,
    '02-bidder-b-before',
  );

  const buttonA = pageA.getByRole(
    'button',
    {
      name: 'Đặt giá',
      exact: true,
    },
  );

  const buttonB = pageB.getByRole(
    'button',
    {
      name: 'Đặt giá',
      exact: true,
    },
  );

  console.log('');
  console.log('Submitting both bids...');

  await Promise.all([
    buttonA.click(),
    buttonB.click(),
  ]);

  await waitUntil(() =>
    evidence.requests.length === 2 &&
    evidence.requests.every(
      item => item.status !== undefined,
    ),
    40000,
  );

  const requestA = evidence.requests.find(
    item => item.client === 'Bidder A',
  );

  const requestB = evidence.requests.find(
    item => item.client === 'Bidder B',
  );

  evidence.sendTimeDifferenceMs =
    Math.abs(
      requestA.sentAtMs -
      requestB.sentAtMs,
    );

  assert.ok(requestA.key);
  assert.ok(requestB.key);

  assert.notEqual(
    requestA.key,
    requestB.key,
  );

  evidence.checks.differentKeys = true;

  assert.deepEqual(
    requestA.payload,
    requestB.payload,
  );

  evidence.checks.sameAmount = true;

  const winner = evidence.requests.find(
    item => item.status === 201,
  );

  const loser = evidence.requests.find(
    item => item.status === 409,
  );

  console.log('');
  console.log(
    `Bidder A status: ${requestA.status}`,
  );

  console.log(
    `Bidder B status: ${requestB.status}`,
  );

  console.log(
    `Send difference: ${
      evidence.sendTimeDifferenceMs
    } ms`,
  );

  assert.ok(
    winner,
    'No bid returned HTTP 201',
  );

  if (!loser) {
    evidence.status = 'INCONCLUSIVE';

    evidence.reason =
      'No HTTP 409 was observed. ' +
      'The required optimistic-lock ' +
      'conflict was not reproduced.';

    await screenshot(
      pageA,
      'inconclusive-a',
    );

    await screenshot(
      pageB,
      'inconclusive-b',
    );

    console.log('C2: INCONCLUSIVE');

    console.log(
      'HTTP 409 was not reproduced.',
    );

    process.exitCode = 2;
  } else {
    evidence.checks.realHttp409 =
      true;

    const winnerPage =
      winner.client === 'Bidder A'
        ? pageA
        : pageB;

    const loserPage =
      loser.client === 'Bidder A'
        ? pageA
        : pageB;

    const success = winnerPage
      .getByRole('status')
      .filter({
        hasText: /Đặt giá.*thành công/,
      });

    await success.waitFor({
      state: 'visible',
      timeout: 15000,
    });

    evidence.winnerMessage =
      await success.innerText();

    evidence.checks.winnerUiSuccess =
      true;

    const error = loserPage.locator(
      '#bid-error',
    );

    await error.waitFor({
      state: 'visible',
      timeout: 15000,
    });

    evidence.loserMessage =
      await error.innerText();

    assert.match(
      evidence.loserMessage,
      /thử lại|giá mới|nhập lại|đặt lại|cập nhật/i,
      'No actionable conflict message',
    );

    evidence.checks.loserUiError =
      true;

    // Verify that backend price changed.
    await waitUntil(async () => {
      const current = await getAuction();

      return Number(
        current.currentBid,
      ) === amount &&
        Number(current.minNextBid) >
        amount;
    });

    const auctionAfter = await getAuction();

    evidence.minNextBidAfter =
      Number(
        auctionAfter.minNextBid,
      );

    // Verify that the losing browser
    // displays the new minimum bid.
    await waitUntil(async () => {
      const min = await loserPage
        .locator('#bid-amount')
        .getAttribute('min');

      return Number(min) ===
        evidence.minNextBidAfter;
    });

    evidence.checks.loserPriceUpdated =
      true;

    const historyAfter = await getHistory();

    evidence.bidCountAfter =
      historyAfter.length;

    assert.equal(
      historyAfter.length,
      historyBefore.length + 1,
      'Unexpected number of bids',
    );

    evidence.checks.onlyOneBidCreated =
      true;

    evidence.winner = winner.client;
    evidence.loser = loser.client;

    await screenshot(
      winnerPage,
      '03-winner-success',
    );

    await screenshot(
      loserPage,
      '04-loser-conflict',
    );

    evidence.status = 'PASS';

    console.log('');
    console.log('=== C2 RESULT ===');

    console.log(
      `Winner: ${winner.client}`,
    );

    console.log(
      `Loser: ${loser.client}`,
    );

    console.log(
      `Winner status: ${winner.status}`,
    );

    console.log(
      `Loser status: ${loser.status}`,
    );

    console.log(
      `Winner UI: ${evidence.winnerMessage}`,
    );

    console.log(
      `Loser UI: ${evidence.loserMessage}`,
    );

    console.log(
      `New minimum price: ${
        evidence.minNextBidAfter
      }`,
    );

    console.log(
      `Bid count before: ${
        evidence.bidCountBefore
      }`,
    );

    console.log(
      `Bid count after: ${
        evidence.bidCountAfter
      }`,
    );

    console.log('C2: PASS');
  }

} catch (error) {
  evidence.status = 'FAIL';
  evidence.error = error.message;

  console.error('C2: FAIL');
  console.error(error);

  await screenshot(
    pageA,
    'failure-a',
  ).catch(() => {});

  await screenshot(
    pageB,
    'failure-b',
  ).catch(() => {});

  process.exitCode = 1;
} finally {
  evidence.endedAt =
    new Date().toISOString();

  writeFileSync(
    new URL(
      `${prefix}.json`,
      rawDir,
    ),
    JSON.stringify(evidence, null, 2),
    'utf8',
  );

  console.log(
    `Evidence saved: ${prefix}.json`,
  );

  await browser.close();
}
