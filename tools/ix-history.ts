// Copyright 2026 Ix Infrastructure Inc.

/**
 * ix-history — revision and history lookup
 *
 * Returns change history, recent decisions, and recorded bugs
 * for a symbol or the workspace. Requires Ix Pro.
 */

import { failureDetail, runIx } from "../runtime/cli.ts";
import { formatIxError, parseIxError, type IxError } from "../runtime/ix-error.ts";
import { toolCwd } from "../runtime/paths.ts";

export const name = "ix-history";
export const description =
  "Get change history, recorded decisions, and known bugs for a symbol or workspace. Requires Ix Pro. Returns empty results gracefully if Pro is unavailable.";

export const parameters = {
  type: "object",
  properties: {
    topic: {
      type: "string",
      description:
        "Optional: symbol or topic to filter history/decisions to. Omit for workspace-wide summary.",
    },
    include: {
      type: "array",
      items: {
        type: "string",
        enum: ["decisions", "bugs", "changes", "briefing"],
      },
      description:
        "What to fetch. Default: ['briefing'] which returns all available context.",
      default: ["briefing"],
    },
  },
  required: [],
} as const;

type Params = {
  topic?: string;
  include?: ("decisions" | "bugs" | "changes" | "briefing")[];
};

type Context = {
  directory: string;
  worktree?: string;
};

export async function execute(
  params: Params,
  context: Context
): Promise<string> {
  const dir = toolCwd(context);
  const include = params.include ?? ["briefing"];

  // Pro is there when `ix briefing` succeeds. Not when it has a `revision`:
  // that is null until something has been ingested. On OSS `ix briefing` is a
  // Pro stub that exits non-zero with nothing on stdout. A Pro CLI that cannot
  // answer (unmapped workspace, empty graph) says so in an error record; that
  // is not "Pro is unavailable".
  let proAvailable = false;
  let briefingData: Briefing = {};
  let briefingErr: IxError | null = null;
  const briefing = await runIx(["briefing", "--format", "json"], dir);
  if (briefing?.stdout.trim()) {
    briefingErr = parseIxError(briefing.stdout);
    const parsed = briefing.exitCode === 0 && !briefingErr ? parseJson(briefing.stdout) : null;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      proAvailable = true;
      briefingData = parsed as Briefing;
    }
  }

  if (!proAvailable && briefingErr) {
    return formatIxError(`## ix-history${params.topic ? `: ${params.topic}` : ""}`, briefingErr);
  }

  if (!proAvailable) {
    return [
      `## ix-history${params.topic ? `: ${params.topic}` : ""}`,
      "",
      "**Ix Pro not available.** History, decisions, and bug tracking require Ix Pro.",
      "",
      "_Graph-based features (ix-query, ix-neighbors, ix-impact, ix-map) work without Pro._",
    ].join("\n");
  }

  const sections: string[] = [
    `## ix-history${params.topic ? `: ${params.topic}` : ""}`,
    "",
  ];
  if (briefingData.revision != null) sections.push(`**Revision:** ${briefingData.revision}`, "");

  // Decisions
  if (include.includes("decisions") || include.includes("briefing")) {
    const found = params.topic ? await fetchDecisions(params.topic, dir) : null;
    if (found && "error" in found) {
      sections.push(
        `**Decisions on this topic:** could not be listed — ${found.error}`,
        "The briefing's decisions below are not filtered by topic.",
        "",
      );
    }
    sections.push(
      formatDecisions(found && "decisions" in found ? found.decisions : rows<Decision>(briefingData.recentDecisions)),
    );
  }

  // Bugs
  if (include.includes("bugs") || include.includes("briefing")) {
    sections.push(formatBugs(rows<Bug>(briefingData.openBugs)));
  }

  // Recent changes
  if (include.includes("changes") || include.includes("briefing")) {
    sections.push(formatChanges(rows<Change>(briefingData.recentChanges)));
  }

  // Goals and plans (briefing only)
  if (include.includes("briefing")) {
    const goals = rows<Named>(briefingData.activeGoals);
    const plans = rows<Plan>(briefingData.activePlans);
    if (goals.length > 0) sections.push(formatGoals(goals));
    if (plans.length > 0) sections.push(formatPlans(plans));
  }

  return sections.join("\n");
}

/** The `ix briefing --format json` fields this tool reads. */
type Briefing = {
  revision?: number | string | null;
  recentDecisions?: unknown;
  openBugs?: unknown;
  recentChanges?: unknown;
  activeGoals?: unknown;
  activePlans?: unknown;
};

