// plugin/lib/parser.mjs
// 解析：
//   1. 内联命令 @persist / @loop / ∞ 及其参数（含 --duration 5h / --min-min 300）
//   2. 中英文自然语言冲刺时长自动识别（"为期5个小时" / "持续3小时" / "跑满2.5小时" / "优化90分钟" / "for 5 hours"）
//   3. 匹配本条消息携带的原生 Pill 徽章（不从消息加载预备配置）

import { DEFAULTS, clampInt, resolvePreset } from './core.mjs';

// 允许前置 Antigravity 原生斜杠命令（如 /swarm @persist ... / /goal @persist ... / /swarm ∞...）
const TRIGGER_RE = /^\s*(?:\/[a-z][a-z0-9_-]*\s+)*(?:(?:@persist|@loop)(?=\s|$)|∞)(.*)$/is;

/** 裸数字按分钟解释。--hours 另行设置默认单位，预算与最小时长各有上限。 */
export function parseDurationSpec(raw, max = DEFAULTS.hardMaxMinDurationMinutes, defaultUnit = 'm') {
  const m = String(raw ?? '').trim().match(/^(\d+(?:\.\d+)?)\s*(h|hrs?|hours?|小时|个小时|时|m|mins?|minutes?|分钟|分)?$/i);
  if (!m) return 0;
  const hours = /^(?:h|个?小时|时)/i.test(m[2] || defaultUnit);
  return clampInt(Number(m[1]) * (hours ? 60 : 1), 0, 0, max);
}

