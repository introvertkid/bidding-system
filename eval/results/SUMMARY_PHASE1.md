# Tổng kết Đánh giá Kiến trúc Phase 1 & Lộ trình Khắc phục Phase 2

*Mốc mã nguồn baseline: nhánh `main` (`144f9b0`) — tổng hợp kết quả thực nghiệm độc lập của cả 3 thành viên theo [docs/evaluation_plan.md](../../docs/evaluation_plan.md).*  
*Môi trường chuẩn hóa: Backend `1.0 CPU / 512 MB RAM`, PostgreSQL 15 `1.0 CPU / 512 MB RAM`, Redis 7 `0.5 CPU / 256 MB RAM`.*

---

## 1. Bảng Tổng hợp Toàn bộ Kết quả Phase 1 (Master Scorecard)

### 1.1. Luồng Đặt giá (K0, GP1–GP4) — `introvertkid` (+ `G4e` do `Ly Nady` / nhóm hoàn tất)

| Hạng mục | Người thực hiện | Số liệu chính | Bất biến `I1`–`I6` | Kết luận | Báo cáo |
|---|---|---|---|---|---|
| **K0** (`K0a`, `K0b`) | `introvertkid` | `K0a` (20 req/s + 1k viewers): 409 **0,1%** (`<=10%`), bid p95 **25,0 ms** (`<300ms`), nhưng **59,5%** bị 400 do cache trễ. `K0b` (50 concurrent): Optimistic thắng đúng bid cao nhất **34%** (hoặc 100% nếu retry ~1,39 lần); Pessimistic **100%** (p95 292 ms). | `I1, I2, I3 = 0` | **Đạt** | [K0.md](K0.md) |
| **GP1** Correlation ID (`G1b`) | `introvertkid` | ID đi xuyên từ HTTP → Outbox → BullMQ → Worker, nhưng chỉ **2/6 chặng** luồng bid có log khi chạy bình thường; 3 cron Saga không mang ID (`correlationId: null`). *(Chưa chạy chẩn đoán chéo `G1a`.)* | — | **Đạt có điều kiện** | [G1.md](G1.md) |
| **GP2** Idempotency Key (`G2a`–`G2e`) | `introvertkid` | `G2a`: replay **100%** (`200/200`), tắt: **0%**. `G2b`: 1 bid/lượt (`100/100`), 0 5xx. `G2c`: **100%** 422. Chi phí p95: **+1 ms** (`<=10 ms`). **Gãy `G2d`:** crash sau commit → **0/30** (nhận 409 rồi 400). **Gãy `G2e`:** Redis chết 10s → **41–98%** bid lỗi 500 (tắt GP2: 0%). | `I1, I2 = 0` | **Đạt có điều kiện** | [G2.md](G2.md) |
| **GP3** Transactional Outbox (`G3a`–`G3b`) | `introvertkid` | `G3a` crash sau commit: **0 mất** (`30/30` tới worker; `1/30` trễ ~30s do BullMQ `stalledInterval`; `direct` mất **20/20**). `G3b` Redis chết 10s: **0 mất** (`direct` mất ~223–225), hồi phục mất **19s** (> ngưỡng 5s). Chi phí: commit→worker p95 **195 ms** (`direct` 12 ms), relay **444–456 ev/s**, nền **15 q/s**, không tự dọn bảng outbox. | `I4 = 0` (outbox), `I5 = 0` | **Đạt có điều kiện** | [G3.md](G3.md) |
| **GP4** Cache-Aside (`G4a`–`G4d`, `G4f`) | `introvertkid` | `G4a`: bật cache chịu **1.000 req/s** (`p95 < 100 ms`, **0 query PG**, gấp **2,5×** tắt cache). `G4c`: cache cập nhật p95 **204 ms** (`99,8%` đọc lại ngay thấy giá cũ). `G4d`: 200 concurrent miss → **200 query PG**, 0 5xx. **`G4b`:** bật cache làm **59,5% bid bị 400**, tụt còn `8,1` vs `19,0` bid/s. **`G4f`:** `acceptOffer` không xóa cache → người thắng cũ kẹt **212,8–213,8s** (> 5s). | `I1–I5 = 0` | **Đạt có điều kiện** (`G4f` **Không đạt**) | [G4.md](G4.md) |
| **GP4 – G4e** (List + History 1k viewers) | `Ly Nady` (nhóm hoàn tất) | `GET /auctions` p95 **14.999 ms**, `GET /auctions/:id/bids` p95 **11.898 ms**, `system_errors` **18,69%**, CPU backend **100,5% (max 109%)**. | `I1,I2,I4,I5 = 0` *(I3 thô lệch warmup)* | **Chưa đạt** | [G4e.md](G4e.md) |

