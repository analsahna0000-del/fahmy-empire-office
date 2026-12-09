/* ============================================================
   Fahmy EMPIRE — virtual office
   A flat, top-down "living" office: people walk, sit, talk,
   and tasks run on a real clock.

   Everything is simulated in the browser. No network calls.
   The task store sits behind one small interface so a real
   bridge can be dropped in later without touching the UI.
   ============================================================ */

/* ---------- 1. config + task store seam ---------- */

const CONFIG = {
  /* The sheet bridge. Fill these two in and the site switches from the
     local store to the Apps Script endpoint - one line each, no other change. */
  bridgeUrl: 'https://script.google.com/macros/s/AKfycbyVjL7yUEUA9k_jR4Fwbj2eBuzS7NFaVBX9uooJ1ULxuCz0N3PWtx9iz2pyYAuefsbq/exec',
  bridgeToken: 'fet-3L-dIIwfUYubWjLLLjhskps_O-T5Oplb',
  storageKey: 'fahmy-empire-tasks-v1',
  /* Instinct's own number, used by the small WhatsApp fallback link. */
  waNumber: '16502846629',
};

/*
  TaskStore contract (all methods async so a remote store drops in):
    list()                        -> Task[]
    create({text, personId, minutes}) -> Task
    update(id, patch)             -> Task
    attachResult(id, result)      -> Task
    remove(id)                    -> void
    clearDone()                   -> void

  Task: { id, text, personId, minutes, status, createdAt,
          startedAt, doneAt, result, note, source }
  status: 'working' | 'waiting' | 'sent' | 'done'
  source: 'site' (created here) | 'instinct' (created on Instinct's side,
          arrives through the bridge once it is connected)
*/

class LocalTaskStore {
  constructor(key) { this.key = key; }
  _read() {
    try { return JSON.parse(localStorage.getItem(this.key) || '[]'); }
    catch { return []; }
  }
  _write(rows) { localStorage.setItem(this.key, JSON.stringify(rows)); }
  async list() { return this._read(); }
  async create(input) {
    const rows = this._read();
    const task = {
      id: 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      text: input.text,
      personId: input.personId,
      minutes: input.minutes,
      status: input.status || 'working',
      createdAt: Date.now(),
      startedAt: input.status === 'working' ? Date.now() : null,
      doneAt: null,
      result: null,
      note: input.note || '',
      source: input.source === 'instinct' ? 'instinct' : 'site',
    };
    rows.unshift(task);
    this._write(rows);
    return task;
  }
  async update(id, patch) {
    const rows = this._read();
    const row = rows.find(r => r.id === id);
    if (!row) return null;
    Object.assign(row, patch);
    this._write(rows);
    return row;
  }
  async attachResult(id, result) {
    return this.update(id, { result });
  }
  async remove(id) {
    this._write(this._read().filter(r => r.id !== id));
  }
  async clearDone() {
    this._write(this._read().filter(r => r.status !== 'done'));
  }
}

/* The sheet bridge. Every call is one POST of {action, token, ...} as JSON,
   and the endpoint answers {ok:true, tasks:[...]} (or {ok:true, task:{...}}).

   Actions the sheet side needs to handle:
     list                        -> { tasks }
     create  { task }            -> { task }
     update  { id, patch }       -> { task }
     result  { id, result }      -> { task }
     remove  { id }              -> { ok }
     clearDone                   -> { ok }

   The endpoint also owns the task status once a task is out: the site only
   polls `list` and renders whatever comes back, so a finished task arrives
   with status:'done' and a `result` to show on the card and in the panel. */
/* Rows coming back from the sheet may or may not carry `source`. On `list` a
   row with no label is treated as the sheet's own work ('instinct'), because
   that is where tasks made on Instinct's side come from; a row this page just
   created stays 'site'. The sheet should echo the field back when it can. */
const normTask = (t, fallback = 'instinct') => (t
  ? { ...t, source: t.source === 'site' || t.source === 'instinct' ? t.source : fallback }
  : t);

const knownSource = (id) => ((tasks.find(t => t.id === id) || {}).source) || 'site';

class BridgeTaskStore {
  constructor(url, token) { this.url = url; this.token = token; }
  async _call(action, payload = {}) {
    const body = { action, token: this.token, code: ownerCode, ...payload };
    /* Apps Script reads its parameters from the form body, not from a JSON
       payload, so the call goes out as a form POST with the JSON also carried
       in `payload` for the sheet side to parse. */
    const form = new URLSearchParams({
      action,
      token: this.token,
      code: ownerCode || '',
      payload: JSON.stringify(body),
    });
    let data = null;
    try {
      const res = await fetch(this.url, { method: 'POST', body: form });
      if (!res.ok) throw new Error('bridge ' + res.status);
      data = await res.json();
    } catch (err) {
      data = await this._jsonp(body);
    }
    if (data && data.error) throw new Error(data.error);
    return data || {};
  }

