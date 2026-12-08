# Video Demo Hệ thống Đấu giá Trực tuyến (Bidwell)

Tài liệu này tổng hợp các video demo trực tiếp trên giao diện Next.js (`http://localhost:3001`) kết nối với backend NestJS, PostgreSQL và Redis/BullMQ thực tế của dự án, kèm kịch bản và cơ chế kiến trúc được minh họa trong từng video.

## Tổng hợp video

| Video | Thời lượng | Độ phân giải | Nội dung & Kiến trúc minh họa | Tệp |
|---|---|---|---|---|
| **Video 1: Đấu giá thời gian thực & Chốt phiên tự động** | `24.84s` | `1440×810` | Đăng nhập, đặt cọc (`DepositGuard`), đặt giá (`Optimistic Locking`), cập nhật giá & cảnh báo vượt giá realtime (`Transactional Outbox` + `BullMQ` + `Redis Cache` + `Socket.IO`), tự động chốt phiên & phát hành hóa đơn (`SettlementsService`). | [`demo-bidding.webm`](./demos/demo-bidding.webm) |
| **Video 2: Saga Hậu đấu giá — Quá hạn thanh toán & Chuyển Á quân** | `29.32s` | `1600×900` | Giao dịch bù trừ Saga (`GP5`): hóa đơn người thắng quá hạn → tự hủy hóa đơn, tịch thu cọc → gửi lời mời realtime (`offer_received`) cho Á quân → Á quân chấp nhận (`invoice_created`) → thanh toán hoàn tất (`SETTLED`). | [`demo-post-auction-saga.webm`](./demos/demo-post-auction-saga.webm) |

---

## 1. Video 1 — Đấu giá thời gian thực & Chốt phiên tự động

https://github.com/user-attachments/assets/ca491a4d-85aa-4eaf-8255-0f86a46c1988

> Nếu trình xem Markdown không phát trực tiếp thẻ `<video>`, mở file tại đây: [Mở video demo-bidding.webm](./demos/demo-bidding.webm)

### Mục tiêu & Kiến trúc minh họa
- **Xác minh tiền cọc (`DepositGuard`):** Người dùng phải đặt cọc giả lập (`HELD`) cho phiên mới mở được form đặt giá.
- **Đặt giá & Khóa lạc quan (`BidsService`):** Mỗi lượt đặt giá cập nhật `current_price`, tăng `version` trong cùng SQL transaction và ghi bảng `bids` + `outbox_events`.
- **Đồng bộ thời gian thực (`GP3` & `GP4`):** Outbox Relay đẩy sự kiện `BID_PLACED` sang `BullMQ`; worker cập nhật Redis Cache (`cache:auction:<id>`) và phát qua `Socket.IO` (`auction_updated`, `outbid_alert`) để cập nhật tức thời giá hiện tại, biểu đồ diễn biến giá (*PriceSparkline*), lịch sử trả giá và thông báo bị vượt giá.
- **Chốt phiên tự động (`SettlementsService`):** Khi hết thời gian đếm ngược, tiến trình nền tự chốt phiên sang `ENDED`, hiển thị người thắng và phát sự kiện `auction_ended` + `invoice_created`.

### Dữ liệu mẫu trong kịch bản
- **Sản phẩm tâm điểm:** `MacBook Air M2 16GB / 512GB` (giá khởi điểm `15.000.000 ₫`, bước giá `500.000 ₫`, lượt mở đầu của `Lê Minh Châu` ở `15.000.000 ₫`).
- **Tài khoản tham gia:**
  - Người dùng chính (trên trình duyệt): `an@bidwell.test` (`Nguyễn Văn An`, hiển thị ẩn danh `Nguyễn V** A*`).
  - Đối thủ tranh giá (gửi API `POST /api/v1/auctions/:auctionId/bids` thực): `binh@bidwell.test` (`Trần Thị Bình` → `Trần T** B***`) và `chau@bidwell.test` (`Lê Minh Châu` → `Lê M*** C***`).

### Diễn biến theo thời gian (`00:00 – 00:25`)

| Mốc thời gian | Thao tác & Trạng thái hiển thị |
|---|---|
| `00:00 – 00:03` | Truy cập `/login`, đăng nhập bằng tài khoản `an@bidwell.test` và chuyển sang `/auctions`. |
| `00:03 – 00:05` | Lọc tab **Đang diễn ra**, bấm vào phiên **MacBook Air M2 16GB / 512GB**. |
| `00:05 – 00:06` | Bấm **Đặt cọc ngay** (`1.500.000 ₫`) → hiện xác nhận *Đã đặt cọc thành công* và mở bảng đặt giá; bấm **Đặt nhanh** để đặt mức `15.500.000 ₫`. |
| `00:07 – 00:11` | Các đối thủ liên tiếp nâng giá realtime (`16.000.000 ₫` → `16.500.000 ₫` → `17.000.000 ₫`); màn hình An bật toast đỏ **Bạn vừa bị vượt giá** và cập nhật biểu đồ giá. |
| `00:11 – 00:13` | An chọn nhanh **+5 bước** và bấm **Đặt giá** ở mức `19.500.000 ₫`, giành lại vị trí dẫn đầu. |
| `00:13 – 00:25` | Đồng hồ đếm ngược về `00:00:00`; phiên chuyển **Đã kết thúc**, hiển thị **Người thắng: Nguyễn V\*\* A\***, huy hiệu **Thắng cuộc** và 2 thông báo realtime **Phiên đấu giá đã kết thúc** + **Bạn có hóa đơn mới** (`19.500.000 ₫`). |

