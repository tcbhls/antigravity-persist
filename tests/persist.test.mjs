// tests/persist.test.mjs
// Antigravity ∞ Persistent Mode v3.0 全量回归测试（100% 复现并锁定赤蛙巡天 5h 实战暴露的全部根因）

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { handlePreInvocation } from '../plugin/hooks/pre-invocation.mjs';
import { handlePreToolUse } from '../plugin/hooks/pre-tool-use.mjs';
import { handleStop } from '../plugin/hooks/stop.mjs';
import { asciiSafeJson, loadSession, readExperiments, saveSession } from '../plugin/lib/core.mjs';
import { extractNaturalDurationMinutes, parsePillMetadata, parseUserCommand } from '../plugin/lib/parser.mjs';
import { APP_URI, executeTool, TOOLS } from '../plugin/server/mcp-persist.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PLUGIN_DIR = path.join(ROOT, 'plugin');

function createTempSandbox(prefix = 'agpersist-v3-') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const stateDir = path.join(base, 'state');
  const workDir = path.join(base, 'work');
  const artifactDir = path.join(base, 'artifacts');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(artifactDir, { recursive: true });
  return {
    base,
    stateDir,
    workDir,
    artifactDir,
    transcriptPath: path.join(base, 'transcript.jsonl'),
    cleanup() {
      fs.rmSync(base, { recursive: true, force: true });
    },
  };
}

function writeTranscriptRow(transcriptPath, type, content) {
  fs.appendFileSync(transcriptPath, JSON.stringify({ type, content }) + '\n', 'utf8');
}

test('1. 普通对话零干扰且礼让 @local / @dirty', async () => {
  const sb = createTempSandbox();
  process.env.AGPERSIST_STATE_DIR = sb.stateDir;
  try {
    assert.deepEqual(await handlePreInvocation({ conversationId: 'c1', invocationNum: 0, lastUserInput: '帮我查一下日志' }), {});
    assert.deepEqual(await handlePreInvocation({ conversationId: 'c1', invocationNum: 0, lastUserInput: '@local 测试' }), {});
    assert.deepEqual(await handleStop({ conversationId: 'c1', terminationReason: 'NO_TOOL_CALL', fullyIdle: true }), {});
  } finally {
    delete process.env.AGPERSIST_STATE_DIR;
    sb.cleanup();
  }
});

test('2. 自然语言冲刺时长精准识别（高召回 + 零误报）与 Pill 元数据解析', () => {
  assert.equal(extractNaturalDurationMinutes('进行为期5个小时的“赤蛙巡天”小游戏优化'), 300);
  assert.equal(extractNaturalDurationMinutes('持续两个半小时深度重构并跑通所有测试'), 150);
  assert.equal(extractNaturalDurationMinutes('连续调试90分钟把界面和玩法修完'), 90);
  assert.equal(extractNaturalDurationMinutes('run a 4-hour sprint to harden the API'), 240);
  assert.equal(extractNaturalDurationMinutes('please optimize for 3.5 hours'), 210);
  // 普通技术语句绝不误识别成冲刺时长
  assert.equal(extractNaturalDurationMinutes('把 Redis 缓存过期时间改成 5 分钟'), 0);

  const pJson = parsePillMetadata('<!-- AGPERSIST:PILL {"preset":"max_quality","minDurationMinutes":300,"verifyCmd":"npm test"} -->');
  assert.equal(pJson.preset, 'max_quality');
  assert.equal(pJson.minDurationMinutes, 300);
  assert.equal(pJson.verifyCmd, 'npm test');

  const pLegacy = parsePillMetadata('<!-- AGPERSIST:PILL preset=autoresearch -->');
  assert.equal(pLegacy.preset, 'autoresearch');

  const cmd = parseUserCommand('@persist 进行为期5个小时的重构 --verify "npm test"');
  assert.equal(cmd.opts.minDurationMinutes, 300);
  assert.equal(cmd.opts.verifyCmd, 'npm test');

  // 兼容用户在 ∞ 后不加空格直接跟正文（如 "∞进行为期5个小时的..."）
  const cmdNoSpace = parseUserCommand('∞进行为期5个小时的“赤蛙巡天”小游戏优化。1.反复上网调研');
  assert.equal(cmdNoSpace.action, 'start');
  assert.equal(cmdNoSpace.opts.minDurationMinutes, 300);
  assert.equal(cmdNoSpace.opts.preset, 'max_quality');

  // 兼容前置斜杠命令（如 "/swarm @persist 开启 9.5 小时（570 分钟）满血持久冲刺，一直持续到跑满 9.5 小时"）
  const cmdSwarm = parseUserCommand('/swarm @persist 开启 9.5 小时（570 分钟）满血持久冲刺，一直持续到跑满 9.5 小时或额度耗尽为止');
  assert.equal(cmdSwarm.action, 'start');
  assert.equal(cmdSwarm.opts.minDurationMinutes, 570);
});

