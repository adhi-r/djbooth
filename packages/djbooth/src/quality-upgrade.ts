import { constants, existsSync } from "node:fs";
import { copyFile, mkdir, rename, rm } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";

import { analyzeTrackAsync } from "@gakonst/rekordbox/analyzer";
import {
  acquireCueWriteLock,
  DjmdContent,
  FileType,
  MasterDatabase,
} from "@gakonst/rekordbox/masterdb";
import { SoulseekClient } from "slsk-ts";

import {
  classifyQuality,
  LibraryQuality,
  parseProvenance,
  probeAudioFile,
  resolveDbPath,
  selectTracks,
  summarizeQualitySnapshot,
  TIER_RANK,
  type AudioProbeResult,
  type AudioProber,
  type ContentRecord,
  type QualityTier,
  type TrackQualityRow,
} from "./quality.js";

export type SoulseekSharedFileLike = {
  filename: string;
  size: bigint;
  extension?: string;
  attributes: {
    bitrate?: number;
    length?: number;
    sampleRate?: number;
    bitDepth?: number;
  };
};

export type SoulseekSearchResultLike = {
  username: string;
  files: readonly SoulseekSharedFileLike[];
  freeUploadSlots: boolean;
  uploadSpeed: number;
  queueLength: number;
};

export type SoulseekUpgradeClient = {
  search(
    query: string,
    options?: { timeout?: number; maxResults?: number; signal?: AbortSignal },
  ): Promise<readonly SoulseekSearchResultLike[]>;
  download(
    username: string,
    filename: string,
    destination: string,
    options?: { resume?: boolean; timeout?: number; signal?: AbortSignal },
  ): Promise<{ path: string; size: bigint; received: bigint; username: string }>;
};

export type UpgradeCandidate = {
  username: string;
  filename: string;
  extension: string;
  sizeBytes: number;
  estimatedTier: QualityTier;
  durationSeconds: number | null;
  bitrateKbps: number | null;
  freeUploadSlots: boolean;
  uploadSpeed: number;
  queueLength: number;
  rankScore: number;
};

const CDJ_LOSSLESS_EXTENSIONS = new Set([".flac", ".wav", ".aiff", ".aif"]);
const CDJ_LOSSY_EXTENSIONS = new Set([".mp3", ".m4a"]);
const CDJ_NATIVE_EXTENSIONS = new Set([...CDJ_LOSSLESS_EXTENSIONS, ...CDJ_LOSSY_EXTENSIONS]);

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "by",
  "feat",
  "featuring",
  "for",
  "ft",
  "in",
  "mix",
  "of",
  "on",
  "original",
  "the",
  "to",
  "version",
  "with",
]);

const REJECT_UNREQUESTED_VARIANTS = [
  "remix",
  "rmx",
  "bootleg",
  "rework",
  "refix",
  "instrumental",
  "acapella",
  "a capella",
  "karaoke",
  "sped up",
  "slowed",
  "mashup",
  "vip",
  "live",
];

function normalizeText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, " ")
    .trim();
}

function significantTokens(value: string): string[] {
  return normalizeText(value)
    .split(/\s+/u)
    .filter((token) => token.length >= 2 && !STOP_WORDS.has(token));
}