  /* Some networks block the cross-origin POST outright. The endpoint also
     answers JSONP, so the same call goes out as a script tag instead. */
  _jsonp(body) {
    return new Promise((resolve, reject) => {
      const cb = 'fetCb' + Math.random().toString(36).slice(2, 10);
      const qs = new URLSearchParams({
        callback: cb,
        action: body.action,
        token: this.token,
        code: body.code || '',
        payload: JSON.stringify(body),
      });
      const script = document.createElement('script');
      const finish = () => { try { delete window[cb]; } catch {} script.remove(); };
      const timer = setTimeout(() => { finish(); reject(new Error('bridge timeout')); }, 12000);
      window[cb] = data => { clearTimeout(timer); finish(); resolve(data); };
      script.onerror = () => { clearTimeout(timer); finish(); reject(new Error('bridge blocked')); };
      script.src = this.url + '?' + qs.toString();
      document.head.appendChild(script);
    });
  }
  async list() { return ((await this._call('list')).tasks || []).map(normTask); }
  async create(input) { return normTask((await this._call('create', { task: input })).task, 'site'); }
  async update(id, patch) { return normTask((await this._call('update', { id, patch })).task, knownSource(id)); }
  async attachResult(id, result) { return normTask((await this._call('result', { id, result })).task, knownSource(id)); }
  async remove(id) { await this._call('remove', { id }); }
  async clearDone() { await this._call('clearDone'); }
}

const usingBridge = Boolean(CONFIG.bridgeUrl);
const store = usingBridge
  ? new BridgeTaskStore(CONFIG.bridgeUrl, CONFIG.bridgeToken)
  : new LocalTaskStore(CONFIG.storageKey);

/* ---------- 2. people + departments ---------- */

const DEPTS = {
  ads:      { name: 'الدعاية والإعلان',          keys: ['اعلان', 'بوست', 'حملة', 'دعاية', 'تصميم', 'لوجو', 'كرييتف', 'انستجرام', 'فيس', 'سوشيال', 'بروشور'] },
  crypto:   { name: 'التداول في العملات الرقمية', keys: ['تداول', 'عملة', 'عملات', 'بيتكوين', 'شارت', 'تحليل', 'صفقة', 'كوين', 'كريبتو', 'سوق'] },
  video:    { name: 'مونتاج فيديوهات يوتيوب',     keys: ['فيديو', 'مونتاج', 'يوتيوب', 'ريلز', 'رندر', 'كليب', 'شورت', 'مونتيرة'] },
  merch:    { name: 'البضائع والمتجر',            keys: ['بضاعة', 'بضائع', 'متجر', 'اوردر', 'شحن', 'ستوك', 'منتج', 'مخزون', 'طلبات', 'سعر'] },
  ops:      { name: 'العمليات',                   keys: ['عمليات', 'متابعة', 'تقرير', 'جدول', 'تنظيم', 'لوجستيك', 'شحنات', 'فواتير'] },
  meetings: { name: 'الاجتماعات',                 keys: ['اجتماع', 'اجندة', 'ميتنج', 'موعد', 'مكالمة', 'كول', 'مناقشة'] },
};

const PEOPLE = [
  { id: 'mostafa', name: 'مصطفى عبد الرحمن', role: 'مسؤول الدعاية والإعلان', dept: 'ads',      color: '#7C6BD6' },
  { id: 'ahmed',   name: 'أحمد صبري',        role: 'كاتب إعلانات',            dept: 'ads',      color: '#3F8F7A' },
  { id: 'karim',   name: 'كريم فتحي',        role: 'مسؤول التداول',           dept: 'crypto',   color: '#4E7FA8' },
  { id: 'omar',    name: 'عمر عبد العزيز',   role: 'محلل أسواق',              dept: 'crypto',   color: '#5B7FC7' },
  { id: 'heba',    name: 'هبة سامي',         role: 'مسؤول المونتاج',          dept: 'video',    color: '#C9A227' },
  { id: 'shaimaa', name: 'شيماء حسن',        role: 'مونتيرة فيديو',           dept: 'video',    color: '#C0633F' },
  { id: 'youssef', name: 'يوسف الشاذلي',     role: 'مسؤول البضائع والمتجر',   dept: 'merch',    color: '#A85A3C' },
  { id: 'mariam',  name: 'مريم فؤاد',        role: 'محررة محتوى المتجر',      dept: 'merch',    color: '#B5722F' },
  { id: 'nour',    name: 'نور الشربيني',     role: 'مسؤول العمليات',          dept: 'ops',      color: '#A06CC0' },
  { id: 'salma',   name: 'سلمى الجندي',      role: 'مسؤول الاجتماعات',        dept: 'meetings', color: '#D96B8A' },
];

const LINES = [
  'المشكلة مش في الإعلان، المشكلة في العرض',
  'الـ CPM عالي النهارده',
  'مين معايا في الأجندة؟',
  'القهوة خلصت يا جماعة',
  'قربت أخلص',
  'بص على الأرقام دي',
  'هبعتلك النسخة النهائية',
  'الاجتماع بعد نص ساعة',
  'محتاج ريفيو على التصميم',
  'الترافيك واقع النهارده',
  'الفيديو محتاج رندر تاني',
  'الستوك قرّب يخلص',
  'الطلب ده لازم يتم النهارده',
  'الشارت شكله غريب',
  'العميل رد أخيراً',
  'مين سحب القهوة الأخيرة؟',
];

/* ---------- 3. helpers ---------- */

