# Báo cáo Xác minh Phase 2: Vá lỗi GP5 Saga & Bảo mật (B1–B9)

*Người thực hiện: **MINH TRUONG** — Nhánh `fix/gp5-security-phase2` (tách riêng từ `main` để giữ nguyên baseline cho 2 thành viên còn lại).*

---

## 1. Tóm tắt Thay đổi Kỹ thuật Đã Triển khai

### 1.1. Sửa lỗi GP5 — Saga Hậu Đấu Giá (`deposits/`, `invoices/`, `settlements/`)
1. **Đóng phiên `UPCOMING` hết hạn (G5a Đường 7 & 8):** [`SettlementsService.closeExpiredAuctions`](file:///e:/bidding-system/backend/src/modules/settlements/settlements.service.ts) quét cả `AuctionStatus.ACTIVE` và `AuctionStatus.UPCOMING`, đồng thời hoàn cọc `HELD` cho các phiên không có bid.
2. **Giữ lại cọc của Runner-up khi nhận Offer (G5a Đường 6):** [`SettlementsService.acceptOffer`](file:///e:/bidding-system/backend/src/modules/settlements/settlements.service.ts) chuyển lại cọc của runner-up sang `HELD` trong cùng transaction nhận offer, tránh trường hợp bùng thanh toán miễn phí.
3. **Chống đóng đè Anti-sniper & Đa bản sao (G5b Cặp 1, Cặp 2, Cặp 4, G5d):**
   - Dùng khóa hàng `SELECT ... FOR UPDATE SKIP LOCKED` (`pessimistic_write` + `skip_locked`) trên `Auction`, `Invoice`, `Offer` bên trong transaction.
   - Kiểm tra lại `freshAuction.endTime <= new Date()` sau khi giữ khóa và tăng `version` khi chuyển `ENDED`/`FAILED` để khóa lạc quan của `placeBid` từ chối bid trễ.
4. **Chống tạo trùng hóa đơn/offer (G5b Cặp 3 & G5d):**
   - Thực hiện kiểm tra trạng thái + khóa `pessimistic_write` bên trong transaction của `acceptOffer`, `declineOffer` và `InvoicesService.payInvoice`.
   - Thêm Partial Unique Index ở tầng DB trên [`Invoice`](file:///e:/bidding-system/backend/src/modules/invoices/entities/invoice.entity.ts) (`uq_invoices_one_pending_per_auction`, `uq_invoices_one_paid_per_auction`) và [`Offer`](file:///e:/bidding-system/backend/src/modules/settlements/entities/offer.entity.ts) (`uq_offers_one_pending_per_auction`).
5. **Triệt tiêu Self-deadlock Connection Pool:** Truyền `EntityManager` của transaction vào `DepositsService.refundWinner` trong [`InvoicesService.payInvoice`](file:///e:/bidding-system/backend/src/modules/invoices/invoices.service.ts).
6. **Xóa bỏ thông báo ma trước Commit (G5c):** Toàn bộ `auctionGateway.emit...` được đưa vào hàng đợi `postCommitEmits` và chỉ phát **sau khi** `dataSource.transaction(...)` commit thành công.

### 1.2. Vá lỗ hổng Bảo mật (`B1`–`B9`)
* **B1 (JWT):** [`resolveJwtSecret`](file:///e:/bidding-system/backend/src/modules/auth/auth.module.ts) loại bỏ fallback `'dev-secret-change-me'`, bắt buộc `JWT_SECRET >= 32` ký tự ở `production`, khóa thuật toán `HS256`.
* **B2 (IDOR / BOLA):** Gắn `JwtAuthGuard` và kiểm tra quyền sở hữu (Seller hoặc Admin) cho `PATCH/DELETE /api/v1/auctions/:id` ([`AuctionsController`](file:///e:/bidding-system/backend/src/modules/auctions/auctions.controller.ts), [`AuctionsService`](file:///e:/bidding-system/backend/src/modules/auctions/auctions.service.ts)) và toàn bộ `POST/PATCH/DELETE /api/v1/products` ([`ProductsController`](file:///e:/bidding-system/backend/src/modules/products/products.controller.ts), [`ProductsService`](file:///e:/bidding-system/backend/src/modules/products/products.service.ts)).
* **B3 (Input & BANNED):** Thêm `@Max(9_999_999_999.99)` cho `CreateBidDto`, `CreateDepositDto`, `CreateAuctionDto`, `UpdateAuctionDto`; chặn đặt cọc dưới mức tối thiểu 10% / 50.000đ; kiểm tra `AccountStatus.BANNED` ở `DepositsService.deposit` và `AuthService.findUser`.
* **B4 (Rate Limit):** Thêm [`RateLimitGuard`](file:///e:/bidding-system/backend/src/common/rate-limit/rate-limit.guard.ts) dùng Redis (`INCR` + `PEXPIRE`, tắt được bằng `RATE_LIMIT_ENABLED=false` cho load test): giới hạn `15 req/s/user` cho `POST /bids` và `10 req/phút/(ip+email)` cho `POST /auth/login`.
* **B5 (Correlation ID):** [`CorrelationIdMiddleware`](file:///e:/bidding-system/backend/src/common/correlation-id/correlation-id.middleware.ts) loại bỏ ký tự điều khiển và cắt tối đa 64 ký tự.
* **B7 (Upload File & XSS):** [`image-validation.ts`](file:///e:/bidding-system/backend/src/modules/auctions/image-validation.ts) chỉ cho phép `jpeg/png/webp/gif` (chặn `image/svg+xml`), kiểm tra magic bytes thực tế của file và xóa ngay nếu giả mạo.
* **B8 (Cấu hình & Headers):** Tắt `x-powered-by`, bổ sung security headers (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `HSTS`, `CSP`), khóa CORS theo `CORS_ORIGIN`, tắt Swagger ở `production` (trừ khi bật `ENABLE_SWAGGER=true`), tắt `synchronize` mặc định ở `production`.
* **B9 (Lộ dữ liệu):** Đặt `{ select: false }` cho `User.passwordHash`, che tên người bán ở `GET /products`, thay `winnerId` bằng `winnerName` đã che trong sự kiện public `auction_ended`.

---

## 2. Kết quả Kiểm thử Tự động (Unit & Integration)

* `npm test`: **19 / 19 test suites passed, 125 / 125 tests passed** (bao gồm `auth.security.spec.ts`, `image-validation.spec.ts`, `rate-limit.guard.spec.ts`, `settlement-saga.integration.spec.ts`).
* `npm run build`: Thoát mã `0`, không có lỗi TypeScript.

---

## 3. Đối chiếu Số đo Thực tế trên Docker (Baseline `main` vs Phase 2)

*Dữ liệu Baseline tại [`eval/results/raw/`](raw/); dữ liệu sau sửa tại [`eval/results/raw_phase2/`](raw_phase2/).*

### 3.1. GP5 — Post-Auction Saga (`G5a`–`G5d`)

| Kịch bản | Baseline (`main`) | Phase 2 (`fix/gp5-security-phase2`) | Kết luận |
|---|---|---|---|
| **G5a** (8 đường $\times$ 20 phiên) | **120 / 160 (75%)**; Đường 7–8 kẹt `UPCOMING` (`0/20`); Đường 6 không phạt được cọc; **$I_6 = 60$** | **160 / 160 (100%)** (cả 8 đường 20/20); `runnerUpUnforfeited = 0`; **$I_6 = 0$** | **ĐẠT** |
| **G5b** (4 cặp tranh chấp $\times$ 100) | Trung vị **$I_6 = 140$** (Cặp 1: $I_{6.1}=40$, đóng đè anti-sniper; Cặp 3: **100/100 trùng hóa đơn**) | **0 / 400 vi phạm ($I_6 = 0$)**; `bid201ButClosedPrematurely = 0`; `bothAccepted2xx = 0` | **ĐẠT** |
| **G5c** (`CRASH_POINT=saga_before_commit`) | **50 / 50 (100%)** thông báo ma (`phantomNotifications`) | **0 / 10 (0%)** thông báo ma; 9/10 phục hồi trong cửa sổ 45s (1 ca trễ do backoff restart của Docker daemon) | **Đạt mục tiêu 0 thông báo ma** |
| **G5d** (2 bản sao, `POLL=500ms`) | 0 trùng (nhờ lệch pha ngẫu nhiên, thiếu lock DB) | **0 trùng hóa đơn, 0 trùng offer, $I_6 = 0$** (được bảo đảm bởi `SKIP LOCKED` + Partial Unique Index) | **ĐẠT** |

### 3.2. Bảo mật (`B1`–`B9`)

| Mã | Baseline (`main`) | Phase 2 (`fix/gp5-security-phase2`) | Trạng thái |
|---|---|---|---|
| **B1** | Token ký bằng `'dev-secret-change-me'` trả **200 OK** (mạo danh được victim) | Từ chối **401** (`forgedWithDefaultSecret.passed = true`); cả 4 ca JWT đều **401** | **PASS** |
| **B2** | `PATCH/DELETE /auctions/:id` trả **200** cho khách; `ProductsController` mở hoàn toàn | **9 / 9** ô ma trận đều **PASS** (`401` cho khách, `403` cho người khác, `200/201` cho chủ sở hữu) | **PASS** |
| **B3** | Bid $10^{11}$ lỗi **500**; cọc 1đ trả **201**; user `BANNED` vẫn cọc **201** | Bid $10^{11}$ trả **400**; cọc 1đ trả **400**; user `BANNED` trả **403** (**0 lỗi 5xx**) | **PASS** |
| **B4** | 0 mã `429` khi flood 1.000 bid hay brute-force 1.000 login | Flood bid chặn **865 / 1.000** (`429`); Brute-force login chặn **990 / 1.000** (`429`) | **PASS** |
| **B5** | `X-Correlation-ID` 100 ký tự gây lỗi **500**, rollback bid | Cắt an toàn 64 ký tự, bid thành công **201**, `bidPersistedCount = 1` | **PASS** |
| **B6** | An toàn (không rò rỉ room riêng) | An toàn (không rò rỉ room riêng) | **PASS** |
| **B7** | Upload `.svg` chứa `<script>` trả **201**, phục vụ không CSP (**Stored XSS**); file giả MIME PNG trả **201** | Chặn `.svg` (**400**); chặn file giả MIME PNG (**400**, tự xóa file); giữ `pathTraversal` an toàn bằng UUID | **PASS** |
| **B8** | CORS `*`; Swagger mở ở prod; thiếu toàn bộ security headers | CORS khóa origin (`null` với domain lạ); Swagger tắt ở prod; đủ 4 security headers | **PASS** (trừ `npm audit` upstream) |
| **B9** | `GET /products` lộ `passwordHash`; socket `auction_ended` phát `winnerId` raw | `leaksPasswordHashAnywhere = false`; `leaksEmailToPublicObserver = false`; `winnerName` đã che | **PASS** |

---

## 4. Các Hạng mục Chờ Đồng bộ Thiết kế Toàn Nhóm

1. **Outbox cho sự kiện Saga (crash sau commit) & Lịch đóng phiên BullMQ:** Giữ nguyên kiến trúc Saga hiện tại để không xung đột với nhánh đo GP3/GP4 của `introvertkid` và tải Redis chung của `Ly Nady`; khi cả nhóm chốt dùng Outbox hay CDC ở Phase 2, có thể chuyển `postCommitEmits` sang ghi bảng `outbox_events` trong cùng transaction.
2. **Các cảnh báo `npm audit --omit=dev` (Backend: 3 moderate / 3 high; Frontend: 1 critical):** Thuộc dependency gián tiếp của framework NestJS/Next.js, cần cả nhóm thống nhất lịch nâng cấp major/minor đồng bộ để tránh gãy build chung.
