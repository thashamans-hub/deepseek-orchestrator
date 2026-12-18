import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakeOllama } from './fakes.mjs';

const fake = await startFakeOllama();
process.env.OLLAMA_BASE = fake.url;
const { createJob, submit } = await import('../lib/job.mjs');

after(async () => { try { fake.server.close(); } catch {} });

function makeCfg(dir) {
  return {
    dataDir: dir,
    planner: { model: 'deepseek-r1:8b', temperature: 0.2 },
    worker: { provider: 'local', model: 'qwen2.5-coder:7b', claudeModel: 'claude-sonnet-4-5', temperature: 0.3, maxTokens: 4096 },
    maxFixRounds: 3,
    maxConcurrent: 1,
    modelsAvailable: { planner: ['deepseek-r1:8b'], worker: ['qwen2.5-coder:7b'] },
  };
}

function waitFor(cond, timeout = 30000, interval = 25) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const iv = setInterval(() => {
      if (cond()) { clearInterval(iv); resolve(); }
      else if (Date.now() - start > timeout) { clearInterval(iv); reject(new Error('waitFor timeout')); }
    }, interval);
  });
}

test('job: plan → steps → artifacts → result.json', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dso-job-'));
  const cfg = makeCfg(dir);
  const job = createJob({ goal: 'Skriv en hej-fil', cfg });
  submit(job, 1);
  await waitFor(() => ['done', 'error'].includes(job.state.status));
  assert.equal(job.state.status, 'done');
  assert.equal(job.state.plan.title, 'Plan för testmål');
  assert.equal(job.state.steps.length, 2);
  assert.equal(job.state.steps[0].n, 1);
  assert.equal(job.state.steps[0].ok, true);
  assert.ok(fs.existsSync(path.join(job.dir, 'plan.json')));
  assert.ok(fs.existsSync(path.join(job.dir, 'result.json')));
  const result = JSON.parse(fs.readFileSync(path.join(job.dir, 'result.json'), 'utf8'));
  assert.equal(result.status, 'done');
  assert.ok(fs.existsSync(path.join(job.dir, 'steps', '01-Skriv-fil.md')));
  const hello = path.join(job.dir, 'artifacts', '01', 'hello.js');
  assert.ok(fs.existsSync(hello));
  assert.match(fs.readFileSync(hello, 'utf8'), /console\.log\("hello"\);/);
});

test('job: planOnly → approve → runs and completes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dso-po-'));
  const cfg = makeCfg(dir);
  const job = createJob({ goal: 'Preview only', cfg, planOnly: true });
  submit(job, 1);
  await waitFor(() => job.state.status === 'planned');
  assert.ok(job.state.plan);
  assert.equal(fs.existsSync(path.join(job.dir, 'artifacts')), false);
  // approve
  job.approved = true;
  job.state.status = 'queued';
  submit(job, 1);
  await waitFor(() => ['done', 'error'].includes(job.state.status));
  assert.equal(job.state.status, 'done');
  assert.equal(job.state.steps.length, 2);
  assert.ok(fs.existsSync(path.join(job.dir, 'artifacts', '01', 'hello.js')));
});

test('job: cancel aborts a running job', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dso-cancel-'));
  const cfg = makeCfg(dir);
  fake.state.slow = true;
  const job = createJob({ goal: 'Slow job', cfg });
  const p = job.run();
  await new Promise(r => setTimeout(r, 100));
  job.controller.abort();
  await p;
  fake.state.slow = false;
  assert.equal(job.state.status, 'cancelled');
  assert.ok(fs.existsSync(path.join(job.dir, 'result.json')));
});

test('job: report written to reports/<id>.md on done', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dso-report-'));
  const cfg = makeCfg(dir);
  cfg.reportsDir = dir;
  const job = createJob({ goal: 'Report job', cfg });
  submit(job, 1);
  await waitFor(() => ['done', 'error'].includes(job.state.status));
  assert.equal(job.state.status, 'done');
  const reportPath = path.join(dir, 'reports', `${job.id}.md`);
  assert.ok(fs.existsSync(reportPath), 'report file exists');
  const content = fs.readFileSync(reportPath, 'utf8');
  assert.match(content, new RegExp(job.id));
  assert.match(content, /Report job/);
});

test('job: final review written on done', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dso-fr-'));
  const cfg = makeCfg(dir);
  const job = createJob({ goal: 'Final review job', cfg });
  submit(job, 1);
  await waitFor(() => ['done', 'error'].includes(job.state.status));
  assert.equal(job.state.status, 'done');
  assert.ok(job.state.finalReview, 'state.finalReview set');
  assert.equal(job.state.finalReview.ok, true);
  assert.ok(fs.existsSync(path.join(job.dir, 'final-review.json')));
  const fr = JSON.parse(fs.readFileSync(path.join(job.dir, 'final-review.json'), 'utf8'));
  assert.equal(fr.review.ok, true);
});

test('job: retry resumes from completed steps', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dso-retry-'));
  const cfg = makeCfg(dir);
  const job1 = createJob({ goal: 'Run me', cfg });
  submit(job1, 1);
  await waitFor(() => ['done', 'error'].includes(job1.state.status));
  assert.equal(job1.state.status, 'done');
  const priorCompleted = job1.state.steps.map(s => ({ n: s.n, title: s.title, output: s.output || '' }));
  const job2 = createJob({ goal: job1.state.goal, cfg, priorCompleted });
  submit(job2, 1);
  await waitFor(() => ['done', 'error'].includes(job2.state.status));
  assert.equal(job2.state.status, 'done');
  assert.equal(job2.state.steps.filter(s => s.n === 1).length, 1);
  assert.equal(job2.state.steps[0].ok, true);
  assert.equal(job2.state.steps.length, 2);
});

test('job: rejects the job when the final review does not approve', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dso-finalrej-'));
  const cfg = makeCfg(dir);
  fake.state.finalReviewFail = true;
  const job = createJob({ goal: 'Rejected final review', cfg });
  submit(job, 1);
  await waitFor(() => ['done', 'error'].includes(job.state.status));
  fake.state.finalReviewFail = false;
  assert.equal(job.state.status, 'error');
  assert.match(job.state.error || '', /Final review did not approve/);
  assert.equal(job.state.finalReview.ok, false);
});

test('job: ignores bogus per-step model ("default") and still builds', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dso-badmodel-'));
  const cfg = makeCfg(dir);
  fake.state.badStepModel = true;
  const job = createJob({ goal: 'Build with bogus step model', cfg });
  submit(job, 1);
  await waitFor(() => ['done', 'error'].includes(job.state.status));
  fake.state.badStepModel = false;
  assert.equal(job.state.status, 'done');
  assert.ok(fs.existsSync(path.join(job.dir, 'artifacts', '01', 'hello.js')));
});
