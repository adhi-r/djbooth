import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MasterDatabase } from "@gakonst/rekordbox/masterdb";
import { afterEach, describe, expect, it } from "vitest";

import { runSyncPull, startSyncServer } from "../src/sync.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("djbooth sync serve & pull", () => {
  it("streams tracks over concurrent HTTP with on-the-fly SHA-256 verification and 0-byte incremental reruns", async () => {
    const root = await mkdtemp(join(tmpdir(), "djbooth-sync-test-"));
    tempDirs.push(root);

    const dbPath = join(root, "master.db");
    const tracksDir = join(root, "tracks");
    const destDir = join(root, "mac-library");
    await mkdir(tracksDir, { recursive: true });

    const audioPayloadA = Buffer.alloc(128 * 1024, 0xab);
    const audioPayloadB = Buffer.alloc(64 * 1024, 0xcd);
    const audioPathA = join(tracksDir, "track-a.flac");
    const audioPathB = join(tracksDir, "track-b.flac");
    await writeFile(audioPathA, audioPayloadA);
    await writeFile(audioPathB, audioPayloadB);

    const anlzDirA = join(tracksDir, "track-a.rekordbox");
    await mkdir(anlzDirA, { recursive: true });
    await writeFile(join(anlzDirA, "ANLZ0000.DAT"), Buffer.from("PMAI-dat-test"));
    await writeFile(join(anlzDirA, "ANLZ0000.EXT"), Buffer.from("PMAI-ext-test"));

    const db = MasterDatabase.createManaged(dbPath);
    const artistA = db.addArtist("Artist A");
    const artistB = db.addArtist("Artist B");
    const folder = db.createPlaylistFolder("DJ Sets");
    const pl = db.createPlaylist("Ben UFO — Test Set", { parent: folder });
    const cA = db.addContent(audioPathA, {
      Title: "Track A",
      ArtistID: artistA.ID,
      BPM: 13200,
    });
    const cB = db.addContent(audioPathB, {
      Title: "Track B",
      ArtistID: artistB.ID,
      BPM: 13600,
    });
    db.addToPlaylist(pl, cA);
    db.addToPlaylist(pl, cB);
    db.commit();
    db.close();

    const server = await startSyncServer({ dbPath, port: 0, token: "test-secret-token" });
    try {
      // 1. Rejects missing/bad auth token
      const unauth = await fetch(`${server.url}/manifest`);
      expect(unauth.status).toBe(401);

      // 2. Supports HTTP Range requests for resumable downloads
      const rangeRes = await fetch(`${server.url}/audio/${cA.ID}`, {
        headers: { Authorization: "Bearer test-secret-token", Range: "bytes=0-1023" },
      });
      expect(rangeRes.status).toBe(206);
      expect((await rangeRes.arrayBuffer()).byteLength).toBe(1024);

      // 3. First pull downloads both tracks + both ANLZ files and verifies SHA-256 on the fly
      const first = await runSyncPull({
        baseUrl: server.url,
        token: "test-secret-token",
        copyTo: destDir,
        concurrency: 4,
      });
      expect(first.downloadedTracks).toBe(2);
      expect(first.skippedExisting).toBe(0);
      expect(first.anlzFilesDownloaded).toBe(2);
      expect(first.bytesTransferred).toBe(
        audioPayloadA.length +
          audioPayloadB.length +
          "PMAI-dat-test".length +
          "PMAI-ext-test".length,
      );

      const expectedHashA = createHash("sha256").update(audioPayloadA).digest("hex");
      const pulledA = first.tracks.find((t) => t.contentId === String(cA.ID))!;
      expect(pulledA.sha256).toBe(expectedHashA);
      expect(existsSync(pulledA.localAudioPath)).toBe(true);
      expect((await readFile(pulledA.localAudioPath)).equals(audioPayloadA)).toBe(true);
      expect(pulledA.localAnlzDir).toBeTruthy();
      expect(await readFile(join(pulledA.localAnlzDir!, "ANLZ0000.DAT"), "utf8")).toBe(
        "PMAI-dat-test",
      );

      // 4. Second pull skips both already-present tracks (0 bytes transferred!)
      const second = await runSyncPull({
        baseUrl: server.url,
        token: "test-secret-token",
        copyTo: destDir,
        concurrency: 4,
      });
      expect(second.downloadedTracks).toBe(0);
      expect(second.skippedExisting).toBe(2);
      expect(second.bytesTransferred).toBe(0);
    } finally {
      await server.close();
    }
  });
});
