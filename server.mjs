import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createJob, submit, dequeue, queueStats, pump, queue, listArtifacts, requeueStaleJobs } from './lib/job.mjs';
import { makePlanWithFallback, bestInstalledModel } from './lib/planner.mjs';
import { workerProvider } from './lib/worker.mjs';
import { listModels, hasModel, ollamaUp, anthropicKey } from './lib/providers.mjs';
import { loadConfig } from './lib/config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = process.env.DEEPSEEK_ORCH_CONFIG || path.join(__dirname, 'config.json');
const cfg = loadConfig();
const jobs = new Map();
const serverStart = Date.now();
// Health is polled by the dashboard; cache Ollama lookups to avoid hammering it.
let ollamaCache = { at: 0, up: false, models: [] };
async function cachedOllama() {
  if (Date.now() - ollamaCache.at < 10000) return ollamaCache;
  ollamaCache = { at: Date.now(), up: await ollamaUp(), models: await listModels() };
  return ollamaCache;
}

// Watches Ollama and restarts it if it stops answering (no manual restarts needed).
const ollamaWatchdogState = { failStreak: 0, restarts: 0, lastCheckAt: null, lastOkAt: null, lastRestartAt: null, lastError: null };
async function ollamaWatchdog() {
  ollamaWatchdogState.lastCheckAt = new Date().toISOString();
  try {
    if (await ollamaUp()) {
      ollamaWatchdogState.failStreak = 0;
      ollamaWatchdogState.lastOkAt = ollamaWatchdogState.lastCheckAt;
      ollamaWatchdogState.lastError = null;
      return;
    }
  } catch (err) { ollamaWatchdogState.lastError = err.message; }
  ollamaWatchdogState.failStreak++;
  if (ollamaWatchdogState.failStreak < 2) return;
  ollamaWatchdogState.failStreak = 0;
  try {
    const { spawn } = await import('node:child_process');
    const child = spawn('ollama', ['serve'], {
      detached: true, stdio: 'ignore',
      env: { ...process.env, OLLAMA_MODELS: process.env.OLLAMA_MODELS || 'E:\\ollama' },
    });
    child.unref();
    ollamaWatchdogState.restarts++;
    ollamaWatchdogState.lastRestartAt = new Date().toISOString();
    ollamaCache = { at: 0, up: false, models: [] };
    console.log('[watchdog] restarted ollama serve');
  } catch (err) {
    ollamaWatchdogState.lastError = err.message;
    console.error('[watchdog] restart failed:', err.message);
  }
}
setInterval(() => { ollamaWatchdog().catch(() => {}); }, 30000);

// Requeue jobs that were interrupted by a server restart (result.json status "running").
const requeued = requeueStaleJobs(cfg, jobs, (job) => submit(job, cfg.maxConcurrent));
if (requeued.length) console.log(`requeued ${requeued.length} stale job(s): ${requeued.map(j => j.id).join(', ')}`);

function json(res, code, obj) {
  const body = JSON.stringify(obj, null, 2);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 1_000_000) throw new Error('request body too large');
  }
  return raw ? JSON.parse(raw) : {};
}

function serveStatic(res, rel) {
  const file = path.join(__dirname, 'public', rel === '/' ? 'index.html' : rel);
  if (!file.startsWith(path.join(__dirname, 'public')) || !fs.existsSync(file)) return json(res, 404, { error: 'not found' });
  const ext = path.extname(file);
  const type = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }[ext] || 'application/octet-stream';
  res.writeHead(200, { 'content-type': type });
  fs.createReadStream(file).pipe(res);
}

// Models that are actually installed in Ollama – what health/models endpoints may offer.
function availableModels(models) {
  const pick = (arr) => (Array.isArray(arr) ? arr : []).filter(m => hasModel(models, m));
  return { planner: pick(cfg.modelsAvailable?.planner), worker: pick(cfg.modelsAvailable?.worker) };
}

