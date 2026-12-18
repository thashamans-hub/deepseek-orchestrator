import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseJsonLoose } from '../lib/providers.mjs';
import { extractFiles, workerProvider } from '../lib/worker.mjs';
import { writeArtifact, listArtifacts, requeueStaleJobs, verifyArtifacts, assembleDeliverable } from '../lib/job.mjs';

test('parseJsonLoose: fenced json, think tags, garbage around json', () => {
  assert.deepEqual(parseJsonLoose('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseJsonLoose('thinking <think>hmm</think>{"a":1} ok'), { a: 1 });
  assert.deepEqual(parseJsonLoose('{"steps":[{"n":1}],"title":"t"} trailing'), { steps: [{ n: 1 }], title: 't' });
});

test('parseJsonLoose: nested objects and truncated input', () => {
  assert.deepEqual(parseJsonLoose('{"a":{"b":1}}'), { a: { b: 1 } });
  assert.deepEqual(parseJsonLoose('trunc {"a":{"b":1}'), { a: { b: 1 } });
  assert.deepEqual(parseJsonLoose('{"a":1'), { a: 1 });
});

test('parseJsonLoose: null when there is no json', () => {
  assert.equal(parseJsonLoose(''), null);
  assert.equal(parseJsonLoose('no json at all'), null);
});

test('extractFiles: returns files with path-like info strings', () => {
  const text = [
    'intro text',
    '```hello.js',
    'console.log("hi");',
    '```',
    '```README.md',
    '# hi',
    '```',
    '```js',
    'const x = 1;',
    '```',
  ].join('\n');
  const files = extractFiles(text);
  assert.deepEqual(files.map(f => f.path), ['hello.js', 'README.md']);
});

test('extractFiles: bare fence without path is ignored', () => {
  assert.deepEqual(extractFiles('```js\nconst x = 1;\n```'), []);
});

test('extractFiles: parses "lang path" info and first-line path fallbacks', () => {
  const text = [
    '```js app.js',
    'const a = 1;',
    '```',
    '```src/nested/mod.rs',
    'fn main() {}',
    '```',
    '```python\nfilename.py\ndef f(): pass',
    '```',
  ].join('\n');
  const files = extractFiles(text);
  assert.deepEqual(files.map(f => f.path), ['app.js', 'src/nested/mod.rs', 'filename.py']);
});

test('extractFiles: dedupes repeated paths', () => {
  const text = '```a.js\nconst x = 1;\n```\n```a.js\nconst y = 2;\n```';
  assert.equal(extractFiles(text).length, 1);
});

test('workerProvider: stepModel overrides the default worker model', () => {
  const cfg = { worker: { provider: 'local', model: 'default-model' } };
  assert.equal(workerProvider(cfg).model, 'default-model');
  assert.equal(workerProvider(cfg, 'custom-model').model, 'custom-model');
});

test('verifyArtifacts: flags missing and empty files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dso-verify-'));
  fs.mkdirSync(path.join(dir, 'artifacts', '01'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'artifacts', '01', 'ok.js'), 'code');
  fs.writeFileSync(path.join(dir, 'artifacts', '01', 'empty.js'), '');
  const v = verifyArtifacts(dir, 1, ['ok.js', 'empty.js', 'missing.js']);
  assert.deepEqual(v.missing, ['missing.js']);
  assert.deepEqual(v.empty, ['empty.js']);
  assert.deepEqual(v.stats.map(s => s.path), ['ok.js']);
});

test('assembleDeliverable: keeps the largest HTML/README as one canonical version', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dso-assemble-'));
  fs.mkdirSync(path.join(dir, 'artifacts', '01'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'artifacts', '03'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'artifacts', '01', 'index.html'), '<h1>old</h1>');
  fs.writeFileSync(path.join(dir, 'artifacts', '03', 'index.html'), '<h1>complete app</h1>'.padEnd(80, ' '));
  fs.writeFileSync(path.join(dir, 'artifacts', '01', 'README.md'), '# old');
  const out = assembleDeliverable({ dir });
  assert.deepEqual(out, ['99/index.html', '99/README.md']);
  assert.match(fs.readFileSync(path.join(dir, 'artifacts', '99', 'index.html'), 'utf8'), /complete app/);
  assert.equal(fs.readFileSync(path.join(dir, 'artifacts', '99', 'README.md'), 'utf8'), '# old');
});

