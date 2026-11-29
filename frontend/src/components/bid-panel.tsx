
'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useRef, useState, type FormEvent } from 'react';
import { ApiError, clientApi } from '@/lib/api';
import { useSessionUser } from '@/lib/use-session-user';

const currency = new Intl.NumberFormat('vi-VN', {
  style: 'currency',
  currency: 'VND',
  maximumFractionDigits: 0,
});

type BidPanelProps = {
  auctionId: string;
  sellerId: string;
  minNextBid: number;
};

type PendingBid = {
  auctionId: string;
  userId: string;
  amount: number;
  key: string;
};

export default function BidPanel({
  auctionId,
  sellerId,
  minNextBid,
}: BidPanelProps) {
  const router = useRouter();
  const user = useSessionUser();

  const [amount, setAmount] = useState('');
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const inputRef = useRef<HTMLInputElement>(null);

  // Lưu key để retry cùng một thao tác đặt giá.
  const pendingBidRef = useRef<PendingBid | null>(null);

  // Chặn double-submit ngay cả khi React chưa render lại.
  const submittingRef = useRef(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (submittingRef.current || !user?.id) return;

    const bid = Number(amount);
    const previous = pendingBidRef.current;
    const isRetry = previous !== null &&
      previous.auctionId === auctionId &&
      previous.userId === user.id &&
      previous.amount === bid;
    let nextError = '';

    if (!amount.trim()) {
      nextError = 'Vui lòng nhập giá trả.';
    } else if (!Number.isFinite(bid) || bid <= 0) {
      nextError = 'Giá trả phải lớn hơn 0.';
    } else if (!isRetry && bid < minNextBid) {
      nextError = `Giá trả phải tối thiểu ${currency.format(minNextBid)}.`;
    }

    setError('');
    setSuccess('');

    if (nextError) {
      setError(nextError);
      inputRef.current?.focus();
      return;
    }

    // Nếu retry cùng phiên, cùng giá thì giữ nguyên key.
    // Nếu là thao tác mới thì sinh UUID mới.
    let pendingBid = pendingBidRef.current;

    if (
      !pendingBid ||
      pendingBid.auctionId !== auctionId ||
      pendingBid.userId !== user.id ||
      pendingBid.amount !== bid
    ) {
      pendingBid = {
        auctionId,
        userId: user.id,
        amount: bid,
        key: crypto.randomUUID(),
      };

      pendingBidRef.current = pendingBid;
    }

    submittingRef.current = true;
    setSubmitting(true);

    try {
      await clientApi(`/auctions/${auctionId}/bids`, {
        method: 'POST',
        headers: {
          'Idempotency-Key': pendingBid.key,
        },
        body: JSON.stringify({
          amount: pendingBid.amount,
        }),
      });

      // Thành công: thao tác đã hoàn tất.
      // Lần đặt giá tiếp theo phải có key mới.
      pendingBidRef.current = null;

      setAmount('');
      setError('');
      setSuccess(`Đặt giá ${currency.format(bid)} thành công.`);

      // Cập nhật dữ liệu server.
      router.refresh();
    } catch (err) {
      if (err instanceof ApiError) {
        const inProgress = err.status === 409 &&
          err.message.includes('Yêu cầu đang được xử lý');

        if (err.status === 0 || err.status >= 500 || inProgress) {
          // Kết quả chưa chắc chắn: giữ nguyên key và payload.
          setError(inProgress
            ? 'Yêu cầu đang được xử lý. Vui lòng chờ rồi bấm Đặt giá lại với cùng số tiền.'
            : 'Chưa xác nhận được kết quả. Khi kết nối ổn định, hãy bấm Đặt giá lại với cùng số tiền.');
        } else {
          // Backend đã trả lỗi xác định: thao tác mới cần key mới.
          pendingBidRef.current = null;
          if (err.status === 409) {
            setError('Giá vừa thay đổi. Đang cập nhật giá mới; hãy kiểm tra giá tối thiểu, nhập giá phù hợp và thử lại.');
            router.refresh();
          } else {
            setError(err.message);
            if (err.status === 400) router.refresh();
          }
        }
      } else {
        // Không biết request đã commit hay chưa: giữ key.
        setError('Chưa xác nhận được kết quả. Vui lòng thử lại với cùng số tiền.');
      }

      inputRef.current?.focus();
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  if (user === null) {
    return (
      <p className="mt-6 border-t border-[#182b25]/10 pt-5 text-sm text-[#64716a]">
        <Link
          href="/login"
          className="font-medium text-[#234e3c] underline underline-offset-4"
        >
          Đăng nhập
        </Link>{' '}
        để tham gia đặt giá.
      </p>
    );
  }

  if (user?.id === sellerId) {
    return (
      <p className="mt-6 border-t border-[#182b25]/10 pt-5 text-sm text-[#64716a]">
        Đây là phiên đấu giá của bạn.
      </p>
    );
  }

  return (
    <form
      noValidate
      onSubmit={handleSubmit}
      className="mt-6 border-t border-[#182b25]/10 pt-5"
    >
      <label
        htmlFor="bid-amount"
        className="mb-2 block text-sm font-medium"
      >
        Giá trả của bạn
      </label>

      <div className="flex items-center gap-3">
        <input
          ref={inputRef}
          id="bid-amount"
          name="amount"
          type="number"
          step="any"
          required
          min={minNextBid}
          placeholder={String(minNextBid)}
          value={amount}
          disabled={submitting}
          onChange={(event) => {
            const nextAmount = event.target.value;

            // Đổi giá là bắt đầu thao tác đặt giá khác.
            if (nextAmount !== amount) {
              pendingBidRef.current = null;
            }

            setAmount(nextAmount);
            setError('');
            setSuccess('');
          }}
          aria-invalid={Boolean(error)}
          aria-describedby={
            error
              ? 'bid-currency bid-hint bid-error'
              : 'bid-currency bid-hint'
          }
          className={`min-w-0 flex-1 rounded-md border bg-white px-4 py-2.5 text-base sm:text-sm ${
            error
              ? 'border-[#a34539]'
              : 'border-[#182b25]/20'
          }`}
        />

        <span
          id="bid-currency"
          className="text-sm text-[#64716a]"
        >
          VNĐ
        </span>
      </div>

      <p
        id="bid-hint"
        className="mt-2 text-xs text-[#64716a]"
      >
        Giá tối thiểu: {currency.format(minNextBid)}
      </p>

      {error && (
        <p
          id="bid-error"
          role="alert"
          className="mt-2 text-sm text-[#a34539]"
        >
          {error}
        </p>
      )}

      {success && (
        <p
          role="status"
          className="mt-2 text-sm text-[#234e3c]"
        >
          {success}
        </p>
      )}

      <button
        type="submit"
        disabled={submitting}
        className="mt-4 w-full rounded-md bg-[#234e3c] px-4 py-2.5 text-sm font-medium text-white hover:bg-[#163b2b] disabled:opacity-60"
      >
        {submitting ? 'Đang đặt giá…' : 'Đặt giá'}
      </button>
    </form>
  );
}
