import React from 'react';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Settings from './Settings';
import { ConfirmProvider } from '../components/ConfirmProvider';

// 설정 화면의 '뱅크샐러드 가져오기' 절(#816). 판정은 서버가 한다
// (test/banksaladImport*.test.js). 여기서는 미리보기 없이는 가져오지 않는다는 것과
// 결제수단별 건너뜀 사유를 보여 주는지만 잡는다.

const { get, post, put, del, raw } = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), put: vi.fn(), del: vi.fn(), raw: vi.fn(),
}));

vi.mock('../lib/api', () => ({
  api: { get, post, put, del, raw },
  ApiError: class ApiError extends Error {},
}));

const PREVIEW = {
  preview: true,
  expenseRows: 40,
  otherTypeRows: 10,
  invalid: [],
  totals: { new: 12345, newAmount: 98765, categorized: 10 },
  methods: [{
    method: '가나 합성카드', paymentMethod: '가나카드', new: 12345, newAmount: 98765,
    skipped: { before_since: 0, excluded: 4, refund_pair: 2, refund_unpaired: 1, installment: 1, recurring: 0, duplicate: 20, paid_by_card: 0 },
  }],
  unmapped: [{ method: '합성 페이머니', rows: 3, reason: 'not_card' }],
  unpairedRefunds: [{ method: '가나 합성카드', date: '2026-11-05', amount: -140000, merchant: '합성 캐시백' }],
  excludeUnmatched: [{ index: 2, date: '2026-12-01', amount: -1000 }],
};

const xlsx = () => new File(['bin'], 'banksalad.xlsx', {
  type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
});

async function upload() {
  render(<ConfirmProvider><Settings /></ConfirmProvider>);
  const h = await screen.findByRole('heading', { name: '뱅크샐러드 가져오기' });
  const sec = within(h.closest('section'));
  const input = sec.getByText('뱅크샐러드 파일 선택').closest('label').querySelector('input[type="file"]');
  await userEvent.upload(input, xlsx());
  return sec;
}

beforeEach(() => {
  vi.clearAllMocks();
  get.mockImplementation((url) => {
    if (url.startsWith('/api/settings')) return Promise.resolve({ initial_balance: 0, monthly_income: 0 });
    return Promise.resolve([]);
  });
});

describe('뱅크샐러드 가져오기', () => {
  it('파일을 고르면 미리보기만 요청한다', async () => {
    raw.mockResolvedValue(PREVIEW);
    await upload();
    await waitFor(() => expect(raw).toHaveBeenCalledWith('/api/banksalad-import?preview=true',
      expect.objectContaining({ method: 'POST' })));
    expect(raw).toHaveBeenCalledTimes(1);
    expect(raw.mock.calls[0][1].body.get('file')).toBeTruthy();
  });

  it('결제수단별 신규와 건너뜀 사유, 넣지 않는 결제수단을 보여 준다', async () => {
    raw.mockResolvedValue(PREVIEW);
    const sec = await upload();
    expect(await sec.findByText(/이미 있음 20/)).toBeTruthy();
    expect(sec.getByText(/짝 없는 환불 1/)).toBeTruthy();
    expect(sec.getByText(/2026-11-05 합성 캐시백 -140,000원/)).toBeTruthy();
    expect(sec.getByText(/결제·환불 짝 2/)).toBeTruthy();
    expect(sec.getByText(/등록된 할부 1/)).toBeTruthy();
    expect(sec.getByText(/합성 페이머니\(3건\)/)).toBeTruthy();
    expect(sec.getByText(/제외 목록 4/)).toBeTruthy();
    expect(sec.getByText(/3번 2026-12-01 -1,000원/)).toBeTruthy();
  });

  it('가져오기 버튼을 눌러야 저장 요청을 보낸다', async () => {
    raw.mockResolvedValueOnce(PREVIEW).mockResolvedValueOnce({ preview: false, imported: 12345 });
    const sec = await upload();
    const button = await sec.findByRole('button', { name: '신규 12,345건 가져오기' });
    await userEvent.click(button);
    await waitFor(() => expect(raw).toHaveBeenLastCalledWith('/api/banksalad-import',
      expect.objectContaining({ method: 'POST' })));
    expect(await sec.findByText('12,345건 가져오기 완료')).toBeTruthy();
  });
});
