import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stableStringify } from "./fingerprint.ts";
import type { JobRow, JobSpecInput, LabRegistry, ReconciliationRow } from "./store.ts";

/**
 * 受控作业对账纯函数层：coverage（场景覆盖）、aggregation（聚合重算）、provenance（仪器溯源）
 * 三类对账各产出一条可复算的判定并经 registry 方法落账。完成门禁 fail-closed——
 * controlled run 缺作业、缺对账或有 fail 判定都阻止标记完成；对账可重复执行，
 * 门禁只看每个 kind 的最新判定。
 */

export interface ReconResult {
	kind: "coverage" | "aggregation" | "provenance";
	status: "pass" | "fail";
	expected?: unknown;
	actual?: unknown;
	note: string;
}

export interface ReconSummary {
	pass: boolean;
	results: ReconResult[];
	failed: string[];
}

interface PerScenarioRow {
	scenario_id: string;
	score?: number;
}

interface InstrumentCallLine {
	role?: string;
	ok?: boolean;
	response_model?: string;
	violation?: boolean;
}

function mean(xs: number[]): number {
	return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}

/** 读 results/per_scenario.json 工件：工件未登记或不可读时返回 undefined（对账按缺失处理） */
function readPerScenario(reg: LabRegistry, runKey: string): PerScenarioRow[] | undefined {
	const artifact = reg
		.listArtifacts(runKey)
		.filter((a) => a.rel_path === "results/per_scenario.json")
		.at(-1);
	if (!artifact) return undefined;
	try {
		return JSON.parse(
			readFileSync(join(reg.runDir(runKey), "results/per_scenario.json"), "utf-8"),
		) as PerScenarioRow[];
	} catch {
		return undefined;
	}
}

/** 渲染作业规格分节文本：供提示词与状态卡使用，账本与提示词看到同一份事实 */
export function renderJobSpec(spec: unknown): string {
	const s = (spec ?? {}) as Partial<JobSpecInput>;
	const lines: string[] = [];
	lines.push("POPULATIONS");
	if (s.populations?.length) {
		for (const p of s.populations) lines.push(`  ${p.id}（${p.kind}）: ${p.members.join(", ")}`);
	} else {
		lines.push("  （无）");
	}
	lines.push("INSTRUMENTS");
	if (s.instruments?.length) {
		for (const i of s.instruments) {
			lines.push(`  ${i.role}: ${i.catalog_id}${i.min_calls !== undefined ? `（min_calls: ${i.min_calls}）` : ""}`);
		}
	} else {
		lines.push("  （无）");
	}
	lines.push("DATA");
	if (s.data?.length) {
		for (const d of s.data) lines.push(`  ${d.catalog_id}: ${d.path}`);
	} else {
		lines.push("  （无）");
	}
	lines.push("PARAMS");
	lines.push(`  ${s.params && Object.keys(s.params).length > 0 ? stableStringify(s.params) : "（无）"}`);
	lines.push("AGGREGATE");
	if (s.aggregate) {
		const a = s.aggregate;
		lines.push(
			`  ${a.stat} over=${a.over} metric=${a.metric}${a.tolerance !== undefined ? ` tolerance=${a.tolerance}` : ""}`,
		);
	} else {
		lines.push("  （无）");
	}
	return lines.join("\n");
}

/** 覆盖对账：spec.populations 全体成员的并集对照 per_scenario.json 登记的 scenario_id 集合，
 *  完全相等才 pass；note 逐个点名 missing（期望有实际无）与 extra（实际有期望无） */
export function coverageReconcile(reg: LabRegistry, job: JobRow): ReconResult {
	const spec = JSON.parse(job.spec) as JobSpecInput;
	const expected = [...new Set(spec.populations.flatMap((p) => p.members))].sort();
	const rows = readPerScenario(reg, job.run_key);
	const actual = rows ? [...new Set(rows.map((r) => String(r.scenario_id)))].sort() : [];
	const missing = expected.filter((m) => !actual.includes(m));
	const extra = actual.filter((m) => !expected.includes(m));
	const pass = rows !== undefined && missing.length === 0 && extra.length === 0;
	const notes: string[] = [];
	if (!rows) notes.push("工件缺失：results/per_scenario.json 未登记或不可读");
	if (missing.length > 0) notes.push(`missing: ${missing.join(", ")}`);
	if (extra.length > 0) notes.push(`extra: ${extra.join(", ")}`);
	return {
		kind: "coverage",
		status: pass ? "pass" : "fail",
		expected: { members: expected, count: expected.length },
		actual: { members: actual, count: actual.length },
		note: pass ? `场景覆盖完整（${expected.length} 个成员全部登记）` : notes.join("；"),
	};
}

