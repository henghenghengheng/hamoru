// Hamoru loop machine: four loop banks (A–D) locked to one tempo.
//
// Modelled on KORG's loopers (Kaossilator Pro loop banks, MPS-10 looper):
//  - Every bank shares one loop length (BPM × bars), so loops always line up.
//  - Tap an empty bank: it records exactly one loop, starting on the next bar
//    (or after a one-bar count-in if nothing is playing), then plays.
//  - Overdub layers onto a bank and keeps going until you tap again.
//  - Tap a playing bank to mute / unmute it. Undo restores the bank as it was
//    before the last recording or overdub. Clear empties it.
//
// Latency compensation: what the singer hears at output frame t was sung
// L frames later (L = round-trip latency). So input arriving at frame t is
// written at loop position (t − L): recordings land on the beat they were sung to.
//
// One `t` counter drives input and output in the same process() call, so timing is
// sample-exact. Runs in an AudioWorklet, or under a ScriptProcessor, or in Node for tests.

const EMPTY = "empty", ARMED = "armed", REC = "rec", PLAY = "play", MUTE = "mute", DUB = "dub";
const BANKS = 4;

class LoopCore {
  constructor(sampleRate, emit = () => {}) {
    this.sr = sampleRate;
    this.emit = emit;
    this.running = false;
    this.t = 0;                 // frames since loop start (negative during count-in)
    this.latency = 0;           // round-trip compensation, frames
    this.monitor = 0.8;         // your live voice in the headphones
    this.loopGain = 1;
    this.clickGain = 0.5;
    this.clickOn = true;
    this.clickPhase = 0; this.clickLeft = 0; this.clickFreq = 0;
    this.reportEvery = Math.round(sampleRate / 30);
    this.sinceReport = 0;
    this.banks = [];
    for (let i = 0; i < BANKS; i++) {
      this.banks.push({ state: EMPTY, buf: null, undo: null, hasUndo: false, recStart: 0, gain: 0, peak: 0 });
    }
    this.setTempo(100, 2);
  }

  // Loop length can only change while every bank is empty.
  setTempo(bpm, bars) {
    if (this.banks.some((b) => b.state !== EMPTY)) return false;
    this.bpm = Math.min(240, Math.max(40, bpm));
    this.bars = bars;
    this.beatLen = Math.round(this.sr * 60 / this.bpm);
    this.barLen = this.beatLen * 4;
    this.len = this.barLen * this.bars;
    for (const b of this.banks) { b.buf = null; b.undo = null; b.hasUndo = false; }
    return true;
  }

  pos() { return ((this.t % this.len) + this.len) % this.len; }

  // Next bar line at or after now (count-in counts as bar −1).
  nextBar() { return Math.ceil(this.t / this.barLen) * this.barLen; }

  alloc(b) {
    if (!b.buf || b.buf.length !== this.len) { b.buf = new Float32Array(this.len); b.undo = new Float32Array(this.len); }
  }

  saveUndo(b) { b.undo.set(b.buf); b.hasUndo = true; }

  // UI → engine. `tap` is the one button per bank; `action` picks what it does.
  message(m) {
    if (m.tempo !== undefined) this.setTempo(m.tempo, m.bars ?? this.bars);
    if (m.latencyMs !== undefined) this.latency = Math.max(0, Math.round(m.latencyMs * this.sr / 1000));
    if (m.monitor !== undefined) this.monitor = m.monitor;
    if (m.loopGain !== undefined) this.loopGain = m.loopGain;
    if (m.clickGain !== undefined) this.clickGain = m.clickGain;
    if (m.clickOn !== undefined) this.clickOn = m.clickOn;
    if (m.cmd === "play") this.play();
    if (m.cmd === "stop") this.stop();
    if (m.cmd === "tap") this.tap(m.bank, m.action || "auto");
    this.report(true);
  }

  play() {
    if (this.running) return;
    this.running = true;
    this.t = 0;
  }

  stop() {
    this.running = false;
    this.t = 0;
    for (const b of this.banks) {
      if (b.state === ARMED) b.state = EMPTY;
      else if (b.state === REC) { b.state = EMPTY; b.buf.fill(0); }   // half a take is no use: drop it
      else if (b.state === DUB) b.state = PLAY;
    }
  }