const AR = ['٠', '١', '٢', '٣', '٤', '٥', '٦', '٧', '٨', '٩'];
const ar = v => String(v).replace(/[0-9]/g, d => AR[+d]);
const pad2 = n => (n < 10 ? '٠' + AR[n] : ar(n));
const clockTime = d => {
  let h = d.getHours();
  const suffix = h < 12 ? 'ص' : 'م';
  h = h % 12 || 12;
  return `${ar(h)}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())} ${suffix}`;
};
const shortTime = d => {
  let h = d.getHours();
  const suffix = h < 12 ? 'ص' : 'م';
  h = h % 12 || 12;
  return `${ar(h)}:${pad2(d.getMinutes())} ${suffix}`;
};
const remaining = ms => {
  const total = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(total / 60), s = total % 60;
  return `${ar(m)}:${pad2(s)}`;
};
const norm = s => (s || '')
  .replace(/[\u064B-\u0652\u0670]/g, '')
  .replace(/[أإآٱ]/g, 'ا')
  .replace(/ى/g, 'ي')
  .replace(/ة/g, 'ه')
  .replace(/ـ/g, '');

/* ---------- 4. DOM ---------- */

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

/* ---------- 4b. the owner lock ----------
   The page is public, so the panel is shut to anyone without the owner's four
   digits. The code is never written in this file: he sets it on his device the
   first time and it stays in localStorage. Once the bridge is connected the
   same code rides on every call and the sheet decides whether it is right. */

const LOCK_KEY = 'fahmy-empire-owner-code';
let ownerCode = '';
let unlocked = false;

function storedCode() { try { return localStorage.getItem(LOCK_KEY) || ''; } catch { return ''; } }
function saveCode(c) { try { localStorage.setItem(LOCK_KEY, c); } catch {} }
function lockIsSetting() { return !storedCode(); }

function renderLock() {
  const lock = $('#lock');
  if (!lock) return;
  lock.hidden = unlocked;
  $('#composerCard').hidden = !unlocked;
  $('#tasksCard').hidden = !unlocked;
  if (unlocked) return;
  const setting = lockIsSetting();
  $('#lockTitle').textContent = setting ? 'اعمل كود ٤ أرقام' : 'دخل الكود';
  $('#lockGo').textContent = setting ? 'احفظ وافتح' : 'افتح';
  $('#lockNote').textContent = usingBridge
    ? (setting
        ? 'التاسكات محمية بكود ٤ أرقام. اكتب نفس الكود اللي محدد في Apps Script — السيرفر هو اللي بيتأكد منه.'
        : 'التاسكات مقفولة. اكتب الكود بتاعك.')
    : (setting
        ? 'المكتب مفتوح لأي حد عنده اللينك، لكن التاسكات والنتايج بتاعتك لوحدك. الكود ده بيتخزن على الجهاز ده.'
        : 'التاسكات مقفولة. دخل الكود اللي عملته على الجهاز ده.');
  $('#lockBridge').textContent = usingBridge
    ? ''
    : 'الربط لسه مش متوصل — القفل شغال على الجهاز ده بس.';
}

function relock(msg) {
  unlocked = false;
  ownerCode = '';
  tasks = [];
  renderList();
  renderCards();
  updateDynamic();
  renderLock();
  if (msg) $('#lockErr').textContent = msg;
}

function bridgeMessage(err) {
  const m = String((err && err.message) || '');
  if (m === 'passcode_not_set') return 'الكود لسه ما اتحددش. افتح Apps Script وحدد الكود بتاعك في المحرر، وبعدها اكتب نفس الأربع أرقام هنا.';
  if (m === 'bad_passcode' || m === 'bad_code') return 'الكود مش صح';
  if (m === 'too_many_attempts') return 'محاولات كتير — استنى شوية وجرب تاني';
  if (m === 'bridge timeout' || m === 'bridge blocked') return 'مش قادر أوصل للسيرفر — جرب تاني';
  if (/^bridge \d+/.test(m)) return 'السيرفر رفض الطلب — جرب تاني';
  return 'السيرفر مش راد — جرب تاني';
}

const AUTH_ERRORS = ['passcode_not_set', 'bad_passcode', 'bad_code', 'too_many_attempts'];

async function submitLock() {
  const code = $('#lockCode').value
    .replace(/[\u0660-\u0669]/g, d => String(d.charCodeAt(0) - 0x0660))
    .replace(/[^0-9]/g, '')
    .slice(0, 4);
  if (code.length !== 4) { $('#lockErr').textContent = '٤ أرقام بالظبط'; return; }

  const before = ownerCode;
  ownerCode = code;
  $('#lockErr').textContent = '';
  $('#lockGo').disabled = true;
  try {
    if (usingBridge) {
      await store.list();            // the sheet is the one that decides
    } else if (!lockIsSetting() && code !== storedCode()) {
      ownerCode = before;
      $('#lockErr').textContent = 'الكود مش صح';
      return;
    }
    saveCode(code);
    unlocked = true;
    $('#lockCode').value = '';
    renderLock();
    await refresh();
  } catch (err) {
    ownerCode = before;
    if (String(err && err.message) === 'passcode_not_set') saveCode(code);
    $('#lockErr').textContent = bridgeMessage(err);
  } finally {
    $('#lockGo').disabled = false;
  }
}

const stageEl = $('.stage');
const floorEl = $('#floor');
const kitchenEl = $('.room.kitchen');
const meetingEl = $('.room.meeting');
const layerEl = $('#peopleLayer');
const cardsEl = $('#floorCards');
const listEl = $('#taskList');
const toastEl = $('#toast');
const toastTextEl = $('#toastText');

