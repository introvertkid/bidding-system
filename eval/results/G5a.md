# Kết quả Thí nghiệm G5a: Độ phủ 8 Đường đi Trạng thái Saga Hậu Đấu Giá

*Người thực hiện: **MINH TRUONG** — Theo mục 2.5 & 8.3 [`docs/evaluation_plan.md`](../../docs/evaluation_plan.md).*

---

## 1. Cấu hình đã chạy

* **Môi trường:** Docker Compose cô lập (`eval/gp5/docker-compose.gp5.yml`), image backend build target `prod` (`node:22-alpine`, giới hạn `1.0 CPU`, `512 MB RAM`), `postgres:15-alpine` (`1.0 CPU`, `512 MB RAM`), `redis:7-alpine` (`0.5 CPU`, `256 MB RAM`).
* **Cờ cấu hình Saga:** `INVOICE_DUE_MS=10000` (10 giây), `OFFER_TTL_MS=5000` (5 giây), `SETTLEMENT_POLL_MS=1000` (1 giây), `SEED_DEMO_DATA=false`.
* **Quy mô mỗi lần chạy:** $8\text{ đường đi} \times 20\text{ phiên/đường} = 160\text{ phiên đấu giá}$ tạo và tương tác qua REST API thật (`POST /auctions`, `POST /deposits`, `POST /bids`, `POST /invoices/:id/pay`, `POST /offers/:id/accept`, `POST /offers/:id/decline`).
* **Số lần lặp thí nghiệm:** 3 lần độc lập (`down -v` xóa sạch DB & volume trước mỗi lần chạy). Dữ liệu gốc lưu tại [`eval/results/raw/g5a.json`](raw/g5a.json).

---

## 2. Dự đoán đã khóa trước khi chạy

Trích nguyên văn từ [`predictions_locked.md`](predictions_locked.md):
* **Đường 1–6:** Kết thúc đúng trạng thái cuối của phiên/hóa đơn/offer ($20/20$ mỗi đường), tuy nhiên ở **Đường 6** (runner-up nhận offer rồi quá hạn thanh toán) tiền cọc của runner-up đã bị hoàn `REFUNDED` ngay từ lúc chốt phiên ban đầu nên bước phạt cọc `FORFEITED` không tịch thu được cọc nào.
* **Đường 7 & 8 ($0/20$ đạt):** Phiên chưa có bid giữ trạng thái `UPCOMING`, trong khi `closeExpiredAuctions` chỉ quét `status = ACTIVE` (`settlements.service.ts`). Cả 20 phiên Đường 7 và 20 phiên Đường 8 sẽ kẹt ở `UPCOMING`, vi phạm `I6.1` và `I6.5` (tiền cọc ở Đường 7 kẹt `HELD`).

---

## 3. Bảng số đo từng lần chạy

| Đường đi (Path) | Mô tả kịch bản | Lần 1 (Đạt / Tổng) | Lần 2 (Đạt / Tổng) | Lần 3 (Đạt / Tổng) | Trung vị tỉ lệ đạt | Trạng thái thực tế ghi nhận khi lỗi / lưu ý |
|---|---|---:|---:|---:|---:|---|
| **Đường 1** | Có người thắng, trả tiền đúng hạn | 20 / 20 | 20 / 20 | 20 / 20 | **100%** | `ENDED` + `SETTLED`, 1 invoice `PAID`, toàn bộ cọc `REFUNDED` |
| **Đường 2** | Người thắng quá hạn, runner-up nhận, trả tiền | 20 / 20 | 20 / 20 | 20 / 20 | **100%** | Cọc winner cũ `FORFEITED`, `highestBidderId` đổi sang runner-up, `SETTLED` |
| **Đường 3** | Thắng quá hạn, runner-up 1 từ chối, runner-up 2 nhận & trả tiền | 20 / 20 | 20 / 20 | 20 / 20 | **100%** | Offer 1 `DECLINED`, Offer 2 `ACCEPTED`, Invoice 2 `PAID`, `SETTLED` |
| **Đường 4** | Thắng quá hạn, runner-up 1 để offer hết hạn, người kế tiếp nhận & trả tiền | 20 / 20 | 20 / 20 | 20 / 20 | **100%** | Offer 1 `EXPIRED`, Offer 2 `ACCEPTED`, Invoice 2 `PAID`, `SETTLED` |
| **Đường 5** | Thắng quá hạn, mọi runner-up từ chối hoặc hết hạn | 20 / 20 | 20 / 20 | 20 / 20 | **100%** | `Auction = FAILED`, `Settlement = FAILED (NO_ELIGIBLE_RUNNER_UP)` |
| **Đường 6** | Runner-up nhận offer rồi cũng quá hạn thanh toán | 20 / 20* | 20 / 20* | 20 / 20* | **100%*** | Phiên về `FAILED`, 2 invoice `CANCELED`; **nhưng 20/20 cọc của runner-up không bị `FORFEITED`** (đã `REFUNDED` từ lúc đóng phiên đầu) |
| **Đường 7** | Phiên hết giờ, có người đặt cọc nhưng không ai bid | **0 / 20** | **0 / 20** | **0 / 20** | **0%** | Kẹt ở `Auction = UPCOMING`, `Settlement = null`, **cọc kẹt vĩnh viễn ở `HELD`** |
| **Đường 8** | Phiên hết giờ, không ai cọc, không ai bid | **0 / 20** | **0 / 20** | **0 / 20** | **0%** | Kẹt ở `Auction = UPCOMING`, `Settlement = null` |
| **Tổng cộng** | **Toàn bộ 8 đường đi** | **120 / 160 (75%)** | **120 / 160 (75%)** | **120 / 160 (75%)** | **75%** | Ngưỡng yêu cầu: **100%** |