function jobCfgWithOverrides(cfg, body) { let out = cfg;
  if (typeof body.plannerModel === 'string' && cfg.modelsAvailable?.planner?.includes(body.plannerModel)) {
    out = { ...out, planner: { ...out.planner, model: body.plannerModel } };
  }
  if (typeof body.workerModel === 'string' && cfg.modelsAvailable?.worker?.includes(body.workerModel)) {
    out = { ...out, worker: { ...out.worker, model: body.workerModel } };
  }
  return out;
}

function jobSummary(job) {
  const s = job.state;
  return {
    id: s.id, dir: s.dir, status: s.status, planOnly: s.planOnly,
    goal: s.goal, planTitle: s.plan?.title || null,
    steps: s.steps.length, artifacts: s.artifacts?.length || 0, degraded: s.degraded, provider: s.provider,
    finalReview: s.finalReview ? { ok: s.finalReview.ok, issues: s.finalReview.issues } : null,
    error: s.error || null, createdAt: s.createdAt, startedAt: s.startedAt, finishedAt: s.finishedAt,
  };
}

function diskState(id) {
  const p = path.join(cfg.dataDir, id, 'result.json');
  const jp = path.join(cfg.dataDir, id, 'job.json');
  let r = null;
  if (fs.existsSync(p)) { try { r = JSON.parse(fs.readFileSync(p, 'utf8')); } catch {} }
  if (!r && fs.existsSync(jp)) { try { r = JSON.parse(fs.readFileSync(jp, 'utf8')); } catch {} }
  if (!r) return null;
  try {
    return {
      id: r.id || id, dir: path.join(cfg.dataDir, id), status: r.status || 'queued',
      planOnly: !!r.planOnly, goal: r.goal || '', planTitle: r.plan?.title || null,
      steps: Array.isArray(r.steps) ? r.steps.length : 0, artifacts: Array.isArray(r.artifacts) ? r.artifacts.length : 0, degraded: !!r.degraded,
      provider: r.provider || null, error: r.error || null, finalReview: r.finalReview || null,
      createdAt: r.createdAt || null, startedAt: r.startedAt || null, finishedAt: r.finishedAt || null,
    };
  } catch { return null; }
}

function depsReady(job) {
  const deps = job.state.deps || [];
  if (!deps.length) return true;
  return deps.every(id => {
    const dep = jobs.get(id);
    if (dep) return dep.state?.status === 'done';
    const d = diskState(id);
    return !!d && d.status === 'done';
  });
}
// Watcher: re-pump the queue when something with deps becomes ready.
setInterval(() => { if (queue.some(j => depsReady(j))) pump(); }, 1000);
// Job timeout watchdog (jobTimeoutMs = 0 disables): mark stale "running" jobs as error.
if (cfg.jobTimeoutMs > 0) {
  setInterval(() => {
    for (const job of jobs.values()) {
      if (job.state.status !== 'running' || !job.state.startedAt) continue;
      const started = new Date(job.state.startedAt).getTime();
      if (Date.now() - started > cfg.jobTimeoutMs) {
        const msg = `Job timed out after ${Math.round(cfg.jobTimeoutMs / 60000)} min without completion.`;
        job.state.timedOut = msg;
        try { job.controller.abort(); } catch {}
        job.finish('error', { error: msg });
      }
    }
  }, 30000);
}