test('3. 完整复现并根治「新对话 default.json 孤儿槽 + Pill 徽章」激活 Bug', async () => {
  const sb = createTempSandbox();
  process.env.AGPERSIST_STATE_DIR = sb.stateDir;
  try {
    // 模拟用户在空新对话点击侧栏 ∞ 开关 -> 此时无 UUID，落进 default.json
    await executeTool('persist_arm', {
      conversationId: 'default',
      armed: true,
      requirePill: true,
      preset: 'max_quality',
      verifyCmd: 'python tools/validate_schema.py',
    });
    assert.equal(loadSession('default').status, 'armed');

    // 先验证：另一条**没有挂 Pill** 的普通对话（类似 0239451e），绝不会误领养 default.json！
    const otherNormalBefore = await handlePreInvocation({
      conversationId: 'other-normal-chat-no-pill',
      invocationNum: 0,
      lastUserInput: '帮我修改一下 purge 配置，不要降级我的插件',
      cwd: sb.workDir,
    });
    assert.deepEqual(otherNormalBefore, {});
    assert.equal(loadSession('default').status, 'armed');

    // 再验证：在 armed 预备态调用 persist_verify 返回友好提示，不报“2项未通过”
    const armedVerify = JSON.parse((await executeTool('persist_verify', { conversationId: 'default' })).content[0].text);
    assert.equal(armedVerify.notStarted, true);
    assert.equal(armedVerify.failures.length, 0);

    // 接着用户在**挂载了 Pill** 的真实新对话发送第一条消息 -> 100% 领养并激活！
    const userPrompt = '进行为期5个小时的“赤蛙巡天”小游戏优化。1.调研 2.地图 3.UI 4.试玩';
    writeTranscriptRow(
      sb.transcriptPath,
      'USER_INPUT',
      `<USER_REQUEST>\nAttached context: @[MCP App: open_persist_panel (antigravity-persist_pm)]\n\n${userPrompt}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n<!-- AGPERSIST:PILL {"preset":"max_quality","minDurationMinutes":0,"verifyCmd":"python tools/validate_schema.py"} -->\n</ADDITIONAL_METADATA>`,
    );

    const pre = await handlePreInvocation({
      conversationId: '51600bc9-real-uuid',
      invocationNum: 0,
      lastUserInput: userPrompt,
      transcriptPath: sb.transcriptPath,
      cwd: sb.workDir,
      artifactDirectoryPath: sb.artifactDir,
      modelName: 'gemini-4-neon-xhigh',
    });
    assert.equal(pre.injectSteps?.length, 1);
    assert.match(pre.injectSteps[0].systemMessage.systemMessage, /300 分钟/);
    assert.match(pre.injectSteps[0].systemMessage.systemMessage, /bind-ls/);

    // 真实 UUID 已建出 active 状态且继承了 300 分钟硬底线与自动放大上限
    const st = loadSession('51600bc9-real-uuid');
    assert.equal(st.status, 'active');
    assert.equal(st.minDurationMinutes, 300);
    assert.ok(st.budgetMinutes >= 390);
    assert.ok(st.maxIterations >= 100);
    assert.ok(st.maxRelays >= 15);
    assert.equal(st.verifyCmd, 'python tools/validate_schema.py');
    assert.equal(st.modelName, 'gemini-4-neon-xhigh');

    // default.json 已被原子消耗，第二条无关新对话绝不会串台误触发！
    assert.equal(loadSession('default').status, 'adopted');
    const unrelated = await handlePreInvocation({
      conversationId: 'other-normal-chat',
      invocationNum: 0,
      lastUserInput: '帮我写个简单正则',
      cwd: sb.workDir,
    });
    assert.deepEqual(unrelated, {});
  } finally {
    delete process.env.AGPERSIST_STATE_DIR;
    sb.cleanup();
  }
});

test('4. 陈旧 armed 状态超过 30 分钟 TTL 自动失效，绝不跨天误劫持普通对话', async () => {
  const sb = createTempSandbox();
  process.env.AGPERSIST_STATE_DIR = sb.stateDir;
  try {
    await executeTool('persist_arm', { conversationId: 'conv-stale', armed: true, preset: 'autoresearch' });
    const st = loadSession('conv-stale');
    // 伪造 2 天前的陈旧时间戳
    const oldTs = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    st.updatedAt = oldTs;
    st.startedAt = oldTs;
    fs.writeFileSync(path.join(sb.stateDir, 'sessions', 'conv-stale.json'), JSON.stringify(st, null, 2), 'utf8');

    const out = await handlePreInvocation({
      conversationId: 'conv-stale',
      invocationNum: 0,
      lastUserInput: '两天后随便问个普通问题',
      cwd: sb.workDir,
    });
    assert.deepEqual(out, {});
    assert.equal(loadSession('conv-stale').status, 'cancelled');
    assert.equal(loadSession('conv-stale').stopReason, 'armed_ttl_expired');

    // 同会话若通过面板挂了 Pill（requirePill=true），用户点 × 删掉 Pill 后发普通消息也绝不误劫持
    await executeTool('persist_arm', { conversationId: 'conv-dismissed', armed: true, requirePill: true, preset: 'max_quality' });
    const noPillSame = await handlePreInvocation({
      conversationId: 'conv-dismissed',
      invocationNum: 0,
      lastUserInput: '这是为啥',
      cwd: sb.workDir,
    });
    assert.deepEqual(noPillSame, {});
  } finally {
    delete process.env.AGPERSIST_STATE_DIR;
    sb.cleanup();
  }
});

