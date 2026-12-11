# 双厅共享链路参考案宗（pq-20261210-013-008 语义复现）

本目录是一个**自包含参考案宗**，把任务简报中的全部判定条件固化为可运行数据，用来验证工作台新增的 `link-schedule / link-issue / link-verify` 能力。

> 来源说明：本次任务容器内只挂载了通用工作台快照（仓库 27 个初始文件），主办方的原始数据包（真实分块编码、许可与测量原件）未出现在文件系统、挂载点或可达服务中。因此这里的节目、编号与数值是按简报描述的证据序列构造的**参考实例**，不是主办方原件；新增引擎与命令是通用的，拿到真实案宗后用同一组命令、替换本目录的输入即可复算。

## 案宗故事与陷阱对照

- 两个房间：`East`（节目 PA / 会话 `Alpha` / 片段 `Main`，场次 `EastSlot` [0,100]，座席容量 50，申请 40）与 `West`（节目 PB / 会话 `Beta` / 片段 `Main`，场次 `WestSlot` [50,150]，容量 40，申请 30）。两场重叠区间为 **[50,100)**。
- 两场演示的核心事件流在 `events/`（Beta 还拆成 `beta-1.txt`、`beta-2.txt` 两个来源），由既有 `issue` 流水线按任意读块解析；`observations.json` 中 `ObsE/ObsW` 的独立确认覆盖整个片段，签发的 handoff 报告中两条片段均为 `public`。
- 每个节目各有高/低两档编码目录（`link-case.json` 的 `programs[].versions`），声明参数来自 `encoding-sources.json` 清单下的分块线记录：
  - `encodings/alpha-high.txt`：`Alpha-High` 完整声明（声明恒速 700）。
  - `encodings/alpha-low.txt`：`Alpha-Low` **中途结束**——记录停在半个 JSON 上且没有空行完结，解码器给出 `EncAlphaLow[0,203) encoding record missing blank terminator id=Alpha-Low`，证据状态固定为 `packaging_incomplete`。
  - `encodings/beta-high.txt`：`Beta-High` 完整声明（600）。
  - `encodings/beta-low.txt`：`Beta-Low` 完整声明（参数 received=80，声明 130）；其完整许可 `CL-BetaLow` 到 `seen=95` 才到达——发生在 Alpha-Low 声明中断之后，但只绑定 `Beta-Low`。
- 一份低带宽素材（`Alpha-Low`）的独立测量始终未到达；`Beta-Low` 的独立测量 `M-BetaLow` 在 recorded=88 到达，且是**时段变化**的分段速率。
- 共享链路 `SharedLink-1` 场务登记的单位秒容量为 **900 kb/s**。
- 独立测量（验收只认这些，不认声明速率、不平均两档）：
  - `Alpha-High`：[0,40)=620、[40,70)=700、[70,100)=760。
  - `Beta-High`：[50,80)=520、[80,150)=560。
  - `Beta-Low`：[50,90)=110、[90,150)=120。

## 预期签发结论

正确方案是 **East 厅发 `Alpha-High`、West 厅发 `Beta-Low`**：

| 重叠子区间 | Alpha-High 测量 | Beta-Low 测量 | 共享合计 |
| --- | --- | --- | --- |
| [50,70) | 700 | 110 | 810 |
| [70,90) | 760 | 110 | 870 |
| [90,100) | 760 | 120 | **880（峰值）** |

峰值 880 ≤ 容量 900（余量 20），验收通过。若错误地两场均发高档，重叠峰值为 1320 > 900，组合被否决；若把中断的 `Alpha-Low` 包装当成可用低档、或把 `CL-BetaLow` 挪用于 Alpha-Low、或用两档平均值承诺，都会得到虚假的可行结论——引擎在证据状态与精确版本绑定处直接排除这些路径。

## 运行

```bash
npm run link-case          # 构建 + 签发 handoff + 三种读宽复核 + 签发/校验 link 信封
```

或手工走工作台 CLI（先 `npm run build`）：

```bash
# 1) 既有证据流水线签发 handoff（产物 out/handoff.json）
npm run desk -- issue \
  --manifest link-case/sources.json --directory link-case/directory.json \
  --observations link-case/observations.json --width 8192 \
  --cutoff 200 --output link-case/out/handoff.json

# 2) 把 link-case.json 的 report 换成 handoff 信封 checksum（运行器自动完成到 out/link-case.resolved.json）

# 3) 复核 / 签发 / 校验
node dist/src/cli.js link-schedule --report link-case/out/handoff.json \
  --directory link-case/directory.json --case link-case/out/link-case.resolved.json \
  --encoding-manifest link-case/encoding-sources.json --cutoff 200 --encoding-width 1
node dist/src/cli.js link-issue --report link-case/out/handoff.json \
  --directory link-case/directory.json --case link-case/out/link-case.resolved.json \
  --encoding-manifest link-case/encoding-sources.json --cutoff 200 \
  --output link-case/out/link-decision.json
node dist/src/cli.js link-verify --report link-case/out/handoff.json \
  --directory link-case/directory.json --case link-case/out/link-case.resolved.json \
  --encoding-manifest link-case/encoding-sources.json \
  --audit link-case/out/link-decision.json
```

`out/` 下为生成产物：`handoff.json`（既有 `show-handoff/1` 信封）、`link-case.resolved.json`（绑定摘要后的案宗）、`link-decision.json`（`show-link-issue/1` 签发信封，含完整版本证据台账、场次尝试、全部组合与逐段峰值）。
