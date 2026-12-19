import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MasterDatabase } from "@gakonst/rekordbox/masterdb";
import { afterEach, expect, test } from "vitest";

import { tagsCli } from "../src/tags.js";
import { scanLibraryQuality, type AudioProbeResult } from "../src/quality.js";
import {
  buildSearchQueries,
  matchSoulseekUpgradeCandidate,
  rankUpgradeCandidates,
  replaceBandcampTrack,
  upgradeLibraryQuality,
  type SoulseekSearchResultLike,
  type SoulseekUpgradeClient,
} from "../src/quality-upgrade.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("matches CDJ-native lossless/320k candidates while rejecting remixes, wrong durations, and non-CDJ formats", () => {
  const peer: SoulseekSearchResultLike = {
    username: "vinyl_dealer",
    freeUploadSlots: true,
    uploadSpeed: 5_000_000,
    queueLength: 0,
    files: [
      {
        filename: "music\\Daphni\\hav u a sec\\03 Forward.flac",
        size: BigInt(22_000_000),
        attributes: { length: 185, sampleRate: 44100, bitDepth: 16 },
      },
      {
        filename: "music\\Daphni\\03 Forward (Random DJ Remix).flac",
        size: BigInt(25_000_000),
        attributes: { length: 240, sampleRate: 44100, bitDepth: 16 },
      },
      {
        filename: "music\\Daphni\\03 Forward.ogg",
        size: BigInt(8_000_000),
        attributes: { length: 185, bitrate: 320 },
      },
      {
        filename: "music\\Daphni\\03 Forward.mp3",
        size: BigInt(7_400_000),
        attributes: { length: 185, bitrate: 320 },
      },
      {
        filename: "music\\Daphni\\03 Forward.mp3",
        size: BigInt(2_800_000),
        attributes: { length: 185, bitrate: 128 },
      },
      {
        filename: "music\\Daphni\\03 Forward.flac",
        size: BigInt(4_000_000),
        attributes: { length: 30, sampleRate: 44100, bitDepth: 16 },
      },
    ],
  };

  const target = {
    artist: "Daphni",
    title: "Forward",
    currentTier: "streaming" as const,
    currentDurationSeconds: 182,
    isSetExtract: false,
  };

  // Remix, OGG, 128k MP3, and 30s stub must all be rejected
  expect(matchSoulseekUpgradeCandidate(target, peer, peer.files[1]!)).toBeNull();
  expect(matchSoulseekUpgradeCandidate(target, peer, peer.files[2]!)).toBeNull();
  expect(matchSoulseekUpgradeCandidate(target, peer, peer.files[4]!)).toBeNull();
  expect(matchSoulseekUpgradeCandidate(target, peer, peer.files[5]!)).toBeNull();

  // Lossless FLAC outranks 320k MP3
  const flac = matchSoulseekUpgradeCandidate(target, peer, peer.files[0]!);
  const mp3 = matchSoulseekUpgradeCandidate(target, peer, peer.files[3]!);
  expect(flac?.estimatedTier).toBe("lossless");
  expect(mp3?.estimatedTier).toBe("high");
  expect(flac!.rankScore).toBeGreaterThan(mp3!.rankScore);

  // When a specific remix is requested, require the remixer name
  const remixTarget = {
    artist: "Air",
    title: "Sexy Boy (Vegyn Remix) [Set Extract]",
    currentTier: "excerpt" as const,
    currentDurationSeconds: 150,
    isSetExtract: true,
  };
  const wrongRemix = matchSoulseekUpgradeCandidate(remixTarget, peer, {
    filename: "music\\Air\\Sexy Boy (Etienne de Crecy Remix).flac",
    size: BigInt(30_000_000),
    attributes: { length: 300 },
  });
  const rightRemix = matchSoulseekUpgradeCandidate(remixTarget, peer, {
    filename: "music\\Air\\Sexy Boy (Vegyn Remix).flac",
    size: BigInt(30_000_000),
    attributes: { length: 300 },
  });
  expect(wrongRemix).toBeNull();
  expect(rightRemix?.estimatedTier).toBe("lossless");

  expect(buildSearchQueries("Unknown", "ID @ 00:19:30")).toEqual([]);
});

