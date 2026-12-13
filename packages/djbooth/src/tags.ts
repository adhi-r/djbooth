import { randomInt, randomUUID } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";

import { acquireCueWriteLock, DjmdContent, MasterDatabase } from "@gakonst/rekordbox/masterdb";
import { Cli, z } from "incur";

const categorySchema = z.enum(["genre", "energy", "feel", "sound", "use"]);
type Category = z.infer<typeof categorySchema>;
const statusSchema = z.enum(["suggested", "accepted", "rejected"]);
type Status = z.infer<typeof statusSchema>;
type Term = { id: string; category: Category; label: string; merged_into: string | null };
type Assignment = { content_id: string; term_id: string; status: Status; evidence: string };

/**
 * Controlled CDJ-3000 Track Filter taxonomy:
 * - Genre: single controlled genre synced to Rekordbox GenreID on accept/sync.
 * - Energy / Feel / Sound / Use: 4 Rekordbox My Tag categories (<=6 tags each for fast deck browsing).
 */
const starterTags: Record<Category, string[]> = {
  genre: [
    "UKG",
    "Bass",
    "House",
    "Techno",
    "Breaks",
    "Jungle/DnB",
    "140/Dubstep",
    "Electro",
    "Ambient",
    "Leftfield",
    "Trance",
    "Pop/Indie",
  ],
  energy: ["Low", "Mid", "High", "Peak"],
  feel: ["Dark", "Warm", "Euphoric", "Playful", "Hypnotic", "Tense"],
  sound: ["Vocal", "Instrumental", "Bass-heavy", "Percussive", "Melodic", "Breaky"],
  use: ["Opener", "Builder", "Breather", "Closer", "Tool"],
};

const minimumRequiredCategories: readonly Category[] = ["genre", "energy", "feel"];

// Deliberately no fuzzy matching: an unknown spelling must not silently create a new tag.
function normalize(value: string): string {
  const normalized = value
    .normalize("NFKC")
    .toLowerCase()
    .trim()
    .replace(/[\s_\-–—]+/gu, " ");
  if (!normalized) throw new Error("A tag name cannot be empty");
  return normalized;
}

function resolvePlaylistId(db: MasterDatabase, selector: string): string {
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
  return matches[0]!.id;
}

/** Upgrade an older 3-category djbooth_tag_terms table in place without losing rows or aliases. */
function migrateSchemaIfNeeded(db: MasterDatabase): void {
  if (!db.hasTable("djbooth_tag_terms")) return;
  const schema = db.selectRawRows<{ sql: string }>(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'djbooth_tag_terms'",
  )[0]?.sql;
  if (!schema || (schema.includes("'genre'") && schema.includes("'energy'"))) return;
  db.executeSql("PRAGMA foreign_keys = OFF");
  try {
    db.executeSql("BEGIN IMMEDIATE");
    db.executeSql(`CREATE TABLE djbooth_tag_terms_v2 (
      id TEXT PRIMARY KEY, category TEXT NOT NULL CHECK(category IN ('genre','energy','feel','sound','use')),
      label TEXT NOT NULL, merged_into TEXT REFERENCES djbooth_tag_terms_v2(id)
    )`);
    db.executeSql(
      "INSERT INTO djbooth_tag_terms_v2 (id, category, label, merged_into) SELECT id, category, label, merged_into FROM djbooth_tag_terms",
    );
    db.executeSql("DROP TABLE djbooth_tag_terms");
    db.executeSql("ALTER TABLE djbooth_tag_terms_v2 RENAME TO djbooth_tag_terms");
    db.executeSql("COMMIT");
  } catch (error) {
    if (db.connection?.inTransaction) db.executeSql("ROLLBACK");
    throw error;
  } finally {
    db.executeSql("PRAGMA foreign_keys = ON");
  }
  const violations = db.selectRawRows("PRAGMA foreign_key_check");
  if (violations.length) throw new Error("Tag schema migration produced foreign-key violations");
}

class LibraryTags {
  constructor(private readonly db: MasterDatabase) {}

