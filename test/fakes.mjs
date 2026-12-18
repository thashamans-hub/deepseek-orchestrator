import http from 'node:http';

function json(res, obj, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}

export function startFakeOllama() {
  const state = { failWorker: false, slow: false, slowPlannerMs: 0, badStepModel: false, finalReviewFail: false };
  const models = [
    { name: 'deepseek-r1:8b', model: 'deepseek-r1:8b', size: 1e9, details: {}, capabilities: ['completion'] },
    { name: 'qwen2.5-coder:7b', model: 'qwen2.5-coder:7b', size: 1e9, details: {}, capabilities: ['completion'] },
    { name: 'llama2:13b', model: 'llama2:13b', size: 1e9, details: {}, capabilities: ['completion'] },
  ];
  const server = http.createServer((req, res) => {
    const url = req.url || '';
    if (url === '/api/tags') return json(res, { models });
    if (url === '/api/ps') return json(res, { models: [] });
    if (url === '/api/chat') {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', async () => {
        const j = JSON.parse(body || '{}');
        const sys = (j.messages || []).find(m => m.role === 'system')?.content || '';
        let content = '';
        if (/FINAL REVIEWER/.test(sys)) {
          content = state.finalReviewFail
            ? JSON.stringify({ ok: false, issues: ['Deliverable does not fully satisfy the goal'], fix: 'Add the missing functionality' })
            : JSON.stringify({ ok: true, issues: [], fix: '' });
        } else if (/PLANNER/.test(sys)) {
          if (state.slowPlannerMs) await new Promise(r => setTimeout(r, state.slowPlannerMs));
          content = JSON.stringify({
            title: 'Plan för testmål',
            assumptions: ['Test antagande'],
            steps: [
              { n: 1, title: 'Skriv fil', detail: 'Skapa hello.js med ett hej', acceptance: 'Filen hello.js finns med rätt innehåll', ...(state.badStepModel ? { model: 'default' } : {}) },
              { n: 2, title: 'Granska filen', detail: 'Läs innehållet i hello.js', acceptance: 'Utmatningen matchar filen' },
            ],
          });
        } else if (/REVIEWER/.test(sys)) {
          content = JSON.stringify({ ok: true, issues: [], fix: '' });
        } else if (/WORKER/.test(sys)) {
          if (state.failWorker) return json(res, { error: 'worker nedkopplad' }, 500);
          if (state.slow) await new Promise(r => setTimeout(r, 250));
          content = '```hello.js\nconsole.log("hello");\n```';
        }
        json(res, { model: j.model, message: { content } });
      });
      return;
    }
    json(res, {}, 404);
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}`, state }));
  });
}
