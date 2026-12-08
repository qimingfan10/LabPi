import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { compareLines, compareScenarios } from "@earendil-works/pi-lab";
import { afterAll, afterEach, describe, expect, test } from "vitest";
import type { ExtensionToolContext } from "../src/core/extensions/types.ts";
import {
	buildLabStateCard,
	createLabToolDefinitions,
	getLabRegistry,
	labBeforeToolCheck,
} from "../src/core/tools/lab.ts";

/**
 * 受控作业（controlled tier）接入工具层的门禁：目录 router 专属、受控评测前置
 * （先 lab_job_declare 才能跑评测）、完成对账门禁（三类对账 fail-closed）、
 * exploratory 隔离（禁止进入比较与判断引用）。此前 job/catalog/对账账本层
 * 已由 lab 包测试覆盖，本文件只验证工具层接线与门禁行为。
 *
 * getLabRegistry 是模块级单例（按首次 cwd 绑定），本文件共用一个临时目录，
 * 每个用例自行清理 env（含 LAB_TIER / LAB_ROLE / LAB_LINE_ID）。
 */
const dir = mkdtempSync(join(tmpdir(), "pi-lab-job-gate-"));

const tools = Object.fromEntries(createLabToolDefinitions(dir).map((t) => [t.name, t]));
const ctx = {} as ExtensionToolContext;

function payload(result: AgentToolResult<undefined>): any {
	return JSON.parse((result.content[0] as { text: string }).text);
}

/** 在受控线上登记一个 run：LAB_TIER=controlled 时按环境解析 tier */
function registerRun(lineId: string, title?: string) {
	const reg = getLabRegistry(dir);
	if (!reg.getLine(lineId)) reg.createLine(lineId);
	return reg.registerRun({ lineId, title });
}

afterEach(() => {
	delete process.env.LAB_TIER;
	delete process.env.LAB_ROLE;
	delete process.env.LAB_LINE_ID;
});

afterAll(() => {
	// 单例 registry 仍持有 sqlite 句柄，Windows 下先关闭再删目录
	try {
		getLabRegistry(dir).close();
	} catch {
		// registry 未创建或已关闭
	}
	rmSync(dir, { recursive: true, force: true });
});