  initialize() {
    this.db.executeSql(`CREATE TABLE IF NOT EXISTS djbooth_tag_terms (
      id TEXT PRIMARY KEY, category TEXT NOT NULL CHECK(category IN ('genre','energy','feel','sound','use')),
      label TEXT NOT NULL, merged_into TEXT REFERENCES djbooth_tag_terms(id)
    )`);
    this.db.executeSql(`CREATE TABLE IF NOT EXISTS djbooth_tag_aliases (
      category TEXT NOT NULL, alias TEXT NOT NULL, term_id TEXT NOT NULL REFERENCES djbooth_tag_terms(id),
      PRIMARY KEY(category, alias)
    )`);
    this.db.executeSql(`CREATE TABLE IF NOT EXISTS djbooth_track_tags (
      content_id TEXT NOT NULL REFERENCES djmdContent(ID),
      term_id TEXT NOT NULL REFERENCES djbooth_tag_terms(id),
      status TEXT NOT NULL CHECK(status IN ('suggested','accepted','rejected')),
      evidence TEXT NOT NULL, PRIMARY KEY(content_id, term_id)
    )`);
    for (const [category, labels] of Object.entries(starterTags)) {
      for (const label of labels) {
        const id = `${category}:${normalize(label).replaceAll(" ", "-")}`;
        // Never reset a renamed/merged starter term on a later initialization.
        if (this.db.selectRawRows("SELECT id FROM djbooth_tag_terms WHERE id = ?", [id]).length)
          continue;
        this.create(category as Category, label, id);
      }
    }
  }

  vocabulary() {
    return this.db
      .selectRawRows<Term>(
        "SELECT * FROM djbooth_tag_terms WHERE merged_into IS NULL ORDER BY category, label",
      )
      .map((term) => ({
        ...term,
        aliases: this.db
          .selectRawRows<{ alias: string }>(
            "SELECT alias FROM djbooth_tag_aliases WHERE term_id = ? ORDER BY alias",
            [term.id],
          )
          .map(({ alias }) => alias),
      }));
  }

  resolve(category: Category, name: string): Term {
    let term =
      this.db.selectRawRows<Term>("SELECT * FROM djbooth_tag_terms WHERE category = ? AND id = ?", [
        category,
        name,
      ])[0] ??
      this.db.selectRawRows<Term>(
        `SELECT t.* FROM djbooth_tag_terms t JOIN djbooth_tag_aliases a ON a.term_id = t.id
       WHERE a.category = ? AND a.alias = ?`,
        [category, normalize(name)],
      )[0];
    if (!term)
      throw new Error(
        `Unknown ${category} tag '${name}'. Choose an approved tag or explicitly create one.`,
      );
    while (term.merged_into) {
      term = this.db.selectRawRows<Term>("SELECT * FROM djbooth_tag_terms WHERE id = ?", [
        term.merged_into,
      ])[0]!;
    }
    return term;
  }

  create(category: Category, label: string, id: string = randomUUID()) {
    const alias = normalize(label);
    if (
      this.db.selectRawRows(
        "SELECT term_id FROM djbooth_tag_aliases WHERE category = ? AND alias = ?",
        [category, alias],
      ).length
    )
      throw new Error(`'${label}' already names a ${category} tag; use an alias or rename instead`);
    this.db.executeSql("INSERT INTO djbooth_tag_terms(id, category, label) VALUES (?, ?, ?)", [
      id,
      category,
      label.trim(),
    ]);
    this.alias(category, id, label);
    return this.resolve(category, id);
  }

  alias(category: Category, name: string, alternate: string) {
    const term = this.resolve(category, name);
    const alias = normalize(alternate);
    const identifier = this.db.selectRawRows<Term>(
      "SELECT * FROM djbooth_tag_terms WHERE category = ? AND id = ?",
      [category, alternate],
    )[0];
    if (identifier && this.resolve(category, alternate).id !== term.id)
      throw new Error(`'${alternate}' is another tag's stable ID`);
    const existing = this.db.selectRawRows<{ term_id: string }>(
      "SELECT term_id FROM djbooth_tag_aliases WHERE category = ? AND alias = ?",
      [category, alias],
    )[0];
    if (existing && existing.term_id !== term.id)
      throw new Error(`'${alternate}' belongs to another ${category} tag`);
    this.db.executeSql("INSERT OR IGNORE INTO djbooth_tag_aliases VALUES (?, ?, ?)", [
      category,
      alias,
      term.id,
    ]);
    return term;
  }

  rename(category: Category, name: string, label: string) {
    const term = this.alias(category, name, label);
    this.db.executeSql("UPDATE djbooth_tag_terms SET label = ? WHERE id = ?", [
      label.trim(),
      term.id,
    ]);
    return this.resolve(category, term.id);
  }

