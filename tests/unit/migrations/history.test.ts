import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const dir = path.join(process.cwd(), "src/migrations");
const journal = JSON.parse(readFileSync(path.join(dir, "meta/_journal.json"), "utf8")) as {
  entries: { idx: number; tag: string; when: number }[];
};

describe("migration history", () => {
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
