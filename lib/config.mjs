import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const APP_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const DEFAULT_CONFIG_PATH = path.join(APP_DIR, 'config.json');

/**
 * Load the app config, with an override path via DEEPSEEK_ORCH_CONFIG.
 * Kept dependency-free so server.mjs, run.mjs and the test suite share it.
 */
export function loadConfig() {
  const p = process.env.DEEPSEEK_ORCH_CONFIG || DEFAULT_CONFIG_PATH;
  const raw = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : {};
  return {
    host: raw.host || '127.0.0.1',
    port: raw.port || 8787,
    dataDir: raw.dataDir || path.join(APP_DIR, 'data', 'jobs'),
    planner: {
      model: raw.planner?.model || 'deepseek-r1:8b',
      temperature: raw.planner?.temperature ?? 0.2,
    },
    architect: {
      model: raw.architect?.model || '',
    },
    debugger: {
      model: raw.debugger?.model || '',
    },
    tester: {
      model: raw.tester?.model || '',
    },
    worker: {
      provider: raw.worker?.provider || 'local',
      model: raw.worker?.model || 'qwen2.5-coder:7b',
      claudeModel: raw.worker?.claudeModel || 'claude-sonnet-4-5',
      temperature: raw.worker?.temperature ?? 0.3,
      maxTokens: raw.worker?.maxTokens || 4096,
    },
    maxFixRounds: raw.maxFixRounds ?? 3,
    maxConcurrent: raw.maxConcurrent ?? 1,
    jobTimeoutMs: raw.jobTimeoutMs ?? 0,
    modelsAvailable: raw.modelsAvailable || { planner: [], worker: [] },
  };
}
