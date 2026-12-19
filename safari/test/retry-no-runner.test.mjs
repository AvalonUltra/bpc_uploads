// Re-running jobs that GitHub gave no runner (tools/ci/retry-no-runner.mjs and
// .github/workflows/macos-retry.yml).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_ATTEMPTS, NO_RUNNER, decide, retry, waitMinutes } from '../../tools/ci/retry-no-runner.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const REPO = 'owner/bpc_uploads';
const RUN_ID = 500;
const NOT_ACQUIRED = 'The job was not acquired by Runner of type hosted even after multiple attempts';

// Jobs of the "Safari extension" workflow, as GitHub lists them.
const jobs = (xcode, { test = 'success', xcodeNote = NOT_ACQUIRED } = {}) => [
  { id: 1, name: 'Build and test the extension folder', conclusion: test, annotations: test === 'failure' ? ['Process completed with exit code 1.'] : [] },
  { id: 2, name: 'Wrap in macOS/iOS app with Xcode', conclusion: xcode, annotations: xcode === 'cancelled' ? [xcodeNote] : xcode === 'failure' ? ['Process completed with exit code 65.'] : [] },
  { id: 3, name: 'Publish the packages as a release', conclusion: xcode === 'success' ? 'success' : 'skipped', annotations: [] },
];
const run = (overrides = {}) => ({ id: RUN_ID, status: 'completed', conclusion: 'failure', run_attempt: 1, event: 'push', head_branch: 'main', ...overrides });
const found = (overrides = {}, jobList = jobs('cancelled'), extra = {}) => ({ run: run(overrides), jobs: jobList, newerRuns: [], pullRequestOpen: null, ...extra });

test('retry: only a run that failed because a job got no runner is re-run', () => {
  assert.ok(NO_RUNNER.test(NOT_ACQUIRED));
  assert.deepEqual(decide(found()), { retry: true, reason: 'GitHub had no runner for Wrap in macOS/iOS app with Xcode' });
  // The engine test's only job.
  assert.equal(decide(found({ event: 'pull_request', head_branch: 'fix' }, [{ name: 'WebKit engine and Safari (macos-15)', conclusion: 'cancelled', annotations: ['notice: capacity', NOT_ACQUIRED] }], { pullRequestOpen: true })).retry, true);

  const reason = (f) => decide(f).reason;
  assert.equal(decide(found({ conclusion: 'success' }, jobs('success'))).retry, false);
  assert.match(reason(found({ conclusion: 'cancelled' })), /ended with "cancelled"/, 'cancelled for a newer push');
  assert.match(reason(found({ status: 'in_progress', conclusion: null })), /is in_progress/);
  // A real failure, alone or next to a job without a runner.
  assert.match(reason(found({}, jobs('failure'))), /no job was left without a runner/);
  assert.match(reason(found({}, jobs('cancelled', { test: 'failure' }))), /other jobs failed: Build and test the extension folder/);
  // Cancelled for another reason (concurrency, a person).
  assert.match(reason(found({}, jobs('cancelled', { xcodeNote: "Canceling since a higher priority waiting request for 'safari-refs/heads/main' exists" }))), /no job was left without a runner/);
  // The last attempt, a newer run, a closed pull request.
  assert.match(reason(found({ run_attempt: MAX_ATTEMPTS })), new RegExp(`attempt ${MAX_ATTEMPTS} of ${MAX_ATTEMPTS} was the last`));
  assert.equal(decide(found({ run_attempt: MAX_ATTEMPTS - 1 })).retry, true);
  assert.match(reason(found({}, jobs('cancelled'), { newerRuns: [501] })), /a newer run of the workflow exists for its branch \(501\)/);
  assert.match(reason(found({ event: 'pull_request' }, jobs('cancelled'), { pullRequestOpen: false })), /pull request is not open/);
  assert.equal(decide(found({ event: 'pull_request' }, jobs('cancelled'), { pullRequestOpen: true })).retry, true);

  // No wait before the first re-run, then ten minutes more each time.
  assert.deepEqual([2, 3, 4, 5, 6].map(waitMinutes), [0, 10, 20, 30, 40]);
  assert.equal(waitMinutes(20), 60);
});

