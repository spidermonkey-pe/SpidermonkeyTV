"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const MAX_LOG_BYTES = 2 * 1024 * 1024;
const RING_LIMIT = 250;
const CHECK_EVERY = 50;

let _ring = [];
let _writeCount = 0;
let _metrics = makeEmptyMetrics();

function makeEmptyMetrics() {
  return {
    playStarts: 0,
    firstFrames: 0,
    ttffSumMs: 0,
    ttffCount: 0,
    stalls: 0,
    totalStallMs: 0,
    maxStallMs: 0,
    hlsErrors: 0,
    softRecovers: 0,
    reloads: 0,
    liveTsFallbacks: 0,
    vodSeeks: 0,
    seekSumMs: 0,
    seekCount: 0,
    hedgeWins: 0,
    seg503Retries: 0,
    vodTailHits: 0
  };
}

function logPath() {
  const dir = process.env.XUPER_USERDATA_DIR || os.tmpdir();
  return path.join(dir, "playback-trace.log");
}

function prevLogPath() {
  const dir = process.env.XUPER_USERDATA_DIR || os.tmpdir();
  return path.join(dir, "playback-trace.prev.log");
}

function maybeRotate(p) {
  fs.stat(p, (err, st) => {
    if (err || !st || st.size < MAX_LOG_BYTES) return;
    try {
      fs.rename(p, prevLogPath(), () => {});
    } catch (_) {}
  });
}

function updateMetrics(evt) {
  const k = String(evt.kind || "");
  if (k === "loadstart" || k === "hls_load") {
    _metrics.playStarts++;
  } else if (k === "first_frame" || k === "relay_first_frame") {
    _metrics.firstFrames++;
    const ms = Number(evt.ttffMs != null ? evt.ttffMs : evt.ms);
    if (Number.isFinite(ms) && ms >= 0 && ms < 120000) {
      _metrics.ttffSumMs += ms;
      _metrics.ttffCount++;
    }
  } else if (k === "stall_start") {
    _metrics.stalls++;
  } else if (k === "stall_end") {
    const ms = Number(evt.stallMs);
    if (Number.isFinite(ms) && ms >= 0 && ms < 300000) {
      _metrics.totalStallMs += ms;
      if (ms > _metrics.maxStallMs) _metrics.maxStallMs = ms;
    }
  } else if (k === "hls_error") {
    _metrics.hlsErrors++;
  } else if (k === "live_soft_recover" || (k === "liveLog" && evt.ev === "softrecover")) {
    _metrics.softRecovers++;
  } else if (k === "liveLog" && evt.ev === "reload") {
    _metrics.reloads++;
  } else if (k === "liveLog" && /^stall/.test(String(evt.ev || ""))) {
    _metrics.stalls++;
  } else if (k === "live_ts_fallback") {
    _metrics.liveTsFallbacks++;
  } else if (k === "vod_seek_done") {
    _metrics.vodSeeks++;
    const ms = Number(evt.seekMs);
    if (Number.isFinite(ms) && ms >= 0 && ms < 120000) {
      _metrics.seekSumMs += ms;
      _metrics.seekCount++;
    }
  } else if (k === "proxy_hedge_win") {
    _metrics.hedgeWins++;
  } else if (k === "proxy_503_retry") {
    _metrics.seg503Retries++;
  } else if (k === "proxy_vod_tail_hit") {
    _metrics.vodTailHits++;
  }
}

function record(raw) {
  if (!raw || typeof raw !== "object") return null;
  const evt = Object.assign({ ts: new Date().toISOString() }, raw);
  if (!evt.kind) evt.kind = "event";
  if (evt.ch) evt.ch = String(evt.ch).slice(0, 64);

  updateMetrics(evt);
  _ring.push(evt);
  if (_ring.length > RING_LIMIT) _ring.shift();

  try {
    const p = logPath();
    const dir = path.dirname(p);
    if (_writeCount === 0) {
      try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
    }
    _writeCount++;
    if (_writeCount % CHECK_EVERY === 0) maybeRotate(p);
    fs.appendFile(p, JSON.stringify(evt) + "\n", "utf8", () => {});
  } catch (_) {}
  return evt;
}

function summary() {
  return {
    playStarts: _metrics.playStarts,
    firstFrames: _metrics.firstFrames,
    avgTtffMs: _metrics.ttffCount ? Math.round(_metrics.ttffSumMs / _metrics.ttffCount) : 0,
    stalls: _metrics.stalls,
    totalStallMs: Math.round(_metrics.totalStallMs),
    maxStallMs: Math.round(_metrics.maxStallMs),
    hlsErrors: _metrics.hlsErrors,
    softRecovers: _metrics.softRecovers,
    reloads: _metrics.reloads,
    liveTsFallbacks: _metrics.liveTsFallbacks,
    vodSeeks: _metrics.vodSeeks,
    avgSeekMs: _metrics.seekCount ? Math.round(_metrics.seekSumMs / _metrics.seekCount) : 0,
    hedgeWins: _metrics.hedgeWins,
    seg503Retries: _metrics.seg503Retries,
    vodTailHits: _metrics.vodTailHits
  };
}

function dump() {
  return {
    logPath: logPath(),
    summary: summary(),
    recentEvents: _ring.slice(-80)
  };
}

function clear() {
  _ring = [];
  _metrics = makeEmptyMetrics();
}

module.exports = { record, summary, dump, logPath, clear };
