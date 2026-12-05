const test = require("node:test");
const assert = require("node:assert");
const { KasaneCore } = require("../kasane-worklet.js");

// 8 kHz keeps tests fast. 120 BPM → step 1000, beat 4000, bar 16000 frames.
const SR = 8000;

function make(bars = 1, latencyMs = 0) {
  const c = new KasaneCore(SR);
  c.message({ tempo: 120, bars, latencyMs, clickOn: false });
  return c;
}

// Run `frames`; synthAt(t) gives the synth-bus sample at transport frame t.
function run(c, frames, synthAt = () => 0, block = 128) {
  const L = new Float32Array(block), syn = new Float32Array(block), out = [];
  for (let done = 0; done < frames; done += block) {
    const n = Math.min(block, frames - done);
    for (let i = 0; i < n; i++) syn[i] = synthAt(c.t + i);
    c.process(syn, null, L, null, n);
    for (let i = 0; i < n; i++) out.push(L[i]);
  }
  return out;
}

test("loop length follows tempo and bars", () => {
  const c = make(2);
  assert.strictEqual(c.stepLen, 1000);
  assert.strictEqual(c.len, 32000);
});

test("tempo is locked once the tape has something on it", () => {
  const c = make(1);
  c.message({ cmd: "rec", on: true });
  run(c, 100, () => 0.5);
  c.message({ cmd: "rec", on: false });
  c.message({ tempo: 90 });
  assert.strictEqual(c.bpm, 120);
});

test("recording at 1× lands where it was played (no latency)", () => {
  const c = make(1);
  c.message({ armed: 2 });
  c.message({ cmd: "rec", on: true });
  run(c, 4000, (t) => (t === 1234 ? 1 : 0));
  assert.strictEqual(c.tracks[2].buf[1234], 1);
  assert.strictEqual(c.tracks[2].buf[1233], 0);
  assert.ok(c.tracks[2].used);
});

test("live input is written earlier by the output latency", () => {
  const c = make(1, 50); // 50 ms = 400 frames
  c.message({ cmd: "rec", on: true });
  run(c, 4000, (t) => (t === 2000 ? 1 : 0));
  assert.strictEqual(c.tracks[0].buf[1600], 1);
});

test("overdub adds, undo restores, undo again redoes", () => {
  const c = make(1);
  c.message({ cmd: "rec", on: true });
  run(c, 16000, () => 0.25);
  c.message({ cmd: "rec", on: false });
  run(c, 16000);                           // back to the top of the loop
  c.message({ cmd: "rec", on: true });
  run(c, 16000, () => 0.25);
  c.message({ cmd: "rec", on: false });
  assert.ok(Math.abs(c.tracks[0].buf[500] - 0.5) < 1e-6);
  c.message({ cmd: "undo" });
  assert.ok(Math.abs(c.tracks[0].buf[500] - 0.25) < 1e-6);
  c.message({ cmd: "undo" });
  assert.ok(Math.abs(c.tracks[0].buf[500] - 0.5) < 1e-6);
});

test("recording at 2× writes every tape frame exactly once per pass", () => {
  const c = make(1);
  c.message({ speed: 2 });
  c.message({ cmd: "rec", on: true });
  run(c, 8000, () => 0.1);                // 8000 frames at 2× = one full pass
  c.message({ cmd: "rec", on: false });
  const b = c.tracks[0].buf;
  for (const k of [0, 1, 2, 777, 15999]) assert.ok(Math.abs(b[k] - 0.1) < 1e-6, "frame " + k + " = " + b[k]);
});

test("reverse recording fills the tape backwards", () => {
  const c = make(1);
  c.message({ reverse: true });
  c.message({ cmd: "rec", on: true });
  run(c, 10, (t) => t + 1);
  assert.strictEqual(c.tracks[0].buf[15999], 1);
  assert.strictEqual(c.tracks[0].buf[15998], 2);
});

test("clear empties a track and can be undone", () => {
  const c = make(1);
  c.message({ cmd: "rec", on: true });
  run(c, 1000, () => 0.3);
  c.message({ cmd: "clear", track: 0 });
  assert.strictEqual(c.tracks[0].buf[10], 0);
  assert.ok(!c.tracks[0].used);
  c.message({ cmd: "undo" });
  assert.ok(c.tracks[0].used);
});

test("sequencer fires on its step and records on the grid", () => {
  const c = make(1, 50);
  c.message({ seq: { pad: 0, step: 4, on: true } });
  c.message({ cmd: "rec", on: true });
  run(c, 6000);
  const b = c.tracks[0].buf;
  // Kick starts at step 4 = frame 4000: silent before, sound right after (grid hits ignore latency).
  assert.strictEqual(b[3999], 0);
  let peak = 0; for (let k = 4000; k < 4400; k++) peak = Math.max(peak, Math.abs(b[k]));
  assert.ok(peak > 0.2, "kick peak " + peak);
});

test("drum sample is sliced across the pads", () => {
  const c = make(1);
  const smp = new Float32Array(800);
  for (let i = 0; i < 800; i++) smp[i] = Math.floor(i / 100) / 10; // slice k holds value k/10
  c.drumSample = smp; c.kit = "sample"; c.drumGain = 1;
  c.trigger(3, true);
  const L = new Float32Array(4);
  c.process(null, null, L, null, 1);
  assert.ok(Math.abs(L[0] - 0.3 * (1 - (4 / 27) * 0.09)) < 0.02, "slice 3 → " + L[0]);
});

test("sampling captures the mic and reports it", () => {
  const msgs = [];
  const c = new KasaneCore(SR, (m) => msgs.push(m));
  c.message({ cmd: "sampleStart", target: "synth", source: "mic" });
  const mic = new Float32Array(128).fill(0.5), L = new Float32Array(128);
  c.process(null, mic, L, null, 128);
  c.message({ cmd: "sampleStop" });
  const s = msgs.find((m) => m.type === "sample");
  assert.strictEqual(s.data.length, 128);
  assert.strictEqual(s.data[5], 0.5);
});
