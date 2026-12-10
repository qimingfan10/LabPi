import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { shortHash, stableStringify } from "../src/fingerprint.ts";
import {
	aggregationReconcile,
	coverageReconcile,
	jobCompletionGate,
	pairingReconcile,
	provenanceReconcile,
	renderJobSpec,
	runReconciliations,
} from "../src/jobs.ts";
import { sha256File } from "../src/snapshot.ts";
import { type JobSpecInput, LabRegistry } from "../src/store.ts";

function freshRegistry(): { reg: LabRegistry; dir: string } {
	const dir = mkdtempSync(join(tmpdir(), "pi-lab-jobs-"));
	const reg = new LabRegistry({ dbPath: join(dir, "lab.db"), runsRoot: join(dir, "runs") });
	return { reg, dir };
}

// LAB_TIER / LAB_ROLE 是进程级环境变量，用例结束后必须清理，避免影响其它用例的分层与记名
afterEach(() => {
	delete process.env.LAB_TIER;
	delete process.env.LAB_ROLE;
});

/** 项目根即 runsRoot 的父目录：目录条目的 dataset ref 解析到此处 */
function writeDatasetFile(dir: string, content: string): void {
	mkdirSync(join(dir, "data"), { recursive: true });
	writeFileSync(join(dir, "data", "scenarios.jsonl"), content, "utf-8");
}

function setupCatalog(reg: LabRegistry, dir: string): void {
	writeDatasetFile(dir, "sc-001\tw=1\nsc-002\tw=1\nsc-003\tw=1\n");
	reg.addCatalogEntry({ id: "inst-judge", kind: "instrument", ref: "https://api.example.com/v1", model: "glm-4.7" });
	reg.addCatalogEntry({ id: "data-split", kind: "dataset", ref: "data/scenarios.jsonl" });
}

function registerControlledRun(reg: LabRegistry, lineId: string): { run_key: string } {
	if (!reg.getLine(lineId)) reg.createLine(lineId);
	process.env.LAB_TIER = "controlled";
	const run = reg.registerRun({ lineId, stage: "eval" });
	delete process.env.LAB_TIER;
	return run;
}

const ID_SRC = "1".repeat(64);
const ID_MODULE = "2".repeat(64);

function baseSpec(): JobSpecInput {
	return {
		populations: [{ id: "pop-main", kind: "held_out", members: ["sc-001", "sc-002", "sc-003"] }],
		instruments: [{ role: "judge", catalog_id: "inst-judge", min_calls: 2 }],
		data: [{ catalog_id: "data-split", path: "data/scenarios.jsonl" }],
		proxy: { source_sha256: ID_SRC, module_sha256: ID_MODULE },
		params: { temperature: 0.2 },
		aggregate: { stat: "mean", over: "score", metric: "weakness_total", tolerance: 1e-6 },
	};
}

/** 代理启动时写下的身份文件：配对对账据它与作业声明逐项核对 */
function writeIdentity(reg: LabRegistry, runKey: string, src = ID_SRC, moduleHash = ID_MODULE): void {
	mkdirSync(join(reg.runDir(runKey), "audit"), { recursive: true });
	writeFileSync(
		join(reg.runDir(runKey), "audit", "proxy_identity.json"),
		JSON.stringify({ run_key: runKey, started_at: "t", module_path: "/d/chunk.js", module_sha256: moduleHash, source_sha256: src, source_origin: "build-embedded" }),
		"utf-8",
	);
}

function attachPerScenario(reg: LabRegistry, runKey: string, rows: { scenario_id: string; score?: number }[]): void {
	reg.attachJsonArtifact(runKey, "results/per_scenario.json", rows, "result");
}

function writeAuditFile(reg: LabRegistry, runKey: string, lines: unknown[]): void {
	mkdirSync(join(reg.runDir(runKey), "audit"), { recursive: true });
	const body = lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
	writeFileSync(join(reg.runDir(runKey), "audit", "instrument_calls.jsonl"), body, "utf-8");
}

/** 客户端一侧的审计：行内 receipt 与代理审计行同名字段可比 */
function writeClientAuditFile(reg: LabRegistry, runKey: string, lines: unknown[]): void {
	mkdirSync(join(reg.runDir(runKey), "audit"), { recursive: true });
	const body = lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
	writeFileSync(join(reg.runDir(runKey), "audit", "instrument_calls.eval.jsonl"), body, "utf-8");
}