/* ---------- 5. scene geometry ---------- */

const scene = {
  seats: {},      // dept -> [{x,y},{x,y}] in stage px
  bays: {},       // dept -> bay rect in stage px
  kitchen: [],
  meeting: [],
  wander: [],
  floor: { x: 0, y: 0, w: 0, h: 0 },
};

function rectIn(el, base) {
  const b = base.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  return { x: r.left - b.left, y: r.top - b.top, w: r.width, h: r.height, cx: r.left - b.left + r.width / 2, cy: r.top - b.top + r.height / 2 };
}

function computeScene() {
  const floor = rectIn(floorEl, stageEl);
  scene.floor = floor;

  // seats: two per bay, on the aisle side of the bay
  $$('.bay').forEach(bay => {
    const b = rectIn(bay, stageEl);
    const dept = bay.dataset.dept;
    const topRow = b.cy < floor.y + floor.h / 2;
    scene.bays[dept] = { ...b, topRow };
    const y = topRow ? b.y + b.h + b.h * 0.62 : b.y - b.h * 0.62;
    scene.seats[dept] = [
      { x: b.x + b.w * 0.24, y },
      { x: b.x + b.w * 0.76, y },
    ];
  });

  // place the decorative seat dots on the floor
  $$('.seat').forEach(el => {
    const [dept, idx] = el.dataset.seat.split('-');
    const p = scene.seats[dept] && scene.seats[dept][+idx];
    if (!p) return;
    el.style.left = ((p.x - floor.x) / floor.w * 100) + '%';
    el.style.top = ((p.y - floor.y) / floor.h * 100) + '%';
  });

  // kitchen spots around the round table + in front of the counter
  const table = rectIn($('.table-round'), stageEl);
  const rad = table.w * 0.5 + 16;
  scene.kitchen = [
    { x: table.cx, y: table.cy - rad },
    { x: table.cx + rad, y: table.cy },
    { x: table.cx, y: table.cy + rad },
    { x: table.cx - rad, y: table.cy },
    { x: table.cx - rad * 0.7, y: table.cy - rad * 0.7 },
    { x: table.cx + rad * 0.7, y: table.cy + rad * 0.7 },
  ];

  // meeting spots around the oval table
  const oval = rectIn($('.table-oval'), stageEl);
  scene.meeting = [
    { x: oval.cx, y: oval.y - oval.h * 0.16 },
    { x: oval.cx + oval.w * 0.62, y: oval.cy - oval.h * 0.22 },
    { x: oval.cx + oval.w * 0.62, y: oval.cy + oval.h * 0.22 },
    { x: oval.cx, y: oval.y + oval.h * 1.16 },
    { x: oval.cx - oval.w * 0.62, y: oval.cy + oval.h * 0.22 },
    { x: oval.cx - oval.w * 0.62, y: oval.cy - oval.h * 0.22 },
  ];

  // open floor between the bays
  const f = (px, py) => ({ x: floor.x + floor.w * px, y: floor.y + floor.h * py });
  scene.wander = [
    f(0.50, 0.40), f(0.50, 0.66), f(0.26, 0.44), f(0.74, 0.44),
    f(0.26, 0.62), f(0.74, 0.62), f(0.13, 0.52), f(0.87, 0.52),
    f(0.50, 0.16), f(0.36, 0.33), f(0.64, 0.33),
  ];
}

function layout() {
  const oldHomes = new Map(people.map(p => [p.id, p.home]));
  computeScene();
  people.forEach(p => {
    const idx = PEOPLE.findIndex(x => x.id === p.id) % 2;
    const home = scene.seats[p.dept][idx];
    const wasHome = oldHomes.get(p.id) && Math.hypot(oldHomes.get(p.id).x - p.x, oldHomes.get(p.id).y - p.y) < 4;
    p.home = home;
    if (wasHome) { p.x = home.x; p.y = home.y; }
    p.tx = Math.min(Math.max(p.tx, scene.floor.x), scene.floor.x + scene.floor.w);
    p.ty = Math.min(Math.max(p.ty, scene.floor.y), scene.floor.y + scene.floor.h);
    placePerson(p);
  });
  if (tasks.length) renderCards();
}

/* ---------- 6. people ---------- */

const people = [];

function spriteSVG(color) {
  return `<svg viewBox="0 0 46 46" xmlns="http://www.w3.org/2000/svg">
    <ellipse cx="23" cy="26" rx="18" ry="14" fill="${color}"/>
    <ellipse cx="17" cy="24" rx="7" ry="4.5" fill="#ffffff" opacity=".10"/>
    <ellipse cx="23" cy="21" rx="10.5" ry="8" fill="#EFE6D8"/>
    <circle cx="23" cy="21" r="7.2" fill="#2A1A12"/>
    <circle cx="20.5" cy="18.5" r="1.8" fill="#4A3226" opacity=".6"/>
    <circle cx="8.5" cy="25" r="3.4" fill="#C68B54"/>
    <circle cx="37.5" cy="25" r="3.4" fill="#C68B54"/>
  </svg>`;
}