test('assembleDeliverable: falls back to largest markdown as README', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dso-assemble-md-'));
  fs.mkdirSync(path.join(dir, 'artifacts', '02'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'artifacts', '02', 'guide.md'), '# Guide\n\nDetaljerad guide.');
  const out = assembleDeliverable({ dir });
  assert.deepEqual(out, ['99/README.md']);
  assert.match(fs.readFileSync(path.join(dir, 'artifacts', '99', 'README.md'), 'utf8'), /Guide/);
});

test('requeueStaleJobs: resumes jobs with result.json status running', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dso-requeue-'));
  const cfg = { dataDir: dir, planner: { model: 'deepseek-r1:8b' }, worker: { provider: 'local', model: 'qwen2.5-coder:7b' }, maxFixRounds: 3 };
  const staleId = 'job-stale123';
  fs.mkdirSync(path.join(dir, staleId, 'steps'), { recursive: true });
  fs.writeFileSync(path.join(dir, staleId, 'result.json'), JSON.stringify({
    id: staleId, goal: 'stale goal', status: 'running',
    provider: { kind: 'local', label: 'local', model: 'qwen2.5-coder:7b' },
    plan: { title: 'Stale plan', steps: [{ n: 1, title: 'Step One' }, { n: 2, title: 'Step Two' }] },
    steps: [{ n: 1, title: 'Step One', ok: true, output: 'prior output' }],
    createdAt: '2026-11-23T00:00:00.000Z', finishedAt: null, dir: path.join(dir, staleId),
  }, null, 2));
  const jobs = new Map();
  const res = requeueStaleJobs(cfg, jobs, () => {});
  assert.equal(res.length, 1);
  assert.equal(res[0].resumedFrom, staleId);
  assert.ok(jobs.has(res[0].id));
  const job = jobs.get(res[0].id);
  assert.equal(job.priorCompleted.length, 1);
  assert.equal(job.priorCompleted[0].n, 1);
  assert.equal(job.state.goal, 'stale goal');
  job.controller.abort();
});

test('requeueStaleJobs: resumes early jobs that died before result.json', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dso-requeue2-'));
  const cfg = { dataDir: dir, planner: { model: 'deepseek-r1:8b' }, worker: { provider: 'local', model: 'qwen2.5-coder:7b' }, maxFixRounds: 3 };
  const staleId = 'job-early-death';
  fs.mkdirSync(path.join(dir, staleId, 'steps'), { recursive: true });
  fs.writeFileSync(path.join(dir, staleId, 'job.json'), JSON.stringify({ id: staleId, goal: 'early goal', createdAt: '2026-11-26T00:00:00.000Z' }));
  const jobs = new Map();
  const res = requeueStaleJobs(cfg, jobs, () => {});
  assert.equal(res.length, 1);
  assert.equal(res[0].resumedFrom, staleId);
  assert.equal(jobs.get(res[0].id).state.goal, 'early goal');
  assert.ok(fs.existsSync(path.join(dir, res[0].id, 'job.json')));
  jobs.get(res[0].id).controller.abort();
});

test('writeArtifact: writes under artifacts/<step>, rejects traversal', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dso-art-'));
  assert.equal(writeArtifact(dir, 1, { path: 'src/app.js', body: 'code' }), 'src/app.js');
  assert.ok(fs.existsSync(path.join(dir, 'artifacts', '01', 'src', 'app.js')));
  assert.equal(writeArtifact(dir, 1, { path: '../evil.js', body: 'x' }), null);
  assert.equal(writeArtifact(dir, 1, { path: '/abs/evil.js', body: 'x' }), null);
  assert.equal(writeArtifact(dir, 1, { path: 'C:\\evil.js', body: 'x' }), null);
  assert.equal(writeArtifact(dir, 1, { path: '', body: 'x' }), null);
  assert.deepEqual(listArtifacts(dir), { artifacts: [{ step: '01', files: ['src/app.js'] }] });
});
