const express = require('express'),
  http = require('http'),
  fs = require('fs'),
  path = require('path');
const QR = require('qrcode');
const { Server } = require('socket.io');
const { Pool } = require('pg');

const PORT = process.env.PORT || 3000;
const KEY = process.env.ADMIN_KEY || 'admin1234';
const GROUPS = (process.env.GROUPS || '예방의학교실,의공학교실')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const DATA = path.join(__dirname, 'data');
const SAVE = path.join(DATA, 'state.json');
// 데이터 파일(CSV)을 찾는 순서: DATA_DIR → /etc/secrets(Render Secret Files) → data/ → data/sample/
const DIRS = [process.env.DATA_DIR, '/etc/secrets', DATA, path.join(DATA, 'sample')].filter(
  Boolean,
);
const findFile = (f) => DIRS.map((d) => path.join(d, f)).find((p) => fs.existsSync(p));
const app = express(),
  srv = http.createServer(app),
  io = new Server(srv);

// ---------- CSV 읽기 (따옴표, 줄바꿈, BOM 처리) ----------
function csv(f) {
  const p = findFile(f);
  if (!p) return [];
  console.log('데이터 읽는 중:', p);
  // UTF-8을 먼저 시도하고, 엑셀 기본 'CSV'(CP949)로 저장된 파일이면 한글 인코딩으로 읽는다
  const buf = fs.readFileSync(p);
  let t;
  try {
    t = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    t = new TextDecoder('euc-kr').decode(buf);
  }
  t = t.replace(/^\uFEFF/, '').replace(/^\\xEF\\xBB\\xBF/, '');
  const rows = [];
  let r = [],
    c = '',
    q = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (q) {
      if (ch == '"' && t[i + 1] == '"') {
        c += '"';
        i++;
      } else if (ch == '"') q = false;
      else c += ch;
    } else if (ch == '"') q = true;
    else if (ch == ',') {
      r.push(c);
      c = '';
    } else if (ch == '\n' || ch == '\r') {
      if (ch == '\r' && t[i + 1] == '\n') i++;
      r.push(c);
      c = '';
      rows.push(r);
      r = [];
    } else c += ch;
  }
  if (c || r.length) {
    r.push(c);
    rows.push(r);
  }
  const [h, ...b] = rows.filter((x) => x.some((v) => v.trim()));
  if (!h) return [];
  return b.map((x) => Object.fromEntries(h.map((k, i) => [k.trim(), (x[i] || '').trim()])));
}

// ---------- 초기 상태 (참가자는 QR로 접속하며 직접 등록) ----------
function init() {
  const items = csv('items.csv').map((x, i) => ({
    id: 'i' + i,
    name: x['소장품명'],
    desc: x['한줄설명'],
    img: x['사진파일명'],
    donor: `${x['기증자 이름']} (${x['기증자 소속']})`,
    start: +x['시작가(원)'] || 1000,
    step: +x['입찰단위(원)'] || 1000,
    status: 'wait',
    price: 0,
    by: null,
    bids: [],
  }));
  const quiz = csv('quiz.csv').map((x) => {
    const t = x['유형(객관식/OX)'];
    return {
      type: t,
      text: x['문제'],
      ans: x['정답번호'],
      secs: +x['제한시간(초)'] || 0,
      img: x['이미지파일명'],
      ref: x['참고문헌'] || '',
      refImg: x['참고이미지'] || '', // public/img 파일명, 여러 개는 |로 구분
      choices:
        t == 'OX'
          ? ['O', 'X']
          : t == '단답형'
            ? []
            : [1, 2, 3, 4, 5].map((k) => x['보기' + k]).filter(Boolean),
    };
  });
  return { people: [], items, quiz, ...fresh() };
}
// phase: 프로젝터 화면 단계 / focus: 참가자 폰이 자동으로 따라가는 탭 (품목 시작, 문제 시작 때만 바뀜)
const fresh = () => ({
  live: null,
  lastSold: null,
  phase: 'idle',
  focus: 'auction',
  focusSeq: 0,
  q: -1,
  qOpen: false,
  qStart: 0,
  screenQ: null,
  auctionView: null,
  wins: {},
  tried: {},
  answers: {},
  qReveal: {},
  alog: [], // 제출 기록 전체 (정답·오답·마감 후·중복), 문의 대응용
  refOn: false,
  rankOn: false,
});

