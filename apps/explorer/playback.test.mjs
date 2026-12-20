import assert from "node:assert/strict";
import test from "node:test";

// Exercise an assembled Explorer with its private recordings, without writing cues.
const base = process.env.EXPLORER_URL || "http://127.0.0.1:4810";
const get = (path, headers) => fetch(new URL(path, base), { headers });

test("each study can stream, seek natively, loop and load detailed waveforms", async (t) => {
  const { studies, djSets, practiceSets } = await (await get("/api/bootstrap")).json();
  assert.ok(Object.keys(studies).length);
  for (const [id, study] of Object.entries(studies)) {
    await t.test(id, async () => {
      const set = [...djSets, ...practiceSets].find((s) => s.id === id);
      assert.ok(set);
      assert.equal(study.phrases.length, (study.studyTracks ?? set.tracks).length - 1);
      const { times, version } = study.stream;
      for (const n of [0, Math.floor(times.length / 2), times.length - 1]) {
        const part = await get(`/stream/${id}/${version}/${n}-${n}`, { Range: "bytes=0-31" });
        assert.equal(part.status, 206);
        const bytes = Buffer.from(await part.arrayBuffer());
        assert.equal(bytes.length, 32);
        assert.match(bytes.toString("ascii", 4, 8), /^(moof|sidx|styp)$/);
      }
      assert.equal((await get(`/stream/${id}/${version}/0-8`)).status, 404);
      const native = await get(`/practice-media/${id}`, { Range: "bytes=8-127" });
      assert.equal(native.status, 206);
      assert.match(native.headers.get("content-range"), /^bytes 8-127\/\d+$/);
      assert.equal((await native.arrayBuffer()).byteLength, 120);
      const loop = await get(`/loop/${id}/1000/1000`);
      assert.equal(Buffer.from(await loop.arrayBuffer()).toString("ascii", 0, 4), "fLaC");
      const wave = await (await get(`/wave/${id}`)).json();
      assert.ok(wave.length >= study.wave.length);
      assert.deepEqual(wave[0], study.wave[0]);
    });
  }
});
