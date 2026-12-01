import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '../..');
const EVAL_DIR = resolve(__dirname, '..');
const RAW_DIR = resolve(EVAL_DIR, 'results/raw');
const COMPOSE_FILE = resolve(EVAL_DIR, 'docker-compose.eval.yml');
const PROJECT_NAME = 'bidding-eval';
const DOCKER_EVAL_MOUNT = EVAL_DIR.replace(/\\/g, '/');

mkdirSync(RAW_DIR, { recursive: true });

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

function runCmd(cmd, cmdArgs, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, cmdArgs, {
      cwd: options.cwd ?? ROOT_DIR,
      env: { ...process.env, ...(options.env ?? {}) },
      stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      shell: false,
    });

    let stdout = '';
    let stderr = '';
    if (options.capture) {
      child.stdout.on('data', (d) => {
        stdout += d.toString();
      });
      child.stderr.on('data', (d) => {
        stderr += d.toString();
      });
    }

    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0 && !options.allowFailure) {
        reject(
          new Error(
            `Command failed (${code}): ${cmd} ${cmdArgs.join(' ')}\n${stderr || stdout}`,
          ),
        );
        return;
      }
      resolvePromise({ code, stdout, stderr });
    });
  });
}

function spawnBackground(cmd, cmdArgs, options = {}) {
  const child = spawn(cmd, cmdArgs, {
    cwd: options.cwd ?? ROOT_DIR,
    env: { ...process.env, ...(options.env ?? {}) },
    stdio: options.quiet ? 'ignore' : 'inherit',
    shell: false,
  });
  return child;
}

function waitForChild(child, name = 'process') {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ name, code: child.exitCode });
  }
  return new Promise((resolvePromise, reject) => {
    child.on('error', reject);
    child.on('close', (code) => {
      resolvePromise({ name, code });
    });
  });
}

function findLatestFile(prefix, suffix) {
  const files = readdirSync(RAW_DIR)
    .filter((f) => f.startsWith(prefix) && f.endsWith(suffix))
    .map((f) => ({
      name: f,
      path: resolve(RAW_DIR, f),
      mtime: statSync(resolve(RAW_DIR, f)).mtimeMs,
    }))
    .sort((a, b) => b.mtime - a.mtime);
  return files[0]?.path ?? null;
}

function extractK6Stats(summaryPath) {
  if (!summaryPath || !existsSync(summaryPath)) return null;
  const raw = JSON.parse(readFileSync(summaryPath, 'utf8'));
  const m = raw.metrics ?? {};
  const val = (name) => m[name] ?? null;
  return {
    system_errors_rate: val('system_errors')?.value ?? null,
    viewer_read_p95: val('viewer_read_latency')?.['p(95)'] ?? null,
    viewer_read_p99: val('viewer_read_latency')?.['p(99)'] ?? null,
    auction_detail_p95: val('auction_detail_latency')?.['p(95)'] ?? null,
    auction_list_p95: val('auction_list_latency')?.['p(95)'] ?? null,
    bid_history_p95: val('bid_history_latency')?.['p(95)'] ?? null,
    bid_latency_p95: val('bid_latency')?.['p(95)'] ?? null,
    bid_latency_p99: val('bid_latency')?.['p(99)'] ?? null,
    accepted_bid_p95: val('accepted_bid_latency')?.['p(95)'] ?? null,
    bid_attempts: val('bid_attempts')?.count ?? 0,
    bid_accepted: val('bid_accepted')?.count ?? 0,
    bid_business_rejected: val('bid_business_rejected')?.count ?? 0,
    bid_unexpected_rejected: val('bid_unexpected_rejected')?.count ?? 0,
    dropped_iterations: val('dropped_iterations')?.count ?? 0,
    bid_preparation_failed: val('bid_preparation_failed')?.count ?? 0,
    viewer_read_requests: val('viewer_read_requests')?.count ?? 0,
  };
}

