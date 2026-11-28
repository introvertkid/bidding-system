-- ============================================================================
-- Bất biến I1–I5: luồng đặt giá (docs/evaluation_plan.md mục 2.3 & 12.3)
-- Người phụ trách: introvertkid
--
-- Mỗi dòng trả về số hàng vi phạm; kỳ vọng = 0.
-- Phần không kiểm được bằng SQL thì script đo tự kiểm:
--   I3: so bid_count (dòng cuối) với số response 201 không có header Idempotent-Replayed.
--   I5: version trong cache Redis phải bằng auctions.version.
-- I4 chỉ có nghĩa khi chạy EVENT_PUBLISH_MODE=outbox.
-- I5 chạy sau khi dừng tải 5 giây.
-- ============================================================================

WITH
-- I1: mỗi phiên có tối đa một bid VALID
i1 AS (
    SELECT auction_id
    FROM bids
    WHERE status = 'VALID'
    GROUP BY auction_id
    HAVING COUNT(*) > 1
),
-- I2: phiên có bid thì giá hiện tại = bid lớn nhất và người dẫn đầu là chủ bid đó
top_bid AS (
    SELECT DISTINCT ON (auction_id) auction_id, bidder_id, amount
    FROM bids
    ORDER BY auction_id, amount DESC, created_at ASC
),
i2 AS (
    SELECT a.id
    FROM auctions a
    JOIN top_bid t ON t.auction_id = a.id
    WHERE a.current_price <> t.amount
       OR a.highest_bidder_id IS DISTINCT FROM t.bidder_id
),
-- I4: mỗi bid đúng một outbox BID_PLACED; không có sự kiện nào thiếu bid
outbox_bid AS (
    SELECT (payload -> 'update' -> 'bid' ->> 'id')::uuid AS bid_id
    FROM outbox_events
    WHERE event_type = 'BID_PLACED'
),
i4 AS (
    SELECT b.id
    FROM bids b
    LEFT JOIN outbox_bid o ON o.bid_id = b.id
    GROUP BY b.id
    HAVING COUNT(o.bid_id) <> 1
    UNION ALL
    SELECT o.bid_id
    FROM outbox_bid o
    LEFT JOIN bids b ON b.id = o.bid_id
    WHERE b.id IS NULL
),
-- I5 (phần SQL): không còn outbox PENDING
i5 AS (
    SELECT id FROM outbox_events WHERE status = 'PENDING'
)
SELECT 'I1_more_than_one_valid_bid' AS invariant_id, COUNT(*)::int AS violations FROM i1
UNION ALL
SELECT 'I2_price_or_leader_mismatch', COUNT(*)::int FROM i2
UNION ALL
SELECT 'I4_bid_outbox_mismatch', COUNT(*)::int FROM i4
UNION ALL
SELECT 'I5_outbox_pending', COUNT(*)::int FROM i5
UNION ALL
SELECT 'bid_count', COUNT(*)::int FROM bids
ORDER BY invariant_id;
