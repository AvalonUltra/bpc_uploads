#!/usr/bin/env node
// The "Retry without a macOS runner" workflow (.github/workflows/macos-retry.yml).
//
// Sometimes GitHub has no macOS runner to give. Such a job waits in the queue,
// is cancelled after about fifteen minutes ("The job was not acquired by
// Runner of type hosted even after multiple attempts") and its run fails; on
// main that means no packages and no release. This re-runs the failed jobs of
// such a run (and the jobs after them, such as the release), waits for that
// attempt to finish and, while a missing runner is still the only reason it
// failed, does it again: up to MAX_ATTEMPTS attempts in all, with a longer
// pause each time. It leaves the run alone when any job failed for another
// reason, when a newer run of the same workflow exists for the branch (it
// would be cancelled by this one), or when its pull request is closed.
//
//   node tools/ci/retry-no-runner.mjs
//
// Environment: RUN_ID (the run that failed), GH_REPO (owner/name), GH_TOKEN for
// gh (actions: write, checks: read, pull-requests: read), GITHUB_STEP_SUMMARY;
// RETRY_POLL_SECONDS and RETRY_MAX_ATTEMPTS only for tests.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// What GitHub notes on a job that never got a runner.
export const NO_RUNNER = /was not acquired by Runner/;
export const MAX_ATTEMPTS = 6;
const FAILED = new Set(['failure', 'cancelled', 'timed_out', 'startup_failure']);

// Minutes to wait before starting attempt `next` (2, 3, ...): none before the
// first re-run, then ten more each time. With about fifteen minutes in the
// queue for each attempt that gets no runner, six attempts cover three hours.
export const waitMinutes = (next) => Math.max(0, Math.min(10 * (next - 2), 60));

// Runs that would take each other's place: both for the same pull request
// source, or both for the branch itself.
const sameKind = (a, b) => (a.event === 'pull_request') === (b.event === 'pull_request') &&
  ((a.head_repository && a.head_repository.full_name) || '') === ((b.head_repository && b.head_repository.full_name) || '');

// Whether to re-run, from what state() found.
export function decide({ run, jobs, newerRuns, pullRequestOpen }, maxAttempts = MAX_ATTEMPTS) {
  const no = (reason) => ({ retry: false, reason });
  if (run.status !== 'completed') return no(`the run is ${run.status}`);
  if (run.conclusion !== 'failure') return no(`the run ended with "${run.conclusion}"`);
  const failed = jobs.filter((j) => FAILED.has(j.conclusion));
  const noRunner = failed.filter((j) => j.annotations.some((a) => NO_RUNNER.test(a)));
  const other = failed.filter((j) => !noRunner.includes(j));
  if (!noRunner.length) return no('no job was left without a runner');
  if (other.length) return no(`other jobs failed: ${other.map((j) => j.name).join(', ')}`);
  if (run.run_attempt >= maxAttempts) return no(`attempt ${run.run_attempt} of ${maxAttempts} was the last`);
  if (newerRuns.length) return no(`a newer run of the workflow exists for its branch (${newerRuns.join(', ')})`);
  if (run.event === 'pull_request' && !pullRequestOpen) return no('its pull request is not open');
  return { retry: true, reason: `GitHub had no runner for ${noRunner.map((j) => j.name).join(', ')}` };
}

