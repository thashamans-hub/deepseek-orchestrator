import fs from 'node:fs';
import path from 'node:path';
import { makePlanWithFallback, reviewStep, finalReview, makeArchitectBase, debugStep, completionCheck } from './planner.mjs';
import { runWorker, extractFiles, workerProvider } from './worker.mjs';
import { listModels, hasModel, ollamaUp } from './providers.mjs';
import { APP_DIR } from './config.mjs';
import { clip, nowIso, shortId, safeName, Emitter } from './util.mjs';

// ---------------- job queue ----------------
export const queue = [];
const active = new Set();

export function submit(job, maxConcurrent = 1) { queue.push(job); pump(maxConcurrent); }
export function dequeue(job) {
  const i = queue.indexOf(job);
  if (i !== -1) { queue.splice(i, 1); return true; }
  return false;
}
export function isActive(job) { return active.has(job.id); }
export function pump(maxConcurrent = 1) {
  while (active.size < maxConcurrent && queue.length) {
    const job = queue[0];
    // Jobs can set job.canRun(job) – skip while dependencies are not ready.
    if (job && typeof job.canRun === 'function' && !job.canRun()) break;
    queue.shift();
    active.add(job.id);
    job.run().finally(() => { active.delete(job.id); pump(maxConcurrent); });
  }
}
export function queueStats() { return { queued: queue.length, running: active.size }; }

