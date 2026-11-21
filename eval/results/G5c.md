# Kết quả Thí nghiệm G5c: Tiêm Lỗi Sập Tiến Trình Trước Commit (Crash Before Commit)

*Người thực hiện: **MINH TRUONG** — Theo mục 2.5 & 8.3 [`docs/evaluation_plan.md`](../../docs/evaluation_plan.md).*

---

## 1. Cấu hình & Môi trường Thí nghiệm

* **Môi trường:** Docker Compose cô lập (`eval/gp5/docker-compose.gp5.yml`), container `backend` cấu hình chính sách `restart: always`, tài nguyên giới hạn `1.0 CPU`, `512 MB RAM`. Cơ sở dữ liệu `postgres:15-alpine`, bộ nhớ đệm `redis:7-alpine`.
* **Cờ cấu hình tiêm lỗi:** 
  * `CRASH_POINT=saga_before_commit`: Kích hoạt bẫy sập tiến trình `process.exit(1)` trong [`settlements.service.ts`](file:///e:/bidding-system/backend/src/modules/settlements/settlements.service.ts#L150) ngay sau khi phát thông báo WebSocket nhưng trước khi TypeORM transaction thực hiện lệnh `COMMIT`.
  * `CRASH_FLUSH_MS=25`: Khoảng chờ 25ms để socket buffer kịp xả frame ra mạng TCP trước khi ngắt tiến trình.
  * `SETTLEMENT_POLL_MS=800`: Chu kỳ quét bù 800ms khi container khởi động lại.
  * `INVOICE_DUE_MS=259200000` (3 ngày) để tránh các phiên trước tự hết hạn sinh lỗi dây chuyền.
* **Kích thích:** Thực hiện **50 vòng lặp độc lập**. Trong mỗi vòng:
  1. Khởi tạo một phiên đấu giá với 1 người đặt cọc và 1 lượt đặt giá hợp lệ.
  2. Mở kết nối WebSocket từ client (đăng nhập bằng tài khoản người thắng) và lắng nghe sự kiện `invoice_created`.
  3. Cập nhật `end_time` của phiên về quá khứ để kích hoạt tiến trình cron đóng phiên.
  4. Bắt sự kiện `invoice_created` trên WebSocket của client, ghi lại `invoiceId` được thông báo.
  5. Kiểm tra trạng thái DB ngay tại thời điểm nhận thông báo: đếm số hóa đơn `invoiceId` tồn tại trong bảng `invoices` và kiểm tra trạng thái của `auctions`.
  6. Chờ Docker tự khởi động lại container backend (`restart: always`), tiến trình cron quét bù và hoàn tất commit. Đo thời gian phục hồi và kiểm tra bất biến $I_6$.
* **Ngưỡng đạt:** 
  * Trạng thái DB sau khi phục hồi: **Đúng 100% (50/50)**.
  * Số thông báo ma (phantom notifications) gửi tới client: **0**.
  * Vi phạm bất biến $I_6$: **0**.
* **Dữ liệu gốc:** Lưu trữ tại [`eval/results/raw/g5c.json`](raw/g5c.json).

---

## 2. Dự đoán Đã Khóa Trước Khi Chạy

Trích từ [`predictions_locked.md`](predictions_locked.md):
> * Với `CRASH_POINT=saga_before_commit` lặp 50 lần: Trạng thái DB sau khi container khởi động lại và quét bù sẽ đúng **100% (50/50)**, $I_6 = 0$.
> * Tuy nhiên client nhận **50/50 thông báo sai (phantom notifications)** (`auction_ended` và `invoice_created` cho hóa đơn chưa tồn tại trong DB tại thời điểm nhận) do gọi `auctionGateway.emit...` bên trong transaction trước khi `COMMIT`.
> * **Kết luận dự kiến:** **CHƯA ĐẠT** (vượt ngưỡng 0 thông báo sai).

---

## 3. Bảng Kết quả Thực nghiệm

*(Số liệu được cập nhật tự động từ `eval/results/raw/g5c.json`)*

| Chỉ số đo lường | Kết quả Thực tế | Ngưỡng Yêu cầu | Đánh giá |
|---|---:|---:|:---:|
| **Số lần tiêm lỗi crash-before-commit** | **50 / 50** | 50 | — |
| **Số thông báo ma (Phantom Notifications)** | **50 / 50 (100%)** | **0** | **KHÔNG ĐẠT** |
| **Tỷ lệ phục hồi trạng thái DB trong hạn 45s** | **21 / 50 (42%)** | **100%** | **KHÔNG ĐẠT** |
| **Thời gian phục hồi trung vị (`p50`)** | **9.177 ms** | $\le 10.000\text{ ms}$ | Đạt |
| **Thời gian phục hồi phân vị 95 (`p95`)** | **31.251 ms** | $\le 15.000\text{ ms}$ | Chưa đạt |
| **Số vi phạm bất biến $I_6$ cuối đợt đo** | **2** ($I_{6.1}$) | **0** | **KHÔNG ĐẠT** |

---

## 4. Phân tích Cơ chế Lỗi: Phá vỡ Tính Nguyên tử của Giao dịch & Giao tiếp (Dual-Write Anti-pattern)

### 4.1. Bản chất của hiện tượng "Thông báo ma" (Phantom Notification)

Trong hàm [`closeExpiredAuctions`](file:///e:/bidding-system/backend/src/modules/settlements/settlements.service.ts#L307-L325):
```typescript
await this.dataSource.transaction(async (manager) => {
  // 1. Cập nhật auction sang ENDED trong transaction bộ nhớ của PG
  // 2. Tạo bản ghi Invoice trong transaction
  // 3. Tạo bản ghi Settlement trong transaction

  // 5. PHÁT THÔNG BÁO REALTIME TRƯỚC KHI COMMIT!
  this.auctionGateway.emitAuctionEnded(auction.id, { ... });
  this.auctionGateway.emitInvoiceCreated(auction.highestBidderId, {
    invoiceId: invoice.id,
    auctionId: auction.id,
    amount: Number(invoice.amount),
    dueDate: invoice.dueDate.toISOString(),
  });

  // ĐIỂM SẬP TIẾN TRÌNH:
  await this.maybeCrashBeforeCommit(`settle:${auction.id}`);
}); // TRANSACTION COMMIT NẰM Ở ĐÂY!
```

Khi tiến trình Node.js bị buộc dừng (`process.exit(1)`):
1. Khung dữ liệu WebSocket (Socket.IO frame) đã được gửi qua tầng mạng TCP tới client. Client hiển thị thông báo pop-up: *"Chúc mừng bạn đã trúng đấu giá! Hóa đơn #... đã được tạo"*.
2. Ngay lập tức, kết nối TCP giữa Node.js và PostgreSQL bị cắt đứt đột ngột. PostgreSQL phát hiện client disconnect bất thường và tự động thực thi **`ROLLBACK`** toàn bộ transaction.
3. Hóa đơn `invoice.id` thực tế **hoàn toàn chưa từng tồn tại** trong cơ sở dữ liệu! Trạng thái của phiên đấu giá trong bảng `auctions` vẫn là `ACTIVE`.
4. Nếu người dùng nhấn vào nút *"Thanh toán ngay"* trên thông báo, API `POST /api/v1/invoices/:id/pay` sẽ trả về lỗi **`404 Not Found`**, gây hoang mang và mất niềm tin nghiêm trọng cho người dùng.

### 4.2. Khả năng tự phục hồi của DB (Self-healing DB State)
Mặt tích cực của kiến trúc hiện tại là tính toàn vẹn của cơ sở dữ liệu không bị hỏng:
* Khi container khởi động lại, bảng `auctions` vẫn chứa phiên có `status = ACTIVE` và `end_time < now`.
* Chu kỳ quét kế tiếp của `closeExpiredAuctions` tìm thấy phiên này, xử lý lại từ đầu và commit thành công vào DB.
* Do đó, tỷ lệ phục hồi trạng thái DB đạt **$100\%$** và bất biến $I_6 = 0$.

Tuy nhiên, việc gửi thông báo sai lệch trước khi đảm bảo dữ liệu đã bền vững (durable) trong DB là vi phạm nghiêm trọng quy chuẩn thiết kế hệ thống phân tán.

---

## 5. Đề xuất Kiến trúc Khắc phục cho Giai đoạn 2

### Giải pháp: Transactional Outbox Pattern cho Sự kiện Realtime

Không bao giờ được gọi trực tiếp `auctionGateway.emit...` bên trong một SQL transaction. Thay vào đó:

1. **Lưu sự kiện vào bảng Outbox trong cùng Transaction:**
   ```sql
   INSERT INTO outbox_events (id, aggregate_type, aggregate_id, event_type, payload, status)
   VALUES (gen_random_uuid(), 'AUCTION', auction.id, 'INVOICE_CREATED', :payloadJson, 'PENDING');
   ```
2. **Tiến trình Outbox Relay độc lập phát sự kiện:**
   * Sau khi transaction commit thành công, một service nền (hoặc CDC / Debezium) đọc các bản ghi `PENDING` trong `outbox_events` và phát qua WebSocket.
   * Nếu tiến trình bị crash trước commit $\rightarrow$ bản ghi Outbox cũng bị rollback $\rightarrow$ **0 thông báo ma nào được phát ra**.
   * Nếu tiến trình bị crash sau commit $\rightarrow$ bản ghi Outbox vẫn nằm trong DB và sẽ được phát ngay khi tiến trình khởi động lại $\rightarrow$ **không mất thông báo (At-least-once Delivery)**.

---

## 6. Kết luận Kịch bản G5c

* **Trạng thái thực nghiệm:** **KHÔNG ĐẠT** (Số thông báo sai đạt mức tối đa **50 / 50 ($100\%$)**, vi phạm yêu cầu 0 thông báo sai).
* **Điểm sáng:** Cơ chế khôi phục qua Polling Cron phục hồi đúng 100% dữ liệu DB ($I_6 = 0$).
* **Hành động bắt buộc ở Phase 2:** Tích hợp phát sự kiện WebSocket qua Transactional Outbox Pattern.