// GitHub as far as the script sees it: a run whose attempts end as `outcomes`
// says (one per attempt), other runs of the workflow and a pull request.
function github({ outcomes, event = 'push', head_branch = 'main', otherRuns = [], pullState = 'open', onSleep = () => {} }) {
  const attempts = [outcomes[0]];
  const calls = [];
  const sleeps = [];
  const current = () => attempts[attempts.length - 1];
  const theRun = () => ({
    id: RUN_ID, workflow_id: 77, run_attempt: attempts.length, event, head_branch, status: 'completed',
    conclusion: current() === 'success' ? 'success' : 'failure',
    head_repository: { full_name: REPO }, pull_requests: event === 'pull_request' ? [{ number: 9 }] : [],
  });
  const gh = {
    calls, sleeps, attempts, otherRuns,
    io: {
      get: async (p, params = {}) => {
        calls.push(['GET', p, params]);
        let m;
        if (p === `repos/${REPO}/actions/runs/${RUN_ID}`) return theRun();
        if ((m = /^repos\/owner\/bpc_uploads\/actions\/runs\/500\/attempts\/(\d+)\/jobs$/.exec(p))) {
          const outcome = attempts[Number(m[1]) - 1];
          return { jobs: jobs(outcome === 'success' ? 'success' : outcome === 'failure' ? 'failure' : 'cancelled') };
        }
        if ((m = /^repos\/owner\/bpc_uploads\/check-runs\/(\d+)\/annotations$/.exec(p))) {
          const job = jobs(current() === 'failure' ? 'failure' : 'cancelled').find((j) => j.id === Number(m[1]));
          return job.annotations.map((message) => ({ message, annotation_level: 'failure' }));
        }
        if (p === `repos/${REPO}/actions/workflows/77/runs`) return { workflow_runs: [...gh.otherRuns, theRun()].sort((a, b) => b.id - a.id) };
        if (p === `repos/${REPO}/pulls/9`) return { number: 9, state: pullState };
        throw new Error(`unexpected GET ${p}`);
      },
      post: async (p) => {
        calls.push(['POST', p]);
        assert.equal(p, `repos/${REPO}/actions/runs/${RUN_ID}/rerun-failed-jobs`);
        assert.ok(attempts.length < outcomes.length, 'no more attempts were expected');
        attempts.push(outcomes[attempts.length]);
      },
      sleep: async (seconds) => { sleeps.push(seconds); onSleep(gh, seconds); },
      log: () => {},
    },
  };
  return gh;
}
const posts = (gh) => gh.calls.filter((c) => c[0] === 'POST').length;
const waits = (gh) => gh.sleeps.filter((s) => s >= 60 * 10).map((s) => s / 60);

test('retry: re-runs until a runner is found, with a longer pause each time', async () => {
  // Found at the first re-run.
  let gh = github({ outcomes: ['no-runner', 'success'] });
  let result = await retry({ io: gh.io, repo: REPO, runId: RUN_ID, pollSeconds: 1 });
  assert.equal(result.retry, false);
  assert.match(result.reason, /ended with "success"/);
  assert.deepEqual(result.attempts, [2]);
  assert.equal(posts(gh), 1);
  assert.deepEqual(waits(gh), [], 'the first re-run starts at once');
  // Its branch is asked for newer runs.
  assert.ok(gh.calls.some((c) => c[1] === `repos/${REPO}/actions/workflows/77/runs` && c[2].branch === 'main'));

  // Never found: six attempts in all, then the run is left failed.
  gh = github({ outcomes: Array(MAX_ATTEMPTS).fill('no-runner') });
  result = await retry({ io: gh.io, repo: REPO, runId: RUN_ID, pollSeconds: 1 });
  assert.deepEqual(result.attempts, [2, 3, 4, 5, 6]);
  assert.match(result.reason, /attempt 6 of 6 was the last/);
  assert.deepEqual(waits(gh), [10, 20, 30, 40]);

  // The re-run got a runner and then failed for real: no more attempts.
  gh = github({ outcomes: ['no-runner', 'failure'] });
  result = await retry({ io: gh.io, repo: REPO, runId: RUN_ID, pollSeconds: 1 });
  assert.deepEqual(result.attempts, [2]);
  assert.match(result.reason, /no job was left without a runner/);
});

