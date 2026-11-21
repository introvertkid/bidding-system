-- ============================================================================
-- Bất biến I6: Saga hậu đấu giá (docs/evaluation_plan.md - mục 2.3 & 12.4)
-- Người phụ trách: MINH TRUONG
--
-- Quy ước: Mỗi bất biến trả về số hàng vi phạm (violations); kỳ vọng = 0.
-- Chạy sau khi tiến trình quét Saga đã qua ít nhất 1 chu kỳ ổn định sau tải.
-- Có thể ghép khối CTE `i6_total` vào `eval/sql/invariants.sql` chung của nhóm.
-- ============================================================================

WITH
-- I6.1: Mọi phiên đã hết giờ phải nằm ở đúng một trạng thái kết thúc hợp lệ
-- ('ENDED', 'FAILED', 'CANCELED') và đồng bộ với bảng settlements.
i6_unclosed_or_mismatched_auctions AS (
    SELECT a.id AS auction_id,
           a.status::text AS auction_status,
           s.status::text AS settlement_status
    FROM auctions a
    LEFT JOIN settlements s ON s.auction_id = a.id
    WHERE
        -- Đã quá giờ kết thúc nhưng phiên chưa chuyển sang trạng thái đóng
        (a.end_time <= (NOW() AT TIME ZONE 'UTC')
         AND a.status NOT IN ('ENDED', 'FAILED', 'CANCELED'))
        -- Phiên ENDED bắt buộc phải có bản ghi settlement hợp lệ (không phải FAILED)
        OR (a.status = 'ENDED'
            AND (s.id IS NULL OR s.status = 'FAILED'))
        -- Phiên ENDED đang chờ thanh toán hoặc đã SETTLED thì người thắng của Settlement phải khớp highest_bidder_id của Auction
        OR (a.status = 'ENDED'
            AND s.status IN ('INVOICE_PENDING', 'SETTLED')
            AND s.winner_id IS DISTINCT FROM a.highest_bidder_id)
        -- Hóa đơn PENDING hoặc PAID phải khớp giá hiện tại của phiên ENDED
        OR (a.status = 'ENDED'
            AND EXISTS (
                SELECT 1 FROM invoices i
                WHERE i.auction_id = a.id
                  AND i.status IN ('PENDING', 'PAID')
                  AND (i.winner_id IS DISTINCT FROM a.highest_bidder_id OR i.amount <> a.current_price)
            ))
        -- Phiên FAILED sau khi hết giờ mà có settlement thì settlement cũng phải FAILED
        OR (a.status = 'FAILED'
            AND s.id IS NOT NULL
            AND s.status <> 'FAILED')
        -- Settlement đã SETTLED nhưng không có đúng 1 hóa đơn PAID
        OR (s.status = 'SETTLED'
            AND (SELECT COUNT(*) FROM invoices i
                 WHERE i.auction_id = a.id AND i.status = 'PAID') <> 1)
),

-- I6.2: Mỗi phiên có tối đa 1 hóa đơn PENDING (và tối đa 1 hóa đơn PAID)
i6_duplicate_active_invoices AS (
    SELECT i.auction_id
    FROM invoices i
    GROUP BY i.auction_id
    HAVING COUNT(*) FILTER (WHERE i.status = 'PENDING') > 1
        OR COUNT(*) FILTER (WHERE i.status = 'PAID') > 1
),

-- I6.3: Mỗi phiên có tối đa 1 offer PENDING; và không thể vừa có invoice PENDING vừa có offer PENDING
i6_invalid_pending_offers AS (
    SELECT a.id AS auction_id
    FROM auctions a
    LEFT JOIN offers o ON o.auction_id = a.id AND o.status = 'PENDING'
    LEFT JOIN invoices i ON i.auction_id = a.id AND i.status = 'PENDING'
    GROUP BY a.id
    HAVING COUNT(DISTINCT o.id) > 1
        OR (COUNT(DISTINCT o.id) >= 1 AND COUNT(DISTINCT i.id) >= 1)
),

-- I6.4: Không có cặp (hóa đơn PAID, cọc FORFEITED) của cùng người dùng và cùng phiên
i6_paid_but_forfeited AS (
    SELECT i.id AS invoice_id, d.id AS deposit_id
    FROM invoices i
    JOIN deposits d
      ON d.auction_id = i.auction_id
     AND d.user_id = i.winner_id
    WHERE i.status = 'PAID'
      AND d.status = 'FORFEITED'
),

-- I6.5: Cọc của người thua (hoặc của mọi người trong phiên FAILED/CANCELED/SETTLED,
-- hoặc phiên đã hết giờ không có người thắng) không được còn ở trạng thái HELD
i6_unrefunded_deposits AS (
    SELECT d.id AS deposit_id, d.auction_id, d.user_id
    FROM deposits d
    JOIN auctions a ON a.id = d.auction_id
    LEFT JOIN settlements s ON s.auction_id = a.id
    WHERE d.status = 'HELD'
      AND (
          -- Phiên đã FAILED hoặc CANCELED: không ai được giữ cọc HELD
          a.status IN ('FAILED', 'CANCELED')
          -- Phiên đã SETTLED hoàn tất: cả người thắng cũng phải được REFUNDED
          OR s.status = 'SETTLED'
          -- Phiên ENDED: người không phải đương kim winner không được còn cọc HELD
          OR (a.status = 'ENDED'
              AND d.user_id IS DISTINCT FROM COALESCE(s.winner_id, a.highest_bidder_id))
          -- Phiên đã quá giờ kết thúc nhưng không có người dẫn đầu mà cọc vẫn bị giữ
          OR (a.end_time <= (NOW() AT TIME ZONE 'UTC')
              AND a.highest_bidder_id IS NULL)
      )
),

i6_breakdown AS (
    SELECT 'I6.1_expired_or_settlement_mismatch' AS check_id, COUNT(*)::int AS violations FROM i6_unclosed_or_mismatched_auctions
    UNION ALL
    SELECT 'I6.2_duplicate_pending_or_paid_invoices', COUNT(*)::int FROM i6_duplicate_active_invoices
    UNION ALL
    SELECT 'I6.3_duplicate_or_conflicting_pending_offers', COUNT(*)::int FROM i6_invalid_pending_offers
    UNION ALL
    SELECT 'I6.4_paid_invoice_with_forfeited_deposit', COUNT(*)::int FROM i6_paid_but_forfeited
    UNION ALL
    SELECT 'I6.5_loser_or_settled_deposit_still_held', COUNT(*)::int FROM i6_unrefunded_deposits
)

SELECT 'I6' AS invariant_id, COALESCE(SUM(violations), 0)::int AS violations
FROM i6_breakdown
UNION ALL
SELECT check_id AS invariant_id, violations
FROM i6_breakdown
ORDER BY invariant_id;
