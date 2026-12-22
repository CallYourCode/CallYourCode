/* pi's subagents in the app's agents bar.
 *
 * pi-subagents (the npm package pi agents run their subagents through) writes
 * each background run's live state to <root>/async-subagent-runs/<runId>/
 * status.json: the parent session file (sessionId), state, start/end, the run's
 * display name (`name`, newer pi-subagents), the agent, task title and model per
 * step, token totals and the runner pid. That
 * is the same fact claude's transcript gives readAgentRuns, so a pi pane's runs
 * are read straight from there and shaped as AgentRun rows the bar already
 * renders. There is no stop from the bar (owner, 2026-09-24): ask the agent.
 *
 * Root: PI_SUBAGENTS_TEMP_ROOT, else <tmpdir>/pi-subagents-uid-<uid>, the rule
 * pi-subagents' shared/types.js uses for the same user. */

import { tmpdir } from "node:os";
import { join } from "node:path";
import { readdir, readFile, stat } from "node:fs/promises";
import type { AgentRun } from "../sessions/session-events.ts";

// Finished runs stay in the bar this long, like a recent claude subagent.
const RECENT_MS = 24 * 60 * 60 * 1000;
// How many rows a session returns, filled with finished runs only after every
// running one (rowsForSession): it bounds the recent history, not the live set.
const MAX_RUNS = 20;

export function piSubagentsRoot(env: Record<string, string | undefined> = process.env): string {
  const own = env.PI_SUBAGENTS_TEMP_ROOT?.trim();
  if (own) return own;
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  return join(tmpdir(), uid !== null ? `pi-subagents-uid-${uid}` : "pi-subagents-shared");
}

type Step = { agent?: string; sessionName?: string; model?: string };
type Status = {
  runId?: string; sessionId?: string; mode?: string; state?: string; pid?: number; name?: unknown;
  startedAt?: number; endedAt?: number; lastUpdate?: number;
  steps?: Step[]; totalTokens?: { total?: number };
};

function pidAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as { code?: string }).code === "EPERM"; }
}

// The run's display name as pi-subagents records it (status.json `name`): the
// short name the LAUNCHING agent gave the run, already composed with its
// workflow's name for a workflow child ("Workout Timer: build with fixes").
// Shown verbatim. It is display data, so anything that is not a non-empty
// string is ignored and the row falls back to agent + session name, as for runs
// launched before names existed. Terminal escape sequences are dropped whole and
// other control characters and runs of whitespace flattened, so one bad record
// cannot break or recolour the one-line row.
const NAME_CAP = 120;
// eslint-disable-next-line no-control-regex
const ESCAPES = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|(?:\u001b[\]PX^_]|[\u0090\u0098\u009d-\u009f])[\s\S]*?(?:\u0007|\u001b\\|\u009c|$)|\u001b[\s\S]?/g;
function displayName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const flat = v.replace(ESCAPES, " ").replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]+/g, " ").replace(/\s+/g, " ").trim();
  if (!flat) return null;
  return flat.length > NAME_CAP ? `${flat.slice(0, NAME_CAP - 3)}...` : flat;
}

function tokensLabel(n: unknown): string | null {
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return null;
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(Math.round(n));
}

/** The bar row for one subagent status.json, or null when it is not this session's subagent. */
export function runFromStatus(s: Status, sessionPath: string, now: number, alive = pidAlive): AgentRun | null {
  if (!s || s.sessionId !== sessionPath || typeof s.runId !== "string") return null;
  // Workflow wrappers use the parent pi pid, not a subagent runner. Their
  // children have their own status.json rows, including after completion.
  if (s.mode === "workflow") return null;
  const startedAt = typeof s.startedAt === "number" ? s.startedAt : null;
  if (startedAt === null) return null;
  const step = (Array.isArray(s.steps) && s.steps[0]) || {};
  // "running" with its runner gone is a run that died: close it at its last word
  const running = s.state === "running" && alive(s.pid);
  const endedTs = running ? null
    : typeof s.endedAt === "number" ? s.endedAt
    : typeof s.lastUpdate === "number" ? s.lastUpdate : startedAt;
  if (!running && now - (endedTs ?? startedAt) > RECENT_MS) return null;
  const agent = step.agent || "subagent";
  const title = (step.sessionName || "").replace(new RegExp(`^${agent}:\\s*`), "").trim();
  const model = typeof step.model === "string" ? step.model.split("/").pop() : undefined;
  return {
    toolUseId: `pi-subagent:${s.runId}`,
    agentId: s.runId,
    ts: startedAt,
    desc: displayName(s.name) ?? (title ? `${agent}: ${title}` : agent),
    endedTs,
    tokens: tokensLabel(s.totalTokens?.total),
    source: "pi",
    ...(model ? { model } : {}),
  };
}

/** One session's rows from a set of parsed statuses, newest last, capped: the
 *  shared shape both the direct read and the cache read return.
 *
 *  The cap keeps EVERY running run and fills what is left of MAX_RUNS with the
 *  newest finished ones. It used to keep the newest MAX_RUNS by start time, so
 *  a long run in a busy session fell off once 20 newer runs had started behind
 *  it, still running: on 2026-12-22 a pi subagent started at 16:37 was
 *  missing at 17:53 from both the agents bar ("5 agents running") and the chats
 *  list chip (subagent-count.ts counts these same rows) while 6 ran. A running
 *  count is only true if no running row is ever cut. */
