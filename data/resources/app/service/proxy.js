"use strict";
var http = require("http"),
  https = require("https"),
  crypto = require("crypto"),
  urlmod = require("url"),
  tsIndexer = require("./ts-indexer"),
  dnsx = require("./dnsx"),
  upstream = require("./upstream"),
  trace = null;
try { trace = require("./trace"); } catch (_) {}
var MAX_TOKENS = 6,
  tokens = {},
  order = [],
  subtitleTokens = {},
  subtitleOrder = [],
  MAX_SUBTITLES = 12,
  server = null,
  port = 0,
  httpAgent = new http.Agent({
    keepAlive: !0,
    maxSockets: 96,
    maxFreeSockets: 32,
    keepAliveMsecs: 45e3,
    scheduling: "fifo",
  }),
  httpsAgent = new https.Agent({
    keepAlive: !0,
    maxSockets: 96,
    maxFreeSockets: 32,
    keepAliveMsecs: 45e3,
    scheduling: "fifo",
    rejectUnauthorized: !1,
  }),
  activeToken = null,
  activeUpstreams = [],
  /* Caché turbo en RAM (64 MB) + prefetch continuo (3 workers, ventana 6 segmentos)
     + poller proactivo + hedged requests (1.6 s) para absorber picos TTFB y HTTP 503. */
  LIVE_CACHE_MAX_ITEMS = 24,
  LIVE_CACHE_MAX_BYTES = 64 * 1024 * 1024,
  LIVE_CACHE_TTL_MS = 90000,
  LIVE_PREFETCH_CONCURRENCY = 3,
  LIVE_HEDGE_DELAY_MS = 1600,
  LIVE_POLL_INTERVAL_MS = 3500,
  liveSegCache = new Map(),
  liveSegBytes = 0,
  liveSegInflight = new Map(),
  livePrefetchActive = 0,
  livePrefetchQueue = [],
  livePollTimer = null,
  livePollToken = null,
  livePollInflight = false,
  TS_PACKET_BYTES = 188,
  HLS_SEGMENT_SECONDS = 10,
  /* Contadores de diagnóstico: permiten saber desde la app si los cortes son
     de red (errores/timeouts del CDN) o del reproductor (sin errores aquí). */
  stats = {
    reqs: 0,
    errors: 0,
    timeouts: 0,
    badStatus: 0,
    cacheHits: 0,
    cacheCoalesce: 0,
    cacheMisses: 0,
    vodTailHits: 0,
    hedgeWins: 0,
    seg503Retries: 0,
    lastError: "",
    lastStatus: 0,
    lastAt: 0,
  };

