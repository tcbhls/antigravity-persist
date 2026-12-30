// plugin/lib/core.mjs
// 持久任务共享状态：启动配置、跨会话时钟、进度及交接。

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_DIR = path.resolve(HERE, '..');

/** 冻结的阶段（Hat）合法词表，防止状态机漂移 */
export const VALID_PHASES = Object.freeze([
  'armed',
  'planning',
  'building',
  'reviewing',
  'polishing',
  'verifying',
  'completed',
  'paused',
  'blocked',
  'cancelled',
]);

export const PRESETS = Object.freeze({
  adaptive: Object.freeze({
    id: 'adaptive',
    label: '按目标完成',
    description: '逐项推进，有交付依据即可结束。只有明确指定时长才进入多轮优化。',
    maxIterations: 30, budgetMinutes: 180, minDurationMinutes: 0,
    stagnationLimit: 4, errorRetryMax: 2, polishPasses: 0,
    requireVerifierSignoff: false, plateauStrategy: 'fork_and_flush',
    autoRelay: true, maxRelays: 3,
  }),
  max_quality: Object.freeze({
    id: 'max_quality',
    label: '深度打磨',
    description: '完成实现后再精修两轮，交由独立审查确认。',
    maxIterations: 60,
    budgetMinutes: 480,
    minDurationMinutes: 0,
    stagnationLimit: 5,
    errorRetryMax: 4,
    polishPasses: 2,
    requireVerifierSignoff: true,
    plateauStrategy: 'fork_and_flush',
    autoRelay: true,
    maxRelays: 12,
  }),
  autoresearch: Object.freeze({
    id: 'autoresearch',
    label: '指标优化',
    description: '建立基线，逐次比较实验结果，保留有实测收益的改动。',
    maxIterations: 80,
    budgetMinutes: 600,
    minDurationMinutes: 0,
    stagnationLimit: 6,
    errorRetryMax: 4,
    polishPasses: 0,
    requireVerifierSignoff: false,
    plateauStrategy: 'fork_and_flush',
    autoRelay: true,
    maxRelays: 16,
  }),
  verify_loop: Object.freeze({
    id: 'verify_loop',
    label: '命令验收',
    description: '按清单完成任务，验收命令成功后结束。',
    maxIterations: 20,
    budgetMinutes: 180,
    minDurationMinutes: 0,
    stagnationLimit: 3,
    errorRetryMax: 2,
    polishPasses: 0,
    requireVerifierSignoff: false,
    plateauStrategy: 'nudge',
    autoRelay: false,
    maxRelays: 0,
  }),
});

export const DEFAULTS = Object.freeze({
  preset: 'max_quality',
  maxIterations: PRESETS.max_quality.maxIterations,
  hardMaxIterations: 200,
  budgetMinutes: PRESETS.max_quality.budgetMinutes,
  hardMaxBudgetMinutes: 2880,
  hardMaxMinDurationMinutes: 1440,
  minDurationGraceRatio: 0.95, // 达到目标最低时长的 95% 且当前波次全绿验收时允许优雅收官
  armedTtlMinutes: 30,         // armed 状态 30 分钟内未发消息自动过期，绝不跨天误劫持普通对话
  defaultAdoptTtlMinutes: 30,
  pausedErrorReviveWindowMinutes: 30, // 临时报错暂停后若在 30 分钟内恢复健康运行（如 Swarm/任务唤醒），自动复活续航
  waveRelayTranscriptBytes: 380 * 1024, // 单波次结束时 transcript 超过 380KB 即主动切新会话防上下文退化
  waveRelayMinWaveMinutes: 30,
  stagnationLimit: PRESETS.max_quality.stagnationLimit,
  errorRetryMax: PRESETS.max_quality.errorRetryMax,
  polishPasses: PRESETS.max_quality.polishPasses,
  maxPolishPasses: 10,
  maxRelays: PRESETS.max_quality.maxRelays,
  hardMaxRelays: 24,
  verifyTimeoutMs: 90000,
  completionPromise: '<PERSIST_DONE>',
  relayedPromise: '<PERSIST_RELAYED>',
  blockedPrefix: '<PERSIST_BLOCKED',
});

/** 动态解析工程根目录（绝不在顶层冻结，防测试污染生产状态） */
export function resolveProjectRoot() {
  const explicitRoot = process.env.AGPERSIST_ROOT;
  if (explicitRoot && String(explicitRoot).trim()) {
    return path.resolve(String(explicitRoot).trim());
  }
  const markerPath = path.join(PLUGIN_DIR, '.agpersist-deployed.json');
  try {
    if (fs.existsSync(markerPath)) {
      const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
      if (marker && typeof marker.sourceRoot === 'string' && marker.sourceRoot.trim()) {
        return path.resolve(marker.sourceRoot.trim());
      }
    }
  } catch {
    // 忽略标记读取异常
  }
  const parentDir = path.resolve(PLUGIN_DIR, '..');
  if (path.basename(parentDir).toLowerCase() === 'plugins') {
    return path.join(os.homedir(), '.gemini', 'antigravity-persist-data');
  }
  return parentDir;
}

