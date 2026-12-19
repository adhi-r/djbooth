import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { extname } from "node:path";
import { promisify } from "node:util";

import { acquireCueWriteLock, DjmdContent, MasterDatabase } from "@gakonst/rekordbox/masterdb";
import { Cli, z } from "incur";

const execFileAsync = promisify(execFile);

export const qualityTierSchema = z.enum([
  "lossless",
  "high",
  "streaming",
  "low",
  "excerpt",
  "unknown",
]);
export type QualityTier = z.infer<typeof qualityTierSchema>;

export const acquisitionSourceSchema = z.enum([
  "bandcamp",
  "soulseek",
  "store",
  "ytdlp",
  "set_extract",
  "local",
  "unknown",
]);
export type AcquisitionSource = z.infer<typeof acquisitionSourceSchema>;

export type AudioProbeResult = {
  codec: string | null;
  container: string | null;
  bitrateKbps: number | null;
  sampleRate: number | null;
  bitDepth: number | null;
  channels: number | null;
  durationSeconds?: number | null;
  isLossless: boolean;
  fileSize: number;
  fileMtimeMs: number;
};

export type AudioProber = (filePath: string) => Promise<AudioProbeResult | null>;

export type TrackQualityRow = {
  content_id: string;
  quality_tier: QualityTier;
  quality_score: number;
  codec: string | null;
  container: string | null;
  bitrate_kbps: number | null;
  sample_rate: number | null;
  bit_depth: number | null;
  channels: number | null;
  is_lossless: number;
  acquisition_source: AcquisitionSource;
  source_url: string | null;
  set_source: string | null;
  purchase_url: string | null;
  upgrade_note: string | null;
  upgraded_from: string | null;
  file_path: string | null;
  file_size: number | null;
  file_mtime_ms: number | null;
  checked_at: string;
};

export type ContentRecord = {
  id: string;
  title: string;
  artist: string;
  folderPath: string;
  comment: string;
  lengthSeconds?: number | null;
  bitRate: number | null;
  sampleRate: number | null;
  bitDepth: number | null;
};

const LOSSLESS_CODECS = new Set([
  "flac",
  "alac",
  "pcm_s16le",
  "pcm_s24le",
  "pcm_s32le",
  "pcm_s16be",
  "pcm_s24be",
  "pcm_s32be",
  "pcm_f32le",
  "pcm_f32be",
  "wavpack",
  "ape",
]);

export const TIER_RANK: Record<QualityTier, number> = {
  unknown: 0,
  excerpt: 1,
  low: 2,
  streaming: 3,
  high: 4,
  lossless: 5,
};

const TIER_SCORES: Record<QualityTier, number> = {
  lossless: 100,
  high: 75,
  streaming: 40,
  low: 15,
  excerpt: 5,
  unknown: 0,
};

const STORE_HOST_PATTERNS = [
  "bandcamp.com",
  "beatport.com",
  "junodownload.com",
  "boomkat.com",
  "qobuz.com",
  "traxsource.com",
  "bleep.com",
  "hardwax.com",
];

const PROBE_CONCURRENCY = 6;

export type LoudnessCategory =
  | "normal"
  | "quiet_rip"
  | "quiet_excerpt"
  | "under_gained_master"
  | "dynamic_master"
  | "stock_loop";

export type TrackLoudnessRow = {
  content_id: string;
  file_path?: string;
  file_size?: number;
  file_mtime_ms?: number;
  integrated_lufs: number | null;
  true_peak_dbtp: number | null;
  range_lu: number | null;
  error: string | null;
};

export function isStockRekordboxLoop(artist: string, folderPath: string): boolean {
  const normalizedArtist = artist.trim().toLowerCase();
  const normalizedPath = folderPath.replaceAll("\\", "/").toLowerCase();
  return (
    normalizedArtist === "rekordbox" ||
    normalizedPath.includes("/rekordbox/sampler/") ||
    normalizedPath.includes("/pioneer/rekordbox/sampler/")
  );
}

/**
 * Separate actionable quiet rips / under-gained masters from healthy dynamic lossless masters
 * (ambient, dub, 90s/00s masters peaking near full scale) and Rekordbox stock sampler loops.
 */
export function classifyQuietTrack(input: {
  tier: QualityTier;
  integratedLufs: number | null;
  truePeakDbtp: number | null;
  medianLufs: number | null;
  artist?: string;
  folderPath?: string;
}): LoudnessCategory {
  if (
    input.integratedLufs === null ||
    input.medianLufs === null ||
    input.integratedLufs >= input.medianLufs - 4
  ) {
    return "normal";
  }
  if (isStockRekordboxLoop(input.artist ?? "", input.folderPath ?? "")) {
    return "stock_loop";
  }
  if (input.tier === "excerpt") {
    return "quiet_excerpt";
  }
  if (input.tier === "lossless" || input.tier === "high") {
    if (
      input.integratedLufs < input.medianLufs - 8 &&
      input.truePeakDbtp !== null &&
      input.truePeakDbtp < -4
    ) {
      return "under_gained_master";
    }
    return "dynamic_master";
  }
  return "quiet_rip";
}

export function classifyQuality(input: {
  codec: string | null;
  bitrateKbps: number | null;
  isLossless?: boolean;
  isSetExtract?: boolean;
}): { tier: QualityTier; score: number } {
  if (input.isSetExtract) {
    return { tier: "excerpt", score: TIER_SCORES.excerpt };
  }
  const codec = input.codec?.toLowerCase() ?? null;
  const lossless = Boolean(input.isLossless || (codec && LOSSLESS_CODECS.has(codec)));
  if (lossless) {
    return { tier: "lossless", score: TIER_SCORES.lossless };
  }
  if (input.bitrateKbps !== null && input.bitrateKbps >= 256) {
    return { tier: "high", score: TIER_SCORES.high };
  }
  if (input.bitrateKbps !== null && input.bitrateKbps >= 120) {
    return { tier: "streaming", score: TIER_SCORES.streaming };
  }
  if (input.bitrateKbps !== null && input.bitrateKbps > 0) {
    return { tier: "low", score: TIER_SCORES.low };
  }
  return { tier: "unknown", score: TIER_SCORES.unknown };
}

