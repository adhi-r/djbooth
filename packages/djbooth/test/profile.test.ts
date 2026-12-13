import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MasterDatabase } from "@gakonst/rekordbox/masterdb";
import { afterEach, describe, expect, test } from "vitest";

import { createDjBoothCli, DJBOOTH_MCP_TOOL_FILTER } from "../src/cli.js";
import { canDispatchDirectly } from "../src/dispatch.js";
import {
  isUnresolvedTrack,
  normalizeArtistTitleKey,
  normalizeMotif,
  profileCli,
  scoreTrackForProfile,
  type PlaylistProfile,
} from "../src/profile.js";
import { tagsCli } from "../src/tags.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function runCli(
  cli: typeof profileCli | typeof tagsCli,
  path: string,
  args: string[],
  expectSuccess = true,
) {
  let output = "";
  let exitCode: number | undefined;
  await cli.serve([...args, "--path", path, "--format", "json"], {
    stdout: (text) => {
      output += text;
    },
    exit: (code) => {
      exitCode = code;
    },
  });
  if (expectSuccess) expect(exitCode, output).not.toBe(1);
  else expect(exitCode, output).toBe(1);
  return JSON.parse(output);
}

async function createFixture() {
  const root = await mkdtemp(join(tmpdir(), "djbooth-profile-"));
  roots.push(root);
  const path = join(root, "master.db");
  const db = MasterDatabase.createManaged(path);

  const makeAudio = async (name: string) => {
    const filePath = join(root, name);
    await writeFile(filePath, `audio:${name}`);
    return filePath;
  };

  const oklou = db.addArtist("Oklou");
  const burial = db.addArtist("Burial");
  const twoShell = db.addArtist("Two Shell");
  const shyFx = db.addArtist("Shy FX");
  const unknownArtist = db.addArtist("Unknown Artist");

  const hyperdub = db.addLabel("Hyperdub");
  const truePanther = db.addLabel("True Panther");

  const t1 = db.addContent(await makeAudio("galore.wav"), {
    Title: "Galore",
    ArtistID: oklou.ID,
    LabelID: truePanther.ID,
    BPM: 13000,
  });
  const t2 = db.addContent(await makeAudio("archangel.wav"), {
    Title: "Archangel",
    ArtistID: burial.ID,
    LabelID: hyperdub.ID,
    BPM: 13200,
  });
  const t3 = db.addContent(await makeAudio("home.wav"), {
    Title: "Home",
    ArtistID: twoShell.ID,
    LabelID: hyperdub.ID,
    BPM: 13400,
  });
  // Duplicate artist+title (different contentId, set extract suffix) of t1
  const t4 = db.addContent(await makeAudio("galore-extract.wav"), {
    Title: "Galore [Set Extract 04:12-07:00]",
    ArtistID: oklou.ID,
    LabelID: truePanther.ID,
    BPM: 13000,
  });
  // Half-time BPM (85 BPM -> 170 BPM jungle)
  const t5 = db.addContent(await makeAudio("original-nuttah.wav"), {
    Title: "Original Nuttah",
    ArtistID: shyFx.ID,
    BPM: 8500,
  });
  // Unresolved ID track
  const t6 = db.addContent(await makeAudio("unresolved-id.wav"), {
    Title: "ID [Set Extract 15:10-18:20]",
    ArtistID: unknownArtist.ID,
    BPM: 13200,
  });

  const personalFolder = db.createPlaylistFolder("Personal");
  const ukgPlaylist = db.createPlaylist("Sweet UKG Vocals", { parent: personalFolder });
  db.addToPlaylist(ukgPlaylist, t1); // TrackNo 1
  db.addToPlaylist(ukgPlaylist, t2); // TrackNo 2

  const setPlaylist = db.createPlaylist("Club Radio Set 2026");
  db.addToPlaylist(setPlaylist, t1); // already in ukgPlaylist by contentId
  db.addToPlaylist(setPlaylist, t4); // already in ukgPlaylist by normalized artist+title
  db.addToPlaylist(setPlaylist, t3); // new UKG vocal match -> should append at TrackNo 3
  db.addToPlaylist(setPlaylist, t5); // new 85/170 BPM jungle match -> missing local playlist
  db.addToPlaylist(setPlaylist, t6); // unresolved ID -> skipped unless --include-ids

  db.commit();
  db.close();

  const runProfile = (args: string[], expectSuccess = true) =>
    runCli(profileCli, path, args, expectSuccess);
  const runTags = (args: string[], expectSuccess = true) =>
    runCli(tagsCli, path, args, expectSuccess);

  return {
    root,
    path,
    ids: {
      t1: String(t1.ID),
      t2: String(t2.ID),
      t3: String(t3.ID),
      t4: String(t4.ID),
      t5: String(t5.ID),
      t6: String(t6.ID),
      ukgPlaylist: String(ukgPlaylist.ID),
      setPlaylist: String(setPlaylist.ID),
    },
    runProfile,
    runTags,
  };
}

