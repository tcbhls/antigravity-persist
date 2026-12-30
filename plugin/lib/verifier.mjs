// plugin/lib/verifier.mjs
// 持久任务验收：
//   1. 清单全勾检查
//   2. 必备交付文件非空检查
//   3. 独立对抗审查签字门禁（OMC/OMX Verifier Sign-off）
//   4. 深度精修轮次门禁（Max-Quality Polish Passes）
//   5. verifyCmd / guardCmd 独立复跑与 Autoresearch 量化指标抽取

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DEFAULTS, elapsedMinutes, isMetricImproved } from './core.mjs';

const MAX_OUTPUT_CHARS = 2400;
// Stop 在 90s 内必须回复；给宿主通信、交接和保存状态留出余量。
const GATE_BUDGET_MS = 75_000;

function commandRunner(state, cwd) {
  const remainingMs = Number.isFinite(state.budgetMinutes)
    ? Math.floor((state.budgetMinutes - elapsedMinutes(state)) * 60_000)
    : Infinity;
  const deadline = performance.now() + Math.min(GATE_BUDGET_MS, remainingMs);
  const perCommand = Number(state.verifyTimeoutMs) || DEFAULTS.verifyTimeoutMs;
  return (cmd) => runVerifyCommand(cmd, cwd, Math.min(perCommand, Math.floor(deadline - performance.now())));
}

function clipOutput(text, maxChars = MAX_OUTPUT_CHARS) {
  const s = String(text || '').trim();
  if (!s) return '';
  if (s.length <= maxChars) return s;
  const head = Math.floor((maxChars - 8) / 4);
  return `${s.slice(0, head)}\n…\n${s.slice(-(maxChars - 8 - head))}`;
}

function commandFailure(label, result) {
  const detail = clipOutput(result.stderr || result.stdout, 600);
  return `${label}：${result.summary}${detail ? `\n输出摘录：\n${detail}` : ''}`;
}

/** 校验必备交付文件是否存在且非空 */
export function checkRequiredFiles(requiredFiles = [], cwd = process.cwd()) {
  const missing = [];
  const empty = [];
  const verified = [];

  for (const raw of requiredFiles || []) {
    const rel = String(raw || '').trim();
    if (!rel) continue;
    const abs = path.isAbsolute(rel) ? rel : path.resolve(cwd, rel);
    try {
      const st = fs.statSync(abs);
      if (st.isDirectory()) {
        const entries = fs.readdirSync(abs);
        if (entries.length === 0) empty.push(rel);
        else verified.push(rel);
      } else if (st.size === 0) {
        empty.push(rel);
      } else {
        verified.push(rel);
      }
    } catch {
      missing.push(rel);
    }
  }

  return {
    ok: missing.length === 0 && empty.length === 0,
    missing,
    empty,
    verified,
  };
}

