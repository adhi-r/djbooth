import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MasterDatabase } from "@gakonst/rekordbox/masterdb";
import { afterEach, expect, test } from "vitest";

import { preparePlaylist, prepareTrack, prepCli } from "../src/prep.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function anlz(tags: Buffer[]) {
  const header = Buffer.alloc(28);
  header.write("PMAI");
  header.writeUInt32BE(28, 4);
  header.writeUInt32BE(28 + tags.reduce((sum, tag) => sum + tag.length, 0), 8);
  return Buffer.concat([header, ...tags]);
}

async function fixture(
  options: { mood?: number; count?: number; structure?: boolean; tail?: boolean } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "djbooth-prep-"));
  roots.push(root);
  const path = join(root, "master.db");
  const audio = join(root, "track.wav");
  await writeFile(audio, "fixture");
  const db = MasterDatabase.createManaged(path);
  const row = db.addContent(audio, {
    Title: "Asymmetric tune",
    Length: 160,
    AnalysisDataPath: "/USBANLZ/track/ANLZ0000.DAT",
  });
  const id = String(row.ID);
  db.commit();
  db.close();
  const directory = join(root, "share/USBANLZ/track");
  await mkdir(directory, { recursive: true });
  const count = options.count ?? 300;
  const grid = Buffer.alloc(24 + count * 8);
  grid.write("PQTZ");
  grid.writeUInt32BE(24, 4);
  grid.writeUInt32BE(grid.length, 8);
  grid.writeUInt32BE(count, 20);
  for (let index = 0; index < count; index++) {
    grid.writeUInt16BE(((index + 2) % 4) + 1, 24 + index * 8);
    grid.writeUInt16BE(index < 100 ? 13333 : 12000, 26 + index * 8);
    grid.writeUInt32BE(300 + 450 * index + 50 * Math.max(0, index - 100), 28 + index * 8);
  }
  await writeFile(join(directory, "ANLZ0000.DAT"), anlz([grid]));
  const mood = options.mood ?? 1;
  const phrases = [
    [3, 1],
    [67, mood === 1 ? 5 : 9],
    [131, mood === 1 ? 3 : 2],
    [195, mood === 1 ? 5 : 9],
    [227, options.tail ? 2 : mood === 1 ? 6 : 10],
    ...(options.tail ? [[291, mood === 1 ? 6 : 10]] : []),
  ];
  const structure = Buffer.alloc(32 + phrases.length * 24);
  structure.write("PSSI");
  structure.writeUInt32BE(32, 4);
  structure.writeUInt32BE(structure.length, 8);
  structure.writeUInt32BE(24, 12);
  structure.writeUInt16BE(phrases.length, 16);
  structure.writeUInt16BE(mood, 18);
  structure.writeUInt16BE(count, 26);
  for (const [index, [beat, kind]] of phrases.entries()) {
    structure.writeUInt16BE(index + 1, 32 + index * 24);
    structure.writeUInt16BE(beat!, 34 + index * 24);
    structure.writeUInt16BE(kind!, 36 + index * 24);
  }
  await writeFile(
    join(directory, "ANLZ0000.EXT"),
    anlz(options.structure === false ? [] : [structure]),
  );
  return { path, id, directory };
}

test.each([1, 2, 3])(
  "previews and saves phrase cues for mood %i with real beat times, preserving user cues and reruns",
  async (mood) => {
    const { path, id } = await fixture({ mood });
    const db = new MasterDatabase({ path, readonly: false });
    const userCue = db.upsertContentCue(id, {
      kind: "hot",
      slot: 3,
      type: "cue",
      startSeconds: 57.125,
      comment: "My cue",
      colorTableIndex: 7,
    });
    const memoryCue = db.upsertContentCue(id, {
      kind: "memory",
      type: "loop",
      startSeconds: 6.25,
      endSeconds: 10.75,
      activeLoop: true,
      comment: "My active loop",
    });
    db.commit();
    db.close();
    const preview = await prepareTrack({ path, track: "Asymmetric tune" });
    expect(preview.added).toBe(0);
    expect(preview.skipped.map((cue) => cue.slot)).toEqual([3]);
    expect(
      preview.proposed.map((cue) => [cue.slot, cue.startSeconds, cue.endSeconds ?? null]),
    ).toEqual([
      [1, 1.2, null],
      [2, 30, null],
      [4, 92.3, null],
      [5, 108.3, null],
      [6, 108.3, 140.3],
    ]);
    const untouched = new MasterDatabase(path);
    expect(untouched.getContentCues(id)).toEqual([memoryCue, userCue]);
    untouched.close();
    const applied = await prepareTrack({ path, track: id, apply: true });
    expect(applied.added).toBe(5);
    const read = new MasterDatabase(path);
    const saved = read.getContentCues(id);
    expect(saved[0]).toEqual(memoryCue);
    expect(saved.find((cue) => cue.slot === 3)).toEqual(userCue);
    expect(saved.find((cue) => cue.slot === 6)).toMatchObject({
      type: "loop",
      startSeconds: 108.3,
      endSeconds: 140.3,
      activeLoop: false,
    });
    read.close();
    expect((await prepareTrack({ path, track: id, apply: true })).added).toBe(0);
    const again = new MasterDatabase(path);
    expect(again.getContentCues(id)).toEqual(saved);
    again.close();
  },
);

