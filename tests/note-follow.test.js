const test = require("node:test");
const assert = require("node:assert");
const { NoteFollow } = require("../note-follow.js");
const MAJ = [0, 2, 4, 5, 7, 9, 11], C = 0;
const feed = (nf, midi, n = 1) => { for (let i = 0; i < n; i++) nf.update(midi, C, MAJ); };

test("sung E4 in C major: a 3rd above is G4", () => {
  const nf = new NoteFollow(); feed(nf, 64, 5);
  assert.strictEqual(Math.round(64 + nf.shift(2, C, MAJ)), 67);
});

test("vibrato passes through: the shift barely moves with a ±0.3 semitone wobble", () => {
  const nf = new NoteFollow(); feed(nf, 64, 30);
  const shifts = [];
  for (let i = 0; i < 60; i++) { nf.update(64 + 0.3 * Math.sin(i / 2), C, MAJ); shifts.push(nf.shift(2, C, MAJ)); }
  const spread = Math.max(...shifts) - Math.min(...shifts);
  assert.ok(spread < 0.25, "shift spread " + spread); // old method: 0.6 (fully cancelled vibrato)
});

test("one-reading tracker glitch (octave jump) is ignored", () => {
  const nf = new NoteFollow(); feed(nf, 64, 10);
  const before = nf.shift(2, C, MAJ);
  feed(nf, 76, 1); feed(nf, 64, 1);
  assert.strictEqual(nf.idx, 37); // E4: 5 octaves × 7 + degree 2
  assert.ok(Math.abs(nf.shift(2, C, MAJ) - before) < 0.01);
});

test("a real note change is followed after two readings", () => {
  const nf = new NoteFollow(); feed(nf, 64, 10);
  feed(nf, 67, 2);
  assert.strictEqual(Math.round(67 + nf.shift(2, C, MAJ)), 71); // G → B
});

test("hovering between E and F does not flick", () => {
  const nf = new NoteFollow(); feed(nf, 64, 10);
  const seen = new Set();
  for (let i = 0; i < 40; i++) { nf.update(64.5 + 0.1 * Math.sin(i), C, MAJ); seen.add(nf.idx); }
  assert.strictEqual(seen.size, 1);
});

test("no pitch keeps the held note", () => {
  const nf = new NoteFollow(); feed(nf, 64, 5);
  feed(nf, null, 10);
  assert.strictEqual(nf.idx, 37);
});
