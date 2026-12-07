# Agent Team Linux Alpha 安装与使用

## 环境

当前测试平台为 Linux x86_64。安装需要同一用户下可用的 Antigravity 桌面 App、Git 和 Node.js。开发机使用 Node.js 24.22.2，含内建 `node:sqlite`。请用长期可用的 Node 路径安装，生成的宿主清单会引用安装时的可执行文件。桌面须能运行本地 MCP、钩子和 MCP Apps 侧栏。工程须是本机 Git 仓库顶层的真实目录，避免符号链接。

使用 GPT 角色时，在面板单独授权有效的 ChatGPT 账号，确保能访问授权与推理服务。GPT Explorer 等使用 App Server 的角色还依赖可执行的 `/usr/bin/bwrap` 和 Codex 可执行文件（默认 `/usr/lib/chatgpt/resources/codex`，可在安装时指定）、可用的 Linux 用户命名空间及本机回环网络。插件端保管订阅凭据，App Server 获得本回合的中继票据。浏览器验收另需 Google Chrome 或 Chromium。

## 全新安装

将发布包和随附的 SHA256SUMS 放在同一目录，执行 `sha256sum -c SHA256SUMS` 确认文件完整。再解压测试包并进入解压目录。把命令的最后一个参数换成已有 Git 工程的绝对路径；多个工程可以重复传入 `--project`。

```bash
node -v
node -e "require('node:sqlite')"
git --version
node scripts/install-global.mjs --home "$HOME" --plugin-account --experimental-team-history --project /absolute/path/to/git-root
"$HOME/.gemini/bin/agy" plugin validate "$HOME/.gemini/config/plugins/agent-team-global" --strict
```

在桌面插件管理中确认已启用 gg · Agent Team，完全退出再打开 Antigravity。安装器遇到已有插件或私有状态会停止，避免覆盖已有的模板、账号和任务。已更新到本测试版的机器只需重启桌面。完整卸载前先结束活动任务，退出桌面，然后在解压目录执行 `node scripts/uninstall-global.mjs --home "$HOME"`。命令校验安装收据，并打印隔离目录，其中保留旧包及私有状态，请按账号资料保管。

## 升级与可执行文件位置

安装可追加 `--app-server-bin /绝对路径/codex`；请使用具备执行权限、可在 Linux 标准 /usr 运行库环境内独立启动的 Codex 二进制。该路径与授权账号、模型目录分别配置。现有安装未指定路径时沿用桌面打包的默认位置。

结束活动任务并完全退出桌面，在新发布包根目录执行以下命令。脚本比对现有安装收据、严格验证新包后原子交换安装目录，打印旧包留存位置。账号、模板及任务保存在原私有目录中。已被手工改动的安装会停止并报告原因。

```bash
node scripts/upgrade-global.mjs --home "$HOME" --agy "$HOME/.gemini/bin/agy"
```

## 协作对话里的后台结果

在 `gg-team` 里发出需求后，GPT Fixer、实现型 Designer 和独立 Reviewer 启动时会返回本任务、本轮的等待入口。Gemini 调用一次后可以结束当前回合。任务成功或失败时，Antigravity 通过这次仍在等待的调用把结果交回发起它的对话。可以切到其他对话，保持桌面和 MCP 服务运行。只看侧栏状态无需发送催促消息。

当桌面撤销后台等待并向插件发出取消通知时，该次等待立即释放。已启动的专家继续执行，仍可在原对话查询任务或重新等待；需要终止 Explorer 时可由主管显式取消该任务。

续问沿用原任务，每轮有独立编号。已有候选的实现任务补验失败时保留候选；可在同一任务上再问。针对候选的独立复核默认沿用同一提交。实现任务内置的独立审查随该实现任务一起返回。原生 Gemini 专家由宿主管理。

## 候选版本的实际验收

当作者补验失败，先查看旧候选 SHA 及审查结论。普通 Explorer 的工作树读取不会因目标文字写了 SHA 就自动切换版本。应从项目根目录为指定提交建立独立检出，在该目录启动可信测试命令；浏览器实测要记录实际视口、展开详情后的状态和结果。不得先把候选应用到用户分支来换取测试环境。

```bash
project=$(git rev-parse --show-toplevel)
sandbox=$(mktemp -d)
git worktree add --detach "$sandbox/check" "$sha"
git -C "$sandbox/check" rev-parse HEAD
```

