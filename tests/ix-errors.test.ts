// Copyright 2026 Ix Infrastructure Inc.

/**
 * Ix error records (Ix#733, v0.12.0).
 *
 * An unmapped workspace, an empty graph or an unresolved target now makes a
 * read command print an error record on stdout and exit 1. `safeRun` keeps
 * that stdout on purpose, so every tool has to recognise the record rather than
 * read it as a result -- before this, ix-smells called an unmapped project
 * "clean", ix-trace called a missing symbol "a root entry point" and ix-decide
 * said ALLOW.
 *
 * The fixtures under tests/fixtures/ix-v0.12.0 are real CLI output except
 * `synthetic/` (see its README). Tools run in a child process with a fake `ix`
 * that replays them, for the reason given in tools.test.ts: Bun resolves `ix`
 * from the real process PATH, so an in-process stub would run the real CLI.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { fakePath, writeFakeIx } from "./fake-ix.ts";
import { ixErrorFromLlm, needsMap, parseIxError, parseLlmRecord } from "../runtime/ix-error.ts";

const FIXTURES = path.resolve(import.meta.dir, "fixtures/ix-v0.12.0");
const MANIFEST = JSON.parse(readFileSync(path.join(FIXTURES, "manifest.json"), "utf8")) as Record<
  string,
  { command: string; exit: number }
>;

const fixture = (rel: string) => path.join(FIXTURES, rel);
const read = (rel: string) => readFileSync(fixture(rel), "utf8");
const exitOf = (rel: string) => MANIFEST[rel]?.exit ?? 0;
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * A fake `ix` that replays one command's fixture pair: the `.txt` (llm) body
 * for `--format llm`, the `.json` body otherwise, each with its recorded exit
 * code. `--version` reports 0.12.0 so the llm fast path is live.
 */
function replay(base: string): string {
  const json = `${base}.json`;
  const llm = `${base}.txt`;
  return `
case "\${1:-}" in --version) echo 0.12.0; exit 0 ;; esac
for _a in "$@"; do
  if [ "$_a" = llm ]; then cat ${sq(fixture(llm))}; exit ${exitOf(llm)}; fi
done
cat ${sq(fixture(json))}
exit ${exitOf(json)}`;
}

