import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";

import {
  MasterDatabase,
  DjmdContent,
  acquireCueWriteLock,
} from "../../packages/rekordbox-ts/dist/masterdb/index.js";

const execFileAsync = promisify(execFile);

const BACKUP_DIR =
  process.env.EXPLORER_DATA || join(import.meta.dirname, "../../.amp/in/orb-backup");
const MEDIA = process.env.EXPLORER_STUDIES || join(BACKUP_DIR, "studies");
const DB_PATH = process.env.EXPLORER_DB || join(homedir(), "djbooth-crate/master.db");
const BOOTSTRAP_PATH = join(BACKUP_DIR, "atlas-v2-bootstrap.json");
const WAVEFORMS_PATH = join(BACKUP_DIR, "atlas-v2-waveforms.json");
const HTML_PATH = join(import.meta.dirname, "atlas_v2_app.html");
const assets = new Map();
const recordings = new Map();
const PERSIST_SAMPLES_DIR = join(BACKUP_DIR, "atlas-samples");
const CACHE_DIR = "/tmp/atlas-audio-cache";
const PORT = Number(process.env.PORT || 4810);

mkdirSync(PERSIST_SAMPLES_DIR, { recursive: true });
mkdirSync(CACHE_DIR, { recursive: true });

// In-RAM state for <2ms reads
let bootstrapData = null;
let bootstrapBuf = Buffer.alloc(0);
let bootstrapGzip = Buffer.alloc(0);

let waveformsData = {};
let htmlBuf = null;
let htmlGzip = null;

/** @type {Map<string, Array<any>>} */
let cuesByContentId = new Map();
/** @type {Map<string, Array<{ setIndex: number, track: any }>>} */
let setTrackRefsByContentId = new Map();

let cachedMs = 0;
let startedAtMs = Date.now();

// Persistent writable MasterDatabase handle for <10ms cue writes
let writableDb = null;
let lastKnownDbMtimeMs = 0;
let writeQueue = Promise.resolve();

function cuePointToDto(cp) {
  const isMemory = cp.kind === "memory";
  return {
    id: String(cp.id),
    kind: isMemory ? "memory" : "hot",
    inMsec: Math.round(Number(cp.startSeconds) * 1000),
    outMsec: cp.endSeconds == null ? -1 : Math.round(Number(cp.endSeconds) * 1000),
    hotCueSlot: isMemory ? -1 : Number(cp.slot) - 1,
    comment: String(cp.comment ?? ""),
    color:
      cp.colorTableIndex != null && Number(cp.colorTableIndex) >= 0
        ? Number(cp.colorTableIndex)
        : cp.color != null && Number(cp.color) >= 0
          ? Number(cp.color)
          : 0,
  };
}

function getWritableDb() {
  const currentMtime = statSync(DB_PATH).mtimeMs;
  if (writableDb && currentMtime === lastKnownDbMtimeMs) {
    return writableDb;
  }
  if (writableDb) {
    try {
      writableDb.close();
    } catch {
      // ignore close errors on stale handle
    }
    writableDb = null;
  }
  writableDb = new MasterDatabase({ path: DB_PATH, readonly: false });
  lastKnownDbMtimeMs = currentMtime;
  return writableDb;
}

function rebuildBootstrapBuffers(level = 6) {
  bootstrapBuf = Buffer.from(JSON.stringify(bootstrapData), "utf8");
  bootstrapGzip = gzipSync(bootstrapBuf, { level });
}

function loadHtmlFromDisk() {
  if (existsSync(HTML_PATH)) {
    assets.clear();
    htmlBuf = Buffer.from(
      readFileSync(HTML_PATH, "utf8").replace(/\/(?:practice|titles)\.(?:js|css)"/g, (match) => {
        const name = match.slice(1, -1);
        const bytes = readFileSync(join(import.meta.dirname, name));
        const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
        const path = `/assets/${hash}/${name}`;
        assets.set(path, bytes);
        return path + '"';
      }),
    );
    htmlGzip = gzipSync(htmlBuf, { level: 6 });
  } else {
    htmlBuf = null;
    htmlGzip = null;
  }
}

