# Xác minh sau sửa: luồng đặt giá và cache (G4f, G4b/K0a, G4c, G4e)

*Người thực hiện: introvertkid. Thực hiện các mục **P0 (G4f)** và **P1** trong lộ trình Phase 2 của [SUMMARY_PHASE1.md](SUMMARY_PHASE1.md). Số liệu trước khi sửa lấy từ [`raw/`](raw/); số liệu sau khi sửa ở [`raw_fix/`](raw_fix/). Cùng môi trường, cùng script, cùng số lần chạy với lần đo gốc.*

---

## 1. Thay đổi

| # | Vấn đề (Phase 1) | Sửa | File |
|---|---|---|---|
| 1 | **G4f:** runner-up nhận offer, chi tiết phiên vẫn hiện người thắng cũ khoảng 213 giây | Mọi bước Saga sửa hàng `auctions` (đóng phiên ENDED/FAILED, nhận offer, hết runner-up) xóa cache chi tiết phiên. Lệnh xóa nằm trong `postCommitEmits` nên chỉ chạy sau commit, tránh lượt đọc chen giữa nạp lại dữ liệu cũ | `settlements/settlements.service.ts`, `settlements.module.ts` |
| 2 | **G4b/K0a:** 59,5% bid bị 400 vì cache chỉ cập nhật sau outbox (~200 ms) | `BidsService` gọi `applyBidPlaced` ngay sau commit (cùng Lua script so version). Không `await`: lệnh đi trước mọi lượt đọc sau đó trên cùng kết nối Redis nên vẫn đúng thứ tự. Worker vẫn cập nhật lần nữa, vô hại nhờ so version. Outbox giữ nguyên cho socket | `bids/bids.service.ts`, `bids.module.ts` |
| 3 | **G4e:** `GET /auctions` và `GET /auctions/:id/bids` đọc thẳng Postgres, timeout 15 giây ở 1.000 người xem | `ReadThroughCacheService`: JSON trong Redis, TTL 1 giây cho danh sách và 2 giây cho lịch sử bid; lịch sử bị xóa ngay sau mỗi bid commit; danh sách bị xóa khi tạo/sửa/xóa phiên. Nhiều lượt miss cùng lúc trong một process chỉ gọi DB một lần. Redis lỗi thì đọc DB. Tôn trọng `CACHE_ENABLED=false` | `cache/read-through-cache.service.ts`, `auctions/auctions.service.ts`, `bids/bids.service.ts` |
| 4 | **S4/G3:** bảng `outbox_events` và job BullMQ phình theo thời gian | Mỗi phút xóa theo lô 5.000 hàng `PUBLISHED` cũ hơn `OUTBOX_RETENTION_MS` (mặc định 1 giờ), giữ lại `FAILED`. BullMQ giữ tối đa 1.000 job đã xong trong 10 phút (trước là 1 giờ, không giới hạn số lượng) | `outbox/outbox-relay.service.ts`, `outbox.module.ts` |

Unit test: thêm 11 test (Saga xóa cache sau commit, bid cập nhật cache sau commit và không đụng cache khi thua khóa, cache đọc xuyên, dọn outbox). Toàn bộ **21 suite / 143 test qua**.

**Đánh đổi về độ tươi:** danh sách phiên có thể cũ tối đa 1 giây, lịch sử bid tối đa 2 giây (trường hợp một lượt đọc bắt đầu trước khi commit ghi đè sau lệnh xóa). Chi tiết phiên vẫn cập nhật ngay.

---

## 2. Kết quả trước và sau

Trung vị của 3 lần (min–max trong ngoặc), trừ khi ghi khác.

### 2.1. G4f: chi tiết phiên sau khi runner-up nhận offer (5 phiên song song)

| | Trước | Sau |
|---|---|---|
| Thời gian còn hiển thị giá và người thắng cũ | 212,8–213,8 **giây** | **7–22 ms** |
| Ngưỡng ≤ 5 giây | Không đạt | **Đạt** |

### 2.2. K0a / G4b: 20 bid/giây + 1.000 người xem (optimistic, cache bật)

| Thước đo | Trước | Sau |
|---|---|---|
| Tỉ lệ 400 (giá thấp hơn mức tối thiểu) | 59,5% | **1,4%** (1,2–2,4) |
| Tỉ lệ 409 | 0,1% | 0,1% (0–0,1) |
| Bid thành công/giây (gửi 20/giây) | 8,1 | **19,7** (19,5–19,8) |
| p95 / p99 bid thành công | 25,0 / 57,0 ms | 26,6 / 44,8 ms |
| p95 đọc chi tiết | 5,9 ms | 6,1 ms |
| I1, I2, I4, I5; I3 khớp | 0; khớp | 0; khớp 3/3 |

