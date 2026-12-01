
import { sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';
import exec from 'k6/execution';

import {
  getAuctions,
  getAuction,
  getBidHistory,
  placeBid,
  uuid,
} from '../common/k6-helpers.js';

const seed = JSON.parse(
  open('../common/seed-data.json'),
);

// ==========================================
// Configuration
// ==========================================

const SCENARIO = __ENV.SCENARIO || 'http-smoke';

const VIEWERS = Number(
  __ENV.VIEWERS || 1000,
);

const BID_RATE = Number(
  __ENV.BID_RATE || 20,
);

const DURATION_SECONDS = Number(
  __ENV.DURATION_SECONDS || 600,
);

const RAMP_SECONDS = Number(
  __ENV.RAMP_SECONDS || 10,
);

const READ_INTERVAL = Number(
  __ENV.READ_INTERVAL || 5,
);

const INCLUDE_LIST =
  __ENV.INCLUDE_LIST === 'true';

const INCLUDE_HISTORY =
  __ENV.INCLUDE_HISTORY === 'true';

const LOG_BID_EVENTS =
  __ENV.LOG_BID_EVENTS === 'true';

const LOG_TIMING_SAMPLES =
  __ENV.LOG_TIMING_SAMPLES === 'true';

if (
  !Number.isInteger(VIEWERS) ||
  VIEWERS < 1 ||
  !Number.isInteger(BID_RATE) ||
  BID_RATE < 1 ||
  !Number.isInteger(DURATION_SECONDS) ||
  DURATION_SECONDS < 1 ||
  !Number.isInteger(RAMP_SECONDS) ||
  RAMP_SECONDS < 1 ||
  !Number.isFinite(READ_INTERVAL) ||
  READ_INTERVAL <= 0 ||
  seed.bidders.length < 2
) {
  throw new Error('Invalid workload configuration');
}

// ==========================================
// Custom metrics
// ==========================================

const systemErrors = new Rate('system_errors');

const bidAttempts = new Counter('bid_attempts');

const bidAccepted = new Counter('bid_accepted');

const bidBusinessRejected = new Counter(
  'bid_business_rejected',
);

const bidUnexpectedRejected = new Counter(
  'bid_unexpected_rejected',
);

const bidPreparationFailed = new Counter(
  'bid_preparation_failed',
);

const readRequests = new Counter(
  'viewer_read_requests',
);

const viewerLatency = new Trend(
  'viewer_read_latency',
  true,
);

const auctionDetailLatency = new Trend(
  'auction_detail_latency',
  true,
);

const auctionListLatency = new Trend(
  'auction_list_latency',
  true,
);

const bidHistoryLatency = new Trend(
  'bid_history_latency',
  true,
);

const acceptedBidLatency = new Trend(
  'accepted_bid_latency',
  true,
);

// ==========================================
// k6 options
// ==========================================

export const options = {
  scenarios: {
    viewers: {
      executor: 'ramping-vus',
      exec: 'viewer',
      startVUs: 0,

      stages: [
        {
          duration: `${RAMP_SECONDS}s`,
          target: VIEWERS,
        },
        {
          duration: `${DURATION_SECONDS}s`,
          target: VIEWERS,
        },
      ],

      gracefulRampDown: '0s',
      gracefulStop: '0s',
    },

    bidders: {
      executor: 'constant-arrival-rate',
      exec: 'bidder',

      rate: BID_RATE,
      timeUnit: '1s',

      duration:
        `${RAMP_SECONDS + DURATION_SECONDS}s`,

      preAllocatedVUs: Math.max(
        10,
        BID_RATE * 2,
      ),

      maxVUs: Math.max(
        50,
        BID_RATE * 5,
      ),

      gracefulStop: '15s',
    },
  },

  thresholds: {
    system_errors: ['rate<0.01'],

    viewer_read_latency: ['p(95)<100'],

    bid_latency: ['p(95)<300'],

    dropped_iterations: ['count==0'],

    bid_preparation_failed: ['count==0'],
  },

  summaryTrendStats: [
    'avg',
    'min',
    'med',
    'max',
    'p(95)',
    'p(99)',
    'count',
  ],

  tags: {
    evaluation_scenario: SCENARIO,
  },
};

// ==========================================
// Utilities
// ==========================================

function recordSystemError(response) {
  const failed =
    response.status === 0 ||
    response.status >= 500;

  systemErrors.add(failed);
}

function recordViewerRead(response, endpoint) {
  recordSystemError(response);

  if (LOG_TIMING_SAMPLES) {
    console.log(`{"t":${Date.now()},"k":"b","d":${response.timings.duration.toFixed(2)}}`);
  }

  readRequests.add(1, {
    endpoint,
  });

  viewerLatency.add(
    response.timings.duration,
    { endpoint },
  );

  if (endpoint === 'auction_detail') {
    auctionDetailLatency.add(response.timings.duration);
  } else if (endpoint === 'auction_list') {
    auctionListLatency.add(response.timings.duration);
  } else if (endpoint === 'bid_history') {
    bidHistoryLatency.add(response.timings.duration);
  }

  if (LOG_TIMING_SAMPLES) {
    console.log(`{"t":${Date.now()},"k":"r","d":${response.timings.duration.toFixed(2)}}`);
  }
}

// Each VU has independent local state.
let initialized = false;

// ==========================================
// Viewer workload
// ==========================================

export function viewer() {
  const startedAt = Date.now();

  // First visit: reproduce frontend page loading.
  if (!initialized) {
    if (INCLUDE_LIST) {
      const list = getAuctions();

      recordViewerRead(
        list,
        'auction_list',
      );
    }

    const detail = getAuction(
      seed.auctionId,
    );

    recordViewerRead(
      detail,
      'auction_detail',
    );

    const history = getBidHistory(
      seed.auctionId,
    );

    recordViewerRead(
      history,
      'bid_history',
    );

    initialized = true;
  } else {
    // Periodic detail refresh required by section 9.1.
    const detail = getAuction(
      seed.auctionId,
    );

    recordViewerRead(
      detail,
      'auction_detail',
    );

    // Optional workload for G4e.
    if (INCLUDE_LIST) {
      const list = getAuctions();

      recordViewerRead(
        list,
        'auction_list',
      );
    }

    if (INCLUDE_HISTORY) {
      const history = getBidHistory(
        seed.auctionId,
      );

      recordViewerRead(
        history,
        'bid_history',
      );
    }
  }

  // Keep the cycle close to five seconds.
  const elapsedSeconds =
    (Date.now() - startedAt) / 1000;

  sleep(
    Math.max(
      0,
      READ_INTERVAL - elapsedSeconds,
    ),
  );
}

// ==========================================
// Bidder workload
// ==========================================

export function bidder() {
  // Rotate through deposited bidders.
  const index =
    exec.scenario.iterationInTest %
    seed.bidders.length;

  const account = seed.bidders[index];

  // Read the latest minimum bid.
  const detail = getAuction(
    seed.auctionId,
  );

  recordSystemError(detail);

  if (detail.status !== 200) {
    bidPreparationFailed.add(1);
    return;
  }

  const auction = detail.json();

  if (auction.status !== 'LIVE') {
    bidPreparationFailed.add(1);
    return;
  }

  const amount = Number(
    auction.minNextBid,
  );

  if (
    !Number.isFinite(amount) ||
    amount <= 0
  ) {
    bidPreparationFailed.add(1);
    return;
  }

  bidPreparationFailed.add(0);

  // Every new bid operation gets a new key.
  const key = uuid();

  bidAttempts.add(1);

  const result = placeBid(
    seed.auctionId,
    account.token,
    amount,
    key,
  );

  const response = result.response;

  // Capture the response arrival time.
  const responseAtMs = Date.now();

  recordSystemError(response);

  if (LOG_TIMING_SAMPLES) {
    console.log(`{"t":${Date.now()},"k":"b","d":${response.timings.duration.toFixed(2)}}`);
  }

  if (response.status === 201) {
    bidAccepted.add(1);

    acceptedBidLatency.add(
      response.timings.duration,
    );

    // Used later for correlation in S5.
    if (LOG_BID_EVENTS) {
      console.log(JSON.stringify({
        type: 'bid_response',
        scenario: SCENARIO,
        auctionId: seed.auctionId,
        bidId: response.json('data.bidId'),
        status: response.status,
        amount,
        responseAtMs,
      }));
    }

    return;
  }

  if (
    response.status === 400 ||
    response.status === 409
  ) {
    bidBusinessRejected.add(1, {
      status: String(response.status),
    });

    return;
  }

  bidUnexpectedRejected.add(1, {
    status: String(response.status),
  });
}
