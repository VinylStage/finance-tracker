'use strict';

// 예전 임포트가 남긴 origin='import' 를 'manual' 로 통일한다(#841).
//
// 지금 규칙(src/constants.js)은 CSV·카드·뱅크샐러드 임포트를 'manual' 로 본다.
// 명세서에서 가져온 실제 결제라 사용자 소유라는 뜻이다. 그런데 그 규칙 전에
// 들어온 행이 'import' 로 남아 있었고, 'manual' 만 보는 조건(미분류 정리 #746,
// 월말 추정 추세 #750)에서 빠졌다.
//
// 조건식에 'import' 를 더하지 않고 데이터를 고치는 이유: 'manual' 을 보는 곳이
// 앞으로도 늘어난다. 값이 하나여야 새 조건을 쓸 때마다 기억할 필요가 없다
// (오너 결정 2026-12-11).
//
// 감사 트리거가 이 UPDATE 를 행마다 남긴다. 되돌리려면 그 기록을 보면 된다.

function up(db) {
  db.prepare("UPDATE transactions SET origin = 'manual' WHERE origin = 'import'").run();
}

module.exports = { up };