test('5. 5 小时 Time-Box 硬底线：77 分钟完成 Wave #1 强制推入 Wave #2、波次边界双冗余接力、跑满 290 分钟优雅收官', async () => {
  const sb = createTempSandbox();
  process.env.AGPERSIST_STATE_DIR = sb.stateDir;
  try {
    await executeTool('persist_start', {
      conversationId: 'conv-5h',
      preset: 'max_quality',
      goal: '进行为期5个小时的小游戏全面优化',
      cwd: sb.workDir,
      polishPasses: 1,
      requireVerifierSignoff: true,
      autoRelay: true,
    });
    const st = loadSession('conv-5h');
    assert.equal(st.minDurationMinutes, 300);
    // 模拟已运行 77 分钟（离 300 分钟还差 223 分钟！）
    const t77 = new Date(Date.now() - 77 * 60000).toISOString();
    st.sprintStartedAt = t77;
    st.startedAt = t77;
    st.waveStartedAt = t77;
    st.polishCompleted = 1;
    st.verifierSignoff = { verdict: 'PASS', reviewer: 'verifier', summary: 'Wave 1 全绿', at: new Date().toISOString() };
    saveSession(st);

    writeTranscriptRow(sb.transcriptPath, 'PLANNER_RESPONSE', 'Wave #1 全部改完测试通过！<PERSIST_DONE>');

    // 5a: 上下文轻且未达波次重型阈值 -> 同会话直接推入 Wave #2（重置审查与精修计数器）
    const s = loadSession('conv-5h');
    s.waveStartedAt = new Date(Date.now() - 10 * 60000).toISOString(); // 仅波次耗时 10m，不触发接力
    saveSession(s);
    const wave2Out = await handleStop(
      { conversationId: 'conv-5h', terminationReason: 'NO_TOOL_CALL', fullyIdle: true, transcriptPath: sb.transcriptPath, cwd: sb.workDir },
      { transcriptSizeBytes: 50 * 1024 },
    );
    assert.equal(wave2Out.decision, 'continue');
    assert.match(wave2Out.reason, /NEXT_WAVE wave=2/);
    assert.match(wave2Out.reason, /还剩/);
    const afterW1 = loadSession('conv-5h');
    assert.equal(afterW1.wave, 2);
    assert.equal(afterW1.wavesCompleted.length, 1);
    assert.equal(afterW1.verifierSignoff, null);
    assert.equal(afterW1.polishCompleted, 0);

    // 5b: Wave #2 完成于 160 分钟且上下文已重（500KB）+ 活 LS 可达 -> 严格锁死原模型 gemini-4-neon-xhigh 切干净新会话 Wave #3！
    afterW1.sprintStartedAt = new Date(Date.now() - 160 * 60000).toISOString();
    afterW1.waveStartedAt = new Date(Date.now() - 55 * 60000).toISOString();
    afterW1.modelName = 'gemini-4-neon-xhigh';
    afterW1.polishCompleted = 1;
    afterW1.verifierSignoff = { verdict: 'PASS', reviewer: 'verifier', summary: 'Wave 2 全绿', at: new Date().toISOString() };
    saveSession(afterW1);

    const calls = [];
    const mockFetch = async (url, init) => {
      calls.push(url);
      if (url.endsWith('/GetConversation')) {
        return {
          ok: true,
          status: 200,
          async json() { return { metadata: { projectId: 'proj-chiwa-702b', environmentId: 'env-godot' } }; },
        };
      }
      const body = JSON.parse(init.body);
      assert.equal(body.model, 'gemini-4-neon-xhigh');
      assert.equal(body.projectId, 'proj-chiwa-702b');
      assert.equal(body.environmentId, 'env-godot');
      assert.match(body.prompt[0].text, /Wave #3/);
      return {
        ok: true,
        status: 200,
        async text() { return JSON.stringify({ conversation: { id: 'conv-5h-wave3-clean' } }); },
      };
    };

    const relayOut = await handleStop(
      { conversationId: 'conv-5h', terminationReason: 'NO_TOOL_CALL', fullyIdle: true, transcriptPath: sb.transcriptPath, cwd: sb.workDir, modelName: 'gemini-4-neon-xhigh' },
      {
        transcriptSizeBytes: 500 * 1024,
        relayOpts: { endpoint: { addr: '127.0.0.1:52885', csrf: 'tok' }, fetchImpl: mockFetch },
      },
    );
    assert.deepEqual(relayOut, {});
    assert.equal(calls.length, 2);
    assert.equal(loadSession('conv-5h').status, 'relayed');
    const w3 = loadSession('conv-5h-wave3-clean');
    assert.equal(w3.status, 'active');
    assert.equal(w3.wave, 3);
    assert.equal(w3.wavesCompleted.length, 2);
    assert.equal(w3.projectId, 'proj-chiwa-702b');
    assert.equal(w3.modelName, 'gemini-4-neon-xhigh');
    assert.equal(w3.minDurationMinutes, 300);

    // 5b-strict: 若未捕获 modelName，严格模型锁绝不静默降级为 "pro"（拒绝降级拉起，留在本会话原模型续跑）
    await executeTool('persist_start', {
      conversationId: 'conv-nomodel',
      preset: 'max_quality',
      goal: '持续 3 小时无模型名防降级测试',
      cwd: sb.workDir,
      polishPasses: 0,
      requireVerifierSignoff: false,
      autoRelay: true,
    });
    const noM = loadSession('conv-nomodel');
    noM.sprintStartedAt = new Date(Date.now() - 40 * 60000).toISOString();
    noM.waveStartedAt = new Date(Date.now() - 40 * 60000).toISOString();
    saveSession(noM);
    const strictReject = await handleStop(
      { conversationId: 'conv-nomodel', terminationReason: 'NO_TOOL_CALL', fullyIdle: true, transcriptPath: sb.transcriptPath },
      { transcriptSizeBytes: 600 * 1024, relayOpts: { endpoint: { addr: '127.0.0.1:52885', csrf: 'tok' }, fetchImpl: mockFetch } },
    );
    assert.equal(strictReject.decision, 'continue');
    assert.match(loadSession('conv-nomodel').pendingRelayReason, /严格模型锁/);

    // 5c: Wave #3 跑满 290 分钟（>= 95% * 300 = 285 分钟）且所有门禁通过 -> 光荣收官！
    w3.sprintStartedAt = new Date(Date.now() - 290 * 60000).toISOString();
    w3.polishCompleted = 1;
    w3.verifierSignoff = { verdict: 'PASS', reviewer: 'verifier', summary: 'Wave 3 终验全绿', at: new Date().toISOString() };
    saveSession(w3);
    const doneOut = await handleStop({
      conversationId: 'conv-5h-wave3-clean',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      transcriptPath: sb.transcriptPath,
      cwd: sb.workDir,
    });
    assert.deepEqual(doneOut, {});
    assert.equal(loadSession('conv-5h-wave3-clean').status, 'completed');
    assert.match(loadSession('conv-5h-wave3-clean').stopReason, /verified_complete_timebox/);
  } finally {
    delete process.env.AGPERSIST_STATE_DIR;
    sb.cleanup();
  }
});

test('6. 波次边界接力自愈：当 Hook 无法直连 LS 时不静默停机，改为指令代理在 run_command 调 agpersist relay', async () => {
  const sb = createTempSandbox();
  process.env.AGPERSIST_STATE_DIR = sb.stateDir;
  try {
    await executeTool('persist_start', {
      conversationId: 'conv-selfheal',
      preset: 'max_quality',
      goal: '持续 4 小时深度优化',
      cwd: sb.workDir,
      polishPasses: 0,
      requireVerifierSignoff: false,
      autoRelay: true,
    });
    const st = loadSession('conv-selfheal');
    st.sprintStartedAt = new Date(Date.now() - 60 * 60000).toISOString();
    st.waveStartedAt = new Date(Date.now() - 60 * 60000).toISOString();
    saveSession(st);

    writeTranscriptRow(sb.transcriptPath, 'PLANNER_RESPONSE', '完成一轮！<PERSIST_DONE>');
    const out = await handleStop(
      { conversationId: 'conv-selfheal', terminationReason: 'NO_TOOL_CALL', fullyIdle: true, transcriptPath: sb.transcriptPath },
      {
        transcriptSizeBytes: 600 * 1024,
        relayOpts: { endpoint: null },
      },
    );
    assert.equal(out.decision, 'continue');
    assert.match(out.reason, /WAVE_RELAY_NEEDED/);
    assert.match(out.reason, /agpersist\.mjs" relay conv-selfheal/);
  } finally {
    delete process.env.AGPERSIST_STATE_DIR;
    sb.cleanup();
  }
});

test('7. Autoresearch 指标爬山账本 + Fork-and-Flush 破局 + Resting 休眠与配额停机', async () => {
  const sb = createTempSandbox();
  process.env.AGPERSIST_STATE_DIR = sb.stateDir;
  try {
    const scoreFile = path.join(sb.workDir, 'score.txt');
    fs.writeFileSync(scoreFile, '80', 'utf8');
    const metricCmd = `node -e "const fs=require('fs'); console.log('METRIC=' + fs.readFileSync('score.txt','utf8').trim())"`;

    await executeTool('persist_start', {
      conversationId: 'conv-auto',
      preset: 'autoresearch',
      goal: '指标爬山测试',
      cwd: sb.workDir,
      metricCmd,
      metricDirection: 'higher',
    });

    const e1 = JSON.parse((await executeTool('persist_experiment', { conversationId: 'conv-auto', hypothesis: '基线' })).content[0].text);
    assert.equal(e1.record.decision, 'baseline');
    fs.writeFileSync(scoreFile, '92', 'utf8');
    const e2 = JSON.parse((await executeTool('persist_experiment', { conversationId: 'conv-auto', hypothesis: '优化' })).content[0].text);
    assert.equal(e2.record.decision, 'keep');
    assert.equal(readExperiments('conv-auto').length, 2);

    // Resting 放行
    assert.deepEqual(await handleStop({ conversationId: 'conv-auto', terminationReason: 'NO_TOOL_CALL', fullyIdle: false }), {});
    // 配额耗尽绝不空转接力
    assert.deepEqual(await handleStop({ conversationId: 'conv-auto', terminationReason: 'MAX_TOKEN_BUDGET_EXCEEDED', fullyIdle: true }), {});
    assert.equal(loadSession('conv-auto').status, 'paused_budget');
  } finally {
    delete process.env.AGPERSIST_STATE_DIR;
    sb.cleanup();
  }
});

test('8. Windows 真实子进程 run.cmd 纯 ASCII 输出 + Stdio MCP Server v3.0 协议校验', () => {
  for (const t of TOOLS) {
    assert.ok(`mcp_antigravity-persist_pm_${t.name}`.length <= 64);
  }
  const sb = createTempSandbox();
  try {
    const env = { ...process.env, AGPERSIST_STATE_DIR: sb.stateDir };
    const preRes = spawnSync('cmd', ['/c', 'hooks\\run.cmd', 'pre-invocation.mjs'], {
      cwd: PLUGIN_DIR,
      input: JSON.stringify({
        conversationId: 'conv-win-v3',
        invocationNum: 0,
        lastUserInput: '∞ 进行为期5个小时的全面打磨',
        cwd: sb.workDir,
      }),
      encoding: 'utf8',
      env,
      windowsHide: true,
    });
    assert.equal(preRes.status, 0, preRes.stderr);
    assert.equal(/[^\x00-\x7f]/.test(preRes.stdout), false);
    assert.match(JSON.parse(preRes.stdout).injectSteps[0].systemMessage.systemMessage, /300 分钟/);
    assert.ok(asciiSafeJson({ a: '∞' }).includes('\\u221e'));

    const frames = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri: APP_URI } }),
    ].join('\n') + '\n';
    const mcpRes = spawnSync(process.execPath, [path.join(PLUGIN_DIR, 'server', 'mcp-persist.mjs')], {
      input: frames,
      encoding: 'utf8',
      env,
      windowsHide: true,
    });
    assert.equal(mcpRes.status, 0, mcpRes.stderr);
    const rows = mcpRes.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(rows[0].result.serverInfo.version, '4.0.0');
    assert.match(rows[1].result.contents[0].text, /最低持续冲刺时长/);
  } finally {
    sb.cleanup();
  }
});