describe("lab job gate", () => {
	test("catalog: registration works without LAB_ROLE and is router-only under any role", async () => {
		// dataset 条目指纹锚定文件内容：先把被引用的文件放到项目根
		mkdirSync(join(dir, "data"), { recursive: true });
		writeFileSync(join(dir, "data", "scenarios.jsonl"), '{"scenario_id":"s1"}\n', "utf-8");

		const inst = await tools.lab_catalog_register.execute(
			"t",
			{ id: "inst-judge", kind: "instrument", ref: "https://api.example.com/v1", model: "glm-4.7" },
			undefined,
			undefined,
			ctx,
		);
		expect(payload(inst)).toMatchObject({ id: "inst-judge", kind: "instrument", model: "glm-4.7" });

		const ds = await tools.lab_catalog_register.execute(
			"t",
			{ id: "data-split", kind: "dataset", ref: "data/scenarios.jsonl", meta: '{"n":1}' },
			undefined,
			undefined,
			ctx,
		);
		const dsRow = payload(ds);
		expect(dsRow.kind).toBe("dataset");
		expect(dsRow.fingerprint).toBeTruthy();

		const list = await tools.lab_catalog_list.execute("t", {}, undefined, undefined, ctx);
		const listText = (list.content[0] as { text: string }).text;
		expect(listText).toContain("inst-judge");
		expect(listText).toContain("data-split");

		// 任意角色（含 executor）都禁止登记目录：执行者只引用 catalog_id
		process.env.LAB_ROLE = "executor";
		const blocked = labBeforeToolCheck(dir, "lab_catalog_register", {
			id: "inst-x",
			kind: "instrument",
			ref: "https://x",
		});
		expect(blocked?.block).toBe(true);
		expect(blocked?.reason).toContain("router");
	});

	test("controlled run: eval requires a declared job; after declare it runs with run-identity env only", async () => {
		process.env.LAB_TIER = "controlled";
		const run = registerRun("job-line-2", "controlled eval fixture");
		expect(run.tier).toBe("controlled");

		// 纯计算脚本：打印 RESULT_JSON，并回显受控 env 注入情况（无声明仪器 → 只注入两键）
		writeFileSync(
			join(dir, "eval_ok.py"),
			'import json, os\nprint("RESULT_JSON: " + json.dumps({"m": 1, "has_token": "LAB_INSTRUMENT_TOKEN" in os.environ, "has_run_key": "LAB_RUN_KEY" in os.environ, "has_runs_root": "LAB_RUNS_ROOT" in os.environ}))\n',
			"utf-8",
		);

		// 未声明作业：beforeToolCheck 门禁拦 + 工具层 format_violation 双保险
		const gateBlocked = labBeforeToolCheck(dir, "lab_eval_run_python", { run_key: run.run_key });
		expect(gateBlocked?.block).toBe(true);
		expect(gateBlocked?.reason).toContain("lab_job_declare");

		const refused = await tools.lab_eval_run_python.execute(
			"t",
			{ run_key: run.run_key, script: "eval_ok.py" },
			undefined,
			undefined,
			ctx,
		);
		expect(payload(refused)).toMatchObject({ ok: false, failClass: "format_violation" });

		// 声明作业：populations + 聚合，无仪器
		const declared = await tools.lab_job_declare.execute(
			"t",
			{
				run_key: run.run_key,
				spec: JSON.stringify({
					populations: [{ id: "p-main", kind: "main", members: ["s1"] }],
					instruments: [],
					aggregate: { stat: "mean", over: "scenario", metric: "m" },
				}),
			},
			undefined,
			undefined,
			ctx,
		);
		const job = payload(declared);
		expect(job.job).toMatch(/^job-/);
		expect(job.spec_hash).toBeTruthy();
		expect(job.spec_rendered).toContain("POPULATIONS");

		// 声明后门禁放行，评测可执行
		expect(labBeforeToolCheck(dir, "lab_eval_run_python", { run_key: run.run_key })).toBeUndefined();
		const executed = await tools.lab_eval_run_python.execute(
			"t",
			{ run_key: run.run_key, script: "eval_ok.py" },
			undefined,
			undefined,
			ctx,
		);
		const out = payload(executed);
		expect(out.ok).toBe(true);
		expect(out.recon).toBeDefined();
		// 无声明仪器：只注入 LAB_RUN_KEY / LAB_RUNS_ROOT，token 键缺席
		expect(out.stdoutTail).toContain('"has_token": false');
		expect(out.stdoutTail).toContain('"has_run_key": true');
		expect(out.stdoutTail).toContain('"has_runs_root": true');
	}, 30000);

	test("controlled run: coverage fail blocks completion; after leaves are complete the gate releases", async () => {
		process.env.LAB_TIER = "controlled";
		const run = registerRun("job-line-3", "coverage gate fixture");

		// 状态卡：受控 running run 未声明作业
		expect(buildLabStateCard(dir)).toContain("未声明作业");

		await tools.lab_job_declare.execute(
			"t",
			{
				run_key: run.run_key,
				spec: JSON.stringify({
					populations: [{ id: "p-main", kind: "main", members: ["s1", "s2", "s3"] }],
					instruments: [],
					aggregate: { stat: "mean", over: "scenario", metric: "weakness_total" },
				}),
			},
			undefined,
			undefined,
			ctx,
		);

		// 只登记部分叶子：coverage fail 落账（aggregation 同步重算），不阻断登记
		const partial = await tools.lab_record_scenario_scores.execute(
			"t",
			{
				run_key: run.run_key,
				metric_name: "weakness_total",
				scores: [
					{ scenario_id: "s1", score: 0.2 },
					{ scenario_id: "s2", score: 0.4 },
				],
			},
			undefined,
			undefined,
			ctx,
		);
		const partialOut = payload(partial);
		expect(partialOut.reconciliation.coverage.status).toBe("fail");
		expect(partialOut.reconciliation.coverage.note).toContain("s3");
		expect(partialOut.reconciliation.aggregation.status).toBe("pass");

		// 状态卡：对账 fail 进入 Attention 与 完成被拦
		const card = buildLabStateCard(dir);
		expect(card).toContain("对账 fail");
		expect(card).toContain("对账未过");

		// 先满足既有完成门禁（council approved + 手工证据），再观察受控对账拦截
		const opened = await tools.lab_council_open.execute(
			"t",
			{ run_key: run.run_key, topic: "评审受控作业完成声明" },
			undefined,
			undefined,
			ctx,
		);
		const council = payload(opened) as { id: string };
		// 裁决场构成：auditor 质疑、executor 回应、chair 确认发言入账后裁决才有效
		process.env.LAB_ROLE = "auditor";
		await tools.lab_council_post.execute(
			"t",
			{ council_id: council.id, content: "叶子覆盖与聚合是否与账本一致？", refs: run.run_key, severity: "advisory" },
			undefined,
			undefined,
			ctx,
		);
		process.env.LAB_ROLE = "executor";
		await tools.lab_council_post.execute(
			"t",
			{ council_id: council.id, content: "叶子已登记，聚合值与账本一致", refs: run.run_key },
			undefined,
			undefined,
			ctx,
		);
		process.env.LAB_ROLE = "chair";
		await tools.lab_council_post.execute(
			"t",
			{ council_id: council.id, content: "质证完整，进入裁决" },
			undefined,
			undefined,
			ctx,
		);
		await tools.lab_council_verdict.execute(
			"t",
			{ council_id: council.id, verdict: "approved", note: "叶子与目标逐项对照通过", refs: run.run_key },
			undefined,
			undefined,
			ctx,
		);
		delete process.env.LAB_ROLE;
		getLabRegistry(dir).setVerification(run.run_key, "verified", "fixture 复核通过");

		const complete = {
			run_key: run.run_key,
			status: "completed",
			evidence_class: "manual",
			note: "人工核对 results/per_scenario.json",
		};
		const blocked = labBeforeToolCheck(dir, "lab_update_run", complete);
		expect(blocked?.block).toBe(true);
		expect(blocked?.reason).toContain("coverage");

		// 补齐叶子（更正登记需 revise_reason），coverage 与 aggregation 重算 pass
		await tools.lab_record_scenario_scores.execute(
			"t",
			{
				run_key: run.run_key,
				metric_name: "weakness_total",
				scores: [
					{ scenario_id: "s1", score: 0.2 },
					{ scenario_id: "s2", score: 0.4 },
					{ scenario_id: "s3", score: 0.6 },
				],
				revise_reason: "补齐 s3 叶子后重登聚合值",
			},
			undefined,
			undefined,
			ctx,
		);
		// 三类对账补齐（provenance 此前未对账）
		const recon = await tools.lab_reconcile_run.execute("t", { run_key: run.run_key }, undefined, undefined, ctx);
		expect(payload(recon)).toMatchObject({ pass: true, failed: [] });

		// 对账全 pass：完成门禁放行
		expect(labBeforeToolCheck(dir, "lab_update_run", complete)).toBeUndefined();
	});

	test("exploratory isolation: metrics fine, claims and comparisons referencing the run are blocked", async () => {
		const run = registerRun("exp-line-4", "exploratory fixture");
		expect(run.tier ?? "exploratory").toBe("exploratory");

		const metric = await tools.lab_record_metric.execute(
			"t",
			{ run_key: run.run_key, name: "probe", value: 1 },
			undefined,
			undefined,
			ctx,
		);
		expect(payload(metric).metric.name).toBe("probe");

		// claim evidence 引用 exploratory run → 拦
		const claimBlocked = labBeforeToolCheck(dir, "lab_record_claim", {
			statement: "s",
			evidence: [run.run_key],
		});
		expect(claimBlocked?.block).toBe(true);
		expect(claimBlocked?.reason).toContain("exploratory");

		// 对象形式 {run_key} 同样解析 → 拦
		const claimObjBlocked = labBeforeToolCheck(dir, "lab_record_claim", {
			statement: "s",
			evidence: [{ run_key: run.run_key }],
		});
		expect(claimObjBlocked?.block).toBe(true);

		// 线级比较涉及该线 → 拦；run 级配对 → 拦
		const lineBlocked = labBeforeToolCheck(dir, "lab_compare_lines", {
			line_a: "exp-line-4",
			line_b: "exp-line-4",
		});
		expect(lineBlocked?.block).toBe(true);
		expect(lineBlocked?.reason).toContain(run.run_key);

		const runsBlocked = labBeforeToolCheck(dir, "lab_compare_runs", {
			run_a: run.run_key,
			run_b: run.run_key,
		});
		expect(runsBlocked?.block).toBe(true);
		expect(runsBlocked?.reason).toContain("exploratory");
	});

	test("reconcile_run lists the four kinds; job_get renders spec and reconciliation summary", async () => {
		process.env.LAB_TIER = "controlled";
		const run = registerRun("job-line-5", "reconcile view fixture");
		await tools.lab_job_declare.execute(
			"t",
			{
				run_key: run.run_key,
				spec: JSON.stringify({
					populations: [{ id: "p-main", kind: "main", members: ["s1"] }],
					instruments: [],
					params: { temperature: 0 },
					aggregate: { stat: "mean", over: "scenario", metric: "acc" },
				}),
			},
			undefined,
			undefined,
			ctx,
		);
		await tools.lab_record_scenario_scores.execute(
			"t",
			{
				run_key: run.run_key,
				metric_name: "acc",
				scores: [{ scenario_id: "s1", score: 0.5 }],
			},
			undefined,
			undefined,
			ctx,
		);

		const recon = await tools.lab_reconcile_run.execute("t", { run_key: run.run_key }, undefined, undefined, ctx);
		const reconOut = payload(recon);
		expect(reconOut.pass).toBe(true);
		expect(reconOut.failed).toEqual([]);
		expect(reconOut.results.map((r: { kind: string }) => r.kind)).toEqual([
			"coverage",
			"aggregation",
			"provenance",
			"pairing",
		]);

		const shown = await tools.lab_job_get.execute("t", { run_key: run.run_key }, undefined, undefined, ctx);
		const shownText = (shown.content[0] as { text: string }).text;
		expect(shownText).toContain("POPULATIONS");
		expect(shownText).toContain("PARAMS");
		expect(shownText).toContain("AGGREGATE");
		expect(shownText).toContain("RECONCILIATIONS");
		expect(shownText).toContain("coverage [pass]");
		expect(shownText).toContain("provenance [pass]");

		// close 之后同 run 可重开新作业
		const closed = await tools.lab_job_close.execute(
			"t",
			{ job_id: `job-${run.run_key}` },
			undefined,
			undefined,
			ctx,
		);
		expect(payload(closed)).toMatchObject({ status: "closed" });
	});

	test("compare layer filters exploratory runs (compare.ts) consistent with the gate", () => {
		const reg = getLabRegistry(dir);
		const expRunKey = reg.listRuns("exp-line-4")[0]!.run_key;
		// compareLines 跳过 exploratory run 并加 warning
		const lineCmp = compareLines(reg, "exp-line-4", "exp-line-4");
		expect(lineCmp.warnings.some((w) => w.includes("exploratory"))).toBe(true);
		expect(lineCmp.runsA).toHaveLength(0);
		// compareScenarios 读 exploratory run 工件前抛错，消息与门禁一致
		expect(() => compareScenarios(reg, expRunKey, expRunKey)).toThrow(/exploratory run 是探索数据/);
	});
});
