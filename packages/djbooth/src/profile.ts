import { randomUUID } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";

import {
  acquireCueWriteLock,
  DjmdContent,
  DjmdPlaylist,
  DjmdSongPlaylist,
  MasterDatabase,
} from "@gakonst/rekordbox/masterdb";
import { Cli, z } from "incur";

export const profileKindSchema = z.enum(["personal", "dj_set", "archive"]);
export type ProfileKind = z.infer<typeof profileKindSchema>;

export const routingStatusSchema = z.enum(["proposed", "applied", "dismissed"]);
export type RoutingStatus = z.infer<typeof routingStatusSchema>;

export const profileTagCategorySchema = z.enum(["genre", "energy", "feel", "sound", "use"]);
export type ProfileTagCategory = z.infer<typeof profileTagCategorySchema>;

const tagWeightsSchema = z.record(z.string(), z.number().min(0).max(1));

export const preferredTagsSchema = z.object({
  genre: tagWeightsSchema.optional(),
  energy: tagWeightsSchema.optional(),
  feel: tagWeightsSchema.optional(),
  sound: tagWeightsSchema.optional(),
  use: tagWeightsSchema.optional(),
});
export type PreferredTags = {
  genre?: Record<string, number>;
  energy?: Record<string, number>;
  feel?: Record<string, number>;
  sound?: Record<string, number>;
  use?: Record<string, number>;
};

export const sonicMotifSchema = z.object({
  motif: z.string().min(1),
  weight: z.number().min(0).max(1),
});
export type SonicMotif = z.infer<typeof sonicMotifSchema>;

export const anchorTrackSchema = z.object({
  artist: z.string().min(1),
  title: z.string().min(1),
  why: z.string().optional(),
});
export type AnchorTrack = {
  artist: string;
  title: string;
  why?: string;
};

export type PlaylistProfile = {
  playlistId: string;
  playlistName: string;
  playlistPath: string;
  kind: ProfileKind;
  essence: string;
  bpmMin: number | null;
  bpmMax: number | null;
  bpmSweetMin: number | null;
  bpmSweetMax: number | null;
  preferredTags: PreferredTags;
  sonicMotifs: SonicMotif[];
  discogsStyles: string[];
  bandcampTags: string[];
  rymDescriptors: string[];
  anchorArtists: string[];
  anchorTracks: AnchorTrack[];
  boundaryNotes: string;
  autoRoute: boolean;
  minConfidence: number;
  updatedAt: string;
};

export type PlaylistProfileInput = {
  playlistId: string;
  playlistName: string;
  playlistPath?: string;
  kind?: ProfileKind;
  essence: string;
  bpmMin?: number | null;
  bpmMax?: number | null;
  bpmSweetMin?: number | null;
  bpmSweetMax?: number | null;
  preferredTags?: PreferredTags;
  sonicMotifs?: SonicMotif[];
  discogsStyles?: string[];
  bandcampTags?: string[];
  rymDescriptors?: string[];
  anchorArtists?: string[];
  anchorTracks?: AnchorTrack[];
  boundaryNotes?: string;
  autoRoute?: boolean;
  minConfidence?: number;
};

export type TrackResearch = {
  contentId: string;
  artist: string;
  title: string;
  label: string | null;
  releaseYear: number | null;
  discogsGenres: string[];
  discogsStyles: string[];
  bandcampTags: string[];
  rymDescriptors: string[];
  sonicTraits: string[];
  summary: string;
  sources: string[];
  updatedAt: string;
};

export type TrackResearchInput = {
  contentId: string;
  artist?: string;
  title?: string;
  label?: string | null;
  releaseYear?: number | null;
  discogsGenres?: string[];
  discogsStyles?: string[];
  bandcampTags?: string[];
  rymDescriptors?: string[];
  sonicTraits?: string[];
  summary?: string;
  sources?: string[];
};

export type TrackTagSignal = {
  category: ProfileTagCategory;
  label: string;
  id?: string;
  status: "accepted" | "suggested";
};

export type TrackScoringInput = {
  contentId: string;
  artist: string;
  title: string;
  bpm: number | null;
  label?: string | null;
  tags?: readonly TrackTagSignal[];
  research?: TrackResearch | null;
};

export type TrackProfileScore = {
  score: number;
  confidence: number;
  breakdown: {
    tags: number;
    motifs: number;
    musicology: number;
    bpm: number;
    anchor: number;
  };
  reasons: string[];
  matchedTags: string[];
  matchedMotifs: string[];
  matchedMusicology: string[];
  matchedAnchors: string[];
};

export type MatchOptions = {
  playlist: string;
  minScore?: number;
  maxPerTrack?: number;
  apply?: boolean;
  createMissing?: boolean;
  includeIds?: boolean;
};

export type MatchEntry = {
  contentId: string;
  artist: string;
  title: string;
  bpm: number | null;
  targetPlaylistId: string;
  targetPlaylistName: string;
  targetPlaylistPath: string;
  localTargetPlaylistId: string | null;
  targetMissingLocally: boolean;
  score: number;
  confidence: number;
  breakdown: TrackProfileScore["breakdown"];
  reasons: string[];
  status: "proposed" | "applied";
  trackNo?: number;
};

export type MatchResult = {
  sourcePlaylist: {
    id: string;
    name: string;
    path: string;
  };
  dryRun: boolean;
  evaluatedTracks: number;
  skippedUnresolved: number;
  skippedAlreadyInTarget: number;
  skippedDismissed: number;
  applied: number;
  proposed: number;
  createdPlaylists: Array<{
    profilePlaylistId: string;
    localPlaylistId: string;
    name: string;
  }>;
  matches: MatchEntry[];
};

export type ConnectionsOptions = {
  track?: string;
  playlist?: string;
  motif?: string;
  limit?: number;
};

export type ConnectionsResult = {
  scope: {
    track?: { contentId: string; artist: string; title: string };
    playlist?: { id: string; name: string; path: string };
    motif?: string;
  };
  sharedMotifs: Array<{
    motif: string;
    trackCount: number;
    playlistCount: number;
    playlists: string[];
    tracks: Array<{ contentId: string; artist: string; title: string }>;
  }>;
  sharedStylesAndTags: Array<{
    term: string;
    normalized: string;
    kinds: Array<"discogs_style" | "bandcamp_tag" | "rym_descriptor">;
    trackCount: number;
    playlistCount: number;
    playlists: string[];
    tracks: Array<{ contentId: string; artist: string; title: string }>;
  }>;
  sharedArtistsAndLabels: {
    artists: Array<{
      artist: string;
      trackCount: number;
      playlistCount: number;
      playlists: string[];
      tracks: Array<{ contentId: string; artist: string; title: string }>;
    }>;
    labels: Array<{
      label: string;
      trackCount: number;
      playlistCount: number;
      playlists: string[];
      tracks: Array<{ contentId: string; artist: string; title: string }>;
    }>;
  };
  playlistBridges: Array<{
    contentId: string;
    artist: string;
    title: string;
    playlistCount: number;
    playlists: Array<{ id: string; name: string; path: string }>;
    sonicTraits: string[];
  }>;
  profileConnections: Array<{
    fromPlaylistId: string;
    fromPlaylistName: string;
    toPlaylistId: string;
    toPlaylistName: string;
    sharedMotifs: string[];
    sharedStylesAndTags: string[];
    sharedAnchors: string[];
    strength: number;
  }>;
  relatedTracks?: Array<{
    contentId: string;
    artist: string;
    title: string;
    sharedMotifs: string[];
    sharedStylesAndTags: string[];
    sameArtist: boolean;
    sameLabel: boolean;
    sharedPlaylists: string[];
    connectionScore: number;
  }>;
};

type RawProfileRow = {
  playlist_id: string;
  playlist_name: string;
  playlist_path: string;
  kind: ProfileKind;
  essence: string;
  bpm_min: number | null;
  bpm_max: number | null;
  bpm_sweet_min: number | null;
  bpm_sweet_max: number | null;
  preferred_tags_json: string;
  sonic_motifs_json: string;
  discogs_styles_json: string;
  bandcamp_tags_json: string;
  rym_descriptors_json: string;
  anchor_artists_json: string;
  anchor_tracks_json: string;
  boundary_notes: string;
  auto_route: number;
  min_confidence: number;
  updated_at: string;
};

type RawResearchRow = {
  content_id: string;
  artist: string;
  title: string;
  label: string | null;
  release_year: number | null;
  discogs_genres_json: string;
  discogs_styles_json: string;
  bandcamp_tags_json: string;
  rym_descriptors_json: string;
  sonic_traits_json: string;
  summary: string;
  sources_json: string;
  updated_at: string;
};

type LocalPlaylistInfo = {
  id: string;
  name: string;
  path: string;
  trackCount: number;
};

const TAG_CATEGORY_BUDGETS: Record<ProfileTagCategory, number> = {
  genre: 12,
  feel: 8,
  sound: 7,
  energy: 5,
  use: 3,
};

