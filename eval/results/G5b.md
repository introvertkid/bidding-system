# Kết quả Thí nghiệm G5b: Đua tranh Hậu Đấu Giá (Post-Auction Race Conditions)

*Người thực hiện: **MINH TRUONG** — Theo mục 2.5 & 8.3 [`docs/evaluation_plan.md`](../../docs/evaluation_plan.md).*

---

## 1. Cấu hình & Môi trường Thí nghiệm

* **Môi trường:** Docker Compose cô lập (`eval/gp5/docker-compose.gp5.yml`), image backend build target `prod` (`node:22-alpine`, giới hạn `1.0 CPU`, `512 MB RAM`), `postgres:15-alpine` (`1.0 CPU`, `512 MB RAM`), `redis:7-alpine` (`0.5 CPU`, `256 MB RAM`).
* **Cờ cấu hình Saga:** `INVOICE_DUE_MS=30000`, `OFFER_TTL_MS=30000`, `SETTLEMENT_POLL_MS=50` (50ms để tạo áp lực xung đột tối đa trong cửa sổ tranh chấp $\pm 50\text{ ms}$).
* **Kích thích:** Thực hiện **4 cặp thao tác tranh chấp**, mỗi cặp lặp lại **100 lần** qua API thật:
  * **Cặp 1:** Một lượt đặt giá chống bắn tỉa (anti-sniper bid) và tiến trình cron đóng phiên (`closeExpiredAuctions`), kích hoạt đồng thời trong khoảng $\pm 50\text{ ms}$ quanh `endTime`.
  * **Cặp 2:** Yêu cầu thanh toán hóa đơn (`POST /invoices/:id/pay`) và cron xử lý quá hạn (`cancelOverdueInvoices`), kích hoạt đồng thời trong khoảng $\pm 50\text{ ms}$ quanh `dueDate`.
  * **Cặp 3:** Hai yêu cầu chấp nhận cùng một lời mời mua (`POST /offers/:id/accept`) của runner-up được gửi song song đồng thời.
  * **Cặp 4:** Yêu cầu chấp nhận lời mời mua (`POST /offers/:id/accept`) và cron xử lý offer hết hạn (`cancelExpiredOffers`), kích hoạt trong khoảng $\pm 50\text{ ms}$ quanh `expiresAt`.
* **Ngưỡng đạt:** Số lần vi phạm bất biến $I_6$: **0**.
* **Số lần lặp:** 3 lần chạy độc lập (`down -v` sạch sẽ trước mỗi lần). Dữ liệu gốc lưu trữ tại [`eval/results/raw/g5b.json`](raw/g5b.json).

---

## 2. Dự đoán Đã Khóa Trước Khi Chạy

Trích từ [`predictions_locked.md`](predictions_locked.md):
> * **Cặp 1 (Bid anti-sniper vs Cron đóng phiên):** Xuất hiện vi phạm $I_6$ tỷ lệ nhỏ vì cron đọc `expiredAuctions` ngoài transaction và `UPDATE auctions SET status = 'ENDED'` không kiểm tra `version` hay `end_time <= now`, có thể ghi đè phiên vừa được kéo dài hoặc tạo invoice mang giá/người thắng cũ.
> * **Cặp 2 (`payInvoice` vs Cron quá hạn):** Xuất hiện vi phạm $I_6$ khi cả hai đọc `invoice.status = PENDING` ngoài transaction.
> * **Cặp 3 (2 request `acceptOffer` đồng thời):** Vi phạm $I_{6.2}$ rất cao vì `acceptOffer` đọc `offer.status = PENDING` ngoài transaction, làm cả 2 giao dịch cùng tạo hóa đơn `PENDING` trùng cho một phiên.
> * **Cặp 4 (`acceptOffer` vs Cron hết hạn offer):** Xuất hiện vi phạm $I_{6.3}$.
> * **Kết luận dự kiến:** **CHƯA ĐẠT**.

---

## 3. Bảng Kết quả Thực nghiệm Qua 3 Lần Chạy

### 3.1. Tổng hợp Vi phạm Bất biến $I_6$ theo Từng Cặp