// 屏蔽引用、示例和代码，保留原始偏移供内联参数定位。不能把示例里的 --verify 当作指令。
function maskExamples(text) {
  return String(text || '').replace(
    /^[ \t]*>[^\n]*|```[\s\S]*?(?:```|(?![\s\S]))|`[^`\n]*`|<!--[\s\S]*?-->|"(?:\\.|[^"\\\n])*"|(?<!\w)'[^'\n]*'|“[^”\n]*”|「[^」\n]*」/gm,
    (s) => '·'.repeat(s.length),
  );
}

function normalizeChineseNumbers(text) {
  const digits = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  return text
    .replace(/([一二两三四五六七八九])?十([一二三四五六七八九])?(?=\s*(?:个半|个)?\s*(?:小时|分钟))/g,
      (_, tens, ones) => String((digits[tens] ?? 1) * 10 + (digits[ones] ?? 0)))
    .replace(/[一二两三四五六七八九](?=\s*(?:个半|个)?\s*(?:小时|分钟))/g, (d) => String(digits[d]))
    .replace(/(\d+)\s*个半\s*小时/g, (_, n) => (Number(n) + 0.5) + '小时')
    .replace(/半\s*个?\s*小时/g, '0.5小时');
}

/** 只把工作时间识别为最低时长；缓存、媒体时长、截止时间与举例不是运行预算。 */
export function extractNaturalDurationMinutes(text) {
  const norm = normalizeChineseNumbers(maskExamples(text))
    .replace(/(\d+)\s*(?:个)?\s*(?:小时|hours?|hrs?)\s*(\d+)\s*(?:分钟|minutes?|mins?)/gi,
      (_, h, m) => (Number(h) * 60 + Number(m)) + '分钟');
  const durations = /(\d+(?:\.\d+)?)\s*(?:个\s*)?-?\s*(小时|分钟|hours?\b|hrs?\b|h\b|minutes?\b|mins?\b|m\b)/gi;
  for (const m of norm.matchAll(durations)) {
    const before = norm.slice(Math.max(0, m.index - 48), m.index).trimEnd();
    const after = norm.slice(m.index + m[0].length, m.index + m[0].length + 30).trimStart();
    if (/(?:最多|至多|上限|预算|不要|无需|不必|不需要|不超过|限定|限时|不多于|控制在|尽量在|每隔|每|up to|at most|no more than|within|limit|budget)[^，。！？；,;!\n]{0,14}$/i.test(before)
      || /^(?:以内|内|之内|以下|为限|封顶|为上限|后|前|倒计时|or less\b|max(?:imum)?\b)/i.test(after)) continue;
    if (/(?:缓存|保鲜|超时|有效期|保留期|过期|等待|冷却|间隔|定时|倒计时|视频|音频|素材|录音|录制|播放|片长|延迟|cache|timeout|ttl|video|audio|expiry|wait)[^，。！？；,;!\n]{0,12}$/i.test(before)
      || /^(?:长)?(?:的)?\s*(?:缓存|过期|超时|间隔|倒计时|延迟|影片|视频|音频|录音|素材|课程|会议|动画|短片|电影|音乐|cache|timeout|video|audio)/i.test(after)) continue;
    const working = /(?:为期|持续|连续|跑满|运行|坚持|优化|调试|执行|工作|迭代|冲刺|打磨|重构|改进|测试|开发|跑|花费|花|最低时长[：:]?)\s*(?:约|大约|至少|不少于|整整)?$/.test(before)
      || /(?:持续|连续|反复)(?:优化|调试|迭代|打磨|重构|测试|改进|运行)[^，。！？；,;!\n]{0,12}$/.test(before)
      || /^(?:的)?\s*(?:反复|持续|连续|深度|全面|自主|长周期|持久)*(?:优化|调试|迭代|开发|冲刺|测试|打磨|重构|实验|工作)/.test(after)
      || /\b(?:run|sprint|work|optimi[sz]e|iterate|debug|refactor|test|continue|monitor)(?:\s+(?:on\s+it|it|this))?(?:\s+for)?(?:\s+at least)?$/i.test(before)
      || /^(?:sprint|loop|run|optimization|session|refactor)\b/i.test(after);
    if (!working) continue;
    const mins = parseDurationSpec(m[1] + m[2]);
    if (mins >= 10) return mins;
  }
  return 0;
}

const PANEL_REFERENCE = /^Attached context:\s*@\[MCP App:\s*open_persist_panel(?:\s+\(antigravity-persist_pm\))?\](?=\s|$)/i;
const PILL_MARKER = /<!--\s*AGPERSIST:PILL\s+([\s\S]*?)\s*-->/i;

// 宿主有时只给正文，有时传完整 USER_INPUT。附件内容不能被解析为 @persist 控制指令。
function splitMessage(text) {
  const input = String(text || '').trim();
  const envelope = input.match(/^<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>([\s\S]*)$/i);
  const request = (envelope ? envelope[1] : input).trim();
  const metadata = (envelope?.[2] || '').match(/<ADDITIONAL_METADATA>([\s\S]*?)<\/ADDITIONAL_METADATA>/i)?.[1] || '';
  return { request, metadata, attached: PANEL_REFERENCE.test(request) };
}

export function stripAttachedContextPrefix(text) {
  const body = splitMessage(text).request.replace(PANEL_REFERENCE, '').trim();
  // 部分宿主把徽章直接附在正文末尾。确保「@persist stop + 徽章」仍是停止指令。
  const marker = body.match(PILL_MARKER);
  return marker && marker.index + marker[0].length === body.length
    ? body.slice(0, marker.index).trimEnd() : body;
}

/** 兼容旧版 JSON 和键值格式，仅提供匹配信息。启动配置只读取服务端预备槽。 */
export function parsePillMetadata(text) {
  const { request, metadata, attached } = splitMessage(text);
  const body = (metadata || request).match(PILL_MARKER)?.[1]?.trim();
  if (!body) return attached ? { attached } : null;
  if (body.startsWith('{')) {
    try {
      const parsed = JSON.parse(body);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch { return null; }
  }
  const fields = {};
  for (const m of body.matchAll(/([a-zA-Z][a-zA-Z0-9_]*)=("[^"]*"|[^\s"']+)/g)) {
    const value = m[2].replace(/^"|"$/g, '');
    fields[m[1]] = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : /^(true|false)$/.test(value) ? value === 'true' : value;
  }
  return Object.keys(fields).length ? fields : null;
}

/** 轨迹可能还停留在上一条消息，只有相同正文才能用于补全本条的附加上下文。 */
export function currentPill(raw, transcript) {
  const direct = splitMessage(raw);
  const clean = (s) => stripAttachedContextPrefix(s).replace(PILL_MARKER, '').replace(/\s+/g, ' ').trim();
  const body = clean(raw);
  const row = transcript && body && body === clean(transcript) ? splitMessage(transcript) : null;
  const attached = direct.attached || Boolean(row?.attached);
  const source = [direct.metadata, direct.request, row?.metadata, row?.request]
    .find((s) => s && PILL_MARKER.test(s));
  if (!source) return attached ? { attached } : null;
  // 正文中被反引号、代码围栏或引用包裹的徽章是示例，不是宿主元数据。
  const offset = source.search(PILL_MARKER);
  const example = maskExamples(source.replace(PILL_MARKER, 'PILL'));
  if (example.slice(offset, offset + 4) !== 'PILL') return null;
  const marker = parsePillMetadata(source);
  if (!marker || (Object.hasOwn(marker, 'armId') && (typeof marker.armId !== 'string' || !marker.armId))) return null;
  return { attached, armId: marker.armId };
}

export function parseInlineFlags(rawBody, armed = null) {
  let rest = String(rawBody || '').trim();
  let mask = maskExamples(rest);
  const consume = (from, to) => {
    rest = (rest.slice(0, from) + ' ' + rest.slice(to)).trim();
    mask = maskExamples(rest);
  };

  const extractFlag = (names) => {
    const pattern = new RegExp('(?:^|\\s)(?:' + names.join('|') + ')(?==|\\s)', 'i');
    const m = mask.match(pattern);
    if (!m) return null;
    const start = m.index + m[0].length;
    const value = rest.slice(start).match(/^(?:=|\s+)(?:"((?:\\.|[^"\\])+)"|'([^']+)'|([^\s"']+))/);
    if (!value) return null;
    consume(m.index, start + value[0].length);
    return (value[1] ?? value[2] ?? value[3] ?? '').trim();
  };

  const extractBool = (names) => {
    const pattern = new RegExp('(?:^|\\s)(?:' + names.join('|') + ')(?=\\s|$)', 'i');
    const m = mask.match(pattern);
    if (!m) return false;
    consume(m.index, m.index + m[0].length);
    return true;
  };

  const presetRaw = extractFlag(['--preset', '--mode']);
  const metricCmd = extractFlag(['--metric']);
  const inferredPreset = presetRaw || (metricCmd ? 'autoresearch' : armed?.preset);
  const preset = resolvePreset(inferredPreset);

  const opts = {
    preset: preset.id,
    verifyCmd: '',
    guardCmd: '',
    metricCmd: '',
    metricDirection: 'higher',
    metricRegex: '',
    targetMetric: null,
    minDurationMinutes: preset.minDurationMinutes || 0,
    maxIterations: preset.maxIterations,
    budgetMinutes: preset.budgetMinutes,
    completionPromise: DEFAULTS.completionPromise,
    requiredFiles: [],
    stagnationLimit: preset.stagnationLimit,
    polishPasses: preset.polishPasses,
    requireVerifierSignoff: preset.requireVerifierSignoff,
    autoRelay: preset.autoRelay,
    maxRelays: preset.maxRelays,
    plateauStrategy: preset.plateauStrategy,
    fixedLimits: {},
  };
  if (armed) {
    const config = armedOptions(armed);
    if (preset.id !== armed.preset) {
      // 切换预设后使用新预设的策略，但保留用户单独设置的限制和验收条件。
      for (const key of ['maxIterations', 'budgetMinutes', 'maxRelays', 'polishPasses',
        'stagnationLimit', 'errorRetryMax', 'requireVerifierSignoff', 'autoRelay', 'plateauStrategy']) {
        if (!config.fixedLimits[key]) delete config[key];
      }
    }
    Object.assign(opts, config, { preset: preset.id });
  }
  if (metricCmd) opts.metricCmd = metricCmd;

  const verify = extractFlag(['--verify', '-v']);
  if (verify) opts.verifyCmd = verify;

  const guard = extractFlag(['--guard', '-g']);
  if (guard) opts.guardCmd = guard;

  const dir = extractFlag(['--direction', '--dir']);
  if (dir) opts.metricDirection = /^(lower|min|down)$/i.test(dir) ? 'lower' : 'higher';

  const mRe = extractFlag(['--metric-regex']);
  if (mRe) opts.metricRegex = mRe;

  const targetStr = extractFlag(['--target', '--target-metric']);
  if (targetStr !== null && targetStr !== '' && Number.isFinite(Number(targetStr))) {
    opts.targetMetric = Number(targetStr);
  }

  const durStr = extractFlag(['--duration', '--min-min', '--min-duration', '-d']);
  const hours = extractFlag(['--hours']);
  if (durStr !== null) opts.minDurationMinutes = parseDurationSpec(durStr);
  else if (hours !== null) opts.minDurationMinutes = parseDurationSpec(hours, DEFAULTS.hardMaxMinDurationMinutes, 'h');

  const maxStr = extractFlag(['--max', '--max-iter', '--max-iterations', '-m']);
  if (maxStr) {
    opts.fixedLimits.maxIterations = true;
    if (/^(unlimited|inf|∞)$/i.test(maxStr)) opts.maxIterations = DEFAULTS.hardMaxIterations;
    else opts.maxIterations = clampInt(maxStr, preset.maxIterations, 1, DEFAULTS.hardMaxIterations);
  }

  const budgetStr = extractFlag(['--budget-min', '--budget', '--minutes', '-t']);
  if (budgetStr) {
    opts.fixedLimits.budgetMinutes = true;
    const parsedBud = parseDurationSpec(budgetStr, DEFAULTS.hardMaxBudgetMinutes) || clampInt(budgetStr, preset.budgetMinutes, 1, DEFAULTS.hardMaxBudgetMinutes);
    opts.budgetMinutes = clampInt(parsedBud, preset.budgetMinutes, 1, DEFAULTS.hardMaxBudgetMinutes);
  }

  const polishStr = extractFlag(['--polish', '--polish-passes']);
  if (polishStr !== null) opts.polishPasses = clampInt(polishStr, preset.polishPasses, 0, DEFAULTS.maxPolishPasses);

  const relaysStr = extractFlag(['--relays', '--max-relays']);
  if (relaysStr !== null) {
    opts.fixedLimits.maxRelays = true;
    opts.maxRelays = clampInt(relaysStr, preset.maxRelays, 0, DEFAULTS.hardMaxRelays);
    opts.autoRelay = opts.maxRelays > 0;
  }

  const promise = extractFlag(['--promise', '-p']);
  if (promise) opts.completionPromise = promise;

  const files = extractFlag(['--files', '--require-files', '-f']);
  if (files) opts.requiredFiles = files.split(/[,;]+/).map((s) => s.trim()).filter(Boolean);

  const stag = extractFlag(['--stagnation']);
  if (stag) opts.stagnationLimit = clampInt(stag, preset.stagnationLimit, 2, 15);

  if (extractBool(['--no-critic', '--no-verifier'])) opts.requireVerifierSignoff = false;
  if (extractBool(['--critic', '--require-verifier'])) opts.requireVerifierSignoff = true;
  if (extractBool(['--no-relay'])) opts.autoRelay = false;
  if (extractBool(['--relay', '--auto-relay'])) opts.autoRelay = true;
  if (extractBool(['--no-fork'])) opts.plateauStrategy = 'nudge';

  const cleanGoal = rest.trim();
  // 若未显式传 --duration，则尝试从自然语言目标里自动识别（例如 "为期5个小时的优化" -> 300）
  if (durStr === null && hours === null && !opts.minDurationMinutes && cleanGoal) {
    const nat = extractNaturalDurationMinutes(cleanGoal);
    if (nat > 0) opts.minDurationMinutes = nat;
  }

  return { goal: cleanGoal, opts };
}

/** 预备态只继承配置，不继承时钟、运行状态或已完成记录。 */
export function armedOptions(armed) {
  const keys = [
    'armId', 'preset', 'verifyCmd', 'guardCmd', 'verifyTimeoutMs', 'requiredFiles',
    'metricCmd', 'metricDirection', 'metricRegex', 'targetMetric', 'checklist',
    'minDurationMinutes', 'maxIterations', 'budgetMinutes', 'polishPasses', 'stagnationLimit',
    'requireVerifierSignoff', 'autoRelay', 'maxRelays', 'plateauStrategy', 'errorRetryMax',
  ];
  const opts = { fixedLimits: { ...armed.fixedLimits } };
  for (const key of keys) if (armed[key] !== undefined) opts[key] = armed[key];
  return opts;
}

export function parseUserCommand(userText, armed = null) {
  const raw = stripAttachedContextPrefix(userText);
  if (!raw) return null;
  const m = raw.match(TRIGGER_RE);
  if (!m) return null;

  const body = String(m[1] || '').trim();
  if (!body || /^(status|状态|进度|info)$/i.test(body)) return { action: 'status' };
  if (/^(stop|cancel|off|end|abort|停止|取消|关闭|退出)$/i.test(body)) return { action: 'stop' };
  if (/^(pause|hold|暂停)$/i.test(body)) return { action: 'pause' };
  if (/^(resume|continue|继续|恢复)$/i.test(body)) return { action: 'resume' };
  if (/^(panel|ui|hud|面板)$/i.test(body)) return { action: 'panel' };

  const { goal, opts } = parseInlineFlags(body, armed);
  if (!goal) return { action: 'status' };
  return { action: 'start', goal, opts };
}
