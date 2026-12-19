// SPDX-License-Identifier: MIT
// MPC Drilla Browser Simulator (thin JS host around mpc_quest.wasm)

(function () {
  const SAVE_KEY = "mpc_quest_save_v1";
  const ASSET_VER = "drilla-9";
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
    Backspace: 13,
    KeyM: 17,
    KeyB: 15,
    KeyH: 16,
    KeyN: 14,
    KeyO: 18,
    KeyP: 20,
    KeyG: 19,
    KeyT: 21,
  };

  const PREVENT_DEFAULT_CODES = new Set([
    "Space", "Backspace", "Minus", "Equal", "BracketLeft", "BracketRight",
  ]);

  const ROW_BORDERS = ["#00e5ff", "#ffaa00", "#ff33cc", "#55ff44"];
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
  const padEls = new Array(16);
  const btnEls = new Array(NUM_BUTTONS);
  const prevPadRgb = new Int16Array(48).fill(-1);
  const prevBtnLeds = new Int16Array(NUM_BUTTONS).fill(-1);
  const heldKeyCodes = new Map(); // code -> { kind: "pad" | "btn", id: number }
  const activePointerReleases = new Set();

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

  function setStatus(msg) {
    if (statusEl) statusEl.textContent = msg;
  }

  function showToast(msg, durationMs = 2600) {
    setStatus(msg);
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.classList.add("visible");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.classList.remove("visible");
      toastTimer = null;
    }, durationMs);
  }

  function setShiftLatched(on) {
    shiftLatched = Boolean(on);
    const shiftBtn = btnEls[5];
    if (shiftBtn) shiftBtn.classList.toggle("latched", shiftLatched);
    if (wasm && !poweredOff) wasm.mq_button_event(5, shiftLatched ? 1 : 0);
  }

  function releaseShiftLatchIfActive() {
    if (shiftLatched) setShiftLatched(false);
  }

  function isPadHeldByKeys(pad) {
    for (const entry of heldKeyCodes.values()) {
      if (entry.kind === "pad" && entry.id === pad) return true;
    }
    return false;
  }

  function isBtnHeldByKeys(btnId) {
    for (const entry of heldKeyCodes.values()) {
      if (entry.kind === "btn" && entry.id === btnId) return true;
    }
    return false;
  }

  function releaseAllHeldKeys() {
    if (activePointerReleases.size > 0) {
      for (const fn of Array.from(activePointerReleases)) fn();
    }
    if (heldKeyCodes.size === 0) return;
    const pads = new Set();
    const btns = new Set();
    for (const entry of heldKeyCodes.values()) {
      if (entry.kind === "pad") pads.add(entry.id);
      else if (entry.kind === "btn") btns.add(entry.id);
    }
    heldKeyCodes.clear();

    for (const pad of pads) {
      if (padEls[pad]) padEls[pad].classList.remove("pressed");
      if (wasm && !poweredOff) wasm.mq_pad_event(pad, 0, 0);
    }
    for (const btnId of btns) {
      if (btnEls[btnId]) btnEls[btnId].classList.remove("pressed");
      if (wasm && !poweredOff && !(btnId === 5 && shiftLatched)) {
        wasm.mq_button_event(btnId, 0);
      }
    }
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
        el.style.borderColor = ROW_BORDERS[row];
        el.innerHTML =
          `<div class="pad-top"><span>P${pad + 1}</span><span class="pad-key">${PAD_KEYS[pad]}</span></div>` +
          `<div class="pad-name" id="pad-name-${pad}">${DEFAULT_NAMES[pad]}</div>`;

        let isDown = false;
        const release = () => {
          if (!isDown) return;
          isDown = false;
          activePointerReleases.delete(release);
          el.classList.remove("pressed");
          if (wasm && !poweredOff) wasm.mq_pad_event(pad, 0, 0);
          releaseShiftLatchIfActive();
        };
        el.addEventListener("pointerdown", (e) => {
          e.preventDefault();
          ensureAudio();
          if (poweredOff || isDown) return;
          isDown = true;
          activePointerReleases.add(release);
          try { el.setPointerCapture(e.pointerId); } catch (_) {}
          el.classList.add("pressed");
          // Vertical pad velocity sensitivity: top = soft ghost (~38), bottom = hard accent (126)!
          const rect = el.getBoundingClientRect();
          const relY = rect.height > 0 ? Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)) : 0.85;
          const vel = Math.round(38 + relY * 88);
          if (wasm) {
            advanceClock(e.timeStamp);
            wasm.mq_pad_event(pad, vel, 1);
          }
        });
        el.addEventListener("pointerup", release);
        el.addEventListener("pointercancel", release);
        el.addEventListener("lostpointercapture", release);
        grid.appendChild(el);
        padEls[pad] = el;
      }
    }
  }

  function ensureAudio() {
    if (audioCtx) {
      if (audioCtx.state === "suspended") audioCtx.resume();
      return;
    }
    const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextCtor) return;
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
      if (!wasm || poweredOff) {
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
    audioNode.connect(audioCtx.destination);
    audioBtn.textContent = "Audio Active";
    audioBtn.classList.add("ready");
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
    return new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, ptr, len));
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
  function refreshPadLabels() {
    if (!wasm || typeof wasm.mq_get_physical_pad_label !== "function") return;
    for (let p = 0; p < 16; ++p) {
      const n = wasm.mq_get_physical_pad_label(p);
      const el = document.getElementById(`pad-name-${p}`);
      if (el && n > 0) el.textContent = readIoString(n);
    }
    const lb = document.getElementById("btn-layout");
    if (lb && typeof wasm.mq_get_layout === "function") {
      visibleLayout = wasm.mq_get_layout();
      lb.textContent = visibleLayout === 1 ? "Layout: Mirrored" : "Layout: Standard";
    }
  }

  function restoreSave() {
    const raw = localStorage.getItem(SAVE_KEY);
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
      localStorage.setItem(SAVE_KEY, readIoString(len));
    }
    return true;
  }

  function clearAllLeds() {
    prevPadRgb.fill(-1);
    prevBtnLeds.fill(-1);
    for (let p = 0; p < 16; ++p) {
      const el = padEls[p];
      if (!el) continue;
      el.style.background = "#20242f";
      el.style.boxShadow = "none";
      el.classList.remove("pressed");
    }
    for (let id = 0; id < NUM_BUTTONS; ++id) {
      const btnEl = btnEls[id];
      if (!btnEl) continue;
      btnEl.classList.remove("led-on", "pressed", "latched");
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
      const lum = Math.max(r, g, b);
      if (lum > 10) {
        el.style.background = `rgb(${Math.min(255, 24 + r * 0.72)}, ${Math.min(255, 28 + g * 0.72)}, ${Math.min(255, 36 + b * 0.72)})`;
        el.style.boxShadow = `0 0 ${Math.round(lum / 12)}px rgba(${r}, ${g}, ${b}, 0.75), inset 0 0 12px rgba(${r}, ${g}, ${b}, 0.45)`;
      } else {
        el.style.background = "#20242f";
        el.style.boxShadow = "none";
      }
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
    ctx.fillText("Click PWR to boot MPC Drilla", LCD_W / 2, LCD_H / 2 + 14);
  }

  async function restartSystem(toastMsg) {
    if (!wasm || handlingExit) return;
    handlingExit = true;
    addGroovesBtn.disabled = true;
    try {
      releaseAllHeldKeys();
      shiftLatched = false;
      if (btnEls[5]) btnEls[5].classList.remove("latched");
      poweredOff = true;
      resampLen = 0;
      resampPos = 0;

      wasm.mq_init();
      restoreSave();
      packs = packs.filter(registerPack);
      pushKnobDefaults();
      resetKnobLabels();
      if (toastMsg) showToast(toastMsg);

      if (packs[0]?.slug !== DAY_ONE || !(await startKitLoad(packs[0]))) {
        setStatus("Day One unavailable. Using built-in synth sounds.");
      } else if (!toastMsg) {
        setStatus("Ready. Tap a pad or press Space!");
      }
      poweredOff = false;
      addGroovesBtn.disabled = false;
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
      releaseAllHeldKeys();
      shiftLatched = false;
      poweredOff = true;
      resampLen = 0;
      resampPos = 0;
      clearAllLeds();
      resetKnobLabels();
      drawPowerOffScreen();
      showToast("MPC Drilla powered off — click PWR to boot");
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
    if (wasm && !poweredOff && !handlingExit) wasm.mq_tick(dt, audioCtx?.state === "running");
  }

  function frameLoop(now) {
    advanceClock(now);
    if (wasm && !poweredOff && !handlingExit) {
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
      updatePadLedVisuals();
      updateButtonLeds();
      updateKnobLabels();

      if (persistSaveIfDirty() || visibleLayout !== wasm.mq_get_layout()) {
        refreshPadLabels();
      }
    }
    requestAnimationFrame(frameLoop);
  }

  function bindControls() {
    audioBtn.addEventListener("click", ensureAudio);

    const layoutBtn = document.getElementById("btn-layout");
    if (layoutBtn) {
      layoutBtn.addEventListener("click", () => {
        ensureAudio();
        if (wasm && !poweredOff && typeof wasm.mq_toggle_layout === "function") {
          wasm.mq_toggle_layout();
          refreshPadLabels();
        }
      });
    }

    document.querySelectorAll("[data-btn]").forEach((btnEl) => {
      const id = Number(btnEl.dataset.btn);
      if (id >= 0 && id < NUM_BUTTONS) btnEls[id] = btnEl;

      let isDown = false;
      const release = () => {
        if (!isDown) return;
        isDown = false;
        activePointerReleases.delete(release);
        btnEl.classList.remove("pressed");
        if (id === 5) return; // SHIFT stays latched until next pad/button click or second SHIFT click
        if (wasm && !poweredOff) wasm.mq_button_event(id, 0);
        releaseShiftLatchIfActive();
      };
      btnEl.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        ensureAudio();

        if (poweredOff) {
          if (id === 24) bootFromPowerOff();
          return;
        }

        if (id === 5) {
          if (isDown) return;
          isDown = true;
          activePointerReleases.add(release);
          try { btnEl.setPointerCapture(e.pointerId); } catch (_) {}
          btnEl.classList.add("pressed");
          setShiftLatched(!shiftLatched);
          return;
        }

        if (isDown) return;
        isDown = true;
        activePointerReleases.add(release);
        try { btnEl.setPointerCapture(e.pointerId); } catch (_) {}
        btnEl.classList.add("pressed");
        if (wasm) {
          advanceClock(e.timeStamp);
          wasm.mq_button_event(id, 1);
        }
      });

      btnEl.addEventListener("pointerup", release);
      btnEl.addEventListener("pointercancel", release);
      btnEl.addEventListener("lostpointercapture", release);
    });

    document.getElementById("enc-left").addEventListener("click", () => {
      ensureAudio();
      if (wasm && !poweredOff) wasm.mq_encoder_event(-1);
    });
    document.getElementById("enc-right").addEventListener("click", () => {
      ensureAudio();
      if (wasm && !poweredOff) wasm.mq_encoder_event(1);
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
        setStatus("Added to Beat Highway → Grooves for this session.");
      } else {
        showToast("Could not add grooves. Check for invalid JSON, duplicate IDs or a full library.");
      }
    });

    document.getElementById("btn-reset-save").addEventListener("click", () => {
      localStorage.removeItem(SAVE_KEY);
      if (wasm) {
        const empty = new TextEncoder().encode("{}");
        wasm.mq_load_save(copyBytesToWasm(empty));
        refreshPadLabels();
      }
      showToast("Save data cleared.");
    });

    window.addEventListener("keydown", (e) => {
      if (e.repeat || e.ctrlKey || e.metaKey || e.altKey || !wasm) return;
      if (e.target?.tagName === "INPUT" && e.target.type !== "range") return;
      const code = e.code;

      if (code in CODE_TO_PAD) {
        e.preventDefault();
        ensureAudio();
        if (poweredOff) return;
        const pad = CODE_TO_PAD[code];
        if (!heldKeyCodes.has(code)) {
          heldKeyCodes.set(code, { kind: "pad", id: pad });
          if (padEls[pad]) padEls[pad].classList.add("pressed");
          advanceClock(e.timeStamp);
          wasm.mq_pad_event(pad, 118, 1);
        }
      } else if (code in CODE_TO_BTN) {
        if (PREVENT_DEFAULT_CODES.has(code)) e.preventDefault();
        ensureAudio();
        if (poweredOff) return;
        const btnId = CODE_TO_BTN[code];
        if (!heldKeyCodes.has(code)) {
          const alreadyHeld = isBtnHeldByKeys(btnId);
          heldKeyCodes.set(code, { kind: "btn", id: btnId });
          if (btnId === 5 && shiftLatched) {
            shiftLatched = false;
            if (btnEls[5]) btnEls[5].classList.remove("latched");
          }
          if (btnEls[btnId]) btnEls[btnId].classList.add("pressed");
          if (!alreadyHeld) {
            advanceClock(e.timeStamp);
            wasm.mq_button_event(btnId, 1);
          }
        }
      } else if (code === "BracketLeft") {
        e.preventDefault();
        ensureAudio();
        if (!poweredOff) wasm.mq_encoder_event(-1);
      } else if (code === "BracketRight") {
        e.preventDefault();
        ensureAudio();
        if (!poweredOff) wasm.mq_encoder_event(1);
      }
    });

    window.addEventListener("keyup", (e) => {
      const code = e.code;
      const held = heldKeyCodes.get(code);
      if (held) {
        heldKeyCodes.delete(code);
        if (held.kind === "pad") {
          if (!isPadHeldByKeys(held.id)) {
            if (padEls[held.id]) padEls[held.id].classList.remove("pressed");
            if (wasm && !poweredOff) {
              wasm.mq_pad_event(held.id, 0, 0);
              releaseShiftLatchIfActive();
            }
          }
        } else if (held.kind === "btn") {
          if (!isBtnHeldByKeys(held.id)) {
            if (btnEls[held.id]) btnEls[held.id].classList.remove("pressed");
            if (wasm && !poweredOff && !(held.id === 5 && shiftLatched)) {
              wasm.mq_button_event(held.id, 0);
              if (held.id !== 5) releaseShiftLatchIfActive();
            }
          }
        }
      } else if (wasm && !poweredOff) {
        if (code in CODE_TO_PAD) {
          const pad = CODE_TO_PAD[code];
          if (padEls[pad]) padEls[pad].classList.remove("pressed");
          wasm.mq_pad_event(pad, 0, 0);
          releaseShiftLatchIfActive();
        } else if (code in CODE_TO_BTN) {
          const btnId = CODE_TO_BTN[code];
          if (btnEls[btnId]) btnEls[btnId].classList.remove("pressed");
          if (!(btnId === 5 && shiftLatched)) {
            wasm.mq_button_event(btnId, 0);
            if (btnId !== 5) releaseShiftLatchIfActive();
          }
        }
      }
    });

    window.addEventListener("blur", releaseAllHeldKeys);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) releaseAllHeldKeys();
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
      setStatus(`Failed to load mpc_quest.wasm (${err.message}). Run python3 tools/build.py web first.`);
    }
  }

  boot();
})();
