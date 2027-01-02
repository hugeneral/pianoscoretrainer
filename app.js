// Screen: draws the score, handles the controls and shows practice results.
{
const $ = id => document.getElementById(id);
const sheet = $('sheet'), view = $('view');
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem('pst-' + k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('pst-' + k, JSON.stringify(v)); } catch {} }
};
const prefs = {hand: 'RL', layout: 'page', chord: 'fix', loop: false, screenKeys: false, size: 45, perLine: 0, mode: 'practice', countBars: 1, strict: .1, hold: false, marker: true, delays: {}, clickBy: 'device', listenClick: 'device', pianoClick: 'wood', otherHand: 35, sound: 'piano', lineGap: 10, handGap: 12, ...store.get('prefs', {})};
if (prefs.clickBy === 'drum') prefs.clickBy = 'wood'; // name used before
if (typeof prefs.listenClick === 'boolean') prefs.listenClick = prefs.listenClick ? 'device' : 'off'; // was a tick box
if (prefs.clickBy !== 'device') prefs.pianoClick = prefs.clickBy;
// run: a practice run. take: a metronome run or listening. At most one of them exists.
let toolkit, score, run = null, take = null, from = 0, to = 0, tapStart = null, bars = [], lastSystem = null, drawn = null;

const busy = () => !!(run && !run.done) || !!(take && !take.done);
let sync = null, lag = 0;
// Marking hands: editing is on while notes are being given to a hand. changes counts edits and drawings.
let editing = false, runStart = null, undo = [], changes = 0, painted = '';

// ---------- messages ----------
function say(text, good = false) {
  $('message').hidden = !text;
  $('message').textContent = text || '';
  $('message').className = good ? 'good' : '';
}

