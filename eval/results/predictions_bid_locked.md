# Dự đoán trước khi đo: luồng đặt giá (K0, GP1–GP4)

*Người thực hiện: **introvertkid**. Ghi theo quy ước mục 12.6 `docs/evaluation_plan.md` trước khi chạy bất kỳ thí nghiệm nào trong `eval/bid/`. Không sửa file này sau khi có số.*

Các dự đoán dưới đây chép nguyên ý từ `docs/evaluation_plan.md` (commit `74b52fd`, 17/11/2026), bổ sung những điểm thấy thêm khi viết công tắc.

## K0: Tranh chấp khóa

| Kịch bản | Dự đoán |
|---|---|
| K0a | Optimistic: tỉ lệ 409 khoảng 10–30% ở 20 yêu cầu/giây. Pessimistic: không có 409 nhưng p95 cao hơn |
| K0b | Optimistic: mỗi đợt đúng 1 bid thành công, 49 lượt nhận 409; bid cao nhất thắng khoảng 2% số đợt. Pessimistic: mỗi đợt khoảng 4–5 bid thành công (H₅₀ ≈ 4,5), bid cao nhất luôn thắng, các lượt còn lại nhận 400 chứ không phải 409 |
| Bổ sung | Bidder đọc giá qua `GET /auctions/:id` (có cache, trễ khoảng 200 ms sau commit) nên ở K0a sẽ có thêm một phần đáng kể mã 400 "giá thấp hơn mức tối thiểu" ở cả hai phương án |

## GP1: Correlation ID

| Kịch bản | Dự đoán |
|---|---|
| G1b | Không đạt hoàn toàn: relay chỉ ghi log khi lỗi nên chặng outbox không có dòng log mang ID khi bình thường; `BidsService` không ghi log khi thành công; ba cron Saga không mang ID |
| G1a | Không chạy được một mình (cần một thành viên khác làm người chẩn đoán) |

## GP2: Idempotency Key

| Kịch bản | Dự đoán |
|---|---|
| G2a | Bật: 100% lượt gửi lại nhận 201 trùng nội dung. Tắt: 0%, mọi lượt gửi lại nhận 400 "Bạn đang là người trả giá cao nhất". Số bid trùng bằng 0 ở cả hai |
| G2b | Bật: đúng 1 bid mỗi lượt, còn lại 409 (đang xử lý) hoặc 201 phát lại, không 5xx. Tắt: 1 bid, 9 lượt còn lại nhận 409 (optimistic lock) hoặc 400 |
| G2c | Bật: 100% nhận 422 |
| G2d | Không đạt: sau 5 giây nhận 409 vì key còn ở trạng thái đang xử lý; sau 40 giây key đã hết hạn, handler chạy lại và trả 400 |
| G2e | Bật: gần 100% yêu cầu bid thất bại trong lúc Redis chết. Tắt: bid vẫn ghi được vào DB |
| Chi phí | p95 thêm không quá 10 ms |

## GP3: Transactional Outbox

| Kịch bản | Dự đoán |
|---|---|
| G3a | Direct mất 100% (theo cách dựng), outbox mất 0 |
| G3b | Direct mất khoảng 200 sự kiện mỗi lần (20 bid/giây × 10 giây). Outbox mất 0, có trùng nhưng vô hại |
| Bổ sung | Redis trong môi trường đo không lưu xuống đĩa. Job đã được relay đánh dấu `PUBLISHED` nhưng worker chưa lấy ra lúc Redis chết sẽ mất ngay cả ở chế độ outbox. Khoảng hở này nhỏ (worker xử lý trong vài ms) nên dự đoán outbox mất 0 hoặc rất ít |
| Chi phí | Độ trễ commit đến worker: outbox p50 khoảng 100 ms, p95 khoảng 250 ms; direct dưới 10 ms. Relay có trần thông lượng vì gọi `queue.add` tuần tự trong lúc giữ transaction |

## GP4: Cache-Aside

| Kịch bản | Dự đoán |
|---|---|
| G4a | Bật cache chịu được ít nhất gấp 3 lần số yêu cầu đọc so với khi tắt |
| G4b | Tắt cache làm p95 của bid tăng ít nhất gấp đôi |
| G4c | p95 khoảng 250 ms; người vừa bid đọc lại sẽ thấy giá cũ trong khoảng đó |
| G4d | 200 lượt đọc đều xuống Postgres (không có cơ chế chặn nạp trùng) |
| G4f | Không đạt: nhận offer đổi người thắng nhưng không xóa cache; dữ liệu cũ tồn tại đến khi key hết hạn (TTL 300 giây tính từ lần nạp, không được gia hạn khi có bid) |