/** 聚合对账：从 per_scenario.json 叶子重算 mean，与账本同名指标的最新生效值按容差比对；
 *  expected 是重算值，actual 是账本值——账本只负责登记，数值以工件重算为准 */
export function aggregationReconcile(reg: LabRegistry, job: JobRow): ReconResult {
	const spec = JSON.parse(job.spec) as JobSpecInput;
	const metricName = spec.aggregate.metric;
	const fail = (note: string): ReconResult => ({ kind: "aggregation", status: "fail", note });
	const rows = readPerScenario(reg, job.run_key);
	if (!rows) return fail("工件缺失：results/per_scenario.json 未登记或不可读，无法重算聚合值");
	const values = rows.map((r) => Number(r.score)).filter((v) => Number.isFinite(v));
	if (values.length === 0) return fail("per_scenario.json 叶子为空（无有效 score），无法重算聚合值");
	const recomputed = mean(values);
	const ledger = reg
		.listMetrics({ runKey: job.run_key })
		.filter((m) => m.name === metricName)
		.at(-1);
	if (!ledger) return fail(`账本缺少指标 ${metricName}（无生效值），无法比对`);
	const tolerance = spec.aggregate.tolerance ?? 1e-6;
	const pass = Math.abs(recomputed - ledger.value) <= tolerance;
	return {
		kind: "aggregation",
		status: pass ? "pass" : "fail",
		expected: recomputed,
		actual: ledger.value,
		note: pass
			? `重算 mean=${recomputed} 与账本指标 ${metricName}=${ledger.value} 在容差 ${tolerance} 内一致`
			: `重算 mean=${recomputed} 与账本指标 ${metricName}=${ledger.value} 偏差超出容差 ${tolerance}`,
	};
}

/** 溯源对账：读 runDir/audit/instrument_calls.jsonl，ok 行的 response_model 必须落在
 *  作业仪器对应目录条目声明的 model 集合内，violation 行即违规；每 role 的 ok 调用数
 *  须达到 min_calls（缺省 1）。文件缺失视为未观测到任何仪器调用，直接 fail。
 *  作业未声明仪器时无对账项，直接 pass（不读 JSONL） */