/** 动态解析状态目录：AGPERSIST_STATE_DIR > <projectRoot>/state */
export function resolveStateDir() {
  const explicit = process.env.AGPERSIST_STATE_DIR;
  const dir = explicit && String(explicit).trim()
    ? path.resolve(String(explicit).trim())
    : path.join(resolveProjectRoot(), 'state');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function resolveSessionsDir() {
  const dir = path.join(resolveStateDir(), 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function sanitizeSessionKey(conversationId) {
  const raw = String(conversationId || '').trim();
  if (!raw) return 'default';
  const safe = raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 96);
  return safe || 'default';
}

export function sessionFilePath(conversationId) {
  return path.join(resolveSessionsDir(), `${sanitizeSessionKey(conversationId)}.json`);
}

export function handoffFilePath(conversationId) {
  return path.join(resolveSessionsDir(), `${sanitizeSessionKey(conversationId)}.handoff.md`);
}

export function experimentsFilePath(conversationId) {
  return path.join(resolveSessionsDir(), `${sanitizeSessionKey(conversationId)}.experiments.jsonl`);
}

export function relayEndpointPath() {
  return path.join(resolveStateDir(), '.ls-relay.json');
}

/** 捕获本机 LS 连接信息（由 MCP Server 或 run_command 中的 agpersist bind-ls 刷新） */
export function captureRelayEndpointFromEnv() {
  const addr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  const projectId = String(process.env.ANTIGRAVITY_PROJECT_ID || '').trim();
  if (!addr || !csrf) return null;
  const rec = { addr, csrf, projectId, updatedAt: new Date().toISOString() };
  try {
    writeJsonAtomic(relayEndpointPath(), rec);
  } catch {
    // 忽略缓存失败
  }
  return rec;
}

export function readRelayEndpoint() {
  const envAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const envCsrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (envAddr && envCsrf) {
    return {
      addr: envAddr,
      csrf: envCsrf,
      projectId: String(process.env.ANTIGRAVITY_PROJECT_ID || '').trim(),
    };
  }
  const cached = readJsonSafe(relayEndpointPath(), null);
  if (cached && cached.addr && cached.csrf) return cached;
  return null;
}

const RENAME_BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);

/** Windows 友好原子写：临时文件 + fsync + 忙重试 rename */
export function writeFileAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, content, 'utf8');
    try { fs.fsyncSync(fd); } catch { /* ignore */ }
    fs.closeSync(fd);
    fd = undefined;
    for (let i = 0; i < 5; i++) {
      try {
        fs.renameSync(tmp, file);
        return file;
      } catch (err) {
        if (!RENAME_BUSY.has(err?.code) || i === 4) throw err;
        const until = Date.now() + 40 * (i + 1);
        while (Date.now() < until) { /* spin */ }
      }
    }
    return file;
  } catch (err) {
    try { if (fd !== undefined) fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

export function writeJsonAtomic(file, obj) {
  return writeFileAtomic(file, JSON.stringify(obj, null, 2) + '\n');
}

export function readJsonSafe(file, fallback = null) {
  try {
    if (!fs.existsSync(file)) return fallback;
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/** 纯 ASCII ProtoJSON 编码，100% 免疫中文 Windows CP936 管道乱码与静默丢包 */
export function asciiSafeJson(obj) {
  return JSON.stringify(obj ?? {}).replace(
    /[\u007f-\uffff]/g,
    (ch) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'),
  );
}

export function emitHookJson(obj) {
  try {
    process.stdout.write(asciiSafeJson(obj) + '\n');
  } catch {
    try { process.stdout.write('{}\n'); } catch { /* fail-open */ }
  }
}

export async function readStdinJson() {
  const chunks = [];
  try {
    for await (const chunk of process.stdin) chunks.push(chunk);
  } catch {
    return {};
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function appendAudit(event, data = {}) {
  try {
    const logPath = path.join(resolveStateDir(), 'audit.jsonl');
    try {
      const st = fs.statSync(logPath);
      if (st.size > 1024 * 1024) {
        try { fs.renameSync(logPath, `${logPath}.1`); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
    fs.appendFileSync(logPath, JSON.stringify({ ts: new Date().toISOString(), event, ...data }) + '\n', 'utf8');
  } catch {
    // 审计绝不能阻断主循环
  }
}

export function clampInt(val, fallback, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function resolvePreset(name) {
  const key = String(name || '').trim().toLowerCase();
  if (key === 'adaptive') return PRESETS.adaptive;
  if (key === 'autoresearch' || key === 'research' || key === 'metric') return PRESETS.autoresearch;
  if (key === 'verify_loop' || key === 'verify' || key === 'fast' || key === 'standard') return PRESETS.verify_loop;
  return PRESETS.max_quality;
}

export function normalizePhase(phase, fallback = 'planning') {
  const p = String(phase || '').trim().toLowerCase();
  return VALID_PHASES.includes(p) ? p : fallback;
}

export function normalizeChecklist(items) {
  if (!Array.isArray(items)) return [];
  const out = [];
  for (let i = 0; i < items.length; i++) {
    const raw = items[i];
    if (typeof raw === 'string' && raw.trim()) {
      out.push({ id: `item_${i + 1}`, title: raw.trim(), status: 'pending', note: '' });
    } else if (raw && typeof raw === 'object' && String(raw.title || '').trim()) {
      const st = ['pending', 'in_progress', 'done', 'skipped'].includes(raw.status) ? raw.status : 'pending';
      out.push({
        id: String(raw.id || `item_${i + 1}`),
        title: String(raw.title).trim(),
        status: st,
        note: String(raw.note || '').trim(),
      });
    }
  }
  return out;
}

/** 校验 armed 状态是否仍在有效 TTL 窗口内 */
export function isArmedFresh(state, ttlMinutes = DEFAULTS.armedTtlMinutes, nowMs = Date.now()) {
  if (!state || state.status !== 'armed') return false;
  const ts = Date.parse(state.updatedAt || state.startedAt || '');
  if (!Number.isFinite(ts)) return false;
  return nowMs >= ts && (nowMs - ts) <= ttlMinutes * 60000;
}

/** 校验因临时错误暂停的会话是否允许在恢复健康执行时自动复活（绝不复活配额/鉴权/取消/已过期的会话） */
export function canAutoRevivePausedError(state, nowMs = Date.now()) {
  if (!state || state.status !== 'paused_error') return false;
  if (state.pausedErrorRecoverable === false) return false;
  if (elapsedMinutes(state, nowMs) >= (state.budgetMinutes || DEFAULTS.budgetMinutes)) return false;
  const ts = Date.parse(state.updatedAt || '');
  if (!Number.isFinite(ts)) return false;
  return (nowMs - ts) <= DEFAULTS.pausedErrorReviveWindowMinutes * 60000;
}

/** 将因瞬时错误误停但实际已恢复健康的会话无损复活回 active 状态 */
export function reviveFromPausedError(state, source = 'healthy_turn', now = new Date().toISOString()) {
  if (!state) return state;
  const prevPhase = normalizePhase(state.phaseBeforeError, '');
  const fallbackPhase = (state.checklist || []).length > 0 ? 'building' : 'planning';
  const restoredPhase = (prevPhase && !['armed', 'paused', 'completed', 'cancelled', 'blocked'].includes(prevPhase))
    ? prevPhase
    : fallbackPhase;
  state.status = 'active';
  state.phase = restoredPhase;
  state.phaseBeforeError = '';
  state.pausedErrorRecoverable = true;
  state.consecutiveErrors = 0;
  state.stopReason = '';
  state.finishedAt = null;
  state.history = Array.isArray(state.history) ? state.history : [];
  state.history.push({
    at: now,
    iter: state.iterations || 0,
    event: 'auto_revived_from_error',
    detail: `由 ${source} 确认上游已恢复健康，自动复活至 phase=${restoredPhase}`,
  });
  saveSession(state);
  appendAudit('auto_revived_from_error', {
    conversationId: state.conversationId,
    source,
    restoredPhase,
  });
  return state;
}

/** 按最低持续时长自动放大时间上限、轮次上限与接力上限，避免中途被默认小阈值掐断 */
export function applyDurationScaling(state) {
  const minMin = clampInt(state.minDurationMinutes, 0, 0, DEFAULTS.hardMaxMinDurationMinutes);
  state.minDurationMinutes = minMin;
  if (minMin > 0) {
    if (!state.fixedLimits?.budgetMinutes) state.budgetMinutes = Math.max(
      clampInt(state.budgetMinutes, DEFAULTS.budgetMinutes, 1, DEFAULTS.hardMaxBudgetMinutes),
      Math.min(DEFAULTS.hardMaxBudgetMinutes, minMin + 90),
    );
    if (!state.fixedLimits?.maxIterations) state.maxIterations = Math.max(
      clampInt(state.maxIterations, DEFAULTS.maxIterations, 1, DEFAULTS.hardMaxIterations),
      Math.min(DEFAULTS.hardMaxIterations, Math.ceil(minMin / 3)),
    );
    if (state.autoRelay && !state.fixedLimits?.maxRelays) {
      state.maxRelays = Math.max(
        clampInt(state.maxRelays, DEFAULTS.maxRelays, 0, DEFAULTS.hardMaxRelays),
        Math.min(DEFAULTS.hardMaxRelays, Math.ceil(minMin / 20)),
      );
    }
  }
  return state;
}

/** 链路 ID 在跨会话接力时保持不变；同一对话的新任务必须有独立 ID。 */
export function createSessionState(opts = {}) {
  const now = new Date().toISOString();
  const preset = resolvePreset(opts.preset);
  const conversationId = String(opts.conversationId || 'default').trim() || 'default';
  const status = opts.status === 'armed' ? 'armed' : 'active';
  const phase = status === 'armed'
    ? 'armed'
    : normalizePhase(opts.phase, (opts.checklist && opts.checklist.length > 0) ? 'building' : 'planning');

  const metricCmd = String(opts.metricCmd || '').trim();
  const metricDirection = String(opts.metricDirection || 'higher').toLowerCase() === 'lower' ? 'lower' : 'higher';
  const targetMetric = opts.targetMetric !== undefined && opts.targetMetric !== null && opts.targetMetric !== ''
    ? Number(opts.targetMetric)
    : null;

  const state = {
    version: 4,
    runId: opts.runId || crypto.randomUUID(),
    armId: opts.armId || (status === 'armed' ? crypto.randomUUID() : ''),
    fixedLimits: opts.fixedLimits ?? Object.fromEntries(
      ['budgetMinutes', 'maxIterations', 'maxRelays'].filter(k => opts[k] != null).map(k => [k, true]),
    ),
    conversationId,
    preset: preset.id,
    status,
    phase,
    goal: String(opts.goal || '').trim(),
    modelName: String(opts.modelName || '').trim(),
    cwd: String(opts.cwd || process.cwd()),
    projectId: String(opts.projectId || process.env.ANTIGRAVITY_PROJECT_ID || ''),
    environmentId: String(opts.environmentId || ''),
    artifactDirectoryPath: String(opts.artifactDirectoryPath || ''),
    verifyCmd: String(opts.verifyCmd || '').trim(),
    guardCmd: String(opts.guardCmd || '').trim(),
    verifyTimeoutMs: clampInt(opts.verifyTimeoutMs, DEFAULTS.verifyTimeoutMs, 5000, 600000),
    requiredFiles: Array.isArray(opts.requiredFiles)
      ? opts.requiredFiles.map((f) => String(f || '').trim()).filter(Boolean)
      : [],
    checklist: normalizeChecklist(opts.checklist),
    completionPromise: String(opts.completionPromise || DEFAULTS.completionPromise).trim() || DEFAULTS.completionPromise,
    maxIterations: clampInt(opts.maxIterations, preset.maxIterations, 1, DEFAULTS.hardMaxIterations),
    budgetMinutes: clampInt(opts.budgetMinutes, preset.budgetMinutes, 1, DEFAULTS.hardMaxBudgetMinutes),
    pausedMs: Math.max(0, Number(opts.pausedMs) || 0),
    wavePausedMs: Math.max(0, Number(opts.wavePausedMs) || 0),
    pausedAt: null,
    phaseBeforePause: '',
    minDurationMinutes: clampInt(opts.minDurationMinutes, preset.minDurationMinutes || 0, 0, DEFAULTS.hardMaxMinDurationMinutes),
    sprintStartedAt: String(opts.sprintStartedAt || now),
    wave: clampInt(opts.wave, 1, 1, 99),
    waveStartedAt: String(opts.waveStartedAt || now),
    wavesCompleted: Array.isArray(opts.wavesCompleted) ? opts.wavesCompleted : [],
    stagnationLimit: clampInt(opts.stagnationLimit, preset.stagnationLimit, 2, 15),
    errorRetryMax: clampInt(opts.errorRetryMax, preset.errorRetryMax, 0, 6),
    requirePill: Boolean(opts.requirePill),
    triggerInputHash: String(opts.triggerInputHash || ''),
    requireVerifierSignoff: opts.requireVerifierSignoff !== undefined
      ? Boolean(opts.requireVerifierSignoff)
      : preset.requireVerifierSignoff,
    verifierSignoff: null,
    polishPasses: clampInt(opts.polishPasses, preset.polishPasses, 0, DEFAULTS.maxPolishPasses),
    polishCompleted: 0,
    plateauStrategy: ['nudge', 'fork_and_flush'].includes(opts.plateauStrategy) ? opts.plateauStrategy : preset.plateauStrategy,
    forkRoundsTriggered: 0,
    metricCmd,
    metricDirection,
    metricRegex: String(opts.metricRegex || '').trim(),
    targetMetric: Number.isFinite(targetMetric) ? targetMetric : null,
    baselineMetric: null,
    bestMetric: null,
    experimentCount: 0,
    experimentsNoImproveStreak: 0,
    autoRelay: opts.autoRelay !== undefined ? Boolean(opts.autoRelay) : preset.autoRelay,
    maxRelays: clampInt(opts.maxRelays, preset.maxRelays, 0, DEFAULTS.hardMaxRelays),
    relayCount: clampInt(opts.relayCount, 0, 0, DEFAULTS.hardMaxRelays),
    parentConversationId: String(opts.parentConversationId || ''),
    nextConversationId: '',
    pendingRelayReason: '',
    iterations: 0,
    consecutiveStagnations: 0,
    consecutiveErrors: 0,
    pausedErrorRecoverable: true,
    phaseBeforeError: '',
    lastFingerprint: '',
    lastProgressSummary: '',
    lastVerify: null,
    lastGate: null,
    stopReason: '',
    blockedReason: '',
    evidence: [],
    history: [],
    startedAt: now,
    updatedAt: now,
    finishedAt: null,
  };

  return applyDurationScaling(state);
}

export function loadSession(conversationId) {
  const state = readJsonSafe(sessionFilePath(conversationId), null);
  if (state) remember(state);
  return state;
}

// 保存读取时的版本，避免长耗时验收/接力用旧结果覆盖期间的暂停或取消。
const revisions = new WeakMap();
function remember(state) {
  revisions.set(state, {
    phase: state.phase, status: state.status, revision: state.revision,
    updatedAt: state.updatedAt, runId: state.runId,
  });
}

const paused = s => String(s || '').startsWith('paused') || s === 'blocked';
const workPhase = p => ['planning', 'building', 'reviewing', 'polishing', 'verifying'].includes(p);

export function canResumeSession(state) {
  return Boolean(state?.goal && paused(state.status)
    && state.iterations < state.maxIterations
    && elapsedMinutes(state) < state.budgetMinutes);
}

function restartClock(state, now) {
  const from = Date.parse(state.pausedAt || '');
  if (Number.isFinite(from)) {
    const delta = Math.max(0, now - from);
    state.pausedMs = (state.pausedMs || 0) + delta;
    state.wavePausedMs = (state.wavePausedMs || 0) + delta;
  }
  state.pausedAt = null;
}

export function resumeSession(state) {
  if (!canResumeSession(state)) return false;
  state.pausedAt ||= state.finishedAt || state.updatedAt;
  restartClock(state, Date.now());
  const phase = state.phaseBeforePause || state.phaseBeforeError;
  Object.assign(state, {
    status: 'active',
    phase: workPhase(phase) ? phase : (state.checklist?.length ? 'building' : 'planning'),
    finishedAt: null, phaseBeforePause: '', phaseBeforeError: '', pausedErrorRecoverable: true,
    stopReason: '', blockedReason: '', pendingRelayReason: '',
    consecutiveStagnations: 0, consecutiveErrors: 0, lastFingerprint: '',
    gateStreak: 0, gateFingerprint: '',
  });
  return true;
}

export function saveSession(state) {
  if (!state || !state.conversationId) return null;
  const file = sessionFilePath(state.conversationId);
  const prev = revisions.get(state);
  const now = new Date().toISOString();
  if (prev) {
    const disk = readJsonSafe(file);
    if (!disk || disk.revision !== prev.revision || disk.runId !== prev.runId || disk.updatedAt !== prev.updatedAt) {
      throw new Error('任务已在另一处更新，本次未覆盖。请刷新后重试。');
    }
  }
  if (paused(state.status)) {
    state.pausedAt ||= (paused(prev?.status) ? prev.updatedAt : now) || now;
    if (workPhase(prev?.phase)) state.phaseBeforePause = prev.phase;
  } else if (state.status === 'active' && state.pausedAt) {
    restartClock(state, Date.parse(now));
  } else if (['cancelled', 'completed', 'adopted', 'relayed'].includes(state.status)) {
    state.finishedAt ||= now;
  }
  state.updatedAt = now;
  state.revision = (state.revision || 0) + 1;
  writeJsonAtomic(file, state);
  remember(state);
  return state;
}

export function listSessions() {
  const dir = resolveSessionsDir();
  const list = [];
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      const rec = readJsonSafe(path.join(dir, name), null);
      if (rec && rec.conversationId) list.push(rec);
    }
  } catch { /* ignore */ }
  list.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  return list;
}

export function appendExperimentRecord(conversationId, record) {
  const file = experimentsFilePath(conversationId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(record) + '\n', 'utf8');
  return file;
}

export function readExperiments(conversationId, limit = 20) {
  const file = experimentsFilePath(conversationId);
  if (!fs.existsSync(file)) return [];
  try {
    const lines = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    const slice = limit > 0 ? lines.slice(-limit) : lines;
    return slice.map((l) => {
      try { return JSON.parse(l); } catch { return null; }
    }).filter(Boolean);
  } catch {
    return [];
  }
}

export function sha1Short(text) {
  return crypto.createHash('sha1').update(String(text || ''), 'utf8').digest('hex').slice(0, 12);
}

// 旧版历史以 finishedAt 为准；回看、验收或保存快照不会让已停止的计时器重新走动。
function clockMinutes(state, nowMs, wave) {
  if (!state || ['armed', 'adopted'].includes(state.status) || (state.status === 'cancelled' && !state.goal)) return 0;
  const start = Date.parse((wave ? state.waveStartedAt : state.sprintStartedAt) || state.startedAt || '');
  if (!Number.isFinite(start)) return 0;
  const cutoff = state.status === 'active' || !state.status
    ? nowMs : Date.parse(state.pausedAt || state.finishedAt || state.updatedAt || '');
  const excluded = Number((wave ? state.wavePausedMs : state.pausedMs) || 0);
  if (!Number.isFinite(cutoff)) return 0;
  return Math.max(0, (Math.min(nowMs, cutoff) - start - excluded) / 60000);
}

export function elapsedMinutes(state, nowMs = Date.now()) {
  return clockMinutes(state, nowMs, false);
}

/** 当前单个波次已耗时（分钟） */
export function waveElapsedMinutes(state, nowMs = Date.now()) {
  return clockMinutes(state, nowMs, true);
}

/** 目标最低持续时长的有效放行线（允许在最后 5% 收尾缓冲区优雅结束） */
export function effectiveMinDuration(state) {
  const minMin = Number(state?.minDurationMinutes || 0);
  if (minMin <= 0) return 0;
  return Math.max(1, minMin * DEFAULTS.minDurationGraceRatio);
}

export function remainingMinDuration(state, nowMs = Date.now()) {
  const minMin = Number(state?.minDurationMinutes || 0);
  if (minMin <= 0) return 0;
  return Math.max(0, minMin - elapsedMinutes(state, nowMs));
}

export function isMetricImproved(nextVal, prevBest, direction = 'higher') {
  if (!Number.isFinite(nextVal)) return false;
  if (!Number.isFinite(prevBest)) return true;
  return direction === 'lower' ? nextVal < prevBest : nextVal > prevBest;
}

/** 每轮以原目标为边界，而非预设项目类型。 */
export function waveFocusDirective(waveNum) {
  const wave = Math.max(1, Number(waveNum) || 1);
  if (wave === 1) return '明确交付标准，先完成用户需要的主要结果。';
  if (wave === 2) return '依据上一轮结果，检查一条真实使用路径，优先处理影响最大的遗漏。';
  if (wave === 3) return '换一个边界条件复核结果；用前后对比判断是否值得保留改动。';
  return '根据已有证据选择尚未解决的风险，优先复现并修复。不要重复旧工作或自行扩展需求。';
}

export function nextAction(state) {
  if (!state) return '';
  const items = state.checklist || [];
  const open = items.find(i => i.status === 'in_progress') || items.find(i => i.status === 'pending');
  if (state.status === 'armed') return '在对话中发送任务后开始计时';
  if (state.status === 'completed') return '已完成';
  if (state.status === 'relayed') return '已转交新对话';
  if (state.status === 'cancelled') return '已停止';
  if (state.status === 'blocked') return state.blockedReason || '需要补充信息';
  if (state.status !== 'active') return state.stopReason || '已暂停';
  if (open) return open.title;
  if (state.phase === 'planning') return waveFocusDirective(state.wave);
  if (state.lastGate?.passed === false && state.lastGate.failures?.length) return state.lastGate.failures[0].split('\n')[0].slice(0, 160);
  if (state.metricCmd && state.bestMetric == null) return '测量基线指标';
  if (state.phase === 'building' && !items.length && !state.lastProgressSummary) return '完成首项交付，记录成果和依据';
  if (state.polishCompleted < state.polishPasses) return '完成第 ' + (state.polishCompleted + 1) + ' 轮精修并记录变化';
  if (state.requireVerifierSignoff && state.verifierSignoff?.verdict !== 'PASS') return '提交独立审查，处理未通过的问题';
  return '核对交付结果并完成验收';
}

export function renderHandoffMarkdown(state) {
  const elapsed = elapsedMinutes(state);
  const rem = remainingMinDuration(state);
  const checklistLines = (state.checklist || []).length > 0
    ? state.checklist.map((item) => {
        const mark = item.status === 'done' ? 'x' : item.status === 'skipped' ? '-' : ' ';
        const note = item.note ? ` — ${item.note}` : '';
        return `- [${mark}] \`${item.id}\` ${item.title}${note}`;
      }).join('\n')
    : '- （新波次待拆解清单）';

  const wavesBlock = (state.wavesCompleted || []).length > 0
    ? state.wavesCompleted.map((w) => `- **Wave #${w.wave}**（累计 ${w.elapsedMin}m @ ${w.finishedAt}）：${w.summary || '验收通过'}`).join('\n')
    : '- 尚无已封板波次（当前为 Wave #1）';

  const exps = readExperiments(state.conversationId, 8);
  const expBlock = exps.length > 0
    ? [
        '| # | 状态 | 指标值 | 变化 | 假设与改动 |',
        '|---:|:---|---:|---:|:---|',
        ...exps.map((e) => `| ${e.seq} | ${e.decision} | ${e.metric ?? 'n/a'} | ${e.delta ?? '-'} | ${String(e.hypothesis || '').replace(/\|/g, '/').slice(0, 80)} |`),
      ].join('\n')
    : '- （尚无量化实验记录）';

  const signoffBlock = state.verifierSignoff
    ? `- 结论：\`${state.verifierSignoff.verdict}\`（by ${state.verifierSignoff.reviewer || 'verifier'} @ ${state.verifierSignoff.at}）\n- 摘要：${state.verifierSignoff.summary || ''}`
    : (state.requireVerifierSignoff ? '- 当前波次尚未完成独立对抗审查签字' : '- 未强制要求独立签字');

  const verifyBlock = state.lastVerify
    ? [
        `- 门禁命令：\`${state.verifyCmd || '(无)'}\``,
        `- 最近结果：${state.lastVerify.passed ? 'PASS' : 'FAIL'} (exit=${state.lastVerify.exitCode ?? 'n/a'} @ ${state.lastVerify.at || ''})`,
        state.lastVerify.summary ? `- 摘要：${state.lastVerify.summary}` : '',
      ].filter(Boolean).join('\n')
    : `- 门禁命令：\`${state.verifyCmd || '(未配置)'}\``;

  const recentHist = (state.history || []).slice(-8).map(
    (h) => `- [${h.at}] iter=${h.iter} ${h.event}: ${h.detail || ''}`,
  ).join('\n') || '- 无';

  return [
    `# Antigravity ∞ Persistent Mode · 多波次交接快照`,
    '',
    `- **会话 ID**：\`${state.conversationId}\`（接力代数：${state.relayCount}/${state.maxRelays}，当前波次：Wave #${state.wave}）`,
    `- **模式预设**：\`${state.preset}\` | **状态**：\`${state.status}\` | **阶段 Hat**：\`${state.phase}\``,
    `- **总冲刺时钟**：已运行 **${elapsed.toFixed(1)} 分钟**${state.minDurationMinutes > 0 ? ` / 最低目标 **${state.minDurationMinutes} 分钟**（还剩 **${rem.toFixed(1)} 分钟**）` : ''} | 上限 ${state.budgetMinutes} 分钟`,
    `- **迭代/精修**：\`${state.iterations}/${state.maxIterations}\` 轮 | 精修 \`${state.polishCompleted}/${state.polishPasses}\``,
    `- **工作目录**：\`${state.cwd}\`${state.projectId ? ` | **Project ID**：\`${state.projectId}\`` : ''}`,
    `- **停止/交接原因**：${state.stopReason || '运行中'}`,
    '',
    '## 任务总目标',
    state.goal || '（未填写）',
    '',
    '## 已完成历史波次（勿重复返工，须在其基础上继续跃升）',
    wavesBlock,
    '',
    '## 当前波次里程碑清单',
    checklistLines,
    '',
    '## 下一步',
    nextAction(state),
    '',
    '## 交付证据',
    ...(state.evidence?.length ? state.evidence.slice(-12).map(e => '- ' + e) : ['- 暂无']),
    '',
    '## 最近进展摘要',
    state.lastProgressSummary || '（尚无手动 checkpoint 摘要）',
    '',
    '## 独立对抗审查签字',
    signoffBlock,
    '',
    '## 机械验收门禁',
    verifyBlock,
    '',
    '## 实验爬山账本（Autoresearch）',
    state.metricCmd ? `- 指标命令：\`${state.metricCmd}\`（方向：${state.metricDirection}，基线=${state.baselineMetric ?? '未测'}，最优=${state.bestMetric ?? '未测'}，目标=${state.targetMetric ?? '持续爬高'}）` : '- 未启用指标爬山',
    expBlock,
    '',
    '## 最近事件轨迹',
    recentHist,
    '',
  ].join('\n');
}

export function writeHandoffSnapshot(state) {
  const md = renderHandoffMarkdown(state);
  const primary = handoffFilePath(state.conversationId);
  try { writeFileAtomic(primary, md); } catch { /* ignore */ }
  if (state.artifactDirectoryPath) {
    try {
      writeFileAtomic(path.join(state.artifactDirectoryPath, 'scratch', 'PERSIST_HANDOFF.md'), md);
    } catch { /* ignore */ }
  }
  return primary;
}

export function hatDirective(state) {
  const tip = {
    planning: '拆成少量可验收的步骤，用 persist_checkpoint(updates=…, phase="building") 记录后开工。',
    building: '推进当前缺口。用 persist_checkpoint 更新原清单项的 id、status、summary 和实际证据，避免重复新增。',
    reviewing: state.requireVerifierSignoff
      ? '请独立代理复核实际交付物，用 persist_signoff 记录真实结论；不通过则修复，无法审查请说明阻塞。'
      : '核对真实结果，修复遗漏，不需要额外签字。',
    polishing: state.polishPasses > state.polishCompleted
      ? '每次只修正一个有依据的缺口，记录前后变化并调用 persist_checkpoint(polishDelta=1, summary=…)。'
      : '对比当前结果和目标，仅保留有证据的改进。',
    verifying: '对照原始要求逐项确认结果，末行单独写 ' + state.completionPromise + ' 交由插件验收。',
  };
  return '下一步：' + nextAction(state) + '。' + (tip[state.phase] || '');
}

export function buildMissionBrief(state, mode = 'start') {
  const elapsed = elapsedMinutes(state);
  const open = (state.checklist || []).filter(i => !['done', 'skipped'].includes(i.status));
  const latest = state.wavesCompleted?.at(-1);
  const initial = !['active', 'resume'].includes(mode);
  const goal = !initial && state.goal.length > 600
    ? state.goal.slice(0, 500) + '…（完整目标见 ' + handoffFilePath(state.conversationId) + '）' : state.goal;
  const gates = [
    state.preset === 'adaptive' && '记录已完成清单项、验收通过的产物或附有证据的进度摘要',
    state.verifyCmd && '验收：' + state.verifyCmd,
    state.guardCmd && '回归：' + state.guardCmd,
    state.requiredFiles?.length && '非空产物：' + state.requiredFiles.join('、'),
    state.metricCmd && '用 persist_experiment 比较指标（' + state.metricDirection + '），当前最优 ' + (state.bestMetric ?? '未测') + '，目标 ' + (state.targetMetric ?? '改进基线'),
    state.polishPasses && '精修 ' + state.polishCompleted + '/' + state.polishPasses + '，每次记录实际变化',
    state.requireVerifierSignoff && '独立审查 persist_signoff：' + (state.verifierSignoff?.verdict || '未签'),
  ].filter(Boolean);
  return [
    `<!-- AGPERSIST:MISSION v4 mode=${mode} preset=${state.preset} wave=${state.wave} phase=${state.phase} cid=${state.conversationId} -->`,
    `持久任务 · ${resolvePreset(state.preset).label} · 第 ${state.wave} 波 · 续跑 ${state.iterations}/${state.maxIterations} · 已用 ${elapsed.toFixed(1)}/${state.budgetMinutes} 分钟`,
    '用户目标：' + goal,
    state.minDurationMinutes > 0
      ? `持续优化目标 ${state.minDurationMinutes} 分钟，剩余约 ${remainingMinDuration(state).toFixed(1)} 分钟。每波验收后由插件判断是否继续，不要等待凑时长。`
      : '满足交付条件就结束，不按轮次或耗时凑量。',
    latest && '上一波结果：' + latest.summary,
    state.lastProgressSummary && '上次进展：' + state.lastProgressSummary.slice(0,360),
    open.length && '待办：' + open.slice(0, 6).map(i => '[' + i.id + '] ' + i.title).join('；'),
    hatDirective(state),
    gates.length && '验收条件：' + gates.join('；'),
    initial && state.autoRelay && state.maxRelays > 0 && '需要跨会话接力且未绑定工作区时，可执行 node "' + path.join(resolveProjectRoot(), 'bin', 'agpersist.mjs') + '" bind-ls。',
    '按原目标工作。用户新要求、暂停和停止优先。里程碑通过 persist_checkpoint 记录进展和依据；若需等待外部事件，用宿主等待能力，不要反复查询。',
    '完成本波后直接报告成果，最后独立一行写 ' + state.completionPromise + '。确实需要用户输入或外部权限时写 <PERSIST_BLOCKED: 缺少的条件>。',
    '<!-- /AGPERSIST:MISSION -->',
  ].filter(Boolean).join('\n');
}

export function osHomeDir() {
  return os.homedir();
}
