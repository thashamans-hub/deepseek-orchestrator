#!/usr/bin/env node
// CLI: node run.mjs "your goal" [--plan-only] | --history | --resume <id> | --retry <id> | --goals-file <file>
import fs from 'node:fs';
import path from 'node:path';
import { createJob } from './lib/job.mjs';
import { loadConfig } from './lib/config.mjs';

const cfg = loadConfig();
const args = process.argv.slice(2);

// positional goal args (ignore --flag values like "--resume job-xyz")
const positional = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--resume' || a === '--retry' || a === '--goals-file') { i++; continue; }
  if (a.startsWith('--')) continue;
  positional.push(a);
}
const goal = positional.join(' ').trim();
const planOnly = args.includes('--plan-only');
const historyMode = args.includes('--history');
const flagIdx = (f) => args.indexOf(f);
const resumeId = flagIdx('--resume') >= 0 ? args[flagIdx('--resume') + 1] : null;
const retryId = flagIdx('--retry') >= 0 ? args[flagIdx('--retry') + 1] : null;
const goalsFile = flagIdx('--goals-file') >= 0 ? args[flagIdx('--goals-file') + 1] : null;

const line = (s = '') => process.stdout.write(s + '\n');

function readResult(id) {
  return JSON.parse(fs.readFileSync(path.join(cfg.dataDir, id, 'result.json'), 'utf8'));
}

function printHistory() {
  const root = cfg.dataDir;
  const out = [];
  if (fs.existsSync(root)) {
    for (const e of fs.readdirSync(root, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      try {
        const r = readResult(e.name);
        out.push({
          id: r.id || e.name,
          status: r.status || 'done',
          goal: r.goal || '',
          planTitle: r.plan?.title || null,
          steps: Array.isArray(r.steps) ? r.steps.length : 0,
          finishedAt: r.finishedAt || null,
        });
      } catch {}
    }
  }
  out.sort((a, b) => new Date(b.finishedAt || 0) - new Date(a.finishedAt || 0));
  if (!out.length) { line(`Inga jobb hittades i ${root}`); return; }
  for (const j of out) {
    line(`${j.id.padEnd(28)} ${j.status.padEnd(8)} ${(j.planTitle || j.goal).slice(0, 70)}${j.steps ? `  (${j.steps} steps)` : ''}`);
  }
}

function printEvent(ev) {
  switch (ev.type) {
    case 'status': line(`[${ev.phase}] ${ev.message || ''}`); break;
    case 'plan':
      line(`PLAN: ${ev.plan.title}${ev.degraded ? '  (degraded)' : ''}`);
      for (const a of ev.plan.assumptions) line(`  - assume: ${a}`);
      for (const s of ev.plan.steps) line(`  ${s.n}. ${s.title}  [${s.acceptance}]`);
      line('');
      break;
    case 'step_start': line(`-> step ${ev.n}/${ev.total}: ${ev.title}`); break;
    case 'review': line(`   review ${ev.ok ? 'PASS' : 'FAIL'}${ev.reviewed === false ? ' (unreviewed)' : ''}${ev.issues.length ? ': ' + ev.issues.join('; ') : ''}`); break;
    case 'step_done': line(`   done (${ev.output.length} chars)${ev.files.length ? ` files: ${ev.files.join(', ')}` : ''}`); break;
    case 'artifact': line(`   artifact: ${ev.path}`); break;
    case 'done': line(''); line(`COMPLETE in ${ev.result.dir}`); break;
    case 'cancelled': line('Cancelled.'); break;
    case 'error': line(`ERROR: ${ev.message}`); break;
  }
}

function runAndPrint(job) {
  line(`job ${job.id}`);
  line(`dir ${job.dir}`);
  line(`provider ${job.state.provider.kind}:${job.state.provider.model}`);
  line('');
  job.emitter.on(printEvent);
  job.run().finally(() => process.exit(job.state.status === 'error' ? 1 : 0));
}

function printJobHeader(job) {
  line(`job ${job.id}`);
  line(`dir ${job.dir}`);
  line(`provider ${job.state.provider.kind}:${job.state.provider.model}`);
  line('');
}

async function main() {
  if (historyMode) { printHistory(); return; }
  if (resumeId || retryId) {
    const id = retryId || resumeId;
    const r = readResult(id);
    const priorCompleted = Array.isArray(r.steps) ? r.steps.map(s => ({ n: s.n, title: s.title, output: s.output || '' })) : [];
    line(`resume ${id} - ${priorCompleted.length} prior steps`);
    const job = createJob({ goal: r.goal, cfg, priorCompleted });
    printJobHeader(job);
    await new Promise(resolve => {
      job.emitter.on(printEvent);
      job.run().finally(resolve);
    });
    return;
  }
  if (goalsFile) {
    const text = fs.readFileSync(goalsFile, 'utf8');
    const goals = text.split('\n').map(l => l.trim()).filter(l => l.length >= 4);
    if (!goals.length) { line(`Inga goals hittades i ${goalsFile}`); process.exit(2); }
    for (const g of goals) {
      line(`\n=== goal: ${g.slice(0, 90)} ===`);
      const job = createJob({ goal: g, cfg });
      printJobHeader(job);
      await new Promise(resolve => {
        job.emitter.on(printEvent);
        job.run().finally(resolve);
      });
    }
    line(`\nAlla goals klara – ${goals.length} i ${goalsFile}`);
    return;
  }
  if (!goal) {
    line('usage: node run.mjs "your goal" | --plan-only | --history | --resume <id> | --retry <id> | --goals-file <file>');
    process.exit(2);
  }
  runAndPrint(createJob({ goal, cfg, planOnly }));
}

main();