function buildPeople() {
  computeScene();
  PEOPLE.forEach((p, i) => {
    const el = document.createElement('div');
    el.className = 'person';
    el.innerHTML = `
      <div class="p-shadow"></div>
      <div class="p-sprite">${spriteSVG(p.color)}</div>
      <div class="p-name" style="--c:${p.color}">${p.name.split(' ')[0]}</div>
      <div class="p-bubble"></div>`;
    layerEl.appendChild(el);

    const seat = scene.seats[p.dept][i % 2];
    const person = {
      ...p,
      el,
      spriteEl: el.querySelector('.p-sprite'),
      shadowEl: el.querySelector('.p-shadow'),
      bubbleEl: el.querySelector('.p-bubble'),
      x: seat.x, y: seat.y,
      tx: seat.x, ty: seat.y,
      home: seat,
      mode: 'sit',
      facing: 1,
      sitUntil: performance.now() + 2000 + Math.random() * 6000,
      speed: 42 + Math.random() * 18,
      bubbleUntil: 0,
    };
    people.push(person);
    placePerson(person);
  });
}

function placePerson(p) {
  p.el.style.transform = `translate(${p.x}px, ${p.y}px)`;
  p.el.style.zIndex = String(Math.round(p.y));
  p.shadowEl.style.transform = 'translate(-50%,-50%)';
  p.spriteEl.style.transform = `translate(-50%,-50%) scaleX(${p.facing})`;
}

function goTo(p, point, mode = 'walk') {
  if (!point) return;
  p.tx = point.x;
  p.ty = point.y;
  p.mode = mode;
}

function pickDestination(p) {
  const r = Math.random();
  if (r < 0.42) {
    goTo(p, scene.wander[Math.floor(Math.random() * scene.wander.length)]);
  } else if (r < 0.66) {
    goTo(p, scene.kitchen[Math.floor(Math.random() * scene.kitchen.length)]);
  } else if (r < 0.84) {
    goTo(p, scene.meeting[Math.floor(Math.random() * scene.meeting.length)]);
  } else {
    // visit a colleague's bay
    const other = PEOPLE[Math.floor(Math.random() * PEOPLE.length)];
    const seats = scene.seats[other.dept];
    goTo(p, seats[Math.floor(Math.random() * 2)]);
  }
}

let lastFrame = performance.now();
function step(now) {
  const dt = Math.min(64, now - lastFrame) / 1000;
  lastFrame = now;

  people.forEach(p => {
    const busy = tasks.some(t => t.personId === p.id && (t.status === 'working' || t.status === 'sent'));

    if (p.mode === 'walk') {
      const dx = p.tx - p.x, dy = p.ty - p.y;
      const d = Math.hypot(dx, dy);
      if (d < 1.5) {
        p.x = p.tx; p.y = p.ty;
        p.mode = 'sit';
        p.sitUntil = now + (busy ? 1e9 : 5000 + Math.random() * 12000);
      } else {
        const stepLen = Math.min(d, p.speed * dt);
        p.x += (dx / d) * stepLen;
        p.y += (dy / d) * stepLen;
        if (Math.abs(dx) > 0.8) p.facing = dx < 0 ? -1 : 1;
      }
      const bob = Math.sin(now / 110 + p.x * 0.02) * 1.4;
      p.el.style.transform = `translate(${p.x}px, ${p.y + bob}px)`;
      p.el.style.zIndex = String(Math.round(p.y));
      p.spriteEl.style.transform = `translate(-50%,-50%) scaleX(${p.facing})`;
      p.shadowEl.style.opacity = '.8';
    } else {
      p.el.style.transform = `translate(${p.x}px, ${p.y}px)`;
      p.shadowEl.style.opacity = '1';
      if (!busy && now > p.sitUntil) pickDestination(p);
    }

    if (p.bubbleUntil && now > p.bubbleUntil) {
      p.bubbleEl.classList.remove('show');
      p.bubbleUntil = 0;
    }
  });

  requestAnimationFrame(step);
}

/* ---------- 7. ambient chatter ---------- */

let bubbleTimer = 0;
function chatter(now) {
  if (now - bubbleTimer < 5200) return;
  bubbleTimer = now;
  const talking = people.filter(p => p.bubbleUntil > now);
  if (talking.length >= 2) return;
  const p = people[Math.floor(Math.random() * people.length)];
  if (p.bubbleUntil > now) return;
  p.bubbleEl.textContent = LINES[Math.floor(Math.random() * LINES.length)];
  p.bubbleEl.classList.add('show');
  p.bubbleUntil = now + 3800;
}

/* ---------- 8. tasks ---------- */

let tasks = [];
let activeTab = 'all';
const rowRefs = new Map();     // task id -> { bar, timer, chip }
const cardRefs = new Map();    // task id -> { bar, chip, el }

const personById = id => PEOPLE.find(p => p.id === id);
const activeTasks = () => tasks.filter(t => t.status !== 'done');

function deptFromText(text) {
  const n = norm(text);
  let best = null, bestScore = 0;
  Object.entries(DEPTS).forEach(([id, d]) => {
    const score = d.keys.reduce((acc, k) => acc + (n.includes(norm(k)) ? 1 : 0), 0);
    if (score > bestScore) { bestScore = score; best = id; }
  });
  return best;
}

function busyPeople() {
  return new Set(tasks.filter(t => t.status === 'working').map(t => t.personId));
}

