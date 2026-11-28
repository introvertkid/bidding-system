/**
 * Cờ cấu hình chỉ dùng cho thí nghiệm đánh giá (docs/evaluation_plan.md mục 2.2).
 * Không đặt biến nào thì hệ thống chạy đúng như hiện tại.
 * Đọc process.env lúc gọi để test bật/tắt được mà không phải dựng lại module.
 */
export const evalFlags = {
  /** optimistic (mặc định): kiểm tra version. pessimistic: SELECT ... FOR UPDATE trên hàng auctions */
  bidLockMode: (): 'optimistic' | 'pessimistic' =>
    process.env.BID_LOCK_MODE === 'pessimistic' ? 'pessimistic' : 'optimistic',

  idempotencyEnabled: (): boolean =>
    process.env.IDEMPOTENCY_ENABLED !== 'false',

  /** outbox (mặc định): ghi outbox cùng transaction. direct: queue.add ngay sau commit */
  eventPublishMode: (): 'outbox' | 'direct' =>
    process.env.EVENT_PUBLISH_MODE === 'direct' ? 'direct' : 'outbox',

  cacheEnabled: (): boolean => process.env.CACHE_ENABLED !== 'false',

  crashAfterBidCommit: (): boolean =>
    process.env.CRASH_POINT === 'after_bid_commit',

  /** Worker ngủ thêm trước khi xử lý job; EVAL_WORKER_DELAY_RATIO (0..1) chọn một phần job */
  workerDelayMs: (): number => Number(process.env.EVAL_WORKER_DELAY_MS) || 0,
  workerDelayRatio: (): number => {
    const ratio = Number(process.env.EVAL_WORKER_DELAY_RATIO);
    return Number.isFinite(ratio) && ratio >= 0 && ratio <= 1 ? ratio : 1;
  },

  /** Worker ghi bidId của mỗi job đã xử lý vào bảng eval_processed_events */
  recordProcessedEvents: (): boolean =>
    process.env.EVAL_RECORD_PROCESSED === 'true',
};

/** Thoát process ngay, chờ một chút cho log kịp ghi ra */
export async function crashNow(point: string): Promise<never> {
  console.error(`[EVAL CRASH_POINT=${point}] Thoát tiến trình`);
  await new Promise((resolve) => setTimeout(resolve, 25));
  process.exit(1);
}