function cleanTrackTitle(title: string): string {
  return title
    .replace(/\s*\[set extract\]\s*/giu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

export function isUnresolvedTrackTitle(title: string): boolean {
  const cleaned = cleanTrackTitle(title);
  return !cleaned || /^id(?:\s*@|\s*$)/iu.test(cleaned) || /^unknown$/iu.test(cleaned);
}

export function buildSearchQueries(artist: string, title: string): string[] {
  const cleanedTitle = cleanTrackTitle(title);
  if (!cleanedTitle || isUnresolvedTrackTitle(cleanedTitle)) return [];
  const primaryArtist = artist.split(/\s*(?:,|&|feat\.?|ft\.?|x)\s*/iu)[0]?.trim() ?? artist.trim();
  const baseTitle = cleanedTitle
    .replace(/\s*\([^)]*\)\s*/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();

  const queries = new Set<string>();
  const full = `${artist} ${cleanedTitle}`.replace(/\s+/gu, " ").trim();
  if (full) queries.add(full);
  const compact = `${primaryArtist} ${cleanedTitle}`.replace(/\s+/gu, " ").trim();
  if (compact) queries.add(compact);
  if (baseTitle && baseTitle !== cleanedTitle) {
    queries.add(`${primaryArtist} ${baseTitle}`.replace(/\s+/gu, " ").trim());
  }
  return Array.from(queries);
}

function extractParenthetical(title: string): string[] {
  const matches: string[] = [];
  for (const match of title.matchAll(/\(([^)]+)\)/gu)) {
    if (match[1]) matches.push(match[1]);
  }
  return matches;
}

function normalizedExtension(filename: string, reported?: string): string | null {
  const fromPath = extname(filename.replaceAll("\\", "/")).toLowerCase();
  if (CDJ_NATIVE_EXTENSIONS.has(fromPath)) return fromPath;
  if (reported) {
    const clean = `.${reported.replace(/^\./u, "").toLowerCase()}`;
    if (CDJ_NATIVE_EXTENSIONS.has(clean)) return clean;
  }
  return null;
}

export function matchSoulseekUpgradeCandidate(
  target: {
    artist: string;
    title: string;
    currentTier: QualityTier;
    currentDurationSeconds: number | null;
    isSetExtract: boolean;
  },
  peer: SoulseekSearchResultLike,
  file: SoulseekSharedFileLike,
): UpgradeCandidate | null {
  const extension = normalizedExtension(file.filename, file.extension);
  if (!extension) return null;

  const sizeBytes = Number(file.size);
  if (!Number.isFinite(sizeBytes) || sizeBytes < 1_000_000 || sizeBytes > 220_000_000) {
    return null;
  }

  const cleanedTitle = cleanTrackTitle(target.title);
  if (isUnresolvedTrackTitle(cleanedTitle)) return null;

  const remoteNormalized = normalizeText(file.filename);
  const remoteLeaf = normalizeText(file.filename.replaceAll("\\", "/").split("/").at(-1) ?? "");

  // Require all significant base title tokens in the filename (or path)
  const baseTitle = cleanedTitle.replace(/\s*\([^)]*\)\s*/gu, " ").trim();
  const titleTokens = significantTokens(baseTitle || cleanedTitle);
  if (titleTokens.length === 0) return null;
  for (const token of titleTokens) {
    if (!remoteLeaf.includes(token) && !remoteNormalized.includes(token)) {
      return null;
    }
  }

  // Require at least one significant primary artist token in the path
  const primaryArtist =
    target.artist.split(/\s*(?:,|&|feat\.?|ft\.?)\s*/iu)[0]?.trim() ?? target.artist;
  const artistTokens = significantTokens(primaryArtist);
  if (artistTokens.length > 0 && !artistTokens.some((token) => remoteNormalized.includes(token))) {
    return null;
  }

  // Variant / remix guard
  const normalizedTargetTitle = normalizeText(cleanedTitle);
  const normalizedTargetFull = normalizeText(`${target.artist} ${cleanedTitle}`);
  for (const variant of REJECT_UNREQUESTED_VARIANTS) {
    if (!normalizedTargetTitle.includes(variant) && remoteLeaf.includes(variant)) {
      return null;
    }
  }
  if (!normalizedTargetFull.includes("dub") && /\bdub\b/u.test(remoteLeaf)) {
    return null;
  }

  // If the target specifies a remix/edit in parentheses, require a distinctive token from it
  const parens = extractParenthetical(cleanedTitle);
  for (const paren of parens) {
    const pNorm = normalizeText(paren);
    if (
      pNorm.includes("remix") ||
      pNorm.includes("edit") ||
      pNorm.includes("mix") ||
      pNorm.includes("version")
    ) {
      const distinctive = significantTokens(paren).filter(
        (t) => !["remix", "rmx", "edit", "club", "extended", "dub", "live", "vip"].includes(t),
      );
      if (distinctive.length > 0 && !distinctive.some((t) => remoteNormalized.includes(t))) {
        return null;
      }
    }
  }

  // Duration sanity
  const durationSeconds =
    typeof file.attributes.length === "number" && file.attributes.length > 0
      ? Math.round(file.attributes.length)
      : null;
  if (durationSeconds !== null) {
    const minAllowed =
      target.currentDurationSeconds && target.currentDurationSeconds < 75 ? 30 : 75;
    const maxAllowed =
      target.currentDurationSeconds && target.currentDurationSeconds > 900
        ? Math.round(target.currentDurationSeconds * 1.4)
        : 900;
    if (durationSeconds < minAllowed || durationSeconds > maxAllowed) {
      return null;
    }
    if (
      !target.isSetExtract &&
      target.currentDurationSeconds &&
      target.currentDurationSeconds >= 75
    ) {
      if (
        durationSeconds < target.currentDurationSeconds * 0.65 ||
        durationSeconds > target.currentDurationSeconds * 2.5
      ) {
        return null;
      }
    }
  }

  // Estimate tier and enforce strict improvement over current tier
  const reportedBitrate =
    typeof file.attributes.bitrate === "number" && file.attributes.bitrate > 0
      ? Math.round(
          file.attributes.bitrate > 10_000
            ? file.attributes.bitrate / 1000
            : file.attributes.bitrate,
        )
      : null;
  const estimatedBitrate =
    durationSeconds && durationSeconds > 0
      ? Math.round((sizeBytes * 8) / durationSeconds / 1000)
      : null;
  const bitrateKbps = reportedBitrate ?? estimatedBitrate;

  let estimatedTier: QualityTier;
  if (CDJ_LOSSLESS_EXTENSIONS.has(extension)) {
    estimatedTier = "lossless";
  } else if (
    (bitrateKbps !== null && bitrateKbps >= 256) ||
    (extension === ".mp3" && sizeBytes >= 6_000_000 && remoteNormalized.includes("320"))
  ) {
    estimatedTier = "high";
  } else if (bitrateKbps !== null && bitrateKbps >= 120) {
    estimatedTier = "streaming";
  } else {
    return null;
  }

  if (TIER_RANK[estimatedTier] <= TIER_RANK[target.currentTier]) {
    return null;
  }

  let rankScore = estimatedTier === "lossless" ? 1000 : 500;
  if (extension === ".flac") rankScore += 15;
  if (peer.freeUploadSlots) rankScore += 120;
  rankScore -= Math.min(peer.queueLength * 8, 80);
  rankScore += Math.min(Math.round(peer.uploadSpeed / 400_000), 40);
  if (titleTokens.every((token) => remoteLeaf.includes(token))) rankScore += 40;
  if (durationSeconds !== null && target.currentDurationSeconds && !target.isSetExtract) {
    const diff = Math.abs(durationSeconds - target.currentDurationSeconds);
    rankScore += Math.max(0, 30 - Math.round(diff / 5));
  }

  return {
    username: peer.username,
    filename: file.filename,
    extension,
    sizeBytes,
    estimatedTier,
    durationSeconds,
    bitrateKbps,
    freeUploadSlots: peer.freeUploadSlots,
    uploadSpeed: peer.uploadSpeed,
    queueLength: peer.queueLength,
    rankScore,
  };
}

