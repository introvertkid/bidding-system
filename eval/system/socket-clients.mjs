
import { createRequire } from 'node:module';
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  createWriteStream,
} from 'node:fs';

const require = createRequire(
  new URL('../../frontend/package.json', import.meta.url),
);

const { io } = require('socket.io-client');

const seed = JSON.parse(
  readFileSync(
    new URL('../common/seed-data.json', import.meta.url),
    'utf8',
  ),
);

// Configuration
const BASE_URL =
  process.env.EVAL_BASE_URL ||
  'http://127.0.0.1:13300';

const AUCTION_ID = seed.auctionId;

const CLIENT_COUNT = Number(
  process.env.SOCKET_CLIENTS || 1000,
);

const DURATION_SECONDS = Number(
  process.env.DURATION_SECONDS || 60,
);

const RAMP_SECONDS = Number(
  process.env.RAMP_SECONDS || 10,
);

const SCENARIO = process.env.SCENARIO || 'smoke';

const RUN = Number(process.env.RUN || 1);

if (
  !Number.isInteger(CLIENT_COUNT) ||
  CLIENT_COUNT < 1 ||
  !Number.isFinite(DURATION_SECONDS) ||
  DURATION_SECONDS <= 0 ||
  !Number.isFinite(RAMP_SECONDS) ||
  RAMP_SECONDS < 0 ||
  RAMP_SECONDS > DURATION_SECONDS ||
  !/^[a-zA-Z0-9_-]+$/.test(SCENARIO) ||
  !Number.isInteger(RUN) ||
  RUN < 1
) {
  throw new Error('Invalid evaluation configuration');
}

const rawDir = new URL(
  '../results/raw/',
  import.meta.url,
);

mkdirSync(rawDir, { recursive: true });

const timestamp = new Date()
  .toISOString()
  .replace(/[:.]/g, '-');

const prefix =
  `${SCENARIO}-run${RUN}-socket-${timestamp}`;

const summaryFile = new URL(
  `${prefix}.json`,
  rawDir,
);

const eventsFile = new URL(
  `${prefix}-events.jsonl`,
  rawDir,
);

const eventStream = createWriteStream(eventsFile);

const clients = [];
const timers = [];

const metrics = {
  created: 0,
  connectedNow: 0,
  peakConnected: 0,
  initialConnections: 0,
  reconnects: 0,
  disconnects: 0,
  connectionErrors: 0,
  receivedUpdates: 0,
  duplicateUpdates: 0,
  invalidUpdates: 0,
  outOfOrderUpdates: 0,
  streamBackpressure: 0,
};

const eventStats = new Map();
const connectionLatencies = [];
const reconnectLatencies = [];

const startedAt = Date.now();

let finished = false;
let streamError = null;

eventStream.on('error', (error) => {
  streamError = error.message;
  console.error('Event stream error:', error.message);
});

function record(type, data = {}) {
  if (streamError) return;

  const accepted = eventStream.write(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      timestampMs: Date.now(),
      elapsedMs: Date.now() - startedAt,
      type,
      ...data,
    }) + '\n',
  );

  if (!accepted) {
    metrics.streamBackpressure++;
  }
}

function percentile(values, p) {
  if (!values.length) return null;

  const sorted = [...values].sort((a, b) => a - b);

  const index = Math.max(
    0,
    Math.ceil((p / 100) * sorted.length) - 1,
  );

  return sorted[index];
}

