"use strict";
process.env.XUPER_SKIP_WARM = "1";

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const vm = require("node:vm");
const { execFileSync, spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const APP_DIR = path.join(ROOT, "data", "resources", "app");
const SERVICE_DIR = path.join(APP_DIR, "service");
const UI_DIR = path.join(APP_DIR, "ui");
const FFMPEG = path.join(APP_DIR, "node_modules", "ffmpeg-static", "ffmpeg.exe");

function findJsFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === "catalog-backup") continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...findJsFiles(p));
    else if (e.name.endsWith(".js")) out.push(p);
  }
  return out;
}

function httpGetBuffer(url, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error("HTTP timeout for " + url)));
  });
}

function httpGetPartial(url, maxBytes, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const chunks = [];
      let total = 0;
      let done = false;
      const finish = (err) => {
        if (done) return;
        done = true;
        try { req.destroy(); } catch (_) {}
        if (err) reject(err);
        else resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
      };
      res.on("data", (c) => {
        chunks.push(c);
        total += c.length;
        if (total >= maxBytes) finish(null);
      });
      res.on("end", () => finish(null));
      res.on("error", (err) => {
        if (total >= maxBytes) finish(null);
        else finish(err);
      });
    });
    req.on("error", reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error("HTTP partial timeout for " + url)));
  });
}

function getMp4DurationSec(buf, tmpDir, name) {
  const f = path.join(tmpDir, name);
  fs.writeFileSync(f, buf);
  const res = spawnSync(FFMPEG, ["-hide_banner", "-i", f], { encoding: "utf8", windowsHide: true });
  const m = /Duration:\s*(\d{2}):(\d{2}):(\d{2}\.\d+)/.exec(res.stderr || "");
  if (m) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  // Fallback: inspect last PTS by decoding to null with showinfo or stats
  const r2 = spawnSync(FFMPEG, ["-hide_banner", "-i", f, "-c", "copy", "-f", "null", "-"], { encoding: "utf8", windowsHide: true });
  const times = [...String(r2.stderr || "").matchAll(/time=(\d{2}):(\d{2}):(\d{2}\.\d+)/g)];
  if (!times.length) return NaN;
  const last = times[times.length - 1];
  return Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3]);
}

function waitForHttp(url, timeoutMs = 8000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const req = http.get(url, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on("error", () => {
        if (Date.now() - start > timeoutMs) reject(new Error("Timed out waiting for " + url));
        else setTimeout(attempt, 100);
      });
      req.setTimeout(500, () => req.destroy());
    };
    attempt();
  });
}

function httpGetJson(url, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { body += c; });
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode, json: JSON.parse(body) });
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on("error", reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error("HTTP timeout")));
  });
}

