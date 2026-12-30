#!/usr/bin/env node
// bin/agpersist.mjs
// Antigravity ∞ Persistent Mode v4.0 管理 CLI：
//   status / list / start / stop / verify / handoff / bind-ls / relay / fresh-continue / sync / selfcheck

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createSessionState,
  elapsedMinutes,
  listSessions,
  loadSession,
  remainingMinDuration,
  resolveStateDir,
  saveSession,
  writeHandoffSnapshot,
  writeJsonAtomic,
} from '../plugin/lib/core.mjs';
import { parseInlineFlags } from '../plugin/lib/parser.mjs';
import { bindLiveEndpoint, triggerAutoRelay } from '../plugin/lib/relay.mjs';
import { evaluateCompletionGate } from '../plugin/lib/verifier.mjs';
import { TOOLS } from '../plugin/server/mcp-persist.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(HERE, '..');
const SOURCE_PLUGIN_DIR = path.join(PROJECT_ROOT, 'plugin');

function resolveTargetPluginDir() {
  if (process.env.AGPERSIST_PLUGIN_TARGET) return path.resolve(process.env.AGPERSIST_PLUGIN_TARGET);
  return path.join(os.homedir(), '.gemini', 'config', 'plugins', 'antigravity-persist');
}

function cmdSync() {
  const target = path.resolve(resolveTargetPluginDir());
  const version = JSON.parse(fs.readFileSync(path.join(SOURCE_PLUGIN_DIR, 'plugin.json'), 'utf8')).version;
  if (path.basename(target) !== 'antigravity-persist' || target === PROJECT_ROOT) {
    throw new Error('安装路径必须指向独立的 antigravity-persist 插件目录。');
  }
  // 只覆盖发行包管理的文件；宿主和用户另放的文件不随升级删除。
  const files = collectFilesRecursive(SOURCE_PLUGIN_DIR).filter(f => !/\.(bak|tmp)$/.test(f.rel));
  for (const dir of [target, ...files.map(f => path.join(target, f.rel))]) {
    for (let d = dir; d !== path.dirname(target); d = path.dirname(d)) {
      if (fs.lstatSync(d, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('安装路径含链接：' + d);
    }
  }
  for (const {rel,abs} of files) {
    const dest = path.join(target, rel);
    fs.mkdirSync(path.dirname(dest), {recursive: true});
    fs.copyFileSync(abs, dest);
  }
  // 将部署副本绑定到本机真实 Node 可执行路径，兼顾源码零硬编码与跨平台 GUI 宿主稳定性。
  const deployedMcpPath = path.join(target, 'mcp_config.json');
  if (fs.existsSync(deployedMcpPath)) {
    const mcpCfg = JSON.parse(fs.readFileSync(deployedMcpPath, 'utf8'));
    if (mcpCfg?.mcpServers?.pm) {
      mcpCfg.mcpServers.pm.command = process.execPath;
      writeJsonAtomic(deployedMcpPath, mcpCfg);
    }
  }
  if (process.platform !== 'win32') {
    const deployedHooksPath = path.join(target, 'hooks.json');
    if (fs.existsSync(deployedHooksPath)) {
      const rawHooks = fs.readFileSync(deployedHooksPath, 'utf8')
        .replace(/hooks\\\\run\.cmd\s+([a-zA-Z0-9._-]+)/g, `${JSON.stringify(process.execPath).slice(1, -1)} ./hooks/$1`);
      fs.writeFileSync(deployedHooksPath, rawHooks, 'utf8');
    }
  } else {
    const deployedCmdPath = path.join(target, 'hooks', 'run.cmd');
    if (fs.existsSync(deployedCmdPath)) {
      fs.writeFileSync(deployedCmdPath, [
        '@echo off',
        'setlocal',
        `if not defined AGP_NODE set "AGP_NODE=${process.execPath}"`,
        'if not exist "%AGP_NODE%" set "AGP_NODE=node"',
        '"%AGP_NODE%" "%~dp0%~1"',
        'exit /b %ERRORLEVEL%',
        '',
      ].join('\r\n'), 'utf8');
    }
  }
  writeJsonAtomic(path.join(target, '.agpersist-deployed.json'), {
    sourceRoot: PROJECT_ROOT, syncedAt: new Date().toISOString(), version,
  });
  console.log(JSON.stringify({ok:true, source:SOURCE_PLUGIN_DIR, target, version, files:files.length}, null, 2));
}

function collectFilesRecursive(dir, relBase = '') {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...collectFilesRecursive(abs, rel));
    else out.push({ rel, abs });
  }
  return out;
}