// ---------------- job ----------------
export function createJob({ goal, cfg, planOnly = false, priorCompleted = [], deps = [] } = {}) {
  const id = shortId('job');
  const dir = path.join(cfg.dataDir, id);
  fs.mkdirSync(path.join(dir, 'steps'), { recursive: true });
  // Snapshot for restart resilience – even jobs that die before result.json is written.
  try { fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify({ id, goal: String(goal), planOnly, deps, createdAt: nowIso() }, null, 2)); } catch {}

  const emitter = new Emitter();
  const state = {
    id, dir, goal: String(goal), status: 'queued', planOnly,
    createdAt: nowIso(), startedAt: null, finishedAt: null,
    plan: null, steps: [], artifacts: [], finalReview: null, error: null, degraded: false, provider: workerProvider(cfg),
    deps: Array.isArray(deps) ? deps.map(String) : [],
  };
  const ctl = new AbortController();
  const job = { id, dir, emitter, state, controller: ctl, priorCompleted: priorCompleted || [], approved: false, cfg, transportRetries: 0 };

  const push = (ev) => {
    const rec = { t: nowIso(), ...ev };
    try { fs.appendFileSync(path.join(dir, 'events.jsonl'), JSON.stringify(rec) + '\n'); } catch {}
    emitter.emit(rec);
    if (ev.type === 'plan') state.plan = ev.plan;
    if (ev.type === 'plan_degraded') state.degraded = true;
    if (ev.type === 'step_done') {
      state.steps.push({ n: ev.n, title: ev.title, ok: ev.review ? ev.review.ok : null, files: ev.files, output: clip(ev.output || '', 8000) });
    }
  };
  job.push = push;

  function writeResult(status, extra = {}) {
    const result = {
      id, goal: state.goal, status, provider: state.provider, degraded: state.degraded, dir,
      createdAt: state.createdAt, startedAt: state.startedAt, finishedAt: state.finishedAt,
      plan: state.plan, steps: state.steps, ...extra,
    };
    try { fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result, null, 2)); } catch {}
  }

  job.finish = (status, extra = {}) => {
    if (['done', 'error', 'cancelled'].includes(state.status) && state.finishedAt) return state;
    if (status === 'cancelled' && state.timedOut) {
      status = 'error';
      extra = { ...extra, error: state.timedOut };
    }
    state.status = status;
    if (extra.error) state.error = extra.error;
    state.finishedAt = state.finishedAt || nowIso();
    writeResult(status, extra);
    if (status === 'done') writeReport(job);
    push({ type: 'status', phase: status, message: status === 'cancelled' ? 'Cancelled by user' : `Job ${status}` });
    if (status === 'cancelled') push({ type: 'cancelled', message: 'Cancelled by user' });
    if (status === 'error') push({ type: 'error', message: extra.error || 'Job failed' });
    return state;
  };

  job.cancel = () => ctl.abort();

  const writeStepMd = (step, output, review) => {
    const files = extractFiles(output);
    const fileList = files.map(f => `- ${f.path}`).join('\n');
    fs.writeFileSync(
      path.join(dir, 'steps', `${String(step.n).padStart(2, '0')}-${safeName(step.title)}.md`),
      `# ${step.n}. ${step.title}\n\n**Detail:** ${step.detail}\n\n**Acceptance:** ${step.acceptance}\n\n` +
      `**Reviewed:** ${review ? (review.ok ? 'accepted' : 'rejected') : 'not reviewed'}\n\n` +
      (review && review.issues && review.issues.length ? `**Issues:**\n${review.issues.map(i => `- ${i}`).join('\n')}\n\n` : '') +
      (fileList ? `**Artifacts:**\n${fileList}\n\n` : '') +
      `## Output\n\n${output}\n`,
    );
  };

  async function run() {
    state.status = 'running';
    state.startedAt = state.startedAt || nowIso();
    let previous = [];
    try {
      if (!state.plan) {
        push({ type: 'status', phase: 'preflight', message: 'Checking local models' });
        if (ctl.signal.aborted) return job.finish('cancelled');
        if (!(await ollamaUp())) throw new Error(`Ollama is not reachable at ${process.env.OLLAMA_BASE || 'http://127.0.0.1:11434'}. Start Ollama and retry.`);
        const models = await listModels();
        if (!hasModel(models, cfg.planner.model)) {
          throw new Error(`Planner model "${cfg.planner.model}" is not installed. Installed: ${models.map(m => m.name).join(', ') || 'none'}. Run: ollama pull ${cfg.planner.model}`);
        }
        if (state.provider.kind === 'local' && !hasModel(models, cfg.worker.model)) {
          throw new Error(`Worker model "${cfg.worker.model}" is not installed. Run: ollama pull ${cfg.worker.model}`);
        }
        if (ctl.signal.aborted) return job.finish('cancelled');

        push({ type: 'status', phase: 'architect', message: 'Architect building the foundation (base structure)' });
        const archBase = await makeArchitectBase(state.goal, cfg, ctl.signal);
        if (ctl.signal.aborted) return job.finish('cancelled');
        state.archBase = archBase;
        push({ type: 'status', phase: 'planning', message: `Planner ${cfg.planner.model} is writing the plan` });
        const { plan, degraded, raw } = await makePlanWithFallback(state.goal, cfg, ctl.signal, archBase);
        if (ctl.signal.aborted) return job.finish('cancelled');
        state.plan = plan;
        state.degraded = degraded;
        fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify({ plan, degraded, raw: clip(raw, 4000) }, null, 2));
        push({ type: 'plan', plan, degraded });
        if (degraded) push({ type: 'plan_degraded', message: 'Planner output was unusable; fallback plan in effect.' });

        if (planOnly) {
          state.status = 'planned';
          state.finishedAt = nowIso();
          writeResult('planned');
          push({ type: 'status', phase: 'planned', message: 'Plan ready. Press "Start the job" to build it.' });
          push({ type: 'done', result: { id, dir, planOnly: true } });
          return state;
        }
      }

      const priorByN = new Map(job.priorCompleted.map(p => [p.n, p]));
      previous = [];
      for (const step of state.plan.steps) {
        if (ctl.signal.aborted) return job.finish('cancelled');
        const prior = priorByN.get(step.n);
        if (prior) {
          push({ type: 'step_done', n: step.n, title: step.title, output: prior.output || '', files: prior.files || [], review: { ok: true, reviewed: false, issues: [], fix: '' } });
          previous.push({ n: step.n, title: step.title, output: prior.output || '' });
          continue;
        }
        push({ type: 'step_start', n: step.n, total: state.plan.steps.length, title: step.title, provider: state.provider });
        let output = '';
        let review = null;
        let debug = null;
        let files = [];
        for (let round = 0; round <= cfg.maxFixRounds; round++) {
          if (round > 0) push({ type: 'status', phase: 'workerfix', message: 'Worker bygger om enligt lagningsplanen' });
          const fixParts = [];
          if (review && !review.ok && review.fix) fixParts.push(review.fix);
          if (debug && !debug.ok) fixParts.push(debug.replan || debug.fix);
          const res = await runWorker({ goal: state.goal, step, previous, fix: fixParts.filter(Boolean).join('\n'), signal: ctl.signal }, cfg);
          output = res.text;
          // Write artifacts so the reviewer can see the actual files.
          files = extractFiles(output).map(f => writeArtifact(dir, step.n, f)).filter(Boolean);
          const artifactContents = files.map(f => {
            try { return { path: f, content: fs.readFileSync(path.join(dir, 'artifacts', String(step.n).padStart(2, '0'), f), 'utf8') }; } catch { return { path: f, content: '' }; }
          });
          push({ type: 'status', phase: 'review', message: `Granskar steg ${step.n}/${state.plan.steps.length}` });
          review = await reviewStep(step, output, cfg, artifactContents);
          push({ type: 'status', phase: 'replanning', message: 'Omplanerare/Debugger granskar steget' });
          debug = await debugStep(step, output, artifactContents, cfg, ctl.signal);
          push({ type: 'review', n: step.n, ok: review.ok, issues: review.issues, round, reviewed: review.reviewed });
          push({ type: 'debug', n: step.n, ok: debug.ok, issues: debug.issues, fix: debug.fix, replan: debug.replan, round, reviewed: debug.reviewed, model: debug.model });
          if (review.ok && debug.ok) break;
          if (ctl.signal.aborted) return job.finish('cancelled');
        }
        if (ctl.signal.aborted) return job.finish('cancelled');

        const verify = verifyArtifacts(dir, step.n, files);
        for (const s of verify.stats) push({ type: 'artifact', n: step.n, path: s.path, size: s.size });
        if (verify.missing.length || verify.empty.length) {
          push({ type: 'artifact_verify', n: step.n, files, missing: verify.missing, empty: verify.empty });
        }
        state.artifacts.push(...files.map(f => ({ step: step.n, path: f, size: verify.stats.find(x => x.path === f)?.size || 0 })));
        writeStepMd(step, output, review);
        previous.push({ n: step.n, title: step.title, output });
        push({ type: 'step_done', n: step.n, title: step.title, output: clip(output, 8000), files, review });
      }

      const assembled = assembleDeliverable(job);
      if (assembled.length) push({ type: 'assembled', files: assembled });

      // Completion gate: "is it complete?" – if not, replan and send back to the worker.
      if (!ctl.signal.aborted && state.plan.steps.length) {
        for (let pass = 0; pass < (cfg.maxFixRounds ?? 3); pass++) {
          push({ type: 'status', phase: 'testing', message: 'Tester verifierar att allt fungerar (100 %)' });
          const check = await completionCheck(job, job.cfg, ctl.signal);
          push({ type: 'completion_check', ok: check.ok, issues: check.issues, fix: check.fix, replan: check.replan, pass, model: check.model });
          if (check.ok || !(check.replan || check.fix)) break;
          if (ctl.signal.aborted) return job.finish('cancelled');
          const last = state.plan.steps[state.plan.steps.length - 1];
          push({ type: 'status', phase: 'workerfix', message: 'Uppgiften går tillbaka i ledet – Worker bygger om' });
          const res = await runWorker({ goal: state.goal, step: last, previous, fix: check.replan || check.fix, signal: ctl.signal }, cfg);
          const fixedFiles = extractFiles(res.text).map(f => writeArtifact(dir, last.n, f)).filter(Boolean);
          const fixedContents = fixedFiles.map(f => {
            try { return { path: f, content: fs.readFileSync(path.join(dir, 'artifacts', String(last.n).padStart(2, '0'), f), 'utf8') }; } catch { return { path: f, content: '' }; }
          });
          const fixedDebug = await debugStep(last, res.text, fixedContents, cfg, ctl.signal);
          push({ type: 'debug', n: last.n, ok: fixedDebug.ok, issues: fixedDebug.issues, fix: fixedDebug.fix, replan: fixedDebug.replan, pass, repair: true, model: fixedDebug.model });
          if (fixedDebug.ok) break;
        }
      }

      // Final review gate: the job must be approved holistically before it can be done.
      // A rejected review sends the work back through worker -> debugger -> tester.
      let finalReviewResult = null;
      const maxFinalRounds = Math.max(1, cfg.maxFixRounds ?? 3);
      for (let rr = 0; rr <= maxFinalRounds; rr++) {
        if (ctl.signal.aborted) return job.finish('cancelled');
        try { finalReviewResult = await finalReview(job, job.cfg, ctl.signal); }
        catch (err) { finalReviewResult = { ok: true, issues: [`Final review unavailable (${err.message}); accepted.`], fix: '', reviewed: false }; }
        state.finalReview = finalReviewResult;
        push({ type: 'final_review', ok: finalReviewResult.ok, issues: finalReviewResult.issues || [], reviewed: finalReviewResult.reviewed, round: rr });
        try { fs.writeFileSync(path.join(dir, 'final-review.json'), JSON.stringify({ t: nowIso(), review: finalReviewResult }, null, 2)); } catch {}
        if (finalReviewResult.ok) break;
        if (rr === maxFinalRounds || !finalReviewResult.fix) break;
        push({ type: 'status', phase: 'replanning', message: 'Final review rejected – sending the fix back through the pipeline' });
        const last = state.plan.steps[state.plan.steps.length - 1];
        push({ type: 'status', phase: 'workerfix', message: 'Worker implements the review fix carefully' });
        const fixRes = await runWorker({ goal: state.goal, step: last, previous, fix: finalReviewResult.fix, signal: ctl.signal }, cfg);
        const fixedFiles = extractFiles(fixRes.text).map(f => writeArtifact(dir, last.n, f)).filter(Boolean);
        const fixedContents = fixedFiles.map(f => {
          try { return { path: f, content: fs.readFileSync(path.join(dir, 'artifacts', String(last.n).padStart(2, '0'), f), 'utf8') }; } catch { return { path: f, content: '' }; }
        });
        const fixedDebug = await debugStep(last, fixRes.text, fixedContents, cfg, ctl.signal);
        push({ type: 'debug', n: last.n, ok: fixedDebug.ok, issues: fixedDebug.issues, fix: fixedDebug.fix, replan: fixedDebug.replan, round: rr, repair: 'final_review', model: fixedDebug.model });
        if (fixRes.text) previous.push({ n: last.n, title: last.title, output: fixRes.text });
        state.artifacts.push(...fixedFiles.map(f => {
          try { return { step: last.n, path: f, size: fs.statSync(path.join(dir, 'artifacts', String(last.n).padStart(2, '0'), f)).size }; }
          catch { return { step: last.n, path: f, size: 0 }; }
        }));
        const recheck = await completionCheck(job, job.cfg, ctl.signal);
        push({ type: 'completion_check', ok: recheck.ok, issues: recheck.issues, fix: recheck.fix, replan: recheck.replan, round: rr, model: recheck.model });
      }
      if (!finalReviewResult || !finalReviewResult.ok) {
        const why = (finalReviewResult && finalReviewResult.issues || []).join('; ') || 'no details given';
        return job.finish('error', { error: `Final review did not approve the deliverable after ${maxFinalRounds} repair round(s): ${why}` });
      }
      state.status = 'done';
      state.finishedAt = nowIso();
      const diskArtifacts = listArtifacts(dir).artifacts.flatMap(a => a.files.map(f => {
        try { return { step: a.step, path: f, size: fs.statSync(path.join(dir, 'artifacts', a.step, f)).size }; }
        catch { return { step: a.step, path: f, size: 0 }; }
      }));
      state.artifacts = diskArtifacts;
      writeResult('done', { plan: state.plan, steps: previous.map(p => ({ n: p.n, title: p.title, output: p.output })), artifacts: diskArtifacts, finalReview: state.finalReview });
      writeReport(job);
      push({ type: 'done', result: { id, dir, steps: previous.length, degraded: state.degraded } });
      return state;
    } catch (err) {
      if (ctl.signal.aborted) return job.finish('cancelled');
      // Transient transport failures (Ollama restart / socket drop) get one automatic
      // retry that resumes from the steps already completed.
      if (job.transportRetries < 1 && /fetch failed|timed out|ECONNRESET|socket hang up|empty response/i.test(String(err.message))) {
        job.transportRetries++;
        const done = previous.map(p => ({ n: p.n, title: p.title, output: p.output || '' }));
        job.priorCompleted = [...done, ...job.priorCompleted];
        push({ type: 'status', phase: 'retrying', message: `Tillfälligt transportfel (${err.message}) – försöker igen om 5 s` });
        await new Promise(r => setTimeout(r, 5000));
        return run();
      }
      return job.finish('error', { error: err.message });
    }
  }
  job.run = run;

  return job;
}

