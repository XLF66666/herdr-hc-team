import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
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
  buildAtomCodeHooks,
  parseMemoryLine,
  bridgePaths,
  isHcPipeDenied,
  normalizeAgentArgv,
  assertLaunchableAgent,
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
  assert.equal(parseLaneSpecs('api:auditor').length, 1);
  assert.equal(parseLaneSpecs('a,b,c,d,e', 5).length, 5);
  assert.throws(() => parseLaneSpecs('a,b,c,d,e'), /--max-lanes/);
  assert.throws(() => parseLaneSpecs('a,b,c,d,e,f,g,h,i', 9), /at most 8/);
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

    // release requires --owner (or --force): without one the lock must stay
    const acq = runCli(['lock', 'acquire', '--owner', 'api', '--wt-root', wtRoot]);
    assert.equal(acq.status, 0, acq.stderr);
    const relNoOwner = runCli(['lock', 'release', '--wt-root', wtRoot]);
    assert.equal(relNoOwner.status, 2);
    assert.match(relNoOwner.stderr, /--owner/);
    assert.equal(fs.existsSync(path.join(wtRoot, 'lock.json')), true, 'lock must remain when release has no owner');
    const relWrong = runCli(['lock', 'release', '--owner', 'ui', '--wt-root', wtRoot]);
    assert.equal(relWrong.status, 2);
    assert.match(relWrong.stderr, /held by api/);
    const relForce = runCli(['lock', 'release', '--force', '--wt-root', wtRoot]);
    assert.equal(relForce.status, 0, relForce.stderr);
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
    teamAfter.lanes.find((l) => l.lane === 'api').taskMeta = parseTask('Goal: note\nOwn: README.md\nDone when: node -e "process.exit(0)"\n');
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

    // no task metadata (legacy state) no longer passes verify silently
    let saved = JSON.parse(fs.readFileSync(teamFile, 'utf8'));
    saved.lanes.find((l) => l.lane === 'api').taskMeta = null;
    fs.writeFileSync(teamFile, JSON.stringify(saved, null, 2));
    r = runCli(['verify', 'api', '--wt-root', wtRoot, '--json']);
    assert.equal(r.status, 1);
    ev = JSON.parse(r.stdout);
    assert.equal(ev.ok, false);
    assert.ok(ev.problems.some((p) => /no task metadata/.test(p)));
    saved.lanes.find((l) => l.lane === 'api').taskMeta = parseTask('Goal: edit readme\nOwn: README.md\nDone when: node -e "process.exit(0)"\n');
    fs.writeFileSync(teamFile, JSON.stringify(saved, null, 2));

    // a committed out-of-scope change is still caught (baseline vs HEAD, not just git status)
    fs.writeFileSync(path.join(lane.worktree, 'committed-extra.txt'), 'committed outside Own\n');
    git(['add', '-A'], lane.worktree);
    git(['commit', '-m', 'sneaky commit'], lane.worktree);
    assert.equal(git(['status', '--porcelain=v1', '-uall'], lane.worktree), '', 'worktree should be clean after commit');
    r = runCli(['verify', 'api', '--wt-root', wtRoot, '--json']);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    ev = JSON.parse(r.stdout);
    assert.equal(ev.ok, false);
    assert.equal(ev.scope.ok, false);
    assert.ok(ev.scope.outOfScope.includes('committed-extra.txt'));
    assert.ok(ev.commits.length >= 1, 'committed work since baseline should be listed');
    assert.match(ev.baseline, /^[0-9a-f]{40}$/);
    r = runCli(['accept', 'api', '--wt-root', wtRoot]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /outside Own/i);
    assert.match(r.stderr, /committed-extra\.txt/);
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