describe("scoring engine & normalizers", () => {
  const jungleProfile: PlaylistProfile = {
    playlistId: "jungle-rollers",
    playlistName: "Jungle Rollers",
    playlistPath: "Personal › Jungle Rollers",
    kind: "personal",
    essence: "Classic and modern amen-break jungle with MC vocals and deep sub-bass.",
    bpmMin: 158,
    bpmMax: 180,
    bpmSweetMin: 165,
    bpmSweetMax: 176,
    preferredTags: {
      genre: { "Jungle/DnB": 1.0, Breaks: 0.5 },
      energy: { High: 1.0, Peak: 0.8 },
      feel: { Tense: 0.9, Playful: 0.6 },
      sound: { Breaky: 1.0, "Bass-heavy": 0.9 },
    },
    sonicMotifs: [
      { motif: "amen-break", weight: 1.0 },
      { motif: "mc-vocals", weight: 0.9 },
      { motif: "sub-bass", weight: 0.8 },
      { motif: "stripped-percussion", weight: 0.3 },
    ],
    discogsStyles: ["Jungle", "Drum n Bass"],
    bandcampTags: ["ragga jungle", "breaks"],
    rymDescriptors: ["energetic", "rhythmic"],
    anchorArtists: ["Shy FX", "Tim Reaper"],
    anchorTracks: [{ artist: "Nia Archives", title: "Baianá", why: "Modern jungle crossover" }],
    boundaryNotes: "No 125 BPM deep house or ambient beatless tracks.",
    autoRoute: true,
    minConfidence: 0.65,
    updatedAt: "2026-12-13T00:00:00.000Z",
  };

  test("normalizes motifs, artist+title keys, and detects unresolved IDs accurately", () => {
    expect(normalizeMotif("Female Vocals")).toBe("female-vocals");
    expect(normalizeMotif("xylophone / harp")).toBe("xylophone-harp");
    expect(normalizeMotif("2-Step")).toBe("2-step");

    expect(normalizeArtistTitleKey("Oklou", "Galore [Set Extract 04:12-07:00]")).toBe(
      normalizeArtistTitleKey("oklou", "Galore!"),
    );

    expect(isUnresolvedTrack("Unknown Artist", "Track 1")).toBe(true);
    expect(isUnresolvedTrack("DJ EZ", "ID [Set Extract 12:34]")).toBe(true);
    expect(isUnresolvedTrack("", "ID")).toBe(true);
    expect(isUnresolvedTrack("Oklou", "Ideal World")).toBe(false);
    expect(isUnresolvedTrack("Four Tet", "Lush [Set Extract 10:00]")).toBe(false);
  });

  test("matches half-time 85 BPM and double-time 170 BPM cleanly and applies soft penalty far outside range", () => {
    const halfTimeJungle = scoreTrackForProfile(
      {
        contentId: "1",
        artist: "Shy FX",
        title: "Original Nuttah",
        bpm: 85,
        tags: [
          { category: "genre", label: "Jungle/DnB", status: "accepted" },
          { category: "energy", label: "High", status: "accepted" },
          { category: "feel", label: "Tense", status: "suggested" },
          { category: "sound", label: "Breaky", status: "accepted" },
        ],
        research: {
          contentId: "1",
          artist: "Shy FX",
          title: "Original Nuttah",
          label: "SOUR",
          releaseYear: 1994,
          discogsGenres: ["Electronic"],
          discogsStyles: ["Jungle"],
          bandcampTags: ["ragga jungle"],
          rymDescriptors: ["energetic"],
          sonicTraits: ["amen-break", "mc-vocals", "sub-bass"],
          summary: "Foundational ragga jungle anthem.",
          sources: ["discogs"],
          updatedAt: "2026-12-13T00:00:00.000Z",
        },
      },
      jungleProfile,
    );

    expect(halfTimeJungle.breakdown.bpm).toBe(15);
    expect(halfTimeJungle.breakdown.motifs).toBe(26);
    expect(halfTimeJungle.breakdown.musicology).toBe(14);
    expect(halfTimeJungle.breakdown.anchor).toBe(10);
    expect(halfTimeJungle.score).toBeGreaterThanOrEqual(95);
    expect(halfTimeJungle.confidence).toBeGreaterThanOrEqual(0.95);
    expect(halfTimeJungle.reasons.some((r) => r.includes("×2 = 170"))).toBe(true);
    expect(halfTimeJungle.reasons.some((r) => r.includes("anchor lineage: Shy FX"))).toBe(true);

    // Double-time 170 BPM matching a halftime 82-88 BPM profile
    const halftimeProfile: PlaylistProfile = {
      ...jungleProfile,
      bpmMin: 78,
      bpmMax: 92,
      bpmSweetMin: 82,
      bpmSweetMax: 88,
    };
    const doubleTimeScore = scoreTrackForProfile(
      { contentId: "2", artist: "Other", title: "Roller", bpm: 170 },
      halftimeProfile,
    );
    expect(doubleTimeScore.breakdown.bpm).toBe(15);
    expect(doubleTimeScore.reasons.some((r) => r.includes("÷2 = 85"))).toBe(true);

    // Outer BPM range gives 8 pts; wildly outside (>18 BPM away on direct, half, and double) gives soft penalty -8
    const outerBpm = scoreTrackForProfile(
      { contentId: "3", artist: "Other", title: "Fast", bpm: 160 },
      jungleProfile,
    );
    expect(outerBpm.breakdown.bpm).toBe(8);

    const farOutside = scoreTrackForProfile(
      {
        contentId: "4",
        artist: "Ambient Artist",
        title: "Drift",
        bpm: 120,
        research: {
          contentId: "4",
          artist: "Ambient Artist",
          title: "Drift",
          label: null,
          releaseYear: 2024,
          discogsGenres: [],
          discogsStyles: [],
          bandcampTags: [],
          rymDescriptors: [],
          sonicTraits: ["stripped-percussion"],
          summary: "",
          sources: [],
          updatedAt: "2026-12-13T00:00:00.000Z",
        },
      },
      jungleProfile,
    );
    expect(farOutside.breakdown.bpm).toBe(-8);
    expect(farOutside.score).toBeLessThan(10);
  });

  test("weighted sonic motifs contribute more than low-weight motifs", () => {
    const highWeight = scoreTrackForProfile(
      {
        contentId: "a",
        artist: "Unknown Newcomer",
        title: "Breakbeat",
        bpm: 170,
        research: {
          contentId: "a",
          artist: "Unknown Newcomer",
          title: "Breakbeat",
          label: null,
          releaseYear: null,
          discogsGenres: [],
          discogsStyles: [],
          bandcampTags: [],
          rymDescriptors: [],
          sonicTraits: ["amen-break", "mc-vocals"],
          summary: "",
          sources: [],
          updatedAt: "2026-12-13T00:00:00.000Z",
        },
      },
      jungleProfile,
    );

    const lowWeight = scoreTrackForProfile(
      {
        contentId: "b",
        artist: "Unknown Newcomer",
        title: "Perc Loop",
        bpm: 170,
        research: {
          contentId: "b",
          artist: "Unknown Newcomer",
          title: "Perc Loop",
          label: null,
          releaseYear: null,
          discogsGenres: [],
          discogsStyles: [],
          bandcampTags: [],
          rymDescriptors: [],
          sonicTraits: ["stripped-percussion"],
          summary: "",
          sources: [],
          updatedAt: "2026-12-13T00:00:00.000Z",
        },
      },
      jungleProfile,
    );

    expect(highWeight.breakdown.motifs).toBeGreaterThan(lowWeight.breakdown.motifs * 4);
    expect(highWeight.score).toBeGreaterThan(lowWeight.score);
  });
});