export function provenanceReconcile(reg: LabRegistry, job: JobRow): ReconResult {
	const spec = JSON.parse(job.spec) as JobSpecInput;
	// 未声明仪器的作业没有任何对账项：仪器审计文件缺失不构成 fail
	if (spec.instruments.length === 0) {
		return {
			kind: "provenance",
			status: "pass",
			expected: { models: [], min_calls: {} },
			note: "作业未声明仪器，无仪器对账项",
		};
	}
	const allowedModels = new Set<string>();
	const minCalls = new Map<string, number>();
	for (const inst of spec.instruments) {
		const entry = reg.getCatalogEntry(inst.catalog_id);
		if (entry?.model) allowedModels.add(entry.model);
		minCalls.set(inst.role, inst.min_calls ?? 1);
	}
	const expected = { models: [...allowedModels].sort(), min_calls: Object.fromEntries(minCalls) };
	const auditPath = join(reg.runDir(job.run_key), "audit", "instrument_calls.jsonl");
	if (!existsSync(auditPath)) {
		return {
			kind: "provenance",
			status: "fail",
			expected,
			note: "受控作业未观测到任何仪器调用：runDir/audit/instrument_calls.jsonl 不存在",
		};
	}
	const lines = readFileSync(auditPath, "utf-8")
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l.length > 0);
	const violations: { line: number; model: string; reason: string }[] = [];
	const observedModels = new Set<string>();
	const okCounts = new Map<string, number>();
	for (let i = 0; i < lines.length; i++) {
		const lineNo = i + 1;
		let row: InstrumentCallLine;
		try {
			row = JSON.parse(lines[i]) as InstrumentCallLine;
		} catch {
			violations.push({ line: lineNo, model: "-", reason: "JSON 解析失败" });
			continue;
		}
		if (row.violation === true) {
			violations.push({ line: lineNo, model: row.response_model ?? "-", reason: "行内标记 violation:true" });
			continue;
		}
		if (row.ok === true) {
			const model = row.response_model ?? "";
			if (model) observedModels.add(model);
			if (!allowedModels.has(model)) {
				violations.push({
					line: lineNo,
					model: model || "-",
					reason: "response_model 越界（不在目录条目声明的 model 集合内）",
				});
				continue;
			}
			const role = row.role ?? "-";
			okCounts.set(role, (okCounts.get(role) ?? 0) + 1);
		}
	}
	const actual = { models: [...observedModels].sort(), ok_calls: Object.fromEntries(okCounts), violations };
	if (violations.length > 0) {
		return {
			kind: "provenance",
			status: "fail",
			expected,
			actual,
			note: `仪器调用存在 ${violations.length} 处违规：${violations
				.map((v) => `行 ${v.line} model=${v.model}（${v.reason}）`)
				.join("；")}`,
		};
	}
	const under = [...minCalls.entries()].filter(([role, min]) => (okCounts.get(role) ?? 0) < min);
	if (under.length > 0) {
		return {
			kind: "provenance",
			status: "fail",
			expected,
			actual,
			note: `仪器调用计数不足：${under
				.map(([role, min]) => `role ${role} 要求 ≥${min} 次 ok，实测 ${okCounts.get(role) ?? 0} 次`)
				.join("；")}`,
		};
	}
	const totalOk = [...okCounts.values()].reduce((a, b) => a + b, 0);
	return {
		kind: "provenance",
		status: "pass",
		expected,
		actual,
		note: `仪器调用全部合规（ok ${totalOk} 次，model 集合 ${[...observedModels].sort().join("/") || "空"}）`,
	};
}

/** 依次执行三类对账，每条判定经 addReconciliation 落账后汇总为总判定 */
export function runReconciliations(reg: LabRegistry, job: JobRow): ReconSummary {
	const results: ReconResult[] = [];
	for (const reconcile of [coverageReconcile, aggregationReconcile, provenanceReconcile]) {
		const result = reconcile(reg, job);
		reg.addReconciliation({
			jobId: job.id,
			runKey: job.run_key,
			kind: result.kind,
			status: result.status,
			expected: result.expected,
			actual: result.actual,
			note: result.note,
		});
		results.push(result);
	}
	return {
		pass: results.every((r) => r.status === "pass"),
		results,
		failed: results.filter((r) => r.status === "fail").map((r) => r.kind),
	};
}

/** 完成门禁：仅作用于 controlled run（exploratory 一律放行）。fail-closed——
 *  无作业、缺任一 kind 的对账或最新判定有 fail 都 block，reason 列出缺口明细 */
export function jobCompletionGate(reg: LabRegistry, runKey: string): { block: true; reason: string } | undefined {
	const run = reg.getRun(runKey);
	if (!run) throw new Error(`run 不存在: ${runKey}`);
	if (run.tier !== "controlled") return undefined;
	const job = reg.getJobByRun(runKey);
	if (!job) {
		return {
			block: true,
			reason: `controlled run ${runKey} 尚未声明受控作业：先 lab_job_declare 声明作业（populations/instruments/aggregate），完成评测后执行对账`,
		};
	}
	const latest = reg.latestReconciliations(job.id);
	const gaps: string[] = [];
	for (const kind of ["coverage", "aggregation", "provenance"] as const) {
		const row: ReconciliationRow | undefined = latest.find((r) => r.kind === kind);
		if (!row) gaps.push(`${kind}: 未对账`);
		else if (row.status !== "pass") gaps.push(`${kind}: 对账 fail（${row.note ?? "无备注"}）`);
	}
	if (gaps.length > 0) {
		return {
			block: true,
			reason: `作业 ${job.id} 完成条件未满足：${gaps.join("；")}（fail-closed，修复后重跑对账再标记完成）`,
		};
	}
	// 三类对账全部 pass 即放行；作业保持 open 属正常（评测结束后 closed 非完成必需）
	return undefined;
}