/** Run `tools/<toolFile>` with `params` against a fake `ix` running `script`. */
async function runTool(
  toolFile: string,
  params: Record<string, unknown>,
  script: string | null,
  env: Record<string, string> = {},
): Promise<string> {
  const dir = mkdtempSync(path.join(tmpdir(), "ix-errors-"));
  try {
    if (script !== null) writeFakeIx(dir, script);
    const runner = path.join(dir, "runner.ts");
    const toolPath = path.resolve(import.meta.dir, `../tools/${toolFile}`);
    writeFileSync(
      runner,
      `import * as tool from ${JSON.stringify(toolPath)};\n` +
        `const out = await tool.execute(${JSON.stringify(params)}, { directory: ${JSON.stringify(dir)} });\n` +
        `process.stdout.write(String(out));\n`,
    );
    const proc = Bun.spawn([process.execPath, runner], {
      env: { ...process.env, PATH: fakePath(dir), IX_DISABLE_LLM_FORMAT: "", ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = await new Response(proc.stdout).text();
    await proc.exited;
    return output;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ─── The parser ──────────────────────────────────────────────────────────────

describe("parseIxError on real v0.12.0 output", () => {
  const unmapped = readdirSync(fixture("unmapped"));

  test("there are unmapped fixtures in both formats", () => {
    expect(unmapped.filter((f) => f.endsWith(".json")).length).toBeGreaterThanOrEqual(4);
    expect(unmapped.filter((f) => f.endsWith(".txt")).length).toBeGreaterThanOrEqual(4);
  });

  for (const file of unmapped) {
    test(`unmapped/${file} is workspace_not_mapped, with Ix's hint`, () => {
      const err = parseIxError(read(`unmapped/${file}`));
      expect(err).not.toBeNull();
      expect(err!.code).toBe("workspace_not_mapped");
      expect(err!.message).toContain("is not inside a mapped Ix workspace");
      expect(err!.hint).toContain("ix map");
      expect(needsMap(err!)).toBe(true);
    });
  }

  for (const name of ["impact", "impact-file", "callers", "trace", "explain"]) {
    for (const ext of ["json", "txt"]) {
      test(`empty-graph/${name}.${ext} is unresolved_target on an empty graph`, () => {
        const err = parseIxError(read(`empty-graph/${name}.${ext}`));
        expect(err).not.toBeNull();
        expect(err!.code).toBe("unresolved_target");
        expect(err!.graphStatus).toBe("empty");
        expect(err!.graphReason).toBe("no_nodes");
        expect(err!.fix).toBe("ix map");
        expect(needsMap(err!)).toBe(true);
      });
    }
  }

  test("a file target keeps its own reason", () => {
    expect(parseIxError(read("empty-graph/impact-file.json"))!.reason).toBe("file_not_found");
    expect(parseIxError(read("empty-graph/impact-file.txt"))!.reason).toBe("file_not_found");
  });

  test("llm and JSON forms of the same miss agree", () => {
    const json = parseIxError(read("empty-graph/impact.json"))!;
    const llm = parseIxError(read("empty-graph/impact.txt"))!;
    expect(llm.code).toBe(json.code);
    expect(llm.message).toBe(json.message);
    expect(llm.message).toBe('No entity found matching "Foo".');
  });

  test("records that are not errors are not mistaken for one", () => {
    for (const rel of [
      "empty-graph/locate.json",
      "empty-graph/smells-list.json",
      "empty-graph/smells-list.txt",
      "empty-graph/stats.json",
      "empty-graph/stats.txt",
      "synthetic/impact-file-low.json",
      "synthetic/impact-degraded.json",
    ]) {
      expect(parseIxError(read(rel))).toBeNull();
    }
    expect(parseIxError("[]")).toBeNull();
    expect(parseIxError("not json")).toBeNull();
    expect(parseIxError('{"error":42}')).toBeNull();
    expect(parseIxError("")).toBeNull();
  });

  test("llm records unescape quoted values", () => {
    const { kind, fields } = parseLlmRecord('error code=x message="a \\"b\\" c\\\\d" dir=/tmp/x');
    expect(kind).toBe("error");
    expect(fields).toEqual({ code: "x", message: 'a "b" c\\d', dir: "/tmp/x" });
    expect(ixErrorFromLlm("graph status=empty")).toBeNull();
  });
});

// ─── Every tool, on every error fixture ──────────────────────────────────────

/** What a tool says when it took the record for a result. */
const SUCCESS_MARKERS = [
  "No code smells detected",
  "Architecture looks clean",
  "root entry point",
  "SAFE TO PROCEED",
  "No matches found",
  "No results.",
  "No subsystems found",
  "none found",
  ":** none",
  "Not found in graph",
  "Verdict:** ALLOW",
  "ix unavailable",
];

type Case = { tool: string; params: Record<string, unknown>; fixture: string };

const CASES: Case[] = [
  { tool: "ix-impact.ts", params: { target: "Foo" }, fixture: "impact" },
  { tool: "ix-trace.ts", params: { symbol: "Foo" }, fixture: "trace" },
  { tool: "ix-neighbors.ts", params: { symbol: "Foo", direction: "callers" }, fixture: "callers" },
  { tool: "ix-explain.ts", params: { symbol: "Foo" }, fixture: "explain" },
];
const UNMAPPED_ONLY: Case[] = [
  // `ix smells` (no --list) fails where `ix smells --list` does; see the README.
  { tool: "ix-smells.ts", params: {}, fixture: "smells-list" },
  { tool: "ix-query.ts", params: { symbol: "Foo" }, fixture: "locate" },
  { tool: "ix-stats.ts", params: {}, fixture: "stats" },
  { tool: "ix-subsystems.ts", params: {}, fixture: "subsystems" },
  { tool: "ix-rank.ts", params: {}, fixture: "rank" },
  { tool: "ix-inventory.ts", params: { path: "src/" }, fixture: "inventory" },
  { tool: "ix-map.ts", params: { include_stats: false }, fixture: "subsystems" },
];

const MATRIX: Array<Case & { scenario: string }> = [
  ...[...CASES, ...UNMAPPED_ONLY].map((c) => ({ ...c, scenario: "unmapped" })),
  ...CASES.map((c) => ({ ...c, scenario: "empty-graph" })),
];

describe("tools report Ix error records as errors", () => {
  for (const c of MATRIX) {
    for (const mode of ["json", "llm"] as const) {
      test(`${c.tool.replace(".ts", "")} on ${c.scenario}/${c.fixture} (${mode} path)`, async () => {
        const out = await runTool(c.tool, c.params, replay(`${c.scenario}/${c.fixture}`), {
          IX_DISABLE_LLM_FORMAT: mode === "json" ? "1" : "",
        });
        expect(out).toContain("Ix returned an error");
        expect(out).toContain(c.scenario === "unmapped" ? "workspace_not_mapped" : "unresolved_target");
        expect(out).toContain("`ix map`");
        for (const marker of SUCCESS_MARKERS) expect(out).not.toContain(marker);
      });
    }
  }

  test("ix-smells on an unmapped project is not 'clean'", async () => {
    const out = await runTool("ix-smells.ts", {}, replay("unmapped/smells-list"), { IX_DISABLE_LLM_FORMAT: "1" });
    expect(out).toContain("This project is not mapped in Ix");
    expect(out).toContain("ix-ingest");
  });

  test("ix-trace on an empty graph passes on Ix's own fix", async () => {
    const out = await runTool("ix-trace.ts", { symbol: "Foo" }, replay("empty-graph/trace"));
    expect(out).toContain("## ix-trace: Foo");
    expect(out).toContain("Ix's fix: `ix map`");
    expect(out).toContain("graph is empty");
  });

  test("a non-map error says it is an error, without the mapping advice", async () => {
    const out = await runTool(
      "ix-trace.ts",
      { symbol: "Foo" },
      `echo '{"error":"ambiguous_target","message":"Ambiguous symbol \\"Foo\\".","candidates":[]}'; exit 1`,
      { IX_DISABLE_LLM_FORMAT: "1" },
    );
    expect(out).toContain("`ambiguous_target`");
    expect(out).toContain("not an empty result");
    expect(out).not.toContain("root entry point");
    expect(out).not.toContain("not mapped");
  });

  test("ix missing is still reported as unavailable, not as an Ix error", async () => {
    const out = await runTool("ix-trace.ts", { symbol: "Foo" }, null);
    expect(out).toContain("ix unavailable");
    expect(out).toContain("ix CLI not found");
    expect(out).not.toContain("Ix returned an error");
  });

  test("a timeout is still reported as unavailable, not as an Ix error", async () => {
    const out = await runTool("ix-smells.ts", {}, "sleep 10", {
      IX_DISABLE_LLM_FORMAT: "1",
      IX_CLI_TIMEOUT_MS: "300",
    });
    expect(out).toContain("ix unavailable");
    expect(out).toContain("timed out");
    expect(out).not.toContain("Ix returned an error");
  }, 20_000);
});

// ─── ix-decide fails closed ──────────────────────────────────────────────────

/** A fake `ix` whose `impact <path>` replays the fixture mapped to that path. */
function impactByPath(map: Record<string, string>): string {
  const arms = Object.entries(map)
    .map(([p, rel]) => `    ${sq(p)}) cat ${sq(fixture(rel))}; exit ${exitOf(rel)} ;;`)
    .join("\n");
  return `
case "\${1:-}" in
  impact)
    case "\${2:-}" in
${arms}
    esac
    ;;
esac
exit 1`;
}

const decide = (params: Record<string, unknown>, script: string | null, env: Record<string, string> = {}) =>
  runTool("ix-decide.ts", params, script, { IX_DISABLE_LLM_FORMAT: "1", ...env });

describe("ix-decide", () => {
  const one = { touched_paths: ["src/foo.ts"] };

  test("REVIEW when ix is not installed", async () => {
    const out = await decide(one, null);
    expect(out).toContain("**Verdict:** REVIEW");
    expect(out).toContain("ix CLI not found");
  });

  test("REVIEW when ix times out", async () => {
    const out = await decide(one, "sleep 10", { IX_CLI_TIMEOUT_MS: "300" });
    expect(out).toContain("**Verdict:** REVIEW");
    expect(out).toContain("timed out");
  }, 20_000);

  test("REVIEW on a workspace_not_mapped record", async () => {
    const out = await decide(one, impactByPath({ "src/foo.ts": "unmapped/impact.json" }));
    expect(out).toContain("**Verdict:** REVIEW");
    expect(out).toContain("workspace_not_mapped");
    expect(out).toContain("`ix map`");
    expect(out).toContain("**Risk:** UNKNOWN");
  });

  test("REVIEW on an unresolved_target record from an empty graph", async () => {
    const out = await decide(one, impactByPath({ "src/foo.ts": "empty-graph/impact-file.json" }));
    expect(out).toContain("**Verdict:** REVIEW");
    expect(out).toContain("unresolved_target");
    expect(out).toContain("Ix's fix: `ix map`");
  });

  test("REVIEW on garbage output", async () => {
    const out = await decide(one, "echo 'Segmentation fault (core dumped)'");
    expect(out).toContain("**Verdict:** REVIEW");
    expect(out).toContain("did not parse");
  });

  test("REVIEW on JSON that is not an impact record", async () => {
    for (const body of ["{}", "[]", '{"risk":"low","dependentCount":0}']) {
      const out = await decide(one, `echo '${body}'`);
      expect(out).toContain("**Verdict:** REVIEW");
      expect(out).not.toContain("ALLOW");
    }
  });

  test("REVIEW when ix exits non-zero with nothing on stdout", async () => {
    const out = await decide(one, "echo 'backend unreachable' >&2; exit 1");
    expect(out).toContain("**Verdict:** REVIEW");
    expect(out).toContain("backend unreachable");
  });

  test("REVIEW when Ix withholds the risk on a hollow graph", async () => {
    const out = await decide(one, impactByPath({ "src/foo.ts": "synthetic/impact-degraded.json" }));
    expect(out).toContain("**Verdict:** REVIEW");
    expect(out).toContain("degraded");
  });

  test("ALLOW on a real low-risk file record, counting Ix's own dependent fields", async () => {
    const out = await decide(one, impactByPath({ "src/foo.ts": "synthetic/impact-file-low.json" }));
    expect(out).toContain("**Verdict:** ALLOW");
    expect(out).toContain("**Risk:** LOW");
    // max(directImporters 1 + directDependents 0, memberLevelCallers 1): the
    // one importer and the one member caller are the same file.
    expect(out).toContain("**Total dependents:** 1");
    expect(out).toContain("**Subsystems affected:** Util");
  });

  test("ALLOW on a real low-risk function record", async () => {
    const out = await decide(
      { touched_paths: ["formatDuration"] },
      impactByPath({ formatDuration: "synthetic/impact-leaf-low.json" }),
    );
    expect(out).toContain("**Verdict:** ALLOW");
    expect(out).toContain("**Total dependents:** 1");
  });

  test("an importer that is also a dependent is counted once (dependentList, Ix v0.14.0+)", async () => {
    // summary says 3 importers + 2 dependents, but Ix's de-duplicated
    // dependentList has 3 rows: two of the dependents are also importers.
    const out = await decide(one, impactByPath({ "src/foo.ts": "synthetic/impact-file-dependentlist.json" }));
    expect(out).toContain("**Total dependents:** 3");
    expect(out).not.toContain("**Total dependents:** 5");
    expect(out).not.toContain("**Total dependents:** 7");
  });

  test("REVIEW on riskLevel high, BLOCK on critical", async () => {
    const high = await decide(one, impactByPath({ "src/foo.ts": "synthetic/impact-file-high.json" }));
    expect(high).toContain("**Verdict:** REVIEW");
    expect(high).toContain("**Risk:** HIGH");
    expect(high).toContain("**Subsystems affected:** CLI, Client");

    const critical = await decide(one, impactByPath({ "src/foo.ts": "synthetic/impact-file-critical.json" }));
    expect(critical).toContain("**Verdict:** BLOCK");
    expect(critical).not.toContain("(unmapped)");
  });

  test("one unassessed file is enough to withhold ALLOW", async () => {
    const out = await decide(
      { touched_paths: ["src/a.ts", "src/b.ts"] },
      impactByPath({ "src/a.ts": "synthetic/impact-file-low.json", "src/b.ts": "empty-graph/impact-file.json" }),
    );
    expect(out).toContain("**Verdict:** REVIEW");
    expect(out).toContain("`src/a.ts` — LOW, 1 dependents");
    expect(out).toContain("`src/b.ts` — UNKNOWN (not assessed)");
  });

  test("paths past the checked five withhold ALLOW", async () => {
    const paths = ["a", "b", "c", "d", "e", "f"].map((n) => `src/${n}.ts`);
    const out = await decide(
      { touched_paths: paths },
      impactByPath(Object.fromEntries(paths.map((p) => [p, "synthetic/impact-leaf-low.json"]))),
    );
    expect(out).toContain("**Verdict:** REVIEW");
    expect(out).toContain("1 path beyond the first 5");
  });

  test("no paths is not a clearance", async () => {
    const out = await decide({ touched_paths: [] }, impactByPath({}));
    expect(out).toContain("**Verdict:** REVIEW");
  });
});

// ─── a JSON error record on a secondary call (#44) ──────────────────────────

/**
 * Since Ix#1043 a failing `--format json` run prints one error record on
 * stdout and exits non-zero (Ix ix-cli/src/cli/errors.ts `emitErrorRecord`;
 * `backendUnreachableError` for the wording). `synthetic/error-backend-
 * unreachable.json` is that record for the default endpoint. These two calls
 * are enrichment with a fallback, so the record must send them to it rather
 * than be read as an empty result.
 */
describe("a JSON error record is an error, not an empty result", () => {
  const UNREACHABLE = "synthetic/error-backend-unreachable.json";

  test("the fixture is the record parseIxError recognises", () => {
    const err = parseIxError(read(UNREACHABLE));
    expect(err?.code).toBe("backend_unreachable");
    expect(err?.hint).toContain("ix docker start");
  });

  test("ix-impact: `ix callers` failing falls back to the callers impact listed", async () => {
    const out = await runTool(
      "ix-impact.ts",
      { target: "runIx" },
      `
case "\${1:-}" in
  impact) cat ${sq(fixture("success/impact-function.json"))}; exit 0 ;;
  callers) cat ${sq(fixture(UNREACHABLE))}; exit 1 ;;
esac
exit 3`,
      { IX_DISABLE_LLM_FORMAT: "1" },
    );
    expect(out).toContain("**Verdict:** REVIEW CALLERS FIRST");
    // success/impact-function.json's callerList names `execute` and `safeRun`.
    expect(out).toContain("**Key callers:**");
    expect(out).toContain("- `execute`");
    expect(out).toContain("Test `execute`");
    expect(out).not.toContain("Review the callers and run tests");
  });

  test("ix-history: listing decisions failing falls back to the briefing's decisions", async () => {
    // A briefing with only the fields ix-history reads (tools/ix-history.ts);
    // Ix Pro's full briefing is not in this repository.
    const briefing = JSON.stringify({
      revision: "42",
      recentDecisions: [{ title: "Keep the graph read-only from hooks", date: "2026-10-01" }],
    });
    const out = await runTool(
      "ix-history.ts",
      { topic: "hooks", include: ["briefing", "decisions"] },
      `
case "\${1:-}" in
  briefing) echo ${sq(briefing)}; exit 0 ;;
  decide|decisions) cat ${sq(fixture(UNREACHABLE))}; exit 1 ;;
esac
exit 3`,
      { IX_DISABLE_LLM_FORMAT: "1" },
    );
    expect(out).toContain("**Revision:** 42");
    expect(out).toContain("Keep the graph read-only from hooks");
    expect(out).toContain("The briefing's decisions below are not filtered by topic.");
    expect(out).not.toContain("**Recent decisions:** none");
  });
});

// ─── ix-history with Ix Pro, and dependents counted once (#51) ──────────────

// The Pro records and error messages are synthetic, based on Pro's source.
// Nothing here runs a real Ix Pro.
describe("ix-history reads what Ix Pro prints", () => {
  const history = (params: Record<string, unknown>, body: string) =>
    runTool("ix-history.ts", params, `${body}\nexit 3`, { IX_DISABLE_LLM_FORMAT: "1" });
  const BRIEFING = JSON.stringify({
    revision: null,
    recentDecisions: [{ id: "d0", name: "From the briefing", rationale: "Not filtered by topic" }],
    openBugs: [{ id: "b1", title: "Cache is stale", severity: "high", status: "open" }],
    recentChanges: [{ patchId: "p1", intent: "Ingest the repo", rev: 7, timestamp: "2026-10-02T00:00:00Z" }],
    activeGoals: [{ id: "g1", name: "Ship the importer" }],
    activePlans: [{ id: "pl1", name: "Importer plan" }],
  });
  const NODES = JSON.stringify([
    { id: "d1", kind: "decision", name: "Keep hooks read-only", attrs: { rationale: "Hooks run on every call" } },
  ]);

  test("Pro is detected with a null revision, and records are named by `name`", async () => {
    const out = await history({}, `case "$1" in briefing) echo ${sq(BRIEFING)}; exit 0 ;; esac`);
    expect(out).not.toContain("Ix Pro not available");
    expect(out).not.toContain("**Revision:**");
    expect(out).toContain("- From the briefing\n  Not filtered by topic");
    expect(out).toContain("- Cache is stale [high]");
    expect(out).toContain("- Ingest the repo (2026-10-02T00:00:00Z)");
    expect(out).toContain("- Ship the importer (g1)");
    expect(out).toContain("- Importer plan (pl1)");
    expect(out).not.toContain("(untitled)");
  });

  /** `history`, plus the ix commands it ran, in order. */
  async function traced(params: Record<string, unknown>, body: string, env: Record<string, string> = {}) {
    const dir = mkdtempSync(path.join(tmpdir(), "ix-history-log-"));
    const log = path.join(dir, "calls.log");
    try {
      const out = await runTool(
        "ix-history.ts",
        params,
        `echo "$*" >> ${sq(log)}\ncase "$1 \${2:-}" in\n  "briefing "*) echo ${sq(BRIEFING)}; exit 0 ;;\n${body}\nesac\nexit 3`,
        { IX_DISABLE_LLM_FORMAT: "1", ...env },
      );
      return { out, calls: readFileSync(log, "utf8").trim().split("\n") };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const UNKNOWN = `"decisions "*) printf "\\n\\033[31merror: unknown command 'decisions'\\033[0m\\n" >&2; exit 1 ;;`;
  // Answers, so a call that should not happen shows up only in the call log.
  const LIST = `"decide list") echo ${sq(NODES)}; exit 0 ;;`;
  const ASKED = ["briefing --format json", "decisions --topic hooks --format json"];
  const ASKED_BOTH = [...ASKED, "decide list --topic hooks --format json"];

  test("newer Pro: `ix decide list` runs only after `decisions` is unknown, whatever `include` says", async () => {
    for (const include of [["briefing"], ["decisions"]]) {
      for (const body of [NODES, `{"decisions":${NODES}}`]) {
        const { out, calls } = await traced(
          { topic: "hooks", include },
          `${UNKNOWN}\n"decide list") echo ${sq(body)}; exit 0 ;;`,
        );
        expect(out).toContain("- Keep hooks read-only\n  Hooks run on every call");
        expect(out).not.toContain("From the briefing");
        expect(out).not.toContain("could not be listed");
        expect(calls).toEqual(ASKED_BOTH);
      }
    }
  });

  test("Pro 0.2.0: `ix decisions` answers, in either shape, and `ix decide` never runs", async () => {
    for (const body of [NODES, `{"decisions":${NODES}}`]) {
      const { out, calls } = await traced({ topic: "hooks" }, `"decisions "*) echo ${sq(body)}; exit 0 ;;\n${LIST}`);
      expect(out).toContain("- Keep hooks read-only");
      expect(out).not.toContain("From the briefing");
      expect(calls).toEqual(ASKED);
    }
  });

  test("no decisions on a topic is none, not the briefing's", async () => {
    const { out, calls } = await traced(
      { topic: "hooks", include: ["decisions"] },
      `"decisions "*) echo "[]"; exit 0 ;;\n${LIST}`,
    );
    expect(out).toContain("**Recent decisions:** none");
    expect(out).not.toContain("From the briefing");
    expect(calls).toEqual(ASKED);
  });

  const unfiltered = (out: string, error: string) => {
    expect(out).toContain(`could not be listed — ${error}`);
    expect(out).toContain("The briefing's decisions below are not filtered by topic.");
    expect(out).toContain("- From the briefing");
    expect(out).not.toContain("Keep hooks read-only");
  };

  test("any other error is shown, the briefing's are labelled, and `ix decide` never runs", async () => {
    const record = JSON.stringify({ error: "backend_unreachable", message: "no backend" });
    for (const [answer, error] of [
      [`echo ${sq(record)}; exit 1`, "no backend"],
      [`echo ${sq(record)}; exit 0`, "no backend"],
      [`echo "error: unknown option '--topic'" >&2; exit 1`, "error: unknown option '--topic'"],
      [`echo "error: unknown command 'decision'" >&2; exit 1`, "error: unknown command 'decision'"],
      [`echo "not json"; exit 0`, "ix printed no list of decisions"],
    ] as const) {
      const { out, calls } = await traced({ topic: "hooks" }, `"decisions "*) ${answer} ;;\n${LIST}`);
      unfiltered(out, error);
      expect(calls).toEqual(ASKED);
    }
  });

  test("a timeout is shown and `ix decide` never runs", async () => {
    const { out, calls } = await traced({ topic: "hooks" }, `"decisions "*) exec sleep 30 ;;\n${LIST}`, {
      IX_CLI_TIMEOUT_MS: "2000",
    });
    unfiltered(out, "ix decisions timed out after 2s");
    expect(calls).toEqual(ASKED);
  }, 15_000);

  test("an error from `ix decide list` is shown too", async () => {
    const { out, calls } = await traced(
      { topic: "hooks" },
      `${UNKNOWN}\n"decide list") echo "no backend" >&2; exit 1 ;;`,
    );
    unfiltered(out, "no backend");
    expect(calls).toEqual(ASKED_BOTH);
  });

  test("without Pro it says so", async () => {
    const out = await history({ topic: "hooks" }, `echo "requires Ix Pro" >&2; exit 1`);
    expect(out).toContain("**Ix Pro not available.**");
  });
});

describe("ix-impact and ix-docs-tool count dependents as ix-decide does", () => {
  test("an importer that is also a dependent is counted once", async () => {
    const ix = `
case "\${1:-}" in
  impact) cat ${sq(fixture("synthetic/impact-file-dependentlist.json"))}; exit 0 ;;
  locate) cat ${sq(fixture("success/locate.json"))}; exit 0 ;;
  overview) cat ${sq(fixture("success/overview.json"))}; exit 0 ;;
esac
exit 3`;
    const env = { IX_DISABLE_LLM_FORMAT: "1" };
    const impact = await runTool("ix-impact.ts", { target: "src/foo.ts" }, ix, env);
    expect(impact).toContain("- Total reaching it: 3");
    const docs = await runTool("ix-docs-tool.ts", { target: "src/foo.ts", depth: "full" }, ix, env);
    expect(docs).toContain("(3 callers/importers/dependents reach it)");
  });
});
