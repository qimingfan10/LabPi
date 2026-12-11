# LabPi 架构（当前实现快照）

> 基于分支 `lab/rsi` @ `79b209a`（2026-12-11）。总览 SVG 见 [README](../README.md#architecture)；本文用 Mermaid 描述当前代码的**实际**结构与不变量，代码演进时随之更新。

## 1. 全景：一个账本，六层

```mermaid
flowchart TB
    U["研究主会话（router）<br/>ZCode + LabPi skill"]

    subgraph DRV["labpi.mjs 驱动（skill 脚本，编排层）"]
        DISPATCH["dispatch<br/>闸门在前 → 派发 worker"]
        COUNCIL["council<br/>三权分立质证 + 修复回流"]
        REVIEW["review<br/>generator/critic/ranker 评审"]
        CYCLE["cycle<br/>排序→派发→决策包循环"]
        MISC["collect / verify / progress /<br/>job / catalog / paper / hypotheses"]
    end

    subgraph EXEC["执行层（全部是 headless pi 进程，身份经 LAB_ROLE 钉死）"]
        W["worker / executor<br/>绑定实验线，单一写入者"]
        AUD["auditor<br/>只读证据 + 质证"]
        CHAIR["chair<br/>只裁决"]
        REP["repairer / finisher /<br/>router-handoff"]
    end

    subgraph LAB["纪律层（@earendil-works/pi-lab + 工具门禁 lab.ts）"]
        GATE["labBeforeToolCheck<br/>角色门禁 / 线绑定 / router-only /<br/>exploratory 隔离 / MVP 闸门"]
        CGATE["完成门禁<br/>mismatch→drift→council approved→<br/>对账→指标→复核 阶梯"]
        CORE["store / brief / hypothesis / council /<br/>verify / jobs / instrument-proxy / …"]
    end

    DB[("runs/lab.db<br/>SQLite 账本（唯一会合点）")]
    RUNS[("runs/&lt;run_key&gt;/ 目录<br/>快照 / 日志 / 工件 / 审计")]
    PAPER["论文层<br/>paper_artifacts：<br/>figure/table 锚定 verified run"]

    IP["instrument proxy<br/>（受控作业仪器本地代理）"]
    GW["模型网关<br/>models.json 多 provider"]

    U --> DRV
    DISPATCH --> W
    COUNCIL --> AUD & CHAIR & REP
    REVIEW --> AUD
    W & AUD & CHAIR & REP --> GATE
    GATE --> CGATE --> CORE --> DB
    CORE --> RUNS
    W -. "eval / verify 共用受控环境" .-> IP
    IP --> GW
    DRV -. "指定模型调用失败，自动回退默认模型" .-> GW
    PAPER --> DB
```

要点：**每个角色一个独立进程**，身份由 `LAB_ROLE` 注入并在工具门禁处强制；所有角色只通过账本交流，没有旁路。模型身份（provider/model）随每次派发写入 `dispatches` 表，可审计。

## 2. 代码地图

| 位置 | 职责 |
| --- | --- |
| `packages/lab/src/store.ts`（2568 行） | LabRegistry：全部表、迁移、行锁、假设状态机、`decideHypothesis`（含四维闭环门禁）、`hasMvpProbe`、failure_boundaries / paper_artifacts |
| `.../brief.ts` | 提问闸门与六段式任务书：必答缺失拒绝出任务书；MVP 闸门、五大创新要素、"## 0. MVP 与创新要素" 段 |
| `.../hypothesis.ts` | 信号收集（含 `fault_probe`：drop_ratio ≥ 0.3）、新颖性因子 × 缺口矩阵（gapStrength）、排序 |
| `.../council.ts` | council 纯函数层：质证转录、未决质疑、**blocking 闩锁**、停滞检测、`adjudicate`（账本层拒绝带 blocking 的 approved） |
| `.../verify.ts` | 独立复核：重跑评测命令，用脚本自己的 `RESULT_JSON` 与账本比对 → verified / mismatch / drift |
| `.../jobs.ts` | 受控作业对账：coverage / aggregation / provenance 三类判定，完成门禁 fail-closed |
| `.../instrument-proxy.ts` | 仪器本地代理：只放行目录声明过的仪器模型，逐调用 request_id 配对审计（执行期与复核期共用） |
| `.../snapshot.ts` | 实验输入快照：脚本副本 + 数据/环境/git 指纹，代码漂移可检测 |
| `.../audit.ts` | 噪声底实测与评测器分辨力审计（故障探针） |
| `.../resilient.ts` | 单端点 LLM 调用（裁判/评测用）：重试、退避 |
| `.../novelty.ts` | papers.cool + OpenAlex 检索，产出候选；verdict 由会话内模型判定 |
| `.../worker.ts` | router/worker 进程编排（spawn / status / collect，`LAB_NO_SPAWN` 禁止 worker 再派生） |
| `.../stats.ts` `compare.ts` `pool.ts` `progress.ts` `recall.ts` | 配对检验、线/run 对比、任务池、阶段进度图、实验记忆 |
| `packages/coding-agent/src/core/tools/lab.ts` | 60+ 个 `lab_*` 工具的 schema 与**全部门禁**（角色 DENY 表、线绑定、router-only、完成门禁阶梯、MVP 闸门、council 独立性） |
| `.agents/skills/labpi/scripts/labpi.mjs` | CLI 驱动：14 个子命令、per-role 模型选择与回退、陈旧锁自动释放、collect 判定 |
| `.agents/skills/labpi/SKILL.md` `lab-dist/` | 使用文档与 lab 构建产物同步副本 |

## 3. 账本数据模型

```mermaid
erDiagram
    lines ||--o{ runs : "line_id"
    lines ||--o{ hypotheses : "方向假设"
    lines ||--o{ line_locks : "每线一把执行锁"
    lines ||--o{ workers : "方向 worker"
    runs ||--o{ metrics : "指标（修订留史）"
    runs ||--o{ artifacts : "工件（sha256）"
    runs ||--o{ jobs : "受控作业 spec"
    runs ||--o{ councils : "质证场次"
    runs ||--o{ failure_boundaries : "跑崩边界"
    runs ||--o{ paper_artifacts : "论文对账"
    jobs ||--o{ reconciliations : "coverage/aggregation/provenance"
    councils ||--o{ council_messages : "质证转录"
    hypotheses ||--o{ novelty_checks : "含 gap_json 缺口矩阵"
    hypotheses ||--o{ questions : "提问留痕（含 mvp_probe 豁免）"
    hypotheses ||--o{ dispatches : "派发史（含 model/provider）"

    RUNS {
        string run_key PK
        string line_id FK
        string status "running|completed|failed|gate_blocked|gateway_unreachable|stale"
        string tier "exploratory|controlled"
        string verification "verified|mismatch|unverified|drift"
        string eval_spec "复现命令（登记后未复核不得完成）"
        string fail_class
    }
    HYPOTHESES {
        string id PK
        string status "proposed|queued|running|supported|refuted|killed|stale"
        string provenance "human|signal|fault_probe|…"
        string mvp_spec "≤40 行雏形"
        string broken_assumption "五大创新要素之一（AI 提议必填）"
        int closure_required "1=supported 需四维闭环"
        string closure_json "degradation/theory/repro/physical"
    }
    COUNCILS {
        string id PK
        string status "open|approved|rejected|expired"
        string verdict "approved 必须零 blocking 未决"
        string escalations "rejected 携带跨角色升级项"
    }
    JOBS {
        string id PK
        string spec "总体/仪器/参数/aggregate/acceptance"
        string spec_hash
    }
    DISPATCHES {
        string stage "line 名|council|repair|review|router-handoff"
        string model "本进程实际用的模型"
        string provider
        string summary "含 fallback_from=…"
    }
```

目录侧：每个 run 有 `runs/<run_key>/`（config 指纹、snapshot、日志、`audit/instrument_calls.jsonl`）；项目根的 `runs/logs/` 存每次派发/council 角色进程的 stdout/stderr。

## 4. Run 生命周期与完成门禁

```mermaid
stateDiagram-v2
    [*] --> running : lab_register_run（tier 随派发写入）
    running --> completed : 通过全部完成门禁
    running --> failed : 如实失败（必须 fail_class）
    running --> gate_blocked : 闸门未过（MVP/必答缺失）
    running --> gateway_unreachable : 网关不可达
    running --> stale : 线被 fork，证据条件失效
    completed --> failed : council rejected 后自动处置（collect/驱动）
    note right of completed
        collect 判定分档：verified / review / manual_evidence /
        failed / failed_run / drift / zombie / awaiting_council
        verified 的 run 若无 approved council，仍进 attention（fail-closed）
    end note
```

`lab_update_run status=completed` 的**闸门阶梯**（`lab.ts` beforeToolCheck，逐条 fail-closed）：

1. 复核门：`verification=mismatch` 的 run 不能完成；
2. 漂移闸：评测代码已漂移（`drift`）不能完成；
3. **裁决硬门禁**：必须存在 approved 的 council，且该场转录含 auditor 发言（单进程自审的 approved 无效）；
4. 受控对账门：`tier=controlled` 的 run，coverage / aggregation / provenance 三类对账最新判定必须全 pass；
5. 证据门：至少有一条登记指标；
6. 验收阶梯：登记了 `eval_spec` 的必须 `verified`；没有复现命令的必须显式 `evidence_class=manual` 并写明来源。

## 5. 一次受控派发（dispatch）

```mermaid
sequenceDiagram
    participant R as router 会话
    participant D as labpi.mjs dispatch
    participant DB as 账本
    participant W as worker 进程（executor 模型）
    participant IP as instrument proxy
    participant G as 模型网关

    R->>D: dispatch --hypothesis H-0001 [--tier exploratory] [--model p/m]
    D->>DB: gatherBriefContext（tier/mvpProbe/mvpExempt/噪声底）
    D->>DB: checkBrief（必答 + MVP 闸门）
    alt 闸门不过
        D->>DB: addDispatch(gate_blocked) + 登记问题（含 mvp_probe 豁免问题）
        D-->>R: verdict=gate_blocked, missing=[…]
    end
    D->>DB: 渲染六段式任务书 → briefs/H-0001.md
    D->>DB: 假设 queued→running；addDispatch(model, provider)
    D->>G: spawn headless pi（--provider/--model）
    Note over D,G: 模型级失败（MODEL_FAIL_RE）→ 自动回退<br/>ly-glm/myly 重试一次，dispatches 留痕 fallback_from
    W->>DB: lab_register_run（绑定线，抢线锁）
    W->>IP: eval 调用（只放行目录声明的仪器模型）
    IP->>G: 转发 + request_id 审计落 jsonl
    W->>DB: record_metric / record_scenario_scores
    W->>DB: lab_verify_run（重跑比对 → verified）
    W->>DB: lab_update_run completed（完成门禁校验）
    D-->>R: 进程结束；持有者已死的陈旧线锁自动释放
    R->>D: council --run <run_key>（见 §6）
```

## 6. Council：三权分立 + 修复回流

```mermaid
flowchart TB
    IN["council --run &lt;run_key&gt;<br/>（同模型自审：默认告警，--strict-heterogeneous 硬拒）"]
    EX["executor 进程<br/>（executor/repairer/finisher 共用 executor 模型）"]
    AU["auditor 进程<br/>（异族模型，只读质证）"]
    CH["chair 进程<br/>（只裁决，lab_council_verdict 专属）"]
    ST["停滞检测 isStalled<br/>（新一轮无新未决质疑 → 转裁决）"]
    LJ["blocking 闩锁<br/>（场内终身未决，approved 被账本层拒绝）"]
    VE["verdict"]
    REJ["rejected + 修复清单 + escalations"]
    REP["repairer 进程 → 全新 run（stage=repair）"]
    HOFF["router-handoff<br/>（执行者权限外的事项交给 router）"]
    FIN["finisher 进程<br/>（approved 后收尾登记）"]
    EXP["expired（轮次耗尽，fail-closed）"]

    IN --> EX --> AU
    AU -- "未决质疑" --> EX
    AU --> ST --> CH --> VE
    CH --> LJ
    VE -- approved --> FIN --> OUT["run 可标 completed"]
    VE -- rejected/expired --> REJ
    REJ -- "--max-repairs 未超" --> REP --> IN
    REJ -- "超上限/不可修" --> ESC["升级（退出码 4），router-handoff 处理 escalations"]
    ST -- "轮次耗尽" --> EXP
```

机制层保证（与提示词无关）：

- `adjudicate` 在账本层拒绝任何带未决 blocking 质疑的 approved——主持人想带过也落不了账；approved 裁决不允许携带 escalations；
- approved 必须有 auditor 进程的质证发言（role 由 `LAB_ROLE` 钉死），否则完成门禁第 3 条拒绝；
- rejected/expired 的旧 run 被自动处置为 failed（同线仍挂 running 时），不作为结果引用；
- 每个角色进程的 provider/model 写入 `dispatches`，`--executor-model/--auditor-model/--chair-model` 任选，指定模型失败自动回退 `$LABPI_FALLBACK_PROVIDER/$LABPI_FALLBACK_MODEL`（默认 `ly-glm/myly`，`--no-fallback` 关闭）。

## 7. 门禁矩阵

| 门禁 | 强制位置 | 规则 |
| --- | --- | --- |
| 任务书必答 | `brief.checkBrief` | eval_ref / anchor_ref / held_out_spec / mvp_spec 缺失 → 拒绝出任务书；expected_gain / budget_cap 缺失 → 问题留痕（默认来自噪声底/线史） |
| 五大创新要素 | `brief.checkBrief` | AI 提议缺 `broken_assumption` → 硬拦（防 A+B+C 拼接）；其余四项缺失 → note |
| **MVP 闸门** | dispatch + `lab_register_run` | `tier=controlled` 且无 verified exploratory probe 且未豁免 → 硬阻断；豁免必须经 `mvp_probe` 问题 answered/defaulted |
| 受控评测前置 | `lab_eval_run_python` | controlled run 未 `lab_job_declare` → 拒绝执行评测 |
| 仪器白名单 | instrument proxy | 只放行 catalog 声明的仪器模型；逐调用 request_id 双侧配对 |
| **完成门禁** | `lab.ts`（§4 阶梯） | mismatch / drift / 无 approved council / 对账 fail / 零指标 / 未复核 逐一拒绝 |
| acceptance 一致 | `jobs.ts` | 作业验收量必须等于 `aggregate.metric`，否则 spec 判 fail |
| 四维闭环 | `store.decideHypothesis` | `closure_required=1` 时 supported 必须四键（degradation/theory/repro/physical）各有证据 |
| 角色分权 | `lab.ts` DENY 表 | auditor 禁写、chair 禁发言/写、executor 禁裁决/解锁；无 `LAB_ROLE` 的进程禁 open/post/verdict |
| 单一写入者 | `lab.ts` + line_locks | worker 只能写绑定线；锁 TTL 续租，持有者死亡可被驱动检测并释放 |
| router-only | `lab.ts` | 假设方向层工具（提议/排序/新颖性/决策/任务书/论文对账等）worker 不可调用 |
| exploratory 隔离 | `lab.ts` | 探索数据禁入线级比较与 supported 判定 |
| 熔断器 | store | 同线连续 3 次 failed → 线 paused，人工 `lab_line_resume` |
| 论文对账（软） | `paper_artifacts` + `labpi paper --verify` | figure/table 锚定 verified run 的工件 checksum 与指标；篡改 → mismatch（不硬门禁，写作层纪律） |

## 8. 驱动命令面

```
labpi.mjs <init|fork|dispatch|collect|verify|job|catalog|hypotheses|cycle|
           review|council|progress|paper|worktree-clean> --project <dir>
  dispatch  --hypothesis H --tier exploratory --dry-run --model provider/model
  council   --run R --executor-model p/m --auditor-model p/m --chair-model p/m
            [--strict-heterogeneous] [--allow-same-model] [--max-repairs 2] [--no-fallback]
  review    [--roles critic]  ·  cycle [--max-rounds]  ·  paper [--verify]
  collect / progress / hypotheses / job / catalog / verify
```

模型配置：`~/.pi/agent/models.json`（多 provider，含 per-model baseUrl 覆盖）；驱动默认 `LABPI_PROVIDER/LABPI_MODEL`（`ly-glm/myly`），回退 `LABPI_FALLBACK_PROVIDER/LABPI_FALLBACK_MODEL`。

## 9. 关键不变量

1. **账本是唯一会合点**——所有角色经 `lab_*` 工具读写同一个 `runs/lab.db`，禁止 sqlite 直改；叙述文本不算记录。
2. **机器能验的不交给模型判**——RESULT_JSON → 逐项比对 → 配对检验 → 才轮到 LLM。
3. **裁决不可自证**——完成需要独立 auditor 进程的质证 + chair 裁决，blocking 闩锁在账本层，程序性回应无效。
4. **fail-closed**——轮次耗尽、对账缺失、复核缺失一律不放行；collect 把一切异常送进 attention 而不是吞掉。
5. **失败也是数据**——failed 必须带 fail_class；"跑崩"（failure_boundaries，drop_ratio ≥ 0.3）是一等方向信号，可催生新假设。
6. **模型身份可审计**——每次派发/每场 council 的 provider/model 与回退痕迹都在 `dispatches` 表里。
7. **编排只有一层**——worker 不得再派 worker（`LAB_NO_SPAWN`），方向决策全部留在 router。