function summarizeResourceSamples(jsonlPath) {
  if (!jsonlPath || !existsSync(jsonlPath)) return null;
  const lines = readFileSync(jsonlPath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const samples = [];
  let finalPgQueries = null;
  for (const line of lines) {
    try {
      const obj = JSON.parse(line);
      if (obj.type === 'final_query_statistics') {
        finalPgQueries = obj.postgresQueries ?? null;
      } else {
        samples.push(obj);
      }
    } catch {
      // ignore malformed line
    }
  }

  const lagP95s = samples
    .map((s) => s.eventLoopLag?.p95Ms)
    .filter((v) => typeof v === 'number');
  const lagMaxs = samples
    .map((s) => s.eventLoopLag?.maxMs)
    .filter((v) => typeof v === 'number');
  const rssMbs = samples
    .map((s) => s.nodeMemory?.rssMb)
    .filter((v) => typeof v === 'number');
  const pgConns = samples
    .map((s) => s.postgres?.connections)
    .filter((v) => typeof v === 'number');
  const redisHits = samples
    .map((s) => s.redis?.cache_hit_percent)
    .filter((v) => typeof v === 'number');

  const backendCpus = [];
  for (const s of samples) {
    const b = (s.containers ?? []).find((c) => String(c.Name).includes('backend'));
    if (b?.CPUPerc) {
      const num = parseFloat(String(b.CPUPerc).replace('%', ''));
      if (Number.isFinite(num)) backendCpus.push(num);
    }
  }

  const maxOf = (arr) => (arr.length ? Math.max(...arr) : null);
  const avgOf = (arr) =>
    arr.length ? Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2)) : null;

  return {
    sampleCount: samples.length,
    backendCpuAvgPct: avgOf(backendCpus),
    backendCpuMaxPct: maxOf(backendCpus),
    eventLoopLagP95MaxMs: maxOf(lagP95s),
    eventLoopLagP95AvgMs: avgOf(lagP95s),
    eventLoopLagPeakMs: maxOf(lagMaxs),
    nodeRssStartMb: rssMbs[0] ?? null,
    nodeRssEndMb: rssMbs.length ? rssMbs[rssMbs.length - 1] : null,
    nodeRssMaxMb: maxOf(rssMbs),
    pgConnectionsMax: maxOf(pgConns),
    redisCacheHitAvgPct: avgOf(redisHits),
    topPgQueriesCount: Array.isArray(finalPgQueries) ? finalPgQueries.length : 0,
  };
}

async function resetAndStartStack(skipBuild) {
  console.log('\n[Stack] Resetting docker compose (down -v)...');
  await runCmd('docker', [
    'compose',
    '-p',
    PROJECT_NAME,
    '-f',
    COMPOSE_FILE,
    'down',
    '-v',
  ], { allowFailure: true });

  const upArgs = ['compose', '-p', PROJECT_NAME, '-f', COMPOSE_FILE, 'up', '-d'];
  if (!skipBuild) {
    upArgs.push('--build');
  }
  console.log('[Stack] Starting services...');
  await runCmd('docker', upArgs);

  console.log('[Seed] Seeding evaluation data...');
  await runCmd('node', ['eval/common/seed.mjs']);
}

