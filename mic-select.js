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
  async getStream(video) {
    const s = this.saved();
    if (s && s.id) {
      try {
        return await navigator.mediaDevices.getUserMedia({ audio: { ...this.RAW, deviceId: { exact: s.id } }, video: video || false });
      } catch (e) {
        if (e.name !== "OverconstrainedError" && e.name !== "NotFoundError") throw e;
      }
    }
    return navigator.mediaDevices.getUserMedia({ audio: { ...this.RAW }, video: video || false });
  },

  async list() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return [];
    const all = await navigator.mediaDevices.enumerateDevices();
    // Skip Chrome's "default"/"communications" aliases; they duplicate a real device.
    return all.filter((d) => d.kind === "audioinput" && d.deviceId && d.deviceId !== "default" && d.deviceId !== "communications");
  },

  // Wire a <select> to the choice. getTrack() returns the live mic track (or null before Start);
  // onPick(stream) is called with a fresh audio-only stream when the singer switches mics.
  attach(select, { getTrack, onPick, show }) {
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
      try { await onPick(await this.getStream(false)); }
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
