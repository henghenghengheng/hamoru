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
// Auto-align: the latency figure is never perfect (wireless earbuds drift, Speaker mode only
// has the browser's guess). After each new take we find where the notes start and compare
// them with the 8th-note grid. If they sit consistently early or late, the whole take is off
// by a fixed delay: the bank's read point is shifted to put it back on the beat (lossless,
// the loop is circular), and half that amount is added to the latency for the next takes.
// It only acts when the onsets agree with each other; legato singing or free rhythm is left alone.
//
// Clap check (Speaker mode): the latency test can't run with echo cancellation on, so
// instead we play 8 clicks at 80 BPM and the singer claps along. Clap time minus click time,
// median over clicks 3–8, is the real round trip as this singer will feel it.
//
// One `t` counter drives input and output in the same process() call, so timing is
// sample-exact. Runs in an AudioWorklet, or under a ScriptProcessor, or in Node for tests.

const EMPTY = "empty", ARMED = "armed", REC = "rec", PLAY = "play", MUTE = "mute", DUB = "dub";
const BANKS = 4;
const XFADE = 256;
const CAL_BPM = 80, CAL_CLICKS = 8, CAL_SKIP = 2;   // first two clicks are just to find the beat   // frames to crossfade when a bank's read point moves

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
    this.autoAlign = true;
    this.hop = Math.max(16, Math.round(sampleRate / 375));   // ~2.7 ms energy frames for onsets
    this.cal = null;                                          // clap check in progress
    this.clickPhase = 0; this.clickLeft = 0; this.clickFreq = 0;
    this.reportEvery = Math.round(sampleRate / 30);
    this.sinceReport = 0;
    this.banks = [];
    for (let i = 0; i < BANKS; i++) {
      this.banks.push({ state: EMPTY, buf: null, undo: null, hasUndo: false, recStart: 0, gain: 0, peak: 0,
                        shift: 0, undoShift: 0, prevShift: 0, xfade: 0, env: null });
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
    for (const b of this.banks) { b.buf = null; b.undo = null; b.env = null; b.hasUndo = false; b.shift = b.undoShift = 0; }
    return true;
  }

  pos() { return ((this.t % this.len) + this.len) % this.len; }

  // Next bar line at or after now (count-in counts as bar −1).
  nextBar() { return Math.ceil(this.t / this.barLen) * this.barLen; }

  alloc(b) {
    if (!b.buf || b.buf.length !== this.len) {
      b.buf = new Float32Array(this.len); b.undo = new Float32Array(this.len);
      b.env = new Float32Array(Math.ceil(this.len / this.hop) + 1);
    }
  }

  saveUndo(b) { b.undo.set(b.buf); b.undoShift = b.shift; b.hasUndo = true; }

  // Move where a bank is read from, with a short crossfade so it doesn't click.
  setShift(b, s) {
    b.prevShift = b.shift;
    b.shift = ((Math.round(s) % this.len) + this.len) % this.len;
    b.xfade = XFADE;
  }

  // Note starts in an energy envelope (sum of x² per hop): [{pos (frames), w (strength)}].
  findOnsets(env, H) {
    const hop = this.hop;
    const le = new Float32Array(H);
    let max = -Infinity;
    for (let h = 0; h < H; h++) { le[h] = 10 * Math.log10(env[h] / hop + 1e-10); if (le[h] > max) max = le[h]; }
    const floor = Math.max(max - 30, -55);                 // ignore the noise floor
    const W = 4, rise = new Float32Array(H);
    for (let h = W; h < H; h++) rise[h] = le[h] > floor ? le[h] - le[h - W] : 0;
    const near = 6, minGap = Math.round(0.08 * this.sr / hop);
    const out = [];
    for (let h = W; h < H; h++) {
      const r = rise[h];
      if (r < 6) continue;                                 // needs a clear jump in level
      let peak = true;
      for (let j = 1; j <= near && peak; j++) {
        if (h - j >= 0 && rise[h - j] >= r) peak = false;
        if (h + j < H && rise[h + j] > r) peak = false;
      }
      if (!peak) continue;
      out.push({ pos: (h - W / 2 + 0.5) * hop, w: Math.min(r, 30) });   // middle of the steepest rise
      h += minGap;
    }
    return out;
  }

  // After a take: how far off the beat do its note starts sit? Returns frames
  // (positive = late) or null if the take doesn't say clearly.
  findOffset(b) {
    const onsets = this.findOnsets(b.env, Math.ceil(this.len / this.hop));
    if (onsets.length < 4) return null;
    const P = this.beatLen / 2;                            // 8th-note grid
    let sx = 0, sy = 0, sw = 0;
    for (const o of onsets) {
      const ph = 2 * Math.PI * ((o.pos % P) / P);
      sx += o.w * Math.cos(ph); sy += o.w * Math.sin(ph); sw += o.w;
    }
    if (Math.hypot(sx, sy) / sw < 0.6) return null;      // note starts don't agree
    const d = Math.atan2(sy, sx) / (2 * Math.PI) * P;      // −P/2 … P/2
    const cap = Math.min(0.1 * this.sr, 0.3 * P);
    if (Math.abs(d) > cap) return null;                    // too far to trust (could be a whole 8th off)
    return d;
  }

  startCalib() {
    if (this.running || this.cal) return;
    const beat = Math.round(this.sr * 60 / CAL_BPM);
    const total = beat * CAL_CLICKS + Math.round(beat / 2);
    this.cal = { beat, total, t: 0, env: new Float32Array(Math.ceil(total / this.hop) + 1) };
  }

  finishCalib() {
    const { beat, env, total } = this.cal;
    this.cal = null;
    const onsets = this.findOnsets(env, Math.ceil(total / this.hop));
    // The strongest note start near each click (from the 3rd on) is the clap.
    const best = new Map();
    for (const o of onsets) {
      const k = Math.round(o.pos / beat);
      if (k < CAL_SKIP || k >= CAL_CLICKS) continue;
      if (!best.has(k) || best.get(k).w < o.w) best.set(k, o);
    }
    const offs = [...best].map(([k, o]) => o.pos - k * beat).sort((a, b) => a - b);
    const ms = (f) => Math.round(f * 1000 / this.sr);
    const result = { type: "calib", claps: offs.length, ok: false };
    if (offs.length >= 4) {
      const med = offs[offs.length >> 1];
      const spread = [...offs.map((o) => Math.abs(o - med))].sort((a, b) => a - b)[offs.length >> 1];
      result.latencyMs = Math.max(0, ms(med));
      result.spreadMs = ms(spread);
      result.ok = spread <= 0.04 * this.sr && med > -0.05 * this.sr;
      if (result.ok) this.latency = Math.round(result.latencyMs * this.sr / 1000);
    }
    this.emit(result);
  }

  align(i, b) {
    const d = this.autoAlign ? this.findOffset(b) : null;
    const ms = d === null ? null : d * 1000 / this.sr;
    if (ms !== null && Math.abs(ms) >= 6) {
      this.setShift(b, d);
      this.latency = Math.max(0, Math.round(this.latency + d / 2));
    }
    this.emit({ type: "align", bank: i, offsetMs: ms === null ? null : Math.round(ms),
                applied: ms !== null && Math.abs(ms) >= 6, latencyMs: this.latency * 1000 / this.sr });
  }

  // UI → engine. `tap` is the one button per bank; `action` picks what it does.
  message(m) {
    if (m.tempo !== undefined) this.setTempo(m.tempo, m.bars ?? this.bars);
    if (m.latencyMs !== undefined) this.latency = Math.max(0, Math.round(m.latencyMs * this.sr / 1000));
    if (m.monitor !== undefined) this.monitor = m.monitor;
    if (m.loopGain !== undefined) this.loopGain = m.loopGain;
    if (m.clickGain !== undefined) this.clickGain = m.clickGain;
    if (m.clickOn !== undefined) this.clickOn = m.clickOn;
    if (m.autoAlign !== undefined) this.autoAlign = m.autoAlign;
    if (m.cmd === "calibrate") this.startCalib();
    if (this.cal) { this.report(true); return; }        // nothing else while the clap check runs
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
      if (b.state !== EMPTY && b.buf) { this.saveUndo(b); b.buf.fill(0); b.shift = 0; }
      b.state = EMPTY;
      return;
    }
    if (action === "undo") {
      if (!b.hasUndo || b.state === REC || b.state === ARMED) return;
      const tmp = b.buf; b.buf = b.undo; b.undo = tmp;   // undo again = redo
      const s = b.shift; b.shift = b.undoShift; b.undoShift = s; b.xfade = 0;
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

      if (this.cal) {
        const c = this.cal;
        if (c.t % c.beat === 0 && c.t < c.beat * CAL_CLICKS) {
          this.clickFreq = c.t === 0 || c.t === c.beat * CAL_SKIP ? 2000 : 1200;
          this.clickLeft = Math.round(this.sr * 0.03);
          this.clickPhase = 0;
        }
        c.env[(c.t / this.hop) | 0] += x * x;
        c.t++;
        if (c.t >= c.total) this.finishCalib();
      }
      if (this.clickLeft > 0 && !this.running) {
        const env = this.clickLeft / (this.sr * 0.03);
        y += Math.sin(this.clickPhase) * env * env * Math.max(0.5, this.clickGain) * 0.5;
        this.clickPhase += 2 * Math.PI * this.clickFreq / this.sr;
        this.clickLeft--;
      }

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
            b.buf.fill(0); b.env.fill(0);
            b.shift = 0; b.xfade = 0;
            b.state = REC;
          }
          let audible = false;
          if (b.state === REC) {
            const k = t - b.recStart - L;                 // how far into the take, latency-corrected
            if (k >= 0 && k < len) {
              b.buf[(b.recStart + k) % len] = x;
              b.env[(k / this.hop) | 0] += x * x;
            }
            audible = t >= b.recStart + len;              // loop comes round: start hearing it
            if (k >= len - 1) { b.state = PLAY; this.align(i, b); }
          } else if (b.state === DUB) {
            if (t - L >= 0) {
              const w = ((t - L) % len + len) % len;
              b.buf[(w + b.shift) % len] += x;
            }
            audible = true;
          } else if (b.state === PLAY) {
            audible = true;
          }
          // Short gain ramps so mutes and starts never click.
          const target = audible && t >= 0 ? 1 : 0;
          b.gain += (target - b.gain) * 0.004;
          if (b.gain > 1e-4 && b.buf) {
            let v = b.buf[(p + b.shift) % len];
            if (b.xfade > 0) {
              const f = b.xfade / XFADE;
              v = v * (1 - f) + b.buf[(p + b.prevShift) % len] * f;
              b.xfade--;
            }
            v *= b.gain;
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
      running: this.running, t: this.t, cal: this.cal ? Math.min(CAL_CLICKS, Math.floor(this.cal.t / this.cal.beat) + 1) : 0, len: this.len, beatLen: this.beatLen, barLen: this.barLen,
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
