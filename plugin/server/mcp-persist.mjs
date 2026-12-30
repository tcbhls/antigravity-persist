#!/usr/bin/env node
// plugin/server/mcp-persist.mjs
// 零第三方依赖原生 Stdio MCP Server v4.0（支持 Time-Box 多小时多波次冲刺 + MCP Apps 侧栏 HUD）

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  PRESETS,
  DEFAULTS,
  canResumeSession, effectiveMinDuration, isArmedFresh, nextAction, resumeSession,
  appendAudit,
  appendExperimentRecord,
  applyDurationScaling,
  canAutoRevivePausedError,
  captureRelayEndpointFromEnv,
  clampInt,
  createSessionState,
  elapsedMinutes,
  isMetricImproved,
  listSessions,
  loadSession,
  normalizeChecklist,
  readExperiments,
  remainingMinDuration,
  reviveFromPausedError,
  saveSession,
  writeHandoffSnapshot,
} from '../lib/core.mjs';
import { extractNaturalDurationMinutes } from '../lib/parser.mjs';
import { triggerAutoRelay } from '../lib/relay.mjs';
import { evaluateCompletionGate, runMetricEvaluation } from '../lib/verifier.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_HTML_PATH = path.resolve(HERE, '..', 'ui', 'persist-panel.html');
export const APP_URI = 'ui://antigravity-persist/panel.html';

const SERVER_INFO = {
  name: 'antigravity-persist',
  version: '4.0.0',
};

