# Mr Mega Mind AI

**Tänk. Planera. Bygg. Felsök. Leverera.** En arkitekt bygger grunden, planner (DeepSeek) skriver den detaljerade planen, worker (Qwen) bygger varje steg, och debuggern testar och skickar tillbaka tills resultatet är nöjaktigt.

A local app where **DeepSeek writes the plan**, a **worker builds each step** (emitting real files as artifacts), and **DeepSeek reviews every step** – reviewing both the worker output and the written artifact files (up to 2k chars each) – and orders repairs until it passes. Runs free and offline by default; Claude is a config change away.

## Start

Double-click `start.cmd`, or:

```powershell
node server.mjs
```

If Ollama or the app is down after a reboot, run `healthcheck.cmd` – it starts whatever is missing and prints health.

Then open http://127.0.0.1:8787

One-shot from the terminal:

```powershell
node run.mjs "a Node CLI that converts CSV to JSON, with tests and a README"
```

CLI-flaggar:

```powershell
node run.mjs --plan-only "beskriv projektet i 3 punkter"   # skapa plan utan att bygga
node run.mjs --history                                      # lista jobb (läser result.json)
node run.mjs --resume job-xxxxxxxx                          # fortsätt klara steg av ett jobb
node run.mjs --retry job-xxxxxxxx                           # retry feljobb (resumerar klara steg)
node run.mjs --goals-file goals.txt                         # batch: kör en lista goals i serie (en per rad)
```

## Restart-resilience

Jobb som pågår när servern dör (ex. serverblixt) återupptas automatiskt vid start – `requeueStaleJobs` söker `result.json` med status `running` i `data/jobs/` och resumerar från klara steg. Server startar också på ett drivna fel (port upptagen).ctrl-c krascher inte bort jobben – de kommer köras om vid nästa start.

## How it works

```
goal ──> PLANNER (deepseek-r1:8b) ──> plan: 3-7 steps, each with a checkable acceptance criterion
              │
              ├──> WORKER (qwen2.5-coder:7b) builds step 1
              │        └──> REVIEWER (deepseek-r1:8b) passes or rejects with a concrete fix
              │                └──> loop up to maxFixRounds, then the step is stored either way
              │
              └──> next step, with prior outputs as context
```

