// Tests the harmoniser DSP that lives inside index.html (it is shipped as a worklet string).
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
const src = html.slice(html.indexOf("const DSP_SRC = `") + 17, html.indexOf("`;\nconst WORKLET_CODE"));
const HarmonyDSP = new Function(src + "; return HarmonyDSP;")();
const SR = 48000;

// A voice-like test signal: a pulse train at f0 through two resonances (formants).
function voice(f0, seconds, formants = [700, 1200]) {
  const n = Math.round(SR * seconds), x = new Float32Array(n);
  const res = formants.map((f) => {
    const r = 0.995, w = 2 * Math.PI * f / SR;
    return { a1: 2 * r * Math.cos(w), a2: -r * r, y1: 0, y2: 0 };
  });
  let ph = 0;
  for (let i = 0; i < n; i++) {
    ph += f0 / SR;
    let e = 0;
    if (ph >= 1) { ph -= 1; e = 1; }
    let out = 0;
    for (const q of res) { const y = e + q.a1 * q.y1 + q.a2 * q.y2; q.y2 = q.y1; q.y1 = y; out += y; }
    x[i] = out * 0.01;
  }
  return x;
}
function run(dsp, x, f0) {
  const out = new Float32Array(x.length), L = new Float32Array(128), R = new Float32Array(128);
  for (let b = 0; b + 128 <= x.length; b += 128) {
    if (b % 1600 === 0) dsp.onMessage({ f0 }); // the main thread sends pitch ~30×/s
    dsp.process(x.subarray(b, b + 128), L, R);
    out.set(L, b);
  }
  return out;
}
function oneVoice(algo, semi) {
  const d = new HarmonyDSP(SR);
  d.onMessage({ algo, dry: 0, wet: 0, voices: [0, 1, 2, 3, 4].map((i) => ({ semi: i ? 0 : semi, gain: i ? 0 : 1, pan: 0 })) });
  d.voices[0].cents = 0; d.humanise = () => {}; d.voices.forEach((v) => (v.hum = 1, v.wobG = 1));
  return d;
}
// Strongest period by autocorrelation (Hz) over the last half second.
function pitchOf(y) {
  const a = y.subarray(y.length - SR / 2);
  let best = 0, bestLag = 0;
  for (let lag = Math.round(SR / 1000); lag < SR / 70; lag++) {
    let s = 0;
    for (let i = 0; i + lag < a.length; i += 2) s += a[i] * a[i + lag];
    if (s > best) { best = s; bestLag = lag; }
  }
  return SR / bestLag;
}
// Spectral centroid of the last half second (rough "brightness"/formant position).
function centroid(y) {
  const a = y.subarray(y.length - 8192), N = 8192;
  let num = 0, den = 0;
  for (let k = 4; k < 600; k++) {
    let re = 0, im = 0;
    for (let i = 0; i < N; i += 2) { const w = (2 * Math.PI * k * i) / N; re += a[i] * Math.cos(w); im -= a[i] * Math.sin(w); }
    const m = Math.hypot(re, im); num += m * (k * SR / N); den += m;
  }
  return num / den;
}

test("PSOLA shifts a sung 200 Hz up a major 3rd to ~252 Hz", () => {
  const y = run(oneVoice("psola", 4), voice(200, 1.5), 200);
  const f = pitchOf(y);
  assert.ok(Math.abs(1200 * Math.log2(f / (200 * 2 ** (4 / 12)))) < 25, "got " + f.toFixed(1));
});

test("PSOLA shifts an octave down to ~100 Hz", () => {
  const y = run(oneVoice("psola", -12), voice(200, 1.5), 200);
  const f = pitchOf(y);
  assert.ok(Math.abs(1200 * Math.log2(f / 100)) < 25, "got " + f.toFixed(1));
});

test("PSOLA keeps the formants: octave up is far less 'chipmunk' than the classic shifter", () => {
  const x = voice(200, 1.5);
  const c0 = centroid(run(oneVoice("psola", 0), x, 200));
  const cP = centroid(run(oneVoice("psola", 12), x, 200));
  const cC = centroid(run(oneVoice("classic", 12), x, 200));
  // Classic resamples: the whole spectrum (formants) moves up ~2×. PSOLA should stay close.
  assert.ok(cP / c0 < 1.3, "psola centroid ratio " + (cP / c0).toFixed(2));
  assert.ok(cC / c0 > cP / c0 + 0.2, "classic " + (cC / c0).toFixed(2) + " vs psola " + (cP / c0).toFixed(2));
});

test("no NaN/Inf with silence, no pitch and pitch glitches", () => {
  const d = oneVoice("psola", 7);
  const x = new Float32Array(SR); x.set(voice(220, 0.5), SR / 4);
  const L = new Float32Array(128), R = new Float32Array(128);
  for (let b = 0; b + 128 <= x.length; b += 128) {
    d.onMessage({ f0: [-1, 220, 440, 110, 0, 220][(b / 128) % 6] });
    d.process(x.subarray(b, b + 128), L, R);
    for (const v of L) assert.ok(Number.isFinite(v));
  }
});
