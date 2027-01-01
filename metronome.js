// Plays clicks and notes on the device and relates the sound clock to the clock MIDI notes use.
class Metronome {
  #ctx; #out; #timer; #pulse; #diffs = [];

  // Must be called from a tap, or the browser keeps the sound off.
  async prepare() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) throw new Error('This browser cannot play the metronome.');
    try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch {} // sound even in silent mode
    this.#ctx ??= new Ctx({latencyHint: 'interactive'});
    if (this.#ctx.state !== 'running')
      await Promise.race([this.#ctx.resume(), new Promise(r => setTimeout(r, 1500))]);
    if (this.#ctx.state !== 'running') throw new Error('The metronome sound could not start. Tap Start again.');
  }

  // notes: [{midi, t, off, loud}] to sound on this device. from: where to begin.
  // clickOut(kind): makes the clicks elsewhere, such as on the piano, instead of on this device.
  start(clicks, notes = [], from = clicks[0].t, clickOut = null) {
    this.stop();
    const ctx = this.#ctx;
    this.#out = ctx.createGain(); this.#out.connect(ctx.destination);
    this.zero = ctx.currentTime + .3 - from;
    this.#diffs = [];
    let i = 0, k = 0;
    const tick = () => {
      this.#diffs.push(performance.now() / 1000 - ctx.currentTime);
      if (this.#diffs.length > 60) this.#diffs.shift();
      for (; !clickOut && i < clicks.length && clicks[i].t + this.zero < ctx.currentTime + .25; i++)
        if (clicks[i].t + this.zero > ctx.currentTime - .03) this.#click(clicks[i].t + this.zero, clicks[i].kind);
      for (; k < notes.length && notes[k].t + this.zero < ctx.currentTime + .25; k++) this.#note(notes[k]);
    };
    tick(); this.#timer = setInterval(tick, 25);
    if (clickOut) this.#pulse = setInterval(() => {
      for (const t = this.at(); i < clicks.length && clicks[i].t <= t; i++) if (clicks[i].t > t - .05) clickOut(clicks[i].kind);
    }, 4);
  }

  stop() { clearInterval(this.#timer); clearInterval(this.#pulse); this.#out?.disconnect(); this.#out = null; }

  get running() { return this.#ctx?.state === 'running'; }

  // Converts a performance.now() time to seconds from the section start.
  at(ms = performance.now()) { return ms / 1000 - Math.min(...this.#diffs) - this.zero; }

  // A simple struck-string sound: a few overtones that fade, faster for high notes.
  #note({midi, t, off, loud: level = 1}) {
    const ctx = this.#ctx, at = Math.max(t + this.zero, ctx.currentTime), end = Math.max(off + this.zero, at + .05);
    const f = 440 * 2 ** ((midi - 69) / 12), fade = Math.min(3, Math.max(.35, 2.2 * 2 ** ((60 - midi) / 18)));
    const g = ctx.createGain(); g.connect(this.#out);
    g.gain.setValueAtTime(0, at); g.gain.linearRampToValueAtTime(level, at + .004);
    g.gain.setValueAtTime(level, end); g.gain.setTargetAtTime(0, end, .06);
    [[1, .2], [2, .09], [3, .045], [4, .02]].forEach(([h, loud]) => {
      if (f * h > 9000) return;
      const o = ctx.createOscillator(), v = ctx.createGain();
      o.frequency.value = f * h;
      v.gain.setValueAtTime(loud, at); v.gain.setTargetAtTime(0, at, fade / h ** .7);
      o.connect(v).connect(g); o.start(at); o.stop(end + .4);
    });
  }

  #click(when, kind) {
    const [freq, loud] = {strong: [1760, .9], beat: [1175, .6], sub: [880, .18]}[kind];
    const o = this.#ctx.createOscillator(), g = this.#ctx.createGain(), t = Math.max(when, this.#ctx.currentTime);
    o.frequency.value = freq; o.type = 'triangle';
    g.gain.setValueAtTime(loud, t); g.gain.exponentialRampToValueAtTime(.001, t + .05);
    o.connect(g).connect(this.#out); o.start(t); o.stop(t + .06);
  }
}
