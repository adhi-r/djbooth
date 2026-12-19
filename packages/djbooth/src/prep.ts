import { realpath } from "node:fs/promises";

import { BeatGridTag, SongStructureTag } from "@gakonst/rekordbox/anlz";
import {
  acquireCueWriteLock,
  DjmdContent,
  MasterDatabase,
  type ContentCueInput,
  type HotCueSlot,
} from "@gakonst/rekordbox/masterdb";
import { Cli, z } from "incur";

type TrackPrepResult = {
  contentId: string;
  title: string | null;
  applied: boolean;
  added: number;
  proposed: ContentCueInput[];
  preserved: number;
  skipped: ContentCueInput[];
  warnings: string[];
};

function resolvePlaylistSummary(db: MasterDatabase, selector: string) {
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
  if (matches.length !== 1)
    throw new Error(
      matches.length
        ? `Multiple playlists match '${selector}'; use a full path or playlist ID`
        : `Playlist '${selector}' was not found`,
    );
  return matches[0]!;
}

function prepareContentRow(
  db: MasterDatabase,
  track: DjmdContent,
  apply: boolean,
  includeCountdowns = false,
): TrackPrepResult {
  const dat = db.readContentAnlzFile(track, "DAT");
  const gridTag = dat?.getTag("PQTZ");
  if (!(gridTag instanceof BeatGridTag)) throw new Error("Analyze the track before preparing cues");
  const analyzedGrid = gridTag.get();
  const duration = Number(track.Length);
  if (
    analyzedGrid.length < 2 ||
    !Number.isFinite(duration) ||
    duration <= 0 ||
    analyzedGrid.some(
      (beat, index) =>
        !Number.isFinite(beat.time) ||
        beat.time < 0 ||
        beat.beat < 1 ||
        beat.beat > 4 ||
        (index > 0 &&
          (beat.time <= analyzedGrid[index - 1]!.time ||
            beat.beat !== (analyzedGrid[index - 1]!.beat % 4) + 1)),
    )
  )
    throw new Error("Preparation requires a valid, increasing 4/4 beatgrid inside the track");
  // master.db stores whole seconds; exclude the fractional tail rather than cue beyond it.
  const grid = analyzedGrid.filter((beat) => beat.time < duration);
  const downbeats = grid.flatMap((beat, index) => (beat.beat === 1 ? [index] : []));
  if (!downbeats.length) throw new Error("Beatgrid has no downbeats");
  const ext = db.readContentAnlzFile(track, "EXT");
  const structureTag = ext?.has("PSSI") ? ext.getTag("PSSI") : undefined;
  const structure = structureTag instanceof SongStructureTag ? structureTag.get() : undefined;
  const warnings = [
    "Suggested markers from the analyzed beatgrid and phrases; audition before performing. The grid is not corrected by prep.",
    "Library-only preparation: ANLZ and USB cue export are not yet supported.",
  ];
  const proposed: ContentCueInput[] = [];
  const add = (slot: HotCueSlot, label: string, index: number, color: number, end?: number) => {
    const startSeconds = grid[index]!.time;
    if (
      end === undefined &&
      proposed.some((cue) => cue.type === "cue" && cue.startSeconds === startSeconds)
    )
      return;
    proposed.push({
      kind: "hot",
      slot,
      type: end === undefined ? "cue" : "loop",
      startSeconds,
      ...(end === undefined ? {} : { endSeconds: grid[end]!.time }),
      activeLoop: false,
      colorTableIndex: color,
      comment: `${label} (auto)`,
    });
  };
  add(1, "Intro", downbeats[0]!, 1);
  const phrases = structure?.entries ?? [];
  if (
    structure &&
    (structure.mood < 1 ||
      structure.mood > 3 ||
      phrases.some(
        (phrase, index) =>
          phrase.beat < 1 ||
          phrase.beat > analyzedGrid.length ||
          (index > 0 && phrase.beat <= phrases[index - 1]!.beat),
      ))
  )
    throw new Error("Phrase analysis is invalid; reanalyze before preparing cues");
  // PSSI beat indices are one-based; PQTZ `beat` is the position within a bar.
  const snap = (beat: number) =>
    downbeats.reduce((best, index) =>
      Math.abs(index - (beat - 1)) < Math.abs(best - (beat - 1)) ? index : best,
    );
  const highKind = structure?.mood === 1 ? 5 : 9;
  const downKind = structure?.mood === 1 ? 3 : 2;
  const drop = phrases.find((phrase) => phrase.kind === highKind);
  const breakdown =
    drop && phrases.find((phrase) => phrase.beat > drop.beat && phrase.kind === downKind);
  const returnDrop =
    breakdown && phrases.find((phrase) => phrase.beat > breakdown.beat && phrase.kind === highKind);
  if (drop) add(2, "Main section", snap(drop.beat), 2);
  else warnings.push("No clear high-energy phrase found; no main-section marker added.");
  if (breakdown) add(3, "Breakdown", snap(breakdown.beat), 5);
  if (returnDrop) add(4, "Return", snap(returnDrop.beat), 2);
  const outroKind = structure?.mood === 1 ? 6 : 10;
  const lastHigh = phrases.findLast((phrase) => phrase.kind === highKind);
  // A final PSSI outro may be only a closing bar. Prefer the stripped-back tail after
  // the last high-energy phrase, not a fixed timestamp or an earlier breakdown.
  const outro = phrases.find(
    (phrase) =>
      (!lastHigh || phrase.beat > lastHigh.beat) &&
      (phrase.kind === outroKind || (lastHigh && phrase.kind === 2)),
  );
  if (outro) {
    const index = snap(outro.beat);
    add(5, "Mix out", index, 3);
    // Count actual grid beats, not seconds at a rounded average BPM. Never activate a loop.
    const end = index + 64;
    if (end < grid.length && grid[end]!.beat === 1) add(6, "Mix out 16-bar loop", index, 3, end);
    else warnings.push("Outro is shorter than 16 complete bars; no loop added.");
  } else warnings.push("No outro phrase found; no mix-out marker or loop added.");
  const existing = db.getContentCues(track);
  const skipped = proposed.filter(
    (cue) =>
      existing.some((saved) => saved.kind === "hot" && saved.slot === cue.slot) ||
      existing.some((saved) => saved.comment === cue.comment),
  );
  const additions = proposed.filter((cue) => !skipped.includes(cue));
  if (includeCountdowns && downbeats.length >= 4) {
    const memory = existing.filter((cue) => cue.kind === "memory");
    let remaining = 10 - memory.length;
    const markers: number[] = [];
    const mark = (index: number, label: string, colorTableIndex: number) => {
      const beat = grid[index];
      if (!beat || beat.beat !== 1 || beat.time >= duration - 0.5) return;
      if (markers.some((other) => Math.abs(index - other) < 12)) return;
      markers.push(index);
      const comment = `${label} (auto)`;
      if (
        remaining <= 0 ||
        memory.some(
          (cue) => cue.comment === comment || Math.abs(cue.startSeconds - beat.time) < 0.002,
        )
      )
        return;
      additions.push({
        kind: "memory",
        type: "cue",
        startSeconds: beat.time,
        comment,
        colorTableIndex,
      });
      remaining--;
    };
    const first = downbeats[0]!;
    mark(first, "Bar 1 · Cue in", 1);
    if (drop) {
      const main = snap(drop.beat);
      if (main - 64 >= first + 16) mark(main - 64, "-16 bars to Main", 2);
      mark(main - 32, "-8 bars to Main", 2);
      mark(main, "Main · 0 bars", 2);
    }
    if (returnDrop && breakdown && snap(returnDrop.beat) - 32 >= snap(breakdown.beat) + 12)
      mark(snap(returnDrop.beat) - 32, "-8 bars to Return", 5);
    const mix = outro ? snap(outro.beat) : downbeats.length > 24 ? downbeats.at(-17) : undefined;
    if (mix !== undefined) {
      const anchor = returnDrop ?? drop;
      const after = anchor ? snap(anchor.beat) : first;
      if (mix - 64 >= after + 16) mark(mix - 64, "-16 bars to Mix out", 3);
      if (mix - 32 >= after + 12) mark(mix - 32, "-8 bars to Mix out", 3);
      mark(mix, "Mix out · 0 bars", 3);
    }
    const end = downbeats.at(-1)! - 32;
    if (end > first + 32) mark(end, "-8 bars to End", 4);
  }
  if (apply && additions.length) {
    for (const cue of additions) db.upsertContentCue(track, cue);
  }
  return {
    contentId: String(track.ID),
    title: track.Title,
    applied: apply,
    added: apply ? additions.length : 0,
    proposed: additions,
    preserved: existing.length,
    skipped,
    warnings,
  };
}

