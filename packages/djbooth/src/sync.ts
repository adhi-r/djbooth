import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { basename, dirname, extname, join, resolve } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { getAnlzPaths } from "@gakonst/rekordbox/anlz";
import { MasterDatabase } from "@gakonst/rekordbox/masterdb";
import { Cli, z } from "incur";

export type SyncTrackCue = {
  kind: number;
  inMsec: number;
  outMsec: number;
  comment: string;
  color: number;
  colorTableIndex: number;
};

export type SyncTrackTag = {
  category: string;
  label: string;
  status: string;
  evidence: string;
};

export type SyncManifestTrack = {
  contentId: string;
  trackNumber: number;
  artist: string;
  title: string;
  album: string | null;
  genre: string | null;
  comment: string;
  bpm: number | null;
  durationSeconds: number | null;
  fileName: string;
  fileSize: number;
  sha256: string;
  anlzFiles: Array<"DAT" | "EXT" | "2EX">;
  anlzHashes: Partial<Record<"DAT" | "EXT" | "2EX", string>>;
  hasAnalysisJson: boolean;
  analysisJsonSha256?: string;
  cues: SyncTrackCue[];
  tags: SyncTrackTag[];
};

export type SyncManifestPlaylist = {
  playlistId: string;
  folderPath: string[];
  name: string;
  tracks: SyncManifestTrack[];
};

export type SyncManifest = {
  schemaVersion: 1;
  generatedAt: string;
  playlists: SyncManifestPlaylist[];
  totalTracks: number;
  totalBytes: number;
};

export type StartSyncServerOptions = {
  dbPath: string;
  host?: string;
  port?: number;
  token?: string;
  playlistIds?: string[];
};

export type RunningSyncServer = {
  server: Server;
  url: string;
  port: number;
  token: string;
  close: () => Promise<void>;
};

export type SyncPullOptions = {
  baseUrl: string;
  token: string;
  copyTo: string;
  dbPath?: string;
  playlistIds?: string[];
  concurrency?: number;
  dryRun?: boolean;
  onProgress?: (message: string) => void;
};

export type SyncPullResult = {
  playlists: number;
  totalTracks: number;
  skippedExisting: number;
  downloadedTracks: number;
  anlzFilesDownloaded: number;
  bytesTransferred: number;
  manifestMs: number;
  downloadMs: number;
  throughputMBps: number;
  dryRun: boolean;
  tracks: Array<{
    contentId: string;
    artist: string;
    title: string;
    sha256: string;
    status: "skipped_existing" | "downloaded" | "planned";
    localAudioPath: string;
    localAnlzDir: string | null;
  }>;
};

const ANLZ_EXTS = ["DAT", "EXT", "2EX"] as const;

async function hashFileSha256(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(filePath), hash);
  return hash.digest("hex");
}

function safeTokenMatch(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function extractAuthToken(req: IncomingMessage): string | undefined {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) {
    return auth.slice("Bearer ".length).trim();
  }
  const header = req.headers["x-sync-token"];
  return typeof header === "string" ? header.trim() : undefined;
}

function resolveAnlzPathsForTrack(
  db: MasterDatabase,
  audioPath: string,
  analysisDataPath: string | null,
): Record<"DAT" | "EXT" | "2EX", string | undefined> {
  const sibling = `${audioPath.slice(0, audioPath.length - extname(audioPath).length)}.rekordbox`;
  if (existsSync(sibling)) return getAnlzPaths(sibling);
  if (analysisDataPath) {
    const rel = analysisDataPath.replace(/^[/\\]+/u, "").replaceAll("\\", "/");
    const dbDir = join(db.shareDirectory, dirname(rel));
    if (existsSync(dbDir)) return getAnlzPaths(dbDir);
  }
  return { DAT: undefined, EXT: undefined, "2EX": undefined };
}

