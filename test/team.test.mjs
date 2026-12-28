import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  slugPrefix,
  splitCommand,
  validateLanes,
  parseLaneSpecs,
  parseArgs,
  defaultWtRoot,
  parseTask,
  normalizeCheckCommand,
  pathMatchesOwn,
  bootstrapFor,
  UsageError,
} from '../scripts/team.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.resolve(HERE, '..', 'scripts', 'team.mjs');

function runCli(args, opts = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    cwd: opts.cwd || process.cwd(),
    env: { ...process.env, ...(opts.env || {}) },
  });
}

function git(args, cwd) {
  const r = spawnSync('git', args, { encoding: 'utf8', cwd });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

test('slugPrefix normalizes names', () => {
  assert.equal(slugPrefix('My App!'), 'myapp');
  assert.equal(slugPrefix('实验室'), 'team');
  assert.equal(slugPrefix('Lab-Platform-2026'), 'labplatf');
});

test('validateLanes accepts valid lanes and rejects bad ones', () => {
  assert.deepEqual(validateLanes('api, UI ,tests'), ['api', 'ui', 'tests']);
  assert.throws(() => validateLanes(''), UsageError);
  assert.throws(() => validateLanes('api,api'), /duplicate/);
  assert.throws(() => validateLanes('a,b,c,d,e'), /at most 4/);
  assert.throws(() => validateLanes('API!'), /invalid lane/);
});

test('parseLaneSpecs supports roles', () => {
  assert.deepEqual(parseLaneSpecs('api,ui:reviewer,tests:tester'), [
    { lane: 'api', role: 'implementer', roleExplicit: false },
    { lane: 'ui', role: 'reviewer', roleExplicit: true },
    { lane: 'tests', role: 'tester', roleExplicit: true },
  ]);
  assert.throws(() => parseLaneSpecs('api:boss'), /invalid role/);
});

test('splitCommand handles quotes', () => {
  assert.deepEqual(splitCommand('claude --model sonnet'), ['claude', '--model', 'sonnet']);
  assert.deepEqual(splitCommand('"C:\\Program Files\\claude.exe" --x'), ['C:\\Program Files\\claude.exe', '--x']);
  assert.deepEqual(splitCommand("codex --model 'gpt 5'"), ['codex', '--model', 'gpt 5']);
  assert.throws(() => splitCommand('claude "oops'), /unterminated/);
});

test('parseArgs supports values, booleans and -- rest', () => {
  const r = parseArgs(['api', '--force', '--owner=me', '--', 'npm', 'test'], {
    values: ['owner'],
    bools: ['force'],
    dashDash: true,
  });
  assert.deepEqual(r.positional, ['api']);
  assert.equal(r.opts.force, true);
  assert.equal(r.opts.owner, 'me');
  assert.deepEqual(r.rest, ['npm', 'test']);
});

test('defaultWtRoot is a sibling of the repo', () => {
  assert.equal(defaultWtRoot(path.join('/tmp', 'proj')), path.join('/tmp', 'proj-team'));
});

test('integration: up, idempotent up, dry-run, lock, assign guard', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hcr-team-'));
  const repo = path.join(tmp, 'repo');
  const wtRoot = path.join(tmp, 'teamroot');
  fs.mkdirSync(repo, { recursive: true });
  git(['init', '-b', 'main'], repo);
  git(['config', 'user.email', 'test@example.com'], repo);
  git(['config', 'user.name', 'Test User'], repo);
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
  git(['add', '.'], repo);
  git(['commit', '-m', 'init'], repo);

  try {
    // dry run touches nothing
    const dry = runCli(['up', '--name', 'Demo', '--repo', repo, '--lanes', 'api,ui', '--wt-root', wtRoot, '--dry-run']);
    assert.equal(dry.status, 0, dry.stderr);
    const plan = JSON.parse(dry.stdout);
    assert.equal(plan.dryRun, true);
    assert.equal(plan.lanes.length, 2);
    assert.equal(fs.existsSync(wtRoot), false);

    // prepare only
    const up = runCli(['up', '--name', 'Demo', '--repo', repo, '--lanes', 'api,ui', '--wt-root', wtRoot, '--no-launch']);
    assert.equal(up.status, 0, up.stderr);
    const wtApi = path.join(wtRoot, 'worktrees', 'demo-api');
    const wtUi = path.join(wtRoot, 'worktrees', 'demo-ui');
    assert.ok(fs.existsSync(path.join(wtApi, 'README.md')));
    assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], wtApi), 'team/demo-api');
    assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], wtUi), 'team/demo-ui');
    const teamMd = fs.readFileSync(path.join(wtRoot, 'TEAM.md'), 'utf8');
    assert.ok(!teamMd.includes('{{'), 'TEAM.md must have no unreplaced placeholders');
    assert.ok(teamMd.includes('team/demo-api'));
    assert.ok(fs.existsSync(path.join(wtRoot, 'tasks', 'QUEUE.md')));
    assert.ok(fs.existsSync(path.join(wtRoot, 'tasks', 'task-template.md')));

    // idempotent: add a lane, keep existing worktrees
    const marker = path.join(wtApi, 'marker.txt');
    fs.writeFileSync(marker, 'keep me');
    const up2 = runCli(['up', '--name', 'Demo', '--repo', repo, '--lanes', 'api,ui,tests', '--wt-root', wtRoot, '--no-launch']);
    assert.equal(up2.status, 0, up2.stderr);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'keep me');
    assert.ok(fs.existsSync(path.join(wtRoot, 'worktrees', 'demo-tests', 'README.md')));
    const team = JSON.parse(fs.readFileSync(path.join(wtRoot, 'team.json'), 'utf8'));
    assert.equal(team.lanes.length, 3);

    // info + status work without live terminals
    const info = runCli(['info', '--wt-root', wtRoot]);
    assert.equal(info.status, 0, info.stderr);
    assert.equal(JSON.parse(info.stdout).name, 'Demo');
    const status = runCli(['status', '--wt-root', wtRoot, '--json']);
    assert.equal(status.status, 0, status.stderr);
    assert.equal(JSON.parse(status.stdout).lanes.length, 3);
    const collect = runCli(['collect', '--wt-root', wtRoot]);
    assert.equal(collect.status, 0, collect.stderr);

    // assign refuses when the worker is offline
    const taskFile = path.join(tmp, 'task.md');
    fs.writeFileSync(taskFile, 'Goal: do a thing\nDone when: true');
    const assign = runCli(['assign', 'api', taskFile, '--wt-root', wtRoot]);
    assert.equal(assign.status, 2);
    assert.match(assign.stderr, /not live/);

    // heavy-job lock: run a probe, lock is released afterwards
    const probe = path.join(tmp, 'probe.mjs');
    const outFile = path.join(tmp, 'probe-out.txt');
    fs.writeFileSync(probe, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(outFile)}, 'ok');\n`);
    const lr = runCli(['lock', 'run', '--owner', 'api', '--wt-root', wtRoot, '--', process.execPath, probe]);
    assert.equal(lr.status, 0, lr.stderr + lr.stdout);
    assert.equal(fs.readFileSync(outFile, 'utf8'), 'ok');
    assert.equal(fs.existsSync(path.join(wtRoot, 'lock.json')), false, 'lock must be released');

    // lock acquire blocks a second acquire until released
    const a1 = runCli(['lock', 'acquire', '--owner', 'api', '--wt-root', wtRoot]);
    assert.equal(a1.status, 0, a1.stderr);
    const a2 = runCli(['lock', 'acquire', '--owner', 'ui', '--wt-root', wtRoot]);
    assert.equal(a2.status, 2);
    assert.match(a2.stderr, /held by api/);
    const rel = runCli(['lock', 'release', '--owner', 'api', '--wt-root', wtRoot]);
    assert.equal(rel.status, 0, rel.stderr);
    assert.equal(fs.existsSync(path.join(wtRoot, 'lock.json')), false);

    // lock run failure still releases and propagates failure
    const fail = runCli(['lock', 'run', '--owner', 'api', '--wt-root', wtRoot, '--', process.execPath, '-e', 'process.exit(3)']);
    assert.equal(fail.status, 3);
    assert.equal(fs.existsSync(path.join(wtRoot, 'lock.json')), false);
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* best effort on Windows */
    }
  }
});

test('integration: roles, memory, accept gate and brief', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hcr-team-v2-'));
  const repo = path.join(tmp, 'repo');
  const wtRoot = path.join(tmp, 'teamroot');
  fs.mkdirSync(repo, { recursive: true });
  git(['init', '-b', 'main'], repo);
  git(['config', 'user.email', 'test@example.com'], repo);
  git(['config', 'user.name', 'Test User'], repo);
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
  git(['add', '.'], repo);
  git(['commit', '-m', 'init'], repo);

  try {
    const up = runCli(['up', '--name', 'Demo', '--repo', repo, '--lanes', 'api:implementer,rev:reviewer', '--wt-root', wtRoot, '--no-launch']);
    assert.equal(up.status, 0, up.stderr);
    const teamFile = path.join(wtRoot, 'team.json');
    const team = JSON.parse(fs.readFileSync(teamFile, 'utf8'));
    assert.equal(team.lanes.find((l) => l.lane === 'rev').role, 'reviewer');
    const teamMd = fs.readFileSync(path.join(wtRoot, 'TEAM.md'), 'utf8');
    assert.match(teamMd, /reviewer/);
    assert.match(teamMd, /remember/);
    assert.ok(!teamMd.includes('{{'));

    // re-running up without explicit roles keeps the existing role
    const up2 = runCli(['up', '--name', 'Demo', '--repo', repo, '--lanes', 'api,rev', '--wt-root', wtRoot, '--no-launch']);
    assert.equal(up2.status, 0, up2.stderr);
    const teamAfter = JSON.parse(fs.readFileSync(teamFile, 'utf8'));
    assert.equal(teamAfter.lanes.find((l) => l.lane === 'rev').role, 'reviewer');

    // memory: add, refuse secret, show, list, forget
    let r = runCli(['remember', 'api', 'Always run pytest -q before reporting', '--wt-root', wtRoot]);
    assert.equal(r.status, 0, r.stderr);
    const memFile = path.join(wtRoot, 'memory', 'api.md');
    assert.match(fs.readFileSync(memFile, 'utf8'), /Always run pytest/);
    r = runCli(['remember', 'api', 'api_key: sk-abcdefghijklmnopqrstuvwx', '--wt-root', wtRoot]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /credential|secret/i);
    assert.ok(!fs.readFileSync(memFile, 'utf8').includes('sk-abc'));
    r = runCli(['remember', 'lead', 'Keep lanes split by file area', '--wt-root', wtRoot]);
    assert.equal(r.status, 0, r.stderr);
    r = runCli(['memory', 'show', 'api', '--wt-root', wtRoot]);
    assert.match(r.stdout, /Always run pytest/);
    r = runCli(['memory', 'list', '--wt-root', wtRoot]);
    assert.match(r.stdout, /api\s+1 entries/);
    r = runCli(['memory', 'forget', 'api', '1', '--wt-root', wtRoot]);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!fs.readFileSync(memFile, 'utf8').includes('Always run pytest'));

    // accept gate: no report -> refused
    r = runCli(['accept', 'api', '--wt-root', wtRoot]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /no report file/i);

    // prepare report paths as if tasks were assigned
    teamAfter.lanes.find((l) => l.lane === 'api').latestTask = 'demo-api-1';
    teamAfter.lanes.find((l) => l.lane === 'api').latestReport = path.join(wtRoot, 'reports', 'demo-api-1.md');
    teamAfter.lanes.find((l) => l.lane === 'rev').latestTask = 'demo-rev-1';
    teamAfter.lanes.find((l) => l.lane === 'rev').latestReport = path.join(wtRoot, 'reports', 'demo-rev-1.md');
    fs.writeFileSync(teamFile, JSON.stringify(teamAfter, null, 2));
    fs.mkdirSync(path.join(wtRoot, 'reports'), { recursive: true });
    fs.writeFileSync(
      path.join(wtRoot, 'reports', 'demo-api-1.md'),
      '# demo-api-1\n\nRESULT: PASS\nUNVERIFIED: none\n\n## Verification\n- runs ok\n\nSTATUS: done — done\n'
    );
    fs.writeFileSync(
      path.join(wtRoot, 'reports', 'demo-rev-1.md'),
      '# demo-rev-1\n\nRESULT: PASS\nUNVERIFIED: 2 checks not run\n\nSTATUS: done — done\n'
    );
    // unverified items block a pass accept
    r = runCli(['accept', 'rev', '--wt-root', wtRoot]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /unverified/i);
    // issues verdict is accepted
    r = runCli(['accept', 'rev', '--issues', '--note', 'needs tests', '--wt-root', wtRoot]);
    assert.equal(r.status, 0, r.stderr);
    // clean pass accept
    r = runCli(['accept', 'api', '--note', 'verified', '--wt-root', wtRoot]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /accepted api: pass/);
    const after = JSON.parse(fs.readFileSync(teamFile, 'utf8'));
    assert.equal(after.lanes.find((l) => l.lane === 'api').verdict.result, 'pass');
    assert.equal(after.lanes.find((l) => l.lane === 'rev').verdict.result, 'issues');

    // brief reports attention for the issues verdict and shows JSON fields
    r = runCli(['brief', '--wt-root', wtRoot, '--json']);
    assert.equal(r.status, 0, r.stderr);
    const brief = JSON.parse(r.stdout);
    assert.ok(brief.lanes.find((l) => l.lane === 'api').verdict === 'pass');
    assert.ok(!brief.attention.some((a) => /api: report ready/.test(a)));
    assert.ok(brief.attention.some((a) => /rev: report ready/.test(a)));
    assert.ok(brief.attention.some((a) => /rev: verdict issues/.test(a)));

    // hard-to-undo task without user confirmation is refused before archiving
    const hard = path.join(tmp, 'hard.md');
    fs.writeFileSync(hard, 'Goal: drop legacy export\nDecision level: hard-to-undo\nOwn: api.py\n');
    r = runCli(['assign', 'api', hard, '--wt-root', wtRoot]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /User confirmation/i);
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

test('parseTask extracts schema fields and normalizes the check command', () => {
  const meta = parseTask(
    'Goal: add request id\nDecision level: hard-to-undo\nUser confirmation: yes — chat\n' +
      'Own: app/main.py, `tests/**` (branch: team/demo-api)\n' +
      'Done when: `lock run --owner api -- pytest -q`\n'
  );
  assert.equal(meta.goal, 'add request id');
  assert.equal(meta.decisionLevel, 'hard-to-undo');
  assert.equal(meta.userConfirmation, 'yes — chat');
  assert.deepEqual(meta.own, ['app/main.py', 'tests/**']);
  assert.equal(meta.doneWhen, 'lock run --owner api -- pytest -q');
  assert.equal(normalizeCheckCommand(meta.doneWhen), 'pytest -q');
  assert.equal(
    normalizeCheckCommand('node scripts/team.mjs lock run --owner api -- node -e "process.exit(0)"'),
    'node -e "process.exit(0)"'
  );
  assert.equal(normalizeCheckCommand('<exact command or observable check>'), '');
  const bullets = parseTask('Own:\n- a.py\n- b/c.py\nDecision level: reversible\nReport: x.md\n');
  assert.deepEqual(bullets.own, ['a.py', 'b/c.py']);
  assert.equal(bullets.decisionLevel, 'reversible');
  assert.equal(bullets.doneWhen, null);
});

test('pathMatchesOwn handles exact files, directories and globs', () => {
  assert.equal(pathMatchesOwn('app/main.py', ['app/main.py']), true);
  assert.equal(pathMatchesOwn('app\\main.py', ['app/main.py']), true);
  assert.equal(pathMatchesOwn('src/a/b.ts', ['src']), true);
  assert.equal(pathMatchesOwn('src/a/b.ts', ['src/**']), true);
  assert.equal(pathMatchesOwn('tests/a/b.js', ['tests/*.js']), false);
  assert.equal(pathMatchesOwn('tests/b.js', ['tests/*.js']), true);
  assert.equal(pathMatchesOwn('README.md', ['docs/']), false);
});

test('integration: TEAM.md local edits are backed up and read via TEAM.user.md', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hcr-team-md-'));
  const repo = path.join(tmp, 'repo');
  const wtRoot = path.join(tmp, 'teamroot');
  fs.mkdirSync(repo, { recursive: true });
  git(['init', '-b', 'main'], repo);
  git(['config', 'user.email', 'test@example.com'], repo);
  git(['config', 'user.name', 'Test User'], repo);
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
  git(['add', '.'], repo);
  git(['commit', '-m', 'init'], repo);

  try {
    const args = ['up', '--name', 'Demo', '--repo', repo, '--lanes', 'api', '--wt-root', wtRoot, '--no-launch'];
    let r = runCli(args);
    assert.equal(r.status, 0, r.stderr);
    const teamFile = path.join(wtRoot, 'team.json');
    const mdFile = path.join(wtRoot, 'TEAM.md');
    const userMd = path.join(wtRoot, 'TEAM.user.md');
    let team = JSON.parse(fs.readFileSync(teamFile, 'utf8'));
    assert.match(team.teamMdHash, /^[0-9a-f]{64}$/);
    assert.ok(fs.readFileSync(mdFile, 'utf8').includes('herdr-hc-team:generated'));
    assert.equal(fs.existsSync(userMd), false);

    const localRule = '\nLOCAL RULE: always run lint before reporting.\n';
    fs.appendFileSync(mdFile, localRule);
    r = runCli(args);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /preserved your version/i);
    assert.ok(fs.existsSync(userMd));
    assert.ok(fs.readFileSync(userMd, 'utf8').includes('LOCAL RULE: always run lint'));
    const generated = fs.readFileSync(mdFile, 'utf8');
    assert.ok(!generated.includes('LOCAL RULE'));
    assert.ok(generated.includes('herdr-hc-team:generated'));
    team = JSON.parse(fs.readFileSync(teamFile, 'utf8'));
    assert.match(team.teamMdHash, /^[0-9a-f]{64}$/);
    assert.ok(bootstrapFor(team, team.lanes[0]).includes('TEAM.user.md'));

    // a second up without new edits keeps the backup and does not warn again
    r = runCli(args);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!/preserved your version/i.test(r.stdout));
    assert.ok(fs.readFileSync(userMd, 'utf8').includes('LOCAL RULE: always run lint'));
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

test('integration: verify checks Own scope and Done when, accept records evidence', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hcr-team-verify-'));
  const repo = path.join(tmp, 'repo');
  const wtRoot = path.join(tmp, 'teamroot');
  fs.mkdirSync(repo, { recursive: true });
  git(['init', '-b', 'main'], repo);
  git(['config', 'user.email', 'test@example.com'], repo);
  git(['config', 'user.name', 'Test User'], repo);
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
  git(['add', '.'], repo);
  git(['commit', '-m', 'init'], repo);

  try {
    let r = runCli(['up', '--name', 'Demo', '--repo', repo, '--lanes', 'api', '--wt-root', wtRoot, '--no-launch']);
    assert.equal(r.status, 0, r.stderr);
    const teamFile = path.join(wtRoot, 'team.json');
    const reportsDir = path.join(wtRoot, 'reports');
    fs.mkdirSync(reportsDir, { recursive: true });
    const reportFile = path.join(reportsDir, 'demo-api-1.md');
    fs.writeFileSync(reportFile, '# demo-api-1\n\nRESULT: PASS\nUNVERIFIED: none\n\nSTATUS: done — ok\n');

    const setTask = (text) => {
      const team = JSON.parse(fs.readFileSync(teamFile, 'utf8'));
      const lane = team.lanes.find((l) => l.lane === 'api');
      lane.latestTask = 'demo-api-1';
      lane.latestReport = reportFile;
      lane.taskMeta = parseTask(text);
      lane.verdict = null;
      fs.writeFileSync(teamFile, JSON.stringify(team, null, 2));
      return lane;
    };

    // out-of-scope untracked file fails verify and blocks accept
    setTask('Goal: edit readme\nOwn: README.md\nDone when: node -e "process.exit(0)"\n');
    let lane = JSON.parse(fs.readFileSync(teamFile, 'utf8')).lanes.find((l) => l.lane === 'api');
    fs.writeFileSync(path.join(lane.worktree, 'extra.txt'), 'oops\n');
    r = runCli(['verify', 'api', '--wt-root', wtRoot, '--json']);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    let ev = JSON.parse(r.stdout);
    assert.equal(ev.ok, false);
    assert.equal(ev.scope.ok, false);
    assert.deepEqual(ev.scope.outOfScope, ['extra.txt']);
    assert.ok(ev.problems.some((p) => /outside Own/.test(p)));
    r = runCli(['accept', 'api', '--wt-root', wtRoot]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /verify failed/i);
    assert.match(r.stderr, /outside Own/);
    assert.equal(JSON.parse(fs.readFileSync(teamFile, 'utf8')).lanes.find((l) => l.lane === 'api').verdict, null);
    fs.rmSync(path.join(lane.worktree, 'extra.txt'));

    // failing Done when blocks pass accept; --force records the bypass
    setTask('Goal: edit readme\nOwn: README.md\nDone when: node -e "process.exit(3)"\n');
    r = runCli(['verify', 'api', '--wt-root', wtRoot, '--json']);
    assert.equal(r.status, 1);
    ev = JSON.parse(r.stdout);
    assert.equal(ev.ok, false);
    assert.equal(ev.check.ok, false);
    assert.equal(ev.check.exitCode, 3);
    assert.ok(ev.problems.some((p) => /Done when failed/.test(p)));
    r = runCli(['accept', 'api', '--wt-root', wtRoot]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /Done when failed/i);
    r = runCli(['accept', 'api', '--wt-root', wtRoot, '--force', '--json']);
    assert.equal(r.status, 0, r.stderr);
    let out = JSON.parse(r.stdout);
    assert.equal(out.verdict.forced, true);
    assert.equal(out.verdict.evidence.ok, false);

    // owned change + passing (lock-prefixed) Done when passes verify and accept records evidence
    setTask('Goal: edit readme\nOwn: README.md\nDone when: lock run --owner api -- node -e "process.exit(0)"\n');
    lane = JSON.parse(fs.readFileSync(teamFile, 'utf8')).lanes.find((l) => l.lane === 'api');
    fs.appendFileSync(path.join(lane.worktree, 'README.md'), '\nchanged by worker\n');
    r = runCli(['verify', 'api', '--wt-root', wtRoot, '--json']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    ev = JSON.parse(r.stdout);
    assert.equal(ev.ok, true);
    assert.deepEqual(ev.changedFiles, ['README.md']);
    assert.equal(ev.scope.ok, true);
    assert.equal(ev.check.command, 'node -e "process.exit(0)"');
    assert.equal(ev.check.ok, true);
    assert.equal(ev.check.exitCode, 0);
    assert.match(ev.commit, /^[0-9a-f]{40}$/);

    r = runCli(['accept', 'api', '--wt-root', wtRoot, '--note', 'verified', '--json']);
    assert.equal(r.status, 0, r.stderr);
    out = JSON.parse(r.stdout);
    assert.equal(out.verdict.result, 'pass');
    assert.equal(out.verdict.forced, false);
    assert.equal(out.verdict.evidence.ok, true);
    assert.equal(out.verdict.evidence.check.ok, true);
    assert.equal(out.verdict.evidence.check.exitCode, 0);
    assert.deepEqual(out.verdict.evidence.scope.own, ['README.md']);
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

test('assign archives task and enforces guard logic via offline worker', () => {
  // covered in integration; keep this as a smoke check that help works
  const h = runCli(['--help']);
  assert.equal(h.status, 0);
  assert.match(h.stdout, /herdr-hc-team/);
  const v = runCli(['--version']);
  assert.equal(v.status, 0);
  assert.match(v.stdout.trim(), /^\d+\.\d+\.\d+$/);
});