async function upgradeFixture() {
  const root = await mkdtemp(join(tmpdir(), "djbooth-upgrade-"));
  roots.push(root);
  const dbPath = join(root, "master.db");
  const audio1 = join(root, "Forward.m4a");
  const audio2 = join(root, "CustomCued.m4a");
  await writeFile(audio1, "aac-rip-1");
  await writeFile(audio2, "aac-rip-2");

  const db = MasterDatabase.createManaged(dbPath);
  const artist = db.addArtist("Daphni");
  const id1 = String(
    db.addContent(audio1, {
      Title: "Forward",
      ArtistID: artist.ID,
      Length: 182,
      Commnt:
        "[tracks-ts]\nSet: Ben UFO\nAcquisition: ytdlp individual\nMedia source: https://youtu.be/abc",
    }).ID,
  );
  const id2 = String(
    db.addContent(audio2, {
      Title: "CustomCued",
      ArtistID: artist.ID,
      Length: 200,
      Commnt: "[tracks-ts]\nAcquisition: ytdlp individual",
    }).ID,
  );
  // Add an auto cue to id1 and a user custom cue to id2
  db.executeSql(
    `INSERT INTO djmdCue (ID, ContentID, Kind, InMsec, OutMsec, Comment, rb_local_deleted)
     VALUES ('c1', ?, 1, 10000, 0, 'Intro (auto)', 0),
            ('c2', ?, 1, 20000, 30000, 'Drop hot cue', 0)`,
    [id1, id2],
  );
  db.commit();
  db.close();

  const prober = async (filePath: string): Promise<AudioProbeResult | null> => {
    const s = await stat(filePath);
    if (filePath.endsWith(".flac")) {
      return {
        codec: "flac",
        container: "flac",
        bitrateKbps: 900,
        sampleRate: 44100,
        bitDepth: 16,
        channels: 2,
        durationSeconds: 185,
        isLossless: true,
        fileSize: s.size,
        fileMtimeMs: Math.round(s.mtimeMs),
      };
    }
    return {
      codec: "aac",
      container: "m4a",
      bitrateKbps: 128,
      sampleRate: 44100,
      bitDepth: null,
      channels: 2,
      durationSeconds: 182,
      isLossless: false,
      fileSize: s.size,
      fileMtimeMs: Math.round(s.mtimeMs),
    };
  };

  await scanLibraryQuality({ path: dbPath, prober });

  const fakeClient: SoulseekUpgradeClient = {
    async search(query) {
      if (query.toLowerCase().includes("forward")) {
        return [
          {
            username: "peer_reject",
            freeUploadSlots: true,
            uploadSpeed: 9_000_000,
            queueLength: 0,
            files: [
              {
                filename: "music\\Daphni\\03 Forward.flac",
                size: BigInt(15_000_000),
                attributes: { length: 185, sampleRate: 44100, bitDepth: 16 },
              },
            ],
          },
          {
            username: "peer_ok",
            freeUploadSlots: true,
            uploadSpeed: 5_000_000,
            queueLength: 0,
            files: [
              {
                filename: "music\\Daphni\\03 Forward.flac",
                size: BigInt(15_000_000),
                attributes: { length: 185, sampleRate: 44100, bitDepth: 16 },
              },
            ],
          },
        ];
      }
      if (query.toLowerCase().includes("customcued")) {
        return [
          {
            username: "peer_ok",
            freeUploadSlots: true,
            uploadSpeed: 5_000_000,
            queueLength: 0,
            files: [
              {
                filename: "music\\Daphni\\CustomCued.flac",
                size: BigInt(18_000_000),
                attributes: { length: 200, sampleRate: 44100, bitDepth: 16 },
              },
            ],
          },
        ];
      }
      return [];
    },
    async download(username, _filename, destination) {
      if (username === "peer_reject") throw new Error("Connection closed");
      await writeFile(destination, "real-flac-bytes-for-test");
      return { path: destination, size: BigInt(24), received: BigInt(24), username };
    },
  };

  const analysisFixture = (p: string): Buffer => {
    const encoded = Buffer.from(p, "utf16le");
    encoded.swap16();
    const content = Buffer.alloc(4 + encoded.length + 2);
    content.writeUInt32BE(encoded.length + 2, 0);
    encoded.copy(content, 4);
    const tag = Buffer.alloc(12 + content.length);
    tag.write("PPTH", 0, "ascii");
    tag.writeUInt32BE(16, 4);
    tag.writeUInt32BE(tag.length, 8);
    content.copy(tag, 12);
    const header = Buffer.alloc(28);
    header.write("PMAI", 0, "ascii");
    header.writeUInt32BE(28, 4);
    header.writeUInt32BE(header.length + tag.length, 8);
    return Buffer.concat([header, tag]);
  };
  const fakeAnalyzer = async (audioPath: string, outputDirectory: string) => {
    await mkdir(outputDirectory, { recursive: true });
    const outputs: Array<[string, number]> = [];
    for (const ext of ["DAT", "EXT", "2EX"] as const) {
      const buf = analysisFixture(audioPath);
      const outPath = join(outputDirectory, `ANLZ0000.${ext}`);
      await writeFile(outPath, buf);
      outputs.push([outPath, buf.length]);
    }
    const s = await stat(audioPath);
    await writeFile(
      join(outputDirectory, "analysis.json"),
      JSON.stringify({
        analyzePath: join(outputDirectory, "ANLZ0000.DAT"),
        audioPath,
        backend: "test",
        binary: "/test/rekordbox-analyzer",
        callbackError: null,
        callbackStatus: 0,
        contentId: 1,
        nativeLog: join(outputDirectory, "rehost-native.log"),
        outputs,
        source: { mtimeMs: s.mtimeMs, path: audioPath, size: s.size },
        startResult: 0,
        summary: { beat_grid: null, files: [], key: "Bm", key_source: "test", tempo_bpm: 128.0 },
        summaryPath: join(outputDirectory, "analysis.json"),
        timings: {
          analyzeStartMs: 0,
          backendMs: 0,
          completionMs: 0,
          loadMs: 0,
          outputPrepareMs: 0,
          summarizeMs: 0,
          totalMs: 0,
        },
      }),
    );
  };

  return { root, dbPath, audio1, audio2, id1, id2, fakeClient, prober, fakeAnalyzer };
}

