import { execFileSync, execSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sleep } from './helpers.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '../..');
const COMPOSE_FILE = resolve(__dirname, 'docker-compose.gp5.yml');
const RAW_DIR = resolve(__dirname, '../results/raw');

mkdirSync(RAW_DIR, { recursive: true });

function compose(args, extraEnv = {}) {
  execSync(
    `docker compose -p bidding_eval_mt -f "${COMPOSE_FILE}" ${args}`,
    {
      cwd: ROOT_DIR,
      env: { ...process.env, ...extraEnv },
      stdio: 'inherit',
    },
  );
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
  const force = process.env.FORCE_RERUN === 'true';
  try {
    // 1. G5a: 3 lần chạy x 8 đường x 20 phiên
    if (force || !existsSync(resolve(RAW_DIR, 'g5a.json'))) {
      console.error('\n=== [1/6] Running G5a (3 runs x 8 paths x 20 auctions) ===');
      const g5aRuns = [];
      for (let r = 1; r <= 3; r++) {
        console.error(`--- G5a Run ${r}/3 ---`);
        compose('down -v --remove-orphans');
        compose('up -d', {
          INVOICE_DUE_MS: '10000',
          OFFER_TTL_MS: '5000',
          SETTLEMENT_POLL_MS: '1000',
          CRASH_POINT: '',
        });
        const res = runNodeJson('eval/gp5/run-g5a.mjs');
        g5aRuns.push(res);
        console.error(`--- G5a Run ${r}/3 DONE (I6 violations: ${res.i6.totalViolations}) ---`);
      }
      writeFileSync(resolve(RAW_DIR, 'g5a.json'), JSON.stringify(g5aRuns, null, 2));
    }

    // 2. G5b: 3 lần chạy x 4 cặp tranh chấp x 100 lần
    if (force || !existsSync(resolve(RAW_DIR, 'g5b.json'))) {
      console.error('\n=== [2/6] Running G5b (3 runs x 4 race pairs x 100) ===');
      const g5bRuns = [];
      for (let r = 1; r <= 3; r++) {
        console.error(`--- G5b Run ${r}/3 ---`);
        compose('down -v --remove-orphans');
        compose('up -d', {
          // Để thời hạn mặc định 30s lúc khởi tạo đủ 100 bản ghi, sau đó script dời chính xác mốc due_date / expires_at vào cửa sổ tranh chấp +-50ms
          INVOICE_DUE_MS: '30000',
          OFFER_TTL_MS: '30000',
          SETTLEMENT_POLL_MS: '50',
          CRASH_POINT: '',
        });
        const res = runNodeJson('eval/gp5/run-g5b.mjs');
        g5bRuns.push(res);
        console.error(`--- G5b Run ${r}/3 DONE ---`);
      }
      writeFileSync(resolve(RAW_DIR, 'g5b.json'), JSON.stringify(g5bRuns, null, 2));
    }

    // 3. G5d: 3 lần chạy x 2 bản sao backend x 100 phiên hết giờ cùng lúc
    if (force || !existsSync(resolve(RAW_DIR, 'g5d.json'))) {
      console.error('\n=== [3/6] Running G5d (3 runs x 2 replicas x 100 auctions) ===');
      const g5dRuns = [];
      for (let r = 1; r <= 3; r++) {
        console.error(`--- G5d Run ${r}/3 ---`);
        compose('--profile multi down -v --remove-orphans');
        compose('up -d postgres redis');
        await sleep(3_000);
        compose('--profile multi up -d backend backend-replica', {
          INVOICE_DUE_MS: '10000',
          OFFER_TTL_MS: '5000',
          SETTLEMENT_POLL_MS: '5000',
          CRASH_POINT: '',
        });
        const res = runNodeJson('eval/gp5/run-g5c-d-e.mjs', ['--mode=g5d']);
        g5dRuns.push(res);
        console.error(`--- G5d Run ${r}/3 DONE ---`);
      }
      writeFileSync(resolve(RAW_DIR, 'g5d.json'), JSON.stringify(g5dRuns, null, 2));
    }

    // 3b. G5d bổ sung (kiểm chứng điều kiện gãy khi chu kỳ quét của 2 replica giao nhau, SETTLEMENT_POLL_MS=500ms)
    if (force || !existsSync(resolve(RAW_DIR, 'g5d_overlap.json'))) {
      console.error('\n=== [3b/6] Running G5d-Overlap (2 replicas, SETTLEMENT_POLL_MS=500ms) ===');
      compose('--profile multi down -v --remove-orphans');
      compose('up -d postgres redis');
      await sleep(3_000);
      compose('--profile multi up -d backend backend-replica', {
        INVOICE_DUE_MS: '30000',
        OFFER_TTL_MS: '30000',
        SETTLEMENT_POLL_MS: '500',
        CRASH_POINT: '',
      });
      const resOverlap = runNodeJson('eval/gp5/run-g5c-d-e.mjs', ['--mode=g5d']);
      writeFileSync(resolve(RAW_DIR, 'g5d_overlap.json'), JSON.stringify(resOverlap, null, 2));
      console.error('--- G5d-Overlap DONE ---');
    }

    // 4. G5e: 3 lần chạy x 1 bản backend x 100 phiên hết giờ cùng lúc (SETTLEMENT_POLL_MS=5000)
    if (force || !existsSync(resolve(RAW_DIR, 'g5e.json'))) {
      console.error('\n=== [4/6] Running G5e (3 runs x 1 replica x 100 auctions) ===');
      const g5eRuns = [];
      for (let r = 1; r <= 3; r++) {
        console.error(`--- G5e Run ${r}/3 ---`);
        compose('--profile multi down -v --remove-orphans');
        compose('up -d', {
          INVOICE_DUE_MS: '10000',
          OFFER_TTL_MS: '5000',
          SETTLEMENT_POLL_MS: '5000',
          CRASH_POINT: '',
        });
        const res = runNodeJson('eval/gp5/run-g5c-d-e.mjs', ['--mode=g5e']);
        g5eRuns.push(res);
        console.error(`--- G5e Run ${r}/3 DONE (maxLatencyMs: ${res.maxLatencyMs}) ---`);
      }
      writeFileSync(resolve(RAW_DIR, 'g5e.json'), JSON.stringify(g5eRuns, null, 2));
    }

    // 5. G5c: CRASH_POINT=saga_before_commit x 50 lần tự khởi động lại
    if (force || !existsSync(resolve(RAW_DIR, 'g5c.json'))) {
      console.error('\n=== [5/6] Running G5c (50 crash-before-commit & auto-restart) ===');
      compose('--profile multi down -v --remove-orphans');
      compose('up -d', {
        // Giữ thời hạn hóa đơn mặc định (3 ngày) để các phiên của vòng trước không tự quá hạn và kích hoạt crash phụ giữa vòng sau
        INVOICE_DUE_MS: '259200000',
        OFFER_TTL_MS: '86400000',
        SETTLEMENT_POLL_MS: '800',
        CRASH_POINT: 'saga_before_commit',
        CRASH_FLUSH_MS: '25',
      });
      const g5cRes = runNodeJson('eval/gp5/run-g5c-d-e.mjs', ['--mode=g5c']);
      writeFileSync(resolve(RAW_DIR, 'g5c.json'), JSON.stringify(g5cRes, null, 2));
      console.error(`--- G5c DONE (phantoms: ${g5cRes.phantomNotifications}/50) ---`);
    }

    // 6. Security B1-B9
    if (force || !existsSync(resolve(RAW_DIR, 'security_b1_b9.json'))) {
      console.error('\n=== [6/6] Running Security Suite B1-B9 ===');
      compose('--profile multi down -v --remove-orphans');
      compose('up -d', {
        INVOICE_DUE_MS: '10000',
        OFFER_TTL_MS: '5000',
        SETTLEMENT_POLL_MS: '500',
        CRASH_POINT: '',
      });
      const secRes = runNodeJson('eval/security/run-b1-b9.mjs');
      writeFileSync(resolve(RAW_DIR, 'security_b1_b9.json'), JSON.stringify(secRes, null, 2));
      console.error('--- Security B1-B9 DONE ---');
    }

    console.error('\n=== ALL EXPERIMENTS COMPLETED SUCCESSFULLY ===');
  } finally {
    console.error('\nCleaning up isolated evaluation containers & volumes...');
    try {
      compose('--profile multi down -v --remove-orphans');
    } catch {
      // ignore cleanup errors
    }
  }
}

main().catch((err) => {
  console.error('Evaluation run failed:', err);
  process.exit(1);
});
