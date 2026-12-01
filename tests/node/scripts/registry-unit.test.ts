import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { mergeUpstream, REGISTRY_UNIT_PATHS } from "../../../scripts/utils/registry-unit";

const repoRoot = join(__dirname, "../../..");
const dirs: string[] = [];

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
  });

const write = (cwd: string, path: string, body: string) => {
  mkdirSync(join(cwd, path, ".."), { recursive: true });
  writeFileSync(join(cwd, path), body);
};

const commit = (cwd: string, msg: string) => {
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", msg);
};

// upstream with the unit; a fork cloned from it; then upstream edits every unit path.
const setup = () => {
  const root = mkdtempSync(join(tmpdir(), "regunit-"));
  dirs.push(root);
  const up = join(root, "up");
  mkdirSync(up);
  git(up, "init", "-q", "-b", "main");
  // Use the machine's own git identity; only a box with none (a bare CI runner) gets a stand-in.
  const hasIdentity = () => {
    try {
      return git(up, "config", "user.email").trim() !== "";
    } catch {
      return false;
    }
  };
  if (!hasIdentity()) {
    git(up, "config", "user.email", "test@example.com");
    git(up, "config", "user.name", "test");
  }
  for (const p of REGISTRY_UNIT_PATHS) write(up, p === "public/r" ? "public/r/a.json" : p, "v1");
  write(up, "src/app.ts", "v1");
  commit(up, "base");
  const fork = join(root, "fork");
  git(root, "clone", "-q", up, fork);
  if (!hasIdentity()) {
    git(fork, "config", "user.email", "test@example.com");
    git(fork, "config", "user.name", "test");
  }
  git(fork, "remote", "add", "upstream", up);
  for (const p of REGISTRY_UNIT_PATHS) write(up, p === "public/r" ? "public/r/a.json" : p, "v2");
  write(up, "public/r/new.json", "v2");
  write(up, "src/app.ts", "v2");
  commit(up, "upstream change");
  git(fork, "fetch", "-q", "upstream");
  return { up, fork };
};

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// A test that reads the registry fails on a fork that dropped it. It must be in the unit
// (deleted with it) or guard on existsSync("registry.json") and skip.
const readsRegistry = /registry\.json|public\/r\b|["'`]public["'`]\s*,\s*["'`]r["'`]/;
const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? walk(join(dir, e.name))
      : /\.test\.tsx?$/.test(e.name)
        ? [join(dir, e.name)]
        : []
  );

describe("registry unit list", () => {
  it("covers every test that reads the registry, or the test guards itself", () => {
    const self = "tests/node/scripts/registry-unit.test.ts";
    const offenders = walk(join(repoRoot, "tests"))
      .map((f) => relative(repoRoot, f))
      .filter((f) => f !== self && !REGISTRY_UNIT_PATHS.includes(f))
      .filter((f) => {
        const text = readFileSync(join(repoRoot, f), "utf8");
        const code = text
          .split("\n")
          .filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l))
          .join("\n");
        return (
          readsRegistry.test(code) && !text.includes('existsSync(join(ROOT, "registry.json"))')
        );
      });
    expect(offenders).toEqual([]);
  });

  it("names paths that exist in this repo, so shipkit keeps its registry", () => {
    for (const p of REGISTRY_UNIT_PATHS) expect(existsSync(join(repoRoot, p)), p).toBe(true);
  });
});

// Each case shells out to git a dozen times: ~10s idle, 60s+ under load. The 5s default flakes.
// biome-ignore lint/correctness/usePlaywrightValidDescribeCallback: Vitest describe(name, options, fn), not Playwright
describe("mergeUpstream", { timeout: 120_000 }, () => {
  it("a fork that deleted the unit stays deleted across a sync", () => {
    const { fork } = setup();
    git(fork, "rm", "-rq", "--", ...REGISTRY_UNIT_PATHS);
    git(fork, "commit", "-qm", "drop registry");

    expect(mergeUpstream(fork, "upstream/main")).toEqual({ stripped: true });
    for (const p of REGISTRY_UNIT_PATHS) expect(existsSync(join(fork, p)), p).toBe(false);
    expect(existsSync(join(fork, "public/r/new.json"))).toBe(false);
    expect(git(fork, "show", "HEAD:src/app.ts")).toBe("v2");
    expect(git(fork, "status", "--porcelain")).toBe("");
  });

  it("a registry source takes the plain merge and keeps every unit path", () => {
    const { fork } = setup();
    expect(mergeUpstream(fork, "upstream/main")).toEqual({ stripped: false });
    for (const p of REGISTRY_UNIT_PATHS) expect(existsSync(join(fork, p)), p).toBe(true);
    expect(git(fork, "show", "HEAD:registry.json")).toBe("v2");
    expect(existsSync(join(fork, "public/r/new.json"))).toBe(true);
  });

  it("leaves a conflict outside the unit open for a human", () => {
    const { fork } = setup();
    git(fork, "rm", "-rq", "--", ...REGISTRY_UNIT_PATHS);
    write(fork, "src/app.ts", "fork");
    commit(fork, "drop registry, edit app");
    expect(() => mergeUpstream(fork, "upstream/main")).toThrow(/src\/app\.ts/);
  });

  it("is a no-op when already up to date", () => {
    const { fork } = setup();
    git(fork, "rm", "-rq", "--", ...REGISTRY_UNIT_PATHS);
    git(fork, "commit", "-qm", "drop registry");
    mergeUpstream(fork, "upstream/main");
    expect(mergeUpstream(fork, "upstream/main")).toEqual({ stripped: false });
  });
});