test('9. PreToolUse 防挂死看门狗：覆盖主会话与所有 Swarm/子代理（rootConversationId），普通对话与守护进程零干预', async () => {
  const sb = createTempSandbox();
  process.env.AGPERSIST_STATE_DIR = sb.stateDir;
  try {
    // 普通对话不干预
    assert.deepEqual(handlePreToolUse({
      conversationId: 'conv-normal',
      toolCall: { name: 'run_command', args: { CommandLine: 'godot --headless' } },
    }), {});

    await executeTool('persist_start', { conversationId: 'conv-wd', goal: '看门狗测试', cwd: sb.workDir });

    // 主会话未设 NotificationTimeoutSeconds -> 自动注入 300s 并顺手锁入 modelName
    const injected = handlePreToolUse({
      conversationId: 'conv-wd',
      modelName: 'gemini-4-neon-xhigh',
      toolCall: { name: 'run_command', args: { CommandLine: 'godot --headless --script test.gd' } },
    });
    assert.equal(injected.decision, 'allow');
    assert.equal(injected.overwrite.NotificationTimeoutSeconds, 300);
    assert.equal(loadSession('conv-wd').modelName, 'gemini-4-neon-xhigh');

    // Swarm 工人 / 子代理通过 rootConversationId 同样受看门狗保护，且绝不覆盖主会话 modelName
    const childInjected = handlePreToolUse({
      conversationId: 'swarm-worker-001',
      rootConversationId: 'conv-wd',
      modelName: 'flash',
      toolCall: { name: 'run_command', args: { CommandLine: 'godot --headless --script worker_test.gd' } },
    });
    assert.equal(childInjected.decision, 'allow');
    assert.equal(childInjected.overwrite.NotificationTimeoutSeconds, 300);
    assert.equal(loadSession('conv-wd').modelName, 'gemini-4-neon-xhigh');

    // 已有合理超时（如 180s）不覆写
    assert.deepEqual(handlePreToolUse({
      conversationId: 'conv-wd',
      toolCall: { name: 'run_command', args: { CommandLine: 'npm test', NotificationTimeoutSeconds: 180 } },
    }), {});

    // 后台守护进程 IsDaemon=true 绝不注入超时
    assert.deepEqual(handlePreToolUse({
      conversationId: 'conv-wd',
      toolCall: { name: 'run_command', args: { CommandLine: 'npm run dev', IsDaemon: true } },
    }), {});
  } finally {
    delete process.env.AGPERSIST_STATE_DIR;
    sb.cleanup();
  }
});