function rowsForSession(statuses: Iterable<Status>, sessionPath: string, now: number, alive: typeof pidAlive): AgentRun[] {
  const running: AgentRun[] = [];
  const finished: AgentRun[] = [];
  for (const s of statuses) {
    const r = runFromStatus(s, sessionPath, now, alive);
    if (r) (r.endedTs === null ? running : finished).push(r);
  }
  finished.sort((a, b) => a.ts - b.ts);
  const room = Math.max(0, MAX_RUNS - running.length);
  return [...running, ...(room ? finished.slice(-room) : [])].sort((a, b) => a.ts - b.ts);
}

/** This pi session's subagent runs, newest last (the bar's order). Uncached: a
 *  full readdir + read + parse of every run, kept for the pi pane reader and as
 *  the equivalence oracle for the cache below. */
export async function readPiSubagentRuns(sessionPath: string, root = piSubagentsRoot(), now = Date.now()): Promise<AgentRun[]> {
  const dir = join(root, "async-subagent-runs");
  let names: string[];
  try { names = await readdir(dir); } catch { return []; }
  const statuses: Status[] = [];
  await Promise.all(names.map(async (n) => {
    try {
      statuses.push(JSON.parse(await readFile(join(dir, n, "status.json"), "utf8")) as Status);
    } catch { /* a run mid-write or gone: skip it */ }
  }));
  return rowsForSession(statuses, sessionPath, now, pidAlive);
}

/* THE SHARED PI RUNS CACHE.
 *
 * The count poll (subagent-count.ts) and the in-chat agents bar route
 * (routes/session-ops.ts) both want every live pi session's runs, and the runs
 * of ALL sessions live intermixed in one dir: <root>/async-subagent-runs. A
 * per-session readPiSubagentRuns re-read the WHOLE dir (~450 status.json,
 * ~9 MB, ~450 JSON.parse) for each of the 11-16 live pi panes every 8 s -- the
 * same bytes, read and parsed a dozen times a tick, growing with retained runs.
 *
 * So the scan is done ONCE per poll into this module-level cache, keyed by run
 * dir, and a run's status.json is re-read only when its mtime or size moved
 * since the last scan (a run starting, stepping or finishing is a write, so an
 * unchanged file is an unchanged run). Removed run dirs are dropped. Steady
 * state -- no run changed -- is a readdir plus one stat per run, no reads and no
 * parses. Both callers read their session's rows out of the cache; the rows are
 * shaped fresh each read (now + pid liveness), so output is byte-identical to
 * readPiSubagentRuns for the same status.json set. */
type CacheEntry = { mtimeMs: number; size: number; status: Status | null };
const statusCache = new Map<string, CacheEntry>();
let lastScanAt = 0;

// A route hit within this window of the last scan reads the cache as-is; older
// than this, it refreshes first so a between-polls request is not stale.
const ROUTE_STALE_MS = 3000;

/** Rescan the pi runs dir into the cache: readdir + stat each status.json, only
 *  re-reading+parsing a run whose mtime or size changed, dropping entries for
 *  run dirs that are gone. Runs once per poll for all sessions. */
export async function refreshPiSubagentCache(root = piSubagentsRoot(), now = Date.now()): Promise<void> {
  const dir = join(root, "async-subagent-runs");
  let names: string[];
  try { names = await readdir(dir); } catch { statusCache.clear(); lastScanAt = now; return; }
  const seen = new Set<string>();
  await Promise.all(names.map(async (n) => {
    const runDir = join(dir, n);
    let st: { mtimeMs: number; size: number };
    try { st = await stat(join(runDir, "status.json")); } catch { return; } // no status.json (yet)
    seen.add(runDir);
    const prev = statusCache.get(runDir);
    if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) return; // unchanged: no re-read
    let status: Status | null = null;
    try { status = JSON.parse(await readFile(join(runDir, "status.json"), "utf8")) as Status; }
    catch { status = null; } // mid-write or broken: cached null, re-read when it next moves
    statusCache.set(runDir, { mtimeMs: st.mtimeMs, size: st.size, status });
  }));
  for (const k of statusCache.keys()) if (!seen.has(k)) statusCache.delete(k);
  lastScanAt = now;
}

/** One pi session's runs from the cache (no I/O), newest last, capped. Identical
 *  to readPiSubagentRuns' output for the same status.json set. */
export function piSubagentRunsCached(sessionPath: string, now = Date.now(), alive = pidAlive): AgentRun[] {
  const statuses: Status[] = [];
  for (const e of statusCache.values()) if (e.status) statuses.push(e.status);
  return rowsForSession(statuses, sessionPath, now, alive);
}

/** The route's read: refresh first only when the cache is more than a few
 *  seconds stale (the 8s poll keeps it warm), then serve from the cache. */
export async function piSubagentRunsFresh(sessionPath: string, root = piSubagentsRoot(), now = Date.now()): Promise<AgentRun[]> {
  if (now - lastScanAt > ROUTE_STALE_MS) await refreshPiSubagentCache(root, now);
  return piSubagentRunsCached(sessionPath, now);
}

/** TEST ONLY: empty the cache so a cache test starts cold. */
export function resetPiSubagentCacheForTest(): void {
  statusCache.clear();
  lastScanAt = 0;
}