// ---------- 저장 (Postgres 또는 파일) ----------
let S;
const DB = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL)
        ? false
        : { rejectUnauthorized: false },
    })
  : null;
async function load() {
  let s;
  if (DB) {
    await DB.query(
      'CREATE TABLE IF NOT EXISTS app_state(id int PRIMARY KEY, data jsonb NOT NULL, updated_at timestamptz DEFAULT now())',
    );
    const r = await DB.query('SELECT data FROM app_state WHERE id=1');
    s = r.rows[0] && r.rows[0].data;
  } else if (fs.existsSync(SAVE)) s = JSON.parse(fs.readFileSync(SAVE, 'utf8'));
  return s ? { ...fresh(), ...s } : init();
}
let tm;
function save() {
  clearTimeout(tm);
  tm = setTimeout(async () => {
    try {
      if (DB)
        await DB.query(
          'INSERT INTO app_state(id,data) VALUES(1,$1) ON CONFLICT(id) DO UPDATE SET data=EXCLUDED.data,updated_at=now()',
          [JSON.stringify(S)],
        );
      else fs.writeFileSync(SAVE, JSON.stringify(S));
    } catch (e) {
      console.error('save failed', e.message);
    }
  }, 300);
}

// ---------- 도우미 ----------
const person = (id) => S.people.find((p) => p.id == id);
const nm = (id) => {
  const p = person(id);
  return p ? `${p.name} (${p.group})` : null;
};
const norm = (s) =>
  String(s)
    .toLowerCase()
    .replace(/[\s.,!?\-_]/g, '');
const judge = (q, a) =>
  q.type == '단답형'
    ? q.ans.split('|').some((x) => norm(x) == norm(a))
    : String(a) == String(q.ans);
const ansText = (q) => (q.choices.length ? q.choices[q.ans - 1] : q.ans.split('|')[0]);
const token = () => Math.random().toString(36).slice(2) + Date.now().toString(36);
const html = (v) =>
  String(v == null ? '' : v).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
// 한글, 띄어쓰기, 괄호가 있는 파일명도 허용 (경로 문자는 불가)
const safeImage = (v) => {
  const f = String(v || '').trim();
  return /^[\p{L}\p{M}\p{N}_. ()-]+$/u.test(f) ? f : '';
};
const ph = (id) => (person(id) || {}).phone || '';
const csvCell = (v) => {
  const text = String(v == null ? '' : v);
  return /^[=+\-@]/.test(text) ? "'" + text : text;
};

// 현재 문제의 정답자 추가 (모든 정답자를 맞힌 순서대로 기록). 순위를 반환, 불가하면 0
function addWinner(pid, ms) {
  const list = S.wins[S.q] || (S.wins[S.q] = []);
  if (list.some((w) => w.pid == pid)) return 0;
  list.push({ pid, ms });
  const t = S.tried[S.q] || (S.tried[S.q] = []);
  if (!t.includes(pid)) t.push(pid);
  return list.length;
}
function closeItem(it) {
  it.status = it.bids.length ? 'sold' : 'unsold';
  if (S.live == it.id) S.live = null;
  S.lastSold = it.status == 'sold' ? it.id : null;
  S.auctionView = it.id;
}
// 참가자 폰이 자동으로 따라갈 탭을 지정하고, 같은 탭이어도 이동 신호가 가도록 번호를 올린다
function setFocus(f) {
  S.focus = f;
  S.focusSeq = (S.focusSeq || 0) + 1;
}
function startNext(id) {
  const it = id ? S.items.find((x) => x.id == id) : S.items.find((x) => x.status == 'wait');
  if (S.live != null || !it || it.status != 'wait') return;
  it.status = 'live';
  S.live = it.id;
  S.lastSold = null;
  S.auctionView = it.id;
  S.phase = 'auction';
  setFocus('auction');
}