  tap(i, action) {
    const b = this.banks[i];
    if (!b) return;
    if (action === "clear") {
      if (b.state !== EMPTY && b.buf) { this.saveUndo(b); b.buf.fill(0); }
      b.state = EMPTY;
      return;
    }
    if (action === "undo") {
      if (!b.hasUndo || b.state === REC || b.state === ARMED) return;
      const tmp = b.buf; b.buf = b.undo; b.undo = tmp;   // undo again = redo
      const silent = !b.buf.some((x) => x !== 0);
      b.state = silent ? EMPTY : (b.state === EMPTY ? PLAY : b.state === DUB ? PLAY : b.state);
      return;
    }
    if (action === "dub") {
      if (b.state === PLAY || b.state === MUTE) { this.saveUndo(b); b.state = DUB; return; }
      if (b.state === DUB) { b.state = PLAY; return; }
      // An empty bank can't be overdubbed: fall through to a normal recording.
    }
    switch (b.state) {
      case EMPTY:
        this.alloc(b);
        if (b.buf.some((x) => x !== 0)) this.saveUndo(b); // cleared content stays undoable
        if (!this.running) { this.running = true; this.t = -this.barLen; } // one-bar count-in
        b.recStart = Math.max(0, this.nextBar());     // never inside the count-in
        b.state = ARMED;
        break;
      case ARMED: b.state = EMPTY; break;              // changed your mind before the bar
      case REC: break;                                 // fixed length: it finishes on its own
      case PLAY: b.state = MUTE; break;
      case MUTE: b.state = PLAY; break;
      case DUB: b.state = PLAY; break;
    }
  }

  process(input, outputs, n) {
    const left = outputs[0];
    const L = this.latency, len = this.len;
    for (let s = 0; s < n; s++) {
      const x = input ? input[s] : 0;
      let y = x * this.monitor;

      if (this.running) {
        const t = this.t;
        const p = this.pos();
        // Click: accent on the bar, quieter on the beats. Always on during the count-in.
        if (((t % this.beatLen) + this.beatLen) % this.beatLen === 0 && (this.clickOn || t < 0)) {
          const accent = ((t % this.barLen) + this.barLen) % this.barLen === 0;
          this.clickFreq = accent ? 2000 : 1200;
          this.clickLeft = Math.round(this.sr * 0.03);
          this.clickPhase = 0;
        }
        if (this.clickLeft > 0) {
          const env = this.clickLeft / (this.sr * 0.03);
          y += Math.sin(this.clickPhase) * env * env * this.clickGain * 0.5;
          this.clickPhase += 2 * Math.PI * this.clickFreq / this.sr;
          this.clickLeft--;
        }

        for (let i = 0; i < BANKS; i++) {
          const b = this.banks[i];
          if (b.state === ARMED && t >= b.recStart) {
            if (b.buf.some((v) => v !== 0)) this.saveUndo(b);
            b.buf.fill(0);
            b.state = REC;
          }
          let audible = false;
          if (b.state === REC) {
            const k = t - b.recStart - L;                 // how far into the take, latency-corrected
            if (k >= 0 && k < len) b.buf[(b.recStart + k) % len] = x;
            audible = t >= b.recStart + len;              // loop comes round: start hearing it
            if (k >= len - 1) b.state = PLAY;
          } else if (b.state === DUB) {
            if (t - L >= 0) {
              const w = ((t - L) % len + len) % len;
              b.buf[w] += x;
            }
            audible = true;
          } else if (b.state === PLAY) {
            audible = true;
          }
          // Short gain ramps so mutes and starts never click.
          const target = audible && t >= 0 ? 1 : 0;
          b.gain += (target - b.gain) * 0.004;
          if (b.gain > 1e-4 && b.buf) {
            const v = b.buf[p] * b.gain;
            y += v * this.loopGain;
            const a = v < 0 ? -v : v;
            if (a > b.peak) b.peak = a;
          }
        }
        this.t++;
      } else {
        for (const b of this.banks) b.gain = 0;
      }
      // Soft clip so stacked loops never hard-clip.
      const c = y > 1.5 ? 1.5 : y < -1.5 ? -1.5 : y;
      left[s] = c - (4 / 27) * c * c * c;
    }
    for (let c = 1; c < outputs.length; c++) outputs[c].set(left.subarray(0, n));

    this.sinceReport += n;
    if (this.sinceReport >= this.reportEvery) this.report(false);
  }

  report() {
    // (called ~30×/s and after every UI message)
    this.sinceReport = 0;
    this.emit({
      type: "state",
      running: this.running, t: this.t, len: this.len, beatLen: this.beatLen, barLen: this.barLen,
      bpm: this.bpm, bars: this.bars, latency: this.latency,
      banks: this.banks.map((b) => ({ state: b.state, peak: b.peak, hasUndo: b.hasUndo, recStart: b.recStart }))
    });
    for (const b of this.banks) b.peak = 0;
  }
}

if (typeof registerProcessor === "function") {
  class LoopProcessor extends AudioWorkletProcessor {
    constructor() {
      super();
      this.core = new LoopCore(sampleRate, (m) => this.port.postMessage(m));
      this.port.onmessage = (e) => this.core.message(e.data);
    }
    process(inputs, outputs) {
      const out = outputs[0];
      if (!out || !out[0]) return true;
      const inp = inputs[0] && inputs[0][0];
      this.core.process(inp || null, out, out[0].length);
      return true;
    }
  }
  registerProcessor("loop-machine", LoopProcessor);
}

if (typeof module !== "undefined" && module.exports) module.exports = { LoopCore };
