// External uptime check for Orbit: runs OUTSIDE the server (a scheduled GitHub Actions job), so it
// can tell when the whole server is down, which nothing inside it can.
//
//   ORBIT_URL=https://orbit.melsho.com FLEET_HEALTH_TOKEN=… NTFY_URL=https://ntfy.sh/<topic> \
//   [UPTIME_STATE_FILE=.uptime/state.json] [UPTIME_LOOP_MINUTES=340 UPTIME_EVERY_SECONDS=300] node scripts/uptime/check.mjs
//
// GitHub starts scheduled runs when it can: a */5 schedule ran every 3 to 6 hours in practice. So one
// run checks every UPTIME_EVERY_SECONDS for UPTIME_LOOP_MINUTES (Actions minutes are free in a public
// repo, a job may last six hours) and the workflow then starts the next run itself; the schedule is
// only the fallback that restarts the chain if it ever breaks. Without UPTIME_LOOP_MINUTES: one check.
//
// Each run reads /api/ready (is the app up?) and /api/health/fleet (is every store's worker alive,
// are backups recent?). It pages only on CHANGES, so a known problem does not ring every 5 minutes:
// the last state seen is kept in UPTIME_STATE_FILE; a new or different problem sends a push (ntfy),
// and the first healthy run after one sends «back to normal». Self-contained (Node 22, no
// dependencies) so it can run from a separate public repo, where Actions minutes are free.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** Numbers change every run («sin latido hace 46871 min»): the same problem must keep its identity. */
export const normalizeProblem = (text) => String(text).replace(/\d+([.,]\d+)?/g, '#').trim();

/** The state a run sees: down (the app does not answer), degraded (named problems) or ok. */
export function summarize({ ready, fleet }) {
  if (!ready.ok) return { status: 'down', problems: [`la app no responde (${ready.detail})`] };
  if (fleet.unauthorized) return { status: 'degraded', problems: ['el monitor no tiene un token válido para /api/health/fleet'] };
  if (fleet.error) return { status: 'degraded', problems: [`/api/health/fleet no responde bien (${fleet.error})`] };
  const problems = [];
  for (const store of fleet.body?.stores ?? []) {
    for (const problem of store.problems ?? []) problems.push(`${store.slug === '_platform' ? 'plataforma' : store.slug}: ${problem}`);
  }
  return problems.length ? { status: 'degraded', problems } : { status: 'ok', problems: [] };
}

export const signature = (state) => [state.status, ...state.problems.map(normalizeProblem).sort()].join('|');

/** What to do given the open incident's last signature (null when none is open) and this run. */
export function decide(previousSignature, state) {
  const current = signature(state);
  if (state.status === 'ok') return previousSignature === null ? { action: 'none' } : { action: 'resolve' };
  if (previousSignature === null) return { action: 'open', signature: current };
  if (previousSignature === current) return { action: 'none' };
  return { action: 'update', signature: current };
}

async function probe(url, { attempts = 3, waitMs = 20000, timeoutMs = 15000 } = {}) {
  let detail = '';
  for (let i = 0; i < attempts; i += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'orbit-uptime' } });
      if (response.ok) return { ok: true, status: response.status, response };
      detail = `HTTP ${response.status}`;
      if (response.status === 401 || response.status === 503) return { ok: false, status: response.status, response, detail };
    } catch (error) {
      detail = error?.name === 'TimeoutError' ? `sin respuesta en ${timeoutMs / 1000} s` : String(error?.message ?? error);
    }
    if (i < attempts - 1) await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
  return { ok: false, detail };
}

async function readFleet(base, token) {
  if (!token) return { unauthorized: true };
  const result = await probe(`${base}/api/health/fleet?token=${encodeURIComponent(token)}`);
  if (result.status === 401) return { unauthorized: true };
  if (!result.response) return { error: result.detail };
  try { return { body: await result.response.json() }; } catch { return { error: 'respuesta que no es JSON' }; }
}

/** The last state seen, kept between runs in a small file (the workflow persists it with actions/cache). */
function readState(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

async function push(title, message, priority) {
  const url = process.env.NTFY_URL;
  if (!url) return;
  const response = await fetch(url, { method: 'POST', body: message, headers: { Title: title, Priority: String(priority), Tags: priority >= 4 ? 'rotating_light' : priority <= 2 ? 'white_check_mark' : 'warning' } });
  if (!response.ok) console.error(`ntfy: HTTP ${response.status}`);
}

async function main() {
  const base = (process.env.ORBIT_URL || 'https://orbit.melsho.com').replace(/\/$/, '');
  const stateFile = process.env.UPTIME_STATE_FILE || '.uptime/state.json';
  const ready = await probe(`${base}/api/ready`);
  const fleet = ready.ok ? await readFleet(base, process.env.FLEET_HEALTH_TOKEN) : {};
  const state = summarize({ ready, fleet });
  const previous = readState(stateFile);
  const decision = decide(previous?.signature ?? null, state);
  // Only the status in the log: in a public repo the log is public, and store names are not.
  console.log(`${state.status} (${state.problems.length} problem(s)) → ${decision.action}`);

  const title = state.status === 'down' ? 'Orbit no responde' : 'Orbit: hay algo para revisar';
  if (decision.action === 'open' || decision.action === 'update') {
    await push(title, state.problems.join('\n'), state.status === 'down' ? 5 : 3);
  } else if (decision.action === 'resolve') {
    await push('Orbit volvió a la normalidad', 'El monitor externo ve todo en orden.', 2);
  }
  mkdirSync(dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, JSON.stringify(state.status === 'ok' ? { signature: null } : { signature: signature(state), since: previous?.since ?? new Date().toISOString() }));
}

/** The checks of one run: `minutes` of them, one every `everySeconds` (one check when minutes is 0). */
export function loopPlan(env = process.env) {
  const minutes = Math.max(0, Math.min(350, Number(env.UPTIME_LOOP_MINUTES) || 0));
  const everySeconds = Math.max(60, Number(env.UPTIME_EVERY_SECONDS) || 300);
  return { untilMs: minutes * 60_000, everyMs: everySeconds * 1000 };
}

async function run() {
  const { untilMs, everyMs } = loopPlan();
  const end = Date.now() + untilMs;
  for (;;) {
    const started = Date.now();
    // One failed check (a network blip on the runner) never ends the loop: the next one runs.
    await main().catch((error) => console.error(error instanceof Error ? error.message : error));
    const next = started + everyMs;
    if (next >= end) break;
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, next - Date.now())));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  run().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