function loadStudies() {
  recordings.clear();
  bootstrapData.studies = {};
  bootstrapData.practiceSets = [];
  if (!existsSync(MEDIA)) return;
  const read = (name) => JSON.parse(readFileSync(join(MEDIA, name), "utf8"));
  for (const file of readdirSync(MEDIA).filter((name) => /^\d+\.suite\.json$/.test(name))) {
    const id = file.split(".")[0];
    const report = read(file);
    const { offsets, ...stream } = read(`${id}.index.json`);
    const video = join(MEDIA, `${id}.practice.mp4`);
    const fragments = join(MEDIA, `${id}.stream.mp4`);
    if (
      !statSync(video).size ||
      offsets.length !== stream.times.length + 1 ||
      offsets.at(-1) !== statSync(fragments).size ||
      offsets[0] !== Buffer.from(stream.init, "base64").length ||
      offsets.some((n, i) => !Number.isSafeInteger(n) || (i && n <= offsets[i - 1]))
    ) {
      throw new Error(`Incomplete recording ${id}`);
    }
    if (existsSync(join(MEDIA, `${id}.playlist.json`))) {
      const playlist = read(`${id}.playlist.json`);
      bootstrapData.practiceSets.push(playlist);
      for (const [key, wave] of Object.entries(read(`${id}.waves.json`))) {
        if (!/^\d+$/.test(key) || waveformsData[key]) continue;
        waveformsData[key] = { ...wave, audioPath: join(MEDIA, "tracks", key) };
        cuesByContentId.set(key, wave.cues ?? []);
      }
    }
    recordings.set(id, { video, fragments, offsets, wave: gzipSync(JSON.stringify(report.wave)) });
    const stride = Math.ceil(report.wave.length / 3000);
    report.wave = report.wave.filter((_, i) => i % stride === 0);
    bootstrapData.studies[id] = { ...report, stream };
  }
}

function loadCachesIntoRam() {
  const t0 = performance.now();

  bootstrapData = JSON.parse(readFileSync(BOOTSTRAP_PATH, "utf8"));
  waveformsData = JSON.parse(readFileSync(WAVEFORMS_PATH, "utf8"));
  loadHtmlFromDisk();

  cuesByContentId = new Map();
  setTrackRefsByContentId = new Map();

  for (let sIdx = 0; sIdx < (bootstrapData.djSets?.length ?? 0); sIdx++) {
    const set = bootstrapData.djSets[sIdx];
    for (const track of set.tracks ?? []) {
      const cid = String(track.contentId);
      if (!cuesByContentId.has(cid)) {
        cuesByContentId.set(cid, Array.isArray(track.cues) ? track.cues : []);
      }
      let refs = setTrackRefsByContentId.get(cid);
      if (!refs) {
        refs = [];
        setTrackRefsByContentId.set(cid, refs);
      }
      refs.push({ setIndex: sIdx, track });
    }
  }

  // Also seed cues for personal-playlist tracks (including Mac-synced preview tracks!)
  for (const pl of bootstrapData.personalPlaylists ?? []) {
    for (const track of pl.tracks ?? []) {
      const cid = String(track.contentId || track.id || "");
      if (!cid) continue;
      if (!cuesByContentId.has(cid) && Array.isArray(track.cues) && track.cues.length > 0) {
        cuesByContentId.set(cid, track.cues);
      }
    }
  }

  // master.db owns cue edits, including deletion of a track's last cue.
  // Keep snapshot cues only for tracks absent from this library.
  const db = getWritableDb();
  const extraCueRows = db.selectRawRows(`
    SELECT ID, ContentID, Kind, InMsec, OutMsec, Color, ColorTableIndex, Comment
    FROM djmdCue
    WHERE COALESCE(rb_local_deleted, 0) = 0
    ORDER BY CASE WHEN Kind = 0 THEN 0 ELSE 1 END, Kind ASC, InMsec ASC, ID ASC
  `);
  const extraMap = new Map(
    db
      .selectRawRows("SELECT ID FROM djmdContent WHERE COALESCE(rb_local_deleted, 0) = 0")
      .map((r) => [String(r.ID), []]),
  );
  for (const r of extraCueRows) {
    const cid = String(r.ContentID);
    if (!extraMap.has(cid)) continue;
    const kindNum = Number(r.Kind ?? 0);
    const dto = {
      id: String(r.ID),
      kind: kindNum === 0 ? "memory" : "hot",
      inMsec: Number(r.InMsec ?? 0),
      outMsec: r.OutMsec == null ? -1 : Number(r.OutMsec),
      hotCueSlot: kindNum === 0 ? -1 : kindNum - 1,
      comment: String(r.Comment ?? ""),
      color:
        r.ColorTableIndex != null && Number(r.ColorTableIndex) >= 0
          ? Number(r.ColorTableIndex)
          : r.Color != null && Number(r.Color) >= 0
            ? Number(r.Color)
            : 0,
    };
    extraMap.get(cid).push(dto);
  }
  for (const [cid, arr] of extraMap.entries()) {
    if (!cuesByContentId.has(cid)) cuesByContentId.set(cid, arr);
    else if (JSON.stringify(cuesByContentId.get(cid)) !== JSON.stringify(arr))
      updateInMemoryCues(cid, arr, false);
  }

  loadStudies();
  rebuildBootstrapBuffers();
  cachedMs = Math.round((performance.now() - t0) * 100) / 100;
  return cachedMs;
}

