# dsh-wait-guard

给「等待」「轮询」和空调用加预算的 DSH 插件：限制后台任务的 `job_output wait`，拦截嵌套在 `run_code` 里的超长前台命令，在 `run_code` 撞上自己的程序截止时间或 JS 解析错误时说清楚原因，熔断「连续只查状态」和「连续 no-op」的循环；状态探针只拒绝，no-op 循环连续无视拒绝时才强制中止回合并自动要一次文字回答。

## 安装

```bash
dsh plugin --profile <profile> add dsh-wait-guard
# 或直接从 GitHub 安装
dsh plugin --profile <profile> add github:Lion-Li-git/dsh-wait-guard
```

装完新开一个会话即可生效（bundle 补丁会挂一行 `wait-guard`）。

## 它解决什么

八件事，全部走宿主平面的 `tools/pre-execute` / `tools/post-execute`，不改任何工具实现。

1. **`job_output` 的 `wait: true` 变成有预算的探测**：单次 ≤ 20 秒；只允许在任务开始后 2 分钟内；同一个任务累计 ≤ 40 秒。超出的调用立即被拒（1ms 级），并把「结束回合、等完成通知」写进拒绝理由。
2. **前台 `pwsh` 的 `timeoutMs` 上限**：嵌套在 `run_code` 里的前台 `pwsh`，以及**标准模式下直接调用的 `pwsh`**，如果 `timeoutMs` 超过程序截止时间（默认 120000ms），直接拒绝——嵌套的那条会在截止点被连带中止，直接调用的那条会把整轮卡住；两者都提示改用 `run_in_background: true` 然后结束回合。
3. **前台耗时反馈**：`run_code` 在前台占用超过 45 秒，或撞到 `execution deadline reached`，结果后追加一段说明；**标准模式下直接调用的 `pwsh` 超过 45 秒**也会追加同样的提示（实测 2026-12-15 标准会话里 175 次 `pwsh`、最长 288 秒、16 次 `timeoutMs` 超过 120 秒，此前一次提示都没有）；直接 `pwsh` 撞到超时错误时，追加改用后台的提示。长活应该 `run_in_background` 然后结束回合。
4. **状态轮询熔断**：同一 agent 在 120 秒内连续 4 次「只查状态」就 `deny`——`run_code` / 直接 `pwsh` 的命令体只读 job 状态、日志尾巴、进程列表、时钟，且不含写操作；直接的无 wait `job_output` 也算。**第一次探针如果读到「仍在运行」的 job，结果后立刻追加提醒**：别再轮询、直接结束本轮，等 job 完成通知开下一轮；**启动后台任务的那一刻（`pwsh` 带 `run_in_background`，或 `run_code` 里启动后台任务）也会追加同样的提醒**，说明结束回合=写一行 assistant 文本，不要用占位/轮询调用去等。若探针读到的是**已结束**的 job（job id 能查到且状态不是 running），那是取结果、不是轮询，不计入也不拒绝，并把计数清零；`run_code` 里带 `job_output({ wait: true })` 的有界等待由等待规则负责，不算探针；如果这次等待结束时 job 已完成，还会把轮询计数清零，下一条就是取结果。拒绝理由要求「用已知状态直接回答、说明 job 仍在跑、结束 turn」，第 2 次拒绝升级为「后续每次探针都会被拒」。任何写操作/工作型命令（`git add`、`npm run`、`node tools/`、`write`/`edit`、`Start-Process` 等）把计数清零；超过 120 秒或进入新 turn 自动清零。**只拒绝，不 cancel turn。**
5. **no-op run_code 熔断**：程序是空的/只有注释/只有裸 `return`/只有常量 `return "done"`/只有 `console.log("常数")`，或 `description` 是 `No-op` 的调用，一律视为「什么也不做」。**0.3.8 起默认 `noopLimit = 1`：第一次就 `deny`**，理由要求「不要再调工具，直接把最终回答写进 assistant 文本」。收尾型 description（`Marker` / `End` / `Final` / `Finish` / `Stop` / `Done` / `No-op` / 完成 / 收尾 / 结束）会得到更明确的一句「这里没有 finish/marker 调用」；上一 turn 尝试过空调用/marker 时，本 turn 首个空调用用「previous turn」理由拒绝。**如果这个空调用是本 turn 的第一次调用**，理由会补一句「本轮刚开始：先回答用户或先干活，不要用占位开轮」；**如果本 turn 启动过后台任务**，理由会补一句「后台任务已在跑：用一行文本结束本轮，等完成通知」——直接把 2026-12-11 那类“起 job 后想 park”的触发点说透。`noopLimit` 仍可配置：设为 N 时前 N-1 次放行并附纠正提示，第 N 次拒绝，第 N+1 次 `cancel` 当前 turn。实证（2026-12-11 会话）：42 个 turn 里 45 次空调用，模型把 marker 改叫 `占位` / `等待 CI 通知` 绕过了按 description 的规则；0.3.8 改为只看程序本身。
6. **JS 解析错误提示**：`run_code` 报 `Expected ',', got 'ident'` / `Unexpected token` / `Invalid or unexpected token` 时，追加「模板字符串反引号」提示，并报出程序里的反引号个数。PowerShell 的 `` `t `` / `` `n ``、Markdown 里的反引号都会提前结束 JS 模板。
7. **no-op 连续无视拒绝时强制中止 + 自动恢复**：no-op 循环第 2 次被拒后，插件会 `cancel` 当前 turn（不是只回一条错误），并 `followup` 一条 user 角色的「只输出文字、直接回答」消息，让模型在新 turn 里收尾。每 120 秒最多自动恢复一次；恢复后如果又空转，只中止、不再自动 followup，避免恢复本身变成循环。状态探针不走这条路径。
8. **假工具名拦截**：任何不可能成为工具名的调用（名字含空白、引号、尖括号或 `=`，或名字就是 `acp`）在 `pre-execute` 就被拒绝。长会话里模型会把 ACP 消息锚 `<acp tokens="2.1K" type="tool:bash">m00175</acp>` 复制进调用槽，变成工具名 `acp tokens=`；拒绝理由说明这是消息元数据而不是工具、要求用纯文本收尾。同一 turn 连续出现时只升级措辞，**不** cancel turn——模型下一条通常就恢复。真实工具名（含 `acp_cache`、`mcp__x__y`）不受影响。
9. **Goal（计划）与后台作业协调**：DSH 的 `create_goal` 会建立一个目标，之后 `dsh-goal-round-driver` 在 agent 每次空闲时自动排队 `<goal_round>` 续行轮次（默认上限 256 轮）。后台作业期间每一轮都会变成状态轮询——实测 session 3e271c2c 在 25 分钟内跑了 18 个 goal round 才被用户手动 pause。**0.3.11 起目标默认允许**，只在后台作业存在时介入：`blockGoalWhileJobs`（默认 `true`）在有 running 后台任务时拒绝 `create_goal` 和 `update_goal({action:"resume"})`（包括 `run_code` 内嵌套调用），理由说明等作业完成通知后再建/恢复；`pauseGoalWhileJobs`（默认 `true`）在后台任务启动时通过 `ctx.goals.pause` 暂停当前 active+armed 的 goal（结果后附说明），并在没有 running 后台任务时自动 `resume` 回来（只恢复本插件暂停的 goal，用户手动暂停的不会动）；`pause` / `complete` / `blocked` / `get_goal` / `edit` 始终放行。`allowGoal: false` 作为硬开关可完全禁止 `create_goal` / `resume`。
10. **wait_agent（子代理前台等待）预算**：`wait_agent` 的 `timeout_ms` 默认 30000、最小 10000，`run_code` 内嵌套调用（`tools.wait_agent(...)`）和标准模式直接调用都受管。单次 `timeout_ms` > `perCallMaxMs`（默认 20000，含缺省 30000）直接 deny；同一 agent 在 `probeWindowMs`（默认 120000）内累计等待请求超过 `totalBudgetMs`（默认 40000）也 deny；`timedOut: true` 的结果每 turn 只追加一次提示：子代理还在后台工作，别等了，结束回合等完成通知。实测 2026-12-21 session 32559a7d：20 次 `wait_agent(30000/20000)`，约 10 分钟前台等待，之前完全没有拦截。

