// Steadier "snap to key" harmonies for Hamoru (index.html).
// The old way retuned every harmony to the exact scale note ~30 times a second, so the
// harmonies were pitch-corrected flat (no vibrato) and flicked between notes whenever the
// pitch tracker wobbled. NoteFollow instead:
//  - holds the current scale note until the singer is clearly on another one (hysteresis)
//    and has stayed there for a couple of readings (rejects tracker glitches);
//  - measures the shift against a SLOW average of the sung pitch, so the singer's own
//    vibrato and scoops pass through to the harmonies, while slow drift is still corrected.
"use strict";
function scaleNoteAt(index, root, scale) {
  const oct = Math.floor(index / 7);
  const deg = ((index % 7) + 7) % 7;
  return root + oct * 12 + scale[deg];
}
function nearestIndex(midi, root, scale) {
  const guess = Math.round(((midi - root) / 12) * 7);
  let best = guess, bestErr = Infinity;
  for (let i = guess - 3; i <= guess + 3; i++) {
    const err = Math.abs(scaleNoteAt(i, root, scale) - midi);
    if (err < bestErr) { bestErr = err; best = i; }
  }
  return best;
}
class NoteFollow {
  // hyst: semitones past the halfway point before switching note; confirm: readings in a
  // row needed to switch; slow: how fast the centre follows the voice (per reading, ~30/s).
  constructor({ hyst = 0.2, confirm = 2, slow = 0.12 } = {}) {
    Object.assign(this, { hyst, confirm, slow });
    this.reset();
  }
  reset() { this.idx = null; this.centre = null; this.cand = null; this.count = 0; }
  // midi: sung pitch (fractional MIDI) or null when no pitch. Returns true if a note is held.
  update(midi, root, scale) {
    if (midi === null || !isFinite(midi)) return this.idx !== null;
    const cand = nearestIndex(midi, root, scale);
    if (this.idx === null) { this.idx = cand; this.centre = midi; return true; }
    if (cand === this.idx) {
      this.count = 0;
      this.centre += (midi - this.centre) * this.slow;
      return true;
    }
    const dHeld = Math.abs(midi - scaleNoteAt(this.idx, root, scale));
    const dCand = Math.abs(midi - scaleNoteAt(cand, root, scale));
    if (dHeld - dCand > 2 * this.hyst) {
      this.count = cand === this.cand ? this.count + 1 : 1;
      this.cand = cand;
      if (this.count >= this.confirm) { this.idx = cand; this.centre = midi; this.count = 0; }
    } else {
      this.count = 0; // in the dead zone: keep the held note and leave the centre alone
    }
    return true;
  }
  // Semitones to shift the live voice for a harmony `steps` scale degrees away.
  shift(steps, root, scale) {
    return scaleNoteAt(this.idx + steps, root, scale) - this.centre;
  }
}
if (typeof module !== "undefined") module.exports = { NoteFollow, scaleNoteAt, nearestIndex };