// ---------- 화면에 보낼 상태 ----------
function view() {
  const quizView = (index, open) => {
    const q = S.quiz[index];
    if (!q) return null;
    return {
      no: index + 1,
      total: S.quiz.length,
      type: q.type,
      text: html(q.text),
      choices: q.choices.map(html),
      img: safeImage(q.img),
      open,
      started: index <= S.q,
      revealed: !!S.qReveal[index],
      end: open && q.secs ? S.qStart + q.secs * 1000 : 0,
      ans: !open && S.qReveal[index] ? html(ansText(q)) : null,
      ref: !open && S.qReveal[index] ? html(q.ref) : '', // 정답 공개 후에만 전송
      refImgs: !open && S.qReveal[index] ? String(q.refImg || '').split('|').map(safeImage).filter(Boolean) : [],
    };
  };
  const seenFirst = new Set();
  const firsts = Object.keys(S.wins)
    .map(Number)
    .sort((a, b) => a - b)
    .filter((k) => S.qReveal[k])
    .flatMap((k) => {
      const w = (S.wins[k] || [])[0];
      if (!w || seenFirst.has(w.pid)) return [];
      seenFirst.add(w.pid);
      return [{ q: k + 1, who: html(nm(w.pid)) }];
    });
  const q = quizView(S.q, S.qOpen),
    screenQ = S.screenQ == null ? q : quizView(S.screenQ, false),
    sold = S.items.find((i) => i.id == S.lastSold);
  return {
    now: Date.now(),
    phase: S.phase,
    focus: S.focus,
    focusSeq: S.focusSeq || 0,
    refOn: !!S.refOn,
    rankOn: !!S.rankOn,
    firsts, // 공개된 문제의 1등 (같은 사람은 한 번만)
    liveId: S.live,
    auctionViewId: S.auctionView,
    groups: GROUPS,
    items: S.items.map((i) => ({
      id: i.id,
      name: html(i.name),
      desc: html(i.desc),
      img: safeImage(i.img),
      donor: html(i.donor),
      status: i.status,
      start: i.start,
      step: i.step,
      n: i.bids.length,
      price: i.bids.length ? i.price : i.start,
      by: html(nm(i.by)),
    })),
    sold: sold
      ? {
          id: sold.id,
          name: html(sold.name),
          price: sold.price,
          by: html(nm(sold.by)),
          donor: html(sold.donor),
        }
      : null,
    q,
    screenQ,
    wins: Object.entries(S.wins).flatMap(([k, a]) =>
      a.map((w, r) => ({ q: +k + 1, rank: r + 1, pid: w.pid, who: html(nm(w.pid)), ms: w.ms })),
    ),
  };
}
// 상태 전송은 최대 0.15초에 한 번만: 같은 순간에 여러 이벤트(80명 동시 입장·답 제출 등)가 와도
// 첫 이벤트는 바로 보내고 나머지는 묶어서 한 번에 보낸다 (전송 횟수 N² → 2N)
const PUSH_GAP = 150;
let pushAt = 0,
  pushTimer = null;
function push() {
  const wait = pushAt + PUSH_GAP - Date.now();
  if (wait <= 0) {
    pushAt = Date.now();
    flush();
  } else if (!pushTimer) {
    pushTimer = setTimeout(() => {
      pushTimer = null;
      pushAt = Date.now();
      flush();
    }, wait);
  }
}
function flush() {
  const v = view();
  const people = S.people.map((p) => ({
    id: p.id,
    group: p.group,
    taken: !!p.token,
    label: `${p.name} (${p.group})`,
  }));
  for (const [, s] of io.sockets.sockets) {
    const p = person(s.data.pid);
    const answered = !!p && (S.tried[S.q] || []).includes(p.id);
    s.emit('state', {
      ...v,
      people: s.data.admin ? people : [], // 참가자 명단은 진행자에게만 보냄
      me: p
        ? {
            id: p.id,
            label: html(`${p.name} (${p.group})`),
            answered,
            answer: answered ? html((S.answers[S.q] || {})[p.id]) : null,
          }
        : null,
    });
  }
  save();
}