| Cặp Tranh Chấp | Kịch bản Thao Tác | Lần 1 | Lần 2 | Lần 3 | Trung vị Vi phạm | Ngưỡng Đạt | Đánh giá |
|---|---|---:|---:|---:|---:|:---:|:---:|
| **Cặp 1** | Anti-sniper Bid vs Cron đóng phiên ($\pm 50\text{ ms}$) | **53** | **40** | **37** | **40** | **0** | **KHÔNG ĐẠT** |
| **Cặp 2** | `payInvoice` vs Cron hủy quá hạn ($\pm 50\text{ ms}$) | **0** | **0** | **0** | **0** | **0** | **ĐẠT** |
| **Cặp 3** | 2 request `acceptOffer` đồng thời cùng một offer | **100** | **100** | **100** | **100** | **0** | **NGHIÊM TRỌNG (100%)** |
| **Cặp 4** | `acceptOffer` vs Cron hết hạn offer ($\pm 50\text{ ms}$) | **0** | **0** | **0** | **0** | **0** | **ĐẠT** |
| **Toàn bộ G5b** | **Tổng vi phạm $I_6$ trung vị trên 400 phiên thử nghiệm** | **153** | **140** | **137** | **140** | **0** | **KHÔNG ĐẠT** |

---

### 3.2. Chi tiết Số đo Từng Cặp

#### Cặp 1: Anti-sniper Bid vs Cron đóng phiên
* **Lần 1:** 2 bid nhận $201\text{ Created}$, 98 bid nhận $400/409$. Số vi phạm $I_{6.1}$ (phiên quá hạn chưa đóng hoặc lệch hóa đơn): **53**.
* **Lần 2:** 1 bid nhận $201\text{ Created}$, 99 bid nhận $400/409$. Số vi phạm $I_{6.1}$: **40**.
* **Lần 3:** 1 bid nhận $201\text{ Created}$, 99 bid nhận $400/409$. Ghi nhận **1 phiên bid trả về 201 Thành công (được kéo dài 60s) nhưng vẫn bị Cron đóng sang `ENDED` trước thời hạn!** Số vi phạm $I_{6.1}$: **37**.
* *Nguyên nhân:* Hàm `closeExpiredAuctions` trong `settlements.service.ts` đọc danh sách `expiredAuctions` ngoài transaction bằng TypeORM `find()`. Tại thời điểm đọc, `endTime < now`. Sau đó `BidsService.placeBid` nhận được bid trong cửa sổ 60s cuối, cộng thêm 60s vào `endTime`. Tuy nhiên, Cron vẫn giữ tham chiếu phiên cũ trong bộ nhớ và tiến hành `UPDATE auctions SET status = 'ENDED'` mà không kiểm tra lại `end_time <= NOW()` hoặc `version`. Hậu quả là phiên bị đóng đè dù người dùng vừa đặt giá thành công!

#### Cặp 2: `payInvoice` vs Cron hủy quá hạn
* **Lần 1:** 1 lượt thanh toán thành công ($200$), 99 lượt nhận $400$ (do Cron quét hủy trước). $I_6 = 0$.
* **Lần 2:** 9 lượt thanh toán thành công ($200$), 91 lượt nhận $400$. $I_6 = 0$.
* **Lần 3:** 1 lượt thanh toán thành công ($200$), 99 lượt nhận $400$. $I_6 = 0$.
* *Nhận xét:* Nhờ `InvoicesService.payInvoice` và `cancelOverdueInvoices` đều cập nhật trạng thái hóa đơn bên trong transaction cục bộ có kiểm tra điều kiện `status = PENDING`, một bên cam kết trước sẽ làm phía bên kia thất bại và trả về $400$. Không phát sinh vi phạm $I_6$ ở cặp này.