// Ix Pro names most records with `name`, bugs with `title`; a decision listed
// by `ix decide list` is a graph node, with its rationale under `attrs`.
type Named = { name?: string; title?: string; id?: string; attrs?: { title?: string; rationale?: string } | null };
type Decision = Named & { rationale?: string; summary?: string; date?: string };
type Bug = Named & { severity?: string; affects?: string };
type Plan = Named & { status?: string };
type Change = { intent?: string | null; summary?: string; timestamp?: string | null; date?: string; author?: string };

function titleOf(r: Named): string {
  return r.title || r.name || r.attrs?.title || "(untitled)";
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The records in a list field; none when the field is null, missing or not a list. */
function rows<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value.filter((r) => r !== null && typeof r === "object") as T[]) : [];
}

type DecisionsResult = { decisions: Decision[] } | { error: string };

/**
 * The decisions on `topic`, or why they could not be listed.
 *
 * Ix Pro 0.2.0 and older have `ix decisions`; newer Pro replaced it with
 * `ix decide list`. `ix decisions` always runs first, and `ix decide list` only
 * when ix says it has no such command, not after any other error (a backend
 * that is down, a timeout): Pro 0.2.0 has no `list` subcommand, and its
 * `ix decide` records decisions. Both commands print a bare array;
 * `{"decisions": [...]}` is accepted too. An error record is an error, never
 * "no decisions".
 */
async function fetchDecisions(topic: string, dir: string): Promise<DecisionsResult> {
  const options = ["--topic", topic, "--format", "json"];
  let run = await runIx(["decisions", ...options], dir);
  if (run && !run.timedOut && run.exitCode !== 0 && UNKNOWN_DECISIONS.test(stripAnsi(run.stderr))) {
    run = await runIx(["decide", "list", ...options], dir);
  }
  const ixErr = run ? parseIxError(run.stdout) : null;
  if (ixErr) return { error: ixErr.message };
  if (!run || run.exitCode !== 0) return { error: stripAnsi(failureDetail(run)) };
  const parsed = parseJson(run.stdout);
  const list = Array.isArray(parsed) ? parsed : (parsed as { decisions?: unknown } | null)?.decisions;
  return Array.isArray(list) ? { decisions: rows<Decision>(list) } : { error: "ix printed no list of decisions" };
}

const UNKNOWN_DECISIONS = /^error: unknown command 'decisions'/m;

/** ix colours its stderr even when piped. */
function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

function formatDecisions(decisions: Decision[]): string {
  if (decisions.length === 0) return "**Recent decisions:** none\n";
  const lines = [`**Recent decisions** (${decisions.length}):`];
  for (const d of decisions.slice(0, 5)) {
    const date = d.date ? ` — ${d.date}` : "";
    lines.push(`- ${titleOf(d)}${date}`);
    const why = d.summary || d.rationale || d.attrs?.rationale;
    if (why) lines.push(`  ${why}`);
  }
  return lines.join("\n") + "\n";
}

function formatBugs(bugs: Bug[]): string {
  if (bugs.length === 0) return "**Open bugs:** none\n";
  const lines = [`**Open bugs** (${bugs.length}):`];
  for (const b of bugs.slice(0, 5)) {
    const sev = b.severity ? ` [${b.severity}]` : "";
    const affects = b.affects ? ` — affects \`${b.affects}\`` : "";
    lines.push(`- ${titleOf(b)}${sev}${affects}`);
  }
  return lines.join("\n") + "\n";
}

function formatChanges(changes: Change[]): string {
  if (changes.length === 0) return "**Recent changes:** none\n";
  const lines = [`**Recent changes** (${changes.length}):`];
  for (const c of changes.slice(0, 5)) {
    const when = c.date || c.timestamp;
    const date = when ? ` (${when})` : "";
    const author = c.author ? ` by ${c.author}` : "";
    lines.push(`- ${c.summary || c.intent || "(no summary)"}${author}${date}`);
  }
  return lines.join("\n") + "\n";
}

function formatGoals(goals: Named[]): string {
  if (goals.length === 0) return "";
  const lines = ["**Active goals:**"];
  for (const g of goals) {
    const id = g.id ? ` (${g.id})` : "";
    lines.push(`- ${titleOf(g)}${id}`);
  }
  return lines.join("\n") + "\n";
}

function formatPlans(plans: Plan[]): string {
  if (plans.length === 0) return "";
  const lines = ["**Active plans:**"];
  for (const p of plans) {
    const id = p.id ? ` (${p.id})` : "";
    const status = p.status ? ` [${p.status}]` : "";
    lines.push(`- ${titleOf(p)}${id}${status}`);
  }
  return lines.join("\n") + "\n";
}