Mục tiêu của lộ trình (400 dưới 5%): **đạt.** Số bid thành công tăng gấp 2,4 lần mà độ trễ không đổi.

### 2.3. G4c: thời gian đến khi đọc thấy giá mới sau 201 (500 lần)

| Thước đo | Trước | Sau |
|---|---|---|
| p50 / p95 / max | 188 / 204 / 217 ms | **2,8 / 5,2 / 10,4 ms** |
| Lượt đọc đầu tiên sau 201 vẫn thấy giá cũ | 99,8% | **0%** |
| Số lần dữ liệu bị lùi | 0 | 0 |

### 2.4. G4e: 1.000 người xem đọc danh sách, chi tiết, lịch sử bid + 10 bid/giây (script của Ly Nady, `eval/system/run-eval.mjs --scenario=G4e --runs=3`)

| Thước đo | Trước | Sau | Ngưỡng |
|---|---|---|---|
| `GET /auctions` p95 | 14.999 ms (timeout) | **124,9 ms** (116,6–130,5) | < 100 ms |
| `GET /auctions/:id/bids` p95 | 11.898 ms | **178,9 ms** (157,2–185,0) | < 100 ms |
| `GET /auctions/:id` p95 | 13.970 ms | **140,9 ms** (138,4–150,0) | < 100 ms |
| Mọi lượt đọc p95 | 14.998 ms | 147,5 ms (145,7–155,2) | < 100 ms |
| `system_errors` (5xx / timeout) | 18,69% | **0%** (0–0) | < 1% |
| Bid p95 | 6.661 ms | 607 ms (600–630) | ghi nhận |
| Bid thành công | 24 / 325 | 429 / 700 (422–473) | ghi nhận |
| CPU backend trung bình | 100,5% | 90,5% (87,8–91,5) | ghi nhận |
| Event loop lag p95 (trung bình) | n/a | khoảng 50 ms | ghi nhận |
| Tỉ lệ hit Redis | n/a | 81% | ghi nhận |
| I1–I5 | 0 | 0 (3/3) | 0 |

Độ trễ đọc giảm khoảng 100 lần, lỗi về 0, nhưng p95 vẫn **chưa dưới 100 ms**. G4e chuyển từ "sập" sang **chưa đạt sát ngưỡng**. Postgres không còn là nút thắt (tối đa 11 kết nối). Giới hạn còn lại là CPU của một process Node 1 core: vẫn ở khoảng 90%, event loop trễ khoảng 50 ms, cộng thẳng vào mọi request. Muốn xuống dưới 100 ms cần giảm việc mỗi request (ví dụ cache sẵn chuỗi JSON thay vì parse rồi serialize lại, hoặc phân trang lịch sử bid), hoặc thêm CPU/replica.

### 2.5. Không thay đổi

- **G4d** (200 lượt đọc chi tiết cùng lúc khi key vừa bị xóa) vẫn tạo khoảng 200 query (trung vị 200). Chống nạp trùng mới áp dụng cho danh sách và lịch sử bid, chưa áp dụng cho chi tiết phiên. Không có 5xx nên chưa cần sửa.
- **Dọn outbox:** mới kiểm bằng unit test. Thời gian giữ mặc định là 1 giờ, dài hơn mọi lần đo, nên chưa quan sát được trên môi trường thật.

---

## 3. Kết luận

| Kịch bản | Trước | Sau |
|---|---|---|
| G4f | Không đạt (213 giây) | **Đạt** (≤ 22 ms) |
| K0a / G4b: tỉ lệ 400 | 59,5% | **1,4%** (mục tiêu < 5%: đạt) |
| G4c | Đạt (204 ms) | Đạt (5 ms) |
| G4e | Chưa đạt (timeout, 18,7% lỗi) | **Chưa đạt, sát ngưỡng** (p95 117–185 ms, 0% lỗi) |

Hai lỗi nặng nhất của GP4 trong Phase 1 (G4f và tỉ lệ bid trượt 59%) đã được loại bỏ, không làm tăng độ trễ bid, không vi phạm bất biến nào. G4e cần thêm một bước tối ưu CPU mới đạt ngưỡng 100 ms.
