// Reads MusicXML (.musicxml, .xml or compressed .mxl) and turns it into
// plain data the practice logic can use. Every note gets an id that the
// score drawing keeps, so a note in the data can be found on screen.
const MusicXML = {
  async read(blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) return this.decode(bytes);
    const files = this.zipIndex(bytes);
    let name;
    if (files['META-INF/container.xml']) {
      const c = new DOMParser().parseFromString(this.decode(await this.unzip(bytes, files['META-INF/container.xml'])), 'application/xml');
      name = c.getElementsByTagName('rootfile')[0]?.getAttribute('full-path');
    }
    if (!files[name]) name = Object.keys(files).find(n => /\.(musicxml|xml)$/i.test(n) && !n.startsWith('META-INF'));
    if (!name) throw new Error('This compressed file has no score inside.');
    return this.decode(await this.unzip(bytes, files[name]));
  },

  decode(b) {
    const enc = b[0] === 0xff && b[1] === 0xfe ? 'utf-16le' : b[0] === 0xfe && b[1] === 0xff ? 'utf-16be' : 'utf-8';
    return new TextDecoder(enc).decode(b);
  },

  zipIndex(b) {
    const v = new DataView(b.buffer, b.byteOffset, b.length), files = {};
    let end = b.length - 22;
    while (end >= 0 && v.getUint32(end, true) !== 0x06054b50) end--;
    if (end < 0) throw new Error('This compressed file is damaged.');
    let p = v.getUint32(end + 16, true);
    for (let i = v.getUint16(end + 10, true); i > 0; i--) {
      const len = v.getUint16(p + 28, true);
      files[this.decode(b.subarray(p + 46, p + 46 + len))] =
        {method: v.getUint16(p + 10, true), size: v.getUint32(p + 20, true), at: v.getUint32(p + 42, true)};
      p += 46 + len + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
    }
    return files;
  },

  async unzip(b, f) {
    const v = new DataView(b.buffer, b.byteOffset, b.length);
    const from = f.at + 30 + v.getUint16(f.at + 26, true) + v.getUint16(f.at + 28, true);
    const data = b.subarray(from, from + f.size);
    if (f.method === 0) return data;
    const s = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(s).arrayBuffer());
  },

  parse(text) {
    const doc = new DOMParser().parseFromString(text, 'application/xml'), root = doc.documentElement;
    if (doc.getElementsByTagName('parsererror').length) throw new Error('This file is not valid MusicXML.');
    if (root.nodeName === 'score-timewise') throw new Error('This is a rare kind of MusicXML ("timewise"). Please export it again as a normal MusicXML file.');
    if (root.nodeName !== 'score-partwise') throw new Error('This is not a MusicXML score.');

    const kids = (e, n) => [...e.children].filter(c => c.nodeName === n);
    const kid = (e, n) => kids(e, n)[0];
    const num = (e, n, d = 0) => { const x = kid(e, n); return x ? parseFloat(x.textContent) : d; };
    const text1 = n => root.getElementsByTagName(n)[0]?.textContent.trim();
    const SEMI = {C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11}, STEPS = 'CDEFGAB';

    const parts = kids(root, 'part').map(el => ({
      el, staves: Math.max(1, ...[...el.getElementsByTagName('staves')].map(s => +s.textContent))
    }));
    // Which staves are the pianist's hands?
    const grand = parts.find(p => p.staves > 1);
    parts.forEach((p, i) => {
      p.hand = s => grand ? (p === grand ? (s === 1 ? 'R' : 'L') : null)
        : parts.length === 2 ? 'RL'[i] : i === 0 ? 'R' : null;
    });
    const hands = [];
    parts.forEach(p => { for (let s = 1; s <= p.staves; s++) hands.push(p.hand(s)); });

    const measures = [], notes = [], tempos = [];
    const UNITS = {whole: 4, half: 2, quarter: 1, eighth: .5, '16th': .25};
    // Quarter notes per minute from a tempo marking, if it has one.
    const tempo = el => {
      const s = el.nodeName === 'sound' ? el : kid(el, 'sound'), t = parseFloat(s?.getAttribute('tempo'));
      if (t > 0) return t;
      const m = el.getElementsByTagName('metronome')[0], n = m && parseFloat((kid(m, 'per-minute')?.textContent || '').replace(/^\D+/, ''));
      const unit = m && UNITS[kid(m, 'beat-unit')?.textContent.trim()];
      return n > 0 && unit ? n * unit * (2 - .5 ** kids(m, 'beat-unit-dot').length) : 0;
    };
    let uid = 0, staffBase = 0;
    for (const part of parts) {
      let div = 1, fifths = 0, transpose = 0, beats = '4', beatType = 4;
      kids(part.el, 'measure').forEach((mEl, m) => {
        const M = measures[m] ??= {label: mEl.getAttribute('number') || String(m + 1), length: 0};
        let pos = 0, last = 0, graces = [];
        const endGraces = () => {
          const count = new Set(graces.map(g => g.grace)).size;
          graces.forEach(g => { g.grace -= count; });
          graces = [];
        };
        for (const el of mEl.children) {
          const dur = num(el, 'duration') / div;
          if (el.nodeName === 'attributes') {
            div = num(el, 'divisions', div);
            const k = kid(el, 'key'), t = kid(el, 'time'), tr = kid(el, 'transpose');
            if (k) fifths = num(k, 'fifths', fifths);
            if (t && kid(t, 'beats')) { beats = kid(t, 'beats').textContent; beatType = num(t, 'beat-type', 4); }
            if (tr) transpose = num(tr, 'chromatic') + 12 * num(tr, 'octave-change');
          } else if (el.nodeName === 'backup') { endGraces(); pos -= dur; }
          else if (el.nodeName === 'forward') { endGraces(); pos += dur; }
          else if (el.nodeName === 'direction' || el.nodeName === 'sound') { const bpm = tempo(el); if (bpm) tempos.push({measure: m, at: pos, bpm}); }
          else if (el.nodeName === 'note') {
            const id = 'pst-' + uid++, chord = kid(el, 'chord'), grace = kid(el, 'grace');
            el.setAttribute('id', id);
            if (!grace && !chord) { endGraces(); last = pos; pos += dur; }
            const p = kid(el, 'pitch');
            const graceNo = grace ? (chord && graces.length ? graces[graces.length - 1].grace : new Set(graces.map(g => g.grace)).size) : 0;
            if (p && !kid(el, 'cue') && el.getAttribute('print-object') !== 'no') {
              const step = kid(p, 'step').textContent.trim(), oct = num(p, 'octave');
              const staff = num(el, 'staff', 1), ties = kids(el, 'tie').map(t => t.getAttribute('type'));
              // A hand marked in this app, kept in MusicXML's place for extra playing information.
              const own = [...el.getElementsByTagName('other-play')].find(x => x.getAttribute('type') === 'hand')?.textContent.trim();
              const home = part.hand(staff), hand = {left: 'L', right: 'R'}[own] ?? home;
              const n = {
                el, home, hand, line: [staffBase, staff, kid(el, 'voice')?.textContent.trim()].join(),
                ids: [id], measure: m, at: grace ? pos : last, dur: grace ? 0 : dur,
                midi: 12 * (oct + 1) + SEMI[step] + Math.round(num(p, 'alter')) + transpose,
                dia: 7 * oct + STEPS.indexOf(step), staff: staffBase + staff - 1,
                grace: graceNo, tieIn: ties.includes('stop'), tieOut: ties.includes('start'), fifths,
                roll: !!el.getElementsByTagName('arpeggiate').length,
                staccato: !!(el.getElementsByTagName('staccato').length || el.getElementsByTagName('staccatissimo').length)
              };
              notes.push(n);
              if (grace) graces.push(n);
            }
          }
          M.length = Math.max(M.length, pos);
        }
        endGraces();
        M.beats ??= beats; M.beatType ??= beatType;
      });
      staffBase += part.staves;
    }

    let t = 0;
    for (const M of measures) { M.start = t; t += M.length; }
    tempos.forEach(x => { x.q = measures[x.measure].start + x.at; });
    tempos.sort((a, b) => a.q - b.q);
    notes.forEach(n => { n.time = measures[n.measure].start + n.at; });

    // Join tied notes: the later ones are held, not played again.
    const near = (a, b) => Math.abs(a - b) < 1e-3;
    let open = [];
    for (const n of [...notes].sort((a, b) => a.time - b.time)) {
      open = open.filter(o => o.end > n.time - 1e-3);
      let head = n;
      if (n.tieIn && !n.grace) {
        const i = open.findIndex(o => o.midi === n.midi && o.staff === n.staff && near(o.end, n.time));
        if (i >= 0) { head = open[i].head; n.held = true; n.head = head; head.ids.push(...n.ids); head.dur += n.dur; open.splice(i, 1); }
      }
      if (n.tieOut && !n.grace) open.push({head, midi: n.midi, staff: n.staff, end: n.time + n.dur});
    }

    return {
      title: text1('work-title') || text1('movement-title') || text1('credit-words') || '',
      measures, notes, tempos, hands, size: uid,
      get twoHands() { return notes.some(n => n.hand === 'R') && notes.some(n => n.hand === 'L'); },
      // Gives a note to a hand, also in the file itself. The note stays where it is on the page.
      setHand(n, hand) {
        n.hand = hand;
        const old = [...n.el.getElementsByTagName('other-play')].find(x => x.getAttribute('type') === 'hand');
        if (old) { const play = old.parentNode; old.remove(); if (!play.children.length) play.remove(); }
        if (hand === n.home || !hand) return;
        const play = kid(n.el, 'play') || n.el.insertBefore(doc.createElement('play'), kid(n.el, 'listen') || null);
        const mark = doc.createElement('other-play');
        mark.setAttribute('type', 'hand'); mark.textContent = hand === 'L' ? 'left' : 'right';
        play.append(mark);
      },
      // The whole file, including the marked hands, to save as a copy.
      file() {
        const copy = doc.cloneNode(true);
        for (const n of copy.querySelectorAll('note[id^="pst-"]')) n.removeAttribute('id');
        const text = new XMLSerializer().serializeToString(copy);
        return text.startsWith('<?xml') ? text : '<?xml version="1.0" encoding="UTF-8"?>\n' + text;
      },
      // The score as text, with a new line after every `perLine` bars (0 = automatic).
      xml(perLine) {
        const copy = doc.cloneNode(true);
        for (const p of copy.querySelectorAll('print')) { p.removeAttribute('new-system'); p.removeAttribute('new-page'); }
        // A short pickup bar doesn't count towards the first line.
        const pickup = measures.length > 1 && measures[0].length < measures[1].length - 1e-3 ? 1 : 0;
        if (perLine) for (const part of kids(copy.documentElement, 'part')) kids(part, 'measure').forEach((m, i) => {
          if (i <= pickup || (i - pickup) % perLine) return;
          let p = kid(m, 'print');
          if (!p) m.prepend(p = copy.createElement('print'));
          p.setAttribute('new-system', 'yes');
        });
        return new XMLSerializer().serializeToString(copy);
      }
    };
  },

  // The notes to play, in order, for bars from..to and hands 'R', 'L' or 'RL'.
  steps(score, from, to, hands) {
    const map = new Map();
    for (const n of score.notes) {
      if (n.measure < from || n.measure > to || !n.hand || !hands.includes(n.hand)) continue;
      // A held note only needs playing when the section starts on it.
      if (n.held && !(n.measure === from && n.at < 1e-3)) continue;
      const time = Math.round(n.time * 1000), key = time + '|' + n.grace;
      if (!map.has(key)) map.set(key, {time, grace: n.grace, measure: n.measure, need: new Map(), notes: []});
      const s = map.get(key);
      s.measure = Math.max(s.measure, n.measure);
      s.need.set(n.midi, [...(s.need.get(n.midi) || []), ...n.ids]);
      s.notes.push(n);
    }
    return [...map.values()].sort((a, b) => a.time - b.time || a.grace - b.grace);
  }
};
if (typeof module !== 'undefined') module.exports = MusicXML;