// ---------- 진행자 명령 ----------
function cmd(c) {
  if (c.t != 'rank') S.rankOn = false; // 다른 조작을 하면 프로젝터는 역대 1등 화면에서 나옴
  if (c.t != 'ref') S.refOn = false; // 다른 조작을 하면 프로젝터는 참고문헌 화면에서 나옴
  const it = c.id && S.items.find((x) => x.id == c.id);
  switch (c.t) {
    case 'live':
      startNext(c.id);
      break;
    case 'aview': {
      const current = S.items.findIndex((x) => x.id == (S.auctionView || S.live || S.lastSold));
      const index = Math.min(
        S.items.length - 1,
        Math.max(0, (current < 0 ? 0 : current) + (c.d < 0 ? -1 : 1)),
      );
      if (S.items[index]) {
        S.auctionView = S.items[index].id;
        S.phase = 'auction';
      }
      break;
    }
    case 'arestart':
      if (it && (!S.live || S.live == it.id)) {
        if (S.live == it.id) S.live = null;
        it.bids = [];
        it.price = 0;
        it.by = null;
        it.status = 'wait';
        S.lastSold = null;
        startNext(it.id);
      }
      break;
    case 'sell': {
      const cur = S.items.find((x) => x.id == S.live);
      if (cur) closeItem(cur);
      if (c.next) startNext();
      break;
    }
    case 'undosell': {
      const s = S.items.find((x) => x.id == S.lastSold);
      if (s && S.live == null) {
        s.status = 'live';
        S.live = s.id;
        S.lastSold = null;
      }
      break;
    }
    case 'undo':
      if (it && it.id == S.live && it.status == 'live' && it.bids.length) {
        it.bids.pop();
        const b = it.bids[it.bids.length - 1];
        it.price = b ? b.amount : 0;
        it.by = b ? b.pid : null;
      }
      break;
    case 'retry':
      S.items.forEach((i) => {
        if (i.status == 'unsold') i.status = 'wait';
      });
      break;
    case 'phase':
      S.phase = c.phase;
      break; // 프로젝터 화면만 바꿈
    case 'q':
      if (S.q < S.quiz.length - 1) {
        S.q++;
        S.qOpen = true;
        S.qStart = Date.now();
        S.qReveal[S.q] = false;
        S.screenQ = null;
        S.phase = 'quiz';
        setFocus('quiz');
      }
      break;
    case 'qcur': // 프로젝터를 현재 진행 문제로 되돌림
      S.screenQ = null;
      break;
    case 'qstart': {
      const index = Number.isInteger(c.index) ? c.index : S.q + 1;
      if (!S.qOpen && index == S.q + 1 && S.quiz[index]) {
        S.q = index;
        S.qOpen = true;
        S.qStart = Date.now();
        S.qReveal[S.q] = false;
        S.screenQ = null;
        S.phase = 'quiz';
        setFocus('quiz');
      }
      break;
    }
    case 'qrestart': {
      const index = Number.isInteger(c.index) ? c.index : S.q;
      if (S.quiz[index]) {
        S.q = index;
        (S.alog = S.alog || []).push({ q: index, st: 'restart', at: Date.now() });
        S.wins[index] = [];
        S.tried[index] = [];
        S.answers[index] = {};
        S.qReveal[index] = false;
        S.qOpen = true;
        S.qStart = Date.now();
        S.screenQ = null;
        S.phase = 'quiz';
        setFocus('quiz');
      }
      break;
    }
    case 'qreveal':
      S.qOpen = false;
      if (S.q >= 0) {
        S.qReveal[S.q] = true;
        S.screenQ = null;
      }
      break;
    case 'qprev': {
      const base = S.screenQ == null ? S.q : S.screenQ; // 지금 프로젝터에 보이는 문제
      if (base > 0 && !S.qOpen) {
        S.screenQ = base - 1;
        S.phase = 'quiz';
      }
      break;
    }
    case 'rank': // 프로젝터에 지금까지의 문제별 1등 화면 켜기/끄기
      S.rankOn = !!c.on;
      break;
    case 'ref': // 프로젝터에 참고문헌 화면 켜기/끄기
      S.refOn = !!c.on;
      break;
    case 'unwin':
      if (S.wins[S.q]) S.wins[S.q] = S.wins[S.q].filter((w) => w.pid != c.pid);
      break;
    case 'release': {
      // 접속 해제: 해당 기기를 즉시 입장 화면으로 돌려보냄
      const p = person(c.pid);
      if (!p) break;
      p.token = null;
      for (const [, k] of io.sockets.sockets) {
        if (k.data.pid == p.id) {
          k.data.pid = null;
          k.emit('msg', '진행자가 접속을 해제했어요. 다시 입장해주세요');
        }
      }
      break;
    }
  }
}

