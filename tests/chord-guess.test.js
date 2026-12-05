const test = require("node:test");
const assert = require("node:assert");
const { ChordGuess, chordVoicing } = require("../chord-guess.js");

// Sing a list of [pitch class, seconds] at 30 readings/s; return the chord label after each note.
function sing(cg, notes, root = 0, scale = "major") {
  let t = cg.t ?? 0; const out = [];
  for (const [pc, sec] of notes) {
    for (let i = 0; i < Math.round(sec * 30); i++) { t += 1 / 30; cg.update(pc, t, root, scale); }
    out.push(cg.chord && cg.chord.name);
  }
  return out;
}

test("C–E–G in C major is harmonised with I", () => {
  const cg = new ChordGuess();
  assert.deepStrictEqual(sing(cg, [[0, .5], [4, .5], [7, .5]]), ["I", "I", "I"]);
});

test("moving to F then A changes to IV, and holds IV while the melody stays in it", () => {
  const cg = new ChordGuess();
  assert.deepStrictEqual(sing(cg, [[0, .5], [4, .5], [5, .6], [9, .5], [0, .5]]).slice(2), ["IV", "IV", "IV"]);
});

test("a B after a C chord goes to V (B is in V and iii; V is far more likely)", () => {
  const cg = new ChordGuess();
  assert.strictEqual(sing(cg, [[0, .5], [4, .5], [11, .6]]).at(-1), "V");
});

test("a quick passing note does not change the chord", () => {
  const cg = new ChordGuess();
  assert.deepStrictEqual(sing(cg, [[4, .5], [2, .1], [0, .5]]), ["I", "I", "I"]);
});

test("in A minor, A is harmonised with i and G♯ territory (E, B) with V", () => {
  const cg = new ChordGuess();
  assert.deepStrictEqual(sing(cg, [[9, .5], [0, .5], [11, .6]], 9, "minor"), ["i", "i", "V"]);
  assert.strictEqual(cg.label(), "E (V)");
});

test("voicing: melody E4 over C major → G4 above, C4 below, C3 bass, G3, C5", () => {
  const v = chordVoicing(64, [0, 4, 7], 0);
  assert.deepStrictEqual(v, [67, 60, 48, 55, 72]);
});

test("voicing keeps voices at least 3 semitones apart and the bass lowest", () => {
  for (let m = 55; m <= 76; m++) {
    const v = chordVoicing(m, [7, 11, 2], 7);
    assert.ok(v[0] - m >= 3 && m - v[1] >= 3 && v[1] - v[3] >= 3 && v[4] - v[0] >= 3, "m=" + m + " " + v);
    assert.ok(v[2] < v[3] && m - v[2] <= 21, "bass m=" + m + " " + v);
  }
});
