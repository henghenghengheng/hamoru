// Loopback latency test: shared by latency.html (AudioWorklet or ScriptProcessor fallback)
// and the Node tests in tests/. Kept as its own same-origin file because Safari sometimes
// refuses worklets loaded from blob: URLs.
//
// The idea: play a short "ping" out of the headphones, listen for it coming back into the
// mic (through a cable, or an earbud held against the mic), and count the frames in between.
// Input and output in one process() call share one frame counter, so that count is exactly
// the delay a voice passthrough at this point in the chain adds: the floor the harmoniser
// can never beat.

class LatencyMeter {
  constructor(sampleRate, { pingInterval = 0.5, listenWindow = 0.3, minThreshold = 0.02 } = {}) {
    if (listenWindow >= pingInterval) throw new Error("listenWindow must be shorter than pingInterval");
    this.sampleRate = sampleRate;
    this.pingInterval = Math.round(sampleRate * pingInterval);
    this.listenWindow = Math.round(sampleRate * listenWindow);
    this.minThreshold = minThreshold;
    this.firstPingAt = Math.round(sampleRate * 0.3);  // learn the room's noise floor first
    this.echoGuard = Math.round(sampleRate * 0.05);   // let echoes die before re-learning it
    // 1 ms burst at 3 kHz. Starts at full height (cosine phase) so its arrival is sharp and
    // easy to time, then fades out so it doesn't end in a click.
    const len = Math.max(8, Math.round(sampleRate * 0.001));
    this.burst = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      const fade = 0.5 * (1 + Math.cos(Math.PI * i / len));
      this.burst[i] = 0.5 * Math.cos(2 * Math.PI * 3000 * i / sampleRate) * fade;
    }
    this.reset();
  }

  reset() {
    this.position = 0;            // absolute index of the next frame
    this.nextPingAt = this.firstPingAt;
    this.lastPingStart = -1e12;   // far in the past = no burst playing
    this.pendingAt = -1;          // frame the unanswered ping was sent at, or -1
    this.quietUntil = 0;
    this.noisePower = 0;
  }

  // Reads n input samples, writes n output samples. Returns
  // {type:"latency", frames} or {type:"missed"} when a ping resolves in this block, else null.
  process(input, output, n) {
    let event = null;
    const threshold = Math.max(this.minThreshold, 10 * Math.sqrt(this.noisePower));
    for (let i = 0; i < n; i++) {
      const p = this.position + i;
      const x = input[i];
      // 1. Listen.
      if (this.pendingAt >= 0) {
        if (Math.abs(x) >= threshold) {
          event = { type: "latency", frames: p - this.pendingAt };
          this.pendingAt = -1;
          this.quietUntil = p + this.echoGuard;
        } else if (p - this.pendingAt > this.listenWindow) {
          event = { type: "missed" };
          this.pendingAt = -1;
          this.quietUntil = p + this.echoGuard;
        }
      } else if (p >= this.quietUntil) {
        this.noisePower += 0.001 * (x * x - this.noisePower);
      }
      // 2. Speak.
      if (p === this.nextPingAt) {
        this.pendingAt = p;
        this.lastPingStart = p;
        this.nextPingAt = p + this.pingInterval;
      }
      const k = p - this.lastPingStart;
      output[i] = k >= 0 && k < this.burst.length ? this.burst[k] : 0;
    }
    this.position += n;
    return event;
  }
}

// Everything that runs per audio block, for either engine.
// Modes: "off" (silence), "monitor" (mic → headphones), "test" (latency pings).
class LoopbackCore {
  constructor(sampleRate, emit) {
    this.sampleRate = sampleRate;
    this.emit = emit;
    this.meter = new LatencyMeter(sampleRate);
    this.mode = "off";
    this.gain = 0.8;
    this.peak = 0;
    this.sinceReport = 0;
    this.reportEvery = Math.round(sampleRate / 20);
    this.zeros = new Float32Array(8192);
  }

  message(m) {
    if (m.reset) this.meter.reset();
    if (m.mode) this.mode = m.mode;
    if (typeof m.gain === "number") this.gain = m.gain;
  }

  // input: Float32Array or null (no mic data yet); outputs: array of Float32Arrays.
  process(input, outputs, n) {
    const inp = input && input.length >= n ? input : this.zeros;
    const left = outputs[0];

    for (let i = 0; i < n; i++) { const a = Math.abs(inp[i]); if (a > this.peak) this.peak = a; }

    if (this.mode === "monitor") {
      const g = this.gain;
      for (let i = 0; i < n; i++) {
        // Same cubic soft-clip as the harmoniser: never exceeds ±1.
        const c = Math.max(-1, Math.min(1, inp[i] * g));
        left[i] = 1.5 * c - 0.5 * c * c * c;
      }
    } else if (this.mode === "test") {
      const ev = this.meter.process(inp, left, n);
      if (ev) this.emit(ev);
    } else {
      left.fill(0, 0, n);
    }
    for (let c = 1; c < outputs.length; c++) outputs[c].set(left.subarray(0, n));

    this.sinceReport += n;
    if (this.sinceReport >= this.reportEvery) {
      this.emit({ type: "level", peak: this.peak, block: n });
      this.peak = 0;
      this.sinceReport = 0;
    }
  }
}

if (typeof registerProcessor === "function") {
  // AudioWorklet scope (`sampleRate` is a global there).
  class LoopbackProcessor extends AudioWorkletProcessor {
    constructor() {
      super();
      this.core = new LoopbackCore(sampleRate, (m) => this.port.postMessage(m));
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
  registerProcessor("loopback", LoopbackProcessor);
}

if (typeof module !== "undefined" && module.exports) module.exports = { LatencyMeter, LoopbackCore };