function createClient(index) {
  if (finished) return;

  const clientStartedAt = Date.now();

  const state = {
    index,
    connected: false,
    connectedBefore: false,
    reconnectCount: 0,
    lastDisconnectAt: null,
    received: 0,
    duplicates: 0,
    lastTotalBids: null,
    lastPrice: null,
    socket: null,
  };

  const socket = io(BASE_URL, {
    transports: ['websocket'],
    forceNew: true,
    autoConnect: false,
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 5000,
    randomizationFactor: 0.5,
    timeout: 10000,
  });

  state.socket = socket;

  clients.push(state);
  metrics.created++;

  socket.on('connect', () => {
    if (finished) return;

    state.connected = true;

    metrics.connectedNow++;

    metrics.peakConnected = Math.max(
      metrics.peakConnected,
      metrics.connectedNow,
    );

    if (!state.connectedBefore) {
      state.connectedBefore = true;
      metrics.initialConnections++;

      const latency = Date.now() - clientStartedAt;

      connectionLatencies.push(latency);

      record('connected', {
        clientIndex: index,
        latencyMs: latency,
      });
    } else {
      state.reconnectCount++;
      metrics.reconnects++;

      const latency =
        state.lastDisconnectAt !== null
          ? Date.now() - state.lastDisconnectAt
          : null;

      if (latency !== null) {
        reconnectLatencies.push(latency);
      }

      record('reconnected', {
        clientIndex: index,
        latencyMs: latency,
      });
    }

    // Rejoin after every connection or reconnection.
    socket.emit('join_auction', {
      auctionId: AUCTION_ID,
    });

    record('join_requested', {
      clientIndex: index,
      auctionId: AUCTION_ID,
    });
  });

  socket.on('disconnect', (reason) => {
    if (finished) return;

    if (state.connected) {
      metrics.connectedNow--;
    }

    state.connected = false;
    state.lastDisconnectAt = Date.now();

    metrics.disconnects++;

    record('disconnected', {
      clientIndex: index,
      reason,
    });
  });

  socket.on('connect_error', (error) => {
    if (finished) return;

    metrics.connectionErrors++;

    record('connection_error', {
      clientIndex: index,
      message: error.message,
    });
  });

  socket.on('auction_updated', (event) => {
    if (finished) return;

    const receivedAt = Date.now();

    if (
      !event ||
      event.auctionId !== AUCTION_ID ||
      !event.bid?.id
    ) {
      metrics.invalidUpdates++;
      return;
    }

    const totalBids = Number(event.totalBids);
    const currentPrice = Number(event.currentPrice);

    if (
      !Number.isInteger(totalBids) ||
      totalBids < 0 ||
      !Number.isFinite(currentPrice)
    ) {
      metrics.invalidUpdates++;
      return;
    }

    const bidId = event.bid.id;

    if (!eventStats.has(bidId)) {
      eventStats.set(bidId, {
        bidId,
        totalBids,
        currentPrice,
        receivedBy: new Set(),
        firstReceivedAt: receivedAt,
        lastReceivedAt: receivedAt,
      });
    }

    const stats = eventStats.get(bidId);

    metrics.receivedUpdates++;

    if (stats.receivedBy.has(index)) {
      state.duplicates++;
      metrics.duplicateUpdates++;
      return;
    }

    stats.receivedBy.add(index);
    stats.lastReceivedAt = receivedAt;

    if (
      state.lastTotalBids !== null &&
      totalBids < state.lastTotalBids
    ) {
      metrics.outOfOrderUpdates++;
    }

    if (
      state.lastTotalBids === null ||
      totalBids >= state.lastTotalBids
    ) {
      state.lastTotalBids = totalBids;
      state.lastPrice = currentPrice;
    }

    state.received++;

    record('auction_updated', {
      clientIndex: index,
      bidId,
      receivedAtMs: receivedAt,
      currentPrice,
      totalBids,
      bidCreatedAt: event.bid.createdAt,
    });
  });

  socket.connect();
}