## 为什么要这个

在长会话里实测（session b3a09167，4 天）：

| 观测 | 数据 |
|---|---|
| `job_output` 带 `wait: true` | 59 次，累计阻塞 **5447 秒（约 91 分钟）** |
| 其中 `timeout_ms: 115000` | 52 次——把 120 秒上限当成了预算，贴着上限循环 |
| 单个任务最多连等 | 6 次（任务本身 17 分钟） |
| 单次命令跑满 120 秒被程序截止杀掉 | 现网会话里可复现，且报错读起来像「任务不许超过两分钟」 |

状态轮询是同一类毛病的下一层（session 04e0a3ef，Epirus-Web）：

| 观测 | 数据 |
|---|---|
| turn 18：用户问「怎么跑了 50 分钟」 | 第 2 步已得出完整答案；之后 47 步只查日志/进程，0 条文本，reasoning 一路写 `Answer now.`，2.3 分钟后用户按停止 |
| turn 22：用户问「你现在在干啥」 | 之后 13 步只有工具调用，`job_output` 反复返回 `running`，最后被 abort |
| 同一 turn 的 `run_code` 解析错误 | 7 次，全部是模板字符串里混进反引号；错误没有行号，模型只能整段重写 |

no-op 循环是第三层（session af4c3351，11-13）：

