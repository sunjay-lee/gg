# gg · Gemini 与 GPT 的工程协作插件

**gg** 取自 **Gemini** 和 **GPT** 的首字母，也借用了游戏结束时常说的 *good game*。在 Antigravity 里选择 `gg-team`，你可以把一个工程需求从调查交给团队一路做到可审查的改动，最后仍由你决定是否应用。原生 Gemini 对话可以照常使用。

> **仅在可信工程中使用。** 账号版在所有工程默认以当前用户权限运行专家的 Shell 和 Python 工程命令。命令可以访问工程外文件、网络及用户有权操作的设备，不保证事前弹窗。任务副本用于核对版本，无法阻止命令修改真实文件。

## 为什么做 gg

做工程时，一个人发现的问题，另一个人要能沿着证据复核。gg 让当前对话里的 Gemini 了解需求、选择可用专家、追问和交付。你可以按对话调整团队，只留一个 Explorer，也可以让 GPT 实现改动，再交给独立的 Reviewer 审查。任务的复杂度决定分工。

同一条调查可以中途补充条件，后台结果会回到发起它的对话。账号版默认在当前工程直接修改、编译和测试，复用已有构建环境。仅当明确要求候选或草稿时才创建任务副本。这样你能看清谁做了什么、实际测了哪些情况，以及哪些结论还需要自己确认。侧栏保留各个任务的交互记录。

普通目录可以先保留草稿，再在同一任务中验证和交付。专家可以对照原文件与草稿。写回后，插件会重新读取目标并核对内容和权限。Git 候选的正式复核和额外咨询分别记录。详见[验证与恢复](docs/install-and-use.md#验证与恢复)。

## 实际效果

在一次门店库存桌面验收中，一条普通需求触发了调查、修复和独立审查。团队指出当时只完成静态核对；随后在候选文件上独立执行 JavaScript，七项检查从基线通过三项变为全部通过。另一次季度退款报表验收中，Fixer 用内存 SQLite 执行了候选 SQL，结果可追溯到提交和输入文件。该次验收也暴露出补测要另起候选的问题：当前版本支持在原任务、原提交上追加验证，只读加入仓库样例，保留原有编辑范围。

## 协作流程

| 需求 | 在团队对话中怎样完成 |
|---|---|
| 只读调查，例如核对库存规则 | Gemini 选择 Explorer → Explorer 搜索工程、读取相关文件并核验 → 结果回到原对话 → Gemini 按证据总结，必要时向同一任务续问。 |
| 原地开发，例如修复库存判断 | 实现者直接编辑和验证，主管按需请 Reviewer 检查当前工作树。文件立即生效，失败或取消后仍保留。 |
| 明确要求先交付 Git 候选 | Gemini 按需请 Designer 设计或 Fixer 实现 → 实现者生成 Git 候选 SHA → 对该候选自验、独立审查，必要时补做实测 → 用户决定是否批准并应用。审查通过时，原工作树仍保持原样。 |

普通文件夹也可直接处理数据。例如要求交付可复用脚本和汇总表时，两者都会保留；只要求结果时可以仅交付结果文件。主管可通过 `team_external` 申请一次目录外读写，例如读取价目表或导出结果。该确认仅覆盖此工具，本机工程命令可以直接访问当前用户有权限的路径。

账号、执行器和审批的信任边界见 [安全说明](SECURITY.md)。

## 安装

Linux 版 `0.3.0` 支持按版本核对交付物，调查专家可以比较工作树和提交，作者与 Reviewer 可以在同一个候选版本运行工程测试。

在 Linux x86_64 准备 Antigravity 桌面、Git 和 Node.js 24。GPT 调查还需本机 Codex App Server、Bubblewrap 和可用的用户命名空间；工程命令使用本机 Node、Python 3、shell、Git 和 prlimit。在发布包目录运行以下命令。

```bash
node scripts/install-global.mjs --home "$HOME" --plugin-account --experimental-team-history
"$HOME/.gemini/bin/agy" plugin validate "$HOME/.gemini/config/plugins/agent-team-global" --strict
```

默认查找 `/usr/lib/chatgpt/resources/codex`。位置不同可在安装命令追加 `--app-server-bin /absolute/path/to/codex`。重启桌面，打开目标文件夹，在「团队 → 设置 → 插件账号」连接账号并为启用的 GPT 角色选择型号。新建 `gg-team` 对话即可发送普通需求。[首次测试、升级与卸载](docs/install-and-use.md) · [模板格式](docs/templates.md)

## 角色与边界

Explorer 调查与自验，Oracle 诊断，Designer 负责交互和界面，Fixer 实现变更，Observer 读取视觉证据，Reviewer 独立审查。明确要求 Git 候选时，审批、审查和实际运行记录分别保存。已完成的候选无需先应用就能验收。

默认情况下，Explorer 读取当前工作树。需要实测某个候选时，应在独立检出上运行检查，并将回执绑定原 SHA。自动候选审查仅凭代码无法确认真实浏览器布局。详见[候选实测与已知限制](docs/install-and-use.md#候选版本的实际验收)。

## 开发与发布

```bash
node --test --test-concurrency=4 tests/*.test.mjs
python3 scripts/package-release.py
```

测试包含真实 Git、Linux 隔离进程和 PTY 用例。打包从当前 Git 提交读取发布文件，输出到 `dist/`。完整测试使用源码仓库；运行包包含安装工具、验收样例和用户指南。原创代码与第三方来源见 [MIT 许可证](LICENSE) 和[来源说明](THIRD-PARTY.md)。

Linux CI 运行无需桌面或账号的回归，覆盖本机 Git、Python PTY 和 Bubblewrap，并检查两次构建的归档校验值。桌面派工、账号登录和真实模型返回另做交互验收。复测跨命令的 relay 样例时，用 `node scripts/relay-check.mjs root` 获取当前用户专用的临时目录，在其下创建临时 Git 工程。