function isPurchaseStoreUrl(url: string | null): boolean {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return STORE_HOST_PATTERNS.some((domain) => host === domain || host.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

function isBandcampUrl(url: string | null): boolean {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "bandcamp.com" || host.endsWith(".bandcamp.com");
  } catch {
    return false;
  }
}

export function parseProvenance(input: { comment: string; folderPath: string; title: string }): {
  acquisitionSource: AcquisitionSource;
  sourceUrl: string | null;
  setSource: string | null;
  purchaseUrl: string | null;
  isSetExtract: boolean;
} {
  const comment = input.comment ?? "";
  const lines = comment.split(/\r?\n/u).map((line) => line.trim());
  const field = (prefix: string): string | null => {
    const match = lines.find((line) => line.startsWith(prefix));
    if (!match) return null;
    const value = match.slice(prefix.length).trim();
    return value || null;
  };

  const acquisitionLine = field("Acquisition:")?.toLowerCase() ?? "";
  const mediaSource = field("Media source:");
  const setUrl = field("Set URL:");
  const setTitle = field("Set:");
  const excerptLine = field("Set excerpt:");

  const isSetExtract =
    Boolean(excerptLine) ||
    acquisitionLine.includes("set-excerpt") ||
    acquisitionLine.includes("excerpt") ||
    /\[set extract\]/iu.test(input.title) ||
    /\[set-extract-/iu.test(input.folderPath);

  const sourceUrl = mediaSource ?? (isSetExtract ? setUrl : null);
  let purchaseUrl: string | null = isPurchaseStoreUrl(mediaSource) ? mediaSource : null;

  let acquisitionSource: AcquisitionSource = "unknown";
  if (isSetExtract) {
    acquisitionSource = "set_extract";
  } else if (acquisitionLine.startsWith("slsk") || acquisitionLine.includes("soulseek")) {
    acquisitionSource = "soulseek";
  } else if (acquisitionLine.startsWith("bandcamp")) {
    acquisitionSource = "bandcamp";
    if (!purchaseUrl && isBandcampUrl(mediaSource)) purchaseUrl = mediaSource;
  } else if (acquisitionLine.startsWith("store") || acquisitionLine.startsWith("purchase")) {
    acquisitionSource = "store";
  } else if (acquisitionLine.startsWith("ytdlp") || acquisitionLine.includes("youtube")) {
    acquisitionSource = "ytdlp";
  } else if (isBandcampUrl(mediaSource)) {
    acquisitionSource = "bandcamp";
  } else if (isPurchaseStoreUrl(mediaSource)) {
    acquisitionSource = "store";
  } else if (input.folderPath) {
    acquisitionSource = "local";
  }

  return {
    acquisitionSource,
    sourceUrl,
    setSource: setTitle,
    purchaseUrl,
    isSetExtract,
  };
}

export async function probeAudioFile(filePath: string): Promise<AudioProbeResult | null> {
  let fileStat;
  try {
    fileStat = await stat(filePath);
  } catch {
    return null;
  }

  const ext = extname(filePath).replace(/^\./u, "").toLowerCase() || null;

  try {
    const { stdout } = await execFileAsync("ffprobe", [
      "-v",
      "error",
      "-select_streams",
      "a:0",
      "-show_entries",
      "stream=codec_name,bit_rate,sample_rate,bits_per_raw_sample,bits_per_sample,channels:format=format_name,bit_rate,duration",
      "-of",
      "json",
      filePath,
    ]);
    const parsed = JSON.parse(stdout) as {
      streams?: Array<{
        codec_name?: string;
        bit_rate?: string;
        sample_rate?: string;
        bits_per_raw_sample?: string;
        bits_per_sample?: string;
        channels?: number;
      }>;
      format?: {
        format_name?: string;
        bit_rate?: string;
        duration?: string;
      };
    };
    const stream = parsed.streams?.[0];
    const codec = stream?.codec_name?.toLowerCase() ?? null;
    const rawBitrate = Number(stream?.bit_rate ?? parsed.format?.bit_rate ?? 0);
    const bitrateKbps =
      Number.isFinite(rawBitrate) && rawBitrate > 0 ? Math.round(rawBitrate / 1000) : null;
    const rawSampleRate = Number(stream?.sample_rate ?? 0);
    const sampleRate =
      Number.isFinite(rawSampleRate) && rawSampleRate > 0 ? Math.round(rawSampleRate) : null;
    const rawBitDepth = Number(stream?.bits_per_raw_sample ?? stream?.bits_per_sample ?? 0);
    const bitDepth =
      Number.isFinite(rawBitDepth) && rawBitDepth > 0 ? Math.round(rawBitDepth) : null;
    const rawDuration = Number(parsed.format?.duration ?? 0);
    const durationSeconds =
      Number.isFinite(rawDuration) && rawDuration > 0 ? Math.round(rawDuration) : null;
    const channels =
      typeof stream?.channels === "number" && stream.channels > 0 ? stream.channels : null;
    const isLossless = Boolean(codec && LOSSLESS_CODECS.has(codec));

    return {
      codec,
      container: ext ?? parsed.format?.format_name?.split(",")[0] ?? null,
      bitrateKbps,
      sampleRate,
      bitDepth,
      channels,
      durationSeconds,
      isLossless,
      fileSize: fileStat.size,
      fileMtimeMs: Math.round(fileStat.mtimeMs),
    };
  } catch {
    return {
      codec: null,
      container: ext,
      bitrateKbps: null,
      sampleRate: null,
      bitDepth: null,
      channels: null,
      durationSeconds: null,
      isLossless: false,
      fileSize: fileStat.size,
      fileMtimeMs: Math.round(fileStat.mtimeMs),
    };
  }
}

function resolvePlaylistId(db: MasterDatabase, selector: string): string {
  const playlists = db.listPlaylists();
  const byId = new Map(playlists.map((item) => [item.id, item]));
  const pathOf = (id: string): string[] => {
    const item = byId.get(id);
    if (!item) return [];
    return item.parentId === "root" ? [item.name] : [...pathOf(item.parentId), item.name];
  };
  const normalized = selector
    .split(/\s*(?:\/|›)\s*/u)
    .map((part) => part.trim())
    .filter(Boolean)
    .join(" › ");
  const matches = playlists.filter((item) => {
    if (item.type !== "playlist") return false;
    const path = pathOf(item.id).join(" › ");
    return item.id === selector || item.name === selector || path === normalized;
  });
  if (matches.length !== 1) {
    throw new Error(
      matches.length
        ? `Multiple playlists match '${selector}'; use a full path or playlist ID`
        : `Playlist '${selector}' was not found`,
    );
  }
  return matches[0]!.id;
}

function resolveContentId(db: MasterDatabase, selector: string): string {
  const exact = db
    .query(DjmdContent)
    .where({ ID: selector })
    .all()
    .filter((row) => !row.get("rb_local_deleted"));
  if (exact.length === 1) return String(exact[0]!.get("ID"));
  const hits = db.searchContent(selector).filter((row) => !row.get("rb_local_deleted"));
  if (hits.length === 1) return String(hits[0]!.get("ID"));
  throw new Error(
    hits.length
      ? `Multiple tracks match '${selector}'; pass a content ID`
      : `Track '${selector}' was not found`,
  );
}

export function selectTracks(db: MasterDatabase, playlist?: string): ContentRecord[] {
  const sqlBase = `
    SELECT c.ID AS id,
           COALESCE(c.Title, '') AS title,
           COALESCE(a.Name, '') AS artist,
           COALESCE(c.FolderPath, '') AS folderPath,
           COALESCE(c.Commnt, '') AS comment,
           c.Length AS lengthSeconds,
           c.BitRate AS bitRate,
           c.SampleRate AS sampleRate,
           c.BitDepth AS bitDepth
    FROM djmdContent c
    LEFT JOIN djmdArtist a ON a.ID = c.ArtistID`;

  if (playlist) {
    const playlistId = resolvePlaylistId(db, playlist);
    return db.selectRawRows<ContentRecord>(
      `${sqlBase}
       JOIN djmdSongPlaylist sp ON sp.ContentID = c.ID
       WHERE sp.PlaylistID = ?
         AND COALESCE(sp.rb_local_deleted, 0) = 0
         AND COALESCE(c.rb_local_deleted, 0) = 0
       ORDER BY sp.TrackNo, c.ID`,
      [playlistId],
    );
  }

  return db.selectRawRows<ContentRecord>(
    `${sqlBase}
     WHERE COALESCE(c.rb_local_deleted, 0) = 0
     ORDER BY c.ID`,
  );
}

export function summarizeQualitySnapshot(row: TrackQualityRow): string {
  const spec = [row.codec, row.bitrate_kbps ? `${row.bitrate_kbps}k` : null]
    .filter(Boolean)
    .join(" ");
  return `${row.quality_tier}${spec ? ` (${spec})` : ""} via ${row.acquisition_source}`;
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = Array.from<R>({ length: items.length });
  let nextIndex = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await worker(items[idx]!);
    }
  });
  await Promise.all(runners);
  return results;
}