---

### 1.2. Luồng Hậu Đấu Giá (GP5) & Bảo mật (`B1`–`B9`) — `MINH TRUONG`

| Hạng mục | Người thực hiện | Số liệu chính | Bất biến `I6` / Mức độ | Kết luận | Báo cáo |
|---|---|---|---|---|---|
| **G5a** (8 đường đi Saga × 20 phiên × 3 lượt) | `MINH TRUONG` | **120 / 160 (75%)** đạt (ngưỡng **100%**): Đường 7 & 8 (**0/20**) kẹt vĩnh viễn ở `UPCOMING` vì cron chỉ quét `ACTIVE`; Đường 6 runner-up không bị `FORFEITED` vì đã hoàn cọc trước đó. Phát hiện **self-deadlock cạn pg.Pool** ở `payInvoice` khi >=10 request đồng thời. | **60 vi phạm/lượt** (`I6.1=40`, `I6.5=20`) | **Chưa đạt** | [G5a.md](G5a.md) |
| **G5b** (4 cặp tranh chấp × 100 phiên × 3 lượt) | `MINH TRUONG` | Trung vị **140 vi phạm/400 phiên**: Cặp 3 (`acceptOffer` đồng thời) vi phạm **100/100** (tạo trùng hóa đơn `PENDING`); Cặp 1 (anti-sniper vs cron) vi phạm **37–53/100** (có phiên trả 201 nhưng vẫn bị đóng `ENDED`); Cặp 2 & 4 = 0. | **140 vi phạm/lượt** (`I6.2=100`, `I6.1=40`) | **Chưa đạt** | [G5b.md](G5b.md) |
| **G5c** (`CRASH_POINT=saga_before_commit` × 50) | `MINH TRUONG` | **50/50 (100%) thông báo ma** (client nhận `invoice_created` trước khi commit); **21/50 (42%)** hồi phục DB kịp 45s (`p50 = 9.177 ms`, `p95 = 31.251 ms`). | **2 vi phạm `I6.1`** cuối đợt | **Chưa đạt** | [G5c.md](G5c.md) |
| **G5d** (2 replica × 100 phiên × 3 lượt) | `MINH TRUONG` | `POLL=5000ms` đạt **0** trùng do lệch pha tự nhiên, nhưng `isClosingAuctions` chỉ nằm trên RAM từng replica, thiếu `FOR UPDATE SKIP LOCKED` và thiếu partial unique index trên `invoices`/`offers`. | `0` trong điều kiện lệch pha | **Đạt trên mẫu thử (Cảnh báo kiến trúc)** | [G5d.md](G5d.md) |
| **G5e** (100 phiên hết giờ cùng lúc × 3 lượt) | `MINH TRUONG` | `100/100` hóa đơn tạo xong sau **4.976 ms** (`<= 10.000 ms`, ~13,3 ms/phiên). Điểm gãy dự kiến: ~375–750 phiên hết hạn cùng 1 giây. Tải nền riêng Saga `0,6 q/s`. | `I6 = 0` | **Đạt** | [G5e.md](G5e.md) |
| **Security `B1`–`B9`** | `MINH TRUONG` | **8/9 phép thử Không đạt / Cảnh báo** (chỉ `B6` WebSocket private room **Đạt**): **2 CRITICAL** (`B1` default JWT secret `dev-secret-change-me`; `B2` `PATCH/DELETE /auctions/:id` & toàn bộ `/products` không `JwtAuthGuard`), **4 HIGH** (`B3` numeric overflow 500 + cọc 1đ + user `BANNED` còn cọc; `B7` SVG Stored XSS; `B8` `synchronize: true`, CORS `*`, thiếu security headers; `B9` `GET /products` lộ `passwordHash` seller & socket `auction_ended` lộ `winnerId`), **2 MEDIUM** (`B4` không rate limit; `B5` `X-Correlation-ID > 64` gây rollback 500). | **2 Critical, 4 High, 2 Medium** | **Chưa đạt** | [security_b1_b9.md](security_b1_b9.md) |

*(Ghi chú phân tích kiến trúc & đối chiếu BullMQ/Temporal/Saga xem thêm tại [GP5_architecture_analysis.md](GP5_architecture_analysis.md).)*

---

### 1.3. Hạ tầng Đo, Tải Toàn Hệ thống (`S1`–`S6`) & Phía Client (`C1`, `C2`) — `Ly Nady` (+ nhóm hoàn tất)