// The run, its jobs in the latest attempt (with GitHub's notes on the failed
// ones), the newer runs for its branch and whether its pull request is open.
export async function state(io, repo, runId) {
  const run = await io.get(`repos/${repo}/actions/runs/${runId}`);
  const { jobs = [] } = await io.get(`repos/${repo}/actions/runs/${runId}/attempts/${run.run_attempt}/jobs`, { per_page: '100' });
  const noted = [];
  for (const job of jobs) {
    const annotations = FAILED.has(job.conclusion)
      ? (await io.get(`repos/${repo}/check-runs/${job.id}/annotations`)).map((a) => String((a && a.message) || ''))
      : [];
    noted.push({ name: job.name, conclusion: job.conclusion, annotations });
  }
  const { workflow_runs: runs = [] } = await io.get(`repos/${repo}/actions/workflows/${run.workflow_id}/runs`,
    run.head_branch ? { branch: run.head_branch, per_page: '20' } : { per_page: '20' });
  const newerRuns = runs.filter((r) => r.id > run.id && sameKind(r, run)).map((r) => r.id);
  let pullRequestOpen = null;
  if (run.event === 'pull_request') {
    const number = run.pull_requests && run.pull_requests[0] && run.pull_requests[0].number;
    pullRequestOpen = number ? (await io.get(`repos/${repo}/pulls/${number}`)).state === 'open' : false;
  }
  return { run, jobs: noted, newerRuns, pullRequestOpen };
}

// Re-runs while the only reason is a missing runner. io: { get(path, params),
// post(path), sleep(seconds), log(line) }. Returns the last decision and the
// attempts that were started.
export async function retry({ io, repo, runId, maxAttempts = MAX_ATTEMPTS, pollSeconds = 60 }) {
  const started = [];
  let found = await state(io, repo, runId);
  for (;;) {
    let decision = decide(found, maxAttempts);
    const next = found.run.run_attempt + 1;
    const wait = waitMinutes(next);
    if (decision.retry && wait > 0) {
      io.log(`${decision.reason}; waiting ${wait} minutes before attempt ${next}.`);
      await io.sleep(wait * 60);
      found = await state(io, repo, runId);
      decision = decide(found, maxAttempts);
    }
    if (!decision.retry) {
      io.log(`Not re-run: ${decision.reason}.`);
      return { ...decision, attempts: started };
    }
    io.log(`${decision.reason}; re-running the failed jobs (attempt ${next} of ${maxAttempts}).`);
    await io.post(`repos/${repo}/actions/runs/${runId}/rerun-failed-jobs`);
    started.push(next);
    // Until the new attempt has finished.
    const since = Date.now();
    for (;;) {
      await io.sleep(pollSeconds);
      const run = await io.get(`repos/${repo}/actions/runs/${runId}`);
      if (run.run_attempt >= next && run.status === 'completed') break;
      if (run.run_attempt < next && Date.now() - since > 15 * 60 * 1000) throw new Error(`attempt ${next} did not start`);
    }
    found = await state(io, repo, runId);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repo = process.env.GH_REPO || '';
  const runId = process.env.RUN_ID || '';
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^\d+$/.test(runId)) {
    console.error('usage: GH_REPO=<owner/name> RUN_ID=<run id> node tools/ci/retry-no-runner.mjs');
    process.exit(2);
  }
  const gh = (args) => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 64 * 1024 * 1024 });
  const io = {
    get: async (p, params = {}) => JSON.parse(gh(['api', '-X', 'GET', p, ...Object.entries(params).flatMap(([k, v]) => ['-f', `${k}=${v}`])])),
    post: async (p) => { gh(['api', '-X', 'POST', p]); },
    sleep: (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000)),
    log: (line) => console.log(line),
  };
  const number = (name, fallback) => (/^\d+$/.test(process.env[name] || '') ? Number(process.env[name]) : fallback);
  retry({ io, repo, runId, maxAttempts: number('RETRY_MAX_ATTEMPTS', MAX_ATTEMPTS), pollSeconds: number('RETRY_POLL_SECONDS', 60) })
    .then((result) => {
      const text = result.attempts.length
        ? `Re-ran run ${runId} (attempts ${result.attempts.join(', ')}). Stopped: ${result.reason}.`
        : `Run ${runId} not re-run: ${result.reason}.`;
      if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + '\n');
    })
    .catch((e) => {
      console.error(`::error::${e.message}`);
      process.exit(1);
    });
}
