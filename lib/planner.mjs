import fs from 'node:fs';
import path from 'node:path';
import { ollamaChat, parseJsonLoose, listModels, hasModel } from './providers.mjs';
import { clip } from './util.mjs';

// The architect builds the foundation for the goal before the planner runs (two-agent lead).
const ARCHITECT_SYSTEM = `You are the ARCHITECT of the lead system. You run BEFORE the PLANNER.
Return ONLY valid minified JSON, no prose, matching exactly:
{"title":string,"assumptions":[string],"structure":[string],"next_step":"planner"}
Rules:
- Build the foundation for the goal: the deliverable, key areas, scope boundaries, constraints.
- "structure" lists the top-level outline (3-5 items) the PLANNER will expand into detailed steps.
- Keep it brief and general – the PLANNER makes the detailed, executable plan.
- Return the JSON now.`;

// The planner is always the DeepSeek model: it decides what the worker should do.
const PLAN_SYSTEM = `You are the PLANNER half of a two-agent system. A separate WORKER agent executes your steps, one at a time, with no clarification.
Return ONLY valid minified JSON, no prose, no markdown fences, matching exactly:
{"title":string,"assumptions":[string],"steps":[{"title":string,"detail":string,"acceptance":string,"model"?:string}]}
Rules:
- Produce a thorough, professional plan: 3 to 7 steps, ordered, each independently executable by a competent coding agent.
- "detail" states exactly what to produce: files, code, commands, or content – precise, self-contained, no placeholders, no TODOs, no filler.
- "acceptance" is a concrete, checkable success criterion (e.g. files exist and contain X, command exits 0, output matches).
- Include a final step that produces the complete deliverable the user asked for, with the full deliverable described in its detail.
- Prefer fewer, larger steps. Never add steps that only summarise or restate the goal.
- If a step can be verified by running a test or a check, name that check in the acceptance criterion.
- Optional per-step "model" names a DIFFERENT, actually installed Ollama model for that step when it fits better; omit the field when using the default worker model. Never use "default", "auto" or made-up names.
Return the plan JSON now.`;

const REVIEW_SYSTEM = `You are the REVIEWER. Judge one WORKER output against a step's acceptance criterion.
Return ONLY minified JSON: {"ok":boolean,"issues":[string],"fix":string}
Decision rule:
- ok=true when the output contains the actual deliverable and satisfies the acceptance criterion in substance.
  List any minor, optional or cosmetic gaps in "issues" but still return ok=true.
- ok=false only when the deliverable is missing, is a placeholder or TODO, is clearly broken, or would not run.
- Do not reject work merely for being less thorough than you would personally write it.
When ok=false, "fix" must be a concrete instruction the worker can act on immediately.`;

// The debugger/tester/replanner checks each built step and can send it back to the worker.
const DEBUG_SYSTEM = `You are the DEBUGGER / TESTER / REPLANNER in a build pipeline. After the WORKER builds a step, you inspect the output and the written files for bugs, missed requirements and missing tests. When something is wrong you replan the repair and hand it back to the WORKER.
Return ONLY minified JSON: {"ok":boolean,"issues":[string],"fix":string,"replan":string}
Decision rule:
- ok=true when the deliverable works and satisfies the acceptance criterion; list minor/cosmetic gaps in "issues" but keep ok=true.
- ok=false only for real bugs, broken code, missing files or unmet acceptance criteria.
- When ok=false, "fix" is a concrete instruction and "replan" names exactly what the worker must rebuild.
Return the JSON now.`;

// Final gate: is the whole job complete, or must it go back for more debugging?
const COMPLETION_SYSTEM = `You are the COMPLETION CHECKER. The architect, planner, worker and debugger finished a job. Decide whether the original GOAL is fully satisfied.
Return ONLY minified JSON: {"ok":boolean,"issues":[string],"fix":string,"replan":string}
- ok=true when the goal is delivered; ok=false only when something essential is missing or broken.
- If not ok, "fix"/"replan" name exactly what to repair and send back to the WORKER.
Return the JSON now.`;

