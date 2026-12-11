'use strict';

const express = require('express');

const router = express.Router();
const db = require('../db/init');
const { serverError } = require('../utils/errors');
const { isRealDate } = require('../utils/period');
const { detectAnomalies, KINDS } = require('../services/anomalyDetect');

// 평소와 다른 결제(#749). 탐지는 `services/anomalyDetect.js` 순수 함수, 라우트는 읽기와
// «아니다» 판정 기록만 한다. 거래를 지우거나 고치지 않는다.

function parseKinds(raw) {
  if (!raw) return KINDS;
  const list = String(raw).split(',').map((s) => s.trim()).filter(Boolean);
  const unknown = list.filter((k) => !KINDS.includes(k));
  if (unknown.length) return { error: `kinds 는 ${KINDS.join(', ')} 중에서 골라요.` };
  return list;
}

// GET /api/anomalies?from=&to=&kinds=&include_dismissed=1
router.get('/', (req, res) => {
  try {
    const { from, to } = req.query;
    for (const d of [from, to]) {
      if (d && !isRealDate(String(d))) return res.status(400).json({ error: 'from/to 는 YYYY-MM-DD 형식이에요.' });
    }
    const kinds = parseKinds(req.query.kinds);
    if (kinds.error) return res.status(400).json({ error: kinds.error });

    // 비교 기준이 되는 과거 이력은 from 앞까지 읽는다. 수입은 결제가 아니다.
    const rows = db.prepare(`
      SELECT t.id, t.date, t.amount, t.merchant, t.origin
      FROM transactions t JOIN categories c ON c.id = t.category_id
      WHERE c.major_type <> '수입' ${to ? 'AND t.date <= @to' : ''}
    `).all(to ? { to } : {});
    const found = detectAnomalies(rows, { from, to, kinds });

    const dismissed = new Map(db.prepare('SELECT kind, key, reason FROM anomaly_dismissals').all()
      .map((d) => [`${d.kind}|${d.key}`, d.reason]));
    const withState = found.map((a) => ({ ...a, dismissed: dismissed.has(`${a.kind}|${a.key}`) }));
    const data = req.query.include_dismissed ? withState : withState.filter((a) => !a.dismissed);
    res.json({ data, dismissedCount: withState.length - withState.filter((a) => !a.dismissed).length });
  } catch (e) {
    serverError(res, e, 'anomalies');
  }
});

function readKey(body) {
  const kind = String((body || {}).kind || '');
  const key = String((body || {}).key || '').trim();
  if (!KINDS.includes(kind)) return { error: `kind 는 ${KINDS.join(', ')} 중 하나예요.` };
  if (!key || key.length > 500) return { error: 'key 가 없거나 너무 길어요. 목록의 key 를 그대로 주세요.' };
  return { kind, key };
}

// POST /api/anomalies/dismiss — 이 결제는 정상이다.
router.post('/dismiss', (req, res) => {
  try {
    const k = readKey(req.body);
    if (k.error) return res.status(400).json({ error: k.error });
    const reason = req.body.reason == null ? null : String(req.body.reason).slice(0, 200);
    const r = db.prepare('INSERT OR IGNORE INTO anomaly_dismissals (kind, key, reason) VALUES (?, ?, ?)').run(k.kind, k.key, reason);
    res.json({ ok: true, created: r.changes });
  } catch (e) {
    serverError(res, e, 'anomalies');
  }
});

// POST /api/anomalies/restore — 판정을 되돌린다. 되돌릴 길이 없으면 실수로 누른 것이 영영 안 보인다.
router.post('/restore', (req, res) => {
  try {
    const k = readKey(req.body);
    if (k.error) return res.status(400).json({ error: k.error });
    const r = db.prepare('DELETE FROM anomaly_dismissals WHERE kind = ? AND key = ?').run(k.kind, k.key);
    res.json({ ok: true, restored: r.changes });
  } catch (e) {
    serverError(res, e, 'anomalies');
  }
});

module.exports = router;
