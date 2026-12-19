import { execFileSync } from "node:child_process";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MasterDatabase } from "@gakonst/rekordbox/masterdb";
import { afterEach, expect, test } from "vitest";

import {
  classifyQuality,
  classifyQuietTrack,
  LibraryQuality,
  parseProvenance,
  qualityCli,
  recordTrackProvenance,
  scanLibraryQuality,
  type AudioProbeResult,
} from "../src/quality.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("playlist loudness reuses unchanged files and upgrades legacy measurements", async () => {
  const root = await mkdtemp(join(tmpdir(), "djbooth-ebur128-"));
  roots.push(root);
  const path = join(root, "master.db");
  const audio = join(root, "tone.wav");
  const tone = (seconds: number) =>
    execFileSync("ffmpeg", [
      "-y",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=1000:duration=${seconds}`,
      audio,
    ]);
  tone(2);
  const db = MasterDatabase.createManaged(path);
  const id = String(db.addContent(audio, { Title: "Tone" }).ID);
  db.addToPlaylist(db.createPlaylist("Test"), id);
  db.executeSql(`CREATE TABLE djbooth_track_loudness (content_id TEXT PRIMARY KEY, integrated_lufs REAL,
    true_peak_dbtp REAL, range_lu REAL, error TEXT, measured_at TEXT NOT NULL)`);
  db.commit();
  db.close();
  const scan = () => scanLibraryQuality({ path, playlist: "Test" });
  expect(await scan()).toMatchObject({ loudnessMeasured: 1, loudnessFailed: 0 });
  const saved = new MasterDatabase({ path, readonly: true });
  const measurement = new LibraryQuality(saved).getLoudnessMap().get(id);
  saved.close();
  expect(measurement?.integrated_lufs).toBeCloseTo(-21, 0);
  expect(measurement?.true_peak_dbtp).toBeCloseTo(-18, 0);
  expect(await scan()).toMatchObject({ loudnessMeasured: 0, loudnessFailed: 0 });
  tone(3);
  expect(await scan()).toMatchObject({ loudnessMeasured: 1, loudnessFailed: 0 });
}, 20_000);

test("classifies quality tiers across lossless, high, streaming, low, and set extracts", () => {
  expect(classifyQuality({ codec: "flac", bitrateKbps: 980 })).toEqual({
    tier: "lossless",
    score: 100,
  });
  expect(classifyQuality({ codec: "pcm_s24le", bitrateKbps: 2116 })).toEqual({
    tier: "lossless",
    score: 100,
  });
  expect(classifyQuality({ codec: "mp3", bitrateKbps: 320 })).toEqual({
    tier: "high",
    score: 75,
  });
  expect(classifyQuality({ codec: "aac", bitrateKbps: 256 })).toEqual({
    tier: "high",
    score: 75,
  });
  expect(classifyQuality({ codec: "aac", bitrateKbps: 129 })).toEqual({
    tier: "streaming",
    score: 40,
  });
  expect(classifyQuality({ codec: "mp3", bitrateKbps: 96 })).toEqual({
    tier: "low",
    score: 15,
  });
  // Even a lossless WAV excerpt from a DJ mix is still an excerpt, never a full master.
  expect(classifyQuality({ codec: "pcm_s16le", bitrateKbps: 1411, isSetExtract: true })).toEqual({
    tier: "excerpt",
    score: 5,
  });
});

test("parses acquisition provenance and preserves Bandcamp purchase URLs on preview rips", () => {
  const ytdlpBandcamp = parseProvenance({
    comment: [
      "[tracks-ts]",
      "Set: Ben UFO — Dekmantel",
      "Acquisition: ytdlp individual",
      "Media source: https://caseyspillman.bandcamp.com/track/lonely",
    ].join("\n"),
    folderPath: "/crate/tracks/Casey Spillman/Lonely.m4a",
    title: "Lonely",
  });
  expect(ytdlpBandcamp).toEqual({
    acquisitionSource: "ytdlp",
    sourceUrl: "https://caseyspillman.bandcamp.com/track/lonely",
    setSource: "Ben UFO — Dekmantel",
    purchaseUrl: "https://caseyspillman.bandcamp.com/track/lonely",
    isSetExtract: false,
  });

  const slsk = parseProvenance({
    comment: "[tracks-ts]\nAcquisition: slsk individual\nMedia source: slsk://download?u=peer",
    folderPath: "/crate/tracks/Kahn/Dread.flac",
    title: "Dread",
  });
  expect(slsk.acquisitionSource).toBe("soulseek");
  expect(slsk.isSetExtract).toBe(false);

  const excerpt = parseProvenance({
    comment: "[tracks-ts]\nSet: Four Tet\nSet URL: https://youtu.be/abc\nSet excerpt: 00:00-03:00",
    folderPath: "/crate/tracks/ID [set-extract-001].m4a",
    title: "ID [Set Extract]",
  });
  expect(excerpt.acquisitionSource).toBe("set_extract");
  expect(excerpt.isSetExtract).toBe(true);
});

test("scans library, caches probes, scores eval, filters upgrade queues, and tracks lossless upgrades", async () => {
  const root = await mkdtemp(join(tmpdir(), "djbooth-quality-"));
  roots.push(root);
  const dbPath = join(root, "master.db");

  const flacPath = join(root, "kahn-dread.flac");
  const mp3Path = join(root, "shura-touch.mp3");
  const ripPath = join(root, "lonely.m4a");
  const excerptPath = join(root, "id [set-extract-001].m4a");

  await writeFile(flacPath, "flac-bytes");
  await writeFile(mp3Path, "mp3-bytes");
  await writeFile(ripPath, "aac-rip-bytes");
  await writeFile(excerptPath, "excerpt-bytes");

  const db = MasterDatabase.createManaged(dbPath);
  const flacId = String(
    db.addContent(flacPath, {
      Title: "Dread",
      Commnt:
        "[tracks-ts]\nAcquisition: bandcamp\nMedia source: https://kahn.bandcamp.com/track/dread",
    }).ID,
  );
  const mp3Id = String(
    db.addContent(mp3Path, {
      Title: "Touch",
      Commnt: "[tracks-ts]\nAcquisition: slsk individual",
    }).ID,
  );
  const ripId = String(
    db.addContent(ripPath, {
      Title: "Lonely",
      Commnt:
        "[tracks-ts]\nSet: Ben UFO\nAcquisition: ytdlp individual\nMedia source: https://caseyspillman.bandcamp.com/track/lonely",
    }).ID,
  );
  const excerptId = String(
    db.addContent(excerptPath, {
      Title: "Unreleased [Set Extract]",
      Commnt: "[tracks-ts]\nSet: Ben UFO\nSet URL: https://youtu.be/test",
    }).ID,
  );
  const playlist = db.createPlaylist("Ben UFO — Test");
  for (const id of [flacId, mp3Id, ripId, excerptId]) {
    db.addToPlaylist(playlist, id);
  }
  db.commit();
  db.close();

  const probeSpec = new Map<string, Omit<AudioProbeResult, "fileSize" | "fileMtimeMs">>([
    [
      flacPath,
      {
        codec: "flac",
        container: "flac",
        bitrateKbps: 960,
        sampleRate: 44100,
        bitDepth: 16,
        channels: 2,
        isLossless: true,
      },
    ],
    [
      mp3Path,
      {
        codec: "mp3",
        container: "mp3",
        bitrateKbps: 320,
        sampleRate: 44100,
        bitDepth: null,
        channels: 2,
        isLossless: false,
      },
    ],
    [
      ripPath,
      {
        codec: "aac",
        container: "m4a",
        bitrateKbps: 129,
        sampleRate: 44100,
        bitDepth: null,
        channels: 2,
        isLossless: false,
      },
    ],
    [
      excerptPath,
      {
        codec: "aac",
        container: "m4a",
        bitrateKbps: 128,
        sampleRate: 44100,
        bitDepth: null,
        channels: 2,
        isLossless: false,
      },
    ],
  ]);

  let probeCalls = 0;
  const fakeProber = async (filePath: string): Promise<AudioProbeResult | null> => {
    probeCalls++;
    const spec = probeSpec.get(filePath);
    if (!spec) return null;
    const s = await stat(filePath);
    return { ...spec, fileSize: s.size, fileMtimeMs: Math.round(s.mtimeMs) };
  };

  // First scan probes all 4 tracks and backfills djmdContent
  const scan1 = await scanLibraryQuality({ path: dbPath, prober: fakeProber });
  expect(scan1.probed).toBe(4);
  expect(scan1.cached).toBe(0);
  // (100 + 75 + 40 + 5) / 4 = 55.0
  expect(scan1.score).toBe(55);
  expect(scan1.byTier).toEqual({
    lossless: 1,
    high: 1,
    streaming: 1,
    low: 0,
    excerpt: 1,
    unknown: 0,
  });

  // Second scan reuses cache without calling prober again
  probeCalls = 0;
  const scan2 = await scanLibraryQuality({ path: dbPath, prober: fakeProber });
  expect(scan2.cached).toBe(4);
  expect(scan2.probed).toBe(0);
  expect(probeCalls).toBe(0);

  // Check djmdContent BitRate/SampleRate/BitDepth backfill and eval/list via CLI
  const readDb = new MasterDatabase({ path: dbPath, readonly: true });
  const contentRow = readDb.selectRawRows<{
    BitRate: number | null;
    SampleRate: number | null;
    BitDepth: number | null;
  }>("SELECT BitRate, SampleRate, BitDepth FROM djmdContent WHERE ID = ?", [flacId])[0];
  expect(contentRow).toEqual({ BitRate: 960, SampleRate: 44100, BitDepth: 16 });

  const evalBefore = new LibraryQuality(readDb).evaluate({ soulseekConfigured: false });
  expect(evalBefore.score).toBe(55);
  expect(evalBefore.totals.clubReady).toBe(2);
  expect(evalBefore.totals.purchasable).toBe(1);
  expect(evalBefore.percentages.losslessPct).toBe(25);
  expect(evalBefore.percentages.clubReadyPct).toBe(50);
  expect(evalBefore.recommendations.some((r) => r.includes("Soulseek"))).toBe(true);
  expect(evalBefore.recommendations.some((r) => r.includes("Bandcamp/store"))).toBe(true);
  expect(evalBefore.nextUpgrades[0]!.contentId).toBe(ripId); // purchasable prioritized

  const belowHigh = new LibraryQuality(readDb).list({ below: "high" });
  // Sorted worst-first: excerpt (score 5) before streaming rip (score 40)
  expect(belowHigh.map((r) => r.contentId)).toEqual([excerptId, ripId]);
  readDb.close();

  // Upgrade ripPath to lossless Bandcamp FLAC and record provenance
  await writeFile(ripPath, "upgraded-lossless-flac-bytes-larger");
  probeSpec.set(ripPath, {
    codec: "flac",
    container: "flac",
    bitrateKbps: 1012,
    sampleRate: 44100,
    bitDepth: 16,
    channels: 2,
    isLossless: true,
  });

  const recorded = await recordTrackProvenance({
    path: dbPath,
    track: ripId,
    source: "bandcamp",
    sourceUrl: "https://caseyspillman.bandcamp.com/album/petunia-ep",
    note: "Bought digital FLAC",
    prober: fakeProber,
  });
  expect(recorded.quality.quality_tier).toBe("lossless");
  expect(recorded.quality.upgraded_from).toBe("streaming (aac 129k) via ytdlp");

  // Subsequent forced rescan must preserve explicit Bandcamp provenance & upgraded_from
  const scan3 = await scanLibraryQuality({ path: dbPath, force: true, prober: fakeProber });
  // (100 + 75 + 100 + 5) / 4 = 70.0
  expect(scan3.score).toBe(70);

  let evalOutput = "";
  await qualityCli.serve(["eval", "--path", dbPath, "--format", "json"], {
    stdout: (text) => {
      evalOutput += text;
    },
  });
  const cliEval = JSON.parse(evalOutput);
  expect(cliEval.score).toBe(70);
  expect(cliEval.bySource.bandcamp).toBe(2);
  expect(cliEval.loudness).toBeNull();
});

test("separates actionable quiet rips from dynamic lossless masters, set extracts, and stock loops in quality eval", async () => {
  const median = -10.2;
  // Ambient / 90s lossless master peaking near full scale is healthy, not a defect
  expect(
    classifyQuietTrack({
      tier: "lossless",
      integratedLufs: -16.57,
      truePeakDbtp: -0.24,
      medianLufs: median,
      artist: "Aphex Twin",
      folderPath: "/Music/Aphex Twin - Flim.flac",
    }),
  ).toBe("dynamic_master");
  // Built-in Rekordbox stock sampler loop is excluded from alarms
  expect(
    classifyQuietTrack({
      tier: "lossless",
      integratedLufs: -16.75,
      truePeakDbtp: -1.66,
      medianLufs: median,
      artist: "rekordbox",
      folderPath: "/Users/adhi/Music/rekordbox/Sampler/Breaks 1.wav",
    }),
  ).toBe("stock_loop");
  // Lossy streaming rip >4 LU below median is actionable
  expect(
    classifyQuietTrack({
      tier: "low",
      integratedLufs: -15.08,
      truePeakDbtp: -1.69,
      medianLufs: median,
      artist: "Will Hofbauer",
      folderPath: "/Music/Microplastics.m4a",
    }),
  ).toBe("quiet_rip");
  // Set extract is tracked separately as expected festival-mix headroom
  expect(
    classifyQuietTrack({
      tier: "excerpt",
      integratedLufs: -14.44,
      truePeakDbtp: -2.62,
      medianLufs: median,
      artist: "Joy Orbison",
      folderPath: "/Music/FELTTT [set-extract-01].m4a",
    }),
  ).toBe("quiet_excerpt");
  // Genuinely under-gained lossless master (>8 LU below median AND >4 dB peak headroom)
  expect(
    classifyQuietTrack({
      tier: "lossless",
      integratedLufs: -21.0,
      truePeakDbtp: -7.5,
      medianLufs: median,
      artist: "Some Artist",
      folderPath: "/Music/QuietMaster.flac",
    }),
  ).toBe("under_gained_master");

  // End-to-end eval with djbooth_track_loudness populated
  const root = await mkdtemp(join(tmpdir(), "djbooth-quality-loudness-"));
  roots.push(root);
  const dbPath = join(root, "master.db");

  const files = {
    club1: join(root, "club1.flac"),
    club2: join(root, "club2.flac"),
    club3: join(root, "club3.flac"),
    club4: join(root, "club4.flac"),
    ambient: join(root, "flim.flac"),
    stock: join(root, "Breaks 1.wav"),
    loudRip: join(root, "loud-rip.m4a"),
    quietRip: join(root, "microplastics.m4a"),
    excerpt: join(root, "felttt [set-extract-01].m4a"),
  };
  await Promise.all(Object.values(files).map((f) => writeFile(f, "audio")));

  const db = MasterDatabase.createManaged(dbPath);
  const rbArtist = db.addArtist("rekordbox");
  const club1Id = String(db.addContent(files.club1, { Title: "Club Track 1" }).ID);
  const club2Id = String(db.addContent(files.club2, { Title: "Club Track 2" }).ID);
  const club3Id = String(db.addContent(files.club3, { Title: "Club Track 3" }).ID);
  const club4Id = String(db.addContent(files.club4, { Title: "Club Track 4" }).ID);
  const ambientId = String(db.addContent(files.ambient, { Title: "Flim" }).ID);
  const stockId = String(
    db.addContent(files.stock, { Title: "Breaks 1", ArtistID: rbArtist.ID }).ID,
  );
  const loudRipId = String(
    db.addContent(files.loudRip, {
      Title: "Normal Rip",
      Commnt: "[tracks-ts]\nAcquisition: ytdlp individual",
    }).ID,
  );
  const quietRipId = String(
    db.addContent(files.quietRip, {
      Title: "Microplastics",
      Commnt: "[tracks-ts]\nAcquisition: ytdlp individual",
    }).ID,
  );
  const excerptId = String(
    db.addContent(files.excerpt, {
      Title: "FELTTT [Set Extract]",
      Commnt: "[tracks-ts]\nSet excerpt: 00:10-03:10",
    }).ID,
  );

  db.executeSql(`CREATE TABLE djbooth_track_loudness (
    content_id TEXT PRIMARY KEY, file_path TEXT NOT NULL, file_size INTEGER NOT NULL,
    file_mtime_ms REAL NOT NULL, integrated_lufs REAL, true_peak_dbtp REAL, range_lu REAL,
    error TEXT, checked_at TEXT NOT NULL)`);
  const now = new Date().toISOString();
  const insertLoudness = (id: string, p: string, lufs: number, tp: number) =>
    db.executeSql(`INSERT INTO djbooth_track_loudness VALUES (?, ?, 5, 1, ?, ?, 5.0, NULL, ?)`, [
      id,
      p,
      lufs,
      tp,
      now,
    ]);
  insertLoudness(club1Id, files.club1, -9.0, -0.2);
  insertLoudness(club2Id, files.club2, -9.4, -0.1);
  insertLoudness(club3Id, files.club3, -9.8, -0.3);
  insertLoudness(club4Id, files.club4, -10.2, -0.4);
  insertLoudness(loudRipId, files.loudRip, -10.0, -0.5);
  insertLoudness(ambientId, files.ambient, -16.6, -0.24);
  insertLoudness(stockId, files.stock, -16.8, -1.6);
  insertLoudness(quietRipId, files.quietRip, -15.1, -1.7);
  insertLoudness(excerptId, files.excerpt, -14.8, -2.5);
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
        isLossless: true,
        fileSize: s.size,
        fileMtimeMs: Math.round(s.mtimeMs),
      };
    }
    if (filePath.endsWith(".wav")) {
      return {
        codec: "pcm_s16le",
        container: "wav",
        bitrateKbps: 1411,
        sampleRate: 44100,
        bitDepth: 16,
        channels: 2,
        isLossless: true,
        fileSize: s.size,
        fileMtimeMs: Math.round(s.mtimeMs),
      };
    }
    const isLow = filePath.includes("microplastics");
    return {
      codec: "aac",
      container: "m4a",
      bitrateKbps: isLow ? 96 : 128,
      sampleRate: 44100,
      bitDepth: null,
      channels: 2,
      isLossless: false,
      fileSize: s.size,
      fileMtimeMs: Math.round(s.mtimeMs),
    };
  };

  await scanLibraryQuality({ path: dbPath, prober });

  const readDb = new MasterDatabase({ path: dbPath, readonly: true });
  const ev = new LibraryQuality(readDb).evaluate({ soulseekConfigured: true });
  readDb.close();

  // Median of 8 non-stock tracks: [-16.6, -15.1, -14.8, -10.2, -10.0, -9.8, -9.4, -9.0] -> -10.1
  expect(ev.loudness).toEqual({
    measured: 9,
    medianLufs: -10.1,
    actionableQuiet: 1,
    quietRips: 1,
    underGainedMasters: 0,
    quietExcerpts: 1,
    dynamicMasters: 1,
    stockLoops: 1,
  });
  expect(ev.recommendations.some((r) => r.includes("1 low-volume streaming rip"))).toBe(true);
  // Actionable quiet rip ranks ahead of normal-volume rips and excerpts in nextUpgrades
  expect(ev.nextUpgrades[0]?.contentId).toBe(quietRipId);
  expect(ev.nextUpgrades[0]?.loudnessCategory).toBe("quiet_rip");
});