Files the worker emits in ```lang path/to/file blocks are written under
`data/jobs/<job>/artifacts/<step>/`, so the result is real files on disk, not chat text.

## Job features

- **Job queue** – jobs run one at a time by default (`maxConcurrent` in config.json).
- **Job timeout watchdog** – `jobTimeoutMs` in config.json (default 0 = off): jobs in `running` status longer than the timeout are marked `error`.
- **Plan preview (planOnly)** – create a job with `"planOnly": true` to see the plan first, then approve it.
- **Approve** – `POST /api/jobs/<id>/approve` starts the planOnly job.
- **Cancel** – `POST /api/jobs/<id>/cancel` cancels a queued/running job (Ollama calls are aborted via `AbortController`).
- **Retry** – `POST /api/jobs/<id>/retry` creates a new job that resumes from completed steps (`state.steps` is passed as `priorCompleted`).
- **History** – `GET /api/jobs` lists active and finished jobs (memory + `result.json` on disk).
- **Delete** – `DELETE /api/jobs/<id>` removes the job from memory and deletes its directory.
- **Tidlinje** – `GET /api/jobs/<id>/events-log` returns the full event history of a job (from `events.jsonl`).
- **Reports** – on every `done` job, `reports/<id>.md` is written with the plan, steps, provider and artifacts.
- **Artifactverifiering** – after each step, artifacts are verified (exist + non-empty); `artifact_verify` events are emitted on problems, and `artifacts: [{step, path, size}]` is stored in `result.json`.
- **Job-avhängigheter (deps)** – `POST /api/jobs {goal, deps: [jobId]}` – job startar först när alla deps är `done` (server-side watcher). |
- **Final review (reflektion)** – after all steps done: DeepSeek reviews the whole job holistically (goal + plan + all steps + artifact contents). Result: `final-review.json` + `final_review` event + `state.finalReview` + `result.finalReview`.
- **Debugger / tester / omplanerare** – varje steg granskas av en omplanerare/debugger (AI-modell anpassad till uppgiften), worker bygger om vid behov, och en tester kontrollerar 100 % – annars går uppgiften tillbaka i ledet (upp till `maxFixRounds` varv).
- **Per-stegsmodell valideras** – om planner skriver ett ogiltigt `"model"` (t.ex. `"default"`), ignoreras det och worker använder sin ordinarie modell.
- **Spara** – knapp i historik och jobbmodal: laddar ner jobbets plan + artefakter som `mr-mega-mind-<id>.md`; "Spara plan" ger `plan-<id>.json`.
- **Redigera app** – knapp för färdiga jobb: skriv korrigeringar, som skickas in i arkitekten och hela ledet igen (nytt jobb). Historik uppdateras automatiskt när jobb blir klara.

## Per-steg modell (plan.model)

Planerna kan ange valfritt `"model"` per steg – worker:en bygger det steget med den modellen. Användbart för att blanda ex. en snabb 8B-modell med en starkare 14B-modell för svårare steg. Om modellen inte finns i `modelsAvailable.worker` används worker-modellen.

## Planner-fallback (`makePlanWithFallback`)

När planner:en returnerar en degraded-plan (tommar JSON) provisioriskt modell:en max 2 försök enligt loopen i `makePlan`; vid degraded prövas nästa modell i listan `modelsAvailable.planner`.

## Layout

| Path | What |
|---|---|
| `server.mjs` | HTTP server + SSE, no framework |
| `lib/config.mjs` | Config loader (supports `DEEPSEEK_ORCH_CONFIG`) |
| `lib/planner.mjs` | DeepSeek plan generation + step review |
| `lib/worker.mjs` | Worker execution + file-block extraction |
| `lib/job.mjs` | Job lifecycle, queue, fix loop, artifacts, events |
| `lib/providers.mjs` | Ollama and Anthropic transports |
| `public/index.html` | Dashboard: composer, plan, steps, artifacts, history, job detail modal, themes |
| `test/` | Unit + integration + server tests (`node --test`) |
| `data/jobs/<id>/` | `plan.json`, `steps/*.md`, `artifacts/`, `events.jsonl`, `result.json`, `final-review.json` |
| `logs/pull.log` | Model download log |

No runtime npm/runtime dependencies. Node's standard library only. (`requirements.txt` – intentionally empty.)

## Dashboard

- **Composer** – starta jobb, visa plan (låda), starta jobb, avbryt. Planerade (planOnly) jobb: **Generera ny plan** (`POST /api/jobs/<id>/plan/regenerate`) – DeepSeek skriver en ny plan, du godkänner innan du startar.
- **Plan** – ny plan + antaganden.
- **Steg** – byggprogress med ok/fel per steg.
- **Artefakter** – länkar till nedladdningar (`/api/jobs/<id>/artifact/download`).
- **Historik** – tabell med alla jobb: Öppna, Retry (för feljobb), Radera, Artefaktantal.
- **Jobbbdetalj-modal** – per jobb: tidlinje (händelser), artefakt-förhandsvisning, knappar för Approve/Retry/Avbryt/Radera.
- **Jobbhistorik** – sök/filter på id, status och mål; favoritstjärnor (sparas i webbläsaren); "senaste"-märkning på artefakter så rätt version är tydlig; kryssruta "Endast senaste version".
- **Reptil-tema** – 🦎 med glödande 🧠 och utstrålande energi i bakgrunden, krypande ödla som laddningsanimation, ↩↩↩-pilar när uppgiften går tillbaka i ledet.
- **Robust Ollama** – anrop kapas till 4 min, två försök, tomma svar räknas som fel, och planner använder bara installerade modeller (ingen väntan på oinstallerade modeller).
- **Systemflik** – live status för Ollama, arkitekt/planner/worker, kö, upptime, version, datakatalog och installerade modeller.
- **Snabbstartsmallar** – tre klickbara goals i composer (good feelings-app, Markdown-guide, test-suite).
- **Genvägar** – `Ctrl+Enter` skapar jobb, `/` fokuserar historiksöket, `?` visar hjälp, `Esc` stänger modalen.
- **▶ Kör** – HTML-artefakter öppnas direkt i ny flik (testa den byggda appen utan nedladdning).
- **Exportera historik** – laddar ner all historik + config som `mr-mega-mind-history.json`.
- **Ollama-vänlig** – health cachas 10 s på servern och UI:n pollar var 15:e sekund (tidigare 5 s) för att undvika onöda modellanrop. Installerade modeller (`listModels`) cachas 5 s per serverinstans; repeterade kontroller återanvänder listan, och tillfälliga Ollama-fel ger stale-cache i stället för tom lista.
- **Deep link** – `?job=<id>` öppnar ett jobb direkt; URL:en uppdateras när du öppnar ett jobb.
- **Anteckningar** – 📝-fält i jobbmodalen sparas lokalt och visas som badge i historiken.
- **Självläkning** – kör `healthcheck.cmd` eller använd Systemflikens knapp / `POST /api/system/self-heal` för att starta Ollama igen om den är nere.
- **Händelsefilter** – i jobbmodalen kan tidslinjen filtreras på Alla / Steg / Debug & test / Artefakter / Fel.
- **Kopiera** – jobb-ID, felmeddelanden och förhandsvisade artefakter kan kopieras till urklipp.
- **Rensa avslutade** – tar bort gamla jobb med status done/error/cancelled i ett svep.
- **Kanonisk leverans** – efter byggfasen monteras den största/bästa `index.html` och `README.md` som `artifacts/99/` (fallback: största `.md` blir README) – granskaren och användaren ser alltid en enda gällande version.
- **En leverans, inte versioner** – worker-prompten kräver en komplett kanonisk `index.html` för webappar (inga konkurrerande versioner).
- **Live körtid** – hero, modal och historik visar förfluten tid (`⏱`) för jobb.
- **Ollama-watchdog** – servern kollar Ollama var 30:e sekund och startar om `ollama serve` efter 2 missade kontroller; status syns i `/api/health` och Systemfliken.
- **Jobbtidsbudget** – `jobTimeoutMs` i config.json (nu 12 min) avslutar långsamma jobb med tydligt fel och avbryter körningen (inte bara markering).
- **Rollmodeller** – `config.json` har `architect.model` (bästa modellen), `debugger.model` och `tester.model` (snabba modeller för granskning).
- **Kör igen** – klona ett färdigt/felat jobb med samma mål (nytt jobb genom hela ledet).
- **Restart-resilience 2.0** – även jobb som dör under planering återupptas (`job.json`-snapshot); tidigare bara jobb med `result.json status=running`.

## API endpoints

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/health` | Ollama reachability, installed models, active provider, queue stats, watchdog status, `jobTimeoutMs`, `dataDir`, `version`, `jobs`, `uptimeMs` |
| GET | `/api/docs` | Maskinell lista över alla API-endpoints (method + path) |
| GET | `/api/export` | Exportera config + all jobbhistorik som JSON |
| GET | `/api/models` | Available planner/worker models (`modelsAvailable`) |
| POST | `/api/settings` | `{"plannerModel": "...", "workerModel": "..."}` – switch models (persisted to config.json) |
| POST | `/api/system/self-heal` | Kontrollera Ollama; starta `ollama serve` om nere, vänta kort och returnera status |
| POST | `/api/jobs` | `{"goal": "...", "planOnly": true, "plannerModel": "...", "workerModel": "...", "deps": ["jobId"]}` → `{"id": "...", "dir": "...", "planOnly": ..., "deps": [...]}` |
| GET | `/api/jobs` | Job history (active + finished) |
| GET | `/api/stats` | Jobbbstatistik: `{total, byStatus, avgDurationMs, artifacts}` |
| DELETE | `/api/jobs/<id>` | Delete a job (memory + directory) |
| GET | `/api/jobs/<id>` | Current job state (memory or disk) |
| GET | `/api/jobs/<id>/result` | Job result (from `result.json`) |
| GET | `/api/jobs/<id>/events` | Server-sent events for live progress (memory **and** disk jobs – disk jobs replay `events.jsonl`) |
| GET | `/api/jobs/<id>/events-log` | Full timeline of events (from `events.jsonl`) |
| GET | `/api/jobs/<id>/artifact` | List artifacts for the job (memory **and** disk) |
| GET | `/api/jobs/<id>/artifact/download?step=01&file=path` | Download an artifact file (memory **and** disk) |
| POST | `/api/jobs/<id>/cancel` | Cancel a queued/running job |
| POST | `/api/jobs/<id>/approve` | Approve a planned (planOnly) job |
| POST | `/api/jobs/<id>/plan/regenerate` | Regenerate the plan of a planned (planOnly) job – new plan, still in `planned` state |
| POST | `/api/jobs/<id>/retry` | Retry a failed job, resuming from done steps (works for disk jobs too) |
| POST | `/api/jobs/<id>/revise` | `{"corrections": "..."}` – skickar användarkorrigeringar in i arkitekten igen (nytt jobb, hela ledet körs om) |

## Switching the worker to real Claude

Set a key and point the config at the API:

```powershell
setx ANTHROPIC_API_KEY "sk-ant-..."
```

```json
"worker": { "provider": "claude", "claudeModel": "claude-sonnet-4-5" }
```

Restart the app. `/api/health` then reports `worker.provider: "claude"`. The planner stays local and free; only worker calls reach Anthropic and are billed per token. Remove the key or set `"provider": "local"` to go back to fully free.

## Tests

```powershell
npm test   # or: node --test
```

`test/` contains:

- `test/fakes.mjs` – fake Ollama server (`/api/tags`, `/api/chat`).
- `test/unit.test.mjs` – JSON parsing (fences, think tags, garbage, truncation), file extraction (incl. `lang path` info, dedupe, first-line path fallback), `workerProvider` (stepModel), artifact write safety (traversal rejected), `requeueStaleJobs`, `verifyArtifacts`.
- `test/integration.test.mjs` – full job lifecycle with the fake Ollama: plan → steps → artifacts → result.json; planOnly → approve → done; cancel; retry-resume; **reports/<id>.md written on done**.
- `test/server.test.mjs` – spawns the real server on a free port, exercises health (incl. jobs count), models, settings, artifacts, download, events-log, events-for-disk-job, cancel, `GET /api/jobs/<id>/result`, **per-job model override** (`plannerModel`), planOnly/approve, **plan/regenerate**, **disk retry**, and DELETE flows end-to-end.

## Troubleshooting

- **Health shows Ollama down** — run `ollama serve`, or use `start.cmd` which does it.
- **Planner model missing** — `ollama pull deepseek-r1:8b`
- **Worker model missing** — `ollama pull qwen2.5-coder:7b`
- **Everything is slow** — models share VRAM and swap between steps; expected, not a hang. First run per model loads it.
- **Plan says "degraded"** — the planner returned invalid JSON twice, so a single-step fallback plan is used. Re-run; local models occasionally need a second attempt.
- **No artifacts** — the worker must emit ```path/to/file blocks for files to be written.
- **Artifact path rejected** — paths must be relative, no `..`, no drive letters.
- **`DELETE` returns 404** — the job may have already finished and been cleaned up, or was deleted by another session.