| 观测 | 数据 |
|---|---|
| turn 74（11-13 12:50） | 38 steps / 37 次工具调用 / **0 条文本**；最后用户按停止 |
| 空调用 | `console.log("done")` 这类「No-op」在全 session 出现 26 次；`console.log("status")` 11 次 |
| 0.2.0 为什么没拦住 | 状态探针计数只看 job/日志/进程；`console.log("done")` 既不匹配探针也不匹配工作，`probe=false` 反而把计数清零 |

默认参数就是按这组数据定的。

## 配置

在 profile 的 `cordis.patch.yml` 里给这一行加 `config`（单位毫秒，全部可选）：

```yaml
- id: wait-guard
  config:
    perCallMaxMs: 20000      # 单次 wait 上限
    youngMs: 120000          # 只允许等「年龄小于它」的任务
    totalBudgetMs: 40000     # 同一任务 / 同一 agent 在窗口内累计等待上限（wait_agent 也用它）
    defaultWaitMs: 30000     # 调用方没传 timeout_ms 时按它算
    slowProgramMs: 45000     # run_code 或直接 pwsh 超过它就追加慢提示
    programDeadlineMs: 120000 # run_code 的程序截止时间 / 直接 pwsh 的前台超时上限
    probeLimit: 4            # 连续第几次状态探针开始拒绝
    probeWindowMs: 120000    # 探针/空调用计数窗口；wait_agent 等待预算也按它滚窗
    noopLimit: 1             # 第几次 no-op run_code 开始拒绝（默认 1：第一次就拒）
    allowGoal: true           # false：硬禁 create_goal / update_goal resume（默认 true：目标允许）
    blockGoalWhileJobs: true  # 有 running 后台任务时拒绝 create_goal / update_goal resume
    pauseGoalWhileJobs: true  # 后台任务启动时暂停 active+armed goal，作业全部结束后自动恢复
```

## 行为与副作用

