#!/usr/bin/env node
// plugin/hooks/pre-tool-use.mjs
// PreToolUse 防挂死看门狗（v3.2）：
//   1. 同时覆盖持久冲刺主会话（conversationId）以及它派发的全部 /swarm 工人与 invoke_subagent 子代理（rootConversationId）；
//   2. 普通对话 0 干预直接返回 {}；
//   3. 对未设置 NotificationTimeoutSeconds（或 > 480s）的非守护 run_command 自动注入 300s（5 分钟）唤醒看门狗，
//      既不杀掉正常跑批的 ComfyUI 长渲染，又能在 Godot/pytest 死锁时 5 分钟内强制叫醒对应工人杀进程修 Bug；
//   4. 顺手为由 MCP persist_start 自愈建出的会话补锁真实 modelName。

import {
  appendAudit,
  canAutoRevivePausedError,
  emitHookJson,
  loadSession,
  readStdinJson,
  reviveFromPausedError,
  saveSession,
} from '../lib/core.mjs';

const DEFAULT_WATCHDOG_SEC = 300;
const MAX_WATCHDOG_SEC = 480;

function resolveActivePersistSession(payload) {
  const cid = String(payload?.conversationId || '').trim();
  if (cid) {
    const direct = loadSession(cid);
    if (direct) {
      if (direct.status === 'active') return { state: direct, isChild: false };
      if (canAutoRevivePausedError(direct)) {
        reviveFromPausedError(direct, 'pre_tool_use');
        return { state: direct, isChild: false };
      }
    }
  }
  const rootCid = String(payload?.rootConversationId || '').trim();
  if (rootCid && rootCid !== cid) {
    const parent = loadSession(rootCid);
    if (parent && parent.status === 'active') return { state: parent, isChild: true };
  }
  return null;
}

export function handlePreToolUse(payload) {
  const hit = resolveActivePersistSession(payload);
  if (!hit) return {};

  const { state, isChild } = hit;

  // 仅由主会话同步锁入精确 modelName，并在工具健康调用时清零陈旧的 consecutiveErrors（防 1 小时前网络抖动偷走重试额度）
  if (!isChild) {
    let dirty = false;
    const liveModel = String(payload?.modelName || '').trim();
    if (liveModel && liveModel.toLowerCase() !== 'auto' && state.modelName !== liveModel) {
      state.modelName = liveModel;
      dirty = true;
    }
    if ((state.consecutiveErrors || 0) > 0) {
      state.consecutiveErrors = 0;
      dirty = true;
    }
    if (dirty) saveSession(state);
  }

  const toolName = String(payload?.toolCall?.name || '').toLowerCase();
  if (toolName !== 'run_command') return {};

  const args = payload?.toolCall?.args;
  if (!args || typeof args !== 'object') return {};
  if (args.IsDaemon === true) return {};

  const curTimeout = Number(args.NotificationTimeoutSeconds);
  if (Number.isFinite(curTimeout) && curTimeout > 0 && curTimeout <= MAX_WATCHDOG_SEC) {
    return {};
  }

  appendAudit('pre_tool_watchdog', {
    conversationId: String(payload?.conversationId || ''),
    rootConversationId: isChild ? state.conversationId : null,
    prevTimeout: Number.isFinite(curTimeout) ? curTimeout : null,
    injectedTimeout: DEFAULT_WATCHDOG_SEC,
  });

  return {
    decision: 'allow',
    overwrite: {
      NotificationTimeoutSeconds: DEFAULT_WATCHDOG_SEC,
    },
  };
}

async function main() {
  try {
    const payload = await readStdinJson();
    emitHookJson(handlePreToolUse(payload));
  } catch {
    emitHookJson({});
  }
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` || process.argv[1]?.endsWith('pre-tool-use.mjs')) {
  main();
}