// ---------------------------------------------------------------------------
// 1. Static syntax & regression checks
// ---------------------------------------------------------------------------
describe("Static syntax & regression checks", () => {
  it("all JS files pass node --check", () => {
    const files = findJsFiles(APP_DIR);
    assert.ok(files.length >= 20, "expected >= 20 JS files");
    for (const f of files) {
      execFileSync(process.execPath, ["--check", f], { stdio: "pipe" });
    }
  });

  it("app.js has no firstFocusable ReferenceError, no stale Al+(Fe.currentTime||0), and exposes __xuper hooks", () => {
    const appJs = fs.readFileSync(path.join(UI_DIR, "js", "app.js"), "utf8");
    assert.equal(appJs.includes("firstFocusable"), false, "firstFocusable should be removed");
    assert.equal(appJs.includes("Al+(Fe.currentTime||0)"), false, "stale Al+(Fe.currentTime||0) should be replaced with Yl()");
    for (const sym of ["seekRelay:", "syncRelayState:", "togglePlayPause:", "exitPlayer:", "stopPlayback:", "_clearUlTimer", "Al>0?40e3:25e3"]) {
      assert.ok(appJs.includes(sym), `missing ${sym} in app.js`);
    }
  });

  it("desktop-patches.css removes Home Salir button, enforces hidden toolbar buttons, mini-player hide, and fullscreen cursor none", () => {
    const css = fs.readFileSync(path.join(UI_DIR, "css", "desktop-patches.css"), "utf8");
    assert.equal(css.includes(".desktop-global-quit-button"), false, "floating Home quit button styles should be removed");
    assert.match(css, /\.desktop-settings-quit-btn\s*\{/);
    assert.match(css, /\.desktop-quit-overlay\.is-open\s*\{/);
    assert.match(css, /\.desktop-player-tools:not\(\.is-visible\)\s+\.desktop-tool-button/);
    assert.match(css, /#screen-player\.is-mini\s+\.desktop-player-tools\s*\{\s*display:\s*none\s*!important/);
    assert.match(css, /dpb-controls-hidden[\s\S]*?cursor:\s*none\s*!important/);
  });

  it("desktop-compat.js platformBack does not dispatch Escape", () => {
    const compat = fs.readFileSync(path.join(UI_DIR, "js", "desktop-compat.js"), "utf8");
    assert.equal(compat.includes('new KeyboardEvent("keydown", { key: "Escape"'), false);
    assert.ok(compat.includes("quitApp"));
  });

  it("service/proxy.js uses Buffer.from instead of deprecated new Buffer", () => {
    const proxySrc = fs.readFileSync(path.join(SERVICE_DIR, "proxy.js"), "utf8");
    assert.equal(/\bnew\s+Buffer\s*\(/.test(proxySrc), false, "new Buffer should not exist in proxy.js");
  });

  it("main.js and preload.js wire fullscreen-changed IPC and clean relaunch shutdown", () => {
    const mainSrc = fs.readFileSync(path.join(APP_DIR, "main.js"), "utf8");
    const preloadSrc = fs.readFileSync(path.join(APP_DIR, "preload.js"), "utf8");
    assert.ok(mainSrc.includes("enter-full-screen"));
    assert.ok(mainSrc.includes("leave-full-screen"));
    assert.ok(mainSrc.includes("xuper:window:fullscreen-changed"));
    assert.match(mainSrc, /ipcMain\.handle\("xuper:app:relaunch"[\s\S]*?desktopService\.shutdown/);
    assert.ok(preloadSrc.includes("onFullscreenChange"));
  });
});

// ---------------------------------------------------------------------------
// 2. Real FFmpeg-static + proxy.js + ffmpeg-relay.js + service/index.js tests
// ---------------------------------------------------------------------------
describe("Streaming backend integration (proxy + ffmpeg-relay + service/index)", () => {
  let tmpDir;
  let tsFile;
  let mediaSrv;
  let mediaUrl;
  let proxy;
  let relay;
  let serviceMod;
  const TEST_SERVICE_PORT = 18915;
  const TEST_RELAY_PORT = 18795;

  before(async () => {
    assert.ok(fs.existsSync(FFMPEG), "ffmpeg-static binary missing at " + FFMPEG);
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xupertv-qa-"));
    tsFile = path.join(tmpDir, "sample.ts");

    // Generate a real 10s H.264 + AAC MPEG-TS clip with 1s GOP for fast accurate seeks
    execFileSync(FFMPEG, [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc=duration=10:size=320x180:rate=25",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=10",
      "-c:v", "libx264", "-preset", "ultrafast", "-g", "25", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-ar", "48000", "-ac", "2", "-b:a", "96k",
      "-f", "mpegts", tsFile
    ], { stdio: "pipe", windowsHide: true });

    const tsSize = fs.statSync(tsFile).size;
    assert.ok(tsSize > 20000, "generated sample.ts too small");

    // Serve sample.ts locally with HTTP Range support
    mediaSrv = http.createServer((req, res) => {
      if (req.url !== "/sample.ts") {
        res.writeHead(404); res.end(); return;
      }
      const range = req.headers.range;
      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(range);
        const start = m && m[1] ? Number(m[1]) : 0;
        const end = m && m[2] ? Math.min(tsSize - 1, Number(m[2])) : tsSize - 1;
        res.writeHead(206, {
          "Content-Type": "video/mp2t",
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes ${start}-${end}/${tsSize}`,
          "Content-Length": end - start + 1
        });
        fs.createReadStream(tsFile, { start, end }).pipe(res);
      } else {
        res.writeHead(200, {
          "Content-Type": "video/mp2t",
          "Accept-Ranges": "bytes",
          "Content-Length": tsSize
        });
        fs.createReadStream(tsFile).pipe(res);
      }
    });
    await new Promise((r) => mediaSrv.listen(0, "127.0.0.1", r));
    mediaUrl = `http://127.0.0.1:${mediaSrv.address().port}/sample.ts`;

    // Isolate environment before loading service modules
    process.env.XUPER_USERDATA_DIR = tmpDir;
    process.env.XUPER_SERVICE_PORT = String(TEST_SERVICE_PORT);
    process.env.XUPER_RELAY_PORT = String(TEST_RELAY_PORT);
    process.env.XUPER_FFMPEG_PATH = FFMPEG;

    serviceMod = require(path.join(SERVICE_DIR, "index.js"));
    proxy = require(path.join(SERVICE_DIR, "proxy.js"));
    relay = require(path.join(SERVICE_DIR, "ffmpeg-relay.js"));

    await new Promise((resolve, reject) => proxy.start((err) => err ? reject(err) : resolve()));
    await waitForHttp(`http://127.0.0.1:${TEST_SERVICE_PORT}/ping?q=%7B%7D`);
    await waitForHttp(`http://127.0.0.1:${TEST_RELAY_PORT}/abort`);
  });

  after(async () => {
    try { serviceMod && serviceMod.shutdown && serviceMod.shutdown(); } catch (_) {}
    try { relay && relay.stop && relay.stop(); } catch (_) {}
    try { proxy && proxy.killActiveStreams && proxy.killActiveStreams(); } catch (_) {}
    if (mediaSrv) {
      try { mediaSrv.closeAllConnections && mediaSrv.closeAllConnections(); } catch (_) {}
      await new Promise((r) => mediaSrv.close(r));
    }
    // Give killed ffmpeg child processes a moment to exit before temp cleanup
    await new Promise((r) => setTimeout(r, 250));
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  });

  it("proxy.hasToken and relay.hasSession work and evict FIFO cleanly", () => {
    const tok = proxy.add(mediaUrl, {}, 10, "127.0.0.1", []);
    assert.equal(proxy.hasToken(tok), true);
    assert.equal(proxy.hasToken("deadbeefdeadbeefdeadbeef"), false);

    const ids = [];
    for (let i = 0; i < 28; i++) {
      const u = relay.register({ url: mediaUrl, headers: {} }, { container: "mp4" });
      const m = /\/s\/([0-9a-f]+)\.mp4$/.exec(u);
      assert.ok(m);
      ids.push(m[1]);
    }
    assert.equal(relay.hasSession(ids[0]), false, "oldest session should be evicted");
    assert.equal(relay.hasSession(ids[ids.length - 1]), true, "newest session should remain");
  });

  it("ffmpeg-relay streams valid fMP4 and seek start=5 produces substantially shorter output than start=0", async () => {
    const tok = proxy.add(mediaUrl, {}, 10, "127.0.0.1", []);
    const proxyUrl = `${proxy.baseUrl()}/media/${tok}/stream.ts`;
    const baseRelayUrl = relay.register({ url: mediaUrl, headers: {} }, { proxyUrl, container: "mp4" });

    const r0 = await httpGetBuffer(baseRelayUrl);
    assert.equal(r0.status, 200);
    assert.ok(r0.body.length > 5000);
    assert.ok(r0.body.slice(0, 64).includes(Buffer.from("ftyp")), "expected ftyp box in start=0 output");
    assert.ok(r0.body.includes(Buffer.from("moov")), "expected moov box in start=0 output");
    const d0 = getMp4DurationSec(r0.body, tmpDir, "out0.mp4");

    const r5 = await httpGetBuffer(`${baseRelayUrl}?start=5`);
    assert.equal(r5.status, 200);
    assert.ok(r5.body.slice(0, 64).includes(Buffer.from("ftyp")), "expected ftyp box in start=5 output");
    const d5 = getMp4DurationSec(r5.body, tmpDir, "out5.mp4");

    const r5aac = await httpGetBuffer(`${baseRelayUrl}?start=5&aac=1`);
    assert.equal(r5aac.status, 200);
    assert.ok(r5aac.body.slice(0, 64).includes(Buffer.from("ftyp")), "expected ftyp box in start=5&aac=1 output");
    const d5aac = getMp4DurationSec(r5aac.body, tmpDir, "out5aac.mp4");

    const r5h264 = await httpGetBuffer(`${baseRelayUrl}?start=5&h264=1`);
    assert.equal(r5h264.status, 200);
    assert.ok(r5h264.body.slice(0, 64).includes(Buffer.from("ftyp")), "expected ftyp box in start=5&h264=1 output");
    const d5h264 = getMp4DurationSec(r5h264.body, tmpDir, "out5h264.mp4");

    assert.ok(d0 >= 8.0, `expected start=0 duration >= 8s, got ${d0}`);
    assert.ok(d5 <= 6.8 && d5 >= 2.0, `expected start=5 duration ~5s, got ${d5}`);
    assert.ok(d5aac <= 6.8 && d5aac >= 2.0, `expected start=5&aac=1 duration ~5s, got ${d5aac}`);
    assert.ok(d5h264 <= 6.8 && d5h264 >= 2.0, `expected start=5&h264=1 duration ~5s, got ${d5h264}`);
    assert.ok(d5 < d0 - 2.5, `seek should be meaningfully shorter than full stream (${d5} vs ${d0})`);

    // Repeat start=5 seeks 6 times back-to-back to verify proxy socket-destroy race is gone
    for (let i = 0; i < 6; i++) {
      const rr = await httpGetBuffer(`${baseRelayUrl}?start=5&_r=${i}`, 5000);
      assert.equal(rr.status, 200);
      assert.ok(rr.body.slice(0, 64).includes(Buffer.from("ftyp")), `repeat seek #${i} missing ftyp`);
    }

    // Ensure no stuck ffmpeg process remains after HTTP responses finish
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(relay.state().running, false, "relay should not report a running process after finish");
  });

  it("service/index /ping works and /liveTs delivers >10KB MPEG-TS without premature kill on req close", async () => {
    const ping = await httpGetBuffer(`http://127.0.0.1:${TEST_SERVICE_PORT}/ping?q=%7B%7D`);
    assert.equal(ping.status, 200);
    assert.equal(JSON.parse(ping.body.toString("utf8")).returnValue, true);

    const live = await httpGetPartial(
      `http://127.0.0.1:${TEST_SERVICE_PORT}/liveTs?src=${encodeURIComponent(mediaUrl)}`,
      16384
    );
    assert.equal(live.status, 200);
    assert.ok(live.body.length >= 16384, `expected >= 16KB from /liveTs, got ${live.body.length}`);
    assert.equal(live.body[0], 0x47, "MPEG-TS stream should start with sync byte 0x47");
  });

  it("service/index resolve cache key differentiates playbackMode, quality, and audioTrack", () => {
    const idxSrc = fs.readFileSync(path.join(SERVICE_DIR, "index.js"), "utf8");
    const m = /_ck="rv:[^;]+;/.exec(idxSrc);
    assert.ok(m, "resolve cache key expression not found");
    const expr = m[0];
    assert.ok(expr.includes("n.playbackMode"), "cache key must include playbackMode");
    assert.ok(expr.includes("n.forceRelay"), "cache key must include forceRelay");
    assert.ok(expr.includes("n.quality"), "cache key must include quality");
    assert.ok(expr.includes("n.audioTrack"), "cache key must include audioTrack");
    assert.ok(expr.includes("n.trackIndex"), "cache key must include trackIndex");
    assert.ok(expr.includes("n.container"), "cache key must include container");
    assert.ok(idxSrc.includes("proxy.hasToken"), "cache hit must validate proxy token");
    assert.ok(idxSrc.includes("relay.hasSession"), "cache hit must validate relay session");
  });

  it("service/index exposes /sportsEvents and /sportsChannels HTTP endpoints", async () => {
    const chRes = await httpGetJson("http://127.0.0.1:18915/sportsChannels?q=" + encodeURIComponent(JSON.stringify({ limit: 15 })));
    assert.equal(chRes.status, 200);
    assert.equal(chRes.json.returnValue, true);
    assert.ok(Array.isArray(chRes.json.channels) && chRes.json.channels.length > 0);
    assert.ok(chRes.json.total > 50);

    const evRes = await httpGetJson("http://127.0.0.1:18915/sportsEvents?q=" + encodeURIComponent(JSON.stringify({ sport: "nba" })));
    assert.equal(evRes.status, 200);
    assert.equal(evRes.json.returnValue, true);
    assert.ok(Array.isArray(evRes.json.events));
    assert.ok(evRes.json.counts && typeof evRes.json.counts.all === "number");
  });

  it("sports channels return real Magis HD + direct streams (no dead hosts) and play HTTP 200 #EXTM3U via /resolveLive", async () => {
    const sports = require(path.join(SERVICE_DIR, "sports.js"));
    const chRes = await httpGetJson("http://127.0.0.1:18915/sportsChannels?q=" + encodeURIComponent(JSON.stringify({ limit: 200, forceRefresh: true })));
    assert.equal(chRes.status, 200);
    assert.equal(chRes.json.returnValue, true);
    const list = chRes.json.channels || [];
    assert.ok(list.length >= 100, "should aggregate >= 100 sports channels");
    for (const ch of list) {
      if (ch.streamUrl) {
        assert.equal(sports.DEAD_HOST_RE.test(ch.streamUrl), false, "blacklisted dead host leaked: " + ch.streamUrl);
      }
    }

    const magisCh = list.find((c) => c.source === "magis" && c.channelCode);
    assert.ok(magisCh, "should include real authenticated Magis HD sports channels");

    // Helper to fetch raw text from proxyPath
    const fetchText = (u) => new Promise((resolve, reject) => {
      const req = http.get(u, { timeout: 8000 }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (d) => { if (body.length < 4096) body += d; });
        res.on("end", () => resolve({ status: res.statusCode, body }));
      });
      req.on("error", reject);
      req.on("timeout", () => req.destroy(new Error("timeout")));
    });

    const rlMagis = await httpGetJson("http://127.0.0.1:18915/resolveLive?q=" + encodeURIComponent(JSON.stringify({ channelCode: magisCh.channelCode, name: magisCh.name })));
    assert.equal(rlMagis.status, 200);
    assert.equal(rlMagis.json.returnValue, true, "Magis resolveLive should succeed for " + magisCh.name);
    assert.ok(rlMagis.json.proxyPath, "proxyPath must be returned");
    const m3uMagis = await fetchText(rlMagis.json.proxyPath);
    assert.equal(m3uMagis.status, 200, "Magis proxy stream must return HTTP 200");
    assert.ok(m3uMagis.body.includes("#EXTM3U"), "Magis proxy stream must return valid #EXTM3U");

    // Direct streamUrl with default browser User-Agent header through proxy.js
    const rlDirect = await httpGetJson("http://127.0.0.1:18915/resolveLive?q=" + encodeURIComponent(JSON.stringify({
      streamUrl: "https://s2.bufaloweb.com/bufalo9/index.m3u8",
      name: "Dsports 1"
    })));
    assert.equal(rlDirect.status, 200);
    assert.equal(rlDirect.json.returnValue, true);
    const m3uDirect = await fetchText(rlDirect.json.proxyPath);
    assert.equal(m3uDirect.status, 200, "Direct Dsports proxy stream must return HTTP 200");
    assert.ok(m3uDirect.body.includes("#EXTM3U"), "Direct Dsports proxy stream must return valid #EXTM3U");
    // Also verify /liveTs?copyVideo=1 works without re-encoding video
    const sampleMp4 = path.join(os.tmpdir(), "xupertv-qa-copyv.mp4");
    if (!fs.existsSync(sampleMp4)) {
      spawnSync(FFMPEG_PATH, ["-y", "-f", "lavfi", "-i", "testsrc=size=160x90:rate=10:duration=2", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", sampleMp4], { stdio: "ignore", timeout: 15000 });
    }
    const copyVSrv = http.createServer((_req, res) => {
      const st = fs.statSync(sampleMp4);
      res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": st.size });
      fs.createReadStream(sampleMp4).pipe(res);
    });
    await new Promise((r) => copyVSrv.listen(0, "127.0.0.1", r));
    try {
      const copyVPort = copyVSrv.address().port;
      const copyVBytes = await new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        const req = http.get(`http://127.0.0.1:${TEST_SERVICE_PORT}/liveTs?copyVideo=1&src=${encodeURIComponent(`http://127.0.0.1:${copyVPort}/s.mp4`)}`, (res) => {
          assert.equal(res.statusCode, 200);
          res.on("data", (c) => {
            chunks.push(c);
            total += c.length;
            if (total >= 8192) { req.destroy(); resolve(Buffer.concat(chunks)); }
          });
          res.on("end", () => resolve(Buffer.concat(chunks)));
        });
        req.on("error", (err) => total >= 8192 ? resolve(Buffer.concat(chunks)) : reject(err));
        setTimeout(() => { req.destroy(); resolve(Buffer.concat(chunks)); }, 7000);
      });
      assert.ok(copyVBytes.length >= 1880, `/liveTs?copyVideo=1 returned only ${copyVBytes.length} bytes`);
      assert.equal(copyVBytes[0], 0x47, "/liveTs?copyVideo=1 output must start with MPEG-TS sync byte 0x47");
    } finally {
      copyVSrv.closeAllConnections && copyVSrv.closeAllConnections();
      await new Promise((r) => copyVSrv.close(r));
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Simulated DOM / VM tests for intercept, media leaks, and desktop-controls
// ---------------------------------------------------------------------------
function makeClassList(onChange) {
  const set = new Set();
  const notify = () => { if (onChange) onChange(); };
  return {
    add(...names) {
      let changed = false;
      names.forEach((n) => { if (n && !set.has(n)) { set.add(n); changed = true; } });
      if (changed) notify();
    },
    remove(...names) {
      let changed = false;
      names.forEach((n) => { if (set.delete(n)) changed = true; });
      if (changed) notify();
    },
    contains(n) { return set.has(n); },
    toggle(n, force) {
      const had = set.has(n);
      const want = force === undefined ? !had : !!force;
      if (want) set.add(n); else set.delete(n);
      if (want !== had) notify();
      return want;
    },
    toString() { return [...set].join(" "); }
  };
}

function makeFakeElement(tag, id, ownerDoc) {
  const listeners = new Map();
  const attrs = new Map();
  const el = {
    tagName: String(tag || "div").toUpperCase(),
    id: id || "",
    className: "",
    textContent: "",
    innerHTML: "",
    value: "",
    style: {},
    dataset: {},
    children: [],
    parentNode: null,
    disabled: false,
    title: "",
    type: "",
    get firstChild() { return el.children[0] || null; },
    classList: makeClassList(() => {
      if (ownerDoc && ownerDoc._notifyObservers) ownerDoc._notifyObservers(el);
    }),
    setAttribute(k, v) { attrs.set(String(k).toLowerCase(), String(v)); },
    getAttribute(k) { return attrs.has(String(k).toLowerCase()) ? attrs.get(String(k).toLowerCase()) : null; },
    removeAttribute(k) { attrs.delete(String(k).toLowerCase()); },
    appendChild(child) {
      child.parentNode = el;
      el.children.push(child);
      if (child.id && ownerDoc) ownerDoc._register(child);
      return child;
    },
    insertBefore(child, ref) {
      child.parentNode = el;
      const idx = el.children.indexOf(ref);
      if (idx >= 0) el.children.splice(idx, 0, child);
      else el.children.push(child);
      if (child.id && ownerDoc) ownerDoc._register(child);
      return child;
    },
    removeChild(child) {
      const idx = el.children.indexOf(child);
      if (idx >= 0) el.children.splice(idx, 1);
      child.parentNode = null;
      return child;
    },
    addEventListener(type, fn, opts) {
      const key = String(type);
      if (!listeners.has(key)) listeners.set(key, []);
      listeners.get(key).push({ fn, capture: opts === true || !!(opts && opts.capture) });
    },
    removeEventListener(type, fn) {
      const key = String(type);
      const arr = listeners.get(key);
      if (!arr) return;
      listeners.set(key, arr.filter((x) => x.fn !== fn));
    },
    listenerCount(type) {
      return (listeners.get(String(type)) || []).length;
    },
    dispatchEvent(ev) {
      ev.target = ev.target || el;
      let stopped = false;
      ev.preventDefault = ev.preventDefault || (() => {});
      ev.stopPropagation = () => { stopped = true; };
      ev.stopImmediatePropagation = () => { stopped = true; };
      const list = [...(listeners.get(String(ev.type)) || [])];
      for (const h of list) {
        h.fn.call(el, ev);
        if (stopped) break;
      }
      return !stopped;
    },
    click() { el.dispatchEvent({ type: "click" }); },
    focus() {},
    blur() {},
    contains(other) {
      if (other === el) return true;
      return el.children.some((c) => c.contains && c.contains(other));
    },
    getBoundingClientRect() { return { left: 0, top: 0, width: 1000, height: 10 }; },
    querySelector(sel) { return el.querySelectorAll(sel)[0] || null; },
    querySelectorAll(sel) {
      const res = [];
      const walk = (node) => {
        for (const c of node.children || []) {
          if (matchesSimpleSelector(c, sel)) res.push(c);
          walk(c);
        }
      };
      walk(el);
      return res;
    }
  };
  return el;
}

function matchesSimpleSelector(el, sel) {
  if (!sel) return false;
  if (sel.startsWith("#")) return el.id === sel.slice(1);
  if (sel.startsWith(".")) return el.classList.contains(sel.slice(1)) || String(el.className || "").split(/\s+/).includes(sel.slice(1));
  return el.tagName === sel.toUpperCase();
}

function createFakeBrowserEnv() {
  const byId = new Map();
  const observers = [];
  const docListeners = new Map();
  const winListeners = new Map();
  let nextTimerId = 1;
  const timers = new Map();
  let fakeNow = 1_000_000;

  const doc = {
    readyState: "complete",
    fullscreenElement: null,
    activeElement: null,
    _register(el) { if (el.id) byId.set(el.id, el); },
    _notifyObservers(target) {
      for (const obs of observers) {
        if (obs.target === target) obs.cb([{ target, type: "attributes" }]);
      }
    },
    body: null,
    documentElement: null,
    createElement(tag) { return makeFakeElement(tag, "", doc); },
    getElementById(id) { return byId.get(id) || null; },
    querySelector(sel) {
      if (sel.startsWith("#")) return byId.get(sel.slice(1)) || null;
      return doc.body.querySelector(sel);
    },
    querySelectorAll(sel) { return doc.body.querySelectorAll(sel); },
    addEventListener(type, fn, opts) {
      const k = String(type);
      if (!docListeners.has(k)) docListeners.set(k, []);
      docListeners.get(k).push({ fn, capture: opts === true || !!(opts && opts.capture) });
    },
    removeEventListener(type, fn) {
      const arr = docListeners.get(String(type));
      if (arr) docListeners.set(String(type), arr.filter((x) => x.fn !== fn));
    },
    dispatchEvent(ev) {
      ev.target = ev.target || doc.body;
      ev.preventDefault = ev.preventDefault || (() => {});
      ev.stopPropagation = ev.stopPropagation || (() => {});
      ev.stopImmediatePropagation = ev.stopImmediatePropagation || (() => {});
      for (const h of [...(docListeners.get(String(ev.type)) || [])]) h.fn.call(doc, ev);
    }
  };
  doc.documentElement = makeFakeElement("html", "", doc);
  doc.body = makeFakeElement("body", "", doc);
  doc.documentElement.appendChild(doc.body);

  class FakeElement {}
  class FakeHTMLMediaElement extends FakeElement {}
  class FakeHTMLSourceElement extends FakeElement {}
  class FakeHTMLVideoElement extends FakeHTMLMediaElement {}

  const nativeSrcCalls = [];
  let nativeLoadCalls = 0;
  let backingSrc = "";
  Object.defineProperty(FakeHTMLMediaElement.prototype, "src", {
    configurable: true,
    enumerable: true,
    get() { return backingSrc; },
    set(v) { backingSrc = String(v); nativeSrcCalls.push(backingSrc); }
  });
  FakeHTMLMediaElement.prototype.load = function () { nativeLoadCalls++; };
  FakeHTMLMediaElement.prototype.play = function () { return Promise.resolve(); };
  FakeHTMLMediaElement.prototype.pause = function () {};
  FakeElement.prototype.setAttribute = function (k, v) { this._attrs = this._attrs || new Map(); this._attrs.set(String(k).toLowerCase(), String(v)); };
  FakeElement.prototype.getAttribute = function (k) { return (this._attrs && this._attrs.has(String(k).toLowerCase())) ? this._attrs.get(String(k).toLowerCase()) : null; };
  FakeElement.prototype.removeAttribute = function (k) { this._attrs && this._attrs.delete(String(k).toLowerCase()); };

  const mkEl = (tag, id, cls) => {
    const el = makeFakeElement(tag, id, doc);
    if (cls) { el.className = cls; cls.split(/\s+/).forEach((c) => el.classList.add(c)); }
    doc._register(el);
    return el;
  };

  // Build minimal player DOM required by desktop-controls.js
  const appRoot = mkEl("div", "app", "");
  const home = mkEl("section", "screen-home", "screen is-active");
  const settings = mkEl("section", "screen-settings", "screen");
  const screenPlayer = mkEl("section", "screen-player", "screen");
  const stage = mkEl("div", "player-stage", "player-stage");
  const video = mkEl("video", "player-video", "player-video");
  video.paused = false;
  video.muted = false;
  video.volume = 1;
  video.playbackRate = 1;
  video.readyState = 4;
  video.videoWidth = 1920;
  video.videoHeight = 1080;
  video.duration = Infinity;
  video.currentTime = 0;
  video.buffered = { length: 0, start: () => 0, end: () => 0 };
  video.textTracks = [];
  video.pause = () => { video.paused = true; video.dispatchEvent({ type: "pause" }); };
  video.play = () => { video.paused = false; video.dispatchEvent({ type: "play" }); return Promise.resolve(); };
  video.load = () => { nativeLoadCalls++; };

  const statusEl = mkEl("div", "player-status", "player-status");
  const subEl = mkEl("div", "player-subtitles", "player-subtitles");
  const topTools = mkEl("div", "top-tools", "desktop-player-tools");
  const toolsDropdown = mkEl("div", "desktop-tools-dropdown", "desktop-tools-dropdown");
  const toolsMenuBtn = mkEl("button", "desktop-tools-menu-btn", "desktop-tool-button desktop-tool-secondary");
  const toolsMenu = mkEl("div", "desktop-tools-menu", "desktop-tools-menu");
  const fixBtn = mkEl("button", "desktop-fix-video", "desktop-tool-button");
  const aspectBtn = mkEl("button", "desktop-aspect", "desktop-tool-button");
  const castBtn = mkEl("button", "desktop-cast-open", "desktop-tool-button");
  const fsBtn = mkEl("button", "desktop-fullscreen", "desktop-tool-button");
  toolsMenu.appendChild(aspectBtn); toolsMenu.appendChild(fixBtn); toolsMenu.appendChild(castBtn);
  toolsDropdown.appendChild(toolsMenuBtn); toolsDropdown.appendChild(toolsMenu);
  topTools.appendChild(toolsDropdown); topTools.appendChild(fsBtn);

  const liveBar = mkEl("div", "player-infobar", "player-infobar");
  const vodBar = mkEl("div", "player-vod-infobar", "player-vod-infobar");
  const seekbar = mkEl("div", "vod-seekbar", "vod-seekbar");
  const seekBuf = mkEl("div", "vod-seek-buffered", "vod-seek-buffered");
  const seekProg = mkEl("div", "vod-seek-progress", "vod-seek-progress");
  const seekThumb = mkEl("div", "vod-seek-thumb", "vod-seek-thumb");
  seekbar.appendChild(seekBuf); seekbar.appendChild(seekProg); seekbar.appendChild(seekThumb);
  const curTime = mkEl("span", "vod-time-current", "vod-time-current"); curTime.textContent = "00:00:00";
  const totTime = mkEl("span", "vod-time-total", "vod-time-total"); totTime.textContent = "01:00:00";
  const bottomRow = mkEl("div", "vod-bottom-row", "vod-bottom-row");
  const titleEl = mkEl("div", "vod-infobar-title", "vod-infobar-title"); titleEl.textContent = "Test Movie";
  bottomRow.appendChild(titleEl);
  vodBar.appendChild(curTime); vodBar.appendChild(seekbar); vodBar.appendChild(totTime); vodBar.appendChild(bottomRow);

  screenPlayer.appendChild(stage);
  screenPlayer.appendChild(video);
  screenPlayer.appendChild(statusEl);
  screenPlayer.appendChild(subEl);
  screenPlayer.appendChild(topTools);
  screenPlayer.appendChild(liveBar);
  screenPlayer.appendChild(vodBar);
  appRoot.appendChild(home);
  appRoot.appendChild(settings);
  appRoot.appendChild(screenPlayer);
  doc.body.appendChild(appRoot);

  // Override innerHTML parsing on controls container so #dpb-exit etc. exist as elements
  const origCreate = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    const el = origCreate(tag);
    let rawHtml = "";
    Object.defineProperty(el, "innerHTML", {
      configurable: true,
      get() { return rawHtml; },
      set(val) {
        rawHtml = String(val || "");
        if (el.id === "desktop-catalog-overlay") {
          for (const cid of [
            "dcat-count", "dcat-tabs", "dcat-body", "dcat-grid", "dcat-page-info",
            "dcat-sort", "dcat-search", "dcat-prev", "dcat-next", "dcat-more",
            "dcat-close", "dcat-ep-drawer", "dcat-ep-back", "dcat-ep-title",
            "dcat-ep-seasons", "dcat-ep-list"
          ]) {
            el.appendChild(mkEl("div", cid, ""));
          }
        }
        if (el.id === "dpb-native-controls") {
          for (const [cid, ccls] of [
            ["dpb-back", "dpb-btn"],
            ["dpb-play", "dpb-btn dpb-play"],
            ["dpb-fwd", "dpb-btn"],
            ["dpb-subs", "dpb-btn dpb-subs"],
            ["dpb-speed", "dpb-btn dpb-speed"],
            ["dpb-speed-menu", "dpb-speed-menu"],
            ["dpb-quality", "dpb-btn dpb-quality"],
            ["dpb-mute", "dpb-btn dpb-mute"],
            ["dpb-vol", "dpb-vol"]
          ]) {
            const c = mkEl("button", cid, ccls);
            el.appendChild(c);
          }
        }
      }
    });
    return el;
  };

  let fsState = false;
  let fsCallback = null;
  const quitCalls = [];
  const win = {
    document: doc,
    location: { search: "" },
    navigator: { userAgent: "Mozilla/5.0" },
    console,
    URL,
    WeakMap,
    Set,
    Map,
    Date: class FakeDate extends Date { static now() { return fakeNow; } },
    KeyboardEvent: class FakeKeyboardEvent { constructor(type, init = {}) { this.type = type; Object.assign(this, init); } },
    CustomEvent: class FakeCustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    Element: FakeElement,
    HTMLMediaElement: FakeHTMLMediaElement,
    HTMLSourceElement: FakeHTMLSourceElement,
    HTMLVideoElement: FakeHTMLVideoElement,
    MutationObserver: class FakeMutationObserver {
      constructor(cb) { this.cb = cb; }
      observe(target) { observers.push({ target, cb: this.cb }); }
      disconnect() {}
    },
    localStorage: {
      _m: new Map(),
      getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
      setItem(k, v) { this._m.set(k, String(v)); }
    },
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timers.set(id, { fn, at: fakeNow + (ms || 0), interval: false });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    setInterval(fn, ms) {
      const id = nextTimerId++;
      timers.set(id, { fn, at: fakeNow + (ms || 0), interval: true, ms: ms || 0 });
      return id;
    },
    clearInterval(id) { timers.delete(id); },
    fetch: () => Promise.resolve({ json: () => Promise.resolve({ returnValue: true, sources: [] }) }),
    addEventListener(type, fn, opts) {
      const k = String(type);
      if (!winListeners.has(k)) winListeners.set(k, []);
      winListeners.get(k).push({ fn, capture: opts === true || !!(opts && opts.capture) });
    },
    removeEventListener(type, fn) {
      const arr = winListeners.get(String(type));
      if (arr) winListeners.set(String(type), arr.filter((x) => x.fn !== fn));
    },
    dispatchEvent(ev) {
      ev.target = ev.target || win;
      let stopped = false;
      ev.preventDefault = ev.preventDefault || (() => {});
      ev.stopPropagation = () => { stopped = true; };
      ev.stopImmediatePropagation = () => { stopped = true; };
      for (const h of [...(winListeners.get(String(ev.type)) || [])]) {
        h.fn.call(win, ev);
        if (stopped) break;
      }
    },
    xuperDesktopInfo: {
      platform: "windows",
      toggleFullscreen: async () => { fsState = !fsState; return fsState; },
      getFullscreenState: async () => fsState,
      onFullscreenChange: (cb) => { fsCallback = cb; return () => { fsCallback = null; }; },
      quitApp: async () => { quitCalls.push(Date.now()); },
      getVideoProfile: async () => ({ active: "nvidia", saved: "nvidia" }),
      setVideoProfile: async (p) => ({ ok: true, active: "nvidia", saved: p.profile, needsRestart: p.profile !== "nvidia" })
    },
    close() { quitCalls.push(Date.now()); }
  };
  win.window = win;

  const advanceTime = (ms) => {
    const end = fakeNow + ms;
    let safety = 0;
    while (safety++ < 100) {
      let earliest = null;
      for (const [id, t] of timers.entries()) {
        if (t.at <= end && !t.interval && (!earliest || t.at < earliest.t.at)) {
          earliest = { id, t };
        }
      }
      if (!earliest) break;
      fakeNow = earliest.t.at;
      timers.delete(earliest.id);
      earliest.t.fn();
    }
    fakeNow = end;
  };

  return {
    win, doc, screenPlayer, video, vodBar, liveBar, topTools, seekbar, statusEl, fsBtn,
    FakeHTMLMediaElement, nativeSrcCalls,
    getNativeLoadCalls: () => nativeLoadCalls,
    triggerElectronFullscreen: (on) => { fsState = !!on; fsCallback && fsCallback(!!on); },
    advanceTime,
    timers
  };
}

describe("UI / VM behavior tests (intercept, media, desktop-controls)", () => {
  it("desktop-video-intercept blocks duplicate load() immediately after setting relay src", () => {
    const env = createFakeBrowserEnv();
    const code = fs.readFileSync(path.join(UI_DIR, "js", "desktop-video-intercept.js"), "utf8");
    vm.runInNewContext(code, env.win);

    const fakeVideo = new env.FakeHTMLMediaElement();
    fakeVideo.src = "http://127.0.0.1:8795/s/abcdef1234567890.mp4?start=300";
    fakeVideo.load(); // duplicate immediate load() should be skipped!
    assert.equal(env.nativeSrcCalls.length, 1, "native src setter should be called once");
    assert.equal(env.getNativeLoadCalls(), 0, "duplicate immediate load() on relay URL must be suppressed");
    assert.equal(env.win.__xuperDesktopPlayback.title, "Test Movie", "should use active DOM title instead of hardcoded string");
  });

  it("desktop-media removes error listener on stop() to prevent leaks on MPEG-TS switches", () => {
    const env = createFakeBrowserEnv();
    env.win.mpegts = {
      Events: { ERROR: "error" },
      isSupported: () => true,
      createPlayer: () => ({
        on() {}, attachMediaElement() {}, load() {},
        play() { return Promise.resolve(); },
        pause() {}, unload() {}, detachMediaElement() {}, destroy() {}
      })
    };
    const code = fs.readFileSync(path.join(UI_DIR, "js", "desktop-media.js"), "utf8");
    vm.runInNewContext(code, env.win);

    const beforeCount = env.video.listenerCount("error");
    for (let i = 0; i < 6; i++) {
      env.win.XuperDesktopMedia.load(env.video, `http://example.com/ch${i}.ts`, { isLive: true });
      assert.equal(env.video.listenerCount("error"), beforeCount + 1, "should have exactly one error listener while loaded");
      env.win.XuperDesktopMedia.stop(env.video);
      assert.equal(env.video.listenerCount("error"), beforeCount, "error listener must be removed on stop()");
    }
  });

  it("desktop-controls hides Salir in fullscreen & active player, auto-hides toolbar, resets hoveringBar, seeks without pause loop, and delegates exit/keys", async () => {
    const env = createFakeBrowserEnv();
    const xuperCalls = { seekRelay: [], togglePlayPause: 0, exitPlayer: 0, syncRelayState: [] };
    env.win.__xuper = {
      seekRelay: (sec) => { xuperCalls.seekRelay.push(sec); return true; },
      syncRelayState: (u) => { xuperCalls.syncRelayState.push(u); },
      togglePlayPause: () => { xuperCalls.togglePlayPause++; env.video.paused = !env.video.paused; },
      exitPlayer: () => { xuperCalls.exitPlayer++; env.screenPlayer.classList.remove("is-active"); return true; },
      stopPlayback: () => {}
    };

    const code = fs.readFileSync(path.join(UI_DIR, "js", "desktop-controls.js"), "utf8");
    vm.runInNewContext(code, env.win);

    const quitBtn = env.doc.getElementById("desktop-global-quit");
    assert.equal(quitBtn, null, "floating Home quit button must NOT be mounted");
    const quitModal = env.doc.getElementById("desktop-quit-modal");
    assert.ok(quitModal, "custom themed quit modal should be mounted");
    assert.equal(quitModal.classList.contains("is-open"), false, "quit modal starts closed");

    // Enter fullscreen via Electron event (e.g. F11)
    env.triggerElectronFullscreen(true);
    assert.equal(env.doc.body.classList.contains("xuper-window-fullscreen"), true);
    assert.equal(env.fsBtn.textContent, "✕ Salir pantalla completa");

    // Exit fullscreen
    env.triggerElectronFullscreen(false);
    assert.equal(env.doc.body.classList.contains("xuper-window-fullscreen"), false);

    // Activate player with Modo Fluido relay URL
    env.video.__xtRawSrc = "http://127.0.0.1:8795/s/abcdef1234567890.mp4?start=308";
    env.video.src = env.video.__xtRawSrc;
    env.vodBar.classList.add("is-active");
    env.screenPlayer.classList.add("is-active");

    // Auto-hide removes BOTH dpb-mouse-visible and is-visible, hides topTools, adds dpb-controls-hidden
    env.screenPlayer.dispatchEvent({ type: "mousemove" });
    assert.equal(env.vodBar.classList.contains("dpb-mouse-visible"), true);
    assert.equal(env.topTools.classList.contains("is-visible"), true);
    env.advanceTime(3700);
    assert.equal(env.vodBar.classList.contains("dpb-mouse-visible"), false);
    assert.equal(env.vodBar.classList.contains("is-visible"), false);
    assert.equal(env.topTools.classList.contains("is-visible"), false);
    assert.equal(env.screenPlayer.classList.contains("dpb-controls-hidden"), true);

    // Regression: hoveringBar must reset when leaving screen-player without mouseleave
    env.vodBar.dispatchEvent({ type: "mouseenter" });
    env.screenPlayer.classList.remove("is-active");
    env.screenPlayer.classList.add("is-active");
    env.screenPlayer.dispatchEvent({ type: "mousemove" });
    env.advanceTime(3700);
    assert.equal(env.vodBar.classList.contains("is-visible"), false, "controls must still auto-hide after re-entering player");

    // Mini-player state toggle does not leave stale classes
    env.screenPlayer.classList.add("is-mini");
    env.screenPlayer.classList.remove("is-mini");

    // Pause -> seek to 1500s -> play: must delegate to __xuper.seekRelay(1500) and NOT bounce back to 308s!
    env.video.paused = true;
    env.seekbar.dispatchEvent({ type: "mousedown", clientX: 1500 / 3600 * 1000 });
    env.win.dispatchEvent({ type: "mouseup", clientX: 1500 / 3600 * 1000 });
    env.advanceTime(400);
    assert.deepEqual(xuperCalls.seekRelay, [1500], "should seek directly to 1500s via __xuper.seekRelay");

    // Space key toggles play/pause via bridge without 450ms snap-back seek
    env.win.dispatchEvent({ type: "keydown", key: " " });
    assert.equal(xuperCalls.togglePlayPause, 1);
    env.advanceTime(600);
    assert.deepEqual(xuperCalls.seekRelay, [1500], "no rogue 450ms resume seek should fire");

    // J / L keys work in Modo Fluido (video.duration === Infinity)
    env.video.__xtRawSrc = "http://127.0.0.1:8795/s/abcdef1234567890.mp4?start=1500";
    env.video.currentTime = 0;
    env.win.dispatchEvent({ type: "keydown", key: "l" });
    env.advanceTime(400);
    assert.equal(xuperCalls.seekRelay[xuperCalls.seekRelay.length - 1], 1510, "L key should seek +10s in relay mode");

    // [ / ] speed keys preserve dropdown chevron and update playbackRate in relay mode
    env.win.dispatchEvent({ type: "keydown", key: "]" });
    assert.equal(env.video.playbackRate, 1.25);
    assert.ok(env.doc.getElementById("dpb-speed").textContent.includes("▾"));

    // seeked event clears status overlay
    env.statusEl.textContent = "Buscando 00:25:00…";
    env.statusEl.classList.add("is-active");
    env.video.seeking = false;
    env.video.dispatchEvent({ type: "seeked" });
    assert.equal(env.statusEl.classList.contains("is-active"), false);
    assert.equal(env.statusEl.textContent, "");

    // Exit button is now unified top-left (#dpb-exit directly in #screen-player)
    const topBackBtn = env.doc.getElementById("dpb-exit");
    assert.ok(topBackBtn, "unified top-left #dpb-exit should exist");
    assert.equal(env.doc.getElementById("dpb-live-exit"), null, "duplicate #dpb-live-exit should be removed");
    assert.equal(topBackBtn.parentNode, env.screenPlayer, "#dpb-exit should live directly inside #screen-player");

    // Options dropdown menu opens, stays open, and closes on player exit
    const menuBtn = env.doc.getElementById("desktop-tools-menu-btn");
    const menuEl = env.doc.getElementById("desktop-tools-menu");
    menuBtn.click();
    assert.equal(menuEl.classList.contains("is-open"), true, "options menu should open");
    env.advanceTime(3700);
    assert.equal(env.topTools.classList.contains("is-visible"), true, "toolbar must stay visible while options menu is open");

    // Subscreen back button (#desktop-screen-back) visibility
    const screenBack = env.doc.getElementById("desktop-screen-back");
    assert.ok(screenBack, "#desktop-screen-back should be mounted");
    assert.equal(screenBack.classList.contains("is-hidden"), true, "hidden inside active player");

    // Exit button calls window.__xuper.exitPlayer() and closes options menu
    topBackBtn.click();
    assert.equal(xuperCalls.exitPlayer, 1, "#dpb-exit must delegate to __xuper.exitPlayer");
    assert.equal(menuEl.classList.contains("is-open"), false, "options menu should close on player exit");

    // Verify holdAudioWhileLoading NEVER auto-mutes on loadstart / seeking / waiting / seekbar drag
    assert.equal(env.video.muted, false, "video must start unmuted by default");
    env.video.dispatchEvent({ type: "loadstart" });
    env.video.dispatchEvent({ type: "seeking" });
    env.video.dispatchEvent({ type: "waiting" });
    assert.equal(env.video.muted, false, "loadstart/seeking/waiting must NEVER auto-mute video");

    // Instant in-buffer seek in relay mode avoids calling __xuper.seekRelay
    env.screenPlayer.classList.add("is-active");
    const beforeRelayCalls = xuperCalls.seekRelay.length;
    env.video.__xtRawSrc = "http://127.0.0.1:8795/s/abcdef1234567890.mp4?start=1500";
    env.video.currentTime = 0;
    env.video.buffered = { length: 1, start: () => 0, end: () => 120 };
    env.win.dispatchEvent({ type: "keydown", key: "l" });
    assert.equal(xuperCalls.seekRelay.length, beforeRelayCalls, "in-buffer seek must NOT respawn FFmpeg");
    assert.equal(env.video.currentTime, 10, "in-buffer +10s seek jumps video.currentTime directly");
    assert.equal(env.video.muted, false, "in-buffer seek must keep video unmuted");
    env.video.buffered = { length: 0, start: () => 0, end: () => 0 };
    env.screenPlayer.classList.remove("is-active");

    // Opening catalog overlay stops background live preview audio
    let stopPreviewCalls = 0;
    env.win.__xuper.stopLivePreview = () => { stopPreviewCalls++; };
    // Opening and closing catalog overlay
    const catOverlay = env.doc.getElementById("desktop-catalog-overlay");
    env.doc.getElementById("desktop-catalog-fab").click();
    assert.equal(catOverlay.classList.contains("is-open"), true);
    assert.ok(stopPreviewCalls >= 1, "openCatalog must stop background live preview audio");
    env.doc.getElementById("dcat-close").click();
    assert.equal(catOverlay.classList.contains("is-open"), false);

    // Opening Deportivos hub stops background live preview audio
    const sportsStub = env.doc.createElement("div");
    sportsStub.id = "desktop-sports-overlay";
    sportsStub._loadSportsData = () => {};
    sportsStub._hasData = () => true;
    env.doc._register(sportsStub);
    const prevStop = stopPreviewCalls;
    env.win.__xuperOpenSports();
    assert.equal(stopPreviewCalls, prevStop + 1, "openSportsHub must stop background live preview audio");
    assert.equal(sportsStub.classList.contains("is-open"), true);
    env.win.__xuperCloseSports();
    assert.equal(sportsStub.classList.contains("is-open"), false);

    // Exiting a live sports channel returns directly to DEPORTIVOS overlay (preserving state)
    env.screenPlayer.classList.add("is-active");
    env.win.__xuperSetReturnToSports(true);
    const stopBeforeExit = stopPreviewCalls;
    env.screenPlayer.classList.remove("is-active");
    assert.equal(sportsStub.classList.contains("is-open"), true, "exiting sports channel MUST reopen DEPORTIVOS");
    assert.ok(stopPreviewCalls > stopBeforeExit, "returning to DEPORTIVOS stops background preview audio");
    env.win.__xuperCloseSports();

    // Live volume pill (#dpb-live-volume-wrap) lives directly inside .desktop-player-tools (outside options menu)
    const liveVolWrap = env.doc.getElementById("dpb-live-volume-wrap");
    const liveMuteEl = env.doc.getElementById("dpb-live-mute");
    const liveVolEl = env.doc.getElementById("dpb-live-vol");
    assert.ok(liveVolWrap && liveMuteEl && liveVolEl, "live volume controls must exist");
    assert.equal(liveVolWrap.parentNode, env.topTools, "live volume pill must be directly in .desktop-player-tools");
    env.screenPlayer.classList.add("is-active");
    liveMuteEl.click();
    assert.equal(env.video.muted, true, "live mute button toggles muted");
    liveMuteEl.click();
    assert.equal(env.video.muted, false, "live mute button toggles unmuted");
    liveVolEl.value = "40";
    liveVolEl.dispatchEvent({ type: "input" });
    assert.equal(env.video.volume, 0.4, "live volume slider adjusts video.volume");
    assert.equal(env.doc.getElementById("dpb-vol").value, "40", "VOD volume slider stays synced");

    // Regression: Live volume MUST stay visible even after #player-infobar loses .is-active (4s auto-hide)
    // and even if #vod-infobar-title has stale text from a previous movie!
    env.video.__xtRawSrc = "http://127.0.0.1:8915/media/live123/stream.m3u8";
    env.video.src = env.video.__xtRawSrc;
    env.video.duration = Infinity;
    env.vodBar.classList.remove("is-active");
    env.screenPlayer.classList.remove("is-vod");
    const staleLiveBar = env.doc.getElementById("player-infobar");
    if (staleLiveBar) staleLiveBar.classList.remove("is-active");
    const staleTitle = env.doc.getElementById("vod-infobar-title");
    if (staleTitle) staleTitle.textContent = "Película anterior";
    env.win.__xuper.state = { playerMode: "live" };
    env.screenPlayer.dispatchEvent({ type: "mousemove" });
    assert.notEqual(liveVolWrap.style.display, "none", "live volume pill MUST remain visible after liveBar auto-hide");
    delete env.win.__xuper.state;
    if (staleTitle) staleTitle.textContent = "";

    env.video.volume = 1;
    env.screenPlayer.classList.remove("is-active");

    // Explicit mute shortcut M toggles muted cleanly
    env.screenPlayer.classList.add("is-active");
    env.win.dispatchEvent({ type: "keydown", key: "m" });
    assert.equal(env.video.muted, true, "explicit M shortcut should mute");
    env.win.dispatchEvent({ type: "keydown", key: "m" });
    assert.equal(env.video.muted, false, "second M shortcut should unmute");
  });

  it("frontend cleanup removes TV-only settings, restores #home-notify, and suppresses player-mode-hint", () => {
    const appJs = fs.readFileSync(path.join(UI_DIR, "js", "app.js"), "utf8");
    const css = fs.readFileSync(path.join(UI_DIR, "css", "desktop-patches.css"), "utf8");
    const html = fs.readFileSync(path.join(UI_DIR, "index.html"), "utf8");

    const yMatch = /Y=\[[\s\S]*?\],Z=/.exec(appJs);
    assert.ok(yMatch, "Settings array Y must exist");
    assert.ok(yMatch[0].includes('id:"profile"') && yMatch[0].includes('id:"history"'), "keep profile=0 and history=1");
    assert.equal(yMatch[0].includes('id:"share"'), false, "remove TV-only share option");
    assert.equal(yMatch[0].includes('id:"feedback"'), false, "remove TV-only feedback option");
    assert.equal(yMatch[0].includes('id:"about"'), false, "remove TV-only about option");
    assert.ok(appJs.includes("function ls(){return;"), "TV mode hint banner ls() must be disabled");
    assert.equal(appJs.includes("AMARILLO"), false, "TV remote color hints should be updated for PC");

    assert.equal(css.includes(".desktop-global-quit-button"), false, "floating Home Salir removed");
    assert.match(css, /#home-notify\s*\{[\s\S]*?right:\s*60px\s*!important;/);
    assert.match(css, /\.desktop-tools-menu\.is-open\s*\{\s*display:\s*flex;/);
    assert.ok(html.includes('id="desktop-tools-menu-btn"'));
    assert.ok(html.includes('id="desktop-tools-menu"'));
    assert.equal(html.includes("home-port-credit"), false, "floating home-port-credit should be removed");
  });

  it("desktop-media HLS error handler caps broken HTTP 500 level and reloads healthy level", () => {
    const env = createFakeBrowserEnv();
    const hlsEvents = {};
    let startLoadCalls = 0;
    const fakeHls = {
      levels: [
        { width: 640, height: 360, bitrate: 800000 },
        { width: 1280, height: 720, bitrate: 2000000 },
        { width: 1920, height: 1080, bitrate: 5000000 }
      ],
      currentLevel: 2,
      nextLevel: -1,
      loadLevel: -1,
      autoLevelCapping: -1,
      on(ev, fn) { hlsEvents[ev] = fn; },
      attachMedia() {},
      loadSource() {},
      startLoad() { startLoadCalls++; },
      recoverMediaError() {},
      destroy() {}
    };
    function FakeHls() { return fakeHls; }
    FakeHls.isSupported = () => true;
    FakeHls.Events = { ERROR: "hlsError", MANIFEST_PARSED: "manifestParsed", LEVEL_SWITCHED: "levelSwitched" };
    FakeHls.ErrorTypes = { NETWORK_ERROR: "networkError", MEDIA_ERROR: "mediaError" };
    env.win.Hls = FakeHls;

    const code = fs.readFileSync(path.join(UI_DIR, "js", "desktop-media.js"), "utf8");
    vm.runInNewContext(code, env.win);

    env.win.XuperDesktopMedia.load(env.video, "http://example.com/live/master.m3u8", { isHls: true, isLive: true });
    // Trigger HTTP 500 on level 2 (1080p)
    hlsEvents.hlsError("hlsError", {
      type: "networkError",
      details: "levelLoadError",
      fatal: true,
      level: 2,
      response: { code: 500 }
    });
    assert.equal(fakeHls.autoLevelCapping, 1, "should cap autoLevelCapping down to healthy 720p level 1");
    assert.equal(fakeHls.nextLevel, 1, "should switch nextLevel to healthy level 1");
    assert.equal(fakeHls.loadLevel, 1, "should switch loadLevel to healthy level 1");
    assert.equal(startLoadCalls, 1, "should call hls.startLoad() to recover immediately");
  });
});

// ---------------------------------------------------------------------------
// 4. Update disable, M3U quoted-comma parser, circular CDN failover & Kids filter
// ---------------------------------------------------------------------------
describe("v2.6.1 / v3.1.0 / v3.1.141 improvements & update popup removal", () => {
  it("update popup is permanently disabled across package.json, updater.js, and app.js", async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(APP_DIR, "package.json"), "utf8"));
    assert.equal(pkg.pcVersion, "3.1.8");

    const updater = require(path.join(SERVICE_DIR, "updater.js"));
    const res = await new Promise((resolve, reject) => {
      updater.checkUpdate("2.1.0", (err, val) => err ? reject(err) : resolve(val));
    });
    assert.equal(res.updateAvailable, false);
    assert.equal(res.disabled, true);
    assert.equal(res.currentVersion, "3.1.8");

    const appJs = fs.readFileSync(path.join(UI_DIR, "js", "app.js"), "utf8");
    assert.equal(appJs.includes("try{on(!0)}catch"), false, "boot auto update check must be removed");
    assert.ok(appJs.includes("function Ya(e){return;"), "Ya() dialog opener must return immediately");
    assert.ok(appJs.includes('Qa("Versión actualizada (v"+e+" PC)")'));
  });

  it("M3U EXTINF parsers handle quoted commas inside attributes and commas in channel names", () => {
    const sample = [
      "#EXTM3U",
      '#EXTINF:-1 tvg-logo="https://a/b.png" http-user-agent="Mozilla/5.0 (KHTML, like Gecko) Chrome/120" group-title="Deportes",ESPN 2, HD',
      "http://example.com/espn2.m3u8"
    ].join("\n");

    const liveFallback = require(path.join(SERVICE_DIR, "live-fallback.js"));
    const tigre = require(path.join(SERVICE_DIR, "tigre-argentina.js"));

    if (typeof liveFallback.parseM3u === "function") {
      const r1 = liveFallback.parseM3u(sample);
      assert.equal(r1[0].name, "ESPN 2, HD");
    } else {
      const lfSrc = fs.readFileSync(path.join(SERVICE_DIR, "live-fallback.js"), "utf8");
      assert.ok(lfSrc.includes("inQuote"), "live-fallback.js must track quotes when finding EXTINF comma");
    }
    if (typeof tigre.parseM3u === "function") {
      const r2 = tigre.parseM3u(sample);
      assert.equal(r2[0].name, "ESPN 2, HD");
    } else {
      const taSrc = fs.readFileSync(path.join(SERVICE_DIR, "tigre-argentina.js"), "utf8");
      assert.ok(taSrc.includes("inQuote"), "tigre-argentina.js must track quotes when finding EXTINF comma");
    }
    const magisSrc = fs.readFileSync(path.join(SERVICE_DIR, "magis.js"), "utf8");
    assert.ok(magisSrc.includes('for(var _q="",i=-1,_ci=8'), "magis.js must track quotes when finding EXTINF comma");
  });

  it("proxy.js performs circular CDN rotation on HTTP 503 and 403 for live streams", async () => {
    let primaryStatus = 503;
    let backupStatus = 200;
    const primarySrv = http.createServer((_req, res) => {
      res.writeHead(primaryStatus, { "Content-Type": "text/plain" });
      res.end("PRIMARY_" + primaryStatus);
    });
    const backupSrv = http.createServer((_req, res) => {
      res.writeHead(backupStatus, { "Content-Type": "text/plain" });
      res.end("BACKUP_" + backupStatus);
    });
    await new Promise((r) => primarySrv.listen(0, "127.0.0.1", r));
    await new Promise((r) => backupSrv.listen(0, "127.0.0.1", r));
    const pUrl = `http://127.0.0.1:${primarySrv.address().port}/live.ts`;
    const bUrl = `http://127.0.0.1:${backupSrv.address().port}/live.ts`;

    const px = require(path.join(SERVICE_DIR, "proxy.js"));
    await new Promise((resolve, reject) => px.start((err) => err ? reject(err) : resolve()));
    const tok = px.add(pUrl, {}, 0, "127.0.0.1", [bUrl], true, false);
    const proxyUrl = `${px.baseUrl()}/media/${tok}/stream.ts`;

    try {
      // Primary 503 -> rotates to backup 200
      const r1 = await httpGetBuffer(proxyUrl, 5000);
      assert.equal(r1.status, 200);
      assert.equal(r1.body.toString("utf8"), "BACKUP_200");

      // Now backup returns 503 and primary recovered (200) -> rotates circularly back to primary!
      primaryStatus = 200;
      backupStatus = 503;
      const r2 = await httpGetBuffer(proxyUrl, 5000);
      assert.equal(r2.status, 200);
      assert.equal(r2.body.toString("utf8"), "PRIMARY_200");

      // Primary 403 on live -> rotates to backup 200
      primaryStatus = 403;
      backupStatus = 200;
      const r3 = await httpGetBuffer(proxyUrl, 5000);
      assert.equal(r3.status, 200);
      assert.equal(r3.body.toString("utf8"), "BACKUP_200");
    } finally {
      primarySrv.closeAllConnections && primarySrv.closeAllConnections();
      backupSrv.closeAllConnections && backupSrv.closeAllConnections();
      await new Promise((r) => primarySrv.close(r));
      await new Promise((r) => backupSrv.close(r));
      px.close();
    }
  });

  it("moviezone.isSafeForKids filters adult titles/ratings and live channel search/poster rescue are wired", () => {
    const mz = require(path.join(SERVICE_DIR, "moviezone.js"));
    assert.equal(mz.isSafeForKids({ title: "Toy Story 4", genres: ["Animación", "Familia"] }), true);
    assert.equal(mz.isSafeForKids({ title: "Película XXX Sin Censura", genres: ["Adultos"] }), false);
    assert.equal(mz.isSafeForKids({ title: "Terror Urbano", rating: "TV-MA" }), false);
    assert.equal(mz.isSafeForKids({ title: "Hentai OVA", genres: ["Anime"] }), false);

    const mzSrc = fs.readFileSync(path.join(SERVICE_DIR, "moviezone.js"), "utf8");
    assert.ok(mzSrc.includes("No disponible temporalmente (sin señal de video activa)"));

    const appJs = fs.readFileSync(path.join(UI_DIR, "js", "app.js"), "utf8");
    assert.ok(appJs.includes('k.addEventListener("click"'), "search toolbar button must have direct click handler");
    assert.ok(appJs.includes('i.addEventListener("click"'), "Limpiar button must have direct click handler");
    assert.ok(appJs.includes("var _first=_ks[0];ee.channel=_first"), "Enter in search should play first matching channel");

    const ctrlSrc = fs.readFileSync(path.join(UI_DIR, "js", "desktop-controls.js"), "utf8");
    assert.ok(ctrlSrc.includes('fbApplied'), "broken poster rescue must guard against infinite error loops");
    assert.ok(ctrlSrc.includes("No disponible temporalmente:"));

    const css = fs.readFileSync(path.join(UI_DIR, "css", "desktop-patches.css"), "utf8");
    assert.match(css, /#screen-player\.is-active\s+\.desktop-tool-button[\s\S]*?backdrop-filter:\s*none\s*!important/);
  });
});

describe("SpiderMonkey TV rebrand, unified Obsidian Blue popups, Home Salir cleanup & DEPORTIVOS hub", () => {
  it("service/sports normalizes ESPN team & tournament events, loads local sports channels, and matches broadcasts", () => {
    const sports = require(path.join(SERVICE_DIR, "sports.js"));
    assert.ok(Array.isArray(sports.SPORT_CATALOG) && sports.SPORT_CATALOG.length >= 8);

    const soccerEvents = sports.normalizeEspnPayload(sports.SPORT_CATALOG[0], {
      leagues: [{ abbreviation: "ENG.1" }],
      events: [
        {
          id: "e1",
          name: "Chelsea vs Arsenal",
          shortName: "CHE @ ARS",
          date: "2026-12-20T18:00Z",
          competitions: [{
            id: "c1",
            status: { type: { state: "in", shortDetail: "67'" } },
            broadcasts: [{ names: ["ESPN"] }],
            geoBroadcasts: [{ media: { shortName: "ESPN 2" } }],
            competitors: [
              { homeAway: "home", score: "2", team: { shortDisplayName: "Arsenal", logo: "https://x/ars.png" } },
              { homeAway: "away", score: "1", team: { shortDisplayName: "Chelsea", logo: "https://x/che.png" } }
            ]
          }]
        },
        {
          id: "e2",
          name: "Finished Match",
          date: "2026-12-20T12:00Z",
          competitions: [{
            id: "c2",
            status: { type: { state: "post", shortDetail: "FT" } },
            competitors: [
              { homeAway: "home", score: "3", team: { shortDisplayName: "Real Madrid" } },
              { homeAway: "away", score: "0", team: { shortDisplayName: "Sevilla" } }
            ]
          }]
        }
      ]
    });
    assert.equal(soccerEvents.length, 2);
    assert.equal(soccerEvents[0].state, "live");
    assert.equal(soccerEvents[0].home.name, "Arsenal");
    assert.equal(soccerEvents[0].away.score, "1");
    assert.deepEqual(soccerEvents[0].broadcasts, ["ESPN", "ESPN 2"]);
    assert.equal(soccerEvents[1].state, "finished");

    const tennisMeta = sports.SPORT_CATALOG.find((s) => s.id === "tennis");
    const tennisEvents = sports.normalizeEspnPayload(tennisMeta, {
      events: [{
        id: "t1",
        name: "ATP Finals",
        groupings: [{
          grouping: { displayName: "Final" },
          competitions: [{
            id: "tc1",
            status: { type: { state: "pre", shortDetail: "18:00" } },
            competitors: [
              { athlete: { displayName: "Carlos Alcaraz", flag: { href: "https://x/esp.png" } } },
              { athlete: { displayName: "Jannik Sinner", flag: { href: "https://x/ita.png" } } }
            ]
          }]
        }]
      }]
    });
    assert.equal(tennisEvents.length, 1);
    assert.equal(tennisEvents[0].state, "upcoming");
    assert.equal(tennisEvents[0].away.name, "Carlos Alcaraz");

    const backup = sports.loadBackupSportsChannels();
    assert.ok(backup.length > 50, "local fb_iptv_sports.json should provide >50 sports channels");

    const matched = sports.matchChannelsForEvent(
      { broadcasts: ["Fox", "ESPN", "NBA"] },
      [
        { channelCode: "c1", name: "Random News", streamUrl: "http://a/1.m3u8", source: "iptv" },
        { channelCode: "c2", name: "Fox Sports 1 HD", streamUrl: "http://a/2.m3u8", source: "argentina" },
        { channelCode: "c3", name: "ESPN Premium", streamUrl: "http://a/3.m3u8", source: "argentina" },
        { channelCode: "cyx_NBA", name: "NBA FHD", streamUrl: "", source: "magis" }
      ]
    );
    assert.equal(matched.length, 3);
    assert.equal(matched[0].name, "Fox Sports 1 HD");
    assert.equal(matched[1].name, "ESPN Premium");
    assert.equal(matched[2].name, "NBA FHD");
    assert.equal(matched[2].channelCode, "cyx_NBA", "must match Magis channelCode-only channels");

    // Verify background TV audio stop & latency optimizations in app.js / ffmpeg-relay.js
    const appJs = fs.readFileSync(path.join(UI_DIR, "js", "app.js"), "utf8");
    assert.ok(appJs.includes('("home"!==e||0!==ee.tab)&&Ha()'), "qt() must stop preview on leaving Home");
    assert.ok(appJs.includes("(Oe||gl(),Ha(),ee.playerMode=e"), "ps() must stop preview for VOD too");
    assert.ok(appJs.includes("stopLivePreview:Ha"), "__xuper must expose stopLivePreview");
    assert.ok(appJs.includes("window.XuperDesktopMedia.stop(Sa)"), "Ha() must stop XuperDesktopMedia on Sa");
    assert.ok(appJs.includes("a>18e4||Fe.ended||Fe.readyState<2"), "pause resume window should be 3 min");

    const relaySrc = fs.readFileSync(path.join(SERVICE_DIR, "ffmpeg-relay.js"), "utf8");
    assert.ok(relaySrc.includes("+fastseek"), "ffmpeg-relay should enable +fastseek");
    assert.ok(relaySrc.includes('"120000"'), "ffmpeg-relay should use 120ms frag_duration");
  });

  it("DEPORTIVOS tab & playLiveChannel are wired cleanly in app.js and desktop-controls.js", () => {
    const appJs = fs.readFileSync(path.join(UI_DIR, "js", "app.js"), "utf8");
    assert.ok(appJs.includes('{label:"DEPORTIVOS",page:-1,icon:"sports",action:"sports"}'));
    assert.ok(appJs.includes('1===Q[s].page&&e.appendChild(a("div","tabs-group","Explorar"))'));
    assert.ok(appJs.includes("window.__xuperOpenSports"));
    assert.ok(appJs.includes("playLiveChannel:function(ch)"));
    assert.ok(appJs.includes("SPIDERMONKEY TV"));

    const ctrlSrc = fs.readFileSync(path.join(UI_DIR, "js", "desktop-controls.js"), "utf8");
    assert.ok(ctrlSrc.includes('overlay.id = "desktop-sports-overlay"'));
    assert.ok(ctrlSrc.includes("Buscar equipo, liga o canal..."));
    assert.ok(ctrlSrc.includes('id="dsports-events-grid"'));
    assert.ok(ctrlSrc.includes('id="dsports-channels-grid"'));
    assert.ok(ctrlSrc.includes("window.__xuperOpenSports = openSportsHub"));
    const html = fs.readFileSync(path.join(UI_DIR, "index.html"), "utf8");
    assert.equal(html.includes('id="desktop-fix-video"'), false, "manual Reparar vídeo button should be removed");
    assert.ok(ctrlSrc.includes("Optimizando imagen a H.264 automáticamente"), "auto codec repair message present");
    assert.ok(ctrlSrc.includes("code === 3 || code === 4"), "auto codec repair triggers on decode/src error");
    assert.ok(ctrlSrc.includes("hasStartOffset ? 7500 : 4500"), "auto codec repair uses faster 4.5s/7.5s timeout");
    assert.equal(ctrlSrc.includes("Number(v.currentTime || 0) > 0"), false, "auto repair must rescue audio-only black-screen streams too");

    assert.ok(ctrlSrc.includes('id = "desktop-settings-quit"'));
  });

  it("main.js, preload.js, and CSS enforce custom Obsidian Electric Blue popups & zero legacy reds in desktop-patches.css", () => {
    const mainSrc = fs.readFileSync(path.join(APP_DIR, "main.js"), "utf8");
    const preloadSrc = fs.readFileSync(path.join(APP_DIR, "preload.js"), "utf8");
    assert.ok(mainSrc.includes('send("xuper:app:confirm-quit")'));
    assert.ok(mainSrc.includes('ipcMain.handle("xuper:app:confirm-quit-ok"'));
    assert.ok(mainSrc.includes('title: "SpiderMonkey TV"'));
    assert.ok(preloadSrc.includes("confirmQuit:"));
    assert.ok(preloadSrc.includes("onConfirmQuit:"));

    const themeCss = fs.readFileSync(path.join(UI_DIR, "css", "disney-theme.css"), "utf8");
    for (const sel of [
      ".dialog-addons-box",
      ".dialog-url-kb-box",
      ".dialog-playsettings-box",
      ".dialog-update-box",
      ".season-popup",
      ".catalog-filter-dialog",
      ".pc-favorite-confirm",
      ".toast"
    ]) {
      assert.ok(themeCss.includes(sel), "disney-theme.css must theme " + sel);
    }

    const patchCss = fs.readFileSync(path.join(UI_DIR, "css", "desktop-patches.css"), "utf8");
    assert.equal(/#(?:9b171e|e50914|d21525)/i.test(patchCss), false, "desktop-patches.css must have zero legacy red overrides");
    assert.ok(patchCss.includes(".welcome-spidermonkey-svg"));
  });

  it("SpiderMonkey TV rebrand, animated SpiderMonkey+TV SVG splash, and valid PNG/ICO assets exist", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(APP_DIR, "package.json"), "utf8"));
    assert.equal(pkg.productName, "SpiderMonkey TV");
    assert.equal(pkg.name, "xupertv-3196-pc", "keep package name to preserve %APPDATA% user data");

    const html = fs.readFileSync(path.join(UI_DIR, "index.html"), "utf8");
    assert.ok(html.includes("<title>SpiderMonkey TV</title>"));
    assert.ok(html.includes("welcome-spidermonkey-svg"));
    assert.ok(html.includes("sm-web-strand"));
    assert.ok(html.includes("sm-monkey"));
    assert.ok(html.includes("sm-tv"));
    assert.equal(html.includes("welcome-cat-svg"), false, "old cat SVG must be replaced");

    const launcher = fs.readFileSync(path.join(ROOT, "INICIAR SPIDERMONKEY TV.bat"), "utf8");
    assert.ok(launcher.includes("SpiderMonkey TV"));

    for (const [rel, w, h] of [
      ["ui/images/logo-mark.png", 256, 256],
      ["ui/images/icon-large.png", 130, 130],
      ["ui/images/icon.png", 80, 80]
    ]) {
      const b = fs.readFileSync(path.join(APP_DIR, rel));
      assert.equal(b.slice(1, 4).toString("ascii"), "PNG", rel + " must be a valid PNG");
      assert.equal(b.readUInt32BE(16), w, rel + " width");
      assert.equal(b.readUInt32BE(20), h, rel + " height");
    }

    const ico = fs.readFileSync(path.join(APP_DIR, "build", "icon.ico"));
    assert.equal(ico.readUInt16LE(0), 0, "ICO reserved");
    assert.equal(ico.readUInt16LE(2), 1, "ICO type=icon");
    assert.equal(ico.readUInt16LE(4), 6, "ICO should contain 6 sizes");
  });

  it("proxy.js prefetches live HLS segments in parallel into RAM cache, serves HIT, and clears cleanly", async () => {
    const px = require(path.join(SERVICE_DIR, "proxy.js"));
    const segPayload = Buffer.alloc(188 * 12, 0x47);
    let segHits = 0;
    const srv = http.createServer((req, res) => {
      if (req.url === "/live.m3u8") {
        const body = [
          "#EXTM3U",
          "#EXT-X-VERSION:3",
          "#EXT-X-TARGETDURATION:4",
          "#EXTINF:4.000,",
          "seg1.ts",
          "#EXTINF:4.000,",
          "seg2.ts",
          "#EXTINF:4.000,",
          "seg3.ts",
          "#EXTINF:4.000,",
          "seg4.ts"
        ].join("\n") + "\n";
        res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl", "Content-Length": Buffer.byteLength(body) });
        res.end(body);
        return;
      }
      if (/^\/seg[1-4]\.ts$/.test(req.url)) {
        segHits++;
        res.writeHead(200, { "Content-Type": "video/mp2t", "Content-Length": segPayload.length });
        res.end(segPayload);
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const srvPort = srv.address().port;
    await new Promise((resolve, reject) => px.start((err) => (err ? reject(err) : resolve())));
    try {
      const tok = px.add(`http://127.0.0.1:${srvPort}/live.m3u8`, {}, 0, "127.0.0.1", null, true, false);
      const manifestUrl = `${px.baseUrl()}/media/${tok}/stream.m3u8`;
      const manifestRes = await new Promise((resolve, reject) => {
        http.get(manifestUrl, (res) => {
          let b = ""; res.setEncoding("utf8");
          res.on("data", (c) => { b += c; });
          res.on("end", () => resolve({ status: res.statusCode, body: b }));
        }).on("error", reject);
      });
      assert.equal(manifestRes.status, 200);
      const segUrls = manifestRes.body.split(/\r?\n/).filter((l) => /^http:\/\/127\.0\.0\.1:/.test(l));
      assert.equal(segUrls.length, 4);

      // Give parallel prefetcher a brief window to cache the last segments
      await new Promise((r) => setTimeout(r, 150));
      assert.ok(px.cacheStats().items >= 2, "parallel prefetcher should cache live segments in RAM");
      assert.ok(segHits >= 2, "origin server should have received parallel prefetch requests");

      // Fetch the latest segment -> must be served straight from RAM (X-Proxy-Cache: HIT)
      const latestSeg = await new Promise((resolve, reject) => {
        http.get(segUrls[segUrls.length - 1], (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode, cache: res.headers["x-proxy-cache"], buf: Buffer.concat(chunks) }));
        }).on("error", reject);
      });
      assert.equal(latestSeg.status, 200);
      assert.equal(latestSeg.cache, "HIT", "latest live segment must be served from RAM cache");
      assert.equal(latestSeg.buf.length, segPayload.length);

      px.killActiveStreams();
      assert.equal(px.cacheStats().items, 0, "killActiveStreams must flush live segment cache");
    } finally {
      srv.closeAllConnections && srv.closeAllConnections();
      await new Promise((r) => srv.close(r));
      px.close();
    }
  });

  it("anti-freeze streaming config is active across proxy.js, desktop-media.js, and app.js", () => {
    const proxySrc = fs.readFileSync(path.join(SERVICE_DIR, "proxy.js"), "utf8");
    assert.ok(proxySrc.includes("LIVE_PREFETCH_CONCURRENCY = 3"));
    assert.ok(proxySrc.includes("stall mid-stream"), "proxy must abort stalled mid-stream transfers");
    assert.ok(proxySrc.includes("maxSockets: 96"));

    const relaySrc = fs.readFileSync(path.join(SERVICE_DIR, "ffmpeg-relay.js"), "utf8");
    assert.ok(relaySrc.includes('"-seekable","1","-multiple_requests","1"'), "ffmpeg-relay must reuse keep-alive sockets on seeks");
    assert.ok(relaySrc.includes('"120000"'), "ffmpeg-relay should use 120ms frag_duration");

    const mediaSrc = fs.readFileSync(path.join(UI_DIR, "js", "desktop-media.js"), "utf8");
    assert.ok(mediaSrc.includes("progressive: true"));
    assert.ok(mediaSrc.includes("liveSyncDurationCount: 4"));
    assert.ok(mediaSrc.includes("liveMaxLatencyDurationCount: 10"));
    assert.ok(mediaSrc.includes("maxLiveSyncPlaybackRate: 1.05"));
    assert.ok(mediaSrc.includes("fragLoadingTimeOut: 8000"));

    const appJs = fs.readFileSync(path.join(UI_DIR, "js", "app.js"), "utf8");
    assert.ok(appJs.includes("else if(t>Cs+.8)ms=0,Bs(e)"), "live watchdog must reset stall counter on healthy progress");
    assert.ok(appJs.includes("}},e||12e3))}"), "live watchdog default interval should be 12s");
    assert.ok(appJs.includes('e.classList.remove("is-on"),e.textContent=""'), "Vs() must hide Modo Fluido badge");

    const patchCss = fs.readFileSync(path.join(UI_DIR, "css", "desktop-patches.css"), "utf8");
    assert.ok(patchCss.includes("#vod-mode-badge") && patchCss.includes(".psv-mode-help"), "CSS must hide Modo Fluido badge/controls");

    const ctrlSrc = fs.readFileSync(path.join(UI_DIR, "js", "desktop-controls.js"), "utf8");
    assert.ok(ctrlSrc.includes("sm_prefer_h264"), "auto HEVC detection should persist preference");
    assert.ok(ctrlSrc.includes("if (!isSeekableVod())"), "live mode should support instant pause/play");
  });

  it("Deportivos cached reload is instant (<100ms) and Magis movies + series episodes resolve & stream", async () => {
    const sports = require(path.join(SERVICE_DIR, "sports.js"));
    assert.equal(typeof sports.warmCache, "function");
    await sports.getSportsChannels({ limit: 200, forceRefresh: false });
    const t0 = Date.now();
    const cached = await sports.getSportsChannels({ limit: 200, forceRefresh: false });
    const elapsed = Date.now() - t0;
    assert.ok(cached.channels.length >= 100, "cached sports channels should contain >=100 items");
    assert.ok(elapsed < 100, `warm sportsChannels took ${elapsed}ms (expected <100ms)`);

    const magis = require(path.join(SERVICE_DIR, "magis.js"));
    const movHome = await new Promise((res) => magis.home("movies", 1, (e, d) => res(e ? null : d)));
    const mov = movHome && movHome.items && movHome.items[0];
    assert.ok(mov && mov.id, "Magis movies catalog must return items");
    const movRes = await new Promise((res) => magis.resolve(mov.id, null, { quality: "1080", title: mov.title }, (e, d) => res(e ? null : d)));
    assert.ok(movRes && /^https?:\/\//i.test(movRes.url || ""), "Magis movie must resolve to playable HTTP(S) URL");

    const serHome = await new Promise((res) => magis.home("series", 1, (e, d) => res(e ? null : d)));
    const ser = serHome && serHome.items && serHome.items[0];
    assert.ok(ser && ser.id, "Magis series catalog must return items");
    const serDet = await new Promise((res) => magis.detail(ser.id, (e, d) => res(e ? null : d)));
    const ep = serDet && ((serDet.episodes && serDet.episodes[0]) || (serDet.seasons && serDet.seasons[0] && serDet.seasons[0].episodes && serDet.seasons[0].episodes[0]));
    assert.ok(ep && ep.id, "Magis series detail must expose episodes");
    const epRes = await new Promise((res) => magis.resolve(ep.id, ser.id, { quality: "1080", title: ser.title, episodeNumber: ep.number || 1 }, (e, d) => res(e ? null : d)));
    assert.ok(epRes && /^https?:\/\//i.test(epRes.url || ""), "Magis series episode must resolve to playable HTTP(S) URL");
  });
});

// ---------------------------------------------------------------------------
// 6. v3.1.3 Live TV & Deportivos anti-freeze / anti-black-screen regressions
// ---------------------------------------------------------------------------
describe("v3.1.3 live TV & Deportivos anti-freeze / anti-black-screen fixes", () => {
  it("proxy.js retries HLS .ts segments on 503 without rotating to .m3u8 cdnRing, rejects bad cache payloads, and follows prefetch 302s", async () => {
    const px = require(path.join(SERVICE_DIR, "proxy.js"));
    const goodTs = Buffer.alloc(188 * 10, 0x47);
    let seg503Hits = 0;
    let backupManifestHits = 0;
    const srv = http.createServer((req, res) => {
      if (req.url === "/live.m3u8") {
        const body = [
          "#EXTM3U",
          "#EXT-X-VERSION:3",
          "#EXT-X-TARGETDURATION:4",
          "#EXTINF:4.000,",
          "seg_retry.ts",
          "#EXTINF:4.000,",
          "seg_bad.ts",
          "#EXTINF:4.000,",
          "seg_redir.ts"
        ].join("\n") + "\n";
        res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl", "Content-Length": Buffer.byteLength(body) });
        res.end(body);
        return;
      }
      if (req.url === "/backup.m3u8") {
        backupManifestHits++;
        const body = "#EXTM3U\n#EXT-X-TARGETDURATION:4\n";
        res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl", "Content-Length": Buffer.byteLength(body) });
        res.end(body);
        return;
      }
      if (req.url === "/seg_retry.ts") {
        seg503Hits++;
        if (seg503Hits === 1) {
          res.writeHead(503, { "Content-Type": "text/plain" });
          res.end("Service Unavailable");
          return;
        }
        res.writeHead(200, { "Content-Type": "video/mp2t", "Content-Length": goodTs.length });
        res.end(goodTs);
        return;
      }
      if (req.url === "/seg_bad.ts") {
        const fakeHtml = "<!DOCTYPE html><html><body>blocked</body></html>";
        res.writeHead(200, { "Content-Type": "video/mp2t", "Content-Length": Buffer.byteLength(fakeHtml) });
        res.end(fakeHtml);
        return;
      }
      if (req.url === "/seg_redir.ts") {
        res.writeHead(302, { Location: "/real_redir.ts" });
        res.end();
        return;
      }
      if (req.url === "/real_redir.ts") {
        res.writeHead(200, { "Content-Type": "video/mp2t", "Content-Length": goodTs.length });
        res.end(goodTs);
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;
    await new Promise((resolve, reject) => px.start((err) => (err ? reject(err) : resolve())));
    try {
      const tok = px.add(
        `http://127.0.0.1:${port}/live.m3u8`,
        {},
        0,
        "127.0.0.1",
        [`http://127.0.0.1:${port}/backup.m3u8`],
        true,
        false
      );
      const mRes = await httpGetBuffer(`${px.baseUrl()}/media/${tok}/stream.m3u8`, 5000);
      assert.equal(mRes.status, 200);
      const segUrls = mRes.body.toString("utf8").split(/\r?\n/).filter((l) => /^http:\/\/127\.0\.0\.1:/.test(l));
      assert.equal(segUrls.length, 3);

      // Give prefetch time to follow 302 on seg_redir.ts and reject fake HTML on seg_bad.ts
      await new Promise((r) => setTimeout(r, 200));
      const redirRes = await new Promise((resolve, reject) => {
        http.get(segUrls[2], (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode, cache: res.headers["x-proxy-cache"], buf: Buffer.concat(chunks) }));
        }).on("error", reject);
      });
      assert.equal(redirRes.status, 200);
      assert.equal(redirRes.cache, "HIT", "prefetch must follow 302 redirects and cache valid TS");
      assert.equal(redirRes.buf[0], 0x47);

      // seg_bad.ts returned HTML disguised as video/mp2t -> must NOT be served from RAM cache as HIT
      const badRes = await new Promise((resolve, reject) => {
        http.get(segUrls[1], (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode, cache: res.headers["x-proxy-cache"], buf: Buffer.concat(chunks) }));
        }).on("error", reject);
      });
      assert.notEqual(badRes.cache, "HIT", "invalid HTML payload must never be cached in liveSegCache");

      // seg_retry.ts returns 503 once then 200 TS -> must retry SAME URL, never hit backup.m3u8
      const retryRes = await httpGetBuffer(segUrls[0], 5000);
      assert.equal(retryRes.status, 200);
      assert.equal(retryRes.body[0], 0x47, "retried HLS segment must be valid MPEG-TS");
      assert.equal(backupManifestHits, 0, "HLS .ts segment must NEVER rotate to .m3u8 backupUrl");
      assert.ok(seg503Hits >= 2, "proxy must retry the same .ts URL on HTTP 503");
    } finally {
      srv.closeAllConnections && srv.closeAllConnections();
      await new Promise((r) => srv.close(r));
      px.close();
    }
  });

  it("service/index honors force=1 on /resolveLive and enables /liveTs reconnect + copyVideo=1", () => {
    const idxSrc = fs.readFileSync(path.join(SERVICE_DIR, "index.js"), "utf8");
    assert.ok(idxSrc.includes('if(!n.force){_ck=_ckWrite;_cttl=12e4;}'), "/resolveLive must bypass cache when force=1");
    assert.ok(idxSrc.includes('"-reconnect","1","-reconnect_streamed","1"'), "/liveTs must enable HTTP reconnect");
    assert.ok(idxSrc.includes('var _copyV="1"===String(n.copyVideo||"")'), "/liveTs must support copyVideo=1");
  });

  it("desktop-video-intercept detects isLive from #screen-player.is-active without .is-vod and preserves __xtAutoPreferH264", () => {
    const src = fs.readFileSync(path.join(UI_DIR, "js", "desktop-video-intercept.js"), "utf8");
    const env = createFakeBrowserEnv();
    env.screenPlayer.classList.add("is-active");
    env.screenPlayer.classList.remove("is-vod");
    env.win.__xtAutoPreferH264 = true;
    env.win.__xtFixVideoActive = true;
    let lastLoadOpts = null;
    env.win.XuperDesktopMedia = {
      load: (_el, _url, opts) => { lastLoadOpts = opts; },
      stop: () => {}
    };
    vm.runInNewContext(src, env.win);
    const fakeVideo = new env.FakeHTMLMediaElement();
    fakeVideo.src = "http://127.0.0.1:9999/media/abc/stream.m3u8";
    fakeVideo.load();
    assert.ok(lastLoadOpts && lastLoadOpts.isLive === true, "must detect live even when #player-infobar is hidden");
    assert.equal(env.win.__xuperDesktopPlayback.isLive, true);

    env.screenPlayer.classList.remove("is-active");
    fakeVideo.src = "";
    assert.equal(env.win.__xtFixVideoActive, true, "must preserve __xtAutoPreferH264 when clearing src");
  });

  it("desktop-media auto-plays on FRAG_BUFFERED, exposes recoverLive/resumeLive, and falls back to /liveTs on bufferAddCodecError", () => {
    const src = fs.readFileSync(path.join(UI_DIR, "js", "desktop-media.js"), "utf8");
    const env = createFakeBrowserEnv();
    const hlsHandlers = {};
    let playCount = 0;
    let startLoadCalls = 0;
    env.video.paused = true;
    env.video.play = () => { playCount++; env.video.paused = false; return Promise.resolve(); };
    env.win.Hls = function () {
      this.levels = [];
      this.liveSyncPosition = 20;
      this.on = (ev, fn) => { hlsHandlers[ev] = fn; };
      this.attachMedia = () => {};
      this.loadSource = () => {};
      this.startLoad = () => { startLoadCalls++; };
      this.recoverMediaError = () => {};
      this.destroy = () => {};
    };
    env.win.Hls.isSupported = () => true;
    env.win.Hls.Events = {
      ERROR: "hlsError",
      MANIFEST_PARSED: "manifestParsed",
      LEVEL_SWITCHED: "levelSwitched",
      LEVEL_LOADED: "levelLoaded",
      FRAG_BUFFERED: "fragBuffered"
    };
    env.win.Hls.ErrorTypes = { NETWORK_ERROR: "networkError", MEDIA_ERROR: "mediaError" };

    let mpegtsUrl = "";
    env.win.mpegts = {
      isSupported: () => true,
      Events: { ERROR: "error" },
      createPlayer: (cfg) => {
        mpegtsUrl = cfg.url;
        return { on: () => {}, attachMediaElement: () => {}, load: () => {}, play: () => Promise.resolve(), pause: () => {}, unload: () => {}, detachMediaElement: () => {}, destroy: () => {} };
      }
    };

    vm.runInNewContext(src, env.win);
    assert.equal(typeof env.win.XuperDesktopMedia.recoverLive, "function");
    assert.equal(typeof env.win.XuperDesktopMedia.resumeLive, "function");

    env.win.XuperDesktopMedia.load(env.video, "http://127.0.0.1:9999/media/tok/live.m3u8", { isHls: true, isLive: true });
    // FRAG_BUFFERED auto-plays when not user-paused
    env.video.paused = true;
    env.video.__xtUserPaused = false;
    hlsHandlers.fragBuffered();
    assert.ok(playCount >= 1, "FRAG_BUFFERED must auto-play when not user-paused");

    // resumeLive snaps to liveSyncPosition and calls startLoad
    env.video.currentTime = 5;
    env.win.XuperDesktopMedia.resumeLive(env.video);
    assert.equal(env.video.currentTime, 20, "resumeLive must snap to liveSyncPosition when behind live edge");
    assert.ok(startLoadCalls >= 1);

    // bufferAddCodecError for MP2 audio triggers /liveTs?copyVideo=1 fallback
    hlsHandlers.hlsError("hlsError", {
      fatal: true,
      type: "mediaError",
      details: "bufferAddCodecError",
      err: { message: "mp2 audio codec not supported" }
    });
    assert.ok(/\/liveTs\?src=/.test(mpegtsUrl) && /copyVideo=1/.test(mpegtsUrl), "audio-only codec error should fallback to /liveTs?copyVideo=1, got: " + mpegtsUrl);
    env.win.XuperDesktopMedia.stop(env.video);
  });

  it("desktop-controls never hijacks live .m3u8 to /fix, ignores single-click pause in live, and app.js clears Vr on live play", () => {
    const ctrlSrc = fs.readFileSync(path.join(UI_DIR, "js", "desktop-controls.js"), "utf8");
    const env = createFakeBrowserEnv();
    let livePausedState = null;
    let resumeLiveCalls = 0;
    env.win.__xuper = {
      setLiveUserPaused: (v) => { livePausedState = v; },
      exitPlayer: () => true,
      stopPlayback: () => {}
    };
    env.win.XuperDesktopMedia = {
      resumeLive: () => { resumeLiveCalls++; env.video.paused = false; },
      stop: () => {}
    };
    vm.runInNewContext(ctrlSrc, env.win);

    // Put player in live mode with .m3u8
    env.screenPlayer.classList.add("is-active");
    env.screenPlayer.classList.remove("is-vod");
    env.video.__xtRawSrc = "http://127.0.0.1:8915/media/tok/live.m3u8";
    env.video.src = env.video.__xtRawSrc;
    env.video.videoWidth = 0;
    env.video.paused = false;
    env.video.dispatchEvent({ type: "loadstart" });
    env.advanceTime(8000);
    assert.equal(env.video.__xtRawSrc, "http://127.0.0.1:8915/media/tok/live.m3u8", "live .m3u8 must NEVER be rewritten to /fix");

    // Single-click in live mode must NOT pause video
    env.video.dispatchEvent({ type: "click" });
    env.advanceTime(200);
    assert.equal(env.video.paused, false, "single-click in live mode must not pause playback");

    // Explicit Space key pauses live and marks __xtUserPaused=true; pressing Space again resumes via resumeLive
    env.win.dispatchEvent({ type: "keydown", key: " " });
    assert.equal(env.video.__xtUserPaused, true);
    assert.equal(livePausedState, true);
    env.video.paused = true;
    env.win.dispatchEvent({ type: "keydown", key: " " });
    assert.equal(env.video.__xtUserPaused, false);
    assert.equal(livePausedState, false);
    assert.equal(resumeLiveCalls, 1);

    // Verify app.js live Vr("none") & softrecover watchdog patches
    const appJs = fs.readFileSync(path.join(UI_DIR, "js", "app.js"), "utf8");
    assert.ok(appJs.includes('Fe.onplaying=function(){Ss=!1,Vr("none");'), "onplaying must clear pause icon");
    assert.ok(appJs.includes('Fe.onplay=function(){Ss=!1,Vr("none"),"vod"===ee.playerMode&&('), "onplay must clear pause icon in live mode");
    assert.ok(appJs.includes('Ns("softrecover")'), "Bs() watchdog must attempt soft recovery before full reload");
    assert.ok(appJs.includes('setLiveUserPaused:function(v){ws=!!v;}'), "window.__xuper must expose setLiveUserPaused");
  });
});

// ---------------------------------------------------------------------------
// 7. v3.1.4 Turbo RAM buffer, hedged request racing & Windows priority hooks
// ---------------------------------------------------------------------------
describe("v3.1.4 turbo buffer, hedged requests & Windows priority", () => {
  it("proxy.js races a hedged fresh-socket request after 1.6s when primary live .ts request hangs", async () => {
    const px = require(path.join(SERVICE_DIR, "proxy.js"));
    const goodTs = Buffer.alloc(188 * 10, 0x47);
    let hitCount = 0;
    const srv = http.createServer((req, res) => {
      if (req.url === "/live.m3u8") {
        const body = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:5\n#EXTINF:5.000,\nhedge.ts\n";
        res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl", "Content-Length": Buffer.byteLength(body) });
        res.end(body);
        return;
      }
      if (req.url === "/hedge.ts") {
        hitCount++;
        if (hitCount === 1) {
          // Hang first request silently for 5s (simulates CacheFly edge stall)
          const t = setTimeout(() => {
            if (!res.writableEnded && !res.destroyed) {
              res.writeHead(200, { "Content-Type": "video/mp2t", "Content-Length": goodTs.length });
              res.end(goodTs);
            }
          }, 5000);
          if (t.unref) t.unref();
          req.on("close", () => clearTimeout(t));
          return;
        }
        res.writeHead(200, { "Content-Type": "video/mp2t", "Content-Length": goodTs.length });
        res.end(goodTs);
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;
    await new Promise((resolve, reject) => px.start((err) => (err ? reject(err) : resolve())));
    try {
      const tok = px.add(`http://127.0.0.1:${port}/live.m3u8`, {}, 0, "127.0.0.1", null, true, false);
      const segUrl = `${px.baseUrl()}/hls/${tok}/${Buffer.from(`http://127.0.0.1:${port}/hedge.ts`).toString("base64url")}`;
      const t0 = Date.now();
      const res = await httpGetBuffer(segUrl, 6000);
      const elapsed = Date.now() - t0;
      assert.equal(res.status, 200);
      assert.equal(res.body[0], 0x47);
      assert.ok(hitCount >= 2, "hedged request must fire a 2nd parallel attempt");
      assert.ok(elapsed < 2800, `expected hedged win in <2800ms, got ${elapsed}ms`);
    } finally {
      srv.closeAllConnections && srv.closeAllConnections();
      await new Promise((r) => srv.close(r));
      px.close();
    }
  });

  it("proxy.js caches full 6-segment live window via rolling 3-worker prefetch and tees forward() responses into RAM", async () => {
    const px = require(path.join(SERVICE_DIR, "proxy.js"));
    const goodTs = Buffer.alloc(188 * 8, 0x47);
    const srv = http.createServer((req, res) => {
      if (req.url === "/live6.m3u8") {
        const body = [
          "#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:5",
          "#EXTINF:5,", "s1.ts", "#EXTINF:5,", "s2.ts", "#EXTINF:5,", "s3.ts",
          "#EXTINF:5,", "s4.ts", "#EXTINF:5,", "s5.ts", "#EXTINF:5,", "s6.ts"
        ].join("\n") + "\n";
        res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl", "Content-Length": Buffer.byteLength(body) });
        res.end(body);
        return;
      }
      if (/^\/(?:s[1-6]|direct)\.ts$/.test(req.url)) {
        res.writeHead(200, { "Content-Type": "video/mp2t", "Content-Length": goodTs.length });
        res.end(goodTs);
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;
    await new Promise((resolve, reject) => px.start((err) => (err ? reject(err) : resolve())));
    try {
      const tok = px.add(`http://127.0.0.1:${port}/live6.m3u8`, {}, 0, "127.0.0.1", null, true, false);
      const mRes = await httpGetBuffer(`${px.baseUrl()}/media/${tok}/stream.m3u8`, 5000);
      assert.equal(mRes.status, 200);
      await new Promise((r) => setTimeout(r, 350));
      assert.ok(px.cacheStats().items >= 5, `expected >=5 cached segments from 6-seg rolling prefetch, got ${px.cacheStats().items}`);

      // Direct forward() fetch must tee into RAM cache so 2nd fetch returns X-Proxy-Cache: HIT
      const directUrl = `${px.baseUrl()}/hls/${tok}/${Buffer.from(`http://127.0.0.1:${port}/direct.ts`).toString("base64url")}`;
      const r1 = await httpGetBuffer(directUrl, 5000);
      assert.equal(r1.status, 200);
      assert.equal(r1.body[0], 0x47);
      const r2 = await new Promise((resolve, reject) => {
        http.get(directUrl, (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode, cache: res.headers["x-proxy-cache"], buf: Buffer.concat(chunks) }));
        }).on("error", reject);
      });
      assert.equal(r2.status, 200);
      assert.equal(r2.cache, "HIT", "forward() live segment must be cached in RAM for instant repeat HIT");
    } finally {
      srv.closeAllConnections && srv.closeAllConnections();
      await new Promise((r) => srv.close(r));
      px.close();
    }
  });

  it("Windows priority, powerSaveBlocker, 64MB RAM cache, and maxSockets optimizations are wired", () => {
    const mainSrc = fs.readFileSync(path.join(APP_DIR, "main.js"), "utf8");
    assert.ok(mainSrc.includes("PRIORITY_ABOVE_NORMAL"), "main.js must boost process priority");
    assert.ok(mainSrc.includes("powerSaveBlocker.start"), "main.js must prevent display/NIC sleep");
    assert.ok(mainSrc.includes("disable-backgrounding-occluded-windows"), "main.js must prevent throttling when occluded");

    const idxSrc = fs.readFileSync(path.join(SERVICE_DIR, "index.js"), "utf8");
    assert.ok(idxSrc.includes("maxSockets=64"), "service/index must raise globalAgent maxSockets to 64");
    assert.ok(idxSrc.includes("PRIORITY_ABOVE_NORMAL"), "service/index must boost /liveTs ffmpeg priority");

    const relaySrc = fs.readFileSync(path.join(SERVICE_DIR, "ffmpeg-relay.js"), "utf8");
    assert.ok(relaySrc.includes("PRIORITY_ABOVE_NORMAL"), "ffmpeg-relay must boost ffmpeg child priority");

    const proxySrc = fs.readFileSync(path.join(SERVICE_DIR, "proxy.js"), "utf8");
    assert.ok(proxySrc.includes("LIVE_CACHE_MAX_BYTES = 64 * 1024 * 1024"), "proxy must allocate 64MB RAM ring buffer");
    assert.ok(proxySrc.includes("LIVE_HEDGE_DELAY_MS = 1600"), "proxy must hedge stalled segments after 1.6s");
    assert.ok(proxySrc.includes("LIVE_POLL_INTERVAL_MS = 3500"), "proxy must proactively poll live manifests every 3.5s");
  });
});

// ---------------------------------------------------------------------------
// 8. v3.1.5 Persistent playback tracer, VOD tail cache & -seekable 0 startup
// ---------------------------------------------------------------------------
describe("v3.1.5 tracer, VOD tail cache & ffmpeg-relay fast startup", () => {
  it("service/trace records JSONL events to disk and computes accurate summary metrics", () => {
    const tr = require(path.join(SERVICE_DIR, "trace.js"));
    tr.clear();
    tr.record({ kind: "loadstart", mode: "live", ch: "TNT SPORTS HD" });
    tr.record({ kind: "first_frame", mode: "live", ttffMs: 420 });
    tr.record({ kind: "stall_start", mode: "live" });
    tr.record({ kind: "stall_end", mode: "live", stallMs: 950 });
    tr.record({ kind: "vod_seek_done", mode: "vod", seekMs: 680 });
    tr.record({ kind: "proxy_vod_tail_hit", mode: "vod", bytes: 4096 });
    const sum = tr.summary();
    assert.equal(sum.playStarts, 1);
    assert.equal(sum.firstFrames, 1);
    assert.equal(sum.avgTtffMs, 420);
    assert.equal(sum.stalls, 1);
    assert.equal(sum.maxStallMs, 950);
    assert.equal(sum.vodSeeks, 1);
    assert.equal(sum.avgSeekMs, 680);
    assert.equal(sum.vodTailHits, 1);
    const d = tr.dump();
    assert.ok(d.logPath && d.logPath.endsWith("playback-trace.log"));
    assert.ok(Array.isArray(d.recentEvents) && d.recentEvents.length >= 6);
  });

  it("proxy.js caches VOD tail ranges for instant VOD-TAIL-HIT sub-range responses and tracks telemetry counters", async () => {
    const px = require(path.join(SERVICE_DIR, "proxy.js"));
    const totalSize = 600000;
    const payload = Buffer.alloc(totalSize);
    for (let i = 0; i < totalSize; i++) payload[i] = i % 251;
    let originHits = 0;
    const srv = http.createServer((req, res) => {
      originHits++;
      const rm = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ""));
      if (rm) {
        const start = Number(rm[1]);
        const end = rm[2] ? Math.min(totalSize - 1, Number(rm[2])) : totalSize - 1;
        const slice = payload.slice(start, end + 1);
        res.writeHead(206, {
          "Content-Type": "video/mp2t",
          "Content-Range": `bytes ${start}-${end}/${totalSize}`,
          "Content-Length": slice.length,
          "Accept-Ranges": "bytes"
        });
        res.end(slice);
        return;
      }
      res.writeHead(200, { "Content-Type": "video/mp2t", "Content-Length": totalSize });
      res.end(payload);
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;
    await new Promise((resolve, reject) => px.start((err) => (err ? reject(err) : resolve())));
    try {
      const tok = px.add(`http://127.0.0.1:${port}/movie.ts`, {}, 0, "127.0.0.1", null, false, false);
      const url = `${px.baseUrl()}/media/${tok}/movie.ts`;

      // Initial tail probe (last 250000 bytes) -> fetched from origin and cached in RAM
      const r1 = await new Promise((resolve, reject) => {
        http.get(url, { headers: { Range: `bytes=${totalSize - 250000}-` } }, (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode, buf: Buffer.concat(chunks) }));
        }).on("error", reject);
      });
      assert.equal(r1.status, 206);
      assert.equal(r1.buf.length, 250000);
      assert.equal(originHits, 1);

      // Sub-range inside cached tail -> must return VOD-TAIL-HIT without hitting origin!
      const r2 = await new Promise((resolve, reject) => {
        http.get(url, { headers: { Range: `bytes=${totalSize - 1024}-${totalSize - 1}` } }, (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode, cache: res.headers["x-proxy-cache"], buf: Buffer.concat(chunks) }));
        }).on("error", reject);
      });
      assert.equal(r2.status, 206);
      assert.equal(r2.cache, "VOD-TAIL-HIT");
      assert.equal(r2.buf.length, 1024);
      assert.equal(originHits, 1, "sub-range inside cached VOD tail must NOT hit origin");
      assert.ok(Buffer.compare(r2.buf, payload.slice(totalSize - 1024, totalSize)) === 0);
      assert.ok(px.stats().vodTailHits >= 1);
    } finally {
      srv.closeAllConnections && srv.closeAllConnections();
      await new Promise((r) => srv.close(r));
      px.close();
    }
  });

  it("ffmpeg-relay uses -seekable 0 at start=0, -seekable 1 on seek, always reconnects, and service/index exposes /trace & /traceDump", () => {
    const relaySrc = fs.readFileSync(path.join(SERVICE_DIR, "ffmpeg-relay.js"), "utf8");
    assert.ok(relaySrc.includes('t>0?u.push("-seekable","1","-multiple_requests","1"):u.push("-seekable","0")'), "start=0 must use -seekable 0 for instant VOD startup");
    assert.ok(relaySrc.includes('"-reconnect","1","-reconnect_streamed","1"'), "ffmpeg-relay must always enable HTTP reconnect even viaProxy");
    assert.ok(relaySrc.includes('"-loglevel","error"'), "ffmpeg-relay should suppress HEVC POC warning spam");
    assert.ok(relaySrc.includes("relay_first_frame"), "ffmpeg-relay should record TTFF trace events");

    const idxSrc = fs.readFileSync(path.join(SERVICE_DIR, "index.js"), "utf8");
    assert.ok(idxSrc.includes('if("trace"===a)'), "service/index must expose /trace");
    assert.ok(idxSrc.includes('if("traceDump"===a)'), "service/index must expose /traceDump");
    assert.ok(idxSrc.includes('kind:"liveLog"'), "liveLog must forward events into trace.js");

    const proxySrc = fs.readFileSync(path.join(SERVICE_DIR, "proxy.js"), "utf8");
    assert.ok(proxySrc.includes("prefIdxs = [wLen - 4, wLen - 3, wLen - 1, wLen - 2"), "live prefetch must prioritize liveSync segment (-4) first");
    assert.ok(proxySrc.includes("cacheHits: stats.cacheHits") && proxySrc.includes("vodTailHits: stats.vodTailHits"), "proxy stats must export cache telemetry");
  });
});

// ---------------------------------------------------------------------------
// 9. v3.1.6 Full-app response latency optimization (zapping + all catalogs)
// ---------------------------------------------------------------------------
describe("v3.1.6 fast channel zapping & instant catalog caches", () => {
  it("magis.js enables keep-alive agents, preferredProtoByHost, RATE_MS=90, warmCatalogs, and prefetchLiveChannel", () => {
    const src = fs.readFileSync(path.join(SERVICE_DIR, "magis.js"), "utf8");
    assert.ok(src.includes("magisHttpAgent=new http.Agent({keepAlive:!0"), "magis.js must use keep-alive HTTP agent");
    assert.ok(src.includes("magisHttpsAgent=new https.Agent({keepAlive:!0"), "magis.js must use keep-alive HTTPS agent");
    assert.ok(src.includes("RATE_MS=90,"), "magis.js queue spacing should be tuned to 90ms");
    assert.ok(src.includes("preferredProtoByHost[r]=o?\"http\":\"https\""), "magis.js must remember working protocol per host");
    assert.ok(src.includes("catalog-cache.json"), "magis.js must persist catalog snapshot cache on disk");

    const magis = require(path.join(SERVICE_DIR, "magis.js"));
    assert.equal(typeof magis.warmCatalogs, "function");
    assert.equal(typeof magis.prefetchLiveChannel, "function");
  });

  it("magis.getLiveChannels and magis.detail serve warm cached hits in <20ms", async () => {
    const magis = require(path.join(SERVICE_DIR, "magis.js"));
    const firstChs = await new Promise((res, rej) => magis.getLiveChannels("76206", 1, 100, (e, d) => e ? rej(e) : res(d)));
    assert.ok(Array.isArray(firstChs) && firstChs.length > 0);
    const t0 = Date.now();
    const warmChs = await new Promise((res, rej) => magis.getLiveChannels("76206", 1, 100, (e, d) => e ? rej(e) : res(d)));
    const chMs = Date.now() - t0;
    assert.equal(warmChs.length, firstChs.length);
    assert.ok(chMs < 20, `warm getLiveChannels took ${chMs}ms (expected <20ms)`);

    const movHome = await new Promise((res, rej) => magis.home("movies", 1, (e, d) => e ? rej(e) : res(d)));
    const mov = movHome && movHome.items && movHome.items[0];
    assert.ok(mov && mov.id);
    await new Promise((res, rej) => magis.detail(mov.id, (e, d) => e ? rej(e) : res(d)));
    const t1 = Date.now();
    const warmDet = await new Promise((res, rej) => magis.detail(mov.id, (e, d) => e ? rej(e) : res(d)));
    const detMs = Date.now() - t1;
    assert.ok(warmDet && warmDet.item);
    assert.ok(detMs < 20, `warm detail took ${detMs}ms (expected <20ms)`);
  });

  it("service/index exposes /prefetchLive & warmCatalogs, and app.js removes img[src] wipe, uses pageSize:150, 45ms zap & neighbor prefetch", () => {
    const idxSrc = fs.readFileSync(path.join(SERVICE_DIR, "index.js"), "utf8");
    assert.ok(idxSrc.includes('if("prefetchLive"===a)'), "service/index must expose /prefetchLive");
    assert.ok(idxSrc.includes("magis.warmCatalogs()"), "service/index must warm catalogs at startup");

    const appJs = fs.readFileSync(path.join(UI_DIR, "js", "app.js"), "utf8");
    const ztStart = appJs.indexOf("function Zt(");
    const ztBody = appJs.slice(ztStart, appJs.indexOf("window.switchTab=Zt", ztStart));
    assert.equal(ztBody.includes('querySelectorAll("img[src]")'), false, "Zt() must NOT wipe poster img[src] on tab switch");
    assert.ok(appJs.includes("pageSize:150"), "Xa() must fetch live channels in 1 batch of 150");
    assert.ok(appJs.includes("t?r():vs=setTimeout(r,45)"), "Hs() zap debounce must be tightened to 45ms");
    assert.ok(appJs.includes("__xtAdjPrefetchTimer"), "live playback must pre-resolve adjacent CH+1/CH-1 channels");
  });
});

// ---------------------------------------------------------------------------
// 10. v3.1.7 VisionQuest/HEVC auto-H264 & series episode switching fixes
// ---------------------------------------------------------------------------
describe("v3.1.7 VisionQuest/HEVC auto-H264 & series episode switching fixes", () => {
  it("ffmpeg-relay auto-transcodes HEVC VOD, uses optional audio map & -err_detect ignore_err, magis fixes backupUrls, and proxy hedges initial VOD GET", () => {
    const relaySrc = fs.readFileSync(path.join(SERVICE_DIR, "ffmpeg-relay.js"), "utf8");
    assert.ok(relaySrc.includes('"-err_detect","ignore_err"'), "ffmpeg-relay must include -err_detect ignore_err");
    assert.ok(relaySrc.includes("audioMap(r,!0),\"-c\",\"copy\""), "ffmpeg-relay copy branch must make secondary audio tracks optional (?)");
    assert.ok(relaySrc.includes('!!o.hevc&&"1"!==String(r.query.copyhevc||"")&&"ts"!==a'), "ffmpeg-relay must auto-transcode HEVC VOD streams to H.264 fMP4");

    const magisSrc = fs.readFileSync(path.join(SERVICE_DIR, "magis.js"), "utf8");
    assert.ok(magisSrc.includes("E<u.length;E++"), "magis.resolve must iterate backup CDNs using u.length (not n.length)");
    assert.equal(magisSrc.includes("E<n.length;E++"), false, "old n.length backupUrls typo must be gone");

    const proxySrc = fs.readFileSync(path.join(SERVICE_DIR, "proxy.js"), "utf8");
    assert.ok(proxySrc.includes('var canHedgeVodRange = !!(!r.isLive && !r.isHlsChild && "GET" === e.method);'), "proxy.js must hedge initial VOD GET requests without Range header");

    const idxSrc = fs.readFileSync(path.join(SERVICE_DIR, "index.js"), "utf8");
    assert.ok(idxSrc.includes("function rescueMzWithMagis("), "service/index must rescue MovieZone failures via Magis");
  });

  it("VisionQuest T1 Ep1 & Ep2 resolve distinctly, auto-transcode HEVC->H264 fMP4 without ?h264=1, and MovieZone VisionQuest rescues to Ep2", async () => {
    const { spawn } = require("child_process");
    const svcPort = 18927;
    const relPort = 18794;
    const childScript = `
      process.env.XUPER_SKIP_WARM = "1";
      process.env.XUPER_SERVICE_PORT = "${svcPort}";
      process.env.XUPER_RELAY_PORT = "${relPort}";
      process.env.XUPER_FFMPEG_PATH = ${JSON.stringify(require(path.join(APP_DIR, "node_modules", "ffmpeg-static")))};
      require(${JSON.stringify(path.join(SERVICE_DIR, "index.js"))});
    `;
    const child = spawn(process.execPath, ["-e", childScript], { stdio: ["ignore", "pipe", "pipe"] });
    const waitReady = async () => {
      const t0 = Date.now();
      while (Date.now() - t0 < 8000) {
        try {
          const r = await httpGetBuffer(`http://127.0.0.1:${svcPort}/ping?q=%7B%7D`);
          if (r.status === 200) return;
        } catch (_) {}
        await new Promise((r) => setTimeout(r, 150));
      }
      throw new Error("isolated service did not start");
    };
    const getJson = async (p) => {
      const r = await httpGetBuffer(`http://127.0.0.1:${svcPort}${p}`);
      return { status: r.status, data: JSON.parse(r.body.toString("utf8")) };
    };
    const readHead = (u, maxBytes) => new Promise((res) => {
      const t0 = Date.now();
      let bytes = 0;
      const chunks = [];
      const req = http.get(u, { timeout: 15000 }, (resp) => {
        const ttfb = Date.now() - t0;
        resp.on("data", (c) => {
          bytes += c.length;
          if (chunks.length < 16) chunks.push(c);
          if (bytes >= maxBytes) { req.destroy(); res({ status: resp.statusCode, ttfb, bytes, body: Buffer.concat(chunks) }); }
        });
        resp.on("end", () => res({ status: resp.statusCode, ttfb, bytes, body: Buffer.concat(chunks) }));
        resp.on("error", () => res({ status: resp.statusCode, ttfb, bytes, body: Buffer.concat(chunks) }));
      });
      req.on("error", (e) => res({ status: 0, err: e.message, bytes, body: Buffer.concat(chunks) }));
      req.on("timeout", () => { req.destroy(); res({ status: 0, err: "timeout", bytes, body: Buffer.concat(chunks) }); });
    });

    try {
      await waitReady();
      const det = await getJson("/detail?contentId=75020264DFCF496DB519C1DCF99D9A3E");
      assert.equal(det.status, 200);
      assert.ok(det.data.episodes && det.data.episodes.length >= 2, "VisionQuest T1 must have episodes");
      const ep1 = det.data.episodes[0];
      const ep2 = det.data.episodes[1];
      assert.notEqual(ep1.id, ep2.id);

      const q1 = encodeURIComponent(JSON.stringify({ contentId: ep1.id, seriesContentId: det.data.item.id, episodeNumber: 1, title: det.data.item.title, playbackMode: "smooth", forceRelay: true, container: "mp4", quality: "1080", hevc: true, audioTrack: 1, audioPreference: "es-lat" }));
      const q2 = encodeURIComponent(JSON.stringify({ contentId: ep2.id, seriesContentId: det.data.item.id, episodeNumber: 2, title: det.data.item.title, playbackMode: "smooth", forceRelay: true, container: "mp4", quality: "1080", hevc: true, audioTrack: 1, audioPreference: "es-lat" }));
      const r1 = await getJson(`/resolveSmooth?q=${q1}`);
      const r2 = await getJson(`/resolveSmooth?q=${q2}`);
      assert.equal(r1.data.returnValue, true);
      assert.equal(r2.data.returnValue, true);
      assert.notEqual(r1.data.url, r2.data.url, "Ep1 and Ep2 must resolve to distinct media URLs");
      assert.match(r1.data.proxyPath, new RegExp(`:${relPort}/s/`));
      assert.match(r2.data.proxyPath, new RegExp(`:${relPort}/s/`));

      // Stream WITHOUT ?h264=1 — relay must auto-transcode HEVC->H.264 fMP4 cleanly!
      const s1 = await readHead(`${r1.data.proxyPath}?a=1`, 32768);
      assert.equal(s1.status, 200, `Ep1 relay failed: ${s1.err || s1.status}`);
      assert.ok(s1.body.slice(0, 64).includes(Buffer.from("ftyp")), "Ep1 auto-transcoded stream must start with ftyp fMP4 box");
      assert.ok(s1.bytes >= 16384, `Ep1 expected >=16KB fMP4, got ${s1.bytes}`);

      const s2 = await readHead(`${r2.data.proxyPath}?a=1`, 32768);
      assert.equal(s2.status, 200, `Ep2 relay failed: ${s2.err || s2.status}`);
      assert.ok(s2.body.slice(0, 64).includes(Buffer.from("ftyp")), "Ep2 auto-transcoded stream must start with ftyp fMP4 box");

      // MovieZone rescue for VisionQuest Ep2
      const mzRes = await getJson(`/resolve?contentId=mz_ep_92809&season=1&episodeNumber=2&seriesTitle=${encodeURIComponent("VisionQuest (2026)")}&title=${encodeURIComponent("VisionQuest (2026) - T1E2")}`);
      assert.equal(mzRes.data.returnValue, true, `MovieZone rescue failed: ${mzRes.data.errorText || ""}`);
      assert.equal(mzRes.data.url, r2.data.url, "MovieZone rescue for VisionQuest T1E2 must resolve to Magis Ep2 URL");
    } finally {
      try { child.kill("SIGKILL"); } catch (_) {}
    }
  });

  it("app.js, desktop-controls.js, and desktop-video-intercept.js fix episode reset, season sync, and HEVC fallback races", () => {
    const appJs = fs.readFileSync(path.join(UI_DIR, "js", "app.js"), "utf8");
    // G() deduplicates seasons & includes current e.id
    assert.ok(appJs.includes("var _hasSelf=!1;"), "G() must ensure active season e.id is present in e.seasons");
    // Xi() guards active playback and clears Wi
    assert.ok(appJs.includes('if("player"===ee.screen&&ee.playerItem===e&&ee.playerEpisode)return;'), "Xi() must not overwrite active playerEpisode");
    assert.ok(appJs.includes("if(fromWi)Wi=null;"), "Xi() must clear Wi after consuming it");
    // Bo() & ds() call ns() before overwriting ee.playerEpisode and set skipHistoryResume
    assert.ok(appJs.includes("function Bo(e,t){if(e&&t){ns(),ee.playerItem=e,ee.playerEpisode=t,ee.detailEpisode=t"), "Bo() must call ns() before updating playerEpisode");
    assert.ok(appJs.includes("ee.skipHistoryResume=!0"), "switching episodes must set skipHistoryResume");
    assert.ok(appJs.includes("if(ee.skipHistoryResume)ee.skipHistoryResume=!1;"), "cs() must honor skipHistoryResume");
    // Ro() respects ee.browserSeason when episodeBrowserOpen and guards seasonId ownership
    assert.ok(appJs.includes("var r=ee.episodeBrowserOpen?(ee.browserSeason||0):"), "Ro() must use ee.browserSeason when episode browser is open");
    assert.ok(appJs.includes("ownsEp&&i.id&&(t.seasonId=i.id)"), "Ro() must only update seasonId if season owns selected episode");
    // us() sets ee.detailEpisode and calls Wo(e)
    assert.ok(appJs.includes("t&&(ee.playerEpisode=t,ee.detailEpisode=t),e&&(po(e),Wo(e))"), "us() must sync detailEpisode and update highlight");
    // Mo() focuses selected episode button
    assert.ok(appJs.includes('Yr.querySelector(".psv-ep-btn.is-selected")||Yr.querySelector(".psv-ep-btn")'), "Mo() must focus the currently playing episode");
    // Fe.onplay smooth_no_video switches to H.264 instead of reloading same HEVC URL
    assert.ok(appJs.includes('window.__xtFixVideoActive=!0;return console.log("[xuper-smooth] audio sin video en Modo Fluido, reiniciando en H.264'), "Fe.onplay must enable __xtFixVideoActive");
    // __xuper exposes series helpers
    assert.ok(appJs.includes("openEpisodes:function(){Oo()}"), "window.__xuper must expose openEpisodes");
    assert.ok(appJs.includes("nextEpisode:function(){jo()}"), "window.__xuper must expose nextEpisode");
    assert.ok(appJs.includes("hasEpisodes:function(){"), "window.__xuper must expose hasEpisodes");

    const ctrlSrc = fs.readFileSync(path.join(UI_DIR, "js", "desktop-controls.js"), "utf8");
    assert.ok(ctrlSrc.includes('id="dpb-episodes"'), "desktop player bar must include Capítulos button");
    assert.ok(ctrlSrc.includes('id="dpb-next-ep"'), "desktop player bar must include Sig. cap. button");
    assert.ok(ctrlSrc.includes("episodeNumber: ep.number"), "openEpisodes must pass episodeNumber to playCatalogItem");
    assert.ok(ctrlSrc.includes("window.__xuper.state.episodeSwitchTimer"), "codec fallback must wait during episode switch");

    const interceptSrc = fs.readFileSync(path.join(UI_DIR, "js", "desktop-video-intercept.js"), "utf8");
    assert.ok(interceptSrc.includes("this.__xtPreFixUrl = \"\";"), "src reset must clear __xtPreFixUrl");
    assert.ok(interceptSrc.includes("window.__xuperDesktopPlayback = null;"), "src reset must clear __xuperDesktopPlayback");
  });
});

// =========================================================================
// 11. v3.1.8 APK-inspired streaming, caching & sports optimizations
// =========================================================================
describe("v3.1.8 APK-inspired streaming, caching & sports optimizations", () => {
  it("magis.js has single-flight SLB, parallel loadPlay/getSlb, anti-stampede session recovery & prefetchVod", () => {
    const magisSrc = fs.readFileSync(path.join(SERVICE_DIR, "magis.js"), "utf8");
    assert.ok(magisSrc.includes("SLB_TTL=6e5"), "SLB TTL should be extended to 10 minutes");
    assert.ok(magisSrc.includes("var slbInflight=null;"), "getSlb must use single-flight coalescing");
    assert.ok(magisSrc.includes("prewarmSlbDns(n)"), "getSlb must pre-resolve VOD CDN hostnames");
    assert.ok(magisSrc.includes("var sessionRecoveryAt=0,"), "call() must guard against session recovery stampedes");
    assert.ok(magisSrc.includes("Date.now()-sessionRecoveryAt<2500"), "session recovery cooldown must be present");
    assert.ok(magisSrc.includes("function _finishResolve()"), "resolve() must run loadPlay and getSlb in parallel");
    assert.ok(magisSrc.includes("function prefetchVod("), "magis must define prefetchVod");
    assert.ok(magisSrc.includes("prefetchVod:prefetchVod"), "magis must export prefetchVod");
    assert.ok(magisSrc.includes('getLiveChannels(76206,1,150'), "warmCatalogs must pre-warm Deportivos core category");
    assert.ok(magisSrc.includes('"featured"'), "warmCatalogs must pre-warm featured catalog");

    const magisMod = require(path.join(SERVICE_DIR, "magis.js"));
    assert.equal(typeof magisMod.prefetchVod, "function");
  });

  it("sports.js supports disk cache, ?limit=1000, date filtering, expanded LatAm aliases & up to 4 matches", () => {
    const sportsSrc = fs.readFileSync(path.join(SERVICE_DIR, "sports.js"), "utf8");
    assert.ok(sportsSrc.includes("sports-cache.json"), "sports.js must persist disk cache");
    assert.ok(sportsSrc.includes("scoreboard?limit=1000"), "sports.js must request ?limit=1000 from ESPN");
    assert.ok(sportsSrc.includes("site.web.api.espn.com"), "sports.js must keep site.web.api.espn.com (never 403 site.api.espn.com)");
    assert.ok(!sportsSrc.includes("https://site.api.espn.com/"), "sports.js must not use blocked site.api.espn.com");

    const sports = require(path.join(SERVICE_DIR, "sports.js"));
    assert.equal(typeof sports.getEventSummary, "function");
    assert.equal(typeof sports.loadSportsDiskCache, "function");

    const matched = sports.matchChannelsForEvent(
      { broadcasts: ["Liga 1 Max", "ESPN Extra", "Disney+"] },
      [
        { channelCode: "c1", name: "Liga 1 Max HD", source: "magis" },
        { channelCode: "c2", name: "ESPN Extra HD", source: "magis" },
        { channelCode: "c3", name: "ESPN Premium", source: "magis" },
        { channelCode: "c4", name: "ESPN 2 HD", source: "magis" },
        { channelCode: "c5", name: "ESPN 3 HD", source: "magis" }
      ]
    );
    assert.equal(matched.length, 4, "matchChannelsForEvent should return up to 4 matched channels");
  });

  it("sports.getEventSummary fetches real ESPN soccer match summary", async () => {
    const sports = require(path.join(SERVICE_DIR, "sports.js"));
    const res = await sports.getSportsEvents({ sport: "soccer" });
    if (res.events && res.events.length > 0) {
      const sum = await sports.getEventSummary(res.events[0].id, "soccer");
      assert.equal(sum.eventId, res.events[0].id);
      assert.equal(sum.sport, "soccer");
      assert.ok(Array.isArray(sum.teams));
      assert.ok(Array.isArray(sum.keyEvents));
      assert.ok(Array.isArray(sum.broadcasts));
    }
  });

  it("service/index.js exposes prefetchVod and sportsEventDetail", () => {
    const idxSrc = fs.readFileSync(path.join(SERVICE_DIR, "index.js"), "utf8");
    assert.ok(idxSrc.includes('if("prefetchVod"===a)'), "index.js must handle /prefetchVod");
    assert.ok(idxSrc.includes('service.register("sportsEventDetail"'), "index.js must register sportsEventDetail");
  });

  it("desktop-media.js prefers AVC <=1088p, classifies errors, and never forces currentLevel in MANIFEST_PARSED", () => {
    const dmSrc = fs.readFileSync(path.join(UI_DIR, "js", "desktop-media.js"), "utf8");
    assert.ok(dmSrc.includes("function isHevcLevel("), "desktop-media must detect HEVC levels");
    assert.ok(dmSrc.includes("function classifyPlaybackError("), "desktop-media must classify HLS errors");
    assert.ok(dmSrc.includes("hls.autoLevelCapping = best;"), "MANIFEST_PARSED must cap autoLevelCapping away from >1088p/HEVC");
    const mpIdx = dmSrc.indexOf("MANIFEST_PARSED");
    const mpBlock = dmSrc.slice(mpIdx, mpIdx + 900);
    assert.ok(!/hls\.currentLevel\s*=/.test(mpBlock), "MANIFEST_PARSED must NEVER force hls.currentLevel");

    const vm = require("vm");
    const win = { XUPERTV_API: {}, CustomEvent: function () {}, dispatchEvent: function () {} };
    vm.runInNewContext(dmSrc, { window: win, document: {}, WeakMap: WeakMap, Date: Date, Math: Math, Number: Number, String: String, Array: Array, Object: Object, CustomEvent: win.CustomEvent, setInterval: setInterval, clearInterval: clearInterval, setTimeout: setTimeout, clearTimeout: clearTimeout });
    const dm = win.XuperDesktopMedia;
    assert.equal(dm.pickHighestVideoLevel({
      levels: [
        { width: 3840, height: 2160, bitrate: 12000000, videoCodec: "hvc1.1.6.L150" },
        { width: 1920, height: 1080, bitrate: 6000000, videoCodec: "hvc1.1.6.L120" },
        { width: 1920, height: 1080, bitrate: 4500000, videoCodec: "avc1.640028" },
        { width: 1280, height: 720, bitrate: 2500000, videoCodec: "avc1.4d401f" }
      ]
    }), 2, "must prefer AVC 1080p over HEVC 1080p and 4K");
    assert.equal(dm.classifyPlaybackError({ details: "bufferAddCodecError", fatal: true }).category, "codec");
    assert.equal(dm.classifyPlaybackError({ response: { code: 403 }, fatal: true }).category, "auth");
    assert.equal(dm.classifyPlaybackError({ type: "networkError", response: { code: 502 }, fatal: true }).category, "network");
    assert.equal(dm.classifyPlaybackError({ details: "bufferStalledError", fatal: false }).category, "media");
  });

  it("app.js, desktop-controls.js & CSS include previousChannel, next-ep prefetch, date pills & match detail modal", () => {
    const appJs = fs.readFileSync(path.join(UI_DIR, "js", "app.js"), "utf8");
    assert.ok(appJs.includes("lastChannel:-1,"), "ee state must track lastChannel");
    assert.ok(appJs.includes("previousChannel:function(){"), "window.__xuper must expose previousChannel");
    assert.ok(appJs.includes('U("prefetchVod",{contentId:_nx.id'), "Fe.onplaying must proactively prefetch next episode");

    const ctrlSrc = fs.readFileSync(path.join(UI_DIR, "js", "desktop-controls.js"), "utf8");
    assert.ok(ctrlSrc.includes('prevChBtn.id = "dpb-prev-channel"'), "player bar must include previous channel button");
    assert.ok(ctrlSrc.includes('key === "b"'), "keyboard shortcut B must recall previous channel");
    assert.ok(ctrlSrc.includes('id="dsports-date-pills"'), "Deportivos hub must include Ayer/Hoy/Mañana date pills");
    assert.ok(ctrlSrc.includes('id="dsports-detail-modal"'), "Deportivos hub must include match detail modal");
    assert.ok(ctrlSrc.includes('callService("sportsEventDetail"'), "match detail modal must query sportsEventDetail");

    const cssSrc = fs.readFileSync(path.join(UI_DIR, "css", "desktop-patches.css"), "utf8");
    assert.ok(cssSrc.includes(".dsports-detail-modal"), "CSS must style match detail modal");
    assert.ok(cssSrc.includes(".dpb-prev-channel"), "CSS must style previous channel button");
  });

  it("single-source version parity matches executable/portable filename across UI, service, main & preload", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(APP_DIR, "package.json"), "utf8"));
    const svcPkg = JSON.parse(fs.readFileSync(path.join(SERVICE_DIR, "package.json"), "utf8"));
    const mainSrc = fs.readFileSync(path.join(APP_DIR, "main.js"), "utf8");
    const preloadSrc = fs.readFileSync(path.join(APP_DIR, "preload.js"), "utf8");
    const html = fs.readFileSync(path.join(UI_DIR, "index.html"), "utf8");
    const appJs = fs.readFileSync(path.join(UI_DIR, "js", "app.js"), "utf8");
    const ver = pkg.pcVersion;

    assert.equal(pkg.name, "xupertv-3196-pc", "must keep package name for %APPDATA% persistence");
    assert.equal(pkg.version, ver, "package.json version must match pcVersion");
    assert.equal(svcPkg.version, ver, "service/package.json version must match pcVersion");
    assert.ok(mainSrc.includes('additionalArguments: ["--sm-app-version=" + APP_DISPLAY_VERSION]'), "main.js must pass --sm-app-version=");
    assert.ok(preloadSrc.includes('--sm-app-version='), "preload.js must read --sm-app-version=");
    assert.ok(!preloadSrc.includes('require("./package.json")'), "sandboxed preload.js must not require local package.json");
    assert.ok(!preloadSrc.includes('"3.1.96"'), "preload.js must not hardcode legacy 3.1.96");
    assert.ok(html.includes('<div class="welcome-version">PC EDITION · v' + ver + '</div>'), "index.html .welcome-version must match pcVersion");
    assert.ok(!html.includes("?v=3.1.97"), "index.html must not contain stale ?v=3.1.97 cache-busters");
    assert.ok(appJs.includes('var e=(window.xuperDesktopInfo&&window.xuperDesktopInfo.appVersion)||"' + ver + '"'), "app.js must derive displayed version from xuperDesktopInfo.appVersion");
    assert.ok(appJs.includes('t.textContent="PC EDITION · v"+e'), "app.js must keep PC EDITION · v<ver> label on welcome screen");
    assert.ok(!appJs.includes('var e="3.1.97"'), "app.js must not hardcode 3.1.97");
    assert.ok(!appJs.includes("v3.1.0 PC"), "app.js must not show stale v3.1.0 PC toast");
  });

  it("quit confirmation dialog uses clean general copy without technical DLNA/service details", () => {
    const mainSrc = fs.readFileSync(path.join(APP_DIR, "main.js"), "utf8");
    const ctrlSrc = fs.readFileSync(path.join(UI_DIR, "js", "desktop-controls.js"), "utf8");
    const cleanMsg = "¿Estás seguro de que quieres cerrar la aplicación?";

    assert.ok(mainSrc.includes(cleanMsg), "main.js fallback quit dialog must use clean copy");
    assert.ok(ctrlSrc.includes(cleanMsg), "desktop-controls.js quit dialog must use clean copy");
    assert.ok(!mainSrc.includes("DLNA y servicio local"), "main.js must not mention DLNA/local service on quit");
    assert.ok(!ctrlSrc.includes("servicios locales y DLNA"), "desktop-controls.js must not mention local services/DLNA on quit");
  });
});
