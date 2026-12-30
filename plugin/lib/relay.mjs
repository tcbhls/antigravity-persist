// plugin/lib/relay.mjs
// 跨会话接力：沿用模型、工作区、预算、进度与暂停时钟。
import fs from 'node:fs';
import {
  appendAudit,
  captureRelayEndpointFromEnv,
  createSessionState,
  elapsedMinutes,
  loadSession,
  readRelayEndpoint,
  remainingMinDuration,
  saveSession,
  sessionFilePath,
  nextAction,
  waveFocusDirective,
  writeHandoffSnapshot,
} from './core.mjs';

/** 查询当前会话真实元数据（projectId / environmentId） */
export async function fetchConversationMeta(conversationId, endpoint, fetchImpl = globalThis.fetch) {
  if (!conversationId || !endpoint?.addr || !endpoint?.csrf) return null;
  try {
    const res = await fetchImpl(`http://${endpoint.addr}/product.v1.ConversationService/GetConversation`, {
      method: 'POST',
      signal: AbortSignal.timeout(5500),
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': endpoint.csrf,
      },
      body: JSON.stringify({ conversationId }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const meta = data?.metadata || data?.conversation?.metadata || {};
    return {
      projectId: String(meta.projectId || '').trim(),
      environmentId: String(meta.environmentId || '').trim(),
    };
  } catch {
    return null;
  }
}

/** 由 run_command 中的 `agpersist bind-ls <cid>` 调用：把当前活 LS 地址与精确 projectId 写入状态 */
export async function bindLiveEndpoint(conversationId = '', opts = {}) {
  const captured = opts.endpoint || captureRelayEndpointFromEnv();
  if (!captured) {
    return { ok: false, reason: '当前环境变量未包含 ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN' };
  }
  const cid = String(conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
  let meta = null;
  if (cid) {
    meta = await fetchConversationMeta(cid, captured, opts.fetchImpl || globalThis.fetch);
    const state = loadSession(cid);
    if (state) {
      if (meta?.projectId) state.projectId = meta.projectId;
      else if (captured.projectId && !state.projectId) state.projectId = captured.projectId;
      if (meta?.environmentId) state.environmentId = meta.environmentId;
      saveSession(state);
    }
  }
  return {
    ok: true,
    addr: captured.addr,
    conversationId: cid || null,
    projectId: meta?.projectId || captured.projectId || null,
    environmentId: meta?.environmentId || null,
  };
}

/**
 * 严格模型锁：绝不允许静默降级到 "pro"（实测宿主会把 "pro" 映射到 helium 而非 neon-xhigh）或 "flash"。
 * 仅使用显式指定模型或当前会话真实捕获的 payload.modelName（如 "gemini-4-neon-xhigh"）。
 * 只有当调用方显式传入 allowFallback=true 且两者均缺失时，才允许使用 "pro"。
 */
function chooseModelCandidates(state, explicitModel, allowFallback = false) {
  const out = [];
  const pushUnique = (m) => {
    const s = String(m || '').trim();
    if (s && s.toLowerCase() !== 'auto' && !out.includes(s)) out.push(s);
  };
  if (explicitModel) pushUnique(explicitModel);
  if (state?.modelName) pushUnique(state.modelName);
  if (out.length === 0 && allowFallback) pushUnique('pro');
  return out;
}

export async function triggerAutoRelay(state, opts = {}) {
  if (state.status !== 'active' || state.nextConversationId) return { ok: false, reason: '原任务已暂停、结束或交接。' };
  if ((state.relayCount || 0) >= state.maxRelays || elapsedMinutes(state) >= state.budgetMinutes) {
    return { ok: false, reason: '已到接力次数或时间上限。' };
  }
  const lock = sessionFilePath(state.conversationId) + '.relay';
  let fd;
  try {
    const st = fs.statSync(lock, { throwIfNoEntry: false });
    if (st && Date.now() - st.mtimeMs > 120000) fs.unlinkSync(lock);
    fd = fs.openSync(lock, 'wx', 0o600);
    return await relayLocked(state, opts);
  } catch (err) {
    if (err.code === 'EEXIST') throw new Error('正在接力，请勿重复提交。');
    throw err;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
      try { fs.unlinkSync(lock); } catch { /* stale lock expires */ }
    }
  }
}

async function relayLocked(state, opts) {
  const handoffFile = writeHandoffSnapshot(state);
  const endpoint = ('endpoint' in opts) ? opts.endpoint : readRelayEndpoint();
  if (!endpoint || !endpoint.addr || !endpoint.csrf) {
    return {
      ok: false,
      reason: '未检测到活的本地 LS 地址/凭据，需通过 run_command 执行 agpersist relay 交棒',
      handoffFile,
    };
  }

  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  // 精确获取当前会话所属的 projectId & environmentId，避免接力会话漂移到默认工作区
  const liveMeta = await fetchConversationMeta(state.conversationId, endpoint, fetchImpl);
  const projectId = liveMeta?.projectId || state.projectId || '';
  const environmentId = liveMeta?.environmentId || state.environmentId || '';

  const nextRelayNum = (state.relayCount || 0) + 1;
  const elapsed = elapsedMinutes(state);
  const rem = remainingMinDuration(state);

  const promptText = [
    `请读取交接快照 \`${handoffFile}\`，在原任务范围内接续 Wave #${state.wave}，不要重新启动持久任务。`,
    opts.relayNote || '',
    '目标：' + state.goal.slice(0, 600),
    '下一步：' + nextAction(state),
    state.phase === 'planning' ? waveFocusDirective(state.wave) : '',
    `已运行 ${elapsed.toFixed(1)} 分钟，时间上限 ${state.budgetMinutes} 分钟。` + (rem ? `目标还剩约 ${rem.toFixed(1)} 分钟。` : ''),
    `保留已完成的工作，用 persist_checkpoint 更新实际进度。完成后末行单独写 ${state.completionPromise}。`,
  ].filter(Boolean).join('\n');

  const models = chooseModelCandidates(state, opts.model, Boolean(opts.allowModelFallback));
  if (models.length === 0) {
    return {
      ok: false,
      reason: '严格模型锁生效：未捕获到当前会话的精确 modelName，为防止静默切换/降级模型，已拒绝降级拉起新会话（将在本会话继续保持原模型运行）',
      handoffFile,
    };
  }
  const live = loadSession(state.conversationId);
  if (!live || live.status !== 'active' || live.runId !== state.runId || live.revision !== state.revision) {
    throw new Error('接力期间任务已更新，未启动新会话。');
  }
  if (!projectId) return { ok: false, reason: '无法确认原工作区，保留当前对话。', handoffFile };
  let createdRes = null;
  let usedModel = '';
  let lastErr = '';

  for (const model of models) {
    const body = {
      title: `∞ W${state.wave}·接力#${nextRelayNum}：${state.goal.slice(0, 26)}`,
      model,
      tags: ['antigravity-persist', 'auto-relay'],
      prompt: [{ text: promptText }],
    };
    if (projectId) body.projectId = projectId;
    if (projectId && environmentId) body.environmentId = environmentId;

    try {
      const res = await fetchImpl(`http://${endpoint.addr}/product.v1.ConversationService/CreateConversation`, {
        method: 'POST',
        signal: AbortSignal.timeout(5500),
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': endpoint.csrf,
        },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      if (res.ok) {
        createdRes = JSON.parse(text);
        usedModel = model;
        break;
      }
      lastErr = `CreateConversation(model=${model}) HTTP ${res.status}: ${text.slice(0, 200)}`;
    } catch (err) {
      lastErr = String(err?.message || err);
      break;
    }
  }

  if (!createdRes) {
    return { ok: false, reason: lastErr || 'CreateConversation 调用失败', handoffFile };
  }

  const newCid = String(createdRes?.conversation?.id || '').trim();
  if (!newCid || newCid === state.conversationId || loadSession(newCid)) {
    return { ok: false, reason: '未取得独立的新对话，旧进度保持不变', handoffFile };
  }

  const source = loadSession(state.conversationId);
  const sourceChanged = !source || source.status !== 'active' || source.runId !== state.runId || source.revision !== state.revision;
  if (sourceChanged) {
    appendAudit('relay_source_changed', { from: state.conversationId, to: newCid });
    return { ok: false, reason: '原任务已更新，新对话未绑定续跑。', handoffFile };
  }
  // 为新会话预绑定完整继承状态（特别保留 sprintStartedAt 总时钟与 wavesCompleted 历史，并把暂停态归一化为可执行 Hat）
  const inheritedPhase = ['armed', 'paused', 'completed', 'cancelled', 'blocked'].includes(state.phase)
    ? ((state.checklist || []).length > 0 ? 'building' : 'planning')
    : state.phase;
  const inherited = createSessionState({
    conversationId: newCid,
    runId: state.runId,
    armId: state.armId,
    pausedMs: state.pausedMs,
    wavePausedMs: state.wavePausedMs,
    fixedLimits: state.fixedLimits,
    preset: state.preset,
    status: 'active',
    phase: inheritedPhase,
    goal: state.goal,
    modelName: usedModel,
    cwd: state.cwd,
    projectId,
    environmentId,
    verifyCmd: state.verifyCmd,
    guardCmd: state.guardCmd,
    verifyTimeoutMs: state.verifyTimeoutMs,
    requiredFiles: state.requiredFiles,
    checklist: state.checklist,
    completionPromise: state.completionPromise,
    maxIterations: state.maxIterations,
    budgetMinutes: state.budgetMinutes,
    minDurationMinutes: state.minDurationMinutes,
    sprintStartedAt: state.sprintStartedAt || state.startedAt,
    wave: state.wave,
    waveStartedAt: state.waveStartedAt || new Date().toISOString(),
    wavesCompleted: state.wavesCompleted || [],
    stagnationLimit: state.stagnationLimit,
    errorRetryMax: state.errorRetryMax,
    requireVerifierSignoff: state.requireVerifierSignoff,
    polishPasses: state.polishPasses,
    plateauStrategy: state.plateauStrategy,
    metricCmd: state.metricCmd,
    metricDirection: state.metricDirection,
    metricRegex: state.metricRegex,
    targetMetric: state.targetMetric,
    autoRelay: state.autoRelay,
    maxRelays: state.maxRelays,
    relayCount: nextRelayNum,
    parentConversationId: state.conversationId,
  });
  inherited.polishCompleted = state.polishCompleted || 0;
  inherited.verifierSignoff = state.verifierSignoff || null;
  inherited.baselineMetric = state.baselineMetric;
  inherited.bestMetric = state.bestMetric;
  inherited.experimentCount = state.experimentCount || 0;
  inherited.lastProgressSummary = state.lastProgressSummary || '';
  inherited.evidence = [...(state.evidence || [])];
  for (const key of ['lastVerify', 'lastGate', 'gateFingerprint', 'gateStreak', 'lastFingerprint',
    'waveStartEvidence', 'waveStartExperiments', 'forkRoundsTriggered', 'consecutiveStagnations', 'experimentsNoImproveStreak']) {
    if (state[key] != null) inherited[key] = state[key];
  }
  inherited.history.push({
    at: new Date().toISOString(),
    iter: 0,
    event: 'relay_inherited',
    detail: `承接自 ${state.conversationId}（Wave #${state.wave} · 第 ${nextRelayNum} 代）`,
  });
  saveSession(inherited);
  writeHandoffSnapshot(inherited);

  // 标记旧会话顺利交棒，放行旧会话干净退出
  state.status = 'relayed';
  state.nextConversationId = newCid;
  state.pendingRelayReason = '';
  state.stopReason = `已自动接力至新会话 ${newCid}（Wave #${state.wave} · 第 ${nextRelayNum}/${state.maxRelays} 代）`;
  state.finishedAt = new Date().toISOString();
  state.history.push({
    at: state.finishedAt,
    iter: state.iterations,
    event: 'auto_relayed',
    detail: `-> ${newCid}`,
  });
  saveSession(state);
  writeHandoffSnapshot(state);
  appendAudit('auto_relay_ok', { from: state.conversationId, to: newCid, wave: state.wave, relayNum: nextRelayNum, model: usedModel });

  return { ok: true, newConversationId: newCid, relayNum: nextRelayNum, wave: state.wave, projectId, model: usedModel, handoffFile };
}