const FINAL_REVIEW_SYSTEM = `You are the FINAL REVIEWER. A two-agent system just finished a job: a PLANNER wrote the plan and a WORKER built each step (already individually reviewed).
Judge the finished job holistically against the original GOAL: does the deliverable actually satisfy the goal?
Return ONLY minified JSON: {"ok":boolean,"issues":[string],"fix":string}
Decision rule:
- ok=true when the job delivers the goal as described by the plan and steps.
- ok=false only when something is clearly missing, broken, or does not satisfy the goal; then "fix" must name what to repair.
- Return ok=true when in doubt.`;

function normalizePlan(plan, goal) {
  const steps = (Array.isArray(plan?.steps) ? plan.steps : [])
    .filter(s => s && (s.title || s.detail))
    .map(s => ({
      n: Number.isFinite(+s.n) ? +s.n : 0,
      title: String(s.title || '').trim(),
      detail: String(s.detail || '').trim(),
      acceptance: String(s.acceptance || 'The step output is complete and usable.').trim(),
      model: s.model ? String(s.model).trim() : null,
    }))
    .filter(s => s.title)
    .sort((a, b) => a.n - b.n || a.title.localeCompare(b.title))
    .filter((s, i, arr) => arr.findIndex(x => x.title === s.title) === i);
  const renumbered = steps.map((s, i) => ({
    n: i + 1,
    title: s.title,
    detail: s.detail,
    acceptance: s.acceptance,
    ...(s.model ? { model: s.model } : {}),
  }));
  return {
    title: String(plan?.title || goal.slice(0, 90)).trim(),
    assumptions: Array.isArray(plan?.assumptions) ? plan.assumptions.map(String).slice(0, 8) : [],
    steps: renumbered.length ? renumbered : [{
      n: 1,
      title: 'Produce the complete deliverable',
      detail: goal,
      acceptance: 'The deliverable fully satisfies the goal and runs as specified.',
    }],
  };
}

// Best model for the architect role: an explicit cfg.architect.model wins,
// otherwise the largest installed Ollama model is used.
export function bestInstalledModel(models, cfg) {
  if (cfg?.architect?.model) return cfg.architect.model;
  const list = Array.isArray(models) ? models : [];
  if (list.length) return list.reduce((a, b) => (b.sizeGB > a.sizeGB ? b : a)).name;
  return cfg?.planner?.model || 'deepseek-r1:8b';
}

// Architect: builds the foundation for the goal (runs before the planner). Best effort.
export async function makeArchitectBase(goal, cfg, signal) {
  try {
    const model = bestInstalledModel(await listModels(), cfg);
    const text = await ollamaChat({
      model,
      system: ARCHITECT_SYSTEM,
      prompt: `GOAL:\n${goal}\n\nBuild the foundation now.`,
      json: true,
      temperature: 0.2,
      timeoutMs: 900000,
      signal,
    });
    const base = parseJsonLoose(text);
    if (base && typeof base === 'object') return String(JSON.stringify(base)).slice(0, 4000);
    return String(text || '').slice(0, 4000);
  } catch { return ''; }
}

export async function makePlan(goal, cfg, signal, archBase = '') {
  const base = `GOAL:\n${goal}${archBase ? `\n\nARCHITECT BASE (foundation – expand into the full plan):\n${archBase}` : ''}\n\nProduce the plan JSON now.`;
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const text = await ollamaChat({
        model: cfg.planner.model,
        system: PLAN_SYSTEM,
        prompt: attempt === 1 ? base : `${base}\n\nReturn ONLY valid JSON. No markdown fences, no commentary.`,
        json: true,
        temperature: attempt === 1 ? cfg.planner.temperature : 0.1,
        timeoutMs: 900000,
        signal,
      });
      const plan = parseJsonLoose(text);
      if (plan && Array.isArray(plan.steps) && plan.steps.length) {
        return { plan: normalizePlan(plan, goal), raw: text, degraded: false };
      }
      lastErr = new Error('planner returned no parsable JSON');
    } catch (err) {
      lastErr = err;
    }
  }
  const fallback = normalizePlan({
    title: goal.slice(0, 90),
    assumptions: ['Planner output was unusable, so a single-step fallback plan is in effect.'],
    steps: [{ title: 'Produce the complete deliverable', detail: goal, acceptance: 'The deliverable fully satisfies the goal.' }],
  }, goal);
  return { plan: fallback, raw: String(lastErr && lastErr.message || lastErr), degraded: true };
}

