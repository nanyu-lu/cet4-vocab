(() => {
  'use strict';

  const ALL = window.CET4 || [];
  const SENT = window.CET4_S || {};
  const TIERS = [100, 200, 400, 800];
  const DAY = 86400000;
  // 艾宾浩斯间隔（天）：0→1→2→4→7→15→30→60
  const BOX_DAYS = [0, 1, 2, 4, 7, 15, 30, 60];
  // 当日重现的间隔（毫秒），随今日已练次数递增，避免同一个词刚走又来
  const REPEAT_GAPS = [20000, 45000, 90000, 180000, 300000, 600000];
  const MAX_DAILY = 12; // 单个词一天最多评多少次，防止死循环
  const K = {
    tier: 'cet4:tier',
    prog: 'cet4:prog',
    starred: 'cet4:starred',
    settings: 'cet4:settings',
    dict: 'cet4:dict:'
  };

  const store = {
    get(k, d) {
      try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); }
      catch (e) { return d; }
    },
    set(k, v) {
      try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {}
    }
  };

  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const $ = s => document.querySelector(s);

  const savedTier = store.get(K.tier, 100);
  const state = {
    route: 'review',
    tier: TIERS.includes(savedTier) ? savedTier : 100,
    prog: store.get(K.prog, {}),
    starred: new Set(store.get(K.starred, [])),
    settings: Object.assign({
      theme: 'auto', goal: 20, today: null, history: {}, streak: 0,
      vagueReps: 2, forgotReps: 4
    }, store.get(K.settings, {})),
    cur: null,
    revealed: false,
    dictCache: {}
  };
  let pendTimer = 0;

  /* ---------------- helpers ---------------- */
  const POS = { v: '动', n: '名', adj: '形', adv: '副', prep: '介', conj: '连', pron: '代', num: '数', art: '冠', int: '叹' };
  // 支持 "v." / "n." 以及 "v./n." "n./adj." 这类组合词性
  const POS_UNIT = '(?:v|n|adj|adv|prep|conj|pron|num|art|int)\\.';
  const POS_RE = new RegExp('(' + POS_UNIT + '(?:\\s*\\/\\s*' + POS_UNIT + ')*)\\s*', 'g');

  function posLabel(raw) {
    return String(raw).split('/').map(s => {
      const k = s.trim().replace(/\.$/, '').toLowerCase();
      return POS[k] || k;
    }).filter(Boolean).join('/');
  }

  function parseMeaning(mean) {
    const str = String(mean == null ? '' : mean);
    const out = [];
    POS_RE.lastIndex = 0;
    let m, last = 0, lastPos = '';
    while ((m = POS_RE.exec(str)) !== null) {
      const text = str.slice(last, m.index).trim().replace(/^[；;，,、\s]+/, '').replace(/[；;，,、\s]+$/, '');
      if (text) out.push({ pos: lastPos, text });
      lastPos = posLabel(m[1]);
      last = POS_RE.lastIndex;
    }
    const tail = str.slice(last).trim().replace(/^[；;，,、\s]+/, '');
    if (tail) out.push({ pos: lastPos, text: tail });
    if (!out.length) out.push({ pos: '', text: str });
    return out;
  }

  const pad = n => String(n).padStart(2, '0');
  const dayKey = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

  /* 把到期时间说成人话 */
  function fmtDue(ts) {
    const now = Date.now();
    if (!ts || ts <= now) return '现在';
    const diff = ts - now;
    if (diff < 60000) return Math.max(1, Math.round(diff / 1000)) + ' 秒后';
    if (diff < 3600000) return Math.round(diff / 60000) + ' 分钟后';
    if (diff < DAY) return Math.round(diff / 3600000) + ' 小时后';
    return Math.round(diff / DAY) + ' 天后';
  }

  function saveProg() { store.set(K.prog, state.prog); }
  function saveSettings() { store.set(K.settings, state.settings); }
  function saveStar() { store.set(K.starred, [...state.starred]); }

  function deck() { return ALL.slice(0, state.tier); }

  /* 进度对象：box=艾宾浩斯阶段, due=到期时间, done=今日已练次数, left=今日还需重现次数 */
  function progOf(w) {
    const raw = state.prog[w];
    const p = {
      box: 0, due: 0, seen: 0, last: 0, day: '', done: 0, left: 0
    };
    if (raw) {
      for (const k in p) if (raw[k] !== undefined) p[k] = raw[k];
    }
    if (p.day && p.day !== dayKey()) { p.day = dayKey(); p.done = 0; p.left = 0; }
    return p;
  }

  const needRepeat = p => !!(p && p.day === dayKey() && (p.left || 0) > 0);
  const cfg = () => ({
    vague: Math.max(0, Math.min(6, state.settings.vagueReps == null ? 2 : state.settings.vagueReps)),
    forgot: Math.max(0, Math.min(8, state.settings.forgotReps == null ? 4 : state.settings.forgotReps))
  });

  function dueList() {
    const now = Date.now();
    const rows = [];
    deck().forEach((w, i) => {
      const p = state.prog[w[0]];
      if (!p) { rows.push({ w, i, rep: false, due: now }); return; }
      if ((p.due || 0) > now) return;
      rows.push({ w, i, rep: needRepeat(p), due: p.due || 0 });
    });
    rows.sort((a, b) => {
      if (a.rep !== b.rep) return a.rep ? 1 : -1;   // 当日重现的词排到本轮最后
      if (a.due !== b.due) return a.due - b.due;
      return a.i - b.i;
    });
    return rows.map(r => r.w);
  }

  /* 已到期但还没到重现时间的词（用于"稍后继续"提示） */
  function pendingRepeats() {
    return deck().filter(w => {
      const p = state.prog[w[0]];
      return needRepeat(p) && (p.due || 0) > Date.now();
    });
  }

  function nextWord(after) {
    const list = dueList().filter(w => w[0] !== after);
    return list.length ? list[0][0] : null;
  }

  function todayCount() {
    const t = state.settings.today;
    return t && t.date === dayKey() ? t.count : 0;
  }

  function bumpToday() {
    const k = dayKey();
    if (!state.settings.today || state.settings.today.date !== k) state.settings.today = { date: k, count: 0 };
    state.settings.today.count++;
    state.settings.history = state.settings.history || {};
    state.settings.history[k] = (state.settings.history[k] || 0) + 1;
    state.settings.streak = computeStreak();
    saveSettings();
  }

  function computeStreak() {
    const h = state.settings.history || {};
    let n = 0;
    const d = new Date();
    if (!h[dayKey(d)]) d.setDate(d.getDate() - 1);
    for (let i = 0; i < 400; i++) {
      if ((h[dayKey(d)] || 0) > 0) { n++; d.setDate(d.getDate() - 1); }
      else break;
    }
    return n;
  }

  const learnedCount = () => Object.keys(state.prog).length;
  const masteredCount = () => Object.values(state.prog).filter(p => (p.box || 0) >= 3).length;

  /* ---------------- theme ---------------- */
  function applyTheme() {
    const t = state.settings.theme || 'auto';
    const dark = t === 'dark' || (t === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', dark ? '#103331' : '#7fc8cb');
  }
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (state.settings.theme === 'auto') applyTheme();
  });

  /* ---------------- speech ---------------- */
  let audioEl = null;
  let voices = [];
  const synth = window.speechSynthesis || null;

  function loadVoices() {
    if (!synth) return;
    try { voices = synth.getVoices() || []; } catch (e) { voices = []; }
  }
  loadVoices();
  if (synth) {
    try { synth.addEventListener('voiceschanged', loadVoices); }
    catch (e) { synth.onvoiceschanged = loadVoices; }
    setTimeout(loadVoices, 300);
    setTimeout(loadVoices, 1200);
  }

  function pickVoice() {
    if (!voices.length) loadVoices();
    const en = voices.filter(v => /^en[-_]/i.test(v.lang || ''));
    if (!en.length) return null;
    const prefer = ['Samantha', 'Google US English', 'Microsoft Aria', 'Microsoft Jenny',
      'Microsoft Zira', 'Microsoft Guy', 'Karen', 'Daniel', 'Alex'];
    for (const p of prefer) {
      const hit = en.find(v => v.name && v.name.indexOf(p) >= 0);
      if (hit) return hit;
    }
    return en.find(v => /[-_]US/i.test(v.lang)) || en[0];
  }

  function tts(text, rate) {
    if (!synth || !text) return;
    let u;
    try {
      u = new SpeechSynthesisUtterance(String(text));
      const v = pickVoice();
      if (v) u.voice = v;
      u.lang = (v && v.lang) || 'en-US';
      u.rate = rate || 0.9;
      u.pitch = 1;
      u.volume = 1;
    } catch (e) { return; }
    const fire = () => { try { synth.speak(u); } catch (e) {} };
    // Chrome：cancel() 后立刻 speak() 会吞掉这一条，先停再稍等
    if (synth.speaking || synth.pending) {
      try { synth.cancel(); } catch (e) {}
      setTimeout(fire, 90);
    } else {
      fire();
    }
  }

  /* 单词发音：有真人音频先播音频，失败或没有则用系统语音合成 */
  function speak(word, url) {
    if (!word) return;
    if (url) {
      let fellBack = false;
      const fb = () => { if (!fellBack) { fellBack = true; tts(word, 0.86); } };
      try {
        if (audioEl) { try { audioEl.pause(); } catch (e) {} audioEl = null; }
        // 音频优先，先掐掉可能残留的语音队列，避免"音频 + TTS"叠着响
        if (synth) { try { synth.cancel(); } catch (e) {} }
        audioEl = new Audio(url);
        audioEl.addEventListener('error', fb, { once: true });
        const p = audioEl.play();
        if (p && p.catch) p.catch(fb);
        return;
      } catch (e) {}
    }
    tts(word, 0.86);
  }

  /* 同一个词短时间内只读一次：重渲染、反复点进详情都不会重复出声 */
  let lastSpoken = { word: '', at: 0 };
  function speakOnce(word, url) {
    if (!word) return;
    const now = Date.now();
    if (lastSpoken.word === word && now - lastSpoken.at < 2200) return;
    lastSpoken = { word, at: now };
    speak(word, url);
  }

  /* 换词后自动朗读（评分或从词表进入时触发） */
  function autoSpeakWord() {
    if (state.settings.autoSpeak === false) return;
    const w = state.cur;
    if (!w) return;
    const dc = state.dictCache[w];
    speakOnce(w, dc && dc.audio ? dc.audio : null);
  }

  /* ---------------- dictionary ---------------- */
  async function loadDict(word) {
    if (state.dictCache[word] !== undefined) return state.dictCache[word];
    const cached = store.get(K.dict + word, null);
    if (cached) { state.dictCache[word] = cached; return cached; }
    state.dictCache[word] = null;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 4500);
      const res = await fetch('https://api.dictionaryapi.dev/api/v2/entries/en/' + encodeURIComponent(word), { signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) throw new Error('http ' + res.status);
      const json = await res.json();
      const e = Array.isArray(json) ? json[0] : null;
      if (!e) throw new Error('empty');
      const phon = e.phonetic || ((e.phonetics || []).map(p => p.text).filter(Boolean)[0] || '');
      const audio = (e.phonetics || []).map(p => p.audio).filter(Boolean)[0] || '';
      const examples = [];
      for (const m of e.meanings || []) {
        for (const d of m.definitions || []) {
          if (d.example && examples.length < 3) examples.push(d.example);
        }
      }
      const out = { phon, audio, examples };
      state.dictCache[word] = out;
      store.set(K.dict + word, out);
      return out;
    } catch (err) {
      state.dictCache[word] = null;
      return null;
    }
  }

  /* ---------------- render: shell ---------------- */
  function renderTabbar() {
    const phone = $('#phone');
    if (phone) phone.dataset.route = state.route;
    document.querySelectorAll('.tabbar button').forEach(b => {
      b.classList.toggle('active', b.dataset.route === state.route);
    });
    const due = dueList().length;
    const dot = $('#dotReview');
    dot.hidden = due === 0;
    dot.textContent = due > 99 ? '99+' : due;

    const foot = $('#sideFoot');
    if (foot) {
      foot.innerHTML = `
        <div class="sf-row"><span>待复习</span><b>${due}</b></div>
        <div class="sf-row"><span>今日已复习</span><b>${todayCount()}</b></div>
        <div class="sf-row"><span>连续打卡</span><b>${state.settings.streak || 0} 天</b></div>
        <div class="sf-row"><span>当前词档</span><b>${state.tier} 词</b></div>`;
    }
  }

  function topbar(title, sub) {
    return `<div class="topbar"><h1>${esc(title)}</h1><span class="tb-sub">${esc(sub || '')}</span></div>`;
  }

  /* ---------------- render: review ---------------- */
  function currentWord() {
    if (state.cur && ALL.some(w => w[0] === state.cur) && deck().some(w => w[0] === state.cur)) return state.cur;
    const first = dueList()[0];
    return first ? first[0] : null;
  }

  function renderReview() {
    const word = currentWord();
    const wrap = $('#heroWrap');
    const view = $('#view');

    if (!word) {
      const pend = pendingRepeats();
      wrap.innerHTML = `<div class="hero compact"><div class="hero-top"><div class="hero-tools"><button class="hero-btn" data-act="menu">⋯</button></div></div>
        <h1 class="hero-word" style="font-size:24px">${pend.length ? '稍后继续' : '复习完成'}</h1>
        <div class="hero-tag">${state.tier} 词档</div></div>`;
      const left = deck().filter(w => !state.prog[w[0]]).length;
      if (pend.length) {
        const nextAt = Math.min(...pend.map(w => (state.prog[w[0]] || {}).due || 0));
        const sec = Math.max(1, Math.round((nextAt - Date.now()) / 1000));
        view.innerHTML = `<div class="done-box">
          <div class="big">⏳</div>
          <h2>${pend.length} 个词正在按遗忘曲线重现</h2>
          <p>当前这一批已经过完，还有 <b>${pend.length}</b> 个词需要今天再巩固。<br>最快 <b id="pendSec">${sec}</b> 秒后自动继续。</p>
          <div class="row">
            <button class="btn primary" data-act="waitrep">立即继续</button>
            <button class="btn ghost" data-act="goto" data-route="stats">看统计</button>
          </div>
        </div>`;
        clearTimeout(pendTimer);
        pendTimer = setTimeout(() => { if (state.route === 'review') render(); }, sec * 1000 + 200);
        $('#gradeBar').hidden = true;
        return;
      }
      view.innerHTML = `<div class="done-box">
        <div class="big">✓</div>
        <h2>本轮复习已清空</h2>
        <p>今日已复习 ${todayCount()} 词 · 连续 ${state.settings.streak || 0} 天<br>当前 ${state.tier} 词档还有 ${left} 个词未开始</p>
        <div class="row">
          <button class="btn primary" data-act="addbatch">加练 20 词</button>
          <button class="btn ghost" data-act="goto" data-route="stats">看统计</button>
        </div>
      </div>`;
      $('#gradeBar').hidden = true;
      return;
    }

    state.cur = word;
    const item = ALL.find(w => w[0] === word);
    const idx = ALL.indexOf(item);
    const p = progOf(word);
    const nextBox = Math.min((p.box || 0) + 1, 7);
    const nextDays = BOX_DAYS[nextBox];
    const rc = cfg();
    const dc = state.dictCache[word];

    wrap.innerHTML = `<div class="hero">
      <div class="hero-top">
        <button class="hero-btn" data-act="star" title="收藏">${state.starred.has(word) ? '★' : '☆'}</button>
        <div class="hero-tools"><button class="hero-btn" data-act="menu" title="更多">⋯</button></div>
      </div>
      <h1 class="hero-word">${esc(word)}</h1>
      <div class="hero-sub">
        <span class="flag">美</span>
        <span class="phon" id="phon">${dc && dc.phon ? esc(dc.phon) : '点喇叭听发音'}</span>
        <button class="spk" data-act="speak">🔊</button>
      </div>
      <div class="hero-tag">第 ${idx + 1} / ${state.tier} 词 · 词频 ${'★'.repeat(item[2])}${'☆'.repeat(5 - item[2])} · 待复习 ${dueList().length} 词</div>
    </div>`;

    if (!state.revealed) {
      view.innerHTML = `<div class="recall" data-act="reveal">
        <div class="r1">请回忆单词发音和释义</div>
        <div class="r2">点击屏幕显示答案</div>
      </div>`;
      $('#gradeBar').hidden = true;
      return;
    }

    const defs = parseMeaning(item[1]);
    const first = defs[0];

    view.innerHTML = `
      <div class="rev-cols">
        <div class="rev-main">
          <div class="mrow">
            <span class="pos">${esc(first.pos || '释')}</span>
            <div class="mtext">${esc(first.text)}</div>
          </div>
          ${defs.length > 1 ? `<div class="block">
            <div class="blk-head">全部释义</div>
            <div class="def-list">
              ${defs.map(d => `<div class="def-item"><span class="p">${esc(d.pos || '·')}</span><span class="t">${esc(d.text)}</span></div>`).join('')}
            </div>
          </div>` : ''}
          <div class="block" id="blockEx">
            <div class="blk-head">例句<span class="blk-act">点 🔊 跟读</span></div>
            <div id="exBody">${renderExBody(word, dc)}</div>
          </div>
        </div>
        <div class="rev-side">
          <div class="block">
            <div class="blk-head">所处词库</div>
            <div class="tier-pills">
              ${TIERS.map(t => `<button class="tpill${t === state.tier ? ' on' : ''}" data-act="tier" data-tier="${t}">${t} 词${idx < t ? ' · 已收录' : ''}</button>`).join('')}
            </div>
          </div>
          <div class="block">
            <div class="blk-head">艾宾浩斯计划</div>
            <div class="plan">
              <div class="pl-row"><span>记忆阶段</span><b>第 ${Math.min(p.box || 0, 7)} 阶 / 7</b></div>
              <div class="pl-row"><span>下次复习</span><b>${fmtDue(p.due)}</b></div>
              <div class="pl-row"><span>今日进度</span><b>${p.day === dayKey() && p.done ? p.done + ' 遍' : '未开始'}${needRepeat(p) ? ' · 还需 ' + p.left + ' 遍' : (p.day === dayKey() && p.done ? ' · 已完成' : '')}</b></div>
            </div>
          </div>
          <div class="block">
            <div class="blk-head">学习记录</div>
            <div class="loading">累计复习 ${p.seen || 0} 次 · 熟练度 ${'●'.repeat(p.box || 0)}${'○'.repeat(Math.max(0, 7 - (p.box || 0)))} (${p.box || 0}/7)</div>
          </div>
        </div>
      </div>
      <div class="kbd-hint">空格 揭晓答案 · 1 认识 · 2 模糊 · 3 忘记</div>`;

    const bar = $('#gradeBar');
    bar.hidden = false;
    bar.innerHTML = `
      <button class="grade g-ok" data-grade="known">认识<i>${nextDays ? nextDays + ' 天后' : '1 天后'}</i></button>
      <button class="grade g-mid" data-grade="vague">模糊<i>今日再 ${rc.vague} 遍</i></button>
      <button class="grade g-bad" data-grade="forgot">忘记<i>今日再 ${rc.forgot} 遍</i></button>`;

    if (dc === undefined) {
      loadDict(word).then(d => {
        if (state.cur !== word || !state.revealed) return;
        if (d && d.phon) { const el = $('#phon'); if (el) el.textContent = d.phon; }
        const body = $('#exBody');
        if (body) body.innerHTML = renderExBody(word, d || null);
      });
    }
  }

  function highlight(text, word) {
    const re = new RegExp('\\b(' + word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\w*)\\b', 'gi');
    return esc(text).replace(re, '<b>$1</b>');
  }

  /* 每个词都自带例句（data/s*.js），联网词典仅作补充 */
  function exampleItems(word, dc) {
    const out = [];
    const local = SENT[word];
    if (local) out.push({ en: local[0], zh: local[1] || '' });
    const more = (dc && dc.examples) || [];
    for (const s of more) {
      if (out.length >= 3) break;
      if (!s) continue;
      if (out.some(it => it.en.toLowerCase() === String(s).toLowerCase())) continue;
      out.push({ en: String(s), zh: '' });
    }
    return out;
  }

  function renderExItem(it, word) {
    return `<div class="ex-item">
      <div class="ex-main">
        <div class="ex-en">${highlight(it.en, word)}</div>
        ${it.zh ? `<div class="ex-zh">${esc(it.zh)}</div>` : ''}
      </div>
      <button class="ex-spk" data-act="speak" data-text="${esc(it.en)}" title="朗读例句">🔊</button>
    </div>`;
  }

  function renderExBody(word, dc) {
    const items = exampleItems(word, dc);
    const list = items.length
      ? `<div class="ex-list">${items.map(it => renderExItem(it, word)).join('')}</div>`
      : '<div class="loading">该词暂无例句</div>';
    const pending = dc === undefined ? '<div class="loading" style="margin-top:8px">正在联网补充更多例句…</div>' : '';
    return list + pending;
  }

  /* 评分：按艾宾浩斯推进阶段，同时安排今日内的重现遍数
     - 认识：今日不再出现，推进到下一阶段（1/2/4/7/15/30/60 天后）
     - 模糊：今日再过 N 遍（默认 2），阶段回退一级
     - 忘记：今日再过 N 遍（默认 4），阶段清零
  */
  function grade(g) {
    const word = state.cur;
    if (!word) return;
    const p = progOf(word);
    const now = Date.now();
    const rc = cfg();
    const doneBefore = p.done || 0;
    // 已经在今日重现循环里：只递减，不重置，保证"今日再 N 遍"能收敛
    const inLoop = doneBefore > 0 && (p.left || 0) > 0;

    p.day = dayKey();
    p.done = doneBefore + 1;
    p.seen = (p.seen || 0) + 1;
    p.last = now;

    if (g === 'known') {
      p.box = Math.min((p.box || 0) + 1, 7);
      p.left = 0;
      p.due = now + BOX_DAYS[p.box] * DAY;
    } else {
      const reps = g === 'vague' ? rc.vague : rc.forgot;
      p.box = g === 'vague' ? Math.max(0, (p.box || 0) - 1) : 0;
      p.left = inLoop ? Math.max(0, (p.left || 0) - 1) : reps;
      // 还有剩余遍数→今日内重现（间隔递增）；练完→排到明天
      p.due = p.left > 0
        ? now + REPEAT_GAPS[Math.min(p.done - 1, REPEAT_GAPS.length - 1)]
        : now + DAY;
    }

    state.prog[word] = p;
    saveProg();
    bumpToday();

    clearTimeout(pendTimer);
    state.revealed = false;
    state.cur = nextWord(word);
    render();
    autoSpeakWord();
  }

  /* ---------------- render: words ---------------- */
  function renderWords() {
    const prev = TIERS[TIERS.indexOf(state.tier) - 1] || 0;
    $('#heroWrap').innerHTML = topbar('选词', `${state.tier} 词档 · 已学 ${learnedCount()}`);
    $('#gradeBar').hidden = true;
    $('#view').innerHTML = `<div class="wrap">
      <div class="seg">
        ${TIERS.map(t => `<button data-act="tier" data-tier="${t}" class="${t === state.tier ? 'on' : ''}">${t}</button>`).join('')}
      </div>
      <input class="search" id="search" type="search" placeholder="搜索单词或中文释义…" autocomplete="off">
      <div class="stat-line"><span id="wcount">—</span><span>${prev ? `含前 ${prev} 词 · 新增 ${state.tier - prev}` : '最高频核心词'}</span></div>
      <div class="wlist" id="wlist"></div>
    </div>`;
    renderWordList();
  }

  function renderWordList() {
    const box = $('#wlist');
    if (!box) return;
    const q = ($('#search') ? $('#search').value : '').trim().toLowerCase();
    const prev = TIERS[TIERS.indexOf(state.tier) - 1] || 0;
    const rows = deck().map((w, i) => ({ w, i })).filter(({ w }) =>
      !q || w[0].toLowerCase().includes(q) || w[1].includes(q)
    );
    $('#wcount').textContent = `${rows.length} 词 · 已学 ${rows.filter(r => state.prog[r.w[0]]).length}`;
    box.innerHTML = rows.length ? rows.map(({ w, i }) => {
      const [word, mean] = w;
      const p = state.prog[word];
      const done = p && (p.box || 0) >= 3;
      return `<div class="witem" data-act="open" data-word="${esc(word)}">
        <span class="wi-idx">${i + 1}</span>
        <div class="wi-main">
          <div class="wi-word">${esc(word)}
            ${i >= prev && prev ? '<span class="tagm new">NEW</span>' : ''}
            ${done ? '<span class="tagm done">掌握</span>' : ''}
          </div>
          <div class="wi-mean">${esc(mean)}</div>
        </div>
        <div class="wi-act">
          <button class="mini${state.starred.has(word) ? ' star' : ''}" data-act="star" data-word="${esc(word)}">${state.starred.has(word) ? '★' : '☆'}</button>
        </div>
      </div>`;
    }).join('') : '<div class="empty">没有匹配的词</div>';
  }

  /* ---------------- render: stats ---------------- */
  function renderStats() {
    $('#heroWrap').innerHTML = topbar('统计', `连续 ${state.settings.streak || 0} 天`);
    $('#gradeBar').hidden = true;
    const learned = learnedCount();
    const mast = masteredCount();
    const hist = state.settings.history || {};
    const boxes = new Array(8).fill(0);
    deck().forEach(w => {
      const p = state.prog[w[0]];
      if (p) boxes[Math.min(Math.max(p.box || 0, 0), 7)]++;
    });
    const maxBox = Math.max(1, ...boxes);
    const cells = [];
    const d = new Date();
    d.setDate(d.getDate() - 27);
    for (let i = 0; i < 28; i++) {
      const n = hist[dayKey(d)] || 0;
      const lv = n === 0 ? 0 : n < 10 ? 1 : n < 25 ? 2 : n < 50 ? 3 : 4;
      cells.push(`<i class="${lv ? 'l' + lv : ''}" title="${dayKey(d)} · ${n} 词"></i>`);
      d.setDate(d.getDate() + 1);
    }

    $('#view').innerHTML = `<div class="wrap">
      <div class="cards">
        <div class="kpi"><div class="k">已学单词</div><div class="v">${learned}<small>/ ${state.tier}</small></div></div>
        <div class="kpi"><div class="k">掌握（熟练度≥3）</div><div class="v">${mast}</div></div>
        <div class="kpi"><div class="k">今日复习</div><div class="v">${todayCount()}<small>/ ${state.settings.goal}</small></div></div>
        <div class="kpi"><div class="k">待复习</div><div class="v">${dueList().length}</div></div>
      </div>
      <div class="block" style="padding-left:0;padding-right:0;border-bottom:0">
        <div class="blk-head">各档位进度</div>
        ${TIERS.map(t => {
          const sl = ALL.slice(0, t);
          const dn = sl.filter(w => state.prog[w[0]]).length;
          const pct = (dn / sl.length * 100).toFixed(0);
          return `<div class="pgrow"><div class="pgh"><span>${t} 词档</span><span>${dn} / ${sl.length} · ${pct}%</span></div><div class="pgbar"><i style="width:${pct}%"></i></div></div>`;
        }).join('')}
      </div>
      <div class="block" style="padding-left:0;padding-right:0;border-bottom:0">
        <div class="blk-head">艾宾浩斯阶段分布</div>
        <div class="stage">
          ${boxes.map((n, i) => `<div class="st-row"><span class="st-l">第 ${i} 阶</span><div class="st-bar"><i style="width:${(n / maxBox * 100).toFixed(1)}%"></i></div><b>${n}</b></div>`).join('')}
        </div>
        <div class="hint">阶段越高记得越牢，下次复习间隔越长（1 / 2 / 4 / 7 / 15 / 30 / 60 天）。今日仍需重现 ${pendingRepeats().length} 词。</div>
      </div>
      <div class="block" style="padding-left:0;padding-right:0;border-bottom:0">
        <div class="blk-head">最近 28 天</div>
        <div class="heat">${cells.join('')}</div>
        <div class="hint">颜色越深表示当天复习量越大。数据保存在本机浏览器。</div>
      </div>
    </div>`;
  }

  /* ---------------- render: me ---------------- */
  function renderMe() {
    $('#heroWrap').innerHTML = topbar('我的', 'v1.0');
    $('#gradeBar').hidden = true;
    const s = state.settings;
    $('#view').innerHTML = `<div class="wrap">
      <div class="list">
        <div class="li">当前词库
          <span class="lv">
            ${TIERS.map(t => `<button class="tpill${t === state.tier ? ' on' : ''}" data-act="tier" data-tier="${t}" style="margin-left:4px">${t}</button>`).join('')}
          </span>
        </div>
        <div class="li">每日目标
          <span class="lv">
            ${[10, 20, 30, 50].map(g => `<button class="tpill${s.goal === g ? ' on' : ''}" data-act="goal" data-goal="${g}" style="margin-left:4px">${g}</button>`).join('')}
          </span>
        </div>
        <div class="li">模糊 · 今日再练
          <span class="lv">
            ${[1, 2, 3, 4].map(n => `<button class="tpill${(s.vagueReps == null ? 2 : s.vagueReps) === n ? ' on' : ''}" data-act="reps" data-kind="vague" data-n="${n}" style="margin-left:4px">${n} 遍</button>`).join('')}
          </span>
        </div>
        <div class="li">忘记 · 今日再练
          <span class="lv">
            ${[2, 4, 6, 8].map(n => `<button class="tpill${(s.forgotReps == null ? 4 : s.forgotReps) === n ? ' on' : ''}" data-act="reps" data-kind="forgot" data-n="${n}" style="margin-left:4px">${n} 遍</button>`).join('')}
          </span>
        </div>
        <div class="li">外观
          <span class="lv">
            ${[['auto', '跟随系统'], ['light', '浅色'], ['dark', '深色']].map(([v, n]) =>
              `<button class="tpill${s.theme === v ? ' on' : ''}" data-act="theme" data-theme="${v}" style="margin-left:4px">${n}</button>`).join('')}
          </span>
        </div>
        <div class="li">换词自动发音
          <span class="lv">
            <button class="tpill${s.autoSpeak !== false ? ' on' : ''}" data-act="autospeak" data-on="1" style="margin-left:4px">开启</button>
            <button class="tpill${s.autoSpeak === false ? ' on' : ''}" data-act="autospeak" data-on="0" style="margin-left:4px">关闭</button>
          </span>
        </div>
      </div>

      <div class="list" style="margin-top:14px">
        <div class="li">导出学习进度<span class="lv"><button class="act" data-act="export">导出</button></span></div>
        <div class="li">导入学习进度<span class="lv"><button class="act" data-act="import">选择文件</button></span></div>
        <div class="li">清空全部进度<span class="lv"><button class="act" data-act="reset" style="color:#c0392b">重置</button></span></div>
      </div>

      <p class="hint">
        词表：按历年 CET-4 真题语料整理，800 词分四档递进（100 / 200 / 400 / 800，后一档包含前一档全部单词），词频星级为相对参考值。<br>
        每个单词都内置一句例句与中文翻译，离线可用；换词时自动朗读该单词。<br>
        <b>艾宾浩斯复习</b>：认识 → 今日不再出现，间隔按 1 / 2 / 4 / 7 / 15 / 30 / 60 天递增；模糊 / 忘记 → 当日还要再练 N 遍（上面可调），练满后才排到明天。<br>
        音标与真人录音来自公开词典接口 dictionaryapi.dev（需联网），联网失败时自动改用系统语音朗读，不影响复习。<br>
        所有学习记录仅保存在本机浏览器，不上传任何服务器。
      </p>
    </div>`;

    if (!document.getElementById('importFile')) {
      const inp = document.createElement('input');
      inp.type = 'file';
      inp.accept = '.json,application/json';
      inp.id = 'importFile';
      inp.style.display = 'none';
      inp.addEventListener('change', () => {
        const f = inp.files && inp.files[0];
        if (!f) return;
        const fr = new FileReader();
        fr.onload = () => {
          try {
            const data = JSON.parse(String(fr.result));
            if (data.prog && typeof data.prog === 'object') {
              state.prog = data.prog;
              saveProg();
            }
            if (Array.isArray(data.starred)) { state.starred = new Set(data.starred); saveStar(); }
            if (data.settings) { state.settings = Object.assign(state.settings, data.settings); saveSettings(); }
            state.cur = null;
            state.revealed = false;
            applyTheme();
            render();
          } catch (e) { alert('文件格式不正确'); }
          inp.value = '';
        };
        fr.readAsText(f);
      });
      document.body.appendChild(inp);
    }
  }

  /* ---------------- render root ---------------- */
  function render() {
    renderTabbar();
    if (state.route === 'review') renderReview();
    else if (state.route === 'words') renderWords();
    else if (state.route === 'stats') renderStats();
    else if (state.route === 'me') renderMe();
  }

  function go(route) {
    if (!['review', 'words', 'stats', 'me'].includes(route)) route = 'review';
    state.route = route;
    if (location.hash !== '#' + route) history.replaceState(null, '', '#' + route);
    $('#view').scrollTop = 0;
    render();
  }

  /* ---------------- events ---------------- */
  document.addEventListener('click', e => {
    const t = e.target.closest('[data-act], [data-grade], .tabbar button');
    if (!t) return;

    if (t.classList.contains('tabbar') || t.closest('.tabbar')) {
      const b = t.closest('.tabbar button');
      if (b) { go(b.dataset.route); return; }
    }
    if (t.dataset.grade) { grade(t.dataset.grade); return; }

    const act = t.dataset.act;
    switch (act) {
      case 'reveal':
        state.revealed = true;
        render();
        break;
      case 'speak': {
        const word = state.cur;
        const txt = t.dataset.text;
        if (txt) { tts(txt); break; }
        const dc = word ? state.dictCache[word] : null;
        speak(word, dc && dc.audio);
        // 后台补齐音标/真人音频，供下一次点击使用，避免连读两遍
        if (word && state.dictCache[word] === undefined) loadDict(word);
        break;
      }
      case 'star': {
        const word = t.dataset.word || state.cur;
        if (!word) break;
        if (state.starred.has(word)) state.starred.delete(word);
        else state.starred.add(word);
        saveStar();
        if (state.route === 'review') renderReview();
        else renderWordList();
        break;
      }
      case 'tier': {
        const nt = Number(t.dataset.tier);
        if (!TIERS.includes(nt)) break;
        state.tier = nt;
        store.set(K.tier, nt);
        state.cur = null;
        state.revealed = false;
        render();
        break;
      }
      case 'goal':
        state.settings.goal = Number(t.dataset.goal);
        saveSettings();
        renderMe();
        break;
      case 'reps': {
        const kind = t.dataset.kind;
        const n = Number(t.dataset.n);
        if (kind === 'vague') state.settings.vagueReps = n;
        else if (kind === 'forgot') state.settings.forgotReps = n;
        saveSettings();
        renderMe();
        break;
      }
      case 'waitrep': {
        // 跳过等待，把待重现的词立即放回队列
        pendingRepeats().forEach(w => {
          const p = state.prog[w[0]];
          if (p) p.due = Date.now();
        });
        saveProg();
        clearTimeout(pendTimer);
        state.cur = null;
        state.revealed = false;
        render();
        autoSpeakWord();
        break;
      }
      case 'theme':
        state.settings.theme = t.dataset.theme;
        saveSettings();
        applyTheme();
        renderMe();
        break;
      case 'autospeak':
        state.settings.autoSpeak = t.dataset.on === '1';
        saveSettings();
        renderMe();
        break;
      case 'open': {
        const w = t.dataset.word;
        if (!w) break;
        state.cur = w;
        state.revealed = false;
        go('review');
        autoSpeakWord();
        break;
      }
      case 'goto':
        go(t.dataset.route);
        break;
      case 'addbatch': {
        const pool = deck().filter(w => !state.prog[w[0]] || (state.prog[w[0]].box || 0) < 3);
        const pick = pool.slice(0, 20);
        pick.forEach(w => {
          const p = progOf(w[0]);
          p.due = Date.now();
          state.prog[w[0]] = p;
        });
        saveProg();
        state.cur = null;
        state.revealed = false;
        render();
        break;
      }
      case 'export': {
        const data = { prog: state.prog, starred: [...state.starred], settings: state.settings, tier: state.tier, exportedAt: new Date().toISOString() };
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `cet4-progress-${dayKey()}.json`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 3000);
        break;
      }
      case 'import':
        document.getElementById('importFile').click();
        break;
      case 'reset':
        if (confirm('清空全部学习进度与收藏？此操作不可撤销。')) {
          state.prog = {};
          state.starred = new Set();
          state.settings.today = null;
          state.settings.history = {};
          state.settings.streak = 0;
          saveProg(); saveStar(); saveSettings();
          state.cur = null;
          state.revealed = false;
          go('review');
        }
        break;
      case 'menu':
        alert('快捷键：空格显示答案 / 1 认识 / 2 模糊 / 3 忘记');
        break;
    }
  });

  document.addEventListener('input', e => {
    if (e.target.id === 'search') renderWordList();
  });

  document.addEventListener('keydown', e => {
    if (state.route !== 'review') return;
    if (e.target.tagName === 'INPUT') return;
    if (e.code === 'Space') { e.preventDefault(); if (!state.revealed) { state.revealed = true; render(); } }
    if (!state.revealed) return;
    if (e.key === '1') grade('known');
    if (e.key === '2') grade('vague');
    if (e.key === '3') grade('forgot');
  });

  window.addEventListener('hashchange', () => {
    go((location.hash || '#review').slice(1));
  });

  /* ---------------- init ---------------- */
  if (!ALL.length) {
    $('#view').innerHTML = '<div class="done-box"><h2>词表加载失败</h2><p>请确认 data/ 目录下的数据文件存在。</p></div>';
    return;
  }
  applyTheme();
  go((location.hash || '#review').slice(1));

  /* 调试/自检用，不影响正常使用 */
  window.__cet4 = {
    parseMeaning, posLabel, progOf, dueList, pendingRepeats, needRepeat, cfg, grade,
    state, dayKey, BOX_DAYS, render, deck, nextWord, autoSpeakWord, speakOnce, speak, tts
  };
})();
