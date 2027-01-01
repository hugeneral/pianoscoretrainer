// Practice mode: waits at each step until the right notes are played.
// Knows nothing about the screen or MIDI; it only receives note numbers.
class Practice {
  onChange = () => {};
  onDone = () => {};

  constructor(steps, {replayChord = false} = {}) {
    this.steps = steps;
    this.replayChord = replayChord;
    this.held = new Set();
    this.reset();
  }

  reset() {
    this.index = 0;
    this.states = this.steps.map(() => ({got: new Set(), mistakes: []}));
    this.#enter();
  }

  get step() { return this.steps[this.index]; }
  get state() { return this.states[this.index]; }
  get done() { return this.index >= this.steps.length; }

  #enter() { this.wrong = new Set(); this.pressed = new Set(); this.letGo = false; }

  noteOn(p) {
    this.held.add(p);
    if (this.done) return;
    this.pressed.add(p);
    if (!this.letGo) {
      const {need} = this.step, {got, mistakes} = this.state;
      if (need.has(p)) got.add(p);
      else if (!this.#early(p)) {
        this.wrong.add(p);
        mistakes.push(p);
        if (this.replayChord && need.size > 1) { got.clear(); this.letGo = true; }
      }
    }
    this.#advance();
  }

  noteOff(p) {
    this.held.delete(p);
    this.wrong.delete(p);
    this.pressed.delete(p);
    if (this.letGo && !this.pressed.size) this.letGo = false;
    this.#advance();
  }

  skip() {
    if (this.done) return;
    this.state.skipped = true;
    this.#next();
    this.#advance(false);
  }

  // While one hand plays grace notes, the other may already play its main note.
  #early(p) {
    const now = this.step, staves = new Set(now.notes.map(n => n.staff));
    for (let i = this.index + 1; now.grace && this.steps[i]?.time === now.time; i++) {
      if (this.steps[i].notes.some(n => n.midi === p && !staves.has(n.staff))) {
        this.states[i].got.add(p);
        return true;
      }
    }
    return false;
  }

  #next() { this.index++; this.#enter(); }

  #advance(was = this.done) {
    while (!this.done && !this.letGo && !this.wrong.size && this.state.got.size === this.step.need.size) this.#next();
    this.onChange();
    if (this.done && !was) this.onDone();
  }
}
if (typeof module !== 'undefined') module.exports = Practice;
