import { execFileSync, execSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sleep } from './helpers.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '../..');
const COMPOSE_FILE = resolve(__dirname, 'docker-compose.gp5.yml');
const OUT_DIR = resolve(__dirname, '../results/raw_phase2');

mkdirSync(OUT_DIR, { recursive: true });

function compose(args, extraEnv = {}) {
  execSync(`docker compose -p bidding_eval_mt -f "${COMPOSE_FILE}" ${args}`, {
    cwd: ROOT_DIR,
    env: { ...process.env, ...extraEnv },
    stdio: 'inherit',
  });
}

function runNodeJson(scriptRelPath, args = [], extraEnv = {}) {
  const scriptPath = resolve(ROOT_DIR, scriptRelPath);
  const stdout = execFileSync(process.execPath, [scriptPath, ...args], {
    cwd: ROOT_DIR,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  });
  return JSON.parse(stdout.trim());
}

async function main() {
  try {
    console.error('\n=== Building Phase 2 eval image ===');
    compose('build backend');

    if (process.env.FORCE_RERUN === 'true' || !existsSync(resolve(OUT_DIR, 'g5a.json'))) {
      console.error('\n=== [1/5] Phase 2 Verify G5a (8 paths x 20 auctions) ===');
      compose('--profile multi down -v --remove-orphans');
      compose('up -d', {
        INVOICE_DUE_MS: '10000',
        OFFER_TTL_MS: '5000',
        SETTLEMENT_POLL_MS: '1000',
        CRASH_POINT: '',
        RATE_LIMIT_ENABLED: 'false',
      });
      const g5a = runNodeJson('eval/gp5/run-g5a.mjs');
      writeFileSync(resolve(OUT_DIR, 'g5a.json'), JSON.stringify(g5a, null, 2));
      console.error(`G5a I6 violations: ${g5a.i6.totalViolations}`);
    }

    if (process.env.FORCE_RERUN === 'true' || !existsSync(resolve(OUT_DIR, 'g5b.json'))) {
      console.error('\n=== [2/5] Phase 2 Verify G5b (4 race pairs x 100) ===');
      compose('down -v --remove-orphans');
      compose('up -d', {
        INVOICE_DUE_MS: '30000',
        OFFER_TTL_MS: '30000',
        SETTLEMENT_POLL_MS: '50',
        CRASH_POINT: '',
        RATE_LIMIT_ENABLED: 'false',
      });
      const g5b = runNodeJson('eval/gp5/run-g5b.mjs');
      writeFileSync(resolve(OUT_DIR, 'g5b.json'), JSON.stringify(g5b, null, 2));
      console.error('G5b DONE');
    }

    if (process.env.FORCE_RERUN === 'true' || !existsSync(resolve(OUT_DIR, 'g5d.json'))) {
      console.error('\n=== [3/5] Phase 2 Verify G5d (2 replicas, SETTLEMENT_POLL_MS=500ms) ===');
      compose('--profile multi down -v --remove-orphans');
      compose('up -d postgres redis');
      await sleep(3_000);
      compose('--profile multi up -d backend backend-replica', {
        INVOICE_DUE_MS: '30000',
        OFFER_TTL_MS: '30000',
        SETTLEMENT_POLL_MS: '500',
        CRASH_POINT: '',
        RATE_LIMIT_ENABLED: 'false',
      });
      const g5d = runNodeJson('eval/gp5/run-g5c-d-e.mjs', ['--mode=g5d']);
      writeFileSync(resolve(OUT_DIR, 'g5d.json'), JSON.stringify(g5d, null, 2));
      console.error('G5d DONE');
    }

    console.error('\n=== [4/5] Phase 2 Verify G5c (CRASH_POINT=saga_before_commit) ===');
    compose('--profile multi down -v --remove-orphans');
    compose('up -d', {
      INVOICE_DUE_MS: '259200000',
      OFFER_TTL_MS: '86400000',
      SETTLEMENT_POLL_MS: '800',
      CRASH_POINT: 'saga_before_commit',
      CRASH_FLUSH_MS: '25',
      RATE_LIMIT_ENABLED: 'false',
    });
    const g5c = runNodeJson('eval/gp5/run-g5c-d-e.mjs', ['--mode=g5c'], {
      G5C_ITERATIONS: process.env.G5C_ITERATIONS ?? '10',
    });
    writeFileSync(resolve(OUT_DIR, 'g5c.json'), JSON.stringify(g5c, null, 2));
    console.error(`G5c phantoms: ${g5c.phantomNotifications}/${g5c.iterations}`);

    console.error('\n=== [5/5] Phase 2 Verify Security Suite B1-B9 ===');
    compose('--profile multi down -v --remove-orphans');
    compose('up -d', {
      INVOICE_DUE_MS: '10000',
      OFFER_TTL_MS: '5000',
      SETTLEMENT_POLL_MS: '500',
      CRASH_POINT: '',
    });
    const sec = runNodeJson('eval/security/run-b1-b9.mjs');
    writeFileSync(resolve(OUT_DIR, 'security_b1_b9.json'), JSON.stringify(sec, null, 2));
    console.error('Security B1-B9 DONE');
  } finally {
    console.error('\nCleaning up Phase 2 eval containers & volumes...');
    try {
      compose('--profile multi down -v --remove-orphans');
    } catch {
      // ignore
    }
  }
}

main().catch((err) => {
  console.error('Phase 2 verification failed:', err);
  process.exit(1);
});
