import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { basename } from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import {
	adjudicate,
	aggregationReconcile,
	auditEvaluator,
	blockingOutstanding,
	captureSnapshot,
	checkBrief,
	checkNovelty,
	collectLabWorker,
	collectSignals,
	compareLines,
	compareScenarios,
	computeNoiseFloor,
	coverageReconcile,
	experimentBrief,
	filterByDifficultyBand,
	gatherBriefContext,
	hypothesisContext,
	type JobSpecInput,
	jobCompletionGate,
	LabRegistry,
	outstandingIssues,
	poolStats,
	rankHypotheses,
	recallMetrics,
	renderBrief,
	renderJobSpec,
	renderTranscript,
	runPythonScript,
	runReconciliations,
	sha256File,
	spawnLabWorker,
	validatePoolRows,
	verifyRun,
	withInstrumentProxy,
	workerStatusView,
} from "@earendil-works/pi-lab";
import { type TSchema, Type } from "typebox";
import type { ToolDefinition } from "../extensions/types.ts";

/**
 * Built-in research-experiment tools: the lab ledger (experiment lines, runs, metrics,
 * artifacts, evidence-linked claims). The completion gate is enforced in
 * agent-session's beforeToolCall. Ledger lives under <cwd>/runs/.
 */

export const LAB_TOOL_NAMES = [
	"lab_create_line",
	"lab_fork_line",
	"lab_register_run",
	"lab_update_run",
	"lab_record_metric",
	"lab_query_runs",
	"lab_query_metrics",
	"lab_experiment_brief",
	"lab_record_scenario_scores",
	"lab_compare_lines",
	"lab_compare_runs",
	"lab_record_claim",
	"lab_list_claims",
	"lab_resolve_claim",
	"lab_pool_validate",
	"lab_pool_filter",
	"lab_pool_stats",
	"lab_eval_run_python",
	"lab_verify_run",
	"lab_line_resume",
	"lab_line_unlock",
	"lab_activity",
	"lab_worker_spawn",
	"lab_worker_status",
	"lab_worker_collect",
	"lab_hypothesis_signals",
	"lab_propose_hypothesis",
	"lab_list_hypotheses",
	"lab_rank_hypotheses",
	"lab_novelty_check",
	"lab_record_novelty",
	"lab_write_brief",
	"lab_answer_question",
	"lab_decide_hypothesis",
	"lab_noise_floor",
	"lab_audit_evaluator",
	"lab_council_open",
	"lab_council_post",
	"lab_council_read",
	"lab_council_verdict",
	"lab_catalog_register",
	"lab_catalog_list",
	"lab_evaluator_register",
	"lab_confirm_brief",
	"lab_job_declare",
	"lab_job_get",
	"lab_reconcile_run",
	"lab_job_close",
	"lab_update_hypothesis",
	"lab_record_failure_boundary",
	"lab_list_failure_boundaries",
	"lab_record_closure",
	"lab_register_paper_artifact",
	"lab_list_paper_artifacts",
	"lab_verify_paper_artifacts",
] as const;

/** 方向层路由专用工具：worker 进程只执行派发方向，不做方向选择 */
const ROUTER_ONLY_DIRECTIONS = new Set([
	"lab_hypothesis_signals",
	"lab_propose_hypothesis",
	"lab_rank_hypotheses",
	"lab_novelty_check",
	"lab_record_novelty",
	"lab_write_brief",
	"lab_answer_question",
	"lab_decide_hypothesis",
	"lab_noise_floor",
	"lab_audit_evaluator",
	// 方向元数据与论文侧对账同属 router：worker 只产生实验证据
	"lab_update_hypothesis",
	"lab_record_closure",
	"lab_register_paper_artifact",
	"lab_list_paper_artifacts",
	"lab_verify_paper_artifacts",
]);

let registry: LabRegistry | undefined;

export function getLabRegistry(cwd: string): LabRegistry {
	if (!registry) {
		// worktree 模式：worker 的 cwd 是隔离工作区，账本仍归主项目（LAB_RUNS_ROOT 指向主项目 runs/）
		const runsRoot = process.env.LAB_RUNS_ROOT ? resolve(process.env.LAB_RUNS_ROOT) : join(cwd, "runs");
		registry = new LabRegistry({ dbPath: join(runsRoot, "lab.db"), runsRoot });
	}
	return registry;
}

function text(result: string): AgentToolResult<undefined> {
	return { content: [{ type: "text", text: result }], details: undefined };
}

function json(result: unknown): AgentToolResult<undefined> {
	return text(JSON.stringify(result, null, 2));
}

type LabToolDef<T extends TSchema = TSchema> = ToolDefinition<T, undefined>;

function defineTool<T extends TSchema>(def: LabToolDef<T>): LabToolDef<T> {
	return def;
}

function claimConflicts(reg: LabRegistry, metric: string, lineA: string, lineB: string, meanDiff: number): string[] {
	const out: string[] = [];
	for (const claim of reg.listClaims({ status: "open" })) {
		if (!claim.check_json) continue;
		let check: { metric: string; lineA: string; lineB: string; direction: string };
		try {
			check = JSON.parse(claim.check_json) as typeof check;
		} catch {
			continue;
		}
		if (check.metric !== metric) continue;
		const samePair =
			(check.lineA === lineA && check.lineB === lineB) || (check.lineA === lineB && check.lineB === lineA);
		if (!samePair || meanDiff === 0) continue;
		const claimSaysABigger = check.direction === "A>B" ? check.lineA === lineA : check.lineA === lineB;
		const diffSaysABigger = meanDiff > 0;
		if (claimSaysABigger !== diffSaysABigger) {
			out.push(
				`This result conflicts with open claim C${claim.id} "${claim.statement}" (it asserts the opposite direction). If this data is trustworthy, resolve_claim C${claim.id} as refuted with evidence; if measurement conditions differ, say so.`,
			);
		}
	}
	return out;
}

/** Slash-command formatters (read-only ledger views). */
export function labCommandLines(reg: LabRegistry): string {
	const lines = reg.listLines();
	if (lines.length === 0) return "(ledger empty: no experiment lines yet)";
	return lines
		.map((l) => {
			const runs = reg.listRuns(l.id);
			const done = runs.filter((r) => r.status === "completed").length;
			const running = runs.filter((r) => r.status === "running").length;
			const stat = `${runs.length} run(s)${running ? `, ${running} running` : ""}${done ? `, ${done} completed` : ""}`;
			return `${l.id.padEnd(16)} ${l.status.padEnd(8)} ${stat}${l.parent_line ? `  fork<-${l.parent_line}` : ""}${l.title ? `  ${l.title}` : ""}`;
		})
		.join("\n");
}

export function labCommandRuns(reg: LabRegistry, lineId?: string): string {
	const runs = reg.listRuns(lineId);
	if (runs.length === 0) return "(no runs)";
	return runs
		.map(
			(r) =>
				`${r.run_key.padEnd(20)} ${r.status.padEnd(10)} ${(r.stage ?? "-").padEnd(6)} model=${r.model ?? "-"} endpoint=${r.endpoint ?? "-"}${r.fail_class ? ` fail=${r.fail_class}` : ""}`,
		)
		.join("\n");
}

export function labCommandClaims(reg: LabRegistry, status?: string): string {
	const claims = reg.listClaims({ status });
	if (claims.length === 0) return "(no matching claims)";
	return claims
		.map((cl) => {
			const ev = cl.evidence ? `  evidence: ${cl.evidence}` : "";
			const note = cl.verdict_note ? `  note: ${cl.verdict_note}` : "";
			return `C${cl.id} [${cl.status}] ${cl.statement}${ev}${note}`;
		})
		.join("\n");
}

/** 从比较或引用参数里解析出的 run 引用中，找出 exploratory（非 controlled）的 run_key */
function exploratoryRunRefs(reg: LabRegistry, candidates: unknown[]): string[] {
	const out = new Set<string>();
	for (const item of candidates) {
		const key =
			typeof item === "string"
				? item
				: typeof item === "object" && item !== null && typeof (item as { run_key?: unknown }).run_key === "string"
					? (item as { run_key: string }).run_key
					: undefined;
		if (!key) continue;
		const run = reg.getRun(key);
		if (run && run.tier !== "controlled") out.add(key);
	}
	return [...out];
}

const EXPLORATORY_EXCLUSION =
	"exploratory run 是探索数据，禁止进入线级比较与判断引用；升级为 controlled 需声明作业重跑。";

/**
 * Completion gate, enforced in agent-session's beforeToolCall ahead of the extension runner:
 * a run cannot be marked completed without any recorded metric — conclusions must carry
 * evidence, and results can only be recorded onto existing runs.
 */
