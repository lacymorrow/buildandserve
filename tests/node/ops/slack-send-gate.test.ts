import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const run = promisify(execFile);

const GATE = path.resolve(__dirname, "../../../scripts/slack-send-gate.sh");
const INSTALLER = path.resolve(__dirname, "../../../scripts/slack-send-gate-install.sh");

/** Lacy's DM. Both forms reach the same conversation and both are in live use. */
const DM = "D0A77QE1B9V";
const DM_USER = "U3XC80UUQ";

/**
 * The measured defect class (LAC-8649): 15 byte-identical DMs, 23 characters,
 * non-empty, so `slack-post.sh`'s existing `[ -z "$TEXT" ]` could never fire.
 */
const DEFECT = "Post queue 2026-11-18:$";

/** The shortest legitimate DM in 30 days of history: 73 characters. */
const SHORTEST_REAL = "GitHub mirror on library is working again, after 14d 0h of [api-http-401]";

let dir: string;
let gatePath: string;

/**
 * Exit codes are the contract, because the three TypeScript watchers read them
 * over `spawnSync` and cannot see a bash function's return value.
 */
const SEND = 0;
const DROPPED_FLOOR = 10;
const SUPPRESSED_CEILING = 11;

interface Verdict {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * One gate decision. `script` lets a mutant stand in for the real gate without
 * any other part of the call changing, which is what makes a mutant arm a test
 * of the assert rather than a second test of the gate.
 */
async function check(
  sender: string,
  text: string,
  opts: { channel?: string; env?: Record<string, string>; script?: string } = {}
): Promise<Verdict> {
  const script = opts.script ?? gatePath;
  // spawnSync, not execFile: the gate reads the message on stdin, and
  // execFile has no `input` option, so an execFile call leaves stdin open and
  // the gate's `cat` never returns.
  const result = spawnSync("bash", [script, "--check", sender, opts.channel ?? DM], {
    env: { ...process.env, SLACK_GATE_DIR: dir, ...(opts.env ?? {}) },
    input: text,
    encoding: "utf8",
    timeout: 20_000,
  });
  if (result.error) throw result.error;
  return { code: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** Every decision the gate recorded, oldest first. */
async function records(): Promise<Record<string, unknown>[]> {
  const raw = await readFile(path.join(dir, "decisions.jsonl"), "utf8").catch(() => "");
  return raw
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

/**
 * A copy of the gate with one line changed. Each arm below names the assert it
 * is meant to break, and the paired `expect` is the opposite of the real
 * behaviour: a mutant that still passes the original assert means the assert
 * was never guarding that branch.
 */
async function mutate(sed: string): Promise<string> {
  const target = path.join(dir, `mutant-${Math.random().toString(36).slice(2)}.sh`);
  // sed is spawned directly, never through a shell. The expressions below match
  // lines containing `$len`, `$floor`, `$sender` and friends, and a shell would
  // expand every one of those to the empty string, leaving an expression that
  // matches nothing and a "mutant" identical to the original. That silently
  // turns all five mutant arms green and proves nothing.
  const result = spawnSync("sed", [sed, GATE], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`sed failed: ${result.stderr}`);
  await writeFile(target, result.stdout);
  // Guard against exactly the failure above: a mutant that is byte-identical to
  // the gate is not a mutant.
  const original = await readFile(GATE, "utf8");
  if (result.stdout === original) throw new Error(`mutant did not change anything: ${sed}`);
  await chmod(target, 0o755);
  return target;
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "slack-gate-"));
  gatePath = GATE;
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("the content floor", () => {
  it("drops the measured 23-character defect", async () => {
    const v = await check("post-queue", DEFECT);
    expect(v.code).toBe(DROPPED_FLOOR);
  });

  it("MUTANT drop-the-floor: the defect sends", async () => {
    const mutant = await mutate('s/^  if \\[ "\\$len" -lt "\\$floor" \\]; then$/  if false; then/');
    const v = await check("post-queue", DEFECT, { script: mutant });
    expect(v.code).toBe(SEND);
  });

  it("passes the shortest legitimate DM in 30 days of history", async () => {
    expect(SHORTEST_REAL.length).toBe(73);
    const v = await check("library-mirror-refresh", SHORTEST_REAL);
    expect(v.code).toBe(SEND);
  });

  it("sits inside the measured empty band: 39 drops, 40 sends", async () => {
    const at39 = "x".repeat(39);
    const at40 = "x".repeat(40);
    expect((await check("post-queue", at39)).code).toBe(DROPPED_FLOOR);
    expect((await check("post-queue", at40)).code).toBe(SEND);
  });

  it("measures content, not padding: whitespace cannot buy a message over the floor", async () => {
    // The defect plus 40 characters of newlines and spaces is 63 raw characters
    // and still says nothing. A raw-length floor would pass it.
    const padded = `${DEFECT}\n\n\n\n     \n\n\n\n          \n\n\n\n     `;
    expect(padded.length).toBeGreaterThan(40);
    expect((await check("post-queue", padded)).code).toBe(DROPPED_FLOOR);
  });

  it("MUTANT raw-length floor: the padded defect sends", async () => {
    const mutant = await mutate(
      // The brace expression below is bash string-length syntax inside a
      // single-quoted sed expression, not a JS placeholder. It is the mutant's
      // payload and has to stay literal.
      // biome-ignore lint/suspicious/noTemplateCurlyInString: bash syntax in a sed expression
      's/^  len=\\$(slack_gate_content_length "\\$text")$/  len=${#text}/'
    );
    const padded = `${DEFECT}\n\n\n\n     \n\n\n\n          \n\n\n\n     `;
    expect((await check("post-queue", padded, { script: mutant })).code).toBe(SEND);
  });
});

describe("the per-sender weekly ceiling", () => {
  it("suppresses the eighth send for a sender on the bare default of 7", async () => {
    for (let i = 0; i < 7; i++) {
      const v = await check("bas-projects-db-watch", `${SHORTEST_REAL} #${i}`);
      expect(v.code).toBe(SEND);
    }
    const eighth = await check("bas-projects-db-watch", `${SHORTEST_REAL} #7`);
    expect(eighth.code).toBe(SUPPRESSED_CEILING);
  });

  it("MUTANT drop-the-ceiling-check: the eighth send goes out", async () => {
    const mutant = await mutate(
      's/^  if \\[ "\\$count" -ge "\\$ceiling" \\]; then$/  if false; then/'
    );
    for (let i = 0; i < 8; i++) {
      const v = await check("bas-projects-db-watch", `${SHORTEST_REAL} #${i}`, { script: mutant });
      expect(v.code).toBe(SEND);
    }
  });

  it("honours a declared ceiling above the default, so the governor is not gagged", async () => {
    // usage-governor peaked at 93 DMs in one week over the measured 30 days.
    // A bare default of 7 would have silenced 86 of them.
    for (let i = 0; i < 20; i++) {
      const v = await check("usage-governor", `${SHORTEST_REAL} #${i}`);
      expect(v.code).toBe(SEND);
    }
  });

  it("MUTANT ignore-the-registry: the governor is gagged at 7", async () => {
    const mutant = await mutate(
      's/^  ceiling=\\$(slack_gate_ceiling_for "\\$sender")$/  ceiling=$SLACK_GATE_DEFAULT_CEILING/'
    );
    let suppressed = 0;
    for (let i = 0; i < 20; i++) {
      const v = await check("usage-governor", `${SHORTEST_REAL} #${i}`, { script: mutant });
      if (v.code === SUPPRESSED_CEILING) suppressed++;
    }
    expect(suppressed).toBe(13);
  });

  it("counts a rolling seven days, so a send eight days old does not count", async () => {
    const eightDaysAgo = Math.floor(Date.now() / 1000) - 8 * 86400;
    const stale = Array.from({ length: 20 }, () => `${eightDaysAgo}\tbas-projects-db-watch`).join(
      "\n"
    );
    await writeFile(path.join(dir, "sends.tsv"), `${stale}\n`);
    const v = await check("bas-projects-db-watch", SHORTEST_REAL);
    expect(v.code).toBe(SEND);
  });

  it("does not count its own dropped and suppressed messages as sends", async () => {
    for (let i = 0; i < 10; i++)
      expect((await check("bas-projects-db-watch", DEFECT)).code).toBe(DROPPED_FLOOR);
    // Ten floor drops must leave the whole weekly allowance intact.
    for (let i = 0; i < 7; i++) {
      expect((await check("bas-projects-db-watch", `${SHORTEST_REAL} #${i}`)).code).toBe(SEND);
    }
  });
});

describe("the fleet-dark-watch exemption", () => {
  it("lets the dead-man's switch past the ceiling", async () => {
    // It sent 24 DMs in its busiest measured week and a suppressed outage alarm
    // is strictly worse than a noisy channel (LAC-5366).
    for (let i = 0; i < 30; i++) {
      const v = await check("fleet-dark-watch", `${SHORTEST_REAL} #${i}`);
      expect(v.code).toBe(SEND);
    }
  });

  it("MUTANT drop-the-exemption: the outage alarm is gagged after 7", async () => {
    const mutant = await mutate(
      's/^  if slack_gate_is_exempt "\\$sender"; then$/  if false; then/'
    );
    let suppressed = 0;
    for (let i = 0; i < 30; i++) {
      const v = await check("fleet-dark-watch", `${SHORTEST_REAL} #${i}`, { script: mutant });
      if (v.code === SUPPRESSED_CEILING) suppressed++;
    }
    expect(suppressed).toBeGreaterThan(0);
  });

  it("is an exemption from the ceiling only, never from the floor", async () => {
    const v = await check("fleet-dark-watch", DEFECT);
    expect(v.code).toBe(DROPPED_FLOOR);
  });

  it("is a named exemption, not a ceiling of 999", async () => {
    const { stdout } = await run("bash", [GATE, "--registry"]);
    const row = stdout.split("\n").find((l) => l.startsWith("fleet-dark-watch\t"));
    expect(row).toBeDefined();
    expect(row?.split("\t")[1]).toBe("exempt");
  });
});

describe("the record the Sunday digest reads (LAC-8648)", () => {
  it("records a floor drop with the dropped text", async () => {
    await check("post-queue", DEFECT);
    const rows = await records();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      sender: "post-queue",
      decision: "dropped_floor",
      text: DEFECT,
    });
    expect(rows[0].chars).toBe(23);
  });

  it("records a ceiling suppression with the suppressed text", async () => {
    for (let i = 0; i < 7; i++) await check("bas-projects-db-watch", `${SHORTEST_REAL} #${i}`);
    await check("bas-projects-db-watch", `${SHORTEST_REAL} #suppressed`);
    const rows = await records();
    const sup = rows.filter((r) => r.decision === "suppressed_ceiling");
    expect(sup).toHaveLength(1);
    expect(sup[0]).toMatchObject({ sender: "bas-projects-db-watch", ceiling: 7 });
    expect(sup[0].text).toBe(`${SHORTEST_REAL} #suppressed`);
  });

  it("MUTANT drop-the-suppression-record: the suppression is invisible", async () => {
    const mutant = await mutate('s/^    slack_gate_record "suppressed_ceiling".*$//');
    for (let i = 0; i < 7; i++)
      await check("bas-projects-db-watch", `${SHORTEST_REAL} #${i}`, { script: mutant });
    const v = await check("bas-projects-db-watch", `${SHORTEST_REAL} #gone`, { script: mutant });
    expect(v.code).toBe(SUPPRESSED_CEILING);
    expect((await records()).filter((r) => r.decision === "suppressed_ceiling")).toHaveLength(0);
  });

  it("says loudly on stderr what it dropped, so a false positive is findable", async () => {
    const v = await check("post-queue", DEFECT);
    expect(v.stderr).toContain("post-queue");
    expect(v.stderr).toMatch(/dropped/i);
  });
});

describe("the bounded decision log", () => {
  /** One seeded row of a chosen age, in the shape `slack_gate_record` writes. */
  function row(ageDays: number, i: number): string {
    const ts = Math.floor(Date.now() / 1000) - Math.round(ageDays * 86400);
    return JSON.stringify({
      ts,
      iso: new Date(ts * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"),
      host: "zero",
      sender: "post-queue",
      decision: "dropped_floor",
      chars: 23,
      count7d: 0,
      ceiling: 40,
      exempt: false,
      text_truncated: false,
      text: `seeded ${i}`,
    });
  }

  /** `old` rows 40 days old, `fresh` rows one day old. */
  async function seed(old: number, fresh: number) {
    const lines = [
      ...Array.from({ length: old }, (_, i) => row(40, i)),
      ...Array.from({ length: fresh }, (_, i) => row(1, i)),
    ];
    await writeFile(path.join(dir, "decisions.jsonl"), `${lines.join("\n")}\n`);
  }

  it("drops rows past the 30-day cutoff once the file is over 2000 lines", async () => {
    await seed(1500, 600);
    const v = await check("post-queue", DEFECT);
    expect(v.code).toBe(DROPPED_FLOOR);
    const rows = await records();
    // The 600 inside the window, plus the decision that triggered the trim.
    expect(rows).toHaveLength(601);
    const cutoff = Math.floor(Date.now() / 1000) - 30 * 86400;
    for (const r of rows) expect(Number(r.ts)).toBeGreaterThanOrEqual(cutoff);
  });

  it("leaves the file alone below the line threshold, so the rewrite is not paid per message", async () => {
    // 1900 old rows plus one new one is still under the threshold, and every
    // one of them is older than the cutoff. Trimming here would be correct and
    // still wrong: a rewrite of the whole file on every DM is what the line
    // count exists to avoid.
    await seed(1900, 0);
    await check("post-queue", DEFECT);
    expect(await records()).toHaveLength(1901);
  });

  it("MUTANT drop-the-trim-call: the log grows without bound", async () => {
    const mutant = await mutate('s/^  slack_gate_trim "\\$file"$//');
    await seed(1500, 600);
    await check("post-queue", DEFECT, { script: mutant });
    expect(await records()).toHaveLength(2101);
  });

  it("MUTANT trim-everything: a cutoff in the future takes the rows the digest reads", async () => {
    // Not a cutoff of now: the row just recorded carries this second's ts and
    // would survive it, which makes the arm turn on a clock race. Sixty seconds
    // ahead drops every row there is, so the assert above is pinned to the
    // cutoff and not merely to "the file got shorter".
    const mutant = await mutate(
      "s/^  cutoff=\\$(( \\$(date +%s) - 30 \\* 86400 ))$/  cutoff=$(( $(date +%s) + 60 ))/"
    );
    await seed(1500, 600);
    await check("post-queue", DEFECT, { script: mutant });
    expect(await records()).toHaveLength(0);
  });
});

describe("fail open", () => {
  it("sends when the state directory cannot be written", async () => {
    const locked = path.join(dir, "locked");
    await mkdir(locked);
    await chmod(locked, 0o500);
    const v = await check("post-queue", SHORTEST_REAL, {
      env: {
        SLACK_GATE_DIR: path.join(locked, "state"),
        SLACK_GATE_FALLBACK_DIR: path.join(locked, "fallback"),
      },
    });
    await chmod(locked, 0o700);
    expect(v.code).toBe(SEND);
    expect(v.stderr).toMatch(/fail(ing)? open/i);
  });

  it("MUTANT fail-closed: a full disk silences the channel", async () => {
    const mutant = await mutate("s/^    return 0  # fail open$/    return 1/");
    const locked = path.join(dir, "locked2");
    await mkdir(locked);
    await chmod(locked, 0o500);
    const v = await check("post-queue", SHORTEST_REAL, {
      script: mutant,
      env: {
        SLACK_GATE_DIR: path.join(locked, "state"),
        SLACK_GATE_FALLBACK_DIR: path.join(locked, "fallback"),
      },
    });
    await chmod(locked, 0o700);
    expect(v.code).not.toBe(SEND);
  });

  it("still gates, and still records, on the fallback directory", async () => {
    // zero reached zero bytes free on 2026-11-16. The primary state directory
    // going away must degrade to /tmp, not to no gate and not to no record.
    const locked = path.join(dir, "locked3");
    await mkdir(locked);
    await chmod(locked, 0o500);
    const fallback = path.join(dir, "fallback");
    const v = await check("post-queue", DEFECT, {
      env: { SLACK_GATE_DIR: path.join(locked, "state"), SLACK_GATE_FALLBACK_DIR: fallback },
    });
    await chmod(locked, 0o700);
    expect(v.code).toBe(DROPPED_FLOOR);
    const raw = await readFile(path.join(fallback, "decisions.jsonl"), "utf8");
    expect(JSON.parse(raw.trim())).toMatchObject({ decision: "dropped_floor", text: DEFECT });
  });

  it("sends when the gate is absent entirely, because every sender stubs it", async () => {
    // The stub each sender carries is the fail-open path for a host the gate was
    // never installed on. Asserted against the real stub text in the senders.
    const { stdout } = await run("bash", [
      "-c",
      `grep -c 'slack_gate_allows() { return 0; }' ${JSON.stringify(
        path.resolve(__dirname, "../../../scripts/fleet-dark-watch.sh")
      )}`,
    ]);
    expect(Number(stdout.trim())).toBeGreaterThan(0);
  });
});

describe("scope", () => {
  it("gates both forms of Lacy's DM", async () => {
    expect((await check("post-queue", DEFECT, { channel: DM })).code).toBe(DROPPED_FLOOR);
    expect((await check("post-queue", DEFECT, { channel: DM_USER })).code).toBe(DROPPED_FLOOR);
  });

  it("passes other channels through ungated and unrecorded", async () => {
    // `tools/launchd-domain-drift/domain-drift-check.sh` posts to #dev every ten
    // minutes through the same `slack-post.sh`. The 40-character floor is
    // justified by DM data only, so #dev is not its to police.
    const v = await check("domain-drift", DEFECT, { channel: "dev" });
    expect(v.code).toBe(SEND);
    expect(await records()).toHaveLength(0);
  });
});

describe("the declared-ceiling registry", () => {
  it("declares a ceiling for every sender in the 30-day census", async () => {
    const { stdout } = await run("bash", [GATE, "--registry"]);
    const declared = new Set(
      stdout
        .split("\n")
        .filter(Boolean)
        .map((l) => l.split("\t")[0])
    );
    for (const sender of [
      "usage-governor",
      "fleet-dark-watch",
      "fleet-power-watch",
      "lacy-qa-ping",
      "post-queue",
      "fleet-health-check",
      "paperclip-stranded-watch",
      "tailscale-watchdog",
      "library-mirror-refresh",
      "doug-store-watch-freshness",
      "adhoc",
      "juno-demo-rig",
      "bas-projects-db-watch",
    ]) {
      expect(declared, `no declared ceiling for ${sender}`).toContain(sender);
    }
  });

  it("carries the peak each ceiling was set from beside it, as a fixed constant", async () => {
    const { stdout } = await run("bash", [GATE, "--registry"]);
    const rows = stdout
      .split("\n")
      .filter(Boolean)
      .map((l) => l.split("\t"));
    for (const row of rows) expect(row, `malformed registry row: ${row.join("|")}`).toHaveLength(3);
    const governor = rows.find((r) => r[0] === "usage-governor");
    expect(governor?.[1]).toBe("150");
    expect(governor?.[2]).toBe("93");
  });

  it("never labels column 3 as measured, in the usage block or the registry comment (LAC-10078)", async () => {
    // Column 3 is a constant. Labelled `measured-peak`, it was published to
    // Lacy as live weekly traffic: 93 of 150 when the real count was 10.
    const src = await readFile(GATE, "utf8");
    const usage = src.split("\n").find((l) => l.includes("slack-send-gate.sh --registry"));
    expect(usage).toContain("peak-at-ceiling-set");
    expect(usage).not.toMatch(/measured/);
    const header = src.slice(0, src.indexOf("slack_gate_registry() {"));
    expect(header).not.toMatch(/measured-peak|measured peak/);
    expect(header).toMatch(/never moves/);
  });

  it("labels the count as rolling 7d and per host, from one place (LAC-8667)", async () => {
    const { stdout } = await run("bash", [GATE, "--window"]);
    expect(stdout.trim()).toBe("rolling 7d, per host");
  });

  it("keeps the label out of --registry, which is three columns and nothing else", async () => {
    const { stdout } = await run("bash", [GATE, "--registry"]);
    const rows = stdout.split("\n").filter(Boolean);
    for (const row of rows) expect(row.split("\t")).toHaveLength(3);
    expect(rows.some((l) => l.includes("rolling 7d"))).toBe(false);
  });

  it("says in the registry comment that the ceiling is counted per host", async () => {
    const src = await readFile(GATE, "utf8");
    const header = src.slice(0, src.indexOf("slack_gate_registry() {"));
    expect(header).toMatch(/count is per host/);
    expect(header).toMatch(/usage-governor/);
  });

  it("gives an undeclared sender the bare default of 7, and says so", async () => {
    const { stdout } = await run("bash", [GATE, "--ceiling", "something-new"]);
    expect(stdout.trim()).toBe("7");
  });
});

describe("the slack-post.sh installer", () => {
  /**
   * The real file, as it stands on both hosts before this change. `--force` and
   * the stdin read are carried because `lacy-qa-ping.sh` uses both: it pipes
   * its text and passes `--force`, and a fixture that rejected either would
   * make the caller arms below test a call shape that does not exist.
   */
  const ORIGINAL = `#!/bin/bash
set -u
set -o pipefail
CHANNEL=""; THREAD=""; TEXT=""; FORCE=0; DRY=0; WINDOW=600
while [ $# -gt 0 ]; do
  case "$1" in
    -c|--channel) CHANNEL="$2"; shift 2 ;;
    -m|--text)    TEXT="$2"; shift 2 ;;
    --force)      FORCE=1; shift ;;
    *) echo "slack-post.sh: unknown argument: $1" >&2; exit 2 ;;
  esac
done
if [ -z "$TEXT" ]; then
  [ -t 0 ] && { echo "slack-post.sh: no text (use -m or pipe it on stdin)" >&2; exit 2; }
  TEXT=$(cat)
fi
[ -z "$TEXT" ] && { echo "slack-post.sh: empty message, nothing posted" >&2; exit 2; }
PAYLOAD=$(jq -n --arg channel "$CHANNEL" --arg text "$TEXT" '{channel: $channel, text: $text}')
echo "POSTED:$TEXT"
`;

  /** The three host-local callers, each at its real anchor line. */
  const CALLERS: Record<string, string> = {
    ".paperclip/scripts/usage-governor.py": [
      '        subprocess.run([str(SLACK_POST), "-c", SLACK_DM, "-m", msg], timeout=30,',
      "                       capture_output=True, text=True)",
    ].join("\n"),
    ".paperclip/scripts/lacy-qa-ping.sh": [
      "#!/bin/bash",
      'printf \'%s\' "$TEXT" | "$HOME/.openclaw/scripts/slack-post.sh" -c "$LACY_SLACK" --force $DRY || exit $?',
    ].join("\n"),
    ".paperclip/fleet-health-check.sh": [
      "#!/bin/bash",
      'if out=$(with_timeout 90 "$SLACK_POST" -c "$SLACK_CHANNEL" -m "$1" 2>&1); then',
      '  if out=$(with_timeout 90 "$SLACK_POST" -c "$LACY_DM" -m "$1" 2>&1); then',
    ].join("\n"),
  };

  let host: string;

  beforeEach(async () => {
    host = await mkdtemp(path.join(tmpdir(), "slack-host-"));
    await mkdir(path.join(host, "scripts"), { recursive: true });
    await writeFile(path.join(host, "scripts", "slack-post.sh"), ORIGINAL);
    await chmod(path.join(host, "scripts", "slack-post.sh"), 0o755);
    for (const [rel, body] of Object.entries(CALLERS)) {
      await mkdir(path.join(host, path.dirname(rel)), { recursive: true });
      await writeFile(path.join(host, rel), `${body}\n`);
    }
  });

  afterEach(async () => {
    await rm(host, { recursive: true, force: true });
  });

  /**
   * SLACK_GATE_CALLER_HOME is not optional in a test. Without it the installer
   * defaults to $HOME and a test run would rewrite the live usage-governor,
   * lacy-qa-ping and fleet-health-check on this machine.
   */
  const install = () =>
    run("bash", [INSTALLER], {
      env: {
        ...process.env,
        SLACK_GATE_INSTALL_DIR: path.join(host, "scripts"),
        SLACK_GATE_CALLER_HOME: host,
      },
    } as never);

  it("installs the gate beside slack-post.sh and makes it drop the defect", async () => {
    await install();
    const post = path.join(host, "scripts", "slack-post.sh");
    // Exit 0, not 10. `slack-post.sh`'s contract is that non-zero means the
    // caller should act, and two callers act by retrying or by withholding a
    // dedupe stamp, which would re-gate the same message every tick. A gate
    // refusal is final, so it reads as handled and the text is simply absent.
    const refused = await run("bash", [post, "-c", DM, "--sender", "post-queue", "-m", DEFECT], {
      env: { ...process.env, SLACK_GATE_DIR: dir },
    } as never);
    expect(refused.stdout).not.toContain("POSTED:");
    expect(refused.stderr).toMatch(/dropped/i);
    expect((await records())[0]).toMatchObject({ decision: "dropped_floor", text: DEFECT });
    const { stdout } = await run(
      "bash",
      [post, "-c", DM, "--sender", "post-queue", "-m", SHORTEST_REAL],
      {
        env: { ...process.env, SLACK_GATE_DIR: dir },
      } as never
    );
    expect(stdout).toContain(`POSTED:${SHORTEST_REAL}`);
  });

  it("accepts a caller with no --sender and books it as adhoc", async () => {
    await install();
    const post = path.join(host, "scripts", "slack-post.sh");
    const { stdout } = await run("bash", [post, "-c", DM, "-m", SHORTEST_REAL], {
      env: { ...process.env, SLACK_GATE_DIR: dir },
    } as never);
    expect(stdout).toContain("POSTED:");
    expect((await records())[0]).toMatchObject({ sender: "adhoc", decision: "sent" });
  });

  it("threads --sender through all three host-local callers", async () => {
    await install();
    const governor = await readFile(
      path.join(host, ".paperclip/scripts/usage-governor.py"),
      "utf8"
    );
    expect(governor).toContain('"-c", SLACK_DM, "--sender", "usage-governor", "-m", msg');
    const ping = await readFile(path.join(host, ".paperclip/scripts/lacy-qa-ping.sh"), "utf8");
    expect(ping).toContain('-c "$LACY_SLACK" --sender lacy-qa-ping --force');
    const health = await readFile(path.join(host, ".paperclip/fleet-health-check.sh"), "utf8");
    // Both call sites, the #dev one and the DM one.
    expect(health).toContain('-c "$SLACK_CHANNEL" --sender fleet-health-check -m "$1"');
    expect(health).toContain('-c "$LACY_DM" --sender fleet-health-check -m "$1"');
  });

  it("without a sender id the governor would be gagged, which is why tagging is verified", async () => {
    // 93 DMs in its busiest measured week against the adhoc ceiling of 25.
    const ceiling = await run("bash", [GATE, "--ceiling", "adhoc"]);
    expect(Number(ceiling.stdout.trim())).toBe(25);
    const declared = await run("bash", [GATE, "--ceiling", "usage-governor"]);
    expect(Number(declared.stdout.trim())).toBe(150);
  });

  it("says so loudly and exits non-zero when a caller anchor has moved", async () => {
    await writeFile(
      path.join(host, ".paperclip/scripts/lacy-qa-ping.sh"),
      "#!/bin/bash\n# rewritten\n"
    );
    await expect(install()).rejects.toMatchObject({ code: 1 });
    const result = spawnSync("bash", [INSTALLER], {
      env: {
        ...process.env,
        SLACK_GATE_INSTALL_DIR: path.join(host, "scripts"),
        SLACK_GATE_CALLER_HOME: host,
      },
      encoding: "utf8",
    });
    expect(result.stderr).toContain("CANNOT TAG");
    expect(result.stderr).toContain("lacy-qa-ping");
    // The other two are still tagged: one unreachable caller does not abandon
    // the rest, it just keeps that one sending as adhoc.
    const governor = await readFile(
      path.join(host, ".paperclip/scripts/usage-governor.py"),
      "utf8"
    );
    expect(governor).toContain('"--sender", "usage-governor"');
  });

  /**
   * `--check` is the only read-only way to ask whether the gate a host runs is
   * the gate in the repo, and until LAC-8846 it never looked. It keyed off the
   * patch marker in `slack-post.sh` and the `--sender` tags in the callers, and
   * none of those move when the policy inside `slack-send-gate.sh` changes. So
   * a gate two commits behind printed four clean lines, measured on zero on
   * 2026-11-21 with the Nov 19 build installed and the merged build in hand.
   */
  describe("--check compares the installed gate's bytes (LAC-8846)", () => {
    /** Reported, not written: `--check` found the installed gate stale or absent. */
    const CHECK_STALE = 3;

    /** Stands in for a gate a couple of commits behind: loadable, just not current. */
    const DRIFTED = "#!/usr/bin/env bash\n# the Nov 19 gate\nslack_gate_allows() { return 0; }\n";

    const mutantDirs: string[] = [];

    afterEach(async () => {
      await Promise.all(mutantDirs.map((d) => rm(d, { recursive: true, force: true })));
      mutantDirs.length = 0;
    });

    const installedGate = () => path.join(host, "scripts", "slack-send-gate.sh");

    /** The whole report, whatever its exit. `--check` writes nothing. */
    const checkReport = (installer: string = INSTALLER) =>
      spawnSync("bash", [installer, "--check"], {
        env: {
          ...process.env,
          SLACK_GATE_INSTALL_DIR: path.join(host, "scripts"),
          SLACK_GATE_CALLER_HOME: host,
        },
        encoding: "utf8",
      });

    const sha256 = async (file: string) =>
      createHash("sha256")
        .update(await readFile(file))
        .digest("hex");

    /**
     * A copy of the installer with one line removed, in its own directory with
     * the real gate beside it, because the installer resolves `GATE_SRC` from
     * its own dirname and a mutant in `tmpdir` alone would exit 1 before it
     * reached the branch under test. Same contract as `mutate` above: a mutant
     * byte-identical to the shipped file is not a mutant.
     */
    async function mutateInstaller(sed: string): Promise<string> {
      const src = await mkdtemp(path.join(tmpdir(), "slack-installer-"));
      mutantDirs.push(src);
      const result = spawnSync("sed", [sed, INSTALLER], { encoding: "utf8" });
      if (result.status !== 0) throw new Error(`sed failed: ${result.stderr}`);
      if (result.stdout === (await readFile(INSTALLER, "utf8")))
        throw new Error(`mutant did not change anything: ${sed}`);
      await writeFile(path.join(src, "slack-send-gate.sh"), await readFile(GATE));
      const target = path.join(src, "slack-send-gate-install.sh");
      await writeFile(target, result.stdout);
      await chmod(target, 0o755);
      return target;
    }

    it("says current, and prints the sha, when the installed gate matches the source", async () => {
      await install();
      const report = checkReport();
      expect(report.status).toBe(0);
      // The sha is on the line on purpose. Comparing two hosts means running
      // this on each and reading one value off each report; a bare "current"
      // would only prove each host matches whatever source it was run from.
      expect(report.stdout).toContain(`current: ${installedGate()} ${await sha256(GATE)}`);
    });

    it("says STALE, with both shas, when the installed gate drifts behind the source", async () => {
      await install();
      await writeFile(installedGate(), DRIFTED);
      const report = checkReport();
      expect(report.status).toBe(CHECK_STALE);
      expect(report.stdout).toContain(
        `STALE ${await sha256(installedGate())} vs ${await sha256(GATE)}`
      );
      expect(report.stdout).not.toContain("current:");
    });

    it("MUTANT drop-the-comparison: a drifted gate prints the four clean lines again", async () => {
      await install();
      await writeFile(installedGate(), DRIFTED);
      const blind = await mutateInstaller("/compare_gate || status=/d");
      const report = checkReport(blind);
      expect(report.status).toBe(0);
      expect(report.stdout).not.toContain("STALE");
      expect(report.stdout).toContain("already installed:");
    });

    it("leaves the drifted gate where it is, because --check is a report and not a repair", async () => {
      await install();
      await writeFile(installedGate(), DRIFTED);
      checkReport();
      expect(await readFile(installedGate(), "utf8")).toBe(DRIFTED);
    });

    it("still reports every caller under a stale gate, so one finding does not hide the rest", async () => {
      await install();
      await writeFile(installedGate(), DRIFTED);
      const report = checkReport();
      expect(report.status).toBe(CHECK_STALE);
      for (const rel of Object.keys(CALLERS)) {
        expect(report.stdout).toContain(`tagged: ${path.join(host, rel)}`);
      }
    });

    it("reports a missing gate rather than reading the host as installed", async () => {
      await install();
      await rm(installedGate());
      const report = checkReport();
      expect(report.status).toBe(CHECK_STALE);
      expect(report.stdout).toContain(`MISSING gate: ${installedGate()}`);
      // The marker is still in slack-post.sh, which is exactly the shape that
      // used to read clean. slack-post.sh degrades to sending when it cannot
      // source the library, so an absent gate is silent at send time too.
      expect(report.stdout).toContain("already installed:");
    });

    it("does not call an unpatched host with no gate clean either", async () => {
      const report = checkReport();
      expect(report.stdout).toContain("NOT installed:");
      expect(report.stdout).toContain("MISSING gate:");
      expect(report.status).toBe(CHECK_STALE);
    });

    it("an install clears the finding, which is what makes the report actionable", async () => {
      await install();
      await writeFile(installedGate(), DRIFTED);
      expect(checkReport().status).toBe(CHECK_STALE);
      await install();
      expect(checkReport().status).toBe(0);
    });
  });

  /**
   * The two callers that act on a non-zero exit from `slack-post.sh`, each
   * reproduced at the structure that decides this ticket: a dedupe record
   * written only after the send returned 0, and read on the next tick.
   *
   * `fleet-health-check.sh:791` (`lacy_dm`) returns 1 on a non-zero exit, and
   * its routine-fail caller at :2792 writes the stamp only inside
   * `if lacy_dm ...`. `lacy-qa-ping.sh:89` is `|| exit $?`, so the ledger write
   * at :98 never runs. A withheld dedupe record is a retry: the next tick sends
   * the same text into the gate, which refuses and records it again, every tick
   * until the seven-day window rolls. That is review block 2.
   */
  const FLEET_HEALTH_CALLER = `#!/bin/bash
# Lifted from ~/.paperclip/fleet-health-check.sh:791 (lacy_dm) and :2778-2794
# (the age check, and the stamp written only on success).
set -u
SLACK_POST="$1"; STAMP="$2"; TEXT="$3"
LACY_DM="${DM}"
ROUTINE_FAIL_REPEAT_SEC=43200
lacy_dm() {
  local out
  if out=$("$SLACK_POST" -c "$LACY_DM" --sender fleet-health-check -m "$1" 2>&1); then
    echo "SLACK dm: $out"; return 0
  fi
  echo "ERROR lacy_dm via slack-post.sh failed: $out" >&2; return 1
}
if [ -s "$STAMP" ]; then
  age=$(( $(date +%s) - $(head -1 "$STAMP") ))
  if [ "$age" -lt "$ROUTINE_FAIL_REPEAT_SEC" ]; then
    echo "INFO routine-fail alert suppressed, age $age"
    exit 0
  fi
fi
if lacy_dm "$TEXT"; then
  printf '%s\\n%s\\n' "$(date +%s)" "a-routine" > "$STAMP"
fi
exit 0
`;

  const LACY_QA_PING_CALLER = `#!/bin/bash
# Lifted from ~/.paperclip/scripts/lacy-qa-ping.sh:80-100. The dry-run arm is
# left out: it is not what the exit code question turns on.
set -u
SLACK_POST="$1"; LEDGER_FILE="$2"; TEXT="$3"
LACY_SLACK="${DM}"
if [ -e "$LEDGER_FILE" ]; then
  echo "lacy-qa-ping: already sent for this ask on $(cat "$LEDGER_FILE" 2>/dev/null); not sending again" >&2
  exit 0
fi
printf '%s' "$TEXT" | "$SLACK_POST" -c "$LACY_SLACK" --sender lacy-qa-ping --force || exit $?
umask 077
date -u +%Y-%m-%dT%H:%M:%SZ > "$LEDGER_FILE"
exit 0
`;

  /** Writes a caller fixture into the fake host and returns its path. */
  async function writeCaller(name: string, body: string): Promise<string> {
    const target = path.join(host, "callers", name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, body);
    await chmod(target, 0o755);
    return target;
  }

  /** One launchd tick. SLACK_GATE_DIR is the test's state dir, never the live one. */
  const tick = (script: string, dedupe: string, text: string) =>
    run("bash", [script, path.join(host, "scripts", "slack-post.sh"), dedupe, text], {
      env: { ...process.env, SLACK_GATE_DIR: dir },
    } as never).catch((e: { code?: number }) => e);

  const exists = (p: string) =>
    readFile(p, "utf8")
      .then(() => true)
      .catch(() => false);

  /** Spends a sender's whole declared week, so its next send is suppressed. */
  async function spendTheWeek(sender: string, ceiling: number) {
    const now = Math.floor(Date.now() / 1000);
    const rows = Array.from({ length: ceiling }, () => `${now}\t${sender}`).join("\n");
    await writeFile(path.join(dir, "sends.tsv"), `${rows}\n`);
  }

  /** The declared ceiling, read from the gate so this arm cannot drift from it. */
  async function ceilingFor(sender: string): Promise<number> {
    const { stdout } = await run("bash", [GATE, "--ceiling", sender]);
    const n = Number(stdout.trim());
    expect(n).toBeGreaterThan(0);
    return n;
  }

  /**
   * Puts the pre-fix refusal back: exit 10, or 11 on a ceiling suppression.
   * This is the mutant for block 2, and it has to be the shipped file with one
   * thing changed, so the arms above and below run the same caller fixtures.
   */
  async function restorePreFixExit() {
    const post = path.join(host, "scripts", "slack-post.sh");
    const body = await readFile(post, "utf8");
    expect(
      body.split("\n").filter((l) => l === "  exit 0"),
      "the gate's refusal exit is not where this mutant thinks it is"
    ).toHaveLength(1);
    await writeFile(
      post,
      body.replace(
        "\n  exit 0\n",
        // The brace below is bash parameter expansion in the pre-fix refusal,
        // not a JS placeholder. It is the mutant's payload and has to stay
        // literal, the same way the raw-length mutant's is above.
        // biome-ignore lint/suspicious/noTemplateCurlyInString: bash syntax in a patch string
        '\n  case "${SLACK_GATE_LAST_DECISION:-}" in\n' +
          "    suppressed_ceiling) exit 11 ;;\n" +
          "    *) exit 10 ;;\n" +
          "  esac\n"
      )
    );
  }

  const CALLER_ARMS = [
    { sender: "fleet-health-check", dedupe: "routine-fail.stamp", body: FLEET_HEALTH_CALLER },
    { sender: "lacy-qa-ping", dedupe: "lacy-qa-ping/LAC-8649", body: LACY_QA_PING_CALLER },
  ] as const;

  for (const arm of CALLER_ARMS) {
    const prepare = async () => {
      await install();
      const script = await writeCaller(`${arm.sender}.sh`, arm.body);
      const dedupe = path.join(host, "state", arm.dedupe);
      await mkdir(path.dirname(dedupe), { recursive: true });
      return { script, dedupe };
    };

    it(`${arm.sender} keeps its dedupe record when the floor drops the message, and the next tick does not re-gate`, async () => {
      const { script, dedupe } = await prepare();

      const first = await tick(script, dedupe, DEFECT);
      expect((first as { stdout?: string }).stdout ?? "").not.toContain("POSTED:");
      // Written although nothing was sent. A gate refusal is handled, not
      // deferred, so the caller's dedupe record has to land or the message
      // comes back every tick.
      expect(await exists(dedupe), "dedupe record withheld on a refusal").toBe(true);
      expect(await records()).toHaveLength(1);
      expect((await records())[0]).toMatchObject({
        sender: arm.sender,
        decision: "dropped_floor",
        text: DEFECT,
      });

      const second = await tick(script, dedupe, DEFECT);
      expect((second as { stdout?: string }).stdout ?? "").not.toContain("POSTED:");
      // No second record: the caller read its own dedupe record and never
      // reached the gate.
      expect(await records()).toHaveLength(1);
    });

    it(`${arm.sender} keeps its dedupe record when the ceiling suppresses the message, and the next tick does not re-gate`, async () => {
      const { script, dedupe } = await prepare();
      await spendTheWeek(arm.sender, await ceilingFor(arm.sender));

      const first = await tick(script, dedupe, SHORTEST_REAL);
      expect((first as { stdout?: string }).stdout ?? "").not.toContain("POSTED:");
      expect(await exists(dedupe), "dedupe record withheld on a refusal").toBe(true);
      const rows = await records();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ sender: arm.sender, decision: "suppressed_ceiling" });

      await tick(script, dedupe, SHORTEST_REAL);
      expect(await records()).toHaveLength(1);
    });

    it(`MUTANT pre-fix 10/11 exit: ${arm.sender} withholds its dedupe record and re-gates the same message every tick`, async () => {
      const { script, dedupe } = await prepare();
      await restorePreFixExit();

      // fleet-health-check swallows the non-zero inside lacy_dm and still exits
      // 0; lacy-qa-ping propagates it with `|| exit $?`. Neither exit code is
      // what this arm is about: the dedupe record is.
      await tick(script, dedupe, DEFECT);
      expect(await exists(dedupe)).toBe(false);
      expect(await records()).toHaveLength(1);

      await tick(script, dedupe, DEFECT);
      // Two records for one message, and a third next tick, for seven days.
      expect(await records()).toHaveLength(2);
    });
  }

  it("is idempotent and keeps exactly one backup", async () => {
    await install();
    const first = await readFile(path.join(host, "scripts", "slack-post.sh"), "utf8");
    await install();
    expect(await readFile(path.join(host, "scripts", "slack-post.sh"), "utf8")).toBe(first);
    const { stdout } = await run("bash", [
      "-c",
      `ls ${JSON.stringify(path.join(host, "scripts"))} | grep -c '\\.bak-'`,
    ]);
    expect(Number(stdout.trim())).toBe(1);
  });
});