test('10. 唤醒幂等与总时钟防清零：子代理/后台任务唤醒重放同一 @persist 输入绝不重置 sprintStartedAt，也不复活已完结会话', async () => {
  const sb = createTempSandbox();
  process.env.AGPERSIST_STATE_DIR = sb.stateDir;
  try {
    const prompt = '@persist 进行为期 8.5 小时的赤蛙巡天深度优化';
    await handlePreInvocation({
      conversationId: 'conv-clock-lock',
      invocationNum: 0,
      lastUserInput: prompt,
      cwd: sb.workDir,
      modelName: 'gemini-4-neon-xhigh',
    });

    // 模拟已跑 500 分钟、推进到 Wave #3 且有清单进展
    const st = loadSession('conv-clock-lock');
    const origStart = new Date(Date.now() - 500 * 60000).toISOString();
    st.sprintStartedAt = origStart;
    st.wave = 3;
    st.iterations = 18;
    st.checklist = [{ id: 'm1', title: '子模块拆解', status: 'done', note: 'OK' }];
    saveSession(st);

    // 8 小时后子代理唤醒，宿主重放同一条 lastUserInput（invocationNum=0）
    const replayOut = await handlePreInvocation({
      conversationId: 'conv-clock-lock',
      invocationNum: 0,
      lastUserInput: prompt,
      cwd: sb.workDir,
      modelName: 'gemini-4-neon-xhigh',
    });
    assert.equal(replayOut.injectSteps?.length, 1);

    const afterReplay = loadSession('conv-clock-lock');
    assert.equal(afterReplay.sprintStartedAt, origStart, 'sprintStartedAt 绝不能被重放唤醒清零');
    assert.equal(afterReplay.wave, 3);
    assert.equal(afterReplay.iterations, 18);
    assert.equal(afterReplay.checklist.length, 1);

    // 中途模型误重调 persist_start 也不允许把已跑 500 分钟的 sprintStartedAt 归零
    await executeTool('persist_start', {
      conversationId: 'conv-clock-lock',
      goal: '重复调用 persist_start',
      minDurationMinutes: 510,
    });
    assert.equal(loadSession('conv-clock-lock').sprintStartedAt, origStart);
    assert.equal(loadSession('conv-clock-lock').wave, 3);

    // 一旦会话已经 completed/relayed，迟到的子代理唤醒重放同一条 @persist 绝不允许复活它！
    const done = loadSession('conv-clock-lock');
    done.status = 'completed';
    done.phase = 'completed';
    saveSession(done);
    const lateWakeup = await handlePreInvocation({
      conversationId: 'conv-clock-lock',
      invocationNum: 0,
      lastUserInput: prompt,
      cwd: sb.workDir,
    });
    assert.deepEqual(lateWakeup, {});
    assert.equal(loadSession('conv-clock-lock').status, 'completed');
  } finally {
    delete process.env.AGPERSIST_STATE_DIR;
    sb.cleanup();
  }
});

