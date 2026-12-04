const test = require("node:test");
const assert = require("node:assert");
const { LoopCore } = require("../loop-worklet.js");

// 8 kHz keeps the tests fast. 120 BPM → beat 4000 frames, 1 bar = 16000.
const SR = 8000;

function make(latencyMs = 0, bars = 1) {
  const core = new LoopCore(SR);
  core.message({ tempo: 120, bars, latencyMs, clickOn: false, clickGain: 0, monitor: 0 });
  return core;
}

// Run `frames` frames; inputAt(t) gives the mic sample for loop frame t.
function run(core, frames, inputAt = () => 0, block = 128) {
  const out = [new Float32Array(block), new Float32Array(block)];
  const inp = new Float32Array(block);
  const outAll = [];
  for (let done = 0; done < frames; done += block) {
    const n = Math.min(block, frames - done);
    for (let i = 0; i < n; i++) inp[i] = inputAt(core.t + i);
    core.process(inp, out, n);
    for (let i = 0; i < n; i++) outAll.push(out[0][i]);
  }
  return outAll;
}

test("loop length follows tempo and bars", () => {
  const c = make(0, 2);
  assert.strictEqual(c.beatLen, 4000);
  assert.strictEqual(c.len, 32000);
});

test("tapping an empty bank while stopped gives a one-bar count-in, then records one loop, then plays", () => {
  const c = make();
  c.message({ cmd: "tap", bank: 0 });
  assert.strictEqual(c.running, true);
  assert.strictEqual(c.t, -16000);
  assert.strictEqual(c.banks[0].state, "armed");
  assert.strictEqual(c.banks[0].recStart, 0);
  run(c, 16000, () => 0, 1);                  // exactly through the count-in
  assert.strictEqual(c.banks[0].state, "armed");
  run(c, 1, () => 0, 1);                      // first frame of bar 1
  assert.strictEqual(c.banks[0].state, "rec");
  run(c, 16000);
  assert.strictEqual(c.banks[0].state, "play");
});

test("latency compensation: a note sung on a beat lands on that beat", () => {
  const L = 25; // ms → 200 frames at 8 kHz
  const c = make(L);
  c.message({ cmd: "tap", bank: 0 });
  // The singer hears loop position 4000 (beat 2) and sings; the mic delivers it 200 frames later.
  const arrives = 4000 + 200;
  run(c, 16000 + 16000 + 400, (t) => (t === arrives ? 1 : 0));
  const buf = c.banks[0].buf;
  assert.strictEqual(buf[4000], 1);
  assert.strictEqual(buf.reduce((a, v) => a + Math.abs(v), 0), 1);
});

test("a recording started mid-loop waits for the next bar and still wraps to full length", () => {
  const c = make(0, 2);
  c.message({ cmd: "play" });
  run(c, 5000);                               // inside bar 1
  c.message({ cmd: "tap", bank: 1 });
  assert.strictEqual(c.banks[1].recStart, 16000);
  run(c, 11000 + 32000, (t) => (t === 20000 || t === 40000 ? 0.5 : 0));
  assert.strictEqual(c.banks[1].state, "play");
  assert.strictEqual(c.banks[1].buf[20000], 0.5);
  assert.strictEqual(c.banks[1].buf[40000 % 32000], 0.5);
});

test("recorded loop plays back on the following passes", () => {
  const c = make();
  c.message({ cmd: "tap", bank: 0 });
  const sig = (t) => (t >= 0 && t < 16000 ? 0.3 : 0);
  run(c, 16000 + 16000, sig);
  const out = run(c, 16000);
  // After the gain ramp, output is the recorded 0.3 (soft-clipped a hair).
  assert.ok(Math.abs(out[8000] - 0.3) < 0.01, out[8000]);
});

test("overdub layers on top and keeps going until tapped; undo restores", () => {
  const c = make();
  c.message({ cmd: "tap", bank: 0 });
  run(c, 32000, (t) => (t === 100 ? 0.25 : 0));
  assert.strictEqual(c.banks[0].state, "play");
  c.message({ cmd: "tap", bank: 0, action: "dub" });
  assert.strictEqual(c.banks[0].state, "dub");
  run(c, 16000 * 2, (t) => ((t % 16000) === 100 ? 0.25 : 0)); // two passes of overdub
  assert.strictEqual(c.banks[0].state, "dub");
  assert.strictEqual(c.banks[0].buf[100], 0.75);
  c.message({ cmd: "tap", bank: 0 });
  assert.strictEqual(c.banks[0].state, "play");
  c.message({ cmd: "tap", bank: 0, action: "undo" });
  assert.strictEqual(c.banks[0].buf[100], 0.25);
  c.message({ cmd: "tap", bank: 0, action: "undo" });   // redo
  assert.strictEqual(c.banks[0].buf[100], 0.75);
});

test("tap mutes and unmutes; clear empties; undo brings it back", () => {
  const c = make();
  c.message({ cmd: "tap", bank: 2 });
  run(c, 32000, () => 0.2);
  c.message({ cmd: "tap", bank: 2 });
  assert.strictEqual(c.banks[2].state, "mute");
  c.message({ cmd: "tap", bank: 2 });
  assert.strictEqual(c.banks[2].state, "play");
  c.message({ cmd: "tap", bank: 2, action: "clear" });
  assert.strictEqual(c.banks[2].state, "empty");
  c.message({ cmd: "tap", bank: 2, action: "undo" });
  assert.strictEqual(c.banks[2].state, "play");
  assert.ok(Math.abs(c.banks[2].buf[500] - 0.2) < 1e-6);
});

test("tempo is locked while any bank has a loop", () => {
  const c = make();
  c.message({ cmd: "tap", bank: 0 });
  run(c, 32000, () => 0.1);
  c.message({ tempo: 90, bars: 4 });
  assert.strictEqual(c.bpm, 120);
  c.message({ cmd: "tap", bank: 0, action: "clear" });
  c.message({ tempo: 90, bars: 4 });
  assert.strictEqual(c.bpm, 90);
  assert.strictEqual(c.bars, 4);
});

test("stop during a take drops it; tapping an armed bank cancels", () => {
  const c = make();
  c.message({ cmd: "tap", bank: 0 });
  c.message({ cmd: "tap", bank: 0 });
  assert.strictEqual(c.banks[0].state, "empty");
  c.message({ cmd: "tap", bank: 0 });
  run(c, 16000 + 4000, () => 0.1);
  assert.strictEqual(c.banks[0].state, "rec");
  c.message({ cmd: "stop" });
  assert.strictEqual(c.banks[0].state, "empty");
  assert.strictEqual(c.running, false);
});

test("output never exceeds ±1 with four loud loops stacked", () => {
  const c = make();
  for (let b = 0; b < 4; b++) {
    c.message({ cmd: "tap", bank: b });
  }
  const out = run(c, 16000 * 3, () => 0.9);
  assert.ok(out.every((v) => v <= 1 && v >= -1));
});