// ---------- remembering the last score ----------
function db(mode, use) {
  return new Promise((ok, no) => {
    const r = indexedDB.open('pst', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('files');
    r.onerror = () => no(r.error);
    r.onsuccess = () => {
      const q = use(r.result.transaction('files', mode).objectStore('files'));
      q.onsuccess = () => ok(q.result); q.onerror = () => no(q.error);
    };
  });
}

// ---------- score ----------
function engine() {
  return new Promise((ok, no) => {
    const t0 = Date.now(), look = () => {
      try { if (window.verovio?.toolkit) return ok(new verovio.toolkit()); } catch {}
      if (Date.now() - t0 > 60000) return no(new Error('The score library could not be loaded. Check the internet connection and reload.'));
      setTimeout(look, 100);
    };
    look();
  });
}

function load(text, name) {
  const next = MusicXML.parse(text);
  if (!next.notes.some(n => n.hand)) throw new Error('No notes were found in this score.');
  stop();
  score = next;
  score.title ||= (name || 'Untitled').replace(/\.(mxl|musicxml|xml)$/i, '');
  score.key = score.title + '|' + score.measures.length;
  score.marksKey = `hands|${score.key}|${score.size}`;
  const marks = store.get(score.marksKey, null);
  if (marks) score.notes.forEach((n, i) => { const h = marks[i] ?? n.home; if (h !== n.hand) score.setHand(n, h); });
  editing = false; undo = []; runStart = null;
  score.speed = store.get('speed|' + score.key, 1);
  $('title').textContent = score.title;
  $('total').textContent = 'of ' + score.measures.at(-1).label;
  const last = store.get('last|' + score.key, [0, score.measures.length - 1]);
  [from, to] = last.map(i => Math.min(i, score.measures.length - 1));
  tapStart = null;
  drawn = null; draw(); controls(); sections();
}

function draw() {
  if (!score) return;
  const line = prefs.layout === 'line', s = prefs.size;
  view.style.overflowX = line ? 'auto' : 'hidden';
  toolkit.setOptions({
    breaks: line ? 'none' : prefs.perLine ? 'encoded' : 'auto', scale: s, header: 'none', footer: 'none',
    pageWidth: Math.round(Math.max(320, view.clientWidth) * 100 / s), pageHeight: 60000,
    adjustPageHeight: true, adjustPageWidth: line, mnumInterval: 1,
    pageMarginLeft: 50, pageMarginRight: 50, pageMarginTop: 80, pageMarginBottom: 50,
    spacingSystem: prefs.lineGap, spacingStaff: prefs.handGap
  });
  const perLine = line ? 0 : prefs.perLine;
  if (drawn === perLine) toolkit.redoLayout();
  else if (toolkit.loadData(score.xml(perLine))) drawn = perLine;
  else throw new Error('The score could not be drawn.');
  let svg = '';
  for (let p = 1; p <= toolkit.getPageCount(); p++) svg += toolkit.renderToSVG(p);
  sheet.innerHTML = svg; changes++;
  measureBars(); if (take) take.keys = keyframes(); paint(); lastSystem = null; follow(false);
}

const box = el => {
  const r = el.getBoundingClientRect(), o = sheet.getBoundingClientRect();
  return {x: r.left - o.left, y: r.top - o.top, w: r.width, h: r.height};
};
const union = list => {
  const x = Math.min(...list.map(b => b.x)), y = Math.min(...list.map(b => b.y));
  return {x, y, w: Math.max(...list.map(b => b.x + b.w)) - x, h: Math.max(...list.map(b => b.y + b.h)) - y};
};
const staffLines = staff => [...staff.children].filter(c => c.nodeName === 'path').slice(0, 5);

function measureBars() {
  bars = [...sheet.querySelectorAll('g.measure')].map(el => {
    const staves = [...el.children].filter(c => c.classList.contains('staff'));
    return {el, staves, system: el.closest('g.system'), ...union(staves.flatMap(staffLines).map(box))};
  });
}

function place(cls, b, pad = 0) {
  const d = document.createElement('div');
  d.className = cls;
  d.style.cssText = `left:${b.x - pad}px;top:${b.y - pad}px;width:${b.w + 2 * pad}px;height:${b.h + 2 * pad}px`;
  sheet.append(d);
  return d;
}

// ---------- drawing the current state on the score ----------
const NOTE = '.next,.ok,.fixed,.missing';
const mark = (ids, cls) => ids.forEach(id => document.getElementById(id)?.classList.add(cls));

function paint() {
  letters = [];
  sheet.querySelectorAll('.bar,.now,.bad,.ring,.tag').forEach(e => e.remove());
  sheet.querySelectorAll(NOTE).forEach(e => e.classList.remove('next', 'ok', 'fixed', 'missing'));
  bars.forEach((b, i) => {
    const inside = i >= from && i <= to;
    if (inside && !run && !take) place('bar', {...b, y: b.y - 8, h: b.h + 16});
  });
  paintHands();
  if (editing && runStart) headsOf({notes: [runStart]}).forEach(h => place('ring', h.box, 5));
  if (take?.result) paintResult();
  if (!run) return;
  run.steps.forEach((step, i) => {
    const st = run.states[i];
    if (i < run.index) mark([...step.need.values()].flat(), st.skipped || st.mistakes.length ? 'fixed' : 'ok');
    else if (i === run.index) for (const [midi, ids] of step.need)
      mark(ids, st.got.has(midi) ? 'ok' : st.mistakes.length ? 'missing' : 'next');
    else if (st.got.size) for (const midi of st.got) mark(step.need.get(midi), 'ok');
  });
  if (run.done) return;
  const heads = headsOf(run.step);
  if (!heads.length) return;
  const b = bars[run.step.measure], x = union(heads.map(h => h.box));
  place('now', {x: x.x - 6, w: x.w + 12, y: b.y - 14, h: b.h + 28});
  if (run.state.mistakes.length)
    heads.filter(h => !run.state.got.has(h.note.midi)).forEach(h => place('ring', h.box, 5));
  // Keep the latest wrong note visible after it is let go, until the step is right.
  new Set([...run.wrong, ...run.state.mistakes.slice(-1)]).forEach(midi => wrongNote(midi, heads));
}

// Greys out what is not being played. While marking hands, colours every note by hand instead.
function paintHands() {
  const active = !!(run || take), now = [changes, prefs.hand, editing, active && from, active && to].join();
  if (now === painted) return;
  painted = now;
  const mine = n => !!n.hand && prefs.hand.includes(n.hand), used = new Set(score.notes.filter(mine).map(n => n.measure + '|' + n.staff));
  const grey = bars.map((b, i) => b.staves.map((s, k) => {
    const off = (active && (i < from || i > to)) || (!editing && !prefs.hand.includes(score.hands[k] || '-') && !used.has(i + '|' + k));
    s.classList.toggle('off', off);
    return off;
  }));
  for (const n of score.notes) {
    const c = document.getElementById(n.ids[0])?.classList;
    if (!c) continue;
    c.toggle('off', !editing && !mine(n) && !grey[n.measure]?.[n.staff]);
    c.toggle('handL', editing && n.hand === 'L'); c.toggle('handR', editing && n.hand === 'R');
  }
}

function headsOf(step) {
  return step.notes.flatMap(note => {
    const g = document.getElementById(note.ids[0]), h = g && (g.querySelector('.notehead') || g);
    return h ? [{note, el: g, box: box(h)}] : [];
  });
}

const SHARPS = [[0,0],[0,1],[1,0],[1,1],[2,0],[3,0],[3,1],[4,0],[4,1],[5,0],[5,1],[6,0]];
const FLATS = [[0,0],[1,-1],[1,0],[2,-1],[2,0],[3,0],[4,-1],[4,0],[5,-1],[5,0],[6,-1],[6,0]];
function spell(midi, fifths) {
  const [step, alter] = (fifths < 0 ? FLATS : SHARPS)[midi % 12], oct = Math.floor(midi / 12) - 1;
  return {dia: 7 * oct + step, sign: alter > 0 ? '♯' : alter < 0 ? '♭' : '', name: 'CDEFGAB'[step]};
}

let letters = [];
// Puts the wrong note on the staff, measured from the nearest expected note.
function wrongNote(midi, heads, at) {
  const ref = heads.reduce((a, b) => Math.abs(b.note.midi - midi) < Math.abs(a.note.midi - midi) ? b : a);
  const staff = ref.el.closest('g.staff'), lines = staffLines(staff).map(l => { const b = box(l); return b.y + b.h / 2; });
  if (lines.length < 5) return;
  const top = Math.min(...lines), bottom = Math.max(...lines), gap = (bottom - top) / 4;
  const s = spell(midi, ref.note.fifths);
  const y = ref.box.y + ref.box.h / 2 - (s.dia - ref.note.dia) * gap / 2;
  const x = union(heads.map(h => h.box));
  // Beside the expected notes: on the right, or on the left if another note is in the way there.
  const others = [...staff.querySelectorAll('.notehead')].map(box);
  const free = c => !others.some(o => c + gap * .7 > o.x && c - gap * .7 < o.x + o.w && y + gap * .5 > o.y && y - gap * .5 < o.y + o.h);
  const spots = at !== undefined ? [at, at + gap * 1.5, at - gap * 1.5] : [x.x + x.w + gap * 1.1, x.x - gap * 1.1];
  const left = spots.find(free) ?? spots[0];
  let svg = `<ellipse cx="${left}" cy="${y}" rx="${gap * .65}" ry="${gap * .48}" fill="var(--red)" transform="rotate(-20 ${left} ${y})"/>`;
  for (let l = bottom + gap; l <= y + 1; l += gap) svg += ledger(left, l, gap);
  for (let l = top - gap; l >= y - 1; l -= gap) svg += ledger(left, l, gap);
  // The letter goes above everything in this bar of the staff. Letters close together are stacked.
  const size = Math.max(16, gap * 1.9);
  let base = Math.min(box(staff).y, top, y - gap) - 5;
  while (letters.some(l => Math.abs(l.x - left) < size * 1.4 && Math.abs(l.y - base) < size * .9)) base -= size * .9;
  letters.push({x: left, y: base});
  svg += `<text x="${left}" y="${base}" text-anchor="middle" font-size="${size}" font-weight="700" fill="var(--red)" stroke="#fff" stroke-width="4" paint-order="stroke">${s.name}${s.sign}</text>`;
  sheet.insertAdjacentHTML('beforeend', `<svg class="bad" style="position:absolute;left:0;top:0" width="1" height="1">${svg}</svg>`);
}
const ledger = (x, y, g) => `<path d="M${x - g} ${y}h${2 * g}" stroke="var(--red)" stroke-width="1.5"/>`;

// ---------- auto-scroll ----------
function follow(smooth = true) {
  if (!score || !bars.length) return;
  const i = run && !run.done ? run.step.measure : from, b = bars[i];
  if (!b) return;
  const behavior = smooth ? 'smooth' : 'auto';
  if (prefs.layout === 'line') {
    const heads = run && !run.done ? headsOf(run.step) : [];
    view.scrollTo({left: (heads[0]?.box.x ?? b.x) - view.clientWidth * .3, behavior});
  } else if (b.system !== lastSystem) {
    lastSystem = b.system;
    view.scrollTo({top: b.y - 50, left: 0, behavior});
  }
}

// ---------- practising ----------
let wake = null;
function start() {
  if (prefs.mode === 'metronome') return startTake();
  if (editing) setEditing(false);
  const steps = MusicXML.steps(score, from, to, prefs.hand);
  if (!steps.length) return say('There are no notes to play for that hand in these bars.');
  connect(true);
  run = new Practice(steps, {replayChord: prefs.chord === 'replay'});
  run.onChange = () => { paint(); follow(); };
  run.onDone = finish;
  $('settings').hidden = true; $('more').setAttribute('aria-expanded', false);
  say(''); controls(); paint(); lastSystem = null; follow();
  navigator.wakeLock?.request('screen').then(w => { if (run) wake = w; else w.release(); }).catch(() => {});
}

function finish() {
  const bad = run.steps.filter((s, i) => run.states[i].mistakes.length || run.states[i].skipped);
  const where = [...new Set(bad.map(s => score.measures[s.measure].label))];
  const note = remember(Math.round((run.steps.length - bad.length) / run.steps.length * 100));
  const text = bad.length
    ? `Finished. Right first time: ${run.steps.length - bad.length} of ${run.steps.length}. Look again at bar${where.length > 1 ? 's' : ''} ${where.join(', ')}.`
    : 'Finished with no mistakes.';
  say(text + (note ? '\n' + note : ''), !bad.length);
  if (prefs.loop) { run.reset(); paint(); lastSystem = null; follow(); }
  else { wake?.release(); wake = null; controls(); }
}

function stop() {
  if (take && !take.done && !take.listen && metronome.running && musicTime() > .5) return finishTake(musicTime());
  endTake(); take = null; run = null; wake?.release(); wake = null;
  if (score && bars.length) { paint(); controls(); }
}

// ---------- marking hands ----------
function setEditing(on) {
  editing = on; runStart = null; tapStart = null;
  if (on) { clear(); $('settings').hidden = true; $('more').setAttribute('aria-expanded', false); }
  say(on ? 'Orange notes are for the left hand, blue for the right. Choose a hand, then tap notes.' : '');
  controls(); paint();
}
function nearestNote(x, y) {
  let best = null, near = 36;
  for (const b of bars) {
    if (x < b.x - 30 || x > b.x + b.w + 30 || y < b.y - 90 || y > b.y + b.h + 90) continue;
    const i = bars.indexOf(b);
    for (const h of headsOf({notes: score.notes.filter(n => n.measure === i)})) {
      const d = Math.hypot(h.box.x + h.box.w / 2 - x, h.box.y + h.box.h / 2 - y);
      if (d < near) { near = d; best = h.note; }
    }
  }
  return best;
}
function tapHand(n) {
  const how = $('markWhat').value, line = score.notes.filter(m => m.line === n.line);
  let list = [n];
  if (how === 'bar') list = line.filter(m => m.measure === n.measure);
  if (how === 'bars') {
    list = line.filter(m => m.measure >= from && m.measure <= to);
    if (!list.includes(n)) return say(`That note is outside bars ${score.measures[from].label} to ${score.measures[to].label}.`);
  }
  if (how === 'run') {
    if (!runStart) { runStart = n; paint(); return say('Now tap the last note of the run.'); }
    const a = runStart; runStart = null;
    if (a.line !== n.line) { paint(); return say('Those two notes belong to different voices in the file. Tap two notes of the same voice, or mark them one by one.'); }
    const [t0, t1] = [a.time, n.time].sort((p, q) => p - q);
    list = line.filter(m => m.time >= t0 && m.time <= t1);
  }
  giveTo(list, $('markHand').querySelector('[aria-pressed=true]').dataset.v);
}
function giveTo(list, hand) {
  // Tied notes belong together.
  const heads = new Set(list.map(n => n.head || n)), all = score.notes.filter(n => heads.has(n.head || n) && n.hand !== hand);
  if (!all.length) return say(`Already marked for the ${hand === 'L' ? 'left' : 'right'} hand.`);
  undo.push(all.map(n => [n, n.hand]));
  all.forEach(n => score.setHand(n, hand));
  keepMarks();
  say(`${all.length} note${all.length > 1 ? 's' : ''} marked for the ${hand === 'L' ? 'left' : 'right'} hand. Saved on this device.`, true);
}
function keepMarks() {
  const marks = {};
  score.notes.forEach((n, i) => { if (n.hand !== n.home) marks[i] = n.hand; });
  store.set(score.marksKey, marks);
  changes++; controls(); paint();
}
async function saveCopy() {
  const name = score.title.replace(/[^\p{L}\p{N} ._-]+/gu, ' ').trim() + ' with hands.musicxml', text = score.file();
  for (const type of ['application/vnd.recordare.musicxml+xml', 'application/xml', 'text/xml']) {
    const files = [new File([text], name, {type})];
    try { if (!navigator.canShare?.({files})) continue; } catch { continue; }
    try { await navigator.share({files}); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], {type: 'application/octet-stream'})); a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

// ---------- progress ----------
const HANDS = {L: 'left', R: 'right', RL: 'both'};
const percentText = r => r.p + '%';
function how(r) { return r.v ? `${r.u} = ${r.v}` : 'practice'; }
const same = (a, b) => a.a === b.a && a.b === b.b && a.h === b.h && how(a) === how(b);
// Remembers a finished run and says how it compares with earlier ones.
function remember(p, metronomeRun) {
  const key = 'history|' + score.key, list = store.get(key, []), t = tempo();
  const r = {d: Date.now(), a: from, b: to, h: prefs.hand, p, ...(metronomeRun ? {u: t.name, v: Math.round(t.base * score.speed)} : {})};
  const before = list.filter(x => same(x, r)), best = Math.max(...before.map(x => x.p));
  list.push(r); store.set(key, list.slice(-1000));
  if (!before.length) return '';
  const where = metronomeRun ? 'at this speed' : 'in practice mode';
  return p > best ? `New best ${where} (before: ${best}%).` : `Your best ${where}: ${best}%.`;
}
function table(head, rows) {
  const t = document.createElement('table'), line = (cells, tag) => {
    const tr = document.createElement('tr');
    cells.forEach(c => { const e = document.createElement(tag); e.append(c); tr.append(e); });
    return tr;
  };
  t.append(line(head, 'th'), ...rows.map(r => line(r, 'td')));
  return t;
}
function openProgress() {
  const list = store.get('history|' + score.key, []), bar = i => score.measures[i]?.label ?? '?', range = r => r.a === r.b ? bar(r.a) : `${bar(r.a)}–${bar(r.b)}`;
  const mine = list.filter(r => r.a === from && r.b === to && r.h === prefs.hand).slice(-12).reverse();
  const when = d => new Date(d).toLocaleString([], {day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'});
  $('nowTitle').textContent = `Bars ${range({a: from, b: to})}, ${HANDS[prefs.hand]}${prefs.hand === 'RL' ? ' hands' : ' hand'}`;
  $('nowRuns').replaceChildren(mine.length ? table(['When', 'Speed', 'Score'], mine.map(r => [when(r.d), how(r), percentText(r)])) : 'No finished runs of this section yet.');
  const groups = [];
  for (const r of [...list].reverse()) { const g = groups.find(x => same(x[0], r)); g ? g.push(r) : groups.push([r]); }
  $('allRuns').replaceChildren(groups.length ? table(['Bars', 'Hand', 'Speed', 'Runs', 'Last', 'Best'], groups.map(g => {
    const r = g[0], go = document.createElement('button');
    go.textContent = range(r);
    go.onclick = () => { $('progressBox').close(); pref('hand', r.h); select(r.a, r.b); show(); };
    return [go, HANDS[r.h], how(r), String(g.length), percentText(r), Math.max(...g.map(x => x.p)) + '%'];
  })) : 'Finish a run in practice or metronome mode and it will appear here.');
  $('progressBox').showModal();
}

// ---------- saved scores ----------
function addToLibrary(text, name) {
  const list = store.get('library', []).filter(x => x.key !== score.key);
  store.set('library', [{key: score.key, title: score.title, bars: score.measures.length}, ...list]);
  const file = {text, name};
  db('readwrite', s => s.put(file, 'last')).catch(() => {});
  return db('readwrite', s => s.put(file, 'score|' + score.key)).catch(() => {});
}
function openLibrary() {
  const list = store.get('library', []);
  $('libraryList').replaceChildren(...list.map(x => {
    const row = document.createElement('div'), go = document.createElement('button'), del = document.createElement('button');
    row.className = 'saved'; go.textContent = `${x.title} (${x.bars} bars)`;
    go.onclick = async () => {
      $('library').close();
      try {
        const f = await db('readonly', s => s.get('score|' + x.key));
        if (!f) throw new Error('It is no longer stored on this device. Please open the file again.');
        load(f.text, f.name); say(''); addToLibrary(f.text, f.name);
      } catch (e) { say(`Could not open ${x.title}. ${e.message}`); }
    };
    del.textContent = '×'; del.setAttribute('aria-label', `Remove ${x.title} from this list`);
    del.onclick = () => { store.set('library', store.get('library', []).filter(y => y.key !== x.key)); db('readwrite', s => s.delete('score|' + x.key)).catch(() => {}); openLibrary(); };
    row.append(go, del);
    return row;
  }));
  if (!$('library').open) $('library').showModal();
}

// ---------- metronome mode ----------
const metronome = new Metronome();
let loopTimer = 0;
const musicTime = at => metronome.at(at) - lag;
// The click comes from the piano only if one is connected. Each way of making it has its own delay.
const clickRoute = () => prefs.clickBy !== 'device' && piano.hasOutput ? 'piano' : 'device';
const delayOf = route => prefs.delays[route] ?? null;
const pianoClick = style => { piano.prepareClick(style); return kind => piano.click(kind, style); };
const clicker = () => clickRoute() === 'piano' ? pianoClick(prefs.clickBy) : null;

function tempo() {
  const unit = Timing.beat(score.measures[from]).unit;
  const name = {.25: '16th', .5: '♪', .75: '♪.', 1: '♩', 1.5: '♩.', 2: 'half note', 3: 'dotted half'}[unit] || 'beat';
  return {name, base: Timing.tempoAt(score, score.measures[from].start) / unit};
}
function setBpm(v) {
  if (v > 0) { score.speed = Math.min(300, Math.max(15, v)) / tempo().base; store.set('speed|' + score.key, score.speed); }
  controls();
}

async function startTake() {
  if (editing) setEditing(false);
  const steps = MusicXML.steps(score, from, to, prefs.hand);
  if (!steps.length) return say('There are no notes to play for that hand in these bars.');
  clear(); say('');
  try { await metronome.prepare(); await connect(true); } catch (e) { return say(e.message); }
  lag = (delayOf(clickRoute()) ?? 0) / 1000;
  const plan = Timing.plan(score, from, to, {speed: score.speed, countBars: prefs.countBars});
  take = {plan, expected: Timing.expected(steps, plan), played: [], done: false, target: null};
  $('settings').hidden = true; $('more').setAttribute('aria-expanded', false);
  controls(); take.keys = keyframes(); paint(); lastSystem = null; follow();
  const other = otherHand(plan, take.expected), onPiano = prefs.sound === 'piano' && piano.hasOutput, clickHere = clickRoute() === 'device';
  // Everything should be heard together, so sound from this device and from the piano is offset by this device's delay.
  const late = (delayOf('device') ?? 0) / 1000, shift = clickHere ? 0 : late;
  metronome.start(plan.clicks, onPiano ? [] : other.map(n => ({...n, t: n.t - shift, off: n.off - shift, loud: prefs.otherHand / 72})), plan.start, clicker());
  if (onPiano && other.length) pianoPlays(take, other, prefs.otherHand, clickHere ? late : 0);
  navigator.wakeLock?.request('screen').then(w => { if (take && !take.done) wake = w; else w.release(); }).catch(() => {});
  requestAnimationFrame(frame);
}

// Sends notes to the piano as their time comes, `later` seconds behind the sound clock.
function pianoPlays(me, notes, loud, later) {
  me.down = new Set();
  me.keyEvents = notes.flatMap(n => [{t: n.t, midi: n.midi, v: loud}, {t: n.off, midi: n.midi, v: 0}]).sort((a, b) => a.t - b.t || a.v - b.v);
  let i = 0;
  me.timer = setInterval(() => {
    for (const t = metronome.at() - later; i < me.keyEvents.length && me.keyEvents[i].t <= t; i++) {
      const {midi, v} = me.keyEvents[i];
      piano.sendKey(midi, v); v ? me.down.add(midi) : me.down.delete(midi);
    }
  }, 5);
}

// The hand the player is not practising, to be played quietly along with the metronome.
function otherHand(plan, mine) {
  if (!prefs.otherHand || !score.twoHands || prefs.hand === 'RL') return [];
  const list = Timing.expected(MusicXML.steps(score, from, to, prefs.hand === 'R' ? 'L' : 'R'), plan);
  // Leave out keys the player is pressing at the same moment.
  return Timing.sounding(list.filter(n => !mine.some(m => m.midi === n.midi && Math.abs(m.t - n.t) < .05)));
}

// Plays the chosen bars on the piano, or on this device if there is no piano.
async function listen() {
  if (editing) setEditing(false);
  const steps = MusicXML.steps(score, from, to, prefs.hand);
  if (!steps.length) return say('There are no notes to play for that hand in these bars.');
  clear(); say('');
  try { await metronome.prepare(); await connect(true); } catch (e) { return say(e.message); }
  const plan = Timing.plan(score, from, to, {speed: score.speed}), notes = Timing.sounding(Timing.expected(steps, plan));
  const begin = Math.min(0, notes[0].t), onPiano = prefs.sound === 'piano' && piano.hasOutput;
  lag = (delayOf('device') ?? 0) / 1000;
  take = {plan, listen: true, done: false, target: null};
  $('settings').hidden = true; $('more').setAttribute('aria-expanded', false);
  controls(); take.keys = keyframes(); paint(); lastSystem = null; follow();
  // This device's sound is heard late by the saved delay, so its click starts that much early to meet the piano's notes.
  // A click made by the piano needs no correction.
  const byPiano = onPiano && prefs.listenClick === 'piano', early = onPiano && !byPiano ? lag : 0;
  const clicks = prefs.listenClick !== 'off' ? plan.clicks.filter(c => c.t > -1e-3).map(c => ({...c, t: c.t - early})) : [];
  metronome.start(clicks, onPiano ? [] : notes, begin - early, byPiano ? pianoClick(prefs.pianoClick) : null);
  if (onPiano) pianoPlays(take, notes, 72, 0);
  navigator.wakeLock?.request('screen').then(w => { if (take && !take.done) wake = w; else w.release(); }).catch(() => {});
  requestAnimationFrame(frame);
}

// Where the music is on screen at each moment: {t, x, bar}
function keyframes() {
  const at = take.plan.at, xs = new Map();
  for (const n of score.notes) {
    if (n.measure < from || n.measure > to || n.grace) continue;
    const g = document.getElementById(n.ids[0]), h = g && (g.querySelector('.notehead') || g);
    if (!h) continue;
    const x = box(h).x, k = Math.round(n.time * 1000);
    if (!xs.has(k) || x < xs.get(k).x) xs.set(k, {t: at(n.time), x, bar: n.measure});
  }
  const keys = [...xs.values()];
  for (let i = from; i <= to; i++) {
    const M = score.measures[i], b = bars[i], t = at(M.start);
    if (!b) continue;
    if (!keys.some(k => k.bar === i && k.t < t + .001)) keys.push({t, x: b.x + 10, bar: i});
    if (i === to || bars[i + 1]?.system !== b.system) keys.push({t: at(M.start + M.length) - .0005, x: b.x + b.w, bar: i});
  }
  return keys.sort((a, b) => a.t - b.t);
}
function position(t) {
  const k = take.keys;
  let lo = 0, hi = k.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (k[mid].t <= t) lo = mid; else hi = mid - 1; }
  const a = k[lo], b = k[lo + 1];
  if (!b || t < a.t || bars[a.bar].system !== bars[b.bar].system) return a;
  return {t, bar: a.bar, x: a.x + (b.x - a.x) * (t - a.t) / (b.t - a.t || 1)};
}

function frame() {
  if (!take || take.done) return;
  if (!metronome.running) { clear(); paint(); controls(); return say('The sound was interrupted, so the run was stopped.'); }
  // The piano plays straight away, so only sound from this device is heard late.
  const t = take.listen && take.keyEvents ? metronome.at() : musicTime(), {plan} = take;
  if (t > plan.end + .5) {
    if (!take.listen) return finishTake();
    if (prefs.loop) return listen();
    clear(); paint(); controls(); lastSystem = null; return follow();
  }
  let label = '';
  if (t < -.05) for (const c of plan.clicks) { if (c.t > t || c.t >= -1e-3) break; if (c.label) label = c.label; }
  $('count').hidden = !label; $('count').textContent = label;

  const p = position(Math.max(0, t)), b = bars[p.bar];
  if (prefs.marker) {
    let c = $('cursor');
    if (!c) { c = document.createElement('div'); c.id = 'cursor'; sheet.append(c); }
    c.style.height = b.h + 28 + 'px'; c.style.transform = `translate(${p.x}px,${b.y - 14}px)`;
  }
  if (prefs.layout === 'line') view.scrollLeft = p.x - view.clientWidth * .3;
  else {
    // Move on early when the next line is not already visible below this one.
    let goal = b;
    const next = bars.slice(p.bar + 1, to + 1).find(n => n.system !== b.system), M = score.measures[p.bar];
    if (next && bars[p.bar + 1] === next && next.y + next.h - b.y + 70 > view.clientHeight
      && t > (plan.at(M.start) + plan.at(M.start + M.length)) / 2) goal = next;
    if (goal.system !== take.target) { take.target = goal.system; view.scrollTo({top: goal.y - 50, left: 0, behavior: 'smooth'}); }
  }
  requestAnimationFrame(frame);
}

function noteIn(midi, at) {
  if (sync) syncNote(midi, metronome.at(at));
  if (take && !take.done && !take.listen) take.played.push({midi, t: musicTime(at)});
}
function noteOut(midi, at) {
  if (!take || take.done || take.listen) return;
  const p = take.played.findLast(x => x.midi === midi && x.off === undefined);
  if (p) p.off = musicTime(at);
}

function endTake() {
  if (take?.keyEvents) { clearInterval(take.timer); take.down.forEach(n => piano.sendKey(n, 0)); take.down.clear(); }
  metronome.stop(); clearTimeout(loopTimer); loopTimer = 0;
  $('count').hidden = true; $('cursor')?.remove();
  wake?.release(); wake = null;
}
function clear() { endTake(); run = null; take = null; }

function finishTake(until) {
  endTake();
  take.done = true;
  const r = take.result = Timing.grade(take.expected, take.played, take.plan, {tolerance: +prefs.strict, hold: prefs.hold, until});
  const c = r.count, ms = Math.round(Math.abs(r.drift) * 1000), bits = [`${c.ok} of ${c.total} notes right and on time`];
  if (c.missed) bits.push(`${c.missed} missed`);
  if (c.extra) bits.push(`${c.extra} wrong or extra`);
  if (c.early) bits.push(`${c.early} early`);
  if (c.late) bits.push(`${c.late} late`);
  if (c.short) bits.push(`${c.short} let go too soon`);
  let text = `Score: ${r.percent}%${until ? ' (up to where you stopped)' : ''}\n${bits.join(', ')}.`;
  if (ms >= 40) text += `\nOverall you were about ${ms} ms ${r.drift > 0 ? 'late' : 'early'}.` + (delayOf(clickRoute()) === null ? ' If it felt in time to you, use Sync sound in Settings.' : '');
  const note = until ? '' : remember(r.percent, true);
  if (note) text += '\n' + note;
  say(text, r.percent >= 90);
  if (prefs.loop && !until) loopTimer = setTimeout(() => { loopTimer = 0; startTake(); }, 5000);
  controls(); paint(); lastSystem = null; follow();
}

function paintResult() {
  const {notes, extra} = take.result;
  for (const n of notes) {
    mark(n.ids, n.state === 'missed' ? 'missing' : n.state === 'ok' && !n.tooShort ? 'ok' : 'fixed');
    const g = document.getElementById(n.ids[0]), h = g && box(g.querySelector('.notehead') || g);
    if (!h) continue;
    if (n.state === 'missed') place('ring', h, 5);
    const tag = [n.state === 'early' ? '←' : n.state === 'late' ? '→' : '', n.tooShort ? 'short' : ''].filter(Boolean).join(' ');
    if (tag) { const d = place('tag', {x: h.x + h.w / 2, y: h.y - 16, w: 0, h: 0}); d.style.width = d.style.height = 'auto'; d.textContent = tag; }
  }
  for (const e of extra) {
    const p = position(Math.max(0, e.t));
    let heads = [];
    for (let d = 0; d <= to - from && !heads.length; d++)
      heads = headsOf({notes: score.notes.filter(n => Math.abs(n.measure - p.bar) === d && n.measure >= from && n.measure <= to && prefs.hand.includes(n.hand || '-'))});
    if (heads.length) wrongNote(e.midi, heads, p.x + heads[0].box.w * 2);
  }
}

// ---------- matching what you hear with what you see ----------
const GAP = 1;
async function openSync() {
  clear(); paint(); say('');
  try { await metronome.prepare(); await connect(true); } catch (e) { return say(e.message); }
  $('clickBy').value = prefs.clickBy;
  $('sync').showModal();
  startSync();
}
function startSync(result = '') {
  sync = {test: null};
  const noPiano = prefs.clickBy !== 'device' && !piano.hasOutput;
  $('clickTip').textContent = noPiano ? 'No piano is connected, so the click comes from this device for now.'
    : prefs.clickBy === 'device' ? 'Is the click late in the piano headphones? Let the piano make it instead: that has almost no delay.'
    : 'Hear it now. If there is no sound, or you don\'t like it, pick another one.';
  setLag(delayOf(clickRoute()) ?? 0, false);
  $('tapInfo').textContent = result; $('seqStart').textContent = 'Start test';
  metronome.start(Array.from({length: 1200}, (_, i) => ({t: i * GAP, kind: i % 4 ? 'beat' : 'strong'})), [], 0, clicker());
  const me = sync, flash = () => {
    if (sync !== me) return;
    if (sync.test) {
      $('pulse').classList.remove('lit');
      if (metronome.at() > sync.test.end) return finishTest();
      return requestAnimationFrame(flash);
    }
    const t = metronome.at() - lag, phase = ((t % GAP) + GAP) % GAP;
    $('pulse').classList.toggle('lit', t >= 0 && phase < .1);
    requestAnimationFrame(flash);
  };
  flash();
}
function setLag(ms, save = true) {
  ms = Math.min(600, Math.max(0, Math.round(ms))); lag = ms / 1000;
  $('lag').value = ms; $('lagText').textContent = ms + ' ms';
  if (save) pref('delays', {...prefs.delays, [clickRoute()]: ms});
}
// The test: a known pattern played with the clicks, after one bar of 4 clicks.
const PATTERN = [0, 2, 4, 5, 7, 5, 4, 2], BEAT = .75;
function startTest() {
  const per = +$('seqLen').value, notes = [...PATTERN, ...PATTERN].map((pitch, i) => ({pitch, t: (4 + i / per) * BEAT}));
  const beats = 4 + notes.length / per;
  sync.test = {notes, played: [], end: notes.at(-1).t + 1.1};
  $('seqStart').textContent = 'Stop test'; $('tapInfo').textContent = 'Listen for 4 clicks…';
  metronome.start(Array.from({length: beats}, (_, i) => ({t: i * BEAT, kind: i % 4 ? 'beat' : 'strong'})), [], 0, clicker());
}
function syncNote(midi, t) {
  if (!sync.test || t < 3.5 * BEAT) return;
  sync.test.played.push({pitch: midi % 12, t});
  $('tapInfo').textContent = `${Math.min(16, sync.test.played.length)} of 16 notes heard`;
}
// Finds the delay that fits the most notes, so wrong, missing or uneven ones don't matter.
function finishTest() {
  const {notes, played} = sync.test, gaps = [];
  for (const n of notes) for (const p of played) { const d = p.t - n.t; if (p.pitch === n.pitch && d > -.2 && d < .7) gaps.push(d); }
  gaps.sort((a, b) => a - b);
  let best = [];
  for (const g of gaps) { const near = gaps.filter(x => Math.abs(x - g) <= .07); if (near.length > best.length) best = near; }
  let text;
  if (!played.length) text = 'No notes were heard. Check that the piano is connected.';
  else if (best.length < 9) text = 'The notes did not fit the clicks well enough to measure. Please try again.';
  else { setLag(best[best.length >> 1] * 1000); text = `${Math.min(16, best.length)} of 16 notes fit. Delay set to ${Math.round(lag * 1000)} ms and saved. The flash should now match the click.`; }
  startSync(text);
}
$('seqStart').onclick = () => sync.test ? startSync('Test stopped.') : startTest();
$('lag').oninput = e => setLag(+e.target.value);
$('lagLess').onclick = () => setLag(lag * 1000 - 5);
$('lagMore').onclick = () => setLag(lag * 1000 + 5);
$('resetLag').onclick = () => { pref('delays', {}); startSync(); };
$('clickBy').onchange = e => { pref('clickBy', e.target.value); if (prefs.clickBy !== 'device') pref('pianoClick', prefs.clickBy); startSync(); };
$('sync').onclose = () => { setLag(lag * 1000); sync = null; metronome.stop(); controls(); };
document.addEventListener('visibilitychange', () => { if (document.hidden && sync) $('sync').close();
  if (document.hidden && take) { if (!take?.done) { clear(); paint(); } else endTake(); controls(); } });

// ---------- controls ----------
function controls() {
  const playing = busy();
  $('marking').hidden = !editing; $('editHands').setAttribute('aria-pressed', editing); $('undoHand').disabled = !undo.length;
  $('controls').hidden = !score;
  document.body.classList.toggle('busy', playing);
  if (score) { $('from').value = score.measures[from].label; $('to').value = score.measures[to].label; }
  for (const id of ['from', 'to', 'all', 'save', 'chord']) $(id).disabled = playing;
  $('hand').querySelectorAll('button').forEach(b => {
    b.setAttribute('aria-pressed', b.dataset.v === prefs.hand);
    b.disabled = playing || !score?.twoHands;
  });
  $('layout').querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', b.dataset.v === prefs.layout));
  $('start').textContent = playing || loopTimer ? 'Stop' : 'Start';
  $('skip').hidden = !(run && !run.done);
  $('mode').querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', b.dataset.v === prefs.mode));
  $('countdown').hidden = prefs.mode !== 'metronome';
  if (score) { const t = tempo(); $('unit').textContent = `${t.name} =`; $('bpm').value = Math.round(t.base * score.speed); }
  for (const id of ['countBars', 'strict', 'sound', 'otherHand', 'listenClick']) $(id).value = prefs[id];
  for (const id of ['hold', 'marker']) $(id).checked = prefs[id];
  const d = delayOf(clickRoute());
  $('delay').textContent = d === null ? 'not set' : `${d} ms`;
  $('calibrate').disabled = playing;
  $('chord').value = prefs.chord; $('loop').checked = prefs.loop; $('screenKeys').checked = prefs.screenKeys;
  for (const id of ['perLine', 'lineGap', 'handGap']) $(id).value = prefs[id];
  $('perLine').disabled = prefs.layout === 'line';
  $('keys').hidden = !prefs.screenKeys;
}

function select(a, b) {
  from = Math.min(a, b); to = Math.max(a, b);
  store.set('last|' + score.key, [from, to]);
  clear(); say(''); paint(); controls(); sections();
}

function sections() {
  const key = 'sections|' + score.key, list = store.get(key, []);
  $('sections').replaceChildren(...list.map(([a, b], i) => {
    const chip = document.createElement('span'), go = document.createElement('button'), del = document.createElement('button');
    chip.className = 'chip' + (a === from && b === to ? ' on' : '');
    go.textContent = `${score.measures[a].label}–${score.measures[b].label}`;
    go.onclick = () => { if (busy()) return; tapStart = null; select(a, b); lastSystem = null; follow(); };
    del.textContent = '×'; del.setAttribute('aria-label', `Remove section ${go.textContent}`);
    del.onclick = () => { store.set(key, list.filter((_, k) => k !== i)); sections(); };
    chip.append(go, del);
    return chip;
  }));
}

function pref(k, v) { prefs[k] = v; store.set('prefs', prefs); controls(); }

// Finds the bar for a typed number: the printed number if it exists, otherwise the closest one.
function barFor(text, otherwise) {
  const exact = score.measures.findIndex(m => m.label === text.trim()), n = parseInt(text, 10);
  if (exact >= 0 || Number.isNaN(n)) return exact >= 0 ? exact : otherwise;
  const gap = m => { const d = Math.abs(parseInt(m.label, 10) - n); return Number.isNaN(d) ? Infinity : d; };
  return score.measures.reduce((best, m, i) => gap(m) < gap(score.measures[best]) ? i : best, otherwise);
}
function show() { lastSystem = null; follow(); }
$('from').onchange = e => { const i = barFor(e.target.value, from); tapStart = null; select(i, Math.max(i, to)); show(); };
$('to').onchange = e => { const i = barFor(e.target.value, to); tapStart = null; select(Math.min(from, i), i); };
for (const id of ['from', 'to']) {
  $(id).onfocus = e => setTimeout(() => e.target.select(), 0);
  $(id).onkeydown = e => { if (e.key === 'Enter') { if (id === 'from') $('to').focus(); else e.target.blur(); } };
}
$('all').onclick = () => { tapStart = null; select(0, score.measures.length - 1); show(); };
$('save').onclick = () => {
  const key = 'sections|' + score.key, list = store.get(key, []);
  if (!list.some(([a, b]) => a === from && b === to)) list.push([from, to]);
  store.set(key, list.sort((x, y) => x[0] - y[0] || x[1] - y[1])); sections();
};
$('hand').onclick = e => { const v = e.target.dataset.v; if (v) { clear(); pref('hand', v); paint(); } };
$('layout').onclick = e => { const v = e.target.dataset.v; if (v && v !== prefs.layout) { pref('layout', v); view.scrollTo(0, 0); draw(); } };
$('start').onclick = () => busy() || loopTimer ? stop() : start();
$('mode').onclick = e => { const v = e.target.dataset.v; if (v) { clear(); pref('mode', v); paint(); say(v === 'metronome' && delayOf(clickRoute()) === null ? 'First time on this device? Open Settings and tap Sync sound, so the clicks and the screen match.' : ''); } };
$('bpm').onchange = e => setBpm(parseInt(e.target.value, 10));
$('bpm').onfocus = e => setTimeout(() => e.target.select(), 0);
$('bpm').onkeydown = e => { if (e.key === 'Enter') e.target.blur(); };
$('slower').onclick = () => setBpm(Math.round(tempo().base * score.speed) - 4);
$('faster').onclick = () => setBpm(Math.round(tempo().base * score.speed) + 4);
$('countBars').onchange = e => pref('countBars', +e.target.value);
$('listen').onclick = listen;
$('help').onclick = () => { if (busy() || loopTimer) stop(); $('about').showModal(); $('about').scrollTop = 0; };
$('about').onclick = e => { if (e.target === $('about')) $('about').close(); };
$('otherHand').onchange = e => pref('otherHand', +e.target.value);
$('listenClick').onchange = e => pref('listenClick', e.target.value);
$('sound').onchange = e => pref('sound', e.target.value);
$('strict').onchange = e => pref('strict', +e.target.value);
$('hold').onchange = e => pref('hold', e.target.checked);
$('marker').onchange = e => { pref('marker', e.target.checked); if (!prefs.marker) $('cursor')?.remove(); };
$('calibrate').onclick = openSync;
$('skip').onclick = () => run?.skip();
$('more').onclick = () => { const s = $('settings'); s.hidden = !s.hidden; $('more').setAttribute('aria-expanded', !s.hidden); };
$('chord').onchange = e => pref('chord', e.target.value);
$('loop').onchange = e => pref('loop', e.target.checked);
$('screenKeys').onchange = e => pref('screenKeys', e.target.checked);
for (const id of ['perLine', 'lineGap', 'handGap']) $(id).onchange = e => { pref(id, +e.target.value); draw(); };
$('smaller').onclick = () => { pref('size', Math.max(25, prefs.size - 5)); draw(); };
$('bigger').onclick = () => { pref('size', Math.min(90, prefs.size + 5)); draw(); };
$('open').onclick = openLibrary;
$('choose').onclick = () => $('file').click();
$('progress').onclick = openProgress;
$('editHands').onclick = () => setEditing(!editing);
$('doneHands').onclick = () => setEditing(false);
$('copyHands').onclick = saveCopy;
$('markWhat').onchange = () => { runStart = null; paint(); say(''); };
$('markHand').onclick = e => { const v = e.target.dataset.v; if (v) $('markHand').querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', b.dataset.v === v)); };
$('undoHand').onclick = () => { const last = undo.pop(); if (!last) return; last.forEach(([n, h]) => score.setHand(n, h)); keepMarks(); say('Undone.'); };
$('file').onchange = async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  try {
    const text = await MusicXML.read(f);
    $('library').close(); load(text, f.name); say(''); addToLibrary(text, f.name);
  } catch (err) { $('library').close(); say(`Could not open ${f.name}. ${err.message}`); }
};

// Tap the first bar, then the last bar. Tapping the same bar twice picks just that bar.
sheet.onclick = e => {
  if (!score || busy()) return;
  const o = sheet.getBoundingClientRect(), x = e.clientX - o.left, y = e.clientY - o.top;
  if (editing) { const n = nearestNote(x, y); return n ? tapHand(n) : undefined; }
  const i = bars.findIndex(b => x >= b.x && x <= b.x + b.w && y >= b.y - 25 && y <= b.y + b.h + 25);
  if (i < 0) return;
  if (tapStart === null) { tapStart = i; select(i, i); say(`Starts at bar ${score.measures[i].label}. Scroll if you need to, then tap the last bar.`); }
  else { const a = tapStart; tapStart = null; select(a, i); }
};

let width = 0, timer;
new ResizeObserver(() => {
  if (!score || view.clientWidth === width) return;
  width = view.clientWidth; clearTimeout(timer); timer = setTimeout(draw, 200);
}).observe(view);

// ---------- piano and on-screen keyboard ----------
const play = {
  on(n, at = performance.now()) { $('key' + n)?.classList.add('down'); run?.noteOn(n); noteIn(n, at); },
  off(n, at = performance.now()) { $('key' + n)?.classList.remove('down'); run?.noteOff(n); noteOut(n, at); }
};
const piano = new MidiInput();
piano.onNoteOn = ({note, at}) => play.on(note, at);
piano.onNoteOff = ({note, at}) => play.off(note, at);
piano.onDevices = ({inputs}) => {
  $('midi').classList.toggle('on', inputs.length > 0);
  $('midi').lastElementChild.textContent = inputs[0] || 'No piano found';
};
async function connect(quiet) {
  try { await piano.connect(); } catch (e) { if (!quiet) say(e.message); }
}
$('midi').onclick = () => connect(false);

{
  const white = n => ![1, 3, 6, 8, 10].includes(n % 12), w = 100 / 52;
  let x = 0;
  for (let n = 21; n <= 108; n++) {
    const k = document.createElement('button');
    k.id = 'key' + n; k.tabIndex = -1;
    k.setAttribute('aria-label', ['C','C sharp','D','D sharp','E','F','F sharp','G','G sharp','A','A sharp','B'][n % 12] + ' ' + (Math.floor(n / 12) - 1));
    k.style.left = (white(n) ? x : x - w * .3) + '%'; k.style.width = (white(n) ? w : w * .6) + '%';
    if (white(n)) x += w; else k.className = 'black';
    k.onpointerdown = e => { e.preventDefault(); k.setPointerCapture(e.pointerId); play.on(n); };
    k.onpointerup = k.onpointercancel = () => play.off(n);
    $('keys').append(k);
  }
}

// ---------- start-up ----------
(async () => {
  controls(); say('Loading…'); connect(true);
  try {
    toolkit = await engine();
    const saved = await db('readonly', s => s.get('last')).catch(() => null);
    const sample = async () => load(await (await fetch('sample.musicxml')).text(), 'Sample');
    try { if (saved) { load(saved.text, saved.name); addToLibrary(saved.text, saved.name); } else await sample(); } catch { await sample(); }
    say(saved ? '' : 'This is a short test piece. Tap Open score to use your own, or tap the first and last bar you want to practise.');
  } catch (e) { say(e.message); }
})();
}