function buildPlaylistPathMap(
  db: MasterDatabase,
): Map<string, { folderPath: string[]; name: string }> {
  const rows = db.selectRawRows<{
    ID: string;
    Name: string;
    ParentID: string | null;
    Attribute: number;
  }>(`SELECT ID, Name, ParentID, Attribute FROM djmdPlaylist WHERE rb_local_deleted = 0`);
  const byId = new Map(rows.map((r) => [String(r.ID), r]));
  const result = new Map<string, { folderPath: string[]; name: string }>();
  for (const row of rows) {
    if (row.Attribute === 1) continue;
    const folders: string[] = [];
    let parentId = row.ParentID ? String(row.ParentID) : "";
    let guard = 0;
    while (parentId && parentId !== "root" && guard++ < 16) {
      const parent = byId.get(parentId);
      if (!parent) break;
      folders.unshift(parent.Name);
      parentId = parent.ParentID ? String(parent.ParentID) : "";
    }
    result.set(String(row.ID), { folderPath: folders, name: row.Name });
  }
  return result;
}

async function runBounded<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const count = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (true) {
        const index = next++;
        if (index >= items.length) return;
        await worker(items[index]!);
      }
    }),
  );
}

/**
 * Start a zero-copy, range-capable, token-authenticated HTTP sync server over a Rekordbox master.db.
 * Eliminates tar packing, splitting, RPC double-hops, and temporary disk copies.
 */