const ALL_TAG_CATEGORIES: readonly ProfileTagCategory[] = [
  "genre",
  "energy",
  "feel",
  "sound",
  "use",
];

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** Normalize a sonic motif or musicological term into lowercase kebab-case. */
export function normalizeMotif(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .trim()
    .replace(/['’`]/gu, "")
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
}

function normalizeTagKey(value: string): string {
  const stripped = value.includes(":") ? value.slice(value.indexOf(":") + 1) : value;
  return stripped
    .normalize("NFKC")
    .toLowerCase()
    .trim()
    .replace(/[\s_\-–—/]+/gu, " ");
}

function normalizeNameToken(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/['’`]/gu, "")
    .replace(/[^a-z0-9]+/gu, " ")
    .trim();
}

function normalizePath(value: string): string {
  return value
    .split(/\s*(?:\/|›)\s*/u)
    .map((part) => part.trim())
    .filter(Boolean)
    .join(" › ");
}

/** Normalize artist + title into a stable deduplication key, stripping [Set Extract ...] tags. */
export function normalizeArtistTitleKey(artist: string, title: string): string {
  const cleanTitle = title.replace(/\s*\[set extract[^\]]*\]\s*/giu, " ");
  return `${normalizeNameToken(artist)}::${normalizeNameToken(cleanTitle)}`;
}

/** Return true for unresolved set IDs or Unknown Artist placeholders. */
export function isUnresolvedTrack(artist: string, title: string): boolean {
  const trimmedArtist = artist.trim();
  const trimmedTitle = title.trim();
  if (!trimmedTitle) return true;
  if (/^(?:unknown(?:\s+artist)?|id)$/iu.test(trimmedArtist)) return true;
  if (/\bid\s*\[set extract/iu.test(trimmedTitle)) return true;
  if (/^(?:id|unknown(?:\s+track)?)(?:\s*[[(–—-].*)?$/iu.test(trimmedTitle)) return true;
  return false;
}

function splitArtistNames(raw: string): string[] {
  const full = normalizeNameToken(raw);
  if (!full) return [];
  const parts = raw
    .split(/\s*(?:,|&|\bfeat\.?\b|\bft\.?\b|\bwith\b|\bvs\.?\b|\bx\b|\/)\s*/iu)
    .map((part) => normalizeNameToken(part))
    .filter(Boolean);
  return [...new Set([full, ...parts])];
}

function uniqueStrings(values: readonly string[] | undefined): string[] {
  if (!values?.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function uniqueNormalizedMotifs(values: readonly string[] | undefined): string[] {
  if (!values?.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const norm = normalizeMotif(raw);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function deserializeProfile(row: RawProfileRow): PlaylistProfile {
  return {
    playlistId: row.playlist_id,
    playlistName: row.playlist_name,
    playlistPath: row.playlist_path,
    kind: row.kind,
    essence: row.essence,
    bpmMin: row.bpm_min,
    bpmMax: row.bpm_max,
    bpmSweetMin: row.bpm_sweet_min,
    bpmSweetMax: row.bpm_sweet_max,
    preferredTags: safeJsonParse<PreferredTags>(row.preferred_tags_json, {}),
    sonicMotifs: safeJsonParse<SonicMotif[]>(row.sonic_motifs_json, []),
    discogsStyles: safeJsonParse<string[]>(row.discogs_styles_json, []),
    bandcampTags: safeJsonParse<string[]>(row.bandcamp_tags_json, []),
    rymDescriptors: safeJsonParse<string[]>(row.rym_descriptors_json, []),
    anchorArtists: safeJsonParse<string[]>(row.anchor_artists_json, []),
    anchorTracks: safeJsonParse<AnchorTrack[]>(row.anchor_tracks_json, []),
    boundaryNotes: row.boundary_notes ?? "",
    autoRoute: Boolean(row.auto_route),
    minConfidence: Number(row.min_confidence),
    updatedAt: row.updated_at,
  };
}

function deserializeResearch(row: RawResearchRow): TrackResearch {
  return {
    contentId: row.content_id,
    artist: row.artist,
    title: row.title,
    label: row.label,
    releaseYear: row.release_year,
    discogsGenres: safeJsonParse<string[]>(row.discogs_genres_json, []),
    discogsStyles: safeJsonParse<string[]>(row.discogs_styles_json, []),
    bandcampTags: safeJsonParse<string[]>(row.bandcamp_tags_json, []),
    rymDescriptors: safeJsonParse<string[]>(row.rym_descriptors_json, []),
    sonicTraits: safeJsonParse<string[]>(row.sonic_traits_json, []),
    summary: row.summary ?? "",
    sources: safeJsonParse<string[]>(row.sources_json, []),
    updatedAt: row.updated_at,
  };
}

/**
 * Deterministic, transparent 0-100 scoring engine matching a track against a playlist profile:
 * - Controlled tag affinity (up to 35 pts)
 * - Sonic motif & musicological overlap (up to 40 pts, weighted motifs prioritized)
 * - Tempo / BPM fit including half-time / double-time (up to 15 pts, soft penalty if >18 BPM away)
 * - Anchor artist / label lineage (up to 10 pts)
 */
export function scoreTrackForProfile(
  track: TrackScoringInput,
  profile: PlaylistProfile,
): TrackProfileScore {
  const reasons: string[] = [];
  const matchedTags: string[] = [];
  const matchedMotifs: string[] = [];
  const matchedMusicology: string[] = [];
  const matchedAnchors: string[] = [];

  // 1. Controlled tag affinity (up to 35 pts)
  let tagPoints = 0;
  const activeCategories = ALL_TAG_CATEGORIES.filter((cat) => {
    const entries = profile.preferredTags[cat];
    return entries && Object.keys(entries).length > 0;
  });
  if (activeCategories.length > 0 && track.tags && track.tags.length > 0) {
    const rawBudgetSum = activeCategories.reduce((sum, cat) => sum + TAG_CATEGORY_BUDGETS[cat], 0);
    const scale = rawBudgetSum > 0 ? 35 / rawBudgetSum : 0;

    for (const cat of activeCategories) {
      const prefs = profile.preferredTags[cat]!;
      const prefMap = new Map<string, number>();
      let maxPrefWeight = 0;
      for (const [label, weight] of Object.entries(prefs)) {
        const clamped = clamp(Number(weight), 0, 1);
        const key = normalizeTagKey(label);
        if (!key) continue;
        prefMap.set(key, Math.max(prefMap.get(key) ?? 0, clamped));
        if (clamped > maxPrefWeight) maxPrefWeight = clamped;
      }
      if (maxPrefWeight <= 0) continue;

      const catTrackTags = track.tags.filter((t) => t.category === cat);
      const matchedWeights: number[] = [];
      for (const tag of catTrackTags) {
        const key = normalizeTagKey(tag.label);
        const idKey = tag.id ? normalizeTagKey(tag.id) : "";
        const weight = prefMap.get(key) ?? (idKey ? prefMap.get(idKey) : undefined);
        if (weight !== undefined && weight > 0) {
          const statusFactor = tag.status === "accepted" ? 1 : 0.92;
          matchedWeights.push(weight * statusFactor);
          matchedTags.push(tag.label);
        }
      }
      if (matchedWeights.length > 0) {
        matchedWeights.sort((a, b) => b - a);
        const best = matchedWeights[0]!;
        const extra = matchedWeights.slice(1).reduce((s, w) => s + w * 0.25, 0);
        const ratio = clamp((best + extra) / maxPrefWeight, 0, 1);
        tagPoints += TAG_CATEGORY_BUDGETS[cat] * scale * ratio;
      }
    }
  }
  tagPoints = round1(clamp(tagPoints, 0, 35));
  if (matchedTags.length > 0) {
    reasons.push(`tags: ${uniqueStrings(matchedTags).join(", ")}`);
  }

  // 2. Sonic motif & musicological overlap (up to 40 pts)
  let motifPoints = 0;
  let musicologyPoints = 0;
  const research = track.research ?? null;

  // Build track descriptor pools (normalized kebab-case)
  const trackTraitSet = new Set<string>();
  const trackMusicologySet = new Set<string>();
  if (research) {
    for (const trait of research.sonicTraits) {
      const norm = normalizeMotif(trait);
      if (norm) trackTraitSet.add(norm);
    }
    for (const term of [
      ...research.discogsStyles,
      ...research.discogsGenres,
      ...research.bandcampTags,
      ...research.rymDescriptors,
    ]) {
      const norm = normalizeMotif(term);
      if (norm) trackMusicologySet.add(norm);
    }
  }
  const allTrackDescriptors = new Set<string>([...trackTraitSet, ...trackMusicologySet]);

  const normalizedProfileMotifs = profile.sonicMotifs
    .map((item) => ({
      motif: normalizeMotif(item.motif),
      weight: clamp(Number(item.weight), 0, 1),
    }))
    .filter((item) => item.motif.length > 0 && item.weight > 0);

  const profileMusicologyMap = new Map<string, string>();
  for (const term of [
    ...profile.discogsStyles,
    ...profile.bandcampTags,
    ...profile.rymDescriptors,
  ]) {
    const norm = normalizeMotif(term);
    if (norm && !profileMusicologyMap.has(norm)) {
      profileMusicologyMap.set(norm, term.trim());
    }
  }

  const hasMotifs = normalizedProfileMotifs.length > 0;
  const hasMusicology = profileMusicologyMap.size > 0;
  const motifBudget = hasMotifs && hasMusicology ? 26 : hasMotifs ? 40 : 0;
  const musicologyBudget = hasMotifs && hasMusicology ? 14 : hasMusicology ? 40 : 0;

  if (motifBudget > 0 && allTrackDescriptors.size > 0) {
    const sortedWeights = normalizedProfileMotifs.map((m) => m.weight).sort((a, b) => b - a);
    // Saturate when a track hits the top 3 weighted motifs (or all motifs if fewer than 3)
    const targetWeight = sortedWeights
      .slice(0, Math.min(3, sortedWeights.length))
      .reduce((s, w) => s + w, 0);
    let matchedWeight = 0;
    for (const item of normalizedProfileMotifs) {
      if (trackTraitSet.has(item.motif)) {
        matchedWeight += item.weight;
        matchedMotifs.push(item.motif);
      } else if (trackMusicologySet.has(item.motif)) {
        matchedWeight += item.weight * 0.9;
        matchedMotifs.push(item.motif);
      }
    }
    if (targetWeight > 0 && matchedWeight > 0) {
      motifPoints = round1(motifBudget * clamp(matchedWeight / targetWeight, 0, 1));
    }
  }

  if (musicologyBudget > 0 && allTrackDescriptors.size > 0) {
    for (const [norm, display] of profileMusicologyMap.entries()) {
      if (allTrackDescriptors.has(norm)) {
        matchedMusicology.push(display);
      }
    }
    if (matchedMusicology.length > 0) {
      const targetCount = Math.min(3, profileMusicologyMap.size);
      musicologyPoints = round1(
        musicologyBudget * clamp(matchedMusicology.length / targetCount, 0, 1),
      );
    }
  }

  if (matchedMotifs.length > 0) {
    reasons.push(`motifs: ${uniqueStrings(matchedMotifs).join(", ")}`);
  }
  if (matchedMusicology.length > 0) {
    reasons.push(`styles/tags: ${uniqueStrings(matchedMusicology).join(", ")}`);
  }

  // 3. Tempo / BPM fit (up to 15 pts, soft penalty if wildly outside >18 BPM away)
  let bpmPoints = 0;
  const hasBpmBounds =
    profile.bpmMin !== null ||
    profile.bpmMax !== null ||
    profile.bpmSweetMin !== null ||
    profile.bpmSweetMax !== null;

  if (track.bpm !== null && Number.isFinite(track.bpm) && track.bpm > 0 && hasBpmBounds) {
    const sweetMin = profile.bpmSweetMin ?? profile.bpmMin ?? -Infinity;
    const sweetMax = profile.bpmSweetMax ?? profile.bpmMax ?? Infinity;
    const outerMin = profile.bpmMin ?? profile.bpmSweetMin ?? -Infinity;
    const outerMax = profile.bpmMax ?? profile.bpmSweetMax ?? Infinity;

    const candidates: Array<{ bpm: number; relation: "direct" | "double" | "half" }> = [
      { bpm: track.bpm, relation: "direct" },
      { bpm: track.bpm * 2, relation: "double" },
      { bpm: track.bpm / 2, relation: "half" },
    ];

    const evalCandidate = (candidate: { bpm: number; relation: "direct" | "double" | "half" }) => {
      if (candidate.bpm >= sweetMin && candidate.bpm <= sweetMax) {
        return { points: 15, distance: 0, zone: "sweet" as const, candidate };
      }
      if (candidate.bpm >= outerMin && candidate.bpm <= outerMax) {
        return { points: 8, distance: 0, zone: "outer" as const, candidate };
      }
      const dist =
        candidate.bpm < outerMin
          ? outerMin - candidate.bpm
          : candidate.bpm > outerMax
            ? candidate.bpm - outerMax
            : 0;
      const penalty = dist > 18 ? -8 : 0;
      return { points: penalty, distance: dist, zone: "outside" as const, candidate };
    };

    const evaluated = candidates.map(evalCandidate).sort((a, b) => {
      if (b.points !== a.points) return b.points - a.points;
      if (a.distance !== b.distance) return a.distance - b.distance;
      return a.candidate.relation === "direct" ? -1 : b.candidate.relation === "direct" ? 1 : 0;
    });

    const best = evaluated[0]!;
    bpmPoints = best.points;

    const bpmLabel =
      best.candidate.relation === "direct"
        ? `${round1(track.bpm)}`
        : best.candidate.relation === "double"
          ? `${round1(track.bpm)} (×2 = ${round1(best.candidate.bpm)})`
          : `${round1(track.bpm)} (÷2 = ${round1(best.candidate.bpm)})`;

    const formatRange = (lo: number, hi: number) =>
      Number.isFinite(lo) && Number.isFinite(hi)
        ? `${lo}–${hi}`
        : Number.isFinite(lo)
          ? `≥${lo}`
          : `≤${hi}`;

    if (best.zone === "sweet") {
      reasons.push(`BPM ${bpmLabel} in sweet spot ${formatRange(sweetMin, sweetMax)}`);
    } else if (best.zone === "outer") {
      reasons.push(`BPM ${bpmLabel} in range ${formatRange(outerMin, outerMax)}`);
    } else if (best.points < 0) {
      reasons.push(
        `BPM ${round1(track.bpm)} far outside ${formatRange(outerMin, outerMax)} (${best.points})`,
      );
    }
  }

  // 4. Anchor artist / label lineage (up to 10 pts)
  let anchorPoints = 0;
  const anchorNames = new Map<string, string>();
  for (const artist of profile.anchorArtists) {
    for (const token of splitArtistNames(artist)) {
      if (!anchorNames.has(token)) anchorNames.set(token, artist.trim());
    }
  }
  for (const anchorTrack of profile.anchorTracks) {
    for (const token of splitArtistNames(anchorTrack.artist)) {
      if (!anchorNames.has(token)) anchorNames.set(token, anchorTrack.artist.trim());
    }
  }

  if (anchorNames.size > 0) {
    const trackArtistTokens = splitArtistNames(track.artist);
    for (const token of trackArtistTokens) {
      const matched = anchorNames.get(token);
      if (matched) {
        matchedAnchors.push(matched);
        anchorPoints = 10;
      }
    }
    const labelText = track.label || research?.label || "";
    if (labelText && anchorPoints < 10) {
      const labelToken = normalizeNameToken(labelText);
      const matchedLabel = labelToken ? anchorNames.get(labelToken) : undefined;
      if (matchedLabel) {
        matchedAnchors.push(matchedLabel);
        anchorPoints = Math.max(anchorPoints, 6);
      }
    }
  }
  if (matchedAnchors.length > 0) {
    reasons.push(`anchor lineage: ${uniqueStrings(matchedAnchors).join(", ")}`);
  }

  const rawTotal = tagPoints + motifPoints + musicologyPoints + bpmPoints + anchorPoints;
  const score = round1(clamp(rawTotal, 0, 100));
  const confidence = round3(clamp(score / 100, 0, 1));

  return {
    score,
    confidence,
    breakdown: {
      tags: tagPoints,
      motifs: motifPoints,
      musicology: musicologyPoints,
      bpm: bpmPoints,
      anchor: anchorPoints,
    },
    reasons,
    matchedTags: uniqueStrings(matchedTags),
    matchedMotifs: uniqueStrings(matchedMotifs),
    matchedMusicology: uniqueStrings(matchedMusicology),
    matchedAnchors: uniqueStrings(matchedAnchors),
  };
}

function getLocalPlaylists(db: MasterDatabase): LocalPlaylistInfo[] {
  const playlists = db.listPlaylists();
  const byId = new Map(playlists.map((item) => [item.id, item]));
  const pathOf = (id: string): string[] => {
    const item = byId.get(id);
    if (!item) return [];
    return item.parentId === "root" ? [item.name] : [...pathOf(item.parentId), item.name];
  };
  return playlists
    .filter((item) => item.type === "playlist")
    .map((item) => ({
      id: item.id,
      name: item.name,
      path: pathOf(item.id).join(" › "),
      trackCount: item.trackCount ?? 0,
    }));
}

function resolveLocalPlaylist(db: MasterDatabase, selector: string): LocalPlaylistInfo {
  const playlists = getLocalPlaylists(db);
  const normalized = normalizePath(selector);
  const matches = playlists.filter(
    (item) => item.id === selector || item.name === selector || item.path === normalized,
  );
  if (matches.length !== 1) {
    throw new Error(
      matches.length
        ? `Multiple playlists match '${selector}'; use a full path or playlist ID`
        : `Playlist '${selector}' was not found`,
    );
  }
  return matches[0]!;
}

function findLocalPlaylistForProfile(
  playlists: readonly LocalPlaylistInfo[],
  profile: Pick<PlaylistProfile, "playlistId" | "playlistName" | "playlistPath">,
): LocalPlaylistInfo | null {
  const byId = playlists.find((p) => p.id === profile.playlistId);
  if (byId) return byId;
  const normalizedPath = normalizePath(profile.playlistPath);
  const byPath = playlists.filter((p) => p.path === normalizedPath);
  if (byPath.length === 1) return byPath[0]!;
  const byName = playlists.filter((p) => p.name === profile.playlistName);
  if (byName.length === 1) return byName[0]!;
  return null;
}

export class LibraryProfiles {
  constructor(private readonly db: MasterDatabase) {}

  initialize(): void {
    this.db.executeSql(`CREATE TABLE IF NOT EXISTS djbooth_playlist_profiles (
      playlist_id TEXT PRIMARY KEY,
      playlist_name TEXT NOT NULL,
      playlist_path TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('personal','dj_set','archive')) DEFAULT 'personal',
      essence TEXT NOT NULL,
      bpm_min REAL,
      bpm_max REAL,
      bpm_sweet_min REAL,
      bpm_sweet_max REAL,
      preferred_tags_json TEXT NOT NULL DEFAULT '{}',
      sonic_motifs_json TEXT NOT NULL DEFAULT '[]',
      discogs_styles_json TEXT NOT NULL DEFAULT '[]',
      bandcamp_tags_json TEXT NOT NULL DEFAULT '[]',
      rym_descriptors_json TEXT NOT NULL DEFAULT '[]',
      anchor_artists_json TEXT NOT NULL DEFAULT '[]',
      anchor_tracks_json TEXT NOT NULL DEFAULT '[]',
      boundary_notes TEXT NOT NULL DEFAULT '',
      auto_route INTEGER NOT NULL DEFAULT 1,
      min_confidence REAL NOT NULL DEFAULT 0.65,
      updated_at TEXT NOT NULL
    )`);
    this.db.executeSql(`CREATE TABLE IF NOT EXISTS djbooth_track_research (
      content_id TEXT PRIMARY KEY,
      artist TEXT NOT NULL,
      title TEXT NOT NULL,
      label TEXT,
      release_year INTEGER,
      discogs_genres_json TEXT NOT NULL DEFAULT '[]',
      discogs_styles_json TEXT NOT NULL DEFAULT '[]',
      bandcamp_tags_json TEXT NOT NULL DEFAULT '[]',
      rym_descriptors_json TEXT NOT NULL DEFAULT '[]',
      sonic_traits_json TEXT NOT NULL DEFAULT '[]',
      summary TEXT NOT NULL DEFAULT '',
      sources_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL
    )`);
    this.db.executeSql(`CREATE TABLE IF NOT EXISTS djbooth_playlist_routing (
      id TEXT PRIMARY KEY,
      source_playlist_id TEXT NOT NULL,
      target_playlist_id TEXT NOT NULL,
      target_playlist_name TEXT NOT NULL,
      content_id TEXT NOT NULL,
      score REAL NOT NULL,
      confidence REAL NOT NULL,
      reasons_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL CHECK (status IN ('proposed','applied','dismissed')) DEFAULT 'proposed',
      created_at TEXT NOT NULL,
      applied_at TEXT,
      UNIQUE(target_playlist_id, content_id)
    )`);
    this.db.executeSql(
      "CREATE INDEX IF NOT EXISTS idx_djbooth_routing_source ON djbooth_playlist_routing(source_playlist_id)",
    );
    this.db.executeSql(
      "CREATE INDEX IF NOT EXISTS idx_djbooth_routing_content ON djbooth_playlist_routing(content_id)",
    );
  }

  counts(): { profiles: number; research: number; routings: number } {
    const count = (table: string) =>
      this.db.hasTable(table)
        ? Number(
            this.db.selectRawRows<{ c: number }>(`SELECT COUNT(*) AS c FROM ${table}`)[0]?.c ?? 0,
          )
        : 0;
    return {
      profiles: count("djbooth_playlist_profiles"),
      research: count("djbooth_track_research"),
      routings: count("djbooth_playlist_routing"),
    };
  }

  listProfiles(kind: ProfileKind | "all" = "all"): PlaylistProfile[] {
    if (!this.db.hasTable("djbooth_playlist_profiles")) return [];
    const rows =
      kind === "all"
        ? this.db.selectRawRows<RawProfileRow>(
            "SELECT * FROM djbooth_playlist_profiles ORDER BY kind, playlist_path, playlist_name",
          )
        : this.db.selectRawRows<RawProfileRow>(
            "SELECT * FROM djbooth_playlist_profiles WHERE kind = ? ORDER BY playlist_path, playlist_name",
            [kind],
          );
    return rows.map(deserializeProfile);
  }

  showProfile(selector: string): PlaylistProfile & {
    localPlaylistId: string | null;
    localPlaylistExists: boolean;
    localTrackCount: number | null;
    routingCounts: { proposed: number; applied: number; dismissed: number };
  } {
    const profiles = this.listProfiles("all");
    const normalized = normalizePath(selector);
    const exactMatches = profiles.filter(
      (p) =>
        p.playlistId === selector ||
        p.playlistName === selector ||
        normalizePath(p.playlistPath) === normalized,
    );
    const matches =
      exactMatches.length > 0
        ? exactMatches
        : profiles.filter(
            (p) =>
              p.playlistName.toLowerCase() === selector.toLowerCase() ||
              normalizePath(p.playlistPath).toLowerCase() === normalized.toLowerCase(),
          );
    if (matches.length !== 1) {
      throw new Error(
        matches.length
          ? `Multiple playlist profiles match '${selector}'; use a full path or playlist ID`
          : `Playlist profile '${selector}' was not found`,
      );
    }
    const profile = matches[0]!;
    const localPlaylists = getLocalPlaylists(this.db);
    const local = findLocalPlaylistForProfile(localPlaylists, profile);
    const routingCounts = { proposed: 0, applied: 0, dismissed: 0 };
    if (this.db.hasTable("djbooth_playlist_routing")) {
      const counts = this.db.selectRawRows<{ status: RoutingStatus; c: number }>(
        "SELECT status, COUNT(*) AS c FROM djbooth_playlist_routing WHERE target_playlist_id = ? GROUP BY status",
        [profile.playlistId],
      );
      for (const row of counts) {
        routingCounts[row.status] = Number(row.c);
      }
    }
    return {
      ...profile,
      localPlaylistId: local?.id ?? null,
      localPlaylistExists: local !== null,
      localTrackCount: local?.trackCount ?? null,
      routingCounts,
    };
  }

  upsertProfiles(inputs: readonly PlaylistProfileInput[]): {
    upserted: number;
    playlistIds: string[];
  } {
    const now = new Date().toISOString();
    const localPlaylists = getLocalPlaylists(this.db);
    const localById = new Map(localPlaylists.map((p) => [p.id, p]));
    const playlistIds: string[] = [];

    for (const input of inputs) {
      const playlistId = input.playlistId.trim();
      const playlistName = input.playlistName.trim();
      const localMatch = localById.get(playlistId);
      const playlistPath = normalizePath(
        input.playlistPath?.trim() || localMatch?.path || playlistName,
      );
      const kind: ProfileKind = input.kind ?? "personal";
      const normalizedMotifs: SonicMotif[] = [];
      const seenMotifs = new Set<string>();
      for (const item of input.sonicMotifs ?? []) {
        const motif = normalizeMotif(item.motif);
        if (!motif || seenMotifs.has(motif)) continue;
        seenMotifs.add(motif);
        normalizedMotifs.push({ motif, weight: clamp(Number(item.weight), 0, 1) });
      }
      const anchorTracks: AnchorTrack[] = (input.anchorTracks ?? []).map((t) => ({
        artist: t.artist.trim(),
        title: t.title.trim(),
        ...(t.why?.trim() ? { why: t.why.trim() } : {}),
      }));

      this.db.executeSql(
        `INSERT INTO djbooth_playlist_profiles (
           playlist_id, playlist_name, playlist_path, kind, essence,
           bpm_min, bpm_max, bpm_sweet_min, bpm_sweet_max,
           preferred_tags_json, sonic_motifs_json, discogs_styles_json,
           bandcamp_tags_json, rym_descriptors_json, anchor_artists_json,
           anchor_tracks_json, boundary_notes, auto_route, min_confidence, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(playlist_id) DO UPDATE SET
           playlist_name = excluded.playlist_name,
           playlist_path = excluded.playlist_path,
           kind = excluded.kind,
           essence = excluded.essence,
           bpm_min = excluded.bpm_min,
           bpm_max = excluded.bpm_max,
           bpm_sweet_min = excluded.bpm_sweet_min,
           bpm_sweet_max = excluded.bpm_sweet_max,
           preferred_tags_json = excluded.preferred_tags_json,
           sonic_motifs_json = excluded.sonic_motifs_json,
           discogs_styles_json = excluded.discogs_styles_json,
           bandcamp_tags_json = excluded.bandcamp_tags_json,
           rym_descriptors_json = excluded.rym_descriptors_json,
           anchor_artists_json = excluded.anchor_artists_json,
           anchor_tracks_json = excluded.anchor_tracks_json,
           boundary_notes = excluded.boundary_notes,
           auto_route = excluded.auto_route,
           min_confidence = excluded.min_confidence,
           updated_at = excluded.updated_at`,
        [
          playlistId,
          playlistName,
          playlistPath,
          kind,
          input.essence.trim(),
          input.bpmMin ?? null,
          input.bpmMax ?? null,
          input.bpmSweetMin ?? null,
          input.bpmSweetMax ?? null,
          JSON.stringify(input.preferredTags ?? {}),
          JSON.stringify(normalizedMotifs),
          JSON.stringify(uniqueStrings(input.discogsStyles)),
          JSON.stringify(uniqueStrings(input.bandcampTags)),
          JSON.stringify(uniqueStrings(input.rymDescriptors)),
          JSON.stringify(uniqueStrings(input.anchorArtists)),
          JSON.stringify(anchorTracks),
          input.boundaryNotes?.trim() ?? "",
          input.autoRoute === false ? 0 : 1,
          clamp(input.minConfidence ?? 0.65, 0, 1),
          now,
        ],
      );
      playlistIds.push(playlistId);
    }

    return { upserted: playlistIds.length, playlistIds };
  }

  upsertResearch(inputs: readonly TrackResearchInput[]): {
    upserted: number;
    contentIds: string[];
  } {
    const now = new Date().toISOString();
    const contentIds: string[] = [];

    for (const input of inputs) {
      const contentId = input.contentId.trim();
      let artist = input.artist?.trim() ?? "";
      let title = input.title?.trim() ?? "";
      if (!artist || !title) {
        const contentRow = this.db.selectRawRows<{ title: string | null; artist: string | null }>(
          `SELECT c.Title AS title, a.Name AS artist
           FROM djmdContent c
           LEFT JOIN djmdArtist a ON a.ID = c.ArtistID
           WHERE c.ID = ?`,
          [contentId],
        )[0];
        if (!artist) artist = contentRow?.artist?.trim() ?? "";
        if (!title) title = contentRow?.title?.trim() ?? "";
      }

      this.db.executeSql(
        `INSERT INTO djbooth_track_research (
           content_id, artist, title, label, release_year,
           discogs_genres_json, discogs_styles_json, bandcamp_tags_json,
           rym_descriptors_json, sonic_traits_json, summary, sources_json, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(content_id) DO UPDATE SET
           artist = excluded.artist,
           title = excluded.title,
           label = excluded.label,
           release_year = excluded.release_year,
           discogs_genres_json = excluded.discogs_genres_json,
           discogs_styles_json = excluded.discogs_styles_json,
           bandcamp_tags_json = excluded.bandcamp_tags_json,
           rym_descriptors_json = excluded.rym_descriptors_json,
           sonic_traits_json = excluded.sonic_traits_json,
           summary = excluded.summary,
           sources_json = excluded.sources_json,
           updated_at = excluded.updated_at`,
        [
          contentId,
          artist,
          title,
          input.label?.trim() || null,
          input.releaseYear ?? null,
          JSON.stringify(uniqueStrings(input.discogsGenres)),
          JSON.stringify(uniqueStrings(input.discogsStyles)),
          JSON.stringify(uniqueStrings(input.bandcampTags)),
          JSON.stringify(uniqueStrings(input.rymDescriptors)),
          JSON.stringify(uniqueNormalizedMotifs(input.sonicTraits)),
          input.summary?.trim() ?? "",
          JSON.stringify(uniqueStrings(input.sources)),
          now,
        ],
      );
      contentIds.push(contentId);
    }

    return { upserted: contentIds.length, contentIds };
  }

  getResearchMap(): Map<string, TrackResearch> {
    if (!this.db.hasTable("djbooth_track_research")) return new Map();
    const rows = this.db.selectRawRows<RawResearchRow>("SELECT * FROM djbooth_track_research");
    return new Map(rows.map((row) => [row.content_id, deserializeResearch(row)]));
  }

  private getTrackTagsMap(): Map<string, TrackTagSignal[]> {
    const map = new Map<string, TrackTagSignal[]>();
    if (!this.db.hasTable("djbooth_track_tags") || !this.db.hasTable("djbooth_tag_terms")) {
      return map;
    }
    const rows = this.db.selectRawRows<{
      content_id: string;
      term_id: string;
      category: ProfileTagCategory;
      label: string;
      status: "accepted" | "suggested";
    }>(
      `SELECT a.content_id, t.id AS term_id, t.category, t.label, a.status
       FROM djbooth_track_tags a
       JOIN djbooth_tag_terms t ON t.id = a.term_id
       WHERE a.status IN ('accepted', 'suggested')`,
    );
    for (const row of rows) {
      const list = map.get(row.content_id) ?? [];
      list.push({
        category: row.category,
        label: row.label,
        id: row.term_id,
        status: row.status,
      });
      map.set(row.content_id, list);
    }
    return map;
  }

  showResearch(trackSelector: string): {
    contentId: string;
    artist: string;
    title: string;
    research: TrackResearch | null;
  } {
    const researchMap = this.getResearchMap();
    const directResearch = researchMap.get(trackSelector);
    if (directResearch) {
      return {
        contentId: directResearch.contentId,
        artist: directResearch.artist,
        title: directResearch.title,
        research: directResearch,
      };
    }

    const exactContent = this.db
      .query(DjmdContent)
      .where({ ID: trackSelector })
      .all()
      .filter((row) => Number(row.get("rb_local_deleted") ?? 0) === 0);
    const contentHits = exactContent.length
      ? exactContent
      : this.db
          .searchContent(trackSelector)
          .filter((row) => Number(row.get("rb_local_deleted") ?? 0) === 0);

    if (contentHits.length === 1) {
      const content = contentHits[0]!;
      const contentId = String(content.ID);
      const artistRow = this.db.selectRawRows<{ name: string | null }>(
        "SELECT Name AS name FROM djmdArtist WHERE ID = ?",
        [String(content.get("ArtistID") ?? "")],
      )[0];
      return {
        contentId,
        artist: artistRow?.name ?? "",
        title: String(content.get("Title") ?? ""),
        research: researchMap.get(contentId) ?? null,
      };
    }

    if (contentHits.length === 0) {
      const lower = trackSelector.toLowerCase();
      const researchHits = [...researchMap.values()].filter(
        (r) => r.artist.toLowerCase().includes(lower) || r.title.toLowerCase().includes(lower),
      );
      if (researchHits.length === 1) {
        const hit = researchHits[0]!;
        return {
          contentId: hit.contentId,
          artist: hit.artist,
          title: hit.title,
          research: hit,
        };
      }
    }

    throw new Error(
      contentHits.length > 1
        ? `Multiple tracks match '${trackSelector}'; pass a content ID`
        : `Track '${trackSelector}' was not found`,
    );
  }

  private loadPlaylistMemberIndex(localPlaylistId: string): {
    contentIds: Set<string>;
    artistTitleKeys: Set<string>;
    maxTrackNo: number;
    songCount: number;
  } {
    const rows = this.db.selectRawRows<{
      contentId: string;
      artist: string;
      title: string;
      trackNo: number | null;
    }>(
      `SELECT c.ID AS contentId,
              COALESCE(a.Name, '') AS artist,
              COALESCE(c.Title, '') AS title,
              sp.TrackNo AS trackNo
       FROM djmdSongPlaylist sp
       JOIN djmdContent c ON c.ID = sp.ContentID
       LEFT JOIN djmdArtist a ON a.ID = c.ArtistID
       WHERE sp.PlaylistID = ?
         AND COALESCE(sp.rb_local_deleted, 0) = 0
         AND COALESCE(c.rb_local_deleted, 0) = 0`,
      [localPlaylistId],
    );
    const contentIds = new Set<string>();
    const artistTitleKeys = new Set<string>();
    let maxTrackNo = 0;
    for (const row of rows) {
      contentIds.add(String(row.contentId));
      const key = normalizeArtistTitleKey(row.artist, row.title);
      if (key !== "::") artistTitleKeys.add(key);
      if (row.trackNo !== null && Number(row.trackNo) > maxTrackNo) {
        maxTrackNo = Number(row.trackNo);
      }
    }
    return { contentIds, artistTitleKeys, maxTrackNo, songCount: rows.length };
  }

  private loadDismissedRoutings(): Set<string> {
    const dismissed = new Set<string>();
    if (!this.db.hasTable("djbooth_playlist_routing")) return dismissed;
    const rows = this.db.selectRawRows<{ target_playlist_id: string; content_id: string }>(
      "SELECT target_playlist_id, content_id FROM djbooth_playlist_routing WHERE status = 'dismissed'",
    );
    for (const row of rows) {
      dismissed.add(`${row.target_playlist_id}::${row.content_id}`);
    }
    return dismissed;
  }

  matchPlaylist(options: MatchOptions): MatchResult {
    const minScore = options.minScore ?? 55;
    const maxPerTrack = options.maxPerTrack ?? 2;
    const apply = options.apply ?? false;
    const createMissing = options.createMissing ?? false;
    const includeIds = options.includeIds ?? false;

    const source = resolveLocalPlaylist(this.db, options.playlist);
    const localPlaylists = getLocalPlaylists(this.db);

    const personalProfiles = this.listProfiles("personal").filter((p) => p.autoRoute);
    const researchMap = this.getResearchMap();
    const tagsMap = this.getTrackTagsMap();
    const dismissedSet = this.loadDismissedRoutings();

    // Load tracks in source playlist with BPM (stored in hundredths) and Label
    const sourceTracks = this.db.selectRawRows<{
      contentId: string;
      artist: string;
      title: string;
      bpmHundredths: number | null;
      label: string | null;
    }>(
      `SELECT c.ID AS contentId,
              COALESCE(a.Name, '') AS artist,
              COALESCE(c.Title, '') AS title,
              c.BPM AS bpmHundredths,
              l.Name AS label
       FROM djmdSongPlaylist sp
       JOIN djmdContent c ON c.ID = sp.ContentID
       LEFT JOIN djmdArtist a ON a.ID = c.ArtistID
       LEFT JOIN djmdLabel l ON l.ID = c.LabelID
       WHERE sp.PlaylistID = ?
         AND COALESCE(sp.rb_local_deleted, 0) = 0
         AND COALESCE(c.rb_local_deleted, 0) = 0
       ORDER BY sp.TrackNo, CAST(sp.ID AS INTEGER), sp.ID`,
      [source.id],
    );

    // Map each target profile to its local playlist (if present) and existing member index
    const targetLocalMap = new Map<string, LocalPlaylistInfo | null>();
    const targetMemberIndex = new Map<
      string,
      {
        contentIds: Set<string>;
        artistTitleKeys: Set<string>;
        maxTrackNo: number;
        songCount: number;
      }
    >();
    for (const profile of personalProfiles) {
      const local = findLocalPlaylistForProfile(localPlaylists, profile);
      targetLocalMap.set(profile.playlistId, local);
      if (local) {
        targetMemberIndex.set(profile.playlistId, this.loadPlaylistMemberIndex(local.id));
      } else {
        targetMemberIndex.set(profile.playlistId, {
          contentIds: new Set(),
          artistTitleKeys: new Set(),
          maxTrackNo: 0,
          songCount: 0,
        });
      }
    }

    const createdPlaylists: MatchResult["createdPlaylists"] = [];
    const createdLocalRows = new Map<string, DjmdPlaylist>();
    const matches: MatchEntry[] = [];
    const routingUpserts: Array<{
      sourcePlaylistId: string;
      targetPlaylistId: string;
      targetPlaylistName: string;
      contentId: string;
      score: number;
      confidence: number;
      reasons: string[];
      status: "proposed" | "applied";
      appliedAt: string | null;
    }> = [];

    let evaluatedTracks = 0;
    let skippedUnresolved = 0;
    let skippedAlreadyInTarget = 0;
    let skippedDismissed = 0;
    let appliedCount = 0;
    let proposedCount = 0;

    const now = new Date().toISOString();

    for (const rawTrack of sourceTracks) {
      const contentId = String(rawTrack.contentId);
      const artist = rawTrack.artist;
      const title = rawTrack.title;
      const bpm =
        rawTrack.bpmHundredths !== null && Number(rawTrack.bpmHundredths) > 0
          ? Number(rawTrack.bpmHundredths) / 100
          : null;

      if (!includeIds && isUnresolvedTrack(artist, title)) {
        skippedUnresolved++;
        continue;
      }

      evaluatedTracks++;
      const scoringInput: TrackScoringInput = {
        contentId,
        artist,
        title,
        bpm,
        label: rawTrack.label,
        tags: tagsMap.get(contentId) ?? [],
        research: researchMap.get(contentId) ?? null,
      };

      const candidateScores: Array<{
        profile: PlaylistProfile;
        result: TrackProfileScore;
      }> = [];

      for (const profile of personalProfiles) {
        const localTarget = targetLocalMap.get(profile.playlistId) ?? null;
        if (profile.playlistId === source.id || localTarget?.id === source.id) continue;

        const result = scoreTrackForProfile(scoringInput, profile);
        if (result.score >= minScore && result.confidence >= profile.minConfidence) {
          candidateScores.push({ profile, result });
        }
      }

      candidateScores.sort(
        (a, b) =>
          b.result.score - a.result.score ||
          a.profile.playlistName.localeCompare(b.profile.playlistName),
      );

      const artistTitleKey = normalizeArtistTitleKey(artist, title);
      let assignedForTrack = 0;

      for (const { profile, result } of candidateScores) {
        if (assignedForTrack >= maxPerTrack) break;

        if (dismissedSet.has(`${profile.playlistId}::${contentId}`)) {
          skippedDismissed++;
          continue;
        }

        const memberIndex = targetMemberIndex.get(profile.playlistId)!;
        if (
          memberIndex.contentIds.has(contentId) ||
          (artistTitleKey !== "::" && memberIndex.artistTitleKeys.has(artistTitleKey))
        ) {
          skippedAlreadyInTarget++;
          continue;
        }

        assignedForTrack++;
        let localTarget = targetLocalMap.get(profile.playlistId) ?? null;

        if (!apply) {
          proposedCount++;
          matches.push({
            contentId,
            artist,
            title,
            bpm,
            targetPlaylistId: profile.playlistId,
            targetPlaylistName: profile.playlistName,
            targetPlaylistPath: profile.playlistPath,
            localTargetPlaylistId: localTarget?.id ?? null,
            targetMissingLocally: localTarget === null,
            score: result.score,
            confidence: result.confidence,
            breakdown: result.breakdown,
            reasons: result.reasons,
            status: "proposed",
          });
          // Track within-batch deduplication even in dry-run if source has duplicate rows
          memberIndex.contentIds.add(contentId);
          if (artistTitleKey !== "::") memberIndex.artistTitleKeys.add(artistTitleKey);
          continue;
        }

        // Apply mode: create missing playlist if requested
        let targetRow: DjmdPlaylist | null = createdLocalRows.get(profile.playlistId) ?? null;
        if (!targetRow && localTarget) {
          targetRow = this.db.query(DjmdPlaylist).where({ ID: localTarget.id }).oneOrNone() ?? null;
        }
        if (!targetRow && createMissing) {
          targetRow = this.db.createPlaylist(profile.playlistName);
          createdLocalRows.set(profile.playlistId, targetRow);
          localTarget = {
            id: targetRow.ID,
            name: profile.playlistName,
            path: profile.playlistName,
            trackCount: 0,
          };
          targetLocalMap.set(profile.playlistId, localTarget);
          createdPlaylists.push({
            profilePlaylistId: profile.playlistId,
            localPlaylistId: targetRow.ID,
            name: profile.playlistName,
          });
        }

        if (targetRow) {
          // Append strictly to bottom: highest TrackNo + 1 without shifting existing rows
          const nextTrackNo = memberIndex.maxTrackNo + 1;
          if (memberIndex.maxTrackNo === memberIndex.songCount) {
            this.db.addToPlaylist(targetRow, contentId);
          } else {
            this.db.create(DjmdSongPlaylist, {
              ContentID: contentId,
              ID: randomUUID(),
              PlaylistID: targetRow.ID,
              TrackNo: nextTrackNo,
              UUID: randomUUID(),
            });
          }
          memberIndex.maxTrackNo = nextTrackNo;
          memberIndex.songCount += 1;
          memberIndex.contentIds.add(contentId);
          if (artistTitleKey !== "::") memberIndex.artistTitleKeys.add(artistTitleKey);

          appliedCount++;
          routingUpserts.push({
            sourcePlaylistId: source.id,
            targetPlaylistId: profile.playlistId,
            targetPlaylistName: profile.playlistName,
            contentId,
            score: result.score,
            confidence: result.confidence,
            reasons: result.reasons,
            status: "applied",
            appliedAt: now,
          });
          matches.push({
            contentId,
            artist,
            title,
            bpm,
            targetPlaylistId: profile.playlistId,
            targetPlaylistName: profile.playlistName,
            targetPlaylistPath: profile.playlistPath,
            localTargetPlaylistId: targetRow.ID,
            targetMissingLocally: false,
            score: result.score,
            confidence: result.confidence,
            breakdown: result.breakdown,
            reasons: result.reasons,
            status: "applied",
            trackNo: nextTrackNo,
          });
        } else {
          // Target does not exist locally and --create-missing is false: record as proposed
          memberIndex.contentIds.add(contentId);
          if (artistTitleKey !== "::") memberIndex.artistTitleKeys.add(artistTitleKey);
          proposedCount++;
          routingUpserts.push({
            sourcePlaylistId: source.id,
            targetPlaylistId: profile.playlistId,
            targetPlaylistName: profile.playlistName,
            contentId,
            score: result.score,
            confidence: result.confidence,
            reasons: result.reasons,
            status: "proposed",
            appliedAt: null,
          });
          matches.push({
            contentId,
            artist,
            title,
            bpm,
            targetPlaylistId: profile.playlistId,
            targetPlaylistName: profile.playlistName,
            targetPlaylistPath: profile.playlistPath,
            localTargetPlaylistId: null,
            targetMissingLocally: true,
            score: result.score,
            confidence: result.confidence,
            breakdown: result.breakdown,
            reasons: result.reasons,
            status: "proposed",
          });
        }
      }
    }

    if (apply && (routingUpserts.length > 0 || createdPlaylists.length > 0)) {
      this.db.flush();
      const startedManualTx = !this.db.connection?.inTransaction;
      if (startedManualTx) this.db.executeSql("BEGIN IMMEDIATE");
      try {
        for (const row of routingUpserts) {
          this.db.executeSql(
            `INSERT INTO djbooth_playlist_routing (
               id, source_playlist_id, target_playlist_id, target_playlist_name,
               content_id, score, confidence, reasons_json, status, created_at, applied_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(target_playlist_id, content_id) DO UPDATE SET
               source_playlist_id = excluded.source_playlist_id,
               target_playlist_name = excluded.target_playlist_name,
               score = excluded.score,
               confidence = excluded.confidence,
               reasons_json = excluded.reasons_json,
               status = excluded.status,
               applied_at = COALESCE(excluded.applied_at, djbooth_playlist_routing.applied_at)`,
            [
              randomUUID(),
              row.sourcePlaylistId,
              row.targetPlaylistId,
              row.targetPlaylistName,
              row.contentId,
              row.score,
              row.confidence,
              JSON.stringify(row.reasons),
              row.status,
              now,
              row.appliedAt,
            ],
          );
        }
        if (startedManualTx) {
          this.db.executeSql("COMMIT");
        } else {
          this.db.commit();
        }
      } catch (error) {
        if (startedManualTx && this.db.connection?.inTransaction) {
          this.db.executeSql("ROLLBACK");
        }
        throw error;
      }
    }

    return {
      sourcePlaylist: {
        id: source.id,
        name: source.name,
        path: source.path,
      },
      dryRun: !apply,
      evaluatedTracks,
      skippedUnresolved,
      skippedAlreadyInTarget,
      skippedDismissed,
      applied: appliedCount,
      proposed: proposedCount,
      createdPlaylists,
      matches,
    };
  }

  connections(options: ConnectionsOptions = {}): ConnectionsResult {
    const limit = options.limit ?? 20;
    const localPlaylists = getLocalPlaylists(this.db);
    const localById = new Map(localPlaylists.map((p) => [p.id, p]));
    const profiles = this.listProfiles("all");
    const researchMap = this.getResearchMap();

    // Load all active tracks + labels
    const contentRows = this.db.selectRawRows<{
      contentId: string;
      artist: string;
      title: string;
      label: string | null;
    }>(
      `SELECT c.ID AS contentId,
              COALESCE(a.Name, '') AS artist,
              COALESCE(c.Title, '') AS title,
              l.Name AS label
       FROM djmdContent c
       LEFT JOIN djmdArtist a ON a.ID = c.ArtistID
       LEFT JOIN djmdLabel l ON l.ID = c.LabelID
       WHERE COALESCE(c.rb_local_deleted, 0) = 0`,
    );

    // Load all active playlist memberships
    const membershipRows = this.db.selectRawRows<{
      playlistId: string;
      contentId: string;
    }>(
      `SELECT sp.PlaylistID AS playlistId, sp.ContentID AS contentId
       FROM djmdSongPlaylist sp
       JOIN djmdPlaylist p ON p.ID = sp.PlaylistID
       JOIN djmdContent c ON c.ID = sp.ContentID
       WHERE COALESCE(sp.rb_local_deleted, 0) = 0
         AND COALESCE(p.rb_local_deleted, 0) = 0
         AND COALESCE(c.rb_local_deleted, 0) = 0
         AND p.Attribute = 0`,
    );

    const trackPlaylists = new Map<string, LocalPlaylistInfo[]>();
    for (const row of membershipRows) {
      const playlist = localById.get(String(row.playlistId));
      if (!playlist) continue;
      const cid = String(row.contentId);
      const list = trackPlaylists.get(cid) ?? [];
      if (!list.some((p) => p.id === playlist.id)) list.push(playlist);
      trackPlaylists.set(cid, list);
    }

    type TrackNode = {
      contentId: string;
      artist: string;
      title: string;
      label: string | null;
      playlists: LocalPlaylistInfo[];
      research: TrackResearch | null;
      sonicTraits: string[];
      stylesAndTags: Array<{
        term: string;
        normalized: string;
        kind: "discogs_style" | "bandcamp_tag" | "rym_descriptor";
      }>;
    };

    const trackNodesMap = new Map<string, TrackNode>();
    for (const row of contentRows) {
      const cid = String(row.contentId);
      const research = researchMap.get(cid) ?? null;
      const stylesAndTags: TrackNode["stylesAndTags"] = [];
      if (research) {
        for (const s of research.discogsStyles) {
          const norm = normalizeMotif(s);
          if (norm) stylesAndTags.push({ term: s, normalized: norm, kind: "discogs_style" });
        }
        for (const t of research.bandcampTags) {
          const norm = normalizeMotif(t);
          if (norm) stylesAndTags.push({ term: t, normalized: norm, kind: "bandcamp_tag" });
        }
        for (const d of research.rymDescriptors) {
          const norm = normalizeMotif(d);
          if (norm) stylesAndTags.push({ term: d, normalized: norm, kind: "rym_descriptor" });
        }
      }
      trackNodesMap.set(cid, {
        contentId: cid,
        artist: row.artist || research?.artist || "",
        title: row.title || research?.title || "",
        label: row.label || research?.label || null,
        playlists: trackPlaylists.get(cid) ?? [],
        research,
        sonicTraits: research ? uniqueNormalizedMotifs(research.sonicTraits) : [],
        stylesAndTags,
      });
    }
    // Include research rows whose contentId is not in local djmdContent (synced metadata)
    for (const research of researchMap.values()) {
      if (trackNodesMap.has(research.contentId)) continue;
      const stylesAndTags: TrackNode["stylesAndTags"] = [
        ...research.discogsStyles.map((s) => ({
          term: s,
          normalized: normalizeMotif(s),
          kind: "discogs_style" as const,
        })),
        ...research.bandcampTags.map((t) => ({
          term: t,
          normalized: normalizeMotif(t),
          kind: "bandcamp_tag" as const,
        })),
        ...research.rymDescriptors.map((d) => ({
          term: d,
          normalized: normalizeMotif(d),
          kind: "rym_descriptor" as const,
        })),
      ].filter((x) => x.normalized.length > 0);
      trackNodesMap.set(research.contentId, {
        contentId: research.contentId,
        artist: research.artist,
        title: research.title,
        label: research.label,
        playlists: [],
        research,
        sonicTraits: uniqueNormalizedMotifs(research.sonicTraits),
        stylesAndTags,
      });
    }

    const allTracks = [...trackNodesMap.values()];
    const scope: ConnectionsResult["scope"] = {};
    let focusTracks = allTracks;
    let focusTrack: TrackNode | null = null;
    let focusPlaylistId: string | null = null;
    const motifFilter = options.motif ? normalizeMotif(options.motif) : null;

    if (options.playlist) {
      let local: LocalPlaylistInfo | null = null;
      try {
        local = resolveLocalPlaylist(this.db, options.playlist);
      } catch {
        // Fallback to profile selector if playlist isn't in local djmdPlaylist
        const shown = this.showProfile(options.playlist);
        scope.playlist = {
          id: shown.playlistId,
          name: shown.playlistName,
          path: shown.playlistPath,
        };
        focusPlaylistId = shown.playlistId;
      }
      if (local) {
        scope.playlist = { id: local.id, name: local.name, path: local.path };
        focusPlaylistId = local.id;
        focusTracks = focusTracks.filter((t) => t.playlists.some((p) => p.id === local!.id));
      } else {
        focusTracks = [];
      }
    }

    if (options.track) {
      const resolved = this.showResearch(options.track);
      const node = trackNodesMap.get(resolved.contentId);
      if (!node) throw new Error(`Track '${options.track}' was not found`);
      focusTrack = node;
      scope.track = { contentId: node.contentId, artist: node.artist, title: node.title };
    }

    if (motifFilter) {
      scope.motif = motifFilter;
      focusTracks = focusTracks.filter(
        (t) =>
          t.sonicTraits.includes(motifFilter) ||
          t.stylesAndTags.some((st) => st.normalized === motifFilter),
      );
    }

    // Build shared motifs index
    const motifBuckets = new Map<
      string,
      {
        tracks: Map<string, { contentId: string; artist: string; title: string }>;
        playlists: Set<string>;
      }
    >();
    const ensureMotif = (motif: string) => {
      let bucket = motifBuckets.get(motif);
      if (!bucket) {
        bucket = { tracks: new Map(), playlists: new Set() };
        motifBuckets.set(motif, bucket);
      }
      return bucket;
    };

    const tracksForAggregation = focusTrack ? allTracks : focusTracks;
    const focusTrackTraitSet = focusTrack ? new Set(focusTrack.sonicTraits) : null;

    for (const track of tracksForAggregation) {
      for (const motif of track.sonicTraits) {
        if (focusTrackTraitSet && !focusTrackTraitSet.has(motif)) continue;
        if (motifFilter && motif !== motifFilter) continue;
        const bucket = ensureMotif(motif);
        bucket.tracks.set(track.contentId, {
          contentId: track.contentId,
          artist: track.artist,
          title: track.title,
        });
        for (const p of track.playlists) bucket.playlists.add(p.name);
      }
    }
    for (const profile of profiles) {
      for (const item of profile.sonicMotifs) {
        const motif = normalizeMotif(item.motif);
        if (!motif) continue;
        if (focusTrackTraitSet && !focusTrackTraitSet.has(motif)) continue;
        if (motifFilter && motif !== motifFilter) continue;
        if (focusPlaylistId && !motifBuckets.has(motif)) {
          const localForProfile = findLocalPlaylistForProfile(localPlaylists, profile);
          if (profile.playlistId !== focusPlaylistId && localForProfile?.id !== focusPlaylistId) {
            continue;
          }
        }
        ensureMotif(motif).playlists.add(profile.playlistName);
      }
    }

    const sharedMotifs = [...motifBuckets.entries()]
      .filter(([, b]) =>
        motifFilter || focusTrack
          ? b.tracks.size >= 1 || b.playlists.size >= 1
          : b.tracks.size >= 2 || b.playlists.size >= 2,
      )
      .map(([motif, b]) => ({
        motif,
        trackCount: b.tracks.size,
        playlistCount: b.playlists.size,
        playlists: [...b.playlists].sort(),
        tracks: [...b.tracks.values()].slice(0, 10),
      }))
      .sort(
        (a, b) =>
          b.playlistCount - a.playlistCount ||
          b.trackCount - a.trackCount ||
          a.motif.localeCompare(b.motif),
      )
      .slice(0, limit);

    // Build shared Discogs styles / Bandcamp tags / RYM descriptors index
    const styleBuckets = new Map<
      string,
      {
        term: string;
        kinds: Set<"discogs_style" | "bandcamp_tag" | "rym_descriptor">;
        tracks: Map<string, { contentId: string; artist: string; title: string }>;
        playlists: Set<string>;
      }
    >();
    const ensureStyle = (
      norm: string,
      term: string,
      kind: "discogs_style" | "bandcamp_tag" | "rym_descriptor",
    ) => {
      let bucket = styleBuckets.get(norm);
      if (!bucket) {
        bucket = { term, kinds: new Set(), tracks: new Map(), playlists: new Set() };
        styleBuckets.set(norm, bucket);
      }
      bucket.kinds.add(kind);
      return bucket;
    };

    const focusTrackStyleSet = focusTrack
      ? new Set(focusTrack.stylesAndTags.map((s) => s.normalized))
      : null;

    for (const track of tracksForAggregation) {
      for (const st of track.stylesAndTags) {
        if (focusTrackStyleSet && !focusTrackStyleSet.has(st.normalized)) continue;
        const bucket = ensureStyle(st.normalized, st.term, st.kind);
        bucket.tracks.set(track.contentId, {
          contentId: track.contentId,
          artist: track.artist,
          title: track.title,
        });
        for (const p of track.playlists) bucket.playlists.add(p.name);
      }
    }
    for (const profile of profiles) {
      const addProfileTerms = (
        terms: readonly string[],
        kind: "discogs_style" | "bandcamp_tag" | "rym_descriptor",
      ) => {
        for (const term of terms) {
          const norm = normalizeMotif(term);
          if (!norm) continue;
          if (focusTrackStyleSet && !focusTrackStyleSet.has(norm)) continue;
          if (motifFilter && !styleBuckets.has(norm) && norm !== motifFilter) continue;
          if (focusPlaylistId && !styleBuckets.has(norm)) {
            const localForProfile = findLocalPlaylistForProfile(localPlaylists, profile);
            if (profile.playlistId !== focusPlaylistId && localForProfile?.id !== focusPlaylistId) {
              continue;
            }
          }
          ensureStyle(norm, term, kind).playlists.add(profile.playlistName);
        }
      };
      addProfileTerms(profile.discogsStyles, "discogs_style");
      addProfileTerms(profile.bandcampTags, "bandcamp_tag");
      addProfileTerms(profile.rymDescriptors, "rym_descriptor");
    }

    const sharedStylesAndTags = [...styleBuckets.entries()]
      .filter(([, b]) =>
        motifFilter || focusTrack
          ? b.tracks.size >= 1 || b.playlists.size >= 1
          : b.tracks.size >= 2 || b.playlists.size >= 2,
      )
      .map(([normalized, b]) => ({
        term: b.term,
        normalized,
        kinds: [...b.kinds].sort(),
        trackCount: b.tracks.size,
        playlistCount: b.playlists.size,
        playlists: [...b.playlists].sort(),
        tracks: [...b.tracks.values()].slice(0, 10),
      }))
      .sort(
        (a, b) =>
          b.playlistCount - a.playlistCount ||
          b.trackCount - a.trackCount ||
          a.term.localeCompare(b.term),
      )
      .slice(0, limit);

    // Build shared artists and labels
    const artistBuckets = new Map<
      string,
      {
        display: string;
        tracks: Map<string, { contentId: string; artist: string; title: string }>;
        playlists: Set<string>;
      }
    >();
    const labelBuckets = new Map<
      string,
      {
        display: string;
        tracks: Map<string, { contentId: string; artist: string; title: string }>;
        playlists: Set<string>;
      }
    >();

    const focusArtistTokens = focusTrack ? new Set(splitArtistNames(focusTrack.artist)) : null;
    const focusLabelToken = focusTrack?.label ? normalizeNameToken(focusTrack.label) : null;

    for (const track of tracksForAggregation) {
      if (track.artist && !isUnresolvedTrack(track.artist, track.title)) {
        const artistKey = normalizeNameToken(track.artist);
        if (artistKey) {
          const matchesFocus =
            !focusArtistTokens ||
            splitArtistNames(track.artist).some((tok) => focusArtistTokens.has(tok));
          if (matchesFocus) {
            let bucket = artistBuckets.get(artistKey);
            if (!bucket) {
              bucket = { display: track.artist, tracks: new Map(), playlists: new Set() };
              artistBuckets.set(artistKey, bucket);
            }
            bucket.tracks.set(track.contentId, {
              contentId: track.contentId,
              artist: track.artist,
              title: track.title,
            });
            for (const p of track.playlists) bucket.playlists.add(p.name);
          }
        }
      }
      if (track.label) {
        const labelKey = normalizeNameToken(track.label);
        if (labelKey && (!focusLabelToken || labelKey === focusLabelToken)) {
          let bucket = labelBuckets.get(labelKey);
          if (!bucket) {
            bucket = { display: track.label, tracks: new Map(), playlists: new Set() };
            labelBuckets.set(labelKey, bucket);
          }
          bucket.tracks.set(track.contentId, {
            contentId: track.contentId,
            artist: track.artist,
            title: track.title,
          });
          for (const p of track.playlists) bucket.playlists.add(p.name);
        }
      }
    }

    const artists = [...artistBuckets.values()]
      .filter((b) =>
        focusTrack ? b.tracks.size >= 1 : b.tracks.size >= 2 || b.playlists.size >= 2,
      )
      .map((b) => ({
        artist: b.display,
        trackCount: b.tracks.size,
        playlistCount: b.playlists.size,
        playlists: [...b.playlists].sort(),
        tracks: [...b.tracks.values()].slice(0, 10),
      }))
      .sort(
        (a, b) =>
          b.playlistCount - a.playlistCount ||
          b.trackCount - a.trackCount ||
          a.artist.localeCompare(b.artist),
      )
      .slice(0, limit);

    const labels = [...labelBuckets.values()]
      .filter((b) =>
        focusTrack ? b.tracks.size >= 1 : b.tracks.size >= 2 || b.playlists.size >= 2,
      )
      .map((b) => ({
        label: b.display,
        trackCount: b.tracks.size,
        playlistCount: b.playlists.size,
        playlists: [...b.playlists].sort(),
        tracks: [...b.tracks.values()].slice(0, 10),
      }))
      .sort(
        (a, b) =>
          b.playlistCount - a.playlistCount ||
          b.trackCount - a.trackCount ||
          a.label.localeCompare(b.label),
      )
      .slice(0, limit);

    // Playlist bridges: tracks belonging to >= 2 playlists
    const bridgePool = focusTrack ? [focusTrack] : focusTracks;
    const playlistBridges = bridgePool
      .filter((t) => t.playlists.length >= 2)
      .map((t) => ({
        contentId: t.contentId,
        artist: t.artist,
        title: t.title,
        playlistCount: t.playlists.length,
        playlists: t.playlists.map((p) => ({ id: p.id, name: p.name, path: p.path })),
        sonicTraits: t.sonicTraits,
      }))
      .sort(
        (a, b) =>
          b.playlistCount - a.playlistCount ||
          `${a.artist} ${a.title}`.localeCompare(`${b.artist} ${b.title}`),
      )
      .slice(0, limit);

    // Profile-to-profile throughline connections
    const profileConnections: ConnectionsResult["profileConnections"] = [];
    for (let i = 0; i < profiles.length; i++) {
      for (let j = i + 1; j < profiles.length; j++) {
        const a = profiles[i]!;
        const b = profiles[j]!;
        if (focusPlaylistId) {
          const aLocal = findLocalPlaylistForProfile(localPlaylists, a);
          const bLocal = findLocalPlaylistForProfile(localPlaylists, b);
          const involvesFocus =
            a.playlistId === focusPlaylistId ||
            b.playlistId === focusPlaylistId ||
            aLocal?.id === focusPlaylistId ||
            bLocal?.id === focusPlaylistId;
          if (!involvesFocus) continue;
        }
        const aMotifs = new Set(a.sonicMotifs.map((m) => normalizeMotif(m.motif)).filter(Boolean));
        const bMotifs = new Set(b.sonicMotifs.map((m) => normalizeMotif(m.motif)).filter(Boolean));
        const commonMotifs = [...aMotifs].filter((m) => bMotifs.has(m)).sort();
        if (motifFilter && !commonMotifs.includes(motifFilter)) continue;

        const aStyles = new Map<string, string>();
        for (const s of [...a.discogsStyles, ...a.bandcampTags, ...a.rymDescriptors]) {
          const norm = normalizeMotif(s);
          if (norm && !aStyles.has(norm)) aStyles.set(norm, s);
        }
        const commonStyles: string[] = [];
        for (const s of [...b.discogsStyles, ...b.bandcampTags, ...b.rymDescriptors]) {
          const norm = normalizeMotif(s);
          if (norm && aStyles.has(norm) && !commonStyles.includes(aStyles.get(norm)!)) {
            commonStyles.push(aStyles.get(norm)!);
          }
        }

        const aAnchors = new Map<string, string>();
        for (const name of [...a.anchorArtists, ...a.anchorTracks.map((t) => t.artist)]) {
          const tok = normalizeNameToken(name);
          if (tok && !aAnchors.has(tok)) aAnchors.set(tok, name);
        }
        const commonAnchors: string[] = [];
        for (const name of [...b.anchorArtists, ...b.anchorTracks.map((t) => t.artist)]) {
          const tok = normalizeNameToken(name);
          if (tok && aAnchors.has(tok) && !commonAnchors.includes(aAnchors.get(tok)!)) {
            commonAnchors.push(aAnchors.get(tok)!);
          }
        }

        const strength =
          commonMotifs.length * 3 + commonStyles.length * 2 + commonAnchors.length * 4;
        if (strength > 0) {
          profileConnections.push({
            fromPlaylistId: a.playlistId,
            fromPlaylistName: a.playlistName,
            toPlaylistId: b.playlistId,
            toPlaylistName: b.playlistName,
            sharedMotifs: commonMotifs,
            sharedStylesAndTags: commonStyles.sort(),
            sharedAnchors: commonAnchors.sort(),
            strength,
          });
        }
      }
    }
    profileConnections.sort((a, b) => b.strength - a.strength);

    // Related tracks when focused on a single --track
    let relatedTracks: ConnectionsResult["relatedTracks"];
    if (focusTrack) {
      const fTraits = new Set(focusTrack.sonicTraits);
      const fStyles = new Set(focusTrack.stylesAndTags.map((s) => s.normalized));
      const fArtists = new Set(splitArtistNames(focusTrack.artist));
      const fLabel = focusTrack.label ? normalizeNameToken(focusTrack.label) : "";
      const fPlaylists = new Set(focusTrack.playlists.map((p) => p.id));

      relatedTracks = allTracks
        .filter((other) => other.contentId !== focusTrack!.contentId)
        .map((other) => {
          const sharedM = other.sonicTraits.filter((m) => fTraits.has(m));
          const sharedS = uniqueStrings(
            other.stylesAndTags.filter((s) => fStyles.has(s.normalized)).map((s) => s.term),
          );
          const sameArtist =
            fArtists.size > 0 && splitArtistNames(other.artist).some((tok) => fArtists.has(tok));
          const sameLabel = Boolean(
            fLabel && other.label && normalizeNameToken(other.label) === fLabel,
          );
          const sharedPl = other.playlists.filter((p) => fPlaylists.has(p.id)).map((p) => p.name);
          const connectionScore =
            sharedM.length * 3 +
            sharedS.length * 2 +
            (sameArtist ? 5 : 0) +
            (sameLabel ? 3 : 0) +
            sharedPl.length * 2;
          return {
            contentId: other.contentId,
            artist: other.artist,
            title: other.title,
            sharedMotifs: sharedM,
            sharedStylesAndTags: sharedS,
            sameArtist,
            sameLabel,
            sharedPlaylists: sharedPl,
            connectionScore,
          };
        })
        .filter((item) => item.connectionScore > 0)
        .sort(
          (a, b) =>
            b.connectionScore - a.connectionScore ||
            `${a.artist} ${a.title}`.localeCompare(`${b.artist} ${b.title}`),
        )
        .slice(0, limit);
    }

    return {
      scope,
      sharedMotifs,
      sharedStylesAndTags,
      sharedArtistsAndLabels: { artists, labels },
      playlistBridges,
      profileConnections: profileConnections.slice(0, limit),
      ...(relatedTracks ? { relatedTracks } : {}),
    };
  }
}

async function resolveMasterDbPath(path: string | undefined): Promise<string> {
  if (!path) {
    const discovery = new MasterDatabase();
    path = discovery.path;
    discovery.close();
  }
  return realpath(path);
}

async function withProfileRead<T>(
  path: string | undefined,
  task: (profiles: LibraryProfiles) => T,
): Promise<T> {
  const canonical = await resolveMasterDbPath(path);
  const db = new MasterDatabase({ path: canonical, readonly: true });
  try {
    return task(new LibraryProfiles(db));
  } finally {
    db.close();
  }
}

async function withProfileWrite<T>(
  path: string | undefined,
  task: (profiles: LibraryProfiles, db: MasterDatabase) => T,
  options: { manageTransaction?: boolean } = {},
): Promise<T> {
  const canonical = await resolveMasterDbPath(path);
  const lock = await acquireCueWriteLock(canonical);
  const manageTransaction = options.manageTransaction ?? true;
  try {
    const db = new MasterDatabase({ path: canonical, readonly: false });
    try {
      const profiles = new LibraryProfiles(db);
      if (manageTransaction) {
        db.executeSql("BEGIN IMMEDIATE");
        profiles.initialize();
        const result = task(profiles, db);
        db.executeSql("COMMIT");
        return result;
      } else {
        profiles.initialize();
        return task(profiles, db);
      }
    } catch (error) {
      db.rollback();
      if (db.connection?.inTransaction) db.executeSql("ROLLBACK");
      throw error;
    } finally {
      db.close();
    }
  } finally {
    await lock.release();
  }
}

export async function initProfiles(path?: string) {
  return withProfileWrite(path, (profiles) => ({
    initialized: true,
    tables: ["djbooth_playlist_profiles", "djbooth_track_research", "djbooth_playlist_routing"],
    ...profiles.counts(),
  }));
}

export async function listPlaylistProfiles(
  options: { path?: string; kind?: ProfileKind | "all" } = {},
): Promise<PlaylistProfile[]> {
  return withProfileRead(options.path, (profiles) => profiles.listProfiles(options.kind ?? "all"));
}

export async function showPlaylistProfile(selector: string, options: { path?: string } = {}) {
  return withProfileRead(options.path, (profiles) => profiles.showProfile(selector));
}

export async function batchUpsertProfiles(
  entries: readonly PlaylistProfileInput[],
  options: { path?: string } = {},
) {
  return withProfileWrite(options.path, (profiles) => profiles.upsertProfiles(entries));
}

export async function batchUpsertResearch(
  entries: readonly TrackResearchInput[],
  options: { path?: string } = {},
) {
  return withProfileWrite(options.path, (profiles) => profiles.upsertResearch(entries));
}

export async function showTrackResearch(track: string, options: { path?: string } = {}) {
  return withProfileRead(options.path, (profiles) => profiles.showResearch(track));
}

export async function matchPlaylistToProfiles(
  options: MatchOptions & { path?: string },
): Promise<MatchResult> {
  if (!options.apply) {
    return withProfileRead(options.path, (profiles) => profiles.matchPlaylist(options));
  }
  return withProfileWrite(options.path, (profiles) => profiles.matchPlaylist(options), {
    manageTransaction: false,
  });
}

export async function findLibraryConnections(
  options: ConnectionsOptions & { path?: string } = {},
): Promise<ConnectionsResult> {
  return withProfileRead(options.path, (profiles) => profiles.connections(options));
}

/** Accept either camelCase or snake_case JSON entries for playlist profile batches. */
const profileBatchEntrySchema = z
  .record(z.string(), z.unknown())
  .transform(
    (raw): Record<string, unknown> => ({
      playlistId: raw.playlistId ?? raw.playlist_id,
      playlistName: raw.playlistName ?? raw.playlist_name,
      playlistPath: raw.playlistPath ?? raw.playlist_path,
      kind: raw.kind,
      essence: raw.essence,
      bpmMin: raw.bpmMin ?? raw.bpm_min,
      bpmMax: raw.bpmMax ?? raw.bpm_max,
      bpmSweetMin: raw.bpmSweetMin ?? raw.bpm_sweet_min,
      bpmSweetMax: raw.bpmSweetMax ?? raw.bpm_sweet_max,
      preferredTags: raw.preferredTags ?? raw.preferred_tags,
      sonicMotifs: raw.sonicMotifs ?? raw.sonic_motifs,
      discogsStyles: raw.discogsStyles ?? raw.discogs_styles,
      bandcampTags: raw.bandcampTags ?? raw.bandcamp_tags,
      rymDescriptors: raw.rymDescriptors ?? raw.rym_descriptors,
      anchorArtists: raw.anchorArtists ?? raw.anchor_artists,
      anchorTracks: raw.anchorTracks ?? raw.anchor_tracks,
      boundaryNotes: raw.boundaryNotes ?? raw.boundary_notes,
      autoRoute:
        raw.autoRoute !== undefined
          ? Boolean(raw.autoRoute)
          : raw.auto_route !== undefined
            ? Boolean(raw.auto_route)
            : undefined,
      minConfidence: raw.minConfidence ?? raw.min_confidence,
    }),
  )
  .pipe(
    z.object({
      playlistId: z.string().min(1),
      playlistName: z.string().min(1),
      playlistPath: z.string().optional(),
      kind: profileKindSchema.optional(),
      essence: z.string().min(1),
      bpmMin: z.number().nullable().optional(),
      bpmMax: z.number().nullable().optional(),
      bpmSweetMin: z.number().nullable().optional(),
      bpmSweetMax: z.number().nullable().optional(),
      preferredTags: preferredTagsSchema.optional(),
      sonicMotifs: z.array(sonicMotifSchema).optional(),
      discogsStyles: z.array(z.string()).optional(),
      bandcampTags: z.array(z.string()).optional(),
      rymDescriptors: z.array(z.string()).optional(),
      anchorArtists: z.array(z.string()).optional(),
      anchorTracks: z.array(anchorTrackSchema).optional(),
      boundaryNotes: z.string().optional(),
      autoRoute: z.boolean().optional(),
      minConfidence: z.number().min(0).max(1).optional(),
    }),
  );

/** Accept either camelCase or snake_case JSON entries for track research batches. */
const researchBatchEntrySchema = z
  .record(z.string(), z.unknown())
  .transform(
    (raw): Record<string, unknown> => ({
      contentId: raw.contentId ?? raw.content_id,
      artist: raw.artist,
      title: raw.title,
      label: raw.label,
      releaseYear: raw.releaseYear ?? raw.release_year,
      discogsGenres: raw.discogsGenres ?? raw.discogs_genres,
      discogsStyles: raw.discogsStyles ?? raw.discogs_styles,
      bandcampTags: raw.bandcampTags ?? raw.bandcamp_tags,
      rymDescriptors: raw.rymDescriptors ?? raw.rym_descriptors,
      sonicTraits: raw.sonicTraits ?? raw.sonic_traits,
      summary: raw.summary,
      sources: raw.sources,
    }),
  )
  .pipe(
    z.object({
      contentId: z.string().min(1),
      artist: z.string().optional(),
      title: z.string().optional(),
      label: z.string().nullable().optional(),
      releaseYear: z.number().int().nullable().optional(),
      discogsGenres: z.array(z.string()).optional(),
      discogsStyles: z.array(z.string()).optional(),
      bandcampTags: z.array(z.string()).optional(),
      rymDescriptors: z.array(z.string()).optional(),
      sonicTraits: z.array(z.string()).optional(),
      summary: z.string().optional(),
      sources: z.array(z.string()).optional(),
    }),
  );

const pathOptions = z.object({
  path: z.string().optional().describe("Rekordbox master.db path"),
});

export const profileCli = Cli.create("profile", {
  description:
    "Manage durable playlist essence profiles, musicological track research, deterministic auto-routing, and throughline connections in master.db.",
});

profileCli.command("init", {
  description:
    "Idempotently initialize djbooth_playlist_profiles, djbooth_track_research, and djbooth_playlist_routing tables in master.db.",
  options: pathOptions,
  run: ({ options }) => initProfiles(options.path),
});

profileCli.command("list", {
  description: "List durable playlist essence profiles stored in master.db.",
  options: pathOptions.extend({
    kind: z
      .enum(["all", "personal", "dj_set", "archive"])
      .default("all")
      .describe("Filter profiles by kind"),
  }),
  run: ({ options }) =>
    listPlaylistProfiles({
      ...(options.path ? { path: options.path } : {}),
      kind: options.kind,
    }),
});

profileCli.command("show", {
  description: "Show one playlist essence profile by playlist ID, name, or path.",
  args: z.object({
    selector: z.string().min(1).describe("Playlist ID, name, or path"),
  }),
  options: pathOptions,
  run: ({ args, options }) =>
    showPlaylistProfile(args.selector, options.path ? { path: options.path } : {}),
});

profileCli.command("batch", {
  description: "Upsert a JSON array of playlist essence profiles in one transaction.",
  args: z.object({
    file: z.string().min(1).describe("JSON file containing an array of playlist profiles"),
  }),
  options: pathOptions,
  run: async ({ args, options }) => {
    const parsed = z
      .array(profileBatchEntrySchema)
      .parse(JSON.parse(await readFile(args.file, "utf8"))) as PlaylistProfileInput[];
    return batchUpsertProfiles(parsed, options.path ? { path: options.path } : {});
  },
});

profileCli.command("research-batch", {
  description: "Upsert a JSON array of musicological track research entries in one transaction.",
  args: z.object({
    file: z.string().min(1).describe("JSON file containing an array of track research entries"),
  }),
  options: pathOptions,
  run: async ({ args, options }) => {
    const parsed = z
      .array(researchBatchEntrySchema)
      .parse(JSON.parse(await readFile(args.file, "utf8"))) as TrackResearchInput[];
    return batchUpsertResearch(parsed, options.path ? { path: options.path } : {});
  },
});

profileCli.command("research-show", {
  description: "Show stored musicological research for a track content ID or search string.",
  args: z.object({
    track: z.string().min(1).describe("Track content ID or unique library search string"),
  }),
  options: pathOptions,
  run: ({ args, options }) =>
    showTrackResearch(args.track, options.path ? { path: options.path } : {}),
});

profileCli.command("match", {
  description:
    "Score tracks in a source playlist against personal auto-route profiles; with --apply, append matches to the bottom of target playlists without duplicates.",
  options: pathOptions.extend({
    playlist: z.string().min(1).describe("Source playlist ID, name, or path"),
    minScore: z.coerce
      .number()
      .min(0)
      .max(100)
      .default(55)
      .describe("Minimum 0-100 match score (default: 55)"),
    maxPerTrack: z.coerce
      .number()
      .int()
      .positive()
      .default(2)
      .describe("Maximum target playlists per track (default: 2)"),
    apply: z
      .boolean()
      .default(false)
      .describe("Append qualifying matches to local playlists and record routing state"),
    createMissing: z
      .boolean()
      .default(false)
      .describe("When applying, create missing target playlists under root"),
    includeIds: z
      .boolean()
      .default(false)
      .describe("Include unresolved ID / Unknown Artist tracks in scoring"),
  }),
  run: ({ options }) =>
    matchPlaylistToProfiles({
      ...(options.path ? { path: options.path } : {}),
      playlist: options.playlist,
      minScore: options.minScore,
      maxPerTrack: options.maxPerTrack,
      apply: options.apply,
      createMissing: options.createMissing,
      includeIds: options.includeIds,
    }),
});

profileCli.command("connections", {
  description:
    "Surface throughlines across the library: shared sonic motifs, Discogs/Bandcamp/RYM descriptors, shared artists/labels, and playlist bridges.",
  options: pathOptions.extend({
    track: z.string().optional().describe("Focus connections on one track content ID or search"),
    playlist: z.string().optional().describe("Focus connections on one playlist ID, name, or path"),
    motif: z
      .string()
      .optional()
      .describe("Focus connections on one sonic motif or descriptor term"),
    limit: z.coerce
      .number()
      .int()
      .positive()
      .default(20)
      .describe("Maximum entries per section (default: 20)"),
  }),
  run: ({ options }) =>
    findLibraryConnections({
      ...(options.path ? { path: options.path } : {}),
      ...(options.track ? { track: options.track } : {}),
      ...(options.playlist ? { playlist: options.playlist } : {}),
      ...(options.motif ? { motif: options.motif } : {}),
      limit: options.limit,
    }),
});