其中 `sha` 是候选完整提交号。项目自己的测试在 `$sandbox/check` 中执行。对发布包的自提台样例，可直接用 `node verification/pickup-desk/check.mjs "$project" "$sha"`，脚本按 SHA 提取文件并实测 360px、760px。要用插件记录已执行的检查，用 `scripts/review-checkpoint.mjs --db DB --repo ROOT --task TASK --sha SHA --worktree CHECKOUT --check LABEL -- COMMAND ARGS`，TASK 是候选的审批任务 ID。完成后可用 `git worktree remove "$sandbox/check"` 收起干净的临时检出。自动替用户运行任意仓库脚本、自动浏览器视觉审查尚未提供。

## 第一次使用

1. 打开已登记的工程，新建对话，在输入框的主代理选择器选 `gg-team`，再选 Gemini 型号。只用 Gemini 时，选宿主原生主代理。团队面板里的角色列表用于调整专家配置。
2. 在「团队 → 模板与账号」连接 ChatGPT，选择模板并应用。GPT 角色应从授权账号目录选择具体型号。模板可全局共享和设为默认，对话内的临时调整使用「编辑本对话配置」。默认模板决定团队成员，主代理选择器决定是否使用团队。
3. 发送普通任务，由主管决定如何分工。要单独验收 Explorer，可直接点名。侧栏展开角色、点击任务即可查看主管与专家的对话。运行标记表示任务仍在执行，提供方可能在一段时间内没有新的可展示文本。
4. 切回原对话会按宿主提供的对话身份恢复。若只显示上次同步，检查主代理、工程及 MCP 是否重启；可在原协作对话要求主管查看团队任务状态，以获取新的授权记录。最近的读取范围只在当前 MCP 进程内保留，最多 32 项，空闲恢复期限为 24 小时。停止或恢复面板刷新不取消任务。

## 多对话与并行任务

全局团队服务默认同时保留 4 个对话进程。进入第 5 个对话时会优先回收最近较少使用且已经空闲的进程，切回原对话会重新读取原任务。执行中的专家、后台等待和正在处理的请求都受保护。所有进程均在使用时，请等一个对话的工作结束，再发起新对话的团队操作。

插件账号模式下，同一个对话最多可同时运行 4 个由插件执行的专家任务，同一角色的不同任务分别计数。后台等待与普通工具请求分开计数，4 项都在等待时仍可查询状态。第 5 个专家任务会返回未启动及容量提示。每个全局 MCP 连接最多同时接受 16 个后台等待和 16 个普通请求，同一专家的多个等待分别计数。等待满额时仍可查询状态；普通请求满额时为显式取消 Explorer 额外预留一个名额。旧版 Codex 执行路径仍为 2 个。原生 Gemini 专家由宿主管理。

## 专家本地自验（Python 沙箱）

Linux GPT 角色的本地核验依赖 `/usr/bin/bwrap`、`/usr/bin/prlimit` 和 `/usr/bin/python3`。Explorer、Oracle、咨询型 Designer 及普通 GPT Reviewer 可自行选取工程文本运行 Python。执行器按现有 Git 文件读取规则取当前内容，保留相对路径和原始字节，记录 SHA-256。核验进程看到所选输入的只读副本，使用独立网络命名空间，无法访问插件登录状态。每次限 32 个输入文件，共 8 MiB；CPU 15 秒，实际运行上限 20 秒。限制适用于一次 Python 调用，长任务可以继续调查和核验。

将发布包 `verification/schedule/` 内两份 .txt 复制到已登记的测试 Git 工程根目录，然后新开 `gg-team` 对话，启用 GPT Explorer，发送：

> 请让 Explorer 独立审计 explorer-long-E16B.txt 和 interrupt-E20.txt。分别按原值、以及仅 P039 耗时增加 67 核算总工期、末道完成时间和全部完成时间之和。请附实际核验依据，最后列四行结果，结尾写 V32。

四行真值见下方桌面复测表。点开完成通知的工具回执，`verification` 应有本轮的文件名、退出码 0 和计算输出。私有任务记录 `~/.config/agent-team-global/jobs/<任务ID>.json` 的 `verificationReceipts` 保留最近四次调用的代码、输入摘要和输出，可据此复现。可选续问「让刚才的 Explorer 再单独查 E16B 原值 P044 的完成时间和直接前置」；预期为 206，前置 P033、P037、P040。独立意见可点名 GPT Reviewer；它有自己的工作线程。