test("Bandcamp offsets shift memory and hot cues, including auto cues and loop ends, in both storage representations", async () => {
  const { root, dbPath, id2, fakeAnalyzer } = await upgradeFixture();
  const db = new MasterDatabase({ path: dbPath, readonly: false });
  db.executeSql(
    "UPDATE djmdCue SET ContentID = ?, Kind = 0, InMsec = 50, OutMsec = -1 WHERE ID = 'c1'",
    [id2],
  );
  db.commit();
  db.close();
  const file = join(root, "purchase.flac");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "anullsrc=d=200", file]);
  const result = await replaceBandcampTrack({
    path: dbPath,
    contentId: id2,
    file,
    url: "https://artist.bandcamp.com/track/custom-cued",
    analyzer: fakeAnalyzer,
    cueOffsetMs: -154,
  });
  expect(result.cueOffsetMs).toBe(-154);
  const check = new MasterDatabase({ path: dbPath, readonly: true });
  try {
    const expected = [
      { ID: "c1", Kind: 0, InMsec: 0, InFrame: 0, OutMsec: -1, Comment: "Intro (auto)" },
      { ID: "c2", Kind: 1, InMsec: 19846, InFrame: 2976, OutMsec: 29846, OutFrame: 4476 },
    ];
    expect(
      check.selectRawRows("SELECT * FROM djmdCue WHERE ContentID = ? ORDER BY ID", [id2]),
    ).toMatchObject(expected);
    const mirror = check.selectRawRows<{ Cues: string }>(
      "SELECT Cues FROM contentCue WHERE ContentID = ?",
      [id2],
    )[0]!;
    expect(JSON.parse(mirror.Cues)).toMatchObject(expected);
  } finally {
    check.close();
  }
});

