"use strict";

process.env.XUPER_SKIP_WARM = "1";
process.env.XUPER_RELAY_PORT = process.env.XUPER_RELAY_PORT || "18799";

const http = require("http");
const path = require("path");

const APP_DIR = path.join(__dirname, "..", "data", "resources", "app");
const SERVICE_DIR = path.join(APP_DIR, "service");
if (!process.env.XUPER_FFMPEG_PATH) {
  process.env.XUPER_FFMPEG_PATH = require(path.join(APP_DIR, "node_modules", "ffmpeg-static"));
}

const magis = require(path.join(SERVICE_DIR, "magis.js"));
const sports = require(path.join(SERVICE_DIR, "sports.js"));
const px = require(path.join(SERVICE_DIR, "proxy.js"));
const relay = require(path.join(SERVICE_DIR, "ffmpeg-relay.js"));
const trace = require(path.join(SERVICE_DIR, "trace.js"));

function getBuf(u, maxBytes, timeoutMs) {
  return new Promise((res) => {
    const t0 = Date.now();
    let ttfb = -1, bytes = 0;
    const chunks = [];
    const req = http.get(u, { timeout: timeoutMs || 15000 }, (r) => {
      ttfb = Date.now() - t0;
      r.on("data", (c) => {
        bytes += c.length;
        if (!maxBytes || bytes <= maxBytes) chunks.push(c);
        if (maxBytes && bytes >= maxBytes) req.destroy();
      });
      const done = () => res({
        status: r.statusCode,
        ttfb,
        total: Date.now() - t0,
        bytes,
        cache: r.headers["x-proxy-cache"] || "MISS",
        body: Buffer.concat(chunks)
      });
      r.on("end", done);
      r.on("close", done);
      r.on("error", (e) => res({ status: r.statusCode, ttfb, total: Date.now() - t0, bytes, cache: "ERR", err: e.message, body: Buffer.alloc(0) }));
    });
    req.on("error", (e) => res({ status: 0, ttfb, total: Date.now() - t0, bytes, cache: "ERR", err: e.message, body: Buffer.alloc(0) }));
    req.on("timeout", () => { req.destroy(); res({ status: 0, ttfb, total: Date.now() - t0, bytes, cache: "TIMEOUT", err: "timeout", body: Buffer.alloc(0) }); });
  });
}

