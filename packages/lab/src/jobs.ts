import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stableStringify } from "./fingerprint.ts";
import { PROBE_ROLE } from "./instrument-proxy.ts";
import type { JobRow, JobSpecInput, LabRegistry, ReconciliationRow } from "./store.ts";

/**
 * 受控作业对账纯函数层：coverage（场景覆盖）、aggregation（聚合重算）、provenance（仪器溯源）、
 * pairing（两侧审计按请求标识配对）四类对账各产出一条可复算的判定并经 registry 方法落账。
 * 完成门禁 fail-closed——controlled run 缺作业、缺对账或有 fail 判定都阻止标记完成；
 * 对账可重复执行，门禁只看每个 kind 的最新判定。
 */

export interface ReconResult {
	kind: "coverage" | "aggregation" | "provenance" | "pairing";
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
	request_id?: string;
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
	lines.push("ACCEPTANCE");
	if (s.acceptance?.metric) {
		lines.push(`  metric=${s.acceptance.metric}${s.acceptance.threshold !== undefined ? ` threshold=${s.acceptance.threshold}` : ""}`);
	} else {
		lines.push("  （未声明验收量）");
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
	// 逐 id 重算：每条 ok 调用必须有请求标识且全局唯一，计数按 id 集合得出而不是按行数
	const seenIds = new Set<string>();
	const missingIds: number[] = [];
	const duplicateIds: string[] = [];
	const idsByRole = new Map<string, Set<string>>();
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
			const rid = typeof row.request_id === "string" && row.request_id.length > 0 ? row.request_id : null;
			if (!rid) {
				missingIds.push(lineNo);
			} else if (seenIds.has(rid)) {
				duplicateIds.push(rid);
			} else {
				seenIds.add(rid);
				if (!idsByRole.has(role)) idsByRole.set(role, new Set());
				idsByRole.get(role)!.add(rid);
			}
		}
	}
	const actual = {
		models: [...observedModels].sort(),
		ok_calls: Object.fromEntries(okCounts),
		ok_request_ids: Object.fromEntries([...idsByRole.entries()].map(([role, ids]) => [role, ids.size])),
		missing_request_ids: missingIds.length,
		duplicate_request_ids: duplicateIds.length,
		violations,
	};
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
	if (missingIds.length > 0) {
		return {
			kind: "provenance",
			status: "fail",
			expected,
			actual,
			note: `ok 调用缺少请求标识 ${missingIds.length} 行（行 ${missingIds.slice(0, 5).join(",")}）：计数无法按 id 复算`,
		};
	}
	if (duplicateIds.length > 0) {
		return {
			kind: "provenance",
			status: "fail",
			expected,
			actual,
			note: `请求标识重复 ${duplicateIds.length} 个：${duplicateIds.slice(0, 3).join("，")}`,
		};
	}
	// 计数与 id 集合必须一致，二者任一不足都判 fail
	const under = [...minCalls.entries()].filter(
		([role, min]) => (okCounts.get(role) ?? 0) < min || (idsByRole.get(role)?.size ?? 0) < min,
	);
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
		note: `仪器调用全部合规（ok ${totalOk} 次，逐 id 去重 ${seenIds.size} 个，model 集合 ${[...observedModels].sort().join("/") || "空"}）`,
	};
}