  merge(category: Category, from: string, into: string) {
    const source = this.resolve(category, from);
    const target = this.resolve(category, into);
    if (source.id === target.id) return target;
    const assignments = this.db.selectRawRows<Assignment>(
      "SELECT * FROM djbooth_track_tags WHERE term_id = ?",
      [source.id],
    );
    for (const row of assignments) {
      const other = this.db.selectRawRows<Assignment>(
        "SELECT * FROM djbooth_track_tags WHERE content_id = ? AND term_id = ?",
        [row.content_id, target.id],
      )[0];
      if (
        other &&
        row.status !== "suggested" &&
        other.status !== "suggested" &&
        row.status !== other.status
      )
        throw new Error(
          `Conflicting personal decisions for track ${row.content_id}; resolve them before merging`,
        );
      if (!other || (other.status === "suggested" && row.status !== "suggested"))
        this.db.executeSql(
          `INSERT INTO djbooth_track_tags VALUES (?, ?, ?, ?)
          ON CONFLICT(content_id, term_id) DO UPDATE SET status = excluded.status, evidence = excluded.evidence`,
          [row.content_id, target.id, row.status, row.evidence],
        );
    }
    this.db.executeSql("DELETE FROM djbooth_track_tags WHERE term_id = ?", [source.id]);
    this.db.executeSql("UPDATE djbooth_tag_aliases SET term_id = ? WHERE term_id = ?", [
      target.id,
      source.id,
    ]);
    this.db.executeSql("UPDATE djbooth_tag_terms SET merged_into = ? WHERE id = ?", [
      target.id,
      source.id,
    ]);
    return target;
  }

  private trackId(track: string) {
    const exact = this.db.query(DjmdContent).where({ ID: track }).all();
    const rows = (exact.length ? exact : this.db.searchContent(track)).filter(
      (row) => Number(row.get("rb_local_deleted") ?? 0) === 0,
    );
    if (rows.length !== 1)
      throw new Error(
        `Expected one active track for '${track}', found ${rows.length}; use a content ID`,
      );
    return String(rows[0]!.ID);
  }

  private syncRekordboxGenre(contentId: string, genreLabel: string) {
    const existing = this.db.selectRawRows<{ ID: string }>(
      'SELECT "ID" FROM "djmdGenre" WHERE "Name" = ? AND COALESCE("rb_local_deleted", 0) = 0 ORDER BY CAST("ID" AS INTEGER) LIMIT 1',
      [genreLabel],
    )[0];
    let genreId = existing?.ID;
    if (!genreId) {
      genreId = String(randomInt(10_000_000, 999_999_999));
      const now = new Date().toISOString();
      this.db.executeSql(
        'INSERT INTO "djmdGenre" ("ID", "Name", "UUID", "rb_data_status", "rb_local_data_status", "rb_local_deleted", "rb_local_synced", "rb_local_usn", "created_at", "updated_at") VALUES (?, ?, ?, 0, 0, 0, 0, 0, ?, ?)',
        [genreId, genreLabel, randomUUID(), now, now],
      );
    }
    this.db.executeSql('UPDATE "djmdContent" SET "GenreID" = ? WHERE "ID" = ?', [
      genreId,
      contentId,
    ]);
  }

  assign(track: string, category: Category, tag: string, status: Status, evidence: string) {
    const id = this.trackId(track);
    const term = this.resolve(category, tag);
    // Only a person changes an accepted/rejected decision. Reanalysis can refresh suggestions.
    this.db.executeSql(
      `INSERT INTO djbooth_track_tags VALUES (?, ?, ?, ?)
      ON CONFLICT(content_id, term_id) DO UPDATE SET status = excluded.status, evidence = excluded.evidence
      WHERE excluded.status != 'suggested' OR djbooth_track_tags.status = 'suggested'`,
      [id, term.id, status, evidence],
    );
    if (category === "genre" && status === "accepted") {
      this.syncRekordboxGenre(id, term.label);
    }
    return this.show(id);
  }

  batch(
    entries: ReadonlyArray<{
      track: string;
      category: Category;
      tag: string;
      status: Status;
      evidence: string;
    }>,
  ) {
    const touched = new Set<string>();
    for (const entry of entries) {
      const id = this.trackId(entry.track);
      const term = this.resolve(entry.category, entry.tag);
      this.db.executeSql(
        `INSERT INTO djbooth_track_tags VALUES (?, ?, ?, ?)
        ON CONFLICT(content_id, term_id) DO UPDATE SET status = excluded.status, evidence = excluded.evidence
        WHERE excluded.status != 'suggested' OR djbooth_track_tags.status = 'suggested'`,
        [id, term.id, entry.status, entry.evidence],
      );
      if (entry.category === "genre" && entry.status === "accepted") {
        this.syncRekordboxGenre(id, term.label);
      }
      touched.add(id);
    }
    return { applied: entries.length, tracks: touched.size };
  }

