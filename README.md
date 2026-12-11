# 教学工具路演证据流核验台

教研活动的主持、演示人员和独立观察席使用离线工作台复核演示片段。所有示例均为合成活动。工作台保存能追及原始字节的内部档案，另提供公开片段清单。

## 协议

输入为 UTF-8，以 LF 或 CRLF 分行，空行完结一条记录。每条包含唯一 event 和 id，id 标识会话，多个 data 行拼成一个 JSON 对象。冒号起始行是注释。坏记录恢复到下一个空行。原件位置用半开字节区间，支持任意读块大小。

来源清单 sources 含唯一 id 与本地相对 path。活动目录有 show、rooms 和 seats，席位含 id、room、role。主持席 moderator 开闭和登记答辩，演示席 operator 登记操作与片段，观察席 observer 独立出具核查。

- 公共事件属性为 sequence、minute、received 和 seat。open 含 team、room。step 含 tool、result（done 或 error）、note。answer 含 topic、text。clip 含 clip、半开范围 start 和 end、access（public 或 internal）。close 的 outcome 为 complete 或 abandoned。
- 独立观察文件的 checks 包含 id、session、clip、seat、seen、观察范围和 verdict（confirmed 或 obscured）。有效观察覆盖整个片段。会话需要有效闭幕与成功操作，观察证据有冲突时暂停放行。
- 发布接收文件格式为 show-receipts/1，含 show、签发摘要 report、distributor 和 copies。每项有 session、clip、begin、end、received、disposition（ready 或 declined）。签发之前的来单与未批准的片段单独登记。

## 使用

使用 Node.js 22 和锁定依赖构建。npm run desk -- --help 可查看入口。preview、issue 按收件截止时间计算结论。verify 用原始输入复算。evidence 面向工作人员复核原字节，public 只列出准许发布的片段。changes 比较两个期次。reconcile 和 verify-reconciliation 对签发范围及实际交付接收记录进行复核。

npm test 执行全部测试。npm run acceptance 验收早晚两期、逐字节解析、独立观察、原件核对和历史档复算。

## 排映、现场回单和异常处理

schedule 读取 show-programme/1 计划。该计划指定 show、report、edition、slots 和 requests。场次包含 id、room、begin、end、capacity。申请包含 id、session、clip、audience、priority、submitted 和依先后排列的 preference 场次编号。已批准片段按优先级及收件时点安排，按实用时长和场地冲突检查。一段片只能在一期计划中安排一次。verify-schedule 可复算已签发的安排，compare-schedules 帮助查变动。

venue 对照已签发安排核对 show-venue/1 格式的真实放映复核。填写 programme 摘要、show、具备房间资格的 seats 和 observations。观察行记载 id、seat、request、room、from、to、recorded、audience 和 result。结果为 played、interrupted 或 cancelled。有争议的记录与未经授权的来源分别显示。verify-venue 用原始材料复核已经签发的核对单。

triage 汇总已签发的异常。followup 对比不同期次。audit-intake 复查某个来件原始半开字节区间里与异常相交的确切记录，可能损坏的原文以 Base64 回传。recover 可对原始问题提供另行签认的补证、豁免和重新打开。show-repairs/1 修复日志需绑定原报告摘要和实际问题内容，记录 desks 和 tickets。问题不因其他报告中存在相似条目而被关闭。

## 共享链路双厅签发（高低档证据与重叠区间峰值）

`link-schedule` 只读复核、`link-issue` 签发 `show-link-issue/1` 信封、`link-verify` 用原始材料复算。三个命令都需要 `--report`（既有 `issue` 签发的 `show-handoff/1` 信封，证明两场演示的片段已公开且观察覆盖完整）、`--directory`（活动目录，房间与席位资格）、`--case`（`show-link-case/1` 案宗）、`--encoding-manifest`（分块编码声明清单）；签发与预览另需 `--cutoff`，校验另需 `--audit`，`--encoding-width` 控制读块（默认 8192，任意切块不改变结论）。

案宗含 `show`、绑定的 `report` 摘要、`edition`、`link`（`id` 与场务登记的 `capacityPerSecond` 单位秒容量）、`rooms`、`slots`（房间、半开时间区间、座席容量）、`programs`（两场节目，各带 `preference` 场次与 `versions` 高低两档目录 `{id,tier}`）、`clearances`（编码版本观察许可，字段 `version` 必须精确等于版本 id，含 `seen` 到达时刻、`verdict`、`complete`）和 `measurements`（各版本独立测量的分段速率 `segments:[{from,to,rate}]`）。

编码清单沿用同一套分块线协议：每条记录以空行完结，`event: encoding`、`id:` 为版本 id（如 `Alpha-Low`），`data` 是编码声明 JSON（`id` 与记录 id 一致，含 session/clip/tier/`received`/`interval`/连续分段）。中途结束、缺少完结空行或 JSON 残缺的低档声明记为 `packaging_incomplete` 并保留半开字节区间；它永远不能被当作低带宽选择，也不会被另一场随后到达的完整许可补全。

复核在 cutoff 下为每个版本独立保留证据状态：包装完整、参数按时到达、存在完全到达且明确授予该版本的许可、存在按时到达且分段连续覆盖放映区间的独立测量，缺一即不可签发。许可只按精确版本 id 匹配；某份许可完全到达也只授权其对应的节目版本。

选案枚举两场各自“合格版本 × 偏好场次”的组合，先过房间一致、座席容量、时长与同房间冲突，再对两场播放区间的整个重叠 `[max(begin), min(end))`，用**实际签发两个版本各自的独立测量**做分段扫描求共享链路峰值（不使用声明速率，也不平均同一节目的高低两档）；`peak <= link.capacityPerSecond` 才可行。可行组合按“低档数量多、峰值小、偏好顺位、id”确定性排序，选出可同时正常放映且满足原房间座席与时间的方案；无可行组合时结论为 `no_feasible_plan`。`npm run link-case` 运行 `link-case/` 下的完整参考案宗（含一次中途结束的低档声明、另一场迟到的完整许可和时段变化的独立测量），产物在 `link-case/out/`。