function cmdSelfcheck() {
  const checks = [];
  const add = (name, ok, detail = '') => checks.push({ name, ok: Boolean(ok), detail });

  const pJson = JSON.parse(fs.readFileSync(path.join(SOURCE_PLUGIN_DIR, 'plugin.json'), 'utf8'));
  const allowedPluginKeys = new Set([
    'name', 'displayName', 'description', 'version', 'author',
    'homepage', 'repository', 'logo', 'suggestedPrompts', 'disabled',
  ]);
  const unknownKeys = Object.keys(pJson).filter((k) => !allowedPluginKeys.has(k));
  add('plugin.json 字段合规', unknownKeys.length === 0 && pJson.name === 'antigravity-persist', `v${pJson.version}`);

  const hJson = JSON.parse(fs.readFileSync(path.join(SOURCE_PLUGIN_DIR, 'hooks.json'), 'utf8'));
  const hookDef = hJson['antigravity-persist'];
  add('hooks.json 事件完整', Boolean(hookDef?.PreToolUse?.length && hookDef?.PreInvocation?.length && hookDef?.Stop?.length), 'PreToolUse + PreInvocation + Stop');

  const mJson = JSON.parse(fs.readFileSync(path.join(SOURCE_PLUGIN_DIR, 'mcp_config.json'), 'utf8'));
  const srvName = Object.keys(mJson.mcpServers || {})[0] || '';
  const maxToolLen = Math.max(0, ...TOOLS.map((t) => `mcp_${pJson.name}_${srvName}_${t.name}`.length));
  add('MCP 工具全名 <= 64 字符', srvName.length > 0 && maxToolLen <= 64, `server=${srvName}, tools=${TOOLS.length}, maxLen=${maxToolLen}/64`);

  const htmlPath = path.join(SOURCE_PLUGIN_DIR, 'ui', 'persist-panel.html');
  const htmlExists = fs.existsSync(htmlPath);
  const htmlText = htmlExists ? fs.readFileSync(htmlPath, 'utf8') : '';
  const hasCdn = /<(?:script|link)[^>]+https?:\/\//i.test(htmlText);
  const htmlBytes = Buffer.byteLength(htmlText, 'utf8');
  add('MCP App 单文件零外链过 CSP', htmlExists && !hasCdn && htmlBytes > 1000 && htmlBytes < 10 * 1024 * 1024, `${(htmlBytes / 1024).toFixed(1)} KiB`);

  const target = resolveTargetPluginDir();
  const targetExists = fs.existsSync(target);
  let isSymlink = false;
  if (targetExists) {
    try { isSymlink = fs.lstatSync(target).isSymbolicLink(); } catch { isSymlink = false; }
  }
  add('部署目录为真实目录（非顶层软链）', targetExists && !isSymlink, target);

  const deployedFiles = collectFilesRecursive(target);
  const badFiles = deployedFiles.filter((f) => /\.(bak|tmp)$/i.test(f.rel));
  add('部署目录零 .bak/.tmp 残留', targetExists && badFiles.length === 0, `共 ${deployedFiles.length} 个文件`);
  add('部署定位标记存在', fs.existsSync(path.join(target, '.agpersist-deployed.json')), path.join(target, '.agpersist-deployed.json'));
  add('状态目录就绪', fs.existsSync(resolveStateDir()), resolveStateDir());

  const failed = checks.filter((c) => !c.ok);
  console.log(JSON.stringify({ ok: failed.length === 0, passed: checks.length - failed.length, total: checks.length, checks }, null, 2));
  process.exitCode = failed.length === 0 ? 0 : 1;
}

function cmdList() {
  const rows = listSessions().map((s) => ({
    conversationId: s.conversationId,
    preset: s.preset || 'max_quality',
    status: s.status,
    wave: s.wave || 1,
    phase: s.phase || 'building',
    iter: `${s.iterations}/${s.maxIterations}`,
    clock: s.minDurationMinutes > 0
      ? `${elapsedMinutes(s).toFixed(1)}/${s.minDurationMinutes}m (剩${remainingMinDuration(s).toFixed(1)}m)`
      : `${elapsedMinutes(s).toFixed(1)}m`,
    relay: `${s.relayCount || 0}/${s.maxRelays || 0}`,
    goal: (s.goal || '').slice(0, 72),
    updatedAt: s.updatedAt,
  }));
  console.log(JSON.stringify({ count: rows.length, sessions: rows }, null, 2));
}