function resolveAssignee(text, requested) {
  if (requested && requested !== 'auto') {
    const p = personById(requested);
    return { person: p, waiting: busyPeople().has(p.id) };
  }
  const dept = deptFromText(text);
  const busy = busyPeople();
  const pool = dept ? PEOPLE.filter(p => p.dept === dept) : PEOPLE;
  const free = pool.filter(p => !busy.has(p.id));
  if (free.length) {
    // nearest idle person to the right-hand side of the room (where the panel is)
    const refX = scene.floor.x + scene.floor.w;
    const refY = scene.floor.y + scene.floor.h / 2;
    free.sort((a, b) => {
      const pa = people.find(x => x.id === a.id), pb = people.find(x => x.id === b.id);
      return Math.hypot(pa.x - refX, pa.y - refY) - Math.hypot(pb.x - refX, pb.y - refY);
    });
    return { person: free[0], waiting: false };
  }
  // everyone in the department is busy: queue it on the least loaded one
  const least = pool.slice().sort((a, b) =>
    activeTasks().filter(t => t.personId === a.id).length -
    activeTasks().filter(t => t.personId === b.id).length)[0];
  return { person: least, waiting: true };
}

/* The WhatsApp text: a short prefix naming the department and the person. */
function waMessage(text, person) {
  return `تاسك من Fahmy EMPIRE — ${DEPTS[person.dept].name} — ${person.name}\n${text}`;
}

/* mode 'run'  -> hand the task to the sheet bridge (real execution)
   mode 'sim'  -> run the in-office animation only
   mode 'wa'   -> fallback: open WhatsApp with the task prefilled */
async function sendTask(mode) {
  const textEl = $('#taskText');
  const text = textEl.value.trim();
  if (!text) {
    textEl.focus();
    textEl.style.borderColor = '#E7B4AB';
    setTimeout(() => { textEl.style.borderColor = ''; }, 1200);
    return;
  }
  const minutes = Number($('#duration').value) || 1;
  const { person, waiting } = resolveAssignee(text, $('#assignee').value);
  const p = people.find(x => x.id === person.id);

  if (mode === 'run' && !usingBridge) {
    toast('التنفيذ الحقيقي لسه مش متوصل — استخدم «شغّلها هنا»');
    return;
  }

  if (mode === 'run') {
    try {
      await store.create({ text, personId: person.id, minutes, status: 'sent', via: 'sheet', source: 'site' });
      textEl.value = '';
      await refresh();
      toast(`التاسك اتبعت للتنفيذ — ${person.name}، ${person.role}`);
      if (p) { goTo(p, p.home); say(p, 'مستني النتيجة'); }
    } catch (err) {
      const m = String((err && err.message) || '');
      if (AUTH_ERRORS.includes(m)) relock(bridgeMessage(err));
      else toast('الربط رفض التاسك — جرب تاني');
    }
    return;
  }

  if (mode === 'wa') {
    const link = `https://wa.me/${CONFIG.waNumber}?text=${encodeURIComponent(waMessage(text, person))}`;
    window.open(link, '_blank', 'noopener');
    await store.create({ text, personId: person.id, minutes, status: 'sent', via: 'whatsapp', source: 'site' });
    textEl.value = '';
    await refresh();
    toast(`الرسالة جاهزة على واتساب لـ ${person.name} — ${person.role}`);
    if (p) { goTo(p, p.home); say(p, 'مستني النتيجة من برّه'); }
    return;
  }

  await store.create({ text, personId: person.id, minutes, status: waiting ? 'waiting' : 'working', source: 'site' });
  textEl.value = '';
  await refresh();
  toast(`التاسك راح لـ ${person.name} — ${person.role}`);
  if (p) { goTo(p, p.home); say(p, waiting ? 'مستني أخلص اللي في إيدي' : 'تمام، بدأت فيه'); }
}

function say(p, line) {
  p.bubbleEl.textContent = line;
  p.bubbleEl.classList.add('show');
  p.bubbleUntil = performance.now() + 3600;
}

let toastTimer = null;
function toast(msg) {
  toastTextEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 4200);
}

/* ---------- 9. rendering ---------- */

function statusChip(status) {
  if (status === 'done') return '<span class="chip done">خلص</span>';
  if (status === 'waiting') return '<span class="chip waiting">مستني</span>';
  if (status === 'sent') return '<span class="chip sent">اتبعتت للتنفيذ</span>';
  return '<span class="chip working">شغال</span>';
}

function taskProgress(t, now = Date.now()) {
  if (t.status === 'done') return 1;
  if (t.status === 'sent') return 0;   // it is running outside, not here
  if (t.status !== 'working' || !t.startedAt) return 0;
  return Math.min(1, (now - t.startedAt) / (t.minutes * 60000));
}