export function rankUpgradeCandidates(
  target: Parameters<typeof matchSoulseekUpgradeCandidate>[0],
  results: readonly SoulseekSearchResultLike[],
): UpgradeCandidate[] {
  const matched: UpgradeCandidate[] = [];
  for (const peer of results) {
    for (const file of peer.files) {
      const candidate = matchSoulseekUpgradeCandidate(target, peer, file);
      if (candidate) matched.push(candidate);
    }
  }
  matched.sort((a, b) => b.rankScore - a.rankScore || b.sizeBytes - a.sizeBytes);

  // Deduplicate by peer so retries fan out across different uploaders
  const seenUsers = new Set<string>();
  const uniquePeers: UpgradeCandidate[] = [];
  for (const item of matched) {
    if (seenUsers.has(item.username)) continue;
    seenUsers.add(item.username);
    uniquePeers.push(item);
  }
  return uniquePeers;
}

function buildUpgradedComment(
  existingComment: string,
  sourceUrl: string,
  acquisition: string,
): string {
  const lines = existingComment
    .split(/\r?\n/u)
    .map((l) => l.trimEnd())
    .filter(Boolean);

  const kept = lines.filter(
    (line) =>
      line !== "[Set Extract]" &&
      !line.startsWith("Set excerpt:") &&
      !line.startsWith("Acquisition:") &&
      !line.startsWith("Media source:") &&
      !line.startsWith("Quality:") &&
      !line.startsWith("Transitions:"),
  );

  if (!kept.includes("[tracks-ts]")) kept.unshift("[tracks-ts]");
  kept.push(`Acquisition: ${acquisition}`);
  kept.push(`Media source: ${sourceUrl}`);
  return kept.join("\n");
}

function soulseekSourceUrl(username: string, filename: string): string {
  const url = new URL("slsk://download");
  url.searchParams.set("username", username);
  url.searchParams.set("filename", filename);
  return url.href;
}

function fileTypeForExtension(extension: string): number {
  const key = extension.replace(/^\./u, "").toUpperCase() as keyof typeof FileType;
  return FileType[key] ?? FileType.MP3;
}

function upgradedDestinationPath(oldPath: string, newExtension: string): string {
  const dir = dirname(oldPath);
  const oldExt = extname(oldPath);
  const oldBase = basename(oldPath, oldExt)
    .replace(/\s*\[set-extract-[^\]]+\]\s*/giu, "")
    .trim();
  for (let n = 0; n < 1000; n++) {
    const stem = join(dir, n ? `${oldBase} [upgraded-${n}]` : oldBase);
    const candidate = `${stem}${newExtension}`;
    if (candidate !== oldPath && !existsSync(candidate) && !existsSync(`${stem}.rekordbox`)) {
      return candidate;
    }
  }
  throw new Error(`No available upgrade path for '${oldPath}'`);
}

export type ReplacementVerificationResult =
  | { accepted: true; cueOffsetMs?: number; note?: string }
  | { accepted: false; reason: string };