describe("where a library sender's gate state lands (LAC-8649)", () => {
  /**
   * `fleet-dark-watch.sh` and `library-mirror-refresh.sh` are the two senders
   * that run from cron on library rather than from launchd on a Mac, and they
   * run as root. Library is Unraid: `/root` is rootfs in RAM and `/etc` is
   * regenerated from `/boot/config` at every boot, so the gate's default state
   * directory of `$HOME/.paperclip/state/slack-send-gate` is erased on reboot
   * and is not readable from zero, where the Sunday digest (LAC-8648) runs.
   * Measured 2026-11-19: library `df` reports `rootfs 16G` for `/` against a
   * persistent 932G `/mnt/cachex`, after 24 days of uptime.
   *
   * So each of the two anchors the state directory on the same host-persistent
   * directory it already finds the gate library in: `$PRIMARY_DIR` for
   * fleet-dark-watch, the Slack token's directory for library-mirror-refresh.
   * On library both resolve to one directory, which is what a per-sender weekly
   * counter and a single digest read both want.
   *
   * Each arm below runs the real sender with a probe standing in for the gate
   * library, through the `SLACK_GATE_LIB` hook the senders already honour
   * first. The probe records the `SLACK_GATE_DIR` it was handed and refuses the
   * send, so the sender takes its handled-not-delivered path and no arm here
   * touches the network, a real token, or a live counter.
   */
  const DARK = path.resolve(__dirname, "../../../scripts/fleet-dark-watch.sh");
  const MIRROR = path.resolve(__dirname, "../../../scripts/library-mirror-refresh.sh");

  /** Writes the state dir it was handed, then refuses so nothing is posted. */
  async function probe(): Promise<{ lib: string; out: string }> {
    const out = path.join(dir, "probe-out");
    const lib = path.join(dir, "probe-gate.sh");
    await writeFile(
      lib,
      [
        "#!/usr/bin/env bash",
        `printf '%s\\n' "\${SLACK_GATE_DIR-<unset>}" > ${JSON.stringify(out)}`,
        "slack_gate_allows() { return 1; }",
        "",
      ].join("\n"),
      { mode: 0o755 }
    );
    return { lib, out };
  }

  /**
   * The ambient `SLACK_GATE_DIR` comes from `tests/setup-slack-gate.ts`, which
   * gives every ops test its own directory. These arms are about the default a
   * sender picks when nothing set one, so both keys are removed rather than
   * overridden.
   */
  function bareEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
    delete env.SLACK_GATE_DIR;
    delete env.SLACK_GATE_FALLBACK_DIR;
    return env;
  }

  /** The state dir the sender handed the gate. */
  async function resolvedDir(
    script: string,
    extra: Record<string, string>,
    keepGateDir = false
  ): Promise<string> {
    const { lib, out } = await probe();
    const env = keepGateDir
      ? { ...process.env, ...extra, SLACK_GATE_LIB: lib }
      : bareEnv({ ...extra, SLACK_GATE_LIB: lib });
    spawnSync("bash", [script], { env, encoding: "utf8", timeout: 30_000 });
    return (await readFile(out, "utf8").catch(() => "<never sourced>")).trim();
  }

  /** fleet-dark-watch, pointed at a closed port and its own state dir. */
  function darkEnv(home: string, primary: string): Record<string, string> {
    return {
      HOME: home,
      FLEET_DARK_WATCH_DIR: primary,
      FLEET_DARK_WATCH_URL: "http://127.0.0.1:1/api/health",
      FLEET_DARK_WATCH_NTFY_TOPIC: "",
      FLEET_DARK_WATCH_NTFY_TOPIC_FILE: "/proc/nonexistent/topic",
      FLEET_DARK_WATCH_NTFY_URL: "http://127.0.0.1:1",
    };
  }

  /** library-mirror-refresh, with no GitHub token so it stops early. */
  function mirrorEnv(home: string, tokenDir: string): Record<string, string> {
    return {
      HOME: home,
      LIBRARY_MIRROR_STATE_DIR: path.join(dir, "mirror-state"),
      LIBRARY_MIRROR_TOKEN_FILE: path.join(dir, "no-such-github-token"),
      LIBRARY_MIRROR_SLACK_TOKEN_FILE: path.join(tokenDir, "slack-token"),
      LIBRARY_MIRROR_SLACK_API: "http://127.0.0.1:1/chat.postMessage",
    };
  }

  it("fleet-dark-watch anchors it on its own persistent directory", async () => {
    const primary = path.join(dir, "appdata", "fleet-dark-watch");
    const resolved = await resolvedDir(DARK, darkEnv(path.join(dir, "home"), primary));
    expect(resolved).toBe(path.join(primary, "slack-gate-state"));
  });

  it("library-mirror-refresh anchors it beside the Slack token", async () => {
    const tokenDir = path.join(dir, "appdata", "fleet-dark-watch");
    const resolved = await resolvedDir(MIRROR, mirrorEnv(path.join(dir, "home"), tokenDir));
    expect(resolved).toBe(path.join(tokenDir, "slack-gate-state"));
  });

  it("puts both library senders in one directory, so one digest read covers the host", async () => {
    const shared = path.join(dir, "appdata", "fleet-dark-watch");
    const home = path.join(dir, "home");
    const dark = await resolvedDir(DARK, darkEnv(home, shared));
    const mirror = await resolvedDir(MIRROR, mirrorEnv(home, shared));
    // Named, not just compared: two senders that both resolved to nothing are
    // also equal, and that is the pre-fix behaviour this arm has to fail on.
    expect(dark).toBe(path.join(shared, "slack-gate-state"));
    expect(mirror).toBe(dark);
  });

  it("never lands under $HOME, which is RAM on library", async () => {
    const home = path.join(dir, "home");
    const primary = path.join(dir, "appdata", "fleet-dark-watch");
    for (const resolved of [
      await resolvedDir(DARK, darkEnv(home, primary)),
      await resolvedDir(MIRROR, mirrorEnv(home, primary)),
    ]) {
      expect(resolved.startsWith(home)).toBe(false);
      expect(resolved).not.toBe("<unset>");
      expect(resolved).not.toBe("<never sourced>");
    }
  });

  it("still yields to an explicit SLACK_GATE_DIR, so the test setup and installer keep working", async () => {
    const explicit = path.join(dir, "explicitly-set");
    const resolved = await resolvedDir(
      DARK,
      { ...darkEnv(path.join(dir, "home"), path.join(dir, "appdata")), SLACK_GATE_DIR: explicit },
      true
    );
    expect(resolved).toBe(explicit);
  });

  /**
   * One mutant per sender: the default is deleted and nothing else changes, so
   * the gate is handed whatever the ambient environment holds. Both arms above
   * would pass against a sender that merely happened to run in a directory
   * matching the expectation; these prove the added lines are what put it there.
   */
  async function withoutTheDefault(src: string): Promise<string> {
    const body = await readFile(src, "utf8");
    const mutated = body
      .split("\n")
      .filter((line) => !/^SLACK_GATE_DIR=/.test(line) && !/^export SLACK_GATE_DIR$/.test(line))
      .join("\n");
    if (mutated === body) throw new Error(`mutant is identical to ${src}: nothing was removed`);
    const target = path.join(dir, `mutant-${path.basename(src)}`);
    await writeFile(target, mutated, { mode: 0o755 });
    return target;
  }

  it("mutant: fleet-dark-watch without the default hands the gate nothing", async () => {
    const primary = path.join(dir, "appdata", "fleet-dark-watch");
    const resolved = await resolvedDir(
      await withoutTheDefault(DARK),
      darkEnv(path.join(dir, "home"), primary)
    );
    expect(resolved).toBe("<unset>");
  });

  it("mutant: library-mirror-refresh without the default hands the gate nothing", async () => {
    const tokenDir = path.join(dir, "appdata", "fleet-dark-watch");
    const resolved = await resolvedDir(
      await withoutTheDefault(MIRROR),
      mirrorEnv(path.join(dir, "home"), tokenDir)
    );
    expect(resolved).toBe("<unset>");
  });
});
