// Background music for The KM.
//
// Put your songs in the "music" folder of the repo (music/song1.mp3, music/song2.mp3, music/song3.mp3)
// or change the list below. They play one after another, forever (after the last one the first starts again).
//
// Browsers do NOT allow sound before the visitor touches the page, so the music starts on the first tap / click
// / key press (a small "Tap anywhere to play music" hint shows until then). A 🔊 / 🔇 button (bottom-right) lets
// a visitor switch it off. Switching off is NOT remembered: the next time the site is opened the music plays again.
(function () {
  "use strict";

  // ===== EDIT HERE =====
  var TRACKS = ["music/song1.mp3", "music/song2.mp3", "music/song3.mp3"];
  var VOLUME = 0.5; // 0 = silent ... 1 = full volume (0.5 = medium)
  // =====================

  if (!TRACKS.length || typeof Audio === "undefined") return;

  var audio = new Audio();
  audio.preload = "auto";
  audio.volume = VOLUME;

  var index = 0;
  var failures = 0; // tracks in a row that could not be loaded
  var waiting = false; // waiting for the first tap
  var resumeOnShow = false;
  var gaveUp = false;
  var button = null;
  var hint = null;
  var off = false; // true only while the visitor has switched the music off on this page
  var GESTURES = ["click", "keydown", "touchend"];

  function load(i) {
    index = ((i % TRACKS.length) + TRACKS.length) % TRACKS.length;
    audio.src = TRACKS[index];
  }

  function tryPlay() {
    if (gaveUp) return;
    var p;
    try { p = audio.play(); } catch (e) { return; }
    if (p && typeof p.catch === "function") {
      p.catch(function (err) {
        // NotAllowedError = the browser wants a tap first. Other errors (missing file) are handled by the "error" event.
        if (err && err.name === "NotAllowedError") waitForGesture();
      });
    }
  }

  function next() {
    load(index + 1);
    tryPlay();
  }

  function onGesture(e) {
    if (button && e && e.target && (e.target === button || (button.contains && button.contains(e.target)))) return; // the button handles itself
    stopWaiting();
    if (!off) tryPlay();
  }
  function waitForGesture() {
    if (waiting) return;
    waiting = true;
    GESTURES.forEach(function (name) { document.addEventListener(name, onGesture, true); });
    showHint();
    refreshButton();
  }
  function stopWaiting() {
    if (!waiting) return;
    waiting = false;
    GESTURES.forEach(function (name) { document.removeEventListener(name, onGesture, true); });
    hideHint();
  }

  function showHint() {
    if (hint) return;
    hint = document.createElement("div");
    hint.textContent = "Tap anywhere to play music";
    hint.style.cssText =
      "position:fixed;right:66px;bottom:calc(24px + env(safe-area-inset-bottom,0px));z-index:9999;" +
      "padding:7px 12px;border-radius:999px;border:1px solid var(--line,#34161a);" +
      "background:var(--panel-2,#1c0f12);color:var(--text,#f3eef0);font-size:12px;pointer-events:none;";
    document.body.appendChild(hint);
  }
  function hideHint() {
    if (hint && hint.remove) hint.remove();
    hint = null;
  }

  function giveUp() {
    gaveUp = true;
    stopWaiting();
    audio.pause();
    if (button && button.remove) button.remove();
    button = null;
  }

  audio.addEventListener("playing", function () { failures = 0; stopWaiting(); refreshButton(); });
  audio.addEventListener("pause", refreshButton);
  audio.addEventListener("ended", next);
  audio.addEventListener("error", function () {
    failures++;
    if (failures >= TRACKS.length) giveUp(); // none of the files exist: stay silent
    else next(); // skip the missing file
  });

  // ---- mute / unmute button ----
  function makeButton() {
    var b = document.createElement("button");
    b.type = "button";
    b.style.cssText =
      "position:fixed;right:14px;bottom:calc(14px + env(safe-area-inset-bottom,0px));z-index:9999;" +
      "width:44px;height:44px;border-radius:50%;border:1px solid var(--line,#34161a);" +
      "background:var(--panel-2,#1c0f12);color:var(--text,#f3eef0);font-size:20px;line-height:1;" +
      "cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.4);padding:0;";
    b.addEventListener("click", function () {
      if (!off && !audio.paused) {
        off = true;
        audio.pause();
      } else {
        off = false;
        tryPlay();
      }
      refreshButton();
    });
    document.body.appendChild(b);
    return b;
  }

  function refreshButton() {
    if (!button) return;
    var playing = !off && !audio.paused;
    var icon = "🔇";
    var label = "Turn music on";
    if (playing) { icon = "🔊"; label = "Turn music off"; }
    else if (waiting && !off) { icon = "🎵"; label = "Tap to play music"; }
    button.textContent = icon;
    button.setAttribute("aria-label", label);
    button.title = label;
  }

  // Pause while the tab is in the background, continue when the visitor comes back.
  document.addEventListener("visibilitychange", function () {
    if (document.hidden) {
      if (!audio.paused) { resumeOnShow = true; audio.pause(); }
    } else if (resumeOnShow) {
      resumeOnShow = false;
      if (!off) tryPlay();
    }
  });

  function start() {
    button = makeButton();
    refreshButton();
    load(0);
    tryPlay();
  }

  if (document.body) start();
  else document.addEventListener("DOMContentLoaded", start);
})();
