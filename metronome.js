// Plays clicks on the device and relates the sound clock to the clock MIDI notes use.
class Metronome {
  #ctx; #out; #timer; #diffs = [];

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

  start(clicks) {
    this.stop();
    const ctx = this.#ctx;
    this.#out = ctx.createGain(); this.#out.connect(ctx.destination);
    this.zero = ctx.currentTime + .3 - clicks[0].t;
    this.#diffs = [];
    let i = 0;
    const tick = () => {
      this.#diffs.push(performance.now() / 1000 - ctx.currentTime);
      if (this.#diffs.length > 60) this.#diffs.shift();
      for (; i < clicks.length && clicks[i].t + this.zero < ctx.currentTime + .25; i++)
        if (clicks[i].t + this.zero > ctx.currentTime - .03) this.#click(clicks[i].t + this.zero, clicks[i].kind);
    };
    tick(); this.#timer = setInterval(tick, 25);
  }

  stop() { clearInterval(this.#timer); this.#out?.disconnect(); this.#out = null; }

  get running() { return this.#ctx?.state === 'running'; }

  // Converts a performance.now() time to seconds from the section start.
  at(ms = performance.now()) { return ms / 1000 - Math.min(...this.#diffs) - this.zero; }

  #click(when, kind) {
    const [freq, loud] = {strong: [1760, .9], beat: [1175, .6], sub: [880, .18]}[kind];
    const o = this.#ctx.createOscillator(), g = this.#ctx.createGain(), t = Math.max(when, this.#ctx.currentTime);
    o.frequency.value = freq; o.type = 'triangle';
    g.gain.setValueAtTime(loud, t); g.gain.exponentialRampToValueAtTime(.001, t + .05);
    o.connect(g).connect(this.#out); o.start(t); o.stop(t + .06);
  }
}