function destroyConnection(e) {
  if (e) {
    if (e.up) {
      try {
        e.up.unpipe();
      } catch (e) {}
      try {
        "function" == typeof e.up.destroy && e.up.destroy();
      } catch (e) {}
      e.up = null;
    }
    try {
      e.upstream && (e.upstream.destroy ? e.upstream.destroy() : e.upstream.abort());
    } catch (e) {}
    try {
      e.res && !e.res.finished && !e.res.writableEnded && e.res.destroy();
    } catch (e) {}
    ((e.upstream = null), (e.res = null), (e.req = null));
  }
}
function clearLiveCache(onlyToken) {
  for (var entry of liveSegCache.entries()) {
    if (!onlyToken || entry[1].token === onlyToken) {
      liveSegBytes -= entry[1].buf.length;
      liveSegCache.delete(entry[0]);
    }
  }
  if (liveSegBytes < 0) liveSegBytes = 0;
  for (var inf of liveSegInflight.entries()) {
    if (!onlyToken || inf[1].token === onlyToken) {
      var st = inf[1];
      liveSegInflight.delete(inf[0]);
      if (st.idleTimer) { clearTimeout(st.idleTimer); st.idleTimer = null; }
      try { st.req && (st.req.destroy ? st.req.destroy() : st.req.abort()); } catch (_) {}
      var ws = st.waiters || [];
      st.waiters = [];
      for (var i = 0; i < ws.length; i++) {
        try { ws[i](null); } catch (_) {}
      }
    }
  }
}
function storeLiveCache(key, tokenId, buf, contentType, statusCode) {
  if (!buf || !buf.length || buf.length > 8 * 1024 * 1024) return;
  if (liveSegCache.has(key)) {
    liveSegBytes -= liveSegCache.get(key).buf.length;
    liveSegCache.delete(key);
  }
  while (
    liveSegCache.size >= LIVE_CACHE_MAX_ITEMS ||
    (liveSegBytes + buf.length > LIVE_CACHE_MAX_BYTES && liveSegCache.size > 0)
  ) {
    var oldestKey = liveSegCache.keys().next().value;
    var oldest = liveSegCache.get(oldestKey);
    if (oldest) liveSegBytes -= oldest.buf.length;
    liveSegCache.delete(oldestKey);
  }
  liveSegCache.set(key, {
    token: tokenId,
    buf: buf,
    contentType: contentType || "video/mp2t",
    statusCode: statusCode || 200,
    at: Date.now()
  });
  liveSegBytes += buf.length;
}
function getFreshLiveCache(key) {
  var hit = liveSegCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > LIVE_CACHE_TTL_MS) {
    liveSegBytes -= hit.buf.length;
    if (liveSegBytes < 0) liveSegBytes = 0;
    liveSegCache.delete(key);
    return null;
  }
  return hit;
}
function isValidSegmentPayload(buf, contentType) {
  if (!buf || !buf.length) return false;
  var headLen = Math.min(buf.length, 64);
  var head = buf.slice(0, headLen).toString("utf8").replace(/^\uFEFF/, "").trimStart();
  if (/^(?:#EXTM3U|<!DOCTYPE|<html|\<\?xml)/i.test(head)) return false;
  if (contentType && /mpegurl|text\/html|application\/xml/i.test(String(contentType))) return false;
  return true;
}
function stopLiveManifestPoller() {
  if (livePollTimer) {
    clearInterval(livePollTimer);
    livePollTimer = null;
  }
  livePollToken = null;
  livePollInflight = false;
  livePrefetchQueue = [];
  livePrefetchActive = 0;
}
function fetchOnePrefetch(tokenId, targetUrl, tokenEntry, attempt, redirectDepth, overrideUrl, onSettled) {
  if (activeToken && activeToken !== tokenId) { if (onSettled) onSettled(); return; }
  if (getFreshLiveCache(targetUrl) || liveSegInflight.has(targetUrl)) { if (onSettled) onSettled(); return; }
  var curFetchUrl = overrideUrl || targetUrl;
  var state = { token: tokenId, req: null, waiters: [], idleTimer: null, retryTimer: null };
  liveSegInflight.set(targetUrl, state);

  var finished = false;
  var notifySettled = function () {
    if (onSettled) {
      var cb = onSettled;
      onSettled = null;
      try { cb(); } catch (_) {}
    }
  };
  var finalize = function (result, shouldRetry) {
    if (finished) return;
    finished = true;
    if (state.idleTimer) { clearTimeout(state.idleTimer); state.idleTimer = null; }
    if (state.retryTimer) { clearTimeout(state.retryTimer); state.retryTimer = null; }
    var waiters = state.waiters || [];
    state.waiters = [];
    if (liveSegInflight.get(targetUrl) === state) liveSegInflight.delete(targetUrl);
    if (!result && waiters.length > 0) {
      // No retener waiters durante un reintento en segundo plano: dejar que forward() los atienda con socket fresco
      for (var w = 0; w < waiters.length; w++) {
        try { waiters[w](null); } catch (_) {}
      }
      notifySettled();
      return;
    }
    if (!result && shouldRetry && (attempt || 0) < 4 && (!activeToken || activeToken === tokenId)) {
      var backoffs = [500, 900, 1400, 2000];
      var nextAttempt = (attempt || 0) + 1;
      var delayMs = backoffs[Math.min(backoffs.length - 1, attempt || 0)];
      var rt = setTimeout(function () {
        if (activeToken && activeToken !== tokenId) { notifySettled(); return; }
        if (getFreshLiveCache(targetUrl) || liveSegInflight.has(targetUrl)) { notifySettled(); return; }
        fetchOnePrefetch(tokenId, targetUrl, tokenEntry, nextAttempt, 0, targetUrl, onSettled);
      }, delayMs);
      if (rt.unref) rt.unref();
      return;
    }
    if (result) {
      storeLiveCache(targetUrl, tokenId, result.buf, result.contentType, result.statusCode);
    }
    for (var i = 0; i < waiters.length; i++) {
      try { waiters[i](result); } catch (_) {}
    }
    notifySettled();
  };
  var resetIdle = function () {
    if (state.idleTimer) clearTimeout(state.idleTimer);
    state.idleTimer = setTimeout(function () {
      try { state.req && (state.req.destroy ? state.req.destroy() : state.req.abort()); } catch (_) {}
      finalize(null, true);
    }, 4500);
    if (state.idleTimer.unref) state.idleTimer.unref();
  };

  function runRequest(reqUrl, hops) {
    if (finished || (activeToken && activeToken !== tokenId)) return finalize(null, false);
    var reqEntry = {
      url: reqUrl,
      headers: tokenEntry && (tokenEntry.primaryHeaders || tokenEntry.headers) || {},
      resolvedIp: ""
    };
    resolveHostIp(reqEntry, function (ip) {
      if (finished || (activeToken && activeToken !== tokenId)) return finalize(null, false);
      var built = mediaRequest(reqEntry, "GET", {}, ip);
      if ((attempt || 0) > 0) built.options.agent = !1;
      resetIdle();
      var req = (built.secure ? https : http).request(built.options, function (res) {
        if (res.socket) try { res.socket.setNoDelay(!0); res.socket.setKeepAlive(!0, 15000); } catch (_) {}
        var sc = res.statusCode || 0;
        if ((sc === 301 || sc === 302 || sc === 303 || sc === 307 || sc === 308) && res.headers.location && hops < 3) {
          var nextUrl = urlmod.resolve(reqUrl, String(res.headers.location));
          res.resume();
          runRequest(nextUrl, hops + 1);
          return;
        }
        if (sc < 200 || sc >= 300) {
          res.resume();
          return finalize(null, sc >= 500 || sc === 408 || sc === 530);
        }
        var chunks = [];
        var total = 0;
        res.on("data", function (c) {
          resetIdle();
          total += c.length;
          if (total > 8 * 1024 * 1024) {
            try { res.destroy(); } catch (_) {}
            return finalize(null, false);
          }
          chunks.push(c);
        });
        res.on("error", function () { finalize(null, true); });
        res.on("end", function () {
          if (!total) return finalize(null, true);
          var rawCt = String(res.headers["content-type"] || "video/mp2t").toLowerCase();
          var outCt = rawCt.indexOf("mp4") >= 0 ? "video/mp4" : "video/mp2t";
          var fullBuf = Buffer.concat(chunks);
          if (!isValidSegmentPayload(fullBuf, rawCt)) return finalize(null, false);
          finalize({ buf: fullBuf, contentType: outCt, statusCode: sc }, false);
        });
      });
      state.req = req;
      req.on("error", function () { finalize(null, true); });
      req.on("socket", function (sock) { try { sock.setNoDelay(!0); sock.setKeepAlive(!0, 15000); } catch (_) {} });
      req.end();
    });
  }
  runRequest(curFetchUrl, redirectDepth || 0);
  return state;
}
function drainLivePrefetchQueue() {
  while (livePrefetchActive < LIVE_PREFETCH_CONCURRENCY && livePrefetchQueue.length > 0) {
    var job = livePrefetchQueue.shift();
    if (!job || (activeToken && activeToken !== job.tokenId)) continue;
    if (getFreshLiveCache(job.url) || liveSegInflight.has(job.url)) continue;
    livePrefetchActive++;
    (function (j) {
      var decremented = false;
      var done = function () {
        if (decremented) return;
        decremented = true;
        if (livePrefetchActive > 0) livePrefetchActive--;
        drainLivePrefetchQueue();
      };
      var st = fetchOnePrefetch(j.tokenId, j.url, j.tokenEntry, 0, 0, j.url, done);
      if (!st) done();
    })(job);
  }
}
function prefetchLiveSegments(tokenId, segUrls, tokenEntry) {
  if (!Array.isArray(segUrls) || !segUrls.length) return;
  if (activeToken && activeToken !== tokenId) return;
  // Ventana completa de hasta 6 segmentos (30 s HD): prioriza el punto de arranque liveSync (-4),
  // luego -3, luego borde más nuevo (-1, -2) y por último los segmentos restantes.
  var win = segUrls.slice(-6);
  var wLen = win.length;
  var order = [];
  var prefIdxs = [wLen - 4, wLen - 3, wLen - 1, wLen - 2, wLen - 5, wLen - 6];
  for (var p = 0; p < prefIdxs.length; p++) {
    var idx = prefIdxs[p];
    if (idx >= 0 && idx < wLen && order.indexOf(win[idx]) < 0) order.push(win[idx]);
  }
  for (var i = 0; i < order.length; i++) {
    var u = order[i];
    if (!/^https?:\/\//i.test(u) || getFreshLiveCache(u) || liveSegInflight.has(u)) continue;
    var dup = false;
    for (var q = 0; q < livePrefetchQueue.length; q++) {
      if (livePrefetchQueue[q].url === u) { dup = true; break; }
    }
    if (!dup) livePrefetchQueue.push({ tokenId: tokenId, url: u, tokenEntry: tokenEntry });
  }
  drainLivePrefetchQueue();
}
function pollLiveManifestOnce(tokenId, tokenEntry) {
  if (livePollInflight) return;
  if (!tokenEntry || !tokenEntry._mediaManifestUrl) return;
  if (activeToken !== tokenId || !tokens[tokenId]) { stopLiveManifestPoller(); return; }
  if (Date.now() - (tokenEntry._lastClientHitAt || 0) > 20000) { stopLiveManifestPoller(); return; }
  livePollInflight = true;
  function doFetch(reqUrl, hops) {
    var reqEntry = {
      url: reqUrl,
      headers: tokenEntry.primaryHeaders || tokenEntry.headers || {},
      resolvedIp: ""
    };
    resolveHostIp(reqEntry, function (ip) {
      if (activeToken !== tokenId || !tokens[tokenId]) { livePollInflight = false; return; }
      var built = mediaRequest(reqEntry, "GET", {}, ip);
      var req = (built.secure ? https : http).request(built.options, function (res) {
        var sc = res.statusCode || 0;
        if ((sc === 301 || sc === 302 || sc === 303 || sc === 307 || sc === 308) && res.headers.location && hops < 3) {
          var nextUrl = urlmod.resolve(reqUrl, String(res.headers.location));
          res.resume();
          doFetch(nextUrl, hops + 1);
          return;
        }
        if (sc < 200 || sc >= 300) {
          res.resume();
          livePollInflight = false;
          return;
        }
        var chunks = [];
        res.on("data", function (c) { chunks.push(c); });
        res.on("error", function () { livePollInflight = false; });
        res.on("end", function () {
          livePollInflight = false;
          if (activeToken !== tokenId || !tokens[tokenId]) return;
          var rawManifest = Buffer.concat(chunks).toString("utf8");
          if (rawManifest.indexOf("#EXTINF") >= 0 && rawManifest.indexOf("#EXT-X-STREAM-INF") < 0) {
            var rawLines = rawManifest.replace(/^\uFEFF/, "").split(/\r?\n/);
            var segUrls = [];
            for (var si = 0; si < rawLines.length; si++) {
              var sl = rawLines[si].trim();
              if (sl && sl.charAt(0) !== "#") segUrls.push(urlmod.resolve(reqUrl, sl));
            }
            if (segUrls.length) prefetchLiveSegments(tokenId, segUrls, tokenEntry);
          }
        });
      });
      req.setTimeout(4000, function () { try { req.destroy(); } catch (_) {} livePollInflight = false; });
      req.on("error", function () { livePollInflight = false; });
      req.on("socket", function (sock) { try { sock.setNoDelay(!0); sock.setKeepAlive(!0, 15000); } catch (_) {} });
      req.end();
    });
  }
  doFetch(tokenEntry._mediaManifestUrl, 0);
}
function armLiveManifestPoller(tokenId, tokenEntry) {
  if (!tokenId || !tokenEntry || !tokenEntry._mediaManifestUrl) return;
  if (livePollToken === tokenId && livePollTimer) return;
  stopLiveManifestPoller();
  livePollToken = tokenId;
  livePollTimer = setInterval(function () {
    pollLiveManifestOnce(tokenId, tokenEntry);
  }, LIVE_POLL_INTERVAL_MS);
  if (livePollTimer.unref) livePollTimer.unref();
}
function killActiveStreams() {
  stopLiveManifestPoller();
  for (; activeUpstreams.length > 0;) {
    destroyConnection(activeUpstreams.shift());
  }
  clearLiveCache();
}
function remember(e, t) {
  for (tokens[e] = t, order.push(e); order.length > MAX_TOKENS;) {
    var r = order.shift();
    r && delete tokens[r];
  }
}
function isCacheFlyIp(e) {
  return (
    !!e &&
    (/^66\.225\./.test(e) || /^205\.234\./.test(e) || /^167\.99\./.test(e))
  );
}
function resolveHostIp(e, t) {
  if (!e) return t("");
  if (e.resolvedIp && dnsx.isIpv4(e.resolvedIp)) return t(e.resolvedIp);
  var r = urlmod.parse(e.url || "").hostname;
  if (!r || dnsx.isIpv4(r)) return ((e.resolvedIp = r || ""), t(e.resolvedIp));
  var n = dnsx.cached(r);
  if (n && n.ips && n.ips.length)
    return ((e.resolvedIp = dnsx.dial(r, n.ips)), t(e.resolvedIp));
  dnsx.resolve(r, function (n, o) {
    (!n && o && o.ips && o.ips.length
      ? (e.resolvedIp = dnsx.dial(r, o.ips))
      : (e.resolvedIp = r),
      t(e.resolvedIp));
  });
}
function normalizeBackups(e) {
  var t = [];
  if (!Array.isArray(e)) return t;
  for (var r = 0; r < e.length; r++) {
    var n = e[r];
    n &&
      ("string" == typeof n
        ? t.push({ url: n, headers: null })
        : n.url && t.push({ url: n.url, headers: n.headers || null }));
  }
  return t;
}
function rotateNextCdn(r, e) {
  if (!r || r.isHlsChild || !Array.isArray(r.cdnRing) || r.cdnRing.length <= 1) return false;
  var tries = Number(e._cdnTries || 0);
  if (tries >= r.cdnRing.length - 1) return false;
  e._cdnTries = tries + 1;
  r.cdnIndex = ((Number(r.cdnIndex) || 0) + 1) % r.cdnRing.length;
  var next = r.cdnRing[r.cdnIndex];
  if (!next || !next.url) return false;
  r.url = next.url;
  r.headers = next.headers || r.primaryHeaders || r.headers || {};
  r.resolvedIp = "";
  r._retriedProtocol = !1;
  r._maskSni = !1;
  r._dnsRetry = !1;
  return true;
}
function add(e, t, r, n, o, live, is247) {
  var s = crypto.randomBytes(12).toString("hex"),
    bk = normalizeBackups(o),
    a = {
      url: e,
      primaryUrl: e,
      primaryHeaders: t || {},
      backupUrls: bk,
      backupIndex: 0,
      cdnRing: [{ url: e, headers: t || {} }].concat(bk),
      cdnIndex: 0,
      headers: t || {},
      duration: Number(r) || 0,
      contentLength: 0,
      lengthWaiters: null,
      resolvedIp: n || "",
      /* TV en vivo: sus segmentos se piden de nuevo cada pocos segundos y el
         CDN a veces cierra el socket justo al reutilizarlo (ECONNRESET). */
      isLive: !!live,
      is247: !!is247,
      manifestCount: 0,
      at: Date.now(),
    };
  remember(s, a);
  var i = urlmod.parse(e || "");
  if (i.hostname && !dnsx.isIpv4(i.hostname) && !a.resolvedIp) {
    var l = dnsx.cached(i.hostname);
    (l &&
      l.ips &&
      l.ips.length &&
      (a.resolvedIp = dnsx.dial(i.hostname, l.ips)),
      dnsx.resolve(i.hostname, function (e, t) {
        !e &&
          t &&
          t.ips &&
          t.ips.length &&
          (a.resolvedIp = dnsx.dial(i.hostname, t.ips));
      }));
  }
  return s;
}
function addSubtitle(e) {
  var t = crypto.randomBytes(12).toString("hex");
  for (
    subtitleTokens[t] = { url: e, at: Date.now() }, subtitleOrder.push(t);
    subtitleOrder.length > MAX_SUBTITLES;
  ) {
    var r = subtitleOrder.shift();
    r && delete subtitleTokens[r];
  }
  return baseUrl() + "/sub/" + t + ".srt";
}
function sendSubtitle(e, t, r) {
  resolveHostIp(r, function (e) {
    var n = urlmod.parse(r.url || ""),
      o = "https:" === n.protocol,
      s = n.hostname,
      a = e || s,
      i = o ? 443 : 80,
      l = n.port || i,
      u = {
        hostname: a,
        host: a,
        servername: s,
        rejectUnauthorized: !1,
        port: l,
        path: n.path,
        method: "GET",
        headers: {
          "User-Agent": "Ranger/4.9.4-17294ac0",
          Accept: "*/*",
          Host: n.host || s + (l !== i ? ":" + l : ""),
        },
        agent: upstream.agentFor(o, a, l) || (o ? httpsAgent : httpAgent),
      },
      c = !1,
      p = (o ? https : http).request(u, function (e) {
        var r = [];
        (e.on("data", function (e) {
          r.push(e);
        }),
          e.on("end", function () {
            if (!c) {
              var n = Buffer.concat(r),
                o = e.statusCode >= 200 && e.statusCode < 300;
              (t.writeHead(o ? 200 : 502, {
                "Content-Type": "text/plain; charset=utf-8",
                "Content-Length": n.length,
                "Access-Control-Allow-Origin": "*",
                "Cache-Control": "private, max-age=300",
              }),
                t.end(n));
            }
          }));
      });
    (p.setTimeout(2e4, function () {
      try {
        p.abort();
      } catch (e) {}
    }),
      p.on("error", function () {
        if (!c) {
          c = !0;
          try {
            (t.writeHead(502, {
              "Content-Type": "text/plain",
              "Access-Control-Allow-Origin": "*",
            }),
              t.end("subtitle upstream error"));
          } catch (e) {}
        }
      }),
      p.end());
  });
}
function isCacheFlyHost(e, t) {
  return (
    !!isCacheFlyIp(t) ||
    /swzablvpm|kyalbhxgw|m3x8o50te|qnrgmzpcw|faolmbghu/i.test(String(e || ""))
  );
}
function mediaRequest(e, t, r, n) {
  var o = urlmod.parse(e.url || ""),
    s = o.hostname,
    a = n || e.resolvedIp;
  if (!a && s) {
    var i = dnsx.cached(s);
    i &&
      i.ips &&
      i.ips.length &&
      ((a = dnsx.dial(s, i.ips)), (e.resolvedIp = a));
  }
  a || (a = s);
  var l = "https:" === o.protocol,
    u = !(!e._maskSni || !isCacheFlyHost(s, a));
  u && (l = !0);
  var c,
    p = {};
  for (c in e.headers)
    Object.prototype.hasOwnProperty.call(e.headers, c) && (p[c] = e.headers[c]);
  for (c in r || {})
    Object.prototype.hasOwnProperty.call(r, c) && (p[c] = r[c]);
  var d = l ? 443 : 80,
    h = u && "80" === o.port ? 443 : o.port || d;
  p.Host = o.host || s + (h !== d ? ":" + h : "");
  if (!p["Accept-Encoding"] && !p["accept-encoding"]) p["Accept-Encoding"] = "identity";
  if (!p["User-Agent"] && !p["user-agent"]) p["User-Agent"] = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36";
  var ag = upstream.agentFor(l, a, h);
  /* Mantener el pool moderado de la ruta directa de 2.2.45: evita crear un
     socket por cada segmento HLS sin almacenar segmentos ni alterar sus
     timestamps. Los reintentos de red siguen bajo control de forward(). */
  ag || (ag = l ? httpsAgent : httpAgent);
  return {
    secure: l,
    options: {
      hostname: a,
      host: a,
      servername: u ? "cachefly.net" : s,
      rejectUnauthorized: !1,
      port: h,
      path: o.path,
      method: t,
      headers: p,
      agent: ag,
    },
  };
}
function sourceLength(e, t) {
  if (e.contentLength > 0) return t(null, e.contentLength);
  e.lengthWaiters
    ? e.lengthWaiters.push(t)
    : ((e.lengthWaiters = [t]),
      resolveHostIp(e, function (t) {
        var r = mediaRequest(e, "GET", { Range: "bytes=0-0" }, t),
          n = (r.secure ? https : http).request(r.options, function (t) {
            var r = /\/(\d+)$/.exec(String(t.headers["content-range"] || "")),
              n = r
                ? parseInt(r[1], 10)
                : parseInt(t.headers["content-length"], 10);
            t.resume();
            var o = e.lengthWaiters || [];
            ((e.lengthWaiters = null), n > 0 && (e.contentLength = n));
            for (var s = 0; s < o.length; s++)
              o[s](n > 0 ? null : new Error("el CDN no informó el tamaño"), n);
          });
        (n.setTimeout(15e3, function () {
          try {
            n.abort();
          } catch (e) {}
        }),
          n.on("error", function (t) {
            var r = e.lengthWaiters || [];
            e.lengthWaiters = null;
            for (var n = 0; n < r.length; n++) r[n](t);
          }),
          n.end());
      }));
}
function readRange(e, t, r, n) {
  resolveHostIp(e, function (o) {
    var s = mediaRequest(e, "GET", { Range: "bytes=" + t + "-" + r }, o),
      a = (s.secure ? https : http).request(s.options, function (e) {
        var t = [];
        (e.on("data", function (e) {
          t.push(e);
        }),
          e.on("end", function () {
            n(
              e.statusCode >= 200 && e.statusCode < 300
                ? null
                : new Error("rango rechazado"),
              Buffer.concat(t)
            );
          }));
      });
    (a.setTimeout(25e3, function () {
      try {
        a.abort();
      } catch (e) {}
    }),
      a.on("error", function (e) {
        n(e);
      }),
      a.end());
  });
}
function sendVirtualHls(e, t, r, n) {
  sourceLength(n, function (o, s) {
    if (o)
      return (
        t.writeHead(502, {
          "Content-Type": "text/plain",
          "Access-Control-Allow-Origin": "*",
        }),
        void t.end("no se pudo crear el manifiesto HLS")
      );
    n.indexer ||
      ((n.indexer = tsIndexer.create(s, function (e, t, r) {
        readRange(n, e, t, r);
      })),
      n.indexer.start());
    var a = n.indexer;
    if (a.segments.length || a.complete) {
      for (
        var i = [
            "#EXTM3U",
            "#EXT-X-VERSION:4",
            "#EXT-X-PLAYLIST-TYPE:VOD",
            "#EXT-X-TARGETDURATION:" + HLS_SEGMENT_SECONDS,
            "#EXT-X-MEDIA-SEQUENCE:0",
          ],
          l = 0;
        l < a.segments.length;
        l++
      ) {
        var u = a.segments[l];
        (i.push("#EXTINF:" + u.duration.toFixed(3) + ","),
          i.push("#EXT-X-BYTERANGE:" + (u.end - u.start + 1) + "@" + u.start),
          i.push("stream.ts"));
      }
      a.complete && i.push("#EXT-X-ENDLIST");
      var c = i.join("\n") + "\n";
      (t.writeHead(200, {
        "Content-Type": "application/vnd.apple.mpegurl",
        "Content-Length": Buffer.byteLength(c),
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "no-store",
      }),
        t.end(c));
    } else
      a.when(function () {
        sendVirtualHls(e, t, r, n);
      });
  });
}
function base64Url(e) {
  return Buffer.from(String(e), "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}
function fromBase64Url(e) {
  for (var t = String(e).replace(/-/g, "+").replace(/_/g, "/"); t.length % 4;)
    t += "=";
  return Buffer.from(t, "base64").toString("utf8");
}
function hlsChildUrl(e, t, r) {
  return r && 0 !== r.indexOf("data:")
    ? baseUrl() + "/hls/" + e + "/" + base64Url(urlmod.resolve(t, r))
    : r;
}
function rewriteHlsManifest(e, t, r, is247, isFirst) {
  var n = String(e || "")
      .replace(/^\uFEFF/, "")
      .split(/\r?\n/),
    segIdxs = [];
  for (var o = 0; o < n.length; o++) {
    var s = n[o].trim();
    if (s) {
      if ("#" !== s.charAt(0)) {
        segIdxs.push(o);
        n[o] = hlsChildUrl(t, r, s);
      } else if (0 === s.indexOf("#EXT-X-STREAM-INF")) {
        s = s.replace(/,?FRAME-RATE=(?:[2-9]\d\d|\d{4,})(?:\.\d+)?/gi, "");
        s = s.replace(/avc1\.64003[34c]/gi, "avc1.64002a");
        n[o] = s;
      } else if (-1 !== s.indexOf("URI=")) {
        n[o] = s.replace(/URI=("|')([^"']+)\1/g, function (e, n, o) {
          return "URI=" + n + hlsChildUrl(t, r, o.trim()) + n;
        });
      }
    }
  }
  if (is247 && isFirst && segIdxs.length >= 5) {
    var keep = Math.max(2, segIdxs.length - 3);
    var cutAt = segIdxs[keep - 1];
    n = n.slice(0, cutAt + 1);
  }
  return n.join("\n");
}
function forward(e, t, r, n) {
  activeToken !== n && (killActiveStreams(), (activeToken = n));
  var o = {};
  (e.headers.range && (o.Range = e.headers.range),
    e.headers["if-range"] && (o["If-Range"] = e.headers["if-range"]),
    resolveHostIp(r, function (s) {
      if (!t.finished) {
        var a = mediaRequest(r, "HEAD" === e.method ? "HEAD" : "GET", o, s),
          i = a.secure,
          l = a.options;
        if (e._freshSocketRetry) l.agent = !1;
        if (t.socket)
          try {
            t.socket.setNoDelay(!0);
          } catch (e) {}
        var u = { upstream: null, res: t, req: e, up: null, idleTimer: null, hedgeTimer: null, hedgeReq: null, hedgeRes: null };
        var clearIdle = function () {
          if (u.idleTimer) { clearTimeout(u.idleTimer); u.idleTimer = null; }
        };
        var clearHedge = function () {
          if (u.hedgeTimer) { clearTimeout(u.hedgeTimer); u.hedgeTimer = null; }
        };
        var cleanupHedgeReq = function () {
          clearHedge();
          if (u.hedgeRes) {
            try { u.hedgeRes.destroy(); } catch (_) {}
            u.hedgeRes = null;
          }
          if (u.hedgeReq) {
            try { u.hedgeReq.destroy ? u.hedgeReq.destroy() : u.hedgeReq.abort(); } catch (_) {}
            u.hedgeReq = null;
          }
        };
        var pDone = function () {
          clearIdle();
          clearHedge();
          try { e.removeListener("aborted", p); } catch (_) {}
          try { t.removeListener("close", pClose); } catch (_) {}
          try { t.removeListener("finish", pDone); } catch (_) {}
          try { t.removeListener("error", p); } catch (_) {}
          var idx = activeUpstreams.indexOf(u);
          if (-1 !== idx) activeUpstreams.splice(idx, 1);
          u.up = null; u.upstream = null; u.hedgeReq = null; u.hedgeRes = null;
        };
        var pClose = function () { if (t.writableEnded || t.finished) return pDone(); p(); };
        (activeUpstreams.push(u),
          e.on("aborted", p),
          t.on("close", pClose),
          t.on("finish", pDone),
          t.on("error", p));
        var canHedgeLive = !!(r.isLive && r.isHlsChild && !/\.m3u8(?:$|[?#])/i.test(String(r.url || "")) && "GET" === e.method && !e.headers.range);
        var canHedgeVodRange = !!(!r.isLive && !r.isHlsChild && "GET" === e.method && e.headers.range);
        var canHedge = canHedgeLive || canHedgeVodRange;
        var winnerChosen = !1,
          primaryFailed = !1,
          hedgeLaunched = !1,
          hedgeFailed = !1,
          retryUpstream = null,
          c = null;
        function handleWinnerResponse(o, reqObj) {
          if (((u.up = o), (u.upstream = reqObj), o.socket))
            try {
              o.socket.setNoDelay(!0);
              o.socket.setKeepAlive(!0, 15000);
            } catch (e) {}
          (stats.reqs++,
            (stats.lastStatus = o.statusCode || 0),
            (stats.lastAt = Date.now()),
            o.statusCode >= 400 && stats.badStatus++);
          if ((reqObj.setTimeout(0), reqObj.socket))
            try {
              reqObj.socket.setTimeout(0);
            } catch (e) {}
          var isManifestLike = /mpegurl/i.test(String(o.headers["content-type"] || "")) || /\.m3u8(?:$|[?#])/i.test(String(r.url || ""));
          var armDataIdle = function () {
            if (!r.isLive) return;
            clearIdle();
            u.idleTimer = setTimeout(function () {
              stats.timeouts++;
              stats.lastError = "stall mid-stream";
              try { o.destroy && o.destroy(); } catch (_) {}
              try { reqObj.destroy ? reqObj.destroy() : reqObj.abort(); } catch (_) {}
              if (!t.headersSent && retryUpstream) return retryUpstream(new Error("stall mid-stream"));
              try { if (!t.finished && !t.writableEnded) t.destroy(); } catch (_) {}
              p();
            }, isManifestLike ? 8000 : 6000);
            if (u.idleTimer.unref) u.idleTimer.unref();
          };
          /* Follow HTTP redirects (301/302/303/307/308) transparently so HLS manifests & segments resolve properly */
          var stCode = o.statusCode || 0;
          if (
            (301 === stCode || 302 === stCode || 303 === stCode || 307 === stCode || 308 === stCode) &&
            o.headers.location &&
            (r._redirects || 0) < 6
          ) {
            var nextUrl = urlmod.resolve(r.url || "", String(o.headers.location));
            o.resume();
            p();
            var redirTarget = Object.assign({}, r, {
              _redirects: (r._redirects || 0) + 1,
              url: nextUrl,
              resolvedIp: ""
            });
            return forward(e, t, redirTarget, n);
          }
          if (
            !r._maskSni &&
            isCacheFlyHost(urlmod.parse(r.url || "").hostname, s) &&
            (403 === o.statusCode || 451 === o.statusCode)
          )
            return (
              o.resume(),
              console.log(
                "[proxy] CDN CacheFly respondió " +
                  o.statusCode +
                  ", reintentando con SNI camuflado..."
              ),
              (r._maskSni = !0),
              (r.resolvedIp = ""),
              p(),
              forward(e, t, r, n)
            );
          var isOkStatus = stCode >= 200 && stCode < 300;
          if (
            r.isHlsChild &&
            !t.headersSent &&
            (502 === stCode || 503 === stCode || 504 === stCode || 530 === stCode) &&
            (e._segRetries || 0) < 3
          ) {
            e._segRetries = (e._segRetries || 0) + 1;
            e._freshSocketRetry = !0;
            stats.seg503Retries++;
            try { trace && trace.record({ kind: "proxy_503_retry", mode: "live", status: stCode, attempt: e._segRetries }); } catch (_) {}
            o.resume();
            p();
            var segRetryTimer = setTimeout(function () {
              if (!t.finished && !t.writableEnded && !e.aborted) {
                forward(e, t, r, n);
              }
            }, 300 * e._segRetries);
            if (segRetryTimer.unref) segRetryTimer.unref();
            return;
          }
          if (
            !t.headersSent &&
            (502 === stCode || 503 === stCode || 504 === stCode || (r.isLive && 403 === stCode)) &&
            rotateNextCdn(r, e)
          )
            return (
              o.resume(),
              console.log(
                "[proxy] CDN devolvió HTTP " +
                  stCode +
                  ", rotando circularmente a: " +
                  r.url
              ),
              p(),
              forward(e, t, r, n)
            );
          var a = (o.headers["content-type"] || "").toLowerCase(),
            i = "video/mp2t";
          -1 !== a.indexOf("mp4") || (isOkStatus && r.url && /\.mp4(?:$|[?#])/i.test(r.url))
            ? (i = "video/mp4")
            : isOkStatus &&
              (-1 !== a.indexOf("mpegurl") ||
                (r.url && /\.m3u8(?:$|[?#])/i.test(r.url))) &&
              (i = "application/vnd.apple.mpegurl");
          var l = isOkStatus && "application/vnd.apple.mpegurl" === i && (!r.isHlsChild || /\.m3u8(?:$|[?#])/i.test(String(r.url || ""))),
            d = {
              "Content-Type": i,
              "Accept-Ranges": o.headers["accept-ranges"] || "bytes",
              "Access-Control-Allow-Origin": "*",
              "Cache-Control": l
                ? "no-cache, no-store"
                : "private, max-age=120",
              Connection: /close/i.test(String(e.headers.connection || ""))
                ? "close"
                : "keep-alive",
            };
          if (
            (o.headers["content-length"] &&
              (d["Content-Length"] = o.headers["content-length"]),
            o.headers["content-range"] &&
              (d["Content-Range"] = o.headers["content-range"]),
            "HEAD" === e.method)
          )
            return (
              t.writeHead(o.statusCode || 200, d),
              t.end(),
              void o.resume()
            );
          if (l) {
            var h = [];
            armDataIdle();
            return (
              o.on("data", function (e) {
                armDataIdle();
                h.push(e);
              }),
              o.on("error", function () {
                p();
              }),
              void o.on("end", function () {
                clearIdle();
                var rawManifest = Buffer.concat(h).toString("utf8");
                var isFirst = !r.manifestCount;
                r.manifestCount = (r.manifestCount || 0) + 1;
                var e = rewriteHlsManifest(
                  rawManifest,
                  n,
                  r.url,
                  r.isLive && r.is247,
                  isFirst
                );
                if (r.isLive && rawManifest.indexOf("#EXTINF") >= 0 && rawManifest.indexOf("#EXT-X-STREAM-INF") < 0) {
                  var tokObj = tokens[n];
                  if (tokObj) {
                    tokObj._mediaManifestUrl = r.url;
                    tokObj._lastClientHitAt = Date.now();
                    armLiveManifestPoller(n, tokObj);
                  }
                  var rawLines = rawManifest.replace(/^\uFEFF/, "").split(/\r?\n/);
                  var segUrls = [];
                  for (var si = 0; si < rawLines.length; si++) {
                    var sl = rawLines[si].trim();
                    if (sl && sl.charAt(0) !== "#") {
                      segUrls.push(urlmod.resolve(r.url, sl));
                    }
                  }
                  if (segUrls.length) prefetchLiveSegments(n, segUrls, r);
                }
                (delete d["Content-Length"],
                  delete d["Content-Range"],
                  (d["Content-Length"] = Buffer.byteLength(e)));
                try {
                  (t.writeHead(o.statusCode || 200, d), t.end(e));
                } catch (e) {
                  p();
                }
              })
            );
          }
          var shouldCacheSeg = !!(r.isLive && r.isHlsChild && isOkStatus && "GET" === e.method && !e.headers.range);
          var teeChunks = shouldCacheSeg ? [] : null;
          var teeBytes = 0;
          var vodTailMeta = null;
          if (!r.isLive && !r.isHlsChild && 206 === stCode && o.headers["content-range"] && "GET" === e.method) {
            var crm = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(String(o.headers["content-range"]).trim());
            if (crm) {
              var crStart = Number(crm[1]), crEnd = Number(crm[2]), crTotal = Number(crm[3]);
              var crLen = crEnd - crStart + 1;
              if (crTotal > 0 && crEnd === crTotal - 1 && crLen > 0 && crLen <= 524288 && (!r._vodTailBuf || crLen > r._vodTailBuf.length)) {
                vodTailMeta = { total: crTotal, expectedLen: crLen, chunks: [], bytes: 0 };
              }
            }
          }
          var isSmallVodProbe = !r.isLive && !r.isHlsChild && 206 === stCode && Number(o.headers["content-length"] || 0) > 0 && Number(o.headers["content-length"] || 0) <= 1048576;
          if (r.isLive || isSmallVodProbe) armDataIdle();
          o.on("data", function (chunk) {
            if (r.isLive || isSmallVodProbe) armDataIdle();
            if (teeChunks && chunk) {
              teeBytes += chunk.length;
              if (teeBytes <= 8 * 1024 * 1024) teeChunks.push(chunk);
              else teeChunks = null;
            }
            if (vodTailMeta && chunk) {
              vodTailMeta.bytes += chunk.length;
              if (vodTailMeta.bytes <= vodTailMeta.expectedLen) vodTailMeta.chunks.push(chunk);
              else vodTailMeta = null;
            }
          });
          o.on("end", function () {
            clearIdle();
            if (teeChunks && teeBytes > 0) {
              var fullSeg = Buffer.concat(teeChunks);
              if (isValidSegmentPayload(fullSeg, i)) {
                storeLiveCache(r.url, n, fullSeg, i, stCode);
              }
            }
            if (vodTailMeta && vodTailMeta.bytes === vodTailMeta.expectedLen) {
              r._vodTotal = vodTailMeta.total;
              r._vodTailBuf = Buffer.concat(vodTailMeta.chunks, vodTailMeta.bytes);
            }
          });
          (t.writeHead(o.statusCode || 200, d),
            o.on("error", function () {
              p();
            }),
            o.pipe(t));
        }
        function pickLeg(o, reqObj, isHedge) {
          if (winnerChosen || t.finished || e.aborted) {
            try { o.resume(); } catch (_) {}
            return;
          }
          var sc = o.statusCode || 0;
          var isOk = sc >= 200 && sc < 300;
          var otherAlive = isHedge ? !primaryFailed : (hedgeLaunched && !hedgeFailed);
          if (!isOk && otherAlive) {
            try { o.resume(); } catch (_) {}
            if (isHedge) hedgeFailed = !0;
            else primaryFailed = !0;
            return;
          }
          winnerChosen = !0;
          clearHedge();
          if (isHedge) {
            stats.hedgeWins++;
            try { trace && trace.record({ kind: "proxy_hedge_win", mode: "live" }); } catch (_) {}
            if (c) { try { c.destroy ? c.destroy() : c.abort(); } catch (_) {} }
            u.hedgeReq = null; u.hedgeRes = null;
          } else if (u.hedgeReq) {
            try { u.hedgeReq.destroy ? u.hedgeReq.destroy() : u.hedgeReq.abort(); } catch (_) {}
            u.hedgeReq = null; u.hedgeRes = null;
          }
          handleWinnerResponse(o, reqObj);
        }
        c = (i ? https : http).request(l, function (o) {
          pickLeg(o, c, !1);
        });
        if (canHedge) {
          u.hedgeTimer = setTimeout(function () {
            u.hedgeTimer = null;
            if (winnerChosen || t.headersSent || t.finished || e.aborted) return;
            hedgeLaunched = !0;
            var hOpts = Object.assign({}, l, { agent: !1 });
            var hr = (i ? https : http).request(hOpts, function (ho) {
              u.hedgeRes = ho;
              pickLeg(ho, hr, !0);
            });
            u.hedgeReq = hr;
            hr.setTimeout(r.isLive ? 8000 : 15000, function () {
              if (winnerChosen) return;
              hedgeFailed = !0;
              try { hr.abort(); } catch (_) {}
              if (primaryFailed && retryUpstream) return retryUpstream(new Error("tiempo agotado"));
            });
            hr.on("error", function (err) {
              if (winnerChosen) return;
              hedgeFailed = !0;
              if (primaryFailed && retryUpstream) return retryUpstream(err);
            });
            hr.on("socket", function (sock) {
              try { sock.setNoDelay(!0); sock.setKeepAlive(!0, 15000); } catch (_) {}
            });
            hr.end();
          }, canHedgeVodRange ? 1000 : LIVE_HEDGE_DELAY_MS);
          if (u.hedgeTimer.unref) u.hedgeTimer.unref();
        }
        if (((u.upstream = c), c.socket))
          try {
            c.socket.setNoDelay(!0);
            c.socket.setKeepAlive(!0, 15000);
          } catch (e) {}
        (c.setTimeout(r.isLive ? 8000 : 15000, function () {
          /* Antes, un CDN con la IP filtrada se quedaba 25 s colgado y luego
             devolvía 504 sin probar nada más. Ahora el tiempo agotado entra
             en la misma cadena de rescate que un error de conexión. */
          if (winnerChosen) return;
          primaryFailed = !0;
          if (hedgeLaunched && !hedgeFailed) { try { c.abort(); } catch (_) {} return; }
          clearHedge();
          (stats.timeouts++, (stats.lastError = "tiempo agotado"));
          if (retryUpstream) return retryUpstream(new Error("tiempo agotado"));
          try {
            c.abort();
          } catch (e) {}
          p();
        }),
          (retryUpstream = function (o) {
            cleanupHedgeReq();
            (stats.errors++,
              (stats.lastError = String((o && (o.code || o.message)) || "error")),
              (stats.lastAt = Date.now()));
            if (r && r.url) {
              var s = urlmod.parse(r.url).hostname,
                a = dnsx.cached(s);
              a &&
                a.ips &&
                a.ips.length > 1 &&
                (r.resolvedIp = dnsx.dial(s, a.ips));
            }
            if (
              !t.headersSent &&
              !e._freshSocketRetry &&
              r &&
              /^https?:\/\//i.test(r.url || "")
            )
              return (
                (e._freshSocketRetry = !0),
                p(),
                forward(e, t, r, n)
              );
            if (
              !t.headersSent &&
              r &&
              !r._maskSni &&
              isCacheFlyHost(urlmod.parse(r.url || "").hostname, r.resolvedIp)
            )
              return (
                console.log(
                  "[proxy] upstream CacheFly falló (" +
                    (o && (o.code || o.message)) +
                    "), reintentando con SNI camuflado cachefly.net..."
                ),
                (r._maskSni = !0),
                (r.resolvedIp = ""),
                p(),
                forward(e, t, r, n)
              );
            if (
              !t.headersSent &&
              r &&
              !r._retriedProtocol &&
              /^https?:\/\//i.test(r.url || "")
            )
              return (
                (r._retriedProtocol = !0),
                (r._dnsRetry = !1),
                /^https:\/\//i.test(r.url)
                  ? (console.log(
                      "[proxy] upstream HTTPS falló (" +
                        (o && (o.code || o.message)) +
                        "), reintentando con HTTP compatible..."
                    ),
                    (r.url = r.url.replace(/^https:\/\//i, "http://")),
                    (r.resolvedIp = ""),
                    p(),
                    forward(e, t, r, n))
                  : (console.log(
                      "[proxy] upstream HTTP falló (" +
                        (o && (o.code || o.message)) +
                        "), reintentando con HTTPS por posible bloqueo DPI..."
                    ),
                    (r.url = r.url.replace(/^http:\/\//i, "https://")),
                    (r.resolvedIp = ""),
                    p(),
                    forward(e, t, r, n))
              );
            /* El DNS del operador puede devolver una IP envenenada que no
               conecta (bloqueo de anoche). Se descarta la caché y se vuelve a
               resolver, forzando DoH, una sola vez por petición. */
            if (
              !t.headersSent &&
              r &&
              !r._dnsRetry &&
              r.url &&
              /^https?:\/\//i.test(r.url)
            ) {
              var dh = urlmod.parse(r.url).hostname;
              if (dh && !dnsx.isIpv4(dh)) {
                return (
                  (r._dnsRetry = !0),
                  dnsx.clearCache(dh),
                  (r.resolvedIp = ""),
                  console.log(
                    "[proxy] upstream falló en " +
                      dh +
                      " (" +
                      (o && (o.code || o.message)) +
                      "), renovando DNS por DoH..."
                  ),
                  p(),
                  forward(e, t, r, n)
                );
              }
            }
            if (!t.headersSent && rotateNextCdn(r, e)) {
              return (
                console.log(
                  "[proxy] upstream falló (" +
                    (o && (o.code || o.message)) +
                    "), rotando circularmente a CDN: " +
                    r.url
                ),
                p(),
                forward(e, t, r, n)
              );
            }
            if (t.headersSent)
              try {
                t.destroy();
              } catch (e) {}
            else
              try {
                (t.writeHead(502, {
                  "Content-Type": "text/plain",
                  "Access-Control-Allow-Origin": "*",
                }),
                  t.end("upstream error"));
              } catch (e) {}
            p();
          }),
          c.on("error", function (err) {
            if (winnerChosen) return;
            primaryFailed = !0;
            if (hedgeLaunched && !hedgeFailed) return;
            retryUpstream(err);
          }),
          c.end());
      }
      function p() {
        clearIdle();
        cleanupHedgeReq();
        try { e.removeListener("aborted", p); } catch (_) {}
        try { t.removeListener("close", pClose); } catch (_) {}
        try { t.removeListener("finish", pDone); } catch (_) {}
        try { t.removeListener("error", p); } catch (_) {}
        var eIdx;
        if (
          (-1 !== (eIdx = activeUpstreams.indexOf(u)) &&
            activeUpstreams.splice(eIdx, 1),
          u.up)
        ) {
          try {
            u.up.unpipe();
          } catch (e) {}
          try {
            "function" == typeof u.up.destroy && u.up.destroy();
          } catch (e) {}
          u.up = null;
        }
        try {
          u.upstream && (u.upstream.destroy ? u.upstream.destroy() : u.upstream.abort());
        } catch (e) {}
        ((u.upstream = null), (u.res = null), (u.req = null));
      }
    }));
}
function handler(e, t) {
  try {
    e.setTimeout(0);
  } catch (e) {}
  try {
    t.setTimeout(0);
  } catch (e) {}
  if ("OPTIONS" === e.method)
    return (
      t.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
        "Access-Control-Allow-Headers": "Range",
      }),
      void t.end()
    );
  if ("/media/abort" === e.url)
    return (
      killActiveStreams(),
      (activeToken = null),
      t.writeHead(200, {
        "Content-Type": "text/plain",
        "Access-Control-Allow-Origin": "*",
      }),
      void t.end("aborted")
    );
  var r = /^\/sub\/([a-f0-9]{24})\.srt$/.exec(e.url || "");
  if (r) {
    var n = subtitleTokens[r[1]];
    return n
      ? void sendSubtitle(e, t, n)
      : (t.writeHead(410, {
          "Content-Type": "text/plain",
          "Access-Control-Allow-Origin": "*",
        }),
        void t.end("expired"));
  }
  var o = /^\/hls\/([a-f0-9]{24})\/([A-Za-z0-9_-]+)$/.exec(
    (e.url || "").split("?")[0]
  );
  if (o) {
    var s = tokens[o[1]];
    if (!s)
      return (
        t.writeHead(410, {
          "Content-Type": "text/plain",
          "Access-Control-Allow-Origin": "*",
        }),
        void t.end("expired")
      );
    s._lastClientHitAt = Date.now();
    var a = fromBase64Url(o[2]);
    if (!/^https?:\/\//i.test(a))
      return (
        t.writeHead(400, {
          "Content-Type": "text/plain",
          "Access-Control-Allow-Origin": "*",
        }),
        void t.end("invalid hls child")
      );
    var childHost = urlmod.parse(a).hostname,
      pinnedIp = "";
    if (s.isLive && "GET" === e.method && !e.headers.range) {
      var cachedSeg = getFreshLiveCache(a);
      if (cachedSeg) {
        stats.cacheHits++;
        if (t.socket) try { t.socket.setNoDelay(!0); } catch (_) {}
        t.writeHead(cachedSeg.statusCode || 200, {
          "Content-Type": cachedSeg.contentType || "video/mp2t",
          "Content-Length": cachedSeg.buf.length,
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "private, max-age=120",
          "X-Proxy-Cache": "HIT",
          Connection: /close/i.test(String(e.headers.connection || "")) ? "close" : "keep-alive"
        });
        t.end(cachedSeg.buf);
        return;
      }
      var inflightSeg = liveSegInflight.get(a);
      if (inflightSeg && inflightSeg.token === o[1]) {
        inflightSeg.waiters.push(function (resObj) {
          if (t.finished || t.writableEnded) return;
          if (resObj && resObj.buf) {
            stats.cacheCoalesce++;
            if (t.socket) try { t.socket.setNoDelay(!0); } catch (_) {}
            t.writeHead(resObj.statusCode || 200, {
              "Content-Type": resObj.contentType || "video/mp2t",
              "Content-Length": resObj.buf.length,
              "Access-Control-Allow-Origin": "*",
              "Cache-Control": "private, max-age=120",
              "X-Proxy-Cache": "COALESCE",
              Connection: /close/i.test(String(e.headers.connection || "")) ? "close" : "keep-alive"
            });
            t.end(resObj.buf);
            return;
          }
          stats.cacheMisses++;
          var isChildManifestFb = /\.m3u8(?:$|[?#])/i.test(a);
          forward(e, t, {
            url: a,
            headers: s.headers,
            duration: 0,
            resolvedIp: "",
            backupUrls: isChildManifestFb ? s.backupUrls : null,
            backupIndex: isChildManifestFb ? s.backupIndex : 0,
            cdnRing: isChildManifestFb ? s.cdnRing : null,
            cdnIndex: isChildManifestFb ? s.cdnIndex : 0,
            primaryHeaders: s.primaryHeaders,
            isLive: s.isLive,
            isHlsChild: true
          }, o[1]);
        });
        return;
      }
    }
    s.childIps || (s.childIps = {});
    if (s.childIps[childHost]) {
      pinnedIp = s.childIps[childHost];
    } else {
      var cd = dnsx.cached(childHost);
      if (cd && cd.ips && cd.ips.length) {
        pinnedIp = cd.ips[0];
        s.childIps[childHost] = pinnedIp;
      }
    }
    if (s.isLive && "GET" === e.method && !e.headers.range && !/\.m3u8(?:$|[?#])/i.test(a)) {
      stats.cacheMisses++;
    }
    var isChildManifest = /\.m3u8(?:$|[?#])/i.test(a);
    return void forward(
      e,
      t,
      {
        url: a,
        headers: s.headers,
        duration: 0,
        resolvedIp: pinnedIp,
        backupUrls: isChildManifest ? s.backupUrls : null,
        backupIndex: isChildManifest ? s.backupIndex : 0,
        cdnRing: isChildManifest ? s.cdnRing : null,
        cdnIndex: isChildManifest ? s.cdnIndex : 0,
        primaryHeaders: s.primaryHeaders,
        isLive: s.isLive,
        isHlsChild: true,
      },
      o[1]
    );
  }
  var i = /^\/media\/([a-f0-9]{24})(?:\/([^\?#]*))?(?:[?#].*)?$/.exec(
    e.url || ""
  );
  if (!i)
    return (
      t.writeHead(404, {
        "Content-Type": "text/plain",
        "Access-Control-Allow-Origin": "*",
      }),
      void t.end("not found")
    );
  var l = i[1],
    u = i[2] || "",
    c = tokens[l];
  if (!c)
    return (
      t.writeHead(410, {
        "Content-Type": "text/plain",
        "Access-Control-Allow-Origin": "*",
      }),
      void t.end("expired")
    );
  c._lastClientHitAt = Date.now();
  if (!c.isLive && "GET" === e.method && e.headers.range && c._vodTailBuf && c._vodTotal > 0) {
    var rm = /^bytes=(\d+)-(\d*)$/i.exec(String(e.headers.range).trim());
    if (rm) {
      var rStart = Number(rm[1]);
      var rEnd = rm[2] ? Math.min(c._vodTotal - 1, Number(rm[2])) : (c._vodTotal - 1);
      var tailStart = c._vodTotal - c._vodTailBuf.length;
      if (rStart >= tailStart && rEnd < c._vodTotal && rEnd >= rStart) {
        var slice = c._vodTailBuf.slice(rStart - tailStart, rEnd - tailStart + 1);
        stats.vodTailHits++;
        try { trace && trace.record({ kind: "proxy_vod_tail_hit", mode: "vod", bytes: slice.length }); } catch (_) {}
        if (t.socket) try { t.socket.setNoDelay(!0); } catch (_) {}
        t.writeHead(206, {
          "Content-Type": /\.mp4(?:$|[?#])/i.test(c.url || "") ? "video/mp4" : "video/mp2t",
          "Content-Range": "bytes " + rStart + "-" + rEnd + "/" + c._vodTotal,
          "Content-Length": slice.length,
          "Accept-Ranges": "bytes",
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "private, max-age=120",
          "X-Proxy-Cache": "VOD-TAIL-HIT",
          Connection: /close/i.test(String(e.headers.connection || "")) ? "close" : "keep-alive"
        });
        t.end(slice);
        return;
      }
    }
  }
  c.isLive || -1 !== c.url.indexOf(".m3u8") || -1 === u.indexOf(".m3u8")
    ? forward(e, t, c, l)
    : sendVirtualHls(e, t, l, c);
}
function start(e) {
  if (server && port) return e(null, port);
  (((server = http.createServer(handler)).timeout = 0),
    "function" == typeof server.setTimeout && server.setTimeout(0),
    server.on("error", function (t) {
      e(t);
    }),
    server.listen(0, "127.0.0.1", function () {
      ((port = server.address().port), e(null, port));
    }));
}
function baseUrl() {
  return port ? "http://127.0.0.1:" + port : "";
}
module.exports = {
  start: start,
  add: add,
  hasToken: function (id) { return !!tokens[id]; },
  addSubtitle: addSubtitle,
  baseUrl: baseUrl,
  port: function () {
    return port;
  },
  killActiveStreams: killActiveStreams,
  cacheStats: function () {
    return {
      items: liveSegCache.size,
      bytes: liveSegBytes,
      inflight: liveSegInflight.size
    };
  },
  close: function (callback) {
    killActiveStreams();
    try { httpAgent && httpAgent.destroy && httpAgent.destroy(); } catch (e) {}
    try { httpsAgent && httpsAgent.destroy && httpsAgent.destroy(); } catch (e) {}
    if (!server) { if (callback) callback(); return; }
    var currentServer = server;
    server = null;
    port = 0;
    try { currentServer.closeAllConnections && currentServer.closeAllConnections(); } catch (e) {}
    try { currentServer.close(callback || function () {}); }
    catch (e) { if (callback) callback(); }
  },
  stats: function () {
    return {
      reqs: stats.reqs,
      errors: stats.errors,
      timeouts: stats.timeouts,
      badStatus: stats.badStatus,
      cacheHits: stats.cacheHits,
      cacheCoalesce: stats.cacheCoalesce,
      cacheMisses: stats.cacheMisses,
      vodTailHits: stats.vodTailHits,
      hedgeWins: stats.hedgeWins,
      seg503Retries: stats.seg503Retries,
      lastError: stats.lastError,
      lastStatus: stats.lastStatus,
      lastAt: stats.lastAt,
    };
  },
};