function updateInMemoryCues(contentId, updatedCues, rebuild = true) {
  const cid = String(contentId);
  const prevCues = cuesByContentId.get(cid) ?? [];
  cuesByContentId.set(cid, updatedCues);

  // Update summary totals
  if (bootstrapData?.summary) {
    const deltaCues = updatedCues.length - prevCues.length;
    const deltaTracks = (updatedCues.length > 0 ? 1 : 0) - (prevCues.length > 0 ? 1 : 0);
    bootstrapData.summary.totalCues = Math.max(
      0,
      (bootstrapData.summary.totalCues ?? 0) + deltaCues,
    );
    bootstrapData.summary.tracksWithCues = Math.max(
      0,
      (bootstrapData.summary.tracksWithCues ?? 0) + deltaTracks,
    );
    const totalCloud = bootstrapData.summary.totalCloudTracks || 1;
    bootstrapData.summary.cueCoveragePct =
      Math.round((bootstrapData.summary.tracksWithCues / totalCloud) * 1000) / 10;
  }

  // Update every occurrence of this track across DJ Sets + recompute set cue stats
  const refs = setTrackRefsByContentId.get(cid);
  if (refs && refs.length > 0) {
    const touchedSetIndices = new Set();
    for (const ref of refs) {
      ref.track.cues = updatedCues;
      touchedSetIndices.add(ref.setIndex);
    }
    for (const sIdx of touchedSetIndices) {
      const set = bootstrapData.djSets[sIdx];
      if (!set) continue;
      let withCues = 0;
      let totalSetCues = 0;
      for (const tr of set.tracks) {
        const len = tr.cues?.length ?? 0;
        if (len > 0) withCues++;
        totalSetCues += len;
      }
      set.cueCoveragePct =
        set.trackCount === 0 ? 0 : Math.round((withCues / set.trackCount) * 1000) / 10;
      const summarySet = bootstrapData.summary?.tracksAddedBySet?.[sIdx];
      if (summarySet && summarySet.id === set.id) {
        summarySet.cuesCount = totalSetCues;
      }
    }
  }

  for (const playlist of bootstrapData.personalPlaylists ?? []) {
    for (const track of playlist.tracks ?? []) {
      if (String(track.contentId ?? track.id) === cid) track.cues = updatedCues;
    }
  }
  if (rebuild) rebuildBootstrapBuffers(1);
}

function enqueueDbWrite(fn) {
  const run = writeQueue.then(fn, fn);
  writeQueue = run.catch(() => {});
  return run;
}

function acceptsGzip(req) {
  const ae = req.headers["accept-encoding"];
  return typeof ae === "string" && ae.includes("gzip");
}

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-cache",
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 65536) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { statusCode: 400 }));
      }
    });
    req.on("error", reject);
  });
}

// Studio-quality HTTP 206 Range audio streaming
const inflightAudio = new Map();