> **Lưu ý môi trường khi quay:** Để toàn bộ kịch bản gói gọn liền mạch trong ~25 giây, trong lúc quay Video 1 có tạm rút ngắn `ANTI_SNIPER_WINDOW_MS` (từ `60s` xuống `4s`) và `DEFAULT_SETTLEMENT_POLL_MS` (từ `5s` xuống `1s`) trong container `bidding_backend`, sau đó đã khôi phục lại nguyên trạng (`60s` và `5s`).

---

## 2. Video 2 — Saga Hậu đấu giá: Quá hạn thanh toán & Chuyển Á quân (2 màn hình song song)

https://github.com/user-attachments/assets/541c261a-5a2b-4c54-ac0b-0944b6e7756c

> Nếu trình xem Markdown không phát trực tiếp thẻ `<video>`, mở file tại đây: [Mở video demo-post-auction-saga.webm](./demos/demo-post-auction-saga.webm)

### Mục tiêu & Kiến trúc minh họa
Minh họa trọn vẹn **Giao dịch bù trừ theo mẫu Saga (`GP5` — `SettlementsService`)** trên **cùng 1 sản phẩm** bằng bố cục **2 màn hình song song** (cùng thanh chú thích từng bước ở mép trên) để thấy rõ quan hệ nhân – quả theo thời gian thực:

- **Khung bên trái — Người thắng hạng 1 (`Nguyễn Văn An`, `22.500.000 ₫`):** Mở `/post-auction?tab=invoices` với hóa đơn đang ở trạng thái **Chờ thanh toán**.
- **Khung bên phải — Á quân hạng 2 (`Trần Thị Bình`, `22.000.000 ₫`):** Bắt đầu tại trang chi tiết phiên đã kết thúc (hiển thị kết quả người thắng `Nguyễn V** A*` và lịch sử xếp hạng #1 `22.500.000 ₫`, #2 `22.000.000 ₫`), sau đó thao tác nhận lời mời và thanh toán qua các thông báo realtime.

### Sản phẩm & Dữ liệu minh họa
- **Sản phẩm duy nhất:** `Máy ảnh Fujifilm X-T30 II kèm ống kính` (`status = ENDED`).
- **Thứ tự đấu giá:** `Trần Thị Bình` (`22.000.000 ₫`, Á quân) → `Nguyễn Văn An` (`22.500.000 ₫`, Người thắng ban đầu).

### Diễn biến 4 bước trên màn hình (`00:00 – 00:29`)

| Bước | Chú thích hiển thị & Cơ chế Saga | Khung trái (An — Hạng 1) | Khung phải (Bình — Hạng 2) |
|---|---|---|---|
| **Bước 1/4** | *Người thắng (An) chưa thanh toán hóa đơn 22,5 triệu · Á quân (Bình) đứng hạng 2 (22 triệu)* | Hiển thị hóa đơn `22.500.000 ₫` ở trạng thái **Chờ thanh toán**. | Hiển thị kết quả phiên **Người thắng: Nguyễn V\*\* A\*** và lịch sử 2 lượt trả giá. |
| **Bước 2/4** | *Hóa đơn quá hạn → Saga tự hủy hóa đơn, tịch thu cọc & gửi lời mời cho Á quân* (`handleOverdueInvoices` + `findAndInviteNextRunnerUp`) | Hóa đơn chuyển sang **Đã hủy** (màu đỏ); tiền cọc của An bị chuyển `FORFEITED`. | Ngay lập tức bật toast vàng realtime **Bạn nhận được lời mời mua** (`22.000.000 ₫`). |
| **Bước 3/4** | *Á quân mở thông báo và bấm Chấp nhận lời mời mua (22 triệu)* (`acceptOffer`) | Vẫn giữ trạng thái **Đã hủy**. | Bấm **Xem lời mời →** vào tab **Lời mời**, bấm **Chấp nhận** → trạng thái đổi **Đã chấp nhận** và bật toast xanh **Bạn có hóa đơn mới**. |
| **Bước 4/4** | *Á quân thanh toán hóa đơn mới → Hoàn tất giao dịch (`SETTLED`)* (`payInvoice`) | **Đã hủy** (`22.500.000 ₫`). | Bấm **Thanh toán ngay →** trên toast, bấm **Thanh toán ngay** → hiện thông báo thành công và huy hiệu **Đã thanh toán** (`22.000.000 ₫`). |

> **Lưu ý môi trường khi quay:** Trong lúc quay Video 2 có tạm đặt `DEFAULT_SETTLEMENT_POLL_MS = 1000` (1 giây) trong container `bidding_backend` để Saga phản hồi tức thì khi hóa đơn quá hạn, sau đó đã khôi phục lại mặc định `5000` ms.
