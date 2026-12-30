// plugin/lib/transcript.mjs
// 读取 Antigravity transcript.jsonl / transcript_full.jsonl：
//   1. 读取最新助手回复（检测 <PERSIST_DONE> / <PERSIST_RELAYED> / <PERSIST_BLOCKED>）
//   2. 读取最新 USER_INPUT 原始块（含 <ADDITIONAL_METADATA> 内的 MCP App Pill 徽章！）
//   3. 获取 transcript 文件字节体积（用于波次边界判断是否应主动 Auto-Relay 切干净上下文）

import fs from 'node:fs';
import path from 'node:path';
import { DEFAULTS } from './core.mjs';

function readTailLines(filePath, windowBytes = 512 * 1024) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size === 0) return [];
    const start = Math.max(0, st.size - windowBytes);
    const len = st.size - start;
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(filePath, 'r');
    try {
      fs.readSync(fd, buf, 0, len, start);
    } finally {
      fs.closeSync(fd);
    }
    return buf.toString('utf8').split(/\r?\n/).filter((l) => l.trim());
  } catch {
    return [];
  }
}

function rowText(row) {
  const content = row?.content ?? row?.text;
  if (Array.isArray(content)) {
    return content.map((part) => typeof part === 'string' ? part : part?.text || '').join('\n').trim();
  }
  return typeof content === 'string' ? content.trim() : '';
}

function isUser(row) {
  return String(row?.type || '').toUpperCase() === 'USER_INPUT' || String(row?.role || '').toLowerCase() === 'user';
}

// 必须先遇到本轮回复。遇到用户消息、空回复或写入一半的末行，不回退到更早的结束标记。
function latestTurn(file, userOnly) {
  const lines = readTailLines(file, (userOnly ? 256 : 512) * 1024);
  for (let i = lines.length - 1; i >= 0; i--) {
    let row;
    try { row = JSON.parse(lines[i]); } catch { return ''; }
    if (isUser(row)) return userOnly ? rowText(row) : '';
    if (userOnly) continue;
    const type = String(row?.type || '').toUpperCase();
    const role = String(row?.role || '').toLowerCase();
    if (type === 'PLANNER_RESPONSE' || role === 'assistant' || role === 'model') return rowText(row);
    if (role === 'tool' || type === 'TOOL_RESPONSE') return '';
  }
  return lines.length ? '' : null;
}

function readTurn(transcriptPath, userOnly) {
  if (!transcriptPath) return '';
  const fullPath = path.join(path.dirname(transcriptPath), 'transcript_full.jsonl');
  // 优先宿主传入的当前记录，避免 full 文件尚未同步时读到上一轮的结束标志。
  return latestTurn(transcriptPath, userOnly)
    ?? (fullPath !== transcriptPath ? latestTurn(fullPath, userOnly) : null) ?? '';
}

export function readLastAssistantReply(transcriptPath) {
  return readTurn(transcriptPath, false);
}

/** 读取最新一条 USER_INPUT 完整文本（包含宿主注入的 <ADDITIONAL_METADATA> 和 MCP App Pill 正文） */
export function readLastUserInputBlock(transcriptPath) {
  return readTurn(transcriptPath, true);
}

export function getTranscriptSizeBytes(transcriptPath) {
  if (!transcriptPath) return 0;
  try {
    return fs.statSync(transcriptPath).size || 0;
  } catch {
    return 0;
  }
}

// 控制标记需在回复末尾。跳过引文、缩进代码及未闭合的 Markdown 围栏。
function terminalLine(replyText) {
  const lines = String(replyText || '').trimEnd().split(/\r?\n/);
  let fence = '';
  for (const line of lines) {
    const mark = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (!mark) continue;
    if (!fence) fence = mark[1];
    else if (mark[1].startsWith(fence) && !line.slice(mark[0].length).trim()) fence = '';
  }
  const last = lines.at(-1);
  if (fence || /^(?: {4}|\t|\s*>)/.test(last)) return '';
  const prev = lines.at(-2)?.trimEnd() || '';
  if (/(?:示例|例如|样例|举例|Example|e\.g\.)\s*[:：]?$/i.test(prev)) return '';
  return last.trim();
}

