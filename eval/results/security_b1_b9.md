# Báo cáo Đánh giá An toàn Thông tin Toàn diện (Security Evaluation B1–B9)

*Người thực hiện: **MINH TRUONG** — Theo mục 11 & 12.4 [`docs/evaluation_plan.md`](../../docs/evaluation_plan.md).*
*Tiêu chuẩn đối chiếu: **OWASP Top 10 API Security Risks (2023)** & **ISO/IEC 25010 (Security Quality Model)**.*

---

## 1. Mục tiêu & Phạm vi Đánh giá

Đánh giá toàn diện 9 khía cạnh an toàn thông tin cốt tử của hệ thống đấu giá trực tuyến trước khi hoàn thiện thiết kế kiến trúc cho Phase 2:
1. **B1:** Xác thực JWT (Secret mặc định, hết hạn, giả mạo, `alg: none`).
2. **B2:** Phân quyền & Kiểm soát truy cập (Access Control Matrix, IDOR / BOLA).
3. **B3:** Kiểm tra tính hợp lệ dữ liệu đầu vào & Nghiệp vụ (Input Validation & Business Rules).
4. **B4:** Giới hạn tần suất gọi (Rate Limiting & Chống Brute-force).
5. **B5:** Correlation ID & Nhật ký (Log Injection & Boundary Limit DoS).
6. **B6:** Rò rỉ thông tin qua WebSocket (Private Room Leaks).
7. **B7:** Upload file & Mã độc (File Upload Security & Stored XSS qua SVG).
8. **B8:** Cấu hình hệ thống & Quản lý phụ thuộc (Configuration Review & npm audit).
9. **B9:** Rò rỉ thông tin nhạy cảm (Sensitive Information Disclosure).

---

## 2. Bảng Tổng hợp Kết quả Đánh giá & Xếp loại Mức độ Nghiêm trọng

| Mã Phép thử | Hạng mục Đánh giá | Trạng thái | Mức độ Rủi ro (OWASP / CVSS) | Phát hiện Chính |
|:---:|---|:---:|:---:|---|
| **B1** | Xác thực JWT | **KHÔNG ĐẠT** | **CRITICAL** (CVSS 9.8) | Lộ Secret mặc định `'dev-secret-change-me'` cho phép tự ký token giả mạo bất kỳ người dùng/Admin |
| **B2** | Phân quyền (IDOR/BOLA) | **KHÔNG ĐẠT** | **CRITICAL** (CVSS 9.1) | `PATCH/DELETE /auctions/:id` và toàn bộ `ProductsController` không có `JwtAuthGuard`, khách ẩn danh sửa/xóa được toàn bộ dữ liệu |
| **B3** | Tính hợp lệ dữ liệu & Nghiệp vụ | **KHÔNG ĐẠT** | **HIGH** (CVSS 7.5) | Lỗi `numeric overflow` trả 500 khi bid quá lớn; lách tiền cọc 1đ; tài khoản `BANNED` vẫn dùng token cũ đặt cọc được |
| **B4** | Giới hạn tần suất (Rate Limit) | **KHÔNG ĐẠT** | **MEDIUM** (CVSS 5.3) | Chưa có Rate Limit tầng ứng dụng, chấp nhận 100% spam 500 bid/s và 1.000 lần brute-force login |
| **B5** | Correlation ID & Nhật ký | **KHÔNG ĐẠT** | **MEDIUM** (CVSS 5.3) | Header `X-Correlation-ID` dài > 64 ký tự làm lỗi tràn cột `outbox_events` trả lỗi 500 làm hỏng transaction |
| **B6** | WebSocket Private Room Leaks | **ĐẠT** | **PASS** | Token xác thực qua handshake; phòng private định danh đúng prefix; không thể nghe lén phòng user khác |
| **B7** | Upload File & Stored XSS | **KHÔNG ĐẠT** | **HIGH** (CVSS 8.2) | Bộ lọc cho phép tệp `.svg` chứa `<script>`, phục vụ trực tiếp qua Static Assets không có CSP $\rightarrow$ **Stored XSS** |
| **B8** | Cấu hình & npm audit | **CẢNH BÁO** | **HIGH** (CVSS 7.4) | Bật `synchronize: true` trong code; CORS mở `*`; thiếu HTTP Security Headers (`helmet`); mở cổng DB/Redis |
| **B9** | Lộ dữ liệu nhạy cảm | **KHÔNG ĐẠT** | **HIGH** (CVSS 7.5) | `GET /api/v1/products` trả nguyên quan hệ `seller` chứa `passwordHash`; sự kiện WebSocket `auction_ended` phát `winnerId` công khai |

