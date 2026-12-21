(function () {
  "use strict";
  var engines = typeof WeakMap === "function" ? new WeakMap() : null;
  function emitTrace(kind, extra) {
    try {
      if (typeof fetch !== "function") return;
      var svcBase = (window.XUPERTV_API && window.XUPERTV_API.devServiceUrl) || "http://127.0.0.1:8915";
      var payload = Object.assign({ kind: kind }, extra || {});
      var p = fetch(svcBase + "/trace?q=" + encodeURIComponent(JSON.stringify(payload)), { method: "GET" });
      if (p && p.catch) p.catch(function () {});
    } catch (_) {}
  }
  function remember(video, engine) {
    if (engines) engines.set(video, engine);
    video.__xuperMediaEngine = engine;
    if (engine && engine.kind === "hls") {
      window.__xuperHls = engine.instance;
      window.__xuperMediaActiveVideo = video;
    } else if (window.__xuperMediaActiveVideo === video) {
      window.__xuperHls = null;
      window.__xuperMediaActiveVideo = null;
    }
  }
  function current(video) {
    return (engines && engines.get(video)) || video.__xuperMediaEngine || null;
  }
  function emitLevels(hls) {
    try {
      var levels = (hls && Array.isArray(hls.levels) ? hls.levels : []).map(function (lv, idx) {
        return {
          index: idx,
          width: Number(lv.width || 0),
          height: Number(lv.height || 0),
          bitrate: Number(lv.bitrate || 0),
          isVideo: Number(lv.height || 0) > 0 || Number(lv.width || 0) > 0
        };
      });
      window.dispatchEvent(new CustomEvent("xuper-hls-levels", {
        detail: { levels: levels, current: hls ? hls.currentLevel : -1 }
      }));
    } catch (_) {}
  }
  function isHevcLevel(lv) {
    if (!lv) return false;
    var c = String(lv.videoCodec || lv.codecs || (lv.attrs && lv.attrs.CODECS) || "").toLowerCase();
    return /hvc1|hev1|hevc|h\.?265|dvh1|dvhe/.test(c);
  }
  function classifyPlaybackError(data) {
    var d = data || {};
    var details = String(d.details || "");
    var type = String(d.type || "");
    var code = Number(d.response && d.response.code || 0);
    var reason = String((d.err && d.err.message) || d.reason || "");
    if (details === "bufferAddCodecError" || /codec|hevc|hvc1|hev1|mp2|ac-3|ec-3/i.test(reason)) {
      return { category: "codec", fatal: !!d.fatal, code: code, details: details };
    }
    if (code === 401 || code === 403 || code === 410 || code === 451) {
      return { category: "auth", fatal: !!d.fatal, code: code, details: details };
    }
    if (code === 404 || code >= 500 || type === "networkError" || /LoadError|TimeOut/i.test(details)) {
      return { category: "network", fatal: !!d.fatal, code: code, details: details };
    }
    if (details === "bufferStalledError" || type === "mediaError" || /buffer|fragParsing/i.test(details)) {
      return { category: "media", fatal: !!d.fatal, code: code, details: details };
    }
    return { category: "unknown", fatal: !!d.fatal, code: code, details: details };
  }
  function pickHighestVideoLevel(hls) {
    if (!hls || !Array.isArray(hls.levels) || !hls.levels.length) return -1;
    var bestAvc1080 = -1, bestAvc1080Score = -1;
    var bestIdx1080 = -1, bestScore1080 = -1;
    var bestIdxAny = -1, bestScoreAny = -1;
    for (var i = 0; i < hls.levels.length; i++) {
      var lv = hls.levels[i];
      var h = Number(lv && lv.height || 0);
      var w = Number(lv && lv.width || 0);
      var br = Number(lv && lv.bitrate || 0);
      if (h === 0 && w === 0) continue;
      var hevc = isHevcLevel(lv);
      var score = (h * 1000000) + (w * 1000) + Math.round(br / 1000);
      if (h <= 1088 && !hevc && score > bestAvc1080Score) {
        bestAvc1080Score = score;
        bestAvc1080 = i;
      }
      if (h <= 1088 && score > bestScore1080) {
        bestScore1080 = score;
        bestIdx1080 = i;
      }
      if (score > bestScoreAny) {
        bestScoreAny = score;
        bestIdxAny = i;
      }
    }
    return bestAvc1080 >= 0 ? bestAvc1080 : (bestIdx1080 >= 0 ? bestIdx1080 : bestIdxAny);
  }
  function stop(video) {
    if (!video) return;
    var engine = current(video);
    if (engine) {
      try { if (typeof engine.cleanup === "function") engine.cleanup(); } catch (e) {}
      try { if (engine.kind === "hls") engine.instance.destroy(); } catch (e) {}
      try { if (engine.kind === "mpegts") { engine.instance.pause(); engine.instance.unload(); engine.instance.detachMediaElement(); engine.instance.destroy(); } } catch (e) {}
    }
    remember(video, null);
    emitLevels(null);
  }
  function play(video) {
    try {
      var p = video.play();
      if (p && p.catch) p.catch(function () {});
    } catch (e) {}
  }
  function load(video, url, options) {
    options = options || {};
    if (!video || !url) return;
    stop(video);
    video.preload = "auto";
    video.__xtInternalReset = true;
    try {
      video.removeAttribute("src");
      while (video.firstChild) video.removeChild(video.firstChild);
    } finally {
      video.__xtInternalReset = false;
    }
    var isHls = !!options.isHls || /\.m3u8(?:$|[?#])/i.test(url) || /mpegurl/i.test(options.mime || "");
    if (isHls && (!window.Hls || !window.Hls.isSupported())) {
      if (typeof options.onError === "function") {
        options.onError("No se pudo iniciar HLS.js en este equipo.");
      }
      return;
    }
    if (isHls && window.Hls && window.Hls.isSupported()) {
      var hls = new window.Hls({
        enableWorker: true,
        progressive: true,
        lowLatencyMode: false,
        capLevelToPlayerSize: false,
        abrEwmaDefaultEstimate: 25000000,
        startFragPrefetch: true,
        startLevel: -1,
        liveSyncDurationCount: 4,
        liveMaxLatencyDurationCount: 10,
        maxLiveSyncPlaybackRate: 1.05,
        maxBufferLength: 60,
        maxMaxBufferLength: 120,
        backBufferLength: 20,
        frontBufferFlushThreshold: 120,
        maxBufferHole: 2.5,
        nudgeOffset: 0.2,
        nudgeMaxRetry: 16,
        highBufferWatchdogPeriod: 1.5,
        maxStarvationDelay: 3,
        maxFragLookUpTolerance: 0.25,
        manifestLoadingTimeOut: 9000,
        manifestLoadingMaxRetry: 6,
        manifestLoadingRetryDelay: 350,
        levelLoadingTimeOut: 8000,
        levelLoadingMaxRetry: 8,
        levelLoadingRetryDelay: 400,
        fragLoadingTimeOut: 8000,
        fragLoadingMaxRetry: 10,
        fragLoadingRetryDelay: 300,
        fragLoadingMaxRetryTimeout: 2000
      });
      var netRetries = 0;
      var mediaRetries = 0;
      var codecErrors = 0;
      var lastLiveKickAt = 0;
      var lastMediaRecoverAt = 0;
      var lastHardKickAt = 0;
      var blackAudioTicks = 0;
      var stuckTicks = 0;
      var lastTime = -1;
      var isLiveStream = !!options.isLive;
      var liveTsFallbackDone = false;
      var failedLevels = {};
      function autoPlayIfAllowed() {
        if (!video.__xtUserPaused && video.paused) play(video);
      }
      function fallbackHlsToLiveTs(copyVideo) {
        if (liveTsFallbackDone || !isLiveStream) return false;
        liveTsFallbackDone = true;
        emitTrace("live_ts_fallback", { mode: "live", copyVideo: !!copyVideo });
        var svcBase = (window.XUPERTV_API && window.XUPERTV_API.devServiceUrl) || "http://127.0.0.1:8915";
        var tcUrl = svcBase + "/liveTs?src=" + encodeURIComponent(url) + (copyVideo ? "&copyVideo=1" : "");
        load(video, tcUrl, { isHls: false, isLive: true, mime: "video/mp2t", onError: options.onError });
        return true;
      }
      function jumpBufferedGap() {
        var cur = Number(video.currentTime || 0);
        if (video.buffered && video.buffered.length) {
          for (var bi = 0; bi < video.buffered.length; bi++) {
            var bs = video.buffered.start(bi);
            if (bs > cur + 0.05 && bs - cur < 15.0) {
              video.currentTime = bs + 0.05;
              autoPlayIfAllowed();
              return true;
            }
          }
        }
        return false;
      }
      function resumeLiveInternal() {
        try {
          var cur = Number(video.currentTime || 0);
          var syncPos = Number(hls.liveSyncPosition);
          if (Number.isFinite(syncPos) && syncPos > cur + 2.5) {
            video.currentTime = syncPos;
          } else if (video.buffered && video.buffered.length) {
            var bufEnd = video.buffered.end(video.buffered.length - 1);
            if (bufEnd > cur + 2.5) {
              video.currentTime = Math.max(0, bufEnd - 1.2);
            }
          }
          try { hls.startLoad(-1); } catch (_) { try { hls.startLoad(); } catch (__) {} }
          play(video);
          return true;
        } catch (_) {
          return false;
        }
      }
      function softRecoverHls(force) {
        try {
          var now = Date.now();
          emitTrace("live_soft_recover", { mode: "live", force: !!force, stuckTicks: stuckTicks });
          if (jumpBufferedGap()) return true;
          var cur = Number(video.currentTime || 0);
          var syncPos = Number(hls.liveSyncPosition);
          if (Number.isFinite(syncPos) && syncPos > cur + 1.8) {
            video.currentTime = syncPos;
            try { hls.startLoad(-1); } catch (_) {}
            autoPlayIfAllowed();
            return true;
          }
          if (video.buffered && video.buffered.length) {
            var bufEnd = video.buffered.end(video.buffered.length - 1);
            if (bufEnd > cur + 2.0) {
              video.currentTime = Math.max(0, bufEnd - 1.5);
              autoPlayIfAllowed();
              return true;
            }
          }
          if ((force || stuckTicks >= 3) && now - lastMediaRecoverAt > 10000) {
            lastMediaRecoverAt = now;
            try { hls.recoverMediaError(); } catch (_) {}
            autoPlayIfAllowed();
            return true;
          }
          if ((force || stuckTicks >= 5) && now - lastHardKickAt > 12000) {
            lastHardKickAt = now;
            try { hls.startLoad(-1); } catch (_) {}
            autoPlayIfAllowed();
            return true;
          }
          if (now - lastLiveKickAt > 2500) {
            lastLiveKickAt = now;
            try { hls.startLoad(); } catch (_) {}
            autoPlayIfAllowed();
            return true;
          }
        } catch (_) {}
        return false;
      }
      function pickHealthyLevel(excludeIdx) {
        var bestIdx = -1, bestScore = -1;
        var levels = hls.levels || [];
        for (var i = 0; i < levels.length; i++) {
          if (i === excludeIdx || failedLevels[i]) continue;
          var lv = levels[i] || {};
          var h = Number(lv.height || 0), w = Number(lv.width || 0), br = Number(lv.bitrate || 0);
          if (h === 0 && w === 0) continue;
          var hevc = isHevcLevel(lv);
          var score = ((h <= 1088 && !hevc) ? 20000000000 : (h <= 1088 ? 10000000000 : 0)) + (h * 1000000) + (w * 1000) + Math.round(br / 1000);
          if (score > bestScore) { bestScore = score; bestIdx = i; }
        }
        return bestIdx;
      }
      var liveHeartbeat = setInterval(function () {
        var curEng = current(video);
        if (!curEng || curEng.instance !== hls) {
          clearInterval(liveHeartbeat);
          return;
        }
        if (!isLiveStream) return;
        if (video.paused) {
          if (!video.__xtUserPaused && video.readyState >= 2) {
            play(video);
          } else {
            stuckTicks = 0;
          }
          return;
        }
        var cur = Number(video.currentTime || 0);
        if (lastTime >= 0 && cur > lastTime + 0.15) {
          lastTime = cur;
          stuckTicks = 0;
          if (cur >= 2.5 && Number(video.videoWidth || 0) === 0) {
            blackAudioTicks++;
            if (blackAudioTicks >= 2) fallbackHlsToLiveTs(false);
          } else {
            blackAudioTicks = 0;
          }
          return;
        }
        lastTime = cur;
        stuckTicks++;
        if (stuckTicks >= 2) {
          softRecoverHls(false);
        }
      }, 2500);
      if (liveHeartbeat && liveHeartbeat.unref) liveHeartbeat.unref();
      video.addEventListener("canplay", autoPlayIfAllowed);
      video.addEventListener("loadeddata", autoPlayIfAllowed);
      remember(video, {
        kind: "hls",
        instance: hls,
        recoverLive: function () { return softRecoverHls(true); },
        resumeLive: resumeLiveInternal,
        cleanup: function () {
          clearInterval(liveHeartbeat);
          video.removeEventListener("canplay", autoPlayIfAllowed);
          video.removeEventListener("loadeddata", autoPlayIfAllowed);
        }
      });
      if (window.Hls.Events.LEVEL_LOADED) {
        hls.on(window.Hls.Events.LEVEL_LOADED, function (_ev, data) {
          if (data && data.details && data.details.live) isLiveStream = true;
        });
      }
      if (window.Hls.Events.FRAG_BUFFERED) {
        hls.on(window.Hls.Events.FRAG_BUFFERED, autoPlayIfAllowed);
      }
      hls.on(window.Hls.Events.ERROR, function (event, data) {
        if (!data) return;
        var errInfo = classifyPlaybackError(data);
        if (data.fatal || data.details === "bufferStalledError" || data.details === "bufferAddCodecError") {
          emitTrace("hls_error", {
            mode: isLiveStream ? "live" : "vod",
            category: errInfo.category,
            fatal: !!data.fatal,
            type: data.type || "",
            details: data.details || "",
            code: data.response && data.response.code || 0
          });
        }
        // Auto-cap and skip broken HLS renditions returning HTTP 4xx/5xx (e.g. HTTP 500)
        if (
          data.type === window.Hls.ErrorTypes.NETWORK_ERROR &&
          (data.details === "levelLoadError" || data.details === "fragLoadError") &&
          data.response && Number(data.response.code) >= 400 &&
          hls.levels && hls.levels.length > 1
        ) {
          var badLvl = typeof data.level === "number"
            ? data.level
            : (data.frag && typeof data.frag.level === "number" ? data.frag.level : hls.currentLevel);
          if (badLvl >= 0 && badLvl < hls.levels.length) {
            failedLevels[badLvl] = true;
            var healthyIdx = pickHealthyLevel(badLvl);
            if (healthyIdx >= 0) {
              if (healthyIdx < badLvl) {
                try { hls.autoLevelCapping = healthyIdx; } catch (_) {}
              }
              try { hls.nextLevel = healthyIdx; hls.loadLevel = healthyIdx; } catch (_) {}
              try { hls.startLoad(); return; } catch (_) {}
            }
          }
        }
        // Codec incompatible (e.g. MP2/AC-3/HEVC en vivo) -> transcodificar vía /liveTs automáticamente
        if (data.details === "bufferAddCodecError" && isLiveStream) {
          var errMsg = String((data.err && data.err.message) || data.reason || "");
          var audioOnlyIssue = /audio|mp2|ac-3|ec-3|mp4a/i.test(errMsg) && !/video|avc|hvc|hev/i.test(errMsg);
          if (fallbackHlsToLiveTs(audioOnlyIssue)) return;
        }
        // Errores repetidos de parseo/append en vivo
        if (!data.fatal && isLiveStream && (data.details === "bufferAppendError" || data.details === "fragParsingError")) {
          codecErrors++;
          if (codecErrors === 3) {
            try { hls.recoverMediaError(); } catch (_) {}
            return;
          }
          if (codecErrors >= 5) {
            if (fallbackHlsToLiveTs(false)) return;
          }
        }
        // Auto-unstuck non-fatal bufferStalledError: jump small gaps or gently kick live loader
        if (!data.fatal && data.details === "bufferStalledError" && !video.paused && !video.__xtUserPaused) {
          try {
            if (jumpBufferedGap()) return;
            if (isLiveStream && Date.now() - lastLiveKickAt > 2500) {
              lastLiveKickAt = Date.now();
              var curStall = Number(video.currentTime || 0);
              if (Number.isFinite(hls.liveSyncPosition) && hls.liveSyncPosition > curStall + 1.8) {
                video.currentTime = hls.liveSyncPosition;
              }
              hls.startLoad();
              play(video);
            }
          } catch (_) {}
          return;
        }
        if (!data.fatal) return;
        if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR && netRetries < 8) {
          netRetries++;
          try { hls.startLoad(isLiveStream ? -1 : undefined); return; } catch (e) {}
        }
        if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR && mediaRetries < 5) {
          mediaRetries++;
          try {
            if (mediaRetries === 2 && typeof hls.swapAudioCodec === "function") hls.swapAudioCodec();
            hls.recoverMediaError();
            return;
          } catch (e) {}
        }
        if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR && mediaRetries >= 5 && isLiveStream) {
          if (fallbackHlsToLiveTs(false)) return;
        }
        if (typeof options.onError === "function") {
          options.onError("Error HLS: " + (data.details || data.type || "fatal"));
        }
      });
      hls.on(window.Hls.Events.MANIFEST_PARSED, function () {
        /* Never force hls.currentLevel during MANIFEST_PARSED (it flushes live buffers
           and can wedge single-track channels like ESPN Premium on "Cargando vídeo...").
           Instead, gently prefer the highest video level via nextLevel only when multiple
           video renditions exist, or avoid selecting an audio-only variant. */
        var videoLevels = (hls.levels || []).filter(function (lv) {
          return Number(lv && lv.height || 0) > 0 || Number(lv && lv.width || 0) > 0;
        });
        var best = pickHighestVideoLevel(hls);
        if (best >= 0 && videoLevels.length > 1) {
          var hasHigherOrHevc = videoLevels.some(function (lv) {
            return Number(lv && lv.height || 0) > 1088 || isHevcLevel(lv);
          });
          if (hasHigherOrHevc && !isHevcLevel(hls.levels[best])) {
            try { hls.autoLevelCapping = best; } catch (_) {}
          }
        }
        if (best >= 0 && videoLevels.length <= 1 && hls.levels && hls.levels.length > 1) {
          // Single video level + audio-only track: avoid starting on audio-only variant
          try { hls.loadLevel = best; } catch (_) {}
        }
        emitLevels(hls);
        play(video);
      });
      hls.on(window.Hls.Events.LEVEL_SWITCHED, function () {
        emitLevels(hls);
      });
      hls.attachMedia(video);
      hls.loadSource(url);
      emitTrace("hls_load", { mode: isLiveStream ? "live" : "vod" });
      video.classList.add("is-active");
      return;
    }
    var isTransportStream = /\.(?:ts|m2ts)(?:$|[?#])/i.test(url) || /\/liveTs\?/i.test(url) || /video\/mp2t/i.test(options.mime || "");
    if (isTransportStream && window.mpegts && window.mpegts.isSupported()) {
      var alreadyTranscoded = /\/liveTs\?/i.test(url);
      var fallbackToLiveTranscode = function () {
        if (alreadyTranscoded) return false;
        var svcBase = (window.XUPERTV_API && window.XUPERTV_API.devServiceUrl) || "http://127.0.0.1:8915";
        var tcUrl = svcBase + "/liveTs?src=" + encodeURIComponent(url);
        load(video, tcUrl, { isHls: false, isLive: true, mime: "video/mp2t", onError: options.onError });
        return true;
      };
      var tsIsLive = !!options.isLive || /\/liveTs\?/i.test(url);
      var tsPlayer = window.mpegts.createPlayer({
        type: "mpegts",
        isLive: tsIsLive,
        url: url
      }, {
        enableWorker: true,
        enableStashBuffer: true,
        stashInitialSize: tsIsLive ? 768 : 1024,
        lazyLoad: !tsIsLive,
        liveBufferLatencyChasing: false,
        liveBufferLatencyMaxLatency: 14,
        liveBufferLatencyMinRemain: 4.0
      });
      var tsNetRetries = Number(options._tsNetRetries || 0);
      var tsRetryTimer = null;
      var onTsCanPlay = function () {
        if (!video.__xtUserPaused && video.paused) play(video);
      };
      video.addEventListener("canplay", onTsCanPlay);
      var onDecodeErr = null;
      if (!alreadyTranscoded) {
        onDecodeErr = function () {
          if (video.error && video.error.code === 3 && current(video) && current(video).instance === tsPlayer) {
            video.removeEventListener("error", onDecodeErr);
            fallbackToLiveTranscode();
          }
        };
        video.addEventListener("error", onDecodeErr);
      }
      remember(video, {
        kind: "mpegts",
        instance: tsPlayer,
        cleanup: function () {
          if (tsRetryTimer) { clearTimeout(tsRetryTimer); tsRetryTimer = null; }
          video.removeEventListener("canplay", onTsCanPlay);
          if (onDecodeErr) video.removeEventListener("error", onDecodeErr);
        }
      });
      tsPlayer.on(window.mpegts.Events.ERROR, function (type, detail, info) {
        var errStr = String(type) + " " + String(detail);
        if (!alreadyTranscoded && /MediaError|Decode|Codec|Format/i.test(errStr)) {
          if (fallbackToLiveTranscode()) return;
        }
        if (tsIsLive && tsNetRetries < 3 && /NetworkError|HttpStatus|Exception|Timeout/i.test(errStr)) {
          emitTrace("mpegts_reconnect", { mode: "live", retry: tsNetRetries + 1, detail: String(detail || type || "") });
          if (tsRetryTimer) clearTimeout(tsRetryTimer);
          tsRetryTimer = setTimeout(function () {
            tsRetryTimer = null;
            if (current(video) && current(video).instance === tsPlayer && !video.__xtUserPaused) {
              load(video, url, Object.assign({}, options, { isHls: false, isLive: true, _tsNetRetries: tsNetRetries + 1 }));
            }
          }, 800);
          return;
        }
        if (typeof options.onError === "function") {
          options.onError("Error MPEG-TS: " + String(detail || type || "reproducción"));
        }
      });
      tsPlayer.attachMediaElement(video);
      tsPlayer.load();
      video.classList.add("is-active");
      var p = tsPlayer.play();
      if (p && p.catch) p.catch(function () {});
      return;
    }
    video.src = url;
    video.classList.add("is-active");
    play(video);
  }
  function recoverLive(video) {
    var eng = video && current(video);
    if (eng && typeof eng.recoverLive === "function") return !!eng.recoverLive();
    return false;
  }
  function resumeLive(video) {
    var eng = video && current(video);
    if (eng && typeof eng.resumeLive === "function") return !!eng.resumeLive();
    if (video) { play(video); return true; }
    return false;
  }
  window.XuperDesktopMedia = {
    load: load,
    stop: stop,
    current: current,
    pickHighestVideoLevel: pickHighestVideoLevel,
    classifyPlaybackError: classifyPlaybackError,
    isHevcLevel: isHevcLevel,
    recoverLive: recoverLive,
    resumeLive: resumeLive
  };
})();
