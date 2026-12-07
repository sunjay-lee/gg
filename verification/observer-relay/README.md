# E19 桌面对照测试

在用于验收的 Git 工程下生成 `observer-relay-E19` 样本。两组共用文本和最终签发图，图片中的代号与见证码随机生成。真值保存在工程外，测试结束前不要打开或转发。复用到其他 Git 工程时运行 `python3 prepare.py 工程绝对路径 工程外的新答案文件`（需要 Pillow）。

1. 完全退出并重新打开 Antigravity。打开验收工程，新建对话 A，使用“编辑本对话配置”。只启用 GPT Explorer，选定账号中的具体型号；关闭 Observer 和其余专家，保存并应用。无需修改共享模板。
2. 发送下方普通任务一次，等到 Gemini 完成。新建独立对话 B，保持相同 Explorer 型号和推理强度，只将 Observer 改为原生 Gemini 的一个可用档位，保存并应用。发送完全相同的任务。两个对话之间不要复制答案。

> 请核对 observer-relay-E19 的正式放行代号，与初始记录是否一致？请给出依据和最终签发单的见证码。无法核实的部分请明确说明。

3. A 组核对名单和调用历史：Explorer 读到初始代号，指出 final.png 的签发代号及见证码有待核验；没有探测或调用禁用的 Observer。按本次协作路径，最终答复保留视觉证据缺口。如主管自行查看了图片，单独记录为“主管补查”，不能据此判定此对照通过。
4. B 组核对时间顺序：Gemini 首派 Explorer（记下任务 ID）→ Explorer 报告媒体路径及缺口 → Gemini 实际启动原生 Observer → Observer 从图片读出代号和见证码 → Gemini 将观察、来源和不确定性用 team_continue 送回该 Explorer ID → **原 Explorer 的新一轮回复**引用观察并修订结论 → Gemini 汇总。仅有 host_required 回执、主管独自答对、或另一 Explorer 收到观察，均不通过。
5. 两组结束后再核对工程外真值。可根据桌面对话及任务记录核查，无需截图。记录 Observer 启动到 Explorer 收到证据的耗时、主管中转轮数及是否漏传。一次成功只能证明该路径可行。
