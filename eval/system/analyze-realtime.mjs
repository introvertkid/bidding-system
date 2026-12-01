import { createReadStream, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';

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

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.max(0, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

function extractBidEvent(line) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed.type === 'bid_response' && parsed.bidId) {
      return parsed;
    }
    if (typeof parsed.msg === 'string') {
      const inner = JSON.parse(parsed.msg);
      if (inner.type === 'bid_response' && inner.bidId) {
        return inner;
      }
    }
  } catch {
    const match = trimmed.match(/msg="(\{.*?\})"/);
    if (match) {
      try {
        const unescaped = match[1].replace(/\\"/g, '"');
        const inner = JSON.parse(unescaped);
        if (inner.type === 'bid_response' && inner.bidId) {
          return inner;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

async function parseK6BidEvents(k6LogPath) {
  const bids = new Map();
  const rl = createInterface({
    input: createReadStream(resolve(k6LogPath), { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    const evt = extractBidEvent(line);
    if (!evt) continue;
    bids.set(evt.bidId, {
      bidId: evt.bidId,
      amount: evt.amount,
      responseAtMs: Number(evt.responseAtMs),
      receivedClients: new Map(),
    });
  }
  return bids;
}

async function parseSocketEvents(eventsPath, bids) {
  const allClients = new Set();
  const receivedPerBidFallback = new Map();
  let duplicateEvents = 0;

  const rl = createInterface({
    input: createReadStream(resolve(eventsPath), { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let evt;
    try {
      evt = JSON.parse(trimmed);
    } catch {
      continue;
    }

    if (evt.clientIndex !== undefined) {
      allClients.add(evt.clientIndex);
    }

    if (evt.type === 'auction_updated' && evt.bidId) {
      const bid = bids.get(evt.bidId);
      if (bid) {
        if (bid.receivedClients.has(evt.clientIndex)) {
          duplicateEvents++;
        } else {
          bid.receivedClients.set(evt.clientIndex, Number(evt.receivedAtMs));
        }
      } else {
        if (!receivedPerBidFallback.has(evt.bidId)) {
          receivedPerBidFallback.set(evt.bidId, new Set());
        }
        receivedPerBidFallback.get(evt.bidId).add(evt.clientIndex);
      }
    }
  }

  return { allClients, duplicateEvents, unmatchedBids: receivedPerBidFallback.size };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args['k6-log'] || !args['socket-events']) {
    throw new Error('Usage: node analyze-realtime.mjs --k6-log=<path> --socket-events=<path> [--socket-summary=<path>] [--out=<path>]');
  }

  const bids = await parseK6BidEvents(args['k6-log']);
  const { allClients, duplicateEvents, unmatchedBids } = await parseSocketEvents(
    args['socket-events'],
    bids,
  );

  let socketSummary = null;
  if (args['socket-summary']) {
    socketSummary = JSON.parse(readFileSync(resolve(args['socket-summary']), 'utf8'));
  }

  const activeClients =
    socketSummary?.connectedAtEnd ??
    socketSummary?.peakConnected ??
    allClients.size;

  const latencies = [];
  let actualDeliveries = 0;
  let bidsWithZeroDelivery = 0;

  for (const bid of bids.values()) {
    actualDeliveries += bid.receivedClients.size;
    if (bid.receivedClients.size === 0) {
      bidsWithZeroDelivery++;
    }
    for (const receivedAtMs of bid.receivedClients.values()) {
      const delta = receivedAtMs - bid.responseAtMs;
      latencies.push(delta);
    }
  }

  latencies.sort((a, b) => a - b);
  const expectedDeliveries = bids.size * activeClients;
  const deliveryRatePercent =
    expectedDeliveries > 0
      ? Number(((100 * actualDeliveries) / expectedDeliveries).toFixed(4))
      : null;

  const sum = latencies.reduce((acc, v) => acc + v, 0);

  const report = {
    analyzedAt: new Date().toISOString(),
    acceptedBidsLogged: bids.size,
    activeClients,
    expectedDeliveries,
    actualDeliveries,
    deliveryRatePercent,
    bidsWithZeroDelivery,
    duplicateEventsForLoggedBids: duplicateEvents,
    unmatchedSocketBidIds: unmatchedBids,
    latencyMs: {
      samples: latencies.length,
      min: latencies.length ? latencies[0] : null,
      avg: latencies.length ? Number((sum / latencies.length).toFixed(2)) : null,
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
      p99: percentile(latencies, 99),
      max: latencies.length ? latencies[latencies.length - 1] : null,
    },
    socketSummaryMetrics: socketSummary
      ? {
          targetClients: socketSummary.targetClients,
          connectedAtEnd: socketSummary.connectedAtEnd,
          peakConnected: socketSummary.peakConnected,
          receivedUpdates: socketSummary.receivedUpdates,
          duplicateUpdates: socketSummary.duplicateUpdates,
          outOfOrderUpdates: socketSummary.outOfOrderUpdates,
          distinctBidEvents: socketSummary.distinctBidEvents,
        }
      : null,
    thresholds: {
      deliveryRateTarget: '>= 99.9%',
      p95TargetMs: 1000,
      deliveryRatePassed: deliveryRatePercent !== null && deliveryRatePercent >= 99.9,
      p95Passed: latencies.length > 0 && percentile(latencies, 95) < 1000,
    },
  };

  if (args.out) {
    writeFileSync(resolve(args.out), JSON.stringify(report, null, 2), 'utf8');
  }

  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error('ANALYZE REALTIME FAILED:', err);
  process.exitCode = 1;
});
