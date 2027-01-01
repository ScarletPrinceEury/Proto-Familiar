/**
 * thalamus.js — Phylactery bridge for Proto-Familiar
 *
 * Mirrors Psycheros's context-building approach (src/entity/context.ts +
 * src/rag/context-builder.ts):
 *
 *   1. All identity categories (self, ward, relationship, custom), each file
 *      wrapped in its promptLabel XML tags and sorted in canonical order.
 *   2. base_instructions.md placed first if present (no section header).
 *   3. Relevant memories formatted with score and source.
 *   4. Knowledge graph context via node search + 1-hop edge traversal.
 *
 * If Phylactery is unreachable for any reason, enrich() logs the error
 * and returns '' so the request continues without enrichment.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import path from 'path';
import { existsSync, readFileSync, mkdirSync, promises as fsp } from 'fs';
import { fileURLToPath } from 'url';
import { resolveUv } from './scripts/lib/resolve-uv.mjs';
import { readSettingsSync } from './settings-store.js';
import { makeReconnector } from './mcp-reconnector.js';
import { recentReachOuts, formatReachOutBlock } from './src/warmth/reach-out-log.js';
import { randomUUID } from 'crypto';
import { wardLocalNowISO } from './relative-time.js';
import { mcpToolError } from './phylactery-result.js';
import { formatOrganStatus, anyDown } from './organs.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Match server.js: read the version from package.json so the MCP
// client handshake identifies which Proto-Familiar version connected.
const PKG_VERSION = (() => {
  try { return JSON.parse(readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version || 'unknown'; }
  catch { return 'unknown'; }
})();

// Consent-pending tracking file — written by memorization.js, read here so the
// Familiar sees pending ask-gate items without an extra MCP call every turn.
const CONSENT_PENDING_FILE = path.join(__dirname, 'tomes', '.consent-pending.json');

// ── Organ status (diagnostic) ───────────────────────────────────────────────
const ORGAN_TOMES_DIR   = path.join(__dirname, 'tomes');
const ORGAN_VILLAGE_FILE = path.join(__dirname, 'village.json');
const ORGAN_PROBE_TIMEOUT_MS = 2500;

// The ward's injection policy for the organ-status block: 'off' | 'degraded'
// (default — inject only when an organ is down) | 'always'.
function organStatusBlockSetting() {
  const v = String(readSettingsSync().organStatusBlock ?? '').trim().toLowerCase();
  return (v === 'off' || v === 'always') ? v : 'degraded';
}

// A local file/dir organ is "up" if it reads (or is simply absent — an empty
// registry / no-tomes-yet is a healthy organ, not a failure); only a corrupt or
// unreadable one is down. Never throws.
async function organFileOk(file) {
  try { JSON.parse(await fsp.readFile(file, 'utf8')); return true; }
  catch (e) { return e?.code === 'ENOENT'; }
}
async function organDirOk(dir) {
  try { await fsp.readdir(dir); return true; }
  catch (e) { return e?.code === 'ENOENT'; }
}
function withOrganTimeout(promise, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out`)), ORGAN_PROBE_TIMEOUT_MS).unref?.()),
  ]);
}

/**
 * Live probe of each context organ — does it actually respond right now?
 * Phylactery/Unruh get a bounded real MCP call (a hung one reads as down);
 * Village/Tomes are local reads. Fail-safe: a throw/timeout → down. Returns
 * { phylactery, unruh, village, tomes } booleans. Backs the organ_status tool.
 */
export async function probeOrgans() {
  const ok = async (fn) => { try { await fn(); return true; } catch { return false; } };
  const [phylactery, unruh, village, tomes] = await Promise.all([
    !mcpClient   ? Promise.resolve(false) : ok(() => withOrganTimeout(mcpClient.callTool({ name: 'identity_get_all', arguments: {} }), 'phylactery')),
    !unruhClient ? Promise.resolve(false) : ok(() => withOrganTimeout(unruhClient.callTool({ name: 'temporal_context', arguments: { now: wardLocalNowISO(wardTimeZoneSetting()) } }), 'unruh')),
    organFileOk(ORGAN_VILLAGE_FILE),
    organDirOk(ORGAN_TOMES_DIR),
  ]);
  return { phylactery, unruh, village, tomes };
}

// Phylactery — the canonical in-tree self-store. Ships at ./phylactery/
// (subdirectory, same pattern as Unruh). Launched via `uv run python -m
// phylactery` with cwd set to phylactery/ so its ./data/ resolves.
// PROTO_FAMILIAR_PHYLACTERY_DISABLED=1 hard-kills it; the off-switch is
// required by the graceful-degradation rule (every loop ships with one).
// PHYLACTERY_ROOT: like UNRUH_ROOT below, for an isolated copy of the server; it
// always comes with its own PHYLACTERY_DB_PATH.
const PHYLACTERY_ROOT      = path.resolve(process.env.PHYLACTERY_ROOT || path.join(__dirname, 'phylactery'));
const PHYLACTERY_PYPROJECT = path.join(PHYLACTERY_ROOT, 'pyproject.toml');
const PHYLACTERY_VENV      = path.join(PHYLACTERY_ROOT, '.venv');

// Unruh — the temporal-context specialist. Ships in-tree at ./unruh/
// (subdirectory rather than sibling repo; see docs/unruh-implementation-plan.md
// §1 Decision 1). Launched via `uv run python -m unruh` with cwd set to
// the unruh/ root so its ./data/ resolves. UNRUH_PATH overrides the probe.
// PROTO_FAMILIAR_UNRUH_DISABLED=1 hard-kills it, the same off-switch shape as
// Phylactery's (tests that import thalamus set it so no real child spawns).
// UNRUH_ROOT points an isolated copy of the server (tests/helpers/boot-server.mjs)
// at an installed Unruh; it always comes with its own UNRUH_DB_PATH.
const UNRUH_ROOT = path.resolve(process.env.UNRUH_ROOT || path.join(__dirname, 'unruh'));
const UNRUH_ENTRY = process.env.UNRUH_PATH ?? path.join(UNRUH_ROOT, 'src', 'unruh', '__main__.py');
const UNRUH_PYPROJECT = path.join(UNRUH_ROOT, 'pyproject.toml');
const UNRUH_VENV = path.join(UNRUH_ROOT, '.venv');
// Hard cap so a slow / hung temporal_context can never block the chat path.
// Real Unruh queries are graph reads in the kilobytes — 2s is generous.
const UNRUH_CALL_TIMEOUT_MS = 2000;

// How long my human has to be quiet before the next chat turn enters
// "idle mode" — temporal_context is called with mode='idle' so Unruh
// returns up to a few due bookmarks for me to weave in if a moment
// opens. 30 minutes matches the documented behaviour in README.md and
// docs/features.md.
const IDLE_THRESHOLD_MS = 30 * 60 * 1000;

// `uv` is resolved to an absolute path via the shared resolveUv() helper
// (scripts/lib/resolve-uv.mjs). It matters here specifically because GUI
// launchers (Proto-Familiar.command, the .vbs / tray.ps1) inherit a minimal
// PATH that often misses ~/.local/bin or %LOCALAPPDATA%\uv\bin, so a bare
// `command: 'uv'` to StdioClientTransport silently fails with ENOENT.

// ── Tome / state-file coordination ─────────────────────────────────
//
// Thalamus is the central coordination node — everything that
// retrieves, injects, or mutates state goes through here so callers
// don't have to invent their own queuing. Before this section
// existed, three modules (pondering.js, memorization.js,
// surface-events.js) each had a private copy of the same mutex
// pattern keyed differently, and server.js writeTome had no lock at
// all. That meant the pondering-loop could not coordinate with a
// concurrent /api/temporal/ponderings DELETE — both writers held
// no key in common, both did read-modify-write on the same file,
// the later write clobbered the earlier one. Now all writers route
// through withLock(filePath) here.
//
// Key convention:
//   - FILE-scope (absolute file path) — serialises read-modify-write
//     on a specific file. The right key for tome writes, settings
//     PUT, and any caller that does its own atomic .tmp+rename.
//   - DIR-scope  (absolute directory path) — serialises directory
//     scans plus first-time creation, so two parallel
//     find-or-create-by-name calls can't make two different files.

const _locks = new Map();

/**
 * Run `fn` with exclusive access to `key`. Concurrent calls with the
 * same key serialise; concurrent calls with different keys run in
 * parallel. Returns whatever `fn` returns. Errors propagate.
 */
export function withLock(key, fn) {
  const prev = _locks.get(key) ?? Promise.resolve();
  let release;
  const next = new Promise(r => { release = r; });
  const chained = prev.then(() => next);
  _locks.set(key, chained);
  const run = (async () => {
    await prev;
    try { return await fn(); }
    finally {
      release();
      if (_locks.get(key) === chained) _locks.delete(key);
    }
  })();
  return run;
}

/**
 * Atomically write a tome JSON file under the per-file lock. Use this
 * for whole-file creates / replacements. For read-modify-write, use
 * modifyTomeFile() so the read and the write run under the same
 * lock acquisition.
 */
export async function writeTomeFile(filePath, tome) {
  return withLock(filePath, async () => {
    const tmp = filePath + '.tmp';
    await fsp.writeFile(tmp, JSON.stringify(tome, null, 2), 'utf8');
    await fsp.rename(tmp, filePath);
  });
}

/**
 * Locked read-modify-write. Reads the file, calls modifyFn(tome) which
 * can mutate in-place OR return a replacement, then atomically writes
 * back. Use this for every endpoint or loop that edits an existing
 * tome — it's the only way to make the read and the write a single
 * atomic unit against other writers.
 */
export async function modifyTomeFile(filePath, modifyFn) {
  return withLock(filePath, async () => {
    let tome;
    try {
      tome = JSON.parse(await fsp.readFile(filePath, 'utf8'));
    } catch (err) {
      throw new Error(`modifyTomeFile: cannot read ${filePath}: ${err?.message ?? err}`);
    }
    const out = await modifyFn(tome);
    const next = out ?? tome;
    const tmp = filePath + '.tmp';
    await fsp.writeFile(tmp, JSON.stringify(next, null, 2), 'utf8');
    await fsp.rename(tmp, filePath);
    return next;
  });
}

/**
 * Find a tome by `tome.name` in `tomesDir`, or create it from
 * `defaultStruct` if no such tome exists. Returns { tome, file }.
 * Scan and create run under a DIR-scope lock so two parallel calls
 * with the same name can't produce duplicate tomes. The create write
 * is atomic (.tmp + rename) so a crash mid-creation leaves no
 * file rather than a corrupt one.
 */
export async function findOrCreateTomeByName(tomesDir, name, defaultStruct) {
  return withLock(tomesDir, async () => {
    mkdirSync(tomesDir, { recursive: true });
    const files = await fsp.readdir(tomesDir);
    for (const f of files) {
      if (!f.endsWith('.json') || f.startsWith('.')) continue;
      try {
        const raw = await fsp.readFile(path.join(tomesDir, f), 'utf8');
        const t = JSON.parse(raw);
        if (t?.name === name) return { tome: t, file: path.join(tomesDir, f) };
      } catch { /* skip corrupt */ }
    }
    const newId = defaultStruct.id ?? randomUUID();
    const tome = { ...defaultStruct, id: newId };
    const file = path.join(tomesDir, `${newId}.json`);
    const tmp = file + '.tmp';
    await fsp.writeFile(tmp, JSON.stringify(tome, null, 2), 'utf8');
    await fsp.rename(tmp, file);
    return { tome, file };
  });
}

// Phylactery's consolidate.py reads PHYLACTERY_LLM_* first, falling back
// to ENTITY_CORE_LLM_* aliases for continuity. The full chat-completions
// URL (not just the base) is what these vars want — same as the old
// Phylactery contract. Shared via ./providers.js.
import { resolveProviderUrl, connectionReady } from './providers.js';

/**
 * Build the env block passed to the Phylactery child process based on
 * the saved-connection the user designated (`entityCoreConnectionId` in
 * settings.json — field name kept for backwards compat until Pillar I).
 *
 * Returns {} when no designation exists, the pointed-at connection is
 * missing, or its API key is empty — Phylactery then starts without LLM
 * creds (consolidation will fail, but identity/memory reads still work).
 *
 * Env mapping (both primary and fallback aliases set so every consumer
 * finds what it needs):
 *   PHYLACTERY_LLM_API_KEY   — primary
 *   ENTITY_CORE_LLM_API_KEY  — fallback alias (consolidate.py reads both)
 *   (same pattern for BASE_URL, MODEL, PROVIDER)
 *   ZAI_* — only when provider is zai / zai-coding
 */
// The ward's IANA timezone (auto-captured from the browser, synced to
// settings). Unruh stores ward-local times, so "now" must be computed in this
// zone — the server process may run in a different one. null when not yet known
// (first boot before any browser connects) → callers fall back to server-local.
function wardTimeZoneSetting() {
  const tz = readSettingsSync().wardTimeZone;
  return (typeof tz === 'string' && tz.trim()) ? tz.trim() : null;
}

function loadPhylacteryEnv() {
  const settings = readSettingsSync(); // {} on a fresh install / unreadable file
  // phylacteryConnectionId is the canonical field name (Pillar I); fall back
  // to the legacy entityCoreConnectionId so old settings.json files still work.
  const id = settings.phylacteryConnectionId ?? settings.entityCoreConnectionId;
  if (!id) return {};
  const conn = (settings.connections ?? []).find(c => c?.id === id);
  if (!conn) return {};
  // Keyless local/custom endpoints are allowed (consolidate.py sends whatever key
  // it's given — empty is fine for a local server); still require a usable model + URL.
  if (!connectionReady(conn)) return {};
  const apiKey = (conn.apiKey ?? '').trim();
  const provider = conn.provider ?? '';
  const model    = conn.model ?? '';
  const baseUrl  = resolveProviderUrl(conn) ?? '';

  const env = {
    PHYLACTERY_LLM_API_KEY:  apiKey,
    PHYLACTERY_LLM_BASE_URL: baseUrl,
    PHYLACTERY_LLM_MODEL:    model,
    PHYLACTERY_LLM_PROVIDER: provider,
    // Fallback aliases so consolidate.py's ENTITY_CORE_LLM_* path also resolves
    ENTITY_CORE_LLM_API_KEY:  apiKey,
    ENTITY_CORE_LLM_BASE_URL: baseUrl,
    ENTITY_CORE_LLM_MODEL:    model,
  };
  // Memory lifecycle (temporal-bridges Piece 4) is opt-in / default-OFF, so
  // Python needs an explicit enable signal. Only the ward turning it on sets
  // this; the hard off-switch PROTO_FAMILIAR_MEMORY_LIFECYCLE_DISABLED=1 (read
  // in Python) overrides. Takes effect on the next Phylactery (re)spawn.
  if (settings.memoryLifecycleEnabled === true) {
    env.PROTO_FAMILIAR_MEMORY_LIFECYCLE_ENABLED = '1';
  }
  if (provider === 'zai' || provider === 'zai-coding') {
    env.ZAI_API_KEY  = apiKey;
    env.ZAI_BASE_URL = baseUrl;
    env.ZAI_MODEL    = model;
  }
  // Consolidation LLM tunables (0.12.8): the ward may raise the output cap and
  // per-call timeout for always-thinking models. Only forwarded when set to a
  // positive number — otherwise consolidate.py's own robust defaults (8000 /
  // 240s) stand, so a blank or garbage field can never shrink them into the
  // timeout/empty-summary failures these knobs exist to fix. Takes effect on the
  // next Phylactery (re)spawn.
  const posNum = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
  const maxTok = posNum(settings.phylacteryLlmMaxTokens);
  if (maxTok) env.PHYLACTERY_LLM_MAX_TOKENS = String(Math.round(maxTok));
  const timeoutS = posNum(settings.phylacteryLlmTimeoutS);
  if (timeoutS) env.PHYLACTERY_LLM_TIMEOUT_S = String(timeoutS);
  return env;
}

/** @type {import('@modelcontextprotocol/sdk/client/index.js').Client | null} */
let mcpClient = null;
let phylacteryShuttingDown = false;   // shared with connect/onclose/shutdown
const PHYLACTERY_RECONNECT_BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
const PHYLACTERY_RECONNECT_MAX_ATTEMPTS = 10;

/** @type {import('@modelcontextprotocol/sdk/client/index.js').Client | null} */
let unruhClient = null;
let unruhShuttingDown = false;        // shared with connect/onclose/shutdown
const UNRUH_RECONNECT_BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
const UNRUH_RECONNECT_MAX_ATTEMPTS = 10;

// One reconnect/backoff machine per MCP peer. Each owns its attempt counter
// and its in-flight mutex; the peer-specific bits (connect, shutting-down
// flag) are injected. `connect` is a lazy arrow so it resolves the hoisted
// connect function at call time. See mcp-reconnector.js for why this is shared.
const phylacteryReconnector = makeReconnector({
  name: 'Phylactery',
  connect: () => connectPhylactery(),
  isShuttingDown: () => phylacteryShuttingDown,
  maxAttempts: PHYLACTERY_RECONNECT_MAX_ATTEMPTS,
  backoffMs: PHYLACTERY_RECONNECT_BACKOFF_MS,
});
const unruhReconnector = makeReconnector({
  name: 'Unruh',
  connect: () => connectUnruh(),
  isShuttingDown: () => unruhShuttingDown,
  maxAttempts: UNRUH_RECONNECT_MAX_ATTEMPTS,
  backoffMs: UNRUH_RECONNECT_BACKOFF_MS,
});

// ── Canonical file orderings (mirrors Psycheros src/entity/context.ts) ───────

const SELF_ORDER = [
  'my_identity.md', 'my_persona.md', 'my_personhood.md',
  'my_wants.md', 'my_mechanics.md',
];
const WARD_ORDER = [
  'user_identity.md', 'user_life.md', 'user_beliefs.md',
  'user_preferences.md', 'user_patterns.md', 'user_notes.md',
];
const RELATIONSHIP_ORDER = [
  'relationship_dynamics.md', 'relationship_history.md', 'relationship_notes.md',
];

// ── Connection ────────────────────────────────────────────────────────────────

async function connectPhylactery() {
  if (process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED === '1') {
    console.log('[thalamus] Phylactery disabled via PROTO_FAMILIAR_PHYLACTERY_DISABLED=1');
    return;
  }
  // Pre-checks mirror connectUnruh: source file and venv must both exist
  // before we attempt a spawn. Missing pyproject.toml = not installed yet
  // (run install.sh). Missing .venv = installed but `uv sync` not run.
  // In either case returning here means no transport, no onclose, no
  // retry loop — the reconnect machinery fires only on transient crashes.
  if (!existsSync(PHYLACTERY_PYPROJECT)) {
    console.log('[thalamus] Phylactery source not found at', PHYLACTERY_ROOT, '— skipping (run install.sh / install.bat to set it up)');
    return;
  }
  if (!existsSync(PHYLACTERY_VENV)) {
    console.warn('[thalamus] Phylactery venv missing at', PHYLACTERY_VENV, '— run `cd phylactery && uv sync` to enable identity layer');
    return;
  }

  // Resolve the per-connection env block fresh on every connect so a
  // reconnect after a settings change picks up the new key without a
  // server restart. StdioClientTransport merges this with PATH/HOME/etc
  // (DEFAULT_INHERITED_ENV_VARS), so we don't clobber the shell env.
  const phEnv = loadPhylacteryEnv();
  const haveKey = Object.prototype.hasOwnProperty.call(phEnv, 'PHYLACTERY_LLM_API_KEY');
  if (haveKey && !phEnv.PHYLACTERY_LLM_BASE_URL) {
    console.warn(`[thalamus] phylactery: provider "${phEnv.PHYLACTERY_LLM_PROVIDER}" has no known URL — add it to PROVIDER_URLS in providers.js`);
  }
  if (haveKey && !phEnv.PHYLACTERY_LLM_MODEL) {
    console.warn('[thalamus] phylactery: designated connection has no model set — consolidation will fail');
  }

  const uvBin = resolveUv();
  const transport = new StdioClientTransport({
    command: uvBin,
    args: ['run', '--no-sync', 'python', '-m', 'phylactery'],
    cwd: PHYLACTERY_ROOT,
    // PHYLACTERY_DB_PATH relocates the store (the cross-process smoke test sets
    // it to a temp file for isolation). It's not in the SDK's inherited env
    // allowlist, so forward it explicitly when present; unset → default path.
    // PROTO_FAMILIAR_VERSION: each snapshot records the app version, so the
    // copy from right before each big update is kept (0.14.166).
    env: process.env.PHYLACTERY_DB_PATH
      ? { ...phEnv, PROTO_FAMILIAR_VERSION: PKG_VERSION, PHYLACTERY_DB_PATH: process.env.PHYLACTERY_DB_PATH }
      : { ...phEnv, PROTO_FAMILIAR_VERSION: PKG_VERSION },
  });

  const client = new Client(
    { name: 'proto-familiar', version: PKG_VERSION },
    { capabilities: {} },
  );

  client.onclose = () => {
    console.error('[thalamus] Phylactery connection closed');
    mcpClient = null;
    // Auto-reconnect with backoff on unexpected close — mirrors the
    // Unruh path. Skipped when we're tearing down on purpose (settings
    // change or server shutdown).
    if (phylacteryShuttingDown) return;
    phylacteryReconnector.schedule();
  };

  await client.connect(transport);
  mcpClient = client;
  phylacteryReconnector.resetAttempts(); // successful connect resets backoff
  console.log(
    '[thalamus] Connected to Phylactery at', PHYLACTERY_ROOT,
    haveKey ? `(API key from connection "${phEnv.PHYLACTERY_LLM_PROVIDER}")` : '(no API key — designate one in the Connections sidebar)',
  );
}

/**
 * Tear down the current Phylactery child and re-spawn it with a fresh
 * env (so a settings change to the designated connection or its apiKey
 * takes effect immediately). Safe to call when no client is connected —
 * behaves as a plain connectPhylactery().
 *
 * Two callers can fire this in quick succession (rapid settings PUTs while
 * a chat is in flight); the reconnector's in-flight mutex serialises them so
 * concurrent calls don't orphan a child process.
 */
export async function reconnectPhylactery() {
  return phylacteryReconnector.reconnect(async () => {
    phylacteryShuttingDown = true;
    try {
      if (mcpClient) {
        try { await mcpClient.close?.(); } catch { /* best-effort */ }
        mcpClient = null;
      }
    } finally {
      phylacteryShuttingDown = false;
    }
  });
}

// Reconnect the Unruh child after its db was swapped underneath it (holistic
// restore). Mirrors reconnectPhylactery exactly — same in-flight mutex, so two
// rapid callers (a db restore racing a settings PUT) can't both respawn and
// orphan a child (that mutex used to be missing here — the reported asymmetry).
export async function reconnectUnruh() {
  return unruhReconnector.reconnect(async () => {
    unruhShuttingDown = true;
    try {
      if (unruhClient) {
        try { await unruhClient.close?.(); } catch { /* best-effort */ }
        unruhClient = null;
      }
    } finally {
      unruhShuttingDown = false;
    }
  });
}