async function ensureAudioFile(contentId, mode) {
  const entry = waveformsData[contentId];
  if (!entry || !entry.audioPath || !existsSync(entry.audioPath)) return null;

  if (mode === "full") {
    const ext = extname(entry.audioPath).toLowerCase();
    if (ext === ".mp3")
      return { filePath: entry.audioPath, mime: "audio/mpeg", isClip: false, clipStartSec: 0 };
    if (ext === ".m4a")
      return { filePath: entry.audioPath, mime: "audio/mp4", isClip: false, clipStartSec: 0 };

    const cachedFull = join(CACHE_DIR, `${contentId}-full.mp3`);
    if (existsSync(cachedFull))
      return { filePath: cachedFull, mime: "audio/mpeg", isClip: false, clipStartSec: 0 };

    const key = `full:${contentId}`;
    if (!inflightAudio.has(key)) {
      inflightAudio.set(
        key,
        execFileAsync("ffmpeg", [
          "-y",
          "-i",
          entry.audioPath,
          "-vn",
          "-c:a",
          "libmp3lame",
          "-b:a",
          "256k",
          "-ar",
          "44100",
          "-ac",
          "2",
          cachedFull,
        ]).finally(() => inflightAudio.delete(key)),
      );
    }
    await inflightAudio.get(key);
    return { filePath: cachedFull, mime: "audio/mpeg", isClip: false, clipStartSec: 0 };
  }

  // 30-second studio-quality 192kbps stereo drop preview (strictly keyed to waveformsData[cid].startSec)
  const persistFile = join(PERSIST_SAMPLES_DIR, `${contentId}-drop30.mp3`);
  if (existsSync(persistFile)) {
    return {
      filePath: persistFile,
      mime: "audio/mpeg",
      isClip: true,
      clipStartSec: Number(entry.startSec || 0),
    };
  }
  const cachedDrop = join(CACHE_DIR, `${contentId}-drop30.mp3`);
  if (existsSync(cachedDrop)) {
    return {
      filePath: cachedDrop,
      mime: "audio/mpeg",
      isClip: true,
      clipStartSec: Number(entry.startSec || 0),
    };
  }

  const key = `drop:${contentId}`;
  if (!inflightAudio.has(key)) {
    const startSec = Number(entry.startSec ?? 0);
    const clipDur = Math.min(30, Math.max(12, (entry.durationSec || 60) - startSec));
    const fadeOutStart = Math.max(2, clipDur - 1.5);
    inflightAudio.set(
      key,
      execFileAsync("ffmpeg", [
        "-y",
        "-ss",
        String(startSec),
        "-t",
        String(clipDur),
        "-i",
        entry.audioPath,
        "-vn",
        "-af",
        `afade=t=in:st=0:d=0.4,afade=t=out:st=${fadeOutStart}:d=1.5`,
        "-c:a",
        "libmp3lame",
        "-b:a",
        "192k",
        "-ar",
        "44100",
        "-ac",
        "2",
        cachedDrop,
      ]).finally(() => inflightAudio.delete(key)),
    );
  }
  await inflightAudio.get(key);
  return { filePath: cachedDrop, mime: "audio/mpeg" };
}

function streamWithRange(req, res, filePath, mime, offset = 0, limit = statSync(filePath).size) {
  const size = limit - offset;
  const isHead = req.method === "HEAD";
  const range = req.headers.range;

  if (typeof range === "string" && range.startsWith("bytes=")) {
    const [startStr, endStr] = range.slice(6).split("-");
    const start = startStr ? parseInt(startStr, 10) : 0;
    const end = endStr ? Math.min(parseInt(endStr, 10), size - 1) : size - 1;
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < 0 ||
      end >= size ||
      start > end
    ) {
      res.writeHead(416, {
        "Content-Range": `bytes */${size}`,
      });
      res.end();
      return;
    }
    res.writeHead(206, {
      "Content-Type": mime,
      "Content-Range": `bytes ${start}-${end}/${size}`,
      "Accept-Ranges": "bytes",
      "Content-Length": String(end - start + 1),
      "Cache-Control": "private, max-age=3600",
    });
    if (isHead) {
      res.end();
      return;
    }
    const stream = createReadStream(filePath, { start: offset + start, end: offset + end });
    res.on("close", () => stream.destroy());
    stream.pipe(res);
    return;
  }

  res.writeHead(200, {
    "Content-Type": mime,
    "Accept-Ranges": "bytes",
    "Content-Length": String(size),
    "Cache-Control": "private, max-age=3600",
  });
  if (isHead) {
    res.end();
    return;
  }
  const stream = createReadStream(filePath, { start: offset, end: limit - 1 });
  res.on("close", () => stream.destroy());
  stream.pipe(res);
}

// Initial boot load into RAM
loadCachesIntoRam();

process.on("SIGHUP", () => {
  try {
    const ms = loadCachesIntoRam();
    console.log(`[atlas-v2] SIGHUP reloaded caches in ${ms}ms`);
  } catch (err) {
    console.error("[atlas-v2] SIGHUP reload failed:", err);
  }
});