export const TOOLS = [
  {
    name: 'open_persist_panel',
    title: '∞ 持久冲刺',
    description:
      '打开持久模式面板。按目标完成，或指定持续时间；可查看下一步、暂停、恢复、验收和查看近期任务。',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: '可选会话 ID（省略时自动绑定当前会话）。' },
      },
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ['model', 'app'],
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: '∞ 持久冲刺' },
          { type: 'global', title: '∞ 持久冲刺' },
        ],
      },
    },
  },
  {
    name: 'persist_arm',
    title: '预备/解除 ∞ 持久模式开关',
    description:
      '预备或关闭下一条持久任务，在 30 分钟内发送。新对话请使用面板徽章绑定。',
    inputSchema: {
      type: 'object',
      properties: {
        armId: { type: 'string', description: '解除预备时用于确认同一枚徽章。' },
        metricRegex: { type: 'string' },
        stagnationLimit: { type: 'number' },
        requiredFiles: { type: 'array', items: { type: 'string' } },
        armed: { type: 'boolean', description: 'true 开启预备，false 解除预备，默认 true。' },
        preset: { type: 'string', enum: ['adaptive', 'max_quality', 'autoresearch', 'verify_loop'] },
        minDurationMinutes: { type: 'number', description: '最低持续冲刺时长（分钟，如 300=5小时；0 表示不限时长底线）。' },
        verifyCmd: { type: 'string' },
        guardCmd: { type: 'string' },
        metricCmd: { type: 'string' },
        metricDirection: { type: 'string', enum: ['higher', 'lower'] },
        targetMetric: { type: 'number' },
        maxIterations: { type: 'number' },
        budgetMinutes: { type: 'number' },
        polishPasses: { type: 'number' },
        requireVerifierSignoff: { type: 'boolean' },
        autoRelay: { type: 'boolean' },
        maxRelays: { type: 'number' },
        plateauStrategy: { type: 'string', enum: ['fork_and_flush', 'nudge'] },
        requirePill: { type: 'boolean', description: '设为 true 时严格要求下一条消息携带输入框 ∞ Pill 才点火，防跨标签或移除徽章后误触发。' },
        cwd: { type: 'string' },
        conversationId: { type: 'string' },
      },
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  {
    name: 'persist_start',
    title: '立即启动 ∞ 持久化自主任务',
    description:
      '仅在用户要求新持久任务时启动。已有任务不会重置；更新进度请用 persist_checkpoint。',
    inputSchema: {
      type: 'object',
      required: ['goal'],
      properties: {
        goal: { type: 'string', description: '任务的完整总目标描述。' },
        preset: { type: 'string', enum: ['adaptive', 'max_quality', 'autoresearch', 'verify_loop'] },
        minDurationMinutes: { type: 'number', description: '最低持续冲刺时长（分钟，如 300=5小时；省略时自动从 goal 中识别）。' },
        checklist: { type: 'array', items: { type: 'string' } },
        verifyCmd: { type: 'string' },
        guardCmd: { type: 'string' },
        metricCmd: { type: 'string' },
        metricDirection: { type: 'string', enum: ['higher', 'lower'] },
        metricRegex: { type: 'string' },
        targetMetric: { type: 'number' },
        requiredFiles: { type: 'array', items: { type: 'string' } },
        maxIterations: { type: 'number' },
        budgetMinutes: { type: 'number' },
        polishPasses: { type: 'number' },
        requireVerifierSignoff: { type: 'boolean' },
        autoRelay: { type: 'boolean' },
        maxRelays: { type: 'number' },
        stagnationLimit: { type: 'number' },
        completionPromise: { type: 'string' },
        cwd: { type: 'string' },
        conversationId: { type: 'string' },
      },
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  {
    name: 'persist_status',
    title: '查询持久化任务状态与面板快照',
    description: '读取当前会话（及全部会话）的持久化任务进度、Wave 波次、总冲刺时钟、阶段、清单、独立审查结论与实验账本。',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' },
        all: { type: 'boolean' },
        panel: { type: 'boolean' },
        followArmId: { type: 'string' },
      },
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  {
    name: 'persist_checkpoint',
    title: '更新里程碑和阶段',
    description: '更新阶段、清单项状态、精修轮次计数、证据路径与进展摘要，并同步落盘 PERSIST_HANDOFF.md。',
    inputSchema: {
      type: 'object',
      properties: {
        phase: { type: 'string', enum: ['planning', 'building', 'reviewing', 'polishing', 'verifying'] },
        summary: { type: 'string' },
        polishDelta: { type: 'number' },
        updates: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'done', 'skipped'] },
              note: { type: 'string' },
            },
          },
        },
        evidence: { type: 'array', items: { type: 'string' } },
        verifyCmd: { type: 'string' },
        guardCmd: { type: 'string' },
        conversationId: { type: 'string' },
      },
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  {
    name: 'persist_signoff',
    title: '记录独立对抗审查签字 (Verifier Sign-off)',
    description: '记录独立子代理（Verifier / Critic）对当前波次成果的对抗式复核结果。',
    inputSchema: {
      type: 'object',
      required: ['verdict', 'summary'],
      properties: {
        verdict: { type: 'string', enum: ['PASS', 'FAIL'] },
        reviewer: { type: 'string' },
        summary: { type: 'string' },
        findings: { type: 'array', items: { type: 'string' } },
        evidence: { type: 'array', items: { type: 'string' } },
        conversationId: { type: 'string' },
      },
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  {
    name: 'persist_experiment',
    title: '执行一次量化爬山实验并记账 (Autoresearch)',
    description: '运行 metricCmd + guardCmd，对比历史最优值并返回 keep / discard / crash 决策，写入实验账本。',
    inputSchema: {
      type: 'object',
      required: ['hypothesis'],
      properties: {
        hypothesis: { type: 'string' },
        gitSha: { type: 'string' },
        metricCmd: { type: 'string' },
        guardCmd: { type: 'string' },
        conversationId: { type: 'string' },
      },
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  {
    name: 'persist_verify',
    title: '检查交付与验收条件',
    description: '独立运行当前波次的清单、必备文件、verifyCmd、guardCmd、指标门槛、精修与审查状态校验。',
    inputSchema: {
      type: 'object',
      properties: {
        verifyCmd: { type: 'string' },
        runId: { type: 'string' },
        skipSoftGates: { type: 'boolean' },
        conversationId: { type: 'string' },
      },
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  {
    name: 'persist_stop',
    title: '停止、暂停、恢复或手动接力任务',
    description: '控制持久化任务生命周期：cancelled / paused / resumed / completed / blocked / relay。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        mode: { type: 'string', enum: ['cancelled', 'paused', 'resumed', 'completed', 'blocked', 'relay'] },
        reason: { type: 'string' },
        conversationId: { type: 'string' },
      },
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
];

function resolveCid(args, meta) {
  return String(
    args?.conversationId
      || meta?.['antigravity.google/conversation_id']
      || process.env.ANTIGRAVITY_CONVERSATION_ID
      || 'default',
  ).trim() || 'default';
}

function buildPanelPayload(cid, opts = {}) {
  const now = Date.now();
  const show = (s) => s && !(s.status === 'adopted' || (s.status === 'armed' && !isArmedFresh(s))
    || (s.status === 'cancelled' && !s.goal));
  const sessions = (opts.panel || opts.all || opts.followArmId) ? listSessions().filter(show) : [];
  let current = loadSession(cid);
  if (opts.followArmId && cid === 'default') {
    const adopted = sessions.find(s => s.armId === opts.followArmId && s.conversationId !== 'default' && s.status !== 'relayed');
    if (adopted) { current = adopted; cid = adopted.conversationId; }
  }
  if (!show(current)) current = null;
  const allSessions = sessions
    .filter(s => s.conversationId !== 'default' && s.status !== 'armed')
    .slice(0, 30)
    .map((s) => ({
      conversationId: s.conversationId,
      preset: s.preset || 'max_quality',
      status: s.status,
      phase: s.phase || 'building',
      wave: s.wave || 1,
      iterations: s.iterations || 0,
      maxIterations: s.maxIterations || 60,
      polishCompleted: s.polishCompleted || 0,
      polishPasses: s.polishPasses || 0,
      relayCount: s.relayCount || 0,
      maxRelays: s.maxRelays || 0,
      minDurationMinutes: s.minDurationMinutes || 0,
      elapsedMinutes: Number(elapsedMinutes(s).toFixed(1)),
      remainingMinutes: Number(remainingMinDuration(s).toFixed(1)),
      budgetMinutes: s.budgetMinutes || 480,
      runId: s.runId,
      nextConversationId: s.nextConversationId,
      summary: (s.lastProgressSummary || '').slice(0, 200),
      goal: (s.goal || '').slice(0, 120),
      bestMetric: s.bestMetric ?? null,
      verifierVerdict: s.verifierSignoff?.verdict || null,
      updatedAt: s.updatedAt,
    }));

  return {
    conversationId: cid,
    hasConversation: cid !== 'default',
    current: current ? {
      ...current,
      history: (current.history || []).slice(-10),
      nextAction: nextAction(current),
      canResume: canResumeSession(current),
      expiresAt: current.status === 'armed' ? Date.parse(current.updatedAt) + DEFAULTS.armedTtlMinutes * 60000 : null,
      elapsedSeconds: Math.floor(elapsedMinutes(current, now) * 60),
      effectiveMinMinutes: effectiveMinDuration(current),
      elapsedMinutes: Number(elapsedMinutes(current).toFixed(1)),
      remainingMinutes: Number(remainingMinDuration(current).toFixed(1)),
      experiments: readExperiments(cid, 12),
    } : null,
    presets: PRESETS,
    allSessions: opts.panel || opts.all ? allSessions : undefined,
    serverVersion: SERVER_INFO.version,
  };
}

function okResult(textOrObj, structured = null) {
  const text = typeof textOrObj === 'string' ? textOrObj : JSON.stringify(textOrObj, null, 2);
  const out = { content: [{ type: 'text', text }] };
  if (structured !== null) out.structuredContent = structured;
  return out;
}

function fail(message) {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

const isPending = s => s && (s.status === 'active' || s.status === 'blocked' || s.status.startsWith('paused'));

function recordGate(state, gate) {
  state.lastVerify = gate.verifyResult || null;
  state.lastGate = {
    passed: gate.passed, failures: gate.failures.map(f => f.slice(0, 350)),
    at: new Date().toISOString(), metric: gate.metricCheck?.value ?? null,
  };
}

export async function executeTool(name, args = {}, meta = {}) {
  const cid = resolveCid(args, meta);
  if (args.runId && ['persist_verify', 'persist_stop'].includes(name) && loadSession(cid)?.runId !== args.runId) {
    return fail('当前任务已变化，请刷新后再操作。');
  }
  if (['persist_signoff', 'persist_checkpoint', 'persist_experiment'].includes(name)) {
    const current = loadSession(cid);
    if (!current || (current.status !== 'active' && !canAutoRevivePausedError(current))) {
      return fail('任务不在运行中，未修改进度。');
    }
  }

  if (name === 'open_persist_panel') {
    const snap = buildPanelPayload(cid, {panel: true});
    const cur = snap.current;
    const line = cur
      ? `当前状态=${cur.status} (${cur.preset} · Wave #${cur.wave || 1} · ${cur.phase})，已跑 ${cur.elapsedMinutes}m${cur.minDurationMinutes ? `/${cur.minDurationMinutes}m` : ''}`
      : '开启持久模式后，在对话中发送任务。';
    return okResult(`已打开「∞ 持久冲刺」控制面板 v4.0。\n${line}`, snap);
  }

  if (name === 'persist_arm') {
    const armed = args?.armed !== false;
    const existing = loadSession(cid);
    if (isPending(existing)) return fail('已有任务在运行或暂停，请先处理该任务。');
    if (!armed) {
      if (args.armId && existing?.armId !== args.armId) return fail('预备任务已变化，请刷新。');
      if (existing && existing.status === 'armed') {
        existing.status = 'cancelled';
        existing.phase = 'cancelled';
        existing.stopReason = 'panel_disarmed';
        saveSession(existing);
      }
      return okResult({ ok: true, armed: false, conversationId: cid }, buildPanelPayload(cid));
    }

    if (isArmedFresh(existing)) return fail('当前已有待发送任务。请先关闭旧预备开关。');
    const state = createSessionState({
      conversationId: cid,
      status: 'armed',
      preset: args.preset || 'adaptive',
      goal: '',
      cwd: args.cwd || process.cwd(),
      minDurationMinutes: args.minDurationMinutes ?? 0,
      requiredFiles: args.requiredFiles,
      verifyCmd: args.verifyCmd,
      guardCmd: args.guardCmd,
      metricCmd: args.metricCmd,
      metricDirection: args.metricDirection,
      metricRegex: args.metricRegex,
      stagnationLimit: args.stagnationLimit,
      targetMetric: args.targetMetric,
      maxIterations: args.maxIterations,
      budgetMinutes: args.budgetMinutes,
      polishPasses: args.polishPasses,
      requireVerifierSignoff: args.requireVerifierSignoff,
      autoRelay: args.autoRelay,
      maxRelays: args.maxRelays,
      plateauStrategy: args.plateauStrategy,
      requirePill: Boolean(args.requirePill),
    });
    applyDurationScaling(state);
    state.history.push({
      at: state.startedAt,
      iter: 0,
      event: 'armed',
      detail: `preset=${state.preset} minDur=${state.minDurationMinutes}m`,
    });
    saveSession(state);
    appendAudit('mcp_arm', { conversationId: cid, preset: state.preset, minDurationMinutes: state.minDurationMinutes });
    return okResult({
      ok: true,
      armed: true,
      armId: state.armId,
      conversationId: cid,
      preset: state.preset,
      minDurationMinutes: state.minDurationMinutes,
    }, buildPanelPayload(cid));
  }

  if (name === 'persist_start') {
    const goal = String(args?.goal || '').trim();
    if (!goal) return { isError: true, content: [{ type: 'text', text: '缺少必填参数 goal' }] };

    const prior = loadSession(cid);
    if (isPending(prior)) {
      if (prior.status !== 'active' || prior.goal !== goal) {
        return fail('已有未结束的持久任务。继续当前任务请用 persist_checkpoint 或恢复；如需更换目标请先停止。');
      }
      return okResult({ ok: true, existing: true, status: prior.status, conversationId: cid,
        phase: prior.phase, iterations: prior.iterations, nextAction: nextAction(prior) }, buildPanelPayload(cid));
    }
    if (isArmedFresh(prior) && prior.requirePill) return fail('请在输入框保留本次徽章并发送任务，由插件自动绑定。');
    if (cid === 'default') return fail('未绑定对话。请在实际任务对话中启动。');
    const base = isArmedFresh(prior) ? prior : {};
    const fixedLimits = { ...base.fixedLimits };
    for (const k of ['maxIterations', 'maxRelays', 'budgetMinutes']) if (args[k] != null) fixedLimits[k] = true;
    const state = createSessionState({
      conversationId: cid, status: 'active', goal,
      preset: args.preset || base.preset || (args.metricCmd ? 'autoresearch' : 'adaptive'),
      modelName: prior?.modelName, projectId: prior?.projectId, environmentId: prior?.environmentId,
      minDurationMinutes: args.minDurationMinutes ?? (base.minDurationMinutes || extractNaturalDurationMinutes(goal)),
      armId: base.armId, fixedLimits, checklist: args.checklist,
      verifyCmd: args.verifyCmd ?? base.verifyCmd,
      guardCmd: args.guardCmd ?? base.guardCmd,
      metricCmd: args.metricCmd ?? base.metricCmd,
      metricDirection: args.metricDirection ?? base.metricDirection,
      metricRegex: args.metricRegex ?? base.metricRegex,
      targetMetric: args.targetMetric ?? base.targetMetric,
      requiredFiles: args.requiredFiles ?? base.requiredFiles,
      maxIterations: args.maxIterations ?? base.maxIterations,
      budgetMinutes: args.budgetMinutes ?? base.budgetMinutes,
      polishPasses: args.polishPasses ?? base.polishPasses,
      requireVerifierSignoff: args.requireVerifierSignoff ?? base.requireVerifierSignoff,
      autoRelay: args.autoRelay ?? base.autoRelay,
      maxRelays: args.maxRelays ?? base.maxRelays,
      plateauStrategy: base.plateauStrategy,
      stagnationLimit: args.stagnationLimit ?? base.stagnationLimit,
      completionPromise: args.completionPromise,
      cwd: args.cwd || prior?.cwd || process.cwd(),
    });
    state.history.push({
      at: state.startedAt,
      iter: 0,
      event: 'mcp_start',
      detail: `preset=${state.preset} minDur=${state.minDurationMinutes}m ${goal.slice(0, 100)}`,
    });
    saveSession(state);
    const handoffPath = writeHandoffSnapshot(state);
    appendAudit('mcp_start', { conversationId: cid, preset: state.preset, minDurationMinutes: state.minDurationMinutes });
    return okResult({
      ok: true,
      conversationId: cid,
      preset: state.preset,
      status: state.status,
      wave: state.wave,
      phase: state.phase,
      minDurationMinutes: state.minDurationMinutes,
      maxIterations: state.maxIterations,
      budgetMinutes: state.budgetMinutes,
      polishPasses: state.polishPasses,
      requireVerifierSignoff: state.requireVerifierSignoff,
      autoRelay: state.autoRelay,
      maxRelays: state.maxRelays,
      handoffPath,
    }, buildPanelPayload(cid));
  }

  if (name === 'persist_status') {
    const snap = buildPanelPayload(cid, args);
    if (args?.all) {
      return okResult({ count: snap.allSessions.length, sessions: snap.allSessions }, snap);
    }
    if (!snap.current) {
      return okResult({ active: false, conversationId: cid, message: '当前会话尚未开启持久化模式' }, snap);
    }
    return okResult({
      active: snap.current.status === 'active',
      armed: snap.current.status === 'armed',
      conversationId: snap.current.conversationId,
      preset: snap.current.preset,
      status: snap.current.status,
      wave: snap.current.wave || 1,
      wavesCompleted: (snap.current.wavesCompleted || []).length,
      phase: snap.current.phase,
      goal: snap.current.goal,
      iterations: snap.current.iterations,
      maxIterations: snap.current.maxIterations,
      polishCompleted: snap.current.polishCompleted,
      polishPasses: snap.current.polishPasses,
      verifierSignoff: snap.current.verifierSignoff,
      relayCount: snap.current.relayCount,
      maxRelays: snap.current.maxRelays,
      minDurationMinutes: snap.current.minDurationMinutes || 0,
      elapsedMinutes: snap.current.elapsedMinutes,
      remainingMinutes: snap.current.remainingMinutes,
      budgetMinutes: snap.current.budgetMinutes,
      bestMetric: snap.current.bestMetric,
      experimentCount: snap.current.experimentCount,
      nextAction: snap.current.nextAction,
      lastProgressSummary: snap.current.lastProgressSummary,
      lastGate: snap.current.lastGate,
      checklist: snap.current.checklist,
      lastVerify: snap.current.lastVerify,
      stopReason: snap.current.stopReason || null,
    }, snap);
  }

  if (name === 'persist_checkpoint') {
    const state = loadSession(cid);
    if (!state) return { isError: true, content: [{ type: 'text', text: `会话 ${cid} 无持久化任务，请先调用 persist_start` }] };
    for (const key of ['verifyCmd', 'guardCmd']) {
      if (state[key] && typeof args[key] === 'string' && args[key].trim() !== state[key]) {
        return fail('任务已配置 ' + key + '，本次进度更新不能修改或取消验收条件。');
      }
    }
    if (canAutoRevivePausedError(state)) reviveFromPausedError(state, 'mcp_checkpoint');
    if (['planning','building','reviewing','polishing','verifying'].includes(args.phase)) state.phase = args.phase;
    const priorSummary = state.lastProgressSummary;
    const before = JSON.stringify([state.checklist, state.verifyCmd, state.guardCmd, state.polishCompleted, state.evidence]);
    if (typeof args.summary === 'string' && args.summary.trim()) state.lastProgressSummary = args.summary.trim();
    if (Number(args.polishDelta) > 0 && state.polishCompleted < state.polishPasses) {
      if (!state.lastProgressSummary || state.lastProgressSummary === priorSummary) return fail('请用新摘要记录本次精修的实际变化。');
      state.polishCompleted += 1;
    }
    if (typeof args.verifyCmd === 'string') state.verifyCmd = args.verifyCmd.trim();
    if (typeof args.guardCmd === 'string') state.guardCmd = args.guardCmd.trim();
    if (Array.isArray(args.evidence)) {
      for (const ev of args.evidence) {
        const s = String(ev || '').trim();
        if (s && !state.evidence.includes(s)) state.evidence.push(s);
      }
    }
    if (Array.isArray(args.updates) && args.updates.length > 0) {
      const byId = new Map((state.checklist || []).map((i) => [i.id, i]));
      for (const upd of args.updates) {
        if (!upd || typeof upd !== 'object') continue;
        let id = String(upd.id || '').trim();
        const title = String(upd.title || '').trim();
        if (!id && title) id = state.checklist.find(i => i.title === title)?.id || '';
        if (!id) {
          let n = byId.size + 1;
          while (byId.has('item_' + n)) n++;
          id = 'item_' + n;
        }
        if (id && byId.has(id)) {
          const item = byId.get(id);
          if (title) item.title = title;
          if (['pending', 'in_progress', 'done', 'skipped'].includes(upd.status)) item.status = upd.status;
          if (typeof upd.note === 'string') item.note = upd.note.trim();
        } else {
          for (const a of normalizeChecklist([{ ...upd, id }])) {
            state.checklist.push(a);
            byId.set(a.id, a);
          }
        }
      }
    }
    const changed = before !== JSON.stringify([state.checklist, state.verifyCmd, state.guardCmd, state.polishCompleted, state.evidence]);
    if (changed) {
      state.lastGate = null;
      state.lastVerify = null;
      if (state.verifierSignoff?.verdict === 'PASS') state.verifierSignoff = null;
    }
    state.consecutiveErrors = 0;
    state.history.push({
      at: new Date().toISOString(),
      iter: state.iterations,
      event: 'checkpoint',
      detail: `W${state.wave || 1} phase=${state.phase} polish=${state.polishCompleted}/${state.polishPasses} ${(state.lastProgressSummary || '').slice(0, 90)}`,
    });
    saveSession(state);
    const handoffPath = writeHandoffSnapshot(state);
    appendAudit('mcp_checkpoint', { conversationId: cid, wave: state.wave, phase: state.phase });
    return okResult({
      ok: true,
      conversationId: cid,
      wave: state.wave || 1,
      phase: state.phase,
      elapsedMinutes: Number(elapsedMinutes(state).toFixed(1)),
      remainingMinutes: Number(remainingMinDuration(state).toFixed(1)),
      polishCompleted: state.polishCompleted,
      polishPasses: state.polishPasses,
      checklist: state.checklist,
      handoffPath,
    }, buildPanelPayload(cid));
  }

  if (name === 'persist_signoff') {
    const state = loadSession(cid);
    if (!state) return { isError: true, content: [{ type: 'text', text: `会话 ${cid} 无持久化任务` }] };
    const verdict = String(args?.verdict || '').toUpperCase() === 'PASS' ? 'PASS' : 'FAIL';
    const summary = String(args?.summary || '').trim();
    if (!summary) return { isError: true, content: [{ type: 'text', text: '缺少必填审查结论 summary' }] };
    const now = new Date().toISOString();
    state.verifierSignoff = {
      verdict,
      reviewer: String(args.reviewer || 'verifier-subagent').trim(),
      summary,
      findings: Array.isArray(args.findings) ? args.findings.map((f) => String(f || '').trim()).filter(Boolean) : [],
      evidence: Array.isArray(args.evidence) ? args.evidence.map((e) => String(e || '').trim()).filter(Boolean) : [],
      at: now,
      wave: state.wave || 1,
      iteration: state.iterations,
    };
    if (canAutoRevivePausedError(state)) reviveFromPausedError(state, 'mcp_signoff');
    state.lastGate = null;
    state.consecutiveErrors = 0;
    state.phase = verdict === 'FAIL'
      ? 'building'
      : ((state.polishPasses || 0) > (state.polishCompleted || 0) ? 'polishing' : 'verifying');
    state.history.push({ at: now, iter: state.iterations, event: `signoff_${verdict.toLowerCase()}`, detail: `W${state.wave || 1} ${summary.slice(0, 110)}` });
    saveSession(state);
    writeHandoffSnapshot(state);
    appendAudit('mcp_signoff', { conversationId: cid, wave: state.wave, verdict });
    return okResult({ ok: true, verdict, nextPhase: state.phase, verifierSignoff: state.verifierSignoff }, buildPanelPayload(cid));
  }

  if (name === 'persist_experiment') {
    const state = loadSession(cid);
    if (!state) return { isError: true, content: [{ type: 'text', text: `会话 ${cid} 无持久化任务` }] };
    const hypothesis = String(args?.hypothesis || '').trim();
    if (!hypothesis) return { isError: true, content: [{ type: 'text', text: '缺少必填参数 hypothesis' }] };
    if (['metricCmd','guardCmd'].some(k => state[k] && args[k] && state[k] !== args[k].trim())) {
      return fail('更换命令会使实验结果不可比较，请使用任务已配置的指标和回归命令。');
    }
    const probe = {
      ...state,
      metricCmd: args.metricCmd ? String(args.metricCmd).trim() : state.metricCmd,
      guardCmd: args.guardCmd ? String(args.guardCmd).trim() : state.guardCmd,
    };
    if (!probe.metricCmd) return { isError: true, content: [{ type: 'text', text: '当前任务未配置 metricCmd' }] };

    if (canAutoRevivePausedError(state)) reviveFromPausedError(state, 'mcp_experiment');
    state.consecutiveErrors = 0;
    state.metricCmd = probe.metricCmd;
    state.guardCmd = probe.guardCmd;
    const ev = runMetricEvaluation(probe, state.cwd || process.cwd());
    const seq = (state.experimentCount || 0) + 1;
    state.experimentCount = seq;

    let decision = 'crash';
    let delta = null;
    if (!ev.metricRes.passed || !ev.guardOk || !Number.isFinite(ev.value)) {
      decision = !ev.guardOk ? 'discard_guard_failed' : 'crash';
      state.experimentsNoImproveStreak = (state.experimentsNoImproveStreak || 0) + 1;
    } else if (state.baselineMetric === null) {
      state.baselineMetric = ev.value;
      state.bestMetric = ev.value;
      decision = 'baseline';
      delta = 0;
      state.experimentsNoImproveStreak = 0;
    } else if (isMetricImproved(ev.value, state.bestMetric, state.metricDirection)) {
      delta = Number((ev.value - state.bestMetric).toFixed(6));
      state.bestMetric = ev.value;
      decision = 'keep';
      state.experimentsNoImproveStreak = 0;
      state.consecutiveStagnations = 0;
    } else {
      delta = Number((ev.value - state.bestMetric).toFixed(6));
      decision = 'discard';
      state.experimentsNoImproveStreak = (state.experimentsNoImproveStreak || 0) + 1;
    }

    const record = {
      seq,
      at: new Date().toISOString(),
      hypothesis,
      gitSha: String(args.gitSha || '').trim(),
      metric: ev.value,
      bestBefore: decision === 'keep' ? Number((ev.value - delta).toFixed(6)) : state.bestMetric,
      bestAfter: state.bestMetric,
      delta,
      decision,
      guardOk: ev.guardOk,
      durationMs: ev.metricRes.durationMs,
    };
    appendExperimentRecord(cid, record);
    state.history.push({ at: record.at, iter: state.iterations, event: `exp_${decision}`, detail: `#${seq} val=${ev.value ?? 'n/a'} | ${hypothesis.slice(0, 80)}` });
    saveSession(state);
    writeHandoffSnapshot(state);
    appendAudit('mcp_experiment', { conversationId: cid, seq, decision, value: ev.value });

    return okResult({
      ok: true,
      record,
      shouldRevert: decision !== 'keep' && decision !== 'baseline',
      metricOutput: ev.metricRes.stdout || ev.metricRes.stderr,
      guardOutput: ev.guardRes ? (ev.guardRes.stderr || ev.guardRes.stdout) : null,
    }, buildPanelPayload(cid));
  }

  if (name === 'persist_verify') {
    const state = loadSession(cid);
    if (!state) return { isError: true, content: [{ type: 'text', text: `会话 ${cid} 无持久化任务` }] };
    if (state.status === 'armed') {
      return okResult({
        passed: false,
        notStarted: true,
        message: '当前处于「已预备待发」状态，任务尚未开始执行；请先在左侧聊天框发送你的任务消息，启动后再验真。',
        failures: [],
      }, buildPanelPayload(cid));
    }
    if (!isPending(state)) return fail('任务已结束，未重新执行命令。');
    if (state.verifyCmd && args?.verifyCmd && args.verifyCmd.trim() !== state.verifyCmd) {
      return fail('请使用本任务已配置的验收命令。');
    }
    const probe = !state.verifyCmd && args?.verifyCmd ? { ...state, verifyCmd: String(args.verifyCmd).trim() } : state;
    const gate = evaluateCompletionGate(probe, state.cwd || process.cwd(), { skipSoftGates: Boolean(args?.skipSoftGates) });
    if (!args.skipSoftGates && probe === state && state.status === 'active') {
      recordGate(state, gate);
      saveSession(state);
    }
    appendAudit('mcp_verify', { conversationId: cid, passed: gate.passed });
    return okResult({
      passed: gate.passed,
      suggestedPhase: gate.suggestedPhase,
      failures: gate.failures,
      fileCheck: gate.fileCheck,
      verifyResult: gate.verifyResult,
      guardResult: gate.guardResult,
    }, buildPanelPayload(cid));
  }

  if (name === 'persist_stop') {
    const state = loadSession(cid);
    if (!state) return okResult({ ok: true, conversationId: cid, message: '会话当前无持久化任务' }, buildPanelPayload(cid));
    const mode = String(args?.mode || 'cancelled').toLowerCase();
    if (!isPending(state) && state.status !== 'armed') return fail('任务已经结束，未修改记录。');
    if (mode === 'relay') {
      if (state.status !== 'active') return fail('只有运行中的任务可以接力。');
      const r = await triggerAutoRelay(state);
      return okResult(r, buildPanelPayload(cid));
    }
    if (mode === 'resumed') {
      if (!resumeSession(state)) return fail('该任务未暂停，或已达到时长或轮次上限，不能恢复。');
      state.history.push({ at: new Date().toISOString(), iter: state.iterations, event: 'mcp_resumed', detail: '面板恢复执行' });
      saveSession(state);
      writeHandoffSnapshot(state);
      return okResult({ ok: true, conversationId: cid, status: state.status, phase: state.phase }, buildPanelPayload(cid));
    }

    if (!['cancelled', 'paused', 'completed', 'blocked'].includes(mode)) return fail('未知的任务操作。');
    if (mode !== 'cancelled' && state.status !== 'active') return fail('该操作只适用于运行中的任务。');
    if (mode === 'completed') {
      if (elapsedMinutes(state) >= state.budgetMinutes) return fail('已到时间上限，不再启动验收命令。');
      if (elapsedMinutes(state) < effectiveMinDuration(state)) return fail('尚未到达持续目标的收尾时间，请在回复末行写 ' + state.completionPromise + ' 由插件验收并进入下一波。');
      const gate = evaluateCompletionGate(state);
      recordGate(state, gate);
      if (!gate.passed) {
        state.phase = gate.suggestedPhase;
        saveSession(state);
        writeHandoffSnapshot(state);
        return fail('未通过验收：' + gate.failures.join('；'));
      }
    }
    const safeMode = mode;
    const reason = String(args?.reason || `mcp_stop:${safeMode}`).trim();
    state.status = safeMode;
    state.phase = safeMode;
    state.stopReason = reason;
    if (safeMode !== 'paused') state.finishedAt = new Date().toISOString();
    if (safeMode === 'blocked') state.blockedReason = reason;
    state.history.push({ at: new Date().toISOString(), iter: state.iterations, event: `mcp_${safeMode}`, detail: reason });
    saveSession(state);
    const handoffPath = writeHandoffSnapshot(state);
    appendAudit('mcp_stop', { conversationId: cid, mode: safeMode, reason });
    return okResult({ ok: true, conversationId: cid, status: state.status, stopReason: state.stopReason, handoffPath }, buildPanelPayload(cid));
  }

  return { isError: true, content: [{ type: 'text', text: `未知工具：${name}` }] };
}

function sendJsonRpc(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

export async function dispatchMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;

  if (method === 'initialize') {
    sendJsonRpc({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion || '2025-03-26',
        capabilities: { tools: {}, resources: {} },
        serverInfo: SERVER_INFO,
      },
    });
    return;
  }
  if (method === 'ping') {
    sendJsonRpc({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'tools/list') {
    sendJsonRpc({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    return;
  }
  if (method === 'tools/call') {
    try {
      const result = await executeTool(params?.name, params?.arguments || {}, params?._meta || {});
      sendJsonRpc({ jsonrpc: '2.0', id, result });
    } catch (err) {
      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: { isError: true, content: [{ type: 'text', text: String(err?.message || err) }] },
      });
    }
    return;
  }
  if (method === 'resources/list') {
    sendJsonRpc({
      jsonrpc: '2.0',
      id,
      result: {
        resources: [
          {
            uri: APP_URI,
            name: 'Antigravity ∞ 持久冲刺控制面板',
            mimeType: 'text/html;profile=mcp-app',
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      },
    });
    return;
  }
  if (method === 'resources/read') {
    if (params?.uri !== APP_URI) {
      sendJsonRpc({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown resource URI: ${params?.uri}` } });
      return;
    }
    const htmlPath = process.env.AGPERSIST_PANEL_HTML || APP_HTML_PATH;
    const html = fs.readFileSync(htmlPath, 'utf8');
    sendJsonRpc({
      jsonrpc: '2.0',
      id,
      result: {
        contents: [
          {
            uri: APP_URI,
            mimeType: 'text/html;profile=mcp-app',
            text: html,
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      },
    });
    return;
  }
  sendJsonRpc({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
}

function startStdioServer() {
  captureRelayEndpointFromEnv();
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let chain = Promise.resolve();
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('Content-Length:')) return;
    try {
      const parsed = JSON.parse(trimmed);
      chain = chain.then(() => dispatchMessage(parsed)).catch(() => {});
    } catch { /* ignore */ }
  });
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` || process.argv[1]?.endsWith('mcp-persist.mjs')) {
  startStdioServer();
}