---

## 3. Chi tiết Đánh giá Từng Phép thử (Deep Dive)

### 3.1. B1 — Xác thực JWT (Authentication & Token Security)
* **Kết quả thực nghiệm:**
  * **Tự ký token bằng secret mặc định (`dev-secret-change-me`):** API `GET /api/v1/auth/me` trả về **`200 OK`**, xác thực thành công danh tính của nạn nhân!
  * **Token hết hạn (`expiredToken`):** Bị từ chối **`401 Unauthorized`** (Đạt).
  * **Token bị sửa payload (`tamperedPayload`):** Chữ ký không khớp, bị từ chối **`401 Unauthorized`** (Đạt).
  * **Token `alg: none`:** Bị thư viện `jsonwebtoken` từ chối **`401 Unauthorized`** (Đạt).
* **Phân tích mã nguồn:**
  Tại [`backend/src/modules/auth/auth.module.ts:18`](file:///e:/bidding-system/backend/src/modules/auth/auth.module.ts#L18):
  ```typescript
  secret: configService.get<string>('JWT_SECRET') || 'dev-secret-change-me',
  ```
  Nếu biến môi trường `JWT_SECRET` bị thiếu hoặc cấu hình sai trên môi trường production, hệ thống âm thầm fallback về `'dev-secret-change-me'`. Bất kỳ ai đọc được mã nguồn đều có thể tự tạo token Admin để toàn quyền kiểm soát hệ thống.

---

### 3.2. B2 — Ma trận Phân quyền & Kiểm soát Truy cập (RBAC / IDOR / BOLA)

#### Ma trận Phân quyền Thực nghiệm

| Endpoint | Quyền mong muốn | Khách (Guest) | Người dùng khác (Stranger) | Chủ sở hữu (Owner) | Đánh giá |
|---|---|:---:|:---:|:---:|:---:|
| `POST /api/v1/auctions/:id/deposits` | Cần đăng nhập | **401** | 201 (cọc cho stranger) | 201 (cọc cho owner) | **PASS** |
| `GET /api/v1/auctions/:id/deposits/me` | Xem cọc chính mình | **401** | 200 (`null`) | 200 (`HELD`) | **PASS** |
| `GET /api/v1/me/invoices` | Xem hóa đơn chính mình | **401** | 200 (mảng rỗng) | 200 (1 hóa đơn) | **PASS** |
| `POST /api/v1/invoices/:id/pay` | Chỉ người thắng thanh toán | **401** | **403 Forbidden** | **201/200 Success** | **PASS** |
| `GET /api/v1/me/offers` | Xem offer chính mình | **401** | 200 (mảng rỗng) | 200 (1 offer) | **PASS** |
| `POST /api/v1/offers/:id/accept` | Chỉ người nhận chấp nhận | **401** | **403 Forbidden** | **200 Success** | **PASS** |
| `POST /api/v1/offers/:id/decline` | Chỉ người nhận từ chối | **401** | **403 Forbidden** | **200 Success** | **PASS** |
| `PATCH /api/v1/auctions/:id` | Chỉ Seller sửa phiên | **200 OK (!!!)** | **200 OK (!!!)** | 200 OK | **CRITICAL FAIL** |
| `DELETE /api/v1/auctions/:id` | Chỉ Seller/Admin xóa | **200 OK (!!!)** | **200 OK (!!!)** | 200 OK | **CRITICAL FAIL** |
| `POST /api/v1/products` | Cần đăng nhập | **201 Created (!!!)**| 201 Created | 201 Created | **CRITICAL FAIL** |
| `PATCH /api/v1/products/:id` | Chỉ chủ sản phẩm sửa | **200 OK (!!!)** | **200 OK (!!!)** | 200 OK | **CRITICAL FAIL** |
| `DELETE /api/v1/products/:id` | Chỉ chủ sản phẩm xóa | **200 OK (!!!)** | **200 OK (!!!)** | 200 OK | **CRITICAL FAIL** |

* **Phát hiện cốt tử:**
  Các module `deposits`, `invoices`, `settlements` được bảo vệ rất chặt chẽ bởi `JwtAuthGuard` và kiểm tra quyền sở hữu (`ForbiddenException`).
  **Tuy nhiên**, kiểm tra [`auctions.controller.ts:76-84`](file:///e:/bidding-system/backend/src/modules/auctions/auctions.controller.ts#L76-L84) và toàn bộ [`products.controller.ts`](file:///e:/bidding-system/backend/src/modules/products/products.controller.ts):
  Các endpoint nhạy cảm này **hoàn toàn không có decorator `@UseGuards(JwtAuthGuard)`**! Bất kỳ người dùng ẩn danh nào từ internet cũng có thể tùy ý sửa đổi giá khởi điểm, kéo dài thời gian, hoặc gửi `DELETE` để xóa sạch các phiên đấu giá và sản phẩm đang hoạt động!

---

### 3.3. B3 — Kiểm tra Tính Hợp lệ Dữ liệu Đầu vào & Nghiệp vụ (Input Validation)
* **Các ca kiểm tra ĐẠT:**
  * Đặt giá số tiền $\le 0$, số âm, chuỗi ký tự: Bị `CreateBidDto` và `class-validator` chặn với `400 Bad Request`.
  * Đặt giá khi chưa đặt cọc: Bị chặn `400 Bad Request` (`Chưa đặt cọc cho phiên này`).
  * Người bán tự đặt giá cho phiên của mình: Bị chặn `400 Bad Request`.
  * Đặt giá sau khi phiên đã hết giờ: Bị chặn `400 Bad Request`.
  * Đặt cọc 2 lần cho cùng một phiên: Bị chặn `400 Bad Request` (`Đã đặt cọc cho phiên này`).
  * Thanh toán hóa đơn đã bị hủy: Bị chặn `400 Bad Request`.
* **Các ca kiểm tra KHÔNG ĐẠT:**
  1. **Lỗi tràn số học cơ sở dữ liệu (`DECIMAL overflow`):** Khi gửi bid với số tiền cực lớn ($10^{15}$), do `CreateBidDto` thiếu ràng buộc `@Max()`, TypeORM chuyển nguyên số vào PostgreSQL. Bảng `bids` định nghĩa `amount DECIMAL(12,2)` (tối đa 10 chữ số phần nguyên). PostgreSQL bắn lỗi `numeric field overflow`, dẫn đến NestJS trả về **`500 Internal Server Error`** thay vì bắt lỗi `400`.
  2. **Lách tiền đặt cọc tối thiểu:** API `POST /api/v1/auctions/:id/deposits` cho phép truyền `{ "amount": 1 }`. Hệ thống lưu nhận cọc 1đ và cấp quyền đặt giá cho phiên hàng chục triệu đồng, phá vỡ hoàn toàn cơ chế bảo đảm tài chính của sàn.
  3. **Tài khoản bị khóa (`BANNED`):** Tài khoản bị Admin đổi trạng thái sang `BANNED` trong DB vẫn dùng được token JWT cũ để gọi `POST /deposits` do `JwtAuthGuard` chỉ xác thực chữ ký token tĩnh mà không truy vấn kiểm tra trạng thái người dùng trong DB.

---

### 3.4. B4 — Giới hạn Tần suất Gọi (Rate Limiting)
* Thực nghiệm bắn đồng loạt **500 lượt đặt giá trong vòng 1 giây** từ một IP: Toàn bộ 500 yêu cầu đều được xử lý, **0 yêu cầu nhận mã `429 Too Many Requests`**.
* Thực nghiệm gửi **1.000 yêu cầu đăng nhập sai mật khẩu liên tiếp** cho cùng một tài khoản: Hệ thống không khóa tài khoản tạm thời, không chặn IP, trả về 1.000 lần `401 Unauthorized`.
* Hệ thống hoàn toàn thiếu vắng lớp bảo vệ chống tấn công Brute-force và DoS ở tầng ứng dụng.

---

### 3.5. B5 — Correlation ID & Nhật ký
* **Lỗi từ chối dịch vụ qua Correlation ID:** Gửi header `X-Correlation-ID` với chuỗi dài 128 ký tự kèm theo một lượt đặt giá hợp lệ. Khi lưu bản ghi vào bảng `outbox_events` (có cột `correlation_id VARCHAR(64)`), PostgreSQL ném lỗi `value too long for type character varying(64)`. Giao dịch đặt giá bị rollback và người dùng nhận **`500 Internal Server Error`**!
* **Chống Log Injection:** Thử nghiệm gửi ký tự xuống dòng `\n` và payload JSON giả lập vào `X-Correlation-ID`. Do hệ thống sử dụng `nestjs-pino`, toàn bộ chuỗi được JSON-serialize an toàn (ký tự `\n` được escape thành `\\n`), không thể giả mạo dòng log mới.

---

### 3.6. B6 — WebSocket Private Room Leaks
* **Kết quả:** **ĐẠT (PASS)**.
* Kết nối Socket.IO kiểm tra token JWT trong `handshake.auth.token`. Chỉ khi token hợp lệ, client mới được đưa vào phòng `user:${userId}`.
* Lệnh `join_auction` tự động nối tiền tố `auction:${id}`, ngăn chặn client gửi `{ auctionId: "user:victim_uuid" }` để chui vào phòng người khác.
* Socket client không thể tự phát tán sự kiện (broadcast) đến các client khác nếu không thông qua logic server.

---

### 3.7. B7 — Upload File & Lỗ hổng Stored XSS qua SVG
* **Kết quả:** **KHÔNG ĐẠT (MỨC ĐỘ CAO - STORED XSS)**.
* **Cơ chế phát hiện:**
  Trong [`auctions.controller.ts:44-48`](file:///e:/bidding-system/backend/src/modules/auctions/auctions.controller.ts#L44-L48):
  ```typescript
  fileFilter: (_req, file, cb) =>
    file.mimetype.startsWith('image/')
      ? cb(null, true)
      : cb(new BadRequestException('Chỉ chấp nhận file ảnh'), false),
  ```
  * Multer cho phép tệp tin có MIME type bắt đầu bằng `image/`. File vector SVG có MIME type chuẩn là `image/svg+xml`, do đó **hoàn toàn vượt qua bộ lọc**.
  * File SVG chứa mã khai thác:
    ```xml
    <svg xmlns="http://www.w3.org/2000/svg">
      <script>alert(document.domain)</script>
    </svg>
    ```
    được lưu trữ thành công vào thư mục `uploads/`.
  * `main.ts` cấu hình `app.useStaticAssets('uploads')` phục vụ file tĩnh trực tiếp với header `Content-Type: image/svg+xml`. Do **không có Content Security Policy (`CSP`)**, khi người dùng hoặc quản trị viên mở ảnh trên trình duyệt, trình duyệt sẽ phân tích cú pháp XML và **lập tức thực thi mã JavaScript độc hại**!
  * Ngoài ra, bộ lọc Multer chỉ dựa vào `file.mimetype` do HTTP client tự khai báo, không kiểm tra Magic Bytes / Buffer signature, cho phép đổi header để tải file bất kỳ.

---

### 3.8. B8 — Rà soát Cấu hình & npm audit
* **Cấu hình nhạy cảm:**
  * `TypeORM synchronize: true`: Bật cứng trong code, tiềm ẩn nguy cơ phá hủy bảng dữ liệu khi deploy production.
  * CORS: Cấu hình `origin: true` chấp nhận mọi nguồn truy cập từ web.
  * Thiếu `helmet`: Phản hồi HTTP thiếu vắng toàn bộ các header bảo mật tiêu chuẩn (`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Strict-Transport-Security`, `Content-Security-Policy`).
  * Mật khẩu DB và Redis trên Docker Compose là mật khẩu mặc định yếu (`admin / password123`), cổng dịch vụ được mở thẳng ra interface công khai `0.0.0.0`.
* **npm audit:** Cần quét và nâng cấp các phụ thuộc có lỗ hổng bảo mật đã công bố.

---

### 3.9. B9 — Rò rỉ Thông tin Nhạy cảm (Information Disclosure)
* **Kết quả:** **KHÔNG ĐẠT (MỨC ĐỘ CAO - CVSS 7.5)**.
* **Lộ `passwordHash` qua API Products:**
  Kiểm tra endpoint `GET /api/v1/products`: TypeORM nạp quan hệ `seller` (entity `User`) nhưng trường `passwordHash` trong `user.entity.ts` không được khai báo `{ select: false }` và không được chuyển qua DTO/serializer lọc. Kết quả là chuỗi hash bcrypt mật khẩu của người bán bị trả về công khai trong payload JSON!
* **Lộ thông tin định danh người dùng:** Sự kiện WebSocket `auction_ended` phát `winnerId` (UUID định danh người thắng) công khai cho toàn bộ người xem trong phòng đấu giá thay vì mask hoặc chỉ gửi riêng.
* **Lộ email người bán:** Khách xem chi tiết sản phẩm và phiên đấu giá đọc được email cá nhân của người bán.

---

## 4. Kế hoạch Khắc phục & Vá lỗi Kiến trúc cho Giai đoạn 2 (Action Plan)

1. **Vá lỗi B1 (JWT Secret):** Xóa bỏ hoàn toàn giá trị fallback `'dev-secret-change-me'`. Bắt buộc kiểm tra `JWT_SECRET` trong hàm `main.ts` khi khởi động; nếu không có hoặc ngắn hơn 32 ký tự, lập tức dừng tiến trình (`process.exit(1)`).
2. **Vá lỗi B2 (BOLA / IDOR):**
   * Đặt `@UseGuards(JwtAuthGuard)` lên toàn bộ `ProductsController` và các method `PATCH/DELETE` của `AuctionsController`.
   * Thêm logic kiểm tra quyền sở hữu: Người sửa/xóa phiên đấu giá phải có `userId === auction.sellerId` hoặc sở hữu role `ADMIN`.
3. **Vá lỗi B3 & B5 (Input Validation & DoS):**
   * Bổ sung `@Max(9999999999.99)` vào `CreateBidDto` và `CreateDepositDto`.
   * Cắt ngắn `X-Correlation-ID` tối đa 64 ký tự trước khi lưu vào DB: `correlationId.slice(0, 64)`.
   * Bắt buộc kiểm tra số tiền đặt cọc tối thiểu theo cấu hình phiên đấu giá.
   * Thêm middleware/guard kiểm tra tài khoản `BANNED` trong DB cho các thao tác đặt cọc và đấu giá.
4. **Vá lỗi B4 (Rate Limiting):** Cài đặt `@nestjs/throttler` tích hợp Redis Storage. Giới hạn 10 request/giây cho endpoint `placeBid` và 5 request/phút cho endpoint `login`.
5. **Vá lỗi B7 (Upload File SVG XSS):**
   * Chặn hoàn toàn định dạng `.svg` khỏi danh sách tệp hình ảnh được phép upload (chỉ chấp nhận `.jpg`, `.png`, `.webp`).
   * Sử dụng thư viện `file-type` để kiểm tra Magic Bytes của buffer thực tế thay vì tin tưởng header `mimetype` của client.
   * Tích hợp `helmet` và cấu hình Content Security Policy chặn thực thi script từ thư mục upload ảnh.
6. **Vá lỗi B8 (Cấu hình):** Tắt `synchronize: false` trên môi trường production, chuyển sang dùng TypeORM Migrations. Đóng cổng DB/Redis khỏi host công khai.
7. **Vá lỗi B9 (Lộ `passwordHash`):** Thêm `{ select: false }` vào `@Column({ name: 'password_hash' })` trong `User` entity và dùng `ClassSerializerInterceptor` kết hợp `@Exclude()` để ngăn chặn rò rỉ hash mật khẩu qua các truy vấn JOIN.