| Hạng mục | Người thực hiện | Số liệu chính (Trung vị / Đã đo) | Bất biến `I1`–`I5` | Kết luận | Báo cáo |
|---|---|---|---|---|---|
| **C1** Idempotency UI | `Ly Nady` | Chặn response qua Playwright rồi retry cùng `Idempotency-Key` & payload → HTTP `201` (`Idempotent-Replayed: true`), giao diện báo thành công, DB đúng **1 bid**. | **0 trùng** | **Đạt** | [C1.md](C1.md) |
| **C2** Conflict 409 UI | `Ly Nady` | 2 browser gửi đồng thời (lệch 1 ms) → 1 `201`, 1 `409 Conflict`, UI tự thông báo hướng dẫn & cập nhật giá mới. | DB đúng **1 bid** | **Đạt** | [C2.md](C2.md) |
| **S1** Tải R1+R2 (3 × 10 phút) | `Ly Nady` (nhóm hoàn tất) | Read p95 **294,23 ms** (<100ms: ✗), Bid p95 **997,08 ms** (<300ms: ✗), `system_errors` **0,376%** (<1%: ✓), Backend CPU **93,1% (max 106,8%)**, Event Loop Lag p95 **82,9–253,9 ms**, Socket **1.000/1.000** (0 rớt). | **0 vi phạm (3/3)** | **Chưa đạt** | [S1.md](S1.md) |
| **S2** Tăng tải 200 → 5.000 | `Ly Nady` (nhóm hoàn tất) | Bậc 1 (`200/5`): Read **26,8 ms**, Bid **77,7 ms**, 0% lỗi, Lag **38,7 ms** (✓). **Gãy ở Bậc 2 (`500/10`)**: Read **2.596,9 ms**, Bid **649,2 ms**, CPU **103,3%**, Lag **197,8 ms** (tăng tới **501,5 ms** ở bậc 6). PG max **11 conn**. | — | **Chưa đạt** | [S2.md](S2.md) |
| **S3** Burst 0 → 1.000 trong 10s (3 lượt) | `Ly Nady` (nhóm hoàn tất) | Read p95 **7.791,23 ms** (<100ms: ✗), `system_errors` **2,594%** (<1%: ✗), CPU **99,5%**, 285–410 transient socket error khi burst rồi nối lại đủ 999–1.000. | **0 vi phạm (3/3)** | **Chưa đạt** | [S3.md](S3.md) |
| **S4** Soak 30 phút ở R1+R2 | `Ly Nady` (nhóm hoàn tất) | Read p95: 5 phút đầu **181,66 ms** → 5 phút cuối **176,00 ms** (**-3,1%**, `<=+20%`: ✓); `system_errors` **0,077%**; Node RSS **126,6 → 175,4 MB** ổn định; `outbox_events`: **7.225 `PUBLISHED`** (`0 PENDING`); Redis `DBSIZE`: **14.455 keys**. | **0 vi phạm** (`v7226 == v7226`) | **Đạt** | [S4.md](S4.md) |
| **S5** Realtime 1.000 socket (3 × 10 phút) | `Ly Nady` (nhóm hoàn tất) | Delivery p95 **344 ms** (`234–491 ms < 1.000 ms`: ✓); **0 trùng**, **0 đảo thứ tự**; tỉ lệ nhận trong cửa sổ kết nối **99,96%–100%** (thô toàn log k6: `99,47%–99,91%` do 1–11 bid ở 2s cuối sau khi client đóng). | **0 vi phạm (3/3)** | **Đạt có điều kiện** | [S5.md](S5.md) |
| **S6** Restart backend với 1.000 socket (3 lượt) | `Ly Nady` (nhóm hoàn tất) | Restart **~4,61s**; **100% (1.000/1.000)** client tự reconnect & nhận tiếp `auction_updated`; reconnect p50 **9,45s**, p95 **12,12s**, update đầu sau **5,49s**. | **0 vi phạm (3/3)** | **Đạt** | [S6.md](S6.md) |

---

## 2. Những Phát hiện Xuyên suốt Quan trọng Nhất (Cross-Cutting Findings)