test('retry: leaves alone a run that a newer one replaces, or a closed pull request', async () => {
  // A newer run of main exists: re-running this one would cancel it.
  let gh = github({ outcomes: ['no-runner', 'success'], otherRuns: [{ id: RUN_ID + 1, event: 'workflow_dispatch', head_repository: { full_name: REPO } }] });
  let result = await retry({ io: gh.io, repo: REPO, runId: RUN_ID, pollSeconds: 1 });
  assert.equal(posts(gh), 0);
  assert.match(result.reason, /newer run/);
  // ...but not a run for a pull request from another repository's branch of the same name.
  gh = github({ outcomes: ['no-runner', 'success'], otherRuns: [{ id: RUN_ID + 1, event: 'pull_request', head_repository: { full_name: 'someone/bpc_uploads' } }] });
  result = await retry({ io: gh.io, repo: REPO, runId: RUN_ID, pollSeconds: 1 });
  assert.equal(posts(gh), 1);

  // A newer run starts while the script waits before the third attempt.
  gh = github({
    outcomes: ['no-runner', 'no-runner', 'success'],
    onSleep: (g, seconds) => { if (seconds >= 600) g.otherRuns.push({ id: RUN_ID + 2, event: 'push', head_repository: { full_name: REPO } }); },
  });
  result = await retry({ io: gh.io, repo: REPO, runId: RUN_ID, pollSeconds: 1 });
  assert.deepEqual(result.attempts, [2]);
  assert.deepEqual(waits(gh), [10]);
  assert.match(result.reason, /newer run/);

  // Pull requests: only while open.
  gh = github({ outcomes: ['no-runner', 'success'], event: 'pull_request', head_branch: 'fix', pullState: 'closed' });
  result = await retry({ io: gh.io, repo: REPO, runId: RUN_ID, pollSeconds: 1 });
  assert.equal(posts(gh), 0);
  assert.match(result.reason, /pull request is not open/);
  gh = github({ outcomes: ['no-runner', 'success'], event: 'pull_request', head_branch: 'fix' });
  result = await retry({ io: gh.io, repo: REPO, runId: RUN_ID, pollSeconds: 1 });
  assert.deepEqual(result.attempts, [2]);
});