export function labBeforeToolCheck(
	cwd: string,
	toolName: string,
	args: unknown,
): { block: true; reason: string } | undefined {
	const a = (args ?? {}) as {
		run_key?: string;
		status?: string;
		line_id?: string;
		name?: string;
		revise_reason?: string;
		evidence_class?: string;
		note?: string;
		hypothesis_id?: string;
		line_a?: string;
		line_b?: string;
		run_a?: string;
		run_b?: string;
		evidence?: unknown;
	};
	// 线绑定：worker 进程只能写自己绑定的实验线（单一写入者）
	const boundLine = process.env.LAB_LINE_ID;
	if (boundLine) {
		if (toolName === "lab_register_run" && a.line_id !== undefined && a.line_id !== boundLine) {
			return {
				block: true,
				reason: `本进程是绑定实验线「${boundLine}」的 worker：禁止把 run 登记到其他线（${a.line_id}）。这是单一写入者约束，保证各方向数据不混杂。`,
			};
		}
		if (toolName === "lab_fork_line" || toolName === "lab_worker_spawn" || toolName === "lab_line_unlock") {
			return {
				block: true,
				reason: "worker 进程不做路由操作（分叉实验线、派生 worker 与强制释放线锁由 router 会话执行）。",
			};
		}
		if (ROUTER_ONLY_DIRECTIONS.has(toolName)) {
			return {
				block: true,
				reason: `方向层操作（${toolName}）由 router 会话执行：worker 只执行派发的方向。假设的提议、排序、新颖性判定与验收决定都在 router 侧，账本只接受 run 级写入。`,
			};
		}
	}
	// 角色门禁：LAB_ROLE 声明本进程角色（executor/auditor/chair），各角色只做分内的事。
	// 审计员只读证据并质证，主持人只裁决，执行者不自行给出裁决。
	const role = process.env.LAB_ROLE;
	if (role) {
		const DENY: Record<string, string[]> = {
			auditor: [
				"lab_register_run",
				"lab_record_metric",
				"lab_record_scenario_scores",
				"lab_update_run",
				"lab_eval_run_python",
				"lab_verify_run",
				"lab_council_verdict",
				"lab_fork_line",
				"lab_worker_spawn",
				"lab_line_unlock",
			],
			chair: [
				"lab_register_run",
				"lab_record_metric",
				"lab_record_scenario_scores",
				"lab_update_run",
				"lab_eval_run_python",
				"lab_verify_run",
				"lab_council_post",
				"lab_fork_line",
				"lab_worker_spawn",
				"lab_line_unlock",
			],
			executor: ["lab_council_verdict", "lab_line_unlock"],
		};
			const denied = DENY[role];
			if (denied?.includes(toolName)) {
				return {
					block: true,
					reason: `本进程角色为 ${role}：禁止调用 ${toolName}。审计员只读证据并质证，主持人只裁决，执行者不自行给出裁决。`,
				};
			}
		}
		// council 独立性门禁：发言与裁决只认进程身份。
		// council 由 skill 的 council 子命令驱动：executor/auditor/chair 三个角色进程由驱动注入
		// LAB_ROLE 拉起；绑定线的执行者会话（dispatch 派发，无 LAB_ROLE）无权自建质证或盖章。
		const councilRole = process.env.LAB_ROLE;
		if (
			!councilRole &&
			(toolName === "lab_council_open" || toolName === "lab_council_post" || toolName === "lab_council_verdict")
		) {
			return {
				block: true,
				reason:
					"council 由派发方驱动召集：executor/auditor/chair 三个角色进程由 council 子命令注入 LAB_ROLE 拉起，绑定线的执行者会话无权自建质证、代角色发言或给出裁决。完成门禁要求的是独立质证后的 approved，自盖章不算数；请等待 council 驱动流程（labpi.mjs council --run）。",
			};
		}
		if (toolName === "lab_council_verdict" && councilRole && councilRole !== "chair") {
			return {
				block: true,
				reason: `lab_council_verdict 是主持人专属：当前进程角色为 ${councilRole}，裁决由 chair 进程给出。`,
			};
		}
		if (toolName === "lab_council_open" && process.env.LAB_LINE_ID) {
			return {
				block: true,
				reason:
					"绑定实验线的进程不自建质证：council 由派发方在无绑定的会话里经 council 子命令召集（角色进程无需 lab_council_open，驱动开好场后用 lab_council_read/post 参与）。",
			};
		}
		// 目录 router 专属：仪器与数据目录由 router 会话维护，执行者只按 catalog_id 引用，不自备仪器
	if (toolName === "lab_catalog_register" && process.env.LAB_ROLE) {
		return {
			block: true,
			reason:
				"目录由 router 会话维护（lab_catalog_register）：执行者只引用 catalog_id，不自备仪器与数据。需要新条目时在报告里说明，由 router 登记后再声明作业。",
		};
	}
	// evaluator 注册同属 router：执行者不得自建评测器记录来给自己出审计报告
	if (toolName === "lab_evaluator_register" && process.env.LAB_ROLE) {
		return {
			block: true,
			reason:
				"评测器由 router 会话注册（lab_evaluator_register）：执行者引用 evaluator_id，不自建审计对象。需要注册时在报告里说明，由 router 处理。",
		};
	}
	// 任务书确认属发起者动作，由 router 会话代为落账；执行者不得给自己的任务书补签字
	if (toolName === "lab_confirm_brief" && process.env.LAB_ROLE) {
		return {
			block: true,
			reason:
				"任务书确认是发起者动作（lab_confirm_brief）：执行者不得确认自己的任务书。需要确认时由发起者答复、router 会话落账。",
		};
	}
	// 派发绑定假设：dispatch --hypothesis 派发的 run 必须挂在该假设下，防止方向与证据脱钩
	const boundHypothesis = process.env.LAB_HYPOTHESIS_ID;
	if (boundHypothesis && toolName === "lab_register_run") {
		if (!a.hypothesis_id || a.hypothesis_id !== boundHypothesis) {
			return {
				block: true,
				reason: `本次派发绑定假设 ${boundHypothesis}：lab_register_run 必须携带 hypothesis_id="${boundHypothesis}"。假设与 run 的关联是证据可追溯的前提，脱钩的 run 不计入任何方向的验收。`,
			};
		}
		const hyp = getLabRegistry(cwd).getHypothesis(a.hypothesis_id);
		if (!hyp) {
			return { block: true, reason: `假设不存在: ${a.hypothesis_id}。先用 lab_list_hypotheses 核对。` };
		}
		if (hyp.status !== "queued" && hyp.status !== "running") {
			return {
				block: true,
				reason: `假设 ${hyp.id} 状态为 ${hyp.status}，只有 queued 或 running 的假设可登记 run；终态假设的证据链已关闭，另立新假设。`,
			};
		}
		// MVP 闸门（机制层兜底）：controlled 派发前必须先有一条 verified 的 exploratory 雏形。
		// 豁免走闸门问题（mvp_probe，lab_answer_question 留痕），不在执行层绕过。
		const effectiveTier = process.env.LAB_TIER ?? "controlled";
		if (effectiveTier === "controlled" && !getLabRegistry(cwd).hasMvpProbe(hyp.id)) {
			const exempt = getLabRegistry(cwd)
				.listQuestions({ hypothesisId: hyp.id })
				.some((q) => q.field === "mvp_probe" && (q.status === "answered" || q.status === "defaulted"));
			if (!exempt) {
				return {
					block: true,
					reason: `假设 ${hyp.id} 尚无 verified 的 exploratory MVP probe（最小核心雏形）。先用 LAB_TIER=exploratory 跑一条雏形并通过 lab_verify_run，或在提问闸门回答 mvp_probe 豁免后再派 controlled。`,
				};
			}
		}
	}
	// 熔断：连续失败的线暂停登记，必须显式恢复
	if ((toolName === "lab_register_run" || toolName === "lab_worker_spawn") && a.line_id) {
		const line = getLabRegistry(cwd).getLine(a.line_id);
		if (line?.status === "paused") {
			return {
				block: true,
				reason: `实验线「${a.line_id}」已熔断暂停（${line.paused_reason ?? "连续失败"}）。先排查失败原因，再用 lab_line_resume 显式恢复；绕过熔断继续跑只会重复烧时间。`,
			};
		}
	}
	if (toolName === "lab_update_run" && a.status === "completed" && a.run_key) {
		const run = getLabRegistry(cwd).getRun(a.run_key);
		if (!run) {
			return { block: true, reason: `Run ${a.run_key} does not exist; cannot mark completed.` };
		}
		// 复核门：指标被独立复核证伪的 run 不能标完成
		if (run.verification === "mismatch") {
			return {
				block: true,
				reason: `Run ${a.run_key} 的指标未通过独立复核（${run.verification_note}）。「看起来对」不等于「真的对」——先修正或重新评测（lab_verify_run 重跑复核），账本里没有可信证据的 run 不能标完成。`,
			};
		}
		// 漂移闸：评测代码已不是登记时那一版，复核不可比
		if (run.verification === "drift") {
			return {
				block: true,
				reason: `Run ${a.run_key} 的评测代码已漂移（${run.verification_note}）。快照副本在 runs/${a.run_key}/snapshot/，先用它确认当时的行为，或恢复脚本后再 lab_verify_run；代码漂移时完成标记会把不可比的结果固化成可信数据。`,
			};
		}
		// 裁决硬门禁：run 完成前必须经过 council 质证并通过裁决（fail-closed）。
		// 没有裁决、被拒绝或轮次耗尽的 run 一律不能标 completed——「说过完成了」本身不是证据。
		const councils = getLabRegistry(cwd).listCouncils({ runKey: a.run_key });
		const approvedCouncil = councils.filter((c) => c.status === "approved").at(-1);
		if (!approvedCouncil) {
			const existing = councils.at(-1);
			const detail = existing ? `council ${existing.id} 当前状态为 ${existing.status}` : "尚未召集 council";
			return {
				block: true,
				reason: `Run ${a.run_key} 未通过群聊评审裁决（${detail}）。run 完成前必须先用 lab_council_open 召集 council 质证，由 chair 裁决 approved；没有裁决、被拒绝（rejected）或轮次耗尽（expired）的 run 一律不能标 completed——「说过完成了」本身不是证据。`,
			};
		}
		// 裁决场必须包含 auditor 质证发言。chair 身份已由 lab_council_verdict 专属门禁保证
		// （LAB_ROLE!=="chair" 一律拒绝，无 LAB_ROLE 一律拒绝），approved 状态本身即证明 chair
		// 进程已给出裁决；且驱动流程中 chair 只写 councils 行裁决、不写 council_messages，
		// 所以独立质证的核心证据只有 auditor 行（role 钉死进程身份，auditor 行只能来自驱动拉起的 auditor 进程）。
		const transcript = getLabRegistry(cwd).councilTranscript(approvedCouncil.id);
		const roles = new Set(transcript.map((m) => m.role));
		if (!roles.has("auditor")) {
			return {
				block: true,
				reason: `Run ${a.run_key} 的 approved 场次（${approvedCouncil.id}）缺少 auditor 质证发言：场次内角色为 ${[...roles].join("/") || "（无发言）"}。单进程自审的 approved 无效——请经 council 子命令由驱动召集独立角色重开。`,
			};
		}
		// 受控完成对账门禁：controlled run 完成前三类对账（coverage/aggregation/provenance）
		// 必须全部 pass，fail-closed 由 jobCompletionGate 给出缺口明细
		if (run.tier === "controlled") {
			const gate = jobCompletionGate(getLabRegistry(cwd), a.run_key);
			if (gate) return gate;
		}
		const metrics = getLabRegistry(cwd).listMetrics({ runKey: a.run_key });
		if (metrics.length === 0) {
			return {
				block: true,
				reason:
					"Completion gate: this run has no recorded metrics, so it cannot be marked completed — conclusions must carry evidence. Record results first with lab_record_metric or lab_record_scenario_scores; if the experiment truly produced nothing, use status=failed with a fail_class and an explanation instead.",
			};
		}
		// 验收阶梯：登记了复现命令的 run，未复核不得标完成（机器能验的环节先验）
		if (run.eval_spec && run.verification !== "verified") {
			return {
				block: true,
				reason: `Run ${a.run_key} 已登记评测复现命令，但尚未独立复核。先调用 lab_verify_run（重跑并与账本比对），通过后才能标完成；执行者不能自证。`,
			};
		}
		// 手工证据：没有复现命令时必须显式声明来源，并且说明写在 note 里
		if (!run.eval_spec && a.evidence_class !== "manual") {
			return {
				block: true,
				reason: `Run ${a.run_key} 没有登记评测复现命令，无法独立复核。如果指标来自脚本，用 lab_eval_run_python 跑一次并 lab_verify_run；如果确实是手工分析（人工核对、离线推导、外部数据），用 evidence_class="manual" 并写明证据来源，该 run 会以 unverified 记录在账本里。`,
			};
		}
		if (!run.eval_spec && a.evidence_class === "manual" && !a.note?.trim()) {
			return {
				block: true,
				reason:
					"声明 evidence_class=manual 时必须在 note 里写明证据来源（哪个文件、哪次人工核对、什么外部数据），否则无来源指标会混进账本。",
			};
		}
	}
	// 受控评测前置：controlled run 必须先声明受控作业，评测才可执行（与 eval 工具内的分支同一语义）
	if (toolName === "lab_eval_run_python" && a.run_key) {
		const run = getLabRegistry(cwd).getRun(a.run_key);
		if (run?.tier === "controlled" && !getLabRegistry(cwd).getJobByRun(a.run_key)) {
			return {
				block: true,
				reason: `controlled run ${a.run_key} 尚未声明受控作业：先 lab_job_declare 声明作业（总体成员、仪器、参数、聚合方式），再执行评测。`,
			};
		}
	}
	// exploratory 隔离：探索数据禁止进入线级比较、run 级配对与判断引用
	if (toolName === "lab_compare_lines" && (a.line_a || a.line_b)) {
		const reg = getLabRegistry(cwd);
		const bad = exploratoryRunRefs(reg, [
			...(a.line_a ? reg.listRuns(a.line_a).map((r) => r.run_key) : []),
			...(a.line_b ? reg.listRuns(a.line_b).map((r) => r.run_key) : []),
		]);
		if (bad.length > 0) {
			return { block: true, reason: `线中含 exploratory run（${bad.join(", ")}）。${EXPLORATORY_EXCLUSION}` };
		}
	}
	if (toolName === "lab_compare_runs" && (a.run_a || a.run_b)) {
		const bad = exploratoryRunRefs(getLabRegistry(cwd), [a.run_a, a.run_b]);
		if (bad.length > 0) {
			return { block: true, reason: `配对涉及 exploratory run（${bad.join(", ")}）。${EXPLORATORY_EXCLUSION}` };
		}
	}
	if (toolName === "lab_record_claim" && Array.isArray(a.evidence)) {
		const bad = exploratoryRunRefs(getLabRegistry(cwd), a.evidence);
		if (bad.length > 0) {
			return {
				block: true,
				reason: `claim evidence 引用了 exploratory run（${bad.join(", ")}）。${EXPLORATORY_EXCLUSION}`,
			};
		}
	}
	if (
		(toolName === "lab_record_metric" || toolName === "lab_record_scenario_scores") &&
		a.run_key &&
		!getLabRegistry(cwd).getRun(a.run_key)
	) {
		return {
			block: true,
			reason: `Run ${a.run_key} does not exist. Register the experiment with lab_register_run first; results can only be recorded onto existing runs.`,
		};
	}
	// 账本不可覆盖：同名指标重复写入必须给出修订理由
	if (toolName === "lab_record_metric" && a.run_key && a.name && !a.revise_reason) {
		const existing = getLabRegistry(cwd).listMetrics({ runKey: a.run_key, name: a.name });
		if (existing.length > 0) {
			return {
				block: true,
				reason: `指标 ${a.name} 已记录（值 ${existing[0].value}）。账本条目不可覆盖——如需更正请提供 revise_reason 说明原因，旧值将保留为历史版本。`,
			};
		}
	}
	return undefined;
}

/**
 * State card, injected before every LLM call via the transformContext chain.
 * Anomaly-first, in the same spirit as "人只处理异常": blocks that need a decision
 * come first; healthy facts collapse into one quiet line. Regenerated each turn, so
 * it survives context compaction by construction. Returns undefined on an empty ledger.
 */