export async function startSyncServer(options: StartSyncServerOptions): Promise<RunningSyncServer> {
  const dbPath = await realpath(resolve(options.dbPath));
  const token = options.token || randomBytes(24).toString("hex");
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? Number(process.env.PORT || 4799);
  const filterIds = options.playlistIds?.length ? new Set(options.playlistIds.map(String)) : null;

  const shaCache = new Map<string, { mtimeMs: number; size: number; sha256: string }>();
  const audioByContentId = new Map<string, { path: string; size: number }>();
  const anlzByContentId = new Map<string, Record<"DAT" | "EXT" | "2EX", string | undefined>>();
  const analysisJsonByContentId = new Map<string, string>();

  async function cachedSha256(
    filePath: string,
  ): Promise<{ mtimeMs: number; size: number; sha256: string }> {
    const info = await stat(filePath);
    let cached = shaCache.get(filePath);
    if (!cached || cached.mtimeMs !== info.mtimeMs || cached.size !== info.size) {
      cached = {
        mtimeMs: info.mtimeMs,
        size: info.size,
        sha256: await hashFileSha256(filePath),
      };
      shaCache.set(filePath, cached);
    }
    return cached;
  }

  async function buildManifest(requestedPlaylistIds?: Set<string> | null): Promise<SyncManifest> {
    const db = new MasterDatabase({ path: dbPath, readonly: true });
    try {
      const hasTags = db.hasTable("djbooth_track_tags") && db.hasTable("djbooth_tag_terms");
      const pathMap = buildPlaylistPathMap(db);
      const effectiveFilter = requestedPlaylistIds ?? filterIds;
      const targetIds = [...pathMap.keys()].filter(
        (id) => !effectiveFilter || effectiveFilter.has(id),
      );

      const playlists: SyncManifestPlaylist[] = [];
      const seenTrackSizes = new Map<string, number>();

      for (const playlistId of targetIds) {
        const meta = pathMap.get(playlistId)!;
        const rows = db.selectRawRows<{
          TrackNo: number;
          contentId: string;
          Title: string | null;
          Artist: string | null;
          Album: string | null;
          Genre: string | null;
          Comment: string | null;
          BPM: number | null;
          Length: number | null;
          FolderPath: string | null;
          AnalysisDataPath: string | null;
        }>(
          `SELECT sp.TrackNo, c.ID as contentId, c.Title, a.Name as Artist, al.Name as Album,
                  g.Name as Genre, c.Commnt as Comment, c.BPM, c.Length, c.FolderPath, c.AnalysisDataPath
           FROM djmdSongPlaylist sp
           JOIN djmdContent c ON c.ID = sp.ContentID
           LEFT JOIN djmdArtist a ON a.ID = c.ArtistID
           LEFT JOIN djmdAlbum al ON al.ID = c.AlbumID
           LEFT JOIN djmdGenre g ON g.ID = c.GenreID
           WHERE sp.PlaylistID = ? AND sp.rb_local_deleted = 0
           ORDER BY sp.TrackNo ASC`,
          [playlistId],
        );

        const tracks: SyncManifestTrack[] = [];
        for (const r of rows) {
          if (!r.FolderPath || !existsSync(r.FolderPath)) continue;
          const cid = String(r.contentId);
          const info = await stat(r.FolderPath);
          if (!info.isFile()) continue;

          let cached = shaCache.get(r.FolderPath);
          if (!cached || cached.mtimeMs !== info.mtimeMs || cached.size !== info.size) {
            cached = {
              mtimeMs: info.mtimeMs,
              size: info.size,
              sha256: await hashFileSha256(r.FolderPath),
            };
            shaCache.set(r.FolderPath, cached);
          }

          audioByContentId.set(cid, { path: r.FolderPath, size: info.size });
          const anlz = resolveAnlzPathsForTrack(db, r.FolderPath, r.AnalysisDataPath);
          anlzByContentId.set(cid, anlz);

          const anlzHashes: Partial<Record<"DAT" | "EXT" | "2EX", string>> = {};
          for (const ext of ANLZ_EXTS) {
            const p = anlz[ext];
            if (p && existsSync(p)) {
              anlzHashes[ext] = (await cachedSha256(p)).sha256;
            }
          }

          const siblingAnalysisJson = join(
            `${r.FolderPath.slice(0, r.FolderPath.length - extname(r.FolderPath).length)}.rekordbox`,
            "analysis.json",
          );
          let analysisJsonSha256: string | undefined;
          if (existsSync(siblingAnalysisJson)) {
            analysisJsonByContentId.set(cid, siblingAnalysisJson);
            analysisJsonSha256 = (await cachedSha256(siblingAnalysisJson)).sha256;
          }

          const cues = db
            .selectRawRows<{
              Kind: number;
              InMsec: number;
              OutMsec: number;
              Comment: string | null;
              Color: number | null;
              ColorTableIndex: number | null;
            }>(
              `SELECT Kind, InMsec, OutMsec, Comment, Color, ColorTableIndex
               FROM djmdCue WHERE ContentID = ? AND rb_local_deleted = 0
               ORDER BY InMsec ASC`,
              [cid],
            )
            .map((c) => ({
              kind: c.Kind,
              inMsec: c.InMsec,
              outMsec: c.OutMsec,
              comment: c.Comment ?? "",
              color: c.Color ?? -1,
              colorTableIndex: c.ColorTableIndex ?? 0,
            }));

          const tags = hasTags
            ? db.selectRawRows<SyncTrackTag>(
                `SELECT t.category, t.label, a.status, a.evidence
                   FROM djbooth_track_tags a
                   JOIN djbooth_tag_terms t ON t.id = a.term_id
                   WHERE a.content_id = ?`,
                [cid],
              )
            : [];

          seenTrackSizes.set(cached.sha256, info.size);
          tracks.push({
            contentId: cid,
            trackNumber: r.TrackNo,
            artist: r.Artist ?? "Unknown Artist",
            title: r.Title ?? basename(r.FolderPath),
            album: r.Album ?? null,
            genre: r.Genre ?? null,
            comment: r.Comment ?? "",
            bpm: r.BPM ? r.BPM / 100 : null,
            durationSeconds: r.Length ?? null,
            fileName: basename(r.FolderPath),
            fileSize: info.size,
            sha256: cached.sha256,
            anlzFiles: ANLZ_EXTS.filter((ext) => Boolean(anlz[ext])),
            anlzHashes,
            hasAnalysisJson: Boolean(analysisJsonSha256),
            ...(analysisJsonSha256 ? { analysisJsonSha256 } : {}),
            cues,
            tags,
          });
        }

        if (tracks.length) {
          playlists.push({ playlistId, folderPath: meta.folderPath, name: meta.name, tracks });
        }
      }

      const totalBytes = [...seenTrackSizes.values()].reduce((a, b) => a + b, 0);
      return {
        schemaVersion: 1,
        generatedAt: new Date().toISOString(),
        playlists,
        totalTracks: seenTrackSizes.size,
        totalBytes,
      };
    } finally {
      db.close();
    }
  }

  function sendJson(res: ServerResponse, status: number, body: unknown): void {
    const payload = Buffer.from(JSON.stringify(body));
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": String(payload.length),
      "Cache-Control": "no-store",
    });
    res.end(payload);
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      if (url.pathname === "/health") {
        sendJson(res, 200, { ok: true });
        return;
      }

      if (!safeTokenMatch(extractAuthToken(req), token)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }

      if (url.pathname === "/manifest" && req.method === "GET") {
        const plParam = url.searchParams.get("playlists");
        const reqFilter = plParam
          ? new Set(
              plParam
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean),
            )
          : null;
        const manifest = await buildManifest(reqFilter);
        sendJson(res, 200, manifest);
        return;
      }

      const audioMatch = /^\/audio\/([^/]+)$/u.exec(url.pathname);
      if (audioMatch && req.method === "GET") {
        const cid = decodeURIComponent(audioMatch[1]!);
        if (!audioByContentId.has(cid)) await buildManifest();
        const entry = audioByContentId.get(cid);
        if (!entry || !existsSync(entry.path)) {
          sendJson(res, 404, { error: "Audio not found" });
          return;
        }
        const total = entry.size;
        const rangeHeader = req.headers.range;
        if (typeof rangeHeader === "string" && rangeHeader.startsWith("bytes=")) {
          const [startStr, endStr] = rangeHeader.slice("bytes=".length).split("-");
          const start = startStr ? Number.parseInt(startStr, 10) : 0;
          const end = endStr ? Number.parseInt(endStr, 10) : total - 1;
          if (
            !Number.isFinite(start) ||
            !Number.isFinite(end) ||
            start < 0 ||
            end >= total ||
            start > end
          ) {
            res.writeHead(416, { "Content-Range": `bytes */${total}` });
            res.end();
            return;
          }
          res.writeHead(206, {
            "Content-Type": "application/octet-stream",
            "Content-Range": `bytes ${start}-${end}/${total}`,
            "Accept-Ranges": "bytes",
            "Content-Length": String(end - start + 1),
          });
          createReadStream(entry.path, { start, end, highWaterMark: 256 * 1024 }).pipe(res);
          return;
        }

        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Accept-Ranges": "bytes",
          "Content-Length": String(total),
        });
        createReadStream(entry.path, { highWaterMark: 256 * 1024 }).pipe(res);
        return;
      }

      const analysisJsonMatch = /^\/anlz\/([^/]+)\/analysis\.json$/u.exec(url.pathname);
      if (analysisJsonMatch && req.method === "GET") {
        const cid = decodeURIComponent(analysisJsonMatch[1]!);
        if (!analysisJsonByContentId.has(cid)) await buildManifest();
        const filePath = analysisJsonByContentId.get(cid);
        if (!filePath || !existsSync(filePath)) {
          sendJson(res, 404, { error: "analysis.json not found" });
          return;
        }
        const data = await readFile(filePath);
        const sha256 = createHash("sha256").update(data).digest("hex");
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": String(data.length),
          "X-Content-SHA256": sha256,
          ETag: `"${sha256}"`,
        });
        res.end(data);
        return;
      }

      const anlzMatch = /^\/anlz\/([^/]+)\/(DAT|EXT|2EX)$/u.exec(url.pathname);
      if (anlzMatch && req.method === "GET") {
        const cid = decodeURIComponent(anlzMatch[1]!);
        const ext = anlzMatch[2] as "DAT" | "EXT" | "2EX";
        if (!anlzByContentId.has(cid)) await buildManifest();
        const filePath = anlzByContentId.get(cid)?.[ext];
        if (!filePath || !existsSync(filePath)) {
          sendJson(res, 404, { error: "ANLZ file not found" });
          return;
        }
        const data = await readFile(filePath);
        const sha256 = createHash("sha256").update(data).digest("hex");
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(data.length),
          "X-Content-SHA256": sha256,
          ETag: `"${sha256}"`,
        });
        res.end(data);
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (error) {
      sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(requestedPort, host, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;
  return {
    server,
    url: `http://${host}:${actualPort}`,
    port: actualPort,
    token,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      }),
  };
}