describe("jobs ledger", () => {
	test("addCatalogEntry: instrument fingerprint keyed on {ref, model, meta}; dataset fingerprint is file sha256; idempotent on same fingerprint, immutable on drift", () => {
		const { reg, dir } = freshRegistry();
		writeDatasetFile(dir, "sc-001\n");

		const inst = reg.addCatalogEntry({
			id: "inst-judge",
			kind: "instrument",
			ref: "https://api.example.com/v1",
			model: "glm-4.7",
		});
		const instSameFp = reg.addCatalogEntry({
			id: "inst-judge-b",
			kind: "instrument",
			ref: "https://api.example.com/v1",
			model: "glm-4.7",
		});
		expect(instSameFp.fingerprint).toBe(inst.fingerprint);
		const instOtherModel = reg.addCatalogEntry({
			id: "inst-judge-c",
			kind: "instrument",
			ref: "https://api.example.com/v1",
			model: "glm-5",
		});
		expect(instOtherModel.fingerprint).not.toBe(inst.fingerprint);
		const instOtherMeta = reg.addCatalogEntry({
			id: "inst-judge-d",
			kind: "instrument",
			ref: "https://api.example.com/v1",
			model: "glm-4.7",
			meta: { proxy_source_sha256: "abc" },
		});
		expect(instOtherMeta.fingerprint).not.toBe(inst.fingerprint);

		const ds = reg.addCatalogEntry({ id: "data-split", kind: "dataset", ref: "data/scenarios.jsonl" });
		expect(ds.fingerprint).toBe(sha256File(join(dir, "data", "scenarios.jsonl")));

		// 同 id 同指纹幂等返回现有条目，不产生新行
		const again = reg.addCatalogEntry({ id: "data-split", kind: "dataset", ref: "data/scenarios.jsonl" });
		expect(again.fingerprint).toBe(ds.fingerprint);
		expect(again.created_at).toBe(ds.created_at);
		expect(reg.listCatalog().filter((e) => e.id === "data-split")).toHaveLength(1);

		// 同 id 异指纹抛错：数据内容漂移或仪器 model 变化都视为目录条目不可变
		writeDatasetFile(dir, "sc-001\nsc-002\n");
		expect(() => reg.addCatalogEntry({ id: "data-split", kind: "dataset", ref: "data/scenarios.jsonl" })).toThrow(
			/不可变/,
		);
		expect(() =>
			reg.addCatalogEntry({
				id: "inst-judge",
				kind: "instrument",
				ref: "https://api.example.com/v1",
				model: "glm-5",
			}),
		).toThrow(/不可变/);

		// 缺失文件抛错，错误信息给出期望位置
		expect(() => reg.addCatalogEntry({ id: "data-missing", kind: "dataset", ref: "data/nope.jsonl" })).toThrow(
			/期望位置/,
		);

		expect(reg.listCatalog("dataset").map((e) => e.id)).toEqual(["data-split"]);
		expect(reg.listActivity({}).map((a) => a.action)).toContain("catalog.add");
		reg.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("declareJob: exploratory run rejected; controlled run accepted; spec validated; job.json attached; spec_hash stable; redeclare after close", () => {
		const { reg, dir } = freshRegistry();
		setupCatalog(reg, dir);
		const spec = baseSpec();

		reg.createLine("exp");
		const expRun = reg.registerRun({ lineId: "exp" });
		expect(() => reg.declareJob(expRun.run_key, spec)).toThrow(/controlled/);

		const run = registerControlledRun(reg, "ctl");
		const job = reg.declareJob(run.run_key, spec);
		expect(job.id).toBe(`job-${run.run_key}`);
		expect(job.status).toBe("open");
		expect(job.run_key).toBe(run.run_key);
		expect(job.line_id).toBe("ctl");
		expect(job.spec_hash).toBe(shortHash(stableStringify(spec)));
		expect(job.closed_at ?? null).toBeNull();

		// 同 run 已有 open 作业 → 抛错，提示先 close
		expect(() => reg.declareJob(run.run_key, spec)).toThrow(/进行中的作业/);

		// 规格校验：populations 非空、members 非空、目录条目存在且 kind 匹配、聚合只支持 mean
		expect(() => reg.declareJob(run.run_key, { ...spec, populations: [] })).toThrow(/population/);
		expect(() =>
			reg.declareJob(run.run_key, { ...spec, populations: [{ id: "p", kind: "held_out", members: [] }] }),
		).toThrow(/members/);
		expect(() =>
			reg.declareJob(run.run_key, { ...spec, instruments: [{ role: "judge", catalog_id: "nope" }] }),
		).toThrow(/不存在/);
		expect(() =>
			reg.declareJob(run.run_key, { ...spec, instruments: [{ role: "judge", catalog_id: "data-split" }] }),
		).toThrow(/instrument/);
		expect(() => reg.declareJob(run.run_key, { ...spec, data: [{ catalog_id: "inst-judge", path: "x" }] })).toThrow(
			/dataset 或 eval/,
		);
		expect(() =>
			reg.declareJob(run.run_key, {
				...spec,
				// 负向用例：运行时校验只接受 mean，此处以断言绕过字面量类型以触发运行时拒绝
				aggregate: { stat: "median" as "mean", over: "score", metric: "m" },
			}),
		).toThrow(/mean/);

		// job.json 工件落位且 kind=job
		const artifact = reg.listArtifacts(run.run_key).find((a) => a.rel_path === "job.json");
		expect(artifact?.kind).toBe("job");
		expect(JSON.parse(readFileSync(join(reg.runDir(run.run_key), "job.json"), "utf-8"))).toEqual(spec);

		// 分节渲染：账本与提示词看到同一份规格
		const rendered = renderJobSpec(spec);
		expect(rendered).toContain("POPULATIONS");
		expect(rendered).toContain("sc-001, sc-002, sc-003");
		expect(rendered).toContain("INSTRUMENTS");
		expect(rendered).toContain("judge: inst-judge（min_calls: 2）");
		expect(rendered).toContain("DATA");
		expect(rendered).toContain("data-split: data/scenarios.jsonl");
		expect(rendered).toContain("AGGREGATE");
		expect(rendered).toContain("metric=weakness_total");

		// spec_hash 稳定：键序不同、内容等价的规格得到同一哈希
		const run2 = registerControlledRun(reg, "ctl");
		const shuffled = {
			aggregate: spec.aggregate,
			params: spec.params,
			data: spec.data,
			instruments: spec.instruments,
			populations: spec.populations,
			proxy: spec.proxy,
		};
		expect(reg.declareJob(run2.run_key, shuffled).spec_hash).toBe(job.spec_hash);

		// close 之后可再次声明（id 序号去重），getJobByRun 取最新一条（含 closed）
		const closed = reg.closeJob(job.id);
		expect(closed.status).toBe("closed");
		expect(closed.closed_at).toBeTruthy();
		expect(() => reg.closeJob(job.id)).toThrow(/open/);
		const redeclared = reg.declareJob(run.run_key, spec);
		expect(redeclared.id).toBe(`job-${run.run_key}-002`);
		expect(reg.getJobByRun(run.run_key)?.id).toBe(redeclared.id);
		expect(reg.listJobs({ runKey: run.run_key })).toHaveLength(2);
		expect(reg.listJobs({ runKey: run.run_key, status: "open" }).map((j) => j.id)).toEqual([redeclared.id]);

		const actions = reg.listActivity({}).map((a) => a.action);
		expect(actions).toContain("job.declare");
		expect(actions).toContain("job.close");
		reg.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("coverage reconcile: full coverage passes; missing member named; extra member flagged; missing artifact fails", () => {
		const { reg, dir } = freshRegistry();
		setupCatalog(reg, dir);
		const run = registerControlledRun(reg, "cov");
		const job = reg.declareJob(run.run_key, baseSpec());

		// 工件缺失：actual 为空集，note 注明
		let r = coverageReconcile(reg, reg.getJob(job.id)!);
		expect(r.status).toBe("fail");
		expect(r.note).toContain("工件缺失");
		expect(r.expected).toEqual({ members: ["sc-001", "sc-002", "sc-003"], count: 3 });
		expect(r.actual).toEqual({ members: [], count: 0 });

		// 全成员登记 → pass
		attachPerScenario(reg, run.run_key, [
			{ scenario_id: "sc-001", score: 1 },
			{ scenario_id: "sc-002", score: 0 },
			{ scenario_id: "sc-003", score: 1 },
		]);
		r = coverageReconcile(reg, reg.getJob(job.id)!);
		expect(r.status).toBe("pass");
		expect(r.note).toContain("覆盖完整");
		expect(r.actual).toEqual({ members: ["sc-001", "sc-002", "sc-003"], count: 3 });

		// 少登记一个 → fail 且 note 逐个点名缺失成员
		attachPerScenario(reg, run.run_key, [
			{ scenario_id: "sc-001", score: 1 },
			{ scenario_id: "sc-002", score: 0 },
		]);
		r = coverageReconcile(reg, reg.getJob(job.id)!);
		expect(r.status).toBe("fail");
		expect(r.note).toContain("missing: sc-003");
		expect(r.note).not.toContain("extra");

		// 多登记 → extra
		attachPerScenario(reg, run.run_key, [
			{ scenario_id: "sc-001", score: 1 },
			{ scenario_id: "sc-002", score: 0 },
			{ scenario_id: "sc-003", score: 1 },
			{ scenario_id: "sc-999", score: 0 },
		]);
		r = coverageReconcile(reg, reg.getJob(job.id)!);
		expect(r.status).toBe("fail");
		expect(r.note).toContain("extra: sc-999");
		reg.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("aggregation reconcile: recomputed mean matches ledger within tolerance; drift fails with expected/actual; empty leaves and missing metric fail", () => {
		const { reg, dir } = freshRegistry();
		setupCatalog(reg, dir);
		const run = registerControlledRun(reg, "agg");
		const job = reg.declareJob(run.run_key, baseSpec());

		// 工件缺失 → fail
		let r = aggregationReconcile(reg, job);
		expect(r.status).toBe("fail");
		expect(r.note).toContain("工件缺失");

		// 账本指标缺失 → fail
		attachPerScenario(reg, run.run_key, [
			{ scenario_id: "sc-001", score: 0.5 },
			{ scenario_id: "sc-002", score: 0.7 },
			{ scenario_id: "sc-003", score: 0.9 },
		]);
		r = aggregationReconcile(reg, job);
		expect(r.status).toBe("fail");
		expect(r.note).toContain("账本缺少指标 weakness_total");

		// 重算均值与账本一致 → pass
		reg.recordMetric(run.run_key, "weakness_total", 0.7);
		r = aggregationReconcile(reg, job);
		expect(r.status).toBe("pass");
		expect(r.expected).toBeCloseTo(0.7, 9);
		expect(r.actual).toBe(0.7);

		// 账本值漂移（修订后生效值）→ fail，expected=重算值 actual=账本值
		reg.recordMetric(run.run_key, "weakness_total", 0.9, { reviseReason: "用例模拟漂移" });
		r = aggregationReconcile(reg, job);
		expect(r.status).toBe("fail");
		expect(r.expected).toBeCloseTo(0.7, 9);
		expect(r.actual).toBe(0.9);

		// 叶子为空（score 缺失被过滤）→ fail
		attachPerScenario(reg, run.run_key, [{ scenario_id: "sc-001" }, { scenario_id: "sc-002" }]);
		r = aggregationReconcile(reg, job);
		expect(r.status).toBe("fail");
		expect(r.note).toContain("叶子为空");
		reg.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("provenance reconcile: compliant calls pass; violation and out-of-range model fail with line numbers; missing file fails; short count fails", () => {
		const { reg, dir } = freshRegistry();
		setupCatalog(reg, dir);
		const run = registerControlledRun(reg, "prov");
		const job = reg.declareJob(run.run_key, baseSpec());

		// 审计文件缺失 → fail（受控作业未观测到任何仪器调用）
		let r = provenanceReconcile(reg, job);
		expect(r.status).toBe("fail");
		expect(r.note).toContain("未观测到任何仪器调用");
		expect(r.expected).toEqual({ models: ["glm-4.7"], min_calls: { judge: 2 } });

		// ok 行 model 在允许集合内、计数达标 → pass
		writeAuditFile(reg, run.run_key, [
			{ ts: "t1", request_id: "r1", role: "judge", ok: true, response_model: "glm-4.7" },
			{ ts: "t2", request_id: "r2", role: "judge", ok: true, response_model: "glm-4.7" },
		]);
		r = provenanceReconcile(reg, job);
		expect(r.status).toBe("pass");
		expect(r.actual).toEqual({
			models: ["glm-4.7"],
			ok_calls: { judge: 2 },
			ok_request_ids: { judge: 2 },
			missing_request_ids: 0,
			duplicate_request_ids: 0,
			violations: [],
		});

		// 缺请求标识 → fail，计数无法按 id 复算
		writeAuditFile(reg, run.run_key, [
			{ ts: "t1", request_id: "r1", role: "judge", ok: true, response_model: "glm-4.7" },
			{ ts: "t2", role: "judge", ok: true, response_model: "glm-4.7" },
		]);
		r = provenanceReconcile(reg, job);
		expect(r.status).toBe("fail");
		expect(r.note).toContain("缺少请求标识");
		expect(r.note).toContain("行 2");

		// 请求标识重复 → fail
		writeAuditFile(reg, run.run_key, [
			{ ts: "t1", request_id: "r1", role: "judge", ok: true, response_model: "glm-4.7" },
			{ ts: "t2", request_id: "r1", role: "judge", ok: true, response_model: "glm-4.7" },
		]);
		r = provenanceReconcile(reg, job);
		expect(r.status).toBe("fail");
		expect(r.note).toContain("请求标识重复");

		// response_model 越界 → fail，note 列出违规行号与模型
		writeAuditFile(reg, run.run_key, [
			{ ts: "t1", request_id: "r1", role: "judge", ok: true, response_model: "glm-4.7" },
			{ ts: "t2", request_id: "r2", role: "judge", ok: true, response_model: "shadow-model" },
		]);
		r = provenanceReconcile(reg, job);
		expect(r.status).toBe("fail");
		expect(r.note).toContain("行 2");
		expect(r.note).toContain("shadow-model");

		// violation:true 行 → fail
		writeAuditFile(reg, run.run_key, [
			{ ts: "t1", request_id: "r1", role: "judge", ok: true, response_model: "glm-4.7" },
			{ ts: "t2", request_id: "r2", role: "judge", ok: true, response_model: "glm-4.7" },
			{ ts: "t3", request_id: "r3", role: "judge", ok: false, response_model: "glm-4.7", violation: true },
		]);
		r = provenanceReconcile(reg, job);
		expect(r.status).toBe("fail");
		expect(r.note).toContain("行 3");
		expect(r.note).toContain("violation");

		// 每 role 的 ok 调用数不足 min_calls → fail
		writeAuditFile(reg, run.run_key, [{ ts: "t1", request_id: "r1", role: "judge", ok: true, response_model: "glm-4.7" }]);
		r = provenanceReconcile(reg, job);
		expect(r.status).toBe("fail");
		expect(r.note).toContain("计数不足");
		expect(r.note).toContain("≥2");
		reg.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("provenance reconcile: job with empty instruments passes without reading audit file", () => {
		const { reg, dir } = freshRegistry();
		setupCatalog(reg, dir);
		const run = registerControlledRun(reg, "prov0");
		const job = reg.declareJob(run.run_key, { ...baseSpec(), instruments: [] });
		// 即使 runDir 里残留违规审计行，无仪器作业也不读 JSONL，直接 pass
		writeAuditFile(reg, run.run_key, [
			{ ts: "t1", role: "judge", ok: true, response_model: "shadow-model", violation: true },
		]);
		const r = provenanceReconcile(reg, reg.getJob(job.id)!);
		expect(r.status).toBe("pass");
		expect(r.note).toContain("作业未声明仪器");
		expect(r.expected).toEqual({ models: [], min_calls: {} });
		reg.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("runReconciliations writes four rows; latestReconciliations keeps one per kind; jobCompletionGate blocks on gaps and releases when all pass", () => {
		const { reg, dir } = freshRegistry();
		setupCatalog(reg, dir);
		const run = registerControlledRun(reg, "gate");

		// 无 job → block，reason 指向 lab_job_declare
		let gate = jobCompletionGate(reg, run.run_key);
		expect(gate?.block).toBe(true);
		expect(gate?.reason).toContain("lab_job_declare");

		const job = reg.declareJob(run.run_key, baseSpec());
		attachPerScenario(reg, run.run_key, [
			{ scenario_id: "sc-001", score: 1 },
			{ scenario_id: "sc-002", score: 0 },
			{ scenario_id: "sc-003", score: 1 },
		]);
		reg.recordMetric(run.run_key, "weakness_total", 2); // 故意记错：重算 mean 为 2/3
		const fp = "a".repeat(64);
		writeAuditFile(reg, run.run_key, [
			{ request_id: "r1", role: "judge", ok: true, status: 200, upstream_status: 200, upstream_id: "u1", response_model: "glm-4.7", response_sha256: "s1", upstream_header_names_sha256: fp },
			{ request_id: "r2", role: "judge", ok: true, status: 200, upstream_status: 200, upstream_id: "u2", response_model: "glm-4.7", response_sha256: "s2", upstream_header_names_sha256: fp },
			{ role: "probe", probe: "upstream-reject", ok: false, status: 400, upstream_status: 400 },
			{ role: "probe", probe: "upstream-unreachable", ok: false, status: 502 },
		]);
		writeClientAuditFile(reg, run.run_key, [
			{ role: "judge", ok: true, receipt: { request_id: "r1", http_status: 200, upstream_id: "u1", response_sha256: "s1", upstream_header_names_sha256: fp } },
			{ role: "judge", ok: true, receipt: { request_id: "r2", http_status: 200, upstream_id: "u2", response_sha256: "s2", upstream_header_names_sha256: fp } },
		]);

		writeIdentity(reg, run.run_key);
		const summary = runReconciliations(reg, reg.getJob(job.id)!);
		expect(summary.pass).toBe(false);
		expect(summary.failed).toEqual(["aggregation"]);
		expect(reg.listReconciliations({ jobId: job.id })).toHaveLength(4);
		expect(reg.listReconciliations({ jobId: job.id, kind: "aggregation" })).toHaveLength(1);

		// 有 fail → block，reason 含 kind
		gate = jobCompletionGate(reg, run.run_key);
		expect(gate?.block).toBe(true);
		expect(gate?.reason).toContain("aggregation");

		// latestReconciliations 每 kind 一条
		const latest = reg.latestReconciliations(job.id);
		expect(latest).toHaveLength(4);
		expect(latest.map((r) => r.kind).sort()).toEqual(["aggregation", "coverage", "pairing", "provenance"]);

		// 修正账本值后重跑对账：latest 取 id 最大的一条，门禁放行（作业保持 open 属正常）
		reg.recordMetric(run.run_key, "weakness_total", 2 / 3, { reviseReason: "对账修正" });
		const summary2 = runReconciliations(reg, reg.getJob(job.id)!);
		expect(summary2.pass).toBe(true);
		expect(summary2.failed).toEqual([]);
		expect(reg.listReconciliations({ jobId: job.id })).toHaveLength(8);
		expect(reg.latestReconciliations(job.id).every((r) => r.status === "pass")).toBe(true);
		expect(jobCompletionGate(reg, run.run_key)).toBeUndefined();
		expect(reg.getJob(job.id)?.status).toBe("open");

		// exploratory run 无作业也放行（门禁只作用于 controlled run）
		reg.createLine("free");
		const expRun = reg.registerRun({ lineId: "free" });
		expect(jobCompletionGate(reg, expRun.run_key)).toBeUndefined();

		expect(reg.listActivity({}).map((a) => a.action)).toContain("job.reconcile");
		reg.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("jobCompletionGate blocks when acceptance.metric differs from aggregate.metric and releases once they agree", () => {
		const { reg, dir } = freshRegistry();
		setupCatalog(reg, dir);
		const fp = "a".repeat(64);
		const prepare = (runKey: string): void => {
			attachPerScenario(reg, runKey, [
				{ scenario_id: "sc-001", score: 1 },
				{ scenario_id: "sc-002", score: 0 },
				{ scenario_id: "sc-003", score: 1 },
			]);
			reg.recordMetric(runKey, "weakness_total", 2 / 3);
			writeAuditFile(reg, runKey, [
				{ request_id: "r1", role: "judge", ok: true, status: 200, upstream_status: 200, upstream_id: "u1", response_model: "glm-4.7", response_sha256: "s1", upstream_header_names_sha256: fp },
				{ request_id: "r2", role: "judge", ok: true, status: 200, upstream_status: 200, upstream_id: "u2", response_model: "glm-4.7", response_sha256: "s2", upstream_header_names_sha256: fp },
				{ role: "probe", probe: "upstream-reject", ok: false, status: 400, upstream_status: 400 },
				{ role: "probe", probe: "upstream-unreachable", ok: false, status: 502 },
			]);
			writeClientAuditFile(reg, runKey, [
				{ role: "judge", ok: true, receipt: { request_id: "r1", http_status: 200, upstream_id: "u1", response_sha256: "s1", upstream_header_names_sha256: fp } },
				{ role: "judge", ok: true, receipt: { request_id: "r2", http_status: 200, upstream_id: "u2", response_sha256: "s2", upstream_header_names_sha256: fp } },
			]);
			writeIdentity(reg, runKey);
		};

		// 验收量 balanced_accuracy 与声明的聚合指标 weakness_total 不一致：对账全 pass 仍 block
		const mismatchRun = registerControlledRun(reg, "accept-mismatch");
		const mismatchJob = reg.declareJob(mismatchRun.run_key, {
			...baseSpec(),
			acceptance: { metric: "balanced_accuracy", threshold: 0.85 },
		});
		prepare(mismatchRun.run_key);
		const summary = runReconciliations(reg, reg.getJob(mismatchJob.id)!);
		expect(summary.pass).toBe(true);
		const gate = jobCompletionGate(reg, mismatchRun.run_key);
		expect(gate?.block).toBe(true);
		expect(gate?.reason).toContain("acceptance.metric=balanced_accuracy");
		expect(gate?.reason).toContain("lab_job_close");
		expect(renderJobSpec(JSON.parse(reg.getJob(mismatchJob.id)!.spec))).toContain("metric=balanced_accuracy");

		// 关闭旧作业、以两者一致的新 spec 重声明并重跑（同 run）：门禁放行
		reg.closeJob(mismatchJob.id);
		const alignedJob = reg.declareJob(mismatchRun.run_key, {
			...baseSpec(),
			acceptance: { metric: "weakness_total", threshold: 2 / 3 },
		});
		// 第二份 run 的证据（同 run 的指标与工件已存在，直接重跑对账即可）
		const summary2 = runReconciliations(reg, reg.getJob(alignedJob.id)!);
		expect(summary2.pass).toBe(true);
		expect(jobCompletionGate(reg, mismatchRun.run_key)).toBeUndefined();

		reg.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("pairingReconcile: pairs both audits by request id; requires receipts, header fingerprint and both probes", () => {
		const { reg, dir } = freshRegistry();
		setupCatalog(reg, dir);
		const run = registerControlledRun(reg, "pair");
		const job = reg.declareJob(run.run_key, baseSpec());
		const fp = "b".repeat(64);
		const proxyRows = (extra: unknown[] = []) => [
			{ request_id: "r1", role: "judge", ok: true, status: 200, upstream_status: 200, upstream_id: "u1", response_sha256: "s1", upstream_header_names_sha256: fp },
			...extra,
			{ role: "probe", probe: "upstream-reject", ok: false, status: 400, upstream_status: 400 },
			{ role: "probe", probe: "upstream-unreachable", ok: false, status: 502 },
		];
		const clientRows = (receipt: Record<string, unknown>) => [
			{ role: "judge", ok: true, receipt: { request_id: "r1", http_status: 200, upstream_id: "u1", response_sha256: "s1", upstream_header_names_sha256: fp, ...receipt } },
		];

		writeIdentity(reg, run.run_key);
		writeAuditFile(reg, run.run_key, proxyRows());
		writeClientAuditFile(reg, run.run_key, clientRows({}));
		expect(pairingReconcile(reg, job).status).toBe("pass");

		// 扁平行：客户端审计不嵌套 receipt 时同样可配对
		writeClientAuditFile(reg, run.run_key, [
			{ role: "judge", ok: true, request_id: "r1", http_status: 200, upstream_id: "u1", response_sha256: "s1", upstream_header_names_sha256: fp },
		]);
		expect(pairingReconcile(reg, job).status).toBe("pass");

		// 客户端回执缺少上游响应头指纹：无法核对非响应体字段，fail
		writeClientAuditFile(reg, run.run_key, clientRows({ upstream_header_names_sha256: undefined }));
		const missing = pairingReconcile(reg, job);
		expect(missing.status).toBe("fail");
		expect(missing.note).toContain("响应头指纹");

		// 代理多一条测量行：配不上对，fail
		writeAuditFile(
			reg,
			run.run_key,
			proxyRows([
				{ request_id: "r9", role: "judge", ok: true, status: 200, upstream_status: 200, upstream_id: "u9", response_sha256: "s9", upstream_header_names_sha256: fp },
			]),
		);
		writeClientAuditFile(reg, run.run_key, clientRows({}));
		const unpaired = pairingReconcile(reg, job);
		expect(unpaired.status).toBe("fail");
		expect(unpaired.note).toContain("配对不完整");

		// 回执不一致：状态码不同，fail
		writeAuditFile(reg, run.run_key, proxyRows());
		writeClientAuditFile(reg, run.run_key, clientRows({ http_status: 500 }));
		const mismatch = pairingReconcile(reg, job);
		expect(mismatch.status).toBe("fail");
		expect(mismatch.note).toContain("回执");

		// 缺少 502 探测行：上游不可达路径未观测，fail
		writeAuditFile(reg, run.run_key, [
			{ request_id: "r1", role: "judge", ok: true, status: 200, upstream_status: 200, upstream_id: "u1", response_sha256: "s1", upstream_header_names_sha256: fp },
			{ role: "probe", probe: "upstream-reject", ok: false, status: 400, upstream_status: 400 },
		]);
		writeClientAuditFile(reg, run.run_key, clientRows({}));
		const no502 = pairingReconcile(reg, job);
		expect(no502.status).toBe("fail");
		expect(no502.note).toContain("502");
	});

	test("pairingReconcile: proxy identity and probe status are checked against the declared spec", () => {
		const { reg, dir } = freshRegistry();
		setupCatalog(reg, dir);
		const run = registerControlledRun(reg, "pair2");
		const fp = "c".repeat(64);
		const proxy = (rejectStatus: number) => [
			{ request_id: "r1", role: "judge", ok: true, status: 200, upstream_status: 200, upstream_id: "u1", response_sha256: "s1", upstream_header_names_sha256: fp },
			{ role: "probe", probe: "upstream-reject", ok: false, status: rejectStatus, upstream_status: rejectStatus },
			{ role: "probe", probe: "upstream-unreachable", ok: false, status: 502 },
		];
		const client = [
			{ role: "judge", ok: true, request_id: "r1", status: 200, upstream_id: "u1", response_sha256: "s1", upstream_header_names_sha256: fp },
		];
		writeAuditFile(reg, run.run_key, proxy(400));
		writeClientAuditFile(reg, run.run_key, client);

		// 作业未声明 proxy 指纹：fail-closed，提示补声明
		const noDecl = reg.declareJob(run.run_key, { ...baseSpec(), proxy: undefined });
		const missingDecl = pairingReconcile(reg, noDecl);
		expect(missingDecl.status).toBe("fail");
		expect(missingDecl.note).toContain("proxy");
		reg.closeJob(noDecl.id);

		// 声明了但身份文件缺失：fail
		const job = reg.declareJob(run.run_key, baseSpec());
		const noIdentity = pairingReconcile(reg, job);
		expect(noIdentity.status).toBe("fail");
		expect(noIdentity.note).toContain("identity");

		// 身份哈希与声明不符：fail
		writeIdentity(reg, run.run_key, "9".repeat(64));
		const drifted = pairingReconcile(reg, job);
		expect(drifted.status).toBe("fail");
		expect(drifted.note).toContain("源码哈希");

		// 声明与实测一致、探测状态符合声明：pass
		writeIdentity(reg, run.run_key);
		expect(pairingReconcile(reg, job).status).toBe("pass");

		// 探测状态与声明不符：常量判据不再放行 401
		writeAuditFile(reg, run.run_key, proxy(401));
		const authReject = pairingReconcile(reg, job);
		expect(authReject.status).toBe("fail");
		expect(authReject.note).toContain("401");

		// 任务书把预期改为 401 后，同一份工件按声明核对通过
		reg.closeJob(job.id);
		const declared401 = reg.declareJob(run.run_key, {
			...baseSpec(),
			probes: { expect_status: { upstream_reject: 401, upstream_unreachable: 502 } },
		});
		expect(pairingReconcile(reg, declared401).status).toBe("pass");
		reg.closeJob(declared401.id);

		// 模块哈希声明了才核对：声明与实测不符时 fail
		writeIdentity(reg, run.run_key, ID_SRC, "8".repeat(64));
		const moduleDrift = reg.declareJob(run.run_key, { ...baseSpec(), proxy: { source_sha256: ID_SRC, module_sha256: ID_MODULE } });
		const moduleCheck = pairingReconcile(reg, moduleDrift);
		expect(moduleCheck.status).toBe("fail");
		expect(moduleCheck.note).toContain("模块哈希");
		reg.closeJob(moduleDrift.id);
		reg.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("tier: LAB_TIER=controlled registers a controlled run; unset defaults to exploratory; explicit input wins over env", () => {
		const { reg, dir } = freshRegistry();
		reg.createLine("t1");
		process.env.LAB_TIER = "controlled";
		expect(reg.registerRun({ lineId: "t1" }).tier).toBe("controlled");
		delete process.env.LAB_TIER;
		expect(reg.registerRun({ lineId: "t1" }).tier).toBe("exploratory");

		process.env.LAB_TIER = "controlled";
		expect(reg.registerRun({ lineId: "t1", tier: "exploratory" }).tier).toBe("exploratory");
		delete process.env.LAB_TIER;
		reg.close();
		rmSync(dir, { recursive: true, force: true });
	});
});