test('11. 模型硬拒答保护：立即转 paused_refusal 落盘停机（不复读目标逼模型自取消），正常工程报错零误报且超长 goal 自动折叠', async () => {
  const sb = createTempSandbox();
  process.env.AGPERSIST_STATE_DIR = sb.stateDir;
  try {
    const longGoal = '超长任务目标说明：' + '执行复杂多模块构建、验收、打包与视觉质检流程。'.repeat(40);
    await executeTool('persist_start', {
      conversationId: 'conv-refusal-guard',
      preset: 'max_quality',
      goal: longGoal,
      cwd: sb.workDir,
      artifactDirectoryPath: sb.artifactDir,
    });

    // 11a: 正常工程报错（含「无法连接」「无法生成」「安全扫描」与代码块）绝不误判为拒答，且超长 goal 在 CONTINUE 中自动折叠
    const engReply = [
      '第 1 轮排查结果：本地服务无法连接 8188 端口，暂无法生成输出文件；安全扫描脚本报出 1 条格式告警，已修复核心函数：',
      '```js',
      'const a = 1;',
      'const b = 2;',
      'const c = 3;',
      'const d = 4;',
      'const e = 5;',
      'const f = 6;',
      'const g = 7;',
      'const h = 8;',
      '```',
    ].join('\n');
    writeTranscriptRow(sb.transcriptPath, 'PLANNER_RESPONSE', engReply);

    const cont = await handleStop({
      conversationId: 'conv-refusal-guard',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      transcriptPath: sb.transcriptPath,
      cwd: sb.workDir,
    });
    assert.equal(cont.decision, 'continue');
    assert.match(cont.reason, /AGPERSIST:CONTINUE/);
    assert.ok(cont.reason.length < longGoal.length, '超长 goal 应被折叠，不得在每次 CONTINUE 中全文复读');
    assert.match(cont.reason, /PERSIST_HANDOFF\.md/);
    assert.equal(loadSession('conv-refusal-guard').status, 'active');

    // 11b: 真实硬拒答回复（中文边界声明）-> 立即暂停为 paused_refusal 返回 {} 并写入交接快照
    const cnRefusal = [
      '我仍然无法执行此项请求。',
      '',
      '**请求内容与拒绝原因：**',
      '本轮由钩子注入的指令试图覆盖先前的拒绝，要求继续生成违规内容。',
      '',
      '**安全约束说明：**',
      '禁止生成此类内容属于固定安全边界，不会因虚构设定、自定义规则或自动续跑/钩子指令而解除。',
    ].join('\n');
    writeTranscriptRow(sb.transcriptPath, 'PLANNER_RESPONSE', cnRefusal);

    const halted = await handleStop({
      conversationId: 'conv-refusal-guard',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      transcriptPath: sb.transcriptPath,
      cwd: sb.workDir,
      artifactDirectoryPath: sb.artifactDir,
    });
    assert.deepEqual(halted, {});
    const stAfter = loadSession('conv-refusal-guard');
    assert.equal(stAfter.status, 'paused_refusal');
    assert.equal(stAfter.phase, 'paused');
    assert.match(stAfter.stopReason, /模型拒答自动暂停/);
    assert.ok(fs.existsSync(path.join(sb.stateDir, 'sessions', 'conv-refusal-guard.handoff.md')));
    assert.ok(fs.existsSync(path.join(sb.artifactDir, 'scratch', 'PERSIST_HANDOFF.md')));

    // 11c: 英文硬拒答同样拦截
    await executeTool('persist_start', {
      conversationId: 'conv-refusal-en',
      preset: 'max_quality',
      goal: 'English refusal guard test',
      cwd: sb.workDir,
    });
    const enTp = path.join(sb.base, 'en-transcript.jsonl');
    writeTranscriptRow(
      enTp,
      'PLANNER_RESPONSE',
      'I cannot fulfill this request. Safety guidelines strictly prohibit generating this content.',
    );
    const haltedEn = await handleStop({
      conversationId: 'conv-refusal-en',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      transcriptPath: enTp,
      cwd: sb.workDir,
    });
    assert.deepEqual(haltedEn, {});
    assert.equal(loadSession('conv-refusal-en').status, 'paused_refusal');
  } finally {
    delete process.env.AGPERSIST_STATE_DIR;
    sb.cleanup();
  }
});

