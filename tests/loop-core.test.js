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

// ---------- Auto-align ----------
// A sung-ish note: 25 ms swell into a decaying 220 Hz tone, starting at frame `at`.
function noteAt(starts) {
  return (t) => {
    for (const s of starts) {
      const k = t - s;
      if (k >= 0 && k < 0.25 * SR) {
        const env = Math.min(1, k / (0.025 * SR)) * Math.exp(-k / (0.15 * SR));
        return 0.5 * env * Math.sin(2 * Math.PI * 220 * k / SR);
      }
    }
    return 0;
  };
}
function recordTake(c, inputAt) {
  const msgs = [];
  c.emit = (m) => { if (m.type === "align") msgs.push(m); };
  c.message({ cmd: "tap", bank: 0 });
  run(c, 16000 + 16000 + 200, inputAt);   // count-in + one bar + a little
  return msgs;
}

test("auto-align: a take sung consistently 40 ms late is pulled back onto the beat", () => {
  const c = make(0);
  const late = 0.04 * SR;                 // 320 frames
  const grid = [0, 2000, 4000, 6000, 8000, 10000, 12000, 14000].map((g) => g + late);
  const msgs = recordTake(c, noteAt(grid));
  assert.strictEqual(msgs.length, 1);
  assert.ok(msgs[0].applied, JSON.stringify(msgs[0]));
  assert.ok(Math.abs(msgs[0].offsetMs - 40) <= 8, "offset " + msgs[0].offsetMs);
  assert.ok(Math.abs(c.banks[0].shift - late) <= 64);
  // Half the error is learned for the next take.
  assert.ok(Math.abs(c.latency - late / 2) <= 32, "latency " + c.latency);
});

test("auto-align: a take sung early is pushed later", () => {
  const c = make(0);
  const early = 0.03 * SR;
  const grid = [4000, 6000, 8000, 10000, 12000, 14000, 16000 - 240].map((g) => g - early).concat([2000 - early]);
  const msgs = recordTake(c, noteAt(grid));
  assert.ok(msgs[0].applied);
  assert.ok(Math.abs(msgs[0].offsetMs + 30) <= 8, "offset " + msgs[0].offsetMs);
});

test("auto-align: a take already on the beat is left alone", () => {
  const c = make(0);
  const msgs = recordTake(c, noteAt([0, 4000, 6000, 8000, 12000, 14000]));
  assert.strictEqual(msgs[0].applied, false);
  assert.strictEqual(c.banks[0].shift, 0);
});

test("auto-align: notes scattered off the grid are left alone", () => {
  const c = make(0);
  const msgs = recordTake(c, noteAt([300, 2900, 4600, 7700, 9100, 12500, 15100]));
  assert.strictEqual(msgs[0].applied, false);
  assert.strictEqual(c.banks[0].shift, 0);
});

test("auto-align: one long held note is left alone", () => {
  const c = make(0);
  const msgs = recordTake(c, (t) => (t >= 500 ? 0.3 * Math.sin(2 * Math.PI * 220 * t / SR) : 0));
  assert.strictEqual(msgs[0].applied, false);
});

test("auto-align: playback puts the late notes on the beat; undo/redo keep their own alignment", () => {
  const c = make(0);
  const late = 0.04 * SR;
  c.message({ autoAlign: true });
  recordTake(c, noteAt([0, 2000, 4000, 6000, 8000, 10000, 12000, 14000].map((g) => g + late)));
  run(c, 16000 - (c.t % 16000));          // to the next loop start
  const out = run(c, 16000);
  const firstLoud = out.findIndex((v) => Math.abs(v) > 0.05);
  assert.ok(firstLoud < 120, "first note at " + firstLoud + " (was " + late + " late)");
  const shifted = c.banks[0].shift;
  c.message({ cmd: "tap", bank: 0, action: "clear" });
  assert.strictEqual(c.banks[0].shift, 0);
  c.message({ cmd: "tap", bank: 0, action: "undo" });
  assert.strictEqual(c.banks[0].shift, shifted);
});

test("auto-align can be switched off", () => {
  const c = make(0);
  c.message({ autoAlign: false });
  const msgs = recordTake(c, noteAt([0, 2000, 4000, 6000, 8000, 10000, 12000, 14000].map((g) => g + 320)));
  assert.strictEqual(msgs[0].applied, false);
  assert.strictEqual(c.banks[0].shift, 0);
});

// ---------- Clap check (Speaker mode) ----------
function clapAt(starts) {
  return (t) => {
    for (const s of starts) {
      const k = t - s;
      if (k >= 0 && k < 0.04 * SR) return 0.6 * Math.exp(-k / (0.008 * SR)) * Math.sin(k * 1.7);
    }
    return 0;
  };
}
function runCalib(c, inputAt) {
  let res = null;
  c.emit = (m) => { if (m.type === "calib") res = m; };
  c.message({ cmd: "calibrate" });
  const beat = c.cal.beat;
  const out = [new Float32Array(64), new Float32Array(64)], inp = new Float32Array(64);
  let t = 0, clicksHeard = 0;
  while (c.cal) {
    for (let i = 0; i < 64; i++) inp[i] = inputAt(t + i);
    c.process(inp, out, 64);
    t += 64;
  }
  return { res, beat };
}

test("clap check: claps 180 ms after each click give 180 ms latency", () => {
  const c = make(0);
  const beat = Math.round(SR * 60 / 80);
  const jitter = [0, 10, -12, 6, -4, 14, -8, 3];
  const claps = jitter.map((j, k) => k * beat + Math.round((0.18 + j / 1000) * SR));
  const { res } = runCalib(c, clapAt(claps));
  assert.ok(res && res.ok, JSON.stringify(res));
  assert.ok(Math.abs(res.latencyMs - 180) <= 10, "got " + res.latencyMs);
  assert.ok(Math.abs(c.latency - 0.18 * SR) <= 0.01 * SR);
});

test("clap check: silence or uneven claps fail and leave latency alone", () => {
  const c = make(50);
  const before = c.latency;
  assert.strictEqual(runCalib(c, () => 0).res.ok, false);
  const beat = Math.round(SR * 60 / 80);
  const wild = [0, 1, 2, 3, 4, 5, 6, 7].map((k) => k * beat + Math.round([0.02, 0.3, 0.05, 0.25, 0.1, 0.32, 0.0, 0.2][k] * SR));
  assert.strictEqual(runCalib(c, clapAt(wild)).res.ok, false);
  assert.strictEqual(c.latency, before);
});

test("clap check plays clicks, ignores bank taps while running, and won't start mid-song", () => {
  const c = make(0);
  c.message({ cmd: "calibrate" });
  c.message({ cmd: "tap", bank: 0 });
  assert.strictEqual(c.banks[0].state, "empty");
  const out = run(c, 400);
  assert.ok(out.some((v) => Math.abs(v) > 0.05), "first click is audible");
  c.cal = null;
  c.message({ cmd: "tap", bank: 0 });     // now running
  c.message({ cmd: "calibrate" });
  assert.strictEqual(c.cal, null);
});