  show(track: string) {
    const contentId = this.trackId(track);
    return {
      contentId,
      tags: this.db.selectRawRows(
        `SELECT t.id, t.category, t.label, a.status, a.evidence FROM djbooth_track_tags a
       JOIN djbooth_tag_terms t ON t.id = a.term_id WHERE a.content_id = ? ORDER BY t.category, t.label`,
        [contentId],
      ),
    };
  }

  audit(options: { playlist?: string; suggestions: boolean }) {
    const statuses = options.suggestions ? "'accepted','suggested'" : "'accepted'";
    const tracks = options.playlist
      ? this.db
          .getPlaylistTracks(resolvePlaylistId(this.db, options.playlist))
          .map((row) => ({ contentId: String(row.contentId), title: row.title }))
      : this.db.selectRawRows<{ contentId: string; title: string | null }>(
          'SELECT "ID" AS contentId, "Title" AS title FROM "djmdContent" WHERE COALESCE("rb_local_deleted", 0) = 0 ORDER BY "Title", "ID"',
        );
    const unique = [...new Map(tracks.map((row) => [row.contentId, row])).values()];
    const incomplete: Array<{
      contentId: string;
      title: string | null;
      missing: Category[];
    }> = [];
    for (const track of unique) {
      const categories = new Set(
        this.db
          .selectRawRows<{ category: Category }>(
            `SELECT DISTINCT t.category FROM djbooth_track_tags a
             JOIN djbooth_tag_terms t ON t.id = a.term_id
             WHERE a.content_id = ? AND a.status IN (${statuses})`,
            [track.contentId],
          )
          .map((row) => row.category),
      );
      const missing = minimumRequiredCategories.filter((category) => !categories.has(category));
      if (missing.length) incomplete.push({ ...track, missing });
    }
    return {
      total: unique.length,
      complete: unique.length - incomplete.length,
      incompleteCount: incomplete.length,
      includedSuggestions: options.suggestions,
      incomplete,
    };
  }

  find(filters: Partial<Record<Category, string>>, suggestions: boolean) {
    const terms = Object.entries(filters).map(([category, tag]) =>
      this.resolve(category as Category, tag!),
    );
    if (!terms.length)
      throw new Error("Choose at least one genre, energy, feel, sound, or use tag");
    return this.db.selectRawRows(
      `SELECT c.ID AS contentId, c.Title AS title FROM djmdContent c WHERE COALESCE(c.rb_local_deleted, 0) = 0
       AND ${terms
         .map(
           () => `EXISTS (SELECT 1 FROM djbooth_track_tags a WHERE a.content_id = c.ID
         AND a.term_id = ? AND a.status IN (${suggestions ? "'accepted','suggested'" : "'accepted'"}))`,
         )
         .join(" AND ")}
       ORDER BY c.Title, c.ID`,
      terms.map((term) => term.id),
    );
  }
}

/** All tag mutations share the library writer lock and one transaction, including aliases/merges. */
async function withTags<T>(
  path: string | undefined,
  write: boolean,
  task: (tags: LibraryTags) => T,
) {
  if (!path) {
    const discovery = new MasterDatabase();
    path = discovery.path;
    discovery.close();
  }
  const canonical = await realpath(path);
  const lock = write ? await acquireCueWriteLock(canonical) : undefined;
  try {
    const db = new MasterDatabase({ path: canonical, readonly: !write });
    try {
      if (write) migrateSchemaIfNeeded(db);
      if (write) db.executeSql("BEGIN IMMEDIATE");
      const tags = new LibraryTags(db);
      if (write) tags.initialize();
      else if (!db.hasTable("djbooth_tag_terms"))
        throw new Error("Initialize the vocabulary with djbooth tags init first");
      const result = task(tags);
      if (write) db.executeSql("COMMIT");
      return result;
    } catch (error) {
      if (write && db.connection?.inTransaction) db.executeSql("ROLLBACK");
      throw error;
    } finally {
      db.close();
    }
  } finally {
    await lock?.release();
  }
}

const pathOptions = z.object({ path: z.string().optional().describe("Rekordbox master.db path") });
const termArgs = z.object({
  category: categorySchema,
  tag: z.string().min(1).describe("Approved label, alias, or stable tag ID"),
});
const batchEntrySchema = z.object({
  track: z.string().min(1),
  category: categorySchema,
  tag: z.string().min(1),
  status: statusSchema.default("suggested"),
  evidence: z.string().default(""),
});

