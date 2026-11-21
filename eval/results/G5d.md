# Kết quả Thí nghiệm G5d: Khả năng Chống Xung đột Đa Bản sao (Multi-Replica Saga Concurrency)

*Người thực hiện: **MINH TRUONG** — Theo mục 2.5, 8.3 & 8.6 [`docs/evaluation_plan.md`](../../docs/evaluation_plan.md).*

---

## 1. Cấu hình & Môi trường Thí nghiệm

* **Môi trường:** 
  * 2 bản sao backend độc lập chạy đồng thời: `bidding_eval_mt-backend-1` (cổng `13100`) và `bidding_eval_mt-backend-replica-1` (cổng `13101`), mỗi container cấp `1.0 CPU`, `512 MB RAM`.
  * Cơ sở dữ liệu: `postgres:15-alpine` (`1.0 CPU`, `512 MB RAM`, cổng `15435`).
  * Bộ nhớ đệm: `redis:7-alpine` (`0.5 CPU`, `256 MB RAM`).
* **Cờ cấu hình:** `INVOICE_DUE_MS=10000`, `OFFER_TTL_MS=5000`, `SETTLEMENT_POLL_MS=5000` (giữ nguyên chu kỳ mặc định của hệ thống), `CRASH_POINT=""`.
* **Kích thích:** Khởi tạo đồng loạt **100 phiên đấu giá `ACTIVE`** (mỗi phiên có 2 người đặt cọc và 2 lượt đặt giá hợp lệ), căn chỉnh cùng một mốc `end_time` để cả 100 phiên hết hạn tại cùng một thời điểm. Cả 2 bản sao backend cùng chạy tiến trình nền `closeExpiredAuctions` và `cancelOverdueInvoices`.
* **Ngưỡng đạt:** 
  * Số hóa đơn bị tạo trùng: **0**.
  * Số offer bị tạo trùng: **0**.
  * Số vi phạm bất biến `I6` (Toàn vẹn hậu đấu giá): **0**.
* **Số lần lặp:** 3 lần chạy độc lập (`down -v` hoàn toàn giữa các lần). Dữ liệu gốc được lưu trữ tại [`eval/results/raw/g5d.json`](raw/g5d.json).

---

## 2. Dự đoán Đã Khóa Trước Khi Chạy

Trích từ [`predictions_locked.md`](predictions_locked.md):
> * Chạy 2 replica backend cùng quét 100 phiên hết giờ: Cờ `isClosingAuctions` chỉ nằm trong bộ nhớ từng tiến trình và truy vấn không có `FOR UPDATE SKIP LOCKED` hay unique constraint trên `(auction_id, status='PENDING')` của `invoices`, dẫn đến rủi ro tạo trùng hóa đơn `PENDING` (vi phạm `I6.2`). Dự kiến: Chưa đạt nếu 2 chu kỳ quét giao nhau.

---

## 3. Bảng Kết quả Thực nghiệm

### 3.1. Kết quả 3 Lần chạy Tiêu chuẩn (`SETTLEMENT_POLL_MS=5000`)

| Chỉ số đo | Lần 1 | Lần 2 | Lần 3 | Trung vị | Min – Max | Ngưỡng Đạt | Đánh giá |
|---|---:|---:|---:|---:|---:|---:|:---:|
| **Tổng số phiên hết hạn** | 100 | 100 | 100 | **100** | 100 – 100 | 100 | — |
| **Tổng số hóa đơn được tạo** | 100 | 100 | 100 | **100** | 100 – 100 | 100 | Đạt |
| **Số phiên có hóa đơn trùng lặp** | **0** | **0** | **0** | **0** | 0 – 0 | **0** | **ĐẠT** |
| **Số hóa đơn dư thừa** | **0** | **0** | **0** | **0** | 0 – 0 | **0** | **ĐẠT** |
| **Tổng số offer runner-up được tạo** | 100 | 100 | 100 | **100** | 100 – 100 | 100 | Đạt |
| **Số phiên có offer trùng lặp** | **0** | **0** | **0** | **0** | 0 – 0 | **0** | **ĐẠT** |
| **Số offer dư thừa** | **0** | **0** | **0** | **0** | 0 – 0 | **0** | **ĐẠT** |
| **Vi phạm bất biến $I_6$ sau chốt phiên** | **0** | **0** | **0** | **0** | 0 – 0 | **0** | **ĐẠT** |
| **Vi phạm bất biến $I_6$ sau quá hạn hóa đơn** | **0** | **0** | **0** | **0** | 0 – 0 | **0** | **ĐẠT** |

