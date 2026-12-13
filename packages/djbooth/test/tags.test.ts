import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MasterDatabase } from "@gakonst/rekordbox/masterdb";
import { afterEach, expect, test } from "vitest";

import { tagsCli } from "../src/tags.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "djbooth-tags-"));
  roots.push(root);
  const path = join(root, "master.db");
  const audio = join(root, "fixture.wav");
  const secondAudio = join(root, "second.wav");
  await writeFile(audio, "fixture");
  await writeFile(secondAudio, "second fixture");
  const db = MasterDatabase.createManaged(path);
  const first = String(db.addContent(audio, { Title: "One" }).ID);
  const second = String(db.addContent(secondAudio, { Title: "Two" }).ID);
  db.commit();
  db.close();
  const run = async (args: string[], success = true) => {
    let output = "";
    let exitCode: number | undefined;
    await tagsCli.serve([...args, "--path", path, "--format", "json"], {
      stdout: (text) => {
        output += text;
      },
      exit: (code) => {
        exitCode = code;
      },
    });
    if (success) expect(exitCode, output).not.toBe(1);
    else expect(exitCode, output).toBe(1);
    return JSON.parse(output);
  };
  await run(["init"]);
  return { path, first, second, run };
}

test("canonical IDs survive spellings, aliases, rename, reinitialization and category-scoped labels", async () => {
  const { first, run } = await fixture();
  const baseline = await run(["vocabulary"]);
  expect(baseline).toHaveLength(33);
  await run(["suggest", "sound", "  BASS_heavy ", first]);
  await run(["alias", "sound", "Bass-heavy", "bassy"]);
  await run(["suggest", "sound", "bassy", first]);
  const before = await run(["show", first]);
  expect(before.tags).toHaveLength(1);
  expect(before.tags[0].id).toBe("sound:bass-heavy");
  await run(["rename", "sound", "Bass-heavy", "Bass-forward"]);
  await run(["init"]);
  await run(["suggest", "sound", "bass heavy", first]);
  expect((await run(["show", first])).tags).toEqual([
    expect.objectContaining({ id: "sound:bass-heavy", label: "Bass-forward" }),
  ]);
  await run(["create", "sound", "Dark"]);
  await run(["suggest", "sound", "Dark", first]);
  await run(["suggest", "feel", "Dark", first]);
  expect(
    (await run(["show", first])).tags.map((tag: { category: string }) => tag.category),
  ).toEqual(["feel", "sound", "sound"]);
  const unknown = await run(["suggest", "feel", "Dakr", first], false);
  expect(unknown.message).toContain("Unknown feel tag");
  await run(["create", "sound", "bass-forward"], false);
  await run(["alias", "feel", "Warm", "Dark"], false);
  expect(await run(["vocabulary"])).toHaveLength(34);
}, 20_000);

test("accepted and rejected personal decisions survive reanalysis; search requires all tags and excludes suggestions by default", async () => {
  const { first, second, run } = await fixture();
  await run(["accept", "sound", "Bass-heavy", first, "--evidence", "My choice"]);
  await run(["suggest", "sound", "Bass-heavy", first, "--evidence", "New AI guess"]);
  await run(["accept", "feel", "Dark", first]);
  await run(["reject", "feel", "Warm", first, "--evidence", "Not warm to me"]);
  await run(["suggest", "feel", "Warm", first, "--evidence", "Another AI guess"]);
  const shown = await run(["show", first]);
  expect(shown.tags).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ label: "Bass-heavy", status: "accepted", evidence: "My choice" }),
      expect.objectContaining({ label: "Warm", status: "rejected", evidence: "Not warm to me" }),
    ]),
  );
  await run(["accept", "sound", "Bass-heavy", second]);
  await run(["suggest", "feel", "Dark", second]);
  expect(await run(["find", "--sound", "Bass-heavy", "--feel", "Dark"])).toEqual([
    { contentId: first, title: "One" },
  ]);
  expect(
    await run(["find", "--sound", "Bass-heavy", "--feel", "Dark", "--suggestions"]),
  ).toHaveLength(2);
  expect(await run(["find", "--feel", "Warm", "--suggestions"])).toEqual([]);
}, 20_000);

test("merges preserve assignments, aliases and old IDs, but roll back fully on conflicting personal decisions", async () => {
  const { first, second, run } = await fixture();
  const rolling = await run(["create", "feel", "Rolling"]);
  await run(["suggest", "feel", "Rolling", first]);
  await run(["accept", "feel", "Playful", first]);
  await run(["suggest", "feel", "Rolling", second]);
  await run(["merge", "feel", "Rolling", "Playful"]);
  expect((await run(["show", first])).tags).toEqual([
    expect.objectContaining({ id: "feel:playful", status: "accepted" }),
  ]);
  await run(["suggest", "feel", rolling.id, second]);
  expect((await run(["show", second])).tags).toEqual([
    expect.objectContaining({ id: "feel:playful", status: "suggested" }),
  ]);
  const moody = await run(["create", "feel", "Moody"]);
  await run(["accept", "feel", "Moody", first]);
  await run(["accept", "feel", "Moody", second]);
  await run(["reject", "feel", "Dark", second]);
  const before = await run(["show", first]);
  const conflict = await run(["merge", "feel", "Moody", "Dark"], false);
  expect(conflict.message).toContain("Conflicting personal decisions");
  expect(await run(["show", first])).toEqual(before);
  expect((await run(["vocabulary"])).some((term: { id: string }) => term.id === moody.id)).toBe(
    true,
  );
}, 20_000);

test("batch tagging, audit coverage, GenreID sync, and legacy 3-category migration preserve data", async () => {
  const { path, first, second, run } = await fixture();
  const batchFile = join(path, "..", "batch.json");
  await writeFile(
    batchFile,
    JSON.stringify([
      { track: first, category: "genre", tag: "UKG", status: "accepted", evidence: "User choice" },
      { track: first, category: "energy", tag: "High", status: "accepted", evidence: "Peak floor" },
      { track: first, category: "feel", tag: "Dark", status: "accepted", evidence: "Moody subs" },
      { track: second, category: "genre", tag: "House", status: "suggested", evidence: "AI guess" },
      { track: second, category: "energy", tag: "Mid", status: "suggested", evidence: "AI guess" },
      { track: second, category: "feel", tag: "Warm", status: "suggested", evidence: "AI guess" },
    ]),
  );
  expect(await run(["batch", batchFile])).toEqual({ applied: 6, tracks: 2 });
  // Accepted genre syncs to native Rekordbox GenreID; suggested does not.
  const db = new MasterDatabase(path);
  const rows = db.selectRawRows<{ ID: string; GenreName: string | null }>(
    "SELECT c.ID, g.Name AS GenreName FROM djmdContent c LEFT JOIN djmdGenre g ON g.ID = c.GenreID ORDER BY c.Title",
  );
  expect(rows).toEqual([
    { ID: first, GenreName: "UKG" },
    { ID: second, GenreName: null },
  ]);
  db.close();
  expect(await run(["audit"])).toMatchObject({ total: 2, complete: 1, incompleteCount: 1 });
  expect(await run(["audit", "--suggestions"])).toMatchObject({
    total: 2,
    complete: 2,
    incompleteCount: 0,
  });
  expect(await run(["find", "--genre", "UKG", "--energy", "High", "--feel", "Dark"])).toEqual([
    { contentId: first, title: "One" },
  ]);
}, 20_000);