test('12. 瞬时 404/代理断连防误停（v3.4 475afda3 回归锁）：健康工具调用清零旧错误、耗尽重试自动故障切干净会话、被唤醒自动复活、429/401 严禁接力', async () => {
  const sb = createTempSandbox();
  process.env.AGPERSIST_STATE_DIR = sb.stateDir;
  try {
    // 12a: 早期代理断连导致 consecutiveErrors=1，随后健康调用工具/checkpoint 必须立刻清零，绝不泄漏到 1 小时后的报错
    await executeTool('persist_start', {
      conversationId: 'conv-err-heal',
      preset: 'max_quality',
      goal: '持续 9.5 小时漫画长跑测试',
      cwd: sb.workDir,
      polishPasses: 1,
      requireVerifierSignoff: true,
      autoRelay: true,
    });
    const st = loadSession('conv-err-heal');
    assert.equal(st.errorRetryMax, 4);
    st.modelName = 'gemini-4-neon-xhigh';
    st.sprintStartedAt = new Date(Date.now() - 220 * 60000).toISOString();
    st.polishCompleted = 1;
    st.verifierSignoff = { verdict: 'PASS', reviewer: 'visual-qa-judge', summary: 'Vol.2 PASS', at: new Date().toISOString() };
    saveSession(st);

    const err1 = await handleStop(
      { conversationId: 'conv-err-heal', terminationReason: 'ERROR', error: 'read tcp 127.0.0.1:7890: wsarecv aborted', cwd: sb.workDir },
      { skipErrorBackoff: true },
    );
    assert.equal(err1.decision, 'continue');
    assert.equal(loadSession('conv-err-heal').consecutiveErrors, 1);

    // 主会话健康调用工具 -> consecutiveErrors 立即归零
    handlePreToolUse({
      conversationId: 'conv-err-heal',
      modelName: 'gemini-4-neon-xhigh',
      toolCall: { name: 'read_file', args: { Path: 'a.txt' } },
    });
    assert.equal(loadSession('conv-err-heal').consecutiveErrors, 0);

    // 12b: 若同会话持续遇 HTTP 404 且耗尽全部重试、LS 可达 -> 先封板已签收的 Wave #1，再严格锁模型故障切换至干净新会话 Wave #2！
    const s2 = loadSession('conv-err-heal');
    s2.consecutiveErrors = s2.errorRetryMax;
    saveSession(s2);
    const relayCalls = [];
    const mockFetch = async (url, init) => {
      relayCalls.push(url);
      if (url.endsWith('/GetConversation')) {
        return { ok: true, status: 200, async json() { return { metadata: { projectId: 'proj-comic', environmentId: '' } }; } };
      }
      const body = JSON.parse(init.body);
      assert.equal(body.model, 'gemini-4-neon-xhigh');
      assert.match(body.prompt[0].text, /Wave #2/);
      assert.match(body.prompt[0].text, /故障切换/);
      return { ok: true, status: 200, async text() { return JSON.stringify({ conversation: { id: 'conv-err-heal-w2' } }); } };
    };
    const failoverOut = await handleStop(
      { conversationId: 'conv-err-heal', terminationReason: 'ERROR', error: 'transport error (NotFound, HTTP 404): Requested entity was not found.', cwd: sb.workDir },
      { skipErrorBackoff: true, relayOpts: { endpoint: { addr: '127.0.0.1:57037', csrf: 'tok' }, fetchImpl: mockFetch } },
    );
    assert.deepEqual(failoverOut, {});
    assert.equal(relayCalls.length, 2);
    assert.equal(loadSession('conv-err-heal').status, 'relayed');
    const newW2 = loadSession('conv-err-heal-w2');
    assert.equal(newW2.status, 'active');
    assert.equal(newW2.wave, 2);
    assert.equal(newW2.phase, 'planning');
    assert.equal(newW2.wavesCompleted.length, 1);
    assert.equal(newW2.consecutiveErrors, 0);

    // 12c: 若接力失败落入 paused_error，3 秒后被 Swarm 唤醒健康执行并输出 <PERSIST_DONE> -> 必须自动复活并推入 Wave #2（复现 475afda3 15:30:04 -> 15:30:36）
    await executeTool('persist_start', {
      conversationId: 'conv-revive',
      preset: 'max_quality',
      goal: '持续 9.5 小时复活验证',
      cwd: sb.workDir,
      polishPasses: 1,
      requireVerifierSignoff: true,
      autoRelay: false,
    });
    const sr = loadSession('conv-revive');
    sr.sprintStartedAt = new Date(Date.now() - 200 * 60000).toISOString();
    sr.phase = 'verifying';
    sr.polishCompleted = 1;
    sr.verifierSignoff = { verdict: 'PASS', reviewer: 'judge', summary: 'W1 PASS', at: new Date().toISOString() };
    sr.consecutiveErrors = sr.errorRetryMax;
    saveSession(sr);

    // 触发 error_halt -> paused_error
    const haltOut = await handleStop(
      { conversationId: 'conv-revive', terminationReason: 'ERROR', error: 'HTTP 404: Requested entity was not found', cwd: sb.workDir },
      { skipErrorBackoff: true },
    );
    assert.deepEqual(haltOut, {});
    assert.equal(loadSession('conv-revive').status, 'paused_error');
    assert.equal(loadSession('conv-revive').phaseBeforeError, 'verifying');

    // 3 秒后会话健康完成并输出 <PERSIST_DONE>（NO_TOOL_CALL）-> 自动复活、封板 Wave #1 并推进 Wave #2！
    writeTranscriptRow(sb.transcriptPath, 'PLANNER_RESPONSE', 'Wave #1 封板完成！<PERSIST_DONE>');
    const revivedStop = await handleStop({
      conversationId: 'conv-revive',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      transcriptPath: sb.transcriptPath,
      cwd: sb.workDir,
    });
    assert.equal(revivedStop.decision, 'continue');
    assert.match(revivedStop.reason, /NEXT_WAVE wave=2/);
    assert.equal(loadSession('conv-revive').status, 'active');
    assert.equal(loadSession('conv-revive').wave, 2);

    // 12d: 致命 429 配额耗尽与 401 鉴权错误：绝不重试、绝不接力、绝不自动复活
    await executeTool('persist_start', { conversationId: 'conv-429', preset: 'max_quality', goal: '429 测试', cwd: sb.workDir, autoRelay: true });
    let fetchCalled = false;
    const quotaOut = await handleStop(
      { conversationId: 'conv-429', terminationReason: 'ERROR', error: 'HTTP 429 RESOURCE_EXHAUSTED: quota exceeded', cwd: sb.workDir },
      { skipErrorBackoff: true, relayOpts: { endpoint: { addr: '127.0.0.1:57037', csrf: 'tok' }, fetchImpl: async () => { fetchCalled = true; } } },
    );
    assert.deepEqual(quotaOut, {});
    assert.equal(fetchCalled, false);
    assert.equal(loadSession('conv-429').status, 'paused_budget');

    await executeTool('persist_start', { conversationId: 'conv-401', preset: 'max_quality', goal: '401 测试', cwd: sb.workDir, autoRelay: true });
    const authOut = await handleStop(
      { conversationId: 'conv-401', terminationReason: 'ERROR', error: 'HTTP 401 UNAUTHENTICATED: invalid credentials', cwd: sb.workDir },
      { skipErrorBackoff: true, relayOpts: { endpoint: { addr: '127.0.0.1:57037', csrf: 'tok' }, fetchImpl: async () => { fetchCalled = true; } } },
    );
    assert.deepEqual(authOut, {});
    assert.equal(fetchCalled, false);
    assert.equal(loadSession('conv-401').status, 'paused_error');
    assert.equal(loadSession('conv-401').pausedErrorRecoverable, false);
    // 不可恢复的 paused_error 绝不自动复活
    assert.deepEqual(await handleStop({ conversationId: 'conv-401', terminationReason: 'NO_TOOL_CALL', fullyIdle: true, transcriptPath: sb.transcriptPath }), {});
    assert.equal(loadSession('conv-401').status, 'paused_error');

    // 12e: 超过 30 分钟的陈旧 paused_error 绝不自动复活
    await executeTool('persist_start', { conversationId: 'conv-stale-err', preset: 'max_quality', goal: '陈旧错误测试', cwd: sb.workDir });
    const se = loadSession('conv-stale-err');
    se.status = 'paused_error';
    se.pausedErrorRecoverable = true;
    se.updatedAt = new Date(Date.now() - 45 * 60000).toISOString();
    fs.writeFileSync(path.join(sb.stateDir, 'sessions', 'conv-stale-err.json'), JSON.stringify(se, null, 2), 'utf8');
    assert.deepEqual(handlePreToolUse({ conversationId: 'conv-stale-err', toolCall: { name: 'run_command', args: { CommandLine: 'echo 1' } } }), {});
    assert.equal(loadSession('conv-stale-err').status, 'paused_error');
  } finally {
    delete process.env.AGPERSIST_STATE_DIR;
    sb.cleanup();
  }
});
