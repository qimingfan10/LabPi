# @earendil-works/pi-lab

Research experiment discipline for pi: experiment ledger, evidence-linked claims, completion gates, paired statistics, task pools, and router/worker orchestration.

## Router/worker orchestration (absorbed from dsh-superagent-prototype)

Two long-standing problems of multi-direction experiments — too many directions to manage, and data from different directions mixed together — are solved by four mechanisms:

1. **One worker process per direction**: `lab_worker_spawn` forks a headless pi process for an experiment line (independent session and directory), binds it to that line and locks ledger writes to it — cross-line writes are rejected at the interface layer, and the single writer keeps data from mixing.
2. **The router routes, it does not execute**: after spawning a worker the main session continues its own work; when the worker finishes it reports back into the ledger. `lab_worker_collect` collects the report together with the ledger delta across that line's lifetime, and the router decides on that basis whether to adopt, spawn again, or abandon.
3. **No built-in concurrency cap**: the number of simultaneously active workers is bounded by what the machine and the gateway can carry; when throttling is needed the caller passes maxWorkers explicitly.
4. **waitsForPerson**: a worker that needs a human decision or faces an unusable environment files an honest `failed` with the reason and waits for the router's ruling; fabricating data is forbidden.

The state card injects the active workers and the collection backlog every round; in interactive mode the `/workers` command shows the routing view. A worker may not spawn further workers (`LAB_NO_SPAWN`) — orchestration has exactly one layer.

## Governance: verification ladder, independent re-verification, irreversibility, and breaker

A research ledger fears two things most: the executor grading its own work, and failures being repeatedly retried until they are buried. Four mechanisms answer four lessons:

1. **Verification ladder, machines before models**: the evaluator script's own structured output (`RESULT_JSON`) → item-by-item comparison against the ledger (within tolerance) → paired significance testing → judgement. Whatever a machine can verify is never handed to an LLM to decide.
2. **Independent re-verification (the player does not referee)**: a successful `lab_eval_run_python` registers its reproduction command; `lab_verify_run` reruns the script and compares the rerun values against the ledger metrics. A discrepancy lands as `mismatch`, and that run cannot be marked complete before re-verification passes. A run with no reproduction command that wants to be marked complete must declare `evidence_class="manual"` and state the evidence source in the note; the ledger stamps it `unverified` permanently — a manual path is allowed to exist, but it is never allowed to masquerade as script evidence.
3. **The ledger cannot be overwritten**: writing a metric of the same name again requires a `revise_reason`, and the old value is kept as a historical version (`revision` + `superseded_by`); default queries see only the currently effective version.
4. **Breaker on consecutive failures**: three accumulated `failed` runs on one experiment line automatically set it to `paused`; registering new runs and spawning workers are both refused, and `lab_line_resume` must state what was investigated before the line resumes. The state card reports only items that need attention (paused lines, verification mismatches, workers awaiting collection, open claims); normal state is folded into one line.
5. **Execution lock**: only one process may write to an experiment line at a time. `registerRun` takes the line automatically (holder is the current process pid); re-entry from the same process renews the lease; another process is refused while an unexpired lock is held, and is told the holder and heartbeat time; after the process dies the lease (90 minutes by default) expires and the line can be taken over. The lock is released automatically when the run reaches a terminal state and no worker on the line is in progress; `forceReleaseLineLock` also allows manual cleanup. Cross-process parallelism therefore exists only across lines, never within one line.
6. **Activity log**: every ledger mutation writes an `activity` row: line creation/fork, run registration, status transitions, metric records and revisions, artifact mounts, claim insertion/deletion and adjudication, verification verdicts, worker birth/death, lock acquire/takeover/release, breaker trips. `lab_activity` queries by line, run or action type, for troubleshooting and for writing experiment records.
7. **Input snapshot and drift detection**: a successful `lab_eval_run_python` copies the evaluator script into `runs/<run_key>/snapshot/src/` and records the script sha256, data file hashes, Python environment fingerprint (interpreter + pip freeze hash) and git state (commit + uncommitted changes), with the manifest written to `snapshot/manifest.json`. Before re-verification the current script hash is compared against the registered value: a mismatch lands as `drift` (the code has moved on, reruns are not comparable) rather than being misjudged as fabricated data; when hashes match, the snapshot copy is preferred for the rerun. A drifted run cannot be marked complete, and both the state card and collect surface the condition.

