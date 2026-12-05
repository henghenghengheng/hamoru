// Kasane 重ね: pocket studio engine.
//
//  - Tape: four mono tracks on one loop (BPM × bars). Play reads them; REC overdubs the
//    armed track. Varispeed (½×–2×) and reverse work like a tape machine: what you
//    record at 2× plays back an octave lower at 1×. One level of undo (undo again = redo).
//  - Drums: eight synthesised voices (or one sample cut into eight slices) and a
//    16-step sequencer clocked by the transport, so the grid is sample-exact.
//  - Sampler capture: records the mic (or the studio's own output) for the synth or
//    drum sampler, up to 6 s.
//
// Input: channel 0 = synth bus (played on the main thread), channel 1 = mic.
// Live sounds (synth, pads you tap) are written `liveLat` tape-frames earlier, because
// you played them in answer to tape you heard that long ago. Sequencer hits are on the
// grid already, so they're written where they are.
//
// Runs in an AudioWorklet, under a ScriptProcessor, or in Node for tests.

const TRACKS = 4, PADS = 8, STEPS = 16, OV = 200, MAX_SAMPLE_S = 6, MAX_TAPE_S = 32;
const PAD_KIND = ["kick", "snare", "clap", "chh", "ohh", "tomL", "tomH", "blip"];

class KasaneCore {
  constructor(sampleRate, emit = () => {}) {
    this.sr = sampleRate;
    this.emit = emit;
    this.running = false;
    this.t = 0;            // transport frames since play (drives sequencer + click)
    this.p = 0;            // tape head, fractional frames
    this.speed = 1;
    this.reverse = false;
    this.rec = false;
    this.armed = 0;
    this.liveLat = 0;
    this.clickOn = true; this.clickGain = 0.3; this.clickLeft = 0; this.clickFreq = 0; this.clickPh = 0;
    this.drumGain = 0.8; this.drive = 0;
    this.tracks = [];
    for (let i = 0; i < TRACKS; i++) this.tracks.push({ buf: null, ov: new Float32Array(OV), gain: 0.85, mute: false, peak: 0, used: false });
    this.undo = null; this.undoTrack = -1;
    this.ovDirty = true;
    this.seq = Array.from({ length: PADS }, () => new Uint8Array(STEPS));
    this.pads = Array.from({ length: PADS }, () => ({ pitch: 1, decay: 1, level: 1 }));
    this.kit = "synth";
    this.drumSample = null;
    this.voices = [];
    this.seed = 22222;
    this.sampling = null;
    this.step = -1;
    this.seqOn = true;
    this.drumPeak = 0;
    this.reportEvery = Math.round(sampleRate / 30);
    this.since = 0;
    this.setTempo(96, 2);
  }

  empty() { return !this.tracks.some((tr) => tr.used); }

  // Loop length only changes while the tape is blank.
  setTempo(bpm, bars) {
    if (!this.empty() && this.tracks[0].buf) return false;
    this.bpm = Math.min(200, Math.max(50, Math.round(bpm)));
    this.bars = [1, 2, 4, 8].includes(bars) ? bars : 2;
    this.stepLen = Math.round(this.sr * 60 / this.bpm / 4);
    this.beatLen = this.stepLen * 4;
    this.barLen = this.beatLen * 4;
    while (this.bars > 1 && this.barLen * this.bars > this.sr * MAX_TAPE_S) this.bars /= 2;
    this.len = this.barLen * this.bars;
    for (const tr of this.tracks) { tr.buf = new Float32Array(this.len); tr.ov.fill(0); tr.used = false; }
    this.undo = new Float32Array(this.len); this.undoTrack = -1;
    this.p = 0; this.ovDirty = true;
    return true;
  }

  noise() { // xorshift, -1..1
    let x = this.seed; x ^= x << 13; x ^= x >>> 17; x ^= x << 5; this.seed = x;
    return (x | 0) / 2147483648;
  }