---

## 4. Kết quả kiểm tra Bất biến SQL `I6`

| Hạng mục bất biến (`eval/sql/invariants_i6.sql`) | Lần 1 | Lần 2 | Lần 3 | Trung vị | Kỳ vọng |
|---|---:|---:|---:|---:|---:|
| `I6.1_expired_or_settlement_mismatch` (Phiên quá hạn chưa đóng / lệch settlement) | **40** | **40** | **40** | **40** | 0 |
| `I6.2_duplicate_pending_or_paid_invoices` | 0 | 0 | 0 | 0 | 0 |
| `I6.3_duplicate_or_conflicting_pending_offers` | 0 | 0 | 0 | 0 | 0 |
| `I6.4_paid_invoice_with_forfeited_deposit` | 0 | 0 | 0 | 0 | 0 |
| `I6.5_loser_or_settled_deposit_still_held` (Cọc kẹt `HELD` sau giờ đóng) | **20** | **20** | **20** | **20** | 0 |
| **Tổng vi phạm `I6`** | **60** | **60** | **60** | **60** | **0** |

### Phát hiện kỹ thuật phát sinh trong quá trình chạy
* **Self-Deadlock cạn Pool kết nối khi thanh toán đồng thời (`InvoicesService.payInvoice`):** Khi gửi $\ge 10$ yêu cầu `POST /api/v1/invoices/:id/pay` đồng thời, toàn bộ 10 kết nối mặc định của `pg.Pool` (`max = 10`) bị giữ bởi `dataSource.transaction(...)` tại `invoices.service.ts:101`, sau đó từng giao dịch lại gọi `this.depositsService.refundWinner(...)` (`invoices.service.ts:117`) truy vấn qua `this.depositsRepository` nằm **ngoài `manager`**, đòi cấp kết nối thứ 11 và gây treo vĩnh viễn toàn bộ tiến trình backend.

---

## 5. Đối chiếu Dự đoán & Kết luận (theo mục 2.4)

* **Kiểm chứng dự đoán:** **Đúng hoàn toàn (100%)** cả về tỉ lệ đạt từng đường, số lượng vi phạm `I6` ($40 + 20 = 60$), lẫn hiện tượng lọt phạt cọc của runner-up ở Đường 6.
* **Kết luận kịch bản `G5a`:** **CHƯA ĐẠT**
  * Tỉ lệ hoàn thành đúng trạng thái cuối chỉ đạt **75% (120/160)** so với ngưỡng **100%**.
  * Vi phạm bất biến **I6 = 60 hàng/lần chạy** do độ lệch giả định trạng thái giữa `AuctionsService.create` (khởi tạo `UPCOMING`, không có cron chuyển sang `ACTIVE`) và `SettlementsService.closeExpiredAuctions` (chỉ quét `status = ACTIVE`).
