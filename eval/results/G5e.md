# Kết quả Thí nghiệm G5e: Thông lượng Đóng Phiên Hàng Loạt & Chi phí Tải nền (1 Replica)

*Người thực hiện: **MINH TRUONG** — Theo mục 2.5, 8.3 & 8.6 [`docs/evaluation_plan.md`](../../docs/evaluation_plan.md).*

---

## 1. Cấu hình đã chạy

* **Môi trường:** 1 container `backend` (`prod`, `1.0 CPU`, `512 MB RAM`), `postgres:15-alpine` (`1.0 CPU`, `512 MB RAM`), `redis:7-alpine` (`0.5 CPU`, `256 MB RAM`).
* **Cờ cấu hình:** `SETTLEMENT_POLL_MS=5000` (giữ nguyên mặc định 5 giây của hệ thống), `INVOICE_DUE_MS=10000`, `OFFER_TTL_MS=5000`.
* **Kích thích:**
  1. Đo tải nền DB (`pg_stat_database.xact_commit`) trong 15 giây hệ thống hoàn toàn rỗi trước khi tạo phiên.
  2. Khởi tạo **100 phiên đấu giá `ACTIVE`** (mỗi phiên có 2 người đặt cọc và 2 lượt đặt giá hợp lệ), đặt chung một mốc `end_time` để cả 100 phiên hết hạn tại cùng một thời điểm.
* **Ngưỡng đạt:** Thời gian từ `endTime` đến khi toàn bộ 100 hóa đơn được tạo **không quá 10 giây ($10.000\text{ ms}$)**; bất biến `I6 = 0`.
* **Số lần lặp:** 3 lần độc lập (`down -v`). Dữ liệu gốc tại [`eval/results/raw/g5e.json`](raw/g5e.json).

---

## 2. Dự đoán đã khóa trước khi chạy

Trích từ [`predictions_locked.md`](predictions_locked.md):
* 1 replica backend chốt 100 phiên hết giờ cùng lúc với `SETTLEMENT_POLL_MS=5000`: Dù xử lý tuần tự qua vòng `for`, 100 giao dịch cục bộ trên Postgres hoàn tất trong ~0,5–2 giây cộng với độ trễ chờ chu kỳ quét tối đa 5 giây → tổng thời gian từ `endTime` đến khi có đủ 100 hóa đơn nằm dưới ngưỡng **10 giây** (~5–7 giây). Tải nền của riêng Saga khi rỗi khoảng ~0,6 truy vấn/giây (3 cron / 5s).

---

## 3. Bảng số đo từng lần chạy

| Chỉ số đo | Lần 1 | Lần 2 | Lần 3 | Trung vị | Min – Max | Ngưỡng |
|---|---:|---:|---:|---:|---:|---:|
| Số hóa đơn tạo thành công / Tổng phiên | 100 / 100 | 100 / 100 | 100 / 100 | **100 / 100** | 100 – 100 | 100 / 100 |
| Độ trễ hóa đơn đầu tiên (`minLatencyMs`) | 3.396 ms | 3.647 ms | 3.902 ms | **3.647 ms** | 3.396 – 3.902 ms | — |
| Độ trễ trung vị (`medianLatencyMs`) | 4.192 ms | 4.346 ms | 4.481 ms | **4.346 ms** | 4.192 – 4.481 ms | — |
| Độ trễ `p95` (`p95LatencyMs`) | 4.752 ms | 4.917 ms | 4.979 ms | **4.917 ms** | 4.752 – 4.979 ms | $\le$ 10.000 ms |
| Độ trễ hóa đơn thứ 100 (`maxLatencyMs`) | 4.814 ms | 4.976 ms | 5.034 ms | **4.976 ms** | 4.814 – 5.034 ms | **$\le$ 10.000 ms** |
| Thời gian xử lý tuần tự cả lô 100 phiên (`batchSpan`) | 1.418 ms | 1.330 ms | 1.132 ms | **1.330 ms** | 1.132 – 1.418 ms | (~13,3 ms/phiên) |
| Tải nền tổng trên DB khi rỗi (`xact_commit/s`) | 6,87 tx/s | 6,93 tx/s | 7,13 tx/s | **6,93 tx/s** | 6,87 – 7,13 tx/s | Ghi nhận |
| Trong đó: tải nền của riêng 3 cron Saga (`5s`) | 0,60 q/s | 0,60 q/s | 0,60 q/s | **0,60 q/s** | — | (Outbox 200ms $\approx$ 5 tx/s) |
| Vi phạm bất biến `I6` | **0** | **0** | **0** | **0** | 0 – 0 | **0** |

---

## 4. Phân tích Chi phí & Điểm gãy (Breaking Point)

1. **Cấu thành độ trễ đóng phiên:** Độ trễ `maxLatencyMs` ($\approx 4,98\text{s}$) gồm hai phần cộng tuyến tính:
   $$T_{\text{total}}(N) = T_{\text{poll\_wait}} + N \times T_{\text{settle\_1\_auction}}$$
   Trong đó $T_{\text{poll\_wait}} \in [0, 5.000]\text{ ms}$ và $T_{\text{settle\_1\_auction}} \approx 13,3\text{ ms}$ (mỗi phiên mở 1 SQL transaction riêng trong vòng lặp `for (const auction of expiredAuctions)` tại `settlements.service.ts:74`).
2. **Điểm gãy theo quy mô ($N$ phiên kết thúc cùng một mốc giờ chẵn như 21:00:00):**
   * Trong trường hợp xấu nhất ($T_{\text{poll\_wait}} \approx 5.000\text{ ms}$), ngưỡng 10 giây sẽ bị vượt khi $N \times 13,3\text{ ms} > 5.000\text{ ms} \Rightarrow \mathbf{N \approx 375\text{ phiên}}$ hết hạn cùng một giây.
   * Kể cả khi quét trúng ngay tức thì ($T_{\text{poll\_wait}} = 0$), hệ thống vượt ngưỡng 10 giây ở $\mathbf{N \approx 750\text{ phiên}}$.
3. **Chi phí tải nền:** Riêng 3 tiến trình cron của `SettlementsService` chỉ đóng góp $0,6\text{ SELECT/s}$ (chiếm $< 9\%$ tổng giao dịch nền trên Postgres; phần lớn $\approx 5\text{ tx/s}$ đến từ `OutboxRelayService` quét mỗi `200ms` và `0,5\text{ tx/s}$ từ healthcheck `GET /api/v1/auctions` mỗi `2s`).

---

## 5. Đối chiếu Dự đoán & Kết luận (theo mục 2.4)

* **Kiểm chứng dự đoán:** **Đúng** (cả thời gian xử lý lô 1,13–1,42 giây, tổng độ trễ ~4,8–5,0 giây dưới ngưỡng 10 giây, và mức tải nền).
* **Kết luận kịch bản `G5e`:** **ĐẠT** (ở quy mô yêu cầu 100 phiên hết giờ đồng thời, `maxLatencyMs` trung vị đạt `4.976 ms < 10.000 ms`, `I6 = 0`; bắt đầu gãy ngưỡng 10 giây nếu có trên ~375–750 phiên kết thúc tại cùng một mốc giây).
