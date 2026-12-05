const test = require("node:test");
const assert = require("node:assert");
const { AutoLevel } = require("../mic-select.js");

// Simulate blocks at ~30 per second: the mic's raw peak, boosted by the current gain.
function run(al, rawPeak, seconds) {
  for (let i = 0; i < seconds * 30; i++) al.update(Math.min(1, rawPeak * al.gain));
  return al.gain;
}

test("a quiet mic is brought up towards the target within a few seconds", () => {
  const al = new AutoLevel();
  const g = run(al, 0.05, 4); // quiet phone mic: peaks around -26 dBFS
  assert.ok(g > 8 && g <= 10.5, "gain " + g);
  assert.ok(Math.abs(0.05 * g - 0.5) < 0.1);
});

test("never boosts beyond the maximum", () => {
  const al = new AutoLevel();
  assert.ok(run(al, 0.006, 20) <= 16);
});

test("a loud mic is turned down and stays out of clipping", () => {
  const al = new AutoLevel();
  run(al, 0.95, 2);
  assert.ok(al.gain * 0.95 < 0.9, "gain " + al.gain);
  assert.ok(al.gain >= 0.5);
});

test("an already-good mic (EarPods) is left about where it is", () => {
  const al = new AutoLevel();
  const g = run(al, 0.45, 5);
  assert.ok(g > 0.95 && g < 1.25, "gain " + g);
});

test("silence holds the gain instead of pumping up the noise", () => {
  const al = new AutoLevel();
  const sung = run(al, 0.1, 4);
  const after = run(al, 0.001, 5); // stop singing: only room noise
  assert.ok(Math.abs(after - sung) < 0.5, sung + " → " + after);
});