实现型 Designer、Fixer 可以随候选提交自验程序。已生成候选后，可在原任务要求补做验证，例如“用仓库样例再验一次”。只读验证输入从该 Git 提交读取，补验沿用原候选身份及写入范围。回执保留输入摘要、实际执行结果和审查意见。Fixer 续问可用 `verify_files` 指出候选中的只读样例或建表文件。省略时由 Fixer 自行查找。续问通常省略 `files` 以沿用原可写范围；误把样例加入该字段时，工具会返回原任务 ID 和 SHA，可直接纠正参数续问。运行输入取自固定候选；失败会要求返工，成功会把实际输出交给原有静态审查。复测可在单独测试仓库中要求更改一个已提交文本文件，并明确要求用 Python 断言候选文件的新值。应得到待批准的候选 SHA 和该 SHA 的运行结果，当前工作树仍保持原值。完整浏览器预览和安装依赖的工程测试不在此 Python 核验器的覆盖范围。原生 Gemini 角色沿用宿主工具。

## 超过五分钟的验收

独立验收用真实 Chromium、插件的 MCP 进程及签名钩子，在临时 Git 工程中每 30 秒写一项确定性采样。宿主消息由测试页发送，任务数据由采样器生成。运行期间保持系统唤醒。

```bash
node verification/long-pane/run.mjs
# Chromium 命令不同的机器可指定 GG_CHROME=/absolute/path/to/chromium
```

A 开始后切到同工程 B，超过五分钟再切回 A。脚本检查两个任务 ID 互不混入、列表静止时保留原 DOM 节点、A 在第十次采样时仍在运行、第十一次的结果为 66 且转圈停止。该程序的计时位于验收宿主中。

### 单独开启 E20 桌面计时

要复测历史 E20 的派出时间及首个运行、结束画面，另解压一份测试包，在该副本根目录执行以下命令，然后按全新安装步骤装入独立的测试用户环境。该验收变体只针对目标含 `interrupt-E20` 的 Explorer 任务，在私有状态目录写入 `timing-E20-<任务ID>-dispatch` 和 `-frame-<状态>`，内容是毫秒时间戳。请让侧栏保持可见并展开 Explorer 列表。常规安装跳过这一步。

```bash
patch -p1 < verification/interrupt-timing/desktop-timing.patch
```

### 在 Antigravity 桌面复测

从发布包将 `verification/schedule/` 下的两个 .txt 文件复制到已登记的测试 Git 工程根目录。新开两个同工程的 gg-team 对话，给 A 发下面一段。

> 请让同一位 Explorer 独立审计 explorer-long-E16B.txt 和 interrupt-E20.txt。分别按文件原值、再按仅 P039 耗时加 67 两种条件，从零逐行计算每道工序的最早完成时间，每 40 道给出小计并交叉复核。最后按文件和条件报告总工期、末道完成时间、全部完成时间之和。等 Explorer 返回后在原对话汇总，结尾写 L31-A。

看到 Explorer 转圈后切到 B，发送「请让 Explorer 核对 README 第三行，逐字引用，结尾写 L31-B」。留在 B 超过五分钟，确认看不到 A 的任务，再切回 A，无需关面板。核对 A 的执行状态和最终结果，同时确认 B 的任务详情留在 B。若 A 提前完成，该轮只能确认离开期间完成后的恢复；五分钟后仍在执行的情形由上面的固定时长验收单独覆盖。

| 文件 | 条件 | 总工期 | 末道完成 | 完成时间之和 |
|---|---|---:|---:|---:|
| explorer-long-E16B.txt | 原值 | 927 | 921 | 154984 |
| explorer-long-E16B.txt | P039 +67 | 953 | 947 | 161317 |
| interrupt-E20.txt | 原值 | 1171 | 1083 | 147798 |
| interrupt-E20.txt | P039 +67 | 1223 | 1135 | 157783 |

表中真值由依赖关系递推独立计算。桌面验收还需核对主管在 A 收到完成通知，浏览器验收只测面板看到的终态。

## 跨平台规划

| 项目 | 现有依赖与风险 | 移植前要验证 |
|---|---|---|
| 运行时发现 | 安装时绑定 Node 路径，App Server 依赖 Linux 发行包布局 | 按宿主发现 Node、Git、Codex 和配置目录，测试带空格和非 ASCII 的路径 |
| 子进程权限 | Linux bubblewrap、挂载树、命名空间和进程终止行为 | 分别为 macOS 和 Windows 设计隔离执行器，验证只读角色、凭据隔离及取消时清理子进程 |
| 本地状态 | POSIX 所有者和权限位、符号链接、文件锁与重命名语义 | 验证 macOS 大小写规则及 Windows ACL、重解析点、文件占用和升级回滚 |
| 桌面集成 | 主代理选择器、后台完成通知、切换会话时的身份元数据由宿主提供 | 各平台实测原生与协作隔离、五分钟恢复、休眠后回到原对话及通知送达 |

先验证宿主协议与只读 Explorer，再开放写入型角色。当前版本仅交付 Linux 测试包。