export type ReplacementVerifier = (input: {
  contentId: string;
  existingPath: string;
  candidatePath: string;
  artist: string;
  title: string;
  isSetExtract: boolean;
  customCueCount: number;
}) => Promise<ReplacementVerificationResult>;

export type UpgradeTrackOutcome = {
  contentId: string;
  artist: string;
  title: string;
  status:
    | "upgraded"
    | "dry_run_match"
    | "no_match"
    | "download_failed"
    | "skipped_custom_cues"
    | "skipped_unresolved";
  previousTier: QualityTier;
  newTier?: QualityTier;
  codec?: string | null;
  bitrateKbps?: number | null;
  peer?: string;
  remoteFile?: string;
  reason?: string;
};

async function analyzeReplacement(audioPath: string, outputDirectory: string) {
  await analyzeTrackAsync(audioPath, { outputDirectory });
}

export async function replaceBandcampTrack(options: {
  path?: string;
  contentId: string;
  file: string;
  url: string;
  cueOffsetMs?: number;
  analyzer?: typeof analyzeReplacement;
  onProgress?: (line: string) => void;
}) {
  const cueOffsetMs = options.cueOffsetMs ?? 0;
  if (!Number.isSafeInteger(cueOffsetMs)) throw new Error("Expected integer cue offset in ms");
  if (!/^https:\/\/[a-z0-9-]+\.bandcamp\.com\/track\/[a-z0-9_-]+\/?$/iu.test(options.url)) {
    throw new Error(
      "Expected a public HTTPS Bandcamp track URL without query parameters or fragments",
    );
  }
  if (extname(options.file).toLowerCase() !== ".flac")
    throw new Error("Expected a local .flac file");
  let phase = "Read content 0/3";
  const report = () => {
    try {
      options.onProgress?.(phase);
    } catch {
      /* Diagnostic only. */
    }
  };
  report();
  const canonical = await resolveDbPath(options.path);
  const db = new MasterDatabase({ path: canonical, readonly: true });
  let track, existing;
  try {
    track = selectTracks(db).find((row) => row.id === options.contentId);
    if (!track?.folderPath)
      throw new Error(`No active content with audio for ID '${options.contentId}'`);
    existing = new LibraryQuality(db).getExistingMap().get(track.id);
  } finally {
    db.close();
  }
  if (!track.lengthSeconds || track.lengthSeconds <= 0)
    throw new Error("Missing original duration");
  const destPath = upgradedDestinationPath(track.folderPath, ".flac");
  const destAnalysisDir = `${destPath.slice(0, -5)}.rekordbox`;
  phase = "Copy and verify FLAC 1/3";
  report();
  const heartbeat = setInterval(report, 5000);
  try {
    await copyFile(options.file, destPath, constants.COPYFILE_EXCL);
    let probe;
    let createdDir = false;
    try {
      probe = await probeAudioFile(destPath);
      if (probe?.codec !== "flac" || !probe.isLossless)
        throw new Error("Expected FLAC audio codec");
      if (!probe.durationSeconds || Math.abs(probe.durationSeconds - track.lengthSeconds) > 2) {
        throw new Error(
          `Duration mismatch (${probe.durationSeconds ?? "unknown"}s vs ${track.lengthSeconds}s)`,
        );
      }
      phase = "Analyze and install 2/3";
      report();
      await mkdir(destAnalysisDir);
      createdDir = true;
      await (options.analyzer ?? analyzeReplacement)(destPath, destAnalysisDir);
    } catch (error) {
      await rm(destPath, { force: true });
      if (createdDir) await rm(destAnalysisDir, { recursive: true, force: true });
      throw error;
    }
    const measured = classifyQuality(probe);
    await commitReplacement({
      canonical,
      track,
      existing,
      currentTier: existing?.quality_tier ?? "unknown",
      newTitle: parseProvenance(track).isSetExtract ? cleanTrackTitle(track.title) : track.title,
      destPath,
      destAnalysisDir,
      probe,
      measured,
      source: "bandcamp",
      sourceUrl: options.url,
      cueOffsetMs,
    });
    phase = "Replaced 3/3";
    report();
    return {
      contentId: track.id,
      previousPath: track.folderPath,
      filePath: destPath,
      sourceUrl: options.url,
      cueOffsetMs,
      codec: probe.codec,
      durationSeconds: probe.durationSeconds,
      qualityTier: measured.tier,
    };
  } finally {
    clearInterval(heartbeat);
  }
}