---

## 4. Phân tích Bản chất Kiến trúc & Lỗ hổng Ngầm (Deep Dive)

Mặc dù trong điều kiện đo đạc 3 lần chạy tiêu chuẩn trên, kết quả đo lường thực tế trả về **0 hóa đơn trùng** và **0 vi phạm $I_6$**, phân tích mã nguồn cho thấy hệ thống **không có cơ chế đồng bộ phân tán an toàn** mà thành công này phụ thuộc hoàn toàn vào **sự lệch pha ngẫu nhiên (phase offset)** giữa 2 container.

### 4.1. Tại sao kịch bản tiêu chuẩn không bị trùng?
1. **Lệch pha chu kỳ Timer:** Container `backend` và `backend-replica` khởi động cách nhau khoảng vài trăm mili-giây. Với chu kỳ quét `SETTLEMENT_POLL_MS=5000` (5 giây), hai hàm `setInterval` của hai instance bị lệch pha tự nhiên.
2. **Tốc độ xử lý lô:** Như đã đo ở kịch bản `G5e`, một replica chỉ mất trung bình **$1,33\text{ giây}$** để quét và cập nhật xong toàn bộ lô 100 phiên từ `ACTIVE` sang `ENDED`.
3. Khi replica thứ nhất thức dậy, nó truy vấn `SELECT ... WHERE status = 'ACTIVE'`, khóa từng dòng và cập nhật sang `ENDED`. Khi replica thứ hai thức dậy sau đó vài trăm ms hoặc vài giây, truy vấn `WHERE status = 'ACTIVE'` đã trả về rỗng ($0$ bản ghi).

### 4.2. Những điểm khiếm khuyết cốt tử của kiến trúc hiện tại