async function runK6({
  scenarioTag,
  viewers,
  bidRate,
  durationSeconds,
  rampSeconds = 10,
  readInterval = 5,
  includeList = false,
  includeHistory = false,
  logBidEvents = false,
  logTimingSamples = false,
  summaryName,
  k6LogName = null,
}) {
  if (k6LogName) {
    const p = resolve(RAW_DIR, k6LogName);
    if (existsSync(p)) unlinkSync(p);
  }
  const args = [
    'run',
    '--rm',
    '--network',
    `${PROJECT_NAME}_default`,
    '-v',
    `${DOCKER_EVAL_MOUNT}:/eval`,
    '-e',
    'EVAL_BASE_URL=http://backend:3000',
    '-e',
    `SCENARIO=${scenarioTag}`,
    '-e',
    `VIEWERS=${viewers}`,
    '-e',
    `BID_RATE=${bidRate}`,
    '-e',
    `DURATION_SECONDS=${durationSeconds}`,
    '-e',
    `RAMP_SECONDS=${rampSeconds}`,
    '-e',
    `READ_INTERVAL=${readInterval}`,
    '-e',
    `INCLUDE_LIST=${includeList}`,
    '-e',
    `INCLUDE_HISTORY=${includeHistory}`,
    '-e',
    `LOG_BID_EVENTS=${logBidEvents}`,
    '-e',
    `LOG_TIMING_SAMPLES=${logTimingSamples}`,
    'grafana/k6',
    'run',
    '--summary-export',
    `/eval/results/raw/${summaryName}`,
  ];

  if (k6LogName) {
    args.push('--log-format=raw', `--log-output=file=/eval/results/raw/${k6LogName}`);
  }
  args.push('/eval/system/http-load.js');

  const res = await runCmd('docker', args, { allowFailure: true });
  return res.code;
}

async function runWarmup(viewers = 200, bidRate = 5, durationSeconds = 30) {
  console.log(`[Warmup] Running ${durationSeconds}s warmup (${viewers} viewers, ${bidRate} bid/s)...`);
  await runK6({
    scenarioTag: 'warmup',
    viewers,
    bidRate,
    durationSeconds,
    rampSeconds: 5,
    summaryName: 'warmup-last.json',
  });
}