test("replaces only the requested ID with a purchased FLAC and keeps both kinds of cues and library links", async () => {
  const { root, dbPath, audio1, audio2, id1, id2, fakeAnalyzer } = await upgradeFixture();
  await tagsCli.serve(["init", "--path", dbPath], { stdout: () => {} });
  const db = new MasterDatabase({ path: dbPath, readonly: false });
  db.addToPlaylist(db.createPlaylist("Test"), id2);
  db.executeSql(
    "INSERT INTO djbooth_track_tags VALUES (?, 'sound:bass-heavy', 'accepted', 'fixture')",
    [id2],
  );
  db.executeSql("UPDATE djmdCue SET ContentID = ? WHERE ID = 'c1'", [id2]);
  db.commit();
  const links = (database: MasterDatabase) => [
    database.selectRawRows("SELECT * FROM djmdCue WHERE ContentID = ? ORDER BY ID", [id2]),
    database.selectRawRows("SELECT * FROM djmdSongPlaylist WHERE ContentID = ?", [id2]),
    database.selectRawRows("SELECT * FROM djbooth_track_tags WHERE content_id = ?", [id2]),
  ];
  const before = links(db);
  db.close();
  const originalAnalysis = join(root, "CustomCued.rekordbox");
  await mkdir(originalAnalysis);
  await writeFile(join(originalAnalysis, "analysis.json"), "original");
  const file = join(root, "purchase.flac");
  const url = "https://artist.bandcamp.com/track/custom-cued";
  const options = { path: dbPath, contentId: id2, file, url, analyzer: fakeAnalyzer };
  await expect(replaceBandcampTrack({ ...options, url: `${url}?token=private` })).rejects.toThrow(
    /public HTTPS/,
  );
  await expect(replaceBandcampTrack({ ...options, contentId: "CustomCued" })).rejects.toThrow(
    /No active content/,
  );
  const silence = ["-v", "error", "-y", "-f", "lavfi", "-i"];
  execFileSync("ffmpeg", [...silence, "anullsrc=d=1", "-f", "wav", file]);
  await expect(replaceBandcampTrack(options)).rejects.toThrow(/codec/);
  execFileSync("ffmpeg", [...silence, "anullsrc=d=200", file]);
  await expect(replaceBandcampTrack({ ...options, contentId: id1 })).rejects.toThrow(
    /Duration mismatch/,
  );
  const result = await replaceBandcampTrack(options);
  expect(await readFile(result.filePath)).toEqual(await readFile(file));
  expect(await readFile(audio2, "utf8")).toBe("aac-rip-2");
  expect(await readFile(join(originalAnalysis, "analysis.json"), "utf8")).toBe("original");
  const check = new MasterDatabase({ path: dbPath, readonly: true });
  try {
    expect(links(check)).toEqual(before);
    expect(check.selectRawRows("SELECT FolderPath FROM djmdContent WHERE ID = ?", [id1])).toEqual([
      { FolderPath: audio1 },
    ]);
    expect(
      check.selectRawRows(
        "SELECT FolderPath, FileType, Commnt, AnalysisDataPath FROM djmdContent WHERE ID = ?",
        [id2],
      )[0],
    ).toMatchObject({
      FolderPath: result.filePath,
      FileType: 5,
      Commnt: expect.stringContaining(`Media source: ${url}`),
      AnalysisDataPath: expect.stringContaining("ANLZ0000.DAT"),
    });
    expect(
      check.selectRawRows("SELECT * FROM djbooth_track_quality WHERE content_id = ?", [id2])[0],
    ).toMatchObject({
      acquisition_source: "bandcamp",
      source_url: url,
      purchase_url: url,
      codec: "flac",
      quality_tier: "lossless",
      upgraded_from: expect.stringContaining("streaming"),
    });
  } finally {
    check.close();
  }
});