describe("djbooth profile CLI & durable master.db workflows", () => {
  test("init, batch profile upsert, list/show, and research batch/show work end-to-end", async () => {
    const { root, path, ids, runProfile } = await createFixture();

    // Idempotent init
    const init1 = await runProfile(["init"]);
    expect(init1).toMatchObject({
      initialized: true,
      tables: ["djbooth_playlist_profiles", "djbooth_track_research", "djbooth_playlist_routing"],
      profiles: 0,
      research: 0,
      routings: 0,
    });
    const init2 = await runProfile(["init"]);
    expect(init2.initialized).toBe(true);

    // Batch profiles (mix of camelCase and snake_case inputs)
    const profilesFile = join(root, "profiles.json");
    await writeFile(
      profilesFile,
      JSON.stringify([
        {
          playlistId: ids.ukgPlaylist,
          playlistName: "Sweet UKG Vocals",
          playlistPath: "Personal › Sweet UKG Vocals",
          kind: "personal",
          essence: "Melodic, vocal-led UK garage and dreamy pop-inflected 2-step.",
          bpmMin: 124,
          bpmMax: 140,
          bpmSweetMin: 128,
          bpmSweetMax: 136,
          preferredTags: {
            genre: { UKG: 1.0, "Pop/Indie": 0.6 },
            energy: { Mid: 0.8, High: 0.9 },
            feel: { Playful: 1.0, Warm: 0.8 },
            sound: { Vocal: 1.0, Melodic: 0.9 },
          },
          sonicMotifs: [
            { motif: "Female Vocals", weight: 1.0 },
            { motif: "pop-hooks", weight: 0.9 },
            { motif: "dreamy pads", weight: 0.8 },
          ],
          discogsStyles: ["UK Garage", "2-Step"],
          bandcampTags: ["ukg", "dream pop"],
          rymDescriptors: ["ethereal", "melodic"],
          anchorArtists: ["Oklou", "Burial"],
          anchorTracks: [{ artist: "Oklou", title: "Galore", why: "Blueprint vocal shimmer" }],
          boundaryNotes: "No aggressive tearout dubstep or hard techno.",
          autoRoute: true,
          minConfidence: 0.6,
        },
        {
          playlist_id: "jungle-rollers-remote",
          playlist_name: "Jungle Rollers",
          playlist_path: "Jungle Rollers",
          kind: "personal",
          essence: "Amen-break jungle rollers and classic MC cuts.",
          bpm_min: 158,
          bpm_max: 180,
          bpm_sweet_min: 165,
          bpm_sweet_max: 176,
          preferred_tags: {
            genre: { "Jungle/DnB": 1.0 },
            energy: { High: 1.0 },
          },
          sonic_motifs: [
            { motif: "amen-break", weight: 1.0 },
            { motif: "mc-vocals", weight: 0.9 },
            { motif: "sub-bass", weight: 0.8 },
          ],
          discogs_styles: ["Jungle"],
          bandcamp_tags: ["ragga jungle"],
          anchor_artists: ["Shy FX"],
          auto_route: true,
          min_confidence: 0.6,
        },
        {
          playlistId: ids.setPlaylist,
          playlistName: "Club Radio Set 2026",
          kind: "dj_set",
          essence: "Recorded radio mix spanning UKG and jungle.",
          autoRoute: false,
        },
      ]),
    );

    const batchRes = await runProfile(["batch", profilesFile]);
    expect(batchRes.upserted).toBe(3);

    // List with --kind filter
    const allProfiles = await runProfile(["list"]);
    expect(allProfiles).toHaveLength(3);
    const personalOnly = await runProfile(["list", "--kind", "personal"]);
    expect(personalOnly).toHaveLength(2);
    const setsOnly = await runProfile(["list", "--kind", "dj_set"]);
    expect(setsOnly).toHaveLength(1);

    // Show by ID, name, and path (slash or chevron)
    const byId = await runProfile(["show", ids.ukgPlaylist]);
    expect(byId.playlistName).toBe("Sweet UKG Vocals");
    expect(byId.localPlaylistExists).toBe(true);
    expect(byId.localTrackCount).toBe(2);
    expect(byId.sonicMotifs).toEqual([
      { motif: "female-vocals", weight: 1 },
      { motif: "pop-hooks", weight: 0.9 },
      { motif: "dreamy-pads", weight: 0.8 },
    ]);

    const byName = await runProfile(["show", "Sweet UKG Vocals"]);
    expect(byName.playlistId).toBe(ids.ukgPlaylist);

    const byPath = await runProfile(["show", "Personal/Sweet UKG Vocals"]);
    expect(byPath.playlistId).toBe(ids.ukgPlaylist);

    // Research batch & show
    const researchFile = join(root, "research.json");
    await writeFile(
      researchFile,
      JSON.stringify([
        {
          content_id: ids.t3,
          label: "Hyperdub",
          release_year: 2022,
          discogs_genres: ["Electronic"],
          discogs_styles: ["UK Garage", "2-Step"],
          bandcamp_tags: ["ukg", "club"],
          rym_descriptors: ["playful", "melodic"],
          sonic_traits: ["Female Vocals", "pop-hooks", "dreamy pads"],
          summary: "Pitch-shifted vocal UKG earworm.",
          sources: ["https://discogs.com/example"],
        },
      ]),
    );
    const researchBatchRes = await runProfile(["research-batch", researchFile]);
    expect(researchBatchRes).toEqual({ upserted: 1, contentIds: [ids.t3] });

    // Backfilled artist & title from djmdContent and normalized sonic_traits
    const shownById = await runProfile(["research-show", ids.t3]);
    expect(shownById.artist).toBe("Two Shell");
    expect(shownById.title).toBe("Home");
    expect(shownById.research.sonicTraits).toEqual(["female-vocals", "pop-hooks", "dreamy-pads"]);

    const shownBySearch = await runProfile(["research-show", "Home"]);
    expect(shownBySearch.contentId).toBe(ids.t3);

    // Verify no sidecar files were created outside master.db and test json files
    const db = new MasterDatabase({ path, readonly: true });
    expect(db.hasTable("djbooth_playlist_profiles")).toBe(true);
    expect(db.hasTable("djbooth_track_research")).toBe(true);
    expect(db.hasTable("djbooth_playlist_routing")).toBe(true);
    db.close();
  }, 20_000);

  test("match --apply appends strictly to bottom without duplicating by ID or artist+title, records missing-local proposals, and supports --create-missing", async () => {
    const { root, path, ids, runProfile, runTags } = await createFixture();

    await runTags(["init"]);
    await runProfile(["init"]);

    // Assign controlled tags to tracks
    const tagBatchFile = join(root, "tags.json");
    await writeFile(
      tagBatchFile,
      JSON.stringify([
        { track: ids.t1, category: "genre", tag: "UKG", status: "accepted", evidence: "oklou" },
        { track: ids.t1, category: "energy", tag: "Mid", status: "accepted", evidence: "oklou" },
        { track: ids.t1, category: "feel", tag: "Warm", status: "accepted", evidence: "oklou" },
        { track: ids.t1, category: "sound", tag: "Vocal", status: "accepted", evidence: "oklou" },

        { track: ids.t4, category: "genre", tag: "UKG", status: "accepted", evidence: "extract" },
        { track: ids.t4, category: "energy", tag: "Mid", status: "accepted", evidence: "extract" },
        { track: ids.t4, category: "feel", tag: "Warm", status: "accepted", evidence: "extract" },
        { track: ids.t4, category: "sound", tag: "Vocal", status: "accepted", evidence: "extract" },

        { track: ids.t3, category: "genre", tag: "UKG", status: "accepted", evidence: "2-step" },
        { track: ids.t3, category: "energy", tag: "High", status: "accepted", evidence: "club" },
        { track: ids.t3, category: "feel", tag: "Playful", status: "suggested", evidence: "hooks" },
        { track: ids.t3, category: "sound", tag: "Vocal", status: "accepted", evidence: "chopped" },

        {
          track: ids.t5,
          category: "genre",
          tag: "Jungle/DnB",
          status: "accepted",
          evidence: "amen",
        },
        { track: ids.t5, category: "energy", tag: "High", status: "accepted", evidence: "peak" },
        { track: ids.t5, category: "sound", tag: "Breaky", status: "accepted", evidence: "amen" },

        { track: ids.t6, category: "genre", tag: "UKG", status: "suggested", evidence: "id" },
        { track: ids.t6, category: "energy", tag: "High", status: "suggested", evidence: "id" },
        { track: ids.t6, category: "feel", tag: "Playful", status: "suggested", evidence: "id" },
        { track: ids.t6, category: "sound", tag: "Vocal", status: "suggested", evidence: "id" },
      ]),
    );
    await runTags(["batch", tagBatchFile]);

    const profilesFile = join(root, "profiles.json");
    await writeFile(
      profilesFile,
      JSON.stringify([
        {
          playlistId: ids.ukgPlaylist,
          playlistName: "Sweet UKG Vocals",
          playlistPath: "Personal › Sweet UKG Vocals",
          kind: "personal",
          essence: "Vocal UKG and melodic 2-step.",
          bpmMin: 124,
          bpmMax: 140,
          bpmSweetMin: 128,
          bpmSweetMax: 136,
          preferredTags: {
            genre: { UKG: 1.0 },
            energy: { Mid: 0.8, High: 1.0 },
            feel: { Playful: 1.0, Warm: 0.9 },
            sound: { Vocal: 1.0 },
          },
          sonicMotifs: [
            { motif: "female-vocals", weight: 1.0 },
            { motif: "pop-hooks", weight: 0.9 },
            { motif: "dreamy-pads", weight: 0.7 },
          ],
          discogsStyles: ["UK Garage", "2-Step"],
          bandcampTags: ["ukg"],
          anchorArtists: ["Oklou"],
          autoRoute: true,
          minConfidence: 0.6,
        },
        {
          playlistId: "jungle-rollers-remote",
          playlistName: "Jungle Rollers",
          playlistPath: "Jungle Rollers",
          kind: "personal",
          essence: "Classic amen-break jungle with MC vocals.",
          bpmMin: 158,
          bpmMax: 180,
          bpmSweetMin: 165,
          bpmSweetMax: 176,
          preferredTags: {
            genre: { "Jungle/DnB": 1.0 },
            energy: { High: 1.0 },
            sound: { Breaky: 1.0 },
          },
          sonicMotifs: [
            { motif: "amen-break", weight: 1.0 },
            { motif: "mc-vocals", weight: 0.9 },
          ],
          discogsStyles: ["Jungle"],
          anchorArtists: ["Shy FX"],
          autoRoute: true,
          minConfidence: 0.6,
        },
      ]),
    );
    await runProfile(["batch", profilesFile]);

    const researchFile = join(root, "research.json");
    await writeFile(
      researchFile,
      JSON.stringify([
        {
          contentId: ids.t1,
          discogsStyles: ["UK Garage", "2-Step"],
          sonicTraits: ["female-vocals", "pop-hooks", "dreamy-pads"],
        },
        {
          contentId: ids.t4,
          discogsStyles: ["UK Garage", "2-Step"],
          sonicTraits: ["female-vocals", "pop-hooks", "dreamy-pads"],
        },
        {
          contentId: ids.t3,
          discogsStyles: ["UK Garage", "2-Step"],
          bandcampTags: ["ukg"],
          sonicTraits: ["female-vocals", "pop-hooks"],
        },
        {
          contentId: ids.t5,
          discogsStyles: ["Jungle"],
          sonicTraits: ["amen-break", "mc-vocals"],
        },
        {
          contentId: ids.t6,
          discogsStyles: ["UK Garage", "2-Step"],
          bandcampTags: ["ukg"],
          sonicTraits: ["female-vocals", "pop-hooks", "dreamy-pads"],
        },
      ]),
    );
    await runProfile(["research-batch", researchFile]);

    // 1. Dry-run match: skips t6 (unresolved), skips t1 (ID dup) and t4 (artist+title dup), proposes t3 & t5
    const dryRun = await runProfile(["match", "--playlist", "Club Radio Set 2026"]);
    expect(dryRun.dryRun).toBe(true);
    expect(dryRun.skippedUnresolved).toBe(1);
    expect(dryRun.skippedAlreadyInTarget).toBe(2);
    expect(dryRun.applied).toBe(0);
    expect(dryRun.proposed).toBe(2);
    expect(dryRun.matches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          contentId: ids.t3,
          targetPlaylistId: ids.ukgPlaylist,
          targetMissingLocally: false,
          status: "proposed",
        }),
        expect.objectContaining({
          contentId: ids.t5,
          targetPlaylistId: "jungle-rollers-remote",
          targetMissingLocally: true,
          status: "proposed",
        }),
      ]),
    );

    // 2. Apply WITHOUT --create-missing: appends t3 strictly to bottom (TrackNo 3), proposes t5 in routing table
    const applied = await runProfile(["match", "--playlist", "Club Radio Set 2026", "--apply"]);
    expect(applied.dryRun).toBe(false);
    expect(applied.applied).toBe(1);
    expect(applied.proposed).toBe(1);
    expect(applied.createdPlaylists).toEqual([]);

    const dbAfterApply = new MasterDatabase({ path, readonly: true });
    const ukgTracks = dbAfterApply.getPlaylistTracks(ids.ukgPlaylist);
    expect(ukgTracks.map((t) => ({ id: t.contentId, pos: t.position }))).toEqual([
      { id: ids.t1, pos: 1 },
      { id: ids.t2, pos: 2 },
      { id: ids.t3, pos: 3 },
    ]);
    const routingRows = dbAfterApply.selectRawRows<{
      content_id: string;
      target_playlist_id: string;
      status: string;
      applied_at: string | null;
    }>(
      "SELECT content_id, target_playlist_id, status, applied_at FROM djbooth_playlist_routing ORDER BY content_id",
    );
    expect(routingRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          content_id: ids.t3,
          target_playlist_id: ids.ukgPlaylist,
          status: "applied",
        }),
        expect.objectContaining({
          content_id: ids.t5,
          target_playlist_id: "jungle-rollers-remote",
          status: "proposed",
          applied_at: null,
        }),
      ]),
    );
    expect(routingRows.find((r) => r.content_id === ids.t3)?.applied_at).not.toBeNull();
    dbAfterApply.close();

    // 3. Apply WITH --create-missing: creates "Jungle Rollers" under root, appends t5, upgrades routing row to applied
    const created = await runProfile([
      "match",
      "--playlist",
      "Club Radio Set 2026",
      "--apply",
      "--create-missing",
    ]);
    expect(created.applied).toBe(1);
    expect(created.proposed).toBe(0);
    expect(created.createdPlaylists).toHaveLength(1);
    expect(created.createdPlaylists[0].name).toBe("Jungle Rollers");

    const newPlaylistId = created.createdPlaylists[0].localPlaylistId;
    const dbAfterCreate = new MasterDatabase({ path, readonly: true });
    const jungleTracks = dbAfterCreate.getPlaylistTracks(newPlaylistId);
    expect(jungleTracks.map((t) => ({ id: t.contentId, pos: t.position }))).toEqual([
      { id: ids.t5, pos: 1 },
    ]);
    const t5Routing = dbAfterCreate.selectRawRows<{ status: string; applied_at: string | null }>(
      "SELECT status, applied_at FROM djbooth_playlist_routing WHERE content_id = ? AND target_playlist_id = ?",
      [ids.t5, "jungle-rollers-remote"],
    )[0];
    expect(t5Routing?.status).toBe("applied");
    expect(t5Routing?.applied_at).not.toBeNull();
    dbAfterCreate.close();

    // 4. Re-running match --apply is completely idempotent (0 new additions, 0 duplicates)
    const rerun = await runProfile([
      "match",
      "--playlist",
      "Club Radio Set 2026",
      "--apply",
      "--create-missing",
    ]);
    expect(rerun.applied).toBe(0);
    expect(rerun.proposed).toBe(0);
    expect(rerun.createdPlaylists).toEqual([]);
    expect(rerun.skippedAlreadyInTarget).toBe(4); // t1, t4, t3 in UKG + t5 in Jungle Rollers

    // 5. --include-ids allows unresolved ID track t6 to be scored
    const withIds = await runProfile([
      "match",
      "--playlist",
      "Club Radio Set 2026",
      "--include-ids",
    ]);
    expect(withIds.skippedUnresolved).toBe(0);
    expect(withIds.matches.some((m: { contentId: string }) => m.contentId === ids.t6)).toBe(true);
  }, 20_000);

  test("connections surfaces shared motifs, Discogs/Bandcamp descriptors, shared artists/labels, and playlist bridges", async () => {
    const { root, ids, runProfile } = await createFixture();
    await runProfile(["init"]);

    const profilesFile = join(root, "profiles.json");
    await writeFile(
      profilesFile,
      JSON.stringify([
        {
          playlistId: ids.ukgPlaylist,
          playlistName: "Sweet UKG Vocals",
          playlistPath: "Personal › Sweet UKG Vocals",
          kind: "personal",
          essence: "Vocal UKG and dreamy 2-step.",
          sonicMotifs: [
            { motif: "female-vocals", weight: 1.0 },
            { motif: "sub-bass", weight: 0.7 },
          ],
          discogsStyles: ["UK Garage", "2-Step"],
          bandcampTags: ["ukg"],
          anchorArtists: ["Burial"],
        },
        {
          playlistId: ids.setPlaylist,
          playlistName: "Club Radio Set 2026",
          playlistPath: "Club Radio Set 2026",
          kind: "dj_set",
          essence: "Club radio mix bridging UKG and jungle.",
          sonicMotifs: [
            { motif: "sub-bass", weight: 0.9 },
            { motif: "amen-break", weight: 0.8 },
          ],
          discogsStyles: ["UK Garage", "Jungle"],
          bandcampTags: ["ukg"],
          anchorArtists: ["Burial"],
        },
      ]),
    );
    await runProfile(["batch", profilesFile]);

    const researchFile = join(root, "research.json");
    await writeFile(
      researchFile,
      JSON.stringify([
        {
          contentId: ids.t1,
          label: "True Panther",
          discogsStyles: ["UK Garage", "Alt-Pop"],
          bandcampTags: ["dream pop", "ukg"],
          sonicTraits: ["female-vocals", "dreamy-pads"],
        },
        {
          contentId: ids.t2,
          label: "Hyperdub",
          discogsStyles: ["UK Garage", "Dubstep"],
          bandcampTags: ["ukg"],
          sonicTraits: ["female-vocals", "sub-bass"],
        },
        {
          contentId: ids.t3,
          label: "Hyperdub",
          discogsStyles: ["UK Garage", "2-Step"],
          bandcampTags: ["ukg"],
          sonicTraits: ["female-vocals", "pop-hooks"],
        },
        {
          contentId: ids.t5,
          label: "SOUR",
          discogsStyles: ["Jungle"],
          bandcampTags: ["ragga jungle"],
          sonicTraits: ["amen-break", "sub-bass"],
        },
      ]),
    );
    await runProfile(["research-batch", researchFile]);

    // Library-wide throughlines
    const all = await runProfile(["connections"]);
    expect(all.sharedMotifs.map((m: { motif: string }) => m.motif)).toEqual(
      expect.arrayContaining(["female-vocals", "sub-bass"]),
    );
    expect(all.sharedStylesAndTags.map((s: { normalized: string }) => s.normalized)).toEqual(
      expect.arrayContaining(["uk-garage", "ukg"]),
    );
    expect(all.sharedArtistsAndLabels.labels.map((l: { label: string }) => l.label)).toContain(
      "Hyperdub",
    );
    // t1 is in both "Sweet UKG Vocals" and "Club Radio Set 2026"
    expect(all.playlistBridges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          contentId: ids.t1,
          artist: "Oklou",
          title: "Galore",
          playlistCount: 2,
        }),
      ]),
    );
    expect(all.profileConnections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sharedMotifs: ["sub-bass"],
          sharedAnchors: ["Burial"],
        }),
      ]),
    );

    // Track-focused connections
    const forBurial = await runProfile(["connections", "--track", ids.t2]);
    expect(forBurial.scope.track.contentId).toBe(ids.t2);
    expect(forBurial.relatedTracks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          contentId: ids.t3,
          sameLabel: true,
          sharedMotifs: ["female-vocals"],
        }),
      ]),
    );

    // Motif-focused connections (case/punctuation insensitive)
    const forMotif = await runProfile(["connections", "--motif", "Female Vocals"]);
    expect(forMotif.scope.motif).toBe("female-vocals");
    expect(forMotif.sharedMotifs).toHaveLength(1);
    expect(forMotif.sharedMotifs[0].trackCount).toBe(3);

    // Playlist-focused connections
    const forPlaylist = await runProfile([
      "connections",
      "--playlist",
      "Personal/Sweet UKG Vocals",
    ]);
    expect(forPlaylist.scope.playlist.id).toBe(ids.ukgPlaylist);
    expect(
      forPlaylist.playlistBridges.some((b: { contentId: string }) => b.contentId === ids.t1),
    ).toBe(true);
  }, 20_000);

  test("profile CLI is wired into root CLI, direct dispatch, and MCP tool filter", async () => {
    expect(canDispatchDirectly(["profile", "list"])).toBe(true);
    expect(DJBOOTH_MCP_TOOL_FILTER.include).toContain("profile_*");

    let output = "";
    await createDjBoothCli().serve(["--llms-full", "--format", "json"], {
      env: {},
      stdout: (text) => {
        output += text;
      },
      exit: () => {},
    });
    const manifest = JSON.parse(output) as { commands: Array<{ name: string }> };
    const names = manifest.commands.map((c) => c.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "profile init",
        "profile list",
        "profile show",
        "profile batch",
        "profile research-batch",
        "profile research-show",
        "profile match",
        "profile connections",
      ]),
    );
  });
});
