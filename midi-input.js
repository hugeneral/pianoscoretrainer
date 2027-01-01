// The only file that knows how MIDI reaches the app.
// To move to a native shell later, write another class with the same
// methods and callbacks, backed by the native plugin, and swap it in.
class MidiInput {
  onNoteOn = () => {};   // {note, velocity, delay, at}  delay in ms or null if unknown, at: performance.now() time
  onNoteOff = () => {};  // {note, at}
  onPedal = () => {};    // {value} 0-127, right (sustain) pedal
  onDevices = () => {};  // {inputs: [names], outputs: [names]}
  #access = null;

  async connect() {
    if (!navigator.requestMIDIAccess)
      throw new Error('This browser has no MIDI support. On iPad, open this page in MIDIWeb Browser.');
    if (!this.#access) {
      try { this.#access = await navigator.requestMIDIAccess(); }
      catch (e) { throw new Error('MIDI access was refused: ' + (e?.message || e)); }
      this.#access.onstatechange = () => this.#attach();
    }
    this.#attach();
  }

  playNote(note, velocity, ms) {
    const outs = this.#ports('outputs');
    for (const out of outs) {
      out.send([0x90, note, velocity]);
      setTimeout(() => out.send([0x80, note, 0]), ms);
    }
    return outs.length > 0;
  }

  get hasOutput() { return this.#ports('outputs').length > 0; }

  // Plays (velocity above 0) or releases (velocity 0) a key on the piano.
  sendKey(note, velocity) {
    for (const out of this.#ports('outputs')) out.send([velocity ? 0x90 : 0x80, note, velocity]);
  }

  // Metronome clicks made by the piano, from the standard MIDI sounds. ch is the channel (9 = drums).
  static CLICKS = {
    wood: {ch: 9, strong: 76, beat: 77},          // wood blocks on the drum channel
    metronome: {ch: 9, strong: 34, beat: 33},     // metronome bell and click
    claves: {ch: 9, strong: 75, beat: 75},
    stick: {ch: 9, strong: 37, beat: 37},         // side stick
    block: {ch: 15, program: 115, strong: 84, beat: 77}, // wood block as an instrument, for pianos without drums
    note: {ch: 0, strong: 108, beat: 103}         // a very high piano key
  };

  // Call once before clicking, so the channel holds the right sound. The keyboard's own sound is not changed.
  prepareClick(style) {
    const c = MidiInput.CLICKS[style];
    if (!c || style === 'note') return;
    const drums = c.ch === 9;
    for (const out of this.#ports('outputs')) {
      out.send([0xb0 | c.ch, 0, drums ? 120 : 121]); out.send([0xb0 | c.ch, 32, 0]);
      out.send([0xc0 | c.ch, c.program ?? 0]); out.send([0xb0 | c.ch, 7, 110]);
    }
  }

  click(kind, style) {
    const c = MidiInput.CLICKS[style] || MidiInput.CLICKS.note;
    const note = kind === 'strong' ? c.strong : c.beat, loud = {strong: 120, beat: 85, sub: 45}[kind];
    for (const out of this.#ports('outputs')) {
      out.send([0x90 | c.ch, note, loud]);
      setTimeout(() => out.send([0x80 | c.ch, note, 0]), 60);
    }
  }

  #ports(kind) {
    const list = [];
    this.#access?.[kind].forEach(p => { if (p.state !== 'disconnected') list.push(p); });
    // MIDIWeb Browser adds its own virtual ports. Using them beside the real
    // piano could double notes or echo them back, so they are a last resort.
    const real = list.filter(p => !/^MIDIWeb\b/i.test(p.name || ''));
    return real.length ? real : list;
  }

  #last = '';
  #attach() {
    const inputs = this.#ports('inputs'), outputs = this.#ports('outputs');
    this.#access.inputs.forEach(p => { p.onmidimessage = inputs.includes(p) ? e => this.#message(e) : null; });
    // Opening a port fires statechange again, so report only real changes.
    const key = JSON.stringify([inputs, outputs].map(l => l.map(p => p.id)));
    if (key === this.#last && inputs.length) return;
    this.#last = key;
    this.onDevices({inputs: inputs.map(p => p.name || 'unnamed'), outputs: outputs.map(p => p.name || 'unnamed')});
  }

  #message(e) {
    const [status, a, b] = e.data, type = status & 0xf0;
    if (status >= 0xf0) return; // clock, active sensing, sysex
    const d = performance.now() - e.timeStamp;
    const delay = e.timeStamp > 0 && d >= 0 && d < 5000 ? d : null;
    const at = delay === null ? performance.now() : e.timeStamp;
    if (type === 0x90 && b > 0) this.onNoteOn({note: a, velocity: b, delay, at});
    else if (type === 0x80 || type === 0x90) this.onNoteOff({note: a, at});
    else if (type === 0xb0 && a === 64) this.onPedal({value: b});
  }
}