test('retry: the command asks GitHub through gh api and re-runs the failed jobs', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bpc-retry-'));
  try {
    const bin = path.join(tmp, 'bin');
    fs.mkdirSync(bin);
    const log = path.join(tmp, 'gh.log');
    const rerun = path.join(tmp, 'rerun');
    // A gh that answers like GitHub for run 500: attempt 1 got no runner, attempt 2 passed.
    fs.writeFileSync(path.join(bin, 'gh'), `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
const [cmd, , method, p] = args;
if (cmd !== 'api') process.exit(1);
const rerun = fs.existsSync(${JSON.stringify(rerun)});
const out = (value) => process.stdout.write(JSON.stringify(value));
if (method === 'POST' && p === 'repos/owner/bpc_uploads/actions/runs/500/rerun-failed-jobs') { fs.writeFileSync(${JSON.stringify(rerun)}, ''); out({}); }
else if (p === 'repos/owner/bpc_uploads/actions/runs/500') out({ id: 500, workflow_id: 77, run_attempt: rerun ? 2 : 1, event: 'push', head_branch: 'main', status: 'completed', conclusion: rerun ? 'success' : 'failure', head_repository: { full_name: 'owner/bpc_uploads' }, pull_requests: [] });
else if (p === 'repos/owner/bpc_uploads/actions/runs/500/attempts/1/jobs') out({ jobs: [{ id: 2, name: 'Wrap in macOS/iOS app with Xcode', conclusion: 'cancelled' }, { id: 3, name: 'Publish the packages as a release', conclusion: 'skipped' }] });
else if (p === 'repos/owner/bpc_uploads/actions/runs/500/attempts/2/jobs') out({ jobs: [{ id: 4, name: 'Wrap in macOS/iOS app with Xcode', conclusion: 'success' }] });
else if (p === 'repos/owner/bpc_uploads/check-runs/2/annotations') out([{ message: ${JSON.stringify(NOT_ACQUIRED)} }]);
else if (p === 'repos/owner/bpc_uploads/actions/workflows/77/runs') out({ workflow_runs: [{ id: 500, event: 'push', head_repository: { full_name: 'owner/bpc_uploads' } }] });
else { process.stderr.write('unexpected ' + args.join(' ')); process.exit(1); }
`, { mode: 0o755 });
    const summary = path.join(tmp, 'summary.md');
    const res = spawnSync(process.execPath, [path.join(repoRoot, 'tools', 'ci', 'retry-no-runner.mjs')], {
      encoding: 'utf8',
      env: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, GH_REPO: REPO, RUN_ID: String(RUN_ID), RETRY_POLL_SECONDS: '0', GITHUB_STEP_SUMMARY: summary },
    });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(calls.every((c) => c[0] === 'api' && c[1] === '-X'), 'only gh api (REST)');
    assert.deepEqual(calls.filter((c) => c[2] === 'POST'), [['api', '-X', 'POST', 'repos/owner/bpc_uploads/actions/runs/500/rerun-failed-jobs']]);
    assert.ok(calls.some((c) => c.join(' ') === 'api -X GET repos/owner/bpc_uploads/actions/workflows/77/runs -f branch=main -f per_page=20'));
    assert.match(fs.readFileSync(summary, 'utf8'), /^Re-ran run 500 \(attempts 2\)\. Stopped: the run ended with "success"\.\n$/);

    // Without a run to look at, nothing is asked.
    const bad = spawnSync(process.execPath, [path.join(repoRoot, 'tools', 'ci', 'retry-no-runner.mjs')], { encoding: 'utf8', env: { PATH: process.env.PATH, GH_REPO: REPO, RUN_ID: '500; echo' } });
    assert.equal(bad.status, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('retry: the workflow follows the macOS workflows by their names', () => {
  const workflows = path.join(repoRoot, '.github', 'workflows');
  const nameOf = (file) => /^name: (.+)$/m.exec(fs.readFileSync(path.join(workflows, file), 'utf8'))[1].trim();
  const retryYml = fs.readFileSync(path.join(workflows, 'macos-retry.yml'), 'utf8');
  const followed = /workflows: \[([^\]]+)\]/.exec(retryYml)[1].split(',').map((s) => s.trim());
  assert.deepEqual(followed, [nameOf('safari.yml'), nameOf('safari-engine.yml')]);
  // Every workflow with a macOS job is followed (the upstream sync's engine test is called, not run on its own).
  for (const file of fs.readdirSync(workflows)) {
    const text = fs.readFileSync(path.join(workflows, file), 'utf8');
    if (/runs-on: macos|os: \[macos/.test(text) && file !== 'upstream-sync.yml') assert.ok(followed.includes(nameOf(file)), file);
  }
  assert.match(retryYml, /if: github\.event\.workflow_run\.conclusion == 'failure'/);
  assert.match(retryYml, /actions: write/);
  assert.match(retryYml, /checks: read/);
  assert.match(retryYml, /run: node tools\/ci\/retry-no-runner\.mjs/);
});