test("skips custom cues without verifier, shifts custom cues when verifier approves offset, and updates master.db cleanly", async () => {
  const { root, dbPath, audio1, id2, fakeClient, prober, fakeAnalyzer } = await upgradeFixture();
  // Run 1: without verifier, id1 upgrades (failing over from peer_reject to peer_ok), id2 skips due to custom cues
  const run1 = await upgradeLibraryQuality({
    path: dbPath,
    client: fakeClient,
    prober,
    analyzer: fakeAnalyzer,
  });

  expect(run1.upgraded).toBe(1);
  expect(run1.skippedCustomCues).toBe(1);
  expect(run1.scoreBefore).toBe(40);
  expect(run1.scoreAfter).toBe(70);
  // Originals are preserved on disk by default
  expect(existsSync(audio1)).toBe(true);
  expect(existsSync(join(root, "Forward.flac"))).toBe(true);

  // Run 2: with alignment verifier returning -50ms offset, id2 upgrades and shifts custom cue accurately
  const run2 = await upgradeLibraryQuality({
    path: dbPath,
    client: fakeClient,
    prober,
    analyzer: fakeAnalyzer,
    verifyReplacement: async () => ({ accepted: true, cueOffsetMs: -50, note: "corr=0.99" }),
  });

  expect(run2.upgraded).toBe(1);
  expect(run2.scoreAfter).toBe(100);

  const checkDb = new MasterDatabase({ path: dbPath, readonly: true });
  const shiftedCue = checkDb.selectRawRows<{ InMsec: number; OutMsec: number }>(
    "SELECT InMsec, OutMsec FROM djmdCue WHERE ID = 'c2'",
  )[0];
  expect(shiftedCue).toEqual({ InMsec: 19950, OutMsec: 29950 });
  const clearedAuto = checkDb.selectRawRows("SELECT ID FROM djmdCue WHERE ID = 'c1'");
  expect(clearedAuto).toHaveLength(0);
  const qRow = checkDb.selectRawRows<{ upgraded_from: string; upgrade_note: string }>(
    "SELECT upgraded_from, upgrade_note FROM djbooth_track_quality WHERE content_id = ?",
    [id2],
  )[0];
  expect(qRow?.upgraded_from).toContain("streaming");
  expect(qRow?.upgrade_note).toContain("corr=0.99");
  checkDb.close();
});

test("deduplicates ranked candidates by peer so retries fan out across uploaders", () => {
  const results: SoulseekSearchResultLike[] = [
    {
      username: "same_peer",
      freeUploadSlots: true,
      uploadSpeed: 5_000_000,
      queueLength: 0,
      files: [
        {
          filename: "a\\Daphni - Forward.flac",
          size: BigInt(15_000_000),
          attributes: { length: 185 },
        },
        {
          filename: "b\\Daphni - Forward.wav",
          size: BigInt(30_000_000),
          attributes: { length: 185 },
        },
      ],
    },
    {
      username: "second_peer",
      freeUploadSlots: true,
      uploadSpeed: 2_000_000,
      queueLength: 0,
      files: [
        {
          filename: "c\\Daphni - Forward.flac",
          size: BigInt(15_000_000),
          attributes: { length: 185 },
        },
      ],
    },
  ];
  const ranked = rankUpgradeCandidates(
    {
      artist: "Daphni",
      title: "Forward",
      currentTier: "streaming",
      currentDurationSeconds: 182,
      isSetExtract: false,
    },
    results,
  );
  expect(ranked.map((r) => r.username)).toEqual(["same_peer", "second_peer"]);
});