- **失败即放行**：查不到 jobs 服务、工具名不匹配、参数畸形，一律 `next()`，绝不误伤。
- **拒绝会让当前 `run_code` 程序中止**（未 catch 的 `ToolCallError`）——这是刻意的停止信号，已经完成的副作用不回滚。
- **状态探针是启发式**：用 `node -e` 读日志之类的方式不会被识别；它拦的是最常见的 `job_output` / 日志 tail / 进程检查。0.3.5 起，第一次读到 running job 会先提醒结束回合；读到已结束的 job（能从代码里的 `job_id` 查到且不是 running）不算轮询、直接放行并清零；`job_output({ wait: true })` 不计探针。
- **no-op 也是启发式**：空程序、`description: "No-op"`、只有注释、单条 `console.log("常数")`、只有裸 `return` 或只返回一个常量（`return "done";` / `return 1;` / `return true;`）会被计数；以注释开头但后面有真实语句的程序**不算**（0.3.3 修正：旧版 `^//` 会把这类真实程序误判成空转），`return r.lines.length` 这类有计算的返回不算，模板里带 `${...}` 的返回也不算。**默认 `noopLimit = 1`：第一次就拒绝**（不看 description）；收尾型描述会得到更明确的理由；上一 turn 尝试过空调用时用「previous turn」理由。把 `noopLimit` 调到 N 则前 N-1 次放行并附纠正提示。
- **强制中止只用于 no-op/marker 循环**：同一 turn 内第 2 次 no-op 或第 2 次 marker 拒绝会 `cancel` 当前 turn（`keepInbox`，保留用户中途消息），并 `followup` 一条 text-only 消息；120 秒内只自动恢复一次。状态探针只 `deny`，不会 cancel turn，也不会插恢复消息。
- **计数按 turn 重置**：新 turn 的第一条状态探针/空调用从 0 开始，不会继承上一 turn 的计数，避免把正常的新任务当成上一轮的循环；但「上一 turn 有过空调用」这一位会保留到下一个 turn 的第一个空调用，用来打断 marker 约定，干净 turn 后清除（仅在 `noopLimit > 1` 时才有可放行的空调用，默认 limit 1 下空调用一律拒绝）。
- 只影响模型发起的调用；人手动跑的终端/命令不受影响。

## 测试

```bash
npm test
```

`node --test` 覆盖：4 次探针拒绝与升级、工作命令重置、`run_code` 内有界等待不计探针、有界等待结束 job 后清零、首次读到 running job 的结束回合提醒（同一连击只提醒一次）、读到已结束 job 放行并清零、无 job id 的日志探针不提醒、直接 `job_output` / `pwsh`、嵌套 `pwsh` 超时、**默认 no-op 第一次即拒**、同一 turn 两次 no-op 即 cancel/followup、`noopLimit=3` 下的三次预算与升级、收尾型描述（Marker/End/Final/Finish/Stop/Done/No-op）首次即拒、第 2 次 marker 拒绝后 cancel、marker 拒绝后中性空调用仍拒、上一 turn 有空调用时本 turn 首个空调用拒绝、`noopLimit=3` 下干净 turn 解除约定、常量 `return`（含注释行/模板/数字/布尔变体）识别为 no-op、计算返回与 `${...}` 插值不算、状态探针不重置 no-op 计数、状态探针不 cancel、新 turn 重置两种计数、解析错误提示只加一次、deadline 提示仍生效、后台任务启动时的结束回合提醒（run_code 与直接 pwsh、每 turn 只提醒一次）、turn 第一步空调用补「本轮刚开始」、启动过后台任务后的空调用补「后台任务已在跑」、直接 pwsh 前台 timeout 超预算即拒、直接 pwsh 跑久后的慢提示、直接 pwsh 超时后的后台提示、默认允许 create_goal、allowGoal:false 硬禁（含嵌套调用）、running 后台任务时拒绝 create_goal / update_goal resume、pause/complete/blocked 仍放行、后台任务启动时暂停 active+armed goal、作业结束后自动恢复本插件暂停的 goal、不自动恢复用户手动暂停的 goal、wait_agent 缺省 30s/超时上限拒绝、wait_agent 嵌套调用同样受限、同 agent 等待预算（40s/120s）、timedOut 提示每 turn 一次。

## 版本

