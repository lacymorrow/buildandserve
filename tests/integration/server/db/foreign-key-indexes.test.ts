/**
 * Spec for LAC-2364 — every foreign key gets a covering index.
 *
 * Postgres creates an index for a PRIMARY KEY and for a UNIQUE
 * constraint. It does not create one for a FOREIGN KEY. So a column
 * declared with `.references(...)` and nothing else has no index, and
 * two things sequential-scan the whole child table: every query that
 * filters on it, and every cascading delete on the parent.
 *
 * Rather than list the indexes this ticket added, this test asks the
 * pushed schema the general question: is there a foreign key whose
 * leading column is not the leading column of some index? A new
 * `.references(...)` added later without an index fails here.
 */

import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { getTestDb } from "../../../helpers/test-db";

interface UncoveredFk {
  table_name: string;
  constraint_name: string;
  fk_columns: string;
}

/**
 * Foreign keys whose leading column is not the leading column of any
 * index on the same table.
 *
 * The leading column is the thing that matters: Postgres can use an
 * index on (a, b) for a lookup on `a`, but not for one on `b`.
 * `indkey[0]` is the index's first column and `conkey[1]` is the
 * constraint's first column, since Postgres arrays are 1-based.
 * Partial indexes are excluded because a predicate makes coverage
 * conditional.
 */
const UNCOVERED_FOREIGN_KEYS = sql`
  SELECT
    cls.relname AS table_name,
    con.conname AS constraint_name,
    (
      SELECT string_agg(att.attname, ', ' ORDER BY att.attnum)
      FROM pg_attribute att
      WHERE att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    ) AS fk_columns
  FROM pg_constraint con
  JOIN pg_class cls ON cls.oid = con.conrelid
  JOIN pg_namespace nsp ON nsp.oid = cls.relnamespace
  WHERE con.contype = 'f'
    AND nsp.nspname NOT IN ('pg_catalog', 'information_schema')
    AND NOT EXISTS (
      SELECT 1
      FROM pg_index ix
      WHERE ix.indrelid = con.conrelid
        AND ix.indpred IS NULL
        AND ix.indkey[0] = con.conkey[1]
    )
  ORDER BY cls.relname, con.conname
`;

describe("foreign key indexes", () => {
  it("every foreign key's leading column leads an index", async () => {
    const rows = (await getTestDb().execute(UNCOVERED_FOREIGN_KEYS)) as unknown as UncoveredFk[];
    const uncovered = rows.map((row) => `${row.table_name}(${row.fk_columns})`);

    expect(uncovered, `foreign keys with no covering index: ${uncovered.join(", ")}`).toEqual([]);
  });

  it("sees foreign keys at all, so an empty result means covered and not mis-scoped", async () => {
    const rows = (await getTestDb().execute(sql`
      SELECT count(*)::int AS total
      FROM pg_constraint con
      JOIN pg_class cls ON cls.oid = con.conrelid
      JOIN pg_namespace nsp ON nsp.oid = cls.relnamespace
      WHERE con.contype = 'f'
        AND nsp.nspname NOT IN ('pg_catalog', 'information_schema')
    `)) as unknown as { total: number }[];

    expect(rows[0]?.total).toBeGreaterThan(10);
  });
});