/**
 * Pull missing tracks + precomputed ANLZ directly into their final content-addressed paths
 * over concurrent HTTP streams with on-the-fly SHA-256 verification (zero tar/split/double-copy).
 */
export async function runSyncPull(options: SyncPullOptions): Promise<SyncPullResult> {
  const baseUrl = options.baseUrl.replace(/\/+$/u, "");
  const concurrency = Math.min(32, Math.max(1, options.concurrency ?? 8));
  const copyTo = resolve(options.copyTo);
  const headers = { Authorization: `Bearer ${options.token}` };

  const manifestStart = performance.now();
  const query = options.playlistIds?.length
    ? `?playlists=${encodeURIComponent(options.playlistIds.join(","))}`
    : "";
  const manifestRes = await fetch(`${baseUrl}/manifest${query}`, { headers });
  if (!manifestRes.ok) {
    throw new Error(
      `Sync manifest fetch failed (${manifestRes.status}): ${await manifestRes.text()}`,
    );
  }
  const manifest = (await manifestRes.json()) as SyncManifest;
  const manifestMs = Math.round(performance.now() - manifestStart);

  // Deduplicate tracks across playlists by content-addressed sha256
  const uniqueTracks = new Map<string, SyncManifestTrack>();
  for (const pl of manifest.playlists) {
    for (const tr of pl.tracks) {
      if (!uniqueTracks.has(tr.sha256)) uniqueTracks.set(tr.sha256, tr);
    }
  }

  const downloadStart = performance.now();
  let skippedExisting = 0;
  let downloadedTracks = 0;
  let anlzFilesDownloaded = 0;
  let bytesTransferred = 0;
  let completedCount = 0;
  const results: SyncPullResult["tracks"] = [];
  const totalUnique = uniqueTracks.size;

  if (!options.dryRun) {
    await mkdir(copyTo, { recursive: true });
  }

  await runBounded([...uniqueTracks.values()], concurrency, async (track) => {
    const destDir = join(copyTo, track.sha256);
    const destAudio = join(destDir, track.fileName);
    const stem = track.fileName.slice(0, track.fileName.length - extname(track.fileName).length);
    const destAnlzDir = track.anlzFiles.length ? join(destDir, `${stem}.rekordbox`) : null;

    // Fast skip if content-addressed audio already exists with matching byte size
    const existingInfo = await stat(destAudio).catch(() => null);
    if (existingInfo?.isFile() && existingInfo.size === track.fileSize) {
      skippedExisting++;
      completedCount++;
      results.push({
        contentId: track.contentId,
        artist: track.artist,
        title: track.title,
        sha256: track.sha256,
        status: "skipped_existing",
        localAudioPath: destAudio,
        localAnlzDir: destAnlzDir && existsSync(destAnlzDir) ? destAnlzDir : null,
      });
      return;
    }

    if (options.dryRun) {
      completedCount++;
      results.push({
        contentId: track.contentId,
        artist: track.artist,
        title: track.title,
        sha256: track.sha256,
        status: "planned",
        localAudioPath: destAudio,
        localAnlzDir: destAnlzDir,
      });
      return;
    }

    await mkdir(destDir, { recursive: true });
    const tmpAudio = `${destAudio}.part-${randomBytes(4).toString("hex")}`;
    const audioRes = await fetch(`${baseUrl}/audio/${encodeURIComponent(track.contentId)}`, {
      headers,
    });
    if (!audioRes.ok || !audioRes.body) {
      throw new Error(`Failed downloading audio ${track.contentId} (${audioRes.status})`);
    }

    const hash = createHash("sha256");
    let trackBytes = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        hash.update(chunk);
        trackBytes += chunk.length;
        cb(null, chunk);
      },
    });

    try {
      await pipeline(
        audioRes.body as unknown as NodeJS.ReadableStream,
        meter,
        createWriteStream(tmpAudio),
      );
      const digest = hash.digest("hex");
      if (digest !== track.sha256) {
        throw new Error(
          `SHA-256 mismatch for ${track.artist} — ${track.title}: expected ${track.sha256}, got ${digest}`,
        );
      }
      await rename(tmpAudio, destAudio);
    } catch (error) {
      await rm(tmpAudio, { force: true }).catch(() => undefined);
      throw error;
    }

    bytesTransferred += trackBytes;
    downloadedTracks++;

    // Stream sibling ANLZ files in parallel
    if (destAnlzDir && track.anlzFiles.length) {
      await mkdir(destAnlzDir, { recursive: true });
      await Promise.all(
        track.anlzFiles.map(async (ext) => {
          const anlzRes = await fetch(
            `${baseUrl}/anlz/${encodeURIComponent(track.contentId)}/${ext}`,
            { headers },
          );
          if (!anlzRes.ok) {
            throw new Error(
              `Failed downloading ANLZ ${ext} for ${track.contentId} (${anlzRes.status})`,
            );
          }
          const buf = Buffer.from(await anlzRes.arrayBuffer());
          await writeFile(join(destAnlzDir, `ANLZ0000.${ext}`), buf);
          bytesTransferred += buf.length;
          anlzFilesDownloaded++;
        }),
      );
    }

    completedCount++;
    const elapsedSec = Math.max(0.05, (performance.now() - downloadStart) / 1000);
    const mbps = (bytesTransferred / 1024 / 1024 / elapsedSec).toFixed(1);
    options.onProgress?.(
      `[sync] ${completedCount}/${totalUnique} tracks (${mbps} MB/s, ${skippedExisting} cached)`,
    );

    results.push({
      contentId: track.contentId,
      artist: track.artist,
      title: track.title,
      sha256: track.sha256,
      status: "downloaded",
      localAudioPath: destAudio,
      localAnlzDir: destAnlzDir,
    });
  });

  const downloadMs = Math.round(performance.now() - downloadStart);
  const throughputMBps =
    downloadMs > 0
      ? Math.round((bytesTransferred / 1024 / 1024 / (downloadMs / 1000)) * 10) / 10
      : 0;

  return {
    playlists: manifest.playlists.length,
    totalTracks: totalUnique,
    skippedExisting,
    downloadedTracks,
    anlzFilesDownloaded,
    bytesTransferred,
    manifestMs,
    downloadMs,
    throughputMBps,
    dryRun: Boolean(options.dryRun),
    tracks: results,
  };
}

