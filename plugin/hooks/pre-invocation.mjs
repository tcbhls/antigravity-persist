#!/usr/bin/env node
// 预备槽只提供一次启动机会；配置始终来自服务端，消息里的徽章只作关联。
import fs from 'node:fs';
import {
  appendAudit,
  buildMissionBrief,
  canAutoRevivePausedError,
  captureRelayEndpointFromEnv,
  createSessionState,
  elapsedMinutes,
  emitHookJson,
  isArmedFresh,
  loadSession,
  readStdinJson,
  remainingMinDuration,
  resumeSession,
  reviveFromPausedError,
  saveSession,
  sessionFilePath,
  sha1Short,
  writeHandoffSnapshot,
} from '../lib/core.mjs';
import {
  armedOptions,
  currentPill,
  extractNaturalDurationMinutes,
  parseUserCommand,
  stripAttachedContextPrefix,
} from '../lib/parser.mjs';
import { readLastUserInputBlock } from '../lib/transcript.mjs';

const inject = (message) => ({
  injectSteps: [{ systemMessage: { systemMessage: message } }],
  terminationBehavior: '',
});
const isPaused = (s) => s?.status === 'blocked' || String(s?.status).startsWith('paused');

// 在运行中才识别整句控制指令，不把“停止缓存服务”等任务误当成用户叫停。
function directControl(request) {
  if (/^(?:请)?(?:停一下|暂停(?:一下|续跑|持久模式|持久任务)?)[。！!]?$/.test(request)) return { action: 'pause' };
  if (/^(?:请)?(?:停止|取消|结束|关闭)(?:续跑|持久模式|持久任务)?[。！!]?$/.test(request)) return { action: 'stop' };
  return null;
}

// 宿主退出时不一定发送 Stop。下次唤醒先冻结过期任务，不能把旧目标注入新一轮。
function expireOverdueSession(state) {
  if (state?.status !== 'active') return;
  const now = Date.now();
  const over = elapsedMinutes(state, now) - state.budgetMinutes;
  if (!(over >= 0)) return;
  state.status = 'paused_budget';
  state.phase = 'paused';
  state.pausedAt = new Date(now - Math.round(over * 60000)).toISOString();
  state.stopReason = '已达到时间上限（' + state.budgetMinutes + ' 分钟）';
  state.history.push({ at: state.pausedAt, iter: state.iterations, event: 'budget_limit', detail: state.stopReason });
  saveSession(state);
  writeHandoffSnapshot(state);
  appendAudit('pre_budget_limit', { conversationId: state.conversationId });
}

function formatStatusNotice(state) {
  if (!state) return '当前会话未开启持久模式。可从面板开启，或发送 @persist <任务目标>。';
  const items = state.checklist || [];
  const time = `已运行 ${elapsedMinutes(state).toFixed(1)} 分钟，上限 ${state.budgetMinutes} 分钟`;
  return [
    `<!-- AGPERSIST:STATUS cid=${state.conversationId} -->`,
    `状态 ${state.status}，阶段 ${state.phase}，第 ${state.wave || 1} 波，续跑 ${state.iterations}/${state.maxIterations} 轮。`,
    time + (state.minDurationMinutes ? `，距离持续目标还剩 ${remainingMinDuration(state).toFixed(1)} 分钟。` : '。'),
    state.goal ? `任务：${state.goal.slice(0, 240)}` : '等待发送任务。',
    items.length ? `清单完成 ${items.filter((i) => i.status === 'done').length}/${items.length}` : '',
    state.lastProgressSummary ? `最近进展：${state.lastProgressSummary}` : '',
    state.stopReason ? `停止原因：${state.stopReason}` : '',
    '只向用户简要汇报状态，不要启动或重置任务。',
    '<!-- /AGPERSIST:STATUS -->',
  ].filter(Boolean).join('\n');
}

// 一次查询不应消耗一轮或触发自动追问。Stop 读取标记后立即清除。
function informational(state, message) {
  if (state?.status === 'active') {
    state.skipNextStop = true;
    saveSession(state);
    message += '\n此次只处理控制指令，原任务保持激活，下次在对话中发消息可继续。';
  }
  return inject(message);
}

function matchesPill(armed, pill) {
  if (!pill || !isArmedFresh(armed)) return false;
  // 部分宿主只回传原生附件引用；显式 ID 不匹配时绝不退回到引用。
  return pill.armId ? armed.armId === pill.armId : pill.attached;
}