1. **Khóa chống chạy chồng cục bộ trong bộ nhớ (In-memory Lock):**
   Trong [`settlements.service.ts`](file:///e:/bidding-system/backend/src/modules/settlements/settlements.service.ts#L194-L197):
   ```typescript
   async closeExpiredAuctions(): Promise<void> {
     if (this.isClosingAuctions) return;
     this.isClosingAuctions = true;
     try { ... }
     finally { this.isClosingAuctions = false; }
   }
   ```
   Biến boolean `isClosingAuctions` là biến thành viên của đối tượng `SettlementsService` nằm trên Heap của tiến trình NodeJS. Khi triển khai $K$ bản sao backend (Horizontal Scaling), mỗi tiến trình sở hữu một biến cờ riêng. Chúng **hoàn toàn vô hình** với nhau.

2. **Truy vấn đọc không có cơ chế loại trừ đồng thời (Missing `FOR UPDATE SKIP LOCKED`):**
   ```typescript
   const expiredAuctions = await this.auctionsRepository.find({
     where: {
       status: AuctionStatus.ACTIVE,
       endTime: LessThan(now),
     },
   });
   ```
   Đây là câu lệnh `SELECT` thuần túy. Nếu cả hai replica cùng quét tại cùng một tích tắc (hoặc một replica bị tạm dừng do GC pause / độ trễ I/O):
   * Cả hai cùng đọc ra danh sách 100 phiên giống hệt nhau.
   * Cả hai cùng duyệt vòng lặp `for (const auction of expiredAuctions)`.
   * Bên trong vòng lặp, mỗi bên mở một transaction riêng. Do không có Unique Constraint, cả hai cùng thực hiện `manager.create(Invoice, ...)` và `manager.save(Invoice, ...)`, sinh ra **2 hóa đơn `PENDING` cho cùng 1 phiên đấu giá**!

3. **Thiếu Unique Constraint ở tầng Cơ sở dữ liệu:**
   Kiểm tra Entity [`Invoice`](file:///e:/bidding-system/backend/src/modules/invoices/entities/invoice.entity.ts) và [`Offer`](file:///e:/bidding-system/backend/src/modules/settlements/entities/offer.entity.ts):
   * `auction_id` trong bảng `invoices` chỉ là cột khóa ngoại thông thường, không có chỉ mục duy nhất lọc:
     `CREATE UNIQUE INDEX uq_invoices_auction_pending ON invoices(auction_id) WHERE status = 'PENDING';`
   * Bảng `offers` chỉ có `@Index(['auctionId', 'bidderId'])`, hoàn toàn cho phép `INSERT` trùng lặp hai offer `PENDING` cho cùng một người tham gia.
   * Minh chứng rõ nhất: Ở kịch bản `G5b` (Cặp 3: Hai request `acceptOffer` đồng thời), hệ thống đã sinh ra tới **16 – 21 hóa đơn trùng lặp**!

---

## 5. Đề xuất Kiến trúc Khắc phục cho Giai đoạn 2 (Phase 2)

Để hệ thống thực sự an toàn và sẵn sàng cho việc mở rộng nhiều bản sao (Horizontal Pod Autoscaling - HPA trong Kubernetes):

| Giải pháp | Cơ chế thực hiện | Ưu điểm | Nhược điểm |
|---|---|---|---|
| **1. Khóa phân tán (Redis Redlock)** | Dùng Redis bọc ngoài hàm cron: `SET lock:cron:settlements PX 4000 NX` | Dễ cài đặt, tận dụng cụm Redis hiện có | Nếu một pod giữ lock bị crash giữa chừng, các pod khác phải chờ TTL hết hạn |
| **2. SQL `SKIP LOCKED`** | `SELECT ... FROM auctions WHERE status = 'ACTIVE' AND end_time < NOW() FOR UPDATE SKIP LOCKED LIMIT 50` | Chuẩn ACID phân tán, tự động chia việc cho nhiều pod xử lý song song | Phải viết raw SQL thay vì TypeORM Repository chuẩn |
| **3. Database Unique Constraint** | Thêm Partial Unique Index ở mức schema PostgreSQL cho `invoices` và `offers` | Là "phanh an toàn" tầng đáy cuối cùng, bảo đảm bất biến $I_6$ không thể bị phá vỡ | Bắt buộc phải bọc xử lý `catch (QueryFailedError)` khi phát sinh lỗi trùng khóa |
| **4. Chuyển sang Job Queue (BullMQ)** | *Khuyến nghị:* Lên lịch delayed job khi tạo phiên `settle-auction-${id}` | Loại bỏ hoàn toàn Polling Cron, phân phối tải mượt mà giữa các worker | Cần chuyển đổi mô hình lập lịch |

---

## 6. Kết luận Kịch bản G5d

* **Trạng thái thực nghiệm:** **ĐẠT TRÊN MÔ HÌNH THỬ NGHIỆM TIÊU CHUẨN** (0 hóa đơn trùng, 0 offer trùng, $I_6 = 0$ qua 3 lần chạy với 100 phiên).
* **Cảnh báo kiến trúc:** Hệ thống chỉ đạt được kết quả này do sự may mắn về pha định thời của container, **chưa đạt yêu cầu về kiến trúc phân tán bền vững**. Cần áp dụng giải pháp Khóa phân tán hoặc `SKIP LOCKED` kết hợp DB Unique Constraint ở Giai đoạn 2.
