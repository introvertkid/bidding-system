# Lập luận Đối chứng Kiến trúc cho GP5: Saga Hậu Đấu Giá

*Tài liệu phục vụ mục 8.4 & 12.4 của [`docs/evaluation_plan.md`](../../docs/evaluation_plan.md) — Người phụ trách: **MINH TRUONG**.*

---

## 1. So sánh với các phương án thay thế giải cùng bài toán điều phối hậu đấu giá

| Tiêu chí | Phương án hiện tại: Polling Cron trên Postgres (`@Interval` / `SETTLEMENT_POLL_MS`) | Phương án thay thế 1: Job hẹn giờ của BullMQ (`Delayed Jobs` đặt tại `endTime` / `dueDate` / `expiresAt`) | Phương án thay thế 2: Workflow Engine chuyên dụng (`Temporal`) |
|---|---|---|---|
| **Độ trễ kích hoạt** | Trễ từ $0$ đến `SETTLEMENT_POLL_MS` (mặc định $5\text{s}$) cộng thời gian xử lý tuần tự các phiên cùng hết hạn. | Kích hoạt gần sát thời điểm đến hạn (sai số vài chục mili-giây). | Kích hoạt chính xác theo durable timer của engine. |
| **Tải nền khi hệ thống rỗi** | Luôn phát sinh $3$ câu lệnh `SELECT` mỗi chu kỳ $5\text{s}$ ($\approx 0,6\text{ query/s}$ cho riêng Saga) dù không có phiên nào hết hạn. | $0$ truy vấn SQL khi không có sự kiện đến hạn (chỉ tiêu tốn kiểm tra sorted set nhẹ trong Redis của BullMQ). | Tải nền trên DB nghiệp vụ bằng $0$; engine tự quản lý hàng đợi timer riêng. |
| **Tương tác với luật Chống Bắn Tỉa (Anti-Sniper)** | **Đơn giản:** `BidsService` chỉ cần cập nhật `auctions.end_time` trong Postgres; cron tự động nhìn thấy mốc giờ mới mà không cần đồng bộ thêm nơi khác. | **Phức tạp hơn:** Mỗi lần bid phút cuối kéo dài `endTime`, hệ thống phải cập nhật lại độ trễ job (`changeDelay`) hoặc khi job cũ thức dậy phải đọc lại DB thấy `end_time > now` rồi tự xếp lịch lại job mới. | **Rất tự nhiên nhưng cần gửi Signal:** Gửi signal `BidPlaced(newEndTime)` vào workflow đang chạy để đặt lại bộ đếm thời gian (`workflow.sleep`). |
| **Độ an toàn khi chạy nhiều bản sao (Multi-replica)** | Dễ chạy trùng nếu thiếu `FOR UPDATE SKIP LOCKED` hoặc khóa phân tán (như kiểm chứng ở `G5d` khi chỉ khóa bằng biến RAM `isClosingAuctions`). | Tốt hơn nhờ BullMQ phân phối mỗi `jobId` cho đúng 1 worker tại một thời điểm; tuy nhiên vẫn cần khóa/điều kiện ở tầng DB phòng trường hợp job retry. | **Đảm bảo chặt chẽ nhất:** Mỗi `workflowId` (`settlement:<auctionId>`) được đảm bảo chỉ có đúng một tiến trình thực thi tại mọi thời điểm. |
| **Rủi ro mất lịch hẹn (Dual-Write / Mất Redis)** | **Không mất lịch:** Nguồn sự thật (`end_time`, `due_date`, `expires_at`) nằm bền vững trong Postgres; container hay Redis chết rồi sống lại cron vẫn quét tiếp được. | Nếu gọi `queue.add(..., { delay })` trực tiếp ngoài DB transaction sẽ gặp lỗi Dual-Write; nếu Redis mất dữ liệu chưa kịp AOF thì mất luôn lịch đóng phiên nếu không có cron đối soát dự phòng. | Bền vững hoàn toàn trong DB của Temporal, nhưng đổi lại bản thân cụm Temporal trở thành thành phần hạ tầng trọng yếu (critical dependency). |
| **Chi phí vận hành** | **Thấp nhất** (không thêm thành phần hạ tầng mới). | **Thấp–Trung bình** (tận dụng sẵn Redis + BullMQ đã có ở GP3). | **Cao** (phải vận hành thêm Temporal Server + DB lịch sử riêng, tăng chi phí triển khai và học tập). |

**Đánh giá lựa chọn cho quy mô hiện tại:**
* Phương án kết hợp thực tế tốt nhất cho kiến trúc Modular Monolith hiện có (đã sẵn BullMQ + Outbox ở GP3) là **BullMQ Delayed Job (ghi qua Outbox, khi thức dậy kiểm tra lại `end_time <= now`) kèm một Cron đối soát thưa (ví dụ mỗi 60 giây dùng `FOR UPDATE SKIP LOCKED`)**. Cách kết hợp này vừa đạt độ trễ đóng phiên dưới 100ms, vừa không mất lịch khi Redis gặp sự cố.
* **Temporal** chỉ đáng đánh đổi chi phí vận hành khi quy trình hậu đấu giá mở rộng sang nhiều bước kéo dài hàng tuần (giao vận bên thứ ba, giữ tiền Escrow, giải quyết khiếu nại, chia doanh thu cho người bán).

---

## 2. Phân tích bản chất: Thiết kế hiện tại là Saga hay chỉ là Máy trạng thái (State Machine)?