function listArtifactFiles(dir) {
  const root = path.join(dir, 'artifacts');
  const latest = new Map();
  if (fs.existsSync(root)) {
    const walk = (rel) => {
      for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
        const r = rel ? rel + '/' + e.name : e.name;
        if (e.isDirectory()) walk(r);
        else {
          const slash = r.indexOf('/');
          const step = slash >= 0 ? Number(r.slice(0, slash)) : 0;
          const key = slash >= 0 ? r.slice(slash + 1) : r;
          const prev = latest.get(key);
          if (!prev || step > prev.step) latest.set(key, { step, file: r });
        }
      }
    };
    walk('');
  }
  return [...latest.values()].map(v => v.file).sort();
}

// Final review of the whole job: goal + plan + steps + artifact contents.
export async function finalReview(job, cfg, signal) {
  const files = listArtifactFiles(job.dir);
  let artifactText = '';
  for (const f of files) {
    try { artifactText += `\n===== ${f} =====\n${fs.readFileSync(path.resolve(job.dir, 'artifacts', f), 'utf8').slice(0, 4000)}`; } catch {}
  }
  const prompt = `FINAL JOB REVIEW
GOAL: ${job.state.goal}
PLAN: ${job.state.plan ? job.state.plan.steps.map(s => `${s.n}. ${s.title}`).join('; ') : '—'}
STEPS: ${job.state.steps.map(s => `${s.n}. ${s.title} (ok=${s.ok})`).join('; ') || '—'}
ARTIFACTS: ${files.join(', ') || 'none'}
${artifactText}

Does the job deliver the goal? Return the review JSON.`;
  try {
    const text = await ollamaChat({
      model: cfg.planner.model,
      system: FINAL_REVIEW_SYSTEM,
      prompt,
      json: true,
      temperature: 0.1,
      timeoutMs: 600000,
      signal,
    });
    const j = parseJsonLoose(text);
    if (j && typeof j.ok === 'boolean') {
      return {
        ok: j.ok,
        issues: Array.isArray(j.issues) ? j.issues.map(String).slice(0, 6) : [],
        fix: typeof j.fix === 'string' ? j.fix : '',
        reviewed: true,
      };
    }
    return { ok: true, issues: ['Final review returned unusable JSON; job accepted.'], fix: '', reviewed: false };
  } catch (err) {
    return { ok: true, issues: [`Final review unavailable (${err.message}); job accepted.`], fix: '', reviewed: false };
  }
}

// Plan with fallback through the planner model list (modelsAvailable.planner):
// try each model in order; return the first non-degraded plan.
export async function makePlanWithFallback(goal, cfg, signal, archBase = '') {
  const installed = await listModels();
  const configured = (Array.isArray(cfg.modelsAvailable?.planner) ? cfg.modelsAvailable.planner : []).filter(m => hasModel(installed, m));
  const fallback = installed.length ? installed.reduce((a, b) => (b.sizeGB > a.sizeGB ? b : a)).name : cfg.planner.model;
  const models = configured.length ? configured : [fallback];
  let last = null;
  for (const model of models) {
    if (signal?.aborted) throw new Error('aborted');
    const j = { ...cfg, planner: { ...cfg.planner, model } };
    const r = await makePlan(goal, j, signal, archBase);
    last = r;
    if (!r.degraded) return r;
  }
  return last;
}

function debugJudge(text, label) {
  const j = parseJsonLoose(text);
  if (j && typeof j.ok === 'boolean') {
    return {
      ok: j.ok,
      issues: Array.isArray(j.issues) ? j.issues.map(String).slice(0, 6) : [],
      fix: typeof j.fix === 'string' ? j.fix : '',
      replan: typeof j.replan === 'string' ? j.replan : '',
      reviewed: true,
    };
  }
  return { ok: true, issues: [`${label} returned unusable JSON; accepted.`], fix: '', replan: '', reviewed: false };
}

