(function () {
  "use strict";
  var engines = typeof WeakMap === "function" ? new WeakMap() : null;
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
  function pickHighestVideoLevel(hls) {
    if (!hls || !Array.isArray(hls.levels) || !hls.levels.length) return -1;
    var bestIdx1080 = -1, bestScore1080 = -1;
    var bestIdxAny = -1, bestScoreAny = -1;
    for (var i = 0; i < hls.levels.length; i++) {
      var lv = hls.levels[i];
      var h = Number(lv && lv.height || 0);
      var w = Number(lv && lv.width || 0);
      var br = Number(lv && lv.bitrate || 0);
      if (h === 0 && w === 0) continue;
      var score = (h * 1000000) + (w * 1000) + Math.round(br / 1000);
      if (h <= 1088 && score > bestScore1080) {
        bestScore1080 = score;
        bestIdx1080 = i;
      }
      if (score > bestScoreAny) {
        bestScoreAny = score;
        bestIdxAny = i;
      }
    }
    return bestIdx1080 >= 0 ? bestIdx1080 : bestIdxAny;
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
        abrEwmaDefaultEstimate: 12000000,
        startFragPrefetch: true,
        startLevel: -1,
        liveSyncDurationCount: 3,
        liveMaxLatencyDurationCount: 10,
        maxLiveSyncPlaybackRate: 1.08,
        maxBufferLength: 45,
        maxMaxBufferLength: 90,
        backBufferLength: 20,
        frontBufferFlushThreshold: 90,
        maxBufferHole: 2.5,
        nudgeOffset: 0.2,
        nudgeMaxRetry: 16,
        highBufferWatchdogPeriod: 1.5,
        maxStarvationDelay: 3,
        maxFragLookUpTolerance: 0.25,
        manifestLoadingTimeOut: 10000,
        manifestLoadingMaxRetry: 6,
        manifestLoadingRetryDelay: 350,
        levelLoadingTimeOut: 9000,
        levelLoadingMaxRetry: 6,
        levelLoadingRetryDelay: 350,
        fragLoadingTimeOut: 9000,
        fragLoadingMaxRetry: 8,
        fragLoadingRetryDelay: 350
      });
      var netRetries = 0;
      var mediaRetries = 0;
      var lastLiveKickAt = 0;
      var failedLevels = {};
      function pickHealthyLevel(excludeIdx) {
        var bestIdx = -1, bestScore = -1;
        var levels = hls.levels || [];
        for (var i = 0; i < levels.length; i++) {
          if (i === excludeIdx || failedLevels[i]) continue;
          var lv = levels[i] || {};
          var h = Number(lv.height || 0), w = Number(lv.width || 0), br = Number(lv.bitrate || 0);
          if (h === 0 && w === 0) continue;
          var score = (h <= 1088 ? 10000000000 : 0) + (h * 1000000) + (w * 1000) + Math.round(br / 1000);
          if (score > bestScore) { bestScore = score; bestIdx = i; }
        }
        return bestIdx;
      }
      remember(video, { kind: "hls", instance: hls });
      hls.on(window.Hls.Events.ERROR, function (event, data) {
        if (!data) return;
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
        // Auto-unstuck non-fatal bufferStalledError: jump small gaps or gently kick live loader
        if (!data.fatal && data.details === "bufferStalledError" && !video.paused) {
          try {
            var cur = video.currentTime || 0;
            if (video.buffered && video.buffered.length) {
              for (var bi = 0; bi < video.buffered.length; bi++) {
                var bs = video.buffered.start(bi);
                if (bs > cur + 0.05 && bs - cur < 12.0) {
                  video.currentTime = bs + 0.05;
                  play(video);
                  return;
                }
              }
            }
            if (options.isLive && Date.now() - lastLiveKickAt > 3000) {
              lastLiveKickAt = Date.now();
              hls.startLoad();
            }
          } catch (_) {}
          return;
        }
        if (!data.fatal) return;
        if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR && netRetries < 8) {
          netRetries++;
          try { hls.startLoad(); return; } catch (e) {}
        }
        if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR && mediaRetries < 5) {
          mediaRetries++;
          try { hls.recoverMediaError(); return; } catch (e) {}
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
          if (onDecodeErr) video.removeEventListener("error", onDecodeErr);
        }
      });
      tsPlayer.on(window.mpegts.Events.ERROR, function (type, detail, info) {
        if (!alreadyTranscoded && /MediaError|Decode|Codec|Format/i.test(String(type) + " " + String(detail))) {
          if (fallbackToLiveTranscode()) return;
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
  window.XuperDesktopMedia = { load: load, stop: stop, current: current, pickHighestVideoLevel: pickHighestVideoLevel };
})();