  message(m) {
    if (m.tempo !== undefined || m.bars !== undefined) this.setTempo(m.tempo ?? this.bpm, m.bars ?? this.bars);
    if (m.latencyMs !== undefined) this.liveLat = Math.max(0, Math.round(m.latencyMs * this.sr / 1000));
    if (m.clickOn !== undefined) this.clickOn = m.clickOn;
    if (m.clickGain !== undefined) this.clickGain = m.clickGain;
    if (m.speed !== undefined) this.speed = Math.min(2, Math.max(0.5, m.speed));
    if (m.reverse !== undefined) this.reverse = !!m.reverse;
    if (m.armed !== undefined && m.armed !== this.armed) { this.rec = false; this.armed = m.armed; }
    if (m.trackGain) this.tracks[m.trackGain[0]].gain = m.trackGain[1];
    if (m.trackMute) this.tracks[m.trackMute[0]].mute = !!m.trackMute[1];
    if (m.drumGain !== undefined) this.drumGain = m.drumGain;
    if (m.drive !== undefined) this.drive = m.drive;
    if (m.pad) Object.assign(this.pads[m.pad.i], m.pad.v);
    if (m.seq) this.seq[m.seq.pad][m.seq.step] = m.seq.on ? 1 : 0;
    if (m.seqOn !== undefined) this.seqOn = !!m.seqOn;
    if (m.seqClear !== undefined) this.seq[m.seqClear].fill(0);
    if (m.kit !== undefined) this.kit = m.kit;
    if (m.drumSample) { this.drumSample = m.drumSample; this.kit = "sample"; }
    if (m.cmd === "play") this.play();
    if (m.cmd === "stop") this.stop();
    if (m.cmd === "rec") this.setRec(m.on);
    if (m.cmd === "undo") this.doUndo();
    if (m.cmd === "clear") this.clear(m.track ?? this.armed);
    if (m.cmd === "hit") this.trigger(m.pad, true);
    if (m.cmd === "sampleStart") this.sampling = { target: m.target, source: m.source, buf: new Float32Array(this.sr * MAX_SAMPLE_S), n: 0 };
    if (m.cmd === "sampleStop") this.finishSample();
    if (m.cmd === "dump") {
      this.emit({ type: "dump", sr: this.sr, len: this.len,
        tracks: this.tracks.map((tr) => ({ data: tr.buf.slice(), gain: tr.gain, mute: tr.mute })) });
    }
    this.report();
  }

  play() {
    if (this.running) return;
    this.running = true; this.t = 0; this.p = this.reverse ? this.len - 1 : 0;
  }

  stop() { this.running = false; this.rec = false; this.step = -1; }

  setRec(on) {
    if (on && !this.rec) {
      const tr = this.tracks[this.armed];
      // One undo level: keep the track as it was before this take.
      this.undo.set(tr.buf); this.undoTrack = this.armed;
      this.rec = true;
      if (!this.running) this.play();
    } else if (!on) this.rec = false;
  }

  doUndo() {
    const i = this.undoTrack;
    if (i < 0) return;
    this.rec = false;
    const tr = this.tracks[i];
    const tmp = tr.buf; tr.buf = this.undo; this.undo = tmp; // swap: undo twice = redo
    this.rebuildOv(i);
  }

  clear(i) {
    this.rec = false;
    const tr = this.tracks[i];
    const tmp = tr.buf; tr.buf = this.undo; tr.buf.fill(0); this.undo = tmp; this.undoTrack = i;
    this.rebuildOv(i);
  }

  rebuildOv(i) {
    const tr = this.tracks[i], ov = tr.ov, b = tr.buf, len = this.len;
    ov.fill(0);
    let any = false;
    for (let k = 0; k < len; k++) {
      const a = b[k] < 0 ? -b[k] : b[k];
      if (a > 1e-4) { any = true; const bin = (k * OV / len) | 0; if (a > ov[bin]) ov[bin] = a; }
    }
    tr.used = any; this.ovDirty = true;
  }

  finishSample() {
    const s = this.sampling;
    if (!s) return;
    this.sampling = null;
    const data = s.buf.slice(0, s.n);
    if (s.target === "drum") { this.drumSample = data; this.kit = "sample"; }
    this.emit({ type: "sample", target: s.target, sr: this.sr, data: data.slice() });
  }

  // ---------- drums ----------
  trigger(pad, live) {
    const P = this.pads[pad], sr = this.sr;
    const v = { pad, live, age: 0, ph: 0, ph2: 0, lp: 0, lp2: 0, amp: P.level, done: false, kind: PAD_KIND[pad] };
    const tc = (s) => Math.exp(-1 / (s * P.decay * sr));
    if (this.kit === "sample" && this.drumSample && this.drumSample.length > 16) {
      const n = this.drumSample.length, sl = n / PADS;
      v.kind = "slice"; v.pos = pad * sl; v.end = (pad + 1) * sl; v.rate = P.pitch;
      v.dec = tc(sl / sr * 0.6 + 0.05);
    } else {
      const k = v.kind;
      if (k === "kick") { v.f = 46 * P.pitch; v.dec = tc(0.42); v.pe = 1; v.pd = Math.exp(-1 / (0.035 * sr)); }
      else if (k === "tomL" || k === "tomH") { v.f = (k === "tomL" ? 105 : 165) * P.pitch; v.dec = tc(0.28); v.pe = 1; v.pd = Math.exp(-1 / (0.05 * sr)); }
      else if (k === "snare") { v.f = 185 * P.pitch; v.dec = tc(0.1); v.dec2 = tc(0.17); v.amp2 = P.level; }
      else if (k === "clap") { v.dec = tc(0.2); }
      else if (k === "chh") { v.dec = tc(0.045); }
      else if (k === "ohh") { v.dec = tc(0.38); }
      else { v.f = 640 * P.pitch; v.dec = tc(0.07); }
      if (k === "chh") for (const o of this.voices) if (o.kind === "ohh") o.done = true; // choke
    }
    if (this.voices.length > 24) this.voices.shift();
    this.voices.push(v);
  }

