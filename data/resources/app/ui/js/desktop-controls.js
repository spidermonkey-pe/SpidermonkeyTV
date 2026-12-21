(function () {
  "use strict";
  /* One-time migration: ensure PC starts in Modo Fluido + 1080p (never 4K) */
  try {
    if (!localStorage.getItem("xuper_pc_defaults_smooth_1080_v1")) {
      localStorage.setItem("xuper_pc_defaults_smooth_1080_v1", "1");
      var gp = JSON.parse(localStorage.getItem("xuper_global_playback_v1") || "{}");
      gp.streamMode = "smooth";
      gp.quality = "1080";
      localStorage.setItem("xuper_global_playback_v1", JSON.stringify(gp));
      var lp = JSON.parse(localStorage.getItem("xuper_local_profile_v1") || "{}");
      if (lp && typeof lp === "object") {
        lp.playback = Object.assign({}, lp.playback || {}, { streamMode: "smooth", quality: "1080" });
        localStorage.setItem("xuper_local_profile_v1", JSON.stringify(lp));
      }
      if (window.X) {
        window.X.streamMode = "smooth";
        if (window.X.playback) {
          window.X.playback.streamMode = "smooth";
          window.X.playback.quality = "1080";
        }
      }
    }
  } catch (_) {}
  var api = window.xuperDesktopInfo || null;
  var returnToSportsOnExit = false;
  window.__xuperSetReturnToSports = function (v) { returnToSportsOnExit = !!v; };
  /* Detección automática de soporte HEVC/H.265 en esta PC: evita esperar 4.5s de pantalla negra
     cuando el perfil gráfico no decodifica H.265 nativamente y arranca directo en H.264. */
  try {
    var savedPreferH264 = localStorage.getItem("sm_prefer_h264") === "1";
    var nativeHevcOk = true;
    if (typeof MediaSource !== "undefined" && typeof MediaSource.isTypeSupported === "function") {
      nativeHevcOk = MediaSource.isTypeSupported('video/mp4; codecs="hvc1.1.6.L93.B0"') ||
                     MediaSource.isTypeSupported('video/mp4; codecs="hev1.1.6.L93.B0"');
    }
    if (savedPreferH264 || !nativeHevcOk) {
      window.__xtAutoPreferH264 = true;
      window.__xtFixVideoActive = true;
    }
  } catch (_) {}
  var overlay = document.getElementById("desktop-cast-overlay");
  var openButton = document.getElementById("desktop-cast-open");
  var closeButton = document.getElementById("desktop-cast-close");
  var refreshButton = document.getElementById("desktop-cast-refresh");
  var stopButton = document.getElementById("desktop-cast-stop");
  var fullButton = document.getElementById("desktop-fullscreen");
  var aspectButton = document.getElementById("desktop-aspect");
  var list = document.getElementById("desktop-cast-list");
  var status = document.getElementById("desktop-cast-status");
  var busy = false;
  var customPlayerActive = false;
  var dpbBridge = null;
  var exitCustomCatalogFn = null;

  function playerIsActive() {
    var player = document.getElementById("screen-player");
    return !!(player && player.classList.contains("is-active") && !player.classList.contains("is-mini"));
  }
  function exitActivePlayer() {
    if (customPlayerActive && typeof exitCustomCatalogFn === "function") {
      exitCustomCatalogFn();
      return;
    }
    if (window.__xuper && typeof window.__xuper.exitPlayer === "function") {
      window.__xuper.exitPlayer();
      return;
    }
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", keyCode: 27, which: 27, bubbles: true }));
  }
  function isTextEntry(target) {
    if (!target) return false;
    var tag = String(target.tagName || "").toLowerCase();
    return tag === "input" || tag === "textarea" || tag === "select" || target.isContentEditable;
  }
  /* CRITICAL: Prevent app.js TV-remote global handlers (Backspace = BACK, arrows, Space)
     from firing when the user is typing or deleting inside any PC text input! */
  ["keydown", "keyup", "keypress"].forEach(function (evName) {
    window.addEventListener(evName, function (ev) {
      if (isTextEntry(ev.target) && ev.key !== "Escape") {
        ev.stopPropagation();
      }
    }, true);
  });
  function playback() {
    var value = window.__xuperDesktopPlayback;
    if (!value || !value.url) return null;
    if (Date.now() - Number(value.updatedAt || 0) > 8 * 60 * 60 * 1000) return null;
    return value;
  }
  function setStatus(message) {
    if (status) status.textContent = String(message || "");
  }
  function setBusy(value) {
    busy = !!value;
    if (refreshButton) refreshButton.disabled = busy;
    if (stopButton) stopButton.disabled = busy;
  }
  function clearList() {
    if (list) while (list.firstChild) list.removeChild(list.firstChild);
  }
  function emptyMessage(message) {
    clearList();
    var node = document.createElement("div");
    node.className = "desktop-cast-empty";
    node.textContent = message;
    list.appendChild(node);
  }
  function closeDialog() {
    if (!overlay) return;
    overlay.classList.remove("is-open");
  }
  function openDialog() {
    if (!api || !overlay) {
      setStatus("La transmisión no está disponible en esta versión.");
      return;
    }
    if (!playerIsActive() || !playback()) {
      setStatus("Primero inicia un canal, película o capítulo de SpiderMonkey TV.");
      return;
    }
    overlay.classList.add("is-open");
    if (closeButton && closeButton.focus) closeButton.focus();
    refreshDevices();
  }
  async function castTo(deviceId, deviceName) {
    var current = playback();
    if (!current) {
      setStatus("No hay una reproducción activa de SpiderMonkey TV.");
      return;
    }
    setBusy(true);
    setStatus("Conectando con " + (deviceName || "el televisor") + "…");
    try {
      var result = await api.castToDlnaDevice({ deviceId: deviceId, playback: current });
      setStatus("Transmitiendo en " + (result.device || deviceName || "el televisor") + ". Puedes seguir usando la PC.");
    } catch (err) {
      setStatus((err && err.message) || "No se pudo iniciar la transmisión.");
    } finally {
      setBusy(false);
    }
  }
  async function refreshDevices() {
    if (!api || busy) return;
    setBusy(true);
    setStatus("Buscando televisores y reproductores DLNA/UPnP…");
    emptyMessage("Buscando dispositivos en la red local…");
    try {
      var devices = await api.discoverDlnaDevices();
      clearList();
      if (!devices || !devices.length) {
        emptyMessage("No se encontraron reproductores DLNA. Comprueba que el televisor esté encendido, en la misma red y que UPnP esté habilitado.");
        setStatus("Búsqueda terminada: no se encontraron dispositivos compatibles.");
        return;
      }
      devices.forEach(function (device) {
        var button = document.createElement("button");
        button.type = "button";
        button.className = "desktop-cast-device focusable";
        var copy = document.createElement("span");
        var name = document.createElement("span");
        name.className = "desktop-cast-device-name";
        name.textContent = device.name || "Televisor DLNA";
        var detail = document.createElement("span");
        detail.className = "desktop-cast-device-detail";
        detail.textContent = [device.manufacturer, device.model, device.address].filter(Boolean).join(" · ") || "DLNA / UPnP";
        copy.appendChild(name);
        copy.appendChild(detail);
        var action = document.createElement("span");
        action.className = "desktop-cast-device-action";
        action.textContent = "Transmitir";
        button.appendChild(copy);
        button.appendChild(action);
        button._activate = function () { castTo(device.id, device.name); };
        button.addEventListener("click", function () { castTo(device.id, device.name); });
        list.appendChild(button);
      });
      setStatus(devices.length + (devices.length === 1 ? " dispositivo compatible encontrado." : " dispositivos compatibles encontrados."));
    } catch (err) {
      emptyMessage("No se pudo explorar la red local.");
      setStatus((err && err.message) || "Error al buscar dispositivos DLNA.");
    } finally {
      setBusy(false);
    }
  }
  async function stopCasting() {
    if (!api || busy) return;
    setBusy(true);
    setStatus("Deteniendo la transmisión…");
    try {
      await api.stopDlnaCasting();
      setStatus("Transmisión detenida.");
    } catch (err) {
      setStatus((err && err.message) || "No se pudo detener la transmisión.");
    } finally {
      setBusy(false);
    }
  }
  function applyFullscreenUi(isFs) {
    var on = !!isFs;
    if (fullButton) fullButton.textContent = on ? "✕ Salir pantalla completa" : "⛶ Pantalla completa";
    if (document.body) document.body.classList.toggle("xuper-window-fullscreen", on);
    syncGlobalQuitButton();
  }
  var lastFsToggleAt = 0;
  async function toggleFullscreen(ev) {
    if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
    var now = Date.now();
    if (now - lastFsToggleAt < 300) return;
    lastFsToggleAt = now;
    try {
      var isFs = false;
      if (api && typeof api.toggleFullscreen === "function") {
        isFs = !!(await api.toggleFullscreen());
      } else if (document.fullscreenElement) {
        await document.exitFullscreen();
        isFs = false;
      } else {
        await document.documentElement.requestFullscreen();
        isFs = true;
      }
      applyFullscreenUi(isFs);
    } catch (err) {
      setStatus("No se pudo cambiar a pantalla completa.");
    }
  }
  var aspectModes = [
    { key: "cover", label: "Pantalla completa" },
    { key: "contain", label: "Normal" },
    { key: "16-9", label: "Estirar 16:9" },
    { key: "4-3", label: "4:3" }
  ];
  function readAspectIndex() {
    try {
      var stored = JSON.parse(localStorage.getItem("xuper_global_playback_v1") || "{}");
      var index = Number(stored.screen);
      return index >= 0 && index < aspectModes.length ? index : 0;
    } catch (_) { return 0; }
  }
  var aspectIndex = readAspectIndex();
  function updateAspectButton() {
    if (!aspectButton) return;
    var label = aspectModes[aspectIndex].label;
    aspectButton.textContent = "▣ Formato: " + label;
    aspectButton.title = "Formato actual: " + label + ". Clic para cambiar.";
  }
  function cycleAspect() {
    aspectIndex = (aspectIndex + 1) % aspectModes.length;
    try {
      window.dispatchEvent(new CustomEvent("xuper-pc-aspect-change", { detail: aspectModes[aspectIndex].key }));
    } catch (_) {}
    updateAspectButton();
  }
  if (aspectButton) {
    aspectButton._activate = cycleAspect;
    aspectButton.addEventListener("click", cycleAspect);
    updateAspectButton();
  }
  function isFixUrl(u) {
    return /(?:[?&]h264=1(?:&|$)|\/fix\?)/i.test(String(u || ""));
  }
  var autoCodecTimer = null;
  var autoCodecTriedUrl = "";
  function clearAutoCodecTimer() {
    if (autoCodecTimer) { clearTimeout(autoCodecTimer); autoCodecTimer = null; }
  }
  function switchVideoCodec(forceH264, isAuto) {
    if (window.__xuper && window.__xuper.state && window.__xuper.state.episodeSwitchTimer) return;
    var v = document.getElementById("player-video");
    if (!v) return;
    var pb = playback();
    var rawUrl = (v.__xtRawSrc && !/^blob:/i.test(v.__xtRawSrc) ? v.__xtRawSrc : "") ||
                 (pb && pb.url ? pb.url : "") ||
                 (v.currentSrc && !/^blob:/i.test(v.currentSrc) ? v.currentSrc : "");
    if (!rawUrl) return;
    var currentlyH264 = !!window.__xtFixVideoActive || isFixUrl(rawUrl);
    var wantH264 = typeof forceH264 === "boolean" ? forceH264 : !currentlyH264;
    var existingStart = 0;
    try {
      var parsed = new URL(rawUrl);
      existingStart = Math.max(0, Number(parsed.searchParams.get("start") || 0));
    } catch (_) {}
    var totEl = document.getElementById("vod-time-total");
    var totM = String(totEl && totEl.textContent || "").trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    var maxDur = totM ? (totM[3] != null ? (Number(totM[1]) * 3600 + Number(totM[2]) * 60 + Number(totM[3])) : (Number(totM[1]) * 60 + Number(totM[2]))) : 0;
    var pos = Math.max(0, Math.floor(existingStart + (Number(v.currentTime) || 0)));
    if (maxDur > 180 && pos >= maxDur - 15) pos = 0;

    var nextUrl = "";
    if (wantH264) {
      window.__xtFixVideoActive = true;
      if (!isFixUrl(rawUrl)) v.__xtPreFixUrl = rawUrl;
      if (/^http:\/\/127\.0\.0\.1:8795\/s\//i.test(rawUrl)) {
        try {
          var uOn = new URL(rawUrl);
          uOn.searchParams.set("h264", "1");
          if (pos > 0) uOn.searchParams.set("start", String(pos));
          else uOn.searchParams.delete("start");
          uOn.searchParams.set("_r", String(Date.now()));
          nextUrl = uOn.toString();
        } catch (_) {}
      }
      if (!nextUrl) {
        var origSrc = rawUrl;
        if (/^http:\/\/127\.0\.0\.1:8795\/fix\?/i.test(rawUrl)) {
          try { origSrc = new URL(rawUrl).searchParams.get("src") || rawUrl; } catch (_) {}
        }
        nextUrl = "http://127.0.0.1:8795/fix?src=" + encodeURIComponent(origSrc) + (pos > 0 ? "&start=" + pos : "") + "&_r=" + Date.now();
      }
    } else {
      window.__xtFixVideoActive = false;
      var baseBack = v.__xtPreFixUrl || rawUrl;
      if (/^http:\/\/127\.0\.0\.1:8795\/s\//i.test(baseBack)) {
        try {
          var uOff = new URL(baseBack);
          uOff.searchParams.delete("h264");
          if (pos > 0) uOff.searchParams.set("start", String(pos));
          else uOff.searchParams.delete("start");
          uOff.searchParams.set("_r", String(Date.now()));
          nextUrl = uOff.toString();
        } catch (_) {}
      } else if (/^http:\/\/127\.0\.0\.1:8795\/fix\?/i.test(baseBack)) {
        try { nextUrl = new URL(baseBack).searchParams.get("src") || ""; } catch (_) {}
      } else {
        nextUrl = baseBack;
      }
    }
    if (!nextUrl) return;
    clearAutoCodecTimer();
    var stEl = document.getElementById("player-status");
    if (stEl) {
      stEl.textContent = wantH264
        ? (isAuto ? "Optimizando imagen a H.264 automáticamente…" : "Cambiando a codificador H.264…")
        : "Cambiando a codificador normal…";
      stEl.classList.add("is-active");
    }
    try {
      v.pause();
      if (window.XuperDesktopMedia) window.XuperDesktopMedia.stop(v);
      v.removeAttribute("src");
    } catch (_) {}
    setTimeout(function () {
      try {
        window.__xtFixVideoActive = wantH264;
        v.src = nextUrl;
        if (window.__xuper && typeof window.__xuper.syncRelayState === "function") {
          window.__xuper.syncRelayState(nextUrl);
        }
        var p = v.play();
        if (p && p.catch) p.catch(function () {});
      } catch (_) {}
    }, 60);
  }
  function isLiveUrlOrMode(u) {
    var s = String(u || "");
    if (/\.m3u8(?:$|[?#])|\/hls\/|\/liveTs\?/i.test(s)) return true;
    if (window.__xuperHls) return true;
    var sp = document.getElementById("screen-player");
    if (sp && sp.classList.contains("is-active") && !sp.classList.contains("is-vod")) return true;
    var liveBar = document.getElementById("player-infobar");
    return !!(liveBar && liveBar.classList.contains("is-active"));
  }
  function armAutoCodecFallback() {
    clearAutoCodecTimer();
    if (window.__xuper && window.__xuper.state && window.__xuper.state.episodeSwitchTimer) return;
    var v = document.getElementById("player-video");
    if (!v || !playerIsActive()) return;
    var cur = String(v.__xtRawSrc || v.src || "");
    if (!cur || isFixUrl(cur) || window.__xtFixVideoActive || isLiveUrlOrMode(cur)) return;
    if (!/:8795\/s\//.test(cur) && !/^https?:\/\//i.test(cur)) return;
    var baseKey = cur.split("?")[0];
    if (autoCodecTriedUrl === baseKey) return;
    var hasStartOffset = /[?&]start=[1-9]/.test(cur);
    autoCodecTimer = setTimeout(function () {
      autoCodecTimer = null;
      if (!playerIsActive() || window.__xtFixVideoActive || v.paused) return;
      var hasFrame = v.readyState >= 2 && Number(v.videoWidth || 0) > 0;
      if (!hasFrame) {
        autoCodecTriedUrl = baseKey;
        try { localStorage.setItem("sm_prefer_h264", "1"); } catch (_) {}
        switchVideoCodec(true, true);
      }
    }, hasStartOffset ? 7500 : 4500);
  }
  var pvAuto = document.getElementById("player-video");
  if (pvAuto) {
    pvAuto.addEventListener("loadstart", armAutoCodecFallback);
    pvAuto.addEventListener("loadeddata", function () {
      if (Number(pvAuto.videoWidth || 0) > 0) clearAutoCodecTimer();
    });
    pvAuto.addEventListener("canplay", function () {
      if (Number(pvAuto.videoWidth || 0) > 0) clearAutoCodecTimer();
    });
    pvAuto.addEventListener("playing", function () {
      if (Number(pvAuto.videoWidth || 0) > 0) clearAutoCodecTimer();
    });
    pvAuto.addEventListener("resize", function () {
      if (Number(pvAuto.videoWidth || 0) > 0) clearAutoCodecTimer();
    });
    pvAuto.addEventListener("error", function () {
      if (!playerIsActive() || window.__xtFixVideoActive) return;
      var code = pvAuto.error && pvAuto.error.code;
      if (code === 3 || code === 4) {
        var cur = String(pvAuto.__xtRawSrc || pvAuto.src || "");
        var baseKey = cur.split("?")[0];
        if (cur && !isFixUrl(cur) && !isLiveUrlOrMode(cur) && autoCodecTriedUrl !== baseKey) {
          autoCodecTriedUrl = baseKey;
          switchVideoCodec(true, true);
        }
      }
    });
  }
  window.addEventListener("xuper-pc-aspect-sync", function (event) {
    var index = aspectModes.map(function (item) { return item.key; }).indexOf(event && event.detail);
    if (index >= 0) {
      aspectIndex = index;
      updateAspectButton();
    }
  });

  if (openButton) { openButton._activate = openDialog; openButton.addEventListener("click", openDialog); }
  if (closeButton) { closeButton._activate = closeDialog; closeButton.addEventListener("click", closeDialog); }
  if (refreshButton) { refreshButton._activate = refreshDevices; refreshButton.addEventListener("click", refreshDevices); }
  if (stopButton) { stopButton._activate = stopCasting; stopButton.addEventListener("click", stopCasting); }
  if (fullButton) { fullButton._activate = toggleFullscreen; fullButton.addEventListener("click", toggleFullscreen); }

  /* =========================================================================
     PC MOUSE PLAYER BAR (Seek, Play/Pause, -10s/+10s, Volume, HD Quality)
     ========================================================================= */
  function fmtTime(sec) {
    if (!isFinite(sec) || sec < 0) return "00:00:00";
    var s = Math.floor(sec);
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var r = s % 60;
    var pad = function (n) { return n < 10 ? "0" + n : String(n); };
    return pad(h) + ":" + pad(m) + ":" + pad(r);
  }

  function mountDesktopPlayerBar() {
    var screenPlayer = document.getElementById("screen-player");
    var video = document.getElementById("player-video");
    var vodBar = document.getElementById("player-vod-infobar");
    var liveBar = document.getElementById("player-infobar");
    var track = document.getElementById("vod-seekbar");
    var bufferedEl = document.getElementById("vod-seek-buffered");
    var playedEl = document.getElementById("vod-seek-progress");
    var thumbEl = document.getElementById("vod-seek-thumb");
    var curTimeEl = document.getElementById("vod-time-current");
    var totTimeEl = document.getElementById("vod-time-total");
    var bottomRow = vodBar && vodBar.querySelector(".vod-bottom-row");
    var topTools = screenPlayer && screenPlayer.querySelector(".desktop-player-tools");
    if (!screenPlayer || !video || !vodBar || !track || !bottomRow || document.getElementById("dpb-native-controls")) return;

    var hoverTimeEl = document.createElement("div");
    hoverTimeEl.id = "dpb-hover-time";
    hoverTimeEl.className = "dpb-hover-time";
    hoverTimeEl.textContent = "00:00:00";
    track.appendChild(hoverTimeEl);

    var oldTips = bottomRow.querySelector(".vod-infobar-tips");
    if (oldTips) oldTips.style.display = "none";

    var controls = document.createElement("div");
    controls.id = "dpb-native-controls";
    controls.className = "dpb-native-controls";
    controls.innerHTML =
      '<button type="button" class="dpb-btn" id="dpb-back" title="Retroceder 10s (←)">↺ -10s</button>' +
      '<button type="button" class="dpb-btn dpb-play" id="dpb-play" title="Pausa / Reproducir (Espacio)">❚❚</button>' +
      '<button type="button" class="dpb-btn" id="dpb-fwd" title="Adelantar 10s (→)">+10s ↻</button>' +
      '<button type="button" class="dpb-btn dpb-series-only" id="dpb-episodes" title="Elegir capítulo">📺 Capítulos</button>' +
      '<button type="button" class="dpb-btn dpb-series-only" id="dpb-next-ep" title="Siguiente capítulo">⏭ Sig. cap.</button>' +
      '<button type="button" class="dpb-btn dpb-subs" id="dpb-subs" title="Subtítulos en español (CC)">CC Español</button>' +
      '<div class="dpb-speed-wrap" id="dpb-speed-wrap">' +
        '<button type="button" class="dpb-btn dpb-speed" id="dpb-speed" title="Elegir velocidad de reproducción ([ / ])">⚡ 1× ▾</button>' +
        '<div class="dpb-speed-menu" id="dpb-speed-menu">' +
          '<button type="button" class="dpb-speed-opt" data-rate="0.75">0.75×</button>' +
          '<button type="button" class="dpb-speed-opt is-active" data-rate="1">1× (Normal)</button>' +
          '<button type="button" class="dpb-speed-opt" data-rate="1.25">1.25×</button>' +
          '<button type="button" class="dpb-speed-opt" data-rate="1.5">1.5×</button>' +
          '<button type="button" class="dpb-speed-opt" data-rate="1.75">1.75×</button>' +
          '<button type="button" class="dpb-speed-opt" data-rate="2">2×</button>' +
          '<button type="button" class="dpb-speed-opt" data-rate="2.5">2.5×</button>' +
          '<button type="button" class="dpb-speed-opt" data-rate="3">3×</button>' +
          '<button type="button" class="dpb-speed-opt" data-rate="4">4×</button>' +
        '</div>' +
      '</div>' +
      '<button type="button" class="dpb-btn dpb-quality" id="dpb-quality" title="Cambiar calidad de video">HD</button>' +
      '<button type="button" class="dpb-btn dpb-mute" id="dpb-mute" title="Silenciar (M)">🔊</button>' +
      '<input type="range" class="dpb-vol" id="dpb-vol" min="0" max="100" value="100" aria-label="Volumen">';
    bottomRow.appendChild(controls);

    var topBackBtn = document.getElementById("dpb-exit");
    if (!topBackBtn) {
      topBackBtn = document.createElement("button");
      topBackBtn.type = "button";
      topBackBtn.id = "dpb-exit";
      topBackBtn.className = "desktop-tool-button dpb-top-back";
      topBackBtn.textContent = "← Volver";
      topBackBtn.title = "Volver (Esc)";
      screenPlayer.appendChild(topBackBtn);
    }

    var toolsMenuBtn = document.getElementById("desktop-tools-menu-btn");
    var toolsMenu = document.getElementById("desktop-tools-menu");
    if (toolsMenuBtn && toolsMenu) {
      toolsMenuBtn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        toolsMenu.classList.toggle("is-open");
        showBar();
      });
      toolsMenu.addEventListener("click", function (ev) {
        ev.stopPropagation();
        if (ev.target && ev.target.closest && ev.target.closest("button")) {
          toolsMenu.classList.remove("is-open");
        }
      });
      document.addEventListener("click", function () {
        toolsMenu.classList.remove("is-open");
      });
    }

    var toolsHost = toolsMenu || topTools;
    if (toolsHost && !document.getElementById("dpb-live-quality")) {
      var liveQual = document.createElement("button");
      liveQual.type = "button";
      liveQual.id = "dpb-live-quality";
      liveQual.className = "desktop-tool-button dpb-quality dpb-live-only";
      liveQual.textContent = "HD";
      toolsHost.insertBefore(liveQual, toolsHost.firstChild);
    }
    if (topTools && !document.getElementById("dpb-live-volume-wrap")) {
      var liveVolWrap = document.createElement("div");
      liveVolWrap.id = "dpb-live-volume-wrap";
      liveVolWrap.className = "dpb-live-volume-wrap dpb-live-only";
      var liveMute = document.createElement("button");
      liveMute.type = "button";
      liveMute.id = "dpb-live-mute";
      liveMute.className = "dpb-live-mute-btn";
      liveMute.textContent = "🔊";
      liveMute.title = "Silenciar (M)";
      liveMute.addEventListener("click", function (ev) {
        ev.stopPropagation();
        video.muted = !video.muted;
        persistAudioPref(video.volume, video.muted);
        updateBarState();
        showBar();
      });
      var liveVol = document.createElement("input");
      liveVol.type = "range";
      liveVol.id = "dpb-live-vol";
      liveVol.className = "dpb-vol dpb-live-vol";
      liveVol.min = "0";
      liveVol.max = "100";
      liveVol.value = "100";
      liveVol.setAttribute("aria-label", "Volumen TV en vivo");
      liveVol.addEventListener("input", function (ev) {
        ev.stopPropagation();
        var v = Math.max(0, Math.min(1, Number(liveVol.value) / 100));
        video.volume = v;
        video.muted = v === 0;
        persistAudioPref(video.volume, video.muted);
        updateBarState();
        showBar();
      });
      liveVolWrap.addEventListener("click", function (ev) { ev.stopPropagation(); });
      liveVolWrap.addEventListener("wheel", function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        var delta = ev.deltaY < 0 ? 0.05 : -0.05;
        var next = Math.max(0, Math.min(1, (video.muted ? 0 : video.volume) + delta));
        video.volume = next;
        video.muted = next === 0;
        persistAudioPref(video.volume, video.muted);
        updateBarState();
        showBar();
      }, { passive: false });
      liveVolWrap.appendChild(liveMute);
      liveVolWrap.appendChild(liveVol);
      var ddNode = document.getElementById("desktop-tools-dropdown");
      if (!document.getElementById("dpb-prev-channel")) {
        var prevChBtn = document.createElement("button");
        prevChBtn.type = "button";
        prevChBtn.id = "dpb-prev-channel";
        prevChBtn.className = "desktop-tool-button dpb-prev-channel dpb-live-only";
        prevChBtn.textContent = "↩ Anterior";
        prevChBtn.title = "Canal anterior (B)";
        prevChBtn.addEventListener("click", function (ev) {
          ev.stopPropagation();
          if (window.__xuper && typeof window.__xuper.previousChannel === "function") {
            window.__xuper.previousChannel();
          }
          showBar();
        });
        if (ddNode && ddNode.parentNode === topTools) topTools.insertBefore(prevChBtn, ddNode);
        else topTools.appendChild(prevChBtn);
      }
      if (ddNode && ddNode.parentNode === topTools) topTools.insertBefore(liveVolWrap, ddNode);
      else topTools.appendChild(liveVolWrap);
    }

    var exitBtn = document.getElementById("dpb-exit");
    var backBtn = document.getElementById("dpb-back");
    var playBtn = document.getElementById("dpb-play");
    var fwdBtn = document.getElementById("dpb-fwd");
    var epsBtn = document.getElementById("dpb-episodes");
    var nextEpBtn = document.getElementById("dpb-next-ep");
    var subsBtn = document.getElementById("dpb-subs");
    var speedBtn = document.getElementById("dpb-speed");
    var speedMenu = document.getElementById("dpb-speed-menu");
    var qualityBtn = document.getElementById("dpb-quality");
    var liveQualityBtn = document.getElementById("dpb-live-quality");
    var liveMuteBtn = document.getElementById("dpb-live-mute");
    var liveVolRange = document.getElementById("dpb-live-vol");
    var muteBtn = document.getElementById("dpb-mute");
    var volRange = document.getElementById("dpb-vol");
    var VOL_KEY = "sm_player_volume";
    var MUTE_KEY = "sm_player_muted";
    function readAudioPref() {
      var vol = 1, muted = false;
      try {
        var rv = localStorage.getItem(VOL_KEY);
        if (rv !== null && rv !== "") {
          var n = Number(rv);
          if (isFinite(n) && n >= 0 && n <= 1) vol = n;
        }
        muted = localStorage.getItem(MUTE_KEY) === "1";
      } catch (_) {}
      return { volume: vol, muted: muted };
    }
    function persistAudioPref(vol, muted) {
      try {
        localStorage.setItem(VOL_KEY, String(Math.max(0, Math.min(1, Number(vol) || 0))));
        localStorage.setItem(MUTE_KEY, muted ? "1" : "0");
      } catch (_) {}
    }
    var initPref = readAudioPref();
    try { video.volume = initPref.volume; video.muted = !!initPref.muted; } catch (_) {}
    var speeds = [0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];
    var speedIdx = 1;

    function applySpeed(idx) {
      speedIdx = ((idx % speeds.length) + speeds.length) % speeds.length;
      var r = speeds[speedIdx];
      try { video.preservesPitch = true; video.playbackRate = r; } catch (_) {}
      if (speedBtn) speedBtn.textContent = "⚡ " + r + "× ▾";
      if (speedMenu) {
        var opts = speedMenu.querySelectorAll(".dpb-speed-opt");
        for (var i = 0; i < opts.length; i++) {
          opts[i].classList.toggle("is-active", Number(opts[i].getAttribute("data-rate")) === r);
        }
      }
    }
    if (speedBtn && speedMenu) {
      speedBtn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        speedMenu.classList.toggle("is-open");
        showBar();
      });
      speedMenu.addEventListener("click", function (ev) {
        ev.stopPropagation();
        var opt = ev.target && ev.target.closest && ev.target.closest(".dpb-speed-opt");
        if (!opt) return;
        var rate = Number(opt.getAttribute("data-rate"));
        var found = speeds.indexOf(rate);
        if (found >= 0) applySpeed(found);
        speedMenu.classList.remove("is-open");
        showBar();
      });
      document.addEventListener("click", function () {
        speedMenu.classList.remove("is-open");
      });
    }

    function updateSubsButton() {
      if (!subsBtn) return;
      var tracks = video.textTracks;
      var anyShowing = false;
      if (tracks && tracks.length) {
        for (var i = 0; i < tracks.length; i++) {
          if (tracks[i].mode === "showing") { anyShowing = true; break; }
        }
      }
      var appSubSwitch = document.getElementById("dps-sub-switch");
      var appSubOn = !!(appSubSwitch && appSubSwitch.classList.contains("is-on"));
      subsBtn.classList.toggle("is-on", anyShowing || appSubOn);
      subsBtn.textContent = (anyShowing || appSubOn) ? "CC Español ✓" : "CC Español";
    }
    if (subsBtn) {
      subsBtn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        var tracks = video.textTracks;
        if (tracks && tracks.length) {
          var esIdx = -1, anyOn = false;
          for (var i = 0; i < tracks.length; i++) {
            if (tracks[i].mode === "showing") anyOn = true;
            if (esIdx < 0 && /^es|spa|espa/i.test(String(tracks[i].language || tracks[i].label || ""))) esIdx = i;
          }
          if (esIdx < 0) esIdx = 0;
          for (var j = 0; j < tracks.length; j++) {
            tracks[j].mode = (!anyOn && j === esIdx) ? "showing" : "disabled";
          }
          updateSubsButton();
          showBar();
          return;
        }
        var cfgBtn = document.getElementById("psv-btn-config");
        var dpsDlg = document.getElementById("dialog-playsettings");
        if (dpsDlg && dpsDlg.classList.contains("is-open")) {
          var exitDps = document.getElementById("dps-btn-exit");
          if (exitDps) exitDps.click();
        } else if (cfgBtn) {
          cfgBtn.click();
        } else if (dpsDlg) {
          dpsDlg.classList.add("is-open");
        }
        updateSubsButton();
        showBar();
      });
    }

    var hideTimer = null;
    var hoveringBar = false;
    var hoveringTopTools = false;
    var scrubbing = false;
    var hlsLevels = [];
    var currentHlsLevel = -1;

    function parseClockSec(text) {
      var m = String(text || "").trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
      if (!m) return 0;
      return m[3] != null ? (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) : (Number(m[1]) * 60 + Number(m[2]));
    }
    function isRelayVod() {
      var u = String(video.__xtRawSrc || video.src || (playback() && playback().url) || "");
      return /:8795\/(?:[st]\/|fix\?)/.test(u);
    }
    function getRelayStartOffset() {
      var u = String(video.__xtRawSrc || video.src || "");
      var m = /[?&]start=(\d+)/.exec(u);
      var st = m ? Math.max(0, parseInt(m[1], 10) || 0) : 0;
      var dur = getEffectiveDuration();
      if (dur > 180 && st >= dur - 5) return 0;
      return st;
    }
    var subOverlayEl = document.getElementById("player-subtitles");
    var statusOverlayEl = document.getElementById("player-status");
    /* Nunca silenciar el vídeo automáticamente durante seek/buffering: evita que el
       icono de volumen aparezca en mute o quede pegado si el seek se interrumpe. */
    function holdAudioWhileLoading() {}
    function clearSubtitlesDuringSeek() {
      if (!subOverlayEl) subOverlayEl = document.getElementById("player-subtitles");
      if (subOverlayEl) {
        subOverlayEl.classList.add("dpb-subs-hidden");
        subOverlayEl.textContent = "";
      }
      holdAudioWhileLoading(true);
    }
    function syncVideoOverlayAndSubs() {
      if (!playerIsActive()) return;
      if (!subOverlayEl) subOverlayEl = document.getElementById("player-subtitles");
      if (!statusOverlayEl) statusOverlayEl = document.getElementById("player-status");
      var hasFrame = video.readyState >= 2 && Number(video.videoWidth || 0) > 0 && !video.seeking && pendingDebounceTarget === null;
      if (hasFrame) {
        video.classList.add("is-active");
        if (statusOverlayEl && statusOverlayEl.classList.contains("is-active")) {
          statusOverlayEl.classList.remove("is-active");
          statusOverlayEl.textContent = "";
        }
        if (subOverlayEl) subOverlayEl.classList.remove("dpb-subs-hidden");
        holdAudioWhileLoading(false);
      } else if (video.seeking || video.readyState < 2 || Number(video.videoWidth || 0) === 0 || pendingDebounceTarget !== null) {
        if (subOverlayEl) subOverlayEl.classList.add("dpb-subs-hidden");
        holdAudioWhileLoading(true);
      }
    }
    function getEffectiveDuration() {
      var isVodContext = isRelayVod() || !!(vodBar && vodBar.classList.contains("is-active") && !(liveBar && liveBar.classList.contains("is-active")));
      var minDur = isVodContext ? 30 : 180;
      if (isFinite(video.duration) && video.duration > minDur && video.duration < 86400) return video.duration;
      if (liveBar && liveBar.classList.contains("is-active") && !isRelayVod()) return 0;
      var parsed = parseClockSec(totTimeEl && totTimeEl.textContent);
      return (parsed > minDur && parsed < 86400) ? parsed : 0;
    }
    function isLivePlaybackMode() {
      if (isRelayVod() || customPlayerActive) return false;
      if (window.__xuper && window.__xuper.state && window.__xuper.state.playerMode) {
        return window.__xuper.state.playerMode === "live";
      }
      if (screenPlayer && screenPlayer.classList.contains("is-vod")) return false;
      if (vodBar && vodBar.classList.contains("is-active")) return false;
      return true;
    }
    function isSeekableVod() {
      if (isLivePlaybackMode()) return false;
      if (isRelayVod()) return true;
      if (vodBar && vodBar.classList.contains("is-active")) return true;
      var titleEl = document.getElementById("vod-infobar-title");
      if (titleEl && titleEl.textContent && titleEl.textContent.trim() && !(liveBar && liveBar.classList.contains("is-active"))) return true;
      return getEffectiveDuration() > 30;
    }

    function hideControls() {
      if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
      vodBar.classList.remove("dpb-mouse-visible", "is-visible");
      if (!video.paused) vodBar.classList.remove("is-active");
      if (liveBar) liveBar.classList.remove("dpb-mouse-visible");
      if (topTools) topTools.classList.remove("is-visible");
      if (topBackBtn) topBackBtn.classList.remove("is-visible");
      if (toolsMenu) toolsMenu.classList.remove("is-open");
      screenPlayer.classList.add("dpb-controls-hidden");
    }
    var inShowBar = false;
    function showBar() {
      if (!playerIsActive()) return;
      screenPlayer.classList.remove("dpb-controls-hidden");
      var isVod = isSeekableVod();
      if (isVod) {
        if (liveBar) liveBar.classList.remove("dpb-mouse-visible");
        vodBar.classList.add("is-visible", "dpb-mouse-visible");
      } else if (liveBar) {
        vodBar.classList.remove("dpb-mouse-visible", "is-visible");
        liveBar.classList.add("dpb-mouse-visible");
      }
      if (!inShowBar) {
        inShowBar = true;
        try { updateBarState(); } finally { inShowBar = false; }
      }
      if (topTools) topTools.classList.add("is-visible");
      if (topBackBtn) topBackBtn.classList.add("is-visible");
      if (hideTimer) clearTimeout(hideTimer);
      hideTimer = setTimeout(function () {
        hideTimer = null;
        if (
          !hoveringBar &&
          !hoveringTopTools &&
          !scrubbing &&
          !video.paused &&
          !(speedMenu && speedMenu.classList.contains("is-open")) &&
          !(toolsMenu && toolsMenu.classList.contains("is-open"))
        ) {
          hideControls();
        }
      }, 3600);
    }

    var lastKnownVideoW = 0;
    var lastKnownVideoH = 0;
    function applyQualityToButton(btn) {
      if (!btn) return;
      var hNow = Number(video.videoHeight || 0);
      var wNow = Number(video.videoWidth || 0);
      if (hNow > 0) { lastKnownVideoH = hNow; lastKnownVideoW = wNow; }
      var h = hNow > 0 ? hNow : lastKnownVideoH;
      var w = wNow > 0 ? wNow : lastKnownVideoW;
      var videoLevels = hlsLevels.filter(function (l) { return l.isVideo; });
      if (videoLevels.length > 1) {
        var active = videoLevels.find(function (l) { return l.index === currentHlsLevel; });
        var labelH = (active && active.height) || h;
        btn.textContent = (labelH >= 720 ? ("HD " + labelH + "p") : (labelH ? (labelH + "p") : "Calidad")) + " ▾";
        btn.title = "Clic para cambiar entre " + videoLevels.map(function (l) { return l.height + "p"; }).join(" / ");
        btn.disabled = false;
        btn.classList.remove("is-fixed");
        btn.style.display = "";
      } else if (h > 0) {
        btn.textContent = (h >= 720 ? "HD " : "") + h + "p (única)";
        btn.title = "Esta señal solo emite en " + w + "×" + h + " desde el servidor";
        btn.disabled = true;
        btn.classList.add("is-fixed");
        btn.style.display = "";
      } else {
        btn.style.display = "none";
      }
    }
    function updateQualityLabel() {
      applyQualityToButton(qualityBtn);
      applyQualityToButton(liveQualityBtn);
    }

    var debounceSeekTimer = null;
    var pendingDebounceTarget = null;
    function actualizarProgreso(tiempoActual, duracionTotal, fromExternal) {
      if (fromExternal && (scrubbing || pendingDebounceTarget !== null)) return pendingDebounceTarget || 0;
      if (!isFinite(duracionTotal) || duracionTotal <= 0) return 0;
      var clamped = Math.max(0, Math.min(duracionTotal, Math.round(Number(tiempoActual) || 0)));
      var porcentaje = ((clamped / duracionTotal) * 100).toFixed(2) + "%";
      playedEl.style.width = porcentaje;
      thumbEl.style.left = porcentaje;
      if (curTimeEl) curTimeEl.textContent = fmtTime(clamped);
      if (totTimeEl) totTimeEl.textContent = fmtTime(duracionTotal);
      return clamped;
    }
    window.__xuperActualizarProgreso = actualizarProgreso;
    function tryInBufferSeek(targetSec) {
      if (!isRelayVod()) return false;
      var buf = video.buffered;
      if (!buf || !buf.length) return false;
      var offset = getRelayStartOffset();
      var relTarget = targetSec - offset;
      for (var i = 0; i < buf.length; i++) {
        var bs = 0, be = 0;
        try { bs = Number(buf.start(i)); be = Number(buf.end(i)); } catch (_) { continue; }
        if (relTarget >= bs + 0.1 && relTarget <= be - 0.5) {
          try {
            video.currentTime = relTarget;
            if (!statusOverlayEl) statusOverlayEl = document.getElementById("player-status");
            if (statusOverlayEl && statusOverlayEl.classList.contains("is-active")) {
              statusOverlayEl.classList.remove("is-active");
              statusOverlayEl.textContent = "";
            }
            return true;
          } catch (_) {}
        }
      }
      return false;
    }
    function scheduleDebouncedSeek(targetSec, dur, lastClientX) {
      if (!isFinite(dur) || dur <= 30) return;
      var clamped = Math.max(0, Math.min(dur - 2, Math.round(targetSec)));
      if (tryInBufferSeek(clamped)) {
        pendingDebounceTarget = null;
        if (debounceSeekTimer) { clearTimeout(debounceSeekTimer); debounceSeekTimer = null; }
        actualizarProgreso(clamped, dur);
        showBar();
        return;
      }
      pendingDebounceTarget = clamped;
      clearSubtitlesDuringSeek();
      actualizarProgreso(clamped, dur);
      if (!statusOverlayEl) statusOverlayEl = document.getElementById("player-status");
      if (statusOverlayEl) {
        statusOverlayEl.textContent = "Buscando " + fmtTime(clamped) + "…";
        statusOverlayEl.classList.add("is-active");
      }
      showBar();
      if (debounceSeekTimer) clearTimeout(debounceSeekTimer);
      debounceSeekTimer = setTimeout(function () {
        debounceSeekTimer = null;
        var finalTarget = pendingDebounceTarget;
        pendingDebounceTarget = null;
        if (finalTarget !== null) {
          commitSeekRatio(finalTarget / dur, lastClientX);
        }
      }, 80);
    }

    function updateBarState() {
      if (!playerIsActive()) return;
      var seekable = isSeekableVod();
      var isLiveMode = isLivePlaybackMode();
      var liveOnlyEls = screenPlayer.querySelectorAll(".dpb-live-only");
      for (var li = 0; li < liveOnlyEls.length; li++) {
        liveOnlyEls[li].style.display = isLiveMode ? "" : "none";
      }
      var hasSeriesEps = !isLiveMode && !customPlayerActive && !!(window.__xuper && typeof window.__xuper.hasEpisodes === "function" && window.__xuper.hasEpisodes());
      var seriesOnlyEls = screenPlayer.querySelectorAll(".dpb-series-only");
      for (var si = 0; si < seriesOnlyEls.length; si++) {
        seriesOnlyEls[si].style.display = hasSeriesEps ? "" : "none";
      }
      playBtn.textContent = video.paused ? "▶" : "❚❚";
      var volIcon = (video.muted || video.volume === 0) ? "🔇" : (video.volume < 0.5 ? "🔉" : "🔊");
      muteBtn.textContent = volIcon;
      if (liveMuteBtn) liveMuteBtn.textContent = volIcon;
      var volPct = String(Math.round((video.muted ? 0 : video.volume) * 100));
      if (!scrubbing && volRange) volRange.value = volPct;
      if (liveVolRange) liveVolRange.value = volPct;
      if (!seekable && video.playbackRate !== 1) applySpeed(1);
      if (seekable) updateSubsButton();

      var dur = getEffectiveDuration();
      if (seekable && !scrubbing && dur > 30) {
        if (pendingDebounceTarget !== null) {
          actualizarProgreso(pendingDebounceTarget, dur);
        } else if (!video.seeking) {
          var rawCur = Number(video.currentTime || 0);
          var cur = isRelayVod() ? (getRelayStartOffset() + rawCur) : rawCur;
          actualizarProgreso(cur, dur);
        }
        try {
          if (video.buffered && video.buffered.length) {
            var bEnd = video.buffered.end(video.buffered.length - 1);
            var bAbs = isRelayVod() ? (getRelayStartOffset() + bEnd) : bEnd;
            bufferedEl.style.width = Math.min(100, (bAbs / dur) * 100).toFixed(2) + "%";
          }
        } catch (_) {}
      }
      syncVideoOverlayAndSubs();
      updateQualityLabel();
    }

    function ratioFromEvent(ev) {
      var rect = track.getBoundingClientRect();
      if (!rect || rect.width <= 0) return 0;
      return Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
    }
    var pendingSeekRatio = null;
    function previewSeekRatio(r, dur) {
      return actualizarProgreso(Math.max(0, Math.min(dur - 1, Math.round(r * dur))), dur);
    }
    var seekWatchTimer = null;
    function commitSeekRatio(r, lastClientX) {
      var dur = getEffectiveDuration();
      if (dur <= 30) return;
      if (seekWatchTimer) { clearTimeout(seekWatchTimer); seekWatchTimer = null; }
      clearAutoCodecTimer();
      clearSubtitlesDuringSeek();
      if (isRelayVod()) {
        var targetSec = actualizarProgreso(Math.max(0, Math.min(dur - 2, Math.round(r * dur))), dur);
        if (tryInBufferSeek(targetSec)) {
          showBar();
          return;
        }
        if (!customPlayerActive && window.__xuper && typeof window.__xuper.seekRelay === "function") {
          window.__xuper.seekRelay(targetSec);
          showBar();
          return;
        }
        var curUrl = String(video.__xtRawSrc || video.src || (playback() && playback().url) || "");
        if (curUrl && /:8795\/(?:[st]\/|fix\?)/.test(curUrl)) {
          try {
            var u = new URL(curUrl);
            u.searchParams.set("start", String(targetSec));
            if (window.__xtFixVideoActive && /^\/s\//.test(u.pathname)) {
              u.searchParams.set("h264", "1");
            }
            u.searchParams.set("_r", String(Date.now()));
            if (window.XuperDesktopMedia) window.XuperDesktopMedia.stop(video);
            video.src = u.toString();
            if (window.__xuper && typeof window.__xuper.syncRelayState === "function") {
              window.__xuper.syncRelayState(u.toString());
            }
            var pr = video.play();
            if (pr && pr.catch) pr.catch(function () {});
          } catch (_) {}
        }
        showBar();
        return;
      }
      var target = Math.max(0, Math.min(dur - 1, r * dur));
      var wasPaused = video.paused;
      var engine = window.XuperDesktopMedia && window.XuperDesktopMedia.current ? window.XuperDesktopMedia.current(video) : null;
      if (engine && engine.kind === "mpegts") {
        var maxBuf = 0;
        try { if (video.buffered && video.buffered.length) maxBuf = video.buffered.end(video.buffered.length - 1); } catch (_) {}
        if (maxBuf <= 4 || target > maxBuf - 2) return;
      }
      if (seekWatchTimer) { clearTimeout(seekWatchTimer); seekWatchTimer = null; }
      try { video.currentTime = target; } catch (_) {}
      if (!wasPaused) {
        try { var p = video.play(); if (p && p.catch) p.catch(function () {}); } catch (_) {}
        // Safety watchdog: if seek stalls on a PTS gap after 2.2s, snap to nearest buffered keyframe
        seekWatchTimer = setTimeout(function () {
          seekWatchTimer = null;
          if (!playerIsActive() || video.paused) return;
          if (video.seeking || video.readyState < 3) {
            try {
              var cur = video.currentTime || target;
              if (video.buffered && video.buffered.length) {
                for (var bi = 0; bi < video.buffered.length; bi++) {
                  var bs = video.buffered.start(bi), be = video.buffered.end(bi);
                  if (bs >= cur - 0.5 && bs <= cur + 5.0) {
                    video.currentTime = bs + 0.05;
                    break;
                  }
                  if (cur >= bs && cur < be - 0.3) {
                    video.currentTime = cur + 0.2;
                    break;
                  }
                }
              }
              if (window.__xuperHls && window.__xuperMediaActiveVideo === video) {
                window.__xuperHls.startLoad(video.currentTime || target);
              }
              var p2 = video.play();
              if (p2 && p2.catch) p2.catch(function () {});
            } catch (_) {}
          }
        }, 2200);
      }
      previewSeekRatio(r, dur);
      showBar();
    }

    track.addEventListener("mousedown", function (ev) {
      var dur = getEffectiveDuration();
      if (dur <= 30) return;
      ev.preventDefault();
      ev.stopPropagation();
      scrubbing = true;
      track.classList.add("is-scrubbing");
      pendingSeekRatio = ratioFromEvent(ev);
      previewSeekRatio(pendingSeekRatio, dur);
    }, true);
    track.addEventListener("click", function (ev) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
    }, true);
    if (track.parentNode) {
      track.parentNode.addEventListener("click", function (ev) {
        if (ev.target === track || track.contains(ev.target)) {
          ev.preventDefault();
          ev.stopImmediatePropagation();
        }
      }, true);
    }
    window.addEventListener("mousemove", function (ev) {
      if (scrubbing) {
        var dur = getEffectiveDuration();
        if (dur > 30) {
          pendingSeekRatio = ratioFromEvent(ev);
          previewSeekRatio(pendingSeekRatio, dur);
        }
      }
    });
    window.addEventListener("mouseup", function (ev) {
      if (scrubbing) {
        scrubbing = false;
        track.classList.remove("is-scrubbing");
        if (pendingSeekRatio !== null) {
          var r = pendingSeekRatio;
          pendingSeekRatio = null;
          var dur = getEffectiveDuration();
          if (dur > 30) {
            pendingDebounceTarget = null;
            if (debounceSeekTimer) { clearTimeout(debounceSeekTimer); debounceSeekTimer = null; }
            commitSeekRatio(r, ev && ev.clientX);
          }
        }
        showBar();
      }
    });
    track.addEventListener("mousemove", function (ev) {
      var dur = getEffectiveDuration();
      if (dur <= 30) return;
      var r = ratioFromEvent(ev);
      hoverTimeEl.textContent = fmtTime(r * dur);
      hoverTimeEl.style.left = (r * 100).toFixed(2) + "%";
      hoverTimeEl.style.display = "block";
    });
    track.addEventListener("mouseleave", function () {
      hoverTimeEl.style.display = "none";
    });

    vodBar.addEventListener("mouseenter", function () { hoveringBar = true; showBar(); });
    vodBar.addEventListener("mouseleave", function () { hoveringBar = false; showBar(); });
    if (topTools) {
      topTools.addEventListener("mouseenter", function () { hoveringTopTools = true; showBar(); });
      topTools.addEventListener("mouseleave", function () { hoveringTopTools = false; showBar(); });
    }
    if (topBackBtn) {
      topBackBtn.addEventListener("mouseenter", function () { hoveringTopTools = true; showBar(); });
      topBackBtn.addEventListener("mouseleave", function () { hoveringTopTools = false; showBar(); });
    }
    controls.addEventListener("click", function (ev) { ev.stopPropagation(); });

    function resetBarStateOnExit() {
      hoveringBar = false;
      hoveringTopTools = false;
      scrubbing = false;
      pendingSeekRatio = null;
      pendingDebounceTarget = null;
      if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
      if (debounceSeekTimer) { clearTimeout(debounceSeekTimer); debounceSeekTimer = null; }
      if (seekWatchTimer) { clearTimeout(seekWatchTimer); seekWatchTimer = null; }
      clearAutoCodecTimer();
      track.classList.remove("is-scrubbing");
      if (speedMenu) speedMenu.classList.remove("is-open");
      if (toolsMenu) toolsMenu.classList.remove("is-open");
      if (hoverTimeEl) hoverTimeEl.style.display = "none";
      holdAudioWhileLoading(false);
      vodBar.classList.remove("dpb-mouse-visible", "is-visible");
      if (liveBar) liveBar.classList.remove("dpb-mouse-visible");
      if (topTools) topTools.classList.remove("is-visible");
      if (topBackBtn) topBackBtn.classList.remove("is-visible");
      if (screenPlayer.classList.contains("dpb-controls-hidden")) {
        screenPlayer.classList.remove("dpb-controls-hidden");
      }
      if (!statusOverlayEl) statusOverlayEl = document.getElementById("player-status");
      if (statusOverlayEl) {
        statusOverlayEl.classList.remove("is-active");
        statusOverlayEl.textContent = "";
      }
      if (returnToSportsOnExit) {
        returnToSportsOnExit = false;
        stopBackgroundPreviewAudio();
        openSportsHub(true);
      }
    }
    if (typeof MutationObserver !== "undefined") {
      var wasPlayerActive = playerIsActive();
      new MutationObserver(function () {
        var nowActive = playerIsActive();
        if (wasPlayerActive && !nowActive) resetBarStateOnExit();
        else if (!wasPlayerActive && nowActive) {
          updateBarState();
          showBar();
        }
        wasPlayerActive = nowActive;
      }).observe(screenPlayer, { attributes: true, attributeFilter: ["class"] });
    }
    document.addEventListener("mouseleave", function () {
      hoveringBar = false;
      hoveringTopTools = false;
      if (playerIsActive() && !scrubbing && !video.paused) showBar();
    });

    exitBtn.addEventListener("click", function (ev) {
      ev.stopPropagation();
      exitActivePlayer();
    });
    function seekByDelta(deltaSec) {
      var dur = getEffectiveDuration();
      if (dur <= 30) return;
      var baseCur = pendingDebounceTarget !== null
        ? pendingDebounceTarget
        : (isRelayVod() ? (getRelayStartOffset() + Number(video.currentTime || 0)) : Number(video.currentTime || 0));
      var target = deltaSec < 0 ? Math.max(0, baseCur + deltaSec) : Math.min(dur - 2, baseCur + deltaSec);
      scheduleDebouncedSeek(target, dur);
    }
    function stepSpeed(dir) {
      if (!isSeekableVod()) return;
      applySpeed(speedIdx + (dir >= 0 ? 1 : -1));
      showBar();
    }
    backBtn.addEventListener("click", function (ev) {
      ev.stopPropagation();
      seekByDelta(-10);
    });
    fwdBtn.addEventListener("click", function (ev) {
      ev.stopPropagation();
      seekByDelta(10);
    });
    if (epsBtn) {
      epsBtn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        if (window.__xuper && typeof window.__xuper.openEpisodes === "function") {
          window.__xuper.openEpisodes();
        }
      });
    }
    if (nextEpBtn) {
      nextEpBtn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        if (window.__xuper && typeof window.__xuper.nextEpisode === "function") {
          window.__xuper.nextEpisode();
        }
      });
    }
    function toggleVodPlayPause() {
      var wasPaused = video.paused;
      if (!isSeekableVod()) {
        if (wasPaused) {
          video.__xtUserPaused = false;
          if (window.__xuper && typeof window.__xuper.setLiveUserPaused === "function") {
            window.__xuper.setLiveUserPaused(false);
          }
          if (window.XuperDesktopMedia && typeof window.XuperDesktopMedia.resumeLive === "function") {
            window.XuperDesktopMedia.resumeLive(video);
          } else {
            var lp = video.play();
            if (lp && lp.catch) lp.catch(function () {});
          }
        } else {
          video.__xtUserPaused = true;
          if (window.__xuper && typeof window.__xuper.setLiveUserPaused === "function") {
            window.__xuper.setLiveUserPaused(true);
          }
          try { video.pause(); } catch (_) {}
        }
        updateBarState();
        showBar();
        return;
      }
      if (customPlayerActive) {
        if (wasPaused) {
          if (isRelayVod() && (video.ended || video.error)) {
            var durCur = getEffectiveDuration();
            var posCur = getRelayStartOffset() + Number(video.currentTime || 0);
            if (durCur > 30) commitSeekRatio(Math.max(0, Math.min(durCur - 2, posCur)) / durCur);
          } else {
            var cp = video.play();
            if (cp && cp.catch) cp.catch(function () {});
          }
        } else {
          video.pause();
        }
      } else if (!isRelayVod() && wasPaused && video.readyState >= 2 && !video.ended && !video.error) {
        var fastP = video.play();
        if (fastP && fastP.catch) fastP.catch(function () {});
      } else if (window.__xuper && typeof window.__xuper.togglePlayPause === "function") {
        window.__xuper.togglePlayPause();
      } else {
        var stage = document.getElementById("player-stage");
        if (stage && typeof stage._activate === "function") {
          try { stage._activate(); } catch (_) {}
        } else {
          if (wasPaused) { var wp = video.play(); if (wp && wp.catch) wp.catch(function () {}); }
          else video.pause();
        }
      }
      updateBarState();
      showBar();
    }
    dpbBridge = {
      togglePlayPause: toggleVodPlayPause,
      seekByDelta: seekByDelta,
      stepSpeed: stepSpeed,
      updateBarState: updateBarState,
      showBar: showBar,
      resetBarStateOnExit: resetBarStateOnExit
    };
    playBtn.addEventListener("click", function (ev) {
      ev.stopPropagation();
      toggleVodPlayPause();
    });
    muteBtn.addEventListener("click", function (ev) {
      ev.stopPropagation();
      video.muted = !video.muted;
      persistAudioPref(video.volume, video.muted);
      updateBarState(); showBar();
    });
    volRange.addEventListener("input", function (ev) {
      ev.stopPropagation();
      var v = Math.max(0, Math.min(1, Number(volRange.value) / 100));
      video.volume = v; video.muted = v === 0;
      persistAudioPref(video.volume, video.muted);
      updateBarState(); showBar();
    });
    function cycleQuality(ev) {
      ev.stopPropagation();
      var hls = window.__xuperHls;
      var videoLevels = hlsLevels.filter(function (l) { return l.isVideo; });
      if (!hls || videoLevels.length <= 1) return;
      videoLevels.sort(function (a, b) { return b.height - a.height || b.bitrate - a.bitrate; });
      var pos = videoLevels.findIndex(function (l) { return l.index === currentHlsLevel; });
      var next = videoLevels[(pos + 1) % videoLevels.length];
      if (next) {
        currentHlsLevel = next.index;
        try { hls.nextLevel = next.index; hls.loadLevel = next.index; } catch (_) {}
        updateQualityLabel();
      }
      showBar();
    }
    if (qualityBtn) qualityBtn.addEventListener("click", cycleQuality);
    if (liveQualityBtn) liveQualityBtn.addEventListener("click", cycleQuality);

    var clickTimer = null;
    video.addEventListener("click", function (ev) {
      if (!playerIsActive()) return;
      var chDrawer = document.getElementById("player-channels");
      var psView = document.getElementById("player-playsetting-view");
      if ((chDrawer && chDrawer.classList.contains("is-open")) || (psView && psView.classList.contains("is-open"))) return;
      ev.stopPropagation();
      showBar();
      if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; return; }
      clickTimer = setTimeout(function () {
        clickTimer = null;
        if (isSeekableVod()) toggleVodPlayPause();
      }, 110);
    });
    video.addEventListener("dblclick", function (ev) {
      if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; }
      ev.preventDefault(); ev.stopPropagation();
      toggleFullscreen();
    });

    screenPlayer.addEventListener("mousemove", showBar);
    function emitPlaybackTrace(kind, extra) {
      try {
        if (typeof fetch !== "function") return;
        var svcBase = (window.XUPERTV_API && window.XUPERTV_API.devServiceUrl) || "http://127.0.0.1:8915";
        var payload = Object.assign({ kind: kind, mode: isSeekableVod() ? "vod" : "live" }, extra || {});
        var p = fetch(svcBase + "/trace?q=" + encodeURIComponent(JSON.stringify(payload)), { method: "GET" });
        if (p && p.catch) p.catch(function () {});
      } catch (_) {}
    }
    var traceLoadAt = 0;
    var traceFirstFrameLogged = false;
    var traceStallAt = 0;
    var traceSeekAt = 0;
    var lastBaseSrc = "";
    video.addEventListener("loadstart", function () {
      video.__xtUserPaused = false;
      traceLoadAt = Date.now();
      traceFirstFrameLogged = false;
      traceStallAt = 0;
      emitPlaybackTrace("loadstart");
      clearSubtitlesDuringSeek();
      var pref = readAudioPref();
      try { if (video.muted !== pref.muted) video.muted = !!pref.muted; } catch (_) {}
      var base = String(video.src || "").split("?")[0];
      if (base && base !== lastBaseSrc) {
        lastBaseSrc = base;
        if (debounceSeekTimer) { clearTimeout(debounceSeekTimer); debounceSeekTimer = null; }
        pendingDebounceTarget = null;
        if (seekWatchTimer) { clearTimeout(seekWatchTimer); seekWatchTimer = null; }
        lastKnownVideoW = 0;
        lastKnownVideoH = 0;
        applySpeed(1);
      }
    });
    video.addEventListener("seeking", function () {
      traceSeekAt = Date.now();
      clearSubtitlesDuringSeek();
    });
    video.addEventListener("seeked", function () {
      if (traceSeekAt && isSeekableVod()) {
        emitPlaybackTrace("vod_seek_done", { seekMs: Date.now() - traceSeekAt });
        traceSeekAt = 0;
      }
      syncVideoOverlayAndSubs();
      updateBarState();
    });
    video.addEventListener("waiting", function () {
      if (playerIsActive() && !video.paused && !traceStallAt) {
        traceStallAt = Date.now();
        emitPlaybackTrace("stall_start");
      }
      clearSubtitlesDuringSeek();
    });
    video.addEventListener("stalled", syncVideoOverlayAndSubs);
    video.addEventListener("loadeddata", syncVideoOverlayAndSubs);
    video.addEventListener("playing", function () {
      var nowPl = Date.now();
      if (!traceFirstFrameLogged && traceLoadAt) {
        traceFirstFrameLogged = true;
        emitPlaybackTrace("first_frame", {
          ttffMs: nowPl - traceLoadAt,
          w: Number(video.videoWidth || 0),
          h: Number(video.videoHeight || 0)
        });
      }
      if (traceStallAt) {
        emitPlaybackTrace("stall_end", { stallMs: nowPl - traceStallAt });
        traceStallAt = 0;
      }
      syncVideoOverlayAndSubs();
      updateBarState();
    });
    var lastBarTick = 0;
    video.addEventListener("timeupdate", function () {
      syncVideoOverlayAndSubs();
      var now = Date.now();
      if (now - lastBarTick < 150) return;
      lastBarTick = now;
      if (vodBar.classList.contains("dpb-mouse-visible") || vodBar.classList.contains("is-visible") || (liveBar && liveBar.classList.contains("dpb-mouse-visible"))) {
        updateBarState();
      }
    });
    var lastProgTick = 0;
    video.addEventListener("progress", function () {
      var now = Date.now();
      if (now - lastProgTick < 200) return;
      lastProgTick = now;
      updateBarState();
    });
    video.addEventListener("durationchange", updateBarState);
    video.addEventListener("canplay", function () {
      if (traceStallAt && !video.paused) {
        emitPlaybackTrace("stall_end", { stallMs: Date.now() - traceStallAt });
        traceStallAt = 0;
      }
      syncVideoOverlayAndSubs();
      if (playerIsActive() && !video.paused && video.readyState >= 2) {
        try { var cp = video.play(); if (cp && cp.catch) cp.catch(function () {}); } catch (_) {}
      }
      updateBarState();
    });
    video.addEventListener("loadedmetadata", function () {
      if (isSeekableVod() && speedIdx !== 1) applySpeed(speedIdx);
      updateBarState();
      showBar();
    });
    video.addEventListener("play", updateBarState);
    video.addEventListener("pause", function () { updateBarState(); showBar(); });
    window.addEventListener("xuper-hls-levels", function (ev) {
      var d = ev && ev.detail || {};
      hlsLevels = Array.isArray(d.levels) ? d.levels : [];
      currentHlsLevel = typeof d.current === "number" ? d.current : -1;
      updateQualityLabel();
    });
  }

  /* =========================================================================
     CRISP SVG CHANNEL BADGE FALLBACK (ZERO BLANK BOXES IN LIVE TV)
     ========================================================================= */
  function makeChannelBadgeSvg(name) {
    var clean = String(name || "TV").trim();
    var u = clean.toUpperCase();
    var bg1 = "#1e293b", bg2 = "#0f172a", fg = "#ffffff", line1 = "", line2 = "";

    if (/ESPN\s*PREMIUM/i.test(clean)) {
      bg1 = "#c8102e"; bg2 = "#6b0617"; line1 = "ESPN"; line2 = "PREMIUM";
    } else if (/ESPN\s*([2-7])\s*M[EÉ]XICO/i.test(clean)) {
      var m1 = clean.match(/ESPN\s*([2-7])/i);
      bg1 = "#b91c1c"; bg2 = "#450a0a"; line1 = "ESPN " + m1[1]; line2 = "MX";
    } else if (/ESPN\s*M[EÉ]XICO/i.test(clean)) {
      bg1 = "#b91c1c"; bg2 = "#450a0a"; line1 = "ESPN"; line2 = "MX";
    } else if (/ESPN\s*([2-7])/i.test(clean)) {
      var m2 = clean.match(/ESPN\s*([2-7])/i);
      bg1 = "#dc2626"; bg2 = "#7f1d1d"; line1 = "ESPN"; line2 = m2[1];
    } else if (/ESPN/i.test(clean)) {
      bg1 = "#dc2626"; bg2 = "#7f1d1d"; line1 = "ESPN"; line2 = "HD";
    } else if (/DSPORTS\s*\+|DIRECTV.*PLUS/i.test(clean)) {
      bg1 = "#0284c7"; bg2 = "#0c4a6e"; line1 = "DSPORTS"; line2 = "+";
    } else if (/DSPORTS\s*2|DIRECTV.*2/i.test(clean)) {
      bg1 = "#0369a1"; bg2 = "#082f49"; line1 = "DSPORTS"; line2 = "2";
    } else if (/DSPORTS|DIRECTV/i.test(clean)) {
      bg1 = "#0284c7"; bg2 = "#0c4a6e"; line1 = "DSPORTS"; line2 = "HD";
    } else if (/TYC/i.test(clean)) {
      bg1 = "#1d4ed8"; bg2 = "#1e3a8a"; line1 = "TyC"; line2 = "SPORTS";
    } else if (/FOX\s*SPORTS/i.test(clean)) {
      bg1 = "#0f172a"; bg2 = "#1e3a8a"; line1 = "FOX"; line2 = "SPORTS";
    } else if (/TUDN/i.test(clean)) {
      bg1 = "#16a34a"; bg2 = "#14532d"; line1 = "TUDN"; line2 = "HD";
    } else if (/SKY\s*SPORTS/i.test(clean)) {
      bg1 = "#1d4ed8"; bg2 = "#7f1d1d"; line1 = "SKY"; line2 = "LALIGA";
    } else if (/MOVISTAR/i.test(clean)) {
      bg1 = "#0284c7"; bg2 = "#075985"; line1 = "M+"; line2 = "UCL";
    } else if (/LIGA\s*1\s*MAX/i.test(clean)) {
      bg1 = "#ea580c"; bg2 = "#7c2d12"; line1 = "LIGA 1"; line2 = "MAX";
    } else if (/LIGA\s*1/i.test(clean)) {
      bg1 = "#dc2626"; bg2 = "#7f1d1d"; line1 = "LIGA 1"; line2 = "TV";
    } else if (/AZTECA/i.test(clean)) {
      bg1 = "#7c3aed"; bg2 = "#4c1d95"; line1 = "AZTECA"; line2 = "DEP";
    } else if (/BEIN/i.test(clean)) {
      bg1 = "#6d28d9"; bg2 = "#3b0764"; line1 = "beIN"; line2 = "XTRA";
    } else if (/TELEFE/i.test(clean)) {
      bg1 = "#2563eb"; bg2 = "#1e40af"; line1 = "TELEFE"; line2 = "AR";
    } else if (/EL\s*TRECE|ELTRECE/i.test(clean)) {
      bg1 = "#f59e0b"; bg2 = "#b45309"; line1 = "EL 13"; line2 = "HD";
    } else if (/\bTN\b|TODO NOTICIAS/i.test(clean)) {
      bg1 = "#dc2626"; bg2 = "#1e3a8a"; line1 = "TN"; line2 = "VIVO";
    } else if (/C5N/i.test(clean)) {
      bg1 = "#b91c1c"; bg2 = "#1f2937"; line1 = "C5N"; line2 = "VIVO";
    } else if (/A24/i.test(clean)) {
      bg1 = "#0284c7"; bg2 = "#0f172a"; line1 = "A24"; line2 = "HD";
    } else if (/LN\+|LA NACI/i.test(clean)) {
      bg1 = "#1e40af"; bg2 = "#0f172a"; line1 = "LN+"; line2 = "HD";
    } else if (/CR[OÓ]NICA/i.test(clean)) {
      bg1 = "#dc2626"; bg2 = "#991b1b"; line1 = "CRÓNICA"; line2 = "TV";
    } else {
      var words = u.replace(/[^A-Z0-9ÁÉÍÓÚÑ\s]/g, " ").trim().split(/\s+/).filter(Boolean);
      line1 = (words[0] || "TV").slice(0, 6);
      line2 = words[1] ? words[1].slice(0, 6) : "LIVE";
      var hash = 0;
      for (var i = 0; i < u.length; i++) hash = ((hash << 5) - hash) + u.charCodeAt(i);
      var palettes = [
        ["#2563eb", "#1e3a8a"], ["#0891b2", "#164e63"], ["#059669", "#064e3b"],
        ["#d97706", "#78350f"], ["#9333ea", "#4c1d95"], ["#e11d48", "#881337"]
      ];
      var pal = palettes[Math.abs(hash) % palettes.length];
      bg1 = pal[0]; bg2 = pal[1];
    }

    var esc = function (s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); };
    var svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="64" viewBox="0 0 96 64">' +
      '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">' +
      '<stop offset="0%" stop-color="' + bg1 + '"/><stop offset="100%" stop-color="' + bg2 + '"/>' +
      '</linearGradient></defs>' +
      '<rect width="96" height="64" rx="10" fill="url(#g)"/>' +
      '<text x="48" y="' + (line2 ? "31" : "39") + '" text-anchor="middle" font-family="Segoe UI,Arial,sans-serif" font-weight="900" font-size="' + (line1.length > 5 ? "16" : "20") + '" fill="' + fg + '">' + esc(line1) + '</text>' +
      (line2 ? '<text x="48" y="49" text-anchor="middle" font-family="Segoe UI,Arial,sans-serif" font-weight="800" font-size="13" fill="rgba(255,255,255,0.88)">' + esc(line2) + '</text>' : '') +
      '</svg>';
    return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  }

  function makeChannelBadgeBase64(name) {
    var uri = makeChannelBadgeSvg(name);
    try {
      var raw = decodeURIComponent(uri.replace(/^data:image\/svg\+xml;charset=utf-8,/, ""));
      return "data:image/svg+xml;base64," + btoa(unescape(encodeURIComponent(raw)));
    } catch (_) {
      return uri;
    }
  }

  function fixChannelLogos() {
    var rows = document.querySelectorAll(".live-row, .pc-row, .live-recent-chip");
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      var logoBox = row.querySelector(".row-icon, .ic, .rc-logo");
      if (!logoBox || logoBox.__xtLogoChecked) continue;
      var chName = "";
      var nameNode = row.querySelector(".row-name, .pc-name, .rc-name");
      if (nameNode) chName = nameNode.textContent.trim();
      if (!chName) chName = row.textContent.replace(/[★☆●]/g, "").trim();
      var bg = logoBox.style.backgroundImage || "";
      if (!bg || bg === "none") {
        logoBox.__xtLogoChecked = true;
        logoBox.style.backgroundImage = "url(" + makeChannelBadgeBase64(chName) + ")";
        logoBox.style.backgroundSize = "contain";
        logoBox.style.backgroundRepeat = "no-repeat";
        logoBox.style.backgroundPosition = "center";
        continue;
      }
      var m = bg.match(/url\(["']?([^"')]+)["']?\)/i);
      var url = m && m[1];
      if (url && /^https?:/i.test(url)) {
        logoBox.__xtLogoChecked = true;
        (function (box, srcUrl, nm) {
          var probe = new Image();
          probe.onerror = function () {
            box.style.backgroundImage = "url(" + makeChannelBadgeBase64(nm) + ")";
            box.style.backgroundSize = "contain";
            box.style.backgroundRepeat = "no-repeat";
            box.style.backgroundPosition = "center";
          };
          probe.src = srcUrl;
        })(logoBox, url, chName);
      } else {
        logoBox.__xtLogoChecked = true;
      }
    }
    // Rescue broken poster images (.p-img, .detail-poster) with local placeholder
    var posters = document.querySelectorAll(".p-img, .detail-poster");
    var placeholder = "assets/original/common/bg_placehoder_vertical.png";
    for (var pi = 0; pi < posters.length; pi++) {
      var img = posters[pi];
      if (!img || (img.dataset && img.dataset.fbBound === "1")) continue;
      if (img.dataset) img.dataset.fbBound = "1";
      (function (el) {
        var applyFb = function () {
          if (el.dataset && el.dataset.fbApplied === "1") return;
          if (el.dataset) el.dataset.fbApplied = "1";
          el.src = placeholder;
        };
        if (el.complete && Number(el.naturalWidth || 0) === 0 && el.getAttribute && el.getAttribute("src")) {
          applyFb();
        }
        el.addEventListener("error", applyFb);
      })(img);
    }
  }

  window.addEventListener("keydown", function (event) {
    if (overlay && overlay.classList.contains("is-open")) {
      var modalButtons = Array.prototype.slice.call(overlay.querySelectorAll("button.focusable:not(:disabled)"));
      var activeIndex = modalButtons.indexOf(document.activeElement);
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        closeDialog();
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowRight" || event.key === "ArrowUp" || event.key === "ArrowLeft") {
        if (modalButtons.length) {
          event.preventDefault();
          event.stopImmediatePropagation();
          var delta = (event.key === "ArrowDown" || event.key === "ArrowRight") ? 1 : -1;
          var next = (activeIndex + delta + modalButtons.length) % modalButtons.length;
          modalButtons[next].focus();
        }
        return;
      }
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (activeIndex >= 0 && modalButtons[activeIndex]._activate) modalButtons[activeIndex]._activate();
        else if (activeIndex >= 0) modalButtons[activeIndex].click();
        return;
      }
    }
    if (event.altKey || event.metaKey || isTextEntry(event.target)) return;
    if ((event.ctrlKey && String(event.key).toLowerCase() === "d") && playerIsActive()) {
      event.preventDefault();
      event.stopImmediatePropagation();
      openDialog();
      return;
    }
    if (!playerIsActive() || event.ctrlKey || event.shiftKey) return;
    var key = String(event.key || "").toLowerCase();
    var video = document.getElementById("player-video");
    if (key === "f") {
      event.preventDefault();
      event.stopImmediatePropagation();
      toggleFullscreen();
    } else if (key === "m" && video) {
      event.preventDefault();
      event.stopImmediatePropagation();
      video.muted = !video.muted;
      try { localStorage.setItem("sm_player_muted", video.muted ? "1" : "0"); } catch (_) {}
      if (dpbBridge) { dpbBridge.updateBarState(); dpbBridge.showBar(); }
    } else if ((key === " " || key === "k") && video) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (dpbBridge) dpbBridge.togglePlayPause();
      else if (video.paused) video.play().catch(function () {});
      else video.pause();
    } else if ((key === "j" || key === "l") && video) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (dpbBridge) dpbBridge.seekByDelta(key === "l" ? 10 : -10);
      else if (isFinite(video.duration) && video.duration > 30) {
        video.currentTime = Math.max(0, Math.min(video.duration, video.currentTime + (key === "l" ? 10 : -10)));
      }
    } else if ((key === "[" || key === "]") && video) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (dpbBridge) dpbBridge.stepSpeed(key === "]" ? 1 : -1);
    } else if (key === "b" && window.__xuper && window.__xuper.state && window.__xuper.state.playerMode === "live" && typeof window.__xuper.previousChannel === "function") {
      event.preventDefault();
      event.stopImmediatePropagation();
      window.__xuper.previousChannel();
    }
  }, true);

  if (overlay) overlay.addEventListener("click", function (event) {
    if (event.target === overlay) closeDialog();
  });

  /* =========================================================================
     COMPLETE 9,800+ TITLE PAGINATED CATALOG BROWSER
     ========================================================================= */
  function mountFullCatalogBrowser() {
    var homeScreen = document.getElementById("screen-home");
    var appRoot = document.getElementById("app");
    if (!homeScreen || !appRoot || document.getElementById("desktop-catalog-fab")) return;

    var svcBase = (window.XUPERTV_API && window.XUPERTV_API.devServiceUrl) || "http://127.0.0.1:8915";
    var fab = document.createElement("button");
    fab.type = "button";
    fab.id = "desktop-catalog-fab";
    fab.className = "desktop-catalog-fab";
    fab.textContent = "📚 Catálogo Completo (9.800+)";
    fab.title = "Explorar todas las películas, series, animes y novelas disponibles";
    homeScreen.appendChild(fab);

    var modal = document.createElement("div");
    modal.id = "desktop-catalog-overlay";
    modal.className = "desktop-catalog-overlay";
    modal.innerHTML =
      '<div class="dcat-shell">' +
        '<div class="dcat-header">' +
          '<div class="dcat-title-wrap">' +
            '<div class="dcat-title">Catálogo Completo</div>' +
            '<div class="dcat-count" id="dcat-count">Cargando biblioteca completa…</div>' +
          '</div>' +
          '<div class="dcat-tabs" id="dcat-tabs">' +
            '<button type="button" class="dcat-tab is-active" data-pt="movies">🎬 Películas</button>' +
            '<button type="button" class="dcat-tab" data-pt="tvshows">📺 Series</button>' +
            '<button type="button" class="dcat-tab" data-pt="animes">⛩ Anime</button>' +
            '<button type="button" class="dcat-tab" data-pt="kids">🧒 Kids</button>' +
            '<button type="button" class="dcat-tab" data-pt="novels">❤ Novelas</button>' +
          '</div>' +
          '<div class="dcat-controls">' +
            '<select id="dcat-sort" class="dcat-select" aria-label="Ordenar">' +
              '<option value="ID">Más recientes</option>' +
              '<option value="views">Más populares</option>' +
              '<option value="rating">Mejor valoradas</option>' +
            '</select>' +
            '<input type="search" id="dcat-search" class="dcat-search" placeholder="Buscar entre 9.800+ títulos…" autocomplete="off">' +
            '<button type="button" id="dcat-close" class="dcat-close" title="Cerrar (Esc)">×</button>' +
          '</div>' +
        '</div>' +
        '<div class="dcat-body" id="dcat-body">' +
          '<div class="dcat-grid" id="dcat-grid"></div>' +
          '<div class="dcat-footer">' +
            '<button type="button" class="dcat-page-btn" id="dcat-prev">‹ Anterior</button>' +
            '<span class="dcat-page-info" id="dcat-page-info">Página 1</span>' +
            '<button type="button" class="dcat-page-btn dcat-more-btn" id="dcat-more">+ Cargar más</button>' +
            '<button type="button" class="dcat-page-btn" id="dcat-next">Siguiente ›</button>' +
          '</div>' +
        '</div>' +
        '<div class="dcat-ep-drawer" id="dcat-ep-drawer">' +
          '<div class="dcat-ep-head">' +
            '<button type="button" class="dcat-page-btn" id="dcat-ep-back">‹ Volver al catálogo</button>' +
            '<div class="dcat-ep-title" id="dcat-ep-title"></div>' +
          '</div>' +
          '<div class="dcat-ep-seasons" id="dcat-ep-seasons"></div>' +
          '<div class="dcat-ep-list" id="dcat-ep-list"></div>' +
        '</div>' +
      '</div>';
    appRoot.appendChild(modal);

    var grid = document.getElementById("dcat-grid");
    var bodyEl = document.getElementById("dcat-body");
    var countEl = document.getElementById("dcat-count");
    var pageInfoEl = document.getElementById("dcat-page-info");
    var sortEl = document.getElementById("dcat-sort");
    var searchEl = document.getElementById("dcat-search");
    var prevBtn = document.getElementById("dcat-prev");
    var nextBtn = document.getElementById("dcat-next");
    var moreBtn = document.getElementById("dcat-more");
    var closeBtn = document.getElementById("dcat-close");
    var tabsEl = document.getElementById("dcat-tabs");
    var epDrawer = document.getElementById("dcat-ep-drawer");
    var epBack = document.getElementById("dcat-ep-back");
    var epTitle = document.getElementById("dcat-ep-title");
    var epSeasons = document.getElementById("dcat-ep-seasons");
    var epList = document.getElementById("dcat-ep-list");

    var state = { postType: "movies", orderBy: "ID", page: 1, lastPage: 1, total: 0, query: "", loading: false };

    function closeCatalog() {
      epDrawer.classList.remove("is-open");
      modal.classList.remove("is-open");
      syncGlobalQuitButton();
    }

    function detectActiveHomeSection() {
      var sel = document.querySelector(".home-tabs .tab-item.is-selected .tab-title");
      var txt = (sel && sel.textContent || "").trim().toUpperCase();
      if (txt.indexOf("SERIE") !== -1) return { pt: "tvshows", label: "Explorar series →" };
      if (txt.indexOf("ANIME") !== -1) return { pt: "animes", label: "Explorar anime →" };
      if (txt.indexOf("KIDS") !== -1 || txt.indexOf("INFANT") !== -1) return { pt: "kids", label: "Explorar Kids →" };
      if (txt.indexOf("NOVELA") !== -1) return { pt: "novels", label: "Explorar novelas →" };
      if (txt.indexOf("PEL") !== -1) return { pt: "movies", label: "Explorar películas →" };
      return { pt: "movies", label: "Explorar catálogo →" };
    }

    function syncFabLabel() {
      var sec = detectActiveHomeSection();
      fab.textContent = sec.label;
    }

    function selectCatalogTab(pt) {
      var all = tabsEl.querySelectorAll(".dcat-tab");
      for (var i = 0; i < all.length; i++) {
        all[i].classList.toggle("is-active", all[i].getAttribute("data-pt") === pt);
      }
      state.postType = pt;
      state.query = "";
      searchEl.value = "";
      epDrawer.classList.remove("is-open");
      loadPage(1, false);
    }

    function openCatalog(forcedPt) {
      stopBackgroundPreviewAudio();
      modal.classList.add("is-open");
      syncGlobalQuitButton();
      var targetPt = (typeof forcedPt === "string" && forcedPt) ? forcedPt : detectActiveHomeSection().pt;
      if (targetPt !== state.postType || !grid.children.length) {
        selectCatalogTab(targetPt);
      }
    }

    syncFabLabel();
    var homeTabsEl = document.getElementById("home-tabs");
    if (homeTabsEl && typeof MutationObserver !== "undefined") {
      new MutationObserver(syncFabLabel).observe(homeTabsEl, { attributes: true, subtree: true, attributeFilter: ["class"] });
    }

    function stopCustomPlayback() {
      if (!customPlayerActive) return;
      customPlayerActive = false;
      var screenPlayer = document.getElementById("screen-player");
      var video = document.getElementById("player-video");
      var statusEl = document.getElementById("player-status");
      var vodBar = document.getElementById("player-vod-infobar");
      if (video) {
        try { video.pause(); } catch (_) {}
        if (window.XuperDesktopMedia) window.XuperDesktopMedia.stop(video);
        video.removeAttribute("src");
        var tracks = video.querySelectorAll ? video.querySelectorAll("track") : [];
        for (var ti = 0; ti < tracks.length; ti++) {
          if (tracks[ti].parentNode) tracks[ti].parentNode.removeChild(tracks[ti]);
        }
      }
      if (vodBar) vodBar.classList.remove("is-active");
      if (statusEl) {
        statusEl.classList.remove("is-active");
        statusEl.style.display = "";
        statusEl.textContent = "";
      }
      if (screenPlayer) screenPlayer.classList.remove("is-active", "is-mini");
      homeScreen.classList.add("is-active");
    }
    exitCustomCatalogFn = function () {
      stopCustomPlayback();
      openCatalog();
    };

    function playCatalogItem(contentId, title, poster, extra) {
      extra = extra || {};
      var screenPlayer = document.getElementById("screen-player");
      var video = document.getElementById("player-video");
      var statusEl = document.getElementById("player-status");
      var titleEl = document.getElementById("vod-infobar-title");
      var posterEl = document.getElementById("vod-infobar-poster");
      var vodBar = document.getElementById("player-vod-infobar");
      var liveBar = document.getElementById("player-infobar");
      var totTimeEl = document.getElementById("vod-time-total");
      if (!screenPlayer || !video) return;

      closeCatalog();
      returnToSportsOnExit = false;
      if (window.__xuper && typeof window.__xuper.stopPlayback === "function") {
        window.__xuper.stopPlayback();
      }
      customPlayerActive = true;
      var screens = document.querySelectorAll(".screen");
      for (var i = 0; i < screens.length; i++) screens[i].classList.remove("is-active");
      screenPlayer.classList.remove("is-mini");
      screenPlayer.classList.add("is-active");
      if (liveBar) liveBar.classList.remove("is-active");
      if (vodBar) vodBar.classList.add("is-active");
      if (titleEl) titleEl.textContent = title || "";
      if (posterEl && poster) posterEl.src = poster;
      if (statusEl) {
        statusEl.style.display = "";
        statusEl.textContent = "Cargando " + (title || "video") + "…";
        statusEl.classList.add("is-active");
      }

      var resolveQs = "contentId=" + encodeURIComponent(contentId) + "&title=" + encodeURIComponent(title || "");
      if (extra.season) resolveQs += "&season=" + encodeURIComponent(extra.season);
      if (extra.episodeNumber) resolveQs += "&episodeNumber=" + encodeURIComponent(extra.episodeNumber);
      if (extra.seriesTitle) resolveQs += "&seriesTitle=" + encodeURIComponent(extra.seriesTitle);
      fetch(svcBase + "/resolve?" + resolveQs)
        .then(function (r) { return r.json(); })
        .then(function (res) {
          if (!customPlayerActive) return;
          if (!res || !res.returnValue || !(res.proxyPath || res.url)) {
            if (statusEl) {
              statusEl.textContent = "No disponible temporalmente: " + ((res && res.errorText) || "servidor sin señal activa");
              statusEl.classList.add("is-active");
            }
            return;
          }
          var streamUrl = res.proxyPath || res.url;
          if (totTimeEl && Number(res.duration) > 0) {
            totTimeEl.textContent = fmtTime(Number(res.duration));
          }
          if (statusEl) {
            statusEl.classList.remove("is-active");
            statusEl.textContent = "";
          }
          window.__xuperDesktopPlayback = {
            url: streamUrl,
            title: title || "SpiderMonkey TV",
            isLive: false,
            isHls: /\.m3u8/i.test(streamUrl) || !!res.isHls,
            updatedAt: Date.now()
          };
          if (window.XuperDesktopMedia) {
            window.XuperDesktopMedia.load(video, streamUrl, {
              isHls: /\.m3u8/i.test(streamUrl) || !!res.isHls,
              isLive: false,
              onError: function (msg) {
                if (statusEl) statusEl.textContent = msg;
              }
            });
          } else {
            video.src = streamUrl;
            video.load();
            video.play().catch(function () {});
          }
          // Attach Spanish (.vtt) subtitles automatically when available from MovieZone
          if (Array.isArray(res.subtitles) && res.subtitles.length) {
            var esSub = res.subtitles.find(function (s) { return s && s.url && /^es/i.test(String(s.lang || "")); }) || res.subtitles[0];
            res.subtitles.forEach(function (sub) {
              if (!sub || !sub.url) return;
              var tr = document.createElement("track");
              tr.kind = "subtitles";
              tr.srclang = sub.lang || "es";
              tr.label = /^es/i.test(String(sub.lang || "")) ? "Español" : (sub.lang || "Subtítulos");
              tr.src = sub.url;
              if (sub === esSub) tr.default = true;
              video.appendChild(tr);
            });
            setTimeout(function () {
              try {
                if (video.textTracks && video.textTracks.length) {
                  for (var ti = 0; ti < video.textTracks.length; ti++) {
                    video.textTracks[ti].mode = (ti === 0) ? "showing" : "disabled";
                  }
                }
              } catch (_) {}
            }, 300);
          }
        })
        .catch(function (err) {
          if (statusEl) statusEl.textContent = "Error al cargar: " + (err && err.message || err);
        });
    }

    function openEpisodes(item) {
      epTitle.textContent = item.title || "Episodios";
      epSeasons.innerHTML = "";
      epList.innerHTML = '<div class="dcat-loading">Cargando episodios…</div>';
      epDrawer.classList.add("is-open");

      function loadSeason(seasonNum) {
        epList.innerHTML = '<div class="dcat-loading">Cargando temporada ' + seasonNum + '…</div>';
        fetch(svcBase + "/catalogEpisodes?contentId=" + encodeURIComponent(item.id) + "&season=" + encodeURIComponent(seasonNum))
          .then(function (r) { return r.json(); })
          .then(function (data) {
            var seasons = (data && data.seasons) || [1];
            var eps = (data && data.episodes) || [];
            epSeasons.innerHTML = "";
            seasons.forEach(function (sn) {
              var b = document.createElement("button");
              b.type = "button";
              b.className = "dcat-tab" + (Number(sn) === Number(seasonNum) ? " is-active" : "");
              b.textContent = "Temporada " + sn;
              b.addEventListener("click", function () { loadSeason(sn); });
              epSeasons.appendChild(b);
            });
            epList.innerHTML = "";
            if (!eps.length) {
              epList.innerHTML = '<div class="dcat-loading">No se encontraron episodios para esta temporada.</div>';
              return;
            }
            eps.forEach(function (ep) {
              var card = document.createElement("button");
              card.type = "button";
              card.className = "dcat-ep-card";
              card.innerHTML =
                '<span class="dcat-ep-num">T' + seasonNum + ' · E' + ep.number + '</span>' +
                '<span class="dcat-ep-name">' + (ep.title || ("Episodio " + ep.number)).replace(/</g, "&lt;") + '</span>' +
                (ep.duration ? '<span class="dcat-ep-dur">' + ep.duration + '</span>' : '');
              card.addEventListener("click", function () {
                playCatalogItem(ep.id, (item.title || "") + " - T" + seasonNum + "E" + ep.number, item.poster, {
                  season: seasonNum,
                  episodeNumber: ep.number,
                  seriesTitle: item.title || ""
                });
              });
              epList.appendChild(card);
            });
          })
          .catch(function () {
            epList.innerHTML = '<div class="dcat-loading">Error cargando episodios.</div>';
          });
      }
      loadSeason(1);
    }

    function renderCards(items, append) {
      if (!append) grid.innerHTML = "";
      if (!items.length && !append) {
        grid.innerHTML = '<div class="dcat-loading">No se encontraron títulos.</div>';
        return;
      }
      var frag = document.createDocumentFragment();
      items.forEach(function (item, idx) {
        var card = document.createElement("button");
        card.type = "button";
        card.className = "dcat-card";
        var posterSrc = item.poster || item.landscape || "assets/original/common/bg_placehoder_vertical.png";
        var prio = (!append && idx < 12) ? ' fetchpriority="high" loading="eager"' : ' loading="lazy"';
        card.innerHTML =
          '<div class="dcat-poster-wrap">' +
            '<img class="dcat-poster" decoding="async"' + prio + ' alt="" src="' + posterSrc.replace(/"/g, "&quot;") + '" onerror="if(!this.dataset.fbApplied){this.dataset.fbApplied=\'1\';this.src=\'assets/original/common/bg_placehoder_vertical.png\';}">' +
            (item.score && item.score !== "—" ? '<span class="dcat-badge">★ ' + String(item.score).replace(/</g, "") + '</span>' : '') +
            (item.year && item.year !== "—" ? '<span class="dcat-year">' + String(item.year).replace(/</g, "") + '</span>' : '') +
          '</div>' +
          '<div class="dcat-card-title">' + String(item.title || "").replace(/</g, "&lt;") + '</div>';
        card.addEventListener("click", function () {
          if (item.kind === "serie" || item.type === "teleplay") openEpisodes(item);
          else playCatalogItem(item.id, item.title, posterSrc);
        });
        frag.appendChild(card);
      });
      grid.appendChild(frag);
    }

    function loadPage(pageNum, append) {
      if (state.loading) return;
      state.loading = true;
      if (!append) {
        grid.innerHTML = '<div class="dcat-loading">Cargando títulos…</div>';
        bodyEl.scrollTop = 0;
      } else {
        moreBtn.textContent = "Cargando…";
      }
      var qs = "postType=" + encodeURIComponent(state.postType) +
        "&orderBy=" + encodeURIComponent(state.orderBy) +
        "&page=" + encodeURIComponent(pageNum) +
        "&perPage=36" +
        (state.query ? "&query=" + encodeURIComponent(state.query) : "");
      fetch(svcBase + "/catalogPage?" + qs)
        .then(function (r) { return r.json(); })
        .then(function (res) {
          state.loading = false;
          moreBtn.textContent = "+ Cargar más";
          if (!res || !res.returnValue) {
            if (!append) grid.innerHTML = '<div class="dcat-loading">No se pudo cargar esta página.</div>';
            return;
          }
          state.page = Number(res.page || pageNum);
          state.lastPage = Number(res.lastPage || state.page);
          state.total = Number(res.total || (res.items || []).length);
          renderCards(res.items || [], append);
          countEl.textContent = state.total.toLocaleString("es-AR") + " títulos disponibles en esta sección";
          pageInfoEl.textContent = "Página " + state.page + " de " + state.lastPage;
          prevBtn.disabled = state.page <= 1;
          nextBtn.disabled = state.page >= state.lastPage;
          moreBtn.style.display = state.page < state.lastPage ? "" : "none";
        })
        .catch(function () {
          state.loading = false;
          moreBtn.textContent = "+ Cargar más";
          if (!append) grid.innerHTML = '<div class="dcat-loading">Error de conexión con el catálogo.</div>';
        });
    }

    fab.addEventListener("click", function (ev) {
      ev.stopPropagation();
      openCatalog();
    });
    closeBtn.addEventListener("click", closeCatalog);
    epBack.addEventListener("click", function () { epDrawer.classList.remove("is-open"); });
    tabsEl.addEventListener("click", function (ev) {
      var btn = ev.target && ev.target.closest && ev.target.closest(".dcat-tab");
      if (!btn) return;
      var all = tabsEl.querySelectorAll(".dcat-tab");
      for (var i = 0; i < all.length; i++) all[i].classList.remove("is-active");
      btn.classList.add("is-active");
      state.postType = btn.getAttribute("data-pt") || "movies";
      state.query = "";
      searchEl.value = "";
      epDrawer.classList.remove("is-open");
      loadPage(1, false);
    });
    sortEl.addEventListener("change", function () {
      state.orderBy = sortEl.value || "ID";
      loadPage(1, false);
    });
    var searchTimer = null;
    searchEl.addEventListener("input", function () {
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = setTimeout(function () {
        state.query = String(searchEl.value || "").trim();
        loadPage(1, false);
      }, 420);
    });
    prevBtn.addEventListener("click", function () { if (state.page > 1) loadPage(state.page - 1, false); });
    nextBtn.addEventListener("click", function () { if (state.page < state.lastPage) loadPage(state.page + 1, false); });
    moreBtn.addEventListener("click", function () { if (state.page < state.lastPage) loadPage(state.page + 1, true); });
    bodyEl.addEventListener("scroll", function () {
      if (!state.loading && state.page < state.lastPage && (bodyEl.scrollTop + bodyEl.clientHeight >= bodyEl.scrollHeight - 260)) {
        loadPage(state.page + 1, true);
      }
    });

    window.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape") {
        if (customPlayerActive) {
          ev.preventDefault();
          ev.stopImmediatePropagation();
          stopCustomPlayback();
          openCatalog();
          return;
        }
        if (epDrawer.classList.contains("is-open")) {
          ev.preventDefault();
          ev.stopImmediatePropagation();
          epDrawer.classList.remove("is-open");
          return;
        }
        if (modal.classList.contains("is-open")) {
          ev.preventDefault();
          ev.stopImmediatePropagation();
          closeCatalog();
        }
      }
    }, true);
  }

  function mountCustomSourcesManager() {
    var svcBase = (window.XUPERTV_API && window.XUPERTV_API.devServiceUrl) || "http://127.0.0.1:8915";

    function callSvc(method, payload) {
      var url = svcBase + "/" + method + (payload ? "?q=" + encodeURIComponent(JSON.stringify(payload)) : "");
      return fetch(url).then(function (r) { return r.json(); });
    }

    function enhanceAddonsPanel() {
      // Shortcut button inside "Mi cuenta" to jump straight to "Agregar API / M3U"
      var accActions = document.querySelector("#screen-settings .account-actions");
      if (accActions && !accActions.querySelector(".csrc-quick-btn")) {
        var qBtn = document.createElement("button");
        qBtn.type = "button";
        qBtn.className = "account-action-btn focusable csrc-quick-btn";
        qBtn.innerHTML = '<span>+ Agregar API / M3U</span>';
        qBtn.addEventListener("click", function (ev) {
          ev.stopPropagation();
          if (typeof window.openSettingsCategory === "function") {
            window.openSettingsCategory("addons", true);
          }
        });
        accActions.appendChild(qBtn);

        var gpuBtn = document.createElement("button");
        gpuBtn.type = "button";
        gpuBtn.className = "account-action-btn focusable gpu-quick-btn";
        gpuBtn.innerHTML = '<span>Gráfica y Rendimiento PC</span>';
        gpuBtn.addEventListener("click", function (ev) {
          ev.stopPropagation();
          if (typeof window.openSettingsCategory === "function") {
            window.openSettingsCategory("display", true);
          }
        });
        accActions.appendChild(gpuBtn);
      }

      var panel = document.querySelector("#screen-settings .addons-panel");
      if (!panel || panel.dataset.customSrcMounted === "1") return;
      panel.dataset.customSrcMounted = "1";

      var box = document.createElement("div");
      box.className = "custom-src-box";
      box.innerHTML =
        '<div class="custom-src-heading">Agregar mi propia API, lista M3U o enlace</div>' +
        '<div class="custom-src-sub">Soporta listas M3U / M3U8, enlaces Xtream (get.php), APIs JSON de canales o un enlace directo (.m3u8 / .ts / .mp4). Se guarda con respaldo local y aparece en <b>Categorías de TV</b> sin borrar tus canales.</div>' +
        '<div class="custom-src-row">' +
          '<input id="csrc-name" class="custom-src-input" type="text" placeholder="Nombre (ej: Mi Lista, Deportes, API...)"/>' +
          '<input id="csrc-url" class="custom-src-input is-url" type="text" placeholder="https://... (pegar con Ctrl+V)"/>' +
          '<button id="csrc-add" class="custom-src-btn" type="button">+ Agregar</button>' +
        '</div>' +
        '<div id="csrc-status" class="custom-src-status"></div>' +
        '<div id="csrc-list" class="custom-src-list"></div>';

      var actionBtn = panel.querySelector(".account-action-btn");
      if (actionBtn) panel.insertBefore(box, actionBtn);
      else panel.appendChild(box);

      var nameEl = box.querySelector("#csrc-name");
      var urlEl = box.querySelector("#csrc-url");
      var addBtn = box.querySelector("#csrc-add");
      var statusEl = box.querySelector("#csrc-status");
      var listEl = box.querySelector("#csrc-list");

      function guardInputKeys(inp) {
        inp.addEventListener("keydown", function (ev) {
          var k = ev.keyCode || ev.which;
          if (k === 13) { ev.preventDefault(); ev.stopPropagation(); addBtn.click(); return; }
          if (k !== 27) ev.stopPropagation();
        });
        inp.addEventListener("click", function (ev) { ev.stopPropagation(); inp.focus(); });
      }
      guardInputKeys(nameEl);
      guardInputKeys(urlEl);

      function renderList(sources) {
        listEl.innerHTML = "";
        if (!Array.isArray(sources) || !sources.length) {
          listEl.innerHTML = '<div class="custom-src-sub">Todavía no agregaste fuentes propias.</div>';
          return;
        }
        sources.forEach(function (src) {
          var item = document.createElement("div");
          item.className = "custom-src-item";
          var info = document.createElement("div");
          info.className = "custom-src-item-info";
          var nm = document.createElement("div");
          nm.className = "custom-src-item-name";
          nm.textContent = "★ " + (src.name || "Mi Lista") + (src.count ? " (" + src.count + " canales)" : "");
          var ur = document.createElement("div");
          ur.className = "custom-src-item-url";
          ur.textContent = src.url || "";
          info.appendChild(nm);
          info.appendChild(ur);
          var del = document.createElement("button");
          del.type = "button";
          del.className = "custom-src-del";
          del.textContent = "Quitar";
          del.addEventListener("click", function (ev) {
            ev.stopPropagation();
            del.disabled = true;
            callSvc("customSourcesRemove", { id: src.id }).then(function (res) {
              if (window.__xuper && window.__xuper.resetLiveCats) window.__xuper.resetLiveCats();
              statusEl.className = "custom-src-status ok";
              statusEl.textContent = "Fuente eliminada.";
              renderList(res && res.sources ? res.sources : []);
            }).catch(function () { del.disabled = false; });
          });
          item.appendChild(info);
          item.appendChild(del);
          listEl.appendChild(item);
        });
      }

      addBtn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        var n = (nameEl.value || "").trim();
        var u = (urlEl.value || "").trim();
        if (!u) {
          statusEl.className = "custom-src-status err";
          statusEl.textContent = "Pegá una URL (M3U, M3U8, API JSON o enlace de stream).";
          urlEl.focus();
          return;
        }
        addBtn.disabled = true;
        statusEl.className = "custom-src-status";
        statusEl.textContent = "Descargando y validando canales...";
        callSvc("customSourcesAdd", { name: n || "Mi Lista", url: u }).then(function (res) {
          addBtn.disabled = false;
          if (!res || !res.returnValue) {
            statusEl.className = "custom-src-status err";
            statusEl.textContent = (res && res.errorText) || "No se pudo cargar esa URL.";
            return;
          }
          nameEl.value = "";
          urlEl.value = "";
          if (window.__xuper && window.__xuper.resetLiveCats) window.__xuper.resetLiveCats();
          statusEl.className = "custom-src-status ok";
          statusEl.textContent = "✓ Agregado: " + res.count + " canales listos en Categorías de TV (★ " + (res.source && res.source.name || "Mi Lista") + ").";
          renderList(res.sources || []);
        }).catch(function (err) {
          addBtn.disabled = false;
          statusEl.className = "custom-src-status err";
          statusEl.textContent = "Error al conectar: " + (err && err.message || err);
        });
      });

      callSvc("customSourcesList").then(function (res) {
        renderList(res && res.sources ? res.sources : []);
      }).catch(function () { renderList([]); });
    }

    enhanceAddonsPanel();
    if (typeof MutationObserver !== "undefined") {
      var settingsEl = document.getElementById("screen-settings");
      if (settingsEl) {
        new MutationObserver(function () { enhanceAddonsPanel(); }).observe(settingsEl, { childList: true, subtree: true });
      }
    }
  }

  function mountVideoProfileManager() {
    var api = window.xuperDesktopInfo;
    if (!api || typeof api.getVideoProfile !== "function") return;

    var PROFILES = [
      {
        id: "auto",
        name: "Automático (Equilibrado)",
        desc: "D3D11 + MediaFoundation sin forzar GPUs bloqueadas. Recomendado para PCs de gama media."
      },
      {
        id: "nvidia",
        name: "NVIDIA / Gama Alta (NVDEC)",
        desc: "Aceleración completa por hardware para tarjetas NVIDIA (GT/GTX/RTX) y videos 1080p/4K/HEVC."
      },
      {
        id: "amd_intel",
        name: "AMD Radeon / Intel Integrada",
        desc: "D3D11 estable sin DirectComposition NV12. Evita pantallas negras o verdes en gráficas AMD e Intel."
      },
      {
        id: "opengl",
        name: "OpenGL Compatibilidad",
        desc: "Motor OpenGL para PCs o drivers de video antiguos donde Direct3D 11 da pantalla negra."
      },
      {
        id: "low_end",
        name: "PC Básica / Sin Gráfica (Ligero)",
        desc: "Decodificación por software y sin animaciones/sombras pesadas. Máxima compatibilidad en PCs humildes."
      }
    ];

    // Apply low_end lightweight CSS class immediately on boot if active
    api.getVideoProfile().then(function (st) {
      if (st && st.active === "low_end") document.body.classList.add("perf-low-end");
    }).catch(function () {});

    function findDisplayPanel() {
      var panels = document.querySelectorAll("#screen-settings .settings-panel");
      for (var i = 0; i < panels.length; i++) {
        var t = panels[i].querySelector(".sp-title");
        if (t && /pantalla|compatibilidad/i.test(t.textContent || "")) return panels[i];
      }
      return null;
    }

    function enhanceDisplayPanel() {
      var panel = findDisplayPanel();
      if (!panel || panel.dataset.gpuProfMounted === "1") return;
      panel.dataset.gpuProfMounted = "1";

      var box = document.createElement("div");
      box.className = "gpu-prof-box";
      box.innerHTML =
        '<div class="gpu-prof-title">Gráfica y Rendimiento de Video (PC)</div>' +
        '<div class="gpu-prof-sub">Elegí el perfil que mejor se adapte a tu PC (NVIDIA, AMD, Intel o sin tarjeta gráfica). Si algún video sale en negro o con tirones, cambiá de perfil y reiniciá la app.</div>' +
        '<div class="gpu-prof-grid"></div>' +
        '<div class="gpu-prof-footer">' +
          '<div class="gpu-prof-status">Cargando perfil actual...</div>' +
          '<button type="button" class="gpu-prof-relaunch">Reiniciar ahora para aplicar</button>' +
        '</div>';

      panel.appendChild(box);
      var grid = box.querySelector(".gpu-prof-grid");
      var statusEl = box.querySelector(".gpu-prof-status");
      var relaunchBtn = box.querySelector(".gpu-prof-relaunch");

      relaunchBtn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        api.relaunchApp().catch(function () {});
      });

      function renderState(st) {
        var active = (st && st.active) || "nvidia";
        var saved = (st && st.saved) || active;
        grid.innerHTML = "";
        PROFILES.forEach(function (p) {
          var card = document.createElement("button");
          card.type = "button";
          card.className = "gpu-prof-card" + (p.id === saved ? " is-selected" : "");
          var badge = p.id === active ? '<span class="gpu-prof-badge">ACTIVO</span>' : (p.id === saved ? '<span class="gpu-prof-badge">ELEGIDO</span>' : "");
          card.innerHTML =
            '<div class="gpu-prof-card-head"><span class="gpu-prof-card-name">' + p.name + '</span>' + badge + '</div>' +
            '<div class="gpu-prof-card-desc">' + p.desc + '</div>';
          card.addEventListener("click", function (ev) {
            ev.stopPropagation();
            api.setVideoProfile({ profile: p.id }).then(function (res) {
              try { localStorage.removeItem("sm_prefer_h264"); } catch (_) {}
              document.body.classList.toggle("perf-low-end", p.id === "low_end");
              renderState(res);
              if (res && res.needsRestart) {
                statusEl.textContent = "Perfil guardado: " + p.name + ". Reiniciá la app para activar el motor de video.";
                relaunchBtn.classList.add("is-visible");
              } else {
                statusEl.textContent = "Perfil activo: " + p.name + ".";
                relaunchBtn.classList.remove("is-visible");
              }
            }).catch(function () {});
          });
          grid.appendChild(card);
        });
        var activeObj = PROFILES.find(function (x) { return x.id === active; }) || PROFILES[0];
        if (saved !== active) {
          var savedObj = PROFILES.find(function (x) { return x.id === saved; }) || activeObj;
          statusEl.textContent = "Activo: " + activeObj.name + " · Elegido al reiniciar: " + savedObj.name;
          relaunchBtn.classList.add("is-visible");
        } else {
          statusEl.textContent = "Perfil activo actualmente: " + activeObj.name;
          relaunchBtn.classList.remove("is-visible");
        }
      }

      api.getVideoProfile().then(renderState).catch(function () {});
    }

    enhanceDisplayPanel();
    if (typeof MutationObserver !== "undefined") {
      var settingsEl = document.getElementById("screen-settings");
      if (settingsEl) {
        new MutationObserver(function () { enhanceDisplayPanel(); }).observe(settingsEl, { childList: true, subtree: true });
      }
    }
  }

  /* Navegación superior en sub-pantallas y cierre elegante (sin botón Salir flotante en Inicio). */
  function isSubscreenActive() {
    var ids = ["screen-detail", "screen-search", "screen-settings", "screen-section"];
    for (var i = 0; i < ids.length; i++) {
      var el = document.getElementById(ids[i]);
      if (el && el.classList.contains("is-active")) return true;
    }
    return false;
  }
  function isModalOpen(id) {
    var el = document.getElementById(id);
    return !!(el && el.classList.contains("is-open"));
  }
  function syncGlobalQuitButton() {
    var isFs = !!document.fullscreenElement ||
      (document.body && document.body.classList.contains("xuper-window-fullscreen"));
    var overlayOpen = isModalOpen("desktop-catalog-overlay") || isModalOpen("desktop-sports-overlay") || isModalOpen("desktop-quit-modal");
    var backBtn = document.getElementById("desktop-screen-back");
    if (backBtn) {
      var showBack = !isFs && !playerIsActive() && !overlayOpen && isSubscreenActive();
      backBtn.classList.toggle("is-hidden", !showBack);
    }
  }
  function openQuitModal() {
    var modal = document.getElementById("desktop-quit-modal");
    if (!modal) modal = mountQuitModal();
    if (!modal) return;
    modal.classList.add("is-open");
    modal.setAttribute("aria-hidden", "false");
    syncGlobalQuitButton();
    var cancelBtn = document.getElementById("desktop-quit-cancel");
    if (cancelBtn && typeof cancelBtn.focus === "function") {
      try { cancelBtn.focus(); } catch (_) {}
    }
  }
  function closeQuitModal() {
    var modal = document.getElementById("desktop-quit-modal");
    if (!modal) return;
    modal.classList.remove("is-open");
    modal.setAttribute("aria-hidden", "true");
    syncGlobalQuitButton();
  }
  function confirmQuitNow() {
    var qApi = api || window.xuperDesktopInfo || null;
    if (qApi && typeof qApi.confirmQuit === "function") {
      qApi.confirmQuit().catch(function () { window.close(); });
    } else if (qApi && typeof qApi.quitApp === "function") {
      qApi.quitApp().catch(function () { window.close(); });
    } else {
      window.close();
    }
  }
  function mountQuitModal() {
    if (!document.body) return null;
    var existing = document.getElementById("desktop-quit-modal");
    if (existing) return existing;
    var modal = document.createElement("div");
    modal.id = "desktop-quit-modal";
    modal.className = "desktop-quit-overlay";
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-hidden", "true");
    modal.setAttribute("aria-labelledby", "desktop-quit-title");
    modal.innerHTML =
      '<div class="desktop-quit-panel">' +
        '<div class="desktop-quit-brand">' +
          '<img class="desktop-quit-logo" src="images/logo-mark.png" alt="SpiderMonkey TV" />' +
          '<div>' +
            '<div class="desktop-quit-kicker">SPIDERMONKEY TV</div>' +
            '<div class="desktop-quit-title" id="desktop-quit-title">¿Salir de SpiderMonkey TV?</div>' +
          '</div>' +
        '</div>' +
        '<div class="desktop-quit-desc">Se cerrará la aplicación y se detendrán los servicios locales y DLNA en segundo plano.</div>' +
        '<div class="desktop-quit-actions">' +
          '<button type="button" id="desktop-quit-cancel" class="desktop-quit-btn desktop-quit-btn-secondary">Cancelar</button>' +
          '<button type="button" id="desktop-quit-confirm" class="desktop-quit-btn desktop-quit-btn-primary">⏻ Salir</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(modal);

    var cancelBtn = modal.querySelector("#desktop-quit-cancel");
    var confirmBtn = modal.querySelector("#desktop-quit-confirm");
    if (cancelBtn) {
      cancelBtn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        closeQuitModal();
      });
    }
    if (confirmBtn) {
      confirmBtn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        confirmQuitNow();
      });
    }
    modal.addEventListener("click", function (ev) {
      if (ev.target === modal) closeQuitModal();
    });
    document.addEventListener("keydown", function (ev) {
      if (!modal.classList.contains("is-open")) return;
      if (ev.key === "Escape" || ev.keyCode === 27) {
        ev.preventDefault();
        ev.stopPropagation();
        closeQuitModal();
      } else if (ev.key === "ArrowLeft" || ev.key === "ArrowRight" || ev.key === "Tab") {
        ev.preventDefault();
        ev.stopPropagation();
        var activeEl = document.activeElement;
        if (activeEl === confirmBtn && cancelBtn && cancelBtn.focus) cancelBtn.focus();
        else if (confirmBtn && confirmBtn.focus) confirmBtn.focus();
      } else if (ev.key === "Enter" || ev.keyCode === 13) {
        ev.preventDefault();
        ev.stopPropagation();
        if (document.activeElement === confirmBtn) confirmQuitNow();
        else closeQuitModal();
      }
    }, true);

    window.__xuperOpenQuitModal = openQuitModal;
    window.__xuperCloseQuitModal = closeQuitModal;
    return modal;
  }
  function ensureSettingsQuitButton() {
    var menu = document.getElementById("settings-menu");
    if (!menu || document.getElementById("desktop-settings-quit")) return;
    var btn = document.createElement("button");
    btn.type = "button";
    btn.id = "desktop-settings-quit";
    btn.className = "desktop-settings-quit-btn focusable";
    btn.innerHTML = '<span class="dsq-icon">⏻</span><span class="dsq-label">Salir de SpiderMonkey TV</span>';
    btn.title = "Cerrar SpiderMonkey TV";
    btn.addEventListener("click", function (ev) {
      ev.stopPropagation();
      openQuitModal();
    });
    menu.appendChild(btn);
  }

  function mountSubscreenBackButton() {
    if (!document.body || document.getElementById("desktop-screen-back")) return;
    var back = document.createElement("button");
    back.type = "button";
    back.id = "desktop-screen-back";
    back.className = "desktop-tool-button desktop-screen-back-button is-hidden";
    back.textContent = "← Volver";
    back.title = "Volver (Esc)";
    back.addEventListener("click", function (ev) {
      ev.stopPropagation();
      if (window.__xuper && typeof window.__xuper.goBack === "function") {
        window.__xuper.goBack();
      } else {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", keyCode: 27, which: 27, bubbles: true }));
      }
    });
    document.body.appendChild(back);
    if (typeof MutationObserver !== "undefined") {
      var screenObs = new MutationObserver(function () {
        syncGlobalQuitButton();
        ensureSettingsQuitButton();
      });
      ["screen-home", "screen-detail", "screen-search", "screen-settings", "screen-section", "screen-welcome"].forEach(function (id) {
        var el = document.getElementById(id);
        if (el) screenObs.observe(el, { attributes: true, attributeFilter: ["class"] });
      });
      var settingsMenu = document.getElementById("settings-menu");
      if (settingsMenu) {
        new MutationObserver(ensureSettingsQuitButton).observe(settingsMenu, { childList: true });
      }
    }
    ensureSettingsQuitButton();
    syncGlobalQuitButton();
  }

  /* Hub DEPORTIVOS estilo base.apk (ESPN en vivo + canales deportivos reproducibles) */
  function escapeHtml(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }
  function formatMatchTime(iso) {
    if (!iso) return "Próximo";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "Próximo";
    var now = new Date();
    var hh = String(d.getHours()).padStart(2, "0");
    var mm = String(d.getMinutes()).padStart(2, "0");
    var sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    if (sameDay) return "Hoy · " + hh + ":" + mm;
    var months = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"];
    return d.getDate() + " " + months[d.getMonth()] + " · " + hh + ":" + mm;
  }
  function mountSportsHub() {
    if (!document.body) return null;
    var existing = document.getElementById("desktop-sports-overlay");
    if (existing) return existing;

    var svcBase = (window.XUPERTV_API && window.XUPERTV_API.devServiceUrl) || "http://127.0.0.1:8915";
    function formatDateKey(offsetDays) {
      var d = new Date();
      d.setDate(d.getDate() + (offsetDays || 0));
      var y = d.getFullYear();
      var m = String(d.getMonth() + 1).padStart(2, "0");
      var day = String(d.getDate()).padStart(2, "0");
      return "" + y + m + day;
    }
    var DATES = [
      { id: formatDateKey(-1), label: "Ayer" },
      { id: "", label: "Hoy" },
      { id: formatDateKey(1), label: "Mañana" }
    ];
    var state = {
      sport: "all",
      status: "all",
      section: "all",
      dateKey: "",
      q: "",
      events: [],
      channels: [],
      loading: false,
      loadedOnce: false,
      reqSeq: 0
    };

    var SPORTS = [
      { id: "all", label: "Todos", icon: "🏆" },
      { id: "soccer", label: "Fútbol", icon: "⚽" },
      { id: "nba", label: "NBA", icon: "🏀" },
      { id: "nfl", label: "NFL", icon: "🏈" },
      { id: "mlb", label: "MLB", icon: "⚾" },
      { id: "tennis", label: "Tenis", icon: "🎾" },
      { id: "nhl", label: "NHL", icon: "🏒" },
      { id: "ufc", label: "UFC", icon: "🥊" },
      { id: "f1", label: "F1", icon: "🏎️" }
    ];
    var STATUSES = [
      { id: "all", label: "Todos" },
      { id: "live", label: "● En vivo" },
      { id: "upcoming", label: "Próximos" },
      { id: "finished", label: "Finalizados" }
    ];

    var overlay = document.createElement("div");
    overlay.id = "desktop-sports-overlay";
    overlay.className = "desktop-sports-overlay";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-hidden", "true");
    overlay.innerHTML =
      '<div class="dsports-shell">' +
        '<div class="dsports-header">' +
          '<div class="dsports-brand">' +
            '<div class="dsports-brand-icon" aria-hidden="true">' +
              '<svg viewBox="0 0 32 32" width="24" height="24"><path d="M9 5h14v7a7 7 0 0 1-14 0V5z" fill="none" stroke="currentColor" stroke-width="2.4"/><path d="M9 7H5.5a2.5 2.5 0 0 0 0 5H9M23 7h3.5a2.5 2.5 0 0 1 0 5H23M16 19v6M11 27h10" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>' +
            '</div>' +
            '<div>' +
              '<div class="dsports-title-row">' +
                '<span class="dsports-title">DEPORTIVOS</span>' +
                '<span class="dsports-live-badge" id="dsports-live-count">0 en vivo</span>' +
              '</div>' +
              '<div class="dsports-subtitle">Marcadores ESPN en tiempo real y canales deportivos en vivo</div>' +
            '</div>' +
          '</div>' +
          '<div class="dsports-header-actions">' +
            '<div class="dsports-search-wrap">' +
              '<input type="search" id="dsports-search" class="dsports-search" placeholder="Buscar equipo, liga o canal..." autocomplete="off" spellcheck="false" />' +
            '</div>' +
            '<button type="button" id="dsports-refresh" class="dsports-btn dsports-btn-ghost" title="Actualizar marcadores">↻ Actualizar</button>' +
            '<button type="button" id="dsports-close" class="dsports-btn dsports-btn-close" title="Volver (Esc)">← Volver</button>' +
          '</div>' +
        '</div>' +
        '<div class="dsports-toolbar">' +
          '<div class="dsports-pills" id="dsports-sport-pills"></div>' +
          '<div class="dsports-toolbar-right">' +
            '<div class="dsports-date-pills" id="dsports-date-pills"></div>' +
            '<div class="dsports-status-pills" id="dsports-status-pills"></div>' +
            '<div class="dsports-view-pills" id="dsports-view-pills">' +
              '<button type="button" class="dsports-pill is-active" data-section="all">Todo</button>' +
              '<button type="button" class="dsports-pill" data-section="events">Marcadores</button>' +
              '<button type="button" class="dsports-pill" data-section="channels">Canales</button>' +
            '</div>' +
          '</div>' +
        '</div>' +
        '<div class="dsports-scroll" id="dsports-scroll">' +
          '<div class="dsports-status-line" id="dsports-status-line">Cargando agenda deportiva…</div>' +
          '<section class="dsports-section" id="dsports-events-section">' +
            '<div class="dsports-section-head">' +
              '<span class="dsports-section-title">Agenda y Marcadores en Vivo</span>' +
              '<span class="dsports-section-meta" id="dsports-events-meta">0 eventos</span>' +
            '</div>' +
            '<div class="dsports-events-grid" id="dsports-events-grid"></div>' +
          '</section>' +
          '<section class="dsports-section" id="dsports-channels-section">' +
            '<div class="dsports-section-head">' +
              '<span class="dsports-section-title">Canales Deportivos en Vivo</span>' +
              '<span class="dsports-section-meta" id="dsports-channels-meta">0 canales</span>' +
            '</div>' +
            '<div class="dsports-channels-grid" id="dsports-channels-grid"></div>' +
          '</section>' +
        '</div>' +
        '<div class="dsports-detail-modal" id="dsports-detail-modal" aria-hidden="true">' +
          '<div class="dsports-detail-dialog" role="dialog" aria-modal="true">' +
            '<div class="dsports-detail-head">' +
              '<div>' +
                '<div class="dsports-detail-title" id="dsports-detail-title">Detalles del partido</div>' +
                '<div class="dsports-detail-sub" id="dsports-detail-sub">Cargando estadísticas…</div>' +
              '</div>' +
              '<button type="button" class="dsports-btn dsports-btn-close" id="dsports-detail-close" title="Cerrar (Esc)">✕</button>' +
            '</div>' +
            '<div class="dsports-detail-body" id="dsports-detail-body"></div>' +
          '</div>' +
        '</div>' +
      '</div>';
    document.body.appendChild(overlay);

    var sportPillsEl = overlay.querySelector("#dsports-sport-pills");
    var datePillsEl = overlay.querySelector("#dsports-date-pills");
    var statusPillsEl = overlay.querySelector("#dsports-status-pills");
    var detailModalEl = overlay.querySelector("#dsports-detail-modal");
    var detailTitleEl = overlay.querySelector("#dsports-detail-title");
    var detailSubEl = overlay.querySelector("#dsports-detail-sub");
    var detailBodyEl = overlay.querySelector("#dsports-detail-body");
    var detailCloseBtn = overlay.querySelector("#dsports-detail-close");
    var viewPillsEl = overlay.querySelector("#dsports-view-pills");
    var searchEl = overlay.querySelector("#dsports-search");
    var refreshBtn = overlay.querySelector("#dsports-refresh");
    var closeBtn = overlay.querySelector("#dsports-close");
    var liveCountEl = overlay.querySelector("#dsports-live-count");
    var statusLineEl = overlay.querySelector("#dsports-status-line");
    var eventsSectionEl = overlay.querySelector("#dsports-events-section");
    var eventsMetaEl = overlay.querySelector("#dsports-events-meta");
    var eventsGridEl = overlay.querySelector("#dsports-events-grid");
    var channelsSectionEl = overlay.querySelector("#dsports-channels-section");
    var channelsMetaEl = overlay.querySelector("#dsports-channels-meta");
    var channelsGridEl = overlay.querySelector("#dsports-channels-grid");

    function playChannel(ch) {
      if (!ch || (!ch.streamUrl && !ch.channelCode)) return;
      returnToSportsOnExit = true;
      closeSportsHub();
      if (window.__xuper && typeof window.__xuper.playLiveChannel === "function") {
        window.__xuper.playLiveChannel(ch);
      }
    }

    function renderPills() {
      sportPillsEl.innerHTML = SPORTS.map(function (s) {
        return '<button type="button" class="dsports-pill' + (state.sport === s.id ? " is-active" : "") + '" data-sport="' + s.id + '">' +
          '<span>' + s.icon + '</span><span>' + s.label + '</span></button>';
      }).join("");
      if (datePillsEl) {
        datePillsEl.innerHTML = DATES.map(function (dt) {
          return '<button type="button" class="dsports-pill' + (state.dateKey === dt.id ? " is-active" : "") + '" data-date="' + dt.id + '">' +
            dt.label + '</button>';
        }).join("");
      }
      statusPillsEl.innerHTML = STATUSES.map(function (st) {
        return '<button type="button" class="dsports-pill' + (state.status === st.id ? " is-active" : "") + (st.id === "live" ? " is-live-pill" : "") + '" data-status="' + st.id + '">' +
          st.label + '</button>';
      }).join("");
      Array.prototype.forEach.call(viewPillsEl.querySelectorAll("[data-section]"), function (b) {
        b.classList.toggle("is-active", b.getAttribute("data-section") === state.section);
      });
    }

    function closeDetailModal() {
      if (!detailModalEl) return;
      detailModalEl.classList.remove("is-open");
      detailModalEl.setAttribute("aria-hidden", "true");
    }

    function openDetailModal(ev) {
      if (!detailModalEl || !ev || !ev.id) return;
      detailTitleEl.textContent = (ev.away && ev.away.name || "TBD") + " vs " + (ev.home && ev.home.name || "TBD");
      detailSubEl.textContent = [ev.league || ev.sportLabel, ev.statusText || formatMatchTime(ev.date)].filter(Boolean).join(" · ");
      detailBodyEl.innerHTML = '<div class="dsports-empty">Cargando detalles y estadísticas de ESPN…</div>';
      detailModalEl.classList.add("is-open");
      detailModalEl.setAttribute("aria-hidden", "false");
      callService("sportsEventDetail", { eventId: ev.id, sport: ev.sport || "soccer" })
        .then(function (res) {
          if (!res || !res.returnValue) {
            detailBodyEl.innerHTML = '<div class="dsports-empty">No hay estadísticas detalladas disponibles para este evento aún.</div>';
            return;
          }
          var parts = [];
          if (res.venue || res.attendance) {
            var meta = [];
            if (res.venue) meta.push("🏟️ " + escapeHtml(res.venue));
            if (res.attendance > 0) meta.push("👥 " + Number(res.attendance).toLocaleString("es-PE") + " esp.");
            parts.push('<div class="dsports-detail-meta">' + meta.join(" &nbsp;·&nbsp; ") + '</div>');
          }
          if (Array.isArray(res.formations) && res.formations.length) {
            parts.push('<div class="dsports-detail-block"><h4>Formaciones</h4><div class="dsports-detail-chips">' +
              res.formations.map(function (f) { return '<span class="dsports-bcast-chip">' + escapeHtml(f.team + ": " + f.formation) + '</span>'; }).join("") +
              '</div></div>');
          }
          if (Array.isArray(res.teams) && res.teams.length >= 2 && Array.isArray(res.teams[0].statistics) && res.teams[0].statistics.length) {
            var t0 = res.teams[0], t1 = res.teams[1];
            var rows = t0.statistics.slice(0, 8).map(function (st, si) {
              var st1 = (t1.statistics && t1.statistics[si]) || { value: "-" };
              return '<div class="dsports-stat-row"><span>' + escapeHtml(st.value) + '</span><span class="dsports-stat-lbl">' + escapeHtml(st.label || st.name) + '</span><span>' + escapeHtml(st1.value) + '</span></div>';
            }).join("");
            parts.push('<div class="dsports-detail-block"><h4>Estadísticas (' + escapeHtml(t0.abbreviation || t0.name) + ' vs ' + escapeHtml(t1.abbreviation || t1.name) + ')</h4><div class="dsports-stat-table">' + rows + '</div></div>');
          }
          if (Array.isArray(res.keyEvents) && res.keyEvents.length) {
            parts.push('<div class="dsports-detail-block"><h4>Incidencias</h4><div class="dsports-key-events">' +
              res.keyEvents.slice(0, 12).map(function (ke) {
                return '<div class="dsports-ke-row"><span class="dsports-ke-clock">' + escapeHtml(ke.clock || "•") + '</span><span>' + escapeHtml(ke.text || ke.type) + '</span></div>';
              }).join("") +
              '</div></div>');
          }
          if (Array.isArray(res.broadcasts) && res.broadcasts.length) {
            parts.push('<div class="dsports-detail-block"><h4>Transmisión</h4><div class="dsports-detail-chips">' +
              res.broadcasts.map(function (b) { return '<span class="dsports-bcast-chip">' + escapeHtml(b) + '</span>'; }).join("") +
              '</div></div>');
          }
          detailBodyEl.innerHTML = parts.length
            ? parts.join("")
            : '<div class="dsports-empty">Aún no hay estadísticas detalladas para este encuentro.</div>';
        })
        .catch(function () {
          detailBodyEl.innerHTML = '<div class="dsports-empty">No se pudieron cargar las estadísticas de ESPN en este momento.</div>';
        });
    }

    function renderEventsAndChannels() {
      var q = state.q.trim().toLowerCase();
      var evList = state.events.filter(function (ev) {
        if (state.sport !== "all" && ev.sport !== state.sport) return false;
        if (state.status !== "all" && ev.state !== state.status) return false;
        if (!q) return true;
        var hay = [
          ev.sportLabel, ev.league, ev.name, ev.shortName,
          ev.home && ev.home.name, ev.away && ev.away.name,
          (ev.broadcasts || []).join(" ")
        ].join(" ").toLowerCase();
        return hay.indexOf(q) >= 0;
      });
      var chList = state.channels.filter(function (ch) {
        if (!q) return true;
        return String(ch.name || "").toLowerCase().indexOf(q) >= 0 ||
               String(ch.source || "").toLowerCase().indexOf(q) >= 0;
      });

      var totalLive = state.events.filter(function (ev) { return ev.state === "live"; }).length;
      liveCountEl.textContent = totalLive + " en vivo";
      liveCountEl.classList.toggle("has-live", totalLive > 0);

      eventsSectionEl.style.display = (state.section === "channels") ? "none" : "";
      channelsSectionEl.style.display = (state.section === "events") ? "none" : "";

      eventsMetaEl.textContent = evList.length + (evList.length === 1 ? " evento" : " eventos");
      channelsMetaEl.textContent = chList.length + (chList.length === 1 ? " canal" : " canales");

      if (state.loading && !state.loadedOnce) {
        eventsGridEl.innerHTML = '<div class="dsports-empty">Cargando partidos y marcadores en vivo…</div>';
      } else if (!evList.length) {
        eventsGridEl.innerHTML = '<div class="dsports-empty">No hay eventos que coincidan con los filtros actuales.</div>';
      } else {
        var displayEvents = evList.slice(0, 60);
        eventsGridEl.innerHTML = displayEvents.map(function (ev, idx) {
          var badgeCls = ev.state === "live" ? "is-live" : ev.state === "finished" ? "is-finished" : "is-upcoming";
          var badgeText = ev.state === "live"
            ? ("● EN VIVO · " + (ev.statusText || "LIVE"))
            : ev.state === "finished"
              ? (ev.statusText || "Final")
              : formatMatchTime(ev.date);
          var awayLogo = ev.away && ev.away.logo ? '<img class="dsports-team-logo" src="' + escapeHtml(ev.away.logo) + '" alt="" onerror="this.style.visibility=\'hidden\'" />' : '<span class="dsports-team-fallback">' + escapeHtml(ev.sportIcon || "⚽") + '</span>';
          var homeLogo = ev.home && ev.home.logo ? '<img class="dsports-team-logo" src="' + escapeHtml(ev.home.logo) + '" alt="" onerror="this.style.visibility=\'hidden\'" />' : '<span class="dsports-team-fallback">' + escapeHtml(ev.sportIcon || "⚽") + '</span>';
          var awayScore = ev.state === "upcoming" ? "" : escapeHtml(ev.away && ev.away.score != null ? ev.away.score : "");
          var homeScore = ev.state === "upcoming" ? "" : escapeHtml(ev.home && ev.home.score != null ? ev.home.score : "");
          var broadcasts = Array.isArray(ev.broadcasts) && ev.broadcasts.length
            ? ev.broadcasts.slice(0, 2).map(function (b) { return '<span class="dsports-bcast-chip">' + escapeHtml(b) + '</span>'; }).join("")
            : '<span class="dsports-bcast-chip is-muted">ESPN</span>';
          var matchedChs = Array.isArray(ev.matchedChannels) ? ev.matchedChannels.slice(0, 2) : [];
          var ctaHtml = matchedChs.length
            ? matchedChs.map(function (ch, cIdx) {
                return '<button type="button" class="dsports-match-cta is-matched" data-ev-idx="' + idx + '" data-ev-ch-idx="' + cIdx + '">▶ ' + escapeHtml(ch.name) + '</button>';
              }).join("")
            : '<button type="button" class="dsports-match-cta" data-ev-scroll="1">📺 Ver canales</button>';
          var detailBtnHtml = ev.id
            ? '<button type="button" class="dsports-match-detail-btn" data-ev-detail="' + idx + '" title="Ver estadísticas y detalles">ℹ Detalles</button>'
            : "";

          return '<article class="dsports-match-card ' + badgeCls + '">' +
            '<div class="dsports-match-top">' +
              '<span class="dsports-league">' + escapeHtml((ev.sportIcon || "") + " " + (ev.league || ev.sportLabel || "")) + '</span>' +
              '<span class="dsports-match-state ' + badgeCls + '">' + escapeHtml(badgeText) + '</span>' +
            '</div>' +
            '<div class="dsports-teams">' +
              '<div class="dsports-team-row">' + awayLogo + '<span class="dsports-team-name">' + escapeHtml(ev.away && ev.away.name || "TBD") + '</span><span class="dsports-team-score">' + awayScore + '</span></div>' +
              '<div class="dsports-team-row">' + homeLogo + '<span class="dsports-team-name">' + escapeHtml(ev.home && ev.home.name || "TBD") + '</span><span class="dsports-team-score">' + homeScore + '</span></div>' +
            '</div>' +
            '<div class="dsports-match-foot">' +
              '<div class="dsports-bcasts">' + broadcasts + detailBtnHtml + '</div>' +
              '<div class="dsports-match-ctas">' + ctaHtml + '</div>' +
            '</div>' +
          '</article>';
        }).join("");

        Array.prototype.forEach.call(eventsGridEl.querySelectorAll("[data-ev-idx]"), function (btn) {
          btn.addEventListener("click", function (ev) {
            ev.stopPropagation();
            var idx = parseInt(btn.getAttribute("data-ev-idx"), 10);
            var chIdx = parseInt(btn.getAttribute("data-ev-ch-idx") || "0", 10) || 0;
            var item = displayEvents[idx];
            if (item && item.matchedChannels && item.matchedChannels[chIdx]) {
              playChannel(item.matchedChannels[chIdx]);
            }
          });
        });
        Array.prototype.forEach.call(eventsGridEl.querySelectorAll("[data-ev-detail]"), function (btn) {
          btn.addEventListener("click", function (ev) {
            ev.stopPropagation();
            var idx = parseInt(btn.getAttribute("data-ev-detail"), 10);
            if (displayEvents[idx]) openDetailModal(displayEvents[idx]);
          });
        });
        Array.prototype.forEach.call(eventsGridEl.querySelectorAll("[data-ev-scroll]"), function (btn) {
          btn.addEventListener("click", function (ev) {
            ev.stopPropagation();
            if (channelsSectionEl && channelsSectionEl.scrollIntoView) {
              channelsSectionEl.scrollIntoView({ behavior: "smooth", block: "start" });
            }
            statusLineEl.textContent = "Datos de ESPN. Las transmisiones se eligen directamente en los canales en vivo.";
          });
        });
      }

      if (!chList.length) {
        channelsGridEl.innerHTML = '<div class="dsports-empty">No se encontraron canales deportivos para esa búsqueda.</div>';
      } else {
        var displayCh = chList.slice(0, 96);
        channelsGridEl.innerHTML = displayCh.map(function (ch, idx) {
          var logoHtml = ch.logo
            ? '<img class="dsports-ch-logo" src="' + escapeHtml(ch.logo) + '" alt="" onerror="this.style.display=\'none\';this.nextElementSibling.style.display=\'flex\';" /><div class="dsports-ch-fallback" style="display:none">📺</div>'
            : '<div class="dsports-ch-fallback">📺</div>';
          var srcBadge = ch.source === "magis" ? "HD · PORTAL" : (ch.source === "argentina" ? "LATAM" : "EN VIVO");
          return '<button type="button" class="dsports-channel-card" data-ch-idx="' + idx + '" title="Reproducir ' + escapeHtml(ch.name) + '">' +
            '<div class="dsports-ch-media">' + logoHtml + '</div>' +
            '<div class="dsports-ch-info">' +
              '<div class="dsports-ch-name">' + escapeHtml(ch.name) + '</div>' +
              '<div class="dsports-ch-badge">' + srcBadge + '</div>' +
            '</div>' +
          '</button>';
        }).join("");

        Array.prototype.forEach.call(channelsGridEl.querySelectorAll("[data-ch-idx]"), function (btn) {
          btn.addEventListener("click", function (ev) {
            ev.stopPropagation();
            var idx = parseInt(btn.getAttribute("data-ch-idx"), 10);
            if (displayCh[idx]) playChannel(displayCh[idx]);
          });
        });
      }
    }

    function callService(method, payload) {
      var url = svcBase.replace(/\/$/, "") + "/" + method + "?q=" + encodeURIComponent(JSON.stringify(payload || {}));
      return fetch(url).then(function (r) { return r.json(); });
    }

    function loadSportsData(forceRefresh, allowParallel) {
      if (state.loading && !allowParallel) return;
      var mySeq = ++state.reqSeq;
      state.loading = true;
      statusLineEl.textContent = forceRefresh ? "Actualizando marcadores ESPN y canales…" : "Sincronizando eventos deportivos en vivo…";
      renderEventsAndChannels();
      Promise.all([
        callService("sportsEvents", { sport: "all", date: state.dateKey || "", forceRefresh: !!forceRefresh }).catch(function () { return null; }),
        callService("sportsChannels", { limit: 180 }).catch(function () { return null; })
      ]).then(function (results) {
        if (mySeq !== state.reqSeq) return;
        var evRes = results[0];
        var chRes = results[1];
        if (evRes && evRes.returnValue && Array.isArray(evRes.events)) {
          state.events = evRes.events;
        }
        if (chRes && chRes.returnValue && Array.isArray(chRes.channels)) {
          state.channels = chRes.channels;
        }
        state.loading = false;
        state.loadedOnce = true;
        statusLineEl.textContent = "Datos en vivo de ESPN · Haz clic en un partido con señal, en ℹ Detalles o en cualquier canal deportivo.";
        renderEventsAndChannels();
      }).catch(function () {
        if (mySeq !== state.reqSeq) return;
        state.loading = false;
        state.loadedOnce = true;
        statusLineEl.textContent = "Sin conexión con ESPN por ahora. Puedes seguir reproduciendo los canales deportivos locales.";
        renderEventsAndChannels();
      });
    }

    if (datePillsEl) {
      datePillsEl.addEventListener("click", function (ev) {
        var btn = ev.target && ev.target.closest ? ev.target.closest("[data-date]") : null;
        if (!btn) return;
        var nextKey = btn.getAttribute("data-date") || "";
        if (nextKey === state.dateKey) return;
        state.dateKey = nextKey;
        renderPills();
        loadSportsData(false, true);
      });
    }
    if (detailCloseBtn) detailCloseBtn.addEventListener("click", closeDetailModal);
    if (detailModalEl) detailModalEl.addEventListener("click", function (ev) {
      if (ev.target === detailModalEl) closeDetailModal();
    });
    sportPillsEl.addEventListener("click", function (ev) {
      var btn = ev.target && ev.target.closest ? ev.target.closest("[data-sport]") : null;
      if (!btn) return;
      state.sport = btn.getAttribute("data-sport") || "all";
      renderPills();
      renderEventsAndChannels();
    });
    statusPillsEl.addEventListener("click", function (ev) {
      var btn = ev.target && ev.target.closest ? ev.target.closest("[data-status]") : null;
      if (!btn) return;
      state.status = btn.getAttribute("data-status") || "all";
      renderPills();
      renderEventsAndChannels();
    });
    viewPillsEl.addEventListener("click", function (ev) {
      var btn = ev.target && ev.target.closest ? ev.target.closest("[data-section]") : null;
      if (!btn) return;
      state.section = btn.getAttribute("data-section") || "all";
      renderPills();
      renderEventsAndChannels();
    });
    searchEl.addEventListener("input", function () {
      state.q = String(searchEl.value || "");
      renderEventsAndChannels();
    });
    refreshBtn.addEventListener("click", function () { loadSportsData(true); });
    closeBtn.addEventListener("click", closeSportsHub);
    overlay.addEventListener("click", function (ev) {
      if (ev.target === overlay) closeSportsHub();
    });
    document.addEventListener("keydown", function (ev) {
      if (!overlay.classList.contains("is-open")) return;
      if (ev.key === "Escape" || ev.keyCode === 27) {
        if (detailModalEl && detailModalEl.classList.contains("is-open")) {
          ev.preventDefault();
          ev.stopPropagation();
          closeDetailModal();
          return;
        }
        if (document.activeElement === searchEl && searchEl.value) {
          ev.preventDefault();
          ev.stopPropagation();
          searchEl.value = "";
          state.q = "";
          renderEventsAndChannels();
          return;
        }
        ev.preventDefault();
        ev.stopPropagation();
        closeSportsHub();
      }
    }, true);

    renderPills();
    overlay._loadSportsData = loadSportsData;
    overlay._hasData = function () { return state.loadedOnce && (state.events.length > 0 || state.channels.length > 0); };
    return overlay;
  }
  function stopBackgroundPreviewAudio() {
    try {
      if (window.__xuper && typeof window.__xuper.stopLivePreview === "function") {
        window.__xuper.stopLivePreview();
      }
    } catch (_) {}
    try {
      var previewVids = document.querySelectorAll ? document.querySelectorAll(".live-preview-video") : [];
      for (var i = 0; i < previewVids.length; i++) {
        var pv = previewVids[i];
        try { if (window.XuperDesktopMedia && window.XuperDesktopMedia.stop) window.XuperDesktopMedia.stop(pv); } catch (_) {}
        try { pv.pause(); pv.muted = true; } catch (_) {}
        try { pv.removeAttribute("src"); pv.src = ""; pv.load(); } catch (_) {}
      }
    } catch (_) {}
  }
  function openSportsHub(skipReload) {
    stopBackgroundPreviewAudio();
    var overlay = mountSportsHub();
    if (!overlay) return;
    overlay.classList.add("is-open");
    overlay.setAttribute("aria-hidden", "false");
    syncGlobalQuitButton();
    var hasCached = typeof overlay._hasData === "function" && overlay._hasData();
    if (!(skipReload && hasCached) && typeof overlay._loadSportsData === "function") {
      overlay._loadSportsData(false);
    }
  }
  function closeSportsHub() {
    var overlay = document.getElementById("desktop-sports-overlay");
    if (!overlay) return;
    overlay.classList.remove("is-open");
    overlay.setAttribute("aria-hidden", "true");
    syncGlobalQuitButton();
  }
  window.__xuperOpenSports = openSportsHub;
  window.__xuperCloseSports = closeSportsHub;

  var quitFsPollBusy = false;
  async function pollElectronFullscreen() {
    if (quitFsPollBusy) return;
    quitFsPollBusy = true;
    try {
      var q = api || window.xuperDesktopInfo || null;
      if (q && typeof q.getFullscreenState === "function" && document.body) {
        var on = !!(await q.getFullscreenState());
        applyFullscreenUi(on);
      } else {
        syncGlobalQuitButton();
      }
    } catch (_) {
      syncGlobalQuitButton();
    }
    quitFsPollBusy = false;
  }
  function mountGlobalQuitButton() {
    /* Sin botón Salir flotante en Inicio; ahora vive dentro de Ajustes y en el cierre nativo (modal Obsidian Blue). */
    mountQuitModal();
    ensureSettingsQuitButton();
    syncGlobalQuitButton();
    if (typeof MutationObserver !== "undefined") {
      var quitObserver = new MutationObserver(function () { syncGlobalQuitButton(); });
      var playerEl = document.getElementById("screen-player");
      if (playerEl) quitObserver.observe(playerEl, { attributes: true, attributeFilter: ["class"] });
    }
    document.addEventListener("fullscreenchange", function () {
      applyFullscreenUi(!!document.fullscreenElement);
    });
    var qApi = api || window.xuperDesktopInfo || null;
    if (qApi && typeof qApi.onFullscreenChange === "function") {
      qApi.onFullscreenChange(function (on) {
        applyFullscreenUi(!!on);
      });
    }
    if (qApi && typeof qApi.onConfirmQuit === "function") {
      qApi.onConfirmQuit(function () {
        openQuitModal();
      });
    }
    pollElectronFullscreen();
    setInterval(pollElectronFullscreen, 1000);
  }

  function initDesktopEnhancements() {
    mountDesktopPlayerBar();
    mountFullCatalogBrowser();
    mountCustomSourcesManager();
    mountVideoProfileManager();
    mountGlobalQuitButton();
    mountSubscreenBackButton();
    fixChannelLogos();
    if (typeof MutationObserver !== "undefined") {
      var logoTimer = null;
      var obs = new MutationObserver(function () {
        var ch = document.getElementById("player-channels");
        if (playerIsActive() && !(ch && ch.classList.contains("is-open"))) return;
        if (logoTimer) return;
        logoTimer = setTimeout(function () { logoTimer = null; fixChannelLogos(); }, 300);
      });
      var chDrawerEl = document.getElementById("player-channels");
      var homeEl = document.getElementById("screen-home");
      if (chDrawerEl) obs.observe(chDrawerEl, { childList: true, subtree: true });
      if (homeEl) obs.observe(homeEl, { childList: true, subtree: true });
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", initDesktopEnhancements, { once: true });
  else initDesktopEnhancements();
})();
