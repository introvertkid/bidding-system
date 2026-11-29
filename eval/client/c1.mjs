
import { createRequire } from 'node:module';
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';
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

const prefix = `C1-${timestamp}`;

const evidence = {
  scenario: 'C1',
  auctionId,
  startedAt: new Date().toISOString(),
  status: 'NOT_EVALUATED',
  requests: [],
  checks: {},
};

const browser = await chromium.launch({
  headless: false,
});

const context = await browser.newContext({
  viewport: {
    width: 1440,
    height: 900,
  },
  serviceWorkers: 'block',
});

const page = await context.newPage();

async function screenshot(name) {
  await page.screenshot({
    path: new URL(
      `${prefix}-${name}.png`,
      rawDir,
    ).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
    fullPage: true,
  });
}

async function getHistory() {
  const response = await fetch(
    `${BACKEND_URL}/api/v1/auctions/${auctionId}/bids`,
  );

  assert.equal(response.status, 200);

  return response.json();
}

async function getAuction() {
  const response = await fetch(
    `${BACKEND_URL}/api/v1/auctions/${auctionId}`,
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
      setTimeout(resolve, 250),
    );
  }

  throw new Error('Condition timeout');
}

try {
  console.log('=== C1 IDEMPOTENCY TEST ===');
  console.log(`Auction: ${auctionId}`);

  // Open a real browser.
  await page.goto(`${FRONTEND_URL}/login`);

  console.log('');
  console.log('Dang nhap bang bidder thu ba.');
  console.log(
    `Account: ${seed.bidders[2].email}`,
  );

  // Wait for the user to complete login.
  await page.waitForFunction(
    () => {
      try {
        const session = JSON.parse(
          localStorage.getItem(
            'bidwell.session',
          ) || 'null',
        );

        return Boolean(session?.accessToken);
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
    seed.bidders[2].email,
    'Incorrect test account',
  );

  await page.goto(auctionUrl);

  const input = page.locator('#bid-amount');

  const submitButton = page.getByRole(
    'button',
    {
      name: 'Đặt giá',
      exact: true,
    },
  );

  await input.waitFor({
    state: 'visible',
    timeout: 30000,
  });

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
    Number.isFinite(amount) && amount > 0,
  );

  evidence.amount = amount;
  evidence.bidCountBefore =
    historyBefore.length;

  console.log(
    `Bid count before: ${historyBefore.length}`,
  );

  console.log(`Bid amount: ${amount}`);

  // Intercept only POST bid requests.
  await page.route(
    '**/api/v1/auctions/*/bids',
    async route => {
      const request = route.request();

      if (
        request.method() !== 'POST'
      ) {
        await route.continue();
        return;
      }

      const index =
        evidence.requests.length + 1;

      const headers = request.headers();

      const entry = {
        index,
        method: request.method(),
        key: headers['idempotency-key'],
        payload: request.postDataJSON(),
        sentAt: new Date().toISOString(),
      };

      evidence.requests.push(entry);

      try {
        // Send the actual request to backend.
        const response = await route.fetch({
          timeout: 30000,
        });

        entry.status = response.status();

        entry.replayed =
          response.headers()[
            'idempotent-replayed'
          ] || null;

        entry.body = await response.json();

        entry.receivedAt =
          new Date().toISOString();

        if (
          index === 1 &&
          entry.status === 201
        ) {
          // Backend has processed the bid.
          // Simulate losing the response.
          entry.responseBlocked = true;

          console.log(
            '[C1] First response received by test.',
          );

          console.log(
            '[C1] Blocking response to browser.',
          );

          await route.abort('failed');
          return;
        }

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

  await input.fill(String(amount));

  await screenshot('01-before-submit');

  // =====================================
  // First submission: lose the response.
  // =====================================

  await submitButton.click();

  await waitUntil(() => {
    return (
      evidence.requests[0]
        ?.responseBlocked === true
    );
  });

  const first = evidence.requests[0];

  assert.equal(first.status, 201);

  assert.ok(first.key);

  assert.ok(first.body?.data?.bidId);

  await page.locator('#bid-error')
    .waitFor({
      state: 'visible',
      timeout: 15000,
    });

  evidence.firstUiError =
    await page.locator(
      '#bid-error',
    ).innerText();

  evidence.checks.firstResponseLost =
    true;

  evidence.checks.firstUiShowsError =
    true;

  const historyAfterFirst =
    await getHistory();

  assert.equal(
    historyAfterFirst.length,
    historyBefore.length + 1,
  );

  evidence.checks.firstBidCommitted =
    true;

  // Verify the server-side minimum price
  // has increased after the first bid.
  await waitUntil(async () => {
    const current = await getAuction();

    return Number(
      current.minNextBid,
    ) > amount;
  });

  const currentAuction =
    await getAuction();

  evidence.minNextBidAfterFirst =
    currentAuction.minNextBid;

  // Confirm the form also sees the new
  // minimum price before retry.
  await waitUntil(async () => {
    const min = await input.getAttribute(
      'min',
    );

    return Number(min) > amount;
  });

  evidence.checks.minimumPriceIncreased =
    true;

  await screenshot('02-response-lost');

  console.log('');
  console.log(
    `First status: ${first.status}`,
  );

  console.log(
    `First key: ${first.key}`,
  );

  console.log(
    `First UI error: ${evidence.firstUiError}`,
  );

  // =====================================
  // Retry without modifying the amount.
  // =====================================

  assert.equal(
    Number(await input.inputValue()),
    amount,
  );

  await submitButton.click();

  await waitUntil(() => {
    return Boolean(
      evidence.requests[1]?.body,
    );
  });

  const retry = evidence.requests[1];

  assert.equal(retry.status, 201);

  assert.equal(
    retry.key,
    first.key,
    'Idempotency-Key changed on retry',
  );

  assert.deepEqual(
    retry.payload,
    first.payload,
    'Retry payload changed',
  );

  assert.equal(
    retry.body?.data?.bidId,
    first.body?.data?.bidId,
    'Retry returned a different bid ID',
  );

  assert.equal(
    retry.replayed,
    'true',
    'Response was not replayed',
  );

  evidence.checks.sameIdempotencyKey =
    true;

  evidence.checks.samePayload =
    true;

  evidence.checks.sameBidId =
    true;

  evidence.checks.replayedResponse =
    true;

  const successMessage = page.getByRole(
    'status',
  ).filter({
    hasText: /Đặt giá.*thành công/,
  });

  await successMessage.waitFor({
    state: 'visible',
    timeout: 15000,
  });

  evidence.successMessage =
    await successMessage.innerText();

  evidence.checks.uiShowsSuccess =
    true;

  const historyAfterRetry =
    await getHistory();

  evidence.bidCountAfter =
    historyAfterRetry.length;

  assert.equal(
    historyAfterRetry.length,
    historyBefore.length + 1,
    'Retry created an additional bid',
  );

  evidence.checks.noDuplicateBid =
    true;

  await screenshot('03-retry-success');

  evidence.status = 'PASS';

  console.log('');
  console.log('=== C1 RESULT ===');

  console.log(
    `First key: ${first.key}`,
  );

  console.log(
    `Retry key: ${retry.key}`,
  );

  console.log(
    `Same bid ID: ${first.body.data.bidId}`,
  );

  console.log(
    `Idempotent-Replayed: ${retry.replayed}`,
  );

  console.log(
    `Bid count before: ${historyBefore.length}`,
  );

  console.log(
    `Bid count after: ${historyAfterRetry.length}`,
  );

  console.log(
    `UI: ${evidence.successMessage}`,
  );

  console.log('C1: PASS');
} catch (error) {
  evidence.status = 'FAIL';
  evidence.error = error.message;

  console.error('C1: FAIL');
  console.error(error);

  await screenshot('failure')
    .catch(() => {});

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
