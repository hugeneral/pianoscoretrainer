// Metronome mode without screen or sound: when each beat and note falls,
// and how a performance is graded. All times are seconds from the section start.
const Timing = {
  // The beat of a bar: 6/8, 9/8 and 12/8 are felt in dotted beats.
  beat(M) {
    const n = String(M.beats).split('+').reduce((a, b) => a + (parseInt(b, 10) || 0), 0) || 4;
    const one = 4 / (M.beatType || 4), compound = M.beatType >= 8 && n > 3 && n % 3 === 0;
    return {unit: compound ? one * 3 : one, count: compound ? n / 3 : n, full: n * one, compound};
  },

  // A pickup bar, or the second half of a split bar, starts partway through the count.
  phase(score, i) {
    const M = score.measures[i], {full} = this.beat(M), short = m => m && m.length < full - 1e-3;
    if (!short(M)) return 0;
    if (i === 0) return full - M.length;
    const P = score.measures[i - 1];
    return i > 1 && short(P) && Math.abs(P.length + M.length - full) < 1e-3 ? P.length : 0;
  },

  // Quarter notes per minute written in the score at a position (in quarters).
  tempoAt(score, q) {
    let t = score.tempos[0]?.bpm ?? 80;
    for (const x of score.tempos) if (x.q <= q + 1e-3) t = x.bpm;
    return t;
  },

  plan(score, from, to, {speed = 1, countBars = 1} = {}) {
    const A = score.measures[from], B = score.measures[to], q0 = A.start, q1 = B.start + B.length;
    const marks = [{q: q0, bpm: this.tempoAt(score, q0)}, ...score.tempos.filter(t => t.q > q0 + 1e-3 && t.q < q1)];
    let t = 0;
    marks.forEach((m, i) => { m.per = 60 / (m.bpm * speed); if (i) t += (m.q - marks[i - 1].q) * marks[i - 1].per; m.t = t; });
    const at = q => { let m = marks[0]; for (const x of marks) if (x.q <= q) m = x; return m.t + (q - m.q) * m.per; };

    const clicks = [];
    const add = (q, j, b) => {
      clicks.push({t: at(q), kind: j % b.count ? 'beat' : 'strong', label: j % b.count + 1});
      if (b.compound) for (const k of [1, 2]) clicks.push({t: at(q + k * b.unit / 3), kind: 'sub'});
    };
    const first = this.beat(A), lead = countBars * first.full + this.phase(score, from);
    for (let j = 0; j * first.unit < lead - 1e-3; j++) add(q0 - lead + j * first.unit, j, first);
    for (let i = from; i <= to; i++) {
      const M = score.measures[i], b = this.beat(M), ph = this.phase(score, i);
      for (let j = Math.ceil(ph / b.unit - 1e-3); j * b.unit - ph < M.length - 1e-3; j++) add(M.start + j * b.unit - ph, j, b);
    }
    return {at, clicks: clicks.sort((a, b) => a.t - b.t), start: clicks[0].t, end: at(q1), beat: first.unit * marks[0].per};
  },

  // One entry for every key the player should press.
  expected(steps, plan) {
    const GRACE = .09, list = [];
    steps.forEach((s, step) => {
      const q = s.time / 1000, graces = steps.filter(x => x.time === s.time && x.grace).length;
      for (const [midi, ids] of s.need) {
        const own = s.notes.filter(n => n.midi === midi), n = own[0];
        const hand = s.notes.filter(x => x.staff === n.staff).map(x => x.midi);
        // Chords marked as rolled, or too wide for one hand, may be spread out.
        const roll = s.notes.some(x => x.roll && x.staff === n.staff) || Math.max(...hand) - Math.min(...hand) > 14;
        const t = plan.at(q), dur = Math.max(...own.map(x => x.dur));
        list.push({
          midi, ids, step, measure: s.measure, t: t + s.grace * GRACE, grace: !!s.grace,
          dur: Math.min(plan.at(q + dur), plan.end) - t, short: own.some(x => x.staccato),
          before: roll ? .2 : 0, after: (roll ? .3 : 0) + (s.grace ? 0 : graces * GRACE)
        });
      }
    });
    return list;
  },

  // The notes to sound when listening: [{midi, t, off}]
  sounding(expected) {
    const list = expected.map(e => ({midi: e.midi, t: e.t, off: e.t + Math.max(.09, e.dur * (e.short ? .5 : .95))})).sort((a, b) => a.t - b.t);
    const last = new Map();
    for (const n of list) {
      const p = last.get(n.midi);
      if (p && p.off > n.t - .03) p.off = Math.max(p.t + .03, n.t - .03); // let go before the same key is played again
      last.set(n.midi, n);
    }
    return list;
  },

  // played: [{midi, t, off}]. Returns what happened to every expected and played note.
  grade(expected, played, plan, {tolerance = .1, hold = false, until = Infinity} = {}) {
    const reach = Math.max(tolerance + .05, Math.min(.35, Math.max(.2, plan.beat / 2)));
    const due = expected.filter(e => e.t <= until), notes = due.map(e => ({...e, state: 'missed'}));
    const heard = played.filter(p => p.t > -reach - .2), extra = [];
    for (const midi of new Set([...notes, ...heard].map(x => x.midi))) {
      const E = notes.filter(n => n.midi === midi).sort((a, b) => a.t - b.t);
      const P = heard.filter(p => p.midi === midi).sort((a, b) => a.t - b.t);
      // Best pairing in order: leaving a note unpaired costs more than any allowed delay.
      const SKIP = 1, cost = Array.from({length: E.length + 1}, () => new Float64Array(P.length + 1));
      const pair = (e, p) => { const d = p.t - e.t; return d < -reach - e.before || d > reach + e.after ? Infinity : Math.abs(d); };
      for (let i = E.length; i >= 0; i--) for (let j = P.length; j >= 0; j--) {
        if (i === E.length || j === P.length) { cost[i][j] = (E.length - i + P.length - j) * SKIP; continue; }
        cost[i][j] = Math.min(SKIP + cost[i + 1][j], SKIP + cost[i][j + 1], pair(E[i], P[j]) + cost[i + 1][j + 1]);
      }
      let i = 0, j = 0;
      while (i < E.length || j < P.length) {
        if (i < E.length && j < P.length && cost[i][j] === pair(E[i], P[j]) + cost[i + 1][j + 1]) {
          const e = E[i++], p = P[j++], d = p.t - e.t;
          e.delta = d;
          e.state = e.grace ? 'ok' : d < -tolerance - e.before ? 'early' : d > tolerance + e.after ? 'late' : 'ok';
          e.tooShort = hold && !e.grace && !e.short && e.dur > .25 && (p.off ?? Infinity) - p.t < e.dur * .6;
        } else if (j < P.length && (i === E.length || cost[i][j] === SKIP + cost[i][j + 1])) extra.push(P[j++]);
        else i++;
      }
    }
    const n = s => notes.filter(x => x.state === s).length, count = {
      total: notes.length, ok: n('ok'), early: n('early'), late: n('late'), missed: n('missed'),
      extra: extra.length, short: notes.filter(x => x.tooShort).length
    };
    const points = count.ok + (count.early + count.late) / 2 - count.extra / 2 - count.short / 4;
    const ds = notes.filter(x => x.delta !== undefined && !x.grace && !x.before).map(x => x.delta).sort((a, b) => a - b);
    return {notes, extra, count, percent: count.total ? Math.round(Math.max(0, points) / count.total * 100) : 0,
      drift: ds.length > 3 ? ds[ds.length >> 1] : 0};
  }
};
if (typeof module !== 'undefined') module.exports = Timing;