function renderList() {
  rowRefs.clear();
  const filtered = tasks.filter(t => activeTab === 'all'
    || t.status === activeTab
    || (activeTab === 'working' && t.status === 'sent'));
  listEl.innerHTML = '';

  if (!filtered.length) {
    listEl.innerHTML = '<div class="t-empty">مفيش تاسكات هنا لسه</div>';
    return;
  }

  filtered.forEach(t => {
    const p = personById(t.personId);
    const row = document.createElement('div');
    row.className = 't-row';
    row.innerHTML = `
      <div class="t-top">
        <div class="t-avatar" style="background:${p.color}">${p.name[0]}</div>
        <div class="t-mid">
          <div class="t-name">${p.name}${usingBridge && t.source === 'instinct' ? '<span class="t-src">من عندك</span>' : ''}</div>
          <div class="t-role">${p.role}</div>
          <div class="t-text">${escapeHTML(t.text)}</div>
          ${t.result ? `<div class="t-result">النتيجة: ${escapeHTML(t.result.summary || '')}</div>` : ''}
        </div>
        <span class="chip-slot">${statusChip(t.status)}</span>
      </div>
      ${t.status === 'sent'
        ? `<div class="t-sent-note">${t.via === 'whatsapp'
            ? 'اتبعتت على واتساب — النتيجة بتيجي من برّه'
            : 'اتبعتت للتنفيذ — النتيجة بترجع هنا'}</div>`
        : `<div class="t-bar ${t.status === 'done' ? 'done' : ''}"><i></i></div>`}
      <div class="t-foot">
        <div class="t-actions">
          <button class="del" data-act="delete" data-id="${t.id}">حذف</button>
          ${t.status !== 'done' ? `<button data-act="done" data-id="${t.id}">خلصها</button>` : ''}
        </div>
        <span class="t-timer"></span>
      </div>`;
    listEl.appendChild(row);

    rowRefs.set(t.id, {
      bar: row.querySelector('.t-bar'),
      fill: row.querySelector('.t-bar i'),
      timer: row.querySelector('.t-timer'),
      chipSlot: row.querySelector('.chip-slot'),
    });  });
}

function renderCards() {
  cardRefs.clear();
  cardsEl.innerHTML = '';
  const floorBox = floorEl.getBoundingClientRect();
  const narrow = window.innerWidth <= 760;
  const cardW = narrow ? 88 : 112;
  const cardH = narrow ? 52 : 62;
  const perBay = {};

  const active = tasks.filter(t => t.status !== 'done');
  const shown = narrow ? active.slice(0, 1) : active;

  shown.forEach(t => {
    const p = personById(t.personId);
    const bayEl = document.querySelector(`.bay[data-dept="${p.dept}"]`);
    if (!bayEl) return;
    const bayR = bayEl.getBoundingClientRect();
    const bidx = perBay[p.dept] = (perBay[p.dept] || 0) + 1;
    const bayCentre = bayR.left - floorBox.left + bayR.width / 2;
    const baseX = bayCentre + (bidx - 1) * (cardW * 0.55);
    const x = Math.max(cardW / 2 + 4, Math.min(floorBox.width - cardW / 2 - 4, baseX));
    const y = narrow
      ? floorBox.height - cardH - 8
      : Math.max(4, Math.min(floorBox.height - cardH - 4, bayR.top - floorBox.top + 6));

    const card = document.createElement('div');
    card.className = 'floor-card';
    card.style.setProperty('--accent', p.color);
    card.style.left = x + 'px';
    card.style.top = y + 'px';
    card.style.transform = 'translateX(-50%)';
    card.dataset.id = t.id;
    card.innerHTML = `
      <div class="fc-tip">${t.status === 'sent' ? 'اتبعتت على واتساب' : t.status === 'waiting' ? 'مستني دوره' : 'قربت أخلص'}</div>
      <div class="fc-text">${escapeHTML(t.text)}</div>
      <div class="fc-meta">
        ${statusChip(t.status)}
        ${t.status === 'sent' ? '' : '<div class="fc-bar"><i></i></div>'}
      </div>
      <div class="fc-actions">
        <button data-act="done" data-id="${t.id}">خلصها</button>
        <button class="review" data-act="review" data-id="${t.id}">راجعها</button>
      </div>`;
    cardsEl.appendChild(card);
    cardRefs.set(t.id, { el: card, fill: card.querySelector('.fc-bar i') });
  });
}

function updateDynamic() {
  const now = Date.now();
  tasks.forEach(t => {
    const prog = taskProgress(t, now);
    const row = rowRefs.get(t.id);
    if (row) {
      if (row.fill) row.fill.style.width = (prog * 100) + '%';
      if (t.status === 'done') {
        row.timer.textContent = `خلصت ${shortTime(new Date(t.doneAt || now))}`;
      } else if (t.status === 'sent') {
        row.timer.textContent = `اتبعتت ${shortTime(new Date(t.createdAt))}`;
      } else if (t.status === 'waiting') {
        row.timer.textContent = 'مستني حد يفضى';
      } else {
        const left = t.minutes * 60000 - (now - t.startedAt);
        row.timer.textContent = `فاضل ${remaining(left)}`;
      }
    }
    const card = cardRefs.get(t.id);
    if (card && card.fill) card.fill.style.width = (prog * 100) + '%';
  });

  const working = tasks.filter(t => t.status === 'working' || t.status === 'sent').length;
  const waiting = tasks.filter(t => t.status === 'waiting').length;
  const done = tasks.filter(t => t.status === 'done').length;
  const engaged = new Set(tasks.filter(t => t.status === 'working' || t.status === 'sent').map(t => t.personId));
  const idle = PEOPLE.length - engaged.size;

  $('#c-working').textContent = ar(working);
  $('#c-waiting').textContent = ar(waiting);
  $('#c-done').textContent = ar(done);
  $('#c-idle').textContent = ar(Math.max(0, idle));
  $('#taskCount').textContent = ar(tasks.length);
  $('#clock').textContent = clockTime(new Date());
}

