# Báo cáo đánh giá – G4e (Cache-Aside dưới tải đọc danh sách và lịch sử bid)

## 1. Mục tiêu

- **Kịch bản:** G4e (`docs/evaluation_plan.md` mục 7.2)
- **Mẫu kiến trúc:** GP4 – Cache-Aside (`GET /api/v1/auctions/:id` có cache Redis; `GET /api/v1/auctions` và `GET /api/v1/auctions/:id/bids` không có cache)
- **Thuộc tính chất lượng:** Hiệu năng đọc khi có 1.000 người xem đồng thời (`INCLUDE_LIST=true`, `INCLUDE_HISTORY=true`)
- **Ngưỡng đạt:** `p95` của `GET /api/v1/auctions` và `GET /api/v1/auctions/:id/bids` dưới **100 ms**; `system_errors < 1%`; I1–I5 không vi phạm.

## 2. Dự đoán khóa trước (`predictions_system_locked.md`)

- **Kết quả dự kiến:** **Chưa đạt** cho `GET /auctions` và/hoặc `GET /auctions/:id/bids` khi có 1.000 người xem đồng thời (p95 có thể vượt 100 ms).
- **Lý do:** Hai endpoint này chưa đi qua Redis Cache-Aside mà truy vấn trực tiếp PostgreSQL (có JOIN/sắp xếp) trong giới hạn container backend `1 CPU / 512 MB`.

## 3. Môi trường kiểm thử

- **Nhánh / cấu hình:** `ly`, `eval/docker-compose.eval.yml` (`target: prod`)
- **Công cụ:** `grafana/k6` (Docker), `eval/system/http-load.js`, `eval/common/collect-metrics.ps1`, `eval/system/check-invariants.mjs`
- **Giới hạn container:** Backend `1.0 CPU / 512 MB`, PostgreSQL `1.0 CPU / 512 MB`, Redis `0.5 CPU / 256 MB`
- **Cờ kiến trúc:** `BID_LOCK_MODE=optimistic`, `IDEMPOTENCY_ENABLED=true`, `EVENT_PUBLISH_MODE=outbox`, `CACHE_ENABLED=true`, `EVAL_METRICS_ENABLED=true`

## 4. Tải thí nghiệm

- **Số người xem HTTP (`VIEWERS`):** 1.000 VU (`READ_INTERVAL=5s`, `INCLUDE_LIST=true`, `INCLUDE_HISTORY=true`)
- **Tốc độ đặt giá (`BID_RATE`):** 10 req/s (100 tài khoản đã đặt cọc)
- **Khởi động (`warmup`):** 30 giây (200 viewers, 5 bid/s)
- **Thời gian đo:** 60 giây + 10 giây ramp-up
- **Số lần chạy:** 3 lượt độc lập (`down -v` trước mỗi lượt)

## 5. Kết quả đo (3 lượt)

| Thước đo | Lượt 1 | Lượt 2 | Lượt 3 | Trung vị | Min | Max | Ngưỡng | Đánh giá |
|---|---:|---:|---:|---:|---:|---:|---|---|
| `GET /auctions` (`auction_list_latency` p95, ms) | 14.998,88 | 14.999,00 | 14.999,05 | **14.999,00** | 14.998,88 | 14.999,05 | < 100 ms | Vượt ngưỡng (timeout 15s) |
| `GET /auctions/:id/bids` (`bid_history_latency` p95, ms) | 11.904,44 | 7.839,85 | 11.897,72 | **11.897,72** | 7.839,85 | 11.904,44 | < 100 ms | Vượt ngưỡng |
| `GET /auctions/:id` (`auction_detail_latency` p95, ms) | 13.970,02 | 13.960,44 | 13.986,71 | **13.970,02** | 13.960,44 | 13.986,71 | < 100 ms | Bị kéo sập theo CPU |
| `viewer_read_latency` tổng p95 (ms) | 14.998,28 | 14.998,45 | 14.998,62 | **14.998,45** | 14.998,28 | 14.998,62 | < 100 ms | Vượt ngưỡng |
| `bid_latency` p95 (ms) | 7.011,15 | 6.276,78 | 6.661,24 | **6.661,24** | 6.276,78 | 7.011,15 | < 300 ms | Vượt ngưỡng |
| `system_errors` (5xx / timeout %) | 18,11% | 18,69% | 20,03% | **18,69%** | 18,11% | 20,03% | < 1% | Vượt ngưỡng |
| Bid thành công (`bid_accepted` / `bid_attempts`) | 25 / 324 | 24 / 339 | 22 / 325 | **24 / 325** | 22 | 25 | Ghi nhận | Giảm mạnh |
| Backend CPU avg / max (%) | 100,54 / 107,67 | 98,15 / 105,94 | 101,47 / 109,01 | **100,54 / 107,67** | 98,15 | 109,01 | — | Bão hòa 1.0 CPU |
| Postgres max connections | 11 | 11 | 11 | **11** | 11 | 11 | — | Không cạn pool |
| Redis cache hit trung bình (%) | 73,87% | 73,66% | 73,32% | **73,66%** | 73,32% | 73,87% | — | — |

