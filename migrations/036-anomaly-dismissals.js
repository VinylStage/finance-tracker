'use strict';

// 이상거래 «아니다» 판정(#749, 오너 승인 2026-12-11).
//
// 반복 거래 제안 거절(024)과 같은 이유로 DB 에 남긴다. "이번엔 안 본다" 가 아니라
// "이 결제는 정상이다" 라는 지속적 판단이라 기기를 바꿔도 유지돼야 한다. 안 남기면
// 같은 결제가 매번 다시 떠서 사용자가 확인을 그만둔다.
//
// key 는 탐지 모듈(`services/anomalyDetect.js`)이 만든다. 거래 id 를 담으므로 그 거래가
// 지워지면 판정도 의미가 없어지지만, 행이 남아도 해가 없어 지우지 않는다.

function up(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS anomaly_dismissals (
      id INTEGER PRIMARY KEY,
      kind TEXT NOT NULL,
      key TEXT NOT NULL,
      reason TEXT,
      dismissed_at TEXT DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(kind, key)
    )
  `);
}

module.exports = { up };
