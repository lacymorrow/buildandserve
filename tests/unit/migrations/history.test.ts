import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const dir = path.join(process.cwd(), "src/migrations");
const journalPath = path.join(dir, "meta/_journal.json");

/**
 * A fork may keep no migration history at all: buildandserve dropped its
 * migrations in 192e53ba (L/122). Upstream's baseline is not a substitute,
 * because its SQL hardcodes upstream's table prefix. What must never exist is a
 * journal that names SQL files that are gone, which is what a merge left behind
 * here until LAC-6151 and which makes `db:migrate` fail.
 */
const hasHistory = existsSync(journalPath);
const journal = (hasHistory ? JSON.parse(readFileSync(journalPath, "utf8")) : { entries: [] }) as {
  entries: { idx: number; tag: string; when: number }[];
};

describe("migration directory", () => {
  it("has a journal whenever it has SQL migrations", () => {
    const sqlFiles = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".sql")) : [];
    if (sqlFiles.length > 0) expect(hasHistory).toBe(true);
  });
});

describe.skipIf(!hasHistory)("migration history", () => {
  it("has a SQL file and a snapshot for every journal entry, in order", () => {
    expect(journal.entries.length).toBeGreaterThan(0);
    journal.entries.forEach((entry, i) => {
      expect(entry.idx).toBe(i);
      expect(entry.tag.startsWith(String(i).padStart(4, "0"))).toBe(true);
      expect(existsSync(path.join(dir, `${entry.tag}.sql`))).toBe(true);
      expect(existsSync(path.join(dir, `meta/${String(i).padStart(4, "0")}_snapshot.json`))).toBe(
        true
      );
    });
  });

  it("has increasing timestamps (drizzle skips an entry older than the last applied)", () => {
    const whens = journal.entries.map((e) => e.when);
    expect([...whens].sort((a, b) => a - b)).toEqual(whens);
  });

  it("keeps the baseline and catch-up migrations idempotent", () => {
    for (const entry of journal.entries.slice(0, 2)) {
      const sql = readFileSync(path.join(dir, `${entry.tag}.sql`), "utf8");
      expect(sql).not.toMatch(/CREATE TABLE "/);
      expect(sql).not.toMatch(/CREATE (UNIQUE )?INDEX "/);
      expect(sql).not.toMatch(/ADD COLUMN "/);
    }
  });
});