(async () => {
  await new Promise((ok, bad) => px.start((e) => (e ? bad(e) : ok())));
  await new Promise((r) => setTimeout(r, 250));
  const failures = [];
  const report = {};

  try {
    // 1. LIVE SPORTS (realistic liveSyncDurationCount=4 simulation over 20s)
    const chs = await sports.getSportsChannels({ limit: 120 });
    const livePick = chs.channels.find((c) => /tnt sports hd|espn\s*1|win sports/i.test(c.name) && c.source === "magis") || chs.channels.find((c) => c.source === "magis");
    if (!livePick) throw new Error("No Magis sports channel available");

    const tRes0 = Date.now();
    const liveData = await new Promise((r) => magis.resolveLive(livePick.channelCode, (e, d) => r(e ? null : d)));
    if (!liveData || !liveData.url) throw new Error("resolveLive failed for " + livePick.name);
    const liveResolveMs = Date.now() - tRes0;
    console.log(`\n[1. LIVE] ${livePick.name} | resolveLive: ${liveResolveMs}ms | backups: ${(liveData.backupUrls || []).length}`);

    const tok = px.add(liveData.url, liveData.headers || {}, 0, liveData.resolvedIp || "", liveData.backupUrls || [], true, false);
    const mUrl = `${px.baseUrl()}/media/${tok}/stream.m3u8`;
    const played = new Set();
    let hits = 0, coalesce = 0, misses = 0, okSegs = 0, failedSegs = 0;

    for (let poll = 0; poll < 5; poll++) {
      const m = await getBuf(mUrl, 0, 8000);
      const segs = m.body.toString("utf8").split(/\r?\n/).filter((l) => /^http:\/\/127\.0\.0\.1:/.test(l));
      const toFetch = poll === 0 ? segs.slice(-4) : segs.filter((s) => !played.has(s));
      console.log(`  Poll #${poll} | manifest: ${m.status} ${m.total}ms | segs: ${segs.length} | fetch: ${toFetch.length} | ramItems: ${px.cacheStats().items}`);
      for (const su of toFetch) {
        played.add(su);
        const r = await getBuf(su, 0, 12000);
        if (r.cache === "HIT") hits++;
        else if (r.cache === "COALESCE") coalesce++;
        else misses++;
        if (r.status === 200 && r.bytes >= 1000) okSegs++;
        else failedSegs++;
        console.log(`    seg: ${r.status} ${r.cache.padEnd(8)} ttfb=${String(r.ttfb + "ms").padEnd(7)} total=${String(r.total + "ms").padEnd(7)} KB=${Math.round(r.bytes / 1024)}`);
      }
      if (poll < 4) await new Promise((r) => setTimeout(r, 4000));
    }
    const pStats = px.stats();
    report.live = { channel: livePick.name, resolveMs: liveResolveMs, okSegs, failedSegs, hits, coalesce, misses, hedgeWins: pStats.hedgeWins, seg503Retries: pStats.seg503Retries };
    console.log("  LIVE SUMMARY:", JSON.stringify(report.live));
    if (okSegs < 4) failures.push(`Live okSegs too low: ${okSegs}`);
    px.killActiveStreams();

    // 2. MOVIE (start=0, seek start=900, second seek to confirm VOD tail RAM cache)
    const tMov0 = Date.now();
    const movHome = await new Promise((r) => magis.home("movies", 1, (e, d) => r(e ? null : d)));
    const mov = movHome && movHome.items && movHome.items[0];
    if (!mov || !mov.id) throw new Error("No Magis movie available");
    const movRes = await new Promise((r) => magis.resolve(mov.id, null, { quality: "1080", title: mov.title }, (e, d) => r(e ? null : d)));
    if (!movRes || !movRes.url) throw new Error("Magis movie resolve failed");
    const movTok = px.add(movRes.url, movRes.headers || {}, movRes.duration || 0, movRes.resolvedIp || "", movRes.backupUrls || [], false, false);
    const movProxy = `${px.baseUrl()}/media/${movTok}/movie.ts`;
    const movRelay = relay.register({ url: movRes.url, headers: movRes.headers || {} }, { proxyUrl: movProxy, audio: 0, hevc: !!movRes.hevc, container: "mp4" });

    console.log(`\n[2. MOVIE] ${mov.title} | cat+resolve: ${Date.now() - tMov0}ms`);
    const m0 = await getBuf(`${movRelay}?h264=1`, 131072, 15000);
    const m1 = await getBuf(`${movRelay}?h264=1&start=900`, 131072, 15000);
    const tailHitsAfter1 = px.stats().vodTailHits;
    const m2 = await getBuf(`${movRelay}?h264=1&start=1500`, 131072, 15000);
    const tailHitsAfter2 = px.stats().vodTailHits;
    report.movie = {
      title: mov.title,
      start0Status: m0.status, start0TtfbMs: m0.ttfb,
      seek900Status: m1.status, seek900TtfbMs: m1.ttfb,
      seek1500Status: m2.status, seek1500TtfbMs: m2.ttfb,
      vodTailHitsAfterSeek1: tailHitsAfter1,
      vodTailHitsAfterSeek2: tailHitsAfter2
    };
    console.log("  MOVIE SUMMARY:", JSON.stringify(report.movie));
    if (m0.status !== 200) failures.push("Movie start=0 failed: " + m0.status);
    if (m1.status !== 200) failures.push("Movie seek=900 failed: " + m1.status);
    if (m2.status !== 200) failures.push("Movie seek=1500 failed: " + m2.status);

    // 3. SERIES (start=0, seek start=300)
    const tSer0 = Date.now();
    const serHome = await new Promise((r) => magis.home("series", 1, (e, d) => r(e ? null : d)));
    const ser = serHome && serHome.items && serHome.items[0];
    const serDet = ser && await new Promise((r) => magis.detail(ser.id, (e, d) => r(e ? null : d)));
    const ep = serDet && ((serDet.episodes && serDet.episodes[0]) || (serDet.seasons && serDet.seasons[0] && serDet.seasons[0].episodes && serDet.seasons[0].episodes[0]));
    if (!ep || !ep.id) throw new Error("No Magis series episode available");
    const epRes = await new Promise((r) => magis.resolve(ep.id, ser.id, { quality: "1080", title: ser.title, episodeNumber: ep.number || 1 }, (e, d) => r(e ? null : d)));
    if (!epRes || !epRes.url) throw new Error("Magis series episode resolve failed");
    const epTok = px.add(epRes.url, epRes.headers || {}, epRes.duration || 0, epRes.resolvedIp || "", epRes.backupUrls || [], false, false);
    const epProxy = `${px.baseUrl()}/media/${epTok}/ep.ts`;
    const epRelay = relay.register({ url: epRes.url, headers: epRes.headers || {} }, { proxyUrl: epProxy, audio: 0, hevc: !!epRes.hevc, container: "mp4" });

    console.log(`\n[3. SERIES] ${ser.title} ep ${ep.number || 1} | cat+detail+resolve: ${Date.now() - tSer0}ms`);
    const s0 = await getBuf(`${epRelay}?h264=1`, 131072, 15000);
    const s1 = await getBuf(`${epRelay}?h264=1&start=300`, 131072, 15000);
    report.series = {
      title: ser.title,
      ep: ep.number || 1,
      start0Status: s0.status, start0TtfbMs: s0.ttfb,
      seek300Status: s1.status, seek300TtfbMs: s1.ttfb
    };
    console.log("  SERIES SUMMARY:", JSON.stringify(report.series));
    if (s0.status !== 200) failures.push("Series start=0 failed: " + s0.status);
    if (s1.status !== 200) failures.push("Series seek=300 failed: " + s1.status);

    trace.record({ kind: "stress_trace_report", report, failures });
    console.log("\n[TRACE SUMMARY]", JSON.stringify(trace.summary()));
    console.log("[TRACE LOG FILE]", trace.logPath());
    if (failures.length) {
      console.error("\nFAILURES:", failures);
      process.exitCode = 1;
    } else {
      console.log("\nALL STRESS TRACE CHECKS PASSED!");
    }
  } finally {
    px.close();
    relay.close();
  }
  setTimeout(() => process.exit(process.exitCode || 0), 150);
})().catch((err) => {
  console.error("STRESS TRACE ERROR:", err);
  try { px.close(); } catch (_) {}
  try { relay.close(); } catch (_) {}
  process.exit(1);
});