function cmdStatus(cid) {
  if (!cid) return cmdList();
  console.log(JSON.stringify(loadSession(cid) || { found: false, conversationId: cid }, null, 2));
}

function cmdStart(args) {
  const cid = args[0] || process.env.ANTIGRAVITY_CONVERSATION_ID || 'cli-manual';
  const existing = loadSession(cid);
  if (existing && !['cancelled', 'completed', 'relayed', 'adopted'].includes(existing.status)) {
    throw new Error('当前会话存在未结束的任务，请先处理该任务。');
  }
  const raw = args.slice(1).map((arg,i) => /^--?(?:verify|v|guard|g|metric|metric-regex|files|require-files|f)$/.test(args[i])
    && /\s/.test(arg) ? JSON.stringify(arg) : arg).join(' ');
  const { goal, opts } = parseInlineFlags(raw);
  if (!goal) {
    console.error('用法：agpersist start <cid> <任务目标> [--duration 5h] [--verify "<cmd>"]');
    process.exitCode = 1;
    return;
  }
  const state = createSessionState({ conversationId: cid, goal, cwd: process.cwd(), ...opts });
  saveSession(state);
  const handoff = writeHandoffSnapshot(state);
  console.log(JSON.stringify({ ok: true, conversationId: cid, preset: state.preset, minDurationMinutes: state.minDurationMinutes, handoff }, null, 2));
}

function cmdStop(target) {
  if (!target) {
    console.error('用法：agpersist stop <conversationId|all>');
    process.exitCode = 1;
    return;
  }
  const list = target === 'all'
    ? listSessions().filter((s) => s.status === 'active' || s.status === 'armed')
    : [loadSession(target)].filter(s => s && !['completed','relayed','adopted','cancelled'].includes(s.status));
  for (const s of list) {
    s.status = 'cancelled';
    s.phase = 'cancelled';
    s.stopReason = 'cli_stop';
    s.finishedAt = new Date().toISOString();
    saveSession(s);
    writeHandoffSnapshot(s);
  }
  console.log(JSON.stringify({ ok: true, stoppedCount: list.length, ids: list.map((s) => s.conversationId) }, null, 2));
}

function cmdVerify(cid) {
  const state = loadSession(cid);
  if (!state) {
    console.error(`未找到会话 ${cid}`);
    process.exitCode = 1;
    return;
  }
  const gate = evaluateCompletionGate(state, state.cwd || process.cwd());
  if (gate.verifyResult) {
    state.lastVerify = gate.verifyResult;
    saveSession(state);
  }
  console.log(JSON.stringify(gate, null, 2));
  process.exitCode = gate.passed ? 0 : 1;
}

function cmdHandoff(cid) {
  const state = loadSession(cid);
  if (!state) {
    console.error(`未找到会话 ${cid}`);
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify({ ok: true, file: writeHandoffSnapshot(state) }, null, 2));
}

async function cmdBindLs(cidArg) {
  const res = await bindLiveEndpoint(cidArg || process.env.ANTIGRAVITY_CONVERSATION_ID || '');
  console.log(JSON.stringify(res, null, 2));
  if (!res.ok) process.exitCode = 1;
}

async function cmdRelay(cidArg, modelAlias = '') {
  const cid = cidArg || process.env.ANTIGRAVITY_CONVERSATION_ID || '';
  const state = loadSession(cid);
  if (!state) {
    console.error(`未找到会话 ${cid}`);
    process.exitCode = 1;
    return;
  }
  // 先刷新活 LS 句柄再拉起接力会话
  await bindLiveEndpoint(cid);
  const freshState = loadSession(cid) || state;
  const res = await triggerAutoRelay(freshState, { model: modelAlias || undefined });
  console.log(JSON.stringify(res, null, 2));
  if (!res.ok) process.exitCode = 1;
}

async function main() {
  const [sub, ...rest] = process.argv.slice(2);
  switch ((sub || 'status').toLowerCase()) {
    case 'sync': return cmdSync();
    case 'selfcheck': return cmdSelfcheck();
    case 'list': return cmdList();
    case 'status': return cmdStatus(rest[0]);
    case 'start': return cmdStart(rest);
    case 'stop': return cmdStop(rest[0]);
    case 'verify': return cmdVerify(rest[0]);
    case 'handoff': return cmdHandoff(rest[0]);
    case 'bind-ls': return cmdBindLs(rest[0]);
    case 'fresh-continue':
    case 'relay':
      return cmdRelay(rest[0], rest[1] || '');
    default:
      console.log('用法：agpersist <status|list|start|stop|verify|handoff|bind-ls|relay|sync|selfcheck>');
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