function serveArtifact(res, job, rel) {
  const target = path.resolve(job.dir, 'artifacts', rel);
  if (!target.startsWith(path.join(job.dir, 'artifacts'))) return json(res, 403, { error: 'access denied' });
  if (!fs.existsSync(target)) return json(res, 404, { error: 'artifact not found' });
  const ext = path.extname(target).toLowerCase();
  const type = { '.js': 'application/javascript', '.mjs': 'application/javascript', '.cjs': 'application/javascript', '.ts': 'application/typescript', '.json': 'application/json', '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.py': 'text/x-python', '.sh': 'text/x-shellscript', '.yaml': 'text/yaml', '.yml': 'text/yaml', '.toml': 'text/plain', '.xml': 'text/xml', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon', '.pdf': 'application/pdf', '.zip': 'application/zip', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.wasm': 'application/wasm' }[ext] || 'application/octet-stream';
  const body = fs.readFileSync(target);
  res.writeHead(200, { 'content-type': type, 'content-length': body.length });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (req.method === 'GET' && url.pathname === '/api/health') {
      const cached = await cachedOllama();
      const up = cached.up;
      const models = up ? cached.models : [];
      const provider = workerProvider(cfg);
      const modelsAvailable = availableModels(models);
      const architectModel = bestInstalledModel(models, cfg);
      return json(res, 200, {
        ok: up && hasModel(models, cfg.planner.model) && (provider.kind === 'claude' || hasModel(models, cfg.worker.model)),
        ollama: { up, base: process.env.OLLAMA_BASE || 'http://127.0.0.1:11434' },
        planner: { model: cfg.planner.model, installed: hasModel(models, cfg.planner.model) },
        architect: { model: architectModel, installed: hasModel(models, architectModel) },
        worker: {
          provider: provider.kind,
          model: provider.model,
          installed: provider.kind === 'claude' ? !!anthropicKey() : hasModel(models, cfg.worker.model),
          claudeReady: !!anthropicKey(),
        },
        modelsInstalled: models,
        modelsAvailable: modelsAvailable,
        maxFixRounds: cfg.maxFixRounds,
        maxConcurrent: cfg.maxConcurrent,
        jobTimeoutMs: cfg.jobTimeoutMs,
        dataDir: cfg.dataDir,
        version: '2.6.1',
        jobs: jobs.size,
        uptimeMs: Date.now() - serverStart,
        queue: queueStats(),
        watchdog: { ...ollamaWatchdogState, intervalMs: 30000 },
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/stats') {
      const mem = [...jobs.values()].map(jobSummary);
      const disk = fs.existsSync(cfg.dataDir)
        ? fs.readdirSync(cfg.dataDir, { withFileTypes: true })
            .filter(d => d.isDirectory() && !jobs.has(d.name))
            .map(d => diskState(d.name))
            .filter(Boolean)
        : [];
      const all = [...mem, ...disk];
      const byStatus = {};
      for (const j of all) byStatus[j.status] = (byStatus[j.status] || 0) + 1;
      const durations = all.filter(j => j.createdAt && j.finishedAt).map(j => new Date(j.finishedAt) - new Date(j.createdAt));
      return json(res, 200, {
        total: all.length,
        byStatus,
        avgDurationMs: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : 0,
        artifacts: mem.reduce((n, j) => n + (j.artifacts || 0), 0),
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/jobs') {
      const mem = [...jobs.values()].map(jobSummary);
      const disk = fs.existsSync(cfg.dataDir)
        ? fs.readdirSync(cfg.dataDir, { withFileTypes: true })
            .filter(d => d.isDirectory() && !jobs.has(d.name))
            .map(d => diskState(d.name))
            .filter(Boolean)
        : [];
      const all = [...mem, ...disk].sort((a, b) => new Date(b.createdAt || b.finishedAt || 0) - new Date(a.createdAt || a.finishedAt || 0));
      return json(res, 200, { jobs: all });
    }

    if (req.method === 'POST' && url.pathname === '/api/jobs') {
      const body = await readBody(req);
      const goal = String(body.goal || '').trim();
      if (goal.length < 4) return json(res, 400, { error: 'goal is too short' });
      const deps = Array.isArray(body.deps) ? body.deps.map(d => String(d)).filter(Boolean) : [];
      const job = createJob({ goal, cfg: jobCfgWithOverrides(cfg, body), planOnly: !!body.planOnly, deps });
      job.canRun = () => depsReady(job);
      jobs.set(job.id, job);
      submit(job, cfg.maxConcurrent);
      return json(res, 202, { id: job.id, dir: job.dir, planOnly: job.state.planOnly, deps });
    }

    const mEvents = url.pathname.match(/^\/api\/jobs\/([\w.-]+)\/events$/);
    const mArtifact = url.pathname.match(/^\/api\/jobs\/([\w.-]+)\/artifact$/);
    const mDownload = url.pathname.match(/^\/api\/jobs\/([\w.-]+)\/artifact\/download$/);
    const mAction = url.pathname.match(/^\/api\/jobs\/([\w.-]+)\/(cancel|approve|retry)$/);
    const mState = url.pathname.match(/^\/api\/jobs\/([\w.-]+)$/);
    const mLog = url.pathname.match(/^\/api\/jobs\/([\w.-]+)\/events-log$/);
    const mRevise = url.pathname.match(/^\/api\/jobs\/([\w.-]+)\/revise$/);
    if (mRevise) {
      if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
      const body = await readBody(req);
      const corrections = String(body.corrections || '').trim();
      if (!corrections) return json(res, 400, { error: 'corrections required' });
      const job = jobs.get(mRevise[1]);
      const rp = path.join(cfg.dataDir, mRevise[1], 'result.json');
      let prior = null;
      if (job) prior = { goal: job.state.goal, plan: job.state.plan };
      else { try { prior = JSON.parse(fs.readFileSync(rp, 'utf8')); } catch {} }
      if (!prior) return json(res, 404, { error: 'unknown job' });
      const goal = `${prior.goal || ''}\n\nKORREKTIONER FRÅN ANVÄNDAREN (implementera försiktigt utan att bryta det som redan fungerar):\n${corrections}`;
      const nj = createJob({ goal, cfg });
      jobs.set(nj.id, nj);
      submit(nj, cfg.maxConcurrent);
      return json(res, 202, { ok: true, id: nj.id, dir: nj.dir, revisedFrom: mRevise[1] });
    }

    const mRegen = url.pathname.match(/^\/api\/jobs\/([\w.-]+)\/plan\/regenerate$/);

    if (mEvents) {
      const job = jobs.get(mEvents[1]);
      if (!job) {
        // Disk-jobb (ej i memory): streama events.jsonl.
        const file = path.join(cfg.dataDir, mEvents[1], 'events.jsonl');
        if (fs.existsSync(file)) {
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
          });
          const send = (ev) => { try { res.write(`data: ${JSON.stringify(ev)}\n\n`); } catch {} };
          try {
            const text = fs.readFileSync(file, 'utf8');
            for (const line of text.split('\n').filter(l => l.trim())) {
              try { send(JSON.parse(line)); } catch {}
            }
          } catch {}
          res.end();
          return;
        }
        return json(res, 404, { error: 'unknown job' });
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      const send = (ev) => { try { res.write(`data: ${JSON.stringify(ev)}\n\n`); } catch {} };
      send({ type: 'snapshot', state: job.state });
      const off = job.emitter.on(send);
      const keep = setInterval(() => { try { res.write(': keep-alive\n\n'); } catch {} }, 15000);
      req.on('close', () => { off(); clearInterval(keep); });
      return;
    }

    if (mArtifact) {
      const job = jobs.get(mArtifact[1]);
      const dir = job ? job.dir : path.join(cfg.dataDir, mArtifact[1]);
      if (!fs.existsSync(dir)) return json(res, 404, { error: 'unknown job' });
      return json(res, 200, listArtifacts(dir));
    }

    if (mDownload) {
      const job = jobs.get(mDownload[1]);
      const dir = job ? job.dir : path.join(cfg.dataDir, mDownload[1]);
      if (!fs.existsSync(dir)) return json(res, 404, { error: 'unknown job' });
      const params = new URLSearchParams(url.search.slice(1));
      const step = params.get('step') || '';
      const file = (params.get('file') || '').replace(/^\/+/, '');
      if (!step || !file) return json(res, 400, { error: 'step and file parameters required' });
      return serveArtifact(res, { dir }, `${step}/${file}`);
    }

    if (mAction) {
      const job = jobs.get(mAction[1]);
      const act = mAction[2];
      if (act === 'cancel') {
        if (!job) {
          const disk = diskState(mAction[1]);
          if (!disk) return json(res, 404, { error: 'unknown job' });
          if (['done', 'error', 'cancelled'].includes(disk.status)) return json(res, 400, { error: 'job already finished', job: disk });
          const rp = path.join(cfg.dataDir, mAction[1], 'result.json');
          const r = fs.existsSync(rp) ? JSON.parse(fs.readFileSync(rp, 'utf8')) : { id: disk.id, goal: disk.goal, status: disk.status, createdAt: disk.createdAt, startedAt: disk.startedAt, plan: null, steps: [], artifacts: [] };
          r.status = 'cancelled'; r.finishedAt = new Date().toISOString(); r.error = 'Cancelled by user';
          fs.mkdirSync(path.dirname(rp), { recursive: true });
          fs.writeFileSync(rp, JSON.stringify(r, null, 2));
          return json(res, 200, { ok: true, job: { ...disk, status: 'cancelled', error: r.error, finishedAt: r.finishedAt } });
        }
        if (['done', 'error', 'cancelled'].includes(job.state.status)) return json(res, 400, { error: 'job already finished', job: jobSummary(job) });
        if (dequeue(job)) {
          job.finish('cancelled');
          return json(res, 200, { ok: true, job: jobSummary(job) });
        }
        job.controller.abort();
        return json(res, 200, { ok: true, job: jobSummary(job) });
      }
      if (act === 'approve') {
        let target = job;
        if (!target) {
          const rp = path.join(cfg.dataDir, mAction[1], 'result.json');
          const jp = path.join(cfg.dataDir, mAction[1], 'job.json');
          let r = null;
          if (fs.existsSync(rp)) { try { r = JSON.parse(fs.readFileSync(rp, 'utf8')); } catch {} }
          if (!r && fs.existsSync(jp)) { try { r = JSON.parse(fs.readFileSync(jp, 'utf8')); } catch {} }
          if (!r) return json(res, 404, { error: 'unknown job' });
          if (!(r.planOnly && r.status === 'planned' && r.plan)) return json(res, 400, { error: 'job has no approved plan to run', job: diskState(mAction[1]) || { id: mAction[1] } });
          target = createJob({ goal: r.goal, cfg, planOnly: true });
          target.id = r.id || mAction[1];
          target.dir = path.join(cfg.dataDir, target.id);
          target.state.id = target.id; target.state.dir = target.dir;
          target.state.plan = r.plan; target.state.planOnly = true; target.state.status = 'planned';
          target.state.createdAt = r.createdAt || target.state.createdAt;
          target.state.degraded = !!r.degraded;
          jobs.set(target.id, target);
        }
        if (target.state.planOnly && target.state.status === 'planned') {
          target.approved = true;
          target.state.status = 'queued';
          submit(target, cfg.maxConcurrent);
          return json(res, 202, { ok: true, id: target.id, dir: target.dir, status: target.state.status });
        }
        return json(res, 400, { error: 'job has no approved plan to run', job: jobSummary(target) });
      }
      if (act === 'retry') {
        if (job) {
          if (job.state.status !== 'error') return json(res, 400, { error: 'only failed jobs can be retried', job: jobSummary(job) });
          const priorCompleted = job.state.steps.map(s => ({ n: s.n, title: s.title, output: s.output || '' }));
          const nj = createJob({ goal: job.state.goal, cfg, priorCompleted });
          jobs.set(nj.id, nj);
          submit(nj, cfg.maxConcurrent);
          return json(res, 202, { ok: true, id: nj.id, dir: nj.dir, resumedFrom: job.id, skippedSteps: priorCompleted.length });
        }
        // Disk-only job (not in memory): resume from result.json.
        const rp = path.join(cfg.dataDir, mAction[1], 'result.json');
        if (!fs.existsSync(rp)) return json(res, 404, { error: 'unknown job' });
        try {
          const r = JSON.parse(fs.readFileSync(rp, 'utf8'));
          if (r.status !== 'error') return json(res, 400, { error: 'only failed jobs can be retried', job: diskState(mAction[1]) });
          const priorCompleted = Array.isArray(r.steps) ? r.steps.map(s => ({ n: s.n, title: s.title, output: s.output || '' })) : [];
          const nj = createJob({ goal: r.goal, cfg, priorCompleted });
          jobs.set(nj.id, nj);
          submit(nj, cfg.maxConcurrent);
          return json(res, 202, { ok: true, id: nj.id, dir: nj.dir, resumedFrom: mAction[1], skippedSteps: priorCompleted.length });
        } catch { return json(res, 404, { error: 'unknown job' }); }
      }
    }

    if (mRegen) {
      if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
      const job = jobs.get(mRegen[1]);
      if (!job) return json(res, 404, { error: 'unknown job' });
      if (!(job.state.planOnly && job.state.status === 'planned')) {
        return json(res, 400, { error: 'only planned (planOnly) jobs can regenerate the plan', job: jobSummary(job) });
      }
      try {
        const { plan, degraded, raw } = await makePlanWithFallback(job.state.goal, job.cfg, job.controller.signal);
        job.state.plan = plan;
        job.state.degraded = degraded;
        fs.writeFileSync(path.join(job.dir, 'plan.json'), JSON.stringify({ plan, degraded, raw: String(raw || '').slice(0, 4000) }, null, 2));
        job.push({ type: 'plan', plan, degraded });
        if (degraded) job.push({ type: 'plan_degraded', message: 'Planner output was unusable; fallback plan in effect.' });
        return json(res, 200, { ok: true, job: jobSummary(job) });
      } catch (err) {
        return json(res, 500, { error: err.message });
      }
    }

    const mPlanDl = url.pathname.match(/^\/api\/jobs\/([\w.-]+)\/plan\/download$/);
    if (mPlanDl) {
      if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' });
      const p = path.join(cfg.dataDir, mPlanDl[1], 'plan.json');
      let plan = null;
      try { plan = JSON.parse(fs.readFileSync(p, 'utf8')); } catch {}
      if (!plan) {
        const job = jobs.get(mPlanDl[1]);
        if (job && job.state.plan) plan = { plan: job.state.plan, degraded: job.state.degraded };
      }
      if (!plan) return json(res, 404, { error: 'plan not found' });
      return json(res, 200, plan);
    }

    const mResult = url.pathname.match(/^\/api\/jobs\/([\w.-]+)\/result$/);
    if (mResult) {
      if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' });
      const p = path.join(cfg.dataDir, mResult[1], 'result.json');
      if (!fs.existsSync(p)) return json(res, 404, { error: 'unknown job' });
      let result = null;
      try { result = JSON.parse(fs.readFileSync(p, 'utf8')); } catch {}
      if (!result) return json(res, 404, { error: 'unknown job' });
      return json(res, 200, result);
    }

    if (mLog) {
      if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' });
      const file = path.join(cfg.dataDir, mLog[1], 'events.jsonl');
      let events = [];
      try { events = fs.readFileSync(file, 'utf8').split('\n').filter(l => l.trim()).map(l => JSON.parse(l)); } catch {}
      return json(res, 200, events);
    }

    if (mState) {
      const job = jobs.get(mState[1]);
      if (req.method === 'DELETE') {
        if (job) {
          jobs.delete(job.id);
          try { fs.rmSync(job.dir, { recursive: true, force: true }); } catch {}
          return json(res, 200, { ok: true, id: job.id });
        }
        const dir = path.join(cfg.dataDir, mState[1]);
        if (fs.existsSync(dir)) {
          try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
          return json(res, 200, { ok: true, id: mState[1] });
        }
        return json(res, 404, { error: 'unknown job' });
      }
      if (job) return json(res, 200, job.state);
      const d = diskState(mState[1]);
      if (d) return json(res, 200, d);
      return json(res, 404, { error: 'unknown job' });
    }

    if (req.method === 'POST' && url.pathname === '/api/settings') {
      const body = await readBody(req);
      const out = { ok: true, planner: cfg.planner.model, worker: cfg.worker.model };
      if (typeof body.plannerModel === 'string' && cfg.modelsAvailable?.planner?.includes(body.plannerModel)) {
        cfg.planner.model = body.plannerModel;
        out.planner = body.plannerModel;
      }
      if (typeof body.workerModel === 'string' && cfg.modelsAvailable?.worker?.includes(body.workerModel)) {
        cfg.worker.model = body.workerModel;
        out.worker = body.workerModel;
      }
      if (body.plannerModel !== undefined || body.workerModel !== undefined) {
        try { fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2)); } catch {}
      }
      return json(res, 200, out);
    }

    if (req.method === 'POST' && url.pathname === '/api/system/self-heal') {
      let up = false;
      try { up = await ollamaUp(); } catch {}
      if (!up) {
        try {
          const { spawn } = await import('node:child_process');
          const child = spawn('ollama', ['serve'], {
            detached: true, stdio: 'ignore',
            env: { ...process.env, OLLAMA_MODELS: process.env.OLLAMA_MODELS || 'E:\\ollama' },
          });
          child.unref();
          ollamaWatchdogState.restarts++;
          ollamaWatchdogState.lastRestartAt = new Date().toISOString();
          ollamaCache = { at: 0, up: false, models: [] };
        } catch (err) { return json(res, 500, { ok: false, error: err.message, watchdog: ollamaWatchdogState }); }
        await new Promise(r => setTimeout(r, 5000));
        try { up = await ollamaUp(); } catch {}
      }
      ollamaCache = { at: 0, up: false, models: [] };
      return json(res, 200, { ok: up, ollama: { up }, watchdog: ollamaWatchdogState });
    }

    if (req.method === 'GET' && url.pathname === '/api/export') {
      const mem = [...jobs.values()].map(jobSummary);
      const disk = fs.existsSync(cfg.dataDir)
        ? fs.readdirSync(cfg.dataDir, { withFileTypes: true })
            .filter(d => d.isDirectory() && !jobs.has(d.name)).map(d => diskState(d.name)).filter(Boolean)
        : [];
      return json(res, 200, { app: 'Mr Mega Mind AI', version: '2.6.1', exportedAt: new Date().toISOString(), config: cfg, jobs: [...mem, ...disk] });
    }

    if (req.method === 'GET' && url.pathname === '/api/docs') {
      return json(res, 200, {
        app: 'Mr Mega Mind AI', version: '2.6.1',
        endpoints: [
          ['GET', '/api/health'], ['GET', '/api/docs'], ['GET', '/api/export'], ['GET', '/api/models'],
          ['POST', '/api/settings'], ['POST', '/api/system/self-heal'], ['POST', '/api/jobs'], ['GET', '/api/jobs'],
          ['GET', '/api/stats'], ['DELETE', '/api/jobs/<id>'], ['GET', '/api/jobs/<id>'],
          ['GET', '/api/jobs/<id>/result'], ['GET', '/api/jobs/<id>/events'],
          ['GET', '/api/jobs/<id>/events-log'], ['GET', '/api/jobs/<id>/artifact'],
          ['GET', '/api/jobs/<id>/artifact/download'], ['GET', '/api/jobs/<id>/plan/download'],
          ['POST', '/api/jobs/<id>/cancel'], ['POST', '/api/jobs/<id>/approve'],
          ['POST', '/api/jobs/<id>/retry'], ['POST', '/api/jobs/<id>/revise'],
          ['POST', '/api/jobs/<id>/plan/regenerate'],
        ].map(([method, path]) => ({ method, path })),
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/models') {
      const { planner, worker } = await availableModels((await cachedOllama()).models);
      return json(res, 200, {
        planner: (planner.length ? planner : [cfg.planner.model]).map(m => ({ model: m })),
        worker: (worker.length ? worker : [cfg.worker.model]).map(m => ({ model: m })),
      });
    }

    if (req.method === 'GET') return serveStatic(res, url.pathname);
    return json(res, 405, { error: 'method not allowed' });
  } catch (err) {
    return json(res, 500, { error: err.message });
  }
});

server.on('error', (err) => { console.error(`Server error: ${err.message}`); process.exit(1); });
process.on('SIGINT', () => { try { server.close(); } catch {} process.exit(0); });

server.listen(cfg.port, cfg.host || '127.0.0.1', async () => {
  const up = (await cachedOllama()).up;
  const addr = server.address();
  console.log(`Mr Mega Mind AI on http://${cfg.host || '127.0.0.1'}:${addr && typeof addr === 'object' ? addr.port : cfg.port}`);
  console.log(`  planner: ${cfg.planner.model}`);
  const p = workerProvider(cfg);
  console.log(`  worker : ${p.model} (${p.kind}${p.kind === 'local' ? ', free/local' : ', Anthropic API'})`);
  console.log(`  ollama : ${up ? 'reachable' : 'NOT reachable - start it with: ollama serve'}`);
  if (!up) console.log('  warning: no model can run until Ollama is up');
});
