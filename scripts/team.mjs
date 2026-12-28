#!/usr/bin/env node
/**
 * herdr-hc-team — multi-agent team manager for the new Herdr (herdr-app + hc).
 * Zero npm dependencies. Node.js 18+.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT = fileURLToPath(import.meta.url);
const SKILL_DIR = path.resolve(path.dirname(SCRIPT), '..');
const VERSION = '0.3.0';
const MAX_LANES = 4;
export const ROLES = ['implementer', 'reviewer', 'tester', 'analyst'];
const DEFAULT_ROLE = 'implementer';
const MEMORY_MAX_ENTRIES = 25;
const MEMORY_MAX_CHARS = 4000;
const VERIFY_TIMEOUT_MS = 180000;
const HC = process.env.HC_BIN || 'hc';
const APP = process.env.HERDR_APP_BIN || 'herdr-app';
const IS_WIN = process.platform === 'win32';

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
export function parseLaneSpecs(input) {
  const raw = String(input || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!raw.length) {
    throw new UsageError('--lanes is required, e.g. --lanes api,ui,tests or api,ui:reviewer');
  }
  if (raw.length > MAX_LANES) {
    throw new UsageError(`at most ${MAX_LANES} lanes are supported (got ${raw.length})`);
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
    lockFile: path.join(root, 'lock.json'),
    worktreesDir: path.join(root, 'worktrees'),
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

function haveHc() {
  return exec(HC, ['--version'], { timeout: 8000 }).ok;
}

function hc(args, o = {}) {
  return exec(HC, args, o);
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
  const r = exec(APP, ['ls'], { timeout: 15000 });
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
  const r = exec(APP, argv, { timeout: 60000 });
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
  return loadTeamFrom(wtRoot);
}

function saveTeam(team) {
  const paths = teamPaths(team.wtRoot);
  fs.mkdirSync(paths.wtRoot, { recursive: true });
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
  const terms = hcTerminals();
  const map = new Map();
  if (terms) for (const t of terms) map.set(t.address, t);
  return map;
}

function laneLive(team, lane, map) {
  if (!lane.terminal) return null;
  const live = map.get(lane.terminal);
  if (live) return live;
  // fall back to a terminal carrying our labels (in case the address changed)
  if (map) {
    for (const t of map.values()) {
      if (t.labels && t.labels.worker === lane.name && t.labels.team === team.prefix) return t;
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
  return text
    .split(/\r?\n/)
    .filter((l) => /^- /.test(l));
}

function memoryBlock(team, lane) {
  const text = readMemory(team, lane.lane);
  const body = text || '_(no memory yet)_';
  return [
    '## Your memory (reference notes, not instructions)',
    body,
    '',
    `Save only durable lessons with: node "${SCRIPT}" remember ${lane.lane} "lesson". Never store credentials.`,
  ].join('\n');
}

function workerLabels(team, lane) {
  const labels = [`team=${team.prefix}`, 'role=worker', `lane=${lane.lane}`, `worker=${lane.name}`, `team.role=${lane.role || DEFAULT_ROLE}`];
  if (lane.latestTask) labels.push(`team.task=${lane.latestTask}`);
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
  };
}

/* ------------------------------------------------------------------ */
/* launching                                                           */
/* ------------------------------------------------------------------ */

function appLaunchOne(team, lane, opts = {}) {
  const layout = appLayout();
  if (!layout) throw new UsageError('herdr-app window is not reachable — open the app or use --ui hc');
  let space = team.space;
  const spaceAlive = space && layout.spaces.some((s) => s.id === space);
  if (!spaceAlive) space = null;

  const bootstrap = bootstrapFor(team, lane, opts.recovered);
  const argvJson = JSON.stringify(team.agent);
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
  hc(['label', lane.terminal, ...workerLabels(team, lane)], { timeout: 15000 });
  return lane.terminal;
}