export function buildLabStateCard(cwd: string): string | undefined {
	const reg = getLabRegistry(cwd);
	const lines = reg.listLines();
	if (lines.length === 0) return undefined;

	const running = reg.listRuns().filter((r) => r.status === "running");
	const open = reg.listClaims({ status: "open" });
	const workers = reg.listWorkers();
	const runningW = workers.filter((w) => w.status === "running");
	const awaiting = workers.filter((w) => w.status !== "running");
	const paused = lines.filter((l) => l.status === "paused");
	const mismatched = reg.listRuns().filter((r) => r.verification === "mismatch");
	const drifting = reg.listRuns().filter((r) => r.verification === "drift");
	const nearBreaker = lines.filter((l) => l.status !== "paused" && Number(l.consecutive_failures ?? 0) >= 2);
	const openCouncils = reg.listCouncils({ status: "open" });
	const blockedCouncils = reg.listCouncils().filter((c) => c.status === "rejected" || c.status === "expired");
	// 受控作业：未声明作业的 running 受控 run 与对账 fail 的作业
	const controlledNoJob = reg
		.listRuns()
		.filter((r) => r.tier === "controlled" && r.status === "running" && !reg.getJobByRun(r.run_key));
	const reconFails = reg
		.listJobs()
		.map((job) => ({ job, fails: reg.latestReconciliations(job.id).filter((x) => x.status !== "pass") }))
		.filter(({ fails }) => fails.length > 0);

	const attention: string[] = [];
	for (const l of paused)
		attention.push(`line ${l.id} 已熔断：${l.paused_reason ?? "连续失败"} → 排查后 lab_line_resume`);
	for (const l of nearBreaker)
		attention.push(`line ${l.id} 连续失败 ${Number(l.consecutive_failures)} 次（再失败即熔断）→ 先确认环境与端点`);
	for (const r of mismatched)
		attention.push(`run ${r.run_key} 指标未通过独立复核：${r.verification_note ?? ""} → 修正后 lab_verify_run`);
	for (const r of drifting)
		attention.push(
			`run ${r.run_key} 评测代码已漂移：${r.verification_note ?? ""} → 用 snapshot/ 副本确认，或恢复脚本后复核`,
		);
	if (awaiting.length > 0)
		attention.push(
			`${awaiting.length} 个 worker 已结束待收取：${awaiting.map((w) => `W${w.id}`).join(", ")} → lab_worker_collect`,
		);
	for (const cl of open) attention.push(`未决判断 C${cl.id}：${cl.statement}（引用前先验证）`);
	for (const c of openCouncils)
		attention.push(
			`council ${c.id} 待质证${c.run_key ? `（run ${c.run_key}）` : ""}：${c.topic}（round ${c.round}/${c.max_rounds}，未决质疑 ${outstandingIssues(reg, c.id).length}，其中 blocking ${blockingOutstanding(reg, c.id).length}）→ 补齐证据后由 chair 用 lab_council_verdict 裁决`,
		);
	for (const r of controlledNoJob)
		attention.push(`受控 run ${r.run_key} 未声明作业 → lab_job_declare 声明（总体成员、仪器、参数、聚合方式）`);
	for (const { job, fails } of reconFails)
		attention.push(
			`作业 ${job.id}（run ${job.run_key}）对账 fail：${fails.map((f) => `${f.kind}（${f.note ?? ""}）`).join("；")} → 修复后 lab_reconcile_run 重算`,
		);

	// 方向层：只在 router 会话展示待决假设与闸门问题
	const directions: string[] = [];
	if (!process.env.LAB_LINE_ID) {
		const queued = reg.listHypotheses({ status: "queued" }).slice(0, 3);
		const proposed = reg.listHypotheses({ status: "proposed" }).length;
		const openQ = reg.listQuestions({ status: "open" }).length;
		if (queued.length > 0) {
			directions.push(
				`Queued directions: ${queued
					.map(
						(h) =>
							`${h.id} "${h.statement.slice(0, 60)}" line=${h.line_id ?? "-"} rank=${h.rank_score != null ? Number(h.rank_score).toFixed(2) : "-"}`,
					)
					.join(" | ")}`,
			);
		}
		if (proposed > 0) directions.push(`${proposed} direction(s) awaiting novelty check → lab_novelty_check`);
		if (openQ > 0) directions.push(`${openQ} open gate question(s) → lab_answer_question`);
	}

	const parts = ["[Lab state card · injected by the harness every turn, no need to repeat it]"];
	const lastLine = lines.at(-1);
	if (lastLine) parts.push(`Current line: ${lastLine.id} (${lines.length} lines total)`);
	parts.push(attention.length ? `Attention:\n${attention.map((x) => `- ${x}`).join("\n")}` : "Attention: none");
	if (blockedCouncils.length > 0 || reconFails.length > 0) {
		const blockedItems = [
			...blockedCouncils.map(
				(c) =>
					`- council ${c.id}${c.run_key ? `（run ${c.run_key}）` : ""} ${c.status}：${c.verdict_note ?? c.topic} → 修复后重新 lab_council_open 召集评审`,
			),
			...reconFails.map(
				({ job, fails }) =>
					`- 作业 ${job.id}（run ${job.run_key}）对账未过：${fails
						.map((f) => `${f.kind}（${f.note ?? ""}）`)
						.join("；")} → 修复后 lab_reconcile_run 重算，再标完成`,
			),
		];
		parts.push(`完成被拦:\n${blockedItems.join("\n")}`);
	}
	if (directions.length > 0) parts.push(`Directions:\n${directions.map((x) => `- ${x}`).join("\n")}`);
	parts.push(
		`Background: ${running.length} running run(s)${running.length ? ` (${running.map((r) => r.run_key).join(", ")})` : ""}, ` +
			`${runningW.length} running worker(s)${runningW.length ? ` (${runningW.map((w) => `W${w.id}@${w.line_id}`).join(", ")})` : ""}`,
	);
	return parts.join("\n");
}