export async function upgradeLibraryQuality(options: {
  path?: string;
  playlist?: string;
  below?: QualityTier;
  limit?: number;
  dryRun?: boolean;
  includeExcerpts?: boolean;
  allowCustomCueShift?: boolean;
  pruneOld?: boolean;
  searchTimeoutSeconds?: number;
  downloadTimeoutSeconds?: number;
  maxPeersPerTrack?: number;
  client?: SoulseekUpgradeClient;
  prober?: AudioProber;
  analyzer?: (audioPath: string, outputDirectory: string) => Promise<void>;
  verifyReplacement?: ReplacementVerifier;
  onProgress?: (line: string) => void;
}) {
  const canonical = await resolveDbPath(options.path);
  const prober = options.prober ?? probeAudioFile;
  const analyzer = options.analyzer ?? analyzeReplacement;
  const targetBelow: QualityTier = options.below ?? "lossless";
  const includeExcerpts = options.includeExcerpts ?? true;
  const searchTimeoutMs = (options.searchTimeoutSeconds ?? 6) * 1000;
  const downloadTimeoutMs = (options.downloadTimeoutSeconds ?? 30) * 1000;
  const maxPeers = options.maxPeersPerTrack ?? 4;

  // Read targets + quality + custom cue presence before touching network
  const readDb = new MasterDatabase({ path: canonical, readonly: true });
  let tracks;
  let qualityMap: Map<string, TrackQualityRow>;
  let beforeEval;
  const customCueCountByContent = new Map<string, number>();
  try {
    tracks = selectTracks(readDb, options.playlist);
    const lq = new LibraryQuality(readDb);
    qualityMap = lq.getExistingMap();
    beforeEval = lq.evaluate(options.playlist ? { playlist: options.playlist } : {});
    for (const row of readDb.selectRawRows<{ contentId: string; c: number }>(
      `SELECT ContentID AS contentId, COUNT(*) AS c
       FROM djmdCue
       WHERE COALESCE(rb_local_deleted, 0) = 0
         AND COALESCE(Comment, '') NOT LIKE '%(auto)'
       GROUP BY ContentID`,
    )) {
      customCueCountByContent.set(row.contentId, row.c);
    }
  } finally {
    readDb.close();
  }

  const queue = tracks
    .map((track) => {
      const existing = qualityMap.get(track.id);
      const inferred = parseProvenance({
        comment: track.comment,
        folderPath: track.folderPath,
        title: track.title,
      });
      const currentTier: QualityTier =
        existing?.quality_tier ?? (inferred.isSetExtract ? "excerpt" : "unknown");
      return {
        track,
        existing,
        currentTier,
        isSetExtract: currentTier === "excerpt" || inferred.isSetExtract,
      };
    })
    .filter((item) => {
      if (TIER_RANK[item.currentTier] >= TIER_RANK[targetBelow]) return false;
      if (!includeExcerpts && item.isSetExtract) return false;
      return true;
    })
    .sort((a, b) => TIER_RANK[a.currentTier] - TIER_RANK[b.currentTier]);

  const selected = options.limit ? queue.slice(0, options.limit) : queue;

  let ownedClient: SoulseekClient | undefined;
  let client: SoulseekUpgradeClient;
  if (options.client) {
    client = options.client;
  } else {
    const username = process.env.SLSK_USERNAME?.trim();
    const password = process.env.SLSK_PASSWORD?.trim();
    if (!username || !password) {
      throw new Error(
        "Soulseek credentials are not configured (set SLSK_USERNAME and SLSK_PASSWORD).",
      );
    }
    const serverSpec = process.env.SLSK_SERVER?.trim() || "server.slsknet.org:2242";
    const sep = serverSpec.lastIndexOf(":");
    const host = serverSpec.slice(0, sep);
    const port = Number(serverSpec.slice(sep + 1));
    ownedClient = new SoulseekClient({ server: { host, port }, listenPort: 0 });
    await ownedClient.connect(username, password);
    client = ownedClient;
  }

  const outcomes: UpgradeTrackOutcome[] = [];

  try {
    for (let i = 0; i < selected.length; i++) {
      const item = selected[i]!;
      const { track, existing, currentTier, isSetExtract } = item;
      const label = `${track.artist} – ${track.title}`;

      if (isUnresolvedTrackTitle(track.title)) {
        outcomes.push({
          contentId: track.id,
          artist: track.artist,
          title: track.title,
          status: "skipped_unresolved",
          previousTier: currentTier,
          reason: "Track title is an unresolved ID",
        });
        continue;
      }

      const customCues = customCueCountByContent.get(track.id) ?? 0;
      if (
        customCues > 0 &&
        !options.allowCustomCueShift &&
        !options.verifyReplacement &&
        !options.dryRun
      ) {
        outcomes.push({
          contentId: track.id,
          artist: track.artist,
          title: track.title,
          status: "skipped_custom_cues",
          previousTier: currentTier,
          reason: `Has ${customCues} custom cue(s); supply verifyReplacement or --allow-custom-cue-shift to replace audio`,
        });
        options.onProgress?.(
          `[${i + 1}/${selected.length}] SKIP ${label} (${customCues} custom cues)`,
        );
        continue;
      }

      const queries = buildSearchQueries(track.artist, track.title);
      let candidates: UpgradeCandidate[] = [];
      for (const query of queries) {
        try {
          const results = await client.search(query, {
            timeout: searchTimeoutMs,
            maxResults: 40,
            signal: AbortSignal.timeout(searchTimeoutMs + 5_000),
          });
          candidates = rankUpgradeCandidates(
            {
              artist: track.artist,
              title: track.title,
              currentTier,
              currentDurationSeconds: track.lengthSeconds ?? null,
              isSetExtract,
            },
            results,
          );
          if (candidates.some((c) => c.estimatedTier === "lossless")) break;
          if (candidates.length > 0 && queries.length > 1) break;
        } catch {
          // Try next query variant
        }
      }

      if (candidates.length === 0) {
        outcomes.push({
          contentId: track.id,
          artist: track.artist,
          title: track.title,
          status: "no_match",
          previousTier: currentTier,
          reason: "No verified lossless/320k Soulseek match",
        });
        options.onProgress?.(`[${i + 1}/${selected.length}] MISS ${label}`);
        continue;
      }

      if (options.dryRun) {
        const best = candidates[0]!;
        outcomes.push({
          contentId: track.id,
          artist: track.artist,
          title: track.title,
          status: "dry_run_match",
          previousTier: currentTier,
          newTier: best.estimatedTier,
          peer: best.username,
          remoteFile: best.filename,
        });
        options.onProgress?.(
          `[${i + 1}/${selected.length}] MATCH ${label} -> ${best.estimatedTier} (${best.extension}) from ${best.username}`,
        );
        continue;
      }

      // Try downloading from up to maxPeers ranked peers
      const destDir = dirname(track.folderPath);
      await mkdir(destDir, { recursive: true });
      let adopted: {
        candidate: UpgradeCandidate;
        stagingPath: string;
        probe: NonNullable<Awaited<ReturnType<AudioProber>>>;
        measured: { tier: QualityTier; score: number };
        cueOffsetMs: number;
        verificationNote?: string;
      } | null = null;
      let lastError = "All candidate peers failed";

      for (let p = 0; p < Math.min(maxPeers, candidates.length); p++) {
        const cand = candidates[p]!;
        const stagingPath = join(
          destDir,
          `.upgrade-${process.pid}-${track.id}-${p}${cand.extension}`,
        );
        try {
          await client.download(cand.username, cand.filename, stagingPath, {
            resume: false,
            timeout: downloadTimeoutMs,
            signal: AbortSignal.timeout(downloadTimeoutMs),
          });
          const probe = await prober(stagingPath);
          if (!probe || !probe.codec) {
            lastError = "Downloaded file failed ffprobe audio validation";
            await rm(stagingPath, { force: true });
            continue;
          }
          if (
            !isSetExtract &&
            track.lengthSeconds &&
            track.lengthSeconds >= 75 &&
            probe.durationSeconds &&
            (probe.durationSeconds < track.lengthSeconds * 0.65 ||
              probe.durationSeconds > track.lengthSeconds * 2.5)
          ) {
            lastError = `Duration mismatch (${probe.durationSeconds}s vs ${track.lengthSeconds}s)`;
            await rm(stagingPath, { force: true });
            continue;
          }
          const measured = classifyQuality({
            codec: probe.codec,
            bitrateKbps: probe.bitrateKbps,
            isLossless: probe.isLossless,
            isSetExtract: false,
          });
          if (TIER_RANK[measured.tier] <= TIER_RANK[currentTier]) {
            lastError = `Measured tier ${measured.tier} did not beat ${currentTier}`;
            await rm(stagingPath, { force: true });
            continue;
          }
          let cueOffsetMs = 0;
          let verificationNote: string | undefined;
          if (options.verifyReplacement) {
            const check = await options.verifyReplacement({
              contentId: track.id,
              existingPath: track.folderPath,
              candidatePath: stagingPath,
              artist: track.artist,
              title: track.title,
              isSetExtract,
              customCueCount: customCues,
            });
            if (!check.accepted) {
              lastError = `Verification rejected candidate: ${check.reason}`;
              await rm(stagingPath, { force: true });
              continue;
            }
            cueOffsetMs = Math.round(check.cueOffsetMs ?? 0);
            verificationNote = check.note;
          }
          adopted = {
            candidate: cand,
            stagingPath,
            probe,
            measured,
            cueOffsetMs,
            ...(verificationNote ? { verificationNote } : {}),
          };
          break;
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
          await rm(stagingPath, { force: true });
          await rm(`${stagingPath}.part`, { force: true });
        }
      }

      if (!adopted) {
        outcomes.push({
          contentId: track.id,
          artist: track.artist,
          title: track.title,
          status: "download_failed",
          previousTier: currentTier,
          reason: lastError,
        });
        options.onProgress?.(`[${i + 1}/${selected.length}] FAIL ${label} (${lastError})`);
        continue;
      }

      // Move into clean destination path and analyze with Rekordbox analyzer
      const oldPath = track.folderPath;
      const oldStem = oldPath.replace(/\.[^.]+$/u, "");
      const oldAnalysisDir = `${oldStem}.rekordbox`;
      const destPath = upgradedDestinationPath(oldPath, adopted.candidate.extension);
      const destStem = destPath.replace(/\.[^.]+$/u, "");
      const destAnalysisDir = `${destStem}.rekordbox`;

      await rename(adopted.stagingPath, destPath);
      try {
        await analyzer(destPath, destAnalysisDir);
      } catch (error) {
        await rm(destPath, { force: true });
        await rm(destAnalysisDir, { recursive: true, force: true });
        outcomes.push({
          contentId: track.id,
          artist: track.artist,
          title: track.title,
          status: "download_failed",
          previousTier: currentTier,
          reason: `Analyzer failed: ${error instanceof Error ? error.message : String(error)}`,
        });
        continue;
      }

      // Commit to master.db in one atomic locked transaction
      const slskUrl = soulseekSourceUrl(adopted.candidate.username, adopted.candidate.filename);
      const newTitle = isSetExtract ? cleanTrackTitle(track.title) : track.title;
      await commitReplacement({
        canonical,
        track,
        existing,
        currentTier,
        newTitle,
        destPath,
        destAnalysisDir,
        probe: adopted.probe,
        measured: adopted.measured,
        source: "soulseek",
        sourceUrl: slskUrl,
        cueOffsetMs: customCues ? adopted.cueOffsetMs : 0,
        verificationNote: adopted.verificationNote,
      });

      // Preserve original files by default; delete only when --prune-old is explicitly requested
      if (options.pruneOld) {
        if (oldPath !== destPath) {
          await rm(oldPath, { force: true });
        }
        if (oldAnalysisDir !== destAnalysisDir) {
          await rm(oldAnalysisDir, { recursive: true, force: true });
        }
      }

      outcomes.push({
        contentId: track.id,
        artist: track.artist,
        title: newTitle,
        status: "upgraded",
        previousTier: currentTier,
        newTier: adopted.measured.tier,
        codec: adopted.probe.codec,
        bitrateKbps: adopted.probe.bitrateKbps,
        peer: adopted.candidate.username,
        remoteFile: adopted.candidate.filename,
      });
      options.onProgress?.(
        `[${i + 1}/${selected.length}] UPGRADED ${label}: ${currentTier} -> ${adopted.measured.tier} (${adopted.probe.codec} ${adopted.probe.bitrateKbps ?? "?"}k via ${adopted.candidate.username})`,
      );
    }
  } finally {
    if (ownedClient) {
      await ownedClient.disconnect().catch(() => {});
    }
  }

  // Final eval score
  const finalDb = new MasterDatabase({ path: canonical, readonly: true });
  let afterEval;
  try {
    afterEval = new LibraryQuality(finalDb).evaluate(
      options.playlist ? { playlist: options.playlist } : {},
    );
  } finally {
    finalDb.close();
  }

  return {
    attempted: selected.length,
    upgraded: outcomes.filter((o) => o.status === "upgraded").length,
    dryRunMatches: outcomes.filter((o) => o.status === "dry_run_match").length,
    noMatch: outcomes.filter((o) => o.status === "no_match").length,
    downloadFailed: outcomes.filter((o) => o.status === "download_failed").length,
    skippedCustomCues: outcomes.filter((o) => o.status === "skipped_custom_cues").length,
    skippedUnresolved: outcomes.filter((o) => o.status === "skipped_unresolved").length,
    scoreBefore: beforeEval.score,
    scoreAfter: afterEval.score,
    losslessBefore: beforeEval.totals.lossless,
    losslessAfter: afterEval.totals.lossless,
    clubReadyBefore: beforeEval.totals.clubReady,
    clubReadyAfter: afterEval.totals.clubReady,
    outcomes,
  };
}

