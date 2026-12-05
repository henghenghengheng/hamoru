// Microphone choice for Hamoru pages (index.html, latency.html).
// iOS picks the input itself (AirPods connected → AirPods mic). This lets the singer
// choose, e.g. the iPhone's own mic while listening on AirPods. The choice is saved
// per browser. Browsers only reveal mic names after mic permission, so the list fills
// in after Start.
"use strict";
const MicChoice = {
  KEY: "hamoru.mic",
  RAW: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },

  saved() {
    try { return JSON.parse(localStorage.getItem(this.KEY)) || null; } catch (e) { return null; }
  },
  save(dev) {
    try {
      if (dev) localStorage.setItem(this.KEY, JSON.stringify({ id: dev.deviceId, label: dev.label }));
      else localStorage.removeItem(this.KEY);
    } catch (e) {}
  },

  // getUserMedia with the saved mic; if that mic is gone, fall back to the default.
  // echo: true turns on the phone's echo cancellation (Speaker mode): the same processing
  // video calls use so the speaker doesn't feed back into the mic. Costs delay and quality.
  async getStream(video, { echo = false } = {}) {
    const raw = { ...this.RAW, echoCancellation: !!echo };
    const s = this.saved();
    if (s && s.id) {
      try {
        return await navigator.mediaDevices.getUserMedia({ audio: { ...raw, deviceId: { exact: s.id } }, video: video || false });
      } catch (e) {
        if (e.name !== "OverconstrainedError" && e.name !== "NotFoundError") throw e;
      }
    }
    return navigator.mediaDevices.getUserMedia({ audio: raw, video: video || false });
  },

  async list() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return [];
    const all = await navigator.mediaDevices.enumerateDevices();
    // Skip Chrome's "default"/"communications" aliases; they duplicate a real device.
    return all.filter((d) => d.kind === "audioinput" && d.deviceId && d.deviceId !== "default" && d.deviceId !== "communications");
  },

  // Wire a <select> to the choice. getTrack() returns the live mic track (or null before Start);
  // onPick(stream) is called with a fresh audio-only stream when the singer switches mics.
  attach(select, { getTrack, onPick, show, echo = () => false }) {
    const refresh = async () => {
      const devs = await this.list().catch(() => []);
      const track = getTrack();
      const current = track ? track.getSettings?.().deviceId : null;
      const saved = this.saved();
      select.innerHTML = "";
      select.add(new Option("Auto (phone decides)", ""));
      devs.forEach((d, i) => select.add(new Option(d.label || "Microphone " + (i + 1), d.deviceId)));
      select.value = saved && devs.some((d) => d.deviceId === saved.id) ? saved.id : "";
      if (show) show(track ? track.label : null, current);
    };
    select.addEventListener("change", async () => {
      const devs = await this.list().catch(() => []);
      this.save(devs.find((d) => d.deviceId === select.value) || null);
      if (!getTrack()) { refresh(); return; } // not started yet: used at Start
      try { await onPick(await this.getStream(false, { echo: echo() })); }
      catch (e) { if (show) show("Couldn’t switch: " + (e.message || e)); }
      refresh();
    });
    if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
      navigator.mediaDevices.addEventListener("devicechange", refresh);
    }
    refresh();
    return refresh;
  }
};

// Automatic mic level: like an engineer riding the input fader. With the browser's own
// processing off (it adds delay), the iPhone mic comes in quiet. Feed this the peak of each
// block measured AFTER the gain; it returns the gain to use next. Rises slowly (~1 s), backs
// off fast near clipping, and holds still in silence so the noise floor isn't pumped up.
class AutoLevel {
  constructor({ target = 0.5, min = 0.5, max = 16, gate = 0.004 } = {}) {
    Object.assign(this, { target, min, max, gate });
    this.gain = 1;
    this.env = 0; // peak envelope of the raw (un-boosted) mic
  }
  update(peak) {
    const raw = peak / this.gain;
    if (peak > 0.9) {
      this.gain = Math.max(this.min, this.gain * 0.7);
      this.env = Math.max(this.env, raw);
      return this.gain;
    }
    this.env = Math.max(raw, this.env * 0.985);
    if (this.env < this.gate) return this.gain;
    const want = Math.min(this.max, Math.max(this.min, this.target / this.env));
    // Only turn up while someone is actually singing (this block near the recent peak);
    // otherwise the fading envelope between phrases would slowly boost the room noise.
    const singing = raw > this.env * 0.5;
    if (want < this.gain) this.gain += (want - this.gain) * 0.25;
    else if (singing) this.gain += (want - this.gain) * 0.03;
    return this.gain;
  }
  get db() { return 20 * Math.log10(this.gain); }
}

if (typeof module !== "undefined") module.exports = { MicChoice, AutoLevel };
