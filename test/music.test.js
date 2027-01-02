"use strict";
// Runs music.js against a tiny fake browser (fake Audio, document and localStorage).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const CODE = fs.readFileSync(path.join(__dirname, "..", "music.js"), "utf8");
const tick = () => new Promise((r) => setImmediate(r));

function makeBrowser({ autoplayBlocked = false, missing = [], savedOff = false } = {}) {
  const store = savedOff ? { km_music_off: "1" } : {};
  const docHandlers = {};
  const made = [];
  const played = []; // src of every track that actually started

  class FakeAudio {
    constructor() { this.handlers = {}; this.paused = true; this.volume = 1; this.src = ""; FakeAudio.last = this; }
    addEventListener(n, f) { (this.handlers[n] = this.handlers[n] || []).push(f); }
    emit(n) { (this.handlers[n] || []).forEach((f) => f()); }
    pause() { if (!this.paused) { this.paused = true; this.emit("pause"); } }
    play() {
      if (missing.some((m) => this.src.endsWith(m))) { setImmediate(() => this.emit("error")); return Promise.resolve(); }
      if (FakeAudio.blocked) { const e = new Error("blocked"); e.name = "NotAllowedError"; return Promise.reject(e); }
      this.paused = false; played.push(this.src); this.emit("playing"); return Promise.resolve();
    }
  }
  FakeAudio.blocked = autoplayBlocked;

  const el = () => {
    const e = { style: {}, handlers: {}, attrs: {}, textContent: "", removed: false,
      addEventListener(n, f) { this.handlers[n] = f; }, setAttribute(k, v) { this.attrs[k] = v; },
      remove() { this.removed = true; }, contains(x) { return x === this; } };
    made.push(e); return e;
  };
  const document = {
    hidden: false,
    body: { appendChild() {} },
    createElement: el,
    addEventListener(n, f) { (docHandlers[n] = docHandlers[n] || new Set()).add(f); },
    removeEventListener(n, f) { if (docHandlers[n]) docHandlers[n].delete(f); },
  };
  const fire = (n, target) => (docHandlers[n] ? [...docHandlers[n]] : []).forEach((f) => f({ target }));
  const sandbox = {
    Audio: FakeAudio, document, console,
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
  };
  vm.runInNewContext(CODE, sandbox);
  return { audio: () => FakeAudio.last, button: () => made[0], store, played, fire, document, FakeAudio, listeners: (n) => (docHandlers[n] ? docHandlers[n].size : 0) };
}

test("starts the first song at medium volume when the browser allows autoplay", async () => {
  const b = makeBrowser();
  await tick();
  assert.equal(b.audio().volume, 0.5);
  assert.deepEqual(b.played, ["music/song1.mp3"]);
  assert.equal(b.button().textContent, "🔊");
});

test("plays the songs one after another and starts again from the first (endless loop)", async () => {
  const b = makeBrowser();
  await tick();
  const order = [];
  for (let i = 0; i < 7; i++) { order.push(b.audio().src); b.audio().paused = true; b.audio().emit("ended"); await tick(); }
  assert.deepEqual(order, ["music/song1.mp3", "music/song2.mp3", "music/song3.mp3", "music/song1.mp3", "music/song2.mp3", "music/song3.mp3", "music/song1.mp3"]);
});

test("when the browser blocks autoplay, the first tap anywhere starts the music", async () => {
  const b = makeBrowser({ autoplayBlocked: true });
  await tick();
  assert.equal(b.played.length, 0, "nothing plays before a tap");
  assert.equal(b.button().textContent, "🔇");
  assert.equal(b.listeners("click"), 1);
  b.FakeAudio.blocked = false; // after a tap the browser allows sound
  b.fire("click", {});
  await tick();
  assert.deepEqual(b.played, ["music/song1.mp3"]);
  assert.equal(b.listeners("click"), 0, "waiting listeners are removed once it plays");
  assert.equal(b.button().textContent, "🔊");
});

test("the mute button switches music off and on, and remembers the choice", async () => {
  const b = makeBrowser();
  await tick();
  b.button().handlers.click();
  assert.equal(b.audio().paused, true);
  assert.equal(b.button().textContent, "🔇");
  assert.equal(b.store.km_music_off, "1");
  b.button().handlers.click();
  await tick();
  assert.equal(b.audio().paused, false);
  assert.equal(b.store.km_music_off, "0");
  assert.equal(b.button().textContent, "🔊");
});

test("a visitor who switched it off earlier hears nothing on the next visit (button stays)", async () => {
  const b = makeBrowser({ savedOff: true });
  await tick();
  assert.equal(b.played.length, 0);
  assert.equal(b.button().textContent, "🔇");
  b.button().handlers.click(); // turns it on
  await tick();
  assert.equal(b.played.length, 1);
});

test("tapping the button while autoplay is blocked does not start and stop at once", async () => {
  const b = makeBrowser({ autoplayBlocked: true });
  await tick();
  b.FakeAudio.blocked = false;
  b.fire("click", b.button()); // the global tap handler must ignore taps on the button itself
  assert.equal(b.played.length, 0);
  b.button().handlers.click(); // the button's own handler starts it
  await tick();
  assert.equal(b.played.length, 1);
  assert.equal(b.audio().paused, false);
});

test("a missing song is skipped; if no song exists the page stays silent and the button disappears", async () => {
  const one = makeBrowser({ missing: ["song1.mp3"] });
  await tick(); await tick();
  assert.deepEqual(one.played, ["music/song2.mp3"]);

  const none = makeBrowser({ missing: ["song1.mp3", "song2.mp3", "song3.mp3"] });
  for (let i = 0; i < 6; i++) await tick();
  assert.equal(none.played.length, 0);
  assert.equal(none.button().removed, true);
});

test("music pauses when the tab is hidden and continues when the visitor returns", async () => {
  const b = makeBrowser();
  await tick();
  b.document.hidden = true; b.fire("visibilitychange");
  assert.equal(b.audio().paused, true);
  b.document.hidden = false; b.fire("visibilitychange");
  await tick();
  assert.equal(b.audio().paused, false);
});

test("hidden tab does not un-mute a visitor who turned the music off", async () => {
  const b = makeBrowser();
  await tick();
  b.button().handlers.click(); // off
  b.document.hidden = true; b.fire("visibilitychange");
  b.document.hidden = false; b.fire("visibilitychange");
  await tick();
  assert.equal(b.audio().paused, true);
});