  voice(v) {
    const sr = this.sr, TAU = 6.283185307179586;
    let y = 0;
    switch (v.kind) {
      case "kick": case "tomL": case "tomH": {
        const f = v.f * (1 + (v.kind === "kick" ? 2.6 : 0.8) * v.pe);
        v.ph += TAU * f / sr; if (v.ph > TAU) v.ph -= TAU;
        y = Math.sin(v.ph) * v.amp; v.pe *= v.pd; v.amp *= v.dec;
        break;
      }
      case "snare": {
        v.ph += TAU * v.f / sr; if (v.ph > TAU) v.ph -= TAU;
        const n = this.noise(); v.lp += 0.35 * (n - v.lp);
        y = Math.sin(v.ph) * v.amp * 0.55 + (n - v.lp) * v.amp2 * 0.8;
        v.amp *= v.dec; v.amp2 *= v.dec2;
        break;
      }
      case "clap": {
        const n = this.noise(); v.lp += 0.5 * (n - v.lp); v.lp2 += 0.15 * (v.lp - v.lp2);
        const a = v.age, burst = a < sr * 0.03 ? ((a % (sr * 0.01)) < sr * 0.004 ? 1 : 0.15) : 1;
        y = (v.lp - v.lp2) * 2.2 * v.amp * burst;
        if (a >= sr * 0.03) v.amp *= v.dec;
        break;
      }
      case "chh": case "ohh": {
        const n = this.noise(); v.lp += 0.6 * (n - v.lp);
        y = (n - v.lp) * v.amp * 0.7; v.amp *= v.dec;
        break;
      }
      case "blip": {
        v.ph += TAU * v.f / sr; if (v.ph > TAU) v.ph -= TAU;
        y = (Math.sin(v.ph) > 0 ? 0.35 : -0.35) * v.amp; v.amp *= v.dec;
        break;
      }
      case "slice": {
        const d = this.drumSample, i = v.pos | 0;
        if (v.pos >= v.end - 1 || i + 1 >= d.length) { v.done = true; return 0; }
        const fr = v.pos - i;
        y = (d[i] + (d[i + 1] - d[i]) * fr) * v.amp; v.pos += v.rate; v.amp *= v.dec;
        break;
      }
    }
    v.age++;
    if (v.amp < 1e-4 && v.age > 64) v.done = true;
    return y;
  }