1. **Tính nhất quán dữ liệu cốt lõi (`I1`–`I5`) ở luồng đặt giá rất vững:** Qua hơn 432.000 request trong 30 phút (`S4`), các bài burst (`S3`), 1.000 socket restart (`S6`) và 50 bidder tranh chấp đồng thời (`K0b`), luồng đặt giá + Outbox + Cache Lua luôn giữ **0 vi phạm `I1`–`I5`**.
2. **Tương tác `GP3 × GP4` làm hỏng UX đặt giá (`59,5%` bid bị HTTP 400 ở `K0a`/`G4b`):** Vì cache chi tiết phiên chỉ được cập nhật sau vòng lặp outbox (~200 ms), người mua đọc `GET /auctions/:id` liên tục thấy giá cũ. Đồng thời bước nhận offer (`G4f`) sửa `auctions` mà không xóa cache nên hiển thị sai tới **213 giây**.
3. **Điểm nghẽn hiệu năng lớn nhất là CPU Backend 1.0 core + 2 endpoint đọc chưa cache (`G4e`, `S1`, `S2`, `S3`):** `GET /auctions` và `GET /auctions/:id/bids` đánh thẳng Postgres, khiến ngay ở 500 viewers (`S2` bậc 2) CPU đã chạm trần **103%**, đẩy **Event Loop Lag p95 lên 198–501 ms** (trong khi Postgres chỉ dùng tối đa 11–12 kết nối).
4. **Luồng hậu đấu giá (GP5) và Bảo mật (`B1`–`B9`) là hai lỗ hổng nghiêm trọng nhất mức hệ thống:** Có tới **2 lỗ hổng CRITICAL** (token giả mạo từ secret mặc định, khách ẩn danh sửa/xóa `/auctions` và `/products`), **4 lỗ hổng HIGH** (lộ `passwordHash`, SVG Stored XSS, numeric overflow 500, user `BANNED` còn đặt cọc), cùng **200+ vi phạm `I6` và `pg.Pool` self-deadlock** ở `G5a`/`G5b`/`G5c`.
5. **Nền hạ tầng dài ngày (`S4` / `G3`):** Bảng `outbox_events` và danh sách job hoàn tất của BullMQ trong Redis tăng tuyến tính theo thời gian vì chưa có cơ chế dọn/TTL định kỳ.

---

## 3. Lộ trình Khắc phục Ưu tiên cho Phase 2

| Mức ưu tiên | Hạng mục sửa | Phạm vi | Tình trạng / Người phụ trách | Mục tiêu kiểm chứng lại |
|---|---|---|---|---|
| **P0** *(Khẩn cấp – An toàn & Đúng đắn)* | Khắc phục toàn bộ **GP5 (`G5a`–`G5d`)** (`UPCOMING` scan, `pessimistic_write` + partial unique index, post-commit emits, truyền `manager` chống deadlock `payInvoice`) và **Security `B1`–`B9`** (JWT secret strict, Guards/RBAC, DTO `@Max` + ban check, `RateLimitGuard`, `CorrelationId` sanitize, magic-bytes + chặn SVG, security headers + CORS/Swagger, ẩn `passwordHash` & `winnerId`) | `settlements/`, `invoices/`, `deposits/`, `auth/`, `auctions/`, `products/`, `common/`, `main.ts` | **Đã hoàn thành & verify trên nhánh `fix/gp5-security-phase2`** (chờ merge vào `main`) | `G5a`: 100%, `G5b`: 0 `I6`, `G5c`: 0 phantom, `B1–B9`: PASS |
| **P0** *(Sửa kèm khi merge GP5)* | Gọi `AuctionCacheService.invalidate(auctionId)` sau commit trong các bước Saga đổi giá/người thắng (`G4f`) | `settlements.service.ts` | Bổ sung trước khi merge `fix/gp5-security-phase2` lên `main` | `G4f` <= 5s |
| **P1** *(Hiệu năng đọc & CPU)* | Thêm Cache-Aside (hoặc cache TTL ngắn / invalidation) cho `GET /auctions` và `GET /auctions/:id/bids`; cập nhật cache chi tiết ngay sau commit ở `BidsService` (`G4b`); dọn định kỳ `outbox_events` `PUBLISHED` & `removeOnComplete` BullMQ (`S4`) | `auctions.service.ts`, `cache/`, `bids.service.ts`, `outbox/` | Chờ thực hiện (`introvertkid` / nhóm) | `G4e`, `S1`–`S3` đạt R3/R4/R5; tỉ lệ 400 ở `K0a`/`G4b` giảm từ 59,5% về <5% |
| **P2** *(Độ bền & Quan sát)* | Lưu `idempotency_key` trong transaction PostgreSQL (`G2d`/`G2e`); bổ sung log mang `correlationId` cho relay/cache/socket/Saga (`G1b`) và chạy bài chẩn đoán chéo `G1a`; cân nhắc tách worker/Socket.IO khỏi API process | `common/idempotency/`, `bids/`, `outbox/`, `settlements/` | Chờ nhóm quyết định phạm vi | `G2d` 100% 201, `G1b` 6/6 chặng, `G1a` < 5 phút |