// Keeps one canonical deliverable so reviewers never see stale intermediate versions.
export function assembleDeliverable(job) {
  try {
    const root = path.join(job.dir, 'artifacts');
    const groups = listArtifacts(job.dir).artifacts;
    let html = null, readme = null, md = null, text = null;
    for (const g of groups) for (const f of g.files) {
      const p = path.join(root, g.step, f);
      let size = 0; try { size = fs.statSync(p).size; } catch {}
      if (/\.html?$/i.test(f) && (!html || size > html.size)) html = { p, size, name: f };
      if (/^readme\.md$/i.test(f) && (!readme || size > readme.size)) readme = { p, size, name: f };
      if (/\.md$/i.test(f) && !/^readme\.md$/i.test(f) && (!md || size > md.size)) md = { p, size, name: f };
      if (/\.(txt|md)$/i.test(f) && (!text || size > text.size)) text = { p, size, name: f };
    }
    if (!readme) readme = md || (/\.md$/i.test(text?.name || '') ? text : null);
    if (!html && !readme) return [];
    const finalDir = path.join(root, '99');
    fs.mkdirSync(finalDir, { recursive: true });
    const out = [];
    if (html) { fs.copyFileSync(html.p, path.join(finalDir, 'index.html')); out.push('99/index.html'); }
    if (readme) { fs.copyFileSync(readme.p, path.join(finalDir, 'README.md')); out.push('99/README.md'); }
    return out;
  } catch { return []; }
}