async function refresh() {
  if (usingBridge && !unlocked) return;
  try {
    tasks = await store.list();
  } catch (err) {
    const m = String((err && err.message) || '');
    if (AUTH_ERRORS.includes(m)) { relock(bridgeMessage(err)); return; }
    toast('الربط مش راد — جرب تاني');
    return;
  }
  // a restored task whose time is up becomes done
  const now = Date.now();
  let changed = false;
  for (const t of usingBridge ? [] : tasks) {
    if (t.status === 'working' && t.startedAt && now - t.startedAt >= t.minutes * 60000) {
      t.status = 'done'; t.doneAt = t.startedAt + t.minutes * 60000; changed = true;
      await store.update(t.id, { status: 'done', doneAt: t.doneAt });
    }
  }
  renderList();
  renderCards();
  updateDynamic();
  if (changed) renderList();
}

/* ---------- 10. the tick: progress, completion, promotion ---------- */

async function tick() {
  if (usingBridge) { updateDynamic(); return; }   // the sheet owns the status
  const now = Date.now();
  let changed = false;

  for (const t of tasks) {
    if (t.status === 'working' && t.startedAt && now - t.startedAt >= t.minutes * 60000) {
      const doneAt = t.startedAt + t.minutes * 60000;
      await store.update(t.id, { status: 'done', doneAt });
      const p = people.find(x => x.id === t.personId);
      if (p) say(p, 'خلصت، جاهز للتالي');
      changed = true;
    }
  }

  if (changed) {
    await refresh();
    return;
  }

  // promote a waiting task when its person is free
  const busy = busyPeople();
  const blocked = tasks.find(t => t.status === 'waiting' && !busy.has(t.personId));
  if (blocked) {
    await store.update(blocked.id, { status: 'working', startedAt: Date.now() });
    const p = people.find(x => x.id === blocked.personId);
    if (p) { goTo(p, p.home); say(p, 'بدأت في التاسك'); }
    await refresh();
    return;
  }

  updateDynamic();
}

/* ---------- 11. wiring ---------- */

function escapeHTML(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function bindUI() {
  $('#lockGo').addEventListener('click', () => { submitLock().catch(() => {}); });
  $('#lockCode').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); submitLock().catch(() => {}); }
  });
  $('#sendRun').addEventListener('click', () => sendTask('run'));
  $('#sendSim').addEventListener('click', () => sendTask('sim'));
  $('#sendWa').addEventListener('click', () => sendTask('wa'));
  $('#taskText').addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) sendTask(usingBridge ? 'run' : 'sim');
  });
  if (usingBridge) $('#bridgeNote').style.display = 'none';

  $$('.tab').forEach(tab => tab.addEventListener('click', () => {
    activeTab = tab.dataset.tab;
    $$('.tab').forEach(t => t.classList.toggle('active', t === tab));
    renderList();
    updateDynamic();
  }));

  $('#clearDone').addEventListener('click', async () => {
    await store.clearDone();
    await refresh();
  });

  listEl.addEventListener('click', onTaskAction);
  cardsEl.addEventListener('click', onTaskAction);
  cardsEl.addEventListener('click', e => {
    const card = e.target.closest('.floor-card');
    if (card && !e.target.closest('button')) card.classList.toggle('open');
  });

  // fill the assignee dropdown
  const sel = $('#assignee');
  PEOPLE.forEach(p => {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = `${p.name} — ${p.role}`;
    sel.appendChild(opt);
  });

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(layout, 120);
  });
}

async function onTaskAction(e) {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const { act, id } = btn.dataset;
  if (act === 'delete') {
    await store.remove(id);
  } else if (act === 'done') {
    await store.update(id, { status: 'done', doneAt: Date.now() });
    const t = (await store.list()).find(x => x.id === id);
    const p = t && people.find(x => x.id === t.personId);
    if (p) say(p, 'خلصتها ✦');
  } else if (act === 'review') {
    await store.update(id, { status: 'waiting', startedAt: null, note: 'مستني مراجعة' });
    const t = (await store.list()).find(x => x.id === id);
    const p = t && people.find(x => x.id === t.personId);
    if (p) say(p, 'راجعها وقولي رأيك');
  }
  await refresh();
}

/* ---------- 12. boot ---------- */

(async function boot() {
  buildPeople();
  bindUI();
  ownerCode = storedCode();
  unlocked = Boolean(ownerCode);
  renderLock();
  await refresh();
  layout();
  requestAnimationFrame(step);

  if (document.fonts && document.fonts.ready) document.fonts.ready.then(layout);
  setTimeout(layout, 500);
  setTimeout(layout, 1500);

  if (usingBridge) setInterval(() => { refresh().catch(() => {}); }, 5000);
  setInterval(() => chatter(performance.now()), 1500);
  setInterval(tick, 1000);
  setInterval(() => { $('#clock').textContent = clockTime(new Date()); }, 1000);

  // warm the scene up so the first screenshot is not a still frame
  setTimeout(() => {
    people.forEach((p, i) => { if (i % 3 === 0) pickDestination(p); });
  }, 900);
})();
