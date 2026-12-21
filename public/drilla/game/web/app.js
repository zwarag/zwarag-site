// SPDX-License-Identifier: MIT
// MPC Drilla Browser Simulator (thin JS host around mpc_quest.wasm)

(function () {
  const SAVE_KEY = "mpc_quest_save_v1";
  const ASSET_VER = "drilla-10";
  const WASM_URL = `mpc_quest.wasm?v=${ASSET_VER}`;
  const PACK_ROOTS = ["../cartridges/", "cartridges/"];
  const DAY_ONE = "01-day-one-beats";
  const NUM_SAMPLE_SLOTS = 24; // 16 pads plus 8 backing slots
  const LCD_W = 320;
  const LCD_H = 240;
  const NUM_BUTTONS = 25;

  // Physical pad index (0..15) -> key label shown on pad face (Row 4 top -> Row 1 bottom)
  const PAD_KEYS = [
    "Z", "X", "C", "V", // Row 1 (Pads 1-4, Cyan)
    "A", "S", "D", "F", // Row 2 (Pads 5-8, Amber)
    "Q", "W", "E", "R", // Row 3 (Pads 9-12, Magenta)
    "1", "2", "3", "4", // Row 4 (Pads 13-16, Lime)
  ];

  // Key detection uses KeyboardEvent.code so Shift + 1..4 always maps cleanly
  const CODE_TO_PAD = {
    KeyZ: 0, KeyX: 1, KeyC: 2, KeyV: 3,
    KeyA: 4, KeyS: 5, KeyD: 6, KeyF: 7,
    KeyQ: 8, KeyW: 9, KeyE: 10, KeyR: 11,
    Digit1: 12, Digit2: 13, Digit3: 14, Digit4: 15,
  };

  // Exact Button enum indices from src/core/types.h
  const CODE_TO_BTN = {
    ShiftLeft: 5,
    ShiftRight: 5,
    KeyJ: 0,
    KeyK: 1,
    KeyL: 2,
    Space: 3,
    Escape: 4,
    Minus: 6,
    Equal: 7,
    Enter: 8,
    KeyB: 15,
    KeyO: 18,
    KeyT: 21,
  };

  const WHEEL_KEYS = { BracketLeft: -1, ArrowLeft: -1, BracketRight: 1, ArrowRight: 1 };
  const ROW_COLORS = ["#66edff", "#ffbe5a", "#ff83dc", "#92f77a"];
  const DEFAULT_NAMES = [
    "KICK", "SNARE", "CL HAT", "OP HAT",
    "808 KICK", "CLAP", "ALT HAT", "RIDE",
    "LO TOM", "RIMSHOT", "HI TOM", "PERC",
    "Dm9", "G13", "Cmaj9", "A7",
  ];

  const KNOBS = [
    { id: "knob-vol", valId: "val-vol", idx: 0, squared: true },
    { id: "knob-k1", valId: "val-k1", lblId: "lbl-k1", defaultLbl: "K1 CLICK", idx: 1 },
    { id: "knob-k2", valId: "val-k2", lblId: "lbl-k2", defaultLbl: "K2 BACKING", idx: 2 },
    { id: "knob-k3", valId: "val-k3", lblId: "lbl-k3", defaultLbl: "K3 FILTER", idx: 3 },
  ];

  let wasm = null;
  let audioCtx = null;
  let audioNode = null;
  let audioGain = null;
  let muted = false;
  const padEls = new Array(16);
  const btnEls = new Array(NUM_BUTTONS);
  const prevPadRgb = new Int16Array(48).fill(-1);
  const prevBtnLeds = new Int16Array(NUM_BUTTONS).fill(-1);
  // Keyboard codes and pointer IDs are distinct, even when they hold the same pad.
  const held = new Map();
  let softkeyRevision = -1;

  let shiftLatched = false;
  let poweredOff = true;
  let handlingExit = false;
  let packs = []; // Same order as the core registry; only accepted entries survive boot.
  let pendingKit = null;
  let toastTimer = null;
  let lastTime = performance.now();

  // Persistent zero-GC resampling buffers for non-44.1 kHz AudioContexts (e.g. 48 kHz / Bluetooth 8 kHz)
  let resampL = new Float32Array(2048);
  let resampR = new Float32Array(2048);
  let resampLen = 0;
  let resampPos = 0;

  const canvas = document.getElementById("lcd");
  const ctx = canvas.getContext("2d");
  const imgData = ctx.createImageData(LCD_W, LCD_H);
  const statusEl = document.getElementById("status-line");
  const toastEl = document.getElementById("status-toast");
  const audioBtn = document.getElementById("btn-audio");
  const addGroovesBtn = document.getElementById("btn-add-grooves");
  const resetBtn = document.getElementById("btn-reset-save");
  const tools = document.getElementById("tools");
  const guide = document.getElementById("guide");
  const deck = document.querySelector(".console");
  const softkeyLabels = document.querySelectorAll(".softkeys span");
  const decoder = new TextDecoder();

  function setStatus(msg) {
    if (statusEl) statusEl.textContent = msg;
  }

  function showToast(msg, durationMs = 2600) {
    toastEl.textContent = msg;
    toastEl.classList.add("visible");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.classList.remove("visible");
      toastTimer = null;
    }, durationMs);
  }

  function setShiftLatched(on) {
    shiftLatched = on;
    btnEls[5].setAttribute("aria-pressed", String(on));
    if (!btnEls[5].classList.contains("pressed")) wasm.mq_button_event(5, Number(on));
  }

  function press(el, source, time, velocity = 118) {
    ensureAudio();
    if (poweredOff) {
      if (el === btnEls[24]) bootFromPowerOff();
      return;
    }
    if (held.has(source)) return;
    held.set(source, el);
    if (el.classList.contains("pressed")) return;
    el.classList.add("pressed");
    advanceClock(time);
    if (el.dataset.pad !== undefined) wasm.mq_pad_event(Number(el.dataset.pad), velocity, 1);
    else wasm.mq_button_event(Number(el.dataset.btn), 1);
  }

  function release(source) {
    const el = held.get(source);
    if (!el) return;
    held.delete(source);
    for (const other of held.values()) if (el === other) return;
    el.classList.remove("pressed");
    if (el.dataset.pad !== undefined) wasm.mq_pad_event(Number(el.dataset.pad), 0, 0);
    else if (el !== btnEls[5] || !shiftLatched) wasm.mq_button_event(Number(el.dataset.btn), 0);
    if (shiftLatched && el !== btnEls[5]) setShiftLatched(false);
  }

  function releaseAll() {
    for (const source of held.keys()) release(source);
    if (shiftLatched) setShiftLatched(false);
  }

  function bindPress(el) {
    el.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      if (document.activeElement !== deck) deck.focus({ preventScroll: true });
      if (el === btnEls[5]) {
        if (!poweredOff) setShiftLatched(!shiftLatched);
        return;
      }
      el.setPointerCapture(e.pointerId);
      let velocity = 118;
      if (el.dataset.pad !== undefined) {
        // Strike higher for ghost notes, lower for accents.
        const rect = el.getBoundingClientRect();
        const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
        velocity = Math.round(38 + y * 88);
      }
      press(el, e.pointerId, e.timeStamp, velocity);
    });
    const end = (e) => release(e.pointerId);
    el.addEventListener("pointerup", end);
    el.addEventListener("pointercancel", end);
    el.addEventListener("lostpointercapture", end);
    el.addEventListener("contextmenu", (e) => e.preventDefault());
    // Native keyboard and assistive activation have no preceding pointerdown.
    el.addEventListener("click", (e) => {
      if (e.detail !== 0) return;
      if (el === btnEls[5]) {
        if (!poweredOff) setShiftLatched(!shiftLatched);
        return;
      }
      press(el, el, e.timeStamp);
      release(el);
    });
  }

  function buildPadGrid() {
    const grid = document.getElementById("pad-grid");
    grid.innerHTML = "";
    // Physical MPC layout: Row 3 (Pads 13-16) on top, Row 0 (Pads 1-4) on bottom
    for (let row = 3; row >= 0; --row) {
      for (let col = 0; col < 4; ++col) {
        const pad = row * 4 + col;
        const el = document.createElement("button");
        el.className = "pad";
        el.dataset.pad = String(pad);
        el.style.setProperty("--row", ROW_COLORS[row]);
        el.setAttribute("aria-keyshortcuts", PAD_KEYS[pad]);
        el.innerHTML =
          `<strong>P${pad + 1}</strong><kbd>${PAD_KEYS[pad]}</kbd>` +
          `<span class="pad-name" id="pad-name-${pad}">${DEFAULT_NAMES[pad]}</span>`;
        bindPress(el);
        grid.appendChild(el);
        padEls[pad] = el;
      }
    }
  }

  function updateSoundButton() {
    const running = audioCtx.state === "running";
    const action = !running ? "Enable sound" : muted ? "Unmute sound" : "Mute sound";
    audioBtn.title = action;
    audioBtn.setAttribute("aria-label", action);
    audioBtn.querySelector("span").textContent = !running ? "Sound" : muted ? "Muted" : "Sound on";
    audioBtn.classList.toggle("ready", running && !muted);
    audioBtn.classList.toggle("muted", muted);
  }

  function ensureAudio() {
    if (audioCtx) {
      if (audioCtx.state !== "running") audioCtx.resume();
      return;
    }
    const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextCtor) {
      showToast("This browser does not support Web Audio.");
      return;
    }
    try {
      audioCtx = new AudioContextCtor({ latencyHint: "interactive" });
    } catch (_) {
      audioCtx = new AudioContextCtor();
    }
    const bufSize = 1024;
    audioNode = audioCtx.createScriptProcessor(bufSize, 0, 2);
    audioNode.onaudioprocess = (ev) => {
      const outL = ev.outputBuffer.getChannelData(0);
      const outR = ev.outputBuffer.getChannelData(1);
      if (!wasm || poweredOff || guide.open || document.hidden) {
        outL.fill(0);
        outR.fill(0);
        return;
      }

      const sr = audioCtx.sampleRate;
      if (sr === 44100) {
        wasm.mq_render_audio(bufSize);
        const mem = wasm.memory.buffer;
        outL.set(new Float32Array(mem, wasm.mq_audio_l_ptr(), bufSize));
        outR.set(new Float32Array(mem, wasm.mq_audio_r_ptr(), bufSize));
        return;
      }

      // Resample 44.1 kHz C++ audio cleanly to host hardware sample rate (typically 48 kHz)
      const step = 44100 / sr;
      const srcFrames = Math.min(2040, Math.ceil(bufSize * 44100 / sr) + 2);
      const reqLen = Math.floor(resampPos + (bufSize - 1) * step) + 2;
      if (reqLen > resampL.length) {
        const nextCap = Math.max(reqLen + 64, resampL.length * 2);
        const nextL = new Float32Array(nextCap);
        const nextR = new Float32Array(nextCap);
        nextL.set(resampL.subarray(0, resampLen));
        nextR.set(resampR.subarray(0, resampLen));
        resampL = nextL;
        resampR = nextR;
      }
      while (resampLen < reqLen && resampLen < resampL.length) {
        const chunk = Math.min(srcFrames, reqLen - resampLen, resampL.length - resampLen);
        if (chunk <= 0) break;
        wasm.mq_render_audio(chunk);
        const mem = wasm.memory.buffer;
        resampL.set(new Float32Array(mem, wasm.mq_audio_l_ptr(), chunk), resampLen);
        resampR.set(new Float32Array(mem, wasm.mq_audio_r_ptr(), chunk), resampLen);
        resampLen += chunk;
      }

      for (let i = 0; i < bufSize; ++i) {
        const p = resampPos + i * step;
        const idx = Math.floor(p);
        const frac = p - idx;
        const idxNext = Math.min(idx + 1, resampLen - 1);
        const l0 = resampL[idx];
        const r0 = resampR[idx];
        outL[i] = l0 + (resampL[idxNext] - l0) * frac;
        outR[i] = r0 + (resampR[idxNext] - r0) * frac;
      }

      resampPos += bufSize * step;
      const drop = Math.floor(resampPos);
      const rem = resampLen - drop;
      if (rem > 0) {
        resampL.copyWithin(0, drop, resampLen);
        resampR.copyWithin(0, drop, resampLen);
        resampLen = rem;
      } else {
        resampLen = 0;
      }
      resampPos -= drop;
    };
    audioGain = audioCtx.createGain();
    audioNode.connect(audioGain);
    audioGain.connect(audioCtx.destination);
    audioCtx.addEventListener("statechange", updateSoundButton);
    updateSoundButton();
  }

  function copyBytesToWasm(bytes, header = null) {
    const offset = header ? header.length : 0;
    const len = offset + bytes.length;
    if (len > wasm.mq_io_buf_cap()) return 0;
    const io = new Uint8Array(wasm.memory.buffer, wasm.mq_io_buf_ptr(), len);
    if (header) io.set(header);
    io.set(bytes, offset);
    return len;
  }

  function readIoString(len) {
    const ptr = wasm.mq_io_buf_ptr();
    return decoder.decode(new Uint8Array(wasm.memory.buffer, ptr, len));
  }

  function formatKnobPct(knob, v) {
    const norm = v / 127;
    const pct = knob.squared ? norm * norm * 100 : norm * 100;
    return `${Math.round(pct)}%`;
  }

  function pushKnobDefaults() {
    if (!wasm) return;
    for (const k of KNOBS) {
      const el = document.getElementById(k.id);
      const valEl = document.getElementById(k.valId);
      if (!el) continue;
      const v = Number(el.value);
      if (valEl) valEl.textContent = formatKnobPct(k, v);
      wasm.mq_knob_event(k.idx, v);
    }
  }

  function resetKnobLabels() {
    for (const k of KNOBS) {
      if (!k.lblId) continue;
      const lblEl = document.getElementById(k.lblId);
      if (lblEl) lblEl.textContent = k.defaultLbl;
    }
  }

  function updateKnobLabels() {
    if (tools.hidden) return;
    if (!wasm || typeof wasm.mq_get_knob_label !== "function") return;
    for (let i = 0; i < 3; ++i) {
      const k = KNOBS[i + 1];
      const el = document.getElementById(k.lblId);
      if (!el) continue;
      const n = wasm.mq_get_knob_label(i);
      const text = n > 0 ? readIoString(n) : k.defaultLbl;
      if (el.textContent !== text) el.textContent = text;
    }
  }

  function updateSoftkeys() {
    const revision = wasm.mq_softkey_revision();
    if (revision === softkeyRevision) return;
    softkeyRevision = revision;
    for (let i = 0; i < softkeyLabels.length; i++) {
      softkeyLabels[i].textContent = readIoString(wasm.mq_get_softkey_label(i));
    }
  }

  async function fetchBytes(url, signal) {
    try {
      const res = await fetch(`${url}?v=${ASSET_VER}`, { signal });
      if (res.ok) return new Uint8Array(await res.arrayBuffer());
    } catch (_) {
      // An unavailable pack is skipped; missing samples use the kit's synth sounds.
    }
    return null;
  }

  async function fetchPack(root, slug) {
    const baseUrl = `${root}${slug}/`;
    const bytes = await fetchBytes(`${baseUrl}cartridge.json`);
    return bytes && { slug, baseUrl, bytes };
  }

  async function discoverPacks() {
    for (const root of PACK_ROOTS) {
      let index;
      try {
        const res = await fetch(`${root}index.json?v=${ASSET_VER}`);
        if (!res.ok) continue;
        index = await res.json();
      } catch (_) {
        continue;
      }
      const entries = Array.isArray(index) ? index : index?.cartridges;
      if (!Array.isArray(entries)) continue;
      const slugs = new Set([DAY_ONE]);
      for (const entry of entries) {
        const slug = typeof entry === "string" ? entry : entry?.slug;
        if (typeof slug === "string" && /^[a-z0-9-]+$/.test(slug)) slugs.add(slug);
      }
      // Resolve in parallel, register in index order with Day One first.
      return Promise.all(Array.from(slugs, (slug) => fetchPack(root, slug)));
    }
    for (const root of PACK_ROOTS) {
      const pack = await fetchPack(root, DAY_ONE);
      if (pack) return [pack];
    }
    return [];
  }

  function registerPack(pack) {
    if (!pack) return false;
    const header = new TextEncoder().encode(`${pack.slug}\n`);
    const len = copyBytesToWasm(pack.bytes, header);
    return len > 0 && wasm.mq_register_cartridge(len) === 1;
  }

  function fetchPreparedSamples(baseUrl, signal) {
    const reads = new Map();
    const slots = [];
    for (let slot = 0; slot < NUM_SAMPLE_SLOTS; ++slot) {
      const len = wasm.mq_get_prepared_sample_path(slot);
      if (!len) continue;
      const url = baseUrl + readIoString(len);
      if (!reads.has(url)) reads.set(url, fetchBytes(url, signal));
      slots[slot] = reads.get(url);
    }
    return Promise.all(slots);
  }

  async function loadKit(pack, signal) {
    if (!pack || !wasm.mq_prepare_cartridge(copyBytesToWasm(pack.bytes))) return false;
    const samples = pack.baseUrl ? await fetchPreparedSamples(pack.baseUrl, signal) : [];
    if (signal?.aborted) return false;

    // Keep the old audio live during fetch, then swap the chart and its kit together.
    wasm.mq_begin_sample_reload();
    try {
      wasm.mq_commit_prepared_cartridge();
      for (let slot = 0; slot < samples.length; ++slot) {
        const bytes = samples[slot];
        if (!bytes) continue;
        const len = copyBytesToWasm(bytes);
        if (len) wasm.mq_load_pad_wav(slot, len);
      }
      wasm.mq_finalize_kit();
    } finally {
      wasm.mq_end_sample_reload();
    }
    refreshPadLabels();
    return true;
  }

  async function startKitLoad(pack, requested = false) {
    const controller = new AbortController();
    const request = { controller, done: loadKit(pack, controller.signal) };
    pendingKit = request;
    let loaded = false;
    try {
      loaded = await request.done;
      return loaded;
    } finally {
      // A power cycle invalidates the old request, never a later one.
      if (pendingKit === request) {
        pendingKit = null;
        if (requested && !loaded) wasm.mq_cancel_cartridge_request();
      }
    }
  }

  let visibleLayout = -1;
  let padContext = -1;
  function refreshPadLabels() {
    padContext = wasm.mq_pad_context();
    deck.classList.toggle("menu", padContext !== 0);
    for (let p = 0; p < 16; ++p) {
      const n = wasm.mq_get_physical_pad_label(p);
      const text = n ? readIoString(n) : "";
      padEls[p].querySelector(".pad-name").textContent = text;
      padEls[p].title = text;
    }
    visibleLayout = wasm.mq_get_layout();
    document.getElementById("layout").textContent = visibleLayout === 1 ? "Mirrored" : "Standard";
  }

  function restoreSave() {
    let raw;
    try {
      raw = localStorage.getItem(SAVE_KEY);
    } catch {
      showToast("Browser storage blocked. Progress won't be saved.");
      raw = null;
    }
    if (raw === null) {
      wasm.mq_first_launch();
      return;
    }
    const bytes = new TextEncoder().encode(raw);
    const len = copyBytesToWasm(bytes);
    wasm.mq_load_save(len);
    refreshPadLabels();
  }

  function persistSaveIfDirty() {
    if (!wasm || typeof wasm.mq_consume_save_dirty !== "function") return false;
    if (!wasm.mq_consume_save_dirty()) return false;
    const len = wasm.mq_export_save();
    if (len > 0) {
      try {
        localStorage.setItem(SAVE_KEY, readIoString(len));
      } catch {
        showToast("Could not save progress in this browser.");
      }
    }
    return true;
  }

  function clearAllLeds() {
    prevPadRgb.fill(-1);
    prevBtnLeds.fill(-1);
    for (let p = 0; p < 16; ++p) {
      const el = padEls[p];
      if (!el) continue;
      el.classList.remove("lit", "pressed");
    }
    for (let id = 0; id < NUM_BUTTONS; ++id) {
      const btnEl = btnEls[id];
      if (!btnEl) continue;
      btnEl.classList.remove("led-on", "pressed");
      btnEl.style.removeProperty("--led-alpha");
    }
  }

  function updatePadLedVisuals() {
    const ptr = wasm.mq_get_pad_leds();
    const leds = new Uint8Array(wasm.memory.buffer, ptr, 48);
    for (let p = 0; p < 16; ++p) {
      const i = p * 3;
      const r = leds[i + 0];
      const g = leds[i + 1];
      const b = leds[i + 2];
      if (prevPadRgb[i] === r && prevPadRgb[i + 1] === g && prevPadRgb[i + 2] === b) continue;
      prevPadRgb[i] = r;
      prevPadRgb[i + 1] = g;
      prevPadRgb[i + 2] = b;
      const el = padEls[p];
      if (!el) continue;
      const lit = Math.max(r, g, b) > 10;
      el.classList.toggle("lit", lit);
      if (lit) el.style.setProperty("--led", `rgb(${r}, ${g}, ${b})`);
    }
  }

  function updateButtonLeds() {
    if (!wasm || typeof wasm.mq_get_button_leds !== "function") return;
    const ptr = wasm.mq_get_button_leds();
    if (!ptr) return;
    const leds = new Uint8Array(wasm.memory.buffer, ptr, NUM_BUTTONS);
    for (let id = 0; id < NUM_BUTTONS; ++id) {
      const val = leds[id];
      if (prevBtnLeds[id] === val) continue;
      prevBtnLeds[id] = val;
      const btnEl = btnEls[id];
      if (!btnEl) continue;
      btnEl.classList.toggle("led-on", val > 30);
      if (val > 30) {
        btnEl.style.setProperty("--led-alpha", (val / 255).toFixed(2));
      } else {
        btnEl.style.removeProperty("--led-alpha");
      }
    }
  }

  function drawPowerOffScreen() {
    ctx.fillStyle = "#06080d";
    ctx.fillRect(0, 0, LCD_W, LCD_H);
    ctx.fillStyle = "#62708c";
    ctx.font = "bold 14px monospace";
    ctx.textAlign = "center";
    ctx.fillText("POWERED OFF", LCD_W / 2, LCD_H / 2 - 8);
    ctx.fillStyle = "#434f68";
    ctx.font = "11px sans-serif";
    ctx.fillText("Mix → Power to restart", LCD_W / 2, LCD_H / 2 + 14);
  }

  async function restartSystem(toastMsg) {
    if (!wasm || handlingExit) return;
    handlingExit = true;
    addGroovesBtn.disabled = resetBtn.disabled = true;
    setStatus("Loading beats…");
    try {
      releaseAll();
      softkeyRevision = -1;
      poweredOff = true;
      resampLen = 0;
      resampPos = 0;

      wasm.mq_init();
      restoreSave();
      packs = packs.filter(registerPack);
      pushKnobDefaults();
      resetKnobLabels();

      if (packs[0]?.slug !== DAY_ONE || !(await startKitLoad(packs[0]))) {
        showToast("Day One unavailable. Using built-in synth sounds.");
      } else if (toastMsg) {
        showToast(toastMsg);
      }
      setStatus("");
      poweredOff = false;
      addGroovesBtn.disabled = resetBtn.disabled = false;
      lastTime = performance.now();
    } finally {
      handlingExit = false;
    }
  }

  function downloadBytes(bytes, filename, mimeType) {
    const copy = new Uint8Array(bytes.length);
    copy.set(bytes);
    const blob = new Blob([copy], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  function handleSandboxExport() {
    if (!wasm || typeof wasm.mq_export_project_wav !== "function") return;
    let slug = "mpc_drilla";
    let mode = "drums";
    let count = 0;
    let baseSlot = 0;
    if (typeof wasm.mq_get_export_meta === "function") {
      const mlen = wasm.mq_get_export_meta();
      if (mlen > 0) {
        const ptr = wasm.mq_io_buf_ptr();
        const txt = new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, ptr, mlen));
        const parts = txt.split("\t");
        if (parts[0]) slug = parts[0];
        if (parts[1]) mode = parts[1];
        if (parts[2]) count = parseInt(parts[2], 10) || 0;
        if (parts[3]) baseSlot = parseInt(parts[3], 10) || 0;
      }
    }

    let ok = false;
    const wavLen = wasm.mq_export_project_wav(2);
    if (wavLen > 0) {
      const ptr = wasm.mq_io_buf_ptr();
      const wavBytes = new Uint8Array(wasm.memory.buffer, ptr, wavLen);
      downloadBytes(wavBytes, `${slug}_mix.wav`, "audio/wav");
      ok = true;
    }

    if (typeof wasm.mq_export_project_xpm === "function") {
      const xpmLen = wasm.mq_export_project_xpm();
      if (xpmLen > 0) {
        const ptr = wasm.mq_io_buf_ptr();
        const xpmBytes = new Uint8Array(wasm.memory.buffer, ptr, xpmLen);
        downloadBytes(xpmBytes, `${slug}.xpm`, "application/xml");
      } else {
        ok = false;
      }
    }

    // Export companion WAVs referenced by <SampleName> in the .xpm program
    if (ok && typeof wasm.mq_export_slice_wav === "function") {
      if (mode === "chop") {
        for (let i = 0; i < count && i < 8; ++i) {
          const slen = wasm.mq_export_slice_wav(i, 1);
          if (slen > 44) {
            const ptr = wasm.mq_io_buf_ptr();
            downloadBytes(new Uint8Array(wasm.memory.buffer, ptr, slen), `${slug}_chop_${i + 1}.wav`, "audio/wav");
          }
        }
      } else if (mode === "scale") {
        const blen = wasm.mq_export_slice_wav(baseSlot, 0);
        if (blen > 44) {
          const ptr = wasm.mq_io_buf_ptr();
          downloadBytes(new Uint8Array(wasm.memory.buffer, ptr, blen), `${slug}_base.wav`, "audio/wav");
        }
      } else if (mode === "drums") {
        for (let p = 0; p < 16; ++p) {
          const plen = wasm.mq_export_slice_wav(p, 0);
          if (plen > 44) {
            const ptr = wasm.mq_io_buf_ptr();
            downloadBytes(new Uint8Array(wasm.memory.buffer, ptr, plen), `${slug}_pad_${p + 1}.wav`, "audio/wav");
          }
        }
      }
    }

    if (typeof wasm.mq_notify_export_complete === "function") {
      wasm.mq_notify_export_complete(ok ? 1 : 0);
    }
    if (ok) {
      showToast(`Exported ${slug}_mix.wav + .xpm + samples!`);
    } else {
      showToast("Export unavailable for this lesson");
    }
  }

  async function bootFromPowerOff() {
    if (!poweredOff) return;
    await restartSystem("Powering on MPC Drilla...");
  }

  async function handleExitAction(action) {
    if (!wasm || action === 0) return;
    persistSaveIfDirty();
    if (pendingKit) {
      pendingKit.controller.abort();
      pendingKit = null;
    }
    if (typeof wasm.mq_clear_exit_action === "function") {
      wasm.mq_clear_exit_action();
    }

    if (action === 3) {
      releaseAll();
      for (const label of softkeyLabels) label.textContent = "";
      resetBtn.disabled = true;
      poweredOff = true;
      resampLen = 0;
      resampPos = 0;
      clearAllLeds();
      resetKnobLabels();
      drawPowerOffScreen();
      showToast("Powered off. Choose Mix → Power to restart.");
      return;
    }

    if (action === 4) {
      await restartSystem("Switched to Stock MPC App (simulated in browser)");
      return;
    }

    const msg = action === 1
      ? "Returned to MP Selector (simulated) — restarted"
      : "System rebooted";
    await restartSystem(msg);
  }

  // Dispatch presses at their event time, not the preceding animation frame.
  function advanceClock(now) {
    if (now <= lastTime) return;
    const dt = Math.min(0.1, (now - lastTime) / 1000);
    lastTime = now;
    // Never queue a boot groove for later playback behind browser autoplay restrictions.
    if (wasm && !poweredOff && !handlingExit && !guide.open && !document.hidden) {
      wasm.mq_tick(dt, audioCtx?.state === "running");
    }
  }

  function frameLoop(now) {
    advanceClock(now);
    if (wasm && !poweredOff && !handlingExit && !guide.open) {
      if (typeof wasm.mq_get_exit_action === "function") {
        const action = wasm.mq_get_exit_action();
        if (action !== 0) {
          handleExitAction(action);
          requestAnimationFrame(frameLoop);
          return;
        }
      }

      if (!pendingKit) {
        const idx = wasm.mq_get_cartridge_request();
        if (idx >= 0) startKitLoad(packs[idx], true);
      }

      if (typeof wasm.mq_get_export_request === "function" && wasm.mq_get_export_request() === 1) {
        if (typeof wasm.mq_clear_export_request === "function") {
          wasm.mq_clear_export_request();
        }
        handleSandboxExport();
      }

      const rgbaPtr = wasm.mq_render_rgba();
      imgData.data.set(new Uint8ClampedArray(wasm.memory.buffer, rgbaPtr, LCD_W * LCD_H * 4));
      ctx.putImageData(imgData, 0, 0);
      updateSoftkeys();
      updatePadLedVisuals();
      updateButtonLeds();
      updateKnobLabels();

      if (persistSaveIfDirty() || visibleLayout !== wasm.mq_get_layout() || padContext !== wasm.mq_pad_context()) {
        refreshPadLabels();
      }
    }
    requestAnimationFrame(frameLoop);
  }

  function turnWheel(delta, time) {
    ensureAudio();
    if (poweredOff) return;
    advanceClock(time);
    wasm.mq_encoder_event(delta);
    if (shiftLatched) setShiftLatched(false);
  }

  function bindControls() {
    const toolsBtn = document.getElementById("btn-tools");
    toolsBtn.addEventListener("click", () => {
      tools.hidden = !tools.hidden;
      toolsBtn.setAttribute("aria-expanded", String(!tools.hidden));
      if (tools.hidden && shiftLatched) setShiftLatched(false);
    });
    document.getElementById("btn-guide").addEventListener("click", (e) => {
      if (e.detail) deck.focus({ preventScroll: true });
      releaseAll();
      guide.showModal();
    });
    guide.addEventListener("close", () => { lastTime = performance.now(); });

    audioBtn.addEventListener("click", () => {
      if (audioCtx?.state !== "running") {
        ensureAudio();
        return;
      }
      muted = !muted;
      audioGain.gain.setTargetAtTime(muted ? 0 : 1, audioCtx.currentTime, .005);
      updateSoundButton();
    });
    // Some mobile browsers grant audio playback only at touch release.
    document.addEventListener("pointerup", (event) => {
      if (audioCtx?.state === "suspended" && held.has(event.pointerId)) audioCtx.resume();
    }, { capture: true });

    document.querySelectorAll("[data-btn]").forEach((el) => {
      btnEls[Number(el.dataset.btn)] = el;
      bindPress(el);
    });
    for (const [code, id] of Object.entries(CODE_TO_BTN)) {
      const key = code === "Minus" ? "-" : code === "Equal" ? "=" : code.replace(/^Key/, "").replace(/^Shift.*/, "Shift");
      btnEls[id].setAttribute("aria-keyshortcuts", key);
    }
    document.getElementById("enc-left").addEventListener("click", (e) => turnWheel(-1, e.timeStamp));
    document.getElementById("enc-right").addEventListener("click", (e) => turnWheel(1, e.timeStamp));
    // Pointer use should leave Space and Enter with the instrument, not the last toolbar button.
    document.querySelector(".trainer").addEventListener("click", (e) => {
      if (e.detail && !guide.open && document.activeElement !== deck && e.target.closest("button")) {
        deck.focus({ preventScroll: true });
      }
    });

    KNOBS.forEach((k) => {
      const el = document.getElementById(k.id);
      const valEl = document.getElementById(k.valId);
      if (!el) return;
      el.addEventListener("input", () => {
        ensureAudio();
        const v = Number(el.value);
        if (valEl) valEl.textContent = formatKnobPct(k, v);
        if (wasm && !poweredOff) wasm.mq_knob_event(k.idx, v);
      });
    });

    const grooveFile = document.getElementById("groove-file");
    addGroovesBtn.addEventListener("click", () => grooveFile.click());
    grooveFile.addEventListener("change", async () => {
      const file = grooveFile.files[0];
      grooveFile.value = "";
      if (!file || !wasm) return;
      if (file.size > wasm.mq_io_buf_cap()) {
        showToast("This file is too large to playtest.");
        return;
      }
      ensureAudio();
      if (poweredOff) await bootFromPowerOff();
      let bytes;
      try {
        bytes = new Uint8Array(await file.arrayBuffer());
      } catch (_) {
        showToast("Could not read the selected file.");
        return;
      }
      // Registration shares staging with both the requested kit and any reboot
      // that supersedes it while this file is being read.
      while (pendingKit) await pendingKit.done;
      let n = packs.length;
      while (packs.some((pack) => pack.slug === `local-${n}`)) ++n;
      const pack = { slug: `local-${n}`, bytes };
      if (registerPack(pack)) {
        packs.push(pack);
        refreshPadLabels();
        showToast("Added to Grooves for this session.");
      } else {
        showToast("Could not add grooves. Check for invalid JSON, duplicate IDs or a full library.");
      }
    });

    resetBtn.addEventListener("click", () => {
      if (!window.confirm("Erase simulator scores, practice progress and settings in this browser? This cannot be undone.")) return;
      try {
        localStorage.removeItem(SAVE_KEY);
      } catch {
        showToast("Browser storage blocked. Save not cleared.");
        return;
      }
      if (pendingKit) {
        pendingKit.controller.abort();
        pendingKit = null;
      }
      restartSystem("Save cleared.");
    });

    window.addEventListener("keydown", (e) => {
      if (guide.open || e.ctrlKey || e.metaKey || e.altKey || !wasm || e.isComposing) return;
      const code = e.code;
      if (e.target instanceof HTMLInputElement && (e.target.type !== "range" || code.startsWith("Arrow"))) return;
      if (e.target instanceof HTMLButtonElement && (code === "Enter" || code === "Space")) {
        if (e.repeat) e.preventDefault();
        return;
      }
      if (code in WHEEL_KEYS) {
        e.preventDefault();
        turnWheel(WHEEL_KEYS[code], e.timeStamp);
        return;
      }
      // Match the printed key on QWERTZ as well as the physical pad position.
      const padCode = code === "KeyY" && e.key.toLowerCase() === "z" ? "KeyZ" : code;
      const el = padCode in CODE_TO_PAD ? padEls[CODE_TO_PAD[padCode]] : btnEls[CODE_TO_BTN[code]];
      if (!el) return;
      e.preventDefault();
      if (!e.repeat) press(el, code, e.timeStamp);
    });

    window.addEventListener("keyup", (e) => release(e.code));
    window.addEventListener("blur", releaseAll);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) releaseAll();
      else lastTime = performance.now();
    });
  }

  async function boot() {
    buildPadGrid();
    bindControls();
    try {
      const resp = await fetch(WASM_URL);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const [{ instance }, library] = await Promise.all([
        resp.arrayBuffer().then((bytes) => WebAssembly.instantiate(bytes, {})),
        discoverPacks(),
      ]);
      wasm = instance.exports;
      packs = library;
      await restartSystem();
      requestAnimationFrame(frameLoop);
    } catch (err) {
      setStatus(`Could not load MPC Drilla (${err.message}). Reload to try again.`);
    }
  }

  boot();
})();