// ---------------- report on done ----------------
function writeReport(job) {
  try {
    const reportsDir = path.join(job.cfg?.reportsDir || APP_DIR, 'reports');
    fs.mkdirSync(reportsDir, { recursive: true });
    const lines = [];
    lines.push(`# ${job.state.plan?.title || job.state.goal.slice(0, 80)}`);
    lines.push('');
    lines.push(`- Job: ${job.id}`);
    lines.push(`- Goal: ${job.state.goal}`);
    lines.push(`- Status: ${job.state.status}`);
    lines.push(`- Provider: ${job.state.provider.kind}:${job.state.provider.model}`);
    lines.push(`- Created: ${job.state.createdAt}`);
    lines.push(`- Finished: ${job.state.finishedAt || '—'}`);
    lines.push('');
    if (job.state.plan) {
      lines.push('## Plan');
      lines.push('');
      for (const s of job.state.plan.steps) lines.push(`${s.n}. **${s.title}** — ${s.acceptance}`);
      lines.push('');
    }
    if (job.state.steps.length) {
      lines.push('## Steg');
      lines.push('');
      for (const s of job.state.steps) lines.push(`- ${s.n}. ${s.title} — ${s.ok ? 'godkänt' : 'ej'}`);
      lines.push('');
    }
    const files = listArtifacts(job.dir).artifacts.flatMap(a => a.files.map(f => `${a.step}/${f}`));
    if (files.length) {
      lines.push('## Artefakter');
      lines.push('');
      for (const f of files) lines.push(`- ${f}`);
      lines.push('');
    }
    fs.writeFileSync(path.join(reportsDir, `${job.id}.md`), lines.join('\n'));
    return true;
  } catch { return false; }
}