// Unruh runs as an independent stdio child. Its failures must not affect
// Phylactery's enrichment path — connectUnruh() is best-effort and the
// rest of enrich() degrades gracefully when unruhClient is null.
//
// Probe both the source tree AND the venv: the source file ships with the
// repo, so existsSync(__main__.py) is true on every fresh clone even before
// `uv sync` has materialised dependencies. Checking .venv/ catches the
// real "not ready yet" state, so we surface a clear actionable message
// instead of letting `uv run` fail opaquely after spawn.
async function connectUnruh() {
  if (process.env.PROTO_FAMILIAR_UNRUH_DISABLED === '1') {
    console.log('[thalamus] Unruh disabled via PROTO_FAMILIAR_UNRUH_DISABLED=1');
    return;
  }
  if (!existsSync(UNRUH_PYPROJECT)) {
    console.log('[thalamus] Unruh source not found at', UNRUH_ROOT, '— skipping');
    return;
  }
  if (!existsSync(UNRUH_VENV)) {
    console.warn('[thalamus] Unruh venv missing at', UNRUH_VENV, '— run `cd unruh && uv sync` to enable temporal context');
    return;
  }
  const uvBin = resolveUv();
  // Pass the ward's timezone as TZ so ALL of Unruh's own datetime.now() (the
  // get_due_reminders default, now_iso for created_at / state / resolution
  // stamps) is ward-local — the comprehensive half of the cross-zone fix. The
  // safety-critical firing/window paths already get an explicit ward-local
  // `now` from Node, so this just keeps Unruh's internal stamps consistent.
  // Resolved fresh per connect, so a settings-change reconnect picks up a new
  // zone (e.g. the ward travels) without a full restart. Python honours TZ on
  // the platforms where the bug occurs (Linux/WSL/Docker); native Windows is
  // already in the ward's zone, so a no-op there is harmless.
  const wardTz = wardTimeZoneSetting();
  // UNRUH_DB_PATH relocates the store (the cross-process smoke test sets it to a
  // temp file for isolation). Not in the SDK's inherited env allowlist, so
  // forward it explicitly when present. Unset + no wardTz → no env override
  // (the SDK's default inherited env), unchanged from before.
  const unruhEnv = {
    ...(wardTz ? { ...process.env, TZ: wardTz } : {}),
    ...(process.env.UNRUH_DB_PATH ? { UNRUH_DB_PATH: process.env.UNRUH_DB_PATH } : {}),
  };
  const transport = new StdioClientTransport({
    command: uvBin,
    args: ['run', '--no-sync', 'python', '-m', 'unruh'],
    cwd: UNRUH_ROOT,
    ...(Object.keys(unruhEnv).length ? { env: unruhEnv } : {}),
  });

  const client = new Client(
    { name: 'proto-familiar', version: PKG_VERSION },
    { capabilities: {} },
  );

  client.onclose = () => {
    console.error('[thalamus] Unruh connection closed');
    unruhClient = null;
    if (unruhShuttingDown) return;
    unruhReconnector.schedule();
  };

  await client.connect(transport);
  unruhClient = client;
  unruhReconnector.resetAttempts(); // success resets the backoff
  console.log('[thalamus] Connected to Unruh via', uvBin);
}

// Clean shutdown — called from server.js's SIGTERM/SIGINT/SIGHUP
// handler. Sets the shutting-down flags so any pending reconnect
// timers no-op when they fire, then closes the MCP clients so the
// child processes die cleanly from stdin EOF rather than being
// orphaned by a hard process.exit().
/**
 * Set the shutting-down flags and nothing else.
 *
 * ⚠️ Call this FIRST in a shutdown handler, before awaiting anything. The
 * handler used to await ten loop-stops before reaching `shutdownUnruh` /
 * `shutdownPhylactery` — but a signal reaches the whole process group, so the
 * uv children die immediately, their `onclose` fires while the flags are still
 * false, and the reconnect machinery schedules a retry *during* shutdown. Those
 * retries then spawn NEW children while the process is trying to exit, which is
 * how "graceful shutdown timed out" and stray leftover processes happen.
 *
 * Separated from the close calls so the flags can be set instantly without
 * tearing the clients down before the loops that use them have stopped.
 */
export function markPeersShuttingDown() {
  unruhShuttingDown = true;
  phylacteryShuttingDown = true;
}

export function shutdownUnruh() {
  unruhShuttingDown = true;
  try { unruhClient?.close?.(); } catch { /* best-effort */ }
}
export function shutdownPhylactery() {
  phylacteryShuttingDown = true;
  try { mcpClient?.close?.(); } catch { /* best-effort */ }
}

/**
 * Record a moment of engagement with a topic into Unruh's interest
 * layer (M5). Fire-and-forget from the chat path: the caller computes
 * the weight delta from chat signals (response length, topic
 * persistence) and we just forward it to the `interest_record` tool.
 *
 * Best-effort like everything Unruh-facing — if Unruh is down or the
 * call fails, we log and move on. Interest accrual missing for one
 * message is invisible to the user; it just means that turn didn't
 * count toward the topic's weight.
 *
 * @param {{ topic: string, delta: number, source?: string }} args
 * @returns {Promise<boolean>} true if the bump landed
 */
export async function recordInterest({ topic, delta, source = 'chat', relatedTo = null }) {
  await startThalamus();
  if (!unruhClient) return false;
  if (!topic || typeof topic !== 'string' || !topic.trim()) return false;
  if (typeof delta !== 'number' || !Number.isFinite(delta) || delta <= 0) return false;
  try {
    console.log(`[thalamus] → unruh: interest_record (topic="${topic.trim()}", delta=${delta}, source=${source})`);
    const r = await unruhClient.callTool({
      name: 'interest_record',
      arguments: { topic: topic.trim(), delta, source, ...(relatedTo ? { related_to: String(relatedTo).trim() } : {}) },
    });
    const err = mcpToolError(r);
    if (err) { console.error('[thalamus] interest_record rejected:', err); return false; }
    console.log('[thalamus] ← unruh: interest_record — ok');
    return true;
  } catch (err) {
    console.error('[thalamus] interest_record failed:', err?.message ?? err);
    return false;
  }
}

/**
 * Topics one `related_to` hop from an interest — the thread the pondering
 * loop can follow. Best-effort: [] when Unruh is unreachable.
 */
export async function relatedInterests(id, { limit = 6 } = {}) {
  await startThalamus();
  if (!unruhClient || !id) return [];
  try {
    const result  = await unruhClient.callTool({ name: 'interest_related', arguments: { id, limit } });
    const payload = parseToolText(result, {});
    return Array.isArray(payload.related) ? payload.related : [];
  } catch (err) {
    console.error('[thalamus] relatedInterests failed:', err?.message ?? err);
    return [];
  }
}

/**
 * List live (non-standing) interests with current decayed weights.
 * Best-effort: empty array if Unruh is unreachable or the call fails.
 * Used by the autonomous pondering loop (server-side, step 4a) so it
 * can reuse the already-spawned Unruh subprocess instead of opening
 * its own MCP connection per tick.
 */
export async function listLiveInterests({ limit = 20 } = {}) {
  await startThalamus();
  if (!unruhClient) return [];
  try {
    console.log(`[thalamus] → unruh: interest_list (limit=${limit})`);
    const result  = await unruhClient.callTool({
      name: 'interest_list',
      arguments: { limit, include_standing: false },
    });
    const payload = parseToolText(result, {});
    const live    = Array.isArray(payload.live) ? payload.live : [];
    console.log(`[thalamus] ← unruh: interest_list — ${live.length} live interests`);
    return live;
  } catch (err) {
    console.error('[thalamus] listLiveInterests failed:', err?.message ?? err);
    return [];
  }
}

/**
 * Bump (or reduce) an interest weight by `delta`. Positive delta adds
 * engagement; negative delta is currently unsupported by Unruh's
 * interest_record tool but we expose the wrapper for symmetry — the
 * UI passes only positive deltas. Returns { ok, error? }.
 */
export async function bumpInterest({ topic, delta, source = 'manual' }) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    console.log(`[thalamus] → unruh: interest_record/bump (topic="${topic}", delta=${delta})`);
    const r = await unruhClient.callTool({
      name: 'interest_record',
      arguments: { topic, delta, source },
    });
    console.log('[thalamus] ← unruh: interest_record/bump — ok');
    return unruhResult(r);
  } catch (err) {
    console.error('[thalamus] bumpInterest failed:', err?.message ?? err);
    return { ok: false, error: err?.message ?? String(err) };
  }
}

/** Demote a standing value to a live interest. */
export async function demoteStanding({ id }) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    console.log(`[thalamus] → unruh: interest_demote_standing (id=${id})`);
    const r = await unruhClient.callTool({
      name: 'interest_demote_standing',
      arguments: { id },
    });
    console.log('[thalamus] ← unruh: interest_demote_standing — ok');
    return unruhResult(r);
  } catch (err) {
    console.error('[thalamus] demoteStanding failed:', err?.message ?? err);
    return { ok: false, error: err?.message ?? String(err) };
  }
}

/**
 * Promote a topic to a standing value — an always-on orientation that
 * bypasses the normal decay. Used when the Familiar (or the user)
 * wants something to anchor behaviour permanently. weight defaults
 * to 1.0; value_ref is an opaque pointer to a Phylactery identity
 * fact (M7 bridge validates it on a live turn).
 */
export async function setStandingInterest({ topic, weight = 1.0, value_ref }) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const args = { topic };
    if (Number.isFinite(weight)) args.weight = weight;
    if (value_ref) args.value_ref = value_ref;
    console.log(`[thalamus] → unruh: interest_set_standing (topic="${topic}", weight=${weight})`);
    const r = await unruhClient.callTool({
      name: 'interest_set_standing',
      arguments: args,
    });
    console.log('[thalamus] ← unruh: interest_set_standing — ok');
    return unruhResult(r);
  } catch (err) {
    console.error('[thalamus] setStandingInterest failed:', err?.message ?? err);
    return { ok: false, error: err?.message ?? String(err) };
  }
}

// ── Schedule wrappers (M9b) ──────────────────────────────────────

// allLinks: every link there is, newest first. Without it `limit` caps the links
// too, which is how new forecasts went missing (0.14.199).
export async function getScheduleWindow({ from_ts, to_ts, limit = 200, allLinks = false } = {}) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected', nodes: [], edges: [] };
  try {
    console.log(`[thalamus] → unruh: schedule_get_window (limit=${limit})`);
    const r = await unruhClient.callTool({
      name: 'schedule_get_window',
      arguments: { from_ts, to_ts, limit, include_open_tasks: true, ...(allLinks ? { all_links: true } : {}) },
    });
    console.log('[thalamus] ← unruh: schedule_get_window — ok');
    return parseToolText(r, { ok: false, nodes: [], edges: [] });
  } catch (err) {
    return { ok: false, error: err?.message ?? String(err), nodes: [], edges: [] };
  }
}

export async function addScheduleNode({ type, label, when, end, payload }) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({
      name: 'schedule_add_node',
      arguments: { type, label, when, end, payload },
    });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

export async function updateScheduleNode({ id, label, when, end, payload }) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  const args = { id };
  if (label   !== undefined) args.label   = label;
  if (when    !== undefined) args.when    = when;
  if (end     !== undefined) args.end     = end;
  if (payload !== undefined) args.payload = payload;
  try {
    const r = await unruhClient.callTool({ name: 'schedule_update_node', arguments: args });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

export async function resolveScheduleNode({ id, resolution, series = false }) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({
      name: 'schedule_resolve',
      arguments: { id, resolution, series },
    });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

/**
 * Resolve a single occurrence of a recurring node. Writes into the
 * anchor's payload.resolutions map (keyed by local-TZ YYYY-MM-DD); the
 * series stays alive. The JS-side expander filters resolved
 * occurrence-dates out of the temporal-context window.
 */
export async function resolveScheduleOccurrence({ id, occurrence_date, resolution }) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({
      name: 'schedule_resolve_occurrence',
      arguments: { id, occurrence_date, resolution },
    });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

export async function deleteScheduleNode({ id }) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({
      name: 'schedule_delete_node',
      arguments: { id },
    });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

/**
 * Connect two schedule nodes with a consequence/temporal edge. This is
 * the authoring half of Unruh's consequence graph — the structure that
 * was chosen over a flat table precisely so events can relate to each
 * other (causes / requires / depends_on / blocks / during /
 * carries_forward). Both endpoint ids come from the schedule window.
 */
export async function addScheduleEdge({ src, dst, kind, payload }) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({
      name: 'schedule_add_edge',
      arguments: { src, dst, kind, payload },
    });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

/**
 * Resolve-or-create a consequence-state node by label ('crash', 'good
 * streak'), returning its id — so a consequence edge has something to
 * point at when the consequence isn't itself a scheduled item. Reuses
 * an existing same-label state rather than duplicating it.
 */
export async function upsertScheduleState({ label }) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({
      name: 'schedule_upsert_state',
      arguments: { label },
    });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

/**
 * Annotate/correct a consequence edge: shallow-merge consequence
 * metadata (valence / condition / horizon / severity / certainty /
 * observed / note) over its existing payload. Used to enrich a plain
 * structural edge after the fact, and to recalibrate a projection's
 * certainty once reality has weighed in.
 */
export async function updateScheduleEdge({ id, payload }) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({
      name: 'schedule_update_edge',
      arguments: { id, payload },
    });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

/**
 * Stamp payload.elapsed_at on one-off events past their time by more
 * than `hours` with no resolution (causal-chain fix piece 4, ward-
 * signed). Observation, not resolution — nothing is hidden. Called by
 * the reminders scheduler on a slow cadence; idempotent in Unruh.
 */
export async function stampElapsedEvents({ hours = 24 } = {}) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({
      name: 'schedule_stamp_elapsed',
      arguments: { hours },
    });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

/**
 * Remove one consequence edge by id, leaving both endpoint nodes intact
 * — the way a mis-stated link gets corrected without deleting the
 * events themselves.
 */
export async function deleteScheduleEdge({ id }) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({
      name: 'schedule_delete_edge',
      arguments: { id },
    });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

/**
 * List every phase node — date-independent. Phases recur daily; the
 * standard get_window query filters by calendar date and misses
 * phases stamped on previous days, which the Routine tab needs.
 */
export async function listPhases({ includeResolved = false, limit = 200 } = {}) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected', phases: [] };
  try {
    const r = await unruhClient.callTool({
      name: 'schedule_list_phases',
      arguments: { include_resolved: includeResolved, limit },
    });
    return parseToolText(r, { ok: false, phases: [] });
  } catch (err) {
    return { ok: false, error: err?.message ?? String(err), phases: [] };
  }
}

/**
 * Read every schedule node whose payload carries a `recurrence` rule.
 * Used by enrich() to fetch the anchor nodes so the JS-side expander
 * (recurrence.js) can generate occurrences within the temporal window.
 * get_window can't find these on its own — their stored when_ts is
 * the FIRST occurrence, often months or years in the past.
 */
export async function listRecurring({ includeResolved = false, limit = 200 } = {}) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected', nodes: [] };
  try {
    const r = await unruhClient.callTool({
      name: 'schedule_list_recurring',
      arguments: { include_resolved: includeResolved, limit },
    });
    return parseToolText(r, { ok: false, nodes: [] });
  } catch (err) {
    return { ok: false, error: err?.message ?? String(err), nodes: [] };
  }
}

// ── Intention wrappers (Initiative Pass 3) ───────────────────────
// Thin bridges to Unruh's intentions store. Each degrades to a
// structured {ok:false} when Unruh is down — never throws into the
// chat path (graceful degradation: an intention I can't file is a
// message I can't keep, not an error my human sees).

export async function setIntention({ what, why, refs, trigger, condition, source, visibility, closes } = {}) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  const args = { what };
  if (why        !== undefined) args.why        = why;
  if (refs       !== undefined) args.refs       = refs;
  if (trigger    !== undefined) args.trigger    = trigger;
  if (condition  !== undefined) args.condition  = condition;
  if (source     !== undefined) args.source     = source;
  if (visibility !== undefined) args.visibility = visibility;
  if (closes     !== undefined) args.closes     = closes;
  try {
    const r = await unruhClient.callTool({ name: 'intention_set', arguments: args });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

export async function listIntentions({ include_done = false, include_dropped = false, phase, ids, limit = 100 } = {}) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected', intentions: [] };
  const args = { include_done, include_dropped, limit };
  if (phase !== undefined) args.phase = phase;
  if (Array.isArray(ids)) args.ids = ids;   // exactly these, whatever their status
  try {
    const r = await unruhClient.callTool({ name: 'intention_list', arguments: args });
    return parseToolText(r, { ok: false, intentions: [] });
  } catch (err) { return { ok: false, error: err?.message ?? String(err), intentions: [] }; }
}

export async function dropIntention({ id }) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({ name: 'intention_drop', arguments: { id } });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

// Change an active intention's what/why in place (0.14.164): a new tell from
// the same pondering thread joins the one already waiting.
export async function updateIntention({ id, what, why, trigger, closes, note, blocked_on } = {}) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const args = { id };
    if (typeof what === 'string') args.what = what;
    if (typeof why === 'string') args.why = why;
    if (trigger && typeof trigger === 'object') args.trigger = trigger;
    if (typeof closes === 'string') args.closes = closes;
    if (typeof note === 'string') args.note = note;
    if (typeof blocked_on === 'string') args.blocked_on = blocked_on;
    const r = await unruhClient.callTool({ name: 'intention_update', arguments: args });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

export async function completeIntention({ id, outcome, went_into }) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({ name: 'intention_done', arguments: { id, ...(outcome ? { outcome } : {}), ...(went_into ? { went_into } : {}) } });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

/** How a sitting on one of my projects ended: 'done' | 'progress' | 'blocked' (0.14.170). */
export async function recordSitting({ id, outcome, note, blocked_on }) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({ name: 'intention_sitting', arguments: { id, outcome, ...(note ? { note } : {}), ...(blocked_on ? { blocked_on } : {}) } });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

/** Count a live turn's showing of "say" intentions, or let them rest until the next conversation. */
export async function markIntentionsSurfaced({ ids, contact_since, rest = false } = {}) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({ name: 'intention_mark_surfaced', arguments: { ids, ...(contact_since ? { contact_since } : {}), ...(rest ? { rest } : {}) } });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

