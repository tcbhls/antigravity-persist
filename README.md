# Antigravity ∞ 持久模式 (Persistent Mode)

专为 **Google Antigravity** 打造的零第三方依赖持久化自主执行、机械门禁验收、多波次定时冲刺与跨对话无损接力插件（原生 MCP App 侧栏面板 + `PreToolUse` / `PreInvocation` / `Stop` 生命周期钩子）。

![Antigravity ∞ 持久模式面板](./docs/panel-preview.png)

## 核心特性

- **零干扰共存 & `∞` 徽章会话级精准绑定**
  - 日常普通对话 **0 钩子注入、0 历史轨迹扫描**，并自动礼让 `@local` / `@dirty` 等分流前缀。
  - 在侧栏打开 **∞ 持久冲刺** 并点击 **开启**，输入框会自动挂载本次专属 `∞` 徽章；预备态 30 分钟未发送自动过期，移除徽章即解除绑定，绝不跨标签页误劫持普通对话。
- **四种执行方式（按任务性质选配）**
  - **按目标完成（`adaptive`，面板默认）**：逐项推进，具备真实交付依据（已完成清单项、验收通过的产物/命令或附证据的进度摘要）即刻收官，不按轮次凑数。
  - **深度打磨（`max_quality`）**：完成功能实现后，强制经历多轮有实证差异的精修（默认 2 轮 `polishPasses`），并由独立子代理复核签字（`persist_signoff`）通过后方可结项。
  - **命令验收（`verify_loop`）**：严格校验里程碑清单、非空必备产物文件（`requiredFiles`）与验收命令（`verifyCmd` 退出码为 `0`）。
  - **指标优化（`autoresearch`）**：先测基线，随后每轮通过 `persist_experiment` 自动执行 `metricCmd` + `guardCmd` 回归检查，按 `baseline / keep / discard / crash` 记入量化实验账本。
- **Time-Box 多波次定时冲刺 & 自然语言时长识别**
  - 支持在面板一键选择 **自动 / 1h / 2h / 3h / 5h / 8h / 自定义**，也支持直接从任务描述（如 `进行为期 5 个小时的优化`、`持续两个半小时重构`、`run a 4-hour sprint`）自动识别最低工作时长，同时精准过滤缓存过期时间、音视频片长等普通技术数值。
  - 定时任务按 `Wave #1 → Wave #2 → …` 多波次递进：每波独立拆解并封板归档，达到目标时长 **95% 收尾窗口**且当前波次验收全绿时优雅收官；暂停期间自动冻结计时，子代理后台唤醒重放绝不重置总冲刺时钟。
- **跨对话无损自动接力（Auto-Relay）与严格模型锁**
  - 当单波次轨迹体积超过阈值（`380 KB`）或触及宿主单会话轮次上限时，自动通过本地服务拉起干净新对话续跑，完整继承总时钟、工作区 `projectId`、未完清单、实验账本与 `PERSIST_HANDOFF.md` 交接快照。
  - **严格模型锁**：仅沿用当前对话真实捕获的精确 `modelName`，未确认原模型时宁留本会话续跑也绝不静默降级模型。
- **防挂死看门狗 & 生产级容错停机**
  - **`PreToolUse` 看门狗**：同时覆盖主会话及其派发的全部 `/swarm` 工人与 `invoke_subagent` 子代理，对未设超时的非守护 `run_command` 自动注入 `300s` 唤醒超时，防止单条卡死命令拖垮整场长跑。
  - **智能故障分流**：瞬时网络错误自动指数退避重试，恢复健康输出后自动无损复活；遭遇 `429` 配额耗尽、`401/403` 鉴权异常、连续多轮无实质文件/指标进展（触发 `fork_and_flush` 换路后仍停滞）或模型硬拒答时，立即保存断点快照并暂停，绝不空转消耗额度。

---

## 快速安装与更新

本插件基于 Node.js 标准库实现，**零第三方 npm 依赖**，支持 **Windows / macOS / Linux**（需 `Node.js >= 18.0.0`）。

### 1. 克隆仓库并同步到 Antigravity 插件目录

```bash
git clone https://github.com/tcbhls/antigravity-persist.git
cd antigravity-persist
npm run sync
```

