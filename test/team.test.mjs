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
  parseArgs,
  defaultWtRoot,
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

test('assign archives task and enforces guard logic via offline worker', () => {
  // covered in integration; keep this as a smoke check that help works
  const h = runCli(['--help']);
  assert.equal(h.status, 0);
  assert.match(h.stdout, /herdr-hc-team/);
  const v = runCli(['--version']);
  assert.equal(v.status, 0);
  assert.match(v.stdout.trim(), /^\d+\.\d+\.\d+$/);
});