export class LibraryQuality {
  constructor(private readonly db: MasterDatabase) {}

  initialize(): void {
    this.db.executeSql(`CREATE TABLE IF NOT EXISTS djbooth_track_quality (
      content_id TEXT PRIMARY KEY,
      quality_tier TEXT NOT NULL CHECK(quality_tier IN ('lossless','high','streaming','low','excerpt','unknown')),
      quality_score INTEGER NOT NULL,
      codec TEXT,
      container TEXT,
      bitrate_kbps INTEGER,
      sample_rate INTEGER,
      bit_depth INTEGER,
      channels INTEGER,
      is_lossless INTEGER NOT NULL DEFAULT 0,
      acquisition_source TEXT NOT NULL CHECK(acquisition_source IN ('bandcamp','soulseek','store','ytdlp','set_extract','local','unknown')),
      source_url TEXT,
      set_source TEXT,
      purchase_url TEXT,
      upgrade_note TEXT,
      upgraded_from TEXT,
      file_path TEXT,
      file_size INTEGER,
      file_mtime_ms INTEGER,
      checked_at TEXT NOT NULL
    )`);
  }

  getExistingMap(): Map<string, TrackQualityRow> {
    if (!this.db.hasTable("djbooth_track_quality")) return new Map();
    const rows = this.db.selectRawRows<TrackQualityRow>("SELECT * FROM djbooth_track_quality");
    return new Map(rows.map((row) => [row.content_id, row]));
  }

  getLoudnessMap(): Map<string, TrackLoudnessRow> {
    if (!this.db.hasTable("djbooth_track_loudness")) return new Map();
    const rows = this.db.selectRawRows<TrackLoudnessRow>("SELECT * FROM djbooth_track_loudness");
    return new Map(rows.map((row) => [row.content_id, row]));
  }

  upsertRow(
    row: TrackQualityRow,
    backfillContent: { bitRate: number | null; sampleRate: number | null; bitDepth: number | null },
  ): void {
    this.db.executeSql(
      `INSERT INTO djbooth_track_quality (
         content_id, quality_tier, quality_score, codec, container, bitrate_kbps, sample_rate,
         bit_depth, channels, is_lossless, acquisition_source, source_url, set_source,
         purchase_url, upgrade_note, upgraded_from, file_path, file_size, file_mtime_ms, checked_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(content_id) DO UPDATE SET
         quality_tier = excluded.quality_tier,
         quality_score = excluded.quality_score,
         codec = excluded.codec,
         container = excluded.container,
         bitrate_kbps = excluded.bitrate_kbps,
         sample_rate = excluded.sample_rate,
         bit_depth = excluded.bit_depth,
         channels = excluded.channels,
         is_lossless = excluded.is_lossless,
         acquisition_source = excluded.acquisition_source,
         source_url = excluded.source_url,
         set_source = excluded.set_source,
         purchase_url = excluded.purchase_url,
         upgrade_note = excluded.upgrade_note,
         upgraded_from = excluded.upgraded_from,
         file_path = excluded.file_path,
         file_size = excluded.file_size,
         file_mtime_ms = excluded.file_mtime_ms,
         checked_at = excluded.checked_at`,
      [
        row.content_id,
        row.quality_tier,
        row.quality_score,
        row.codec,
        row.container,
        row.bitrate_kbps,
        row.sample_rate,
        row.bit_depth,
        row.channels,
        row.is_lossless,
        row.acquisition_source,
        row.source_url,
        row.set_source,
        row.purchase_url,
        row.upgrade_note,
        row.upgraded_from,
        row.file_path,
        row.file_size,
        row.file_mtime_ms,
        row.checked_at,
      ],
    );

    if (
      backfillContent.bitRate !== null ||
      backfillContent.sampleRate !== null ||
      backfillContent.bitDepth !== null
    ) {
      this.db.executeSql(
        `UPDATE djmdContent
         SET BitRate = COALESCE(?, BitRate),
             SampleRate = COALESCE(?, SampleRate),
             BitDepth = COALESCE(?, BitDepth)
         WHERE ID = ?`,
        [
          backfillContent.bitRate,
          backfillContent.sampleRate,
          backfillContent.bitDepth,
          row.content_id,
        ],
      );
    }
  }