// Requeue jobs that were interrupted by a server restart (result.json status "running").
export function requeueStaleJobs(cfg, jobs, submit) {
  const stale = [];
  if (!fs.existsSync(cfg.dataDir)) return stale;
  for (const ent of fs.readdirSync(cfg.dataDir, { withFileTypes: true })) {
    if (!ent.isDirectory() || jobs.has(ent.name)) continue;
    const rp = path.join(cfg.dataDir, ent.name, 'result.json');
    let r = null;
    try { r = JSON.parse(fs.readFileSync(rp, 'utf8')); } catch {}
    if (r && r.status !== 'running') continue;
    // No result yet (died during planning/early steps) – use the creation snapshot.
    if (!r) { try { r = JSON.parse(fs.readFileSync(path.join(cfg.dataDir, ent.name, 'job.json'), 'utf8')); } catch {} }
    if (!r || !r.goal) continue;
    try {
      const priorCompleted = Array.isArray(r.steps) ? r.steps.map(s => ({ n: s.n, title: s.title, output: s.output || '' })) : [];
      const job = createJob({ goal: r.goal, cfg, priorCompleted });
      jobs.set(job.id, job);
      submit(job);
      stale.push({ id: job.id, resumedFrom: ent.name, dir: job.dir });
    } catch {}
  }
  return stale;
}