*Lưu ý về Event Loop Lag trong G4e:* Endpoint `GET /api/v1/health/metrics` trong `collect-metrics.ps1` (timeout 3 giây) cũng bị timeout ở cả 3 lượt vì CPU backend chạm trần ~100–109% suốt thời gian đo (`eventLoopLag` ghi nhận `null` — chính là hệ quả trực tiếp của tình trạng nghẽn event loop/CPU).

## 6. Kiểm tra bất biến CSDL (`I1`–`I5`)

| Bất biến | Lượt 1 | Lượt 2 | Lượt 3 | Ghi chú |
|---|---:|---:|---:|---|
| I1 (`>1 VALID bid`) | 0 | 0 | 0 | Đạt |
| I2 (`price/leader mismatch`) | 0 | 0 | 0 | Đạt |
| I4 (`bid <-> outbox mismatch`) | 0 | 0 | 0 | Đạt |
| I5 (`outbox PENDING`) | 0 | 0 | 0 | Đạt |
| I5 (`cache version mismatch`) | 0 | 0 | 0 | Đạt (`version DB = version Redis`) |
| I3 (`bid_count` thô vs `bid_accepted`) | *175 (warmup)* | *167 (warmup)* | *176 (warmup)* | Ở thời điểm chạy G4e, `check-invariants.mjs` chưa trừ số bid phát sinh trong 30s warmup (`--baseline-bids` được bổ sung ngay sau G4e). Không có sai lệch ngoài warmup. |

## 7. Minh chứng thô

- Summary tổng hợp: [G4e-run1-summary.json](raw/G4e-run1-summary.json), [G4e-run2-summary.json](raw/G4e-run2-summary.json), [G4e-run3-summary.json](raw/G4e-run3-summary.json)
- Script chạy: [run-eval.mjs](../system/run-eval.mjs), [http-load.js](../system/http-load.js)

## 8. Phân tích & Kết luận

- **So với dự đoán:** Khớp **100%** với dự đoán đã khóa trước (`predictions_system_locked.md`).
- **Nguyên nhân gốc rễ:** Khi bật `INCLUDE_LIST=true` và `INCLUDE_HISTORY=true`, mỗi vòng lặp 5 giây của 1.000 người xem đều đánh thẳng xuống PostgreSQL qua `GET /auctions` và `GET /auctions/:id/bids`. Việc serialize JSON danh sách/lịch sử và truy vấn SQL lặp lại làm backend `1.0 CPU` bão hòa hoàn toàn (~100–109%), dẫn tới nghẽn luôn cả endpoint vốn đã cache (`GET /auctions/:id` p95 ~13,97s) và luồng đặt giá (`bid_latency` p95 ~6,66s), gây timeout 15 giây cho ~18–20% request.
- **Kết luận theo mục 2.4:** **Chưa đạt** (cần bổ sung Redis Cache-Aside hoặc cache ngắn hạn cho `GET /auctions` và `GET /auctions/:id/bids`, hoặc phân trang/giới hạn tần suất làm mới trên frontend).
