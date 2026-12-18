import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { APP_DIR } from '../lib/config.mjs';
import { startFakeOllama } from './fakes.mjs';

const APP = APP_DIR;

async function waitFor(fn, timeout = 20000, interval = 100) {
  const start = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - start > timeout) throw new Error('waitFor timeout');
    await new Promise(r => setTimeout(r, interval));
  }
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on('error', reject);
  });
}

const fake = await startFakeOllama();
const port = await freePort();
const cfgPath = path.join(os.tmpdir(), `dso-server-${Date.now()}.json`);
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dso-srv-'));
fs.writeFileSync(cfgPath, JSON.stringify({
  host: '127.0.0.1',
  port,
  dataDir,
  planner: { model: 'deepseek-r1:8b' },
  worker: { provider: 'local', model: 'qwen2.5-coder:7b' },
  maxFixRounds: 3,
  jobTimeoutMs: 5000,
  modelsAvailable: { planner: ['deepseek-r1:8b', 'llama2:13b'], worker: ['qwen2.5-coder:7b', 'llama2:13b'] },
}, null, 2));

const child = spawn(process.execPath, [path.join(APP, 'server.mjs')], {
  env: { ...process.env, OLLAMA_BASE: fake.url, DEEPSEEK_ORCH_CONFIG: cfgPath },
  stdio: ['ignore', 'pipe', 'pipe'],
});
after(async () => { try { fake.server.close(); } catch {} try { child.kill(); } catch {} });
let stdout = '';
child.stdout.on('data', d => { stdout += d; });
child.stderr.on('data', d => { stdout += d; });
const base = `http://127.0.0.1:${port}`;
const jget = async p => (await fetch(`${base}${p}`)).json();