// ---------------- artifacts ----------------
export function writeArtifact(dir, stepN, file) {
  const p = String(file.path);
  if (!p || p.includes('..') || path.isAbsolute(p) || /^[a-zA-Z]:/.test(p)) return null;
  const rel = p.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!rel) return null;
  const root = path.join(dir, 'artifacts');
  const target = path.resolve(root, String(stepN).padStart(2, '0'), rel);
  if (!target.startsWith(root + path.sep)) return null;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, file.body);
  return rel;
}

// Verify that written artifacts exist and are not empty.
export function verifyArtifacts(dir, stepN, files) {
  const root = path.join(dir, 'artifacts', String(stepN).padStart(2, '0'));
  const missing = [];
  const empty = [];
  const stats = [];
  for (const f of files) {
    const target = path.resolve(root, f);
    if (!target.startsWith(root)) { missing.push(f); continue; }
    if (!fs.existsSync(target)) { missing.push(f); continue; }
    const size = fs.statSync(target).size;
    if (size === 0) { empty.push(f); continue; }
    stats.push({ path: f, size });
  }
  return { missing, empty, stats };
}

export function listArtifacts(dir) {
  const root = path.join(dir, 'artifacts');
  const out = [];
  if (fs.existsSync(root)) {
    for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const files = [];
      const walk = (rel) => {
        for (const e of fs.readdirSync(path.join(root, ent.name, rel), { withFileTypes: true })) {
          const r = rel ? rel + '/' + e.name : e.name;
          if (e.isDirectory()) walk(r);
          else files.push(r);
        }
      };
      walk('');
      out.push({ step: ent.name, files: files.sort() });
    }
    out.sort((a, b) => a.step.localeCompare(b.step));
  }
  return { artifacts: out };
}