test.each([
  [290, false],
  [291, true],
] as const)(
  "only creates a 16-bar loop when the full endpoint exists (%i beats)",
  async (count, loop) => {
    const { path, id } = await fixture({ count });
    const result = await prepareTrack({ path, track: id });
    expect(result.proposed.some((cue) => cue.type === "loop")).toBe(loop);
  },
);

test("does not fabricate structure cues without phrase analysis; CLI defaults to a read-only preview", async () => {
  const { path, id } = await fixture({ structure: false, count: 340 });
  let output = "";
  await prepCli.serve([id, "--path", path, "--format", "json"], {
    stdout: (text) => {
      output += text;
    },
  });
  const result = JSON.parse(output);
  expect(result.proposed).toHaveLength(1);
  expect(result.proposed[0]).toMatchObject({ slot: 1, comment: "Intro (auto)" });
  expect(result.applied).toBe(false);
  expect(result.warnings).toContain(
    "Library-only preparation: ANLZ and USB cue export are not yet supported.",
  );
  const db = new MasterDatabase(path);
  expect(db.getContentCues(id)).toEqual([]);
  db.close();
});

test("uses the stripped-back tail after the last main section, not the closing bar", async () => {
  const { path, id } = await fixture({ tail: true });
  const result = await prepareTrack({ path, track: id });
  expect(result.proposed.find((cue) => cue.slot === 5)?.startSeconds).toBe(108.3);
  expect(result.proposed.find((cue) => cue.slot === 6)?.endSeconds).toBe(140.3);
});

test("batch-preps a nested folder playlist and skips tracks without analysis", async () => {
  const { path, id } = await fixture();
  const unanalyzedAudio = join(path, "..", "ambient.wav");
  await writeFile(unanalyzedAudio, "fixture");
  const db = new MasterDatabase({ path, readonly: false });
  const unanalyzed = db.addContent(unanalyzedAudio, { Title: "No grid", Length: 60 });
  const rootFolder = db.createPlaylistFolder("DJ Sets");
  const djFolder = db.createPlaylistFolder("Ben UFO", { parent: rootFolder });
  const playlist = db.createPlaylist("Ben UFO — Dekmantel (2026-08-01)", { parent: djFolder });
  db.addToPlaylist(playlist, id, 1);
  db.addToPlaylist(playlist, unanalyzed, 2);
  db.commit();
  db.close();

  let output = "";
  await prepCli.serve(
    [
      "--playlist",
      "DJ Sets / Ben UFO / Ben UFO — Dekmantel (2026-08-01)",
      "--apply",
      "--path",
      path,
      "--format",
      "json",
    ],
    {
      stdout: (text) => {
        output += text;
      },
    },
  );
  const result = JSON.parse(output);
  expect(result).toMatchObject({
    applied: true,
    totalTracks: 2,
    tracksUpdated: 1,
    cuesAdded: 12,
  });
  expect(result.errors).toHaveLength(1);
  expect(result.errors[0].title).toBe("No grid");
  const saved = new MasterDatabase({ path, readonly: true });
  const cues = saved.getContentCues(id);
  saved.close();
  expect(cues.filter((cue) => cue.kind === "hot")).toHaveLength(6);
  expect(cues.filter((cue) => cue.kind === "memory").map((cue) => cue.startSeconds)).toEqual([
    1.2, 15.6, 30, 76.3, 108.3, 128.3,
  ]);
  expect(
    (await preparePlaylist({ path, playlist: String(playlist.ID), apply: true })).cuesAdded,
  ).toBe(0);
});
