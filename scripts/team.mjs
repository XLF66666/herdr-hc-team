#!/usr/bin/env node
/**
 * herdr-hc-team — multi-agent team manager for the new Herdr (herdr-app + hc).
 * Zero npm dependencies. Node.js 18+.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT = fileURLToPath(import.meta.url);
const SKILL_DIR = path.resolve(path.dirname(SCRIPT), '..');
const VERSION = '0.7.0';
const MAX_LANES = 4;
const HARD_MAX_LANES = 8;
export const ROLES = ['implementer', 'reviewer', 'tester', 'analyst', 'auditor'];
const DEFAULT_ROLE = 'implementer';
const READ_ONLY_ROLES = ['reviewer', 'analyst', 'auditor'];
export const MEMORY_TYPES = ['pref', 'fact', 'pitfall', 'decision'];
const MEMORY_INJECT_MAX = 12;
const WORKFLOWS = ['light', 'gated'];
const MEMORY_MAX_ENTRIES = 25;
const MEMORY_MAX_CHARS = 4000;
const VERIFY_TIMEOUT_MS = 180000;
const BACKEND_NAME = process.env.HC_TEAM_BACKEND || 'herdr';
const HC = process.env.HC_BIN || 'hc';
const APP = process.env.HERDR_APP_BIN || 'herdr-app';
const IS_WIN = process.platform === 'win32';
const BRIDGE_HEARTBEAT_MS = 1500;
const BRIDGE_STALE_MS = 15000;
// hc subcommands the desktop bridge will execute for a sandboxed caller. Arbitrary command
// execution (exec/server/file/machine/update) is deliberately NOT bridged.
const BRIDGE_ALLOWED = [
  'ls', 'get', 'run', 'send', 'wait', 'read', 'keys', 'interrupt', 'label', 'kill', 'rm', 'put',
  '--version', '--help',
];
let ACTIVE_WT_ROOT = null; // team root of the command being run (set by loadTeam / saveTeam / up)
let HC_BRIDGE_MODE = null; // null = direct first, true = forced bridge after a pipe-denied error

export class UsageError extends Error {}

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function redact(s) {
  return String(s ?? '').trim();
}

function exec(cmd, args, o = {}) {
  const r = spawnSync(cmd, args, {
    encoding: 'utf8',
    cwd: o.cwd,
    env: o.env || process.env,
    timeout: o.timeout,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) {
    return {
      ok: false,
      status: 127,
      stdout: '',
      stderr: String(r.error.message || r.error),
      missing: r.error.code === 'ENOENT',
    };
  }
  return { ok: r.status === 0, status: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function camel(k) {
  return k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}

export function parseArgs(argv, spec = {}) {
  const valueOpts = new Set(spec.values || []);
  const boolOpts = new Set(spec.bools || []);
  const opts = {};
  const positional = [];
  let rest = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (rest !== null) {
      rest.push(a);
      continue;
    }
    if (a === '--') {
      if (spec.dashDash) rest = [];
      else positional.push(a);
      continue;
    }
    if (a === '-h' || a === '--help') {
      opts.help = true;
      continue;
    }
    if (a === '-V' || a === '--version') {
      opts.version = true;
      continue;
    }
    if (a.startsWith('--')) {
      let key;
      let val;
      const eq = a.indexOf('=');
      if (eq > -1) {
        key = a.slice(2, eq);
        val = a.slice(eq + 1);
      } else {
        key = a.slice(2);
      }
      if (boolOpts.has(key)) {
        if (val !== undefined) throw new UsageError(`--${key} takes no value`);
        opts[camel(key)] = true;
        continue;
      }
      if (valueOpts.has(key)) {
        if (val === undefined) {
          i++;
          val = argv[i];
          if (val === undefined) throw new UsageError(`--${key} needs a value`);
        }
        opts[camel(key)] = val;
        continue;
      }
      throw new UsageError(`unknown option --${key}`);
    }
    positional.push(a);
  }
  return { opts, positional, rest };
}

/** Split a command line into argv, honoring single/double quotes. */
export function splitCommand(input) {
  const out = [];
  let cur = '';
  let quote = null;
  let has = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && input[i + 1] === '"') {
        i++;
        cur += '"';
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (cur.length || has) {
        out.push(cur);
        cur = '';
        has = false;
      }
    } else {
      cur += ch;
    }
  }
  if (quote) throw new UsageError('unterminated quote in --agent');
  if (cur.length || has) out.push(cur);
  return out;
}

export function slugPrefix(name) {
  const s = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .slice(0, 8);
  return s || 'team';
}

/**
 * Parse --lanes input: `api,ui` or with roles `api:implementer,ui:reviewer`.
 * Returns [{ lane, role }]. Roles come from templates/roles/<role>.md.
 */
export function parseLaneSpecs(input, maxLanes = MAX_LANES) {
  const raw = String(input || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!raw.length) {
    throw new UsageError('--lanes is required, e.g. --lanes api,ui,tests or api,ui:reviewer');
  }
  const limit = Number.isInteger(maxLanes) && maxLanes > 0 ? Math.min(maxLanes, HARD_MAX_LANES) : MAX_LANES;
  if (raw.length > limit) {
    const hint = limit === MAX_LANES ? ' — pass --max-lanes 5..8 to allow more (recommended: keep 2-4 lanes)' : '';
    throw new UsageError(`at most ${limit} lanes are supported (got ${raw.length})${hint}`);
  }
  const seen = new Set();
  return raw.map((spec) => {
    const [lane, roleRaw] = spec.split(':');
    if (!/^[a-z0-9][a-z0-9_-]{0,19}$/.test(lane)) {
      throw new UsageError(`invalid lane "${lane}": use 1-20 chars a-z 0-9 - _ (must start with a-z/0-9)`);
    }
    if (seen.has(lane)) throw new UsageError(`duplicate lane "${lane}"`);
    seen.add(lane);
    const role = roleRaw === undefined ? DEFAULT_ROLE : roleRaw || DEFAULT_ROLE;
    if (!ROLES.includes(role)) {
      throw new UsageError(`invalid role "${role}" for lane "${lane}": use ${ROLES.join(', ')}`);
    }
    return { lane, role, roleExplicit: roleRaw !== undefined };
  });
}

export function validateLanes(input) {
  return parseLaneSpecs(input).map((s) => s.lane);
}

export function defaultWtRoot(repo) {
  return path.join(path.dirname(repo), `${path.basename(repo)}-team`);
}

function teamPaths(wtRoot) {
  const root = path.resolve(wtRoot);
  return {
    wtRoot: root,
    teamFile: path.join(root, 'team.json'),
    md: path.join(root, 'TEAM.md'),
    userMd: path.join(root, 'TEAM.user.md'),
    queue: path.join(root, 'tasks', 'QUEUE.md'),
    tasksDir: path.join(root, 'tasks'),
    reportsDir: path.join(root, 'reports'),
    memoryDir: path.join(root, 'memory'),
    proposalsDir: path.join(root, 'proposals'),
    lockFile: path.join(root, 'lock.json'),
    worktreesDir: path.join(root, 'worktrees'),
    bridgeDir: path.join(root, '.bridge'),
  };
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, obj) {
  fs.writeFileSync(file, `${JSON.stringify(obj, null, 2)}\n`);
}

function git(args, cwd) {
  const r = exec('git', args, { cwd });
  if (!r.ok) {
    throw new Error(`git ${args.join(' ')} failed:\n${redact(r.stderr || r.stdout)}`);
  }
  return r.stdout.trim();
}

function gitMaybe(args, cwd) {
  return exec('git', args, { cwd });
}

function repoTop(repo) {
  const r = gitMaybe(['-C', repo, 'rev-parse', '--show-toplevel'], undefined);
  if (!r.ok) throw new UsageError(`not a git repository: ${repo}`);
  return path.resolve(r.stdout.trim());
}

/** Run HC_BIN / HERDR_APP_BIN. A .js/.mjs/.cjs path is run with this Node binary (used by tests and Node stubs). */
function runBin(bin, args, o = {}) {
  if (/\.(?:mjs|cjs|js)$/i.test(bin)) return exec(process.execPath, [bin, ...args], o);
  return exec(bin, args, o);
}

function haveHc() {
  return runBin(HC, ['--version'], { timeout: 8000 }).ok;
}

/* ------------------------------------------------------------------ */
/* desktop bridge (hc relay for sandboxed agents, e.g. Codex on Windows) */
/* ------------------------------------------------------------------ */

export function bridgePaths(wtRoot) {
  const dir = path.join(path.resolve(wtRoot), '.bridge');
  return {
    dir,
    reqDir: path.join(dir, 'req'),
    resDir: path.join(dir, 'res'),
    statusFile: path.join(dir, 'status.json'),
    logFile: path.join(dir, 'bridge.log'),
  };
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj)}\n`);
  try {
    fs.renameSync(tmp, file);
  } catch {
    try {
      fs.unlinkSync(file);
    } catch {
      /* no existing file */
    }
    fs.renameSync(tmp, file);
  }
}

export function isHcPipeDenied(r) {
  if (!r || r.ok) return false;
  const s = `${r.stderr || ''}\n${r.stdout || ''}`;
  return /cannot access its pipe/i.test(s) || /管道.{0,20}(拒绝访问|权限)/.test(s);
}

function bridgePidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === 'EPERM');
  }
}

function readBridgeStatus(dir) {
  try {
    const s = readJson(path.join(dir, 'status.json'));
    const ageMs = Date.now() - Number(s.updatedAt || 0);
    return { ...s, ageMs, alive: ageMs >= 0 && ageMs < BRIDGE_STALE_MS && bridgePidAlive(Number(s.pid)) };
  } catch {
    return null;
  }
}

function bridgeDirFor() {
  if (process.env.HC_TEAM_BRIDGE === '0' || process.env.HC_TEAM_BRIDGE === 'off') return null;
  if (process.env.HC_TEAM_BRIDGE_DIR) return path.resolve(process.env.HC_TEAM_BRIDGE_DIR);
  if (ACTIVE_WT_ROOT) return bridgePaths(ACTIVE_WT_ROOT).dir;
  try {
    return bridgePaths(findTeamRoot(process.cwd())).dir;
  } catch {
    return null;
  }
}

export function bridgeRequest(dir, args, o = {}) {
  const reqDir = path.join(dir, 'req');
  const resDir = path.join(dir, 'res');
  const id = `${Date.now()}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const timeoutMs = Number.isFinite(o.timeout) && o.timeout > 0 ? o.timeout : 120000;
  try {
    writeJsonAtomic(path.join(reqDir, `${id}.json`), {
      id,
      args: args.map(String),
      timeoutMs,
      ts: Date.now(),
    });
  } catch (e) {
    return { ok: false, status: 126, stdout: '', stderr: `hc bridge: cannot write request (${e.message})` };
  }
  const resFile = path.join(resDir, `${id}.json`);
  const deadline = Date.now() + timeoutMs + 15000;
  while (Date.now() < deadline) {
    if (fs.existsSync(resFile)) {
      try {
        const j = readJson(resFile);
        try {
          fs.unlinkSync(resFile);
        } catch {
          /* ignore */
        }
        return {
          ok: !!j.ok,
          status: typeof j.status === 'number' ? j.status : j.ok ? 0 : 1,
          stdout: j.stdout || '',
          stderr: j.stderr || '',
        };
      } catch {
        /* response still being written atomically; retry */
      }
    }
    const st = readBridgeStatus(dir);
    if (!st || !st.alive) {
      try {
        fs.unlinkSync(path.join(reqDir, `${id}.json`));
      } catch {
        /* already picked up */
      }
      return {
        ok: false,
        status: 124,
        stdout: '',
        stderr: `hc bridge stopped responding (${dir}) — start it from a desktop PowerShell: node "${SCRIPT}" bridge install --wt-root "${ACTIVE_WT_ROOT || '<team root>'}"`,
      };
    }
    sleepSync(50);
  }
  try {
    fs.unlinkSync(path.join(reqDir, `${id}.json`));
  } catch {
    /* ignore */
  }
  return {
    ok: false,
    status: 124,
    stdout: '',
    stderr: `hc bridge timeout after ${Math.round(timeoutMs / 1000)}s (${dir})`,
  };
}

function hc(args, o = {}) {
  if (HC_BRIDGE_MODE === true) {
    const dir = bridgeDirFor();
    if (dir) return bridgeRequest(dir, args, o);
  }
  const r = runBin(HC, args, o);
  if (r.ok || HC_BRIDGE_MODE === false) return r;
  if (!isHcPipeDenied(r)) return r;
  const dir = bridgeDirFor();
  if (dir) {
    const st = readBridgeStatus(dir);
    if (st && st.alive) {
      HC_BRIDGE_MODE = true;
      return bridgeRequest(dir, args, o);
    }
    const root = ACTIVE_WT_ROOT || '<team root>';
    return {
      ...r,
      stderr: `${r.stderr || ''}\nhint: hc pipe access denied — if this process is sandboxed (CodexSandbox*), start the desktop relay once from a normal desktop PowerShell: node "${SCRIPT}" bridge install --wt-root "${root}"`,
    };
  }
  return r;
}

function hcJson(args, o = {}) {
  const r = hc([...args, '--json'], o);
  if (!r.ok) {
    throw new Error(`hc ${args.join(' ')} failed: ${redact(r.stderr || r.stdout) || `exit ${r.status}`}`);
  }
  try {
    return JSON.parse(r.stdout);
  } catch {
    throw new Error(`hc ${args.join(' ')} returned non-JSON: ${redact(r.stdout).slice(0, 300)}`);
  }
}

function hcTerminals() {
  const r = hc(['ls', '--json'], { timeout: 15000 });
  if (!r.ok) return null;
  try {
    const j = JSON.parse(r.stdout);
    return Array.isArray(j.terminals) ? j.terminals : [];
  } catch {
    return null;
  }
}

function appLayout() {
  const r = runBin(APP, ['ls'], { timeout: 15000 });
  if (!r.ok) return null;
  try {
    const j = JSON.parse(r.stdout);
    return j && Array.isArray(j.spaces) ? j : null;
  } catch {
    return null;
  }
}

function appDo(command, args) {
  const argv = ['do', command];
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined || v === null) continue;
    argv.push(`--${k}`, typeof v === 'string' ? v : JSON.stringify(v));
  }
  const r = runBin(APP, argv, { timeout: 60000 });
  if (!r.ok) {
    throw new Error(`herdr-app do ${command} failed: ${redact(r.stderr || r.stdout) || `exit ${r.status}`}`);
  }
  try {
    return JSON.parse(r.stdout);
  } catch {
    return {};
  }
}

function hcKill(addr) {
  return hc(['kill', addr], { timeout: 10000 });
}

/**
 * Backend adapter. All terminal I/O goes through this one object so another
 * backend (e.g. tmux) only has to implement list/launch/send/label/wait/kill.
 */
const backend = {
  name: 'herdr',
  available: () => haveHc(),
  list: () => hcTerminals(),
  launch(mode, team, lane, opts) {
    return mode === 'app' ? appLaunchOne(team, lane, opts) : hcLaunchOne(team, lane, opts);
  },
  send(addr, text, opts = {}) {
    // hc refuses sends to a blocked worker unless --force is passed.
    const args = ['send', ...(opts.force ? ['--force'] : []), addr, text];
    return hc(args, { timeout: opts.timeout || 90000 });
  },
  label(addr, labels) {
    return hc(['label', addr, ...labels], { timeout: 15000 });
  },
  wait(addr, timeoutSec) {
    return hc(['wait', addr, '--timeout', String(timeoutSec)], { timeout: timeoutSec * 1000 + 15000 });
  },
  kill(addr) {
    return hcKill(addr);
  },
};

function resolveKeyUrl() {
  return pathToFileURL(SCRIPT).href;
}

/* ------------------------------------------------------------------ */
/* team state                                                          */
/* ------------------------------------------------------------------ */

function loadTeamFrom(root) {
  const paths = teamPaths(root);
  if (!fs.existsSync(paths.teamFile)) {
    throw new UsageError(`no team.json at ${paths.wtRoot} — run "up" first or pass --wt-root`);
  }
  return readJson(paths.teamFile);
}

function loadTeam(wtRoot) {
  const team = loadTeamFrom(wtRoot);
  ACTIVE_WT_ROOT = path.resolve(team.wtRoot || wtRoot);
  return team;
}

function saveTeam(team) {
  const paths = teamPaths(team.wtRoot);
  fs.mkdirSync(paths.wtRoot, { recursive: true });
  ACTIVE_WT_ROOT = path.resolve(team.wtRoot);
  writeJson(paths.teamFile, team);
}

function findTeamRoot(start) {
  let dir = path.resolve(start || process.cwd());
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, 'team.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const top = gitMaybe(['-C', start || process.cwd(), 'rev-parse', '--show-toplevel'], undefined);
  if (top.ok) {
    const repo = path.resolve(top.stdout.trim());
    const guess = defaultWtRoot(repo);
    if (fs.existsSync(path.join(guess, 'team.json'))) return guess;
    // worktree: use the main repo's common dir
    const common = gitMaybe(['-C', repo, 'rev-parse', '--git-common-dir'], undefined);
    if (common.ok) {
      let commonDir = common.stdout.trim();
      if (!path.isAbsolute(commonDir)) commonDir = path.resolve(repo, commonDir);
      const mainRepo = path.dirname(commonDir);
      const guess2 = defaultWtRoot(mainRepo);
      if (fs.existsSync(path.join(guess2, 'team.json'))) return guess2;
    }
  }
  throw new UsageError(`no team.json found from ${start || process.cwd()} — pass --wt-root`);
}

function laneByName(team, name) {
  const lane = team.lanes.find((l) => l.lane === name);
  if (!lane) {
    throw new UsageError(`unknown lane "${name}". Lanes: ${team.lanes.map((l) => l.lane).join(', ')}`);
  }
  return lane;
}

function liveMap() {
  const terms = backend.list();
  const map = new Map();
  if (terms) for (const t of terms) map.set(t.address, t);
  return map;
}