#### Cặp 3: Hai yêu cầu `acceptOffer` đồng thời (Điểm Gãy Cực Kỳ Nghiêm Trọng)
* **Kết quả đo đạc:** Cả 3 lần chạy đều ghi nhận **100 / 100 lần ($100\%$)** cả 2 request đồng thời đều nhận phản hồi **$200/201\text{ Thành công}$** (`bothAccepted2xx = 100`).
* **Hậu quả bất biến:** **100 / 100 phiên ($100\%$)** vi phạm bất biến $I_{6.2}$ (`duplicate_pending_or_paid_invoices = 100`).
* **Phân tích cơ chế gãy (Root Cause):**
  Trong [`settlements.service.ts`](file:///e:/bidding-system/backend/src/modules/settlements/settlements.service.ts#L642-L708):
  ```typescript
  async acceptOffer(offerId: string, userId: string) {
    const offer = await this.offersRepository.findOne({ where: { id: offerId } });
    if (offer.status !== OfferStatus.PENDING) { ... } // (1) KIỂM TRA NGOÀI TRANSACTION!

    return this.dataSource.transaction(async (manager) => {
      offer.status = OfferStatus.ACCEPTED;
      await manager.save(Offer, offer); // (2) KHÔNG KHÓA FOR UPDATE

      // (3) TẠO HÓA ĐƠN PENDING MỚI
      const invoice = manager.create(Invoice, {
        auctionId: offer.auctionId,
        winnerId: offer.bidderId,
        amount: offer.offeredPrice,
        status: InvoiceStatus.PENDING,
        dueDate,
      });
      await manager.save(Invoice, invoice);
    });
  }
  ```
  1. Khi 2 request gửi đồng thời, cả 2 cùng thực hiện bước (1) và đọc được `offer.status === PENDING`.
  2. Bước (2) không sử dụng khóa dòng `SELECT ... FOR UPDATE` mà ghi đè trạng thái `ACCEPTED`.
  3. Cả 2 transaction cùng thực thi bước (3), `INSERT` thành công **2 bản ghi hóa đơn `PENDING` có số tiền và người nhận giống hệt nhau** cho cùng 1 phiên đấu giá!
  4. Bảng `invoices` thiếu ràng buộc `UNIQUE INDEX` nên cơ sở dữ liệu chấp nhận cả 2 bản ghi.

#### Cặp 4: `acceptOffer` vs Cron hết hạn offer
* **Kết quả đo đạc:** Ở cả 3 lần chạy, các yêu cầu rơi vào trạng thái tách bạch rõ ràng ($0$ vi phạm $I_6$): hoặc runner-up chấp nhận kịp thời trước khi cron chạy (nhận $200$), hoặc cron đã đánh dấu `EXPIRED` trước nên API trả về $400\text{ BadRequest}$.

---

## 4. Đối chiếu Dự đoán & Kết luận

* **Kiểm chứng dự đoán:** **Chính xác $100\%$**. Thí nghiệm đã chứng minh thực tế dự đoán tại [`predictions_locked.md`](predictions_locked.md):
  * Cặp 1 phát sinh vi phạm $I_{6.1}$ (trung vị 40 vi phạm) và có trường hợp đóng đè phiên vừa kéo dài anti-sniper.
  * Cặp 3 gãy hoàn toàn ($100\%$ tạo hóa đơn trùng lặp, vi phạm nghiêm trọng $I_{6.2}$).
* **Kết luận kịch bản `G5b`:** **KHÔNG ĐẠT** (Tổng vi phạm $I_6$ trung vị là **140**, vượt xa ngưỡng đạt yêu cầu là $0$).

---

## 5. Giải pháp Kiến trúc Khắc phục cho Giai đoạn 2

1. **Khắc phục Cặp 1 (Anti-sniper vs Close):**
   * Trong `closeExpiredAuctions`, câu lệnh cập nhật phiên sang `ENDED` phải đi kèm điều kiện lạc quan:
     ```sql
     UPDATE auctions SET status = 'ENDED'
     WHERE id = :id AND status = 'ACTIVE' AND end_time <= NOW()
     ```
   * Nếu số dòng bị ảnh hưởng (`affected`) bằng $0$ (nghĩa là phiên vừa được anti-sniper kéo dài), lập tức bỏ qua không tạo hóa đơn.
2. **Khắc phục Cặp 3 (Concurrent `acceptOffer`):**
   * Đưa việc kiểm tra `offer.status` vào bên trong Transaction với khóa bi quan:
     ```sql
     const offer = await manager.findOne(Offer, {
       where: { id: offerId },
       lock: { mode: 'pessimistic_write' }
     });
     if (offer.status !== OfferStatus.PENDING) throw new ConflictException(...);
     ```
   * Thêm Partial Unique Index ở mức Database schema:
     ```sql
     CREATE UNIQUE INDEX uq_invoices_one_pending_per_auction 
     ON invoices (auction_id) WHERE status = 'PENDING';
     ```