export async function markIntentionFired({ id, now, note } = {}) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  const args = { id };
  if (now !== undefined) args.now = now;
  if (note) args.note = note;
  try {
    const r = await unruhClient.callTool({ name: 'intention_mark_fired', arguments: args });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

// ── Trackers (build spec §3) — thin wrappers over the Unruh tracker_* MCP tools.
// Degrade to { ok:false } and NEVER throw into the chat path (graceful degradation).
// Ward-private wholesale; the cerebellum tools + surfacing that expose these are
// gated ward-only (T2). Reads carry a shaped fallback so a down peer renders absence.

export async function createTracker({ label, archetype, schema, config, sensitive } = {}) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({ name: 'tracker_create', arguments: { label, archetype, schema, config, sensitive } });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

export async function createTrackerFromTemplate({ template_id } = {}) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({ name: 'tracker_create_from_template', arguments: { template_id } });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

// The shipped-template catalog behind the ward's create-from-template picker
// (each annotated `exists` if a live tracker was already made from it).
export async function listTrackerTemplates() {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected', templates: [] };
  try {
    const r = await unruhClient.callTool({ name: 'tracker_list_templates', arguments: {} });
    return parseToolText(r, { ok: false, templates: [] });
  } catch (err) { return { ok: false, error: err?.message ?? String(err), templates: [] }; }
}

/**
 * §6 mood-send auto-create: find-or-create a tracker for a shipped template
 * (idempotent on the `template` column). Code-only — reached from the mood-send
 * server path, never composed into the Familiar's toolset. Returns
 * {ok, id, created}; degrades to {ok:false} when Unruh is down.
 */
export async function ensureTrackerFromTemplate({ template_id } = {}) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({ name: 'tracker_ensure_from_template', arguments: { template_id } });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

export async function logTrackerEntry({ tracker_id, payload, ts, supersedes, source } = {}) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  const args = { tracker_id };
  if (payload    !== undefined) args.payload    = payload;
  if (ts         !== undefined) args.ts         = ts;
  if (supersedes !== undefined) args.supersedes = supersedes;
  if (source     !== undefined) args.source     = source;
  try {
    const r = await unruhClient.callTool({ name: 'tracker_log', arguments: args });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

// Take an item off an inventory (eaten, used up, tossed). Code does any
// subtraction; an unknown name comes back with the real item names.
export async function useTrackerItem({ tracker_id, name, amount, ts, source } = {}) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  const args = { tracker_id, name };
  if (amount !== undefined) args.amount = amount;
  if (ts     !== undefined) args.ts     = ts;
  if (source !== undefined) args.source = source;
  try {
    const r = await unruhClient.callTool({ name: 'tracker_use_item', arguments: args });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

export async function readTracker({ tracker_id, days = 14 } = {}) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({ name: 'tracker_read', arguments: { tracker_id, days } });
    return parseToolText(r, { ok: false });
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

export async function listTrackers({ include_archived = false } = {}) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected', trackers: [] };
  try {
    const r = await unruhClient.callTool({ name: 'tracker_list', arguments: { include_archived } });
    return parseToolText(r, { ok: false, trackers: [] });
  } catch (err) { return { ok: false, error: err?.message ?? String(err), trackers: [] }; }
}

// Ward-facing management (never the Familiar's toolset): soft-pause/resume and
// hard delete. Reached only from the HTTP layer.
export async function archiveTracker({ id, archived = true } = {}) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({ name: 'tracker_archive', arguments: { id, archived } });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

export async function dropTracker({ id } = {}) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({ name: 'tracker_drop', arguments: { id } });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

export async function adjustTracker({ id, label, schema, config, sensitive } = {}) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  const args = { id };
  if (label     !== undefined) args.label     = label;
  if (schema    !== undefined) args.schema    = schema;
  if (config    !== undefined) args.config    = config;
  if (sensitive !== undefined) args.sensitive = sensitive;
  try {
    const r = await unruhClient.callTool({ name: 'tracker_adjust', arguments: args });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

export async function supersedeTrackerEntry({ id } = {}) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({ name: 'tracker_supersede', arguments: { id } });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

// §5.3 cue candidates: stale trackers (with each one's ask_cap_per_day) the
// [Tracker cues] renderer paces. Shaped fallback so a down peer renders absence.
export async function trackerCues() {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected', stale: [] };
  try {
    const r = await unruhClient.callTool({ name: 'tracker_cues', arguments: {} });
    return parseToolText(r, { ok: false, stale: [] });
  } catch (err) { return { ok: false, error: err?.message ?? String(err), stale: [] }; }
}

/**
 * §10.5 gauge cues — gauges in the `low`/`overdue` band, for the shared
 * `[Tracker cues]` block. Degrades to an empty list when Unruh is down.
 * Returns {ok, gauges:[{id, label, band, hours_since, ask_cap_per_day}]}.
 */
export async function trackerGaugeCues() {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected', gauges: [] };
  try {
    const r = await unruhClient.callTool({ name: 'tracker_gauge_cues', arguments: {} });
    return parseToolText(r, { ok: false, gauges: [] });
  } catch (err) { return { ok: false, error: err?.message ?? String(err), gauges: [] }; }
}

/**
 * §10.6 safety ladder input — escalation-ENABLED gauges with band + last refill.
 * Code-only (the gauge-check loop reads it; never in the Familiar's toolset).
 * Degrades to an empty list when Unruh is down. Returns {ok, gauges:[...]}.
 */
export async function gaugeEscalationCandidates() {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected', gauges: [] };
  try {
    const r = await unruhClient.callTool({ name: 'tracker_gauge_escalations', arguments: {} });
    return parseToolText(r, { ok: false, gauges: [] });
  } catch (err) { return { ok: false, error: err?.message ?? String(err), gauges: [] }; }
}

// §4 inventory-expiry: pantry-class items within `within_days` of expiry, for the
// "use first" line. Shaped fallback so a down peer renders absence.
export async function trackerExpiring({ within_days = 3 } = {}) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected', items: [] };
  try {
    const r = await unruhClient.callTool({ name: 'tracker_expiring', arguments: { within_days } });
    return parseToolText(r, { ok: false, items: [] });
  } catch (err) { return { ok: false, error: err?.message ?? String(err), items: [] }; }
}

// §4 predictions: forward windows (chiefly the likely period window) from
// predict-enabled trackers that clear the honesty gate. Shaped fallback.
export async function trackerPredictions() {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected', predictions: [] };
  try {
    const r = await unruhClient.callTool({ name: 'tracker_predictions', arguments: {} });
    return parseToolText(r, { ok: false, predictions: [] });
  } catch (err) { return { ok: false, error: err?.message ?? String(err), predictions: [] }; }
}

/**
 * T-C.3b: the by-day tracker series for the pondering reflection assembly
 * (per-tracker day cells + watchdog flag, code owns all arithmetic).
 * Code-only — never composed into the Familiar's toolset. Degrades to an
 * empty series when Unruh is down (reflection then grades from edges/memories
 * alone). Returns {ok, series:[...]}.
 */
export async function trackerReflectionSeries({ days = 10 } = {}) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected', series: [] };
  try {
    const r = await unruhClient.callTool({ name: 'tracker_reflection_series', arguments: { days } });
    return parseToolText(r, { ok: false, series: [] });
  } catch (err) { return { ok: false, error: err?.message ?? String(err), series: [] }; }
}

/**
 * T-C.3a: reconcile the ward-private projection NODES (pantry expiry
 * reminders + menses hold-node). Code-only — reached from the
 * tracker-projection loop, never composed into the Familiar's toolset.
 * Degrades to {ok:false} when Unruh is down (the loop treats that as a
 * skipped tick). Returns {ok, minted, updated, resolved}.
 */
export async function projectTrackerNodes() {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({ name: 'tracker_project', arguments: {} });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

export async function setRoundsVisibility({ value }) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({ name: 'intention_set_rounds_visibility', arguments: { value } });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

export async function roundsForWard() {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected', rounds: [], hidden_count: 0, visibility: 'shared' };
  try {
    const r = await unruhClient.callTool({ name: 'intention_rounds_for_ward', arguments: {} });
    return parseToolText(r, { ok: false, rounds: [], hidden_count: 0, visibility: 'shared' });
  } catch (err) { return { ok: false, error: err?.message ?? String(err), rounds: [], hidden_count: 0, visibility: 'shared' }; }
}

// ── Location & weather wrappers (Weather sense, W-A) ─────────────
// Thin bridges to Unruh's locations/weather storage. The fetch half
// (weather-source.js) does the network; these just store/serve. Each
// degrades to a structured {ok:false} when Unruh is down — never throws.

export async function addLocation({ label, lat, lon, place_name, timezone } = {}) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  const args = { label };
  if (lat        !== undefined) args.lat        = lat;
  if (lon        !== undefined) args.lon        = lon;
  if (place_name !== undefined) args.place_name = place_name;
  if (timezone   !== undefined) args.timezone   = timezone;
  try {
    const r = await unruhClient.callTool({ name: 'location_add', arguments: args });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

export async function listLocations() {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected', locations: [] };
  try {
    const r = await unruhClient.callTool({ name: 'location_list', arguments: {} });
    return parseToolText(r, { ok: false, locations: [] });
  } catch (err) { return { ok: false, error: err?.message ?? String(err), locations: [] }; }
}

export async function getCurrentLocation() {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected', location: null };
  try {
    const r = await unruhClient.callTool({ name: 'location_get_current', arguments: {} });
    return parseToolText(r, { ok: false, location: null });
  } catch (err) { return { ok: false, error: err?.message ?? String(err), location: null }; }
}

export async function setCurrentLocation({ ident }) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({ name: 'location_set_current', arguments: { ident } });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

export async function deleteLocation({ ident }) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({ name: 'location_delete', arguments: { ident } });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

/** Private (coords + cache age) — for the refresh loop ONLY. */
export async function weatherLocationsPrivate() {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected', locations: [] };
  try {
    const r = await unruhClient.callTool({ name: 'weather_locations_private', arguments: {} });
    return parseToolText(r, { ok: false, locations: [] });
  } catch (err) { return { ok: false, error: err?.message ?? String(err), locations: [] }; }
}

export async function ingestWeather({ location_id, provider, fetched_at, current, hourly } = {}) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({
      name: 'weather_ingest',
      arguments: { location_id, provider, fetched_at, current, hourly },
    });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

export async function readWeather({ location_id }) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected', weather: null };
  try {
    const r = await unruhClient.callTool({ name: 'weather_read', arguments: { location_id } });
    return parseToolText(r, { ok: false, weather: null });
  } catch (err) { return { ok: false, error: err?.message ?? String(err), weather: null }; }
}

/** Intentions whose trigger timing has come due (for the noticing loop). */
export async function getDueIntentions({ now } = {}) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected', due: [] };
  const args = {};
  if (now !== undefined) args.now = now;
  try {
    const r = await unruhClient.callTool({ name: 'intention_due', arguments: args });
    return parseToolText(r, { ok: false, due: [] });
  } catch (err) { return { ok: false, error: err?.message ?? String(err), due: [] }; }
}

// ── Reminders wrappers (M11) ─────────────────────────────────────

export async function getDueReminders({ now, limit = 50 } = {}) {
  await startThalamus();
  if (!unruhClient) return { ok: false, reminders: [] };
  try {
    const r = await unruhClient.callTool({
      name: 'reminders_due',
      arguments: now ? { now, limit } : { limit },
    });
    return parseToolText(r, { ok: false, reminders: [] });
  } catch (err) {
    return { ok: false, error: err?.message ?? String(err), reminders: [] };
  }
}

export async function getRemindersHealth() {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({ name: 'reminders_health', arguments: {} });
    return parseToolText(r, { ok: false });
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

/** Record that an event's lead-time alert was delivered so the alert scan
 *  never re-pings the same moment. `kind` selects the dedup channel:
 *  'event' (payload.alerted_at / alerts[date]) or 'weather' (the W-B severe
 *  heads-up: weather_alerted_at / weather_alerts[date]). Best-effort. */
export async function markEventAlerted({ id, occurrence_date = null, kind = 'event' }) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const args = { id };
    if (occurrence_date) args.occurrence_date = occurrence_date;
    if (kind && kind !== 'event') args.kind = kind;
    const r = await unruhClient.callTool({ name: 'schedule_mark_alerted', arguments: args });
    return parseToolText(r, { ok: false });
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

/** Set (or clear) an event's per-event lead time (Initiative Pass 5). */
export async function setScheduleLead({ id, lead_minutes = null }) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({
      name: 'schedule_set_lead',
      arguments: lead_minutes == null ? { id } : { id, lead_minutes },
    });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

/**
 * Build the export artifacts (.ics text + "add to Google" URL) for a
 * schedule node, in Unruh's code — the Familiar passes an id and never
 * assembles a calendar artifact itself (build spec §2/§3). Best-effort:
 * ok:false if Unruh is down or the id isn't found.
 */
export async function exportSchedule({ id }) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({ name: 'schedule_export', arguments: { id } });
    return parseToolText(r, { ok: false });
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

/** Mechanical id re-key in Unruh: legacy hex ids → readable slugs.
 *  Returns {ok, nodes, edges, mapping} — mapping is applied by the caller
 *  to Proto-Familiar's own JSON stores that reference node ids. */
export async function convertUnruhIds() {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({ name: 'unruh_ids_to_slugs', arguments: {} });
    return parseToolText(r, { ok: false });
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

/** Mechanical id re-key in Phylactery's knowledge graph. */
export async function convertGraphIds() {
  await startThalamus();
  if (!mcpClient) return { ok: false, error: 'phylactery not connected' };
  try {
    const result = await callTool('graph_ids_to_slugs', {});
    return (result && typeof result === 'object') ? result : { ok: true, result };
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

/** Re-key legacy hex memory ids to readable content-derived slugs. */
export async function convertMemoryIds() {
  await startThalamus();
  if (!mcpClient) return { ok: false, error: 'phylactery not connected' };
  try {
    const result = await callTool('memory_ids_to_slugs', {});
    return (result && typeof result === 'object') ? result : { ok: true, result };
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

/** Search the whole schedule layer by label substring — any horizon. The
 *  id-discovery grep behind the Familiar's schedule_find tool. */
export async function findScheduleNodes({ query, includeResolved = false, limit = 20, searchDetails = false }) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected', matches: [] };
  try {
    const r = await unruhClient.callTool({
      name: 'schedule_find',
      arguments: { query, include_resolved: includeResolved, limit, ...(searchDetails ? { search_details: true } : {}) },
    });
    return parseToolText(r, { ok: false, matches: [] });
  } catch (err) { return { ok: false, error: err?.message ?? String(err), matches: [] }; }
}

/** Read one schedule node's stored fields by id (for native calendar
 *  write-back, which builds the Google event resource from the node). */
export async function getScheduleNode({ id }) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({ name: 'schedule_get', arguments: { id } });
    return parseToolText(r, { ok: false });
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

// ── Requirement templates (stewardship Pass 2b) ──────────────────
export async function templateUpsert({ tag, label, prerequisites }) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({ name: 'template_upsert', arguments: { tag, label, prerequisites } });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

export async function templateList() {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected', templates: [] };
  try {
    const r = await unruhClient.callTool({ name: 'template_list', arguments: {} });
    return parseToolText(r, { ok: false, templates: [] });
  } catch (err) { return { ok: false, error: err?.message ?? String(err), templates: [] }; }
}

export async function templateDelete({ tag }) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({ name: 'template_delete', arguments: { tag } });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

// ── Google Calendar ingestion wrapper (0.8) ──────────────────────
//
// The Node adapters (gcal-source.js for the link tier; gogcli/gcalcli in
// Pass 4) fetch the calendar and hand the bytes/events here; Unruh parses
// + reconciles and returns the change classification {new, updated,
// removed}. Best-effort like every Unruh-facing call — a down peer or a
// failed ingest degrades to ok:false and the sync loop simply skips this
// tick. Pass exactly one of icsText / events.
export async function ingestGcal({ icsText, events, reconcileDeletes = true, calendarId, includeLegacy = false, attribution } = {}) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected', new: [], updated: [], removed: [] };
  try {
    const args = { reconcile_deletes: reconcileDeletes };
    if (icsText !== undefined) args.ics_text = icsText;
    if (events  !== undefined) args.events  = events;
    if (calendarId)            args.calendar_id = calendarId;
    if (includeLegacy)         args.include_legacy = true;
    if (attribution)           args.attribution = attribution;
    const r = await unruhClient.callTool({ name: 'gcal_ingest', arguments: args });
    return parseToolText(r, { ok: false, new: [], updated: [], removed: [] });
  } catch (err) {
    return { ok: false, error: err?.message ?? String(err), new: [], updated: [], removed: [] };
  }
}

// ── Handoff wrappers (M9b) ───────────────────────────────────────

export async function getHandoff({ include_consumed = true } = {}) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected', handoffs: [] };
  try {
    const r = await unruhClient.callTool({
      name: 'session_get_handoff',
      arguments: { include_consumed },
    });
    return parseToolText(r, { ok: false, handoffs: [] });
  } catch (err) {
    return { ok: false, error: err?.message ?? String(err), handoffs: [] };
  }
}

export async function markHandoffConsumed({ id }) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  try {
    const r = await unruhClient.callTool({
      name: 'session_mark_handoff_consumed',
      arguments: { id },
    });
    return unruhResult(r);
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

/**
 * Full interest snapshot — live + standing — for the Temporal editor
 * UI (M9). Best-effort: empty arrays if Unruh is unreachable.
 *
 * Returns: { live: [...], standing: [...], ok: boolean, error?: string }
 */
export async function listInterests({ limit = 50 } = {}) {
  await startThalamus();
  if (!unruhClient) return { live: [], standing: [], ok: false, error: 'unruh not connected' };
  try {
    const result  = await unruhClient.callTool({
      name: 'interest_list',
      arguments: { limit, include_standing: true },
    });
    const payload = parseToolText(result, {});
    return {
      live:     Array.isArray(payload.live)     ? payload.live     : [],
      standing: Array.isArray(payload.standing) ? payload.standing : [],
      ok:       true,
    };
  } catch (err) {
    return { live: [], standing: [], ok: false, error: err?.message ?? String(err) };
  }
}

/**
 * List all bookmark nodes with their M8 surfacing metadata.
 * Used by the temporal editor UI to display bookmark tracking state.
 *
 * @param {{ limit?: number }} [opts]
 * @returns {Promise<{ bookmarks: any[], ok: boolean, error?: string }>}
 */
export async function listBookmarks({ limit = 100 } = {}) {
  await startThalamus();
  if (!unruhClient) return { bookmarks: [], ok: false, error: 'unruh not connected' };
  try {
    const result  = await unruhClient.callTool({
      name: 'interest_list_bookmarks',
      arguments: { limit },
    });
    const payload = parseToolText(result, {});
    return {
      bookmarks: Array.isArray(payload.bookmarks) ? payload.bookmarks : [],
      ok:        true,
    };
  } catch (err) {
    return { bookmarks: [], ok: false, error: err?.message ?? String(err) };
  }
}

/**
 * Save a bookmark — a resource the Familiar wants to come back to in a free
 * cycle — against an interest topic. This is the WRITE side of M8: the create
 * that feeds the adaptive resurfacing loop (due_bookmarks selects it once due,
 * temporal_context surfaces it in idle mode, report_surfacing_outcome adapts the
 * cadence). Without this nothing ever lands on the shelf. The topic is created
 * on first reference, exactly like an interest bump.
 *
 * @param {{ topic: string, resource: string, note?: string }} args
 * @returns {Promise<{ ok: boolean, error?: string, id?: string }>}
 */
export async function saveBookmark({ topic, resource, note } = {}) {
  await startThalamus();
  if (!unruhClient) return { ok: false, error: 'unruh not connected' };
  if (!topic || typeof topic !== 'string' || !topic.trim()) return { ok: false, error: 'topic (string) is required' };
  if (!resource || typeof resource !== 'string' || !resource.trim()) return { ok: false, error: 'resource (string) is required' };
  try {
    const r = await unruhClient.callTool({
      name: 'interest_bookmark',
      arguments: { topic: topic.trim(), resource: resource.trim(), ...(note ? { note: String(note) } : {}) },
    });
    return unruhResult(r);
  } catch (err) {
    return { ok: false, error: err?.message ?? String(err) };
  }
}

/**
 * Store a session-end handoff (M6) into Unruh. The chat path (frontend)
 * summarises the ending session into intent + open threads and posts
 * them here via server.js; we forward to the `session_set_handoff`
 * tool, which surfaces it at the top of the next session's
 * [Temporal Context].
 *
 * Best-effort: a down Unruh just means the next session starts cold.
 *
 * @param {{ intent?: string, threads?: string[], sessionId?: string }} args
 * @returns {Promise<{ok: boolean, id?: string}>} the stored row's id, so a
 *   handoff placed in the next conversation can be marked consumed (pass 3)
 */
export async function recordHandoff({ intent, threads, sessionId } = {}) {
  await startThalamus();
  if (!unruhClient) return { ok: false };
  try {
    const r = await unruhClient.callTool({
      name: 'session_set_handoff',
      arguments: {
        intent: intent ?? null,
        threads: Array.isArray(threads) ? threads : [],
        session_id: sessionId ?? null,
      },
    });
    const err = mcpToolError(r);
    if (err) { console.error('[thalamus] session_set_handoff rejected:', err); return { ok: false }; }
    const out = parseToolText(r, { ok: true });
    return { ok: out?.ok !== false, id: out?.id ?? null };
  } catch (err) {
    console.error('[thalamus] session_set_handoff failed:', err?.message ?? err);
    return { ok: false };
  }
}

/**
 * Spawn the MCP children (Phylactery + Unruh) and return a promise
 * that resolves once both connection attempts have settled (resolved
 * OR rejected — failures are logged + scheduled for reconnect, not
 * re-thrown). Idempotent: the first caller triggers spawn; every
 * subsequent caller gets the same cached promise back.
 *
 * Importing thalamus to get the lock primitive or a tome I/O helper
 * does NOT trigger MCP startup. Tests, scripts, and other modules
 * that only need local-state coordination can pull from here without
 * dragging in Deno/Python deps.
 *
 * Server.js calls this once at boot as an eager warm-up. Every
 * MCP-dependent exported function also awaits it at the top, so a
 * script that imports `enrich` directly will trigger the spawn on
 * its first call instead of getting a silent empty fallback.
 */
let _startPromise = null;

/**
 * Tests only: stand in a stub Phylactery client so a test can run a real tool
 * executor through the real thalamus wrapper and see exactly what reaches the
 * MCP. Marks thalamus started so nothing tries to spawn a child. Never called
 * by runtime code.
 */
export function __setPhylacteryClientForTest(client) {
  mcpClient = client;
  _startPromise = Promise.resolve();
}

/** The same for Unruh (schedule tools). Never called by runtime code. */
export function __setUnruhClientForTest(client) {
  unruhClient = client;
  _startPromise = Promise.resolve();
}

export function startThalamus() {
  if (_startPromise) return _startPromise;
  _startPromise = (async () => {
    await Promise.allSettled([
      connectPhylactery().catch(err => {
        console.error('[thalamus] Failed to start Phylactery:', err.message);
      }),
      connectUnruh().catch(err => {
        console.error('[thalamus] Failed to start Unruh:', err.message);
        unruhReconnector.schedule();
      }),
    ]);
  })();
  return _startPromise;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function parseToolText(result, fallback) {
  const text = result?.content?.find(c => c.type === 'text')?.text;
  if (!text) return fallback;
  let parsed;
  try { parsed = JSON.parse(text); } catch { return fallback; }
  return flattenToolError(parsed);
}

/**
 * Unruh's and Phylactery's structured errors are { ok:false, error:{code,
 * message} }, and every caller here reads `error` as text ("Failed to
 * resolve: ${data.error}"), so the message showed as "[object Object]" and
 * the reason was lost. The message becomes `error` and the code moves up to
 * `code` (unless the result already has its own). Exported for tests.
 */
export function flattenToolError(parsed) {
  const e = parsed?.error;
  if (!parsed || parsed.ok !== false || !e || typeof e !== 'object' || Array.isArray(e)) return parsed;
  const message = typeof e.message === 'string' && e.message.trim()
    ? e.message.trim()
    : (() => { try { return JSON.stringify(e); } catch { return 'unknown error'; } })();
  return { ...parsed, error: message, ...(parsed.code == null && e.code != null ? { code: e.code } : {}) };
}

/**
 * Read a MUTATING Unruh tool result honestly. `callTool` does NOT throw when a
 * tool raises (a pydantic error from a bad/missing arg, or any exception) — it
 * resolves with `isError: true` — so a write wrapper that just returned
 * `parseToolText(r, { ok: true })` reported success on failure: the error text
 * isn't the tool's normal JSON, so it fell through to the `{ ok: true }`
 * fallback. This surfaces the failure as `{ ok: false, error }` instead; on
 * success it returns the tool's own JSON payload (which already carries `ok`).
 *
 * Reads are deliberately NOT routed through here — they degrade to an empty
 * payload on failure (absence renders as absence), which is the intended
 * graceful-degradation behaviour. This is only for the write class, where a
 * silent success is the dangerous outcome.
 */
export function unruhResult(result, fallback = { ok: true }) {
  const err = mcpToolError(result);
  if (err) return { ok: false, error: err };
  return parseToolText(result, fallback);
}


/** Wrap a file's content in its promptLabel XML tags. */
function wrapFile(filename, content, promptLabel) {
  const label = promptLabel ?? filename.replace(/\.md$/, '');
  return `<${label}>\n${content.trim()}\n</${label}>`;
}

// Pure renderer lives in its own file so tests can import it without
// triggering thalamus.js's startup-time MCP child spawns. We only
// import here for enrich()'s internal use; everything else imports
// from temporal-format.js directly.
import { formatTemporalContext } from './src/schedule/temporal-format.js';
import { nextContactEnabled, readContactSinceMs, capNextContact, saidIdsOf } from './src/schedule/next-contact.js';
import { practiceFor, formatPracticeLine } from './src/schedule/practice-line.js';
import { takeWorkedOnBlock } from './src/pondering/project-sitting.js';
import { buildStewardshipBlock } from './src/schedule/stewardship.js';
import { nextProjectionCue, gatherProjectionCandidates } from './src/gcal/gcal-projection.js';
import { nextTrackerCue } from './src/tracker/tracker-cues.js';
import { nextOfferCue } from './src/tracker/offer-tracker.js';
import { buildEatFirstBlock, buildMensesWindowBlock, discussingFood } from './src/tracker/tracker-projections.js';
import { weatherEnabled } from './src/weather/weather-mirror.js';
import { relativeDay, buildTimeAnchorBlock } from './relative-time.js';
import { expandWindow } from './src/schedule/recurrence.js';
import { summarizeNeedsForDay, isNeedWindow } from './src/schedule/needs-tracking.js';
import { resolveEntityCoreRef, identityHasContent } from './entity-ref.js';
import {
  getRecentPonderings,
  formatPonderingsForPrompt,
  formatMyViewsBlock,
  getUnactedIntents,
  formatDeferredIntentsBlock,
} from './src/memory/recent-ponderings.js';
import { getThreat } from './src/safety/threat-tracker.js';
import { buildCareCheckBlock } from './src/safety/care-check.js';
import {
  selectSurfaceCandidates,
  formatSurfaceCandidatesBlock,
  ringsByItself,
} from './src/pondering/surface-context.js';
import {
  recordSurfaceOffers,
  noteStillInView,
  getOpenOffers,
  getRecentOfferInfo,
  tagOutcomes,
} from './src/pondering/surface-events.js';
import { WARD_PRIVATE, isGranted, stripGatedSections, fetchEligibility } from './src/village/audience.js';
import { recentElsewhere, buildRecentElsewhereBlock } from './src/memory/hippocampus.js';
import { careFactsBlockForTurn, CARE_FACTS_FETCH_LIMIT } from './src/safety/care-facts.js';
import { formatCleanupProposalsBlock } from './src/memory/cleanup-proposals.js';
import { checkCanaries, formatCanaryBlock, recordCanaryStates } from './src/memory/identity-canaries.js';
import { syncSpineState, stripSensitiveScheduleNodes } from './src/safety/spine-states.js';
import { takeRetiredLimitsNote } from './src/self/retired-limits.js';
import { takeHeldNote } from './src/safety/noticing-held.js';
import { takeWithoutTimeNote } from './src/schedule/rounds-without-time.js';

/** Sort identity files by a predefined order, alphabetical for unknowns. */
function sortFiles(files, order) {
  return [...files].sort((a, b) => {
    const ai = order.indexOf(a.filename);
    const bi = order.indexOf(b.filename);
    if (ai !== -1 && bi !== -1) return ai - bi;
    if (ai !== -1) return -1;
    if (bi !== -1) return 1;
    return a.filename.localeCompare(b.filename);
  });
}

/**
 * Convert an array of identity file objects to a string.
 * Each non-empty file is XML-wrapped and joined with --- separators.
 */
// Strip the Village registry from every identity bucket. It is machine
// routing/gating JSON that lives in Phylactery's meta store now, never
// identity — but a legacy custom/village-registry.md row can linger until the
// first sync heals it (or be mis-filed under another category). Removing it
// here keeps machine JSON out of BOTH the always-injected identity block and
// the Knowledge editor's Identity tab. Mutates and returns `id`.
export function stripVillageRegistry(id) {
  if (!id || typeof id !== 'object') return id;
  for (const cat of ['self', 'ward', 'relationship', 'custom']) {
    if (Array.isArray(id[cat])) id[cat] = id[cat].filter(f => f?.filename !== 'village-registry.md');
  }
  return id;
}

function identitySection(files, order) {
  if (!files?.length) return '';
  const sorted = sortFiles(files.filter(f => f.content?.trim()), order);
  if (!sorted.length) return '';
  return sorted
    .map(f => wrapFile(f.filename, f.content, f.promptLabel))
    .join('\n\n---\n\n');
}

// ── enrich ────────────────────────────────────────────────────────────────────

/**
 * Build Phylactery + Unruh context for a user message, split into a
 * static prefix and a dynamic block for cache-aware prompt assembly.
 *
 *   static  — base_instructions + all identity files (self / user /
 *             relationship / custom). Stable across turns; lives at
 *             the top of the system message so the upstream LLM's
 *             prefix cache hits on it for the lifetime of the
 *             identity files.
 *   dynamic — RAG memory matches + knowledge-graph excerpt +
 *             [Temporal Context]. Re-derived per request (varies by
 *             query / by clock). Caller injects this at depth in the
 *             message array so it doesn't invalidate the static
 *             prefix.
 *
 * Returns { static: '', dynamic: '' } on any error so the request
 * degrades gracefully — server.js treats empty strings as "skip the
 * injection".
 *
 * Options:
 *   liveTurn   — this is a real chat turn (only /api/chat sets it), so
 *                side-effecting reconciliations are allowed: consume a
 *                surfaced session handoff, and demote standing values
 *                whose Phylactery anchor has vanished. debug-prompt and
 *                the handoff summariser leave it false → read-only.
 *   staticOnly — fetch only the identity layer (persona), skipping
 *                memory / graph / temporal. Used by the handoff
 *                summariser so its note is in voice without the bloat.
 *   wardSpeaking — my human is the one talking this turn (not a listed
 *                web speaker, the Claude Code bridge or a villager). With
 *                liveTurn in my human's own room it lets my "next time we
 *                talk" intentions come back (D2 step 1). Off by default so a
 *                caller that doesn't know never surfaces or closes them.
 *   lastUserMessageAt — ISO-8601 timestamp of the most recent user
 *                message BEFORE this turn. Used for idle-mode detection
 *                (M8): if the user has been quiet longer than
 *                IDLE_THRESHOLD_MS, temporal_context is called with
 *                mode='idle' so due bookmarks are surfaced. Pass null
 *                (or omit) to skip idle detection.
 *
 * Returns { static, dynamic, surfacedBookmarks } where surfacedBookmarks
 * is the list of bookmark objects from temporal_context (non-empty only
 * in idle mode). server.js uses this list after the LLM response to call
 * reportSurfacingOutcomes() with the actual response text.
 *
 * @param {string} userMessage
 * @returns {Promise<{ static: string, dynamic: string, surfacedBookmarks: any[] }>}
 */
export async function enrich(userMessage, { liveTurn = false, staticOnly = false, lastUserMessageAt = null, audience = WARD_PRIVATE, audiences = null, topicGrants = null, recentKey = null, recentEnabled = false, wardSpeaking = false } = {}) {
  const EMPTY = { static: '', dynamic: '', surfacedBookmarks: [], surfacedTasks: [], surfacedEarlier: [], nextContactShown: [] };
  await startThalamus();
  if (!mcpClient && !unruhClient) return EMPTY;

  // Return-state hoisted to function scope so the outer catch — if it
  // ever fires — returns WHATEVER blocks already succeeded rather than
  // collapsing everything to empty. The IDLE_THRESHOLD_MS regression
  // (June 2026) demonstrated the cost of all-or-nothing: one
  // ReferenceError nuked identity, memory, graph, ponderings, and
  // temporal even though they were independent.
  let staticBlock       = '';
  let dynamicBlock      = '';
  let surfacedBookmarks = [];
  let surfacedTasks     = [];
  let surfacedEarlier   = [];

  try {
    // staticOnly: fetch ONLY the identity layer (the persona / "who the
    // Familiar is"), skipping memory, graph, and temporal entirely.
    // Used by the session-handoff summariser so its note comes out in
    // the Familiar's voice WITHOUT pulling in RAG memories (bloat) or
    // the temporal block (which would consume the pending handoff and
    // is irrelevant to summarising the session that just happened).
    //
    // Fire all queries in parallel but independently — a failure in any
    // one of them must not prevent the others from being injected.
    // Promise.allSettled never rejects. Unruh is queried alongside
    // Phylactery; either or both may be absent and the rest still works.
    // V3 knowledge gate: determine which fetches are permitted for this
    // session's audience. WARD_PRIVATE means no gating (today's behavior).
    // Absent grant = denied → skip the fetch entirely (gate-before-fetch).
    // fetchEligibility holds the fail-closed ladder rules: 'shared'
    // memories and 'coarse' schedule gate OFF until their narrowing
    // machinery (audience-tagged memories / coarse renderer) exists.
    const eligibility = fetchEligibility(audience);
    const gated = !eligibility.wardPrivate;
    const doMemory   = eligibility.memory;
    const doGraph    = eligibility.graph;
    const doTemporal = eligibility.temporal;

    // Next-contact intentions (D2 step 1): only on a live turn in my human's own
    // room with my human speaking. Then Unruh gets when this contact started and
    // lists what's waiting. Anywhere else no contact is passed, so nothing is.
    // Read BEFORE the lookups below start: an await between starting them and the
    // allSettled that listens for their failure let a failed one go unheard, and
    // with Phylactery down that ended the whole process on a live turn (0.14.171).
    const nextContactOn = liveTurn && !staticOnly && !gated && wardSpeaking && nextContactEnabled();
    let contactSince = null;
    if (nextContactOn) {
      const sinceMs = await readContactSinceMs();
      if (Number.isFinite(sinceMs)) contactSince = wardLocalNowISO(wardTimeZoneSetting(), sinceMs);
    }

    if (mcpClient) {
      const extras = staticOnly ? '' : [
        doMemory  ? 'memory_search'      : null,
        doGraph   ? 'graph_node_search'  : null,
      ].filter(Boolean).join(', ');
      console.log(`[thalamus] → phylactery: identity_get_all${extras ? `, ${extras}` : ''}${gated ? ' [gated]' : ''}`);
    }
    if (unruhClient && !staticOnly && doTemporal) console.log('[thalamus] → unruh: temporal_context');
    const entityCorePromises = mcpClient ? [
      mcpClient.callTool({ name: 'identity_get_all', arguments: {} }),
      (staticOnly || !doMemory) ? Promise.reject(new Error(staticOnly ? 'skipped (staticOnly)' : 'skipped (ungated: memories)'))
        : mcpClient.callTool({
            name: 'memory_search',
            // audiences = the room's allowed audience-tag set (Pillar E recall
            // gate, the coarse floor). topic_grants = the room's per-topic
            // content grants (Phase 4 fine gate). null/omitted on both = ward-
            // private room → no filter (sees all). They compose: a memory
            // surfaces only if it clears the coarse floor AND its content_tag.
            arguments: { query: userMessage, instanceId: 'proto-familiar', maxResults: 5, ...(audiences ? { audiences } : {}), ...(topicGrants ? { topic_grants: topicGrants } : {}) },
          }),
      (staticOnly || !doGraph) ? Promise.reject(new Error(staticOnly ? 'skipped (staticOnly)' : 'skipped (ungated: graph)'))
        : mcpClient.callTool({
            name: 'graph_node_search',
            arguments: { query: userMessage, limit: 10, minScore: 0.3, ...(audiences ? { audiences } : {}) },
          }),
    ] : [Promise.reject(new Error('phylactery not connected')),
         Promise.reject(new Error('phylactery not connected')),
         Promise.reject(new Error('phylactery not connected'))];

    // Cap Unruh's contribution to the chat path so a slow / hung query can
    // never block the LLM call. The underlying MCP request keeps running in
    // the background — Promise.race doesn't cancel — but it can no longer
    // delay the response. If timeouts become common, that's a signal for
    // the next milestone to add real cancellation or a query budget.
    //
    // M8 idle-mode: if lastUserMessageAt is set and the user has been quiet
    // longer than IDLE_THRESHOLD_MS, pass mode='idle' so Unruh returns due
    // bookmarks alongside the standard interests block. Wrapped so any
    // failure here (e.g. the IDLE_THRESHOLD_MS regression) degrades to
    // non-idle rather than collapsing the whole enrich() call into the
    // outer catch.
    // Ward-local now (the ward's zone, not the server's) so temporal_context's
    // window/phase line up with ward-stated times even on a cross-zone server.
    const nowTs = wardLocalNowISO(wardTimeZoneSetting());
    let isIdle = false;
    try {
      isIdle = !staticOnly
        && lastUserMessageAt != null
        && (Date.now() - new Date(lastUserMessageAt).getTime()) >= IDLE_THRESHOLD_MS;
    } catch (err) {
      console.error('[thalamus] idle-mode check failed (defaulting to non-idle):', err?.message ?? err);
    }
    if (isIdle) console.log(`[thalamus] idle mode active (last user msg: ${lastUserMessageAt})`);
    const unruhArgs = { now: nowTs, ...(isIdle ? { mode: 'idle' } : {}), ...(contactSince ? { contact_since: contactSince } : {}),
      // Every link I've made, in my human's own room. With somebody else in it
      // I keep the short view, so no more of my human's life ends up there.
      ...(gated ? {} : { all_links: true }) };
    const unruhPromise = (unruhClient && !staticOnly && doTemporal)
      ? Promise.race([
          unruhClient.callTool({ name: 'temporal_context', arguments: unruhArgs }),
          new Promise((_, reject) => setTimeout(
            () => reject(new Error(`temporal_context timed out after ${UNRUH_CALL_TIMEOUT_MS}ms`)),
            UNRUH_CALL_TIMEOUT_MS,
          ).unref?.()),
        ])
      : Promise.reject(new Error(staticOnly ? 'skipped (staticOnly)' : (!doTemporal ? 'skipped (ungated: schedule)' : 'unruh not connected')));

    const [idSettled, memSettled, graphSettled, temporalSettled] = await Promise.allSettled([
      ...entityCorePromises,
      unruhPromise,
    ]);

    if (idSettled.status       === 'fulfilled') console.log('[thalamus] ← phylactery: identity_get_all — ok');
    else if (mcpClient)                         console.error('[thalamus] phylactery identity_get_all failed:', idSettled.reason?.message ?? idSettled.reason);
    if (!staticOnly) {
      if (doMemory) {
        if (memSettled.status === 'fulfilled') console.log('[thalamus] ← phylactery: memory_search — ok');
        else if (mcpClient)                   console.error('[thalamus] phylactery memory_search failed:', memSettled.reason?.message ?? memSettled.reason);
      }
      if (doGraph) {
        if (graphSettled.status === 'fulfilled') console.log('[thalamus] ← phylactery: graph_node_search — ok');
        else if (mcpClient)                      console.error('[thalamus] phylactery graph_node_search failed:', graphSettled.reason?.message ?? graphSettled.reason);
      }
      if (doTemporal) {
        if (temporalSettled.status === 'fulfilled') console.log('[thalamus] ← unruh: temporal_context — ok');
        else if (unruhClient)                       console.error('[thalamus] temporal_context failed:', temporalSettled.reason?.message ?? temporalSettled.reason);
      }
    }

    const idResult       = idSettled.status       === 'fulfilled' ? idSettled.value       : null;
    const memResult      = memSettled.status      === 'fulfilled' ? memSettled.value      : null;
    const graphResult    = graphSettled.status    === 'fulfilled' ? graphSettled.value    : null;
    const temporalResult = temporalSettled.status === 'fulfilled' ? temporalSettled.value : null;

    // ── Identity ──────────────────────────────────────────────────────────
    // Identity is the most load-bearing block — it's who I AM. Wrapping
    // each layer separately so a malformed user/, relationship/, or
    // custom/ file can't take down the rest of identity (or anything
    // else downstream). `id` is hoisted because surface candidates later
    // reads id.custom for what_lapses_cost.md.
    let id = {};
    let baseContent = '';
    let selfContent = '';
    let userContent = '';
    let relContent  = '';
    let custContent = '';
    try {
      // Belt-and-suspenders: keep the Village registry (machine state in
      // Phylactery's meta store now, healed off identity on first sync) out of
      // every identity bucket, so it can never render into the identity block.
      id = stripVillageRegistry(parseToolText(idResult, {}));
      const baseFile = (id.self ?? []).find(f => f.filename === 'base_instructions.md');
      baseContent = baseFile?.content?.trim()
        ? wrapFile(baseFile.filename, baseFile.content, baseFile.promptLabel)
        : '';
      const selfFiles = (id.self ?? []).filter(f => f.filename !== 'base_instructions.md');
      selfContent = identitySection(selfFiles, SELF_ORDER);
      // V3 identity gate: user/rel/custom files are ward-private by default.
      // identityBasic grant admits the unmarked sections; section markers
      // (<!-- gate: CLASS --> ... <!-- /gate -->) gate sensitive sub-sections.
      // Absent or not-granted identityBasic → these layers are entirely blank.
      if (!gated || isGranted('identityBasic', audience)) {
        const applyMarkers = files => files.map(f => ({
          ...f,
          content: stripGatedSections(f.content ?? '', audience),
        }));
        userContent = identitySection(applyMarkers(id.ward ?? []), WARD_ORDER);
        relContent  = identitySection(applyMarkers(id.relationship ?? []), RELATIONSHIP_ORDER);
        // (village-registry.md is already stripped from every bucket above — it
        // is machine state in Phylactery's meta store, never identity prose.)
        custContent = identitySection(applyMarkers(id.custom ?? []), []);
      }
    } catch (err) {
      console.error('[thalamus] identity assembly failed (defaulting to empty):', err?.message ?? err);
    }

    // ── Memories ──────────────────────────────────────────────────────────
    // Each memory's date gets a relative-date phrasing alongside the
    // raw "granularity/date" reference so the Familiar perceives WHEN
    // each memory is from in human terms, not as ISO arithmetic.
    let memLines = '';
    try {
      const mem = parseToolText(memResult, {});
      const memNow = Date.now();
      memLines = (mem.results ?? [])
        .map((r, i) => {
          const score  = ((r.score ?? r.vectorScore ?? 0) * 100).toFixed(0);
          const source = [r.granularity, r.date].filter(Boolean).join('/');
          const rel    = r.date ? relativeDay(r.date, memNow) : '';
          const when   = rel ? `${source}, ${rel}` : source;
          // A me/ward register record is a standing truth I hold, not a passing
          // moment — tag it so I weight it accordingly when I read it back.
          const standing = r.register === 'ward' ? 'a standing fact about my human · '
                         : r.register === 'me'   ? 'a standing fact about myself · '
                         : '';
          return `[${i + 1}] (${standing}from ${when}, ${score}% relevant)\n${(r.excerpt ?? '').trim()}`;
        })
        .filter(s => s.length > 5)
        .join('\n\n');
    } catch (err) {
      console.error('[thalamus] memory assembly failed (defaulting to empty):', err?.message ?? err);
    }

    // ── Knowledge graph ───────────────────────────────────────────────────
    let graphLines = '';
    try {
    const graphData  = parseToolText(graphResult, {});
    // graph_node_search returns { results: [{ node: {...}, score }, ...] }.
    // Older / alternate shapes return { nodes: [...] } with flat nodes.
    // Normalise to flat nodes so n.id / n.label / n.type are always defined —
    // otherwise the standalone-nodes branch below renders "undefined (type:
    // undefined)" for every result, and the graph_subgraph traversal calls
    // get nodeId=undefined and return nothing.
    const rawGraphItems = graphData.results ?? graphData.nodes ?? [];
    const graphNodes = rawGraphItems
      .map(item => (item && item.node) ? item.node : item)
      .filter(n => n && n.id);

    if (graphNodes.length > 0) {
      // Traverse 1 hop from top-3 nodes; ignore individual failures
      const traversalNodes = graphNodes.slice(0, 3);
      console.log(`[thalamus] → phylactery: graph_subgraph ×${traversalNodes.length}`);
      const traversals = await Promise.allSettled(
        traversalNodes.map(n =>
          mcpClient.callTool({
            name: 'graph_subgraph',
            arguments: { nodeId: n.id, depth: 1, ...(audiences ? { audiences } : {}) },
          })
        )
      );
      console.log(`[thalamus] ← phylactery: graph_subgraph (${traversals.filter(r => r.status === 'fulfilled').length}/${traversalNodes.length} ok)`);

      const nodeLabels = new Map(graphNodes.map(n => [n.id, n.label]));
      const nodeDescs  = new Map(graphNodes.map(n => [n.id, n.description ?? '']));
      const seenEdges  = new Set();
      const edgeNodeIds = new Set();
      const lines = [];
      // Track id ↔ label for the in-prompt legend so the Familiar can resolve
      // "{{char}} protects Rowan" to the underlying graph IDs without a tool call.
      const idLegendNodes = new Map(); // id → label
      const idLegendEdges = [];        // { id, fromLabel, rel, toLabel }

      for (const r of traversals) {
        if (r.status !== 'fulfilled') continue;
        const sg = parseToolText(r.value, {});
        for (const node of sg.nodes ?? []) {
          if (!nodeLabels.has(node.id)) {
            nodeLabels.set(node.id, node.label);
            nodeDescs.set(node.id, node.description ?? '');
          }
        }
        for (const edge of sg.edges ?? []) {
          if (seenEdges.has(edge.id)) continue;
          seenEdges.add(edge.id);
          const from = nodeLabels.get(edge.fromId);
          const to   = nodeLabels.get(edge.toId);
          // Relationship lines are concept-only — labels, never a raw id. If an
          // endpoint label can't be resolved, skip the line rather than leak a
          // UUID inline: the LLM relates concepts, not hex strings, and an
          // unnamed endpoint can't be related anyway. Every id lives ONLY in
          // the legend at the end of the block (the separate-block home).
          if (!from || !to) continue;
          edgeNodeIds.add(edge.fromId);
          edgeNodeIds.add(edge.toId);
          const rel  = edge.customType ?? edge.type;
          const desc = nodeDescs.get(edge.toId);
          lines.push(desc ? `${from} ${rel} ${to} (${desc})` : `${from} ${rel} ${to}`);
          idLegendNodes.set(edge.fromId, from);
          idLegendNodes.set(edge.toId, to);
          if (edge.id) idLegendEdges.push({ id: edge.id, fromLabel: from, rel, toLabel: to });
        }
      }

      // Standalone nodes (no edges in this context). Skip nodes whose
      // label is missing — a labelless node has nothing meaningful to
      // contribute to the prompt and would render as a noise line.
      for (const n of graphNodes) {
        if (edgeNodeIds.has(n.id)) continue;
        const label = n.label;
        if (!label) continue;
        const type = n.type ? ` (type: ${n.type})` : '';
        const desc = n.description ? ` — ${n.description}` : '';
        lines.push(`${label}${type}${desc}`);
        idLegendNodes.set(n.id, label);
      }

      // Compact ID legend at the end of the block — the Familiar uses these
      // strings as `id` arguments to update_graph_node / delete_graph_node /
      // update_graph_edge / delete_graph_edge. Kept compact (one entry per
      // line, no surrounding prose) to bound the token cost. For anything
      // not in this list, the Familiar can use find_graph_node /
      // find_graph_edges to look ids up on demand.
      if (idLegendNodes.size || idLegendEdges.length) {
        const legendLines = ['', '[graph ids — pass these strings to update_graph_node / delete_graph_node / update_graph_edge / delete_graph_edge]'];
        if (idLegendNodes.size) {
          legendLines.push('nodes:');
          for (const [id, label] of idLegendNodes) legendLines.push(`  ${label} = ${id}`);
        }
        if (idLegendEdges.length) {
          legendLines.push('edges:');
          for (const e of idLegendEdges) legendLines.push(`  ${e.fromLabel} -${e.rel}-> ${e.toLabel} = ${e.id}`);
        }
        lines.push(legendLines.join('\n'));
      }

      graphLines = lines.join('\n');
    }
    } catch (err) {
      console.error('[thalamus] graph assembly failed (defaulting to empty):', err?.message ?? err);
      graphLines = '';
    }

    // ── Temporal context (Unruh) ──────────────────────────────────────────
    // We deliberately omit the section entirely when there is nothing
    // to say rather than print a hollow "[Temporal Context]" header, so
    // the LLM doesn't waste attention parsing scaffolding. Hoisted so the
    // surface-candidates assembly + standing-value bridge see the payload
    // even when temporalLines string assembly fails.
    let temporalPayload = null;
    let temporalLines = '';
    let shownNextContact = [];      // next-contact intentions this turn renders (D2 step 1)
    let needAnchorsForOffer = [];   // §5.4: need anchors, hoisted for the offer-a-tracker cue
    try {
      temporalPayload = parseToolText(temporalResult, null);
      // Recurrence expansion. Recurring nodes anchor on their first
      // occurrence (often months ago) and are invisible to
      // get_window, so we fetch them through a separate MCP call and
      // expand them in-process into the same window the temporal
      // payload was scoped to. Roughly: last 24h → next 7 days,
      // mirroring Unruh's default window. The merged items go back
      // into schedule.window so formatTemporalContext renders them
      // the same way as anchor-in-window nodes.
      if (!staticOnly && temporalPayload?.schedule) {
        try {
          const recurResp = await listRecurring();
          const recurNodes = Array.isArray(recurResp?.nodes) ? recurResp.nodes : [];
          if (recurNodes.length > 0) {
            const nowMs = Date.now();
            const fromMs = nowMs - 24 * 3600_000;
            const toMs   = nowMs + 7 * 24 * 3600_000;
            const expanded = expandWindow(recurNodes, fromMs, toMs);
            // Merge into schedule.window — drop the recurring ANCHOR
            // node from the merged set if it's also there (avoids
            // showing both "the anchor stamped 6mo ago" AND today's
            // occurrence), then add the expanded occurrences.
            const anchorIds = new Set(recurNodes.map(n => n.id));
            const existing = (temporalPayload.schedule.window ?? [])
              .filter(item => !anchorIds.has(item?.id));
            temporalPayload.schedule.window = [...existing, ...expanded];
          }
          // Needs-fulfilment view (Pass 2): today's status for each
          // need-window, derived live from the same recurring anchors we
          // already fetched (no extra MCP call). A missed window shows
          // even though the expander drops resolved occurrences.
          const needAnchors = recurNodes.filter(isNeedWindow);
          temporalPayload.needs = summarizeNeedsForDay(needAnchors, Date.now());
          // §5.4 offer-a-tracker draws its lapse classes from these same
          // anchors' miss ledgers — hoisted out so the cue can read them below.
          needAnchorsForOffer = needAnchors;
        } catch (err) {
          console.error('[thalamus] recurrence expansion failed:', err?.message ?? err);
        }
      }
      // Fail-closed villager privacy: on any GATED (non-ward) turn, strip
      // caring-spine crisis states (and anything else payload.sensitive) plus
      // every edge touching one, BEFORE the block is rendered. A villager with
      // a schedule grant sees the ward's commitments, never their hard
      // stretches. Structural, not model discretion.
      if (gated && temporalPayload) stripSensitiveScheduleNodes(temporalPayload);
      // Intentions are my own private cognition (Initiative Pass 3) — never
      // surfaced on a gated (villager) turn. The ward-facing rounds view is
      // separately visibility-controlled; a villager sees nothing of them.
      if (gated && temporalPayload) { temporalPayload.intentions_due = []; temporalPayload.rounds_without_time = null; }
      // Next-contact items: never on a gated turn (belt and braces: Unruh only
      // lists them when a contact was passed). Capped here, so the 'said' ones
      // marked below are exactly the ones this turn shows.
      if (temporalPayload) {
        const { shown, more } = (gated || !contactSince)
          ? { shown: [], more: 0 }
          : capNextContact(temporalPayload.intentions_next_contact);
        temporalPayload.intentions_next_contact = shown;
        temporalPayload.intentions_next_contact_more = more;
        shownNextContact = shown;
      }
      temporalLines = formatTemporalContext(temporalPayload, { gated });
      // One habit of mine, when what my human just said is about it (0.14.170).
      // Same rule as above: their own room, them speaking, a live turn.
      if (!gated && contactSince) {
        const habit = formatPracticeLine(practiceFor(temporalPayload?.intentions_practice, userMessage, { today: contactSince.slice(0, 10) }));
        // What I got done on my own since we last talked, once (project-sitting.js).
        const worked = await takeWorkedOnBlock().catch(() => '');
        temporalLines = [temporalLines, worked, habit].filter(Boolean).join('\n\n');
      }
    } catch (err) {
      console.error('[thalamus] temporal assembly failed (defaulting to empty):', err?.message ?? err);
    }

    // Session handoff (M6) is surfaced as part of [Temporal Context].
    // On a live turn, mark it consumed once we've surfaced it so it
    // doesn't reappear on every message of the new session.
    // Fire-and-forget; gated to live turns so a debug-prompt preview
    // (which also calls enrich) never consumes it.
    const handoffId = temporalPayload?.handoff?.id;
    if (liveTurn && handoffId && unruhClient) {
      unruhClient.callTool({
        name: 'session_mark_handoff_consumed',
        arguments: { id: handoffId },
      }).catch(err => console.error('[thalamus] mark handoff consumed failed:', err?.message ?? err));
    }

    // Count the 'said' next-contact intentions this turn put in front of me, so
    // each comes up on a few turns of a conversation and then rests. Being
    // shown never closes one: the turn path checks my reply (said-check.js) and
    // closes what I really said. Fire-and-forget, live turns only.
    const saidShown = saidIdsOf(shownNextContact);
    if (nextContactOn && saidShown.length && unruhClient && temporalLines) {
      unruhClient.callTool({
        name: 'intention_mark_surfaced',
        arguments: { ids: saidShown, contact_since: contactSince },
      }).catch(err => console.error('[thalamus] marking shown next-contact intentions failed:', err?.message ?? err));
    }

    // ── Standing-value → Phylactery bridge (M7) ───────────────────────────
    // A standing value can anchor to a Phylactery identity fact via a
    // `value_ref` (e.g. "entity-core:self/my_wants.md#Caring…"). If that
    // fact has disappeared, demote the standing value to a live interest
    // (don't drop it). Thalamus mediates because it alone holds both
    // sides — Phylactery's identity (`id`) and Unruh's interests.
    //
    // Two guards against false mass-demotion:
    //   1. liveTurn — only reconcile on a real chat turn (a read-only
    //      debug-prompt preview must not mutate state).
    //   2. identityLooksReal — Phylactery must have returned actual
    //      identity content. `idResult` being non-null isn't enough:
    //      an error / non-JSON payload parses to `id = {}`, against
    //      which EVERY ref would read "missing" → mass demote. Require
    //      at least one non-empty identity category before trusting a
    //      "missing" verdict. (Erring toward not-demoting is the safe
    //      direction — a stale standing value is cheaper than wrongly
    //      stripping every value because Phylactery hiccuped.)
    if (liveTurn && unruhClient && identityHasContent(id)) {
      for (const sv of (temporalPayload?.interests?.standing ?? [])) {
        const ref = sv?.value_ref;
        if (!ref || !sv?.id) continue;
        if (resolveEntityCoreRef(ref, id) === 'missing') {
          console.log(`[thalamus] standing value "${sv.label}" anchor gone (${ref}) — demoting to live interest`);
          unruhClient.callTool({
            name: 'interest_demote_standing',
            arguments: { id: sv.id },
          }).catch(err => console.error('[thalamus] demote standing failed:', err?.message ?? err));
        }
      }
    }

    // ── Assemble into static + dynamic blocks ─────────────────────────────
    //
    // Static lives at the top of the system message (identity + base
    // instructions don't change between turns within a session, so they
    // sit in the cacheable prefix region of the upstream prompt).
    //
    // Dynamic gets depth-injected later in the conversation by server.js,
    // because every byte of it changes between turns (RAG matches depend
    // on the user message; temporal context depends on the clock). If we
    // glued these into the prefix the way the previous architecture did,
    // we'd invalidate the entire identity-cache region on every request.
    const staticSections = [];
    if (baseContent)   staticSections.push(baseContent);
    if (selfContent)   staticSections.push(`---\nMy self files (from identity/self/ directory):\n\n${selfContent}`);
    if (userContent)   staticSections.push(`---\nFiles on my human (from identity/ward/ directory):\n\n${userContent}`);
    if (relContent)    staticSections.push(`---\nRelationship files (from identity/relationship/ directory):\n\n${relContent}`);
    if (custContent)   staticSections.push(`---\nCustom files (from identity/custom/ directory):\n\n${custContent}`);

    // ── Canary stamps (0.14.79) ───────────────────────────────────────────
    // Each stamp I've registered is checked against its file and against the
    // identity block this turn actually sends, room-aware (a file or section
    // this room doesn't get isn't "missing"). Every room: a broken stamp means
    // my identity isn't whole wherever I am. Silent when everything checks out.
    let canaryBlock = '';
    if (!staticOnly) {
      try {
        const canaries = await listIdentityCanaries();
        if (canaries.length) {
          const results = checkCanaries({
            canaries, files: id, staticBlock: staticSections.join('\n'),
            layersIncluded: !gated || isGranted('identityBasic', audience),
            stripGated: (s) => stripGatedSections(s, audience),
          });
          canaryBlock = formatCanaryBlock(results);
          recordCanaryStates(results, { surface: gated ? 'shared room' : 'own conversation' }).catch(() => {});
        }
      } catch (err) {
        console.warn('[thalamus] canary check failed:', err?.message ?? err);
      }
    }

    // ── Recent ponderings (local tome read; honesty loop for step 3') ────
    // Best-effort, never blocks: a bad read or missing tome silently
    // contributes nothing. Skipped on staticOnly the same as the other
    // dynamic sources, so handoff-summary turns stay lean.
    // Ward-private only: the Familiar's inner life is not shared in gated
    // sessions — ponderings are per-embodiment thoughts, not public data.
    const ponderings = (staticOnly || gated)
      ? []
      // Fetch a few more than we render in full: the newest shows in full and
      // the rest become a one-line index the Familiar can expand via read_pondering.
      : await getRecentPonderings({ limit: 6 }).catch(err => {
          console.error('[thalamus] getRecentPonderings failed:', err?.message ?? err);
          return [];
        });
    const ponderingsBlock = formatPonderingsForPrompt(ponderings);

    // "What I think" — my `me` register, newest first. Self-facts
    // land there now (memorization `about_me`, save_memory register 'me');
    // reading them back is what lets a view I formed last week still be mine
    // this week. Ward-private surface only, like the ponderings.
    const myViewsBlock = (staticOnly || gated)
      ? ''
      : formatMyViewsBlock(await listMemories({ register: 'me', limit: 8 })
          .then(r => r?.memories ?? [])
          .catch(err => { console.error('[thalamus] me-register list failed:', err?.message ?? err); return []; }));

    // ── Deferred intents (Pillar B) ───────────────────────────────────────
    // Surface any wants_to_save intents the Familiar flagged during free
    // cycles but hasn't yet acted on. Only on live turns so debug-prompt
    // previews and handoff summaries don't consume the dedup state.
    // Best-effort; failure → silent omission.
    // Ward-private only: task surface candidates are the ward's own task list.
    let deferredIntentsBlock = '';
    if (liveTurn && !staticOnly && !gated) {
      try {
        // markSurfaced:true — this is the live, ward-private surface, so a
        // surfaced "tell" is consumed in code after its one turn instead of
        // waiting on my acknowledge call (which I'd forget, re-asking the same
        // warm question every turn). Filing intents are untouched by this.
        const intents = await getUnactedIntents({ limit: 5, markSurfaced: true });
        deferredIntentsBlock = formatDeferredIntentsBlock(intents);
        if (intents.length > 0) {
          console.log(`[thalamus] deferred intents: ${intents.length} unacted (oldest first)`);
        }
      } catch (err) {
        console.error('[thalamus] getUnactedIntents failed:', err?.message ?? err);
      }
    }

    // ── What I said when I knocked ────────────────────────────────────────
    // My human answers a between-sessions reach-out hours later, in here. The
    // outbox delivered it and then nothing put it back in front of me, so their
    // reply arrived as a non-sequitur and I asked them what they were talking
    // about — about a question I had asked. This is the other half of that:
    // what I said, which thing I meant, and why. markSurfaced ages it out in
    // code after a few turns rather than waiting on me to decide I'm done.
    // Ward-private live turns only; best-effort, silent on failure.
    let reachOutBlock = '';
    if (liveTurn && !staticOnly && !gated) {
      try {
        // recipientId:null → only knocks to my human; villager reaches (now
        // logged with a recipientId) belong to that villager's own recall, not
        // the ward's "I reached out first" block.
        const knocks = await recentReachOuts({ markSurfaced: true, recipientId: null });
        reachOutBlock = formatReachOutBlock(knocks);
      } catch (err) {
        console.error('[thalamus] recentReachOuts failed:', err?.message ?? err);
      }
    }

    // ── Recent memories (today + yesterday) — the proactivity cross-check ──
    // Gives a warm reach-out AND the "did that follow?" hindsight questions
    // something to check against, so I don't ask what my human already told me
    // (the reported re-ask-across-sessions bug). Ward-private live turns only;
    // best-effort — getRecentMemoryLines already degrades to '' on any failure.
    let recentMemBlock = '';
    if (liveTurn && !staticOnly && !gated) {
      const lines = await getRecentMemoryLines({ days: 2, limit: 8 });
      if (lines) recentMemBlock = `[What my human and I have covered — today and yesterday]\n${RECENT_MEM_NOTE}\n${lines}`;
    }

    // ── Projection cue (gcal §4, generalized by the causal-chain fix) ────
    // Appointments not yet thought-through get a gentle "think two moves
    // ahead" cue. Rides this turn (no standalone request). Candidates are
    // gathered in code from TWO sources: Unruh's gcal_projection flags
    // (fresh sync arrivals — the fast path) unioned with any bare upcoming
    // event in the briefing window (hand-added or chat-created, unresolved,
    // no consequence edges touching it, ≥6h of runway). Ward-private; only
    // live turns advance the turn-aging so previews/handoff summaries don't
    // burn an item's window.
    let gcalCueBlock = '';
    if (liveTurn && !staticOnly && !gated) {
      try {
        const candidates = gatherProjectionCandidates({
          window: temporalPayload?.schedule?.window,
          edges: temporalPayload?.schedule?.edges,
          gcalFlagged: temporalPayload?.gcal_projection,
        });
        const weatherOn = weatherEnabled(readSettingsSync());
        gcalCueBlock = await nextProjectionCue({ candidates, advance: true, weatherOn });
        if (gcalCueBlock) console.log('[thalamus] gcal projection cue: surfacing new calendar item(s)');
      } catch (err) {
        console.error('[thalamus] gcal projection cue failed:', err?.message ?? err);
      }
    }

    // ── Tracker cues (trackers build spec §5.3) ─────────────────────────
    // A ledger my human keeps that's gone quiet past its staleness_hours gets
    // a gentle "want to log where it stands?" line, paced by the tracker's own
    // ask_cap_per_day and capped at 2 lines. Ward-private, live turns only (so
    // previews don't burn a cue's budget). The block travels with the `trackers`
    // surfacing module (its [Tracker cues] marker). Off = no cues.
    let trackerCueBlock = '';
    const trackersOn = (() => {
      if (process.env.PROTO_FAMILIAR_TRACKERS_DISABLED === '1') return false;
      return readSettingsSync().trackersEnabled !== false;
    })();
    if (liveTurn && !staticOnly && !gated && trackersOn) {
      try {
        // Stale-ledger cues (§5.3) + gauge band cues (§10.5) share the one
        // [Tracker cues] block. Ids are distinct (a tracker is one or the other),
        // so the aging/dedup keys don't collide.
        const [cues, gcues] = await Promise.all([trackerCues(), trackerGaugeCues()]);
        const stale  = Array.isArray(cues?.stale)   ? cues.stale   : [];
        const gauges = Array.isArray(gcues?.gauges) ? gcues.gauges : [];
        const candidates = [...stale, ...gauges];
        if (candidates.length) {
          const todayKey = wardLocalNowISO(wardTimeZoneSetting()).slice(0, 10);
          trackerCueBlock = await nextTrackerCue({ candidates, todayKey, advance: true });
          if (trackerCueBlock) console.log('[thalamus] tracker cues: surfacing quiet ledger(s)/low gauge(s)');
        }
      } catch (err) {
        console.error('[thalamus] tracker cues failed:', err?.message ?? err);
      }
    }

    // ── Pantry "use first" (trackers build spec §4 inventory expiry) ─────
    // Pure derivation: pantry-class items near/past their expiry, soonest first.
    // Ward-private; every live turn (no aging — it's a live snapshot, cleared the
    // moment the item is used or superseded). Travels with the `trackers` module.
    let eatFirstBlock = '';
    if (liveTurn && !staticOnly && !gated && trackersOn) {
      try {
        const exp = await trackerExpiring({ within_days: 3 });
        const items = Array.isArray(exp?.items) ? exp.items : [];
        if (items.length) {
          // Food's the topic (general food talk OR my human naming an expiring
          // item) → the ambient block gains an active "bring it up now" cue.
          const foodTopic = discussingFood(userMessage, items.map(it => it.name));
          eatFirstBlock = buildEatFirstBlock(items, { foodTopic });
          if (eatFirstBlock) console.log(`[thalamus] pantry use-first: ${items.length} item(s) near expiry${foodTopic ? ' (food in topic — active cue)' : ''}`);
        }
      } catch (err) {
        console.error('[thalamus] pantry use-first failed:', err?.message ?? err);
      }
    }

    // ── Likely period window (trackers build spec §4 prediction) ────────
    // A sensitive health projection from a menses log — surfaced (hedged, plain)
    // only on ward-private live turns, only once it clears the honesty gate
    // (≥2 completed cycles). Pure derivation; code owns the dates.
    let mensesWindowBlock = '';
    if (liveTurn && !staticOnly && !gated && trackersOn) {
      try {
        const pred = await trackerPredictions();
        const predictions = Array.isArray(pred?.predictions) ? pred.predictions : [];
        if (predictions.length) {
          mensesWindowBlock = buildMensesWindowBlock(predictions);
          if (mensesWindowBlock) console.log('[thalamus] likely period window: surfacing prediction');
        }
      } catch (err) {
        console.error('[thalamus] period-window projection failed:', err?.message ?? err);
      }
    }

    // ── Offer-a-tracker (trackers build spec §5.4) ──────────────────────
    // A recurring lapse class from the needs ledger (missed ≥3×/30d) with no
    // tracker covering it earns ONE gentle offer to track it together, then
    // rests 30 days. Miss counts ride the anchors already fetched above; the
    // one tracker read happens only when a fresh candidate survives cooldown.
    let offerTrackerBlock = '';
    if (liveTurn && !staticOnly && !gated && trackersOn && needAnchorsForOffer.length) {
      try {
        offerTrackerBlock = await nextOfferCue({
          needAnchors: needAnchorsForOffer,
          getTrackerLabels: async () => {
            const trk = await listTrackers({});
            return (Array.isArray(trk?.trackers) ? trk.trackers : []).map(t => t.label);
          },
        });
        if (offerTrackerBlock) console.log('[thalamus] offer-a-tracker: surfacing a recurring-lapse offer');
      } catch (err) {
        console.error('[thalamus] offer-a-tracker failed:', err?.message ?? err);
      }
    }

    // ── Care check / break-through framing (step 4b) ──────────────────────
    // Read current threat; if elevated, prepend a [CARE CHECK] block that
    // tells the Familiar to consider checking in proactively. Never forces
    // a check-in — the framing always leaves the decision to the model
    // ("if it fits"). Crisis-resource line is added at severe tier only.
    // Best-effort; failure → silent omission, same posture as the rest of
    // enrich(). Skipped on staticOnly.
    // careState is ward-private (never grantable per design) — skip for
    // any non-ward audience.
    const threat = (staticOnly || gated)
      ? { weight: 0, tier: 'calm', disabled: false }
      : await getThreat().catch(err => {
          console.error('[thalamus] getThreat failed:', err?.message ?? err);
          return { weight: 0, tier: 'calm', disabled: false };
        });
    const careBlock = buildCareCheckBlock(threat);

    // ── Spine states (temporal-bridges Pass A) ────────────────────────
    //    Fire-and-forget: reconcile the open crisis episode against this
    //    reading. When threat crosses into moderate+, code mints a `state`
    //    node so the hard stretch becomes a graph citizen the Familiar's
    //    reasoning can relate to schedule events (the missing causal middle);
    //    when it falls back below, code closes it and derives co-occurrence
    //    edges. Same liveTurn-side-effect posture as tagOutcomes / the
    //    standing-value bridge. Ward turns only (a villager's words never move
    //    the tier, so never an episode); never throws; own off-switch inside.
    if (liveTurn && !staticOnly && !gated) {
      const spineSettings = readSettingsSync();
      syncSpineState({
        threat,
        nowMs: Date.now(),
        wardTimeZone: wardTimeZoneSetting(),
        settings: spineSettings,
        deps: {
          addNode:    addScheduleNode,
          updateNode: updateScheduleNode,
          getWindow:  getScheduleWindow,
          addEdge:    addScheduleEdge,
          log:        (m) => console.log(m),
        },
      }).then(r => {
        if (r?.action && r.action !== 'none' && r.action !== 'skipped') {
          console.log(`[spine] ${r.action}${r.id ? ` ${r.id}` : ''}`);
        }
      }).catch(err => console.error('[spine] sync threw:', err?.message ?? err));
    }

    // ── Stewardship (docs/stewardship-build-spec.md, Pass 1) ──────────
    //    The executive layer over the temporal world model: cheap code
    //    picks a tiny, conditional agenda (opening brief / aging floaters
    //    / anchor-drift), and I raise it in my own voice. Absent most
    //    turns (that's the point — a block that renders every turn is
    //    scenery), and it stands down entirely at moderate+ threat so it
    //    never competes with triage. Side effects (the day's brief flag,
    //    rotation cursors, first-contact samples) are gated to live turns
    //    inside the module. Never throws into the chat path.
    let stewardshipBlock = '';
    try {
      const stewardshipSettings = readSettingsSync();
      stewardshipBlock = await buildStewardshipBlock({
        liveTurn, staticOnly, threat,
        settings: stewardshipSettings,
        scheduleItems: temporalPayload?.schedule?.window ?? [],
        scheduleEdges: temporalPayload?.schedule?.edges ?? [],
        lastUserMessageAt,
        wardTimeZone: wardTimeZoneSetting(),
        nowMs: Date.now(),
        withMyHuman: !gated && wardSpeaking,
        listTemplates: templateList,
      });
    } catch (err) {
      console.error('[thalamus] stewardship block failed (defaulting to empty):', err?.message ?? err);
    }

    // ── Surface candidates (the consumer side of the personalization
    //    layer). Picks open schedule items that pass the hard gates
    //    (threat tier, routine phase, dedup window), attaches the
    //    consequence-priors block + person-model excerpt, and renders
    //    them as a candidate block I'll read alongside everything
    //    else. Awareness, not directive — I decide in my own voice
    //    whether anything fits this moment.
    //
    //    Skipped on staticOnly (handoff-summary turns don't surface
    //    candidates — wrong context, wrong moment).
    //    Ward-private only: surface candidates are the ward's task list,
    //    never shared in gated sessions.
    // surfacedTasks is hoisted at function scope so the outer catch
    // can surface it; reset to [] here in case a previous turn's value
    // leaked through (it can't — this is fresh per call — but defensive).
    let surfaceCandidatesBlock = '';
    surfacedTasks = [];
    surfacedEarlier = [];
    if (!staticOnly && !gated) {
      try {
        const windowItems = Array.isArray(temporalPayload?.schedule?.window)
          ? temporalPayload.schedule.window
          : [];

        // Outcome tagger runs first — past offers may have closed
        // out (task resolved, cancelled, etc.) since I last looked,
        // and I want those tagged before reflection thresholds get
        // re-evaluated. Pure-code, fire-and-forget, no LLM call.
        if (liveTurn && windowItems.length > 0) {
          tagOutcomes({ windowItems })
            .then(r => { if (r?.tagged) console.log(`[thalamus] tagged ${r.tagged} surface outcome(s)`); })
            .catch(err => console.error('[thalamus] tagOutcomes failed:', err?.message ?? err));
        }

        const allOpen = windowItems.filter(item =>
          item
          && (item.type === 'task' || item.type === 'event' || item.type === 'reminder')
          && !item.resolution
        );
        // The app says the ones that ring by themselves; the rest are mine.
        const openItems = allOpen.filter(item => !ringsByItself(item));
        if (allOpen.length > 0) {
          const routinePhaseLabel = temporalPayload?.schedule?.phase?.label || '';
          const lapsesFile = (id.custom ?? []).find(f => f.filename === 'what_lapses_cost.md');
          const personModel = lapsesFile?.content?.trim() ?? '';
          const surfacingHistory = await getRecentOfferInfo();
          const nowMs = Date.now();

          const pick = (openTasks) => selectSurfaceCandidates({
            openTasks,
            threat,
            routinePhaseLabel,
            personModel,
            surfacingHistory,
            now: nowMs,
            // Consequence awareness: the graph edges + the full window so a
            // candidate's dependents/blocked-items resolve to read imminence.
            // `linked` rides along so edge endpoints outside the window
            // (undated states, old anchors) still resolve to labels.
            edges: Array.isArray(temporalPayload?.schedule?.edges) ? temporalPayload.schedule.edges : [],
            scheduleNodes: [
              ...windowItems,
              ...(Array.isArray(temporalPayload?.schedule?.linked) ? temporalPayload.schedule.linked : []),
            ],
          });
          const candidates = await pick(openItems);
          // Only a turn with my human counts: a preview, a handoff note or a
          // chat with somebody else (Claude Code on the bridge) shows me the
          // list, but uses up no rest time and is never scored (0.14.187).
          const counts = liveTurn && wardSpeaking;
          // What I had in view earlier today and haven't got to: bringing it up
          // now counts as well (said-check.js).
          if (counts) surfacedEarlier = await getOpenOffers({ now: nowMs }).catch(() => []);
          if (counts && openItems.length < allOpen.length) {
            const ringing = (await pick(allOpen)).filter(c => ringsByItself(c)).map(c => c.id);
            noteStillInView(ringing, nowMs)
              .catch(err => console.error('[thalamus] noteStillInView failed:', err?.message ?? err));
          }

          if (candidates.length > 0) {
            surfaceCandidatesBlock = formatSurfaceCandidatesBlock(candidates);
            // Record the offers (full event records: state snapshot,
            // stakes, confidence) so reflection can correlate. Each gets its
            // id here, and the turn paths hand them to the check after my
            // reply: did I bring it up? (said-check.js)
            if (counts) {
              const offers = candidates.map(c => ({ ...c, offerId: randomUUID() }));
              surfacedTasks = offers.map(({ id, label, type, offerId }) => ({ id, label, type, offerId }));
              const stateSnapshot = {
                threat_tier:   threat?.tier ?? 'calm',
                routine_phase: routinePhaseLabel,
              };
              recordSurfaceOffers(offers, stateSnapshot, nowMs)
                .catch(err => console.error('[thalamus] recordSurfaceOffers failed:', err?.message ?? err));
            }
            console.log(`[thalamus] surface candidates: ${candidates.map(c => `${c.label}(${c.stakesTier},${c.confidence})`).join(', ')}`);
          }
        }
      } catch (err) {
        console.error('[thalamus] surface-candidate assembly failed:', err?.message ?? err);
      }
    }

    // ── Time anchor ────────────────────────────────────────────────
    // Always-present "Now" block at the head of dynamic content so the
    // Familiar re-orients in time at every turn. Includes the absolute
    // wall-clock for sentry reasoning AND a relative phrasing of when
    // my human last sent a message (when lastUserMessageAt is known).
    // The relative phrasing recomputes per turn — that's the whole
    // point: a memory from yesterday morning reads as "yesterday"
    // today and "two days ago" tomorrow, without anyone re-writing it.
    // The [Now] anchor, ward-zoned via the shared buildTimeAnchorBlock. This was
    // a hand-rolled reimplementation that read the SERVER's clock + offset (no
    // timeZone) — the 0.7.86 bug class: on a server whose zone differs from the
    // ward's, the Familiar's "Now" was the server's wall-clock. The live
    // /api/chat turn appends its OWN ward-zoned anchor last, but every other
    // enrich consumer (Discord history assembly, background reads) relied on this
    // one, so it must be ward-local too. Weather is omitted here — the caller
    // that wants it (server.js) adds its own line.
    const timeAnchorBlock = buildTimeAnchorBlock({
      now: Date.now(),
      lastUserMessageAt: lastUserMessageAt ?? null,
      timeZone: wardTimeZoneSetting(),
    });

    // ── Recently, elsewhere (Hippocampus — cross-channel short-term buffer) ─────
    // A few lines of what's happened across my OTHER conversations lately, so the
    // Familiar isn't starting blank on this surface. Audience-gated (my human sees
    // all; a villager sees only their shared circles, never ward-private) and the
    // CURRENT location is excluded (it's already in the live history). Enabled by
    // the caller (they read settings + the env off-switch); never breaks enrich.
    let recentElsewhereBlock = '';
    if (recentEnabled && !staticOnly) {
      try {
        const evs = await recentElsewhere({
          wardView: !gated,
          visibleAudiences: Array.isArray(audiences) ? audiences : [],
          excludeKey: recentKey,
        });
        recentElsewhereBlock = buildRecentElsewhereBlock(evs);
      } catch (err) { console.warn('[thalamus] recent-elsewhere block failed:', err?.message ?? err); }
    }

    // ── Consent-pending block (Pillar C ask-gate) ─────────────────────────
    // Read the local file — cheap, no MCP round-trip — and inject a block
    // so I know to ask my human before the session ends. Only for ward-private
    // sessions (consent is between me and my human, not a shared room).
    let consentPendingBlock = '';
    if (!staticOnly && !gated) {
      try {
        const cpRaw = await fsp.readFile(CONSENT_PENDING_FILE, 'utf8').catch(() => null);
        if (cpRaw) {
          const cpItems = JSON.parse(cpRaw);
          if (Array.isArray(cpItems) && cpItems.length > 0) {
            // Why each of these needs a check-in rather than being kept on
            // implied consent — so I can say it plainly instead of asking a
            // date-less, reasonless question (which my human found confusing).
            const whyFor = (reason) =>
              reason === 'shared-room' ? 'from a group conversation'
              : reason === 'third-party' ? "about someone else's private life"
              : 'flagged for review';
            const lines = [
              `[PENDING MEMORY CONSENT — ${cpItems.length} memory record(s) are waiting for my human's OK before I keep them. These are only the ones that need a check-in: things I heard in a group room, or about a third person's private life. Anything my human told me directly about themselves I already keep — I don't ask about those.]`,
              'Items:',
              ...cpItems.map((x, i) => {
                const when = x.date ? ` (from ${x.date})` : '';
                const why  = ` — ${whyFor(x.reason)}`;
                const kind = x.standing ? ', a standing fact' : '';
                return `  ${i + 1}. About ${x.villagerName || 'someone'}${when} [${x.category ?? 'unknown category'}${kind}]${why}: ${x.brief ?? ''}  [id: ${x.id}]`;
              }),
              'If my human says to keep them, I call memory_confirm_consent with the id(s); if not, memory_drop_pending.',
            ];
            // If the asking is piling up, I remember there's a gentler option: my
            // human can grant me STANDING CONSENT for a category (Settings →
            // Knowledge → Ward · Remember settings) — "trust your judgment for a
            // while" — so I keep that kind of thing without checking each one. I
            // offer it in my own voice when the per-item asking is wearing on
            // them; the grant is theirs to make, not mine to assume.
            if (cpItems.length >= 4) {
              lines.push("If confirming these one by one is wearing on my human, I can offer them standing consent for a category in their Remember settings — a time-boxed \"trust me for a while\" so I stop asking about each fact of that kind. Their choice to grant, mine to gently suggest.");
            }
            consentPendingBlock = lines.join('\n');
          }
        }
      } catch {
        /* best-effort — no consent block on parse error */
      }
    }

    // ── Graduation-notice block (Pillar H, ward-consulted non-blocking) ───
    // After I file ward-block detail off my always-injected surface, I let my
    // human know in my own voice so they can pull anything back. TTL-cached so
    // this costs at most one MCP call per few minutes; ward-private turns only.
    // ── Care facts (0.14.70, ward-signed) ──────────────────────────────────
    // My human's care-critical standing facts, put in front of me directly on
    // their own turns now that they live outside my identity (which reaches
    // group chats). Ward-private only — never a gated room. Capped so the block
    // can't re-crowd the context; the rest still comes back via recall.
    const careFactsBlock = await careFactsBlockForTurn({ gated, staticOnly, fetchFacts: listCareFacts });

    let graduationBlock = '';
    if (!staticOnly && !gated) {
      try {
        const gradItems = await listPendingGraduations();
        if (Array.isArray(gradItems) && gradItems.length > 0) {
          const lines = [
            `[GRADUATION NOTICE — I recently filed ${gradItems.length} piece(s) of detail about my human off my always-injected surface into my recalled-when-relevant memory. Nothing is lost; I can pull any of it back. This is mine to mention in my own voice when a natural moment opens — non-blocking, never a reason to stall, and never the thing I lead with.]`,
            'Filed away:',
            ...gradItems.map((x, i) => `  ${i + 1}. ${x.summary ?? ''}  [id: ${x.id}]`),
            'When I have mentioned these (or judged they need no mention), I call acknowledge_graduation with the id(s) so I do not re-raise them.',
          ];
          graduationBlock = lines.join('\n');
        }
      } catch {
        /* best-effort — no graduation block on error */
      }
    }

    // ── Identity cleanup proposals (0.14.78) ───────────────────────────────
    // My memory upkeep only proposes moving a passage out of my identity; I
    // decide each one with apply/dismiss_cleanup_proposal. My own conversations
    // only — never a gated room (the passages can be about my human).
    let cleanupBlock = '';
    if (!staticOnly && !gated) {
      try {
        cleanupBlock = formatCleanupProposalsBlock(await listOpenCleanupProposals());
      } catch {
        /* best-effort — no proposals block on error */
      }
    }

    // ── Opened for sharing (ward-disclosure spec, Phase B — ward-visible + revert) ─
    // When my re-tag pass opens one of my human's own previously-private facts
    // to their sharing rules, they review it in Knowledge → Opened for sharing.
    // Here I read one line: how many, how many sensitive, and by name what's
    // new since my last turn with them; list_opened_facts shows me the rest.
    // It used to be the whole list on every turn (87 entries, about 5k tokens),
    // a to-do that never settled (ward + Familiar decision 2026-12-05).
    // Ward-private turns only; best-effort.
    let disclosureBlock = '';
    if (!staticOnly && !gated) {
      try {
        const { takeDisclosureLine } = await import('./src/memory/content-regate.js');
        disclosureBlock = await takeDisclosureLine({ markSeen: liveTurn });
      } catch {
        /* best-effort — no line on error */
      }
    }

    // ── Retired limits (known-issues A5) ───────────────────────────────────
    // Limits the app has fixed since I may have made a rule about them, told
    // once as a plain app note on my next live turn with my human. Rides this
    // turn's context; never a gated room, never a background/static call.
    let retiredLimitsBlock = '';
    if (liveTurn && !staticOnly && !gated) {
      retiredLimitsBlock = await takeRetiredLimitsNote({ settings: readSettingsSync() });
    }

    // ── Came due while the model wasn't answering (known-issues D1) ────────
    // Something I meant to do came due, and the noticing loop couldn't get a
    // look at it through its retries and my human's fallbacks. Told once, as a
    // plain fact, on my next live turn in my own room (ward-signed 0.14.121).
    let heldNoticingBlock = '';
    if (liveTurn && !staticOnly && !gated) {
      heldNoticingBlock = await takeHeldNote({ timeZone: wardTimeZoneSetting() });
    }

    // Tied to a time of day that isn't there, or a date that couldn't be read:
    // nothing will bring those up, so I hear about each one once.
    let withoutTimeBlock = '';
    if (liveTurn && !staticOnly && !gated) {
      withoutTimeBlock = await takeWithoutTimeNote(temporalPayload?.rounds_without_time ?? null);
    }

    // Organ-status readout: which context organs delivered this turn. Gated by
    // organStatusBlock ('degraded' default → shown only when one is down;
    // 'always'; 'off'). Ward-private, non-static turns only. Phylactery/Unruh
    // come free from this turn's fan-out; Village/Tomes are cheap local reads
    // (a 'skipped' Unruh reason means it was gated off, not down). Never breaks
    // enrich — a diagnostic must not cost the turn.
    let organStatusBlock = '';
    try {
      const mode = organStatusBlockSetting();
      if (mode !== 'off' && !staticOnly && !gated) {
        const temporalReason = String(temporalSettled.reason?.message ?? '');
        const st = {
          phylactery: idSettled.status === 'fulfilled',
          unruh: temporalSettled.status === 'fulfilled'
            || (temporalSettled.status === 'rejected' && /skipped/.test(temporalReason) && !!unruhClient),
          village: await organFileOk(ORGAN_VILLAGE_FILE),
          tomes: await organDirOk(ORGAN_TOMES_DIR),
        };
        if (mode === 'always' || anyDown(st)) {
          organStatusBlock = formatOrganStatus(st, { title: '[Organ status — who delivered this turn]' });
        }
      }
    } catch { /* diagnostic must never break enrich */ }

    const dynamicSections = [];
    if (organStatusBlock)       dynamicSections.push(organStatusBlock);
    if (canaryBlock)            dynamicSections.push(canaryBlock);
    if (timeAnchorBlock)        dynamicSections.push(timeAnchorBlock);
    if (recentElsewhereBlock)   dynamicSections.push(recentElsewhereBlock);
    if (memLines)               dynamicSections.push(`Relevant Memories via RAG:\n\n${memLines}`);
    if (graphLines)             dynamicSections.push(`Relevant Knowledge from Graph:\n${graphLines}`);
    if (myViewsBlock)           dynamicSections.push(myViewsBlock);
    if (ponderingsBlock)        dynamicSections.push(ponderingsBlock);
    if (deferredIntentsBlock)   dynamicSections.push(deferredIntentsBlock);
    if (reachOutBlock)          dynamicSections.push(reachOutBlock);
    if (recentMemBlock)         dynamicSections.push(recentMemBlock);
    if (gcalCueBlock)           dynamicSections.push(gcalCueBlock);
    // The two tracker cue blocks deliberately carry a {{user}} token so they can
    // name my human by their configured name. Injected context blocks normally
    // author the literal "my human" and skip macro resolution (0.7.83 audit) —
    // this is the narrow, ward-asked exception, resolved locally on just these
    // two blocks (thalamus stays macro-import-free; every other block is literal).
    const wardNameForCues = readSettingsSync().userName || 'my human';
    const resolveWardName = (b) => (b ? b.replaceAll('{{user}}', wardNameForCues) : b);
    if (trackerCueBlock)        dynamicSections.push(resolveWardName(trackerCueBlock));
    if (eatFirstBlock)          dynamicSections.push(eatFirstBlock);
    if (mensesWindowBlock)      dynamicSections.push(mensesWindowBlock);
    if (offerTrackerBlock)      dynamicSections.push(resolveWardName(offerTrackerBlock));
    if (consentPendingBlock)    dynamicSections.push(consentPendingBlock);
    if (graduationBlock)        dynamicSections.push(graduationBlock);
    if (cleanupBlock)           dynamicSections.push(cleanupBlock);
    if (disclosureBlock)        dynamicSections.push(disclosureBlock);
    if (retiredLimitsBlock)     dynamicSections.push(retiredLimitsBlock);
    if (heldNoticingBlock)      dynamicSections.push(heldNoticingBlock);
    if (withoutTimeBlock)       dynamicSections.push(withoutTimeBlock);
    if (careFactsBlock)         dynamicSections.push(careFactsBlock);
    if (careBlock)              dynamicSections.push(careBlock);
    if (stewardshipBlock)       dynamicSections.push(stewardshipBlock);
    if (temporalLines)          dynamicSections.push(`[Temporal Context]\n${temporalLines}`);
    if (surfaceCandidatesBlock) dynamicSections.push(surfaceCandidatesBlock);

    staticBlock  = staticSections.join('\n');
    dynamicBlock = dynamicSections.join('\n\n---\n\n');

    const totalChars = staticBlock.length + dynamicBlock.length;
    // Per-block diagnostic: trivial to scan for which contributors had
    // content this turn. If something stops contributing without an
    // error log alongside, that's the trail.
    const presence = [
      timeAnchorBlock        ? 'time'     : null,
      baseContent            ? 'base'     : null,
      selfContent            ? 'self'     : null,
      userContent            ? 'user'     : null,
      relContent             ? 'rel'      : null,
      custContent            ? 'cust'     : null,
      memLines               ? 'mem'      : null,
      graphLines             ? 'graph'    : null,
      myViewsBlock           ? 'me-views'   : null,
      ponderingsBlock        ? 'pondering'  : null,
      deferredIntentsBlock   ? 'intents'    : null,
      gcalCueBlock           ? 'gcal-cue'   : null,
      consentPendingBlock    ? 'consent'    : null,
      graduationBlock        ? 'graduation' : null,
      cleanupBlock           ? 'cleanup'    : null,
      canaryBlock            ? 'canary'     : null,
      careBlock              ? 'care'       : null,
      stewardshipBlock       ? 'stewardship' : null,
      temporalLines          ? 'temporal'   : null,
      surfaceCandidatesBlock ? 'surface'    : null,
    ].filter(Boolean).join(',');
    if (totalChars === 0) {
      console.warn('[thalamus] enrich() produced no content — identity files may be empty and no memories found');
    } else {
      console.log(`[thalamus] enrich() static=${staticBlock.length}ch dynamic=${dynamicBlock.length}ch blocks=[${presence}]`);
    }

    // M8: surface the bookmark list so server.js can call
    // reportSurfacingOutcomes() after the response comes back.
    surfacedBookmarks = Array.isArray(temporalPayload?.bookmarks)
      ? temporalPayload.bookmarks
      : [];
    if (surfacedBookmarks.length > 0) {
      console.log(`[thalamus] idle mode: surfacing ${surfacedBookmarks.length} bookmark(s): ${surfacedBookmarks.map(b => b.label).join(', ')}`);
    }

    return { static: staticBlock, dynamic: dynamicBlock, surfacedBookmarks, surfacedTasks, surfacedEarlier, nextContactShown: temporalLines ? shownNextContact : [] };
  } catch (err) {
    // Last-resort net. By the time anything reaches this catch, the
    // per-block try/catches above have already absorbed the survivable
    // failures, so this represents something truly catastrophic
    // (Promise.allSettled rejecting, the runtime itself throwing) —
    // but we still return whatever partial state was built up rather
    // than collapsing identity + everything to empty.
    console.error('[thalamus] enrich outer catch (returning partial state):', err?.message ?? err);
    return {
      static:            staticBlock,
      dynamic:           dynamicBlock,
      surfacedBookmarks,
      surfacedTasks,
      surfacedEarlier,
    };
  }
}

// ── Write operations ──────────────────────────────────────────────────────────

/**
 * Report whether the user engaged with bookmarks surfaced during idle mode
 * (M8). Called by server.js after the LLM response is complete: it scans
 * the response text for each bookmark's topic label and records 'engaged'
 * if the model mentioned it, 'ignored' otherwise.
 *
 * Fire-and-forget: surfacing outcome is valuable signal but not critical
 * path. A failure here just means the adaptive interval isn't updated for
 * this turn — the bookmark will resurface normally on the next idle cycle.
 *
 * @param {{ responseText: string, bookmarks: any[] }} args
 */
export async function reportSurfacingOutcomes({ responseText, bookmarks }) {
  await startThalamus();
  if (!unruhClient || !Array.isArray(bookmarks) || bookmarks.length === 0) return;
  if (typeof responseText !== 'string' || !responseText) return;
  const now = new Date().toISOString();
  const lowerResponse = responseText.toLowerCase();
  for (const bm of bookmarks) {
    if (!bm?.id) continue;
    // Engagement signal: did the response text mention the topic label or
    // the bookmark's own label? A false positive (model coincidentally used
    // the word) is acceptable — it still means the topic was contextually
    // relevant. A false negative is also fine — the bookmark resurfaces
    // sooner (ignored path decreases the interval).
    const topicMatch = bm.topic_label && lowerResponse.includes(bm.topic_label.toLowerCase());
    const labelMatch = bm.label && lowerResponse.includes(bm.label.toLowerCase());
    const outcome    = (topicMatch || labelMatch) ? 'engaged' : 'ignored';
    console.log(`[thalamus] surfacing outcome for bookmark "${bm.label}" (topic: "${bm.topic_label ?? '?'}"): ${outcome}`);
    try {
      await unruhClient.callTool({
        name: 'interest_report_surfacing_outcome',
        arguments: { bookmark_id: bm.id, outcome, now },
      });
    } catch (err) {
      console.error('[thalamus] interest_report_surfacing_outcome failed:', err?.message ?? err);
    }
  }
}

/**
 * Create a new memory entry in Phylactery.
 *
 * `slug` is required for significant memories — their composite key is
 * `YYYY-MM-DD_slug`, so without it every save appends to the same entry.
 * The caller (server.js POST /api/entity/memory) is responsible for
 * ensuring `slug` is set whenever `granularity === 'significant'`; we
 * forward whatever it gives us.
 *
 * Takes everything createMemoryFull does; only the tier's default differs.
 * @returns {Promise<{ ok: boolean, id?: string, error?: string }>}
 */
export async function createMemory({ granularity = 'daily', ...rest }) {
  return createMemoryFull({ granularity, ...rest });
}

/**
 * Full-field memory create — used by the memorization worker (Pillar C).
 * Accepts audience, subjects, category, consent_pending, confidence.
 * Returns { ok, id?, error? }.
 */
/**
 * Parse memory_create's text reply into { id, merged, repeat?, similar? }. The MCP
 * prints one of "Memory saved id=<id>.", "Memory saved (significant/<dk>) id=<id>.",
 * "Memory merged into existing id=<id>.", or with on_duplicate "keep" also "Memory
 * already there word for word id=<id>." and "Memory saved id=<id>. One like it:
 * id=<other>." — always `id=<id>.` with a trailing
 * period bounding the token. `id` must match the WHOLE token: memory ids are
 * readable slugs now (`carpal-tunnel-k3`), and the old hex-only `[a-f0-9]+`
 * stopped at the first non-hex char (returning `ca`), so a new slug memory's
 * id came back truncated — the consent-pending file then stored a broken id
 * that memory_confirm_consent / memory_drop_pending could never match, a
 * silent consent-queue leak. `[\w-]+` covers slugs, legacy 32-char hex, and
 * dashed uuids alike. Exported for the unit test that pins this contract.
 */
export function parseMemoryCreateResult(text) {
  const s = String(text ?? '');
  const similar = s.match(/One like it: id=([\w-]+)/)?.[1];
  return {
    id: s.match(/id=([\w-]+)/)?.[1] ?? null, merged: /^Memory merged/i.test(s),
    ...(/already there word for word/.test(s) ? { repeat: true } : {}), ...(similar ? { similar } : {}),
  };
}

export async function createMemoryFull({ content, granularity = 'significant', date, slug, audience = 'ward-private', subjects = [], category, contentTag, consent_pending = false, confidence = 1.0, attributionConfidence, standalone = false, register, sourceMeta, careWeight, onDuplicate }) {
  await startThalamus();
  if (!mcpClient) return { ok: false, error: 'phylactery not connected' };
  try {
    const today = wardLocalNowISO(wardTimeZoneSetting()).slice(0, 10);  // ward-local day, not UTC (near-midnight cross-zone filing)
    const args = { content, granularity, date: date ?? today, audience, subjects, consent_pending, confidence };
    if (slug) args.slug = slug;
    if (category) args.category = category;
    // The content tag (topic:level) drives recall gating; memorization computes
    // it in code (never trusts the model's raw value), so pass it straight
    // through. Omitted → Phylactery derives one from the category, fail-closed.
    if (contentTag) args.content_tag = contentTag;
    // How sure the Familiar is about WHO the fact is about (separate from
    // `confidence` = whether it happened). Low when a referent was unresolved;
    // recall downweights rather than drops. Omitted → fully attributed.
    if (typeof attributionConfidence === 'number') args.attribution_confidence = attributionConfidence;
    if (standalone) args.standalone = true;
    // Standing facts (memorization's temporality='standing') land on a non-
    // episodic register — 'ward' for a standing truth about my human — so they're
    // recalled when relevant instead of day-bucketed. Omitted → episodic default.
    if (register && register !== 'episodic') args.register = register;
    // Cross-store provenance (temporal-bridges Piece 2): schedule_refs riding
    // in source_meta ties a memorized fact to the schedule node(s) it's about.
    if (sourceMeta && typeof sourceMeta === 'object') args.source_meta = sourceMeta;
    // My own high_care call ('high' / 'low'); unset → Phylactery goes by the wording.
    if (careWeight) args.care_weight = careWeight;
    // 'keep': what I put down on purpose is stored even when one like it is there.
    if (onDuplicate) args.on_duplicate = onDuplicate;
    const raw = await mcpClient.callTool({ name: 'memory_create', arguments: args });
    // Parse the returned string for the id and whether it merged into an
    // existing memory ("Memory saved id=<id>." vs "Memory merged into existing
    // id=<id>."). `merged` lets the memorization loop skip re-queuing dupes.
    const text = raw?.content?.find(c => c.type === 'text')?.text ?? '';
    // callTool doesn't throw when the store refuses or fails: it answers with the
    // error as text, and that used to count as saved.
    if (raw?.isError || !/^Memory (?:saved|merged|already there)\b/.test(text.trim())) {
      const error = text.trim().replace(/^Memory save failed:\s*/, '') || 'the memory store gave no answer';
      console.error('[thalamus] createMemoryFull refused:', error);
      return { ok: false, error };
    }
    const { id, merged, ...like } = parseMemoryCreateResult(text);
    console.log(`[thalamus] createMemoryFull() ${granularity}${register && register !== 'episodic' ? `/${register}` : ''}${slug ? ` (${slug})` : ''}${consent_pending ? ' [consent_pending]' : ''}${merged ? ' [merged-dedup]' : ''}`);
    return { ok: true, id, merged, ...like };
  } catch (err) {
    console.error('[thalamus] createMemoryFull failed:', err.message);
    return { ok: false, error: err.message };
  }
}

/**
 * Confirm consent for the given memory IDs (Pillar C ask-path).
 * Returns { ok, confirmed }.
 */
export async function confirmConsentMemories(ids) {
  return callTool('memory_confirm_consent', { ids }).catch(err => {
    console.warn('[thalamus] confirmConsentMemories failed:', err?.message ?? err);
    return { ok: false };
  });
}

/**
 * Drop (hard-delete) consent-pending memories the ward declined (Pillar C).
 * Returns { ok, dropped }.
 */
export async function dropPendingMemories(ids) {
  return callTool('memory_drop_pending', { ids }).catch(err => {
    console.warn('[thalamus] dropPendingMemories failed:', err?.message ?? err);
    return { ok: false };
  });
}

/**
 * Pillar D outgoing filter: check a draft reply for restricted content.
 * Returns { hit: boolean, topic?: string, score?: number }.
 * Always resolves (never rejects) — fails open with { hit: false }.
 */
/**
 * Semantic recall over my own long-term memory (ward-private). Backs the
 * `recall` tool so I can check what I already hold before saving — the
 * dedup-before-write path. Returns the raw { results: [...] } from
 * Phylactery's memory_search; the caller formats it. Never the restricted
 * variant: recall is a ward-private act.
 */
// `audiences` (optional) is the Pillar E recall gate — the SET of audience tags
// the room may see (from visibleAudiences()). Omitted/undefined → ward sees all
// (unscoped). An empty array → nothing surfaces ('0=1' server-side). Passing it
// is how a gated (non-ward) Discord turn keeps ward-private memory out of a tool
// result.
export async function searchMemory({ query, maxResults = 5, audiences, topicGrants } = {}) {
  return callTool('memory_search', {
    query, instanceId: 'proto-familiar', maxResults,
    ...(audiences !== undefined ? { audiences } : {}),
    ...(topicGrants ? { topic_grants: topicGrants } : {}),
  });
}

export async function memByTimerange({ fromDate, toDate, limit = 12, audiences, topicGrants } = {}) {
  return callTool('memory_by_timerange', {
    fromDate, toDate, limit, instanceId: 'proto-familiar',
    ...(audiences !== undefined ? { audiences } : {}),
    ...(topicGrants ? { topic_grants: topicGrants } : {}),
  });
}

// The instruction half of the "check before I ask" fix — rides above the recent
// memories wherever they're injected (chat context + warm reach-out). First
// person, plain: this is what stops me re-asking something my human already
// answered. It names both surfaces the recent memories are meant to cross-check.
export const RECENT_MEM_NOTE =
  'Before I bring up or ask my human about something on my own — a warm reach-out, or one of the "did that follow?" questions in my Temporal Context — I check here and in what we\'ve just been saying. If they already told me, I do NOT ask again as if I forgot: I take it in, or for a forecast I grade it with schedule_calibrate_link so it retires. I only ask what I genuinely don\'t know yet. (This is not a reason to go quiet — reaching out about something genuinely fresh is still wanted; it only stops me repeating a question already answered.)';

// Recent memories by ward-local date (today back through `days-1` days ago), so
// a proactive question can be cross-checked against what my human already told
// me instead of firing blind. Ward-context (no audience gate — these back the
// ward's own surfaces). Injectable fetch for tests; ANY failure degrades to ''
// (the block is simply omitted — graceful, never throws into a turn).
export async function getRecentMemoryLines({ days = 2, limit = 8, now = Date.now(), fetchFn = memByTimerange } = {}) {
  try {
    // This helper is exported, so normalize inputs rather than trusting the
    // caller: days must be >= 1 or fromDate lands AFTER toDate (an inverted,
    // empty range). A bad/non-finite value falls back to "today only".
    const d = Number.isFinite(days)  && days  >= 1 ? Math.floor(days)  : 1;
    const n = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 8;
    const tz = wardTimeZoneSetting();
    const toDate   = wardLocalNowISO(tz, now).slice(0, 10);
    const fromDate = wardLocalNowISO(tz, now - (d - 1) * 24 * 3600_000).slice(0, 10);
    const res = await fetchFn({ fromDate, toDate, limit: n });
    const items = Array.isArray(res?.results) ? res.results : [];
    return items
      .map(r => {
        const addr = [r.granularity, r.date].filter(Boolean).join('/') || 'memory';
        const text = (r.excerpt ?? r.content ?? '').trim();
        return text ? `  · (${addr}) ${text}` : '';
      })
      .filter(Boolean)
      .join('\n');
  } catch { return ''; }
}

export async function searchMemoryRestricted({ query, roomAudience, threshold = 0.70 }) {
  try {
    return await callTool('memory_search_restricted', {
      query,
      roomAudience,
      threshold,
      maxResults: 3,
    });
  } catch (err) {
    console.warn('[thalamus] searchMemoryRestricted failed (failing open):', err?.message ?? err);
    return { hit: false, failed: true };   // live replies read only `hit`; a reach-out waits on `failed`
  }
}

// ── Graduation surfacing (Pillar H) ──────────────────────────────────────────
// Graduations are rare, so we don't pay an MCP round-trip every turn. A short
// TTL cache means at most one list call per GRADUATION_TTL_MS even on a busy
// chat; the cache is invalidated immediately on acknowledge.
const GRADUATION_TTL_MS = 5 * 60 * 1000;
let _gradCache = { at: 0, items: [] };

/**
 * List ward-block detail I've graduated but not yet mentioned to my human.
 * TTL-cached. Best-effort: returns [] if Phylactery is unavailable.
 * @returns {Promise<Array<{id,filename,memoryId,summary,createdAt}>>}
 */
async function listPendingGraduations({ force = false } = {}) {
  const now = Date.now();
  if (!force && now - _gradCache.at < GRADUATION_TTL_MS) return _gradCache.items;
  try {
    const res = await callTool('graduation_list_pending', {});
    const items = Array.isArray(res?.items) ? res.items : [];
    _gradCache = { at: now, items };
    return items;
  } catch (err) {
    console.warn('[thalamus] listPendingGraduations failed:', err?.message ?? err);
    _gradCache = { at: now, items: [] };
    return [];
  }
}

/**
 * My human's care-critical standing facts (0.14.70) — what helps, what doesn't,
 * meds, allergies, triggers, who to call — for the care block on my human's own
 * turns, in triage and in noticing. NEVER call this for a gated room. Briefly
 * cached (they change rarely; chat turns are frequent). Best-effort: [] if
 * Phylactery is unavailable.
 * @returns {Promise<Array<{id,content,category}>>}
 */
const CARE_FACTS_TTL_MS = 60_000;
let _careFactsCache = { at: 0, items: [] };
export async function listCareFacts({ force = false } = {}) {
  const now = Date.now();
  if (!force && now - _careFactsCache.at < CARE_FACTS_TTL_MS) return _careFactsCache.items;
  try {
    const res = await callTool('memory_list_care_facts', { limit: CARE_FACTS_FETCH_LIMIT });
    const items = Array.isArray(res?.items) ? res.items : [];
    _careFactsCache = { at: now, items };
    return items;
  } catch (err) {
    console.warn('[thalamus] listCareFacts failed:', err?.message ?? err);
    return _careFactsCache.items;   // keep the last good set rather than drop care facts
  }
}

/**
 * The whole care list for my own review (list_care_facts), uncached and past
 * the fetch limit, so I can see what triage and my chat block would miss.
 * Throws on failure; the tool turns that into a plain "I couldn't".
 */
export async function listCareFactsForReview() {
  const res = await callTool('memory_list_care_facts', { limit: 500 });
  return Array.isArray(res?.items) ? res.items : [];
}

/** Push my human's identity budget (tokens) to Phylactery's graduation pass. */
export async function setIdentityBudget(tokens) {
  try { return await callTool('identity_budget_set', { tokens: Math.round(Number(tokens) || 0) }); }
  catch (err) { console.warn('[thalamus] setIdentityBudget failed:', err?.message ?? err); return { ok: false }; }
}

// My human's "pause identity cleanup suggestions" → Phylactery's graduation pass,
// which then makes no new proposals (budget and 30-day rule alike).
export async function setIdentityGraduationPaused(paused) {
  try { return await callTool('identity_graduation_pause', { paused: paused === true }); }
  catch (err) { console.warn('[thalamus] setIdentityGraduationPaused failed:', err?.message ?? err); return { ok: false }; }
}

// ── Identity cleanup proposals (0.14.78) ─────────────────────────────────────
// The automatic cleanup only proposes: an exact passage, the standing fact it
// would become, and why. I apply or dismiss each one myself. The open list is
// TTL-cached for the per-turn block and cleared whenever I decide one.
const CLEANUP_PROPOSALS_TTL_MS = 2 * 60 * 1000;
let _cleanupCache = { at: 0, items: [] };

/** Open proposals for the per-turn block. Best-effort: [] if Phylactery is down. */
export async function listOpenCleanupProposals({ force = false } = {}) {
  const now = Date.now();
  if (!force && now - _cleanupCache.at < CLEANUP_PROPOSALS_TTL_MS) return _cleanupCache.items;
  try {
    const res = await callTool('identity_cleanup_proposals', { status: 'open' });
    const items = Array.isArray(res?.items) ? res.items : [];
    _cleanupCache = { at: now, items };
    return items;
  } catch (err) {
    console.warn('[thalamus] listOpenCleanupProposals failed:', err?.message ?? err);
    _cleanupCache = { at: now, items: [] };
    return [];
  }
}

/**
 * Proposals for my own review or my human's list, uncached. `status` is 'open'
 * or 'all' (decided ones too, newest first). Throws on failure so the caller
 * can say it couldn't read them.
 */
export async function listCleanupProposals({ status = 'open', limit = 200 } = {}) {
  const res = await callTool('identity_cleanup_proposals', { status: status === 'all' ? 'all' : 'open', limit });
  return Array.isArray(res?.items) ? res.items : [];
}

/**
 * Apply one proposal: Phylactery saves the standing fact first, then cuts that
 * exact passage. A snapshot is kept before the cut, like every identity edit.
 * @returns {Promise<{ok:boolean, memoryId?:string, removedChars?:number, file?:string, error?:string}>}
 */
export async function applyCleanupProposal({ id, fact, careWeight } = {}) {
  await startThalamus();
  if (!mcpClient) return { ok: false, error: 'phylactery not connected' };
  await autoSnapshot(`identity_cleanup_apply ${id}`);
  try {
    const args = { id };
    if (typeof fact === 'string' && fact.trim()) args.fact = fact.trim();
    if (careWeight === 'high' || careWeight === 'low') args.care_weight = careWeight;
    const result = await callTool('identity_cleanup_apply', args);
    _cleanupCache = { at: 0, items: [] };
    _careFactsCache = { ..._careFactsCache, at: 0 };   // a high-care fact may have joined the care list
    if (!result || result.ok !== true) {
      console.error(`[thalamus] applyCleanupProposal ${id} rejected: ${result?.error}`);
      return { ok: false, error: result?.error ?? 'apply failed', memoryId: result?.memory_id };
    }
    console.log(`[thalamus] applyCleanupProposal ${id} → ${result.memory_id} (${result.file}, -${result.removed_chars} chars)`);
    return { ok: true, memoryId: result.memory_id, removedChars: result.removed_chars, file: result.file };
  } catch (err) {
    console.error('[thalamus] applyCleanupProposal failed:', err.message);
    return { ok: false, error: err.message };
  }
}

/** Dismiss one proposal: the passage stays where it is. */
export async function dismissCleanupProposal({ id } = {}) {
  try {
    const result = await callTool('identity_cleanup_dismiss', { id });
    _cleanupCache = { at: 0, items: [] };
    if (!result || result.ok !== true) return { ok: false, error: result?.error ?? 'dismiss failed' };
    console.log(`[thalamus] dismissCleanupProposal ${id}`);
    return { ok: true };
  } catch (err) {
    console.error('[thalamus] dismissCleanupProposal failed:', err.message);
    return { ok: false, error: err.message };
  }
}

// ── Identity canary stamps (0.14.79) ─────────────────────────────────────────
// The registry of my stamps lives in Phylactery; the check runs here every turn
// (src/memory/identity-canaries.js). Cached briefly, cleared when I add or
// retire one; on a failed read the last good list stands, so the check keeps
// running rather than going quiet.
const CANARY_TTL_MS = 5 * 60 * 1000;
let _canaryCache = { at: 0, items: [] };

export async function listIdentityCanaries({ force = false } = {}) {
  const now = Date.now();
  if (!force && now - _canaryCache.at < CANARY_TTL_MS) return _canaryCache.items;
  try {
    const res = await callTool('identity_canary_list', {});
    const items = Array.isArray(res?.items) ? res.items : [];
    _canaryCache = { at: now, items };
    return items;
  } catch (err) {
    console.warn('[thalamus] listIdentityCanaries failed:', err?.message ?? err);
    return _canaryCache.items;
  }
}

export async function addIdentityCanary({ category, filename, text, label, atEnd = false } = {}) {
  try {
    const args = { category, filename, text, at_end: atEnd === true };
    if (typeof label === 'string' && label.trim()) args.label = label.trim();
    const res = await callTool('identity_canary_add', args);
    _canaryCache = { at: 0, items: _canaryCache.items };
    if (!res || res.ok !== true) return { ok: false, error: res?.error ?? 'add failed' };
    return { ok: true, canary: res.canary, existed: res.existed === true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

export async function retireIdentityCanary({ id } = {}) {
  try {
    const res = await callTool('identity_canary_remove', { id });
    _canaryCache = { at: 0, items: _canaryCache.items };
    if (!res || res.ok !== true) return { ok: false, error: res?.error ?? 'retire failed' };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * Mark ward-block graduation mentions as surfaced. Invalidates the cache.
 * @returns {Promise<{ ok: boolean, acknowledged?: number }>}
 */
export async function acknowledgeGraduations(ids) {
  _gradCache = { at: 0, items: [] };
  return callTool('graduation_acknowledge', { ids }).catch(err => {
    console.warn('[thalamus] acknowledgeGraduations failed:', err?.message ?? err);
    return { ok: false };
  });
}

/**
 * Run one lifecycle pass on demand (hygiene + consolidation + graduation).
 * @returns {Promise<object>}
 */
export async function runLifecyclePass({ force = false } = {}) {
  return callTool('lifecycle_pass', { force }).catch(err => {
    console.warn('[thalamus] runLifecyclePass failed:', err?.message ?? err);
    return { ok: false, error: err?.message ?? String(err) };
  });
}

/**
 * Passphrase-encrypted single-file backup of the whole Familiar.
 * @returns {Promise<{ ok: boolean, filePath?: string, sizeBytes?: number, error?: string }>}
 */
export async function exportBackup({ passphrase }) {
  return callTool('backup_export', { passphrase }).catch(err => {
    console.warn('[thalamus] exportBackup failed:', err?.message ?? err);
    return { ok: false, error: err?.message ?? String(err) };
  });
}

/**
 * Write a clean VACUUM'd snapshot of each canonical store to a caller-owned temp
 * path, for the holistic backup to bundle + encrypt. Plaintext single files
 * (the holistic bundle owns the encryption). { ok, filePath, sizeBytes }.
 */
export async function snapshotPhylacteryDb(destPath) {
  return callTool('db_snapshot', { destPath }).catch(err => ({ ok: false, error: err?.message ?? String(err) }));
}
export async function snapshotUnruhDb(destPath) {
  try {
    await startThalamus();
    if (!unruhClient) return { ok: false, error: 'unruh not connected' };
    const r = await unruhClient.callTool({ name: 'db_snapshot', arguments: { destPath } });
    return unruhResult(r, { ok: false, error: 'no result' });
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

// Swap a plaintext db snapshot (from a holistic backup being restored) over the
// live store, then reconnect the child so it reads the new file. The service's
// db_restore_plain sanity-checks the snapshot before clobbering. { ok, error? }.
export async function restorePhylacteryDb(srcPath) {
  const res = await callTool('db_restore_plain', { srcPath }).catch(err => ({ ok: false, error: err?.message ?? String(err) }));
  if (res?.ok) await reconnectPhylactery().catch(err => console.warn('[thalamus] Phylactery reconnect after db restore failed:', err?.message ?? err));
  return res;
}
export async function restoreUnruhDb(srcPath) {
  try {
    await startThalamus();
    if (!unruhClient) return { ok: false, error: 'unruh not connected' };
    const r = await unruhClient.callTool({ name: 'db_restore_plain', arguments: { srcPath } });
    const res = unruhResult(r, { ok: false, error: 'no result' });
    if (res?.ok) await reconnectUnruh().catch(e => console.warn('[thalamus] Unruh reconnect after db restore failed:', e?.message ?? e));
    return res;
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

/**
 * Restore the whole Familiar from a passphrase-encrypted backup, then reconnect.
 * @returns {Promise<{ ok: boolean, restoredFrom?: string, error?: string }>}
 */
export async function restoreBackup({ filePath, passphrase }) {
  const res = await callTool('backup_restore', { filePath, passphrase }).catch(err => {
    console.warn('[thalamus] restoreBackup failed:', err?.message ?? err);
    return { ok: false, error: err?.message ?? String(err) };
  });
  if (res?.ok) {
    // The live DB was swapped underneath us — reconnect the MCP child.
    await reconnectPhylactery().catch(err =>
      console.warn('[thalamus] reconnect after restore failed:', err?.message ?? err));
  }
  return res;
}

// Memory dedup/vector health — reports whether semantic dedup is live or in
// the lexical-fallback mode (embedder/sqlite-vec unavailable). Degrades to an
// "unknown" shape so a probe failure never throws into a boot or a request.
export async function getMemoryHealth() {
  return callTool('memory_health', {}).catch(err => {
    console.warn('[thalamus] getMemoryHealth failed:', err?.message ?? err);
    return { ok: false, healthy: null, dedup_mode: 'unknown', error: err?.message ?? String(err) };
  });
}

// Remap stored category-id audiences (memories + graph) after the Village
// category-slug migration, per an old→new id map. Idempotent; a failure just
// leaves the affected records fail-closed (ward-only) until the next boot.
export async function remapCategoryAudiences(idMap) {
  if (!idMap || typeof idMap !== 'object' || !Object.keys(idMap).length) return { ok: true, memories: 0, nodes: 0, edges: 0 };
  return callTool('remap_category_audiences', { id_map: idMap }).catch(err => {
    console.warn('[thalamus] remapCategoryAudiences failed:', err?.message ?? err);
    return { ok: false, error: err?.message ?? String(err) };
  });
}

// Read-only audit of consolidation legibility — which memories the tier ladder
// can't roll up because their date_key isn't ISO (the entity-core migration
// mislabel). Never mutates; degrades to an "unknown" shape on failure.
export async function getMemoryGranularityAudit() {
  return callTool('memory_granularity_audit', {}).catch(err => {
    console.warn('[thalamus] getMemoryGranularityAudit failed:', err?.message ?? err);
    return { ok: false, error: err?.message ?? String(err) };
  });
}

// Give pre-Phase-3 memories a content_tag derived from their category, so the
// content-based recall gate has a value to reason about. Idempotent; degrades
// to a no-op result on failure.
export async function backfillContentTags({ limit = null } = {}) {
  return callTool('memory_backfill_content_tags', limit != null ? { limit } : {}).catch(err => {
    console.warn('[thalamus] backfillContentTags failed:', err?.message ?? err);
    return { ok: false, tagged: 0, error: err?.message ?? String(err) };
  });
}

// Embed memories that never got a vector (the migration gap) so semantic dedup
// can see them. Idempotent; degrades to a no-op result on any failure.
export async function backfillMemoryEmbeddings({ limit = null } = {}) {
  return callTool('memory_backfill_embeddings', limit != null ? { limit } : {}).catch(err => {
    console.warn('[thalamus] backfillMemoryEmbeddings failed:', err?.message ?? err);
    return { ok: false, embedded: 0, error: err?.message ?? String(err) };
  });
}

// ── Ward remember-consent map (Pillar I) ─────────────────────────────────────

export async function getRememberMap() {
  return callTool('remember_map_get', {}).catch(err => {
    console.warn('[thalamus] getRememberMap failed (degraded):', err?.message ?? err);
    return null;
  });
}

export async function setRememberMap(map) {
  return callTool('remember_map_set', { map }).catch(err => {
    console.warn('[thalamus] setRememberMap failed:', err?.message ?? err);
    return { ok: false, error: err?.message ?? String(err) };
  });
}

// Standing consent — the time-boxed "trust his judgment for a while" windows
// that let an 'ask' category auto-confirm without the ward ruling on each fact.
// Degrades to an empty map so the memorization gate simply falls back to
// per-fact asking if Phylactery is unreachable (never fails a memorization).
export async function getStandingConsent() {
  return callTool('remember_standing_get', {}).catch(err => {
    console.warn('[thalamus] getStandingConsent failed (degraded):', err?.message ?? err);
    return {};
  });
}

/**
 * Kept memories where a villager is a subject — thin projections. Backs
 * the villager consent menu (a person may see what the Familiar holds
 * about them). Degrades to an empty list when Phylactery is down.
 */
/**
 * Ward-about-self memories still tagged coarse 'ward-private' — the input to the
 * Familiar-curated content-gating re-tag pass (ward-disclosure build spec, Phase
 * B). Facts with a third-party subject are never returned, nor are summaries and
 * day journals. `exclude`: ids already judged. `openedOver`: the ones already open
 * and longer than that (or a summary) instead.
 * Degrades to an empty list (`ok: false`) when Phylactery is down.
 */
export async function listContentGateCandidates({ limit = 40, openedOver, exclude = [] } = {}) {
  await startThalamus();
  if (!mcpClient) return { ok: false, items: [] };
  try {
    const r = await mcpClient.callTool({
      name: 'memory_list_content_gate_candidates',
      arguments: { limit, ...(openedOver != null ? { opened_over: openedOver } : {}), ...(exclude.length ? { exclude } : {}) },
    });
    // An error comes back as plain text. That isn't an empty list: the second look
    // (content-regate.js) would take it for "nothing to look at again", for good.
    return parseToolText(r, { ok: false, error: 'the memory store gave no list', items: [] });
  } catch (err) { return { ok: false, error: err?.message ?? String(err), items: [] }; }
}

export async function getMemoriesBySubject({ villagerId, limit = 50, audiences = undefined, topicGrants = undefined }) {
  await startThalamus();
  if (!mcpClient) return { ok: false, items: [] };
  try {
    const r = await mcpClient.callTool({
      name: 'memory_list_by_subject',
      // audiences + topic_grants gate the read (villager-facing proactive use);
      // omitted keeps the ungated consent-menu / ward behaviour. Passed together.
      arguments: {
        villager_id: villagerId, limit,
        ...(audiences !== undefined ? { audiences } : {}),
        ...(topicGrants !== undefined ? { topic_grants: topicGrants } : {}),
      },
    });
    return parseToolText(r, { ok: true, items: [] });
  } catch (err) { return { ok: false, error: err?.message ?? String(err), items: [] }; }
}

// Villager tells (0.12.14): the Familiar's "meaning to bring up with them" notes.
export async function addVillagerTell({ villagerId, content, contentTag = undefined }) {
  await startThalamus();
  if (!mcpClient) return { ok: false, error: 'phylactery unavailable' };
  try {
    const r = await mcpClient.callTool({
      name: 'memory_add_villager_tell',
      arguments: { villager_id: villagerId, content, ...(contentTag !== undefined ? { content_tag: contentTag } : {}) },
    });
    return parseToolText(r, { ok: true });
  } catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}

/** Everything I'm holding for other people, with who it's for. Quiet moments only (ward-private). */
export async function allVillagerTells({ limit = 50 } = {}) {
  await startThalamus();
  if (!mcpClient) return { ok: false, items: [] };
  try { return parseToolText(await mcpClient.callTool({ name: 'memory_all_villager_tells', arguments: { limit } }), { ok: true, items: [] }); }
  catch (err) { return { ok: false, error: err?.message ?? String(err), items: [] }; }
}
/** One of them has been said: take it off. */
export async function dropVillagerTell({ id }) {
  await startThalamus();
  if (!mcpClient) return { ok: false, error: 'phylactery unavailable' };
  try { return parseToolText(await mcpClient.callTool({ name: 'memory_drop_villager_tell', arguments: { id } }), { ok: false }); }
  catch (err) { return { ok: false, error: err?.message ?? String(err) }; }
}
export async function listVillagerTells({ villagerId, audiences = undefined, topicGrants = undefined }) {
  await startThalamus();
  if (!mcpClient) return { ok: false, items: [] };
  try {
    const r = await mcpClient.callTool({
      name: 'memory_list_villager_tells',
      arguments: {
        villager_id: villagerId,
        ...(audiences !== undefined ? { audiences } : {}),
        ...(topicGrants !== undefined ? { topic_grants: topicGrants } : {}),
      },
    });
    return parseToolText(r, { ok: true, items: [] });
  } catch (err) { return { ok: false, error: err?.message ?? String(err), items: [] }; }
}

export async function setStandingConsent(category, until, window) {
  return callTool('remember_standing_set', { category, until, window: window ?? '' }).catch(err => {
    console.warn('[thalamus] setStandingConsent failed:', err?.message ?? err);
    return { ok: false, error: err?.message ?? String(err) };
  });
}

/**
 * Append content to a Phylactery identity file.
 * @param {{ category: string, filename: string, content: string }} opts
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
// The result is read now: identity_append used to answer a failure with a
// "Failed: …" string, and this wrapper reported every call as ok. It returns
// {ok, chars, under, created} — `under` is the heading the text landed under.
export async function appendIdentity({ category, filename, content }) {
  await startThalamus();
  if (!mcpClient) return { ok: false, error: 'phylactery not connected' };
  try {
    const result = await callTool('identity_append', { category, filename, content });
    if (!result || result.ok !== true) {
      console.error(`[thalamus] appendIdentity rejected for ${category}/${filename}: ${result?.error ?? JSON.stringify(result)}`);
      return { ok: false, error: result?.error ?? 'append failed' };
    }
    console.log(`[thalamus] appendIdentity() updated ${category}/${filename}`);
    return { ok: true, chars: result.chars, under: result.under ?? null, created: result.created === true };
  } catch (err) {
    console.error('[thalamus] appendIdentity failed:', err.message);
    return { ok: false, error: err.message };
  }
}

// One identity file as it is right now, with its size and a heading outline
// (repeated headings numbered). {ok:false, error, files} for a file that isn't there.
export async function readIdentityFile({ category, filename }) {
  await startThalamus();
  if (!mcpClient) return { ok: false, error: 'phylactery not connected' };
  try {
    const result = await callTool('identity_read_file', { category, filename });
    if (!result || result.ok !== true) return { ok: false, error: result?.error ?? 'read failed', files: result?.files ?? [] };
    return result;
  } catch (err) {
    console.error('[thalamus] readIdentityFile failed:', err.message);
    return { ok: false, error: err.message };
  }
}

/**
 * Rewrite one markdown section of a Phylactery identity file (the `heading`
 * names the section). Phylactery's identity_update_section is an alias for
 * identity_rewrite_section — it REPLACES the section's body, it does not append.
 * @param {{ category: string, filename: string, heading: string, content: string }} opts
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
export async function updateIdentitySection({ category, filename, heading, content }) {
  await startThalamus();
  if (!mcpClient) return { ok: false, error: 'phylactery not connected' };
  try {
    // The tool's parameter is `section`, NOT `heading`. Sending `heading` left the
    // required `section` missing, so the call failed validation and NOTHING was
    // written — while the code below still returned ok. The sibling
    // rewriteIdentitySection() has always sent `section`; this now matches it.
    const result = await mcpClient.callTool({
      name: 'identity_update_section',
      arguments: { category, filename, section: heading, content },
    });
    // Phylactery reports failure as an isError result OR a plain "Failed: …"
    // string (its tools return text, not JSON) — neither throws, so we MUST
    // inspect the result or a failed write reads as success (the silent-failure
    // this fixes). callTool only rejects on a transport/protocol error.
    const err = mcpToolError(result);
    if (err) {
      console.error(`[thalamus] updateIdentitySection rejected for ${category}/${filename} § ${heading}: ${err}`);
      return { ok: false, error: err };
    }
    console.log(`[thalamus] updateIdentitySection() updated ${category}/${filename} § ${heading}`);
    return { ok: true };
  } catch (err) {
    console.error('[thalamus] updateIdentitySection failed:', err.message);
    return { ok: false, error: err.message };
  }
}

// ── Knowledge editing (memory, identity, graph) ──────────────────────────────
//
// Every destructive op (update / delete / rewrite) auto-snapshots first via
// snapshot_create so the user has a one-click undo path through the
// snapshot_restore tool. Snapshots are pruned by Phylactery's own retention
// policy (default 30 days) so this doesn't leak storage.

const PROTO_INSTANCE_ID = 'proto-familiar';

/**
 * ⚠️ NEVER pass the MCP SDK's `timeout` option on a Phylactery call.
 *
 * This killed the Phylactery child repeatedly, and the chain is worth writing
 * down because every link looks harmless on its own:
 *
 *   1. The SDK's request timeout does not just give up locally — on firing it
 *      sends `notifications/cancelled` to the child (protocol.js:
 *      `timeoutHandler = () => cancel(...)`).
 *   2. Python's receive loop handles that by calling
 *      `RequestResponder.cancel()`, which does `self._cancel_scope.cancel()`
 *      — cancelling a scope that was ENTERED BY A DIFFERENT TASK (the
 *      handler `start_soon`'d off the loop). That is the anyio operation you
 *      are not supposed to perform, and it takes the session down with it.
 *   3. The dying session closes its read stream. `stdio_server`'s
 *      `stdin_reader` is meanwhile blocked in `send()` on a ZERO-CAPACITY
 *      memory stream (the next request, queued behind the busy handler), so
 *      it gets `BrokenResourceError` — which it does not catch; it catches
 *      only `ClosedResourceError`.
 *   4. The exception escapes the task group and the whole child dies, with a
 *      forty-line traceback that names none of this.
 *
 * The trigger was an 8s timeout on the village boot pull racing a content-tag
 * backfill that had grown to 12.3s. It got worse over time because that
 * backfill scales with how much my human has told me — which is a horrible
 * property for a crash to have.
 *
 * So: `softTimeout` gives up LOCALLY and never tells the child anything. The
 * request stays in flight and its result is discarded. Callers that need to
 * fail fast at boot get to, without the power to kill the process they are
 * waiting on. (Unruh's `temporal_context` has always used this shape, which
 * is why Unruh has never done this.)
 */
/**
 * `opts.write`: something gets stored, changed or deleted, so a failure throws
 * (every write wrapper below turns that into {ok:false, error}). Without it a store
 * that answered "Update failed: …" or refused the arguments read as done, and the
 * Familiar was told so (0.14.198). `opts.ownRefusals`: the wrapper reads {ok:false}
 * itself, for the headings or code that come with it. Reads stay as they were: what
 * can't be read comes back empty.
 */
async function callTool(name, args = {}, opts = {}) {
  await startThalamus();
  if (!mcpClient) throw new Error('phylactery not connected');
  if (opts.timeout) {
    throw new Error(
      `callTool('${name}'): a hard MCP timeout cancels the request and kills the Phylactery child. Use softTimeout.`,
    );
  }
  const t0 = Date.now();
  console.log(`[thalamus] → phylactery: ${name}`);

  const call = mcpClient.callTool({ name, arguments: args });
  let timer = null;
  try {
    const result = opts.softTimeout
      ? await Promise.race([
          call,
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`${name} did not answer within ${opts.softTimeout}ms (still running; result discarded)`)),
              opts.softTimeout,
            );
            timer.unref?.();
          }),
        ])
      : await call;
    console.log(`[thalamus] ← phylactery: ${name} (${Date.now() - t0}ms)`);
    const failed = opts.write ? mcpToolError(result) : null;
    if (failed) throw new Error(failed);
    const parsed = parseToolText(result, {});
    if (opts.write && !opts.ownRefusals && parsed?.ok === false) throw new Error(parsed.error ?? `${name} was refused`);
    return parsed;
  } finally {
    // An uncleared race timer keeps the event loop alive. Same leak the voice
    // describe race had; same fix.
    if (timer) clearTimeout(timer);
    // The abandoned call still settles later. Swallow it so a discarded
    // result never surfaces as an unhandled rejection.
    call.catch(() => {});
  }
}

async function autoSnapshot(reason) {
  try {
    await callTool('snapshot_create', {});
    console.log(`[thalamus] auto-snapshot before ${reason}`);
  } catch (err) {
    // Don't block the destructive op on snapshot failure — log and continue.
    console.warn(`[thalamus] auto-snapshot failed before ${reason}: ${err.message}`);
  }
}

// ── Reads (used by the Knowledge editor UI) ──────────────────────────────────

export async function listMemories({ granularity, register, limit = 50, offset = 0 } = {}) {
  return callTool('memory_list', { granularity, ...(register ? { register } : {}), limit, offset });
}

export async function readMemory({ granularity, date, slug }) {
  // slug: significant memories live one-file-per-milestone as
  // {date}_{slug}.md; passing the slug addresses the exact file instead
  // of letting Phylactery fall back to first-match-by-date.
  return callTool('memory_read', { granularity, date, ...(slug ? { slug } : {}) });
}

// By-id addressing — the unique handle. granularity+date can't single out a
// standalone per-fact row (many share one day), so read/edit/move/delete of a
// specific fact must go by id.
export async function readMemoryById({ id }) {
  return callTool('memory_read_by_id', { id });
}

// The noticing re-sweep's read path: memories I filed with shaky attribution
// (a real attribution_confidence below the threshold), aged past min_age_days
// so the moment has settled. Best-effort — a failure just doesn't wake that
// condition, never throws into the noticing tick.
export async function listUnresolvedAttributions({ threshold, minAgeDays, limit } = {}) {
  await startThalamus();
  if (!mcpClient) return { items: [] };
  try {
    const args = {
      ...(threshold  !== undefined ? { threshold }             : {}),
      ...(minAgeDays !== undefined ? { min_age_days: minAgeDays } : {}),
      ...(limit      !== undefined ? { limit }                 : {}),
    };
    const res = await callTool('memory_list_unresolved_attributions', args);
    return res && Array.isArray(res.items) ? res : { items: [] };
  } catch (err) {
    console.error('[thalamus] listUnresolvedAttributions failed:', err.message);
    return { items: [] };
  }
}

export async function moveMemoryDate({ id, date }) {
  await startThalamus();
  if (!mcpClient) return { ok: false, error: 'phylactery not connected' };
  try {
    const result = await callTool('memory_move_date', { id, date }, { write: true });
    console.log(`[thalamus] moveMemoryDate ${id} → ${date}`);
    return { ok: true, result };
  } catch (err) {
    console.error('[thalamus] moveMemoryDate failed:', err.message);
    return { ok: false, error: err.message };
  }
}

export async function updateMemoryById({ id, content, audience, careWeight, contentTag, attributionConfidence, subjects }) {
  await startThalamus();
  if (!mcpClient) return { ok: false, error: 'phylactery not connected' };
  try {
    const args = { id,
      ...(content   !== undefined ? { content }   : {}),
      ...(audience  !== undefined ? { audience }  : {}),
      ...(careWeight !== undefined ? { careWeight } : {}),
      ...(contentTag !== undefined ? { content_tag: contentTag } : {}),
      // Re-resolving fuzzy attribution: correct who a fact is really about
      // (subjects) and firm up how sure I am (attribution_confidence). Both
      // ride the same by-id update — the noticing re-sweep's write path.
      ...(attributionConfidence !== undefined ? { attribution_confidence: attributionConfidence } : {}),
      ...(subjects !== undefined ? { subjects } : {}),
    };
    const result = await callTool('memory_update_by_id', args, { write: true });
    console.log(`[thalamus] updateMemoryById ${id}`);
    return { ok: true, result };
  } catch (err) {
    console.error('[thalamus] updateMemoryById failed:', err.message);
    return { ok: false, error: err.message };
  }
}

export async function deleteMemoryById({ id }) {
  await startThalamus();
  if (!mcpClient) return { ok: false, error: 'phylactery not connected' };
  try {
    const result = await callTool('memory_delete_by_id', { id }, { write: true });
    console.log(`[thalamus] deleteMemoryById ${id}`);
    return { ok: true, result };
  } catch (err) {
    console.error('[thalamus] deleteMemoryById failed:', err.message);
    return { ok: false, error: err.message };
  }
}

export async function getIdentityAll({ softTimeout } = {}) {
  return callTool('identity_get_all', {}, softTimeout ? { softTimeout } : {});
}

// Village registry canonical store (routing/gating JSON — NOT identity). Lives
// in Phylactery's meta KV table, so it never appears in identity_get_all / the
// identity block / the Knowledge editor's Identity tab. get returns
// { ok, registry: <json string|null> }; set takes the opaque JSON string.
export async function villageRegistryGet({ softTimeout } = {}) {
  return callTool('village_registry_get', {}, softTimeout ? { softTimeout } : {});
}

export async function villageRegistrySet(registry) {
  return callTool('village_registry_set', { registry });
}

export async function listGraphNodes({ type, limit = 200, offset = 0 } = {}) {
  return callTool('graph_node_list', { type, limit, offset });
}

export async function searchGraphNodes({ query, type, limit = 10, minScore } = {}) {
  return callTool('graph_node_search', { query, type, limit, minScore });
}

export async function getGraphSubgraph({ nodeId, depth = 1 }) {
  return callTool('graph_subgraph', { nodeId, depth });
}

// Aggregate every node and every edge into one payload for the Map view.
// Phylactery has no "list all edges" tool, so we walk each node's 1-hop
// subgraph and deduplicate edges by id. Concurrency is capped so we don't
// open hundreds of simultaneous tool calls against the MCP server, and
// edges to nodes outside the (possibly type-filtered) visible set are
// dropped so the legend matches what's actually drawn.
export async function getFullGraph({ type, limit = 500, concurrency = 16 } = {}) {
  const nodeResp = await listGraphNodes({ type, limit });
  const nodes    = nodeResp.nodes ?? nodeResp.results ?? [];
  const nodeIds  = new Set(nodes.map(n => n.id));
  const edgeMap  = new Map();

  let cursor = 0;
  const worker = async () => {
    while (cursor < nodes.length) {
      const i = cursor++;
      const sg = await getGraphSubgraph({ nodeId: nodes[i].id, depth: 1 }).catch(() => null);
      if (!sg) continue;
      for (const e of sg.edges ?? []) {
        if (!e || !e.id || edgeMap.has(e.id)) continue;
        if (!nodeIds.has(e.fromId) || !nodeIds.has(e.toId)) continue;
        edgeMap.set(e.id, e);
      }
    }
  };
  const workers = Array.from(
    { length: Math.min(concurrency, nodes.length) || 1 },
    () => worker(),
  );
  await Promise.all(workers);

  return { nodes, edges: Array.from(edgeMap.values()) };
}

export async function listSnapshots() {
  return callTool('snapshot_list', {});
}

// ── Writes (auto-snapshot before destructive) ────────────────────────────────

export async function updateMemory({ granularity, date, slug, content, editedBy = PROTO_INSTANCE_ID, audience, careWeight }) {
  await startThalamus();
  if (!mcpClient) return { ok: false, error: 'phylactery not connected' };
  await autoSnapshot(`memory_update ${granularity}/${date}${slug ? `_${slug}` : ''}`);
  try {
    const args = { granularity, date, content, editedBy,
      ...(slug       ? { slug }       : {}),
      ...(audience   ? { audience }   : {}),
      ...(careWeight !== undefined ? { careWeight } : {}),
    };
    const result = await callTool('memory_update', args, { write: true });
    console.log(`[thalamus] updateMemory ${granularity}/${date}${slug ? `_${slug}` : ''}`);
    return { ok: true, result };
  } catch (err) {
    console.error('[thalamus] updateMemory failed:', err.message);
    return { ok: false, error: err.message };
  }
}

export async function deleteMemory({ granularity, date, instanceId, slug }) {
  await startThalamus();
  if (!mcpClient) return { ok: false, error: 'phylactery not connected' };
  await autoSnapshot(`memory_delete ${granularity}/${date}`);
  try {
    const result = await callTool('memory_delete', { granularity, date, instanceId, slug }, { write: true });
    console.log(`[thalamus] deleteMemory ${granularity}/${date}`);
    return { ok: true, result };
  } catch (err) {
    console.error('[thalamus] deleteMemory failed:', err.message);
    return { ok: false, error: err.message };
  }
}

// The tool returns {ok, replaced} / {ok:false, error, sections}; inspected here,
// since a plain transport success used to read every refusal as a rewrite.
// createIfMissing:false (my own tool) means a heading that isn't there is
// refused with the file's real headings, never quietly appended.
export async function rewriteIdentitySection({ category, filename, section, content, createIfMissing, occurrence, instanceId = PROTO_INSTANCE_ID }) {
  await startThalamus();
  if (!mcpClient) return { ok: false, error: 'phylactery not connected' };
  await autoSnapshot(`identity_rewrite_section ${category}/${filename}#${section}`);
  try {
    const result = await callTool('identity_rewrite_section', {
      category, filename, section, content, instanceId,
      ...(createIfMissing === false ? { create_if_missing: false } : {}),
      ...(Number.isInteger(occurrence) ? { occurrence } : {}),
    }, { write: true, ownRefusals: true });
    if (result && result.ok === false) {
      console.error(`[thalamus] rewriteIdentitySection rejected for ${category}/${filename} § ${section}: ${result.error}`);
      return { ok: false, error: result.error ?? 'rewrite_section failed', code: result.code ?? null,
        sections: result.sections ?? [], count: result.count ?? null, headings: result.headings ?? [] };
    }
    console.log(`[thalamus] rewriteIdentitySection ${category}/${filename} § ${section}`);
    return { ok: true, replaced: result?.replaced !== false, chars: result?.chars ?? null, result };
  } catch (err) {
    console.error('[thalamus] rewriteIdentitySection failed:', err.message);
    return { ok: false, error: err.message };
  }
}

// Cut one quoted passage out of an identity file — how a line I've moved to a
// standing fact leaves identity, in files with or without headings. Phylactery
// refuses a passage that's missing or in more than one place.
export async function removeIdentityText({ category, filename, passage, instanceId = PROTO_INSTANCE_ID }) {
  await startThalamus();
  if (!mcpClient) return { ok: false, error: 'phylactery not connected' };
  await autoSnapshot(`identity_remove_text ${category}/${filename}`);
  try {
    const result = await callTool('identity_remove_text', { category, filename, passage, instanceId });
    if (!result || result.ok !== true) {
      console.error(`[thalamus] removeIdentityText rejected for ${category}/${filename}: ${result?.error}`);
      return { ok: false, code: result?.code ?? null, error: result?.error ?? 'remove_text failed' };
    }
    console.log(`[thalamus] removeIdentityText ${category}/${filename} (-${result.removed_chars} chars)`);
    return { ok: true, removedChars: result.removed_chars, chars: result.chars };
  } catch (err) {
    console.error('[thalamus] removeIdentityText failed:', err.message);
    return { ok: false, error: err.message };
  }
}

// Overwrite a whole identity file (edits heading-less/top content that
// rewriteIdentitySection can't reach). The tool returns {ok} / {ok:false,error},
// so we inspect it rather than trusting transport success (the silent-failure
// class updateIdentitySection fixed).
export async function setIdentityFile({ category, filename, content, instanceId = PROTO_INSTANCE_ID }) {
  await startThalamus();
  if (!mcpClient) return { ok: false, error: 'phylactery not connected' };
  await autoSnapshot(`identity_set_file ${category}/${filename}`);
  try {
    const result = await callTool('identity_set_file', { category, filename, content, instanceId }, { write: true, ownRefusals: true });
    if (result && result.ok === false) {
      console.error(`[thalamus] setIdentityFile rejected for ${category}/${filename}: ${result.error}`);
      return { ok: false, error: result.error ?? 'set_file failed' };
    }
    console.log(`[thalamus] setIdentityFile ${category}/${filename}`);
    return { ok: true, result };
  } catch (err) {
    console.error('[thalamus] setIdentityFile failed:', err.message);
    return { ok: false, error: err.message };
  }
}

// Remove one section from an identity file.
export async function deleteIdentitySection({ category, filename, section, occurrence, instanceId = PROTO_INSTANCE_ID }) {
  await startThalamus();
  if (!mcpClient) return { ok: false, error: 'phylactery not connected' };
  await autoSnapshot(`identity_delete_section ${category}/${filename}#${section}`);
  try {
    const result = await callTool('identity_delete_section', {
      category, filename, section, instanceId,
      ...(Number.isInteger(occurrence) ? { occurrence } : {}),
    }, { write: true, ownRefusals: true });
    if (result && result.ok === false) {
      console.error(`[thalamus] deleteIdentitySection rejected for ${category}/${filename} § ${section}: ${result.error}`);
      return { ok: false, error: result.error ?? 'delete_section failed', code: result.code ?? null,
        count: result.count ?? null, sections: result.sections ?? [] };
    }
    console.log(`[thalamus] deleteIdentitySection ${category}/${filename} § ${section}`);
    return { ok: true, chars: result?.chars ?? null, result };
  } catch (err) {
    console.error('[thalamus] deleteIdentitySection failed:', err.message);
    return { ok: false, error: err.message };
  }
}

export async function createGraphNode({ label, type, description, audience, instanceId = PROTO_INSTANCE_ID }) {
  await startThalamus();
  if (!mcpClient) return { ok: false, error: 'phylactery not connected' };
  try {
    const args = { instanceId };
    if (label       !== undefined) args.label       = label;
    if (description !== undefined) args.description = description;
    if (type        !== undefined) args.type        = type;
    if (audience    !== undefined) args.audience    = audience;
    const result = await callTool('graph_node_create', args, { write: true });
    console.log(`[thalamus] createGraphNode (${label ?? '?'})`);
    return { ok: true, result };
  } catch (err) {
    console.error('[thalamus] createGraphNode failed:', err.message);
    return { ok: false, error: err.message };
  }
}

export async function createGraphEdge({ fromId, toId, type, weight, instanceId = PROTO_INSTANCE_ID }) {
  await startThalamus();
  if (!mcpClient) return { ok: false, error: 'phylactery not connected' };
  try {
    const args = { fromId, toId, instanceId };
    if (type   !== undefined) args.type   = type;
    if (weight !== undefined) args.weight = weight;
    const result = await callTool('graph_edge_create', args, { write: true });
    console.log(`[thalamus] createGraphEdge ${fromId} -${type ?? '?'}-> ${toId}`);
    return { ok: true, result };
  } catch (err) {
    console.error('[thalamus] createGraphEdge failed:', err.message);
    return { ok: false, error: err.message };
  }
}

/**
 * Record a relationship by entity NAMES with resolve-or-create + edge dedup
 * (the graph_relate tool does it all in one round-trip in Phylactery). This is
 * what the memorization loop calls for each extracted relation, so the graph
 * populates itself without piling up duplicate nodes/edges. Degrades to a
 * no-op when Phylactery is down.
 */
export async function graphRelate({ fromLabel, fromType, toLabel, toType, type, weight, fromAudience, toAudience, edgeAudience, instanceId = PROTO_INSTANCE_ID }) {
  await startThalamus();
  if (!mcpClient) return { ok: false, error: 'phylactery not connected' };
  try {
    const args = { fromLabel, toLabel, type, instanceId };
    if (fromType !== undefined) args.fromType = fromType;
    if (toType   !== undefined) args.toType   = toType;
    if (weight   !== undefined) args.weight   = weight;
    // Per-endpoint audience tags (derived in code by the caller) only tag NEW
    // nodes/edges; an existing node is never re-tagged server-side.
    if (fromAudience  !== undefined) args.fromAudience  = fromAudience;
    if (toAudience    !== undefined) args.toAudience    = toAudience;
    if (edgeAudience  !== undefined) args.edgeAudience  = edgeAudience;
    const result = await callTool('graph_relate', args, { write: true });
    return { ok: true, result };
  } catch (err) {
    console.error('[thalamus] graphRelate failed:', err.message);
    return { ok: false, error: err.message };
  }
}

export async function updateGraphNode({ id, label, description, type, audience, instanceId = PROTO_INSTANCE_ID }) {
  await startThalamus();
  if (!mcpClient) return { ok: false, error: 'phylactery not connected' };
  await autoSnapshot(`graph_node_update ${id}`);
  try {
    const args = { id, instanceId };
    if (label       !== undefined) args.label       = label;
    if (description !== undefined) args.description = description;
    if (type        !== undefined) args.type        = type;
    if (audience    !== undefined) args.audience    = audience;
    const result = await callTool('graph_node_update', args, { write: true });
    console.log(`[thalamus] updateGraphNode ${id}`);
    return { ok: true, result };
  } catch (err) {
    console.error('[thalamus] updateGraphNode failed:', err.message);
    return { ok: false, error: err.message };
  }
}

export async function deleteGraphNode({ id }) {
  await startThalamus();
  if (!mcpClient) return { ok: false, error: 'phylactery not connected' };
  await autoSnapshot(`graph_node_delete ${id}`);
  try {
    // graph_node_delete takes only { id } (+ optional instanceId). It always
    // hard-deletes (node + edges); there is no `permanent` param — sending one
    // was a dead arg pydantic silently dropped.
    const result = await callTool('graph_node_delete', { id }, { write: true });
    console.log(`[thalamus] deleteGraphNode ${id}`);
    return { ok: true, result };
  } catch (err) {
    console.error('[thalamus] deleteGraphNode failed:', err.message);
    return { ok: false, error: err.message };
  }
}

export async function updateGraphEdge({ id, type, weight, instanceId = PROTO_INSTANCE_ID }) {
  await startThalamus();
  if (!mcpClient) return { ok: false, error: 'phylactery not connected' };
  await autoSnapshot(`graph_edge_update ${id}`);
  try {
    const args = { id, instanceId };
    if (type   !== undefined) args.type   = type;
    if (weight !== undefined) args.weight = weight;
    const result = await callTool('graph_edge_update', args, { write: true });
    console.log(`[thalamus] updateGraphEdge ${id}`);
    return { ok: true, result };
  } catch (err) {
    console.error('[thalamus] updateGraphEdge failed:', err.message);
    return { ok: false, error: err.message };
  }
}

export async function deleteGraphEdge({ id }) {
  await startThalamus();
  if (!mcpClient) return { ok: false, error: 'phylactery not connected' };
  await autoSnapshot(`graph_edge_delete ${id}`);
  try {
    const result = await callTool('graph_edge_delete', { id }, { write: true });
    console.log(`[thalamus] deleteGraphEdge ${id}`);
    return { ok: true, result };
  } catch (err) {
    console.error('[thalamus] deleteGraphEdge failed:', err.message);
    return { ok: false, error: err.message };
  }
}

// ── Snapshots (used by the Knowledge editor's safety-net UI) ────────────────

export async function createSnapshot() {
  await startThalamus();
  if (!mcpClient) return { ok: false, error: 'phylactery not connected' };
  try {
    const result = await callTool('snapshot_create', {}, { write: true });
    return { ok: true, result };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

export async function restoreSnapshot({ snapshotId }) {
  await startThalamus();
  if (!mcpClient) return { ok: false, error: 'phylactery not connected' };
  try {
    const result = await callTool('snapshot_restore', { snapshotId }, { write: true });
    return { ok: true, result };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}