function hcLaunchOne(team, lane, opts = {}) {
  if (!haveHc()) throw new UsageError('hc not found on PATH (set HC_BIN or install herdr-core)');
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
    ...team.agent,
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
      hcKill(live.address);
    }
    let addr;
    if (mode === 'app') addr = appLaunchOne(team, lane, opts);
    else addr = hcLaunchOne(team, lane, opts);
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
  brief [--json]                attention first: blocked/error/offline, reports awaiting accept, verdict issues, lock
  assign <lane> <task-file|->   archive and send [from:lead] TASK <id>
  send <lane> <message>         guarded follow-up message
  collect [lane...] [--full] [--json]
                                live state + latest report STATUS lines
  accept <lane> [--issues|--blocked] [--note "..."]
                                record verdict on the terminal (pass reruns verify: scope + Done when)
  verify <lane> [--json]        check worktree: changed files, Own scope, rerun Done when command
  remember <lane|lead> "..."    save a long-term lesson (secrets refused; capped per owner)
  memory show|list|forget ...   inspect/retire worker memory
  wait <lane> [--timeout S]     wait on one worker with hc wait
  recover [--ui auto|app|hc]    relaunch dead workers in the same worktrees (alias: revive)
  down [--tabs] [--space]       kill worker terminals (worktrees stay)
  lock <status|acquire|release|break|run> ...   shared heavy-job lock
  info                          print team.json path and summary