/** Suggest beat-aligned performance markers, or add them without replacing any existing cue. */
export async function prepareTrack(options: { track: string; path?: string; apply?: boolean }) {
  const discovery = new MasterDatabase(options.path ? { path: options.path } : {});
  const path = await realpath(discovery.path).finally(() => discovery.close());
  const lock = options.apply ? await acquireCueWriteLock(path) : undefined;
  try {
    const db = new MasterDatabase({ path, readonly: !options.apply });
    try {
      const byId = db.query(DjmdContent).where({ ID: options.track }).all();
      const matches = (byId.length ? byId : db.searchContent(options.track)).filter(
        (row) => Number(row.get("rb_local_deleted") ?? 0) === 0,
      );
      if (matches.length !== 1)
        throw new Error(
          matches.length
            ? `Multiple tracks match '${options.track}'; use an exact content ID`
            : `Track '${options.track}' is not in the library; import it first`,
        );
      const result = prepareContentRow(db, matches[0]!, options.apply ?? false);
      if (options.apply && result.added > 0) db.commit();
      return result;
    } finally {
      db.close();
    }
  } finally {
    await lock?.release();
  }
}

/** Batch-prepare cues for every track in one playlist in a single locked transaction. */
export async function preparePlaylist(options: {
  playlist: string;
  path?: string;
  apply?: boolean;
}) {
  const discovery = new MasterDatabase(options.path ? { path: options.path } : {});
  const path = await realpath(discovery.path).finally(() => discovery.close());
  const lock = options.apply ? await acquireCueWriteLock(path) : undefined;
  try {
    const db = new MasterDatabase({ path, readonly: !options.apply });
    try {
      const summary = resolvePlaylistSummary(db, options.playlist);
      const playlistTracks = db.getPlaylistTracks(summary.id);
      const seen = new Set<string>();
      const results: TrackPrepResult[] = [];
      const errors: Array<{ contentId: string; title: string | null; message: string }> = [];
      for (const entry of playlistTracks) {
        const id = String(entry.contentId);
        if (seen.has(id)) continue;
        seen.add(id);
        const track = db.query(DjmdContent).where({ ID: id }).first();
        if (!track || Number(track.get("rb_local_deleted") ?? 0) !== 0) {
          errors.push({ contentId: id, title: entry.title, message: "Track row not found" });
          continue;
        }
        try {
          results.push(prepareContentRow(db, track, options.apply ?? false, true));
        } catch (error) {
          errors.push({
            contentId: id,
            title: track.Title,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
      const cuesAdded = results.reduce((sum, item) => sum + item.added, 0);
      if (options.apply && cuesAdded > 0) db.commit();
      return {
        playlistId: summary.id,
        playlistName: summary.name,
        applied: options.apply ?? false,
        totalTracks: seen.size,
        tracksUpdated: results.filter((item) => item.added > 0).length,
        cuesAdded,
        errors,
        tracks: results.map((item) => ({
          contentId: item.contentId,
          title: item.title,
          added: item.added,
          preserved: item.preserved,
          proposed: item.proposed.length,
        })),
      };
    } finally {
      db.close();
    }
  } finally {
    await lock?.release();
  }
}

export const prepCli = Cli.create("prep", {
  description:
    "Prepare phrase-based hot cues and a mix-out loop, plus memory countdowns for playlists. Preserve existing cues.",
  args: z.object({
    track: z
      .string()
      .optional()
      .describe("Unique library search or exact content ID (omit when using --playlist)"),
  }),
  options: z.object({
    playlist: z
      .string()
      .optional()
      .describe("Playlist ID, exact name, or folder path to batch-prep"),
    path: z.string().optional().describe("Rekordbox master.db path"),
    apply: z
      .boolean()
      .default(false)
      .describe("Save suggestions; otherwise preview without writing"),
  }),
  run: ({ args, options }) => {
    if (options.playlist && args.track)
      throw new Error("Pass either a track or --playlist, not both");
    if (options.playlist)
      return preparePlaylist({
        playlist: options.playlist,
        apply: options.apply,
        ...(options.path ? { path: options.path } : {}),
      });
    if (!args.track) throw new Error("Pass a track or --playlist");
    return prepareTrack({
      track: args.track,
      apply: options.apply,
      ...(options.path ? { path: options.path } : {}),
    });
  },
});
