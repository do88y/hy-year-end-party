// 부하 테스트: 가상 참가자가 동시에 입장하고, 문제가 시작되면 동시에 답을 제출합니다.
// 사용: TARGET=https://주소 ADMIN_KEY=비밀번호 USERS=80 node loadtest/loadtest.js
// 주의: 가상 참가자와 퀴즈 한 문제가 실제 상태에 남으므로 끝난 뒤 /reset 이 필요합니다.
const { io } = require('socket.io-client');

const TARGET = (process.env.TARGET || 'http://localhost:3000').replace(/\/$/, '');
const KEY = process.env.ADMIN_KEY || 'admin1234';
const N = Number(process.env.USERS || 80);
const ANSWER = process.env.ANSWER || '1'; // 정답 번호/텍스트를 넣으면 1등 자동 마감 경로까지 테스트
const RAMP_MS = Number(process.env.RAMP_MS || 0); // 입장을 이 시간에 걸쳐 분산 (0이면 동시 입장)
const P95_LIMIT = Number(process.env.P95_LIMIT_MS || 3000);
const RESET = process.env.RESET == 'yes'; // 끝나고 /reset 호출 (행사 전 리허설에서만 사용)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (a, p) => {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.ceil((s.length * p) / 100) - 1)];
};
const stat = (name, a, total) =>
  `${name.padEnd(14)} 성공 ${a.length}/${total}  중앙 ${pct(a, 50)}ms  p95 ${pct(a, 95)}ms  최대 ${pct(a, 100)}ms`;

function connect() {
  return new Promise((resolve, reject) => {
    const s = io(TARGET, { reconnection: false });
    const t = setTimeout(() => reject(new Error('연결 시간 초과')), 20000);
    s.on('connect', () => {
      clearTimeout(t);
      resolve(s);
    });
    s.on('connect_error', (e) => {
      clearTimeout(t);
      reject(e);
    });
  });
}
function waitFor(c, pred, ms = 20000) {
  return new Promise((resolve, reject) => {
    if (c.state && pred(c.state)) return resolve();
    const h = (st) => {
      if (pred(st)) {
        clearTimeout(t);
        c.s.off('state', h);
        resolve();
      }
    };
    const t = setTimeout(() => {
      c.s.off('state', h);
      reject(new Error('시간 초과'));
    }, ms);
    c.s.on('state', h);
  });
}
async function timed(fn) {
  const t0 = Date.now();
  try {
    await fn();
    return Date.now() - t0;
  } catch {
    return null;
  }
}
const okOnly = (a) => a.filter((x) => x != null);

async function main() {
  console.log(`대상 ${TARGET} / 가상 참가자 ${N}명`);
  const t0 = Date.now();
  const hz = await fetch(TARGET + '/healthz').catch(() => null);
  if (!hz || !hz.ok) throw new Error('/healthz 응답 없음: 주소 확인 또는 서버가 깨어나는 중');
  console.log(`서버 응답 확인 (${Date.now() - t0}ms)`);

  // 진행자 연결
  const admin = { state: null, s: await connect() };
  admin.s.on('state', (st) => (admin.state = st));
  admin.s.on('msg', (m) => console.log('[진행자 메시지]', m));
  admin.s.emit('admin', { key: KEY });
  await sleep(1000);
  if (!admin.state) throw new Error('진행자 상태를 받지 못했습니다');
  if (admin.state.q && admin.state.q.open) throw new Error('이미 진행 중인 문제가 있어 중단합니다');
  const expectNo = admin.state.q ? admin.state.q.no + 1 : 1;
  if (!admin.state.groups || !admin.state.groups.length) throw new Error('소속 정보 없음');
  const group = admin.state.groups[0];

  // 1) 동시 입장
  const people = [];
  const joinMs = await Promise.all(
    Array.from({ length: N }, async (_, i) => {
      if (RAMP_MS) await sleep((RAMP_MS * i) / N);
      const c = { i, state: null, s: null };
      people.push(c);
      let tJoin = null;
      try {
        c.s = await connect();
      } catch {
        return null;
      }
      c.s.on('state', (st) => (c.state = st));
      c.s.on('msg', (m) => (c.msg = m));
      c.s.emit('hello', { token: null });
      const t = Date.now();
      return timed(
        () =>
          new Promise((resolve, reject) => {
            c.s.once('token', () => resolve());
            c.s.emit('join', {
              group,
              name: `부하테스트${i + 1}`,
              phone: `010-9999-${String(i + 1).padStart(4, '0')}`,
              token: null,
            });
            setTimeout(() => reject(new Error(c.msg || '입장 시간 초과')), 20000);
          }),
      );
    }),
  );
  const joined = people.filter((c) => c.s && c.s.connected);
  console.log(stat('입장', okOnly(joinMs), N));
  if (!okOnly(joinMs).length) throw new Error('입장 성공자가 없습니다');

  // 2) 문제 시작 방송: 진행자 명령 → 모든 참가자가 열린 문제를 받을 때까지
  const t1 = Date.now();
  admin.s.emit('cmd', { t: 'qstart' });
  const bcastMs = await Promise.all(
    joined.map((c) =>
      timed(() => waitFor(c, (st) => st.q && st.q.open && st.q.no == expectNo)).then((ms) =>
        ms == null ? null : Date.now() - t1,
      ),
    ),
  );
  console.log(stat('문제 시작 방송', okOnly(bcastMs), joined.length));
  if (!okOnly(bcastMs).length) throw new Error('문제가 시작되지 않았습니다. ADMIN_KEY와 남은 문제를 확인하세요');

  // 3) 동시 답안 제출: 제출 → 내 답이 반영되거나(마감 포함) 상태를 다시 받을 때까지
  const answerMs = await Promise.all(
    joined.map(async (c) => {
      const t = Date.now();
      const done = waitFor(c, (st) => st.me && (st.me.answered || (st.q && !st.q.open)));
      c.s.emit('answer', { text: ANSWER });
      try {
        await done;
        return Date.now() - t;
      } catch {
        return null;
      }
    }),
  );
  console.log(stat('답안 제출', okOnly(answerMs), joined.length));

  // 결과 요약
  const lastQ = (admin.state && admin.state.q) || {};
  console.log(`문제 ${expectNo}번 상태: ${lastQ.open ? '진행 중' : '마감'} / 공개 ${lastQ.revealed ? '예' : '아니오'}`);
  const fails =
    N - okOnly(joinMs).length + (joined.length - okOnly(bcastMs).length) + (joined.length - okOnly(answerMs).length);
  const slow = [pct(okOnly(joinMs), 95), pct(okOnly(bcastMs), 95), pct(okOnly(answerMs), 95)].some(
    (v) => v > P95_LIMIT,
  );
  console.log(`\n${fails ? '❌ 실패 ' + fails + '건' : '✅ 모든 요청 성공'}`);
  console.log(`${slow ? '⚠️ 속도 기준 초과' : '✅ 속도 기준 이내'} (p95 ${P95_LIMIT}ms 이하여야 통과, 초과 시 종료코드 1)`);

  [admin, ...people].forEach((c) => c.s && c.s.close());
  if (RESET) {
    const r = await fetch(`${TARGET}/reset?key=${encodeURIComponent(KEY)}&confirm=yes`);
    console.log('/reset 호출:', r.status);
  } else console.log('⚠️ 테스트 데이터가 남아 있습니다. 행사 전에 /reset 을 실행하세요.');
  process.exit(fails || slow ? 1 : 0);
}
main().catch((e) => {
  console.error('테스트 중단:', e.message);
  process.exit(1);
});