test('memory lines: parse types/tags/expiry and build AtomCode hooks', () => {
  const p = parseMemoryLine('- [2026-12-29] [pitfall] run pytest first #testing #pytest @expires=2030-01-01');
  assert.equal(p.type, 'pitfall');
  assert.equal(p.text, 'run pytest first');
  assert.deepEqual(p.tags, ['testing', 'pytest']);
  assert.equal(p.expires, '2030-01-01');
  assert.equal(p.expired, false);
  const legacy = parseMemoryLine('- [2026-12-28] old style note');
  assert.equal(legacy.type, 'fact');
  assert.equal(legacy.text, 'old style note');

  const hooks = buildAtomCodeHooks('D:\\AtomCode\\data\\herdr-osc7501.exe');
  assert.deepEqual(Object.keys(hooks), [
    'herdr-session-start',
    'herdr-user-prompt',
    'herdr-stop',
    'herdr-stop-failure',
    'herdr-session-end',
  ]);
  assert.equal(hooks['herdr-user-prompt'].event, 'UserPromptSubmit');
  assert.equal(hooks['herdr-user-prompt'].command, 'D:\\AtomCode\\data\\herdr-osc7501.exe working atomcode');
  const spaced = buildAtomCodeHooks('C:\\Program Files\\AtomCode\\herdr-osc7501.exe');
  assert.equal(spaced['herdr-stop'].command, '"C:\\Program Files\\AtomCode\\herdr-osc7501.exe" done atomcode');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hcr-hooks-'));
  try {
    const st = runCli(['hooks', 'status', 'atomcode', '--data-dir', tmp]);
    assert.equal(st.status, 1);
    assert.match(st.stdout, /hooks\.json missing/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('integration: memory v2 types, dedupe, expiry/prune, relevant injection and accept --learn', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hcr-team-mem2-'));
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
    const memFile = path.join(wtRoot, 'memory', 'api.md');

    r = runCli(['remember', 'api', 'Always run pytest -q before reporting', '--type', 'pitfall', '--tag', 'testing,pytest', '--wt-root', wtRoot]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(fs.readFileSync(memFile, 'utf8'), /\[pitfall\].*#testing #pytest/);
    // duplicate (punctuation-insensitive) refused
    r = runCli(['remember', 'api', 'Always run pytest -q before reporting!', '--wt-root', wtRoot]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /already remembered/i);
    // credentials still refused
    r = runCli(['remember', 'api', 'api_key: sk-abcdefghijklmnopqrstuvwx', '--wt-root', wtRoot]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /credential|secret/i);
    // invalid type
    r = runCli(['remember', 'api', 'some lesson', '--type', 'boss', '--wt-root', wtRoot]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /invalid memory type/i);

    // TTL entry: force it into the past, then check show/list/bootstrap/prune
    r = runCli(['remember', 'api', 'Temporary old note', '--type', 'fact', '--ttl-days', '1', '--wt-root', wtRoot]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(fs.readFileSync(memFile, 'utf8'), /\[fact\].*@expires=\d{4}-\d{2}-\d{2}/);
    fs.writeFileSync(memFile, fs.readFileSync(memFile, 'utf8').replace(/@expires=\d{4}-\d{2}-\d{2}/, '@expires=2000-01-01'));

    r = runCli(['memory', 'show', 'api', '--wt-root', wtRoot]);
    assert.match(r.stdout, /Temporary old note.*\(EXPIRED\)/);
    assert.match(r.stdout, /Always run pytest/);
    r = runCli(['memory', 'list', '--wt-root', wtRoot]);
    assert.match(r.stdout, /api\s+1 entries \(pref 0, fact 0, pitfall 1, decision 0\), 1 expired/);

    let team = JSON.parse(fs.readFileSync(teamFile, 'utf8'));
    let lane = team.lanes.find((l) => l.lane === 'api');
    let boot = bootstrapFor(team, lane);
    assert.match(boot, /Always run pytest/);
    assert.ok(!boot.includes('Temporary old note'), 'expired entries must not be injected');
    assert.match(boot, /1 of 1 active entries injected; 1 expired/);

    r = runCli(['memory', 'prune', 'api', '--wt-root', wtRoot]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /pruned 1 expired api entry/);
    assert.ok(!fs.readFileSync(memFile, 'utf8').includes('Temporary old note'));
    assert.ok(!/expired/.test(runCli(['memory', 'list', '--wt-root', wtRoot]).stdout));

    // injection picks relevant entries when the memory is larger than the cap (12)
    const many = ['- [2026-12-29] [pitfall] Always run pytest -q before reporting #testing #pytest'];
    for (let i = 1; i <= 18; i++) many.push(`- [2026-12-01] [fact] unrelated note ${i} #misc`);
    fs.writeFileSync(memFile, `${many.join('\n')}\n`);
    lane.taskMeta = parseTask('Goal: fix pytest collection failure\nOwn: app.py, tests/**\nDone when: pytest -q\n');
    lane.taskFile = null;
    boot = bootstrapFor(team, lane);
    assert.match(boot, /Always run pytest/);
    assert.ok(!boot.includes('unrelated note 1 #misc'), 'unrelated old entries should be dropped by relevance');
    assert.match(boot, /12 of 19 active entries injected/);

    // accept --learn saves a lesson with type/tags and skips duplicates
    const reportsDir = path.join(wtRoot, 'reports');
    fs.mkdirSync(reportsDir, { recursive: true });
    const reportFile = path.join(reportsDir, 'demo-api-1.md');
    fs.writeFileSync(reportFile, '# demo-api-1\n\nRESULT: PASS\nUNVERIFIED: none\n\nSTATUS: done — ok\n');
    fs.writeFileSync(memFile, `${many[0]}\n`);
    lane = team.lanes.find((l) => l.lane === 'api');
    lane.latestTask = 'demo-api-1';
    lane.latestReport = reportFile;
    lane.taskMeta = parseTask('Goal: note\nOwn: README.md\nDone when: node -e "process.exit(0)"\n');
    lane.verdict = null;
    fs.writeFileSync(teamFile, JSON.stringify(team, null, 2));

    r = runCli(['accept', 'api', '--learn', 'Clear cache before migration', '--learn-type', 'pitfall', '--learn-tag', 'migration', '--wt-root', wtRoot]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /learned \(api\): .*\[pitfall\] Clear cache before migration #migration/);
    assert.match(fs.readFileSync(memFile, 'utf8'), /\[pitfall\] Clear cache before migration #migration/);

    r = runCli(['accept', 'api', '--learn', 'Clear cache before migration', '--wt-root', wtRoot, '--json']);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.match(out.verdict.learned, /duplicate of entry/);
    assert.equal((fs.readFileSync(memFile, 'utf8').match(/Clear cache before migration/g) || []).length, 1);

    // --learn is only allowed when accepting a pass
    r = runCli(['accept', 'api', '--issues', '--learn', 'Should not be saved', '--wt-root', wtRoot]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /only allowed when accepting a pass/);
    assert.ok(!fs.readFileSync(memFile, 'utf8').includes('Should not be saved'));
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

test('integration: gated workflow, max lanes and stats', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hcr-team-gated-'));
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
    let r = runCli([
      'up', '--name', 'Demo', '--repo', repo, '--lanes', 'api,ui,test,docs,ops',
      '--max-lanes', '5', '--workflow', 'gated', '--wt-root', wtRoot, '--no-launch',
    ]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /above the recommended 2-4/);
    const teamFile = path.join(wtRoot, 'team.json');
    let team = JSON.parse(fs.readFileSync(teamFile, 'utf8'));
    assert.equal(team.workflow, 'gated');
    assert.equal(team.maxLanes, 5);
    assert.equal(team.lanes.length, 5);
    const md = fs.readFileSync(path.join(wtRoot, 'TEAM.md'), 'utf8');
    assert.match(md, /Workflow: \*\*gated\*\*/);
    assert.match(md, /Max lanes: 5/);
    assert.ok(!md.includes('{{'));

    r = runCli(['stats', '--wt-root', wtRoot, '--json']);
    assert.equal(r.status, 0, r.stderr);
    const stats = JSON.parse(r.stdout);
    assert.equal(stats.workflow, 'gated');
    assert.equal(stats.maxLanes, 5);
    assert.equal(stats.lanes.length, 5);

    r = runCli(['approve', 'api', '--wt-root', wtRoot]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /no pending proposal/);

    // simulate a pending proposal (assign/approve need a live worker, so set state directly)
    const taskFile = path.join(wtRoot, 'tasks', 'demo-api-1.md');
    fs.writeFileSync(taskFile, '[from:lead] TASK demo-api-1\nGoal: x\nOwn: README.md\n');
    const proposalFile = path.join(wtRoot, 'proposals', 'demo-api-1.md');
    fs.mkdirSync(path.join(wtRoot, 'proposals'), { recursive: true });
    const lane = team.lanes.find((l) => l.lane === 'api');
    lane.stage = 'proposal';
    lane.latestTask = 'demo-api-1';
    lane.taskFile = taskFile;
    lane.taskMeta = parseTask('Goal: x\nOwn: README.md\n');
    lane.proposalFile = proposalFile;
    lane.latestReport = path.join(wtRoot, 'reports', 'demo-api-1.md');
    fs.writeFileSync(teamFile, JSON.stringify(team, null, 2));

    r = runCli(['status', '--wt-root', wtRoot, '--json']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).lanes.find((l) => l.lane === 'api').stage, 'proposal');

    // pending proposal blocks a new assign before anything is archived
    r = runCli(['assign', 'api', path.join(tmp, 'nope.md'), '--wt-root', wtRoot]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /pending proposal/);

    r = runCli(['approve', 'api', '--wt-root', wtRoot]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /proposal not written yet/);
    fs.writeFileSync(proposalFile, '# Proposal\n- approach\n');
    r = runCli(['approve', 'api', '--wt-root', wtRoot]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /not live/);
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

test('integration: auditor gate for hard-to-undo tasks and read-only verify', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hcr-team-audit-'));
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
    let r = runCli(['up', '--name', 'Demo', '--repo', repo, '--lanes', 'api,aud:auditor', '--wt-root', wtRoot, '--no-launch']);
    assert.equal(r.status, 0, r.stderr);
    const teamFile = path.join(wtRoot, 'team.json');
    const reportsDir = path.join(wtRoot, 'reports');
    fs.mkdirSync(reportsDir, { recursive: true });
    const apiReport = path.join(reportsDir, 'demo-api-1.md');
    const audReport = path.join(reportsDir, 'demo-aud-1.md');
    fs.writeFileSync(apiReport, '# demo-api-1\n\nRESULT: PASS\nUNVERIFIED: none\n\nSTATUS: done — ok\n');
    fs.writeFileSync(audReport, '# demo-aud-1\n\nRESULT: PASS\nUNVERIFIED: none\n\nSTATUS: done — reviewed\n');

    const team = JSON.parse(fs.readFileSync(teamFile, 'utf8'));
    const api = team.lanes.find((l) => l.lane === 'api');
    const aud = team.lanes.find((l) => l.lane === 'aud');
    assert.equal(aud.role, 'auditor');
    api.latestTask = 'demo-api-1';
    api.latestReport = apiReport;
    api.taskMeta = {
      ...parseTask('Goal: drop legacy export\nDecision level: hard-to-undo\nUser confirmation: yes — chat\nOwn: README.md\nDone when: node -e "process.exit(0)"\n'),
      requiresAudit: true,
    };
    aud.latestTask = 'demo-aud-1';
    aud.latestReport = audReport;
    aud.taskMeta = parseTask('Goal: audit demo-api-1\nAudit of: demo-api-1\n');
    fs.writeFileSync(teamFile, JSON.stringify(team, null, 2));
    fs.appendFileSync(path.join(api.worktree, 'README.md'), '\nlegacy export dropped\n');

    // target passes verify/report but is blocked by the missing audit
    r = runCli(['accept', 'api', '--wt-root', wtRoot]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /needs an independent auditor pass/);

    // auditor report needs an AUDIT line
    r = runCli(['accept', 'aud', '--wt-root', wtRoot]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /AUDIT: PASS/);

    // auditor lanes are read-only unless Own lists files
    fs.writeFileSync(audReport, '# demo-aud-1\n\nAUDIT: PASS\nRESULT: PASS\nUNVERIFIED: none\n\nSTATUS: done — reviewed\n');
    fs.writeFileSync(path.join(aud.worktree, 'sneaky.txt'), 'auditor must not edit\n');
    r = runCli(['accept', 'aud', '--wt-root', wtRoot]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /verify failed/);
    assert.match(r.stderr, /read-only auditor lane changed files: sneaky\.txt/);
    fs.rmSync(path.join(aud.worktree, 'sneaky.txt'));

    r = runCli(['accept', 'aud', '--audit-of', 'demo-api-1', '--wt-root', wtRoot, '--json']);
    assert.equal(r.status, 0, r.stderr);
    let out = JSON.parse(r.stdout);
    assert.equal(out.verdict.result, 'pass');
    assert.equal(out.audit.verdict, 'pass');
    assert.equal(out.audit.auditor, 'aud');

    // now the hard-to-undo target can be accepted, with audit and evidence saved
    r = runCli(['accept', 'api', '--wt-root', wtRoot, '--json']);
    assert.equal(r.status, 0, r.stderr);
    out = JSON.parse(r.stdout);
    assert.equal(out.verdict.result, 'pass');
    assert.equal(out.verdict.evidence.ok, true);
    const saved = JSON.parse(fs.readFileSync(teamFile, 'utf8'));
    assert.equal(saved.audits['demo-api-1'].verdict, 'pass');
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

const FAKE_HC_SOURCE = String.raw`import fs from 'node:fs';
const stateFile = process.env.FAKE_HC_STATE;
const load = () => (fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { terminals: [], next: 100, messages: [] });
const save = (s) => fs.writeFileSync(stateFile, JSON.stringify(s, null, 2));
const args = process.argv.slice(2);
const cmd = args[0];
const s = load();
const die = (msg, code = 2) => { console.error(msg); process.exit(code); };
if (cmd === '--version') { console.log('hc 0.1.99-fake'); process.exit(0); }
if (cmd === 'ls') {
  const labels = [];
  for (let i = 1; i < args.length; i++) if (args[i] === '--label') labels.push(args[++i]);
  const match = (t) => labels.every((kv) => {
    const idx = kv.indexOf('=');
    return t.labels && t.labels[kv.slice(0, idx)] === kv.slice(idx + 1);
  });
  console.log(JSON.stringify({ terminals: s.terminals.filter((t) => t.state === 'live' && match(t)) }));
  process.exit(0);
}
if (cmd === 'label') {
  const addr = args[1];
  const t = s.terminals.find((x) => x.address === addr);
  if (!t) die('no terminal ' + addr, 3);
  for (const kv of args.slice(2)) {
    const idx = kv.indexOf('=');
    const k = kv.slice(0, idx), v = kv.slice(idx + 1);
    if (v === '') delete t.labels[k]; else t.labels[k] = v;
  }
  save(s);
  console.log('{}');
  process.exit(0);
}
if (cmd === 'send') {
  const force = args.includes('--force');
  const rest = args.slice(1).filter((a) => a !== '--force');
  const addr = rest[0], text = rest[1];
  const t = s.terminals.find((x) => x.address === addr);
  if (!t) die('no terminal ' + addr, 3);
  if (t.status === 'blocked' && !force) die('error: terminal is blocked; pass --force', 9);
  s.messages.push({ terminal: addr, text, force });
  save(s);
  console.log(JSON.stringify({ started: true }));
  process.exit(0);
}
if (cmd === 'wait') {
  let addr = null;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--timeout') { i++; continue; }
    if (args[i] === '--json') continue;
    addr = args[i];
  }
  if (!addr) die('wait needs a terminal', 2);
  console.log(JSON.stringify({ terminal: addr, reason: 'done', ok: true }));
  process.exit(0);
}
if (cmd === 'kill') {
  s.terminals = s.terminals.filter((x) => x.address !== args[1]);
  save(s);
  console.log('{}');
  process.exit(0);
}
if (cmd === 'run') {
  const nameIdx = args.indexOf('--name');
  const name = nameIdx > -1 ? args[nameIdx + 1] : null;
  const labels = {};
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--label') {
      const kv = args[++i];
      const idx = kv.indexOf('=');
      labels[kv.slice(0, idx)] = kv.slice(idx + 1);
    }
  }
  const addr = 't' + (s.next++);
  s.terminals.push({ address: addr, name, state: 'live', status: 'idle', labels });
  save(s);
  console.log(JSON.stringify({ address: addr }));
  process.exit(0);
}
die('fake hc: unknown command ' + cmd);
`;

const FAKE_APP_SOURCE = String.raw`const args = process.argv.slice(2);
if (args[0] === 'ls') { console.log(JSON.stringify({ spaces: [] })); process.exit(0); }
if (args[0] === '--version' || args[0] === 'version') { console.log('herdr-app 0.1.99-fake'); process.exit(0); }
console.log('{}');
`;

test('integration: stub hc end-to-end — up, status, label fallback, assign, blocked send, wait all, gated approve, recover, down', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hcr-team-e2e-'));
  const repo = path.join(tmp, 'repo');
  const wtRoot = path.join(tmp, 'teamroot');
  const wtRoot2 = path.join(tmp, 'gatedroot');
  const hcStub = path.join(tmp, 'fake-hc.mjs');
  const appStub = path.join(tmp, 'fake-app.mjs');
  const stateFile = path.join(tmp, 'hc-state.json');
  fs.writeFileSync(hcStub, FAKE_HC_SOURCE);
  fs.writeFileSync(appStub, FAKE_APP_SOURCE);
  const env = { HC_BIN: hcStub, HERDR_APP_BIN: appStub, FAKE_HC_STATE: stateFile };
  const readState = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const writeState = (s) => fs.writeFileSync(stateFile, JSON.stringify(s, null, 2));

  fs.mkdirSync(repo, { recursive: true });
  git(['init', '-b', 'main'], repo);
  git(['config', 'user.email', 'test@example.com'], repo);
  git(['config', 'user.name', 'Test User'], repo);
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
  git(['add', '.'], repo);
  git(['commit', '-m', 'init'], repo);

  try {
    // up launches real workers through the stub hc (--ui hc)
    let r = runCli(['up', '--name', 'Demo', '--repo', repo, '--lanes', 'api,tests:tester', '--wt-root', wtRoot, '--ui', 'hc'], { env });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const teamFile = path.join(wtRoot, 'team.json');
    let team = JSON.parse(fs.readFileSync(teamFile, 'utf8'));
    const apiAddr = team.lanes.find((l) => l.lane === 'api').terminal;
    assert.match(apiAddr, /^t\d+$/);
    assert.ok(readState().terminals.some((t) => t.address === apiAddr && t.labels.worker === 'demo-api'));

    r = runCli(['status', '--wt-root', wtRoot, '--json'], { env });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(JSON.parse(r.stdout).lanes.every((l) => l.status === 'idle'));

    // stale stored address: laneLive re-finds the terminal through hc label filters
    const stale = team.lanes.find((l) => l.lane === 'api');
    stale.terminal = 't999';
    fs.writeFileSync(teamFile, JSON.stringify(team, null, 2));
    r = runCli(['status', '--wt-root', wtRoot, '--json'], { env });
    assert.equal(r.status, 0, r.stderr);
    const found = JSON.parse(r.stdout).lanes.find((l) => l.lane === 'api');
    assert.equal(found.terminal, apiAddr, 'label fallback should recover the live terminal address');
    assert.equal(found.status, 'idle');

    // assign records the task baseline commit and sends the task through hc
    const taskFile = path.join(tmp, 'task.md');
    fs.writeFileSync(taskFile, 'Goal: edit readme\nOwn: README.md\nDone when: node -e "process.exit(0)"\n');
    r = runCli(['assign', 'api', taskFile, '--wt-root', wtRoot], { env });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    team = JSON.parse(fs.readFileSync(teamFile, 'utf8'));
    const apiLane = team.lanes.find((l) => l.lane === 'api');
    assert.match(apiLane.taskMeta.baseCommit, /^[0-9a-f]{40}$/);
    assert.equal(apiLane.terminal, apiAddr, 'assign should heal the stale address');
    let msg = readState().messages.slice(-1)[0];
    assert.equal(msg.terminal, apiAddr);
    assert.match(msg.text, /^\[from:lead\] TASK demo-api-1/);
    assert.match(msg.text, /Own: README\.md/);
    assert.equal(msg.force, false);

    // answering a blocked worker must pass --force to hc (the stub refuses otherwise)
    const st1 = readState();
    st1.terminals.find((t) => t.address === apiAddr).status = 'blocked';
    writeState(st1);
    r = runCli(['send', 'api', 'here is the answer', '--wt-root', wtRoot], { env });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    msg = readState().messages.slice(-1)[0];
    assert.equal(msg.force, true);
    assert.match(msg.text, /\[from:lead\] here is the answer/);
    const st2 = readState();
    st2.terminals.find((t) => t.address === apiAddr).status = 'idle';
    writeState(st2);

    // wait all waits on every lane one by one
    r = runCli(['wait', 'all', '--timeout', '5', '--wt-root', wtRoot], { env });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /\[api\]/);
    assert.match(r.stdout, /\[tests\]/);

    // gated workflow: assign sends PROPOSAL ONLY, approve releases implementation
    r = runCli(['up', '--name', 'Gated', '--repo', repo, '--lanes', 'api', '--workflow', 'gated', '--wt-root', wtRoot2, '--ui', 'hc'], { env });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    r = runCli(['assign', 'api', taskFile, '--wt-root', wtRoot2], { env });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    msg = readState().messages.slice(-1)[0];
    assert.match(msg.text, /PROPOSAL ONLY/);
    const teamFile2 = path.join(wtRoot2, 'team.json');
    const gated = JSON.parse(fs.readFileSync(teamFile2, 'utf8'));
    const gid = gated.lanes[0].latestTask;
    fs.writeFileSync(path.join(wtRoot2, 'proposals', gid + '.md'), '# Proposal\n- approach\n');
    fs.writeFileSync(path.join(wtRoot2, 'reports', gid + '.md'), '# report\n\nRESULT: PASS\nUNVERIFIED: none\n\nSTATUS: done — proposal ready\n');
    r = runCli(['approve', 'api', '--wt-root', wtRoot2], { env });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    msg = readState().messages.slice(-1)[0];
    assert.match(msg.text, /\[from:lead\] APPROVED/);
    assert.equal(JSON.parse(fs.readFileSync(teamFile2, 'utf8')).lanes[0].stage, 'implement');

    // recover relaunches a dead worker in the same worktree/space
    const st3 = readState();
    st3.terminals = st3.terminals.filter((t) => t.name !== 'demo-api');
    writeState(st3);
    r = runCli(['recover', '--wt-root', wtRoot, '--ui', 'hc'], { env });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    team = JSON.parse(fs.readFileSync(teamFile, 'utf8'));
    assert.notEqual(team.lanes.find((l) => l.lane === 'api').terminal, apiAddr);
    assert.ok(readState().terminals.some((t) => t.name === 'demo-api'));

    // down kills the workers via hc
    r = runCli(['down', '--wt-root', wtRoot], { env });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.ok(!readState().terminals.some((t) => t.name === 'demo-api' || t.name === 'demo-tests'));
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

test('doctor flags hc pipe access denial with a Windows sandbox hint', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'team-doctor-'));
  try {
    const deniedHc = path.join(tmp, 'denied-hc.js');
    fs.writeFileSync(
      deniedHc,
      `process.stderr.write('unavailable: the Windows core exists but this process cannot access its pipe: 拒绝访问。 (os error 5)\\n'); process.exit(5);\n`
    );
    const r = runCli(['doctor'], { cwd: tmp, env: { HC_BIN: deniedHc } });
    assert.match(r.stdout, /cannot access its pipe/);
    assert.match(r.stdout, /bridge install/);
    assert.match(r.stdout, /Codex|sandbox/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('isHcPipeDenied detects Windows pipe access denial', () => {
  assert.equal(
    isHcPipeDenied({ status: 5, stdout: '', stderr: 'unavailable: the Windows core exists but this process cannot access its pipe: 拒绝访问。 (os error 5)' }),
    true
  );
  assert.equal(isHcPipeDenied({ status: 1, stdout: '', stderr: 'some other error' }), false);
});

test('normalizeAgentArgv adds --no-daemon and --add-dir for Codex; rejects .cmd wrappers', () => {
  // Use a host-native absolute path so the assertion holds on Windows, macOS and Linux.
  const wt = path.resolve('demo-hc-team');
  const codex = normalizeAgentArgv(['C:/bin/codex.exe'], wt);
  assert.deepEqual(codex, ['C:/bin/codex.exe', '--no-daemon', '--add-dir', wt]);
  const explicit = normalizeAgentArgv(['C:/bin/codex.exe', '--no-daemon', '--add-dir', wt, '--model', 'x'], wt);
  assert.equal(explicit.filter((a) => a === '--no-daemon').length, 1);
  assert.equal(explicit.filter((a) => a === '--add-dir').length, 1);
  assert.equal(explicit[explicit.length - 1], 'x');
  assert.deepEqual(normalizeAgentArgv(['claude', '--flag'], wt), ['claude', '--flag']);
  assert.throws(() => assertLaunchableAgent(['D:/npm/codex.cmd']), /wrapper/i);
  assert.doesNotThrow(() => assertLaunchableAgent(codex));
});

test('bridge serve --once executes allowed hc requests and refuses unsafe subcommands', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'team-bridge-'));
  try {
    const fakeHc = path.join(tmp, 'fake-hc.js');
    fs.writeFileSync(
      fakeHc,
      `const args = process.argv.slice(2);
if (args[0] === 'ls') { console.log('[]'); process.exit(0); }
if (args[0] === 'get') { console.log(JSON.stringify({ terminal: args[1], mode: args[2] || 'screen' })); process.exit(0); }
process.stderr.write('unexpected args: ' + args.join(' ')); process.exit(3);
`
    );
    const env = { ...process.env, HC_BIN: fakeHc };
    const paths = bridgePaths(tmp);
    fs.mkdirSync(paths.reqDir, { recursive: true });
    fs.mkdirSync(paths.resDir, { recursive: true });

    const req = (id, args) => {
      fs.writeFileSync(path.join(paths.reqDir, id + '.json'), JSON.stringify({ id, args, ts: Date.now() }));
    };
    const readRes = (id) => JSON.parse(fs.readFileSync(path.join(paths.resDir, id + '.json'), 'utf8'));

    const r = runCli(['bridge', 'serve', '--wt-root', tmp, '--once'], { env });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.equal(fs.existsSync(paths.statusFile), false, 'status file is removed after --once');

    req('a1', ['ls', '--json']);
    req('a2', ['get', 't1', 'keys']);
    let s = runCli(['bridge', 'serve', '--wt-root', tmp, '--once'], { env });
    assert.equal(s.status, 0, s.stderr + s.stdout);
    let res = readRes('a1');
    assert.equal(res.ok, true);
    assert.deepEqual(JSON.parse(res.stdout), []);
    res = readRes('a2');
    assert.equal(res.ok, true);
    assert.deepEqual(JSON.parse(res.stdout), { terminal: 't1', mode: 'keys' });
    assert.equal(fs.readdirSync(paths.reqDir).filter((f) => f.endsWith('.json')).length, 0, 'requests are consumed');

    req('bad1', ['exec', 't1', 'rm -rf /']);
    req('bad2', ['update']);
    s = runCli(['bridge', 'serve', '--wt-root', tmp, '--once'], { env });
    assert.equal(s.status, 0, s.stderr + s.stdout);
    assert.equal(readRes('bad1').status, 2);
    assert.match(readRes('bad1').stderr, /refused hc subcommand "exec"/);
    assert.equal(readRes('bad2').status, 2);

    s = runCli(['bridge', 'status', '--wt-root', tmp, '--json'], { env });
    assert.equal(s.status, 0, s.stderr + s.stdout);
    assert.equal(JSON.parse(s.stdout).running, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('bridge auto-fallback: hc pipe denial is answered through a running bridge', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'team-bridge-e2e-'));
  try {
    const marker = path.join(tmp, 'via-bridge.flag');
    const hcStub = path.join(tmp, 'fake-hc.js');
    const appStub = path.join(tmp, 'fake-app.js');
    const stateFile = path.join(tmp, 'hc-state.json');
    // Direct calls from the "sandbox" fail with Windows pipe denial until the marker exists;
    // the bridge runs after the marker is created, so its own hc probe succeeds.
    const guard = `if (process.env.BRIDGE_TEST_RELAY !== '1' && !fs.existsSync(${JSON.stringify(marker)})) {
  process.stderr.write('unavailable: the Windows core exists but this process cannot access its pipe: 拒绝访问。 (os error 5)\\n');
  process.exit(5);
}
`;
    fs.writeFileSync(hcStub, FAKE_HC_SOURCE.replace('const args = process.argv.slice(2);', `${guard}const args = process.argv.slice(2);`));
    fs.writeFileSync(appStub, FAKE_APP_SOURCE);
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    git(['init', '-b', 'main'], repo);
    git(['config', 'user.email', 'test@example.com'], repo);
    git(['config', 'user.name', 'Test User'], repo);
    fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
    git(['add', '.'], repo);
    git(['commit', '-m', 'init'], repo);
    const wtRoot = path.join(tmp, 'demo-hc-team');
    const env = { ...process.env, HC_BIN: hcStub, HERDR_APP_BIN: appStub, FAKE_HC_STATE: stateFile };
    fs.writeFileSync(marker, '1');
    let r = runCli(['up', '--name', 'Demo', '--repo', repo, '--lanes', 'api', '--wt-root', wtRoot, '--ui', 'hc'], { env });
    assert.equal(r.status, 0, r.stderr + r.stdout);

    const child = spawn(process.execPath, [SCRIPT, 'bridge', 'serve', '--wt-root', wtRoot, '--interval', '40'], {
      env: { ...env, BRIDGE_TEST_RELAY: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      let live = false;
      for (let i = 0; i < 60; i++) {
        const s = runCli(['bridge', 'status', '--wt-root', wtRoot, '--json'], { env });
        if (s.status === 0 && JSON.parse(s.stdout).running) {
          live = true;
          break;
        }
        await new Promise((res) => setTimeout(res, 100));
      }
      assert.ok(live, 'bridge did not report running');

      // From now on direct hc fails like a sandboxed Codex session: status must go through the bridge.
      fs.unlinkSync(marker);
      r = runCli(['status', '--wt-root', wtRoot], { env });
      assert.equal(r.status, 0, r.stderr + r.stdout);
      assert.match(r.stdout, /team Demo/);
      const log = fs.readFileSync(path.join(wtRoot, '.bridge', 'bridge.log'), 'utf8');
      assert.match(log, / -> 0/);
    } finally {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});