// 两个不同标签可能同时看到未消费的 default；锁内重读、匹配、写入归属。
function claimDefault(conversationId, pill) {
  if (!pill || conversationId === 'default') return null;
  const lock = sessionFilePath('default') + '.claim';
  let fd;
  try {
    try {
      fd = fs.openSync(lock, 'wx', 0o600);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const st = fs.statSync(lock, { throwIfNoEntry: false });
      if (st && Date.now() - st.mtimeMs < 30000) return null;
      if (st) fs.unlinkSync(lock);
      fd = fs.openSync(lock, 'wx', 0o600);
    }
    const slot = loadSession('default');
    if (!matchesPill(slot, pill)) return null;
    slot.status = 'adopted';
    slot.phase = 'completed';
    slot.stopReason = `adopted_by:${conversationId}`;
    slot.adoptedBy = conversationId;
    saveSession(slot);
    return slot;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
      try { fs.unlinkSync(lock); } catch { /* 下一次可回收过期锁 */ }
    }
  }
}

function stopSession(state, action) {
  if (!state || !(state.status === 'active' || state.status === 'armed' || isPaused(state))) {
    return inject('当前对话没有运行中或已暂停的任务，已结束的任务记录保持不变。');
  }
  if (action === 'pause' && isPaused(state)) return inject(formatStatusNotice(state));
  const armed = state.status === 'armed';
  const pause = action === 'pause' && !armed;
  state.status = state.phase = pause ? 'paused' : 'cancelled';
  state.stopReason = pause ? 'user_command_pause' : 'user_command_stop';
  state.skipNextStop = false;
  state.history.push({
    at: new Date().toISOString(), iter: state.iterations,
    event: pause ? 'pause_cmd' : 'stop_cmd', detail: pause ? '用户暂停' : '用户停止',
  });
  saveSession(state);
  appendAudit(pause ? 'pre_pause' : 'pre_stop', { conversationId: state.conversationId });
  if (armed) return inject('已关闭预备开关，没有启动任务。');
  const snapshot = writeHandoffSnapshot(state);
  const notice = pause ? '已暂停，发送 @persist resume 可继续。' : '已停止，不再续跑。';
  return inject(`${notice}断点已保存至 ${snapshot}。请简短告知用户。`);
}