export function createLabToolDefinitions(cwd: string): LabToolDef[] {
	const reg = () => getLabRegistry(cwd);
	const runsDir = () => join(cwd, "runs");

	return [
		defineTool({
			name: "lab_create_line",
			label: "Create experiment line",
			description: "Create an experiment line (top-level container for a research thread). Runs belong to lines.",
			parameters: Type.Object({
				id: Type.String({ description: "Line id, slug form, e.g. baseline" }),
				title: Type.Optional(Type.String()),
				note: Type.Optional(Type.String()),
			}),
			async execute(_id, params) {
				const line = reg().createLine(params.id, { title: params.title, note: params.note });
				return json(line);
			},
		}),
		defineTool({
			name: "lab_fork_line",
			label: "Fork experiment line",
			description:
				"Fork a new experiment line from an existing line or run, inheriting configuration and metric history. Use for parallel research threads.",
			parameters: Type.Object({
				new_id: Type.String({ description: "New line id" }),
				from_line: Type.Optional(Type.String()),
				from_run: Type.Optional(Type.String({ description: "run_key; either this or from_line" })),
				note: Type.Optional(Type.String({ description: "Why the fork exists and what differs" })),
			}),
			async execute(_id, params) {
				if (!params.from_line && !params.from_run) {
					return text("Error: provide from_line or from_run");
				}
				const { line, inheritedRuns } = reg().forkLine(
					params.new_id,
					{ lineId: params.from_line, runKey: params.from_run },
					params.note,
				);
				return json({ line, inheritedRuns });
			},
		}),
		defineTool({
			name: "lab_register_run",
			label: "Register experiment run",
			description:
				"Register an experiment run: creates the runs/<run_key>/ artifact directory (config.json, logs, results) and records a config fingerprint. Required before recording any results.",
			parameters: Type.Object({
				line_id: Type.String(),
				title: Type.Optional(Type.String()),
				stage: Type.Optional(Type.String({ description: "eval, train, screen, ..." })),
				model: Type.Optional(Type.String({ description: "Model under test" })),
				endpoint: Type.Optional(Type.String({ description: "Judge or serving endpoint name" })),
				config: Type.Optional(
					Type.Unknown({ description: "Experiment config object (hyperparams, judge settings, pool version)" }),
				),
				note: Type.Optional(Type.String()),
				hypothesis_id: Type.Optional(
					Type.String({
						description: "Binding hypothesis id (H-0001); required when dispatched with --hypothesis",
					}),
				),
			}),
			promptSnippet:
				"lab_register_run: register an experiment run in the ledger (do this before running any evaluation)",
			promptGuidelines: [
				"Register every experiment with lab_register_run before running it; record results with lab_record_metric or lab_record_scenario_scores; never claim results without ledger evidence.",
				"When dispatched with --hypothesis, pass hypothesis_id so the run's evidence is attributable to that direction.",
			],
			async execute(_id, params) {
				const run = reg().registerRun({
					lineId: params.line_id,
					title: params.title,
					stage: params.stage,
					model: params.model,
					endpoint: params.endpoint,
					config: params.config,
					note: params.note,
					hypothesisId: params.hypothesis_id,
				});
				return json(run);
			},
		}),
		defineTool({
			name: "lab_update_run",
			label: "Update run status",
			description:
				"Update run status. Failures must carry a fail_class: infra_error (endpoint/environment), format_violation (malformed output), semantic_fail (semantically wrong). Silent failures are forbidden. Completing a run requires evidence: script-backed runs must pass lab_verify_run first; manual runs must declare evidence_class=manual with a note naming the source.",
			parameters: Type.Object({
				run_key: Type.String(),
				status: Type.Optional(
					Type.Union([
						Type.Literal("running"),
						Type.Literal("completed"),
						Type.Literal("failed"),
						Type.Literal("cancelled"),
					]),
				),
				fail_class: Type.Optional(
					Type.Union([
						Type.Literal("infra_error"),
						Type.Literal("format_violation"),
						Type.Literal("semantic_fail"),
					]),
				),
				evidence_class: Type.Optional(
					Type.Union([Type.Literal("script_verified"), Type.Literal("manual")], {
						description: "manual only when no reproducible script exists; note must name the evidence source",
					}),
				),
				note: Type.Optional(Type.String()),
			}),
			async execute(_id, params) {
				const before = reg().getRun(params.run_key);
				const run = reg().updateRun(params.run_key, {
					status: params.status,
					failClass: params.fail_class,
					note: params.note,
				});
				// 手工证据的 run 以 unverified 入账：允许完成，但账本永久标明没有脚本复核
				if (params.status === "completed" && params.evidence_class === "manual" && before && !before.eval_spec) {
					reg().setVerification(
						params.run_key,
						"unverified",
						`手工证据（未独立复核）：${params.note ?? "未说明来源"}`,
					);
				}
				const updated = reg().getRun(params.run_key)!;
				// 软提示：run 绑定假设且假设未判定时，提醒走判定而不是让假设悬空
				if (params.status === "completed" && updated.hypothesis_id) {
					const hyp = reg().getHypothesis(updated.hypothesis_id);
					if (hyp && (hyp.status === "queued" || hyp.status === "running")) {
						return json({
							...updated,
							_reminder: `run 已绑定假设 ${hyp.id}（状态 ${hyp.status}）：用 lab_decide_hypothesis 依据本 run 判定，或继续追加 run 直至达到停止条件 ${hyp.kill_after ?? 3}。`,
						});
					}
				}
				return json(updated);
			},
		}),
		defineTool({
			name: "lab_record_metric",
			label: "Record metric",
			description:
				"Record a metric value for a run with stage and measurement context. Metrics enter the experiment memory and carry endpoint/model conditions. Ledger entries are append-only: re-recording an existing metric requires revise_reason; the old value is kept as history.",
			parameters: Type.Object({
				run_key: Type.String(),
				name: Type.String({ description: "Metric name, e.g. weakness_total" }),
				value: Type.Number(),
				stage: Type.Optional(Type.String()),
				context: Type.Optional(Type.String({ description: "Units and measurement conditions" })),
				revise_reason: Type.Optional(
					Type.String({ description: "Required only when correcting an already-recorded metric" }),
				),
			}),
			promptSnippet: "lab_record_metric: record an experiment metric into the ledger",
			async execute(_id, params) {
				const metric = reg().recordMetric(params.run_key, params.name, params.value, {
					stage: params.stage,
					context: params.context,
					reviseReason: params.revise_reason,
				});
				const history = reg().metricHistory(params.run_key, params.name);
				return json({
					metric,
					revision: metric.revision ?? 1,
					note:
						history.length > 1
							? `第 ${metric.revision} 版；历史版本共 ${history.length} 条（可 metricHistory 查询）`
							: undefined,
				});
			},
		}),
		defineTool({
			name: "lab_query_runs",
			label: "Query runs",
			description: "List runs, optionally filtered by experiment line.",
			parameters: Type.Object({
				line_id: Type.Optional(Type.String()),
			}),
			async execute(_id, params) {
				return json(reg().listRuns(params.line_id));
			},
		}),
		defineTool({
			name: "lab_query_metrics",
			label: "Query metrics",
			description:
				"Search the experiment memory for metric trajectories filtered by line, metric name, stage, or run. Results carry model and endpoint conditions.",
			parameters: Type.Object({
				line_id: Type.Optional(Type.String()),
				name: Type.Optional(Type.String()),
				stage: Type.Optional(Type.String()),
				run_key: Type.Optional(Type.String()),
			}),
			async execute(_id, params) {
				return text(
					recallMetrics(reg(), {
						lineId: params.line_id,
						name: params.name,
						stage: params.stage,
						runKey: params.run_key,
					}),
				);
			},
		}),
		defineTool({
			name: "lab_experiment_brief",
			label: "Experiment brief",
			description:
				"Rebuild full awareness of an experiment line: runs, metric trajectories, fork relations, open items. Use when resuming work on a line.",
			parameters: Type.Object({
				line_id: Type.String(),
			}),
			promptSnippet: "lab_experiment_brief: rebuild awareness of an experiment line",
			async execute(_id, params) {
				return text(experimentBrief(reg(), params.line_id));
			},
		}),
		defineTool({
			name: "lab_record_scenario_scores",
			label: "Record scenario scores",
			description:
				"Write per-scenario scores to the run's results/per_scenario.json artifact and record the aggregate metric. Paired significance tests depend on this artifact.",
			parameters: Type.Object({
				run_key: Type.String(),
				metric_name: Type.String({ description: "Aggregate metric name, e.g. weakness_total" }),
				scores: Type.Array(Type.Object({ scenario_id: Type.String(), score: Type.Number() })),
				context: Type.Optional(Type.String()),
				revise_reason: Type.Optional(
					Type.String({ description: "Required only when correcting an already-recorded aggregate metric" }),
				),
			}),
			async execute(_id, params) {
				reg().attachJsonArtifact(params.run_key, "results/per_scenario.json", params.scores);
				const values = params.scores.map((s) => s.score);
				const mean = values.reduce((a, b) => a + b, 0) / values.length;
				const metric = reg().recordMetric(params.run_key, params.metric_name, mean, {
					stage: "eval",
					context: params.context,
					reviseReason: params.revise_reason,
				});
				// 受控作业自动对账：叶子登记即重算 coverage 与 aggregation 并落账；
				// fail 不阻断登记，由完成门禁统一拦截
				const run = reg().getRun(params.run_key);
				const job = run ? reg().getJobByRun(params.run_key) : undefined;
				let reconciliation: unknown;
				if (run?.tier === "controlled" && job) {
					const coverage = coverageReconcile(reg(), job);
					const aggregation = aggregationReconcile(reg(), job);
					for (const r of [coverage, aggregation]) {
						reg().addReconciliation({
							jobId: job.id,
							runKey: job.run_key,
							kind: r.kind,
							status: r.status,
							expected: r.expected,
							actual: r.actual,
							note: r.note,
						});
					}
					reconciliation = {
						job: job.id,
						coverage: { status: coverage.status, note: coverage.note },
						aggregation: { status: aggregation.status, note: aggregation.note },
					};
				}
				return json({ artifact: "results/per_scenario.json", n: values.length, metric, reconciliation });
			},
		}),
		defineTool({
			name: "lab_compare_lines",
			label: "Compare experiment lines",
			description:
				"Compare two experiment lines: run/metric trajectory side-by-side plus paired tests on shared metrics. Metrics measured under different endpoints are never mixed; results are automatically checked against open claims.",
			parameters: Type.Object({
				line_a: Type.String(),
				line_b: Type.String(),
			}),
			async execute(_id, params) {
				const cmp = compareLines(reg(), params.line_a, params.line_b);
				const conflicts = cmp.metricComparisons.flatMap((mc) =>
					claimConflicts(reg(), mc.metric.split("@")[0], params.line_a, params.line_b, mc.test.meanDiff),
				);
				return json({ ...cmp, claimConflicts: conflicts });
			},
		}),
		defineTool({
			name: "lab_compare_runs",
			label: "Paired scenario test",
			description:
				"Read the per-scenario score artifacts of two runs, pair by scenario_id, run Wilcoxon signed-rank and paired t tests. Automatically checked against open claims.",
			parameters: Type.Object({
				run_a: Type.String(),
				run_b: Type.String(),
			}),
			async execute(_id, params) {
				const cmp = compareScenarios(reg(), params.run_a, params.run_b);
				const runA = reg().getRun(params.run_a);
				const runB = reg().getRun(params.run_b);
				const conflicts =
					runA && runB
						? claimConflicts(reg(), "weakness_total", runA.line_id, runB.line_id, cmp.test.meanDiff)
						: [];
				return json({
					n: cmp.n,
					meanDiff: cmp.test.meanDiff,
					win: cmp.test.win,
					tie: cmp.test.tie,
					loss: cmp.test.loss,
					wilcoxon: cmp.test.wilcoxon,
					pairedT: cmp.test.pairedT,
					claimConflicts: conflicts,
				});
			},
		}),
		defineTool({
			name: "lab_record_claim",
			label: "Record research claim",
			description:
				"Register a research claim with evidence references (run keys, artifact paths, other claim ids). Claims enter the state card; optionally attach a structured direction check so comparisons auto-verify it. Refuted claims must no longer be cited as fact.",
			parameters: Type.Object({
				statement: Type.String({ description: "The claim in one sentence" }),
				line_id: Type.Optional(Type.String()),
				evidence: Type.Optional(Type.Array(Type.String())),
				check: Type.Optional(
					Type.Object({
						metric: Type.String(),
						line_a: Type.String(),
						line_b: Type.String(),
						direction: Type.Union([Type.Literal("A>B"), Type.Literal("B>A")]),
					}),
				),
			}),
			promptSnippet:
				"lab_record_claim: register a research claim with evidence (claims are auto-checked against future comparisons)",
			promptGuidelines: [
				"Research claims must be registered with lab_record_claim and carry evidence; a claim contradicted by later comparisons must be resolved (refuted) before it can be dropped, and refuted claims must not be cited as fact.",
			],
			async execute(_id, params) {
				const claim = reg().addClaim({
					statement: params.statement,
					lineId: params.line_id,
					evidence: params.evidence,
					check: params.check
						? {
								metric: params.check.metric,
								lineA: params.check.line_a,
								lineB: params.check.line_b,
								direction: params.check.direction,
							}
						: undefined,
				});
				return json({
					claim: `C${claim.id}`,
					status: claim.status,
					note: "Claim is on the state card from now on; comparisons auto-verify direction when check is set",
				});
			},
		}),
		defineTool({
			name: "lab_list_claims",
			label: "List claims",
			description: "List research claims and their status (open / supported / refuted).",
			parameters: Type.Object({
				status: Type.Optional(
					Type.Union([Type.Literal("open"), Type.Literal("supported"), Type.Literal("refuted")]),
				),
				line_id: Type.Optional(Type.String()),
			}),
			async execute(_id, params) {
				const claims = reg().listClaims({ status: params.status, lineId: params.line_id });
				if (claims.length === 0) return text("(no matching claims)");
				return text(
					claims
						.map((cl) => {
							const ev = cl.evidence ? `  evidence: ${cl.evidence}` : "";
							const note = cl.verdict_note ? `  note: ${cl.verdict_note}` : "";
							return `C${cl.id} [${cl.status}] ${cl.statement}${ev}${note}`;
						})
						.join("\n"),
				);
			},
		}),
		defineTool({
			name: "lab_resolve_claim",
			label: "Resolve claim",
			description:
				"Settle a claim against new evidence: supported or refuted. A refuted claim loses its license to be cited as fact.",
			parameters: Type.Object({
				id: Type.Number({ description: "Claim number without the C prefix" }),
				verdict: Type.Union([Type.Literal("supported"), Type.Literal("refuted")]),
				note: Type.Optional(Type.String({ description: "Basis for the verdict" })),
			}),
			async execute(_id, params) {
				return json(reg().resolveClaim(params.id, params.verdict, params.note));
			},
		}),
		defineTool({
			name: "lab_pool_validate",
			label: "Validate task pool",
			description:
				"Validate a task-pool jsonl against the schema (scenario required, rubrics and difficulty metadata shape).",
			parameters: Type.Object({
				path: Type.String({ description: "Task pool jsonl path" }),
			}),
			async execute(_id, params) {
				return json(validatePoolRows(join(cwd, params.path)));
			},
		}),
		defineTool({
			name: "lab_pool_filter",
			label: "Difficulty band filter",
			description:
				"Filter a task pool by measured pass rate: keep tasks within [keep_min, keep_max], dropping both all-pass and all-fail tasks.",
			parameters: Type.Object({
				path: Type.String(),
				out_path: Type.String({ description: "Output jsonl path" }),
				keep_min: Type.Number(),
				keep_max: Type.Number(),
			}),
			async execute(_id, params) {
				const { readFileSync, writeFileSync } = await import("node:fs");
				const rows = JSON.parse(
					readFileSync(join(cwd, params.path), "utf-8"),
				) as import("@earendil-works/pi-lab").PoolRow[];
				const kept = filterByDifficultyBand(rows, params.keep_min, params.keep_max);
				writeFileSync(join(cwd, params.out_path), kept.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf-8");
				return json({ input: rows.length, kept: kept.length, out: params.out_path });
			},
		}),
		defineTool({
			name: "lab_pool_stats",
			label: "Task pool stats",
			description: "Difficulty distribution and dimension coverage of a task pool.",
			parameters: Type.Object({
				path: Type.String(),
			}),
			async execute(_id, params) {
				return json(poolStats(join(cwd, params.path)));
			},
		}),
		defineTool({
			name: "lab_eval_run_python",
			label: "Run evaluation script",
			description:
				"Run a Python evaluation script as a separate process with a hard timeout; stdout is archived under the run's logs/. On success the script is copied into the run's snapshot/ with data, environment and git fingerprints, so later code edits can be told apart from real results. Timeouts and crashes are classified infra_error.",
			parameters: Type.Object({
				run_key: Type.String(),
				script: Type.String({ description: "Python script path (relative to project root)" }),
				args: Type.Optional(Type.Array(Type.String())),
				timeout_sec: Type.Optional(Type.Number({ description: "Hard timeout seconds, default 1800" })),
				tolerance: Type.Optional(
					Type.Number({ description: "Tolerance for later lab_verify_run comparison; default 1e-6" }),
				),
				data_paths: Type.Optional(
					Type.Array(Type.String(), {
						description: "Data files the script reads; hashed into the snapshot so later swaps are detectable",
					}),
				),
				probes: Type.Optional(
					Type.Array(
						Type.Object({
							script: Type.String({ description: "Deliberately broken eval-script variant (project-relative path)" }),
							args: Type.Optional(Type.Array(Type.String())),
						}),
						{
							description:
								"Fault probes for evaluator auditing: variants that must produce different RESULT_JSON than the reference. Stored in eval_spec so lab_audit_evaluator can report a miss rate.",
						},
					),
				),
			}),
			async execute(_id, params) {
				// 受控分支：controlled run 必须已声明作业；整个执行 + 快照 + 对账流程
				// 包在 withInstrumentProxy 里，作业声明的仪器经本地代理调用并落审计
				const run0 = reg().getRun(params.run_key);
				if (run0?.tier === "controlled") {
					const job0 = reg().getJobByRun(params.run_key);
					if (!job0) {
						return json({
							ok: false,
							failClass: "format_violation",
							reason:
								"controlled 等级的 run 必须先 lab_job_declare 声明作业（总体成员、仪器、参数、聚合方式），才能执行评测。",
						});
					}
					return await withInstrumentProxy(reg(), params.run_key, async (jobEnv) => {
						const result = await runPythonScript(params.script, params.args ?? [], {
							timeoutMs: (params.timeout_sec ?? 1800) * 1000,
							logDir: join(runsDir(), params.run_key, "logs"),
							cwd,
							env: jobEnv,
						});
						if (!result.ok) {
							return json({
								ok: false,
								failClass: "infra_error",
								reason: result.reason,
								exitCode: result.exitCode,
								log: result.logRelPath,
								stderrTail: result.stderr.slice(-500),
							});
						}
						// 登记复现命令：独立复核据此重跑，执行者不能自证
						reg().setRunEvalSpec(params.run_key, {
							script: params.script,
							args: params.args ?? [],
							timeoutSec: params.timeout_sec ?? 1800,
							tolerance: params.tolerance,
							probes: params.probes,
						});
						// 输入快照：脚本副本 + 数据/环境/git 指纹，供日后回溯与漂移检测
						let snapshotInfo: { script_hash: string; captured_at: string; path: string } | undefined;
						try {
							const manifest = captureSnapshot({
								project: cwd,
								script: params.script,
								runDir: join(runsDir(), params.run_key),
								dataPaths: params.data_paths,
							});
							reg().setSnapshotMeta(params.run_key, manifest.script.sha256, manifest.captured_at);
							reg().attachArtifact(params.run_key, "snapshot/manifest.json", "snapshot");
							snapshotInfo = {
								script_hash: manifest.script.sha256.slice(0, 12),
								captured_at: manifest.captured_at,
								path: `snapshot/${manifest.script.copy}`,
							};
						} catch (err) {
							// 快照失败不阻断实验，但必须显式记录
							reg().attachJsonArtifact(
								params.run_key,
								"snapshot/error.json",
								{ error: (err as Error).message, at: new Date().toISOString() },
								"snapshot",
							);
						}
						reg().attachArtifact(params.run_key, result.logRelPath, "log");
						// 代理落了仪器调用审计时把 JSONL 登记为工件：provenance 对账与 council 质证共用同一份事实
						if (existsSync(join(runsDir(), params.run_key, "audit", "instrument_calls.jsonl"))) {
							reg().attachArtifact(params.run_key, "audit/instrument_calls.jsonl", "audit");
						}
						// 执行成功即跑一轮三类对账并落账：叶子未登记时多为 fail 属预期，
						// 完成门禁只看每个 kind 的最新判定，补齐后重跑即可
						const recon = runReconciliations(reg(), job0);
						return json({
							ok: true,
							exitCode: result.exitCode,
							log: result.logRelPath,
							stdoutTail: result.stdout.slice(-1500),
							snapshot: snapshotInfo,
							recon: {
								pass: recon.pass,
								failed: recon.failed,
								results: recon.results.map((r) => ({ kind: r.kind, status: r.status, note: r.note })),
							},
							note: "评测命令已登记，脚本已快照；可用 lab_verify_run 做独立复核（用快照副本重跑并比对账本指标）。此轮对账 fail 属预期（叶子尚未登记），补齐后 lab_reconcile_run 重算。",
						});
					});
				}
				const result = await runPythonScript(params.script, params.args ?? [], {
					timeoutMs: (params.timeout_sec ?? 1800) * 1000,
					logDir: join(runsDir(), params.run_key, "logs"),
					cwd,
				});
				if (result.ok) {
					// 登记复现命令：独立复核据此重跑，执行者不能自证
					reg().setRunEvalSpec(params.run_key, {
						script: params.script,
						args: params.args ?? [],
						timeoutSec: params.timeout_sec ?? 1800,
						tolerance: params.tolerance,
						probes: params.probes,
					});
					// 输入快照：脚本副本 + 数据/环境/git 指纹，供日后回溯与漂移检测
					let snapshotInfo: { script_hash: string; captured_at: string; path: string } | undefined;
					try {
						const manifest = captureSnapshot({
							project: cwd,
							script: params.script,
							runDir: join(runsDir(), params.run_key),
							dataPaths: params.data_paths,
						});
						reg().setSnapshotMeta(params.run_key, manifest.script.sha256, manifest.captured_at);
						reg().attachArtifact(params.run_key, "snapshot/manifest.json", "snapshot");
						snapshotInfo = {
							script_hash: manifest.script.sha256.slice(0, 12),
							captured_at: manifest.captured_at,
							path: `snapshot/${manifest.script.copy}`,
						};
					} catch (err) {
						// 快照失败不阻断实验，但必须显式记录
						reg().attachJsonArtifact(
							params.run_key,
							"snapshot/error.json",
							{ error: (err as Error).message, at: new Date().toISOString() },
							"snapshot",
						);
					}
					reg().attachArtifact(params.run_key, result.logRelPath, "log");
					return json({
						ok: true,
						exitCode: result.exitCode,
						log: result.logRelPath,
						stdoutTail: result.stdout.slice(-1500),
						snapshot: snapshotInfo,
						note: "评测命令已登记，脚本已快照；可用 lab_verify_run 做独立复核（用快照副本重跑并比对账本指标）。",
					});
				}
				return json({
					ok: false,
					failClass: "infra_error",
					reason: result.reason,
					exitCode: result.exitCode,
					log: result.logRelPath,
					stderrTail: result.stderr.slice(-500),
				});
			},
		}),
		defineTool({
			name: "lab_verify_run",
			label: "Independent verification",
			description:
				"Independent verification (the executor does not verify itself): re-run the run's registered evaluation command and compare the script's own RESULT_JSON output against the ledger metrics. Any mismatch marks the run as failed verification and blocks completion.",
			parameters: Type.Object({
				run_key: Type.String(),
				tolerance: Type.Optional(
					Type.Number({ description: "Absolute tolerance, default from eval spec or 1e-6" }),
				),
			}),
			promptGuidelines: [
				"Before citing a run's numbers as evidence, run lab_verify_run: the evaluator re-executes the script and compares against the ledger instead of trusting the reported values.",
			],
			async execute(_id, params) {
				const result = await verifyRun(reg(), cwd, params.run_key, { tolerance: params.tolerance });
				return json(result);
			},
		}),
		defineTool({
			name: "lab_line_resume",
			label: "Resume paused line",
			description:
				"Resume a line that was paused by the failure breaker (3 consecutive failed runs). Requires an explicit reason: state what was investigated or fixed first.",
			parameters: Type.Object({
				line_id: Type.String(),
				note: Type.String({ description: "What was investigated or fixed before resuming" }),
			}),
			async execute(_id, params) {
				return json(reg().resumeLine(params.line_id, params.note));
			},
		}),
		defineTool({
			name: "lab_line_unlock",
			label: "Force release stale line lock",
			description:
				"Force-release a line lock whose holder process was confirmed dead (check the pid outside this tool first). The lease would otherwise keep the line blocked until the 90-minute TTL expires. Router-side operation; requires a note stating how the holder was confirmed dead.",
			parameters: Type.Object({
				line_id: Type.String(),
				note: Type.String({ description: "How the holder process was confirmed dead, e.g. tasklist output" }),
			}),
			async execute(_id, params) {
				return json(reg().forceReleaseLineLock(params.line_id, params.note));
			},
		}),
		defineTool({
			name: "lab_activity",
			label: "Query activity log",
			description:
				"Unified audit trail of every ledger mutation: line/run/claim/worker changes, metric revisions, verifications, lock acquire/release and breaker trips, each with actor and timestamp. Use it to reconstruct what happened to a run or line.",
			parameters: Type.Object({
				line_id: Type.Optional(Type.String()),
				run_key: Type.Optional(Type.String()),
				action: Type.Optional(Type.String({ description: "Filter, e.g. run.status or metric.revise" })),
				limit: Type.Optional(Type.Number({ description: "Default 50, max 500" })),
			}),
			async execute(_id, params) {
				const rows = reg().listActivity({
					lineId: params.line_id,
					runKey: params.run_key,
					action: params.action,
					limit: params.limit,
				});
				if (rows.length === 0) return text("(no matching activity)");
				return json(rows);
			},
		}),
		defineTool({
			name: "lab_worker_spawn",
			label: "Spawn direction worker",
			description:
				"Spawn a headless pi worker process bound to one experiment line to execute one direction autonomously (own session, own directory, ledger writes locked to that line). The router spawns and collects; it does not execute. No built-in concurrency cap: parallel lines are bounded by machine and gateway capacity, not by the harness.",
			parameters: Type.Object({
				line_id: Type.String({ description: "Experiment line the worker is bound to" }),
				task: Type.String({ description: "Direction task: what the worker should try and record" }),
				max_workers: Type.Optional(
					Type.Number({ description: "Optional caller-side cap; omitted means unlimited" }),
				),
				timeout_min: Type.Optional(Type.Number({ description: "Hard timeout minutes, default 60" })),
			}),
			promptGuidelines: [
				"Multi-direction experiments: spawn one lab_worker_spawn per direction bound to its own forked line, keep working on router-side tasks, then lab_worker_collect each worker and compare directions with lab_compare_lines.",
			],
			async execute(_id, params) {
				const result = spawnLabWorker({
					registry: reg(),
					cwd,
					lineId: params.line_id,
					task: params.task,
					maxWorkers: params.max_workers,
					timeoutMs: (params.timeout_min ?? 60) * 60_000,
				});
				return json({
					worker: `W${result.workerId}`,
					pid: result.pid,
					note: "worker 已后台启动（独立会话与目录，账本写入锁定该线）。继续 router 侧工作，稍后用 lab_worker_status 查看、lab_worker_collect 收取报告与账本增量。",
				});
			},
		}),
		defineTool({
			name: "lab_worker_status",
			label: "Worker status view",
			description: "Router view of all worker processes: status, bound line, task, and latest report line.",
			parameters: Type.Object({}),
			async execute(_id) {
				return text(workerStatusView(reg()));
			},
		}),
		defineTool({
			name: "lab_worker_collect",
			label: "Collect worker report",
			description:
				"Collect a finished worker: its report plus the ledger delta of its bound line (new runs, metrics, claims created during its lifetime). Idempotent; use this to decide adopt / respawn / abandon.",
			parameters: Type.Object({
				worker_id: Type.Number({ description: "Worker number without the W prefix" }),
			}),
			async execute(_id, params) {
				return json(collectLabWorker(reg(), params.worker_id));
			},
		}),

		// ---------- 方向层：提议 → 检索 → 排序 → 闸门 → 判定 ----------

		defineTool({
			name: "lab_hypothesis_signals",
			label: "Extract direction signals",
			description:
				"Extract computable signals from the ledger for direction proposal: open-claim conflicts with measured direction, unexplained residual variance, cross-line config differences, evaluator saturation. Each signal carries kind, line, evidence refs and a summary; turn them into hypotheses with lab_propose_hypothesis.",
			parameters: Type.Object({
				max_per_kind: Type.Optional(Type.Number({ description: "Max signals per kind (default 5)" })),
			}),
			promptGuidelines: [
				"Propose directions from ledger facts, not free association: start from lab_hypothesis_signals, and reference the signal via provenance/provenance_ref so every hypothesis is traceable.",
			],
			async execute(_id, params) {
				const signals = collectSignals(reg(), { maxPerKind: params.max_per_kind });
				return json({
					count: signals.length,
					signals,
					note:
						signals.length > 0
							? "把信号转成假设时：statement 一句话、prediction 写明指标与最小变化、discriminator 写明哪个观测能区分备择解释。"
							: "账本尚无可计算信号：先积累 run 与指标，或直接以 provenance=human 提议。",
				});
			},
		}),
		defineTool({
			name: "lab_propose_hypothesis",
			label: "Propose hypothesis",
			description:
				"Register a research hypothesis as a first-class ledger object. Requires statement, prediction (which metric changes by how much), discriminator (which observation separates this hypothesis from alternatives) and provenance. Starts as 'proposed'; it becomes dispatchable ('queued') only after a novelty check passes and the question gate accepts the brief.",
			parameters: Type.Object({
				statement: Type.String({ description: "One-sentence falsifiable claim" }),
				prediction: Type.String({ description: "If true, metric M changes by at least delta" }),
				discriminator: Type.String({
					description: "Which observation distinguishes this hypothesis from alternatives",
				}),
				provenance: Type.Union([
					Type.Literal("claim_conflict"),
					Type.Literal("residual"),
					Type.Literal("cross_line"),
					Type.Literal("saturation"),
					Type.Literal("fault_probe"),
					Type.Literal("human"),
				]),
				provenance_ref: Type.Optional(Type.String({ description: "Signal ref: C3, run_key, metric or line" })),
				line_id: Type.Optional(
					Type.String({ description: "Target experiment line (bind now or before dispatch)" }),
				),
				parent_run: Type.Optional(Type.String()),
				parent_hypothesis: Type.Optional(Type.String()),
				prior: Type.Optional(Type.Number({ description: "Subjective confidence 0-1, ranking input only" })),
				expected_gain: Type.Optional(
					Type.Number({ description: "Expected minimal effect; compared against 2x noise floor" }),
				),
				eval_ref: Type.Optional(
					Type.String({ description: "Evaluation script path (lab_eval_run_python registered)" }),
				),
				anchor_ref: Type.Optional(Type.String({ description: "Anchor id (AN-000) the signal is judged against" })),
				held_out_spec: Type.Optional(Type.String({ description: "Held-out validation plan" })),
				budget_cap: Type.Optional(Type.Number()),
				kill_after: Type.Optional(Type.Number({ description: "Runs without gain before killing (default 3)" })),
				mvp_spec: Type.Optional(
					Type.String({ description: "≤40 行最小核心雏形：脚本引用 + 判定标准（controlled 派发前必须验证）" }),
				),
				broken_assumption: Type.Optional(
					Type.String({ description: "打破了什么旧假设（AI 提议必填，防 A+B+C 拼接）" }),
				),
				core_contract: Type.Optional(
					Type.String({ description: "核心公式与张量契约：输入输出 shape" }),
				),
				accel_trick: Type.Optional(Type.String({ description: "工程降维/加速巧思" })),
				ablation_window: Type.Optional(Type.String({ description: "关键消融敏感区间" })),
				failure_boundary: Type.Optional(Type.String({ description: "已知真实失败边界（与下一篇工作的接口）" })),
				closure_required: Type.Optional(
					Type.Boolean({ description: "true = supported 判定必须四维闭环齐备（退化/理论/复现/真机）" }),
				),
			}),
			promptGuidelines: [
				"propose 之后先 lab_novelty_check + lab_record_novelty，再 lab_write_brief 出任务书；prior 与 expected_gain 只参与排序，不作为证据引用。",
			],
			async execute(_id, params) {
				const h = reg().addHypothesis({
					statement: params.statement,
					prediction: params.prediction,
					discriminator: params.discriminator,
					provenance: params.provenance,
					provenanceRef: params.provenance_ref,
					lineId: params.line_id,
					parentRun: params.parent_run,
					parentHypothesis: params.parent_hypothesis,
					prior: params.prior,
					expectedGain: params.expected_gain,
					evalRef: params.eval_ref,
					anchorRef: params.anchor_ref,
					heldOutSpec: params.held_out_spec,
					budgetCap: params.budget_cap,
					killAfter: params.kill_after,
					mvpSpec: params.mvp_spec,
					brokenAssumption: params.broken_assumption,
					coreContract: params.core_contract,
					accelTrick: params.accel_trick,
					ablationWindow: params.ablation_window,
					failureBoundary: params.failure_boundary,
					closureRequired: params.closure_required,
				});
				return json({
					...h,
					_next: "lab_novelty_check（判断是否已被做过）→ lab_record_novelty → lab_write_brief",
				});
			},
		}),
		defineTool({
			name: "lab_list_hypotheses",
			label: "List hypotheses",
			description: "List hypotheses with status, rank and provenance. Use to review the direction portfolio.",
			parameters: Type.Object({
				status: Type.Optional(
					Type.String({ description: "proposed|queued|running|supported|refuted|killed|stale" }),
				),
				line_id: Type.Optional(Type.String()),
				limit: Type.Optional(Type.Number()),
			}),
			async execute(_id, params) {
				const rows = reg().listHypotheses({ status: params.status, lineId: params.line_id, limit: params.limit });
				if (rows.length === 0) return text("(no matching hypotheses)");
				return text(
					[
						"id\tstatus\trank\tline\tprovenance\tstatement",
						...rows.map(
							(h) =>
								`${h.id}\t${h.status}\t${h.rank_score != null ? Number(h.rank_score).toFixed(3) : "-"}\t${h.line_id ?? "-"}\t${h.provenance}\t${h.statement.slice(0, 80)}`,
						),
					].join("\n"),
				);
			},
		}),
		defineTool({
			name: "lab_rank_hypotheses",
			label: "Rank hypotheses",
			description:
				"Compute and persist ranking for all non-terminal hypotheses: line quality quantile x unexplored branch x anchor strength x novelty x learnability. All components are written to the ledger for post-hoc audit; scores influence execution order only, never count as evidence.",
			parameters: Type.Object({
				line_id: Type.Optional(Type.String()),
			}),
			promptGuidelines: ["每轮派发前重算排序；rank_score 只决定先做哪个，不进入证据链。"],
			async execute(_id, params) {
				const ranked = rankHypotheses(reg(), { lineId: params.line_id });
				if (ranked.length === 0) return text("(no non-terminal hypotheses to rank)");
				return text(
					[
						"id\tscore\tq\tchildren\tanchor\tnovelty\tlearn\tnoise-defaulted\tstatement",
						...ranked.map(
							({ hypothesis: h, components: c }) =>
								`${h.id}\t${c.score.toFixed(3)}\t${c.q.toFixed(2)}\t${c.children}\t${c.anchorStrength.toFixed(2)}\t${c.noveltyFactor.toFixed(2)}\t${c.learnability.toFixed(2)}\t${c.noiseDefaulted ? "yes" : "no"}\t${h.statement.slice(0, 60)}`,
						),
					].join("\n"),
				);
			},
		}),
		defineTool({
			name: "lab_novelty_check",
			label: "Novelty search",
			description:
				"Search related work for a hypothesis via papers.cool (arXiv recall) and OpenAlex (citations, journals), with a 30-day per-query cache. Returns candidates only; the verdict is decided in this session: read the candidates and answer whether the same mechanism has been done in the same setting.",
			parameters: Type.Object({
				hypothesis_id: Type.String(),
			}),
			promptGuidelines: [
				"检索结果只给候选：逐条回答三个固定问题——是否同一机制、是否同一数据与场景、差异点是什么，然后 lab_record_novelty 入账。",
			],
			async execute(_id, params) {
				const result = await checkNovelty(reg(), params.hypothesis_id);
				return json({
					...result,
					_instruction:
						"对前 5 条候选逐条回答：同一机制？同一场景？差异点？之后用 lab_record_novelty 记录 verdict（novel|adjacent|duplicate|insufficient）与证据。",
				});
			},
		}),
		defineTool({
			name: "lab_record_novelty",
			label: "Record novelty verdict",
			description:
				"Record the novelty verdict for a hypothesis with evidence. 'duplicate' kills the hypothesis immediately; 'insufficient' requires a better query before the hypothesis can proceed.",
			parameters: Type.Object({
				hypothesis_id: Type.String(),
				verdict: Type.Union([
					Type.Literal("novel"),
					Type.Literal("adjacent"),
					Type.Literal("duplicate"),
					Type.Literal("insufficient"),
				]),
				evidence: Type.Optional(
					Type.Array(
						Type.Object({
							source: Type.String(),
							id: Type.String(),
							title: Type.String(),
							year: Type.Optional(Type.Number()),
							citations: Type.Optional(Type.Number()),
							url: Type.Optional(Type.String()),
							reason: Type.Optional(
								Type.String({ description: "Same mechanism? Same setting? Key difference?" }),
							),
						}),
					),
				),
				checked_by: Type.Optional(Type.String({ description: "Model or person who judged" })),
				// 能力缺口矩阵一行：上游假设 vs 下游真实需求，谁覆盖了，缺口强度
				gap: Type.Optional(
					Type.Object({
						upstream: Type.Optional(Type.String({ description: "该方向依赖的输入/前提假设" })),
						downstream: Type.Optional(Type.String({ description: "下游真实环境/部署需求" })),
						covered_by: Type.Optional(Type.String({ description: "现有工作中覆盖该缺口的最近条目（或 none）" })),
						strength: Type.Optional(Type.Number({ description: "缺口强度 0..1；0.5 为缺省" })),
					}),
				),
			}),
			promptGuidelines: [
				"verdict 必须基于 lab_novelty_check 的候选证据；duplicate 会终止假设，引用具体论文说明理由。",
			],
			async execute(_id, params) {
				const row = reg().addNoveltyCheck({
					hypothesisId: params.hypothesis_id,
					query: params.evidence?.length ? `${params.evidence.length} evidence item(s)` : "manual",
					sources: params.evidence?.map((e) => e.source),
					verdict: params.verdict,
					evidenceIds: params.evidence,
					gap: params.gap,
					checkedBy: params.checked_by,
				});
				if (params.verdict === "duplicate") {
					const killed = reg().decideHypothesis(params.hypothesis_id, "killed", {
						note: `新颖性判定 duplicate：${params.evidence?.[0]?.title ?? "见证据"}`,
					});
					return json({ check: row, hypothesis: killed, _note: "重复工作，假设已终止" });
				}
				return json({
					check: row,
					_next:
						params.verdict === "insufficient"
							? "换更精确的检索词重查（lab_novelty_check）"
							: "lab_write_brief 出任务书",
				});
			},
		}),
		defineTool({
			name: "lab_write_brief",
			label: "Write brief via question gate",
			description:
				"Question gate + brief rendering. Checks the hypothesis for must-answer fields (eval_ref, anchor_ref, held_out_spec, line binding); missing ones block. Questions with safe defaults (min effect = 2x noise floor, budget = line median) are recorded and defaulted. On pass, renders the six-section brief to briefs/<H-id>.md and queues the hypothesis for dispatch.",
			parameters: Type.Object({
				hypothesis_id: Type.String(),
				tier: Type.Optional(
					Type.String({ description: "controlled|exploratory；MVP 闸门只对 controlled 提问（默认 controlled）" }),
				),
			}),
			promptGuidelines: [
				"闸门缺项时把问题带回给发起者并等待回答（lab_answer_question），不要代答；带默认答案的问题超时可默认放行。",
			],
			async execute(_id, params) {
				const h = reg().getHypothesis(params.hypothesis_id);
				if (!h) return text(`Error: hypothesis ${params.hypothesis_id} does not exist`);
				const ctx = gatherBriefContext(reg(), h, { tier: params.tier ?? "controlled" });
				const check = checkBrief(h, ctx);
				if (!check.pass) {
					for (const q of check.questions) {
						const existing = reg()
							.listQuestions({ hypothesisId: h.id, status: "open" })
							.find((row) => row.field === q.field);
						if (!existing)
							reg().addQuestion({
								hypothesisId: h.id,
								field: q.field,
								question: q.question,
								defaultAnswer: q.defaultAnswer,
							});
					}
					return json({
						pass: false,
						missing: check.missing,
						questions: check.questions,
						notes: check.notes,
						_next: "补齐必答字段（lab_update run 无关：假设字段由 lab_propose_hypothesis 更正时重新提议或直接补 eval_ref 等）",
					});
				}
				const brief = renderBrief(h, ctx);
				const briefsDir = join(cwd, "briefs");
				mkdirSync(briefsDir, { recursive: true });
				const path = join(briefsDir, `${h.id}.md`);
				writeFileSync(path, brief, "utf-8");
				const queued = reg().updateHypothesis(h.id, { status: "queued" });
				return json({
					pass: true,
					path,
					hypothesis: queued,
					defaulted: check.questions,
					_next: "labpi.mjs dispatch --hypothesis " + h.id,
				});
			},
		}),
		defineTool({
			name: "lab_update_hypothesis",
			label: "Update hypothesis metadata",
			description:
				"Update direction-layer metadata on a hypothesis: MVP spec, the five innovation elements (broken assumption, core contract, accel trick, ablation window, failure boundary), closure requirement, plus eval/anchor/held-out/budget fields. Status transitions are NOT done here (lab_write_brief / lab_decide_hypothesis own those).",
			parameters: Type.Object({
				hypothesis_id: Type.String(),
				mvp_spec: Type.Optional(Type.String()),
				broken_assumption: Type.Optional(Type.String()),
				core_contract: Type.Optional(Type.String()),
				accel_trick: Type.Optional(Type.String()),
				ablation_window: Type.Optional(Type.String()),
				failure_boundary: Type.Optional(Type.String()),
				closure_required: Type.Optional(
					Type.Boolean({ description: "true = supported 判定必须四维闭环齐备" }),
				),
				line_id: Type.Optional(Type.String()),
				eval_ref: Type.Optional(Type.String()),
				anchor_ref: Type.Optional(Type.String()),
				held_out_spec: Type.Optional(Type.String()),
				budget_cap: Type.Optional(Type.Number()),
				kill_after: Type.Optional(Type.Number()),
				expected_gain: Type.Optional(Type.Number()),
			}),
			promptGuidelines: ["只改元数据；状态流转走 lab_write_brief / lab_decide_hypothesis。"],
			async execute(_id, params) {
				const { hypothesis_id, closure_required, ...rest } = params;
				const patch: Record<string, unknown> = {};
				const map: Record<string, string> = {
					mvp_spec: "mvpSpec",
					broken_assumption: "brokenAssumption",
					core_contract: "coreContract",
					accel_trick: "accelTrick",
					ablation_window: "ablationWindow",
					failure_boundary: "failureBoundary",
					line_id: "lineId",
					eval_ref: "evalRef",
					anchor_ref: "anchorRef",
					held_out_spec: "heldOutSpec",
					budget_cap: "budgetCap",
					kill_after: "killAfter",
					expected_gain: "expectedGain",
				};
				for (const [k, v] of Object.entries(rest)) {
					if (v !== undefined && map[k]) patch[map[k]] = v;
				}
				if (closure_required !== undefined) patch.closureRequired = closure_required;
				const row = reg().updateHypothesis(hypothesis_id, patch);
				return json(row);
			},
		}),
		defineTool({
			name: "lab_record_failure_boundary",
			label: "Record failure boundary",
			description:
				"Record a stress/degradation observation where the core metric dropped sharply (跑崩). These become fault_probe direction signals: unexplained failure boundaries are candidate research problems. The run must already exist; the drop ratio is computed from baseline/stressed when omitted.",
			parameters: Type.Object({
				run_key: Type.String(),
				condition: Type.String({ description: "退化/压力条件：去模块X、噪声σ、分布偏移、极端输入…" }),
				metric: Type.Optional(Type.String({ description: "受影响的核心指标" })),
				baseline: Type.Optional(Type.Number({ description: "正常条件下的指标值" })),
				stressed: Type.Optional(Type.Number({ description: "该条件下的指标值" })),
				drop_ratio: Type.Optional(Type.Number({ description: "缺省由 (baseline-stressed)/baseline 计算" })),
				note: Type.Optional(Type.String()),
			}),
			promptGuidelines: [
				"复现/实验跑到崩时如实登记边界，不要只记录成功；drop_ratio ≥ 0.3 的边界会进入方向信号，是 idea 的原料。",
			],
			async execute(_id, params) {
				const boundLine = process.env.LAB_LINE_ID;
				if (boundLine) {
					const run = reg().getRun(params.run_key);
					if (run && run.line_id !== boundLine) {
						return text(`Error: run ${params.run_key} 属于线 ${run.line_id}，与本次派发绑定的线 ${boundLine} 不一致`);
					}
				}
				const row = reg().recordFailureBoundary({
					runKey: params.run_key,
					condition: params.condition,
					metric: params.metric,
					baseline: params.baseline,
					stressed: params.stressed,
					dropRatio: params.drop_ratio,
					note: params.note,
				});
				return json({ ...row, _next: "drop_ratio ≥ 0.3 时该边界会出现在 lab_hypothesis_signals 的 fault_probe 信号里" });
			},
		}),
		defineTool({
			name: "lab_list_failure_boundaries",
			label: "List failure boundaries",
			description: "List recorded failure boundaries (optionally filtered by line / hypothesis / run).",
			parameters: Type.Object({
				line_id: Type.Optional(Type.String()),
				hypothesis_id: Type.Optional(Type.String()),
				run_key: Type.Optional(Type.String()),
				limit: Type.Optional(Type.Number()),
			}),
			async execute(_id, params) {
				const rows = reg().listFailureBoundaries({
					lineId: params.line_id,
					hypothesisId: params.hypothesis_id,
					runKey: params.run_key,
					limit: params.limit,
				});
				if (rows.length === 0) return text("(no failure boundaries recorded)");
				return text(
					[
						"id\trun\tcondition\tmetric\tbaseline\tstressed\tdrop_ratio",
						...rows.map(
							(b) =>
								`FB${b.id}\t${b.run_key}\t${b.condition.slice(0, 60)}\t${b.metric ?? "-"}\t${b.baseline ?? "-"}\t${b.stressed ?? "-"}\t${b.drop_ratio != null ? `${(b.drop_ratio * 100).toFixed(1)}%` : "-"}`,
						),
					].join("\n"),
				);
			},
		}),
		defineTool({
			name: "lab_record_closure",
			label: "Record four-dimension closure",
			description:
				"Record evidence for the four-dimension closure of a hypothesis: degradation (退化输入自恃性), theory (理论收敛与复杂度), repro (一键开源复现), physical (大规模真机/物理实证). Each dimension carries evidence refs (run keys / artifact paths) or a note. Required before lab_decide_hypothesis returns supported when closure_required=1.",
			parameters: Type.Object({
				hypothesis_id: Type.String(),
				dimension: Type.Union([
					Type.Literal("degradation"),
					Type.Literal("theory"),
					Type.Literal("repro"),
					Type.Literal("physical"),
				]),
				evidence: Type.Optional(Type.Array(Type.String({ description: "run_key 或工件路径" }))),
				note: Type.Optional(Type.String()),
			}),
			promptGuidelines: [
				"四个维度逐条登记（每次一个 dimension），evidence 必须是真实 run_key/工件，禁止编造。",
			],
			async execute(_id, params) {
				const hyp = reg().getHypothesis(params.hypothesis_id);
				if (!hyp) return text(`Error: hypothesis ${params.hypothesis_id} does not exist`);
				let closure: Record<string, { evidence?: string[]; note?: string }> = {};
				try {
					closure = JSON.parse(hyp.closure_json ?? "{}") as typeof closure;
				} catch {
					closure = {};
				}
				closure[params.dimension] = { evidence: params.evidence ?? [], note: params.note };
				const row = reg().updateHypothesis(params.hypothesis_id, { closureJson: JSON.stringify(closure) });
				const missing = ["degradation", "theory", "repro", "physical"].filter((k) => !closure[k]);
				return json({
					hypothesis: row,
					closure,
					missing,
					_next:
						missing.length === 0
							? "四维闭环齐备；closure_required 的假设可判 supported"
							: `还缺 ${missing.join(" / ")} 维度`,
				});
			},
		}),
		defineTool({
			name: "lab_register_paper_artifact",
			label: "Register paper artifact",
			description:
				"Anchor a figure / table / text claim in the paper to ledger evidence: a verified run plus either an artifact path (checksum-registered) or a metric name. Every number in the paper should trace back to a verified run through this registry.",
			parameters: Type.Object({
				kind: Type.Union([Type.Literal("figure"), Type.Literal("table"), Type.Literal("text_claim")]),
				ref: Type.String({ description: "论文中的位置：Fig.3 / Table 2 / §5.1" }),
				run_key: Type.Optional(Type.String({ description: "数据来源 run（必须已 verified）" })),
				artifact_path: Type.Optional(Type.String({ description: "相对 runs/<run_key>/ 的工件路径" })),
				metric_name: Type.Optional(Type.String({ description: "表格数字对应的指标名" })),
				claim_id: Type.Optional(Type.Number({ description: "关联 claim 编号 C-xxx" })),
				note: Type.Optional(Type.String()),
			}),
			promptGuidelines: [
				"登记前确认 run 已 lab_verify_run 通过；figure 用 artifact_path，表格数字用 metric_name。",
			],
			async execute(_id, params) {
				const row = reg().registerPaperArtifact({
					kind: params.kind,
					ref: params.ref,
					runKey: params.run_key,
					artifactPath: params.artifact_path,
					metricName: params.metric_name,
					claimId: params.claim_id,
					note: params.note,
				});
				return json({ ...row, _next: "lab_verify_paper_artifacts 复核锚定" });
			},
		}),
		defineTool({
			name: "lab_list_paper_artifacts",
			label: "List paper artifacts",
			description: "List paper-side artifact anchors (optionally filtered by run / kind).",
			parameters: Type.Object({
				run_key: Type.Optional(Type.String()),
				kind: Type.Optional(Type.String({ description: "figure|table|text_claim" })),
				limit: Type.Optional(Type.Number()),
			}),
			async execute(_id, params) {
				const rows = reg().listPaperArtifacts({ runKey: params.run_key, kind: params.kind, limit: params.limit });
				if (rows.length === 0) return text("(no paper artifacts registered)");
				return text(
					[
						"id\tkind\tref\trun\tartifact\tmetric\tverified_at",
						...rows.map(
							(r) =>
								`P${r.id}\t${r.kind}\t${r.ref}\t${r.run_key ?? "-"}\t${r.artifact_path ?? "-"}\t${r.metric_name ?? "-"}\t${r.verified_at ?? "-"}`,
						),
					].join("\n"),
				);
			},
		}),
		defineTool({
			name: "lab_verify_paper_artifacts",
			label: "Verify paper artifacts",
			description:
				"Re-check paper artifact anchors: artifact files must still hash to the ledger-registered checksum and referenced metrics must exist in the ledger. Passes are stamped verified_at; mismatches are reported (and must be fixed before the paper cites them).",
			parameters: Type.Object({
				run_key: Type.Optional(Type.String({ description: "只核验该 run 的锚定；缺省核验全部" })),
			}),
			async execute(_id, params) {
				const rows = reg().listPaperArtifacts({ runKey: params.run_key, limit: 1000 });
				const outcomes = rows.map((r) => {
					if (!r.run_key) return { id: r.id, ref: r.ref, status: "unanchored" };
					const run = reg().getRun(r.run_key);
					if (!run) return { id: r.id, ref: r.ref, status: "missing-run" };
					if (run.verification !== "verified")
						return { id: r.id, ref: r.ref, status: `run-${run.verification ?? "unverified"}` };
					if (r.artifact_path) {
						const abs = join(reg().runDir(r.run_key), r.artifact_path);
						if (!existsSync(abs)) return { id: r.id, ref: r.ref, status: "missing-artifact" };
						const sha = sha256File(abs);
						// 同路径多次 attach 时取最新一行的 checksum
						const rec = reg()
							.listArtifacts(r.run_key)
							.filter((a) => a.rel_path === r.artifact_path)
							.at(-1);
						const ok = Boolean(rec && rec.checksum === sha);
						if (ok) reg().markPaperArtifactVerified(r.id, new Date().toISOString());
						return { id: r.id, ref: r.ref, status: ok ? "verified" : "mismatch" };
					}
					if (r.metric_name) {
						const m = reg().listMetrics({ runKey: r.run_key, name: r.metric_name });
						const ok = m.length > 0;
						if (ok) reg().markPaperArtifactVerified(r.id, new Date().toISOString());
						return { id: r.id, ref: r.ref, status: ok ? "verified" : "missing-metric" };
					}
					return { id: r.id, ref: r.ref, status: "unanchored" };
				});
				const problems = outcomes.filter((o) => !["verified", "unanchored"].includes(o.status));
				return json({ checked: outcomes.length, problems: problems.length, outcomes });
			},
		}),
		defineTool({
			name: "lab_answer_question",
			label: "Answer gate question",
			description:
				"Answer a question raised by the brief gate (or list open ones). Without question_id this lists open questions; answering closes the question and it feeds back into the next lab_write_brief.",
			parameters: Type.Object({
				question_id: Type.Optional(Type.Number({ description: "Q number; omit to list open questions" })),
				answer: Type.Optional(Type.String()),
				use_default: Type.Optional(
					Type.Boolean({ description: "Accept the recorded default answer (timeout path)" }),
				),
				status: Type.Optional(Type.String({ description: "Filter when listing" })),
			}),
			async execute(_id, params) {
				if (params.question_id === undefined) {
					return json(reg().listQuestions({ status: params.status ?? "open" }));
				}
				const q = reg()
					.listQuestions({})
					.find((row) => row.id === params.question_id);
				if (!q) return text(`Error: question Q${params.question_id} does not exist`);
				const answer = params.use_default ? (q.default_answer ?? "") : (params.answer ?? "");
				if (!answer.trim()) {
					return text("Error: provide answer, or use_default=true to accept the default");
				}
				return json(reg().answerQuestion(params.question_id, answer, Boolean(params.use_default)));
			},
		}),
		defineTool({
			name: "lab_decide_hypothesis",
			label: "Decide hypothesis",
			description:
				"Decide a running hypothesis. 'supported' requires a verified run_key and additionally records an evidence-linked claim; 'refuted'/'killed' close the direction with a note. Decisions belong to the router session or a human, never to the executing worker.",
			parameters: Type.Object({
				hypothesis_id: Type.String(),
				decision: Type.Union([Type.Literal("supported"), Type.Literal("refuted"), Type.Literal("killed")]),
				run_key: Type.Optional(
					Type.String({ description: "Required for supported; must be verification=verified" }),
				),
				note: Type.Optional(Type.String()),
			}),
			promptGuidelines: [
				"supported 的四条验收：run 已 verified、配对检验 p<0.05、增益超过两倍噪声底、held-out 场景同向；任何一条不满足都不算支持。",
			],
			async execute(_id, params) {
				const h = reg().decideHypothesis(params.hypothesis_id, params.decision, {
					runKey: params.run_key,
					note: params.note,
				});
				if (params.decision === "supported" && params.run_key) {
					const run = reg().getRun(params.run_key);
					const claim = reg().addClaim({
						statement: h.statement,
						lineId: h.line_id,
						evidence: [params.run_key],
					});
					return json({ hypothesis: h, claim, run_verification: run?.verification });
				}
				return json({ hypothesis: h });
			},
		}),
		defineTool({
			name: "lab_noise_floor",
			label: "Measure noise floor",
			description:
				"Measure the empirical noise floor for a metric: standard deviation across verified runs that share the same config fingerprint. Requires at least 3 same-config runs. The floor feeds the acceptance rule (gain must exceed 2x noise) and the learnability ranking component.",
			parameters: Type.Object({
				line_id: Type.String(),
				metric: Type.String(),
				min_runs: Type.Optional(Type.Number({ description: "Default 3" })),
				evaluator_id: Type.Optional(Type.String()),
			}),
			async execute(_id, params) {
				return json(
					computeNoiseFloor(reg(), {
						lineId: params.line_id,
						metric: params.metric,
						minRuns: params.min_runs,
						evaluatorId: params.evaluator_id,
					}),
				);
			},
		}),
		defineTool({
			name: "lab_confirm_brief",
			label: "Confirm brief revision",
			description:
				"Record the initiator's confirmation that the current brief content is their own decision (router-session only; any LAB_ROLE is blocked). Writes a brief.confirm ledger event with the content sha256, so a later council can verify the confirmation action itself instead of inferring authorship from file mtime. Use after the initiator explicitly approves a revised brief.",
			parameters: Type.Object({
				brief_path: Type.String({ description: "Brief file path relative to project root" }),
				note: Type.Optional(Type.String({ description: "What the initiator confirmed, in their words" })),
				line_id: Type.Optional(
					Type.String({
						description: "Line to bind the event to (defaults to the brief basename); line-scoped lab_activity queries only see bound events",
					}),
				),
			}),
			promptGuidelines: [
				"只在发起者明确答复确认后调用；执行者不得给自己的任务书补签字。事件按线绑定，线级查询才能看到。",
			],
			async execute(_id, params) {
				const abs = resolve(cwd, params.brief_path);
				if (!existsSync(abs)) return text(`Error: 任务书不存在: ${params.brief_path}`);
				const digest = sha256File(abs);
				const lineId = params.line_id ?? basename(params.brief_path).replace(/\.md$/i, "");
				const boundLine = reg().getLine(lineId) ? lineId : undefined;
				reg().confirmBrief({ path: params.brief_path, sha256: digest, note: params.note, lineId: boundLine });
				return json({
					ok: true,
					brief_path: params.brief_path,
					sha256: digest,
					line_id: boundLine ?? null,
					note: params.note ?? null,
					confirmed_at: new Date().toISOString(),
					_visibility: boundLine
						? `事件已绑定线 ${boundLine}，lab_activity(line_id=${boundLine}) 可查到`
						: "线不存在，事件为全局记录；按线查询看不到，请补 line_id",
				});
			},
		}),
		defineTool({
			name: "lab_evaluator_register",
			label: "Register evaluator",
			description:
				"Register an evaluator record for a line so lab_audit_evaluator has an auditable object (router-session only, any LAB_ROLE is blocked at the gate). An evaluator ties the line's metric(s) to its eval command; executors reference it by evaluator_id and never create audit objects for themselves.",
			parameters: Type.Object({
				line_id: Type.String({ description: "Experiment line the evaluator measures" }),
				metric_names: Type.Optional(
					Type.Array(Type.String(), { description: "Metric names audited by this evaluator" }),
				),
				script_path: Type.Optional(Type.String({ description: "Eval script path backing this evaluator" })),
				anchor_id: Type.Optional(Type.String({ description: "Anchor id the evaluator is calibrated against" })),
			}),
			promptGuidelines: [
				"router 专属：先 lab_evaluator_register 注册，再用 lab_audit_evaluator 审计；执行者不自建评测器。",
			],
			async execute(_id, params) {
				const row = reg().addEvaluator({
					lineId: params.line_id,
					metricNames: params.metric_names,
					scriptPath: params.script_path,
					anchorId: params.anchor_id,
				});
				return json({
					...row,
					_note: "评测器已注册：用 lab_audit_evaluator 以本 id 执行审计；audit 读取该线最新 verified run 的 eval_spec（含 probes）。",
				});
			},
		}),
		defineTool({
			name: "lab_audit_evaluator",
			label: "Audit evaluator",
			description:
				"Audit an evaluator's quality using the line's latest verified run: determinism (run the eval spec twice, compare RESULT_JSON) and, when the eval spec declares probes (deliberately broken script variants), a miss rate for failing to distinguish them from the reference. The judge sets the ceiling: audit it before trusting a saturated metric.",
			parameters: Type.Object({
				evaluator_id: Type.String(),
			}),
			promptGuidelines: ["评测器审计在 loop 外执行；漏检率非零时，该线的代理指标提升要降权引用。"],
			async execute(_id, params) {
				return json(await auditEvaluator(reg(), cwd, params.evaluator_id));
			},
		}),

		// ---------- 群聊评审（council）：executor/auditor/chair 对抗质证，chair 裁决是完成门禁 ----------

		defineTool({
			name: "lab_council_open",
			label: "Convene council review",
			description:
				"Convene a multi-role adversarial review (council) for one run or one experiment line: auditor cross-examines the executor's evidence in rounds, and the chair issues an approved/rejected verdict. The verdict is the basis of the completion gate — a run cannot be marked completed until a council for it is approved. One open council per run/line at a time.",
			parameters: Type.Object({
				line_id: Type.Optional(
					Type.String({ description: "Bind the council to an experiment line (either this or run_key)" }),
				),
				run_key: Type.Optional(
					Type.String({ description: "Bind the council to one run (either this or line_id)" }),
				),
				topic: Type.String({ description: "What is under review: the claims and targets to cross-examine" }),
				max_rounds: Type.Optional(
					Type.Number({ description: "Max cross-examination rounds before the council expires (default 3)" }),
				),
			}),
			promptGuidelines: [
				"实验收尾前先召集 council（lab_council_open），把任务书目标逐项对照；未通过裁决（approved）的 run 不能标 completed。",
			],
			async execute(_id, params) {
				const council = reg().openCouncil({
					lineId: params.line_id,
					runKey: params.run_key,
					topic: params.topic,
					maxRounds: params.max_rounds,
				});
				return json({
					...council,
					_next: "auditor 用 lab_council_post 质证（必须带 refs 证据引用），executor 回应；驱动层推进轮次，chair 用 lab_council_verdict 裁决。",
				});
			},
		}),
		defineTool({
			name: "lab_council_post",
			label: "Post council message",
			description:
				"Posts as this process's council role (injected via LAB_ROLE by the council driver): auditor raises cross-examination questions, executor responds with evidence, chair may clarify. refs must point at verifiable evidence locations (run_key, artifact relative path, claim number, metric name); a challenge without refs counts as an invalid opinion. severity grades the challenge: blocking for auditor findings that make a goal undecidable (data leakage, sample reuse, missing baseline, wrong metric definition, selective reporting) — an approved verdict is mechanically refused while any blocking issue is unanswered; advisory for general observations; note for procedural remarks. Executor responses use note (or omit severity).",
			parameters: Type.Object({
				council_id: Type.String(),
				content: Type.String(),
				refs: Type.Optional(
					Type.String({
						description:
							"JSON string of evidence references: run_key, artifact relative path, claim number, metric name, etc.",
					}),
				),
				severity: Type.Optional(
					Type.String({
						description:
							"blocking | advisory | note. Auditor: blocking for defects that make a goal undecidable (data leakage, sample reuse, missing baseline, wrong metric definition, selective reporting), advisory for general observations, note for procedural remarks. Executor responses: note.",
					}),
				),
			}),
			promptGuidelines: [
				"质疑与回应都必须带 refs 证据引用（run_key、工件相对位置、claim 编号、指标名等）；空 refs 的质疑视为无效意见。",
				"审计员给质疑分级：数据泄漏、样本复用、对照缺失、指标定义错误、选择性上报、评测脚本静默丢弃样本导致成功率虚高等使目标不可判定的缺陷用 severity=blocking，一般性观察用 advisory，程序性说明用 note；executor 回应用 note。",
				"blocking 质疑在本场 council 内不可解除：它一旦登记，approved 就一定被拒；缺陷成立时按 rejected 打回，修复后新开一场 council 复审。",
			],
			async execute(_id, params) {
				const council = reg().getCouncil(params.council_id);
				if (!council) return text(`Error: council ${params.council_id} does not exist`);
				// 发言角色钉死进程身份（LAB_ROLE 由 council 驱动注入）：门禁保证到这里必然存在，
				// params 不再提供 role，绑定线的无角色会话无法冒充其他角色发言
				const role = process.env.LAB_ROLE;
				if (!role) {
					return text(
						"Error: lab_council_post 需要进程角色（LAB_ROLE 由 council 驱动注入 executor/auditor/chair）；无角色会话无权参与质证发言。",
					);
				}
				// 轮次由驱动层推进（bumpCouncilRound）：刚 open 的 council round=0，首轮发言即按第 1 轮入账；工具层不自行加轮次
				const round = Math.max(1, council.round);
				const msgId = reg().addCouncilMessage({
					councilId: params.council_id,
					round,
					role,
					content: params.content,
					refs: params.refs,
					severity: params.severity,
				});
				return json({
					message_id: msgId,
					council: council.id,
					round,
					role,
					severity: params.severity ?? null,
					_outstanding: outstandingIssues(reg(), params.council_id).length,
					_blocking: blockingOutstanding(reg(), params.council_id).length,
					_note: "round 由驱动层推进（bumpCouncilRound），工具层不自行加轮次。存在未决 blocking 质疑时 approved 裁决会被机制层拒绝。",
				});
			},
		}),
		defineTool({
			name: "lab_council_read",
			label: "Read council review",
			description:
				"Read council reviews. Without council_id: list all councils (status, bound run/line, topic, round). With council_id: current status plus the full cross-examination transcript rendered from the shared ledger, so every role speaks against the same facts.",
			parameters: Type.Object({
				council_id: Type.Optional(Type.String()),
				limit: Type.Optional(Type.Number({ description: "Max entries when listing (default 20)" })),
			}),
			async execute(_id, params) {
				if (!params.council_id) {
					const councils = reg()
						.listCouncils()
						.slice(0, params.limit ?? 20);
					if (councils.length === 0) return text("(no councils)");
					return text(
						councils
							.map(
								(c) =>
									`${c.id} [${c.status}] round=${c.round}/${c.max_rounds}${c.run_key ? ` run=${c.run_key}` : ""}${c.line_id ? ` line=${c.line_id}` : ""} ${c.topic}${c.verdict_note ? `  verdict: ${c.verdict_note}` : ""}`,
							)
							.join("\n"),
					);
				}
				const council = reg().getCouncil(params.council_id);
				if (!council) return text(`Error: council ${params.council_id} does not exist`);
				const issues = outstandingIssues(reg(), params.council_id);
				const blocking = issues.filter((i) => i.severity === "blocking");
				let header = "";
				if (issues.length > 0) {
					header =
						`未决质疑 ${issues.length} 条（其中 blocking ${blocking.length} 条${blocking.length > 0 ? "：存在 blocking 未决时 approved 被机制层拒绝" : ""}）:\n` +
						issues.map((i) => `- [R${i.round}]${i.severity ? `[${i.severity}]` : ""} ${i.text}`).join("\n") +
						"\n\n";
				}
				return text(header + renderTranscript(reg(), params.council_id));
			},
		}),
		defineTool({
			name: "lab_council_verdict",
			label: "Issue council verdict",
			description:
				"Chair-process only (enforced at the gate via LAB_ROLE): close an open council with a verdict. approved releases the run's completion gate (the run can then be marked completed); rejected sends it back for fixes. note must cite concrete evidence (verified run_key, artifact, metric comparison). The approval is enforced at the mechanism layer: once a blocking-severity challenge is registered in a council, that council can never be approved — the verdict is refused with the list of blocking issues; the only exit is rejected, then a fresh council after the fix. Verdicts are final — an approved council cannot be reopened; a rejected one requires a fresh lab_council_open after fixing.",
			parameters: Type.Object({
				council_id: Type.String(),
				verdict: Type.Union([Type.Literal("approved"), Type.Literal("rejected")]),
				note: Type.String({ description: "Basis for the verdict; must cite concrete evidence" }),
				refs: Type.Optional(Type.String({ description: "Evidence references backing the verdict (JSON string)" })),
				escalations: Type.Optional(
					Type.String({
						description:
							"rejected only: JSON array of cross-role prerequisites that the executor cannot perform (router-only catalog registration / evaluator audit, initiator-only brief revision or waiver). These are handled by the dispatcher outside the repair process; keep them out of note's executor checklist.",
					}),
				),
			}),
			promptGuidelines: [
				"chair 专属：approved 放行该 run 的完成标记，rejected 打回修复；note 必须引用具体证据（已复核的 run_key、工件、指标对比）。",
				"存在未决的 blocking 质疑时 approved 会被机制层拒绝——即使提示词层想放行也无法落账，只能等质疑清零或改判 rejected。",
			],
			async execute(_id, params) {
				// 裁决门禁（机制层，先于账本写入）：approved 只有在阻塞级质疑清零后才能落账
				if (params.verdict === "approved") {
					const blocking = blockingOutstanding(reg(), params.council_id);
					if (blocking.length > 0) {
						return text(
							[
								`Error: council ${params.council_id} 仍有 ${blocking.length} 条未决的阻塞级质疑（severity=blocking），approved 被拒绝。`,
								"未决阻塞项:",
								...blocking.map(
									(i) => `- [R${i.round}] msg#${i.msgId}${i.refs ? `（refs: ${i.refs}）` : ""} ${i.text}`,
								),
								"blocking 质疑在本场 council 内不可解除（执行者回应或任何解除登记都不清零）：质疑成立且缺陷未修复时，唯一出路是 rejected；修复后用 lab_council_open 新开一场评审。",
							].join("\n"),
						);
					}
				}
				const council = adjudicate(reg(), params.council_id, params.verdict, params.note, params.refs, params.escalations);
				return json({
					...council,
					_note:
						council.status === "approved"
							? "该 run 的完成门禁已放行，可以 lab_update_run status=completed。"
							: "裁决 rejected：修复问题后重新 lab_council_open 召集评审。",
				});
			},
		}),

		// ---------- 受控作业（controlled tier）：目录、作业声明、对账与关闭 ----------

		defineTool({
			name: "lab_catalog_register",
			label: "Register catalog entry",
			description:
				"Register an entry in the controlled-job catalog (instrument | dataset | eval). Instruments declare an endpoint baseUrl plus the expected response model; datasets/evals declare a project-relative file path fingerprinted by content sha256. Entries are immutable: re-registering the same id with a different fingerprint is rejected, changed content must become a new entry. Router-session only (any LAB_ROLE is blocked at the gate): executors reference entries by catalog_id in job specs and never bring their own instruments.",
			parameters: Type.Object({
				id: Type.String({ description: "Catalog entry id, e.g. inst-judge-main" }),
				kind: Type.Union([Type.Literal("instrument"), Type.Literal("dataset"), Type.Literal("eval")]),
				ref: Type.String({
					description: "instrument: endpoint baseUrl; dataset/eval: project-relative file path",
				}),
				model: Type.Optional(
					Type.String({
						description: "instrument only: expected response model, provenance reconciles against it",
					}),
				),
				meta: Type.Optional(Type.String({ description: "JSON string of extra metadata" })),
			}),
			promptGuidelines: [
				"目录由 router 会话维护：执行者只引用 catalog_id，需要新仪器或新数据时在报告里说明，由 router 登记。",
			],
			async execute(_id, params) {
				const meta = params.meta === undefined ? undefined : (JSON.parse(params.meta) as Record<string, unknown>);
				const entry = reg().addCatalogEntry({
					id: params.id,
					kind: params.kind,
					ref: params.ref,
					model: params.model,
					meta,
				});
				return json(entry);
			},
		}),
		defineTool({
			name: "lab_catalog_list",
			label: "List catalog entries",
			description:
				"List catalog entries (optionally filtered by kind): id, kind, ref, model and fingerprint prefix. The catalog is the shared source of truth that controlled job specs reference by catalog_id.",
			parameters: Type.Object({
				kind: Type.Optional(
					Type.Union([Type.Literal("instrument"), Type.Literal("dataset"), Type.Literal("eval")]),
				),
			}),
			async execute(_id, params) {
				const rows = reg().listCatalog(params.kind);
				if (rows.length === 0) return text("(catalog empty)");
				return text(
					rows
						.map(
							(e) =>
								`${e.id}\t${e.kind}\t${e.ref}${e.model ? ` model=${e.model}` : ""}\tfp=${e.fingerprint.slice(0, 12)}`,
						)
						.join("\n"),
				);
			},
		}),
		defineTool({
			name: "lab_job_declare",
			label: "Declare controlled job",
			description:
				'Declare the controlled job for a controlled-tier run — the single source of detail for that run. spec is a JSON string: populations[].{id,kind,members}, instruments[].{role,catalog_id,min_calls}, data[].{catalog_id,path}, params, aggregate{stat:"mean",metric,tolerance?}. Returns job id, spec_hash and the rendered spec. Narrative vs spec conflicts resolve in favor of the spec; the spec is immutable after declaration — changed details require lab_job_close, then a new declaration with a re-run.',
			parameters: Type.Object({
				run_key: Type.String(),
				spec: Type.String({
					description:
						'JSON string: {"populations":[{"id","kind","members":[...]}],"instruments":[{"role","catalog_id","min_calls"}],"data":[{"catalog_id","path"}],"params":{...},"aggregate":{"stat":"mean","metric":"...","tolerance":1e-6}}',
				}),
			}),
			promptGuidelines: [
				"验收级实验先声明作业：总体成员、仪器、参数、聚合方式全部写进 spec，任务书叙述与 spec 冲突时以 spec 为准。",
			],
			async execute(_id, params) {
				const spec = JSON.parse(params.spec) as JobSpecInput;
				const job = reg().declareJob(params.run_key, spec);
				return json({
					job: job.id,
					run_key: job.run_key,
					spec_hash: job.spec_hash,
					spec_rendered: renderJobSpec(spec),
					note: "controlled run 的唯一细节来源：叙述与 spec 冲突时以 spec 为准；声明后 spec 不可改，改细节需 lab_job_close 后重开新作业并重跑。",
				});
			},
		}),
		defineTool({
			name: "lab_job_get",
			label: "Show controlled job",
			description:
				"Show a controlled job: status, run/line binding, the rendered job spec (populations/instruments/data/params/aggregate) and the latest reconciliation verdict per kind (coverage/aggregation/provenance). Resolves by job_id, or by run_key when job_id is omitted.",
			parameters: Type.Object({
				run_key: Type.Optional(Type.String({ description: "Resolve the run's latest job" })),
				job_id: Type.Optional(Type.String()),
			}),
			async execute(_id, params) {
				const job = params.job_id
					? reg().getJob(params.job_id)
					: params.run_key
						? reg().getJobByRun(params.run_key)
						: undefined;
				if (!job) return text("Error: job not found — provide job_id, or run_key of a controlled run");
				const recon = reg().latestReconciliations(job.id);
				const reconText =
					recon.length === 0
						? "RECONCILIATIONS\n  （尚未对账：lab_reconcile_run 或 lab_record_scenario_scores 会落账）"
						: `RECONCILIATIONS\n${recon.map((r) => `  ${r.kind} [${r.status}] ${r.note ?? ""}`).join("\n")}`;
				return text(
					[
						`${job.id} [${job.status}] run=${job.run_key}${job.line_id ? ` line=${job.line_id}` : ""} spec_hash=${job.spec_hash.slice(0, 12)}`,
						renderJobSpec(JSON.parse(job.spec)),
						reconText,
					].join("\n"),
				);
			},
		}),
		defineTool({
			name: "lab_reconcile_run",
			label: "Run job reconciliations",
			description:
				"Run all three reconciliations (coverage: scenario coverage; aggregation: recompute the aggregate from leaves; provenance: instrument-call audit) for the job bound to a run, and append each verdict to the ledger. Re-runnable: the completion gate looks only at the latest verdict per kind. Returns {pass, failed, per-kind status/note}.",
			parameters: Type.Object({
				run_key: Type.String(),
			}),
			async execute(_id, params) {
				const job = reg().getJobByRun(params.run_key);
				if (!job) {
					return text(
						`Error: run ${params.run_key} 没有关联作业（controlled run 先 lab_job_declare 声明，exploratory run 无需对账）`,
					);
				}
				const summary = runReconciliations(reg(), job);
				return json({
					job: job.id,
					run_key: job.run_key,
					pass: summary.pass,
					failed: summary.failed,
					results: summary.results.map((r) => ({ kind: r.kind, status: r.status, note: r.note })),
				});
			},
		}),
		defineTool({
			name: "lab_job_close",
			label: "Close controlled job",
			description:
				"Close a controlled job (open -> closed). Closing is not required for completion; it finalizes the spec so a new job with a new spec can be declared for the same run after a re-run.",
			parameters: Type.Object({
				job_id: Type.String(),
			}),
			async execute(_id, params) {
				return json(reg().closeJob(params.job_id));
			},
		}),
	];
}
