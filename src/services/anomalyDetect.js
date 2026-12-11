'use strict';

// 평소와 다른 결제를 찾는다(#749). DB 를 모르는 순수 함수다 — 경계를 자주 고치게 될 것이라
// `recurrenceDetect.js` 처럼 거래 배열을 받아 후보만 돌려준다.
//
// 사기 탐지가 아니다. 이 기기에 기록된 거래 기준으로 «평소와 다름» 일 뿐이다. 결과를 자동으로
// 지우거나 고치지 않는다. 판단은 사용자가 한다.
//
// 종류
//   amount_spike         같은 가맹점 이전 결제 중앙값의 SPIKE_RATIO 배 이상(이전 결제 MIN_HISTORY 회 이상일 때만)
//   new_merchant_large   처음 보는 가맹점의 LARGE_AMOUNT 원 이상 결제
//   price_change         같은 금액이 STABLE_RUN 회 이어지다 금액이 바뀜(구독료 인상 등)
//   same_day_duplicate   같은 날·같은 금액·같은 가맹점 2건 이상(이중 결제 의심)

const SPIKE_RATIO = 3;
const MIN_HISTORY = 4;
const LARGE_AMOUNT = 200000;
const STABLE_RUN = 3;
const KINDS = ['amount_spike', 'new_merchant_large', 'price_change', 'same_day_duplicate'];

function median(nums) {
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function normalizeMerchant(name) {
  return String(name || '').replace(/\s+/g, ' ').trim();
}

function won(n) {
  return `${Math.round(n).toLocaleString('ko-KR')}원`;
}

/**
 * @param {Array<{id, date, amount, merchant, origin?}>} rows 지출 거래(기간 앞 이력 포함). 파생 거래는 걸러낸다
 * @param {{from?: string, to?: string, kinds?: string[], spikeRatio?: number, minHistory?: number,
 *          largeAmount?: number, stableRun?: number}} opts from/to 는 결과로 낼 거래의 날짜 범위(포함)
 * @returns {Array<{kind, key, transactionIds, merchant, date, explanation, evidence, severity}>}
 */
function detectAnomalies(rows, opts = {}) {
  const {
    from = null, to = null, kinds = KINDS,
    spikeRatio = SPIKE_RATIO, minHistory = MIN_HISTORY, largeAmount = LARGE_AMOUNT, stableRun = STABLE_RUN,
  } = opts;
  const want = new Set(kinds);
  const inRange = (d) => (!from || d >= from) && (!to || d <= to);

  const tx = (Array.isArray(rows) ? rows : [])
    .filter((r) => r && (!r.origin || r.origin === 'manual'))
    .filter((r) => Number(r.amount) > 0 && /^\d{4}-\d{2}-\d{2}$/.test(String(r.date)))
    .map((r) => ({ id: r.id, date: String(r.date), amount: Number(r.amount), merchant: normalizeMerchant(r.merchant) }))
    .filter((r) => r.merchant)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id));

  const byMerchant = new Map();
  for (const t of tx) {
    if (!byMerchant.has(t.merchant)) byMerchant.set(t.merchant, []);
    byMerchant.get(t.merchant).push(t);
  }

  const out = [];
  for (const [merchant, list] of byMerchant) {
    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      if (!inRange(t.date)) continue;
      const prior = list.slice(0, i);
      let spiked = false;

      if (want.has('amount_spike') && prior.length >= minHistory) {
        const m = median(prior.map((p) => p.amount));
        const ratio = m > 0 ? t.amount / m : 0;
        if (ratio >= spikeRatio) {
          spiked = true;
          out.push({
            kind: 'amount_spike',
            key: `tx:${t.id}`,
            transactionIds: [t.id],
            merchant,
            date: t.date,
            explanation: `이 가맹점 이전 ${prior.length}회 중앙값 ${won(m)}, 이번 ${won(t.amount)}(${Math.round(ratio * 10) / 10}배)`,
            evidence: { median: m, thisAmount: t.amount, ratio: Math.round(ratio * 100) / 100, samples: prior.length },
            severity: ratio >= spikeRatio * 2 ? 'high' : 'medium',
          });
        }
      }

      if (want.has('new_merchant_large') && prior.length === 0 && t.amount >= largeAmount) {
        out.push({
          kind: 'new_merchant_large',
          key: `tx:${t.id}`,
          transactionIds: [t.id],
          merchant,
          date: t.date,
          explanation: `처음 기록된 가맹점에서 ${won(t.amount)} 결제`,
          evidence: { thisAmount: t.amount, threshold: largeAmount },
          severity: 'medium',
        });
      }

      // 급증으로 이미 잡힌 결제는 가격 변경으로 또 내지 않는다. 한 결제가 두 줄로 뜨면
      // 하나만 «아니다» 처리해도 다른 줄이 남는다.
      if (want.has('price_change') && !spiked && prior.length >= stableRun) {
        const run = prior.slice(-stableRun);
        const base = run[0].amount;
        const stable = run.every((p) => p.amount === base);
        if (stable && t.amount !== base) {
          const change = (t.amount - base) / base;
          out.push({
            kind: 'price_change',
            key: `tx:${t.id}`,
            transactionIds: [t.id],
            merchant,
            date: t.date,
            explanation: `${stableRun}회 연속 ${won(base)} 이던 결제가 ${won(t.amount)}(${change > 0 ? '+' : ''}${Math.round(change * 1000) / 10}%)로 바뀜`,
            evidence: { before: base, after: t.amount, changeRatio: Math.round(change * 1000) / 1000, stableRun },
            severity: change > 0 ? 'medium' : 'low',
          });
        }
      }
    }

    if (want.has('same_day_duplicate')) {
      const groups = new Map();
      for (const t of list) {
        if (!inRange(t.date)) continue;
        const k = `${t.date}|${t.amount}`;
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(t);
      }
      for (const g of groups.values()) {
        if (g.length < 2) continue;
        const ids = g.map((t) => t.id).sort((a, b) => a - b);
        out.push({
          kind: 'same_day_duplicate',
          key: `tx:${ids.join(',')}`,
          transactionIds: ids,
          merchant,
          date: g[0].date,
          explanation: `같은 날 같은 가맹점에서 ${won(g[0].amount)} 결제가 ${g.length}건`,
          evidence: { amount: g[0].amount, count: g.length },
          severity: 'medium',
        });
      }
    }
  }

  const sev = { high: 0, medium: 1, low: 2 };
  return out.sort((a, b) => sev[a.severity] - sev[b.severity] || (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

module.exports = { detectAnomalies, KINDS, SPIKE_RATIO, MIN_HISTORY, LARGE_AMOUNT, STABLE_RUN };