test('server: health + job lifecycle + artifacts + settings + retry', { timeout: 240000 }, async () => {
  try {
    await waitFor(async () => (await fetch(`${base}/api/health`).catch(() => null))?.ok === true);

    // health
    const h = await jget('/api/health');
    assert.equal(h.ok, true);
    assert.equal(h.planner.model, 'deepseek-r1:8b');
    assert.equal(h.worker.model, 'qwen2.5-coder:7b');
    assert.equal(h.maxConcurrent, 1);
    assert.equal(typeof h.queue.queued, 'number');
    assert.equal(typeof h.jobTimeoutMs, 'number');
    assert.ok(h.watchdog && typeof h.watchdog.restarts === 'number');

    // models endpoint
    const models = await jget('/api/models');
    assert.ok(models.planner.some(m => m.model === 'deepseek-r1:8b'));
    assert.ok(models.worker.some(m => m.model === 'qwen2.5-coder:7b'));

    // full job
    const { id } = await (await fetch(`${base}/api/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ goal: 'Skriv en hej-fil' }) })).json();
    await waitFor(async () => (await jget(`/api/jobs/${id}`)).status === 'done');
    assert.equal((await jget(`/api/jobs/${id}`)).finalReview?.ok, true);

    // history
    const list = await jget('/api/jobs');
    assert.ok(list.jobs.some(j => j.id === id && j.status === 'done' && j.steps === 2));

    // artifacts
    const arts = await jget(`/api/jobs/${id}/artifact`);
    assert.ok(arts.artifacts.some(a => a.files.includes('hello.js')));

    // download
    const dl = await (await fetch(`${base}/api/jobs/${id}/artifact/download?step=01&file=hello.js`)).text();
    assert.match(dl, /console\.log\("hello"\);/);

    // events-log (full timeline from events.jsonl)
    const evs = await jget(`/api/jobs/${id}/events-log`);
    assert.ok(Array.isArray(evs));
    assert.ok(evs.some(e => e.type === 'plan' || e.type === 'status'));
    assert.ok(evs.some(e => e.type === 'done'));

    // health includes jobs count
    assert.equal(typeof h.jobs, 'number');

    // cancel on done → 400
    const c1 = await fetch(`${base}/api/jobs/${id}/cancel`, { method: 'POST' });
    assert.equal(c1.status, 400);

    // GET /api/jobs/<id>/result
    const rres = await jget(`/api/jobs/${id}/result`);
    assert.equal(rres.id, id);
    assert.equal(rres.status, 'done');

    // per-job model override (plannerModel + workerModel) – global health unchanged
    const { id: oid } = await (await fetch(`${base}/api/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ goal: 'Override goal', plannerModel: 'llama2:13b', workerModel: 'llama2:13b' }) })).json();
    const h2 = await jget('/api/health');
    assert.equal(h2.planner.model, 'deepseek-r1:8b');
    await waitFor(async () => (await jget(`/api/jobs/${oid}`)).status === 'done');
    const oh = await jget(`/api/jobs/${oid}`);
    assert.equal(oh.provider.model, 'llama2:13b');

    // disk retry: fabricate an error job on disk, then retry it
    const diskId = 'job-diskfake0001';
    const diskDir = path.join(dataDir, diskId);
    fs.mkdirSync(diskDir, { recursive: true });
    fs.writeFileSync(path.join(diskDir, 'result.json'), JSON.stringify({
      id: diskId, goal: 'Disk retry goal', status: 'error',
      provider: { kind: 'local', label: 'local', model: 'qwen2.5-coder:7b' },
      plan: { title: 'Disk plan', steps: [{ n: 1, title: 'Done step' }, { n: 2, title: 'To do' }] },
      steps: [{ n: 1, title: 'Done step', ok: true, output: 'done earlier' }],
      createdAt: '2026-11-23T00:00:00.000Z', finishedAt: '2026-11-23T00:00:01.000Z', dir: diskDir,
    }, null, 2));
    const r5 = await fetch(`${base}/api/jobs/${diskId}/retry`, { method: 'POST' });
    assert.equal(r5.status, 202);
    const { id: rid2 } = await r5.json();
    assert.notEqual(rid2, diskId);
    await waitFor(async () => (await jget(`/api/jobs/${rid2}`)).status === 'done');
    const rs = await jget(`/api/jobs/${rid2}`);
    assert.ok(rs.steps.some(s => s.n === 1 && s.ok === true));

    // GET /api/jobs/<id>/events for a disk job (streama events.jsonl)
    const evtId = 'job-disksim-events';
    const evtDir = path.join(dataDir, evtId);
    fs.mkdirSync(evtDir, { recursive: true });
    fs.mkdirSync(path.join(evtDir, 'artifacts', '01'), { recursive: true });
    fs.writeFileSync(path.join(evtDir, 'artifacts', '01', 'a.js'), 'artifact content here');
    fs.writeFileSync(path.join(evtDir, 'result.json'), JSON.stringify({
      id: evtId, goal: 'Disk events goal', status: 'done',
      provider: { kind: 'local', label: 'local', model: 'qwen2.5-coder:7b' },
      plan: { title: 'Disk events plan', steps: [] },
      steps: [], artifacts: [{ step: '01', path: 'a.js', size: 19 }],
      createdAt: '2026-11-23T00:00:00.000Z', finishedAt: '2026-11-23T00:00:02.000Z', dir: evtDir,
    }, null, 2));
    fs.writeFileSync(path.join(evtDir, 'events.jsonl'), [
      JSON.stringify({ t: '2026-11-23T00:00:01.000Z', type: 'status', phase: 'planning', message: 'm' }),
      JSON.stringify({ t: '2026-11-23T00:00:02.000Z', type: 'done' }),
    ].join('\n') + '\n');
    const es = await fetch(`${base}/api/jobs/${evtId}/events`);
    assert.equal(es.status, 200);
    const lines = (await es.text()).split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
    assert.ok(lines.some(e => e.type === 'status' && e.phase === 'planning'));
    assert.ok(lines.some(e => e.type === 'done'));
    // artifacts for disk job
    const evList = await jget(`/api/jobs/${evtId}/artifact`);
    assert.ok(evList.artifacts.some(a => a.files.includes('a.js')));
    const evDl = await (await fetch(`${base}/api/jobs/${evtId}/artifact/download?step=01&file=a.js`)).text();
    assert.equal(evDl, 'artifact content here');

    // requeueStaleJobs (job.mjs): resumes jobs with result.json status running
    const staleId = 'job-stale-job';
    const staleDir = path.join(dataDir, staleId);
    fs.mkdirSync(staleDir, { recursive: true });
    fs.writeFileSync(path.join(staleDir, 'result.json'), JSON.stringify({
      id: staleId, goal: 'Stale job', status: 'running',
      provider: { kind: 'local', label: 'local', model: 'qwen2.5-coder:7b' },
      plan: { title: 'Stale plan', steps: [{ n: 1, title: 'S1' }, { n: 2, title: 'S2' }] },
      steps: [{ n: 1, title: 'S1', ok: true, output: 'prior' }],
      createdAt: '2026-11-23T00:00:00.000Z', finishedAt: null, dir: staleDir,
    }, null, 2));
    const { requeueStaleJobs } = await import('../lib/job.mjs');
    const memJobs = new Map();
    const requeued = requeueStaleJobs({ dataDir, planner: { model: 'deepseek-r1:8b' }, worker: { provider: 'local', model: 'qwen2.5-coder:7b' } }, memJobs, () => {});
    assert.equal(requeued.length, 1);
    assert.equal(requeued[0].resumedFrom, staleId);
    const rj = memJobs.get(requeued[0].id);
    assert.ok(rj);
    assert.equal(rj.state.goal, 'Stale job');
    rj.controller.abort();

    // DELETE the finished job
    const del = await fetch(`${base}/api/jobs/${id}`, { method: 'DELETE' });
    assert.equal(del.status, 200);
    assert.equal((await fetch(`${base}/api/jobs/${id}`)).status, 404);
    assert.equal(fs.existsSync(path.join(dataDir, id)), false);

    // settings
    const st = await fetch(`${base}/api/settings`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workerModel: 'llama2:13b' }) });
    const stj = await st.json();
    assert.equal(stj.ok, true);
    assert.equal(stj.worker, 'llama2:13b');
    const persisted = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(persisted.worker.model, 'llama2:13b');

    // self-heal
    const heal = await (await fetch(`${base}/api/system/self-heal`, { method: 'POST' })).json();
    assert.equal(typeof heal.ok, 'boolean');
    assert.ok(heal.watchdog);

    // planOnly → regenerate → approve → done
    const { id: pid } = await (await fetch(`${base}/api/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ goal: 'Plan only', planOnly: true }) })).json();
    await waitFor(async () => (await jget(`/api/jobs/${pid}`)).status === 'planned');
    const rg = await fetch(`${base}/api/jobs/${pid}/plan/regenerate`, { method: 'POST' });
    assert.equal(rg.status, 200);
    assert.equal((await jget(`/api/jobs/${pid}`)).status, 'planned');
    const a1 = await fetch(`${base}/api/jobs/${pid}/approve`, { method: 'POST' });
    assert.equal(a1.status, 202);
    await waitFor(async () => (await jget(`/api/jobs/${pid}`)).status === 'done');

    // retry an error job
    fake.state.failWorker = true;
    const { id: eid } = await (await fetch(`${base}/api/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ goal: 'Failing goal' }) })).json();
    await waitFor(async () => (await jget(`/api/jobs/${eid}`)).status === 'error');
    fake.state.failWorker = false;
    const r4 = await fetch(`${base}/api/jobs/${eid}/retry`, { method: 'POST' });
    assert.equal(r4.status, 202);
    const { id: rid } = await r4.json();
    assert.notEqual(rid, eid);
    await waitFor(async () => (await jget(`/api/jobs/${rid}`)).status === 'done');

    // GET /api/stats
    const stats = await jget('/api/stats');
    assert.equal(typeof stats.total, 'number');
    assert.ok(stats.byStatus);
    assert.ok(typeof stats.avgDurationMs === 'number');
    assert.ok(typeof stats.artifacts === 'number');

    // Job-avhängigheter (deps): job kör efter att dependencies är done
    const { id: depId } = await (await fetch(`${base}/api/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ goal: 'Dep goal' }) })).json();
    await waitFor(async () => (await jget(`/api/jobs/${depId}`)).status === 'done');
    const { id: depJob } = await (await fetch(`${base}/api/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ goal: 'Dep job 2', deps: [depId] }) })).json();
    await waitFor(async () => (await jget(`/api/jobs/${depJob}`)).status === 'done');
    assert.ok(depId && depJob);

    // Job timeout watchdog: slow planner + jobTimeoutMs → job becomes error
    fake.state.slowPlannerMs = 20000;
    const { id: tjId } = await (await fetch(`${base}/api/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ goal: 'Timeout goal' }) })).json();
    await waitFor(async () => (await jget(`/api/jobs/${tjId}`)).status === 'error', 45000);
    const tst = await jget(`/api/jobs/${tjId}`);
    assert.ok(String(tst.error || '').includes('timed out'), 'error mentions timed out: ' + tst.error);
    fake.state.slowPlannerMs = 0;

    // unknown job → 404
    const nf = await fetch(`${base}/api/jobs/nonexistent`);
    assert.equal(nf.status, 404);
  } finally {
    child.kill();
  }
});