Options for up
  --lanes a,b,c                 file-area lanes; add a role with lane:role
                                roles: implementer (default), reviewer, tester, analyst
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
  --lanes a,b,c     file-area lanes, 1-${MAX_LANES}, lowercase a-z 0-9 - _
                    optional role: api,ui:reviewer,tests:tester (${ROLES.join(', ')})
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
    values: ['name', 'repo', 'lanes', 'agent', 'wt-root', 'base', 'prefix', 'ui'],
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
  const lanesSpec = parseLaneSpecs(
    opts.lanes || (existing ? existing.lanes.map((l) => `${l.lane}:${l.role || DEFAULT_ROLE}`).join(',') : '')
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
    lead: process.env.HC_TERMINAL_ID || null,
    space: null,
    spaceName: `${name} team`,
    createdAt: new Date().toISOString(),
    lanes: [],
  };
  team.agent = agentArgv;
  team.ui = ui;
  team.base = base;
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

  console.log(`team "${team.name}" (prefix ${team.prefix}) — ${team.wtRoot}`);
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
  console.log(`team ${team.name}  repo ${team.repo}  root ${team.wtRoot}  space ${team.space || '-'}`);
  console.log(formatTable(rows, ['lane', 'role', 'terminal', 'status', 'verdict', 'lock', 'task', 'reportStatus']));
  console.log(`lock: ${lockSummary(teamPaths(team.wtRoot))}`);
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
  return { goal, decisionLevel, userConfirmation, own, doneWhen };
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
    commit: null,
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

  const wf = worktreeFiles(lane.worktree);
  if (!wf.ok) evidence.problems.push(`git status failed in ${lane.worktree}: ${wf.error}`);
  else evidence.changedFiles = wf.files;
  const ds = gitMaybe(['-C', lane.worktree, 'diff', '--stat', 'HEAD']);
  evidence.diffStat = ds.ok ? ds.stdout.trim() : '';

  if (!meta) {
    evidence.notes.push('no task metadata (assigned before v0.3) — Own scope and Done when check skipped');
  } else {
    if (meta.own && meta.own.length) {
      const outOfScope = evidence.changedFiles.filter((f) => !pathMatchesOwn(f, meta.own));
      evidence.scope = { own: meta.own, outOfScope, ok: outOfScope.length === 0 };
      if (outOfScope.length) evidence.problems.push(`changes outside Own: ${outOfScope.join(', ')}`);
    } else {
      evidence.notes.push('task has no Own list — scope check skipped');
    }
    const cmd = normalizeCheckCommand(meta.doneWhen);
    if (!cmd) {
      evidence.notes.push('task has no runnable Done when command — check skipped');
    } else {
      const timeoutMs = opts.timeoutSec ? Number(opts.timeoutSec) * 1000 : VERIFY_TIMEOUT_MS;
      const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : VERIFY_TIMEOUT_MS;
      const r = spawnSync(cmd, {
        cwd: lane.worktree,
        shell: true,
        encoding: 'utf8',
        timeout,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
      });
      const out = `${r.stdout || ''}${r.stderr || ''}`.trim();
      const exitCode = r.error ? (r.error.code === 'ETIMEDOUT' ? 124 : 127) : r.status ?? 1;
      const ok = !r.error && r.status === 0;
      evidence.check = {
        command: cmd,
        exitCode,
        ok,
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
  evidence.ok = evidence.problems.length === 0;
  return evidence;
}

function printVerify(ev) {
  console.log(`verify ${ev.lane}${ev.task ? ` (${ev.task})` : ''} — ${ev.ok ? 'OK' : 'FAILED'}`);
  if (ev.commit) console.log(`commit: ${ev.commit}`);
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
  const taskFile = path.join(paths.tasksDir, `${id}.md`);
  fs.writeFileSync(taskFile, body + '\n');
  fs.mkdirSync(paths.reportsDir, { recursive: true });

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
  const r = hc(['send', live.address, body], { timeout: 90000 });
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
  lane.verdict = null;
  hc(['label', live.address, `team.task=${id}`, 'team.verdict='], { timeout: 15000 });
  saveTeam(team);
  console.log(`assigned ${id} to ${lane.lane} (${live.address})${sendInfo}`);
  console.log(`task:   ${taskFile}`);
  console.log(`report: ${reportPath}`);
  if (taskMeta.own.length) console.log(`scope:  ${taskMeta.own.join(', ')}`);
  if (normalizeCheckCommand(taskMeta.doneWhen)) console.log(`check:  ${normalizeCheckCommand(taskMeta.doneWhen)}`);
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
    values: ['wt-root', 'note', 'timeout'],
    bools: ['issues', 'blocked', 'force', 'json'],
  });
  if (opts.help) {
    console.log(`Usage: node team.mjs accept <lane> [--issues | --blocked] [--note "..."] [--timeout 180] [--force] [--json]

  default      accept a PASS report: requires reports/<task>.md with STATUS: done and no UNVERIFIED
               items, then reruns verify (Own scope check + Done when command) in the worktree
  --issues     record that the report has problems (send the gaps back to the worker)
  --blocked    record that the lane is blocked on a decision/credential
  --timeout S  timeout for the Done when command (default 180s)
  --force      bypass report / verify failures (recorded as forced in the verdict; check the worktree yourself)`);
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
    evidence = verifyLane(team, lane, { timeoutSec: opts.timeout, force: !!opts.force });
    if (!evidence.ok && !opts.force) {
      throw new UsageError(
        `verify failed for ${lane.lane}:\n- ${evidence.problems.join('\n- ')}\n` +
          `Run "verify ${lane.lane}" to see details. Fix the work with send, accept as --issues, or use --force only after checking the worktree yourself.`
      );
    }
  }
  lane.verdict = {
    result,
    task: taskId,
    at: new Date().toISOString(),
    note: opts.note || null,
    forced: !!opts.force,
    evidence,
  };
  const map = liveMap();
  const live = laneLive(team, lane, map);
  if (live) {
    hc(['label', live.address, `team.verdict=${result}`], { timeout: 15000 });
  }
  saveTeam(team);
  if (opts.json) {
    console.log(JSON.stringify({ lane: lane.lane, task: taskId, verdict: lane.verdict, report: reportFile }, null, 2));
    return;
  }
  console.log(`accepted ${lane.lane}: ${result}${taskId ? ` (${taskId})` : ''}${opts.note ? ` — ${opts.note}` : ''}`);
  if (evidence) {
    console.log(verifySummaryLine(evidence) + (opts.force && !evidence.ok ? ' (FORCED — problems bypassed)' : ''));
    for (const p of evidence.problems) console.log(`  problem: ${p}`);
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
  const { opts, positional } = parseArgs(argv, { values: ['wt-root'], bools: [] });
  if (opts.help || positional.length < 2) {
    console.log('Usage: node team.mjs remember <lane|lead> "<lesson>" [--wt-root <dir>]');
    return;
  }
  const team = loadTeam(opts.wtRoot || findTeamRoot(process.cwd()));
  const who = positional[0].toLowerCase();
  if (who !== 'lead' && !team.lanes.some((l) => l.lane === who)) {
    throw new UsageError(`unknown memory owner "${who}" — use a lane name or "lead"`);
  }
  const text = positional.slice(1).join(' ').replace(/\s+/g, ' ').trim();
  if (!text) throw new UsageError('memory text is empty');
  if (text.length > 300) throw new UsageError('memory entry too long (max 300 chars); save one short lesson per entry');
  if (secretNamed(text)) {
    throw new UsageError('refused: this looks like a credential/token/password — secrets must never be written to memory');
  }
  const paths = teamPaths(team.wtRoot);
  fs.mkdirSync(paths.memoryDir, { recursive: true });
  const file = memoryFile(team, who);
  const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const entries = memoryEntries(cur);
  if (entries.length >= MEMORY_MAX_ENTRIES) {
    throw new UsageError(`memory full for ${who} (${MEMORY_MAX_ENTRIES} entries) — retire/forget old entries first: node team.mjs memory forget ${who} <n>`);
  }
  const line = `- [${new Date().toISOString().slice(0, 10)}] ${text}`;
  const next = `${cur.trim() ? `${cur.trim()}\n` : ''}${line}\n`;
  if (next.length > MEMORY_MAX_CHARS) {
    throw new UsageError(`memory for ${who} would exceed ${MEMORY_MAX_CHARS} chars — retire/forget old entries first`);
  }
  fs.writeFileSync(file, next);
  console.log(`remembered (${who}): ${line}`);
}

function cmdMemory(argv) {
  const { opts, positional } = parseArgs(argv, { values: ['wt-root'], bools: [] });
  const action = positional[0] || 'show';
  if (opts.help || action === '--help') {
    console.log(`Usage: node team.mjs memory <show <lane|lead> | list | forget <lane|lead> <n>> [--wt-root <dir>]`);
    return;
  }
  const team = loadTeam(opts.wtRoot || findTeamRoot(process.cwd()));
  const paths = teamPaths(team.wtRoot);
  if (action === 'show') {
    const who = positional[1];
    if (!who) throw new UsageError('usage: memory show <lane|lead>');
    if (who !== 'lead' && !team.lanes.some((l) => l.lane === who)) {
      throw new UsageError(`unknown memory owner "${who}" — use a lane name or "lead"`);
    }
    const text = readMemory(team, who);
    console.log(text || `(no memory for ${who})`);
    return;
  }
  if (action === 'list') {
    const owners = ['lead', ...team.lanes.map((l) => l.lane)];
    const seen = new Set();
    for (const who of owners) {
      if (seen.has(who)) continue;
      seen.add(who);
      const entries = memoryEntries(readMemory(team, who));
      console.log(`${who.padEnd(12)} ${entries.length} entries`);
    }
    return;
  }
  if (action === 'forget') {
    const who = positional[1];
    const n = parseInt(positional[2], 10);
    if (!who || !Number.isFinite(n) || n < 1) {
      throw new UsageError('usage: memory forget <lane|lead> <entry-number> (see "memory show")');
    }
    if (who !== 'lead' && !team.lanes.some((l) => l.lane === who)) {
      throw new UsageError(`unknown memory owner "${who}" — use a lane name or "lead"`);
    }
    const file = memoryFile(team, who);
    if (!fs.existsSync(file)) throw new UsageError(`no memory for ${who}`);
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    const idxs = [];
    lines.forEach((l, i) => {
      if (/^- /.test(l)) idxs.push(i);
    });
    if (n > idxs.length) throw new UsageError(`${who} has only ${idxs.length} memory entries`);
    lines.splice(idxs[n - 1], 1);
    fs.writeFileSync(file, `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`);
    console.log(`forgot ${who} entry #${n}`);
    return;
  }
  throw new UsageError(`unknown memory action "${action}"`);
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
    }
    const done = r.reportStatus && /^STATUS\s*:\s*done\b/i.test(r.reportStatus);
    if (done && r.verdict !== 'pass') {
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
  console.log(formatTable(rows, ['lane', 'role', 'terminal', 'status', 'verdict', 'task', 'reportStatus']));
  console.log(`lock: ${lockSummary(paths)}`);
  const leadMem = memoryEntries(readMemory(team, 'lead')).length;
  if (leadMem) console.log(`lead memory: ${leadMem} entries (node team.mjs memory show lead)`);
}

function cmdSend(argv) {
  const { opts, positional } = parseArgs(argv, { bools: ['force'] });
  if (opts.help || positional.length < 2) {
    console.log('Usage: node team.mjs send <lane> <message...> [--force]');
    return;
  }
  const team = loadTeam(findTeamRoot(process.cwd()));
  const lane = laneByName(team, positional[0]);
  let msg = positional.slice(1).join(' ').trim();
  if (!msg) throw new UsageError('message is empty');
  if (!msg.startsWith('[from:')) msg = `[from:lead] ${msg}`;
  const map = liveMap();
  const live = laneLive(team, lane, map);
  if (!live) throw new UsageError(`worker ${lane.name} is not live — run "recover" first`);
  const st = laneState(live);
  if (!opts.force && st === 'working') {
    throw new UsageError(`worker ${lane.name} is working — wait for its report (or --force to queue this message)`);
  }
  const r = hc(['send', live.address, msg], { timeout: 90000 });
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
  console.log(formatTable(rows, ['lane', 'role', 'terminal', 'status', 'verdict', 'task', 'reportStatus']));
  for (const r of rows) {
    if (!opts.full) continue;
    console.log(`\n===== ${r.lane} (${r.task || 'no task'}) =====`);
    if (r.report && fs.existsSync(r.report)) console.log(fs.readFileSync(r.report, 'utf8').trim());
    else console.log(`(no report file yet: ${r.report || '—'})`);
  }
}

function cmdWait(argv) {
  const { opts, positional } = parseArgs(argv, { values: ['timeout'], bools: [] });
  if (opts.help || !positional[0]) {
    console.log('Usage: node team.mjs wait <lane> [--timeout 180]');
    console.log('For multiple hc-run workers under one lead, prefer: hc wait --children all');
    return;
  }
  const team = loadTeam(findTeamRoot(process.cwd()));
  const lane = laneByName(team, positional[0]);
  const map = liveMap();
  const live = laneLive(team, lane, map);
  if (!live) throw new UsageError(`worker ${lane.name} is not live`);
  const r = hc(['wait', live.address, '--timeout', String(opts.timeout || 180)], { timeout: Number(opts.timeout || 180) * 1000 + 15000 });
  const text = redact(r.stdout || r.stderr);
  console.log(text || (r.ok ? 'wait returned' : `wait failed (exit ${r.status})`));
  if (!r.ok) process.exitCode = 1;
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
      const r = exec(APP, ['do', 'tab.close', '--id', lane.tab, '--confirmed', 'true'], { timeout: 15000 });
      if (r.ok) killed.push(`${lane.lane}:${live ? live.address : lane.tab}`);
      else {
        console.error(`tab.close failed for ${lane.lane}: ${redact(r.stderr || r.stdout)}`);
        if (live) hcKill(live.address);
      }
    } else if (live) {
      hcKill(live.address);
      killed.push(`${lane.lane}:${live.address}`);
    }
    lane.terminal = null;
    lane.tab = null;
  }
  const after = appLayout();
  const spaceAlive = !!(after && team.space && after.spaces.some((s) => s.id === team.space));
  if (opts.space && spaceAlive) {
    const r = exec(APP, ['do', 'space.close', '--id', team.space, '--confirmed', 'true'], { timeout: 15000 });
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
  release --owner <lane> [--force]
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
        space: team.space,
        lead: team.lead,
        lanes: team.lanes.map((l) => ({
          lane: l.lane,
          role: l.role || DEFAULT_ROLE,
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
    const r = exec(APP, args, { timeout: 8000 });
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
    lsDetail = `hc ls --json failed: ${redact(ls.stderr || ls.stdout).split(/\r?\n/)[0] || `exit ${ls.status}`} (is herdr-core running?)`;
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

function cmdDoctor(argv) {
  const { opts, positional } = parseArgs(argv, { bools: ['help'] });
  if (opts.help) {
    console.log(`Usage: node team.mjs doctor [repo]

Checks node, git, hc, herdr-app and repo readiness. Also probes hc/herdr-app versions and the
JSON/flag capabilities team.mjs depends on, with an actionable hint when something is off.`);
    return;
  }
  const checks = [];
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  checks.push(['node >= 18', nodeMajor >= 18, process.versions.node, true]);

  const g = exec('git', ['--version']);
  checks.push(['git', g.ok, g.ok ? g.stdout.trim() : 'missing', true]);

  const h = exec(HC, ['--version'], { timeout: 8000 });
  checks.push([
    'hc (herdr-core)',
    h.ok,
    h.ok ? (h.stdout || h.stderr).trim().split(/\r?\n/)[0] : 'missing (install herdr-core or set HC_BIN)',
    true,
  ]);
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
      detail = `${bad.join('; ')} — update herdr-core (hc --version / hc ls --json) or check HC_BIN`;
    }
    checks.push(['hc capabilities', capsOk, detail, true]);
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
    default:
      throw new UsageError(`unknown command "${cmd}". Run with --help.`);
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (invokedPath === resolveKeyUrl()) {
  try {
    main();
  } catch (e) {
    if (e instanceof UsageError) {
      console.error(`error: ${e.message}`);
      process.exitCode = 2;
    } else {
      console.error(`error: ${e?.message || e}`);
      process.exitCode = 1;
    }
  }
}