## Core modules

| File | Responsibility |
| --- | --- |
| store.ts | Experiment ledger: lines, runs, metrics, artifacts, claims, workers, line_locks, councils, council_messages, activity (node:sqlite) |
| recall.ts | Metric trajectory retrieval and experiment-line cognitive summary |
| resilient.ts | Reliable LLM call foundation (liveness failover, three-way failure classification, audit) |
| stats.ts | Wilcoxon signed-rank (exact enumeration for n≤16), paired t, win/tie/loss |
| compare.ts | Experiment-line and per-scenario paired comparison, including direction checks against open claims |
| pool.ts | Task pool validation, bidirectional difficulty-band filtering, distribution statistics |
| eval.ts | Python evaluator script orchestration (isolated subprocess, hard timeout, interpreter probing) |
| verify.ts | Independent re-verification: rerun the evaluation command and compare the rerun results against the ledger metrics item by item; drift detection takes precedence over numeric comparison |
| snapshot.ts | Input snapshot: script copy, data/environment/git fingerprint manifest, for retrospection and drift determination |
| worker.ts | Router/worker process orchestration |
| council.ts | Group-chat review pure-function layer: open challenges, blocking latch, verdict gate (fail-closed) |
| jobs.ts | Controlled jobs: declared specs, coverage/aggregation/provenance reconciliation, completion gate (fail-closed) |
| instrument-proxy.ts | Local instrument proxy for controlled jobs: deny-by-default model allowlist, per-call JSONL audit, controlled env injection |

## Group-chat review (council)

The four tools `lab_council_open / post / read / verdict` support three roles — executor, auditor and chair — cross-examining each other around a single shared transcript: the executor truthfully reports on completion of the task brief, the auditor reads the ledger and artifacts read-only and challenges item by item (defects graded with `severity=blocking`), and the chair reads through the record and returns a verdict of approved or rejected. A blocking challenge is a lifetime latch within that council and must reach zero before `approved`; "constraint-qualified release" is refused at both the ledger layer and the tool layer. The run completion gate requires a council covering the run with status approved; rejected and expired are handled as fail-closed without exception.

## Controlled jobs (declared specs, instrument proxy, reconciliation gates)

A controlled run declares a job up front — populations, instruments, data, params and the aggregate — and that spec is the single source of experiment details. Instruments are catalog entries registered by the router and immutable on fingerprint drift, and every instrument call is served through a local proxy that denies undeclared models by default and appends one audit line per call (success, refusal or upstream failure) to `audit/instrument_calls.jsonl`. Completion of a controlled run is gated by three reconciliations: coverage of declared populations against the per-scenario artifact, aggregation recomputed from leaf scores against the ledger metric, and provenance re-counting the proxy's audit lines per declared role against the catalog models — any fail verdict blocks completion fail-closed. The exploratory tier stays unconstrained by jobs but is barred from comparisons and claims that reference controlled runs.

Whether the proxy's relay record is trusted is a project-level decision the mechanism cannot make on its own: the proxy runs on the same host and under the same account as the measured process, so no local component can attest that a response body originated upstream, and the reconciliation gates only count audit lines. A project records that decision in `docs/LAB_RULES.md` (for example declaring the LabPi-launched proxy trusted infrastructure under stated conditions); `labpi.mjs council` injects the file and its sha256 into the three role prompts and writes the hash into the council topic. The declaration changes which evidence auditors accept; it leaves the count-based reconciliation gates as they are, and numbers reported by the measured script still have to be recomputed from the ledger or the artifacts.

两侧审计的逐条配对是第四类对账。代理为每个请求生成的 `request_id` 把客户端审计行与代理审计行一一对应，逐条比较 HTTP 状态码、上游响应体 id、响应体 sha256 与上游响应头指纹；响应头指纹由代理与调用方按同一算法各自计算，剔除 `date` 与代理重写的头，其余头的名称与取值排序串接后取 sha256。客户端回执缺少指纹或指纹与代理不一致都判 fail。代理审计里 role 为 `probe` 的行由调度方经 `x-lab-probe` 头发出，role 由代理自行判定，不要求客户端配对，但必须观测到上游拒绝与 502 上游不可达两类探测；探测请求不进入最小调用数计数。调度方在受控作业启动代理后、执行脚本之前发出两次探测，独立于被测脚本。