/** 独立执行验证或指标命令（Windows 使用 PowerShell，类 Unix 使用 sh -c） */
export function runVerifyCommand(command, cwd = process.cwd(), timeoutMs = DEFAULTS.verifyTimeoutMs) {
  const cmd = String(command || '').trim();
  if (!cmd) {
    return {
      skipped: true,
      passed: true,
      exitCode: 0,
      timedOut: false,
      durationMs: 0,
      stdout: '',
      stderr: '',
      summary: '未配置命令',
      at: new Date().toISOString(),
    };
  }

  const started = Date.now();
  if (timeoutMs <= 0) {
    return {
      skipped: true, passed: false, exitCode: 124, timedOut: true, durationMs: 0,
      stdout: '', stderr: '', summary: '本轮验收时间已用完，未执行', at: new Date().toISOString(),
    };
  }
  const isWin = process.platform === 'win32';
  const execBin = isWin ? 'powershell.exe' : '/bin/sh';
  // Windows PowerShell -Command 默认将外部程序的退出码压成 0/1。
  // 原样传递最后的非零退出码，也避免末尾的输出语句掩盖失败。
  const execArgs = isWin
    ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', [
      '$ErrorActionPreference = "Stop"',
      '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
      cmd,
      'if (-not $? -and -not $LASTEXITCODE) { exit 1 }',
      'if ($LASTEXITCODE) { exit $LASTEXITCODE }',
    ].join('\n')]
    : ['-c', cmd];

  let res;
  try {
    if (!fs.statSync(cwd).isDirectory()) throw new Error(`工作目录不可用：${cwd}`);
    res = spawnSync(execBin, execArgs, {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
  } catch (err) {
    return {
      skipped: false,
      passed: false,
      exitCode: -1,
      timedOut: false,
      durationMs: Date.now() - started,
      stdout: '',
      stderr: String(err?.message || err),
      summary: '无法在任务目录启动命令',
      at: new Date().toISOString(),
    };
  }

  const timedOut = Boolean(res.error && res.error.code === 'ETIMEDOUT');
  const exitCode = timedOut ? 124 : (res.error || res.signal ? -1 : res.status ?? -1);
  const stdout = clipOutput(res.stdout);
  const stderr = clipOutput(res.stderr || res.error?.message);
  const passed = exitCode === 0;

  const summary = passed
    ? `通过 (exit=0, ${Date.now() - started}ms)`
    : timedOut
      ? `超时 (${timeoutMs}ms)`
      : `失败 (${res.error?.code || res.signal || `exit=${exitCode}`})`;

  return {
    skipped: false,
    passed,
    exitCode,
    timedOut,
    durationMs: Date.now() - started,
    stdout,
    stderr,
    summary,
    at: new Date().toISOString(),
  };
}

/** 从命令输出中抽取数值指标（支持自定义 regex，或默认匹配 `METRIC=123.4` / 最后一行浮点数） */
export function extractNumericMetric(outputText, customRegex = '') {
  const text = String(outputText ?? '').replace(/\x1b\[[\d;]*m/g, '').trim();
  if (!text) return null;

  if (customRegex) {
    try {
      const re = new RegExp(customRegex, 'im');
      const m = text.match(re);
      const raw = (m?.[1] ?? m?.[0] ?? '').trim();
      return raw && Number.isFinite(Number(raw)) ? Number(raw) : null;
    } catch {
      // 指定了提取规则就不能悄悄回退到其他日志数字。
      return null;
    }
  }

  // 取末次明确结果；拒绝把耗时、版本号、进度、行号等当成分数。
  const number = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
  const tagged = /\b(METRIC|SCORE|VALUE|LOSS|ACC|ACCURACY|LATENCY)[ \t]*[:=][ \t]*([^\s,;]*)/gi;
  let primary;
  let other;
  for (const match of text.matchAll(tagged)) {
    if (match[1].toUpperCase() === 'METRIC') primary = match[2];
    else other = match[2];
  }
  const raw = primary ?? other ?? text.split(/\r?\n/).at(-1).trim();
  return number.test(raw) && Number.isFinite(Number(raw)) ? Number(raw) : null;
}

/** 运行一次 Autoresearch 指标测量（metricCmd + 可选 guardCmd） */
export function runMetricEvaluation(state, fallbackCwd = process.cwd()) {
  return measureMetric(state, commandRunner(state, state.cwd || fallbackCwd));
}

function measureMetric(state, run) {
  const metricRes = run(state.metricCmd);
  const value = metricRes.passed
    ? extractNumericMetric(metricRes.stdout, state.metricRegex) ?? extractNumericMetric(metricRes.stderr, state.metricRegex)
    : null;
  const guardRes = state.guardCmd ? run(state.guardCmd) : null;
  const guardOk = !guardRes || guardRes.passed;
  const valid = metricRes.passed && guardOk && Number.isFinite(value);

  return {
    valid,
    value,
    metricRes,
    guardRes,
    guardOk,
  };
}

/** 综合验收门禁（支持 skipSoftGates 用于中途仅验证命令） */
export function evaluateCompletionGate(state, fallbackCwd = process.cwd(), opts = {}) {
  const cwd = state.cwd || fallbackCwd;
  const run = commandRunner(state, cwd);
  const failures = [];
  const nextSuggestedPhase = [];

  // 1. 清单全勾
  const openChecklist = (state.checklist || []).filter(
    (item) => item.status !== 'done' && item.status !== 'skipped',
  );
  if (openChecklist.length > 0) {
    failures.push(
      `还有 ${openChecklist.length} 项未完成：${openChecklist.slice(0, 4).map((i) => `[${i.id}] ${i.title}`).join('；')}${openChecklist.length > 4 ? '…' : ''}`,
    );
    nextSuggestedPhase.push('building');
  }

  // 2. 必备非空交付文件
  const fileCheck = checkRequiredFiles(state.requiredFiles || [], cwd);
  if (!fileCheck.ok) {
    if (fileCheck.missing.length > 0) failures.push(`缺少必备交付文件：${fileCheck.missing.join(', ')}`);
    if (fileCheck.empty.length > 0) failures.push(`以下交付文件为空：${fileCheck.empty.join(', ')}`);
    nextSuggestedPhase.push('building');
  }

  // 3. 指标测量已运行回归检查，整轮只执行一次 guardCmd。
  const verifyResult = state.verifyCmd ? run(state.verifyCmd) : null;
  const hasTarget = Number.isFinite(state.targetMetric);
  const needsMetric = hasTarget || state.preset === 'autoresearch';
  const metricCheck = needsMetric && state.metricCmd ? measureMetric(state, run) : null;
  const guardResult = metricCheck ? metricCheck.guardRes : state.guardCmd ? run(state.guardCmd) : null;
  if (verifyResult && !verifyResult.passed) {
    failures.push(commandFailure('验收命令', verifyResult));
    nextSuggestedPhase.push('building');
  }
  if (guardResult && !guardResult.passed) {
    failures.push(commandFailure('回归检查', guardResult));
    nextSuggestedPhase.push('building');
  }

  // 4. 单独汇报指标问题，不把回归失败误报为不达标。
  if (needsMetric && !metricCheck) {
    failures.push('需要测量指标，请先配置指标命令 metricCmd。');
    nextSuggestedPhase.push('building');
  } else if (metricCheck) {
    const { value, metricRes } = metricCheck;
    const lower = state.metricDirection === 'lower';
    if (!metricRes.passed) {
      failures.push(commandFailure('指标命令', metricRes));
      nextSuggestedPhase.push('building');
    } else if (!Number.isFinite(value)) {
      failures.push(state.metricRegex ? '指标提取失败，请检查 metricRegex。' : '未读到指标，请输出 METRIC=数值 或单独一行数值。');
      nextSuggestedPhase.push('building');
    } else if (hasTarget && (lower ? value > state.targetMetric : value < state.targetMetric)) {
      failures.push(`当前指标 ${value}，目标 ${lower ? '≤' : '≥'} ${state.targetMetric}。`);
      nextSuggestedPhase.push('polishing');
    }
  }

  // 自适应任务不强制固定轮数，但不能只凭结束标记或一张全部跳过的清单放行。
  if (state.preset === 'adaptive' && !opts.skipSoftGates && !failures.length) {
    const done = state.checklist?.some((item) => item.status === 'done' && String(item.title || '').trim());
    const verified = fileCheck.verified.length > 0 || metricCheck?.valid
      || [verifyResult, guardResult].some((r) => r?.passed && !r.skipped);
    const checkpoint = String(state.lastProgressSummary || '').trim()
      && state.evidence?.some((entry) => typeof entry === 'string' && entry.trim());
    if (!(done || verified || checkpoint)) {
      failures.push('缺少交付记录。用 persist_checkpoint 标记已完成的清单项，或提交结果摘要与证据；配置的产物或命令通过验收也可。');
      nextSuggestedPhase.push('verifying');
    }
  }

  // 5. 深度精修轮次门禁（Max-Quality 防止初版草率收工）
  if (!opts.skipSoftGates && (state.polishPasses || 0) > 0 && (state.polishCompleted || 0) < state.polishPasses) {
    failures.push(
      `精修进度 ${state.polishCompleted || 0}/${state.polishPasses}。完成一项针对任务目标的改进后，用 persist_checkpoint(polishDelta=1) 记录改动与证据。`,
    );
    nextSuggestedPhase.push('polishing');
  }

  // 6. 独立对抗审查签字门禁（OMC/OMX Verifier Sign-off，禁止自审自过）
  if (!opts.skipSoftGates && state.requireVerifierSignoff) {
    const sig = state.verifierSignoff;
    if (sig?.verdict !== 'PASS' || (sig.wave != null && sig.wave !== (state.wave || 1))) {
      failures.push(
        '本轮尚未通过独立审查。请由另一位代理复核，用 persist_signoff 记录真实结论、问题和证据。',
      );
      nextSuggestedPhase.push('reviewing');
    }
  }

  return {
    passed: failures.length === 0,
    failures,
    suggestedPhase: nextSuggestedPhase[0] || 'verifying',
    openChecklist,
    fileCheck,
    verifyResult,
    guardResult,
    metricCheck,
    improvedHelper: isMetricImproved,
  };
}