const server = createServer(async (req, res) => {
  try {
    const method = req.method || "GET";

    if (req.headers["sec-fetch-site"] === "cross-site" && method !== "GET" && method !== "HEAD") {
      return sendJson(res, 403, { error: "Use the Explorer to make changes" });
    }

    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname;

    if (method === "GET" || method === "HEAD") {
      if (assets.has(pathname)) {
        res.writeHead(200, {
          "Content-Type": pathname.endsWith(".js") ? "text/javascript" : "text/css",
          "Cache-Control": "private, max-age=86400, immutable",
        });
        return res.end(assets.get(pathname));
      }
      const match =
        /^\/(practice-media|wave|loop|stream)\/(\d+)(?:\/(\d+)\/(\d+)(?:-(\d+))?)?$/.exec(pathname);
      if (match && recordings.has(match[2])) {
        const [, kind, id, a, b, c] = match;
        const record = recordings.get(id);
        const study = bootstrapData.studies[id];
        if (kind === "practice-media" && !a)
          return streamWithRange(req, res, record.video, "video/mp4");
        if (kind === "wave" && !a) {
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Content-Encoding": "gzip",
            "Cache-Control": "private, max-age=3600",
          });
          return res.end(record.wave);
        }
        if (kind === "stream" && Number(a) === study.stream.version) {
          const first = Number(b),
            last = Number(c ?? b);
          if (first <= last && last - first < 8 && last < record.offsets.length - 1) {
            return streamWithRange(
              req,
              res,
              record.fragments,
              "video/mp4",
              record.offsets[first],
              record.offsets[last + 1],
            );
          }
        }
        if (kind === "loop" && !c) {
          const start = Number(a) / 1000,
            length = Number(b) / 1000;
          if (!(length > 0 && length <= 64 && start + length <= study.duration + 0.001))
            return sendJson(res, 400, { error: "Invalid loop" });
          res.setHeader("Content-Type", "audio/flac");
          res.setHeader("Cache-Control", "private, max-age=3600");
          if (method === "HEAD") return res.end();
          const proc = spawn(
            "ffmpeg",
            [
              "-v",
              "error",
              "-ss",
              String(start),
              "-i",
              record.video,
              "-t",
              String(length),
              "-vn",
              "-c:a",
              "flac",
              "-sample_fmt",
              "s16",
              "-f",
              "flac",
              "pipe:1",
            ],
            { stdio: ["ignore", "pipe", "ignore"] },
          );
          res.on("close", () => proc.kill());
          proc.on("error", () => res.destroy());
          return proc.stdout.pipe(res);
        }
      }
    }

    // 1. GET /health
    if ((method === "GET" || method === "HEAD") && pathname === "/health") {
      sendJson(res, 200, {
        ok: true,
        tracks: bootstrapData?.summary?.totalCloudTracks ?? 0,
        waveforms: Object.keys(waveformsData).length,
        htmlLoaded: Boolean(htmlBuf),
        cachedMs,
        uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
      });
      return;
    }

    // 2. GET / or /index.html (pre-gzipped in RAM, <2ms)
    if (
      (method === "GET" || method === "HEAD") &&
      (pathname === "/" || pathname === "/index.html")
    ) {
      if (!htmlBuf && existsSync(HTML_PATH)) {
        loadHtmlFromDisk();
      }
      if (!htmlBuf) {
        const msg = Buffer.from(
          "Atlas V2 frontend (atlas_v2_app.html) is not built yet. Build it and call POST /api/reload.\n",
          "utf8",
        );
        res.writeHead(503, {
          "Content-Type": "text/plain; charset=utf-8",
          "Content-Length": String(msg.length),
          "Cache-Control": "no-cache",
        });
        res.end(method === "HEAD" ? undefined : msg);
        return;
      }
      const useGz = acceptsGzip(req);
      const body = useGz ? htmlGzip : htmlBuf;
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": String(body.length),
        ...(useGz ? { "Content-Encoding": "gzip" } : {}),
        Vary: "Accept-Encoding",
        "Cache-Control": "no-cache",
      });
      res.end(method === "HEAD" ? undefined : body);
      return;
    }

    // 3. GET /api/bootstrap (pre-gzipped in RAM, <2ms)
    if ((method === "GET" || method === "HEAD") && pathname === "/api/bootstrap") {
      const useGz = acceptsGzip(req);
      const body = useGz ? bootstrapGzip : bootstrapBuf;
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": String(body.length),
        ...(useGz ? { "Content-Encoding": "gzip" } : {}),
        Vary: "Accept-Encoding",
        "Cache-Control": "no-cache",
      });
      res.end(method === "HEAD" ? undefined : body);
      return;
    }

    // 4. POST /api/reload (reload JSON caches & HTML from disk into RAM)
    if (method === "POST" && pathname === "/api/reload") {
      const reloadMs = loadCachesIntoRam();
      sendJson(res, 200, {
        ok: true,
        tracks: bootstrapData?.summary?.totalCloudTracks ?? 0,
        waveforms: Object.keys(waveformsData).length,
        htmlLoaded: Boolean(htmlBuf),
        cachedMs: reloadMs,
      });
      return;
    }

    // 5. GET /api/waveform/:contentId (<1ms from RAM)
    const wfMatch = /^\/api\/waveform\/([^/]+)$/.exec(pathname);
    if ((method === "GET" || method === "HEAD") && wfMatch) {
      const contentId = decodeURIComponent(wfMatch[1]);
      const entry = waveformsData[contentId];
      if (!entry) {
        sendJson(res, 404, { error: "Waveform not found" });
        return;
      }
      const cues = cuesByContentId.get(contentId) ?? [];
      const previewOnly = Boolean(
        entry.previewOnly || String(entry.audioPath || "").startsWith(PERSIST_SAMPLES_DIR),
      );
      sendJson(res, 200, {
        contentId,
        bars: entry.bars,
        downbeats: entry.downbeats,
        durationSec: entry.durationSec,
        startSec: entry.startSec,
        previewOnly,
        source:
          entry.audioPath && existsSync(entry.audioPath) ? (previewOnly ? "drop" : "full") : null,
        cues,
      });
      return;
    }

    // 6. POST /api/cues/:contentId (native <10ms persist to master.db + live RAM update)
    const postCueMatch = /^\/api\/cues\/([^/]+)$/.exec(pathname);
    if (method === "POST" && postCueMatch) {
      const contentId = decodeURIComponent(postCueMatch[1]);
      const body = await readJsonBody(req);

      const inMsec = Number(body.inMsec);
      if (!Number.isFinite(inMsec) || inMsec < 0) {
        sendJson(res, 400, { ok: false, error: "inMsec must be a non-negative number" });
        return;
      }

      const rawSlot =
        body.hotCueSlot === undefined || body.hotCueSlot === null ? -1 : Number(body.hotCueSlot);
      if (!Number.isInteger(rawSlot) || rawSlot < -1 || rawSlot > 7) {
        sendJson(res, 400, {
          ok: false,
          error: "hotCueSlot must be -1 (memory cue) or integer 0..7 (Hot Cue A..H)",
        });
        return;
      }

      const comment =
        body.comment === undefined || body.comment === null ? "" : String(body.comment);
      if (comment.length > 255) {
        sendJson(res, 400, { ok: false, error: "comment cannot exceed 255 characters" });
        return;
      }

      const color = body.color === undefined || body.color === null ? 0 : Number(body.color);
      if (!Number.isInteger(color) || color < 0 || color > 62) {
        sendJson(res, 400, {
          ok: false,
          error: "color must be an integer 0..62 (ColorTableIndex)",
        });
        return;
      }

      const outMsec =
        body.outMsec === undefined || body.outMsec === null ? -1 : Number(body.outMsec);
      const isLoop = Number.isFinite(outMsec) && outMsec > inMsec;

      const result = await enqueueDbWrite(async () => {
        const lock = await acquireCueWriteLock(DB_PATH);
        try {
          const db = getWritableDb();
          const contentRow = db.query(DjmdContent).where({ ID: contentId }).first();
          if (!contentRow || Number(contentRow.get("rb_local_deleted") ?? 0) !== 0) {
            return { notFound: true };
          }

          const durationSec = Number(contentRow.get("Length") ?? 0);
          const maxMsec = durationSec > 0 ? durationSec * 1000 : Number.MAX_SAFE_INTEGER;
          const clampedInMsec = Math.min(Math.round(inMsec), maxMsec);
          const clampedOutMsec = isLoop ? Math.min(Math.round(outMsec), maxMsec) : -1;

          const cueInput = {
            ...(body.id ? { id: String(body.id) } : {}),
            kind: rawSlot < 0 ? "memory" : "hot",
            ...(rawSlot >= 0 ? { slot: rawSlot + 1 } : {}),
            type: clampedOutMsec > clampedInMsec ? "loop" : "cue",
            startSeconds: clampedInMsec / 1000,
            ...(clampedOutMsec > clampedInMsec ? { endSeconds: clampedOutMsec / 1000 } : {}),
            activeLoop: false,
            colorTableIndex: color,
            comment,
          };

          const saved = db.upsertContentCue(contentRow, cueInput);
          db.commit();
          lastKnownDbMtimeMs = statSync(DB_PATH).mtimeMs;

          const allCues = db.getContentCues(contentRow).map(cuePointToDto);
          updateInMemoryCues(contentId, allCues);
          return { cue: cuePointToDto(saved), cues: allCues };
        } finally {
          await lock.release();
        }
      });

      if (result.notFound) {
        sendJson(res, 404, { ok: false, error: `Track '${contentId}' not found in master.db` });
        return;
      }
      sendJson(res, 200, { ok: true, cue: result.cue, cues: result.cues });
      return;
    }

    // 7. DELETE /api/cues/:contentId/:cueId (native <10ms delete in master.db + live RAM update)
    const delCueMatch = /^\/api\/cues\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (method === "DELETE" && delCueMatch) {
      const contentId = decodeURIComponent(delCueMatch[1]);
      const cueId = decodeURIComponent(delCueMatch[2]);

      const result = await enqueueDbWrite(async () => {
        const lock = await acquireCueWriteLock(DB_PATH);
        try {
          const db = getWritableDb();
          const contentRow = db.query(DjmdContent).where({ ID: contentId }).first();
          if (!contentRow || Number(contentRow.get("rb_local_deleted") ?? 0) !== 0) {
            return { notFound: `Track '${contentId}' not found in master.db` };
          }

          try {
            db.deleteContentCue(contentRow, cueId);
          } catch (err) {
            return { notFound: err instanceof Error ? err.message : String(err) };
          }
          db.commit();
          lastKnownDbMtimeMs = statSync(DB_PATH).mtimeMs;

          const allCues = db.getContentCues(contentRow).map(cuePointToDto);
          updateInMemoryCues(contentId, allCues);
          return { cues: allCues };
        } finally {
          await lock.release();
        }
      });

      if (result.notFound) {
        sendJson(res, 404, { ok: false, error: result.notFound });
        return;
      }
      sendJson(res, 200, { ok: true, deletedCueId: cueId, cues: result.cues });
      return;
    }

    // 8. GET/HEAD /audio/:contentId?mode=full|drop (studio-quality HTTP 206 Range streaming; defaults to full)
    const audioMatch = /^\/audio\/([^/]+)$/.exec(pathname);
    if ((method === "GET" || method === "HEAD") && audioMatch) {
      const contentId = decodeURIComponent(audioMatch[1]);
      const mode = url.searchParams.get("mode") === "drop" ? "drop" : "full";
      if (method === "HEAD") {
        const entry = waveformsData[contentId];
        if (!entry || !entry.audioPath || !existsSync(entry.audioPath)) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          "X-Preview-Only": String(
            Boolean(entry.previewOnly || entry.audioPath.startsWith(PERSIST_SAMPLES_DIR)),
          ),
          "X-Audio-Is-Clip": String(mode === "drop"),
          "X-Clip-Start-Sec": String(mode === "drop" ? Number(entry.startSec || 0) : 0),
        });
        res.end();
        return;
      }
      const file = await ensureAudioFile(contentId, mode);
      if (!file) {
        sendJson(res, 404, { error: "Track audio not found" });
        return;
      }
      streamWithRange(req, res, file.filePath, file.mime);
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    const status = err && typeof err === "object" && "statusCode" in err ? err.statusCode : 500;
    sendJson(res, Number(status) || 500, {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

function shutdown() {
  server.close(() => {
    if (writableDb) {
      try {
        writableDb.close();
      } catch {
        // ignore
      }
      writableDb = null;
    }
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

server.listen(PORT, "0.0.0.0", () => {
  console.log(
    `[atlas-v2] listening on http://0.0.0.0:${PORT} ` +
      `(tracks=${bootstrapData?.summary?.totalCloudTracks ?? 0}, ` +
      `waveforms=${Object.keys(waveformsData).length}, ` +
      `bootstrapGzip=${Math.round(bootstrapGzip.length / 1024)}KB, ` +
      `html=${htmlBuf ? `${Math.round(htmlGzip.length / 1024)}KB gz` : "not-yet-built"}, ` +
      `loaded in ${cachedMs}ms)`,
  );
});