  // ---------- audio ----------
  process(inSynth, inMic, outL, outR, n) {
    const len = this.len, sr = this.sr;
    for (let s = 0; s < n; s++) {
      let gridD = 0, liveD = 0;
      if (this.running) {
        if (this.t % this.stepLen === 0) {
          const step = (this.t / this.stepLen) % STEPS;
          this.step = step;
          if (this.seqOn) for (let pd = 0; pd < PADS; pd++) if (this.seq[pd][step]) this.trigger(pd, false);
        }
        if (this.clickOn && this.t % this.beatLen === 0) {
          this.clickLeft = Math.round(sr * 0.025);
          this.clickFreq = this.t % this.barLen === 0 ? 1760 : 1100;
        }
      }
      if (this.voices.length) {
        for (const v of this.voices) { const y = this.voice(v); if (v.live) liveD += y; else gridD += y; }
        if (this.voices.some((v) => v.done)) this.voices = this.voices.filter((v) => !v.done);
      }
      let drums = (gridD + liveD) * this.drumGain;
      if (this.drive > 0) { const g = 1 + this.drive * 6; drums = Math.tanh(drums * g) / Math.tanh(g) * 0.9; }
      const da = drums < 0 ? -drums : drums; if (da > this.drumPeak) this.drumPeak = da;

      let tape = 0;
      if (this.running) {
        const i0 = this.p | 0, fr = this.p - i0, i1 = i0 + 1 >= len ? 0 : i0 + 1;
        for (const tr of this.tracks) {
          const v = tr.buf[i0] + (tr.buf[i1] - tr.buf[i0]) * fr;
          const a = v < 0 ? -v : v; if (a > tr.peak) tr.peak = a;
          if (!tr.mute) tape += v * tr.gain;
        }
        const dir = this.reverse ? -1 : 1;
        const prev = this.p;
        let next = prev + dir * this.speed;
        if (this.rec) {
          const tr = this.tracks[this.armed], b = tr.buf;
          const synth = inSynth ? inSynth[s] : 0;
          const scale = this.drive > 0 ? (drums / ((gridD + liveD) * this.drumGain || 1)) : 1; // keep drive in the recording
          const live = synth + liveD * this.drumGain * scale, grid = gridD * this.drumGain * scale;
          const off = Math.round(this.liveLat * this.speed) * dir;
          // Write every whole tape frame the head passes over this sample.
          if (dir > 0) { for (let k = Math.ceil(prev); k < next; k++) this.write(tr, b, k, grid, live, off); }
          else { for (let k = Math.floor(prev); k > next; k--) this.write(tr, b, k, grid, live, off); }
        }
        if (next >= len) next -= len; else if (next < 0) next += len;
        this.p = next;
        this.t++;
      }

      let click = 0;
      if (this.clickLeft > 0) {
        this.clickPh += this.clickFreq / sr; if (this.clickPh >= 1) this.clickPh -= 1;
        click = (this.clickPh < 0.5 ? 1 : -1) * this.clickGain * 0.25 * (this.clickLeft / (sr * 0.025));
        this.clickLeft--;
      }

      if (this.sampling) {
        const S = this.sampling;
        const src = S.source === "mic" ? (inMic ? inMic[s] : 0) : tape + drums + (inSynth ? inSynth[s] : 0);
        S.buf[S.n++] = src;
        if (S.n >= S.buf.length) this.finishSample();
      }

      let y = tape + drums + click;
      y = y > 1.5 ? 1.5 : y < -1.5 ? -1.5 : y;
      y = y - (4 / 27) * y * y * y;
      outL[s] = y; if (outR) outR[s] = y;
    }
    this.since += n;
    if (this.since >= this.reportEvery) this.report();
  }

  write(tr, b, k, grid, live, off) {
    const len = this.len;
    let i = k % len; if (i < 0) i += len;
    let j = (k - off) % len; if (j < 0) j += len;
    b[i] += grid; b[j] += live;
    const ov = tr.ov;
    for (const x of [i, j]) {
      const a = b[x] < 0 ? -b[x] : b[x];
      if (a > 1e-4) { tr.used = true; const bin = (x * OV / len) | 0; if (a > ov[bin]) { ov[bin] = a; this.ovDirty = true; } }
    }
  }

  report() {
    this.since = 0;
    const m = {
      type: "state", running: this.running, t: this.t, p: this.p, len: this.len, beatLen: this.beatLen, barLen: this.barLen,
      bpm: this.bpm, bars: this.bars, rec: this.rec, armed: this.armed, step: this.step, speed: this.speed, reverse: this.reverse,
      used: this.tracks.map((tr) => tr.used), peaks: this.tracks.map((tr) => tr.peak), drumPeak: this.drumPeak,
      hasUndo: this.undoTrack >= 0, undoTrack: this.undoTrack, kit: this.kit, hasDrumSample: !!this.drumSample,
      sampling: this.sampling ? { target: this.sampling.target, frac: this.sampling.n / this.sampling.buf.length } : null,
      ov: null
    };
    if (this.ovDirty) { m.ov = this.tracks.map((tr) => tr.ov.slice()); this.ovDirty = false; }
    for (const tr of this.tracks) tr.peak = 0;
    this.drumPeak = 0;
    this.emit(m);
  }
}

if (typeof registerProcessor === "function") {
  class KasaneProcessor extends AudioWorkletProcessor {
    constructor() {
      super();
      this.core = new KasaneCore(sampleRate, (m) => this.port.postMessage(m));
      this.port.onmessage = (e) => this.core.message(e.data);
    }
    process(inputs, outputs) {
      const out = outputs[0];
      if (!out || !out[0]) return true;
      const inp = inputs[0] || [];
      this.core.process(inp[0] || null, inp[1] || null, out[0], out[1] || null, out[0].length);
      return true;
    }
  }
  registerProcessor("kasane", KasaneProcessor);
}

if (typeof module !== "undefined" && module.exports) module.exports = { KasaneCore, TRACKS, PADS, STEPS };