`npm run sync`（即 `node bin/agpersist.mjs sync`）会将 `plugin/` 同步安装到 `~/.gemini/config/plugins/antigravity-persist`（Windows 为 `%USERPROFILE%\.gemini\config\plugins\antigravity-persist`），并自动绑定本机当前 `node` 可执行文件路径。升级时只需 `git pull` 后再次运行 `npm run sync`，不会覆盖本地历史会话运行记录。

### 2. 运行安装自检

```bash
npm run selfcheck
```

看到 `"ok": true, "passed": 8, "total": 8` 后，重启（或在插件管理页刷新启用）Antigravity，即可在左侧栏或右侧辅助面板打开 **∞ 持久冲刺**。

---

## 使用方式

### 方式一：侧栏可视化面板（推荐）

1. 在 Antigravity 打开 **∞ 持久冲刺** 面板。
2. 选择 **执行方式**（按目标完成 / 深度打磨 / 命令验收 / 指标优化）与 **持续时间**（自动或指定时长），按需展开 **验收与运行上限** 配置验收脚本或指标命令。
3. 点击右上角开关 **开启**（输入框出现 `∞` 徽章，预备状态 30 分钟内有效且不计入运行耗时）。
4. 回到对话输入框发送任务（请保留 `∞` 徽章）。运行过程中可在面板实时查看总时钟、当前波次、清单完成度、实验曲线，并随时一键 **暂停 / 恢复 / 检查交付 / 接力到新对话 / 停止续跑**。

> 直接用浏览器打开 `plugin/ui/persist-panel.html?preview=1` 仅进入只读 UI 演示模式，不会连接宿主或执行任何命令。

### 方式二：对话内联指令

无需打开面板，也可直接在对话框使用 `@persist`（兼容 `@loop`、`∞`，以及前置斜杠命令如 `/swarm @persist ...`）：

```text
@persist 整理项目文档并补齐缺失示例 --preset adaptive
@persist 持续优化 90 分钟，修复导入与导出问题 --verify "npm test" --files "dist/index.js"
@persist 降低推理延迟 --preset autoresearch --metric "python bench.py" --guard "pytest" --direction lower --target 120
@persist status
@persist pause
@persist resume
@persist stop
```

#### 常用内联参数速查

| 参数 | 说明 |
| --- | --- |
| `--preset <adaptive\|max_quality\|verify_loop\|autoresearch>` | 指定执行方式（未选面板预设时，纯内联指令默认 `max_quality`；传入 `--metric` 时自动切 `autoresearch`） |
| `--duration <时长>` / `--hours <小时>` | 最低持续冲刺时长，如 `--duration 2h`、`--duration 90m`、`--hours 5` |
| `--verify "<cmd>"` / `-v "<cmd>"` | 机械验收命令（在任务工作目录执行，退出码 `0` 视为通过） |
| `--guard "<cmd>"` / `-g "<cmd>"` | 回归守护命令（指标实验或收尾验收失败时拦截） |
| `--files "a.js,b.md"` / `-f "..."` | 必备交付文件或非空目录列表（逗号或分号分隔） |
| `--metric "<cmd>"` | 量化指标采集命令（建议输出单行 `METRIC=数值`） |
| `--direction <higher\|lower>` | 指标优化方向（默认 `higher` 越高越好） |
| `--target <数值>` / `--metric-regex "<正则>"` | 指标达标阈值 / 自定义指标提取正则 |
| `--polish <0..10>` | 每波次要求的实证精修轮数 |
| `--critic` / `--no-critic` | 开启或关闭独立子代理对抗审查签字门禁 |
| `--relay` / `--no-relay` / `--relays <0..24>` | 开启/关闭跨对话自动接力或设置最大接力代数 |
| `--max <1..200>` / `--budget <分钟或时长>` | 显式锁定单会话最大续跑轮数 / 总时长预算上限 |

---

## MCP 工具与 CLI 管理

### 内置 MCP 工具（Server: `pm`）

