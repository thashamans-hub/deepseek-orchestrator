import { ollamaChat, anthropicChat, anthropicKey, listModels, hasModel } from './providers.mjs';
import { clip } from './util.mjs';

const WORKER_SYSTEM = `You are the WORKER half of a two-agent system. You execute exactly one step from a plan.
Rules:
- Produce the deliverable itself: real code, real config, real text. No placeholders, no TODOs, no "your code here".
- If the step needs files, emit each one as a fenced code block whose info string is the relative path,
  for example: \`\`\`src/app.js
  const greeting = "hello world";
  \`\`\`
- For a web app/page, produce ONE complete canonical index.html (self-contained unless the plan requires separate files). Do not create competing versions.
- No preamble, no summary, no restating the step. Output only the artifact.
- If a fix instruction is present, change exactly what it names and return the corrected artifact in full.`;

export function workerProvider(cfg, stepModel) {
  if (cfg.worker.provider === 'claude' && anthropicKey()) {
    return { kind: 'claude', label: 'claude', model: stepModel || cfg.worker.claudeModel || 'claude-sonnet-4-5' };
  }
  return { kind: 'local', label: 'local', model: stepModel || cfg.worker.model };
}

export async function runWorker({ goal, step, previous = [], fix = '', signal }, cfg) {
  // Planners sometimes emit bogus per-step models (e.g. "default"). Only use a
  // step model when it actually exists in Ollama; otherwise use the worker default.
  let stepModel = step?.model;
  if (stepModel) {
    try { if (!hasModel(await listModels(), stepModel)) stepModel = null; }
    catch { stepModel = null; }
  }
  const provider = workerProvider(cfg, stepModel);
  const context = previous.length
    ? `\n\nPRIOR COMPLETED STEPS:\n${previous.map(p => `${p.n}. ${p.title}: ${clip(p.output, 700)}`).join('\n')}`
    : '';
  const fixBlock = fix
    ? `\n\nA REVIEW REJECTED YOUR PREVIOUS OUTPUT. FIX EXACTLY THIS AND RETURN THE FULL CORRECTED ARTIFACT:\n${fix}`
    : '';
  const prompt = `GOAL: ${goal}

STEP ${step.n}: ${step.title}
DETAIL: ${step.detail}
ACCEPTANCE: ${step.acceptance}${context}${fixBlock}

Produce the artifact now.`;

  const text = provider.kind === 'claude'
    ? await anthropicChat({
        model: provider.model,
        system: WORKER_SYSTEM,
        prompt,
        maxTokens: cfg.worker.maxTokens || 4096,
        temperature: cfg.worker.temperature,
        signal,
      })
    : await ollamaChat({
        model: provider.model,
        system: WORKER_SYSTEM,
        prompt,
        temperature: cfg.worker.temperature,
        timeoutMs: 900000,
        signal,
      });

  return { text: String(text || '').trim(), provider };
}

// Pull file blocks out of worker output so they can be written to disk.
// Supported fence formats:
//   ```src/app.js
//   <code>
//   ```
//   ```js src/app.js
//   <code>
//   ```
//   ```js
//   src/app.js
//   <code>
//   ```
function looksLikePath(p) {
  const s = String(p || '').trim();
  return !!s && !/^\s*$/.test(s) && (/[\/\\]/.test(s) || /\.\w{1,8}$/.test(s));
}

function isLanguageTag(s) {
  const t = String(s || '').trim().toLowerCase();
  return !!t && !t.includes('.') && !t.includes('/') && !t.includes('\\') && /^[a-z0-9+#-]{1,12}$/.test(t);
}

function parseInfoPath(info) {
  // The info string may contain a language tag and/or a path, e.g. "js src/app.js".
  // Pick the last token that looks like a real path (not a language tag).
  const tokens = String(info || '')
    .trim()
    .split(/\s+/)
    .map(t => t.replace(/^[`"']+|[`"']+$/g, ''))
    .filter(Boolean);
  const pathTok = tokens.filter(t => looksLikePath(t) && !isLanguageTag(t));
  if (pathTok.length) return pathTok[pathTok.length - 1];
  const direct = tokens.find(t => looksLikePath(t));
  return direct || '';
}

export function extractFiles(text) {
  const files = [];
  const seen = new Set();
  const re = /```([^\n`]*)\n([\s\S]*?)```/g;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    const info = (m[1] || '').trim();
    let body = String(m[2] || '');
    let p = parseInfoPath(info);
    if (!looksLikePath(p)) {
      // No path in the info: the first body line may be a path (workers emit ```js\npath.js).
      const firstLine = body.split('\n')[0].trim();
      if (looksLikePath(firstLine) && !isLanguageTag(firstLine)) {
        p = firstLine;
        const nl = body.indexOf('\n');
        body = nl >= 0 ? body.slice(nl + 1) : '';
      }
    }
    if (looksLikePath(p) && body.trim()) {
      const key = p.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        files.push({ path: p, body });
      }
    }
  }
  return files.slice(0, 20);
}