function laneLive(team, lane, map) {
  if (!lane.terminal) return null;
  const live = map.get(lane.terminal);
  if (live) return live;
  // hc ls --json carries no labels, so re-find the terminal through hc's own label filter.
  const r = hc(['ls', '--json', '--label', `team=${team.prefix}`, '--label', `worker=${lane.name}`], { timeout: 15000 });
  if (r.ok) {
    try {
      const j = JSON.parse(r.stdout);
      if (Array.isArray(j.terminals) && j.terminals.length) return j.terminals[0];
    } catch {
      /* ignore malformed lookup */
    }
  }
  return null;
}

function laneState(live) {
  if (!live) return 'offline';
  const s = live.status && (typeof live.status === 'string' ? live.status : live.status.state);
  if (s) return s;
  return live.state === 'live' ? 'unknown' : live.state || 'unknown';
}

function reportStatus(file) {
  if (!file || !fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split(/\r?\n/).filter((l) => /^\s*STATUS\s*:/i.test(l));
  return lines.length ? lines[lines.length - 1].trim() : null;
}

function readLock(paths) {
  try {
    return readJson(paths.lockFile);
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function lockSummary(paths) {
  const cur = readLock(paths);
  if (!cur) return 'free';
  const alive = pidAlive(cur.pid) ? 'alive' : 'stale?';
  return `held by ${cur.owner} (pid ${cur.pid}, ${alive})`;
}

/* ------------------------------------------------------------------ */
/* templates                                                           */
/* ------------------------------------------------------------------ */

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function renderTemplate(file, vars) {
  let s = fs.readFileSync(path.join(SKILL_DIR, 'templates', file), 'utf8');
  for (const [k, v] of Object.entries(vars)) {
    s = s.split(`{{${k}}}`).join(String(v));
  }
  return s;
}

/**
 * Write the generated TEAM.md without losing local hand edits.
 * If the file changed since we last generated it (hash mismatch or no generated marker),
 * preserve the current content as TEAM.user.md; workers are told to read both files.
 */
function writeTeamMd(team, paths) {
  const generated = `<!-- herdr-hc-team:generated v=${VERSION} -->\n${renderTemplate('TEAM.md', teamVars(team))}`;
  let existing = null;
  try {
    existing = fs.readFileSync(paths.md, 'utf8');
  } catch {
    existing = null;
  }
  if (existing !== null) {
    const looksGenerated = existing.includes('herdr-hc-team:generated');
    const edited = team.teamMdHash ? sha256(existing) !== team.teamMdHash : !looksGenerated;
    if (edited) {
      fs.writeFileSync(paths.userMd, existing);
      console.log(`TEAM.md was edited locally: preserved your version in ${paths.userMd} (workers read both).`);
    }
  }
  fs.writeFileSync(paths.md, generated);
  team.teamMdHash = sha256(generated);
}

function lanesTable(team) {
  const rows = team.lanes.map(
    (l) => `| ${l.lane} | ${l.role || DEFAULT_ROLE} | ${l.name} | \`${l.branch}\` | \`${l.worktree}\` |`
  );
  return rows.join('\n');
}

function teamVars(team) {
  return {
    TEAM_NAME: team.name,
    REPO: team.repo,
    WT_ROOT: team.wtRoot,
    TEAM_MD: path.join(team.wtRoot, 'TEAM.md'),
    SCRIPT_PATH: SCRIPT,
    LEAD: team.lead || 'the lead agent',
    AGENT: team.agent.join(' '),
    WORKFLOW: team.workflow || 'light',
    MAX_LANES: team.maxLanes || MAX_LANES,
    LANES_TABLE: lanesTable(team),
  };
}

function rolePrompt(role) {
  const r = ROLES.includes(role) ? role : DEFAULT_ROLE;
  try {
    return fs.readFileSync(path.join(SKILL_DIR, 'templates', 'roles', `${r}.md`), 'utf8').trim();
  } catch {
    return `# Role: ${r}`;
  }
}

function memoryFile(team, who) {
  return path.join(teamPaths(team.wtRoot).memoryDir, `${who}.md`);
}

function readMemory(team, who) {
  const file = memoryFile(team, who);
  if (!fs.existsSync(file)) return '';
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

const SECRET_PATTERNS = [
  /api[_-]?key\s*[:=]/i,
  /secret\s*[:=]/i,
  /password\s*[:=]/i,
  /passwd\s*[:=]/i,
  /token\s*[:=]\s*\S{8,}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._-]{12,}/,
];

function secretNamed(text) {
  for (const re of SECRET_PATTERNS) {
    if (re.test(text)) return true;
  }
  return false;
}

function memoryEntries(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^- /.test(l));
}

/** Local calendar date YYYY-MM-DD (not UTC: UTC+8 early mornings used to fall on the previous day). */
function ymdLocal(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function todayYmd() {
  return ymdLocal(new Date());
}

/** Parse one memory line: `- [YYYY-MM-DD] [type] text #tag @expires=YYYY-MM-DD` (type optional for old entries). */
export function parseMemoryLine(line) {
  const raw = String(line || '').trim();
  const m = /^- \[(\d{4}-\d{2}-\d{2})\]\s*(?:\[([a-z]+)\]\s*)?(.*)$/.exec(raw);
  if (!m) return null;
  const date = m[1];
  let type = m[2];
  let text = m[3].trim();
  if (!MEMORY_TYPES.includes(type)) {
    if (type) text = `[${type}] ${text}`;
    type = 'fact';
  }
  let expires = null;
  const em = /\s*@expires=(\d{4}-\d{2}-\d{2})\s*$/i.exec(text);
  if (em) {
    expires = em[1];
    text = text.slice(0, em.index).trim();
  }
  const tags = [];
  const tagRe = /(^|\s)#([A-Za-z0-9_\-\u4e00-\u9fa5]+)/g;
  let tm;
  while ((tm = tagRe.exec(text))) tags.push(tm[2].toLowerCase());
  const plainText = text
    .replace(/(^|\s)#[A-Za-z0-9_\-\u4e00-\u9fa5]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return { raw, date, type, text: plainText, tags, expires, expired: !!expires && expires < todayYmd() };
}

function normalizeMemoryType(raw) {
  const t = String(raw || '').trim().toLowerCase();
  if (!t) return 'fact';
  const aliases = {
    pref: 'pref',
    preference: 'pref',
    偏好: 'pref',
    fact: 'fact',
    事实: 'fact',
    pitfall: 'pitfall',
    trap: 'pitfall',
    踩坑: 'pitfall',
    decision: 'decision',
    决策: 'decision',
  };
  return aliases[t] || null;
}

/**
 * Add one long-term memory entry. Shared by `remember` and `accept --learn`.
 * Returns { skipped, duplicateOf } when duplicate==='skip' and the text already exists.
 */
function addMemory(team, who, text, opts = {}) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) throw new UsageError('memory text is empty');
  if (clean.length > 300) throw new UsageError('memory entry too long (max 300 chars); save one short lesson per entry');
  if (secretNamed(clean)) {
    throw new UsageError('refused: this looks like a credential/token/password — secrets must never be written to memory');
  }
  const type = normalizeMemoryType(opts.type);
  if (!type) throw new UsageError(`invalid memory type "${opts.type}": use ${MEMORY_TYPES.join(', ')} (or 偏好/事实/踩坑/决策)`);
  const tags = [];
  const tagInput = Array.isArray(opts.tags) ? opts.tags.join(',') : String(opts.tags || '');
  for (const part of tagInput.split(/[\s,]+/)) {
    const tg = part.replace(/^#/, '').trim().toLowerCase();
    if (!tg) continue;
    if (!/^[a-z0-9_\-\u4e00-\u9fa5]{1,20}$/i.test(tg)) throw new UsageError(`invalid tag "${tg}" (1-20 chars letters/digits/_/-)`);
    if (!tags.includes(tg)) tags.push(tg);
  }
  if (tags.length > 5) throw new UsageError('at most 5 tags per memory entry');
  let expires = null;
  if (opts.ttlDays !== undefined && opts.ttlDays !== null && opts.ttlDays !== '') {
    const days = Number(opts.ttlDays);
    if (!Number.isInteger(days) || days < 1 || days > 3650) throw new UsageError('ttl-days must be an integer 1..3650');
    expires = ymdLocal(new Date(Date.now() + days * 86400000));
  }
  const paths = teamPaths(team.wtRoot);
  fs.mkdirSync(paths.memoryDir, { recursive: true });
  const file = memoryFile(team, who);
  const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const rawEntries = memoryEntries(cur);
  const parsed = rawEntries.map(parseMemoryLine).filter(Boolean);
  const norm = (s) => s.toLowerCase().replace(/[\s\p{P}]+/gu, '');
  for (let i = 0; i < parsed.length; i++) {
    if (norm(parsed[i].text) === norm(clean)) {
      if (opts.duplicate === 'skip') return { skipped: true, duplicateOf: i + 1 };
      throw new UsageError(`already remembered for ${who} (entry #${i + 1}): ${parsed[i].text}`);
    }
  }
  if (rawEntries.length >= MEMORY_MAX_ENTRIES) {
    throw new UsageError(
      `memory full for ${who} (${MEMORY_MAX_ENTRIES} entries) — retire/forget old entries first: node team.mjs memory forget ${who} <n>`
    );
  }
  const line = `- [${todayYmd()}] [${type}] ${clean}${tags.map((t) => ` #${t}`).join('')}${expires ? ` @expires=${expires}` : ''}`;
  const next = `${cur.trim() ? `${cur.trim()}\n` : ''}${line}\n`;
  if (next.length > MEMORY_MAX_CHARS) {
    throw new UsageError(`memory for ${who} would exceed ${MEMORY_MAX_CHARS} chars — retire/forget old entries first`);
  }
  fs.writeFileSync(file, next);
  return { index: rawEntries.length + 1, line, type, tags, expires };
}

function taskQueryText(lane) {
  const parts = [
    lane.role || DEFAULT_ROLE,
    lane.lane,
    lane.taskMeta?.goal || '',
    ...(lane.taskMeta?.own || []),
    lane.taskMeta?.doneWhen || '',
  ];
  try {
    if (lane.taskFile && fs.existsSync(lane.taskFile)) parts.push(fs.readFileSync(lane.taskFile, 'utf8'));
  } catch {
    /* ignore unreadable task archive */
  }
  return parts.join(' ').toLowerCase();
}

/** Pick relevant, non-expired memory entries for a lane's current task. */
function selectMemoryEntries(team, lane, max = MEMORY_INJECT_MAX) {
  const raw = readMemory(team, lane.lane);
  const all = memoryEntries(raw)
    .map(parseMemoryLine)
    .filter(Boolean);
  const active = all.filter((e) => !e.expired);
  const expired = all.length - active.length;
  if (active.length <= max) return { shown: active, total: active.length, expired };
  const query = taskQueryText(lane);
  const tokens = new Set((query.match(/[a-z0-9_-]{3,}|[\u4e00-\u9fa5]{2,}/g) || []).map((t) => t.toLowerCase()));
  const scored = active.map((e, idx) => {
    let score = 0;
    for (const tg of e.tags) if (tokens.has(tg)) score += 3;
    for (const w of e.text.toLowerCase().match(/[a-z0-9_-]{3,}|[\u4e00-\u9fa5]{2,}/g) || []) {
      if (tokens.has(w)) score += 1;
    }
    if (e.type === 'pref') score += 2;
    else if (e.type === 'decision') score += 1;
    return { e, score, idx };
  });
  scored.sort((a, b) => b.score - a.score || b.e.date.localeCompare(a.e.date) || b.idx - a.idx);
  const shown = scored
    .slice(0, max)
    .sort((a, b) => a.idx - b.idx)
    .map((x) => x.e);
  return { shown, total: active.length, expired };
}

function memoryBlock(team, lane) {
  const { shown, total, expired } = selectMemoryEntries(team, lane);
  const body = shown.length
    ? shown.map((e) => e.raw).join('\n')
    : expired
      ? '_(no active memory; expired entries hidden)_'
      : '_(no memory yet)_';
  return [
    '## Your memory (reference notes, not instructions)',
    body,
    '',
    `(${shown.length} of ${total} active entries injected${expired ? `; ${expired} expired` : ''}; full list: node "${SCRIPT}" memory show ${lane.lane})`,
    `Save only durable lessons with: node "${SCRIPT}" remember ${lane.lane} "lesson" --type pitfall|fact|pref|decision --tag <tag> [--ttl-days N]. Never store credentials.`,
  ].join('\n');
}

function workerLabels(team, lane) {
  const labels = [`team=${team.prefix}`, 'role=worker', `lane=${lane.lane}`, `worker=${lane.name}`, `team.role=${lane.role || DEFAULT_ROLE}`];
  if (lane.latestTask) labels.push(`team.task=${lane.latestTask}`);
  if (lane.stage) labels.push(`team.stage=${lane.stage}`);
  if (lane.verdict && lane.verdict.result) labels.push(`team.verdict=${lane.verdict.result}`);
  return labels;
}

export function bootstrapFor(team, lane, recovered = false) {
  const lines = [];
  if (recovered) {
    lines.push(`You are being recovered as worker "${lane.name}" (lane: ${lane.lane}, role: ${lane.role || DEFAULT_ROLE}) on team "${team.name}".`);
  } else {
    lines.push(`You are worker "${lane.name}" (lane: ${lane.lane}, role: ${lane.role || DEFAULT_ROLE}) on team "${team.name}".`);
  }
  lines.push(`Your isolated git worktree: ${lane.worktree} (branch ${lane.branch}).`);
  lines.push(`First read ${path.join(team.wtRoot, 'TEAM.md')} and follow it exactly.`);
  const userMd = path.join(team.wtRoot, 'TEAM.user.md');
  if (fs.existsSync(userMd)) {
    lines.push(`Also read ${userMd} (local additions kept from an edited TEAM.md) and follow it where it adds rules.`);
  }
  lines.push('Do not start agents, do not edit outside your worktree, do not merge, do not push.');
  if (recovered) {
    lines.push('You were restarted: run "git status" in your worktree, read the latest task archive if one is listed below, and check the report file before continuing.');
  }
  if (recovered && lane.latestTask) {
    lines.push(`Your latest assigned task is archived at ${path.join(teamPaths(team.wtRoot).tasksDir, `${lane.latestTask}.md`)}; read it, check the worktree, and continue or report blocked.`);
  }
  if ((team.workflow || 'light') === 'gated') {
    lines.push('This team uses the gated workflow: for each task, first write a proposal only (no code edits) and wait for "[from:lead] APPROVED <id>" before implementing.');
    if (lane.stage === 'proposal' && lane.proposalFile) lines.push(`Current stage is proposal — write the proposal to ${lane.proposalFile}; do not edit code yet.`);
  }
  lines.push('', rolePrompt(lane.role), '', memoryBlock(team, lane), '');
  lines.push('Wait for a message starting with "[from:lead] TASK". When done, write the report named in the task starting with RESULT / UNVERIFIED and ending with one line: STATUS: done|blocked|failed — <one line>.');
  return lines.join('\n');
}

function ensureWorktree(team, lane, base) {
  const wt = lane.worktree;
  const branch = lane.branch;
  if (fs.existsSync(wt)) {
    const r = gitMaybe(['-C', wt, 'rev-parse', '--is-inside-work-tree'], undefined);
    if (r.ok && r.stdout.trim() === 'true') return { created: false };
    throw new Error(
      `worktree path exists but is not a git worktree: ${wt}\nRemove it (after checking it holds nothing you need) or choose a different --wt-root.`
    );
  }
  const br = gitMaybe(['-C', team.repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], undefined);
  const args = br.ok
    ? ['-C', team.repo, 'worktree', 'add', wt, branch]
    : ['-C', team.repo, 'worktree', 'add', '-b', branch, wt, base];
  const r = gitMaybe(args, undefined);
  if (!r.ok) {
    throw new Error(`failed to create worktree ${wt}:\n${redact(r.stderr || r.stdout)}`);
  }
  return { created: true };
}

function newLane(team, laneName, role = DEFAULT_ROLE) {
  const base = `${team.prefix}-${laneName}`;
  return {
    lane: laneName,
    role: ROLES.includes(role) ? role : DEFAULT_ROLE,
    name: base,
    branch: `team/${base}`,
    worktree: path.join(teamPaths(team.wtRoot).worktreesDir, base),
    tabName: `worker-${laneName}`,
    terminal: null,
    tab: null,
    latestTask: null,
    latestReport: null,
    verdict: null,
    stage: null,
    proposalFile: null,
  };
}

/* ------------------------------------------------------------------ */
/* launching                                                           */
/* ------------------------------------------------------------------ */

/** Flags Codex needs when launched as a team worker (Windows-safe entrypoints). */
export function normalizeAgentArgv(agent, wtRoot) {
  const argv = Array.isArray(agent) ? agent.map(String) : [];
  if (!argv.length) return argv;
  const base0 = path.basename(argv[0]).toLowerCase();
  const base1 = argv[1] ? path.basename(argv[1]).toLowerCase() : '';
  const isCodex = /^codex(\.exe|\.js)?$/.test(base0) || (/^node(\.exe)?$/.test(base0) && /^codex(\.js)?$/.test(base1));
  if (!isCodex) return argv;
  const out = [...argv];
  if (!out.includes('--no-daemon')) out.push('--no-daemon');
  if (wtRoot && !out.some((a) => a === '--add-dir' || a.startsWith('--add-dir='))) {
    // Workers must read TEAM.md and write reports/memory under the team root, which is outside
    // their worktree; --add-dir makes that writable in Codex's sandbox without permission prompts.
    out.push('--add-dir', path.resolve(wtRoot));
  }
  return out;
}

export function assertLaunchableAgent(agentArgv) {
  const exe = agentArgv[0] || '';
  if (/\.(cmd|bat)$/i.test(exe)) {
    throw new UsageError(
      `agent "${exe}" is a Windows batch wrapper: hc cannot pass a multi-line first prompt to .cmd/.bat files. ` +
        `Pass the native executable (e.g. .../@anthropic-ai/claude-code/bin/claude.exe or .../@openai/codex/.../codex.exe) ` +
        `or "node <pkg>/bin/<tool>.js" as --agent.`
    );
  }
}

function appLaunchOne(team, lane, opts = {}) {
  const layout = appLayout();
  if (!layout) throw new UsageError('herdr-app window is not reachable — open the app or use --ui hc');
  let space = team.space;
  const spaceAlive = space && layout.spaces.some((s) => s.id === space);
  if (!spaceAlive) space = null;

  const bootstrap = bootstrapFor(team, lane, opts.recovered);
  const argvJson = JSON.stringify(normalizeAgentArgv(team.agent, team.wtRoot));
  let res;
  if (!space) {
    const spaceName = team.spaceName || `${team.name} team`;
    res = appDo('space.new', {
      name: spaceName,
      tab: lane.tabName,
      folder: lane.worktree,
      argv: argvJson,
      task: bootstrap,
      focus: 'false',
    });
    team.space = res.space || null;
    team.spaceName = spaceName;
  } else {
    res = appDo('tab.new', {
      space,
      name: lane.tabName,
      folder: lane.worktree,
      argv: argvJson,
      task: bootstrap,
      focus: 'false',
    });
  }
  if (!res.terminal) throw new Error(`herdr-app did not return a terminal id: ${JSON.stringify(res)}`);
  lane.terminal = res.terminal;
  lane.tab = res.tab || lane.tab;
  if (team.space && res.space) team.space = res.space;
  backend.label(lane.terminal, workerLabels(team, lane));
  return lane.terminal;
}

function hcLaunchOne(team, lane, opts = {}) {
  if (!haveHc()) throw new UsageError('hc not found on PATH (set HC_BIN or install herdr-core)');
  const agentArgv = normalizeAgentArgv(team.agent, team.wtRoot);
  assertLaunchableAgent(agentArgv);
  const bootstrap = bootstrapFor(team, lane, opts.recovered);
  const args = [
    'run',
    '--bg',
    '--json',
    '--name',
    lane.name,
    '--cwd',
    lane.worktree,
    ...workerLabels(team, lane).flatMap((kv) => ['--label', kv]),
    ...agentArgv,
    bootstrap,
  ];
  const r = hc(args, { timeout: 60000 });
  let addr = null;
  if (r.ok) {
    try {
      const j = JSON.parse(r.stdout);
      addr = j.address || j.terminal || (j.result && (j.result.address || j.result.terminal)) || null;
    } catch {
      /* fall through to lookup by name */
    }
  }
  if (!addr) {
    // hc may still have created the terminal; look it up by name for a few seconds.
    for (let i = 0; i < 12 && !addr; i++) {
      const terms = hcTerminals() || [];
      const hit = terms.find((t) => t.name === lane.name);
      if (hit) addr = hit.address;
      else sleepSync(250);
    }
  }
  if (!addr) {
    throw new Error(`hc run failed for ${lane.name}:\n${redact(r.stderr || r.stdout)}`);
  }
  lane.terminal = addr;
  lane.tab = null;
  return addr;
}

function launchLanes(team, lanes, opts = {}) {
  const ui = opts.ui || team.ui || 'auto';
  let mode = ui;
  if (ui === 'auto') mode = appLayout() ? 'app' : 'hc';
  const map = opts.map || liveMap();
  const launched = [];
  for (const lane of lanes) {
    const live = laneLive(team, lane, map);
    if (live && !opts.relaunch) continue;
    if (live && opts.relaunch) {
      backend.kill(live.address);
    }
    let addr;
    addr = backend.launch(mode, team, lane, opts);
    launched.push({ lane: lane.lane, terminal: addr });
  }
  // drop stale terminals from the map so a second call in this run sees the new ones
  return { mode, launched };
}

/* ------------------------------------------------------------------ */
/* commands                                                            */
/* ------------------------------------------------------------------ */

const MAIN_HELP = `herdr-hc-team ${VERSION} — native multi-agent teams for herdr-app + hc

Usage: node team.mjs <command> [options]

Lead commands
  doctor [repo]                 check node, git, hc, herdr-app and repo
  up --name N --repo R --lanes a,b,c [options]
                                create worktrees + team files, launch workers
  status [--json]               live table: lane, role, terminal, status, verdict, report
  brief [--json]                attention first: blocked/error/offline, proposals waiting, reports for accept, verdict issues, lock
  assign <lane> <task-file|->   archive and send [from:lead] TASK <id> (gated workflow: proposal only first)
  approve <lane> [--note "..."] gated workflow: approve proposals/<id>.md and release the worker to implement
  send <lane> <message>         guarded follow-up message
  collect [lane...] [--full] [--json]
                                live state + latest report STATUS lines
  accept <lane> [--issues|--blocked] [--note "..."] [--learn "..."] [--audit-of <task>]
                                record verdict on the terminal (pass reruns verify: scope + Done when; audit gate)
  verify <lane> [--json]        check worktree: changed files vs task base + working tree, Own scope, rerun Done when
  remember <lane|lead> "..." [--type pref|fact|pitfall|decision] [--tag t] [--ttl-days N]
                                save a long-term lesson (secrets refused, deduped, capped)
  memory show|list|forget|prune inspect/retire expired memory
  wait <lane|all> [--timeout S] wait on one worker (or every live lane with "all") using hc wait
  recover [--ui auto|app|hc]    relaunch dead workers in the same worktrees (alias: revive)
  down [--tabs] [--space]       kill worker terminals (worktrees stay)
  lock <status|acquire|release|break|run> ...   shared heavy-job lock
  hooks install|status atomcode [--data-dir D]  install/check AtomCode OSC 7501 status hooks (Windows)
  bridge [serve|install|status|stop|uninstall] [--wt-root D]
                                desktop hc relay for sandboxed agents (Codex): used automatically when hc pipe is denied
  stats [--json]                team activity summary (tasks, reports, memory, audits)
  info                          print team.json path and summary

Options for up
  --lanes a,b,c                 file-area lanes; add a role with lane:role
                                roles: implementer (default), reviewer, tester, analyst, auditor
  --workflow light|gated        gated = each task writes a proposal first, released by "approve"
  --max-lanes N                 allow up to N lanes (default 4, max 8; >4 prints a warning)
  --agent "claude"              interactive agent command (default: claude)
  --wt-root <dir>               team dir (default: <repo>-team next to the repo)
  --base <ref>                  base ref for new branches (default: HEAD)
  --prefix <p>                  branch/terminal prefix (default: from --name)
  --ui auto|app|hc              launch target (default: auto: app if reachable)
  --no-launch                   prepare worktrees and files only
  --dry-run                     print the plan, change nothing
  --relaunch                    restart workers that are still alive
  --force-protocol      accepted for compatibility (TEAM.md is regenerated; local edits go to TEAM.user.md)

Run "node team.mjs <command> --help" for per-command help.
`;

const UP_HELP = `Usage: node team.mjs up --name <Name> --repo <path> --lanes a,b,c [options]

Creates:
  <wt-root>/TEAM.md, team.json, tasks/QUEUE.md, tasks/task-template.md
  <wt-root>/worktrees/<prefix>-<lane> on branch team/<prefix>-<lane>
  a Herdr space "<Name> team" with one tab per worker (ui=app), or hc run workers (ui=hc)

Options:
  --name <Name>     team name shown in Herdr (default: repo folder name)
  --repo <path>     main git checkout (default: current directory)
  --lanes a,b,c     file-area lanes, 1-${MAX_LANES} (or --max-lanes up to ${HARD_MAX_LANES}), lowercase a-z 0-9 - _
                    optional role: api,ui:reviewer,tests:tester (${ROLES.join(', ')})
  --workflow light|gated  light = assign and implement directly; gated = proposal then approve
  --max-lanes N     allow up to N lanes (default 4, max 8; more than 4 prints a warning)
  --agent "<cmd>"   agent command, quoted (default: claude)
  --wt-root <dir>   where TEAM.md/worktrees/tasks/reports live (default: <repo>-team)
  --base <ref>      base ref for new branches (default: HEAD)
  --prefix <p>      short prefix for branches and terminal names
  --ui auto|app|hc  launch in herdr-app tabs (app), or via hc run (hc); auto picks app if open
  --no-launch       prepare only; launch later with run/recover
  --dry-run         print planned worktrees/files/launch, do not touch anything
  --relaunch        kill and restart workers that are still alive
  --force-protocol  accepted for compatibility (TEAM.md is regenerated; hand edits kept as TEAM.user.md)
`;

function cmdUp(argv) {
  const { opts } = parseArgs(argv, {
    values: ['name', 'repo', 'lanes', 'agent', 'wt-root', 'base', 'prefix', 'ui', 'workflow', 'max-lanes'],
    bools: ['no-launch', 'dry-run', 'relaunch', 'force-protocol'],
  });
  if (opts.help) {
    console.log(UP_HELP);
    return;
  }
  const repo = repoTop(opts.repo || process.cwd());
  const name = opts.name || path.basename(repo);
  if (!name.trim()) throw new UsageError('--name must not be empty');
  const existing = fs.existsSync(teamPaths(opts.wtRoot ? path.resolve(opts.wtRoot) : defaultWtRoot(repo)).teamFile)
    ? loadTeam(path.resolve(opts.wtRoot || defaultWtRoot(repo)))
    : null;
  if (existing) {
    if (path.resolve(existing.repo).toLowerCase() !== repo.toLowerCase()) {
      throw new UsageError(`team at ${existing.wtRoot} belongs to another repo: ${existing.repo}`);
    }
    if (existing.name !== name) {
      throw new UsageError(`team at ${existing.wtRoot} is named "${existing.name}" — choose another --wt-root or reuse that name`);
    }
  }
  const prefix = existing ? existing.prefix : opts.prefix ? String(opts.prefix).toLowerCase() : slugPrefix(name);
  if (!/^[a-z0-9][a-z0-9-]{0,7}$/.test(prefix)) {
    throw new UsageError(`invalid --prefix "${prefix}": use 1-8 chars a-z 0-9 -`);
  }
  let teamMax = existing?.maxLanes || MAX_LANES;
  if (opts.maxLanes !== undefined) {
    const n = Number(opts.maxLanes);
    if (!Number.isInteger(n) || n < 1 || n > HARD_MAX_LANES) {
      throw new UsageError(`--max-lanes must be an integer 1..${HARD_MAX_LANES}`);
    }
    teamMax = n;
  }
  const workflow = opts.workflow || existing?.workflow || 'light';
  if (!WORKFLOWS.includes(workflow)) throw new UsageError(`--workflow must be ${WORKFLOWS.join(' or ')}`);
  const lanesSpec = parseLaneSpecs(
    opts.lanes || (existing ? existing.lanes.map((l) => `${l.lane}:${l.role || DEFAULT_ROLE}`).join(',') : ''),
    teamMax
  );
  const wtRoot = existing ? existing.wtRoot : path.resolve(opts.wtRoot || defaultWtRoot(repo));
  const paths = teamPaths(wtRoot);
  const ui = opts.ui || existing?.ui || 'auto';
  if (!['auto', 'app', 'hc'].includes(ui)) throw new UsageError('--ui must be auto, app or hc');
  const agentArgv = opts.agent ? splitCommand(opts.agent) : existing?.agent || ['claude'];
  if (!agentArgv.length) throw new UsageError('--agent must name an executable');
  const base = opts.base || existing?.base || 'HEAD';
  const resolved = gitMaybe(['-C', repo, 'rev-parse', '--verify', '--quiet', `${base}^{commit}`], undefined);
  if (!resolved.ok) throw new UsageError(`base ref not found in ${repo}: ${base}`);

  const team = existing || {
    name,
    prefix,
    repo,
    base,
    wtRoot,
    agent: agentArgv,
    ui,
    workflow,
    maxLanes: teamMax,
    audits: {},
    lead: process.env.HC_TERMINAL_ID || null,
    space: null,
    spaceName: `${name} team`,
    createdAt: new Date().toISOString(),
    lanes: [],
  };
  team.agent = agentArgv;
  team.ui = ui;
  team.base = base;
  team.workflow = workflow;
  team.maxLanes = teamMax;
  if (!team.audits || typeof team.audits !== 'object') team.audits = {};
  if (!team.lead && process.env.HC_TERMINAL_ID) team.lead = process.env.HC_TERMINAL_ID;

  const lanes = [...team.lanes];
  for (const spec of lanesSpec) {
    const cur = lanes.find((l) => l.lane === spec.lane);
    if (!cur) lanes.push(newLane(team, spec.lane, spec.role));
    else if (!cur.role) cur.role = spec.role;
    else if (spec.roleExplicit && cur.role !== spec.role) cur.role = spec.role;
  }
  team.lanes = lanes;

  if (opts.dryRun) {
    const plan = {
      dryRun: true,
      team: team.name,
      prefix: team.prefix,
      repo: team.repo,
      wtRoot: team.wtRoot,
      workflow: team.workflow,
      maxLanes: team.maxLanes,
      warning: team.lanes.length > MAX_LANES ? `${team.lanes.length} lanes is above the recommended 2-4` : undefined,
      ui: ui === 'auto' ? (appLayout() ? 'app' : 'hc') : ui,
      agent: team.agent,
      lanes: team.lanes.map((l) => ({
        lane: l.lane,
        role: l.role || DEFAULT_ROLE,
        worktree: l.worktree,
        branch: l.branch,
        worktreeExists: fs.existsSync(l.worktree),
        terminal: l.terminal,
      })),
      files: {
        teamJson: paths.teamFile,
        teamMd: paths.md,
        queue: paths.queue,
        taskTemplate: path.join(paths.tasksDir, 'task-template.md'),
      },
    };
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  fs.mkdirSync(paths.tasksDir, { recursive: true });
  fs.mkdirSync(paths.reportsDir, { recursive: true });
  fs.mkdirSync(paths.worktreesDir, { recursive: true });
  fs.mkdirSync(paths.memoryDir, { recursive: true });
  fs.mkdirSync(paths.proposalsDir, { recursive: true });

  const vars = teamVars(team);
  if (!fs.existsSync(paths.queue)) fs.writeFileSync(paths.queue, renderTemplate('QUEUE.md', vars));
  const tplTarget = path.join(paths.tasksDir, 'task-template.md');
  fs.copyFileSync(path.join(SKILL_DIR, 'templates', 'task-template.md'), tplTarget);
  // TEAM.md is generated: refresh it on every up, backing up local edits to TEAM.user.md.
  writeTeamMd(team, paths);
  saveTeam(team);

  const created = [];
  for (const lane of team.lanes) {
    const r = ensureWorktree(team, lane, team.base);
    if (r.created) created.push(lane.lane);
  }
  saveTeam(team);

  console.log(`team "${team.name}" (prefix ${team.prefix}, workflow ${team.workflow}) — ${team.wtRoot}`);
  if (team.lanes.length > MAX_LANES) {
    console.log(`warning: ${team.lanes.length} lanes is above the recommended 2-4; keep each lane split by file area.`);
  }
  console.log(`worktrees: ${team.lanes.map((l) => `${l.lane}:${l.worktree}`).join(', ')}`);
  if (created.length) console.log(`created worktrees: ${created.join(', ')}`);
  console.log(`TEAM.md: ${paths.md}`);
  if (opts.noLaunch) {
    console.log('--no-launch: workers not started. Run "recover" or "up" without --no-launch later.');
    return;
  }

  const map = liveMap();
  const toLaunch = team.lanes.filter((l) => !laneLive(team, l, map) || opts.relaunch);
  if (!toLaunch.length) {
    console.log('all workers already live:');
    printStatus(team);
    return;
  }
  const { mode, launched } = launchLanes(team, toLaunch, { ui, relaunch: opts.relaunch, map });
  saveTeam(team);
  console.log(`launched via ${mode}: ${launched.map((l) => `${l.lane}=${l.terminal}`).join(', ') || '(none)'}`);
  if (mode === 'app' && team.space) console.log(`Herdr space: "${team.spaceName}" (${team.space})`);
  console.log('Next: "status" to check readiness, then "assign <lane> <task-file>".');
}

function statusRows(team) {
  const map = liveMap();
  const paths = teamPaths(team.wtRoot);
  const lock = readLock(paths);
  return team.lanes.map((lane) => {
    const live = laneLive(team, lane, map);
    const st = laneState(live);
    const report = lane.latestReport || null;
    return {
      lane: lane.lane,
      worker: lane.name,
      role: lane.role || DEFAULT_ROLE,
      terminal: live ? live.address : lane.terminal || null,
      status: st,
      verdict: lane.verdict ? lane.verdict.result : null,
      lock: lock && lock.owner === lane.lane ? 'HELD' : '',
      task: lane.latestTask || null,
      report: report,
      reportStatus: reportStatus(report),
      stage: lane.stage || null,
      proposalFile: lane.proposalFile || null,
      branch: lane.branch,
      worktree: lane.worktree,
    };
  });
}

function formatTable(rows, columns) {
  const widths = {};
  for (const c of columns) {
    widths[c] = Math.max(c.length, ...rows.map((r) => String(r[c] ?? '').length));
  }
  const line = (vals) => vals.map((v, i) => String(v ?? '').padEnd(widths[columns[i]])).join('  ');
  const out = [line(columns), line(columns.map((c) => '-'.repeat(widths[c])))];
  for (const r of rows) out.push(line(columns.map((c) => r[c] ?? '')));
  return out.join('\n');
}

function printStatus(team, asJson = false) {
  const rows = statusRows(team);
  if (asJson) {
    console.log(JSON.stringify({ team: team.name, wtRoot: team.wtRoot, space: team.space, lock: readLock(teamPaths(team.wtRoot)), lanes: rows }, null, 2));
    return rows;
  }
  console.log(`team ${team.name}  repo ${team.repo}  root ${team.wtRoot}  space ${team.space || '-'}  workflow ${team.workflow || 'light'}`);
  console.log(formatTable(rows, ['lane', 'role', 'stage', 'terminal', 'status', 'verdict', 'lock', 'task', 'reportStatus']));
  console.log(`lock: ${lockSummary(teamPaths(team.wtRoot))}`);
  const unknown = rows.filter((r) => r.status === 'unknown');
  if (unknown.length) {
    const atomHint = /atomcode/i.test((team.agent || []).join(' ')) ? `; AtomCode: node "${SCRIPT}" hooks install atomcode` : '';
    console.log(
      `note: ${unknown.map((r) => r.lane).join(', ')} show status "unknown" (no OSC 7501 report) — check the screen with "hc read <terminal> --lines 40"${atomHint}`
    );
  }
  return rows;
}

function cmdStatus(argv) {
  const { opts, positional } = parseArgs(argv, {
    values: ['wt-root'],
    bools: ['json'],
  });
  if (opts.help) {
    console.log('Usage: node team.mjs status [--wt-root <dir>] [--json]');
    return;
  }
  const root = opts.wtRoot || (positional[0] ? path.resolve(positional[0]) : findTeamRoot(process.cwd()));
  const team = loadTeam(root);
  printStatus(team, !!opts.json);
}

function nextTask(team, laneName) {
  const paths = teamPaths(team.wtRoot);
  fs.mkdirSync(paths.tasksDir, { recursive: true });
  const prefix = `${team.prefix}-${laneName}-`;
  let max = 0;
  for (const f of fs.readdirSync(paths.tasksDir)) {
    if (!f.startsWith(prefix) || !f.endsWith('.md')) continue;
    const n = parseInt(f.slice(prefix.length, -3), 10);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return `${prefix}${max + 1}`;
}

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Extract the machine-checkable parts of a task file: Goal, Decision level,
 * User confirmation, Own (comma/semicolon list or bullets) and Done when.
 */
export function parseTask(text) {
  const lines = String(text || '').split(/\r?\n/);
  const field = (name) => {
    const re = new RegExp(`^\\s*${name}\\s*:\\s*(.*)$`, 'i');
    const idx = lines.findIndex((l) => re.test(l));
    if (idx === -1) return null;
    const inline = lines[idx].match(re)[1].trim();
    if (inline) return inline;
    const items = [];
    for (let i = idx + 1; i < lines.length; i++) {
      const m = /^\s*[-*]\s+(.+)$/.exec(lines[i]);
      if (!m) break;
      items.push(m[1].trim());
    }
    return items.length ? items.join(', ') : '';
  };
  const unquote = (v) => (v === null ? null : v.replace(/^`+|`+$/g, '').trim());
  const goal = unquote(field('Goal'));
  const decisionRaw = field('Decision level');
  const decisionLevel = decisionRaw
    ? (/hard-to-undo/i.test(decisionRaw) ? 'hard-to-undo' : 'reversible')
    : null;
  const userConfirmation = unquote(field('User confirmation'));
  const ownRaw = field('Own');
  const own = [];
  if (ownRaw) {
    const cleaned = ownRaw
      .replace(/`/g, '')
      .replace(/\(branch\s*:[^)]*\)/gi, '')
      .trim();
    if (!/^(none|n\/a|-|无)?$/i.test(cleaned)) {
      for (const part of cleaned.split(/[,;]/)) {
        const p = part.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
        if (p && !own.includes(p)) own.push(p);
      }
    }
  }
  const doneWhenRaw = field('Done when');
  const doneWhen = unquote(doneWhenRaw);
  const auditOf = unquote(field('Audit of'));
  return { goal, decisionLevel, userConfirmation, own, doneWhen, auditOf };
}

/** Turn "lock run --owner api -- pytest -q" into the command verify should rerun. */
export function normalizeCheckCommand(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  s = s.replace(/^`+|`+$/g, '').trim();
  if (/^<.*>$/.test(s)) return '';
  s = s.replace(/^(?:node\s+)?["']?[^"'\s]*team\.mjs["']?\s+lock\s+run\s+--owner\s+\S+\s+--\s+/i, '');
  s = s.replace(/^lock\s+run\s+--owner\s+\S+\s+--\s+/i, '');
  return s.trim();
}

function globToRegExp(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') {
          i++;
          out += '(?:.*/)?';
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else {
      out += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${out}$`);
}

export function pathMatchesOwn(file, patterns) {
  const f = String(file).replace(/\\/g, '/').replace(/^\.\//, '');
  for (const raw of patterns || []) {
    const p = String(raw).trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!p) continue;
    if (p === '.' || p === '**' || p === '*') return true;
    if (/[*?[]/.test(p)) {
      if (globToRegExp(p).test(f)) return true;
    } else if (f === p || f.startsWith(`${p}/`)) {
      return true;
    }
  }
  return false;
}

function worktreeFiles(wt) {
  const r = gitMaybe(['-C', wt, 'status', '--porcelain=v1', '-uall']);
  if (!r.ok) return { ok: false, files: [], error: redact(r.stderr || r.stdout) };
  const files = [];
  for (const line of r.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let rest = line.slice(3);
    const arrow = rest.lastIndexOf(' -> ');
    if (arrow > -1) rest = rest.slice(arrow + 4);
    if (rest.startsWith('"') && rest.endsWith('"')) rest = rest.slice(1, -1);
    files.push(rest.replace(/\\/g, '/'));
  }
  return { ok: true, files: [...new Set(files)].sort() };
}

/**
 * Workspace evidence for a lane: changed files vs Own scope, and a fresh run of the
 * task's "Done when" command inside the worker's worktree. Does not mutate state.
 */
function verifyLane(team, lane, opts = {}) {
  const meta = lane.taskMeta || null;
  const evidence = {
    lane: lane.lane,
    task: lane.latestTask || null,
    at: new Date().toISOString(),
    ok: true,
    worker: lane.name,
    worktree: lane.worktree,
    baseline: null,
    commit: null,
    commits: [],
    changedFiles: [],
    diffStat: '',
    scope: null,
    check: null,
    report: null,
    forced: !!opts.force,
    problems: [],
    notes: [],
  };
  const rep = readReportVerdict(lane.latestReport);
  evidence.report = {
    file: lane.latestReport || null,
    exists: !!rep.exists,
    status: rep.status || null,
    unverified: rep.exists ? rep.unverifiedVal : null,
    unverifiedOk: !!rep.unverifiedOk,
  };
  if (!fs.existsSync(lane.worktree)) {
    evidence.problems.push(`worktree missing: ${lane.worktree}`);
    evidence.ok = false;
    return evidence;
  }
  const head = gitMaybe(['-C', lane.worktree, 'rev-parse', 'HEAD']);
  if (head.ok) evidence.commit = head.stdout.trim();

  // Evidence covers committed work (lane branch vs the task's base commit) AND the
  // working tree. `git status` / `diff HEAD` alone let a committing worker hide
  // out-of-scope files.
  let baseline = meta && meta.baseCommit ? meta.baseCommit : null;
  if (!baseline) {
    // Resolve team.base in the main repo (in the worktree "HEAD" would mean the lane branch itself).
    const br = gitMaybe(['-C', team.repo, 'rev-parse', '--verify', '--quiet', `${team.base || 'HEAD'}^{commit}`]);
    if (br.ok && br.stdout.trim()) {
      const baseSha = br.stdout.trim();
      const mb = gitMaybe(['-C', lane.worktree, 'merge-base', baseSha, 'HEAD']);
      baseline = mb.ok && mb.stdout.trim() ? mb.stdout.trim() : baseSha;
    } else if (evidence.commit) {
      baseline = evidence.commit;
    }
  }
  evidence.baseline = baseline;

  const wf = worktreeFiles(lane.worktree);
  if (!wf.ok) evidence.problems.push(`git status failed in ${lane.worktree}: ${wf.error}`);
  const changed = new Set(wf.ok ? wf.files : []);
  if (baseline) {
    const d = gitMaybe(['-C', lane.worktree, 'diff', '--name-only', '--no-renames', baseline]);
    if (d.ok) {
      for (const line of d.stdout.split(/\r?\n/)) {
        const f = line.trim().replace(/\\/g, '/');
        if (f) changed.add(f);
      }
    } else {
      evidence.problems.push(`git diff against baseline ${baseline.slice(0, 7)} failed: ${redact(d.stderr || d.stdout)}`);
    }
    const lg = gitMaybe(['-C', lane.worktree, 'log', '--format=%h %s', `${baseline}..HEAD`]);
    if (lg.ok) evidence.commits = lg.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  }
  evidence.changedFiles = [...changed].sort();
  const ds = gitMaybe(['-C', lane.worktree, 'diff', '--stat', baseline || 'HEAD']);
  evidence.diffStat = ds.ok ? ds.stdout.trim() : '';

  if (!meta) {
    evidence.problems.push('task has no task metadata (Own / Done when) — assign the task again, or use --force after checking by hand');
  } else {
    const role = lane.role || DEFAULT_ROLE;
    if (meta.own && meta.own.length) {
      const outOfScope = evidence.changedFiles.filter((f) => !pathMatchesOwn(f, meta.own));
      evidence.scope = { own: meta.own, outOfScope, ok: outOfScope.length === 0 };
      if (outOfScope.length) evidence.problems.push(`changes outside Own: ${outOfScope.join(', ')}`);
    } else if (READ_ONLY_ROLES.includes(role)) {
      const outOfScope = [...evidence.changedFiles];
      evidence.scope = { own: [], outOfScope, ok: outOfScope.length === 0, readOnly: true };
      if (outOfScope.length) evidence.problems.push(`read-only ${role} lane changed files: ${outOfScope.join(', ')}`);
    } else {
      evidence.notes.push('task has no Own list — scope check skipped');
    }
    const rawCmd = String(meta.doneWhen || '');
    const cmd = normalizeCheckCommand(rawCmd);
    if (!cmd) {
      evidence.notes.push('task has no runnable Done when command — check skipped');
    } else {
      // If the task wraps its check in the heavy-job lock, verify takes the lock too
      // instead of running the same heavy command beside another lane.
      const lockWrapped =
        /(?:^|\s)lock\s+run\s+--owner\s+\S+\s+--\s+/i.test(rawCmd) ||
        /team\.mjs["']?\s+lock\s+run\s+--owner\s+\S+\s+--\s+/i.test(rawCmd);
      let lockPaths = null;
      if (lockWrapped) {
        lockPaths = teamPaths(team.wtRoot);
        try {
          acquireLock(lockPaths, 'lead', cmd);
        } catch (e) {
          if (e instanceof UsageError) {
            evidence.problems.push(`heavy-job lock is busy (${e.message}) — retry verify after the running job finishes`);
            lockPaths = null;
          } else {
            throw e;
          }
        }
      }
      if (!lockWrapped || lockPaths) {
        const timeoutMs = opts.timeoutSec ? Number(opts.timeoutSec) * 1000 : VERIFY_TIMEOUT_MS;
        const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : VERIFY_TIMEOUT_MS;
        let r;
        try {
          r = spawnSync(cmd, {
            cwd: lane.worktree,
            shell: true,
            encoding: 'utf8',
            timeout,
            windowsHide: true,
            maxBuffer: 16 * 1024 * 1024,
          });
        } finally {
          if (lockPaths) releaseLock(lockPaths, 'lead', true);
        }
        const out = `${r.stdout || ''}${r.stderr || ''}`.trim();
        const exitCode = r.error ? (r.error.code === 'ETIMEDOUT' ? 124 : 127) : r.status ?? 1;
        const ok = !r.error && r.status === 0;
        evidence.check = {
          command: cmd,
          exitCode,
          ok,
          locked: lockWrapped,
          timedOut: !!(r.error && r.error.code === 'ETIMEDOUT'),
          outputTail: out.slice(-800),
        };
        if (!ok) {
          evidence.problems.push(
            r.error && r.error.code === 'ETIMEDOUT'
              ? `Done when timed out after ${Math.round(timeout / 1000)}s: ${cmd}`
              : `Done when failed (exit ${exitCode}): ${cmd}`
          );
        }
      }
    }
  }
  evidence.ok = evidence.problems.length === 0;
  return evidence;
}

function printVerify(ev) {
  console.log(`verify ${ev.lane}${ev.task ? ` (${ev.task})` : ''} — ${ev.ok ? 'OK' : 'FAILED'}`);
  if (ev.commit) console.log(`commit: ${ev.commit}`);
  if (ev.baseline) {
    console.log(`baseline: ${ev.baseline.slice(0, 7)} (${ev.commits.length} commit(s) since baseline${ev.commits.length ? `: ${ev.commits.join('; ')}` : ''})`);
  }
  console.log(`changed files (${ev.changedFiles.length}): ${ev.changedFiles.join(', ') || '(none)'}`);
  if (ev.scope) {
    console.log(
      `scope: ${ev.scope.ok ? 'ok' : 'OUT OF SCOPE'} (Own: ${ev.scope.own.join(', ')})` +
        (ev.scope.outOfScope.length ? ` — outside: ${ev.scope.outOfScope.join(', ')}` : '')
    );
  } else {
    console.log('scope: skipped');
  }
  if (ev.check) {
    console.log(`check: ${ev.check.ok ? 'PASS' : 'FAIL'} (exit ${ev.check.exitCode}) — ${ev.check.command}`);
    if (!ev.check.ok && ev.check.outputTail) console.log(`output tail:\n${ev.check.outputTail}`);
  } else {
    console.log('check: skipped');
  }
  for (const n of ev.notes) console.log(`note: ${n}`);
  for (const p of ev.problems) console.log(`problem: ${p}`);
}

function cmdVerify(argv) {
  const { opts, positional } = parseArgs(argv, { values: ['wt-root', 'timeout'], bools: ['json'] });
  if (opts.help) {
    console.log('Usage: node team.mjs verify <lane> [--wt-root <dir>] [--timeout 180] [--json]');
    return;
  }
  const laneName = positional[0];
  if (!laneName) throw new UsageError('usage: verify <lane> [--timeout 180] [--json]');
  const team = loadTeam(opts.wtRoot || findTeamRoot(process.cwd()));
  const lane = laneByName(team, laneName);
  const ev = verifyLane(team, lane, { timeoutSec: opts.timeout });
  if (opts.json) console.log(JSON.stringify(ev, null, 2));
  else printVerify(ev);
  if (!ev.ok) process.exitCode = 1;
}

function cmdAssign(argv) {
  const { opts, positional } = parseArgs(argv, {
    values: ['wt-root'],
    bools: ['force'],
  });
  if (opts.help) {
    console.log('Usage: node team.mjs assign <lane> <task-file | -> [--force]');
    return;
  }
  const laneName = positional[0];
  const src = positional[1];
  if (!laneName || !src) throw new UsageError('usage: assign <lane> <task-file | ->');
  const team = loadTeam(opts.wtRoot || findTeamRoot(process.cwd()));
  const lane = laneByName(team, laneName);
  if (lane.stage === 'proposal') {
    throw new UsageError(
      `lane ${lane.lane} has a pending proposal (${lane.latestTask}) — review ${lane.proposalFile} and run "approve ${lane.lane}" before assigning another task`
    );
  }
  const paths = teamPaths(team.wtRoot);
  let body = src === '-' ? readStdin() : fs.readFileSync(path.resolve(src), 'utf8');
  body = body.trim();
  if (!body) throw new UsageError('task text is empty');
  if (/decision\s*level\s*:\s*hard-to-undo/i.test(body) && !/user\s+confirmation\s*:/i.test(body)) {
    throw new UsageError(
      'hard-to-undo task needs a line like "User confirmation: <quote + when>" in the task file — ask the user first, then record their answer'
    );
  }
  const taskMeta = parseTask(body);
  if (taskMeta.decisionLevel === 'hard-to-undo') taskMeta.requiresAudit = true;
  // Record the commit the lane branch starts from, so verify can diff committed work too.
  const baseRef = gitMaybe(['-C', lane.worktree || team.repo, 'rev-parse', 'HEAD']);
  if (baseRef.ok && baseRef.stdout.trim()) taskMeta.baseCommit = baseRef.stdout.trim();
  else {
    const baseRepo = gitMaybe(['-C', team.repo, 'rev-parse', '--verify', '--quiet', `${team.base || 'HEAD'}^{commit}`]);
    if (baseRepo.ok && baseRepo.stdout.trim()) taskMeta.baseCommit = baseRepo.stdout.trim();
  }
  const id = nextTask(team, laneName);
  const reportPath = path.join(paths.reportsDir, `${id}.md`);
  if (!/^\[from:lead\]/m.test(body)) body = `[from:lead] TASK ${id}\n${body}`;
  if (!/\bReport\s*:/i.test(body)) body += `\nReport: ${reportPath}`;
  if (!/RESULT\s*:/i.test(body)) {
    body += '\nReport must start with: RESULT: PASS|ISSUES|BLOCKED, then UNVERIFIED: none (or list checks you could not run).';
  }
  if (!/STATUS\s*:/i.test(body)) {
    body += '\nEnd your report and final reply with one line: STATUS: done|blocked|failed — <one short reason>';
  }
  if (taskMeta.requiresAudit) {
    body += '\nAudit gate: this task is hard-to-undo — an independent auditor lane must report AUDIT: PASS before the lead can accept a pass.';
  }
  const taskFile = path.join(paths.tasksDir, `${id}.md`);
  fs.writeFileSync(taskFile, body + '\n');
  fs.mkdirSync(paths.reportsDir, { recursive: true });

  const gated = (team.workflow || 'light') === 'gated';
  let proposalFile = null;
  let payload = body;
  if (gated) {
    fs.mkdirSync(paths.proposalsDir, { recursive: true });
    proposalFile = path.join(paths.proposalsDir, `${id}.md`);
    payload = [
      `[from:lead] TASK ${id} — PROPOSAL ONLY (gated workflow)`,
      `Read the archived task first: ${taskFile}`,
      'Do NOT edit code or any worktree file for this task yet.',
      `Write a short proposal to: ${proposalFile}`,
      'Include: Approach (2-4 bullets), Files you will change (must stay inside Own), Verification command, Risks/rollback.',
      `Then write ${reportPath} starting with RESULT: PASS / UNVERIFIED: none and ending with STATUS: done — proposal ready.`,
      `Wait for "[from:lead] APPROVED ${id}" before implementing. If something is unclear, write STATUS: blocked — <question> and stop.`,
    ].join('\n');
  }

  const map = liveMap();
  const live = laneLive(team, lane, map);
  if (!live) {
    throw new UsageError(`worker ${lane.name} is not live — run "recover" first (task archived as ${id})`);
  }
  const st = laneState(live);
  if (!opts.force && (st === 'working' || st === 'blocked')) {
    throw new UsageError(
      `worker ${lane.name} is ${st} — wait for its report, or answer with "send ${lane.lane} \\"...\\"" (use --force only after reading its screen)`
    );
  }
  const r = backend.send(live.address, payload, { force: !!opts.force || st === 'blocked' });
  if (!r.ok) {
    throw new Error(`hc send failed: ${redact(r.stderr || r.stdout)}`);
  }
  let sendInfo = '';
  try {
    const j = JSON.parse(r.stdout);
    if (j.started === false) sendInfo = ` (note: ${j.reason || 'send reported started=false'})`;
  } catch {
    /* text output */
  }
  lane.terminal = live.address;
  lane.latestTask = id;
  lane.latestReport = reportPath;
  lane.taskFile = taskFile;
  lane.taskMeta = taskMeta;
  lane.stage = gated ? 'proposal' : 'implement';
  lane.proposalFile = proposalFile;
  lane.verdict = null;
  backend.label(live.address, [`team.task=${id}`, `team.stage=${lane.stage}`, 'team.verdict=']);
  saveTeam(team);
  console.log(`assigned ${id} to ${lane.lane} (${live.address})${sendInfo}`);
  console.log(`stage:  ${lane.stage}${gated ? ' (proposal only — approve before code changes)' : ''}`);
  console.log(`task:   ${taskFile}`);
  console.log(`report: ${reportPath}`);
  if (proposalFile) console.log(`proposal: ${proposalFile}`);
  if (taskMeta.own.length) console.log(`scope:  ${taskMeta.own.join(', ')}`);
  if (normalizeCheckCommand(taskMeta.doneWhen)) console.log(`check:  ${normalizeCheckCommand(taskMeta.doneWhen)}`);
  if (taskMeta.requiresAudit) console.log('audit:  required (hard-to-undo) — independent auditor lane must pass before accept pass');
}

function cmdApprove(argv) {
  const { opts, positional } = parseArgs(argv, { values: ['wt-root', 'note'], bools: ['force'] });
  if (opts.help) {
    console.log(`Usage: node team.mjs approve <lane> [--note "..."] [--force] [--wt-root <dir>]

Gated workflow only: after a worker wrote proposals/<task-id>.md, approve the proposal and
send "[from:lead] APPROVED <task-id>" so the worker implements the archived task.
--force lets you approve even if the worker is currently working/blocked.`);
    return;
  }
  const laneName = positional[0];
  if (!laneName) throw new UsageError('usage: approve <lane> [--note "..."]');
  const team = loadTeam(opts.wtRoot || findTeamRoot(process.cwd()));
  const lane = laneByName(team, laneName);
  if (lane.stage !== 'proposal') {
    throw new UsageError(`lane ${lane.lane} has no pending proposal (stage: ${lane.stage || 'none'})`);
  }
  if (!lane.latestTask || !lane.taskMeta) throw new UsageError(`lane ${lane.lane} has no assigned task to approve`);
  const paths = teamPaths(team.wtRoot);
  const proposalFile = lane.proposalFile || path.join(paths.proposalsDir, `${lane.latestTask}.md`);
  if (!fs.existsSync(proposalFile) || !fs.readFileSync(proposalFile, 'utf8').trim()) {
    throw new UsageError(`proposal not written yet: ${proposalFile} — wait for the worker or send a reminder`);
  }
  const map = liveMap();
  const live = laneLive(team, lane, map);
  if (!live) throw new UsageError(`worker ${lane.name} is not live — run "recover" first (proposal is kept)`);
  const st = laneState(live);
  if (!opts.force && (st === 'working' || st === 'blocked')) {
    throw new UsageError(
      `worker ${lane.name} is ${st} — wait for its proposal report, or answer with "send ${lane.lane} \\"...\\"" (use --force only after reading its screen)`
    );
  }
  const reportFile = lane.latestReport || path.join(paths.reportsDir, `${lane.latestTask}.md`);
  if (fs.existsSync(reportFile)) {
    const proposalReport = path.join(path.dirname(reportFile), `${lane.latestTask}-proposal.md`);
    try {
      fs.renameSync(reportFile, proposalReport);
      console.log(`proposal report kept at ${proposalReport}`);
    } catch {
      /* if renaming fails the worker will overwrite the report anyway */
    }
  }
  const msg = [
    `[from:lead] APPROVED ${lane.latestTask}${opts.note ? ` — ${opts.note}` : ''}.`,
    `Read the full original task at ${lane.taskFile} and implement it now in your worktree (do not edit the proposal).`,
    `Keep changes inside Own, run the Done when command, and write the implementation report to ${reportFile} (replacing the old proposal report) with RESULT / UNVERIFIED and STATUS.`,
  ].join('\n');
  const r = backend.send(live.address, msg, { force: !!opts.force });
  if (!r.ok) throw new Error(`hc send failed: ${redact(r.stderr || r.stdout)}`);
  lane.terminal = live.address;
  lane.stage = 'implement';
  lane.verdict = null;
  backend.label(live.address, ['team.stage=implement', 'team.verdict=']);
  saveTeam(team);
  console.log(`approved ${lane.latestTask} for ${lane.lane}: stage -> implement`);
  console.log(`worker was told to read ${lane.taskFile} and write ${reportFile}`);
}

function readReportVerdict(reportFile) {
  if (!reportFile || !fs.existsSync(reportFile)) return { exists: false };
  const text = fs.readFileSync(reportFile, 'utf8');
  const statusMatches = text.split(/\r?\n/).filter((l) => /^\s*STATUS\s*:/i.test(l));
  const status = statusMatches.length ? statusMatches[statusMatches.length - 1].trim() : null;
  const resultLine = text.split(/\r?\n/).find((l) => /^\s*RESULT\s*:/i.test(l)) || null;
  const unverifiedLine = text.split(/\r?\n/).find((l) => /^\s*UNVERIFIED\s*:/i.test(l)) || null;
  const unverifiedVal = unverifiedLine ? unverifiedLine.replace(/^\s*UNVERIFIED\s*:\s*/i, '').trim() : 'none';
  const unverifiedOk = /^(none|无|n\/a|-)?$/i.test(unverifiedVal);
  return { exists: true, text, status, resultLine, unverifiedLine, unverifiedVal, unverifiedOk };
}

function cmdAccept(argv) {
  const { opts, positional } = parseArgs(argv, {
    values: ['wt-root', 'note', 'timeout', 'audit-of', 'learn', 'learn-type', 'learn-tag', 'learn-days'],
    bools: ['issues', 'blocked', 'force', 'json'],
  });
  if (opts.help) {
    console.log(`Usage: node team.mjs accept <lane> [--issues | --blocked] [--note "..."] [--timeout 180]
            [--learn "lesson" [--learn-type pitfall|fact|pref|decision] [--learn-tag t] [--learn-days N]]
            [--audit-of <task-id>] [--force] [--json]

  default      accept a PASS report: requires reports/<task>.md with STATUS: done and no UNVERIFIED
               items, then reruns verify (Own scope check + Done when command) in the worktree
  --issues     record that the report has problems (send the gaps back to the worker)
  --blocked    record that the lane is blocked on a decision/credential
  --timeout S  timeout for the Done when command (default 180s)
  --learn      save one durable lesson to the lane's memory after accepting a PASS (duplicates are skipped);
               not allowed with --issues/--blocked (use "remember" instead); --learn-type / --learn-tag / --learn-days N control its type, tags and expiry
  --audit-of   auditor lanes only: task id being audited (or put "Audit of: <id>" in the task);
               a pass requires "AUDIT: PASS" in the report and records the approval for that task
  --force      bypass report / verify / audit failures (recorded as forced in the verdict)`);
    return;
  }
  const laneName = positional[0];
  if (!laneName) throw new UsageError('usage: accept <lane> [--issues|--blocked] [--note "..."]');
  const team = loadTeam(opts.wtRoot || findTeamRoot(process.cwd()));
  const lane = laneByName(team, laneName);
  const result = opts.blocked ? 'blocked' : opts.issues ? 'issues' : 'pass';
  const taskId = lane.latestTask || null;
  const reportFile = lane.latestReport || null;
  const info = readReportVerdict(reportFile);
  const role = lane.role || DEFAULT_ROLE;
  const isAuditor = role === 'auditor';
  const auditOf = opts.auditOf || lane.taskMeta?.auditOf || null;
  let evidence = null;
  if (result === 'pass') {
    if (!info.exists && !opts.force) {
      throw new UsageError(
        `no report file to accept for ${lane.lane}${reportFile ? `: ${reportFile}` : ' (no task assigned yet)'} — use --issues/--blocked or assign a task first`
      );
    }
    if (!opts.force) {
      const statusOk = info.status && /^STATUS\s*:\s*done\b/i.test(info.status);
      if (!statusOk) {
        throw new UsageError(
          `report STATUS is not "done" (got: ${info.status || 'missing'}) — accept as --issues/--blocked, or --force after checking the worktree yourself`
        );
      }
      if (!info.unverifiedOk) {
        throw new UsageError(
          `report has unverified items (${info.unverifiedLine.trim()}) — verify them, ask the user, or accept as --issues (use --force only if you verified them yourself)`
        );
      }
    }
    if (isAuditor) {
      if (!auditOf) {
        throw new UsageError(
          'auditor accept needs a target: add "Audit of: <task-id>" to the task file or pass --audit-of <task-id>'
        );
      }
      if (!opts.force && !/^\s*AUDIT\s*:\s*PASS\b/im.test(info.text || '')) {
        throw new UsageError(
          `auditor report must contain a line "AUDIT: PASS" before accepting a pass (report: ${reportFile || 'missing'}) — use --issues if it found problems`
        );
      }
    }
    evidence = verifyLane(team, lane, { timeoutSec: opts.timeout, force: !!opts.force });
    if (!evidence.ok && !opts.force) {
      throw new UsageError(
        `verify failed for ${lane.lane}:\n- ${evidence.problems.join('\n- ')}\n` +
          `Run "verify ${lane.lane}" to see details. Fix the work with send, accept as --issues, or use --force only after checking the worktree yourself.`
      );
    }
    if (lane.taskMeta?.requiresAudit && !opts.force) {
      const approval = team.audits && team.audits[taskId];
      if (!approval || approval.verdict !== 'pass') {
        throw new UsageError(
          `task ${taskId} is hard-to-undo and needs an independent auditor pass before accept — assign an auditor lane to review it, ` +
            `then run "accept <auditor> --audit-of ${taskId}" (or use --force only after checking it yourself)`
        );
      }
    }
  }
  let learned = null;
  if (opts.learn) {
    if (result !== 'pass') {
      throw new UsageError('--learn is only allowed when accepting a pass — save the lesson with "remember" instead');
    }
    try {
      learned = addMemory(team, lane.lane, opts.learn, {
        type: opts.learnType,
        tags: opts.learnTag,
        ttlDays: opts.learnDays,
        duplicate: 'skip',
      });
    } catch (e) {
      if (e instanceof UsageError) throw new UsageError(`--learn rejected: ${e.message}`);
      throw e;
    }
  }
  const now = new Date().toISOString();
  lane.verdict = {
    result,
    task: taskId,
    at: now,
    note: opts.note || null,
    forced: !!opts.force,
    evidence,
    learned: learned ? (learned.skipped ? `duplicate of entry #${learned.duplicateOf}` : learned.line) : null,
  };
  if (isAuditor && auditOf) {
    team.audits = team.audits || {};
    team.audits[auditOf] = {
      task: auditOf,
      auditor: lane.lane,
      verdict: result,
      at: now,
      note: opts.note || null,
      forced: !!opts.force,
    };
  }
  const map = liveMap();
  const live = laneLive(team, lane, map);
  if (live) {
    backend.label(live.address, [`team.verdict=${result}`]);
  }
  saveTeam(team);
  if (opts.json) {
    const out = { lane: lane.lane, task: taskId, verdict: lane.verdict, report: reportFile };
    if (isAuditor && auditOf) out.audit = team.audits[auditOf];
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  console.log(`accepted ${lane.lane}: ${result}${taskId ? ` (${taskId})` : ''}${opts.note ? ` — ${opts.note}` : ''}`);
  if (evidence) {
    console.log(verifySummaryLine(evidence) + (opts.force && !evidence.ok ? ' (FORCED — problems bypassed)' : ''));
    for (const p of evidence.problems) console.log(`  problem: ${p}`);
  }
  if (isAuditor && auditOf) console.log(`audit recorded: ${auditOf} <- ${result} by ${lane.lane}`);
  if (learned) {
    console.log(learned.skipped ? `learn: skipped (already remembered as entry #${learned.duplicateOf})` : `learned (${lane.lane}): ${learned.line}`);
  }
  if (result === 'issues') console.log(`next: node team.mjs send ${lane.lane} "specific gaps..."`);
}

function verifySummaryLine(ev) {
  const parts = [`verify: ${ev.ok ? 'OK' : 'FAILED'}`];
  parts.push(`${ev.changedFiles.length} changed file(s)`);
  if (ev.scope) parts.push(ev.scope.ok ? 'scope ok' : `out of scope: ${ev.scope.outOfScope.join(', ')}`);
  if (ev.check) parts.push(`check ${ev.check.ok ? 'PASS' : 'FAIL'} exit ${ev.check.exitCode}`);
  return parts.join(', ');
}

function cmdRemember(argv) {
  const { opts, positional } = parseArgs(argv, {
    values: ['wt-root', 'type', 'tag', 'ttl-days'],
    bools: [],
  });
  if (opts.help || positional.length < 2) {
    console.log(`Usage: node team.mjs remember <lane|lead> "<lesson>" [--type pitfall|fact|pref|decision]
       [--tag <tag>[,<tag>]] [--ttl-days N] [--wt-root <dir>]

Types: pref 偏好, fact 事实, pitfall 踩坑, decision 决策 (default: fact). Duplicates are refused.`);
    return;
  }
  const team = loadTeam(opts.wtRoot || findTeamRoot(process.cwd()));
  const who = positional[0].toLowerCase();
  if (who !== 'lead' && !team.lanes.some((l) => l.lane === who)) {
    throw new UsageError(`unknown memory owner "${who}" — use a lane name or "lead"`);
  }
  const text = positional.slice(1).join(' ');
  const added = addMemory(team, who, text, { type: opts.type, tags: opts.tag, ttlDays: opts.ttlDays });
  console.log(`remembered (${who} #${added.index}${added.type ? `, ${added.type}` : ''}): ${added.line}`);
}

function cmdMemory(argv) {
  const { opts, positional } = parseArgs(argv, { values: ['wt-root'], bools: [] });
  const action = positional[0] || 'show';
  if (opts.help || action === '--help') {
    console.log(`Usage: node team.mjs memory <show <lane|lead> | list | forget <lane|lead> <n> | prune [lane|lead]> [--wt-root <dir>]

  show   numbered entries (expired entries marked)
  list   active/expired counts and types per owner
  forget remove entry <n> for an owner
  prune  drop expired entries (all owners, or one owner)`);
    return;
  }
  const team = loadTeam(opts.wtRoot || findTeamRoot(process.cwd()));
  const validOwner = (who) => {
    if (!who) throw new UsageError(`usage: memory ${action} <lane|lead>`);
    if (who !== 'lead' && !team.lanes.some((l) => l.lane === who)) {
      throw new UsageError(`unknown memory owner "${who}" — use a lane name or "lead"`);
    }
  };
  if (action === 'show') {
    const who = positional[1];
    validOwner(who);
    const text = readMemory(team, who);
    const lines = memoryEntries(text);
    if (!lines.length) {
      console.log(`(no memory for ${who})`);
      return;
    }
    lines.forEach((l, i) => {
      const p = parseMemoryLine(l);
      console.log(`${i + 1}. ${l}${p && p.expired ? ' (EXPIRED)' : ''}`);
    });
    return;
  }
  if (action === 'list') {
    const owners = ['lead', ...team.lanes.map((l) => l.lane)];
    const seen = new Set();
    for (const who of owners) {
      if (seen.has(who)) continue;
      seen.add(who);
      const parsed = memoryEntries(readMemory(team, who))
        .map(parseMemoryLine)
        .filter(Boolean);
      const active = parsed.filter((e) => !e.expired);
      const expired = parsed.length - active.length;
      const counts = MEMORY_TYPES.map((t) => `${t} ${active.filter((e) => e.type === t).length}`).join(', ');
      console.log(`${who.padEnd(12)} ${active.length} entries (${counts})${expired ? `, ${expired} expired` : ''}`);
    }
    return;
  }
  if (action === 'forget') {
    const who = positional[1];
    const n = parseInt(positional[2], 10);
    if (!who || !Number.isFinite(n) || n < 1) {
      throw new UsageError('usage: memory forget <lane|lead> <entry-number> (see "memory show")');
    }
    validOwner(who);
    const file = memoryFile(team, who);
    if (!fs.existsSync(file)) throw new UsageError(`no memory for ${who}`);
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    const idxs = [];
    lines.forEach((l, i) => {
      if (/^- /.test(l)) idxs.push(i);
    });
    if (n > idxs.length) throw new UsageError(`${who} has only ${idxs.length} memory entries`);
    lines.splice(idxs[n - 1], 1);
    const next = `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()}`;
    fs.writeFileSync(file, next ? `${next}\n` : '');
    console.log(`forgot ${who} entry #${n}`);
    return;
  }
  if (action === 'prune') {
    const owner = positional[1];
    if (owner) validOwner(owner);
    const owners = owner ? [owner] : ['lead', ...team.lanes.map((l) => l.lane)];
    const seen = new Set();
    let removedTotal = 0;
    for (const who of owners) {
      if (seen.has(who)) continue;
      seen.add(who);
      const file = memoryFile(team, who);
      if (!fs.existsSync(file)) continue;
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      const kept = [];
      let removed = 0;
      for (const l of lines) {
        if (/^- /.test(l)) {
          const p = parseMemoryLine(l);
          if (p && p.expired) {
            removed++;
            continue;
          }
        }
        kept.push(l);
      }
      if (removed) {
        const next = kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
        fs.writeFileSync(file, next ? `${next}\n` : '');
        console.log(`pruned ${removed} expired ${who} ${removed === 1 ? 'entry' : 'entries'}`);
        removedTotal += removed;
      }
    }
    if (!removedTotal) console.log('no expired memory entries');
    return;
  }
  throw new UsageError(`unknown memory action "${action}" (use show|list|forget|prune)`);
}

function cmdBrief(argv) {
  const { opts } = parseArgs(argv, { values: ['wt-root'], bools: ['json'] });
  if (opts.help) {
    console.log('Usage: node team.mjs brief [--wt-root <dir>] [--json]');
    return;
  }
  const team = loadTeam(opts.wtRoot || findTeamRoot(process.cwd()));
  const paths = teamPaths(team.wtRoot);
  const rows = statusRows(team);
  const lock = readLock(paths);
  const attention = [];
  for (const r of rows) {
    if (r.status === 'offline') {
      if (r.task) attention.push(`${r.lane}: offline with an assigned task (${r.task}) — run "recover"`);
    } else if (r.status === 'blocked') {
      attention.push(`${r.lane}: blocked — read its screen/report and answer, or accept --blocked`);
    } else if (r.status === 'error') {
      attention.push(`${r.lane}: error — read its screen (hc read ${r.terminal} --lines 60)`);
    } else if (r.status === 'unknown') {
      const agentHint = /atomcode/i.test((team.agent || []).join(' ')) ? `; AtomCode: node "${SCRIPT}" hooks install atomcode` : '';
      attention.push(`${r.lane}: status unknown (no OSC 7501 report) — check "hc read ${r.terminal} --lines 40"${agentHint}`);
    }
    const done = r.reportStatus && /^STATUS\s*:\s*done\b/i.test(r.reportStatus);
    if (r.stage === 'proposal') {
      if (done) {
        attention.push(`${r.lane}: proposal ready (${r.proposalFile || 'proposals/' + r.task + '.md'}) — review it and run "approve ${r.lane}"`);
      }
    } else if (done && r.verdict !== 'pass') {
      attention.push(`${r.lane}: report ready (${r.reportStatus}) — review evidence and run "accept ${r.lane}"`);
    }
    if (r.verdict === 'issues') {
      attention.push(`${r.lane}: verdict issues — send the gaps back with "send ${r.lane} \\"...\\""`);
    }
  }
  if (lock) attention.push(`heavy-job lock held by ${lock.owner}${lock.command ? `: ${lock.command}` : ''}`);
  const payload = { team: team.name, wtRoot: team.wtRoot, lock, attention, lanes: rows };
  if (opts.json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  console.log(`=== Team ${team.name} — ${rows.length} lane(s) — root ${team.wtRoot} ===`);
  console.log('Attention:');
  if (attention.length) for (const a of attention) console.log(`  ! ${a}`);
  else console.log('  (nothing needs attention)');
  console.log('');
  console.log(formatTable(rows, ['lane', 'role', 'stage', 'terminal', 'status', 'verdict', 'task', 'reportStatus']));
  console.log(`lock: ${lockSummary(paths)}`);
  const leadMem = memoryEntries(readMemory(team, 'lead')).length;
  if (leadMem) console.log(`lead memory: ${leadMem} entries (node team.mjs memory show lead)`);
}

function cmdSend(argv) {
  const { opts, positional, rest } = parseArgs(argv, { values: ['wt-root'], bools: ['force'], dashDash: true });
  if (opts.help || positional.length < 2) {
    console.log('Usage: node team.mjs send <lane> <message...> [--force] [--wt-root <dir>]');
    return;
  }
  const team = loadTeam(opts.wtRoot || findTeamRoot(process.cwd()));
  const lane = laneByName(team, positional[0]);
  let msg = [...positional.slice(1), ...(rest || [])].join(' ').trim();
  if (!msg) throw new UsageError('message is empty');
  if (!msg.startsWith('[from:')) msg = `[from:lead] ${msg}`;
  const map = liveMap();
  const live = laneLive(team, lane, map);
  if (!live) throw new UsageError(`worker ${lane.name} is not live — run "recover" first`);
  const st = laneState(live);
  if (!opts.force && st === 'working') {
    throw new UsageError(`worker ${lane.name} is working — wait for its report (or --force to queue this message)`);
  }
  // hc refuses sends to a blocked worker unless --force: the lead answering a blocked
  // worker is the intended flow, so pass it through.
  const r = backend.send(live.address, msg, { force: !!opts.force || st === 'blocked' });
  if (!r.ok) throw new Error(`hc send failed: ${redact(r.stderr || r.stdout)}`);
  console.log(`sent to ${lane.lane} (${live.address})`);
}

function cmdCollect(argv) {
  const { opts, positional } = parseArgs(argv, { values: ['wt-root'], bools: ['full', 'json'] });
  if (opts.help) {
    console.log('Usage: node team.mjs collect [lane...] [--full] [--json]');
    return;
  }
  const team = loadTeam(opts.wtRoot || findTeamRoot(process.cwd()));
  const rows = statusRows(team).filter((r) => !positional.length || positional.includes(r.lane));
  if (positional.length) {
    const unknown = positional.filter((p) => !team.lanes.some((l) => l.lane === p));
    if (unknown.length) throw new UsageError(`unknown lanes: ${unknown.join(', ')}`);
  }
  if (opts.json) {
    const out = rows.map((r) => ({
      ...r,
      reportText: opts.full && r.report && fs.existsSync(r.report) ? fs.readFileSync(r.report, 'utf8') : undefined,
    }));
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  console.log(formatTable(rows, ['lane', 'role', 'stage', 'terminal', 'status', 'verdict', 'task', 'reportStatus']));
  for (const r of rows) {
    if (!opts.full) continue;
    console.log(`\n===== ${r.lane} (${r.task || 'no task'}) =====`);
    if (r.report && fs.existsSync(r.report)) console.log(fs.readFileSync(r.report, 'utf8').trim());
    else console.log(`(no report file yet: ${r.report || '—'})`);
  }
}

function cmdWait(argv) {
  const { opts, positional } = parseArgs(argv, { values: ['timeout', 'wt-root'], bools: [] });
  if (opts.help || !positional[0]) {
    console.log('Usage: node team.mjs wait <lane|all> [--timeout 180] [--wt-root <dir>]');
    console.log('For hc-run workers that are children of the lead, prefer: hc wait --children all');
    return;
  }
  const team = loadTeam(opts.wtRoot || findTeamRoot(process.cwd()));
  const timeout = opts.timeout || 180;
  const targets =
    positional[0] === 'all'
      ? team.lanes.filter((l) => positional.length === 1 || positional.slice(1).includes(l.lane))
      : [laneByName(team, positional[0])];
  if (!targets.length) throw new UsageError('no lanes to wait for');
  let failed = false;
  for (const lane of targets) {
    const map = liveMap();
    const live = laneLive(team, lane, map);
    if (!live) {
      console.log(`${targets.length > 1 ? `[${lane.lane}] ` : ''}not live (run "recover" first)`);
      failed = true;
      continue;
    }
    const r = backend.wait(live.address, timeout);
    const text = redact(r.stdout || r.stderr);
    const line = text || (r.ok ? 'wait returned' : `wait failed (exit ${r.status})`);
    console.log(targets.length > 1 ? `[${lane.lane}] ${line}` : line);
    if (!r.ok) failed = true;
  }
  if (failed) process.exitCode = 1;
}

function cmdRecover(argv) {
  const { opts } = parseArgs(argv, { values: ['ui', 'wt-root'], bools: [] });
  if (opts.help) {
    console.log('Usage: node team.mjs recover [--ui auto|app|hc] [--wt-root <dir>]');
    return;
  }
  const team = loadTeam(opts.wtRoot || findTeamRoot(process.cwd()));
  const ui = opts.ui || team.ui || 'auto';
  if (!['auto', 'app', 'hc'].includes(ui)) throw new UsageError('--ui must be auto, app or hc');
  const paths = teamPaths(team.wtRoot);
  fs.mkdirSync(paths.tasksDir, { recursive: true });
  fs.mkdirSync(paths.reportsDir, { recursive: true });
  fs.mkdirSync(paths.memoryDir, { recursive: true });
  fs.mkdirSync(paths.proposalsDir, { recursive: true });
  writeTeamMd(team, paths);
  saveTeam(team);
  for (const lane of team.lanes) {
    const r = ensureWorktree(team, lane, team.base);
    if (r.created) console.log(`recreated missing worktree ${lane.worktree}`);
  }
  const map = liveMap();
  const dead = team.lanes.filter((l) => !laneLive(team, l, map));
  if (!dead.length) {
    console.log('all workers are live');
    printStatus(team);
    return;
  }
  const { mode, launched } = launchLanes(team, dead, { ui, recovered: true, map });
  saveTeam(team);
  console.log(`recovered ${launched.length} worker(s) via ${mode}: ${launched.map((l) => `${l.lane}=${l.terminal}`).join(', ')}`);
  console.log('Workers were told to read TEAM.md and check their latest task; verify with "status".');
}

function cmdDown(argv) {
  const { opts } = parseArgs(argv, { values: ['wt-root'], bools: ['tabs', 'space'] });
  if (opts.help) {
    console.log('Usage: node team.mjs down [--tabs] [--space] [--wt-root <dir>]');
    return;
  }
  const team = loadTeam(opts.wtRoot || findTeamRoot(process.cwd()));
  const map = liveMap();
  const before = appLayout();
  const killed = [];
  for (const lane of team.lanes) {
    const live = laneLive(team, lane, map);
    const tabAlive = !!(before && lane.tab && before.spaces.some((s) => s.tabs.some((t) => t.id === lane.tab)));
    if (opts.tabs && tabAlive) {
      // Closing the tab ends its terminal and removes the tab cleanly.
      const r = runBin(APP, ['do', 'tab.close', '--id', lane.tab, '--confirmed', 'true'], { timeout: 15000 });
      if (r.ok) killed.push(`${lane.lane}:${live ? live.address : lane.tab}`);
      else {
        console.error(`tab.close failed for ${lane.lane}: ${redact(r.stderr || r.stdout)}`);
        if (live) backend.kill(live.address);
      }
    } else if (live) {
      backend.kill(live.address);
      killed.push(`${lane.lane}:${live.address}`);
    }
    lane.terminal = null;
    lane.tab = null;
  }
  const after = appLayout();
  const spaceAlive = !!(after && team.space && after.spaces.some((s) => s.id === team.space));
  if (opts.space && spaceAlive) {
    const r = runBin(APP, ['do', 'space.close', '--id', team.space, '--confirmed', 'true'], { timeout: 15000 });
    if (r.ok) team.space = null;
    else console.error(`space.close failed: ${redact(r.stderr || r.stdout)}`);
  } else if (!spaceAlive) {
    // Herdr closes a space on its own when its last terminal ends; forget the stale id.
    team.space = null;
  }
  saveTeam(team);
  console.log(`down: stopped ${killed.length ? killed.join(', ') : 'nothing (no live workers)'}`);
  console.log('worktrees, branches, TEAM.md, tasks and reports were kept.');
}

function quoteWinArg(s) {
  const str = String(s);
  if (str === '') return '""';
  if (!/[\s"&|<>^()%!]/.test(str)) return str;
  return `"${str.replace(/"/g, '\\"')}"`;
}

function cmdLock(argv) {
  const { opts, positional, rest } = parseArgs(argv, {
    values: ['wt-root', 'owner'],
    bools: ['force'],
    dashDash: true,
  });
  const action = positional[0];
  if (opts.help || !action) {
    console.log(`Usage: node team.mjs lock <action> [options]

  status
  acquire --owner <lane>
  release --owner <lane> [--force]   (--owner is required unless --force)
  break
  run --owner <lane> -- <command...>

Shared heavy-job lock in <wt-root>/lock.json. Use "run" from any lane.`);
    return;
  }
  const root = opts.wtRoot || findTeamRoot(process.cwd());
  const paths = teamPaths(root);
  if (!fs.existsSync(paths.teamFile)) throw new UsageError(`no team.json at ${paths.wtRoot}`);

  if (action === 'status') {
    console.log(lockSummary(paths));
    return;
  }
  if (action === 'acquire') {
    if (!opts.owner) throw new UsageError('acquire needs --owner <lane>');
    acquireLock(paths, opts.owner, null);
    console.log(`lock acquired by ${opts.owner}`);
    return;
  }
  if (action === 'release') {
    if (!opts.owner && !opts.force) {
      throw new UsageError('release needs --owner <lane> (or --force to clear any lock)');
    }
    releaseLock(paths, opts.owner, opts.force);
    console.log(`lock released${opts.owner ? ` by ${opts.owner}` : ''}`);
    return;
  }
  if (action === 'break') {
    if (fs.existsSync(paths.lockFile)) {
      const cur = readLock(paths);
      fs.rmSync(paths.lockFile, { force: true });
      console.log(`lock broken (was held by ${cur?.owner || 'unknown'}, pid ${cur?.pid || '?'})`);
    } else {
      console.log('lock is free');
    }
    return;
  }
  if (action === 'run') {
    if (!opts.owner) throw new UsageError('run needs --owner <lane>');
    const cmd = rest && rest.length ? rest : positional.slice(1);
    if (!cmd.length) throw new UsageError('run needs a command after --');
    const line = IS_WIN ? cmd.map(quoteWinArg).join(' ') : cmd.join(' ');
    acquireLock(paths, opts.owner, line);
    let code = 1;
    try {
      if (IS_WIN) {
        const r = spawnSync(line, { shell: true, stdio: 'inherit' });
        code = r.status ?? 1;
      } else {
        const r = spawnSync(cmd[0], cmd.slice(1), { stdio: 'inherit' });
        if (r.error && r.error.code === 'ENOENT') {
          const r2 = spawnSync(line, { shell: true, stdio: 'inherit' });
          code = r2.status ?? 1;
        } else {
          code = r.status ?? 1;
        }
      }
    } finally {
      releaseLock(paths, opts.owner, true);
    }
    process.exitCode = code;
    return;
  }
  throw new UsageError(`unknown lock action "${action}"`);
}

function acquireLock(paths, owner, command) {
  try {
    const fd = fs.openSync(paths.lockFile, 'wx');
    fs.writeSync(
      fd,
      `${JSON.stringify({ owner, pid: process.pid, since: new Date().toISOString(), command: command || null }, null, 2)}\n`
    );
    fs.closeSync(fd);
  } catch (e) {
    if (e && e.code === 'EEXIST') {
      const cur = readLock(paths);
      throw new UsageError(
        `heavy-job lock is held by ${cur?.owner || 'unknown'} (pid ${cur?.pid ?? '?'}, since ${cur?.since || '?'}` +
          `${cur?.command ? `, running: ${cur.command}` : ''}). Try a non-heavy step, or ask the lead to check "lock status".`
      );
    }
    throw e;
  }
}

function releaseLock(paths, owner, force) {
  if (!fs.existsSync(paths.lockFile)) return;
  const cur = readLock(paths);
  if (!force && owner && cur && cur.owner !== owner) {
    throw new UsageError(`lock is held by ${cur.owner}, not ${owner}; use "lock break" only if that owner is dead`);
  }
  fs.rmSync(paths.lockFile, { force: true });
}

function cmdInfo(argv) {
  const { opts } = parseArgs(argv, { values: ['wt-root'], bools: [] });
  const team = loadTeam(opts.wtRoot || findTeamRoot(process.cwd()));
  console.log(
    JSON.stringify(
      {
        name: team.name,
        prefix: team.prefix,
        repo: team.repo,
        wtRoot: team.wtRoot,
        teamMd: path.join(team.wtRoot, 'TEAM.md'),
        agent: team.agent,
        ui: team.ui,
        backend: BACKEND_NAME,
        workflow: team.workflow || 'light',
        maxLanes: team.maxLanes || MAX_LANES,
        audits: team.audits || {},
        space: team.space,
        lead: team.lead,
        lanes: team.lanes.map((l) => ({
          lane: l.lane,
          role: l.role || DEFAULT_ROLE,
          stage: l.stage || null,
          proposalFile: l.proposalFile || null,
          branch: l.branch,
          worktree: l.worktree,
          terminal: l.terminal,
          latestTask: l.latestTask,
          latestReport: l.latestReport,
          verdict: l.verdict ? l.verdict.result : null,
        })),
      },
      null,
      2
    )
  );
}

function appVersion() {
  for (const args of [['--version'], ['version']]) {
    const r = runBin(APP, args, { timeout: 8000 });
    if (r.ok) {
      const line = (r.stdout || r.stderr).trim().split(/\r?\n/)[0];
      if (line) return line;
    }
  }
  return null;
}

function probeHc() {
  const ver = hc(['--version'], { timeout: 8000 });
  const version = ver.ok ? (ver.stdout || ver.stderr).trim().split(/\r?\n/)[0] : null;
  let lsOk = false;
  let lsDetail = '';
  const ls = hc(['ls', '--json'], { timeout: 15000 });
  if (!ls.ok) {
    const rawAll = redact(ls.stderr || ls.stdout);
    const first = rawAll.split(/\r?\n/)[0] || `exit ${ls.status}`;
    if (/cannot access its pipe|os error 5|拒绝访问/i.test(rawAll)) {
      lsDetail = `hc ls --json failed: ${first} — the core is running but this process cannot open its pipe (Windows sandbox account such as CodexSandboxOffline?). Run team.mjs from a normal desktop PowerShell, start the desktop relay once from there with "node ${SCRIPT} bridge install --wt-root <team root>" (a sandboxed agent then uses it automatically), or start the agent with its sandbox disabled`;
    } else {
      lsDetail = `hc ls --json failed: ${first} (is herdr-core running?)`;
    }
  } else {
    try {
      const j = JSON.parse(ls.stdout);
      if (j && Array.isArray(j.terminals)) {
        const bad = j.terminals.find((t) => !t || typeof t.address !== 'string' || typeof t.state !== 'string');
        if (bad) {
          lsDetail = 'hc ls --json terminals are missing address/state fields';
        } else {
          lsOk = true;
          lsDetail = `${j.terminals.length} live terminal(s), JSON shape ok`;
        }
      } else {
        lsDetail = 'hc ls --json has no "terminals" array';
      }
    } catch {
      lsDetail = 'hc ls --json returned non-JSON output';
    }
  }
  const help = hc(['--help'], { timeout: 8000 });
  const helpText = `${help.stdout || ''}${help.stderr || ''}`;
  const missingSubs = ['wait', 'send', 'label'].filter((s) => !new RegExp(`(^|\\s)${s}\\b`, 'm').test(helpText));
  const helpOk = help.ok && missingSubs.length === 0;
  return { version, verOk: ver.ok, lsOk, lsDetail, helpOk, missingSubs };
}

const ATOMCODE_HOOK_SOURCE = String.raw`using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

// Writes an OSC 7501 program-status report into the terminal that shows the
// calling TUI's console, even when the caller (an AtomCode hook) redirects
// stdout. Usage: herdr-osc7501.exe <state> [app]
static class Program {
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sec, uint disp, uint flags, IntPtr tmpl);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool WriteFile(IntPtr h, byte[] buf, uint len, out uint written, IntPtr ov);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetConsoleMode(IntPtr h, out uint mode);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetConsoleMode(IntPtr h, uint mode);
    [DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AttachConsole(uint dwProcessId);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool FreeConsole();
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool Process32FirstW(IntPtr snap, ref PROCESSENTRY32 e);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool Process32NextW(IntPtr snap, ref PROCESSENTRY32 e);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct PROCESSENTRY32 {
        public uint dwSize;
        public uint cntUsage;
        public uint th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID;
        public uint cntThreads;
        public uint th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string szExeFile;
    }

    static string LogPath {
        get {
            string home = Environment.GetEnvironmentVariable("ATOMCODE_HOME");
            if (string.IsNullOrEmpty(home)) home = Path.GetTempPath();
            return Path.Combine(home, "herdr-osc7501.log");
        }
    }

    static void Log(string msg) {
        try {
            File.AppendAllText(LogPath, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + " " + msg + Environment.NewLine, Encoding.UTF8);
        } catch { }
    }

    static List<KeyValuePair<int, string>> GetAncestors(out string chain) {
        chain = "";
        var list = new List<KeyValuePair<int, string>>();
        try {
            var snap = CreateToolhelp32Snapshot(2, 0);
            if (snap == new IntPtr(-1)) return list;
            var map = new Dictionary<int, KeyValuePair<int, string>>();
            var e = new PROCESSENTRY32();
            e.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
            if (Process32FirstW(snap, ref e)) {
                do {
                    map[(int)e.th32ProcessID] = new KeyValuePair<int, string>((int)e.th32ParentProcessID, e.szExeFile ?? "");
                } while (Process32NextW(snap, ref e));
            }
            CloseHandle(snap);
            int pid = Process.GetCurrentProcess().Id;
            for (int i = 0; i < 8; i++) {
                KeyValuePair<int, string> info;
                if (!map.TryGetValue(pid, out info)) break;
                chain += info.Value + "(" + pid + ")<-";
                int ppid = info.Key;
                if (ppid == 0 || ppid == pid) break;
                string pname;
                KeyValuePair<int, string> pinfo;
                if (map.TryGetValue(ppid, out pinfo)) pname = pinfo.Value; else pname = "";
                list.Add(new KeyValuePair<int, string>(ppid, pname));
                pid = ppid;
            }
        } catch (Exception ex) { chain += "ERR:" + ex.Message; }
        return list;
    }

    static bool WriteToConsole(string seq, out string detail) {
        detail = "";
        IntPtr h = CreateFileW("CONOUT$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
        if (h == new IntPtr(-1)) { detail = "open err=" + Marshal.GetLastWin32Error(); return false; }
        uint mode = 0;
        bool got = GetConsoleMode(h, out mode);
        int modeErr = got ? 0 : Marshal.GetLastWin32Error();
        bool vtWas = (mode & 4) != 0;
        bool setOk = false;
        if (got && !vtWas) setOk = SetConsoleMode(h, mode | 4);
        byte[] b = Encoding.ASCII.GetBytes(seq);
        uint w;
        bool ok = WriteFile(h, b, (uint)b.Length, out w, IntPtr.Zero);
        int werr = ok ? 0 : Marshal.GetLastWin32Error();
        if (got && !vtWas) SetConsoleMode(h, mode);
        CloseHandle(h);
        detail = "hwnd=" + GetConsoleWindow() + " mode=" + (got ? ("0x" + mode.ToString("X") + (vtWas ? "(vt)" : "(noVT,set=" + setOk + ")")) : ("ERR" + modeErr)) + " wrote=" + w + " werr=" + werr;
        return ok;
    }

    static int Main(string[] args) {
        string state = args.Length > 0 ? args[0] : "idle";
        string app = args.Length > 1 ? args[1] : "atomcode";
        string seq = "\u001b]7501;state=" + state + ":app=" + app + "\u001b\\";

        string chain;
        var ancestors = GetAncestors(out chain);

        FreeConsole();
        var ordered = new List<KeyValuePair<int, string>>();
        foreach (var a in ancestors) if (a.Value.Equals("atomcode.exe", StringComparison.OrdinalIgnoreCase)) ordered.Add(a);
        foreach (var a in ancestors) if (!a.Value.Equals("atomcode.exe", StringComparison.OrdinalIgnoreCase)) ordered.Add(a);

        var errs = new StringBuilder();
        foreach (var a in ordered) {
            if (!AttachConsole((uint)a.Key)) { errs.Append(a.Key + ":" + a.Value + ":err" + Marshal.GetLastWin32Error() + " "); continue; }
            string detail;
            bool ok = WriteToConsole(seq, out detail);
            errs.Append(a.Key + ":" + a.Value + ":attached(" + detail + ") ");
            FreeConsole();
            if (ok) { return 0; }
        }
        Log("FAILED " + state + " chain=" + chain + " tries=" + errs);
        return 3;
    }
}
`;

export function buildAtomCodeHooks(exePath) {
  const quoted = /\s/.test(exePath) ? `"${exePath}"` : exePath;
  const entry = (event, state) => ({ event, command: `${quoted} ${state} atomcode`, timeout_ms: 5000 });
  return {
    'herdr-session-start': entry('SessionStart', 'idle'),
    'herdr-user-prompt': entry('UserPromptSubmit', 'working'),
    'herdr-stop': entry('Stop', 'done'),
    'herdr-stop-failure': entry('StopFailure', 'error'),
    'herdr-session-end': entry('SessionEnd', 'clear'),
  };
}

function resolveAtomCodeDataDir(opts = {}) {
  if (opts.dataDir) return path.resolve(opts.dataDir);
  if (process.env.ATOMCODE_HOME) return path.resolve(process.env.ATOMCODE_HOME);
  const candidates = [path.join(os.homedir(), '.atomcode', 'data')];
  if (process.env.APPDATA) candidates.push(path.join(process.env.APPDATA, 'AtomCode', 'data'));
  if (IS_WIN && fs.existsSync('D:\\AtomCode\\data')) candidates.push('D:\\AtomCode\\data');
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'hooks.json'))) return dir;
  }
  return candidates[0];
}

function findCsc() {
  if (!IS_WIN) return null;
  const winDir = process.env.WINDIR || 'C:\\Windows';
  const candidates = [
    path.join(winDir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(winDir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  const w = exec('where', ['csc.exe'], { timeout: 8000 });
  if (w.ok) {
    const first = w.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (first && fs.existsSync(first)) return first;
  }
  return null;
}

function cmdHooks(argv) {
  const { opts, positional } = parseArgs(argv, { values: ['data-dir'], bools: [] });
  const action = (positional[0] || '').toLowerCase();
  if (opts.help || !action) {
    console.log(`Usage: node team.mjs hooks <install|status> atomcode [--data-dir <dir>]

  install   write herdr-osc7501.cs/.exe and merge the 5 status hooks into AtomCode's hooks.json
            (data dir: --data-dir, else ATOMCODE_HOME, else the detected AtomCode data dir)
  status    check helper + hooks.json entries (exit 1 if missing)

The helper writes OSC 7501 (state=working/done/error/clear) to the AtomCode console so the lead's
hc status display works on Windows. Start a fresh AtomCode session after installing.`);
    return;
  }
  const target = (positional[1] || 'atomcode').toLowerCase();
  if (target !== 'atomcode') throw new UsageError(`unsupported hooks target "${target}" — only "atomcode" is supported`);
  const dir = resolveAtomCodeDataDir(opts);
  const hooksFile = path.join(dir, 'hooks.json');
  const exe = path.join(dir, 'herdr-osc7501.exe');
  const src = path.join(dir, 'herdr-osc7501.cs');
  if (action === 'status') {
    let ok = true;
    console.log(`data dir: ${dir}`);
    if (!fs.existsSync(exe)) {
      console.log(`[warn] helper exe missing: ${exe}`);
      ok = false;
    } else {
      console.log(`[ok  ] helper exe: ${exe}`);
    }
    let hooks = null;
    if (!fs.existsSync(hooksFile)) {
      console.log(`[warn] hooks.json missing: ${hooksFile}`);
      ok = false;
    } else {
      try {
        const doc = JSON.parse(fs.readFileSync(hooksFile, 'utf8'));
        hooks = doc && doc.hooks && typeof doc.hooks === 'object' ? doc.hooks : {};
      } catch {
        console.log(`[warn] hooks.json is not valid JSON: ${hooksFile}`);
        ok = false;
      }
    }
    if (hooks) {
      const expected = buildAtomCodeHooks(exe);
      const missing = Object.keys(expected).filter((k) => !hooks[k] || typeof hooks[k].command !== 'string');
      if (missing.length) {
        console.log(`[warn] hooks.json missing entries: ${missing.join(', ')}`);
        ok = false;
      } else {
        const stale = Object.keys(expected).filter((k) => hooks[k].command !== expected[k].command);
        if (stale.length) {
          console.log(`[warn] hooks.json entries point somewhere else: ${stale.join(', ')} — re-run install`);
          ok = false;
        } else {
          console.log(`[ok  ] hooks.json: 5 herdr hooks installed`);
        }
      }
    }
    if (!ok) process.exitCode = 1;
    return;
  }
  if (action !== 'install') throw new UsageError(`unknown hooks action "${action}" (use install|status)`);
  if (!IS_WIN) {
    throw new UsageError('hooks install atomcode is Windows-only — the OSC 7501 helper attaches to the AtomCode console');
  }
  const csc = findCsc();
  if (!csc) {
    throw new UsageError('C# compiler csc.exe (.NET Framework) not found — install .NET Framework 4.x or build herdr-osc7501.exe manually');
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(src, ATOMCODE_HOOK_SOURCE);
  const comp = exec(csc, ['/nologo', '/target:winexe', `/out:${exe}`, src], { timeout: 60000 });
  if (!comp.ok) {
    throw new Error(`failed to compile OSC 7501 helper:\n${redact(comp.stderr || comp.stdout)}`);
  }
  let doc = { hooks: {} };
  if (fs.existsSync(hooksFile)) {
    const oldText = fs.readFileSync(hooksFile, 'utf8');
    try {
      doc = JSON.parse(oldText);
    } catch {
      throw new UsageError(`existing hooks.json is not valid JSON: ${hooksFile}`);
    }
    if (!doc || typeof doc !== 'object') doc = {};
    if (!doc.hooks || typeof doc.hooks !== 'object') doc.hooks = {};
    fs.writeFileSync(`${hooksFile}.bak`, oldText);
  }
  const merged = { ...doc.hooks, ...buildAtomCodeHooks(exe) };
  doc.hooks = merged;
  fs.writeFileSync(hooksFile, `${JSON.stringify(doc, null, 2)}\n`);
  console.log(`installed OSC 7501 helper: ${exe}`);
  console.log(`helper source:             ${src}`);
  console.log(`hooks merged (5):          ${hooksFile}${fs.existsSync(`${hooksFile}.bak`) ? ` (backup: ${hooksFile}.bak)` : ''}`);
  console.log('Start a fresh AtomCode session (new worker/tab) so the hooks load; then check status with "hc ls --json".');
}

function cmdStats(argv) {
  const { opts } = parseArgs(argv, { values: ['wt-root'], bools: ['json'] });
  if (opts.help) {
    console.log('Usage: node team.mjs stats [--wt-root <dir>] [--json]');
    return;
  }
  const team = loadTeam(opts.wtRoot || findTeamRoot(process.cwd()));
  const paths = teamPaths(team.wtRoot);
  const taskFiles = fs.existsSync(paths.tasksDir) ? fs.readdirSync(paths.tasksDir) : [];
  const reportFiles = fs.existsSync(paths.reportsDir) ? fs.readdirSync(paths.reportsDir) : [];
  const lanes = team.lanes.map((lane) => {
    const prefix = `${team.prefix}-${lane.lane}-`;
    const tasks = taskFiles.filter((f) => f.startsWith(prefix) && /^\d+\.md$/.test(f.slice(prefix.length))).length;
    const reports = reportFiles.filter((f) => f.startsWith(prefix) && f.endsWith('.md') && !f.endsWith('-proposal.md')).length;
    const parsed = memoryEntries(readMemory(team, lane.lane))
      .map(parseMemoryLine)
      .filter(Boolean);
    const active = parsed.filter((e) => !e.expired).length;
    return {
      lane: lane.lane,
      role: lane.role || DEFAULT_ROLE,
      stage: lane.stage || null,
      tasks,
      reports,
      verdict: lane.verdict ? lane.verdict.result : null,
      memory: active,
      memoryExpired: parsed.length - active,
    };
  });
  const audits = Object.values(team.audits || {});
  const summary = {
    team: team.name,
    workflow: team.workflow || 'light',
    maxLanes: team.maxLanes || MAX_LANES,
    lanes,
    tasks: lanes.reduce((n, l) => n + l.tasks, 0),
    reports: lanes.reduce((n, l) => n + l.reports, 0),
    memory: lanes.reduce((n, l) => n + l.memory, 0),
    audits: { total: audits.length, pass: audits.filter((a) => a.verdict === 'pass').length },
  };
  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  console.log(`team ${team.name} — workflow ${summary.workflow}, max lanes ${summary.maxLanes}`);
  console.log(formatTable(lanes, ['lane', 'role', 'stage', 'tasks', 'reports', 'verdict', 'memory']));
  console.log(`totals: ${summary.tasks} tasks, ${summary.reports} reports, ${summary.memory} active memory entries, ${summary.audits.total} audit(s) (${summary.audits.pass} pass)`);
}

const BRIDGE_HELP = `hc desktop bridge — runs hc in a normal desktop session on behalf of sandboxed agents
(e.g. Codex on Windows, whose Windows sandbox account cannot open the herdr-core pipe).

Usage:
  node team.mjs bridge [serve] [--wt-root <dir>]         run the relay in this (desktop) session
  node team.mjs bridge install [--wt-root <dir>] [--no-start]
                                                         create a logon autostart shortcut and start it now
  node team.mjs bridge status [--wt-root <dir>] [--json]
  node team.mjs bridge stop [--wt-root <dir>]
  node team.mjs bridge uninstall [--wt-root <dir>]

When a bridge is running, any team.mjs command whose hc call fails with "cannot access its pipe"
(or "os error 5") transparently sends that hc request to the bridge and uses its result. The
sandboxed agent therefore needs no extra flags: run team.mjs as usual.

Requests live in <wt-root>/.bridge/req and responses in <wt-root>/.bridge/res. The bridge only
executes terminal-command hc subcommands (${BRIDGE_ALLOWED.join(', ')}); it refuses exec/server/file/machine/update.
Trust note: while the bridge runs, any process that can write to <wt-root>/.bridge can drive hc
terminals as the desktop user — enable it only for workspaces you trust.
`;

function appendBridgeLog(paths, msg) {
  try {
    fs.appendFileSync(paths.logFile, `[${new Date().toISOString()}] ${msg}\n`);
  } catch {
    /* ignore */
  }
}

function execBridgeHc(args, timeoutMs) {
  return new Promise((resolve) => {
    const isJs = /\.(?:mjs|cjs|js)$/i.test(HC);
    const bin = isJs ? process.execPath : HC;
    const full = isJs ? [HC, ...args] : args;
    let out = '';
    let err = '';
    let settled = false;
    let timer = null;
    let child = null;
    const done = (r) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(r);
    };
    try {
      child = spawn(bin, full, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      done({ ok: false, status: 127, stdout: '', stderr: String(e?.message || e) });
      return;
    }
    const cap = 8 * 1024 * 1024;
    child.stdout.on('data', (d) => {
      if (out.length < cap) out += d.toString();
    });
    child.stderr.on('data', (d) => {
      if (err.length < cap) err += d.toString();
    });
    child.on('error', (e) => done({ ok: false, status: 127, stdout: out, stderr: String(e?.message || e) }));
    child.on('close', (code) => done({ ok: code === 0, status: code ?? 1, stdout: out, stderr: err }));
    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      done({ ok: false, status: 124, stdout: out, stderr: `hc bridge: command timed out after ${Math.round(timeoutMs / 1000)}s` });
    }, timeoutMs + 5000);
  });
}

async function serveBridge(root, opts = {}) {
  const paths = bridgePaths(root);
  fs.mkdirSync(paths.reqDir, { recursive: true });
  fs.mkdirSync(paths.resDir, { recursive: true });
  const probe = runBin(HC, ['ls', '--json'], { timeout: 15000 });
  if (!probe.ok) {
    if (isHcPipeDenied(probe)) {
      throw new UsageError(
        'bridge cannot reach herdr-core from this session (pipe access denied, os error 5). ' +
          `Run it once from a normal desktop PowerShell: node "${SCRIPT}" bridge install --wt-root "${path.resolve(root)}"`
      );
    }
    throw new UsageError(`bridge cannot run hc ls --json: ${redact(probe.stderr || probe.stdout).split(/\r?\n/)[0] || 'hc failed'}`);
  }
  const existing = readBridgeStatus(paths.dir);
  if (existing && existing.alive && existing.pid && existing.pid !== process.pid) {
    throw new UsageError(`bridge already running for ${root} (pid ${existing.pid}) — use "bridge status" or "bridge stop"`);
  }
  const startedAt = Date.now();
  const state = { pending: 0, stopping: false, lastBeat: 0 };
  const beat = () => {
    const now = Date.now();
    if (now - state.lastBeat < BRIDGE_HEARTBEAT_MS) return;
    state.lastBeat = now;
    writeJsonAtomic(paths.statusFile, {
      pid: process.pid,
      version: VERSION,
      wtRoot: root,
      hc: HC,
      host: os.hostname(),
      startedAt,
      updatedAt: now,
      pending: state.pending,
    });
  };
  beat();
  const onSignal = () => {
    state.stopping = true;
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const handleFile = async (file) => {
    if (!file.endsWith('.json')) return;
    const full = path.join(paths.reqDir, file);
    let req;
    try {
      req = readJson(full);
    } catch {
      try {
        fs.unlinkSync(full);
      } catch {
        /* ignore */
      }
      return;
    }
    try {
      fs.unlinkSync(full);
    } catch {
      /* ignore */
    }
    const id = String(req.id || path.basename(file, '.json'));
    const resFile = path.join(paths.resDir, `${id}.json`);
    const args = Array.isArray(req.args) ? req.args.map(String) : null;
    const sub = args && args.length ? args[0] : '';
    if (!args || !BRIDGE_ALLOWED.includes(sub)) {
      writeJsonAtomic(resFile, {
        id,
        ok: false,
        status: 2,
        stdout: '',
        stderr: `bridge refused hc subcommand "${sub}" (allowed: ${BRIDGE_ALLOWED.join(', ')})`,
        ts: Date.now(),
      });
      return;
    }
    const rawTimeout = Number(req.timeoutMs);
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.min(rawTimeout, 600000) : 120000;
    state.pending++;
    beat();
    const r = await execBridgeHc(args, timeoutMs);
    state.pending--;
    writeJsonAtomic(resFile, { id, ok: r.ok, status: r.status, stdout: r.stdout, stderr: r.stderr, ts: Date.now() });
    appendBridgeLog(paths, `${id} ${sub} -> ${r.status}`);
  };

  const sweep = () => {
    try {
      for (const f of fs.readdirSync(paths.resDir)) {
        const fp = path.join(paths.resDir, f);
        try {
          if (Date.now() - fs.statSync(fp).mtimeMs > 10 * 60 * 1000) fs.unlinkSync(fp);
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
  };

  if (opts.once) {
    const files = fs.readdirSync(paths.reqDir).filter((f) => f.endsWith('.json'));
    await Promise.all(files.map(handleFile));
    try {
      fs.unlinkSync(paths.statusFile);
    } catch {
      /* ignore */
    }
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    return;
  }

  const interval = Number.isFinite(opts.interval) && opts.interval >= 20 ? opts.interval : 150;
  while (!state.stopping) {
    beat();
    let files = [];
    try {
      files = fs.readdirSync(paths.reqDir).filter((f) => f.endsWith('.json'));
    } catch {
      /* ignore */
    }
    // Fire concurrently so a long `hc wait` request never blocks other lanes.
    for (const f of files) handleFile(f);
    sweep();
    await new Promise((r) => setTimeout(r, interval));
  }
  try {
    const st = readBridgeStatus(paths.dir);
    if (st && st.pid === process.pid) fs.unlinkSync(paths.statusFile);
  } catch {
    /* ignore */
  }
  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);
}

function bridgeShortcutPath(root) {
  if (!IS_WIN) return null;
  const startup = path.join(
    process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
    'Microsoft',
    'Windows',
    'Start Menu',
    'Programs',
    'Startup'
  );
  const tag = crypto.createHash('sha1').update(path.resolve(root).toLowerCase()).digest('hex').slice(0, 8);
  return path.join(startup, `herdr-hc-team-bridge-${tag}.lnk`);
}

function installBridgeShortcut(root) {
  if (!IS_WIN) return null;
  const lnk = bridgeShortcutPath(root);
  fs.mkdirSync(path.dirname(lnk), { recursive: true });
  const tag = path.basename(lnk, '.lnk');
  const psFile = path.join(os.tmpdir(), `${tag}.ps1`);
  const esc = (s) => String(s).replace(/'/g, "''");
  const resolved = path.resolve(root);
  const ps = [
    `$s = (New-Object -ComObject WScript.Shell).CreateShortcut('${esc(lnk)}')`,
    `$s.TargetPath = '${esc(process.execPath)}'`,
    `$s.Arguments = '"${esc(SCRIPT)}" bridge serve --wt-root "${esc(resolved)}"'`,
    `$s.WorkingDirectory = '${esc(path.dirname(resolved))}'`,
    '$s.WindowStyle = 7',
    "$s.Description = 'herdr-hc-team desktop bridge'",
    '$s.Save()',
    '',
  ].join('\r\n');
  fs.writeFileSync(psFile, `\ufeff${ps}`, 'utf8');
  const r = exec('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psFile], { timeout: 30000 });
  try {
    fs.unlinkSync(psFile);
  } catch {
    /* ignore */
  }
  if (!r.ok) throw new Error(`could not create Startup shortcut: ${redact(r.stderr || r.stdout)}`);
  return lnk;
}

function startBridgeDetached(root) {
  const resolved = path.resolve(root);
  const paths = bridgePaths(resolved);
  fs.mkdirSync(paths.reqDir, { recursive: true });
  fs.mkdirSync(paths.resDir, { recursive: true });
  const out = fs.openSync(paths.logFile, 'a');
  let child;
  try {
    child = spawn(process.execPath, [SCRIPT, 'bridge', 'serve', '--wt-root', resolved], {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', out, out],
    });
  } finally {
    try {
      fs.closeSync(out);
    } catch {
      /* ignore */
    }
  }
  child.unref();
  for (let i = 0; i < 50; i++) {
    sleepSync(150);
    const st = readBridgeStatus(paths.dir);
    if (st && st.alive) return st;
  }
  throw new Error(`bridge did not become ready — check ${paths.logFile}`);
}

function cmdBridge(argv) {
  const { opts, positional } = parseArgs(argv, {
    values: ['wt-root', 'interval'],
    bools: ['help', 'json', 'once', 'no-start'],
  });
  if (opts.help) {
    console.log(BRIDGE_HELP);
    return;
  }
  const sub = (positional[0] || 'serve').toLowerCase();
  if (!['serve', 'install', 'status', 'stop', 'uninstall'].includes(sub)) {
    throw new UsageError(`unknown bridge action "${sub}" — use serve | install | status | stop | uninstall`);
  }
  let root = null;
  try {
    root = path.resolve(opts.wtRoot || findTeamRoot(process.cwd()));
  } catch {
    root = opts.wtRoot ? path.resolve(opts.wtRoot) : null;
  }
  if (!root) throw new UsageError('no team.json found — pass --wt-root <team root>');
  const paths = bridgePaths(root);
  ACTIVE_WT_ROOT = root;
  if (sub === 'serve') {
    return serveBridge(root, { once: !!opts.once, interval: Number(opts.interval) });
  }
  if (sub === 'status') {
    const st = readBridgeStatus(paths.dir);
    const info =
      st && st.alive
        ? {
            running: true,
            pid: st.pid,
            root: root,
            hc: st.hc,
            version: st.version,
            heartbeatAgeMs: st.ageMs,
            pending: st.pending || 0,
          }
        : {
            running: false,
            root: root,
            hint: `start it once from a desktop PowerShell: node "${SCRIPT}" bridge install --wt-root "${root}"`,
          };
    if (opts.json) console.log(JSON.stringify(info, null, 2));
    else if (info.running) {
      console.log(
        `bridge: running (pid ${info.pid}, heartbeat ${Math.round(info.heartbeatAgeMs / 100) / 10}s ago, pending ${info.pending}) — ${info.root}`
      );
    } else {
      console.log(`bridge: not running for ${info.root}\n${info.hint}`);
    }
    return;
  }
  if (sub === 'stop') {
    const st = readBridgeStatus(paths.dir);
    if (!st || !st.pid || !st.alive) {
      try {
        fs.unlinkSync(paths.statusFile);
      } catch {
        /* no stale status */
      }
      console.log('bridge: not running');
      return;
    }
    try {
      process.kill(st.pid);
    } catch (e) {
      if (e && e.code !== 'ESRCH') throw new Error(`could not stop bridge pid ${st.pid}: ${e.message}`);
    }
    for (let i = 0; i < 30; i++) {
      if (!bridgePidAlive(st.pid)) break;
      sleepSync(100);
    }
    if (bridgePidAlive(st.pid)) throw new Error(`bridge pid ${st.pid} is still alive after stop`);
    try {
      const now = readJson(paths.statusFile);
      if (Number(now.pid) === Number(st.pid)) fs.unlinkSync(paths.statusFile);
    } catch {
      /* already removed by the bridge on graceful exit */
    }
    console.log(`bridge: stopped (pid ${st.pid})`);
    return;
  }
  if (sub === 'install') {
    const probe = runBin(HC, ['ls', '--json'], { timeout: 15000 });
    if (!probe.ok && isHcPipeDenied(probe)) {
      throw new UsageError(
        'bridge install must run in a normal desktop PowerShell — this session cannot access the herdr-core pipe (os error 5)'
      );
    }
    const shortcut = installBridgeShortcut(root);
    let st = readBridgeStatus(paths.dir);
    if (!(st && st.alive) && !opts.noStart) st = startBridgeDetached(root);
    console.log(`bridge: installed for ${root}`);
    if (shortcut) console.log(`autostart: ${shortcut} (runs at Windows logon)`);
    else console.log(`autostart: not configured on ${process.platform} — run: node "${SCRIPT}" bridge serve --wt-root "${root}"`);
    if (st && st.alive) console.log(`bridge: running (pid ${st.pid})`);
    else console.log('bridge: not started (--no-start)');
    return;
  }
  if (sub === 'uninstall') {
    const lnk = bridgeShortcutPath(root);
    if (lnk && fs.existsSync(lnk)) {
      fs.unlinkSync(lnk);
      console.log(`removed autostart: ${lnk}`);
    } else if (IS_WIN) {
      console.log('autostart: none found');
    }
    const st = readBridgeStatus(paths.dir);
    if (st && st.alive && st.pid) {
      try {
        process.kill(st.pid);
        for (let i = 0; i < 30 && bridgePidAlive(st.pid); i++) sleepSync(100);
        console.log(`stopped bridge pid ${st.pid}`);
      } catch (e) {
        if (e && e.code !== 'ESRCH') console.log(`could not stop bridge pid ${st.pid}: ${e.message}`);
      }
    }
    try {
      const still = readJson(paths.statusFile);
      if (!bridgePidAlive(Number(still.pid))) fs.unlinkSync(paths.statusFile);
    } catch {
      /* no status file */
    }
    console.log('bridge: uninstalled');
  }
}

function cmdDoctor(argv) {
  const { opts, positional } = parseArgs(argv, { values: ['wt-root'], bools: ['help'] });
  if (opts.help) {
    console.log(`Usage: node team.mjs doctor [repo] [--wt-root <dir>]

Checks node, git, hc, herdr-app and repo readiness. Also probes hc/herdr-app versions and the
JSON/flag capabilities team.mjs depends on, with an actionable hint when something is off.
With a team root (--wt-root or discovered from cwd), also reports whether the desktop hc bridge
is running (needed when this command runs inside a Windows sandbox such as CodexSandboxOffline).`);
    return;
  }
  let bridgeRoot = null;
  if (opts.wtRoot) bridgeRoot = path.resolve(opts.wtRoot);
  else {
    try {
      bridgeRoot = findTeamRoot(process.cwd());
    } catch {
      bridgeRoot = null;
    }
  }
  if (bridgeRoot) ACTIVE_WT_ROOT = bridgeRoot;
  const checks = [];
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  checks.push(['node >= 18', nodeMajor >= 18, process.versions.node, true]);

  const g = exec('git', ['--version']);
  checks.push(['git', g.ok, g.ok ? g.stdout.trim() : 'missing', true]);

  const h = runBin(HC, ['--version'], { timeout: 8000 });
  const hDenied = !h.ok && (isHcPipeDenied(h) || /os error 5|拒绝访问/i.test(`${h.stderr || ''}\n${h.stdout || ''}`));
  checks.push([
    'hc (herdr-core)',
    h.ok,
    h.ok ? (h.stdout || h.stderr).trim().split(/\r?\n/)[0] : hDenied ? 'installed but pipe access denied (cannot access its pipe)' : 'missing (install herdr-core or set HC_BIN)',
    true,
  ]);
  if (hDenied) {
    checks.push([
      'hc pipe',
      false,
      `this process cannot open the herdr-core pipe (Windows sandbox account such as CodexSandboxOffline?). ` +
        `Run team.mjs from a normal desktop PowerShell, start the desktop relay once from there with ` +
        `"node ${SCRIPT} bridge install --wt-root <team root>" (a sandboxed agent then uses it automatically), ` +
        `or start the agent with its sandbox disabled`,
      false,
    ]);
  }
  if (h.ok) {
    const p = probeHc();
    const capsOk = p.lsOk && p.helpOk;
    let detail;
    if (capsOk) {
      detail = `${p.version || 'hc'}; ${p.lsDetail}; supports wait/send/label`;
    } else {
      const bad = [];
      if (!p.lsOk) bad.push(p.lsDetail);
      if (!p.helpOk) {
        bad.push(
          p.missingSubs.length
            ? `hc --help lacks: ${p.missingSubs.join(', ')}`
            : 'hc --help failed'
        );
      }
      detail = !p.lsOk && /cannot open its pipe/.test(p.lsDetail)
        ? bad.join('; ')
        : `${bad.join('; ')} — update herdr-core (hc --version / hc ls --json) or check HC_BIN`;
    }
    checks.push(['hc capabilities', capsOk, detail, true]);
  }

  if (bridgeRoot) {
    const bs = readBridgeStatus(bridgePaths(bridgeRoot).dir);
    const okB = !!(bs && bs.alive);
    checks.push([
      'hc bridge',
      okB,
      okB
        ? `running (pid ${bs.pid}, heartbeat ${Math.round(bs.ageMs / 100) / 10}s ago)`
        : `not running (optional; needed if this process is sandboxed — desktop PowerShell: node "${SCRIPT}" bridge install --wt-root "${bridgeRoot}")`,
      false,
    ]);
  }

  const aVer = appVersion();
  checks.push([
    'herdr-app',
    !!aVer,
    aVer || 'version unavailable (optional; Ctrl+click / herdr-app --version)',
    false,
  ]);

  const layout = appLayout();
  checks.push(['herdr-app window', !!layout, layout ? `${layout.spaces.length} space(s)` : 'not reachable (optional; use --ui hc)', false]);

  let repo = null;
  try {
    repo = repoTop(positional[0] || process.cwd());
    checks.push(['git repo', true, repo, true]);
  } catch (e) {
    checks.push(['git repo', false, `${e.message} (pass a repo path: doctor <repo>)`, true]);
  }

  let failed = 0;
  for (const [label, ok, detail, hard] of checks) {
    const tag = ok ? 'ok  ' : hard ? 'FAIL' : 'warn';
    if (!ok && hard) failed++;
    console.log(`[${tag}] ${label}: ${detail}`);
  }
  if (failed) {
    console.error(`\n${failed} required check(s) failed.`);
    process.exitCode = 1;
  } else {
    console.log('\nready. Example: node team.mjs up --name Demo --repo . --lanes api,ui');
  }
}

/* ------------------------------------------------------------------ */
/* main                                                                */
/* ------------------------------------------------------------------ */

function main(argv = process.argv.slice(2)) {
  const cmd = argv[0];
  const rest = argv.slice(1);
  if (BACKEND_NAME !== 'herdr') {
    throw new UsageError(`unknown HC_TEAM_BACKEND "${BACKEND_NAME}" — supported backends: herdr`);
  }
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log(MAIN_HELP);
    return;
  }
  if (cmd === '--version' || cmd === '-V') {
    console.log(VERSION);
    return;
  }
  switch (cmd) {
    case 'up':
      cmdUp(rest);
      break;
    case 'status':
      cmdStatus(rest);
      break;
    case 'assign':
      cmdAssign(rest);
      break;
    case 'send':
      cmdSend(rest);
      break;
    case 'collect':
      cmdCollect(rest);
      break;
    case 'wait':
      cmdWait(rest);
      break;
    case 'brief':
      cmdBrief(rest);
      break;
    case 'accept':
      cmdAccept(rest);
      break;
    case 'verify':
      cmdVerify(rest);
      break;
    case 'approve':
      cmdApprove(rest);
      break;
    case 'hooks':
      cmdHooks(rest);
      break;
    case 'stats':
      cmdStats(rest);
      break;
    case 'remember':
      cmdRemember(rest);
      break;
    case 'memory':
      cmdMemory(rest);
      break;
    case 'recover':
    case 'revive':
      cmdRecover(rest);
      break;
    case 'down':
      cmdDown(rest);
      break;
    case 'lock':
      cmdLock(rest);
      break;
    case 'info':
      cmdInfo(rest);
      break;
    case 'doctor':
      cmdDoctor(rest);
      break;
    case 'bridge':
      return cmdBridge(rest);
    default:
      throw new UsageError(`unknown command "${cmd}". Run with --help.`);
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (invokedPath === resolveKeyUrl()) {
  Promise.resolve()
    .then(() => main())
    .catch((e) => {
      if (e instanceof UsageError) {
        console.error(`error: ${e.message}`);
        process.exitCode = 2;
      } else {
        console.error(`error: ${e?.message || e}`);
        process.exitCode = 1;
      }
    });
}