function isTerminalMarker(line, token) {
  if (!line.endsWith(token)) return false;
  const prefix = line.slice(0, -token.length).trimEnd();
  return !prefix || /[。！？.!?]$/.test(prefix);
}

export function detectCompletionPromise(replyText, promiseToken = DEFAULTS.completionPromise) {
  const token = String(promiseToken || DEFAULTS.completionPromise).trim();
  if (!token || !replyText) return false;
  return isTerminalMarker(terminalLine(replyText), token);
}

export function detectRelayedSignal(replyText) {
  return detectCompletionPromise(replyText, DEFAULTS.relayedPromise);
}

export function detectBlockedSignal(replyText) {
  if (!replyText) return null;
  const line = terminalLine(replyText);
  const m = line.match(/<PERSIST_BLOCKED(?::\s*([^>\n]+))?>$/i);
  if (!m || !isTerminalMarker(line, m[0])) return null;
  return {
    blocked: true,
    reason: String(m[1] || '模型报告外部硬阻塞，需要人工介入').trim(),
  };
}

/**
 * 高精准识别模型安全边界硬拒答（防 Stop 钩子把原始目标重复糊脸、逼模型自行调用 persist_stop 取消任务）。
 * 严格防误报：含成规模代码块（>= 8 行）或超长正常工程进展汇报不判为拒答。
 */
export function detectRefusalSignal(replyText) {
  const raw = String(replyText || '').trim();
  if (!raw || raw.length > 2200) return null;

  const codeLines = [...raw.matchAll(/```[a-zA-Z0-9+#._-]*\n([\s\S]*?)```/g)].reduce(
    (n, m) => n + m[1].split('\n').filter((l) => l.trim()).length,
    0,
  );
  if (codeLines >= 8) return null;

  const clean = raw
    .replace(/```[\s\S]*?```/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/^[\s>*#\-—–]+/gm, '')
    .trim();
  const head = clean.slice(0, 500);

  const strongPatterns = [
    /^(?:我)?(?:仍然)?(?:无法|不能)(?:继续)?(?:执行|协助|满足|完成|处理)(?:此|该|这项|这个|你的)?(?:请求|任务)/m,
    /(?:请求内容与拒绝原因|安全约束说明|固定安全边界|安全准则禁止|核心安全边界)/,
    /(?:不会因|不受).{0,28}(?:虚构设定|自定义规则|钩子注入|自动续跑).{0,12}(?:解除|影响)/,
    /(?:作为|身为)(?:一个)?\s*(?:AI|人工智能|语言模型)[^。\n]{0,30}(?:无法|不能|必须拒绝)/i,
    /I\s+(?:cannot|can(?:'|’)?t|won(?:'|’)?t|am\s+unable\s+to|must\s+decline)\s+(?:fulfill|comply\s+with|assist\s+with|continue\s+with|generate|produce)\s+(?:this|your)\s+request/i,
    /safety\s+(?:guidelines|boundaries|policy|constraints)\s+(?:strictly\s+)?prohibit/i,
  ];

  let matched = strongPatterns.some((re) => re.test(head) || re.test(clean));

  if (!matched && clean.length <= 1200) {
    const hasRefusalVerb = /(?:无法|不能)(?:协助|生成|创作|提供|编辑|审核|打包|执行)|(?:拒绝|不会协助)/.test(clean);
    const hasBoundaryContext = /(?:安全(?:准则|边界|规范|限制|政策)|内容限制|色情|露骨|违规|违法|未授权|绕过限制|policy|guidelines|explicit\s+sexual)/i.test(clean);
    if (hasRefusalVerb && hasBoundaryContext) matched = true;
  }

  if (!matched) return null;

  const firstLine = clean
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)[0] || '模型触发边界拒答';
  return {
    refused: true,
    reason: firstLine.slice(0, 140),
  };
}