async function runSingleScenario({ scenario, run, durationOverride, skipBuild, noWarmup }) {
  const cfgMap = {
    smoke: {
      viewers: 50,
      bidRate: 5,
      duration: durationOverride ?? 25,
      ramp: 5,
      sockets: 50,
      includeList: false,
      includeHistory: false,
      logBids: true,
      warmup: false,
    },
    G4e: {
      viewers: 1000,
      bidRate: 10,
      duration: durationOverride ?? 60,
      ramp: 10,
      sockets: 0,
      includeList: true,
      includeHistory: true,
      logBids: false,
      warmup: !noWarmup,
    },
    S1: {
      viewers: 1000,
      bidRate: 20,
      duration: durationOverride ?? 600,
      ramp: 10,
      sockets: 1000,
      includeList: false,
      includeHistory: false,
      logBids: true,
      warmup: !noWarmup,
    },
    S5: {
      viewers: 1000,
      bidRate: 20,
      duration: durationOverride ?? 600,
      ramp: 10,
      sockets: 1000,
      includeList: false,
      includeHistory: false,
      logBids: true,
      warmup: !noWarmup,
    },
    S3: {
      viewers: 1000,
      bidRate: 20,
      duration: durationOverride ?? 30,
      ramp: 10,
      sockets: 1000,
      includeList: false,
      includeHistory: false,
      logBids: false,
      warmup: false,
    },
    S4: {
      viewers: 1000,
      bidRate: 20,
      duration: durationOverride ?? 1800,
      ramp: 10,
      sockets: 1000,
      includeList: false,
      includeHistory: false,
      logBids: false,
      logTimings: true,
      warmup: !noWarmup,
    },
    S6: {
      viewers: 0,
      bidRate: 10,
      duration: durationOverride ?? 60,
      ramp: 10,
      sockets: 1000,
      includeList: false,
      includeHistory: false,
      logBids: false,
      warmup: !noWarmup,
      restartAtSec: 20,
    },
  };

  const cfg = cfgMap[scenario];
  if (!cfg) {
    throw new Error(`Unsupported scenario in runSingleScenario: ${scenario}`);
  }

  await resetAndStartStack(skipBuild);

  if (cfg.warmup) {
    await runWarmup(200, 5, 30);
  }

  let baselineBids = 0;
  const baseInvOut = resolve(RAW_DIR, `${scenario}-run${run}-baseline-inv.json`);
  await runCmd('node', [
    'eval/system/check-invariants.mjs',
    '--wait-ms=2000',
    `--out=${baseInvOut}`,
  ], { allowFailure: true, capture: true });
  if (existsSync(baseInvOut)) {
    try {
      baselineBids = JSON.parse(readFileSync(baseInvOut, 'utf8')).bidCount ?? 0;
    } catch {
      baselineBids = 0;
    }
  }

  const tag = `${scenario}-run${run}`;
  const metricsPrefix = `${scenario}-run${run}-metrics-`;
  const socketPrefix = `${scenario}-run${run}-socket-`;
  const summaryName = `${tag}-k6.json`;
  const k6LogName = cfg.logBids || cfg.logTimings ? `${tag}-k6.log` : null;

  const socketExtraSec = cfg.sockets > 0 && scenario !== 'S3' ? cfg.ramp + 10 : 0;
  const collector = spawnBackground('powershell', [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    resolve(EVAL_DIR, 'common/collect-metrics.ps1'),
    '-Scenario',
    scenario,
    '-Run',
    String(run),
    '-DurationSeconds',
    String(cfg.duration + socketExtraSec + 5),
    '-IntervalSeconds',
    '5',
  ]);

  let socketChild = null;
  if (cfg.sockets > 0) {
    socketChild = spawnBackground('node', ['eval/system/socket-clients.mjs'], {
      env: {
        SCENARIO: scenario,
        RUN: String(run),
        SOCKET_CLIENTS: String(cfg.sockets),
        DURATION_SECONDS: String(cfg.duration + socketExtraSec + (scenario === 'S3' ? cfg.ramp : 0)),
        RAMP_SECONDS: String(cfg.ramp),
      },
    });
    if (scenario !== 'S3') {
      console.log(`[Socket] Waiting ${cfg.ramp + 2}s for ${cfg.sockets} sockets to connect & join...`);
      await sleep((cfg.ramp + 2) * 1000);
    }
  }

  let k6Promise = Promise.resolve(0);
  if (cfg.viewers > 0 || cfg.bidRate > 0) {
    k6Promise = runK6({
      scenarioTag: scenario,
      viewers: cfg.viewers > 0 ? cfg.viewers : 1,
      bidRate: cfg.bidRate,
      durationSeconds: cfg.duration,
      rampSeconds: cfg.ramp,
      includeList: cfg.includeList,
      includeHistory: cfg.includeHistory,
      logBidEvents: cfg.logBids,
      logTimingSamples: Boolean(cfg.logTimings),
      summaryName,
      k6LogName,
    });
  }

  let restartInfo = null;
  if (cfg.restartAtSec) {
    await sleep(cfg.restartAtSec * 1000);
    const t0 = Date.now();
    console.log(`[S6] Triggering backend restart at t=${cfg.restartAtSec}s...`);
    await runCmd('docker', [
      'compose',
      '-p',
      PROJECT_NAME,
      '-f',
      COMPOSE_FILE,
      'restart',
      'backend',
    ]);
    restartInfo = {
      triggeredAtSec: cfg.restartAtSec,
      restartCommandMs: Date.now() - t0,
    };
  }

  const [k6Code] = await Promise.all([
    k6Promise,
    socketChild ? waitForChild(socketChild, 'socket-clients') : Promise.resolve(null),
    waitForChild(collector, 'collect-metrics'),
  ]);

  const k6SummaryPath = resolve(RAW_DIR, summaryName);
  const k6Stats = extractK6Stats(k6SummaryPath);

  const metricsJsonl = findLatestFile(metricsPrefix, '.jsonl');
  const resourceSummary = summarizeResourceSamples(metricsJsonl);

  const socketSummaryPath = cfg.sockets > 0 ? findLatestFile(socketPrefix, '.json') : null;
  const socketEventsPath = cfg.sockets > 0 ? findLatestFile(socketPrefix, '-events.jsonl') : null;
  const socketSummary = socketSummaryPath
    ? JSON.parse(readFileSync(socketSummaryPath, 'utf8'))
    : null;

  let realtimeAnalysis = null;
  if (cfg.logBids && k6LogName && socketEventsPath && existsSync(resolve(RAW_DIR, k6LogName))) {
    const rtOut = resolve(RAW_DIR, `${tag}-realtime.json`);
    await runCmd('node', [
      'eval/system/analyze-realtime.mjs',
      `--k6-log=${resolve(RAW_DIR, k6LogName)}`,
      `--socket-events=${socketEventsPath}`,
      ...(socketSummaryPath ? [`--socket-summary=${socketSummaryPath}`] : []),
      `--out=${rtOut}`,
    ], { allowFailure: true });
    if (existsSync(rtOut)) {
      realtimeAnalysis = JSON.parse(readFileSync(rtOut, 'utf8'));
    }
  }

  const invOut = resolve(RAW_DIR, `${tag}-invariants.json`);
  const acceptedArg = k6Stats?.bid_accepted !== undefined ? [`--bid-accepted=${k6Stats.bid_accepted}`] : [];
  await runCmd('node', [
    'eval/system/check-invariants.mjs',
    '--wait-ms=5000',
    `--baseline-bids=${baselineBids}`,
    ...acceptedArg,
    `--out=${invOut}`,
  ], { allowFailure: true });
  const invariants = existsSync(invOut) ? JSON.parse(readFileSync(invOut, 'utf8')) : null;

  const combined = {
    scenario,
    run,
    completedAt: new Date().toISOString(),
    k6ExitCode: k6Code,
    k6Stats,
    resourceSummary,
    socketMetrics: socketSummary
      ? {
          targetClients: socketSummary.targetClients,
          created: socketSummary.created,
          peakConnected: socketSummary.peakConnected,
          connectedAtEnd: socketSummary.connectedAtEnd,
          initialConnections: socketSummary.initialConnections,
          initialConnectionRate: socketSummary.initialConnectionRate,
          reconnects: socketSummary.reconnects,
          clientsReconnected: socketSummary.clientsReconnected,
          disconnects: socketSummary.disconnects,
          connectionErrors: socketSummary.connectionErrors,
          receivedUpdates: socketSummary.receivedUpdates,
          duplicateUpdates: socketSummary.duplicateUpdates,
          outOfOrderUpdates: socketSummary.outOfOrderUpdates,
          distinctBidEvents: socketSummary.distinctBidEvents,
        }
      : null,
    socketConnectionLatencyMs: socketSummary?.initialConnectionLatency ?? null,
    socketReconnectLatencyMs: socketSummary?.reconnectLatency ?? null,
    realtimeAnalysis,
    restartInfo,
    invariants,
    files: {
      k6SummaryPath,
      metricsJsonl,
      socketSummaryPath,
      socketEventsPath,
      invariantsPath: invOut,
    },
  };

  const outPath = resolve(RAW_DIR, `${tag}-summary.json`);
  writeFileSync(outPath, JSON.stringify(combined, null, 2), 'utf8');
  console.log(`\n[Done] Saved ${tag} summary -> ${outPath}`);
  return combined;
}