/** 依次执行四类对账，每条判定经 addReconciliation 落账后汇总为总判定 */
export function runReconciliations(reg: LabRegistry, job: JobRow): ReconSummary {
	const results: ReconResult[] = [];
	for (const reconcile of [coverageReconcile, aggregationReconcile, provenanceReconcile, pairingReconcile]) {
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
	for (const kind of ["coverage", "aggregation", "provenance", "pairing"] as const) {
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
	// 验收量必须成为声明的测量设计：acceptance.metric 与 aggregate.metric 不一致时，
	// 即使对账全 pass，声明的聚合也只是另一个量，验收标准不在设计内。修复方式是关闭
	// 旧作业、以两者一致的新 spec 重声明并重跑，另行登记同名指标不能替代。
	const spec = JSON.parse(job.spec) as JobSpecInput;
	if (spec.acceptance?.metric && spec.aggregate?.metric && spec.acceptance.metric !== spec.aggregate.metric) {
		return {
			block: true,
			reason: `作业 ${job.id} 的验收量与声明聚合不一致：acceptance.metric=${spec.acceptance.metric}，aggregate.metric=${spec.aggregate.metric}。验收量必须进入声明的测量设计：关闭旧作业（lab_job_close），以 aggregate.metric=${spec.acceptance.metric} 的新 spec 重声明并重跑；在账本另行登记同名指标不能替代。`,
		};
	}
	// 三类对账全部 pass 即放行；作业保持 open 属正常（评测结束后 closed 非完成必需）
	return undefined;
}

/** 读一份 JSONL 审计：文件不存在返回 undefined，坏行记为占位行由调用方计为违规 */
function readAuditLines(path: string): Record<string, unknown>[] | undefined {
	if (!existsSync(path)) return undefined;
	const rows: Record<string, unknown>[] = [];
	for (const line of readFileSync(path, "utf-8").split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const parsed = JSON.parse(trimmed) as unknown;
			rows.push(parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : { __parse_error: true });
		} catch {
			rows.push({ __parse_error: true });
		}
	}
	return rows;
}

function str(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

function bool(value: unknown): boolean {
	return value === true;
}

/** 两侧审计配对：客户端审计里的 receipt 与代理审计行按 request_id 一一对应，
 *  逐条比较状态码、上游响应体 id、响应体 sha256 与上游响应头指纹；代理判定为 probe 的行
 *  由调度方发出，不要求客户端配对，但必须观测到上游拒绝与 502 不可达两种探测。 */
export function pairingReconcile(reg: LabRegistry, job: JobRow): ReconResult {
	const spec = JSON.parse(job.spec) as JobSpecInput;
	const fail = (note: string, actual?: unknown): ReconResult => ({ kind: "pairing", status: "fail", note, actual });
	if (spec.instruments.length === 0) {
		return { kind: "pairing", status: "pass", expected: { probes: 0 }, note: "作业未声明仪器，无配对项" };
	}
	const runDir = reg.runDir(job.run_key);
	const clientRel = spec.pairing?.client_audit ?? "audit/instrument_calls.eval.jsonl";
	const proxyRel = spec.pairing?.proxy_audit ?? "audit/instrument_calls.jsonl";
	const proxyRows = readAuditLines(join(runDir, proxyRel));
	if (!proxyRows) return fail(`代理审计不可读：${proxyRel} 不存在`);
	const clientRows = readAuditLines(join(runDir, clientRel));
	if (!clientRows) return fail(`客户端审计不可读：${clientRel} 不存在`);
	// 代理身份：信任锚随 run 固定。受控作业声明了 proxy 就逐项核对身份文件；
	// 未声明时 fail-closed，提示在作业声明里补上哈希与凭据文件。
	const identityProblems: string[] = [];
	const identityRel = "audit/proxy_identity.json";
	let identity: Record<string, unknown> | null = null;
	try {
		identity = JSON.parse(readFileSync(join(runDir, identityRel), "utf-8")) as Record<string, unknown>;
	} catch {
		identity = null;
	}
	if (!spec.proxy) {
		identityProblems.push(`作业未声明 proxy 指纹：请在 spec.proxy 写明 source_sha256（代理启动时会写入 ${identityRel}）`);
	} else if (!identity) {
		identityProblems.push(`代理身份文件缺失或不可解析：${identityRel}`);
	} else if (!spec.proxy.source_sha256) {
		identityProblems.push("作业声明的 proxy 缺少 source_sha256：无法核对代理身份");
	} else {
		if (identity.source_sha256 !== spec.proxy.source_sha256) {
			identityProblems.push(
				`代理源码哈希与作业声明不符：声明 ${String(spec.proxy.source_sha256).slice(0, 12)}…，实测 ${String(identity.source_sha256).slice(0, 12)}…`,
			);
		}
		if (spec.proxy.module_sha256 && identity.module_sha256 !== spec.proxy.module_sha256) {
			identityProblems.push(
				`代理模块哈希与作业声明不符：声明 ${String(spec.proxy.module_sha256).slice(0, 12)}…，实测 ${String(identity.module_sha256).slice(0, 12)}…`,
			);
		}
	}
	const badLines =
		proxyRows.filter((r) => r.__parse_error === true).length + clientRows.filter((r) => r.__parse_error === true).length;
	const violations = proxyRows.filter((r) => r.violation === true).length;
	const probeRows = proxyRows.filter((r) => r.role === PROBE_ROLE);
	const measured = proxyRows.filter((r) => r.role !== PROBE_ROLE && r.__parse_error !== true);
	const byId = new Map<string, Record<string, unknown>>();
	const duplicateIds: string[] = [];
	for (const row of measured) {
		const id = str(row.request_id);
		if (!id) {
			duplicateIds.push("代理行缺少 request_id");
			continue;
		}
		if (byId.has(id)) {
			duplicateIds.push(`代理审计重复的 request_id：${id}`);
			continue;
		}
		byId.set(id, row);
	}
	const clientById = new Map<string, Record<string, unknown>>();
	const clientWithoutId: string[] = [];
	for (const row of clientRows) {
		if (row.__parse_error === true) continue;
		// 客户端审计行兼容两种形态：Python 侧写扁平行，Node 侧把回执嵌在 receipt 下
		const receipt = (row.receipt && typeof row.receipt === "object" ? row.receipt : row) as Record<string, unknown>;
		const id = str(receipt.request_id);
		if (!id) {
			clientWithoutId.push("客户端记录缺少 receipt.request_id");
			continue;
		}
		if (!clientById.has(id)) clientById.set(id, row);
	}
	const proxyOnly = [...byId.keys()].filter((id) => !clientById.has(id));
	const clientOnly = [...clientById.keys()].filter((id) => !byId.has(id));
	const receiptMismatch: string[] = [];
	const missingFingerprint: string[] = [];
	let matched = 0;
	for (const [id, proxyRow] of byId) {
		const clientRow = clientById.get(id);
		if (!clientRow) continue;
		const receipt = (clientRow.receipt && typeof clientRow.receipt === "object"
			? clientRow.receipt
			: clientRow) as Record<string, unknown>;
		const same =
			proxyRow.status === (receipt.status ?? receipt.http_status) &&
			(proxyRow.upstream_id ?? null) === (receipt.upstream_id ?? null) &&
			proxyRow.response_sha256 === receipt.response_sha256 &&
			bool(proxyRow.ok) === bool(receipt.ok ?? clientRow.ok);
		if (!same) {
			receiptMismatch.push(id);
			continue;
		}
		const fingerprint = str(receipt.upstream_header_names_sha256);
		if (!fingerprint) {
			missingFingerprint.push(id);
			continue;
		}
		if (fingerprint !== proxyRow.upstream_header_names_sha256) {
			receiptMismatch.push(id);
			continue;
		}
		matched += 1;
	}
	const expectStatus = {
		upstream_reject: spec.probes?.expect_status?.upstream_reject ?? 400,
		upstream_unreachable: spec.probes?.expect_status?.upstream_unreachable ?? 502,
	};
	const rejectRows = probeRows.filter((r) => r.probe === "upstream-reject");
	const unreachableRows = probeRows.filter((r) => r.probe === "upstream-unreachable");
	const rejectStatus = rejectRows.map((r) => r.status);
	const unreachableStatus = unreachableRows.map((r) => r.status);
	const unreachableProbe = unreachableStatus.includes(expectStatus.upstream_unreachable);
	const rejectedProbe = rejectStatus.includes(expectStatus.upstream_reject);
	const expected = {
		receipts: ["status", "upstream_id", "response_sha256", "ok", "upstream_header_names_sha256"],
		probes: { upstream_reject: 1, upstream_unreachable: 1 },
		probe_status: expectStatus,
		proxy: spec.proxy ?? null,
	};
	const actual = {
		proxy_measured_rows: measured.length,
		client_rows: clientById.size,
		matched,
		proxy_only: proxyOnly.length,
		client_only: clientOnly.length,
		client_without_id: clientWithoutId.length,
		duplicate_ids: duplicateIds.length,
		receipt_mismatch: receiptMismatch.length,
		missing_fingerprint: missingFingerprint.length,
		bad_lines: badLines,
		violations,
		probe_rows: probeRows.length,
		probe_reject_status: rejectStatus,
		probe_unreachable_status: unreachableStatus,
		probe_unreachable_502: unreachableProbe,
		probe_upstream_reject: rejectedProbe,
	};
	const problems: string[] = [...identityProblems];
	if (badLines > 0) problems.push(`有 ${badLines} 行审计无法解析`);
	if (violations > 0) problems.push(`代理审计有 ${violations} 行违规`);
	if (duplicateIds.length) problems.push(duplicateIds.slice(0, 3).join("；"));
	if (proxyOnly.length || clientOnly.length || clientWithoutId.length) {
		problems.push(
			`配对不完整：仅代理 ${proxyOnly.length} 条，仅客户端 ${clientOnly.length} 条，客户端缺标识 ${clientWithoutId.length} 条`,
		);
	}
	if (receiptMismatch.length) problems.push(`回执与代理审计不一致 ${receiptMismatch.length} 条：${receiptMismatch.slice(0, 3).join("，")}`);
	if (missingFingerprint.length) {
		problems.push(`客户端回执缺少上游响应头指纹 ${missingFingerprint.length} 条（脚本需按代理同一算法计算 upstream_header_names_sha256）`);
	}
	if (rejectRows.length !== 1) problems.push(`上游拒绝探测应为 1 行，实测 ${rejectRows.length} 行`);
	if (unreachableRows.length !== 1) problems.push(`上游不可达探测应为 1 行，实测 ${unreachableRows.length} 行`);
	if (!rejectedProbe) {
		problems.push(
			`上游拒绝探测的状态码与声明不符：期望 ${expectStatus.upstream_reject}，实测 ${rejectStatus.join(",") || "无"}`,
		);
	}
	if (!unreachableProbe) {
		problems.push(
			`上游不可达探测的状态码与声明不符：期望 ${expectStatus.upstream_unreachable}，实测 ${unreachableStatus.join(",") || "无"}`,
		);
	}
	if (problems.length > 0) return { kind: "pairing", status: "fail", expected, actual, note: problems.join("；") };
	return {
		kind: "pairing",
		status: "pass",
		expected,
		actual,
		note: `两侧审计按请求标识配对 ${matched} 条，回执与上游响应头指纹逐条一致；探测状态码与声明一致（${expectStatus.upstream_reject} 与 ${expectStatus.upstream_unreachable}）；代理身份与作业声明一致（source ${String(identity?.source_sha256).slice(0, 12)}…，module ${String(identity?.module_sha256).slice(0, 12)}…，来源 ${String(identity?.source_origin)}）`,
	};
}