async function commitReplacement(adopted: {
  canonical: string;
  track: ContentRecord;
  existing: TrackQualityRow | undefined;
  currentTier: QualityTier;
  newTitle: string;
  destPath: string;
  destAnalysisDir: string;
  probe: AudioProbeResult;
  measured: ReturnType<typeof classifyQuality>;
  source: "soulseek" | "bandcamp";
  sourceUrl: string;
  cueOffsetMs: number;
  verificationNote?: string | undefined;
}) {
  const {
    canonical,
    track,
    existing,
    currentTier,
    newTitle,
    destPath,
    destAnalysisDir,
    source,
    sourceUrl,
  } = adopted;
  const newComment = buildUpgradedComment(
    track.comment,
    sourceUrl,
    source === "bandcamp" ? "bandcamp purchase" : "slsk individual",
  );
  const upgradedFrom = existing
    ? summarizeQualitySnapshot(existing)
    : `${currentTier} (${track.bitRate ? `${track.bitRate}k` : "unknown"})`;

  const lock = await acquireCueWriteLock(canonical);
  try {
    const db = new MasterDatabase({ path: canonical, readonly: false });
    try {
      const content = db.query(DjmdContent).where({ ID: track.id }).all()[0];
      if (!content) throw new Error(`Content '${track.id}' disappeared during upgrade`);
      if (
        content.FolderPath !== track.folderPath ||
        (content.Commnt ?? "") !== track.comment ||
        (content.Title ?? "") !== track.title ||
        content.rb_local_deleted
      ) {
        throw new Error(`Content '${track.id}' changed during upgrade`);
      }

      content.set("FolderPath", destPath);
      content.set("FileNameL", basename(destPath));
      content.set("Title", newTitle);
      content.set("FileType", fileTypeForExtension(extname(destPath)));
      content.set("FileSize", adopted.probe.fileSize);
      if (adopted.probe.durationSeconds) content.set("Length", adopted.probe.durationSeconds);
      if (adopted.probe.bitrateKbps) content.set("BitRate", adopted.probe.bitrateKbps);
      if (adopted.probe.sampleRate) content.set("SampleRate", adopted.probe.sampleRate);
      if (adopted.probe.bitDepth) content.set("BitDepth", adopted.probe.bitDepth);
      content.set("Commnt", newComment);

      if (source === "bandcamp" && adopted.cueOffsetMs !== 0)
        db.shiftContentCues(content, adopted.cueOffsetMs);
      db.installContentAnalysis(content, destAnalysisDir, { commit: false, replace: true });

      // Clear stale auto-generated cues so prep can realign them to the new master; shift custom cues if verified
      if (source === "soulseek")
        db.executeSql(
          "DELETE FROM djmdCue WHERE ContentID = ? AND COALESCE(Comment, '') LIKE '%(auto)'",
          [track.id],
        );
      if (source === "soulseek" && adopted.cueOffsetMs !== 0) {
        db.executeSql(
          `UPDATE djmdCue
               SET InMsec = MAX(0, InMsec + ?),
                   OutMsec = CASE WHEN OutMsec > 0 THEN MAX(0, OutMsec + ?) ELSE OutMsec END
               WHERE ContentID = ?
                 AND COALESCE(rb_local_deleted, 0) = 0
                 AND COALESCE(Comment, '') NOT LIKE '%(auto)'`,
          [adopted.cueOffsetMs, adopted.cueOffsetMs, track.id],
        );
      }

      const baseUpgradeNote =
        source === "bandcamp"
          ? `Purchased Bandcamp FLAC; cue offset ${adopted.cueOffsetMs} ms`
          : adopted.measured.tier === "lossless"
            ? "Soulseek lossless container (unverified spectral master; verify or prefer Bandcamp/store for critical hi-fi sets)"
            : "Upgraded to high-bitrate lossy via Soulseek";
      const upgradeNote = adopted.verificationNote
        ? `${baseUpgradeNote}; ${adopted.verificationNote}`
        : baseUpgradeNote;

      const lq = new LibraryQuality(db);
      lq.initialize();
      lq.upsertRow(
        {
          content_id: track.id,
          quality_tier: adopted.measured.tier,
          quality_score: adopted.measured.score,
          codec: adopted.probe.codec,
          container: adopted.probe.container,
          bitrate_kbps: adopted.probe.bitrateKbps,
          sample_rate: adopted.probe.sampleRate,
          bit_depth: adopted.probe.bitDepth,
          channels: adopted.probe.channels,
          is_lossless: adopted.probe.isLossless ? 1 : 0,
          acquisition_source: source,
          source_url: sourceUrl,
          set_source: existing?.set_source ?? parseProvenance(track).setSource,
          purchase_url: source === "bandcamp" ? sourceUrl : (existing?.purchase_url ?? null),
          upgrade_note: upgradeNote,
          upgraded_from: upgradedFrom,
          file_path: destPath,
          file_size: adopted.probe.fileSize,
          file_mtime_ms: adopted.probe.fileMtimeMs,
          checked_at: new Date().toISOString(),
        },
        {
          bitRate: adopted.probe.bitrateKbps,
          sampleRate: adopted.probe.sampleRate,
          bitDepth: adopted.probe.bitDepth,
        },
      );
      db.commit();
    } catch (error) {
      db.rollback();
      throw error;
    } finally {
      db.close();
    }
  } finally {
    await lock.release();
  }
}