// 퀴즈 제한시간이 있는 문제는 시간이 지나면 자동 마감
setInterval(() => {
  const q = S && S.quiz[S.q];
  if (S && S.qOpen && q && q.secs && Date.now() - S.qStart > q.secs * 1000) {
    S.qOpen = false;
    push();
  }
}, 500);

io.on('connection', (s) => {
  // 잘못된 요청(null, 문자열 등) 하나로 서버가 죽지 않도록 객체가 아닌 이벤트는 버림
  s.use(([, data], next) => {
    if (data && typeof data == 'object' && !Array.isArray(data)) next();
  });
  const P = () => person(s.data.pid);
  s.on('hello', ({ token: t } = {}) => {
    const p = t && S.people.find((x) => x.token == t);
    if (p) s.data.pid = p.id;
    push();
  });
  // 입장: 소속 선택 + 이름 + 휴대번호 입력
  s.on('join', ({ group, name, phone, token: t } = {}) => {
    name = String(name || '')
      .replace(/[<>&"'`\\]/g, '')
      .trim()
      .slice(0, 20);
    if (!GROUPS.includes(group)) return s.emit('msg', '소속을 선택해주세요');
    if (!name) return s.emit('msg', '이름을 입력해주세요');
    const d = String(phone || '').replace(/\D/g, '');
    if (!/^01[016789]\d{7,8}$/.test(d)) return s.emit('msg', '휴대번호를 정확히 입력해주세요 (예: 010-1234-5678)');
    phone = d.length == 11 ? `${d.slice(0, 3)}-${d.slice(3, 7)}-${d.slice(7)}` : `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}`;
    let p = S.people.find((x) => x.group == group && x.name == name);
    if (p && p.token && p.token != t)
      return s.emit(
        'msg',
        '같은 소속에 같은 이름이 이미 접속해 있어요. 동명이인이면 이름 뒤에 구분 표시(예: 김민수2)를 붙여주세요',
      );
    if (!p) {
      p = {
        id: 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        name,
        group,
        phone,
        token: null,
      };
      S.people.push(p);
    }
    p.phone = phone; // 재입장 시 최신 번호로 갱신 (state는 DB에 통째로 저장됨)
    if (!p.token) p.token = token();
    s.data.pid = p.id;
    s.emit('token', p.token);
    push();
  });
  s.on('bid', ({ id, amount } = {}) => {
    const p = P(),
      it = S.items.find((x) => x.id == id);
    amount = Math.floor(+amount);
    if (!p || !it || it.status != 'live') return s.emit('msg', '지금은 입찰할 수 없습니다');
    const min = it.bids.length ? it.price + it.step : it.start;
    if (amount !== min)
      return s.emit('msg', '현재가가 바뀌었어요. 최소 ' + min.toLocaleString() + '원');
    it.bids.push({ pid: p.id, amount, t: Date.now() });
    it.price = amount;
    it.by = p.id;
    s.emit('msg', '입찰 완료: ' + amount.toLocaleString() + '원');
    push();
  });
  s.on('answer', ({ text } = {}) => {
    const p = P(),
      q = S.quiz[S.q];
    if (!p || !q) return;
    text = String(text || '')
      .trim()
      .slice(0, 100);
    const ok = judge(q, text);
    // 이미 다른 문제에서 1등을 한 사람이 맞히면: 순위에 올리지 않고 문제도 마감하지 않음 (선물 중복 방지)
    const skip = ok && Object.entries(S.wins).some(([k, a]) => +k !== S.q && a[0] && a[0].pid == p.id);
    // 모든 제출을 기록. 미반영(마감 후·중복)은 같은 사람·문제당 5건까지만 남겨 기록이 불어나지 않게 함
    const log = (st) => {
      S.alog = S.alog || [];
      if (st != 'ok' && S.alog.filter((a) => a.q == S.q && a.pid == p.id && a.st != 'ok').length >= 5) return;
      S.alog.push({ q: S.q, pid: p.id, text, ok, skip: st == 'ok' && skip, st, ms: Date.now() - S.qStart, at: Date.now() });
    };
    if (!S.qOpen) {
      log('late');
      return save();
    }
    const tried = S.tried[S.q] || (S.tried[S.q] = []);
    if (tried.includes(p.id)) {
      log('dup');
      save();
      return s.emit('msg', '이미 답을 제출했어요');
    }
    tried.push(p.id);
    log('ok');
    const answers = S.answers[S.q] || (S.answers[S.q] = {});
    answers[p.id] = text;
    // 1등(첫 정답자)이 나오면 즉시 마감하고 정답자까지 공개
    if (ok && !skip && addWinner(p.id, Date.now() - S.qStart) == 1) {
      S.qOpen = false;
      S.qReveal[S.q] = true; // 마감과 동시에 정답·순위 공개 (진행자 버튼 불필요)
      S.screenQ = null;
    }
    push();
  });
  s.on('admin', ({ key } = {}) => {
    if (key == KEY) {
      s.data.admin = true;
      push();
    } else s.emit('msg', '관리자 키가 올바르지 않습니다');
  });
  s.on('cmd', (c) => {
    if (s.data.admin) {
      cmd(c);
      push();
    }
  });
});

// ---------- 웹 경로 ----------
app.use(express.static(path.join(__dirname, 'public'), { index: false }));
['/', '/admin', '/screen'].forEach((p) =>
  app.get(p, (q, r) => r.sendFile(path.join(__dirname, 'public/index.html'))),
);
const base = (q) =>
  process.env.PUBLIC_URL ||
  process.env.RENDER_EXTERNAL_URL ||
  `${q.headers['x-forwarded-proto'] || q.protocol}://${q.headers.host}`;
app.get('/qr.svg', async (q, r) =>
  r.type('svg').send(await QR.toString(base(q), { type: 'svg', margin: 1 })),
);
app.get('/healthz', (q, r) => r.send('ok'));
app.get('/reset', (q, r) => {
  if (q.query.key != KEY || q.query.confirm != 'yes')
    return r.status(403).send('key와 confirm=yes가 필요합니다');
  S = init();
  push();
  r.send('초기화 완료: 참가자와 진행 상태를 지우고 CSV를 다시 불러왔습니다');
});
app.get('/export/results.csv', (q, r) => {
  if (q.query.key != KEY) return r.sendStatus(403);
  const label = { sold: '낙찰', unsold: '유찰', live: '진행중', wait: '대기' };
  const rows = [['[경매 결과]'], ['소장품', '기증자', '낙찰자', '금액(원)', '상태', '낙찰자 휴대번호']];
  const per = {};
  S.items.forEach((i) => {
    const sold = i.status == 'sold';
    rows.push([i.name, i.donor, sold ? nm(i.by) : '', sold ? i.price : '', label[i.status], sold ? ph(i.by) : '']);
    if (sold) {
      const k = nm(i.by);
      per[k] = per[k] || { n: 0, sum: 0, phone: ph(i.by) };
      per[k].n++;
      per[k].sum += i.price;
    }
  });
  rows.push([], ['[낙찰자별 합계 (정산용)]'], ['이름', '낙찰 개수', '합계(원)', '휴대번호']);
  Object.entries(per).forEach(([k, v]) => rows.push([k, v.n, v.sum, v.phone]));
  rows.push([], ['[퀴즈 문제별 순위]'], ['문제', '순위', '이름', '응답시간(ms)', '휴대번호']);
  const cnt = {};
  const cntPh = {};
  Object.entries(S.wins).forEach(([k, a]) =>
    a.forEach((w, i) => {
      rows.push(['Q' + (+k + 1), i + 1, nm(w.pid), w.ms == null ? '(진행자 인정)' : w.ms, ph(w.pid)]);
      const n = nm(w.pid);
      cnt[n] = cnt[n] || [0, 0, 0, 0];
      cnt[n][Math.min(i, 3)]++;
      cntPh[n] = ph(w.pid);
    }),
  );
  rows.push([], ['[퀴즈 사람별 등수 횟수]'], ['이름', '1등', '2등', '3등', '4등 이하', '휴대번호']);
  Object.entries(cnt).forEach(([k, v]) => rows.push([k, ...v, cntPh[k]]));
  rows.push([], ['[참가자 명단]'], ['이름', '소속', '휴대번호']);
  S.people.forEach((x) => rows.push([x.name, x.group, x.phone || '']));
  const body = rows
    .map((x) => x.map((v) => `"${csvCell(v).replace(/"/g, '""')}"`).join(','))
    .join('\n');
  r.type('text/csv; charset=utf-8').send('\uFEFF' + body);
});

// 퀴즈 제출 기록 전체 (정답·오답·마감 후·중복) - 문의 대응용
app.get('/export/answers.csv', (q, r) => {
  if (q.query.key != KEY) return r.sendStatus(403);
  const label = {
    ok: '접수',
    late: '마감 후 제출(미반영)',
    dup: '중복 제출(미반영)',
    restart: '--- 진행자가 이 문제를 다시 시작 (이전 기록은 무효) ---',
  };
  const kst = (t) => new Date(t).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', hour12: false });
  const rows = [['문제', '이름', '제출 답', '정답 여부', '처리', '문제 시작 후(ms)', '제출 시각(KST)', '휴대번호']];
  (S.alog || []).forEach((a) => {
    const qq = S.quiz[a.q];
    const pick = qq && qq.choices.length && /^\d+$/.test(a.text) ? `${a.text}번: ${qq.choices[a.text - 1] || ''}` : a.text;
    rows.push([
      'Q' + (a.q + 1),
      a.pid ? nm(a.pid) : '',
      a.st == 'restart' ? '' : pick,
      a.st == 'restart' ? '' : a.ok ? '정답' : '오답',
      label[a.st] + (a.skip ? ' · 이전 1등이라 순위에서 제외' : ''),
      a.ms == null ? '' : a.ms,
      kst(a.at),
      a.pid ? ph(a.pid) : '',
    ]);
  });
  const body = rows.map((x) => x.map((v) => `"${csvCell(v).replace(/"/g, '""')}"`).join(',')).join('\n');
  r.type('text/csv; charset=utf-8').send('\uFEFF' + body);
});

load()
  .then((x) => {
    S = x;
    srv.listen(PORT, () =>
      console.log(
        `http://localhost:${PORT}  (진행자: /admin?key=${KEY}  프로젝터: /screen)  저장: ${DB ? 'Postgres' : '파일'}`,
      ),
    );
  })
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