export const tagsCli = Cli.create("tags", {
  description:
    "Manage the controlled Genre + Energy / Feel / Sound / Use vocabulary and reviewable library tags. Accepted genres sync to Rekordbox GenreID; USB My Tag export is not yet supported.",
});
tagsCli.command("init", {
  description:
    "Initialize or upgrade the controlled vocabulary without changing any existing tags or personal decisions.",
  options: pathOptions,
  run: ({ options }) => withTags(options.path, true, (tags) => tags.vocabulary()),
});
tagsCli.command("vocabulary", {
  description: "List approved tags, stable IDs, and aliases.",
  options: pathOptions,
  run: ({ options }) => withTags(options.path, false, (tags) => tags.vocabulary()),
});
tagsCli.command("create", {
  description:
    "Explicitly approve a new vocabulary term. Never use this merely to accommodate an AI guess or spelling variant.",
  args: z.object({ category: categorySchema, name: z.string().min(1) }),
  options: pathOptions,
  run: ({ args, options }) =>
    withTags(options.path, true, (tags) => tags.create(args.category, args.name)),
});
for (const operation of ["alias", "rename", "merge"] as const) {
  tagsCli.command(operation, {
    description:
      operation === "merge"
        ? "Merge two terms in one category; conflicting personal decisions block the merge."
        : operation === "rename"
          ? "Rename a tag without changing its ID; its old label remains an alias."
          : "Register an alternate spelling without creating another tag.",
    args: termArgs.extend({
      value: z.string().min(1).describe("Alias, new label, or merge target"),
    }),
    options: pathOptions,
    run: ({ args, options }) =>
      withTags(options.path, true, (tags) => tags[operation](args.category, args.tag, args.value)),
  });
}
for (const operation of ["suggest", "accept", "reject"] as const) {
  tagsCli.command(operation, {
    description:
      operation === "suggest"
        ? "Propose an approved tag; never overwrites a personal decision. Unknown tags are rejected."
        : "Record an explicit personal decision about a tag; use only when the user requests it.",
    args: termArgs.extend({ track: z.string().describe("Unique library search or content ID") }),
    options: pathOptions.extend({
      evidence: z
        .string()
        .default("")
        .describe("Audio observations or the user's reason; never invent evidence"),
    }),
    run: ({ args, options }) =>
      withTags(options.path, true, (tags) =>
        tags.assign(
          args.track,
          args.category,
          args.tag,
          operation === "suggest" ? "suggested" : operation === "accept" ? "accepted" : "rejected",
          options.evidence,
        ),
      ),
  });
}
tagsCli.command("batch", {
  description:
    "Apply a JSON array of tag assignments in one transaction; suggestions never overwrite personal decisions.",
  args: z.object({ file: z.string().describe("JSON file containing tag assignment entries") }),
  options: pathOptions,
  run: async ({ args, options }) => {
    const parsed = z.array(batchEntrySchema).parse(JSON.parse(await readFile(args.file, "utf8")));
    return withTags(options.path, true, (tags) => tags.batch(parsed));
  },
});
tagsCli.command("audit", {
  description:
    "Check tracks for the minimum tagging coverage (1 Genre + 1 Energy + at least 1 Feel).",
  options: pathOptions.extend({
    playlist: z.string().optional().describe("Limit audit to one playlist ID, name, or path"),
    suggestions: z
      .boolean()
      .default(false)
      .describe("Count AI suggestions as coverage; default checks accepted decisions only"),
  }),
  run: ({ options }) =>
    withTags(options.path, false, (tags) =>
      tags.audit({
        ...(options.playlist ? { playlist: options.playlist } : {}),
        suggestions: options.suggestions,
      }),
    ),
});
tagsCli.command("show", {
  description: "Show a track's suggestions and personal decisions, including rejected tags.",
  args: z.object({ track: z.string() }),
  options: pathOptions,
  run: ({ args, options }) => withTags(options.path, false, (tags) => tags.show(args.track)),
});
tagsCli.command("find", {
  description: "Find tracks matching all selected categories; defaults to accepted tags only.",
  options: pathOptions.extend({
    genre: z.string().optional(),
    energy: z.string().optional(),
    feel: z.string().optional(),
    sound: z.string().optional(),
    use: z.string().optional(),
    suggestions: z.boolean().default(false),
  }),
  run: ({ options }) =>
    withTags(options.path, false, (tags) =>
      tags.find(
        {
          ...(options.genre ? { genre: options.genre } : {}),
          ...(options.energy ? { energy: options.energy } : {}),
          ...(options.feel ? { feel: options.feel } : {}),
          ...(options.sound ? { sound: options.sound } : {}),
          ...(options.use ? { use: options.use } : {}),
        },
        options.suggestions,
      ),
    ),
});