export async function handlePreInvocation(payload) {
  if (Number(payload?.invocationNum ?? 0) !== 0) return {};
  const conversationId = String(payload?.conversationId || '').trim();
  if (!conversationId) return {};
  const raw = String(payload?.lastUserInput || '').trim();
  const request = stripAttachedContextPrefix(raw);
  if (/^@(local|dirty)\b/i.test(request)) return {};

  const existing = loadSession(conversationId);
  const root = String(payload?.rootConversationId || '').trim();
  if (root && root !== conversationId && !existing) return {};
  expireOverdueSession(existing);
  const cmd = parseUserCommand(raw) || (existing?.status === 'active' ? directControl(request) : null);
  const inputHash = sha1Short(request);
  const replay = Boolean(existing && (
    (existing.triggerInputHash && [inputHash, sha1Short(raw)].includes(existing.triggerInputHash))
    || (!existing.triggerInputHash && cmd?.action === 'start' && existing.goal === cmd.goal)
  ));
  const cwd = payload?.cwd || (Array.isArray(payload?.workspacePaths) ? payload.workspacePaths[0] : '') || '';
  const artifactDir = payload?.artifactDirectoryPath || '';
  const model = String(payload?.modelName || '').trim();
  const modelName = model.toLowerCase() === 'auto' ? '' : model;

  if (existing?.status === 'armed' && !isArmedFresh(existing)) {
    existing.status = existing.phase = 'cancelled';
    existing.stopReason = 'armed_ttl_expired';
    saveSession(existing);
    appendAudit('pre_armed_expired', { conversationId });
  }
  // 新消息的正常回复不能证明上一轮网络故障已恢复；避免后续 Stop 或工具调用误唤醒旧任务。
  if (request && !replay && cmd?.action !== 'resume' && canAutoRevivePausedError(existing)) {
    existing.pausedErrorRecoverable = false;
    saveSession(existing);
  }

  if (cmd?.action === 'status') return informational(existing, formatStatusNotice(existing));
  if (cmd?.action === 'panel') return informational(existing,
    '<!-- AGPERSIST:OPEN_PANEL -->请调用 open_persist_panel 打开持久模式面板。<!-- /AGPERSIST:OPEN_PANEL -->');
  if (cmd?.action === 'stop' || cmd?.action === 'pause') {
    // 空白新对话的第一条消息也可能是关闭指令，只解除本条徽章所属的槽。
    if (!existing) {
      const slot = loadSession('default');
      if (isArmedFresh(slot) && matchesPill(slot, currentPill(raw, readLastUserInputBlock(payload?.transcriptPath)))) {
        return stopSession(slot, cmd.action);
      }
    }
    return stopSession(existing, cmd.action);
  }

  const resume = cmd?.action === 'resume';
  if (resume && existing?.status !== 'active') {
    if (!resumeSession(existing)) return inject('该任务当前不可恢复。' + formatStatusNotice(existing));
    existing.history.push({ at: new Date().toISOString(), iter: existing.iterations, event: 'resume_cmd', detail: '用户恢复' });
    appendAudit('pre_resume', { conversationId });
  } else if (replay && canAutoRevivePausedError(existing)) {
    reviveFromPausedError(existing, 'pre_invocation_replay_wakeup');
  }

  // 防止后台唤醒重放、误发新命令重建任务，或已结束的任务被旧消息重新激活。
  if (cmd?.action === 'start' && !replay && (existing?.status === 'active' || isPaused(existing))) {
    return informational(existing, '当前对话已有未结束的持久任务，已保留原进度。若要替换请先发送 @persist stop，或另开对话。');
  }
  if (existing?.status === 'active') {
    if (cwd) existing.cwd = cwd;
    if (artifactDir) existing.artifactDirectoryPath = artifactDir;
    if (modelName) existing.modelName = modelName;
    existing.skipNextStop = false;
    captureRelayEndpointFromEnv();
    saveSession(existing);
    return inject(buildMissionBrief(existing, resume ? 'resume' : 'active'));
  }
  if (isPaused(existing) || !request) return {};

  // 只有已预备的槽才需要读取轨迹；普通聊天不扫描历史，也不刷新接力端点。
  const local = isArmedFresh(existing) ? existing : null;
  const fallback = !local && conversationId !== 'default' && isArmedFresh(loadSession('default'));
  const pill = local || fallback ? currentPill(raw, readLastUserInputBlock(payload?.transcriptPath)) : null;
  if (replay && (!pill?.armId || pill.armId === existing.armId)) return {};
  const goal = pill ? request.replace(/<!--\s*AGPERSIST:PILL\s+[\s\S]*?-->/i, '').trim() : request;
  if (!goal) return {};
  const localMatch = local && (pill ? matchesPill(local, pill) : !local.requirePill);
  // 已有历史的对话必须携带明确的本次 ID，不能只靠历史附件引用领取别处的预备槽。
  const base = localMatch ? local : (fallback && (!existing || pill?.armId) ? claimDefault(conversationId, pill) : null);
  if ((!cmd || replay) && !base) return {};

  // 显式参数优先于预备配置；只有自动档才从目标提取自然时长。
  const start = cmd && base ? parseUserCommand(goal, base) : cmd;
  if (cmd && start?.action !== 'start') return {};
  const options = start ? start.opts : armedOptions(base);
  if (!start && !options.minDurationMinutes) options.minDurationMinutes = extractNaturalDurationMinutes(goal);
  const state = createSessionState({
    ...options, conversationId, goal: start ? start.goal : goal, modelName,
    cwd: cwd || base?.cwd || process.cwd(), artifactDirectoryPath: artifactDir, triggerInputHash: inputHash,
  });
  const event = start ? 'start' : pill ? 'pill_launch' : 'armed_launch';
  state.history.push({
    at: state.startedAt, iter: 0, event,
    detail: `preset=${state.preset} minDur=${state.minDurationMinutes}m`,
  });
  captureRelayEndpointFromEnv();
  saveSession(state);
  writeHandoffSnapshot(state);
  appendAudit(`pre_${event}`, {
    conversationId, preset: state.preset, minDurationMinutes: state.minDurationMinutes,
    adoptedFromDefault: base?.conversationId === 'default', hadPill: Boolean(pill),
  });
  return inject(buildMissionBrief(state, event));
}

async function main() {
  try {
    const payload = await readStdinJson();
    const out = await handlePreInvocation(payload);
    emitHookJson(out);
  } catch (err) {
    appendAudit('pre_error', { error: String(err?.message || err) });
    emitHookJson({});
  }
}

if (process.argv[1]?.endsWith('pre-invocation.mjs')) {
  main();
}
