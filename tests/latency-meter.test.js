// Run with:  node --test web/tests
const test = require("node:test");
const assert = require("node:assert");
const { LatencyMeter } = require("../latency-worklet.js");

// Simulated loopback: whatever the meter outputs comes back on its input `delay` frames
// later, scaled by `gain`, plus optional noise. Returns the events it reported.
function simulate({ delay, block, connected = true, gain = 0.3, noise = 0, seconds = 3, sampleRate = 48000 }) {
  const meter = new LatencyMeter(sampleRate);
  const total = Math.round(sampleRate * seconds);
  const sent = new Float32Array(total + block);
  const input = new Float32Array(block);
  const output = new Float32Array(block);
  let seed = 12345;
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) * 2 - 1;
  const events = [];
  for (let start = 0; start < total; start += block) {
    for (let i = 0; i < block; i++) {
      const src = start + i - delay;
      input[i] = (connected && src >= 0 ? sent[src] * gain : 0) + noise * rand();
    }
    const ev = meter.process(input, output, block);
    sent.set(output, start);
    if (ev) events.push(ev);
  }
  return events;
}

for (const block of [128, 256, 512, 1024]) {
  test(`measures the exact delay with ${block}-frame blocks`, () => {
    const events = simulate({ delay: 1517, block });
    const frames = events.filter((e) => e.type === "latency").map((e) => e.frames);
    assert.ok(frames.length >= 4, `only ${frames.length} measurements`);
    assert.deepStrictEqual([...new Set(frames)], [1517]);
  });
}

test("still exact with background noise", () => {
  const events = simulate({ delay: 700, block: 128, noise: 0.005 });
  const frames = events.filter((e) => e.type === "latency").map((e) => e.frames);
  assert.ok(frames.length >= 4);
  assert.ok(frames.every((f) => f === 700), JSON.stringify(frames));
});

test("reports missed pings when nothing comes back", () => {
  const events = simulate({ delay: 700, block: 128, connected: false, noise: 0.002 });
  assert.ok(events.length >= 4);
  assert.ok(events.every((e) => e.type === "missed"), JSON.stringify(events));
});

test("outputs silence between pings", () => {
  const meter = new LatencyMeter(48000);
  const out = new Float32Array(128);
  meter.process(new Float32Array(128), out, 128);
  assert.ok(out.every((v) => v === 0));
});