// Pick a suitable AI model for a pipeline role. Explicit config wins; otherwise
// reasoning models suit the debugger/replanner and code models suit the tester.
export function pickRoleModel(kind, cfg, models) {
  if (cfg?.[kind]?.model) return cfg[kind].model;
  const list = Array.isArray(models) ? models : [];
  const prefer = kind === 'debugger' ? /deepseek|r1|reason|think/i : /coder|code|test/i;
  const match = list.filter(m => prefer.test(m.name));
  const pool = match.length ? match : list;
  if (!pool.length) return cfg?.planner?.model || 'deepseek-r1:8b';
  return pool.reduce((a, b) => (b.sizeGB > a.sizeGB ? b : a)).name;
}

// Debugger / tester / replanner for one step. Best effort: unavailable -> accept.
export async function debugStep(step, output, artifacts = [], cfg, signal) {
  const artifactText = (artifacts || []).map(a => `\n===== ${a.path} =====\n${clip(a.content, 2000)}`).join('');
  const prompt = `STEP: ${step.title}\nDETAIL: ${step.detail}\nACCEPTANCE: ${step.acceptance}\n\nWORKER OUTPUT:\n${clip(output, 6000)}\n${artifactText}\n\nReturn the debug JSON.`;
  try {
    const model = pickRoleModel('debugger', cfg, await listModels());
    const text = await ollamaChat({ model, system: DEBUG_SYSTEM, prompt, json: true, temperature: 0.1, timeoutMs: 600000, signal });
    return { ...debugJudge(text, 'Debugger'), model };
  } catch (err) {
    return { ok: true, issues: [`Debugger unavailable (${err.message}); accepted.`], fix: '', replan: '', reviewed: false };
  }
}

// "Is it complete?" gate – sends work back to the worker when not satisfied.
export async function completionCheck(job, cfg, signal) {
  const plan = job.state.plan ? job.state.plan.steps.map(s => `${s.n}. ${s.title}`).join('; ') : '-';
  const steps = job.state.steps.map(s => `${s.n}. ${s.title} (ok=${s.ok})`).join('; ') || '-';
  const arts = listArtifactFiles(job.dir).join(', ') || 'none';
  const prompt = `COMPLETION CHECK\nGOAL: ${job.state.goal}\nPLAN: ${plan}\nSTEPS: ${steps}\nARTIFACTS: ${arts}\n\nReturn the completion JSON.`;
  try {
    const model = pickRoleModel('tester', cfg, await listModels());
    const text = await ollamaChat({ model, system: COMPLETION_SYSTEM, prompt, json: true, temperature: 0.1, timeoutMs: 600000, signal });
    return { ...debugJudge(text, 'Completion check'), model };
  } catch (err) {
    return { ok: true, issues: [`Completion check unavailable (${err.message}); accepted.`], fix: '', replan: '', reviewed: false };
  }
}

export async function reviewStep(step, output, cfg, artifacts = []) {
  const artifactText = (artifacts || []).map(a => `\n===== ${a.path} =====\n${clip(a.content, 2000)}`).join('');
  const prompt = `STEP: ${step.title}
DETAIL: ${step.detail}
ACCEPTANCE: ${step.acceptance}

WORKER OUTPUT:
${clip(output, 6000)}
${artifactText}

Return the review JSON.`;
  try {
    const text = await ollamaChat({
      model: cfg.planner.model,
      system: REVIEW_SYSTEM,
      prompt,
      json: true,
      temperature: 0.1,
      timeoutMs: 600000,
    });
    const j = parseJsonLoose(text);
    if (j && typeof j.ok === 'boolean') {
      return {
        ok: j.ok,
        issues: Array.isArray(j.issues) ? j.issues.map(String).slice(0, 6) : [],
        fix: typeof j.fix === 'string' ? j.fix : '',
        reviewed: true,
      };
    }
    return { ok: true, issues: ['Reviewer returned unusable JSON; output accepted unreviewed.'], fix: '', reviewed: false };
  } catch (err) {
    return { ok: true, issues: [`Reviewer unavailable (${err.message}); output accepted unreviewed.`], fix: '', reviewed: false };
  }
}