async function finish(reason) {
  if (finished) return;

  finished = true;

  clearInterval(progressTimer);
  clearTimeout(endTimer);

  for (const timer of timers) {
    clearTimeout(timer);
  }

  const connectedAtEnd = metrics.connectedNow;

  for (const state of clients) {
    if (state.socket.connected) {
      state.socket.emit('leave_auction', {
        auctionId: AUCTION_ID,
      });
    }

    state.socket.disconnect();
  }

  const events = [...eventStats.values()].map(
    (event) => ({
      bidId: event.bidId,
      totalBids: event.totalBids,
      currentPrice: event.currentPrice,
      receivedClients: event.receivedBy.size,
      firstReceivedAt: event.firstReceivedAt,
      lastReceivedAt: event.lastReceivedAt,
      fanoutSpreadMs:
        event.lastReceivedAt - event.firstReceivedAt,
    }),
  );

  record('experiment_finished', {
    reason,
    connectedAtEnd,
  });

  if (!eventStream.destroyed) {
    await new Promise((resolve) => {
      eventStream.once('error', resolve);
      eventStream.end(resolve);
    });
  }

  const summary = {
    scenario: SCENARIO,
    run: RUN,
    reason,
    startedAt: new Date(startedAt).toISOString(),
    endedAt: new Date().toISOString(),
    auctionId: AUCTION_ID,
    targetClients: CLIENT_COUNT,
    durationSeconds: DURATION_SECONDS,
    rampSeconds: RAMP_SECONDS,

    ...metrics,

    connectedAtEnd,

    initialConnectionRate:
      metrics.initialConnections / CLIENT_COUNT,

    clientsReconnected: clients.filter(
      (client) => client.reconnectCount > 0,
    ).length,

    initialConnectionLatency: {
      p50: percentile(connectionLatencies, 50),
      p95: percentile(connectionLatencies, 95),
      p99: percentile(connectionLatencies, 99),
    },

    reconnectLatency: {
      p50: percentile(reconnectLatencies, 50),
      p95: percentile(reconnectLatencies, 95),
      p99: percentile(reconnectLatencies, 99),
    },

    distinctBidEvents: events.length,

    uniqueDeliveries:
      metrics.receivedUpdates -
      metrics.duplicateUpdates,

    clientsReceivingUpdates: clients.filter(
      (client) => client.received > 0,
    ).length,

    streamError,
    events,
  };

  writeFileSync(
    summaryFile,
    JSON.stringify(summary, null, 2),
    'utf8',
  );

  console.log('\n=== SOCKET TEST COMPLETED ===');

  console.log(
    `Target clients: ${CLIENT_COUNT}`,
  );

  console.log(
    `Initial connections: ${metrics.initialConnections}`,
  );

  console.log(
    `Peak connected: ${metrics.peakConnected}`,
  );

  console.log(
    `Connected at end: ${connectedAtEnd}`,
  );

  console.log(
    `Reconnects: ${metrics.reconnects}`,
  );

  console.log(
    `Connection errors: ${metrics.connectionErrors}`,
  );

  console.log(
    `Distinct bid events: ${events.length}`,
  );

  console.log(
    `Received updates: ${metrics.receivedUpdates}`,
  );

  console.log(
    `Duplicate updates: ${metrics.duplicateUpdates}`,
  );

  console.log(
    `Out-of-order updates: ${metrics.outOfOrderUpdates}`,
  );

  console.log(
    `Summary: ${summaryFile.pathname}`,
  );

  console.log(
    `Events: ${eventsFile.pathname}`,
  );

  if (
    streamError ||
    metrics.initialConnections !== CLIENT_COUNT
  ) {
    process.exitCode = 1;
  }
}

console.log('=== SOCKET.IO LOAD TEST ===');
console.log(`Scenario: ${SCENARIO}`);
console.log(`Backend: ${BASE_URL}`);
console.log(`Auction: ${AUCTION_ID}`);
console.log(`Target clients: ${CLIENT_COUNT}`);
console.log(`Ramp: ${RAMP_SECONDS}s`);
console.log(`Duration: ${DURATION_SECONDS}s`);

record('experiment_started', {
  targetClients: CLIENT_COUNT,
  durationSeconds: DURATION_SECONDS,
  rampSeconds: RAMP_SECONDS,
});

const progressTimer = setInterval(() => {
  console.log(
    `[${Math.round((Date.now() - startedAt) / 1000)}s] ` +
    `Connected: ${metrics.connectedNow}/${CLIENT_COUNT} | ` +
    `Updates: ${metrics.receivedUpdates} | ` +
    `Reconnects: ${metrics.reconnects} | ` +
    `Errors: ${metrics.connectionErrors}`,
  );

  record('progress', {
    ...metrics,
  });
}, 5000);

const endTimer = setTimeout(() => {
  finish('duration_completed').catch(console.error);
}, DURATION_SECONDS * 1000);

process.on('SIGINT', () => {
  finish('interrupted').catch(console.error);
});

process.on('SIGTERM', () => {
  finish('terminated').catch(console.error);
});

for (let index = 0; index < CLIENT_COUNT; index++) {
  const delay =
    (index / CLIENT_COUNT) * RAMP_SECONDS * 1000;

  timers.push(
    setTimeout(() => createClient(index), delay),
  );
}