  evaluate(options: { playlist?: string; soulseekConfigured?: boolean } = {}): {
    scope: string;
    score: number;
    totals: {
      tracks: number;
      scanned: number;
      unscanned: number;
      lossless: number;
      high: number;
      clubReady: number;
      streaming: number;
      low: number;
      excerpt: number;
      unknown: number;
      purchasable: number;
    };
    percentages: {
      losslessPct: number;
      clubReadyPct: number;
      needsUpgradePct: number;
    };
    byTier: Record<QualityTier, number>;
    bySource: Record<AcquisitionSource, number>;
    loudness: {
      measured: number;
      medianLufs: number | null;
      actionableQuiet: number;
      quietRips: number;
      underGainedMasters: number;
      quietExcerpts: number;
      dynamicMasters: number;
      stockLoops: number;
    } | null;
    playlists: Array<{
      id: string;
      path: string;
      tracks: number;
      score: number;
      lossless: number;
      clubReady: number;
      needsUpgrade: number;
      excerpts: number;
    }>;
    recommendations: string[];
    nextUpgrades: Array<{
      contentId: string;
      artist: string;
      title: string;
      tier: QualityTier;
      score: number;
      codec: string | null;
      bitrateKbps: number | null;
      acquisitionSource: AcquisitionSource;
      purchaseUrl: string | null;
      setSource: string | null;
      integratedLufs?: number | null;
      loudnessCategory?: LoudnessCategory;
    }>;
  } {
    const tracks = selectTracks(this.db, options.playlist);
    const qualityMap = this.getExistingMap();
    const loudnessMap = this.getLoudnessMap();

    const byTier: Record<QualityTier, number> = {
      lossless: 0,
      high: 0,
      streaming: 0,
      low: 0,
      excerpt: 0,
      unknown: 0,
    };
    const bySource: Record<AcquisitionSource, number> = {
      bandcamp: 0,
      soulseek: 0,
      store: 0,
      ytdlp: 0,
      set_extract: 0,
      local: 0,
      unknown: 0,
    };

    // Compute median LUFS across measured non-stock tracks if djbooth_track_loudness is populated
    const measuredLevels = tracks
      .filter((track) => !isStockRekordboxLoop(track.artist, track.folderPath))
      .map((track) => loudnessMap.get(track.id))
      .filter((row): row is TrackLoudnessRow =>
        Boolean(row && !row.error && row.integrated_lufs !== null),
      )
      .map((row) => row.integrated_lufs!)
      .sort((a, b) => a - b);
    const medianLufs = measuredLevels.length
      ? Math.round(
          ((measuredLevels[Math.floor((measuredLevels.length - 1) / 2)]! +
            measuredLevels[Math.floor(measuredLevels.length / 2)]!) /
            2) *
            100,
        ) / 100
      : null;

    let measuredLoudnessCount = 0;
    let quietRips = 0;
    let underGainedMasters = 0;
    let quietExcerpts = 0;
    let dynamicMasters = 0;
    let stockLoops = 0;

    let scoreSum = 0;
    let scanned = 0;
    let purchasable = 0;
    const upgradeCandidates: Array<{
      contentId: string;
      artist: string;
      title: string;
      tier: QualityTier;
      score: number;
      codec: string | null;
      bitrateKbps: number | null;
      acquisitionSource: AcquisitionSource;
      purchaseUrl: string | null;
      setSource: string | null;
      integratedLufs?: number | null;
      loudnessCategory?: LoudnessCategory;
    }> = [];

    for (const track of tracks) {
      const q = qualityMap.get(track.id);
      const tier: QualityTier = q?.quality_tier ?? "unknown";
      const l = loudnessMap.get(track.id);
      let loudnessCategory: LoudnessCategory | undefined;
      let integratedLufs: number | null | undefined;
      if (l && !l.error && l.integrated_lufs !== null) {
        measuredLoudnessCount++;
        integratedLufs = l.integrated_lufs;
        loudnessCategory = classifyQuietTrack({
          tier,
          integratedLufs: l.integrated_lufs,
          truePeakDbtp: l.true_peak_dbtp,
          medianLufs,
          artist: track.artist,
          folderPath: track.folderPath,
        });
        if (loudnessCategory === "quiet_rip") quietRips++;
        else if (loudnessCategory === "under_gained_master") underGainedMasters++;
        else if (loudnessCategory === "quiet_excerpt") quietExcerpts++;
        else if (loudnessCategory === "dynamic_master") dynamicMasters++;
        else if (loudnessCategory === "stock_loop") stockLoops++;
      }

      if (q) {
        scanned++;
        byTier[q.quality_tier]++;
        bySource[q.acquisition_source]++;
        scoreSum += q.quality_score;
        if (q.purchase_url && q.quality_tier !== "lossless") purchasable++;
        if (q.quality_tier !== "lossless" || loudnessCategory === "under_gained_master") {
          upgradeCandidates.push({
            contentId: track.id,
            artist: track.artist,
            title: track.title,
            tier: q.quality_tier,
            score: q.quality_score,
            codec: q.codec,
            bitrateKbps: q.bitrate_kbps,
            acquisitionSource: q.acquisition_source,
            purchaseUrl: q.purchase_url,
            setSource: q.set_source,
            ...(integratedLufs !== undefined ? { integratedLufs } : {}),
            ...(loudnessCategory ? { loudnessCategory } : {}),
          });
        }
      } else {
        byTier.unknown++;
        bySource.unknown++;
        upgradeCandidates.push({
          contentId: track.id,
          artist: track.artist,
          title: track.title,
          tier: "unknown",
          score: 0,
          codec: null,
          bitrateKbps: track.bitRate,
          acquisitionSource: "unknown",
          purchaseUrl: null,
          setSource: null,
          ...(integratedLufs !== undefined ? { integratedLufs } : {}),
          ...(loudnessCategory ? { loudnessCategory } : {}),
        });
      }
    }

    const total = tracks.length;
    const lossless = byTier.lossless;
    const high = byTier.high;
    const clubReady = lossless + high;
    const needsUpgrade = total - lossless;
    const pct = (n: number) => (total === 0 ? 0 : Math.round((n / total) * 1000) / 10);
    const score = total === 0 ? 0 : Math.round((scoreSum / total) * 10) / 10;

    // Playlist breakdown
    const allPlaylists = this.db.listPlaylists();
    const byId = new Map(allPlaylists.map((item) => [item.id, item]));
    const pathOf = (id: string): string[] => {
      const item = byId.get(id);
      if (!item) return [];
      return item.parentId === "root" ? [item.name] : [...pathOf(item.parentId), item.name];
    };
    const targetPlaylists = options.playlist
      ? allPlaylists.filter((p) => p.id === resolvePlaylistId(this.db, options.playlist!))
      : allPlaylists.filter((p) => p.type === "playlist");

    const playlistSummaries = targetPlaylists
      .map((pl) => {
        const members = this.db.selectRawRows<{ contentId: string }>(
          `SELECT sp.ContentID AS contentId
           FROM djmdSongPlaylist sp
           JOIN djmdContent c ON c.ID = sp.ContentID
           WHERE sp.PlaylistID = ?
             AND COALESCE(sp.rb_local_deleted, 0) = 0
             AND COALESCE(c.rb_local_deleted, 0) = 0`,
          [pl.id],
        );
        if (members.length === 0) return null;
        let pScore = 0;
        let pLossless = 0;
        let pClubReady = 0;
        let pExcerpts = 0;
        for (const m of members) {
          const q = qualityMap.get(m.contentId);
          if (!q) continue;
          pScore += q.quality_score;
          if (q.quality_tier === "lossless") pLossless++;
          if (q.quality_tier === "lossless" || q.quality_tier === "high") pClubReady++;
          if (q.quality_tier === "excerpt") pExcerpts++;
        }
        return {
          id: pl.id,
          path: pathOf(pl.id).join(" › "),
          tracks: members.length,
          score: Math.round((pScore / members.length) * 10) / 10,
          lossless: pLossless,
          clubReady: pClubReady,
          needsUpgrade: members.length - pLossless,
          excerpts: pExcerpts,
        };
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
      .sort((a, b) => a.score - b.score || b.needsUpgrade - a.needsUpgrade);

    const soulseekConfigured =
      options.soulseekConfigured ??
      Boolean(process.env.SLSK_USERNAME?.trim() && process.env.SLSK_PASSWORD?.trim());

    const recommendations: string[] = [];
    const unscanned = total - scanned;
    if (unscanned > 0) {
      recommendations.push(
        `Run \`djbooth quality scan\` to probe ${unscanned} unscanned track${unscanned === 1 ? "" : "s"}.`,
      );
    }
    const streamingAndLow = byTier.streaming + byTier.low;
    if (!soulseekConfigured && streamingAndLow > 0) {
      recommendations.push(
        `Connect Soulseek (SLSK_USERNAME + SLSK_PASSWORD) so djbooth can search lossless/320k upgrades for ${streamingAndLow} streaming-quality track${streamingAndLow === 1 ? "" : "s"}.`,
      );
    } else if (soulseekConfigured && streamingAndLow > 0) {
      recommendations.push(
        `Soulseek is connected — run lossless/320k upgrade searches for ${streamingAndLow} streaming-quality track${streamingAndLow === 1 ? "" : "s"}.`,
      );
    }
    if (purchasable > 0) {
      recommendations.push(
        `${purchasable} track${purchasable === 1 ? " has" : "s have"} a known Bandcamp/store link ready to buy in lossless FLAC/WAV.`,
      );
    }
    if (byTier.excerpt > 0) {
      recommendations.push(
        `${byTier.excerpt} track${byTier.excerpt === 1 ? " is a" : "s are"} [Set Extract] clip${byTier.excerpt === 1 ? "" : "s"} — find standalone releases or IDs to replace them.`,
      );
    }
    const actionableQuiet = quietRips + underGainedMasters;
    const loudness =
      measuredLoudnessCount > 0
        ? {
            measured: measuredLoudnessCount,
            medianLufs,
            actionableQuiet,
            quietRips,
            underGainedMasters,
            quietExcerpts,
            dynamicMasters,
            stockLoops,
          }
        : null;

    if (quietRips > 0) {
      recommendations.push(
        `${quietRips} low-volume streaming rip${quietRips === 1 ? "" : "s"} (>4 LU below median ${medianLufs} LUFS) — prioritize replacing with real masters.`,
      );
    }
    if (underGainedMasters > 0) {
      recommendations.push(
        `${underGainedMasters} lossless/high track${underGainedMasters === 1 ? "" : "s"} measured >8 LU below median with >4 dB peak headroom — check gain or replacement master.`,
      );
    }
    if (playlistSummaries.length > 0 && playlistSummaries[0]!.needsUpgrade > 0) {
      const worst = playlistSummaries[0]!;
      recommendations.push(
        `Biggest upgrade opportunity: '${worst.path}' (score ${worst.score}/100, ${worst.needsUpgrade}/${worst.tracks} below lossless).`,
      );
    }

    const isActionableLoudness = (cat?: LoudnessCategory) =>
      cat === "quiet_rip" || cat === "under_gained_master";

    upgradeCandidates.sort((a, b) => {
      // Prioritize purchasable tracks, then actionable quiet rips, then lowest quality score
      if (Boolean(b.purchaseUrl) !== Boolean(a.purchaseUrl)) {
        return b.purchaseUrl ? 1 : -1;
      }
      if (isActionableLoudness(b.loudnessCategory) !== isActionableLoudness(a.loudnessCategory)) {
        return isActionableLoudness(b.loudnessCategory) ? 1 : -1;
      }
      if (a.score !== b.score) return a.score - b.score;
      return `${a.artist} ${a.title}`.localeCompare(`${b.artist} ${b.title}`);
    });

    return {
      scope: options.playlist ?? "all",
      score,
      totals: {
        tracks: total,
        scanned,
        unscanned,
        lossless,
        high,
        clubReady,
        streaming: byTier.streaming,
        low: byTier.low,
        excerpt: byTier.excerpt,
        unknown: byTier.unknown,
        purchasable,
      },
      percentages: {
        losslessPct: pct(lossless),
        clubReadyPct: pct(clubReady),
        needsUpgradePct: pct(needsUpgrade),
      },
      byTier,
      bySource,
      loudness,
      playlists: playlistSummaries,
      recommendations,
      nextUpgrades: upgradeCandidates.slice(0, 15),
    };
  }

  list(
    options: {
      playlist?: string;
      tier?: QualityTier;
      below?: QualityTier;
      source?: AcquisitionSource;
      limit?: number;
    } = {},
  ) {
    const tracks = selectTracks(this.db, options.playlist);
    const qualityMap = this.getExistingMap();
    const belowRank = options.below ? TIER_RANK[options.below] : null;

    const results = tracks
      .map((track) => {
        const q = qualityMap.get(track.id);
        const tier: QualityTier = q?.quality_tier ?? "unknown";
        const source: AcquisitionSource = q?.acquisition_source ?? "unknown";
        return {
          contentId: track.id,
          artist: track.artist,
          title: track.title,
          tier,
          score: q?.quality_score ?? 0,
          codec: q?.codec ?? null,
          container: q?.container ?? null,
          bitrateKbps: q?.bitrate_kbps ?? track.bitRate,
          sampleRate: q?.sample_rate ?? track.sampleRate,
          bitDepth: q?.bit_depth ?? track.bitDepth,
          isLossless: Boolean(q?.is_lossless),
          acquisitionSource: source,
          sourceUrl: q?.source_url ?? null,
          purchaseUrl: q?.purchase_url ?? null,
          setSource: q?.set_source ?? null,
          upgradedFrom: q?.upgraded_from ?? null,
          upgradeNote: q?.upgrade_note ?? null,
        };
      })
      .filter((row) => {
        if (options.tier && row.tier !== options.tier) return false;
        if (belowRank !== null && TIER_RANK[row.tier] >= belowRank) return false;
        if (options.source && row.acquisitionSource !== options.source) return false;
        return true;
      })
      .sort(
        (a, b) =>
          a.score - b.score || `${a.artist} ${a.title}`.localeCompare(`${b.artist} ${b.title}`),
      );

    return options.limit ? results.slice(0, options.limit) : results;
  }

  show(trackSelector: string) {
    const contentId = resolveContentId(this.db, trackSelector);
    const content = this.db.query(DjmdContent).where({ ID: contentId }).all()[0];
    if (!content) throw new Error(`Track '${contentId}' was not found`);
    const artistRow = this.db.selectRawRows<{ name: string }>(
      "SELECT Name AS name FROM djmdArtist WHERE ID = ?",
      [String(content.get("ArtistID") ?? "")],
    )[0];
    const q = this.getExistingMap().get(contentId) ?? null;
    return {
      contentId,
      artist: artistRow?.name ?? "",
      title: String(content.get("Title") ?? ""),
      folderPath: String(content.get("FolderPath") ?? ""),
      quality: q,
    };
  }
}

export async function resolveDbPath(path: string | undefined): Promise<string> {
  if (!path) {
    const discovery = new MasterDatabase();
    path = discovery.path;
    discovery.close();
  }
  return realpath(path);
}

async function measureLoudness(path: string) {
  const { stderr } = await execFileAsync(
    "ffmpeg",
    [
      "-nostdin",
      "-nostats",
      "-hide_banner",
      "-xerror",
      "-i",
      path,
      "-map",
      "0:a:0",
      "-af",
      "ebur128=peak=true:framelog=verbose",
      "-f",
      "null",
      "-",
    ],
    { timeout: 120_000 },
  );
  const summary = stderr.split("Summary:").at(-1)!;
  const integrated = Number(/\bI:\s+([-\d.]+) LUFS/u.exec(summary)?.[1]);
  const peak = Number(/Peak:\s+([-\d.]+) dBFS/u.exec(summary)?.[1]);
  const range = Number(/LRA:\s+([-\d.]+) LU/u.exec(summary)?.[1]);
  if (![integrated, peak, range].every(Number.isFinite))
    throw new Error("Incomplete EBU R128 summary");
  return { integrated, peak, range };
}

/**
 * Scan tracks in master.db with ffprobe (cached by file size + mtime), infer provenance,
 * persist into `djbooth_track_quality`, and backfill BitRate/SampleRate/BitDepth on djmdContent.
 */
export async function scanLibraryQuality(
  options: {
    path?: string;
    playlist?: string;
    force?: boolean;
    prober?: AudioProber;
    onProgress?: (line: string) => void;
  } = {},
) {
  const report = (phase: string, current: number, total: number) => {
    try {
      options.onProgress?.(`${phase} ${current}/${total}`);
    } catch {
      // A closed progress stream must not interrupt the scan.
    }
  };
  report("Open library", 0, 1);
  const canonical = await resolveDbPath(options.path);
  const prober = options.prober ?? probeAudioFile;

  // Phase 1: read targets and existing cache read-only (no write lock held during ffprobe I/O)
  const readDb = new MasterDatabase({ path: canonical, readonly: true });
  let tracks: ContentRecord[];
  let existingMap: Map<string, TrackQualityRow>;
  let loudness = new Map<string, TrackLoudnessRow>();
  try {
    tracks = selectTracks(readDb, options.playlist);
    existingMap = new LibraryQuality(readDb).getExistingMap();
    if (options.playlist) loudness = new LibraryQuality(readDb).getLoudnessMap();
  } finally {
    readDb.close();
  }

  const now = new Date().toISOString();
  let probed = 0;
  let cached = 0;
  let missing = 0;
  let upgraded = 0;

  type PendingWrite = {
    row: TrackQualityRow;
    backfill: { bitRate: number | null; sampleRate: number | null; bitDepth: number | null };
  };

  let inspected = 0;
  report("Inspect audio", 0, tracks.length);
  const pendingWrites = await mapConcurrent(
    tracks,
    PROBE_CONCURRENCY,
    async (track): Promise<PendingWrite> => {
      const existing = existingMap.get(track.id);
      const inferred = parseProvenance({
        comment: track.comment,
        folderPath: track.folderPath,
        title: track.title,
      });

      // Check file stat to decide if cached probe is still valid
      let currentStat: { size: number; mtimeMs: number } | null = null;
      if (track.folderPath) {
        try {
          const s = await stat(track.folderPath);
          currentStat = { size: s.size, mtimeMs: Math.round(s.mtimeMs) };
        } catch {
          currentStat = null;
        }
      }

      let probe: AudioProbeResult | null;
      if (
        !options.force &&
        existing &&
        currentStat &&
        existing.file_path === track.folderPath &&
        existing.file_size === currentStat.size &&
        existing.file_mtime_ms === currentStat.mtimeMs &&
        existing.codec !== null
      ) {
        cached++;
        probe = {
          codec: existing.codec,
          container: existing.container,
          bitrateKbps: existing.bitrate_kbps,
          sampleRate: existing.sample_rate,
          bitDepth: existing.bit_depth,
          channels: existing.channels,
          isLossless: Boolean(existing.is_lossless),
          fileSize: currentStat.size,
          fileMtimeMs: currentStat.mtimeMs,
        };
      } else if (track.folderPath) {
        probe = await prober(track.folderPath);
        if (probe) probed++;
        else missing++;
      } else {
        probe = null;
        missing++;
      }

      // Preserve explicit high-trust provenance & notes if already recorded
      const explicitSources = new Set<AcquisitionSource>(["bandcamp", "soulseek", "store"]);
      const acquisitionSource: AcquisitionSource =
        existing && explicitSources.has(existing.acquisition_source)
          ? existing.acquisition_source
          : inferred.acquisitionSource;
      const isSetExtract = acquisitionSource === "set_extract" || inferred.isSetExtract;

      const classified = classifyQuality({
        codec: probe?.codec ?? null,
        bitrateKbps: probe?.bitrateKbps ?? track.bitRate,
        isLossless: Boolean(probe?.isLossless),
        isSetExtract,
      });

      let upgradedFrom = existing?.upgraded_from ?? null;
      if (existing && TIER_RANK[classified.tier] > TIER_RANK[existing.quality_tier]) {
        upgraded++;
        upgradedFrom = summarizeQualitySnapshot(existing);
      }

      const row: TrackQualityRow = {
        content_id: track.id,
        quality_tier: classified.tier,
        quality_score: classified.score,
        codec: probe?.codec ?? null,
        container: probe?.container ?? null,
        bitrate_kbps: probe?.bitrateKbps ?? track.bitRate,
        sample_rate: probe?.sampleRate ?? track.sampleRate,
        bit_depth: probe?.bitDepth ?? track.bitDepth,
        channels: probe?.channels ?? null,
        is_lossless: probe?.isLossless ? 1 : 0,
        acquisition_source: acquisitionSource,
        source_url: existing?.source_url ?? inferred.sourceUrl,
        set_source: existing?.set_source ?? inferred.setSource,
        purchase_url: existing?.purchase_url ?? inferred.purchaseUrl,
        upgrade_note: existing?.upgrade_note ?? null,
        upgraded_from: upgradedFrom,
        file_path: track.folderPath || null,
        file_size: probe?.fileSize ?? null,
        file_mtime_ms: probe?.fileMtimeMs ?? null,
        checked_at: now,
      };

      report("Inspect audio", ++inspected, tracks.length);
      return {
        row,
        backfill: {
          bitRate: probe?.bitrateKbps ?? null,
          sampleRate: probe?.sampleRate ?? null,
          bitDepth: probe?.bitDepth ?? null,
        },
      };
    },
  );

  // Decode only the selected playlist. A library-wide metadata scan stays inexpensive.
  const targets = options.playlist
    ? pendingWrites.filter(({ row }) => {
        if (!row.file_path || row.file_size === null || row.file_mtime_ms === null) return false;
        const previous = loudness.get(row.content_id);
        return (
          options.force ||
          !previous ||
          previous.error ||
          previous.integrated_lufs == null ||
          previous.file_path !== row.file_path ||
          previous.file_size !== row.file_size ||
          previous.file_mtime_ms !== row.file_mtime_ms
        );
      })
    : [];
  let measured = 0;
  if (targets.length) report("Measure loudness", 0, targets.length);
  const measurements = await mapConcurrent(targets, 4, async ({ row }) => {
    try {
      const result = await measureLoudness(row.file_path!);
      const current = await stat(row.file_path!);
      if (current.size !== row.file_size || Math.round(current.mtimeMs) !== row.file_mtime_ms)
        return null;
      return { row, ...result };
    } catch {
      // Keep the last good measurement and retry this file on the next scan.
      return null;
    } finally {
      report("Measure loudness", ++measured, targets.length);
    }
  });
  const successful = measurements.filter((item) => item !== null);

  // Phase 2: write all results in one locked transaction
  const lock = await acquireCueWriteLock(canonical);
  try {
    const db = new MasterDatabase({ path: canonical, readonly: false });
    try {
      db.executeSql("BEGIN IMMEDIATE");
      const quality = new LibraryQuality(db);
      quality.initialize();
      if (options.playlist) {
        const current = new Map(
          selectTracks(db, options.playlist).map((track) => [track.id, track.folderPath]),
        );
        if (tracks.some((track) => current.get(track.id) !== track.folderPath))
          throw new Error("Playlist changed during measurement; rerun scan");
      }
      for (const item of pendingWrites) {
        quality.upsertRow(item.row, item.backfill);
      }
      if (successful.length) {
        db.executeSql(`CREATE TABLE IF NOT EXISTS djbooth_track_loudness (
          content_id TEXT PRIMARY KEY, file_path TEXT NOT NULL, file_size INTEGER NOT NULL,
          file_mtime_ms REAL NOT NULL, integrated_lufs REAL, true_peak_dbtp REAL, range_lu REAL,
          error TEXT, checked_at TEXT NOT NULL)`);
        const columns = new Set(
          db
            .selectRawRows<{ name: string }>("PRAGMA table_info(djbooth_track_loudness)")
            .map((c) => c.name),
        );
        // Earlier playlist imports stored only the measurements and measured_at.
        for (const [name, type] of Object.entries({
          file_path: "TEXT",
          file_size: "INTEGER",
          file_mtime_ms: "REAL",
        })) {
          if (!columns.has(name))
            db.executeSql(`ALTER TABLE djbooth_track_loudness ADD COLUMN ${name} ${type}`);
        }
        const timestamp = columns.has("measured_at") ? "measured_at" : "checked_at";
        if (!columns.has(timestamp))
          db.executeSql("ALTER TABLE djbooth_track_loudness ADD COLUMN checked_at TEXT");
        for (const { row, integrated, peak, range } of successful) {
          db.executeSql(
            `INSERT INTO djbooth_track_loudness
            (content_id, file_path, file_size, file_mtime_ms, integrated_lufs, true_peak_dbtp, range_lu, error, ${timestamp})
            VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?) ON CONFLICT(content_id) DO UPDATE SET
            file_path=excluded.file_path, file_size=excluded.file_size, file_mtime_ms=excluded.file_mtime_ms,
            integrated_lufs=excluded.integrated_lufs, true_peak_dbtp=excluded.true_peak_dbtp,
            range_lu=excluded.range_lu, error=NULL, ${timestamp}=excluded.${timestamp}`,
            [
              row.content_id,
              row.file_path,
              row.file_size,
              row.file_mtime_ms,
              integrated,
              peak,
              range,
              now,
            ],
          );
        }
      }
      db.executeSql("COMMIT");
      const summary = quality.evaluate(options.playlist ? { playlist: options.playlist } : {});
      report("Scan complete", tracks.length, tracks.length);
      return {
        scannedTracks: tracks.length,
        ...(options.playlist
          ? {
              loudnessMeasured: successful.length,
              loudnessFailed: targets.length - successful.length,
            }
          : {}),
        probed,
        cached,
        missingFiles: missing,
        upgraded,
        score: summary.score,
        byTier: summary.byTier,
        bySource: summary.bySource,
      };
    } catch (error) {
      if (db.connection?.inTransaction) db.executeSql("ROLLBACK");
      throw error;
    } finally {
      db.close();
    }
  } finally {
    await lock.release();
  }
}

export async function recordTrackProvenance(options: {
  path?: string;
  track: string;
  source: AcquisitionSource;
  sourceUrl?: string;
  purchaseUrl?: string;
  note?: string;
  prober?: AudioProber;
}) {
  const canonical = await resolveDbPath(options.path);
  const prober = options.prober ?? probeAudioFile;

  // Resolve track path read-only first so ffprobe runs outside the write lock
  const readDb = new MasterDatabase({ path: canonical, readonly: true });
  let contentId: string;
  let track: ContentRecord;
  let existing: TrackQualityRow | undefined;
  try {
    contentId = resolveContentId(readDb, options.track);
    const rows = selectTracks(readDb).filter((r) => r.id === contentId);
    if (!rows[0]) throw new Error(`Track '${contentId}' was not found`);
    track = rows[0];
    existing = new LibraryQuality(readDb).getExistingMap().get(contentId);
  } finally {
    readDb.close();
  }

  const probe = track.folderPath ? await prober(track.folderPath) : null;
  const inferred = parseProvenance({
    comment: track.comment,
    folderPath: track.folderPath,
    title: track.title,
  });
  const isSetExtract = options.source === "set_extract";
  const classified = classifyQuality({
    codec: probe?.codec ?? existing?.codec ?? null,
    bitrateKbps: probe?.bitrateKbps ?? existing?.bitrate_kbps ?? track.bitRate,
    isLossless: probe?.isLossless ?? Boolean(existing?.is_lossless),
    isSetExtract,
  });

  let upgradedFrom = existing?.upgraded_from ?? null;
  if (existing && TIER_RANK[classified.tier] > TIER_RANK[existing.quality_tier]) {
    upgradedFrom = summarizeQualitySnapshot(existing);
  }

  const row: TrackQualityRow = {
    content_id: contentId,
    quality_tier: classified.tier,
    quality_score: classified.score,
    codec: probe?.codec ?? existing?.codec ?? null,
    container: probe?.container ?? existing?.container ?? null,
    bitrate_kbps: probe?.bitrateKbps ?? existing?.bitrate_kbps ?? track.bitRate,
    sample_rate: probe?.sampleRate ?? existing?.sample_rate ?? track.sampleRate,
    bit_depth: probe?.bitDepth ?? existing?.bit_depth ?? track.bitDepth,
    channels: probe?.channels ?? existing?.channels ?? null,
    is_lossless: (probe?.isLossless ?? Boolean(existing?.is_lossless)) ? 1 : 0,
    acquisition_source: options.source,
    source_url: options.sourceUrl ?? existing?.source_url ?? inferred.sourceUrl,
    set_source: existing?.set_source ?? inferred.setSource,
    purchase_url:
      options.purchaseUrl ??
      (isPurchaseStoreUrl(options.sourceUrl ?? null) ? (options.sourceUrl ?? null) : null) ??
      existing?.purchase_url ??
      inferred.purchaseUrl,
    upgrade_note: options.note ?? existing?.upgrade_note ?? null,
    upgraded_from: upgradedFrom,
    file_path: track.folderPath || null,
    file_size: probe?.fileSize ?? existing?.file_size ?? null,
    file_mtime_ms: probe?.fileMtimeMs ?? existing?.file_mtime_ms ?? null,
    checked_at: new Date().toISOString(),
  };

  const lock = await acquireCueWriteLock(canonical);
  try {
    const db = new MasterDatabase({ path: canonical, readonly: false });
    try {
      db.executeSql("BEGIN IMMEDIATE");
      const quality = new LibraryQuality(db);
      quality.initialize();
      quality.upsertRow(row, {
        bitRate: probe?.bitrateKbps ?? null,
        sampleRate: probe?.sampleRate ?? null,
        bitDepth: probe?.bitDepth ?? null,
      });
      db.executeSql("COMMIT");
      return {
        contentId,
        artist: track.artist,
        title: track.title,
        quality: row,
      };
    } catch (error) {
      if (db.connection?.inTransaction) db.executeSql("ROLLBACK");
      throw error;
    } finally {
      db.close();
    }
  } finally {
    await lock.release();
  }
}

async function withQualityRead<T>(
  path: string | undefined,
  task: (quality: LibraryQuality) => T,
): Promise<T> {
  const canonical = await resolveDbPath(path);
  const db = new MasterDatabase({ path: canonical, readonly: true });
  try {
    return task(new LibraryQuality(db));
  } finally {
    db.close();
  }
}

const pathOptions = z.object({ path: z.string().optional().describe("Rekordbox master.db path") });

export const qualityCli = Cli.create("quality", {
  description:
    "Track per-song audio quality and acquisition provenance in master.db and score upgrade progress toward lossless.",
});

qualityCli.command("scan", {
  description:
    "Probe audio quality and provenance, backfill bitrate/sample rate, and measure uncached loudness for playlist scans.",
  options: pathOptions.extend({
    playlist: z.string().optional().describe("Limit scan to one playlist ID, name, or path"),
    force: z.boolean().default(false).describe("Re-probe files even when size and mtime match"),
    progress: z.enum(["auto", "always", "never"]).default("auto").describe("Progress on stderr"),
  }),
  run: ({ options }) =>
    scanLibraryQuality({
      ...(options.progress === "always" || (options.progress === "auto" && process.stderr.isTTY)
        ? { onProgress: (line: string) => process.stderr.write(`${line}\n`) }
        : {}),
      ...(options.path ? { path: options.path } : {}),
      ...(options.playlist ? { playlist: options.playlist } : {}),
      force: options.force,
    }),
});

qualityCli.command("eval", {
  description:
    "Score library audio quality (0-100), break down tiers and provenance, and list highest-leverage upgrade actions.",
  options: pathOptions.extend({
    playlist: z.string().optional().describe("Limit eval to one playlist ID, name, or path"),
  }),
  run: ({ options }) =>
    withQualityRead(options.path, (quality) =>
      quality.evaluate(options.playlist ? { playlist: options.playlist } : {}),
    ),
});

qualityCli.command("list", {
  description: "List tracks with audio specs and provenance, filterable by quality tier or source.",
  options: pathOptions.extend({
    playlist: z.string().optional().describe("Limit to one playlist ID, name, or path"),
    tier: qualityTierSchema.optional().describe("Match one exact quality tier"),
    below: qualityTierSchema
      .optional()
      .describe(
        "Return only tracks strictly below this tier (e.g. --below lossless or --below high)",
      ),
    source: acquisitionSourceSchema.optional().describe("Match one acquisition source"),
    limit: z.coerce.number().int().positive().optional().describe("Maximum rows to return"),
  }),
  run: ({ options }) =>
    withQualityRead(options.path, (quality) =>
      quality.list({
        ...(options.playlist ? { playlist: options.playlist } : {}),
        ...(options.tier ? { tier: options.tier } : {}),
        ...(options.below ? { below: options.below } : {}),
        ...(options.source ? { source: options.source } : {}),
        ...(options.limit ? { limit: options.limit } : {}),
      }),
    ),
});

qualityCli.command("show", {
  description: "Show audio quality and acquisition provenance for one track.",
  args: z.object({ track: z.string().describe("Unique library search or content ID") }),
  options: pathOptions,
  run: ({ args, options }) => withQualityRead(options.path, (quality) => quality.show(args.track)),
});

qualityCli.command("record", {
  description:
    "Record acquisition provenance or a purchase link for a track and re-probe its audio file.",
  args: z.object({ track: z.string().describe("Unique library search or content ID") }),
  options: pathOptions.extend({
    source: acquisitionSourceSchema.describe("How the current audio file was acquired"),
    sourceUrl: z.string().optional().describe("Source URL where this file came from"),
    purchaseUrl: z.string().optional().describe("Bandcamp or store URL to buy a lossless copy"),
    note: z.string().optional().describe("Upgrade or provenance note"),
  }),
  run: ({ args, options }) =>
    recordTrackProvenance({
      ...(options.path ? { path: options.path } : {}),
      track: args.track,
      source: options.source,
      ...(options.sourceUrl ? { sourceUrl: options.sourceUrl } : {}),
      ...(options.purchaseUrl ? { purchaseUrl: options.purchaseUrl } : {}),
      ...(options.note ? { note: options.note } : {}),
    }),
});

qualityCli.command("replace-bandcamp", {
  description:
    "Copy and analyze a purchased FLAC for one exact content ID. Verify alignment first (duration tolerance 2s).",
  args: z.object({
    contentId: z.string().min(1),
    file: z.string().min(1).describe("Local FLAC path"),
  }),
  options: pathOptions.extend({
    url: z.string().describe("Public HTTPS Bandcamp /track/ URL without query or fragment"),
    cueOffsetMs: z.coerce
      .number()
      .int()
      .default(0)
      .describe(
        "Milliseconds added to all cues and loop ends; negative moves earlier, clamped at zero",
      ),
    progress: z.enum(["auto", "always", "never"]).default("auto").describe("Progress on stderr"),
  }),
  async run({ args, options }) {
    const { replaceBandcampTrack } = await import("./quality-upgrade.js");
    return replaceBandcampTrack({
      ...args,
      url: options.url,
      cueOffsetMs: options.cueOffsetMs,
      ...(options.path ? { path: options.path } : {}),
      ...(options.progress === "always" || (options.progress === "auto" && process.stderr.isTTY)
        ? { onProgress: (line: string) => process.stderr.write(`${line}\n`) }
        : {}),
    });
  },
});

qualityCli.command("upgrade", {
  description:
    "Search Soulseek for strictly higher-quality CDJ-native copies (lossless FLAC/WAV/AIFF or 320k), verify with ffprobe, re-analyze, and update master.db in place.",
  options: pathOptions.extend({
    playlist: z.string().optional().describe("Limit upgrades to one playlist ID, name, or path"),
    below: qualityTierSchema
      .default("lossless")
      .describe("Upgrade tracks strictly below this tier (default: lossless)"),
    limit: z.coerce.number().int().positive().optional().describe("Maximum tracks to process"),
    dryRun: z
      .boolean()
      .default(false)
      .describe("Search and rank Soulseek matches without downloading"),
    includeExcerpts: z
      .boolean()
      .default(true)
      .describe("Attempt standalone upgrades for named [Set Extract] tracks"),
    allowCustomCueShift: z
      .boolean()
      .default(false)
      .describe(
        "Allow replacing audio on tracks that have non-auto custom cues without an alignment verifier",
      ),
    pruneOld: z
      .boolean()
      .default(false)
      .describe(
        "Delete superseded audio/analysis files after commit (default preserves originals)",
      ),
    searchTimeout: z.coerce
      .number()
      .positive()
      .default(6)
      .describe("Soulseek search timeout per query in seconds"),
    downloadTimeout: z.coerce
      .number()
      .positive()
      .default(30)
      .describe("Soulseek download timeout per peer in seconds"),
  }),
  run: async ({ options }) => {
    const { upgradeLibraryQuality } = await import("./quality-upgrade.js");
    return upgradeLibraryQuality({
      ...(options.path ? { path: options.path } : {}),
      ...(options.playlist ? { playlist: options.playlist } : {}),
      below: options.below,
      ...(options.limit ? { limit: options.limit } : {}),
      dryRun: options.dryRun,
      includeExcerpts: options.includeExcerpts,
      allowCustomCueShift: options.allowCustomCueShift,
      pruneOld: options.pruneOld,
      searchTimeoutSeconds: options.searchTimeout,
      downloadTimeoutSeconds: options.downloadTimeout,
      onProgress: (line) => {
        process.stderr.write(`${line}\n`);
      },
    });
  },
});