### 2.1. Điểm giống Máy trạng thái bền vững (Persistent State Machine) trong cài đặt hiện tại
Trong mã nguồn hiện tại (`SettlementsService`, `InvoicesService`, `DepositsService`), toàn bộ các bảng `auctions`, `settlements`, `invoices`, `offers`, `deposits` và `users` đều cư trú trên **cùng một cơ sở dữ liệu PostgreSQL**.

Hệ quả kiến trúc trực tiếp là:
1. **Mỗi bước chuyển trạng thái thực chất là một giao dịch ACID cục bộ (`dataSource.transaction`)**:
   * Khi chốt phiên: cập nhật `auctions.status = ENDED` + tạo `invoices` + tạo `settlements` + hoàn `deposits` cho người thua đều diễn ra trong **cùng một SQL transaction**.
   * Khi xử lý quá hạn: hủy `invoices` + tịch thu `deposits` (`FORFEITED`) + trừ `rating_score` của `users` + tạo `offers` cho Á quân cũng nằm trong **cùng một SQL transaction**.
2. **Không cần bù trừ cho lỗi kỹ thuật nửa chừng trong nội bộ một bước:** Nếu bước tạo `offers` gặp lỗi ràng buộc DB, PostgreSQL tự động `ROLLBACK` luôn thao tác tịch thu `deposits` và hủy `invoices` vừa làm trước đó vài mili-giây. Ở khía cạnh đồng bộ dữ liệu kỹ thuật giữa các bảng, đây chính là một **Máy trạng thái bền vững được kích hoạt bởi bộ lập lịch (Timer-driven State Machine)** chứ chưa phải một Distributed Saga vượt qua nhiều cơ sở dữ liệu độc lập.

### 2.2. Vì sao vẫn có yếu tố của Saga (Temporal Business Compensation)?
Dù dùng chung một Postgres, hệ thống vẫn không thể mở một SQL transaction giữ khóa dòng suốt **3 ngày** chờ người thắng thanh toán hay **24 giờ** chờ Á quân trả lời. Quy trình bắt buộc phải cắt thành nhiều giao dịch cục bộ độc lập nối tiếp nhau theo thời gian:
* Giao dịch $T_1$ đã `COMMIT` việc trao quyền thắng cuộc, phát hành hóa đơn và khóa cọc người thắng.
* Ba ngày sau, khi điều kiện nghiệp vụ thất bại (người mua bùng hàng), không thể dùng `ROLLBACK` của cơ sở dữ liệu để quay ngược $T_1$. Hệ thống phải chạy giao dịch mới $T_2$ thực hiện **hành động bù trừ về mặt nghiệp vụ (Business Compensating Action)**: hủy hiệu lực hóa đơn của $T_1$, tịch thu khoản cọc đã khóa và chuyển quyền mua sang người trả giá cao kế tiếp.

Nói cách khác, thiết kế hiện tại áp dụng **tư duy điều phối và bù trừ theo thời gian của Saga**, nhưng chạy trên nền **ACID cục bộ của một Monolithic Database**. (Lưu ý thêm một khuyết điểm trong cài đặt hiện tại được chứng minh ở kịch bản `G5c`: việc gọi `AuctionGateway.emit...` ngay bên trong thân `dataSource.transaction` trước khi `COMMIT` vô tình tạo ra hiệu ứng phụ ra bên ngoài trước khi giao dịch chốt — vi phạm nguyên tắc cách ly tác dụng phụ của cả State Machine lẫn Saga).

### 2.3. Khi nào hệ thống thật sự bắt buộc phải dùng Distributed Saga?
Mô hình Máy trạng thái một DB sẽ **không còn đủ** và bắt buộc phải chuyển sang **Saga phân tán (Orchestration hoặc Choreography kết hợp Outbox + Idempotent Consumer)** ngay khi xảy ra một trong hai thay đổi thực tế sau:
1. **Tách dịch vụ theo miền (Microservices Database-per-Service):** `Auction Service`, `Wallet/Deposit Service`, `Billing/Invoice Service` và `User Reputation Service` sở hữu các database riêng biệt. Lúc này không còn `dataSource.transaction` chung để cập nhật đồng thời `invoices`, `deposits` và `offers`. Nếu bước tịch thu tiền ở `Wallet Service` đã commit nhưng bước tạo `Offer` ở `Settlement Service` bị lỗi mạng, Saga Orchestrator bắt buộc phải lưu trạng thái trung gian bền vững (ví dụ `PENALIZING_WINNER` $\rightarrow$ `INVITING_RUNNER_UP`) để retry cho tới khi thành công (forward recovery) hoặc gọi giao dịch bù trừ `unforfeitDeposit` sang `Wallet Service` nếu toàn bộ quy trình phải hủy bỏ.
2. **Tích hợp Cổng thanh toán / Ngân hàng bên ngoài (VNPay, MoMo, Stripe, Escrow Bank API):** Các lệnh thu giữ tiền cọc (`capture`), hoàn tiền (`refund`) hay giải ngân cho người bán (`payout`) là các lời gọi HTTP sang bên thứ ba không thể rollback bằng SQL. Mỗi bước gọi ra ngoài phải trở thành một bước Saga độc lập có `Idempotency-Key`, trạng thái đối soát (`RECONCILING`) và giao dịch bù trừ tường minh khi phía ngân hàng từ chối hoặc timeout.