export const syncCli = Cli.create("sync", {
  description:
    "Zero-tar streaming HTTP sync between cloud crate and local Mac library (incremental, content-addressed, verified on the fly).",
});

syncCli.command("serve", {
  description: "Serve master.db playlists, audio, and ANLZ files over zero-copy streaming HTTP.",
  options: z.object({
    path: z.string().describe("Rekordbox master.db path"),
    host: z.string().default("127.0.0.1").describe("Bind host"),
    port: z.coerce.number().int().min(0).max(65535).default(4799).describe("Listen port"),
    token: z.string().optional().describe("Bearer/X-Sync-Token secret (auto-generated if omitted)"),
    playlists: z.string().optional().describe("Optional comma-separated playlist IDs to expose"),
  }),
  async run({ options }) {
    const running = await startSyncServer({
      dbPath: options.path,
      host: options.host,
      port: options.port,
      ...(options.token ? { token: options.token } : {}),
      ...(options.playlists
        ? {
            playlistIds: options.playlists
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
          }
        : {}),
    });
    process.stderr.write(`[sync] serving ${options.path} at ${running.url}\n`);
    process.stdout.write(
      JSON.stringify({ url: running.url, port: running.port, token: running.token }) + "\n",
    );
    await new Promise<void>((resolveSignal) => {
      const stop = () => {
        void running.close().finally(resolveSignal);
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
    return { stopped: true };
  },
});

syncCli.command("pull", {
  description:
    "Incrementally stream missing audio + ANLZ directly into content-addressed local paths with concurrent HTTP.",
  args: z.object({
    url: z.string().url().describe("Sync server base URL (e.g. Amp portal URL)"),
  }),
  options: z.object({
    token: z.string().min(1).describe("Sync server auth token"),
    copyTo: z.string().min(1).describe("Local content-addressed destination directory"),
    playlists: z.string().optional().describe("Optional comma-separated playlist IDs to pull"),
    concurrency: z.coerce
      .number()
      .int()
      .min(1)
      .max(32)
      .default(8)
      .describe("Concurrent HTTP streams"),
    dryRun: z.boolean().default(false).describe("Inspect diff without downloading"),
  }),
  async run({ args, options }) {
    return runSyncPull({
      baseUrl: args.url,
      token: options.token,
      copyTo: options.copyTo,
      ...(options.playlists
        ? {
            playlistIds: options.playlists
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
          }
        : {}),
      concurrency: options.concurrency,
      dryRun: options.dryRun,
      onProgress: (line) => process.stderr.write(`${line}\n`),
    });
  },
});