| 工具名 | 加载策略 | 用途 |
| --- | --- | --- |
| `open_persist_panel` | Eager | 在侧栏打开 **∞ 持久冲刺** 交互式控制面板 |
| `persist_start` | Eager | 在当前已绑定会话显式新建持久化任务 |
| `persist_checkpoint` | Eager | 更新阶段（`planning/building/reviewing/polishing/verifying`）、清单项状态、精修计数与交付证据，并落盘 `PERSIST_HANDOFF.md` |
| `persist_arm` | Lazy | 面板预备/解除下一条持久任务开关及 `∞` 徽章关联 |
| `persist_status` | Lazy | 查询当前会话或近期全部会话的任务进度、波次、时钟与实验记录 |
| `persist_signoff` | Lazy | 记录独立审查代理（Verifier / Critic）的 `PASS / FAIL` 复核结论与证据 |
| `persist_experiment` | Lazy | 运行一次 `metricCmd` + `guardCmd` 量化爬山实验并记入账本 |
| `persist_verify` | Lazy | 独立执行清单、必备产物、验收命令、指标门槛与签字状态检查 |
| `persist_stop` | Lazy | 控制任务暂停、恢复、取消、阻塞标记或手动触发跨会话接力 |

### CLI 运维命令（`bin/agpersist.mjs`）

```bash
node bin/agpersist.mjs sync                 # 同步安装/更新插件至 ~/.gemini/config/plugins/antigravity-persist
node bin/agpersist.mjs selfcheck            # 执行 8 项清单合规、CSP 零外链与部署完整性自检
node bin/agpersist.mjs list                 # 列出本地所有持久化会话摘要
node bin/agpersist.mjs status <cid>         # 查看指定会话完整 JSON 状态
node bin/agpersist.mjs verify <cid>         # 在终端独立复跑指定会话的完成度验收门禁
node bin/agpersist.mjs handoff <cid>        # 重新生成指定会话的 PERSIST_HANDOFF.md 交接快照
node bin/agpersist.mjs bind-ls [cid]        # 捕获当前终端活 Language Server 地址与工作区 projectId
node bin/agpersist.mjs relay <cid> [model]  # 手动将指定活跃会话无损接力至干净新会话
node bin/agpersist.mjs stop <cid|all>       # 停止指定会话或全部运行中/预备态会话
```

---

## 项目结构

```text
antigravity-persist/
├── bin/
│   └── agpersist.mjs                        # 跨平台安装同步、自检、状态查看与接力管理 CLI
├── plugin/
│   ├── plugin.json                          # Antigravity 插件清单
│   ├── mcp_config.json                      # 原生 Stdio MCP Server 配置 (antigravity-persist_pm)
│   ├── hooks.json                           # PreToolUse + PreInvocation + Stop 钩子声明
│   ├── assets/
│   │   └── logo.svg                         # 插件矢量图标
│   ├── hooks/
│   │   ├── run.cmd                          # Windows 纯净子进程启动器
│   │   ├── pre-tool-use.mjs                 # 主会话 + Swarm/子代理防挂死超时看门狗
│   │   ├── pre-invocation.mjs               # 徽章认领、内联指令解析与波次简报注入
│   │   └── stop.mjs                         # 完工检测、机械验收、多波次推进、退避自愈与自动接力
│   ├── lib/
│   │   ├── core.mjs                         # 状态机、原子落盘、纯 ASCII 管道编码与跨会话时钟
│   │   ├── parser.mjs                       # 内联参数解析、中英自然语言时长提取与 Pill 校验
│   │   ├── verifier.mjs                     # 清单/非空产物/命令退出码/量化指标抽取与综合门禁
│   │   ├── transcript.mjs                   # 尾部流式轨迹读取、围栏感知结束符与硬拒答检测
│   │   └── relay.mjs                        # 本地会话元数据查询、严格模型锁与原子锁跨会话交棒
│   ├── server/
│   │   └── mcp-persist.mjs                  # 零依赖 Stdio MCP Server + MCP Apps 资源服务
│   ├── skills/
│   │   └── antigravity-persist/SKILL.md     # Agent 端持久模式协作技能规范
│   └── ui/
│       └── persist-panel.html               # 单文件零外链过 CSP 的浅色/深色自适应侧栏面板
└── tests/
    └── persist.test.mjs                     # 全量核心状态机、看门狗、时长解析与接力回归测试
```

## 运行测试

```bash
npm test
```

## 许可证

[MIT License](./LICENSE) © 2026 [tcbhls](https://github.com/tcbhls)
