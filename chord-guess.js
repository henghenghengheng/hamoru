// "Chord" mode for Hamoru: guess the chord that would harmonise the melody, like a pianist
// accompanying a singer, and give the harmony voices notes of that chord.
//  - Keeps the current chord while the sung note belongs to it (no chord change per note).
//  - A note outside the chord must be held ~0.2 s before the chord changes, so quick
//    passing notes don't flick the harmony.
//  - When choosing, prefers common chords (I, IV, V, vi), chords that fit the recent
//    melody, and natural next steps (V→I, IV→V, ii→V …).
"use strict";
const CHORDS = {
  // tones: semitones above the key's tonic (first = chord root); w: how common the chord is.
  major: [
    { name: "I",    tones: [0, 4, 7],   w: 1.0,  next: ["IV", "V", "vi", "ii"] },
    { name: "ii",   tones: [2, 5, 9],   w: 0.6,  next: ["V", "vii°"] },
    { name: "iii",  tones: [4, 7, 11],  w: 0.3,  next: ["vi", "IV"] },
    { name: "IV",   tones: [5, 9, 0],   w: 0.85, next: ["V", "I", "ii"] },
    { name: "V",    tones: [7, 11, 2],  w: 0.9,  next: ["I", "vi"] },
    { name: "vi",   tones: [9, 0, 4],   w: 0.6,  next: ["IV", "ii", "V"] },
    { name: "vii°", tones: [11, 2, 5],  w: 0.12, next: ["I"] }
  ],
  minor: [
    { name: "i",    tones: [0, 3, 7],   w: 1.0,  next: ["iv", "V", "VI", "VII"] },
    { name: "ii°",  tones: [2, 5, 8],   w: 0.25, next: ["V"] },
    { name: "III",  tones: [3, 7, 10],  w: 0.45, next: ["VI", "iv"] },
    { name: "iv",   tones: [5, 8, 0],   w: 0.8,  next: ["V", "i", "VII"] },
    { name: "V",    tones: [7, 11, 2],  w: 0.85, next: ["i", "VI"] },   // harmonic-minor V
    { name: "VI",   tones: [8, 0, 3],   w: 0.6,  next: ["iv", "VII", "ii°"] },
    { name: "VII",  tones: [10, 2, 5],  w: 0.5,  next: ["III", "i"] }
  ]
};
const PC_NAMES = ["C", "C♯", "D", "E♭", "E", "F", "F♯", "G", "A♭", "A", "B♭", "B"];
const pcOf = (n) => ((n % 12) + 12) % 12;

class ChordGuess {
  constructor({ hold = 0.2, memory = 2 } = {}) {
    Object.assign(this, { hold, memory });
    this.reset();
  }
  reset() { this.chord = null; this.hist = new Float32Array(12); this.pc = null; this.since = 0; this.t = null; }
  // pc: sung pitch class relative to C (0–11) or null; t: seconds; root: key tonic pc.
  update(pc, t, root, scale) {
    const dt = this.t === null ? 0 : Math.min(0.2, t - this.t);
    this.t = t;
    const decay = Math.exp(-dt / this.memory);
    for (let i = 0; i < 12; i++) this.hist[i] *= decay;
    if (pc === null) return this.chord;
    const rel = pcOf(pc - root);
    this.hist[rel] += dt;
    if (rel !== this.pc) { this.pc = rel; this.since = t; }
    const list = CHORDS[scale] || CHORDS.major;
    if (this.chord && (this.chord.tones.includes(rel) || t - this.since < this.hold)) return this.chord;
    let best = null, bestScore = -Infinity;
    for (const c of list) {
      if (!c.tones.includes(rel)) continue;
      let fit = 0, total = 0;
      for (let i = 0; i < 12; i++) { total += this.hist[i]; fit += this.hist[i] * (c.tones.includes(i) ? 1 : -0.6); }
      let score = c.w + (total > 0 ? 0.8 * fit / total : 0);
      if (this.chord && this.chord.next.includes(c.name)) score += 0.35;
      if (score > bestScore) { bestScore = score; best = c; }
    }
    this.chord = { ...best, root };
    return this.chord;
  }
  // Chord tones as absolute pitch classes, and a display name like "Am (vi)".
  pcs() { return this.chord ? this.chord.tones.map((x) => pcOf(x + this.chord.root)) : []; }
  label() {
    if (!this.chord) return "—";
    const c = this.chord, r = PC_NAMES[pcOf(c.tones[0] + c.root)];
    const third = pcOf(c.tones[1] - c.tones[0]), fifth = pcOf(c.tones[2] - c.tones[0]);
    const q = fifth === 6 ? "dim" : third === 3 ? "m" : "";
    return r + q + " (" + c.name + ")";
  }
}

// Pick the harmony notes (MIDI) around melody note m (integer MIDI) from the chord's pitch
// classes. Order = finger order: above, below, bass (root), second below, second above.
// Voices stay at least 3 semitones apart so nothing rubs.
function chordVoicing(m, pcs, rootPc) {
  const isTone = (n) => pcs.includes(pcOf(n));
  const up = (from, gap) => { for (let n = from + gap; n < from + gap + 12; n++) if (isTone(n)) return n; return from + 12; };
  const down = (from, gap) => { for (let n = from - gap; n > from - gap - 12; n--) if (isTone(n)) return n; return from - 12; };
  const above1 = up(m, 3), below1 = down(m, 3), below2 = down(below1, 3), above2 = up(above1, 3);
  let bass = m - 8;
  while (pcOf(bass) !== rootPc) bass--;
  if (bass >= below2) bass -= 12; // keep the bass under the other voices
  if (m - bass > 21) bass += 12;  // …but not so low the shift sounds unnatural
  return [above1, below1, bass, below2, above2];
}

if (typeof module !== "undefined") module.exports = { ChordGuess, chordVoicing, CHORDS };