- **0.3.12**（2026-12-21）：补齐子代理等待（`wait_agent`）。实证 session 32559a7d：模型在 `run_code` 里连续 20 次 `tools.wait_agent({timeout_ms:30000/20000})`，前台阻塞约 10 分钟等后台子代理，插件此前没有任何拦截（只有 2 次慢任务提示）。现在 `wait_agent`（含 `run_code` 内嵌套调用与标准模式直接调用）单次 `timeout_ms` > `perCallMaxMs`（默认 20000，含缺省 30000 的裸调用）即拒；同一 agent 在 `probeWindowMs`（120000）内累计等待超过 `totalBudgetMs`（40000）也拒；`timedOut: true` 的结果每 turn 追加一次「子代理仍在后台、结束回合等完成通知」提示。
- **0.3.11**（2026-12-20）：Goal（计划）与后台作业协调。实证 session 3e271c2c：10:59 模型在 `run_code` 里调用 `tools.create_goal({objective})`（未传 `max_goal_rounds`，拿到默认上限 256），随后 `dsh-goal-round-driver` 在每次空闲时排队 `<goal_round>` 续行，11:00–11:24 共跑了 **18 个 goal round**，每轮只有 1–3 次调用（多数是查后台任务状态），直到用户在 T29 手动 pause。目标默认允许；只有后台作业存在时介入：`blockGoalWhileJobs` 在有 running 后台任务时拒绝 `create_goal` 与 `update_goal({action:"resume"})`（含 `run_code` 内嵌套调用）；`pauseGoalWhileJobs` 在后台任务启动时用 `ctx.goals.pause` 暂停 active+armed 的 goal 并在没有 running 任务时自动 resume（只恢复本插件暂停的 goal）；`pause`/`complete`/`blocked`/`get_goal`/`edit` 始终放行；`allowGoal: false` 可硬禁。
- **0.3.10**（2026-12-15）：补齐标准模式（非 PTC）。实证：12-15 标准会话里 175 次直接 `pwsh`，最长 288 秒，16 次 `timeoutMs` 超过 120 秒（最高 600000），插件只触发了 1 条后台任务提醒——因为原来的前台耗时/超时逻辑都只挂在 `run_code` 上。现在直接调用的 `pwsh` 也会：(1) 前台 `timeoutMs` 默认上限 120000，超出就拒绝并提示 `run_in_background: true`；(2) 超过 45 秒的前台调用在结果后追加慢提示；(3) 撞到超时错误时追加改用后台的提示。`run_code` 的原有逻辑不变。
- **0.3.9**（2026-12-13）：后台任务触发点。实证 session aa1e2490：52 个 turn 里 25 个是后台任务完成通知，模型在「起 job → 等通知」里频繁想 park；18 次空调用全部被 0.3.8 拒掉，但其中 9 次紧跟探针提醒（“end the turn”），另 1 次是 turn 第一步（T24 S1，用户正在问问题）。现在：(1) 启动后台任务时（`pwsh` 带 `run_in_background`，或 `run_code` 内启动）立即在结果后追加提醒：「结束回合 = 写一行 assistant 文本，不要用占位/轮询调用去等」；(2) 探针提醒改成 “end this turn by writing a one-line status as assistant text - a tool call does not end the turn”；(3) 空调用是本 turn 第一次调用时补一句「本轮刚开始」，本 turn 启动过后台任务时补一句「后台任务已在跑」。
- **0.3.8**（2026-12-11）：默认 `noopLimit = 1`。实证 session 66447e18：206 个 turn、45 次空调用，0.3.7 拒了 36 次（12 次 marker、23 次跨 turn、1 次其他），但模型把 marker 改叫 `占位`（31 次里 8 次放行）和 `等待 CI 通知`（1 次放行），还有 marker 被拒后同一 turn 再发中性空调用被放行。按 description 匹配永远慢一步；现在任何纯空调用第一次就拒，description 只用来选更明确的拒绝理由。`noopLimit` 仍可配置。
- **0.3.7**（2026-12-08）：noop 源头治理。分析四个有 noop 的长会话（f2f41eee / 3d1cb045 / 1d1d41c5 / 7715716a）：noop 是模型把「结束回合」表达成了 run_code 的常量返回或 `console.log`（description 直接写 `Marker` / `End` / `Noop`），第一次放行后这个「marker 约定」会进转录并在后续 turn 复制——3d1cb045 的 noop/turn 从 0.45 涨到 0.93 再涨到 1.95，而两个从没出现过的长 PTC 会话（2b7cc70b / bab5fa05）全程为 0。现在：(1) 收尾型 description 的 no-op **第一次就 deny**；(2) 上一 turn 尝试过空调用/marker，本 turn 第一个空调用也直接 deny，一个干净 turn 自动解除。0.3.5 的首次 running-job 提醒、0.3.4 的 no-op 纠正保持不变。
- **0.3.6**（2026-12-07）：补 `repository` 元数据（`git+https://github.com/Lion-Li-git/dsh-wait-guard.git`）和 `homepage`。原因：awesome-dsh-plugin 的 npm 映射脚本 `scripts/probe-npm.mjs` 只在 registry 包的 `repository` 指回同一个 GitHub 仓库时才把条目记成 npm；此前 package.json 没有该字段，所以市场条目一直是 `npm: null`、`install` 走 `github:...`。发布本版后，CI 全量探测或对 `Lion-Li-git/dsh-wait-guard` 的定向刷新即可把条目切到 npm。
- **0.3.5**（2026-12-07）：状态探针三处修正。实证：session 563bde31 的 turn 22，模型查 running job（step 11）、读日志（12）、有界等待 20 秒拿到 completed（13），随后读结果的调用（14）被当成「探针 #4」拒绝——因为第 13 步的 `job_output({wait:true})` 也被算成了探针。现在：(1) 有界等待不算探针；(2) 第一次读到仍在运行的 job 时，结果后追加「别再轮询、结束回合等完成通知」；(3) 读到已结束的 job 视为取结果，不计入并清零。turn 23 的 4 连查同样只会先收到提醒，不再等到第 4 次才杀。
- **0.3.4**（2026-12-03）：把「只返回常量」的 `run_code` 计入 no-op。实证：session 3d1cb045（Epirus-Web）当天 117 个 turn 里出现 59 次 `return "done";` 和 14 种变体（`return "ok"` / `return 1;` / `return "report"` 等），描述基本都是 `End`，集中在 turn 尾；0.3.2/0.3.3 的 `/^return;?$/` 只认裸 `return`，于是这些调用被判成「真实工作」，还反过来把 no-op 计数清零，只有 DSH 自带的「重复相同调用」提醒（第 3 次完全相同才触发）能停下来。现在字面量返回（字符串/数字/布尔/null/undefined/空数组/空对象，可带注释行）与裸 `return` 同格处理。
- **0.3.3**（2026-11-22）：新增假工具名拦截。实证：session 1d1d41c5 的 turn 60–124 里，模型在「Final.」时把 ACP 消息锚复制成工具调用（名字 `acp tokens=`，参数 `{}`），59 次，全部先报 `UNKNOWN_TOOL` 再在下一条恢复；0.3.2 只匹配已知工具名，完全看不到。现在 pre-execute 即拒绝并给出可执行解释；不 cancel turn。同版修正 no-op 误判（`^//` 会把以注释开头的真实程序算成空转）并给成功的空调用追加纠正提示。
- **0.3.2**（2026-11-15）：状态探针不再 cancel turn（只 deny）；状态/no-op 计数按 turn 重置，避免上一轮的探针计数误伤新任务。
- **0.3.1**（2026-11-13）：no-op 第 2 次拒绝后强制 `cancel` 当前 turn，并自动 `followup` 一条 text-only 消息；120 秒内最多恢复一次。
- **0.3.0**（2026-11-13）：新增 no-op `run_code` 熔断（`noopLimit`）；空调用与状态探针互相不重置，交替也逃不掉。
- **0.2.0**（2026-11-11）：新增状态轮询熔断（`probeLimit` / `probeWindowMs`）与 `run_code` 解析错误提示。
- **0.1.0**：`job_output wait` 预算、嵌套 `pwsh` 超时拦截、`run_code` 慢/截止提示。

## 兼容性

DSH `>=0.2.0`，cordis `>=4`，Node `>=22.19`。无运行时依赖，纯 ESM。

## License

MIT