async function runS2({ run, stepDuration, skipBuild, noWarmup }) {
  const steps = [
    { viewers: 200, bidRate: 5 },
    { viewers: 500, bidRate: 10 },
    { viewers: 1000, bidRate: 20 },
    { viewers: 2000, bidRate: 40 },
    { viewers: 3000, bidRate: 60 },
    { viewers: 5000, bidRate: 100 },
  ];

  await resetAndStartStack(skipBuild);
  if (!noWarmup) {
    await runWarmup(200, 5, 30);
  }

  const results = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const stepTag = `S2-run${run}-step${i + 1}-v${step.viewers}-b${step.bidRate}`;
    console.log(`\n[S2] Step ${i + 1}/${steps.length}: ${step.viewers} viewers, ${step.bidRate} bid/s (${stepDuration}s)...`);

    const collector = spawnBackground('powershell', [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      resolve(EVAL_DIR, 'common/collect-metrics.ps1'),
      '-Scenario',
      stepTag,
      '-Run',
      String(run),
      '-DurationSeconds',
      String(stepDuration + 20),
      '-IntervalSeconds',
      '5',
    ]);

    const socketChild = spawnBackground('node', ['eval/system/socket-clients.mjs'], {
      env: {
        SCENARIO: stepTag,
        RUN: String(run),
        SOCKET_CLIENTS: String(step.viewers),
        DURATION_SECONDS: String(stepDuration + 18),
        RAMP_SECONDS: '10',
      },
    });

    await sleep(12000);

    const summaryName = `${stepTag}-k6.json`;
    const k6Code = await runK6({
      scenarioTag: stepTag,
      viewers: step.viewers,
      bidRate: step.bidRate,
      durationSeconds: stepDuration,
      rampSeconds: 10,
      summaryName,
    });

    await Promise.all([
      waitForChild(socketChild, 'socket-clients'),
      waitForChild(collector, 'collect-metrics'),
    ]);

    const k6Stats = extractK6Stats(resolve(RAW_DIR, summaryName));
    const metricsJsonl = findLatestFile(`${stepTag}-run${run}-metrics-`, '.jsonl');
    const resourceSummary = summarizeResourceSamples(metricsJsonl);
    const socketSummaryPath = findLatestFile(`${stepTag}-run${run}-socket-`, '.json');
    const socketSummary = socketSummaryPath
      ? JSON.parse(readFileSync(socketSummaryPath, 'utf8'))
      : null;

    const breached =
      (k6Stats?.viewer_read_p95 ?? 0) >= 100 ||
      (k6Stats?.bid_latency_p95 ?? 0) >= 300 ||
      (k6Stats?.system_errors_rate ?? 0) >= 0.01;

    results.push({
      step: i + 1,
      ...step,
      k6ExitCode: k6Code,
      breached,
      k6Stats,
      resourceSummary,
      socketMetrics: socketSummary
        ? {
            targetClients: socketSummary.targetClients,
            peakConnected: socketSummary.peakConnected,
            connectedAtEnd: socketSummary.connectedAtEnd,
            initialConnectionRate: socketSummary.initialConnectionRate,
            connectionErrors: socketSummary.connectionErrors,
            receivedUpdates: socketSummary.receivedUpdates,
          }
        : null,
    });
  }

  const outPath = resolve(RAW_DIR, `S2-run${run}-summary.json`);
  writeFileSync(outPath, JSON.stringify({ scenario: 'S2', run, steps: results }, null, 2), 'utf8');
  console.log(`\n[Done] Saved S2 summary -> ${outPath}`);
  return results;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const scenario = args.scenario ?? 'smoke';
  const runs = Number(args.runs ?? (scenario === 'smoke' || scenario === 'S4' ? 1 : 3));
  const startRun = Number(args['start-run'] ?? 1);
  const skipBuild = args['skip-build'] === 'true';
  const noWarmup = args['no-warmup'] === 'true';
  const durationOverride = args.duration ? Number(args.duration) : null;
  const stepDuration = Number(args['step-duration'] ?? 60);

  for (let run = startRun; run <= runs; run++) {
    console.log(`\n========================================`);
    console.log(`SCENARIO ${scenario} — RUN ${run}/${runs}`);
    console.log(`========================================`);
    if (scenario === 'S2') {
      await runS2({ run, stepDuration, skipBuild: skipBuild || run > 1, noWarmup });
    } else {
      await runSingleScenario({
        scenario,
        run,
        durationOverride,
        skipBuild: skipBuild || run > 1,
        noWarmup,
      });
    }
  }
}

main().catch((err) => {
  console.error('RUN-EVAL FAILED:', err);
  process.exitCode = 1;
});
