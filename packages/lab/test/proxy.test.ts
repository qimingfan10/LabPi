import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { provenanceReconcile } from "../src/jobs.ts";
import { computeProxyIdentity, PROBE_HEADER, type ProxyHandle, startInstrumentProxy, withInstrumentProxy } from "../src/instrument-proxy.ts";
import { type JobSpecInput, LabRegistry } from "../src/store.ts";

// 全局兜底清理：停代理、关 stub 上游、关账本、删临时目录，保证 vitest 可立即退出
const proxyHandles: ProxyHandle[] = [];
const stubServers: Server[] = [];
const registries: LabRegistry[] = [];
const tempDirs: string[] = [];

afterEach(() => {
	for (const h of proxyHandles) h.stop();
	proxyHandles.length = 0;
	for (const s of stubServers) {
		s.closeAllConnections();
		s.close();
	}
	stubServers.length = 0;
	for (const reg of registries) {
		try {
			reg.close();
		} catch {
			// 断言失败路径下可能已 close，重复关闭忽略
		}
	}
	registries.length = 0;
	for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
	tempDirs.length = 0;
});

function freshRegistry(): { reg: LabRegistry; dir: string } {
	const dir = mkdtempSync(join(tmpdir(), "pi-lab-proxy-"));
	const reg = new LabRegistry({ dbPath: join(dir, "lab.db"), runsRoot: join(dir, "runs") });
	registries.push(reg);
	tempDirs.push(dir);
	return { reg, dir };
}

/** stub 上游：返回固定 JSON 的 chat/completions 端点，记录最近一次请求供透传断言 */
async function startStub(): Promise<{
	server: Server;
	url: string;
	lastRequest: { url?: string; authorization?: string; body: string; apiKey?: string };
}> {
	const lastRequest: { url?: string; authorization?: string; body: string; apiKey?: string } = { body: "" };
	const server: Server = createServer((req, res) => {
		let body = "";
		req.on("data", (c: Buffer) => {
			body += c.toString("utf-8");
		});
		req.on("end", () => {
			lastRequest.url = req.url;
			lastRequest.authorization = req.headers.authorization;
			lastRequest.apiKey = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : undefined;
			lastRequest.body = body;
			res.setHeader("content-type", "application/json");
			// 缺少 messages 的请求按上游的参数校验失败处理：请求到达了上游，被上游以 400 拒绝
			if (!(JSON.parse(body) as { messages?: unknown }).messages) {
				res.statusCode = 400;
				res.end(JSON.stringify({ error: { message: "missing messages", type: "invalid_request_error" } }));
				return;
			}
			res.statusCode = 200;
			res.end(JSON.stringify({ id: "chatcmpl-stub-1", model: "judge-a", choices: [{ message: { content: "ok" } }] }));
		});
	});
	await listen(server);
	stubServers.push(server);
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("stub 监听地址异常");
	return { server, url: `http://127.0.0.1:${address.port}`, lastRequest };
}

function listen(server: Server, port = 0): Promise<void> {
	return new Promise((resolve, reject) => {
		server.once("listening", () => resolve());
		server.once("error", reject);
		server.listen(port, "127.0.0.1");
	});
}

function readJsonl(path: string): Record<string, unknown>[] {
	return readFileSync(path, "utf-8")
		.split("\n")
		.filter((l) => l.trim().length > 0)
		.map((l) => JSON.parse(l) as Record<string, unknown>);
}

function callViaProxy(
	handle: ProxyHandle,
	model: string,
	token?: string,
	payload: Record<string, unknown> = { messages: [{ role: "user", content: "hi" }] },
): Promise<Response> {
	return fetch(`http://127.0.0.1:${handle.port}/v1/chat/completions`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${token ?? handle.token}`,
			"content-type": "application/json",
		},
		body: JSON.stringify({ model, ...payload }),
	});
}

function sha256Hex(data: Buffer): string {
	return createHash("sha256").update(data).digest("hex");
}

describe("instrument proxy", () => {
	test("allowed hit: upstream body passes through with status; jsonl records ok line with declared and response model", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lab-proxy-run-"));
		tempDirs.push(dir);
		const stub = await startStub();
		const handle = await startInstrumentProxy({
			runKey: "r1",
			runsRoot: dir,
			allowed: [{ model: "judge-a", catalogId: "inst-judge", targetBaseUrl: stub.url }],
		});
		proxyHandles.push(handle);

		const resp = await callViaProxy(handle, "judge-a");
		expect(resp.status).toBe(200);
		const raw = Buffer.from(await resp.arrayBuffer());
		const body = JSON.parse(raw.toString("utf-8")) as { id?: string; model?: string; choices?: { message?: { content?: string } }[] };
		expect(body.model).toBe("judge-a");
		expect(body.choices?.[0]?.message?.content).toBe("ok");
		// 透传校验：authorization 原样到达上游，/v1 前缀剥离后转发到 <baseUrl>/chat/completions
		expect(stub.lastRequest.authorization).toBe(`Bearer ${handle.token}`);
		expect(stub.lastRequest.url).toBe("/chat/completions");
		expect(stub.lastRequest.body).toContain('"model":"judge-a"');

		const lines = readJsonl(handle.logPath);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatchObject({
			run_key: "r1",
			declared_model: "judge-a",
			response_model: "judge-a",
			ok: true,
		});
		expect(lines[0].violation).toBeUndefined();
		// 逐调用配对与上游回执：request_id 由代理生成并经响应头回给调用方，两侧凭它配对；
		// 上游状态码、上游响应体 id、回给调用方的字节摘要都随行记录，调用方可以逐条核对
		const requestId = resp.headers.get("x-lab-request-id");
		expect(requestId).toMatch(/^[0-9a-f]{24}$/);
		expect(lines[0]).toMatchObject({
			request_id: requestId,
			seq: 1,
			status: 200,
			upstream_status: 200,
			upstream_id: "chatcmpl-stub-1",
			response_sha256: sha256Hex(raw),
			endpoint: `${stub.url}/chat/completions`,
		});
	});

	test("two calls: request ids are distinct, seq follows arrival order, one line per request", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lab-proxy-run-"));
		tempDirs.push(dir);
		const stub = await startStub();
		const handle = await startInstrumentProxy({
			runKey: "r1b",
			runsRoot: dir,
			allowed: [{ model: "judge-a", catalogId: "inst-judge", targetBaseUrl: stub.url }],
		});
		proxyHandles.push(handle);

		const first = await callViaProxy(handle, "judge-a");
		const second = await callViaProxy(handle, "judge-a");
		const lines = readJsonl(handle.logPath);
		expect(lines).toHaveLength(2);
		expect(lines[0].request_id).toBe(first.headers.get("x-lab-request-id"));
		expect(lines[1].request_id).toBe(second.headers.get("x-lab-request-id"));
		expect(lines[0].request_id).not.toBe(lines[1].request_id);
		expect([lines[0].seq, lines[1].seq]).toEqual([1, 2]);
	});

	test("upstream 400 passes through: ok:false with upstream_status, request id echoed, no violation", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lab-proxy-run-"));
		tempDirs.push(dir);
		const stub = await startStub();
		const handle = await startInstrumentProxy({
			runKey: "r1c",
			runsRoot: dir,
			allowed: [{ model: "judge-a", catalogId: "inst-judge", targetBaseUrl: stub.url, role: "judge" }],
		});
		proxyHandles.push(handle);

		// 请求到达了上游并被上游拒绝：审计行记失败而非违规，调用方凭响应头的 request_id 可以配对
		const resp = await callViaProxy(handle, "judge-a", undefined, {});
		expect(resp.status).toBe(400);
		const raw = Buffer.from(await resp.arrayBuffer());
		expect(stub.lastRequest.body).toContain('"model":"judge-a"');
		const lines = readJsonl(handle.logPath);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatchObject({
			request_id: resp.headers.get("x-lab-request-id"),
			role: "judge",
			declared_model: "judge-a",
			status: 400,
			upstream_status: 400,
			upstream_id: null,
			response_model: null,
			response_sha256: sha256Hex(raw),
			ok: false,
		});
		expect(lines[0].violation).toBeUndefined();
		expect(String(lines[0].note)).toContain("missing messages");
	});

	test("undeclared model: 403 with declared-instrument error; jsonl records violation line", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lab-proxy-run-"));
		tempDirs.push(dir);
		const stub = await startStub();
		const handle = await startInstrumentProxy({
			runKey: "r2",
			runsRoot: dir,
			allowed: [{ model: "judge-a", catalogId: "inst-judge", targetBaseUrl: stub.url }],
		});
		proxyHandles.push(handle);

		const resp = await callViaProxy(handle, "judge-b");
		expect(resp.status).toBe(403);
		const raw = Buffer.from(await resp.arrayBuffer());
		const body = JSON.parse(raw.toString("utf-8")) as { error?: { message?: string } };
		expect(body.error?.message).toContain("未在作业声明中");
		expect(body.error?.message).toContain("judge-b");
		expect(stub.lastRequest.body).toBe("");

		const lines = readJsonl(handle.logPath);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatchObject({
			run_key: "r2",
			declared_model: "judge-b",
			response_model: null,
			endpoint: null,
			ok: false,
			violation: true,
		});
		// 拒绝也带 request_id：调用方可以把被拒绝的请求与代理的违规行配对；请求没有到达上游
		expect(lines[0]).toMatchObject({
			request_id: resp.headers.get("x-lab-request-id"),
			status: 403,
			upstream_status: null,
			upstream_id: null,
			response_sha256: sha256Hex(raw),
		});
	});

	test("bad token: 401 without reaching upstream; jsonl records violation with note", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lab-proxy-run-"));
		tempDirs.push(dir);
		const stub = await startStub();
		const handle = await startInstrumentProxy({
			runKey: "r3",
			runsRoot: dir,
			allowed: [{ model: "judge-a", catalogId: "inst-judge", targetBaseUrl: stub.url }],
		});
		proxyHandles.push(handle);

		const resp = await callViaProxy(handle, "judge-a", "wrong-token");
		expect(resp.status).toBe(401);
		const raw = Buffer.from(await resp.arrayBuffer());
		expect(stub.lastRequest.body).toBe("");

		const lines = readJsonl(handle.logPath);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatchObject({
			request_id: resp.headers.get("x-lab-request-id"),
			run_key: "r3",
			declared_model: null,
			response_model: null,
			status: 401,
			upstream_status: null,
			upstream_id: null,
			response_sha256: sha256Hex(raw),
			ok: false,
			violation: true,
		});
		expect(lines[0].note).toBe("bad token");
	});

	test("upstream unreachable: 502 and jsonl ok:false; proxy itself never retries", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lab-proxy-run-"));
		tempDirs.push(dir);
		// 先占用一个端口再释放，得到确定性的连接拒绝目标
		const dead = await startStub();
		await new Promise<void>((resolve) => dead.server.close(() => resolve()));
		dead.server.closeAllConnections();
		stubServers.splice(stubServers.indexOf(dead.server), 1);

		const handle = await startInstrumentProxy({
			runKey: "r4",
			runsRoot: dir,
			allowed: [{ model: "judge-a", catalogId: "inst-judge", targetBaseUrl: dead.url }],
		});
		proxyHandles.push(handle);

		const resp = await callViaProxy(handle, "judge-a");
		expect(resp.status).toBe(502);

		const lines = readJsonl(handle.logPath);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatchObject({
			request_id: resp.headers.get("x-lab-request-id"),
			run_key: "r4",
			declared_model: "judge-a",
			response_model: null,
			endpoint: `${dead.url}/chat/completions`,
			status: 502,
			upstream_status: null,
			upstream_id: null,
			ok: false,
		});
		expect(String(lines[0].note)).toContain("上游错误");
		expect(lines[0].violation).toBeUndefined();
	});

	test("withInstrumentProxy: controlled job env carries four keys and proxy enforces allowlist; exploratory env carries run keys only", async () => {
		const { reg, dir } = freshRegistry();
		const stub = await startStub();
		reg.addCatalogEntry({ id: "inst-judge", kind: "instrument", ref: stub.url, model: "judge-a" });
		reg.createLine("ctl");
		process.env.LAB_TIER = "controlled";
		const run = reg.registerRun({ lineId: "ctl" });
		delete process.env.LAB_TIER;
		const spec: JobSpecInput = {
			populations: [{ id: "pop-main", kind: "held_out", members: ["sc-001"] }],
			instruments: [{ role: "judge", catalog_id: "inst-judge" }],
			aggregate: { stat: "mean", over: "score", metric: "weakness_total" },
		};
		reg.declareJob(run.run_key, spec);

		const seen = await withInstrumentProxy(reg, run.run_key, async (env) => {
			expect(Object.keys(env).sort()).toEqual([
				"LAB_INSTRUMENT_BASE_URL",
				"LAB_INSTRUMENT_TOKEN",
				"LAB_RUNS_ROOT",
				"LAB_RUN_KEY",
			]);
			expect(env.LAB_RUN_KEY).toBe(run.run_key);
			expect(env.LAB_RUNS_ROOT).toBe(reg.runsRoot);
			expect(env.LAB_INSTRUMENT_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
			expect(env.LAB_INSTRUMENT_TOKEN).toMatch(/^[0-9a-f]{32}$/);
			// env 指向的代理真实可用：已声明模型放行并透传到目录登记端点
			const resp = await fetch(`${env.LAB_INSTRUMENT_BASE_URL}/chat/completions`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${env.LAB_INSTRUMENT_TOKEN}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({ model: "judge-a", messages: [{ role: "user", content: "hi" }] }),
			});
			expect(resp.status).toBe(200);
			const body = (await resp.json()) as { model?: string };
			expect(body.model).toBe("judge-a");
			// 审计落在 runDir/audit/instrument_calls.jsonl；前两行是调度方发出的探测
			const lines = readJsonl(join(reg.runsRoot, run.run_key, "audit", "instrument_calls.jsonl"));
			expect(lines).toHaveLength(3);
			expect(lines[0]).toMatchObject({ role: "probe", probe: "upstream-reject" });
			expect(lines[1]).toMatchObject({ role: "probe", probe: "upstream-unreachable", status: 502 });
			expect(lines[2]).toMatchObject({ declared_model: "judge-a", response_model: "judge-a", ok: true });
			return env;
		});
		expect(seen.LAB_RUN_KEY).toBe(run.run_key);

		// exploratory：只注入 run 标识，不启代理
		reg.createLine("exp");
		const expRun = reg.registerRun({ lineId: "exp" });
		const expEnv = await withInstrumentProxy(reg, expRun.run_key, (env) => env);
		expect(Object.keys(expEnv).sort()).toEqual(["LAB_RUNS_ROOT", "LAB_RUN_KEY"]);
		expect(expEnv.LAB_RUN_KEY).toBe(expRun.run_key);
		expect(expEnv.LAB_RUNS_ROOT).toBe(reg.runsRoot);
	});

	test("withInstrumentProxy: probes disabled adds no probe rows", async () => {
		const { reg } = freshRegistry();
		const stub = await startStub();
		reg.addCatalogEntry({ id: "inst-judge", kind: "instrument", ref: stub.url, model: "judge-a" });
		reg.createLine("ctl2");
		process.env.LAB_TIER = "controlled";
		const run = reg.registerRun({ lineId: "ctl2" });
		delete process.env.LAB_TIER;
		const spec: JobSpecInput = {
			populations: [{ id: "pop-main", kind: "held_out", members: ["sc-001"] }],
			instruments: [{ role: "judge", catalog_id: "inst-judge" }],
			aggregate: { stat: "mean", over: "score", metric: "weakness_total" },
		};
		reg.declareJob(run.run_key, spec);
		await withInstrumentProxy(
			reg,
			run.run_key,
			async (env) => {
				const resp = await fetch(`${env.LAB_INSTRUMENT_BASE_URL}/chat/completions`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${env.LAB_INSTRUMENT_TOKEN}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({ model: "judge-a", messages: [{ role: "user", content: "hi" }] }),
				});
				expect(resp.status).toBe(200);
			},
			{ probes: false },
		);
		// 复核阶段禁用探测：审计里只有脚本自己的调用，代理审计不被追加
		const lines = readJsonl(join(reg.runsRoot, run.run_key, "audit", "instrument_calls.jsonl"));
		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatchObject({ declared_model: "judge-a", ok: true });
	});

	// 端到端组合面：真实代理产出的审计行直接喂给 provenanceReconcile（chair 清单④）。
	// allowed 由 withInstrumentProxy 按 spec.instruments.role 对照目录构建，role 来自声明映射，
	// 夹具不手写 role——防止单元夹具再次掩盖审计行 schema 缺陷（M5 两路冒烟各自发现的缺陷）。
	test("e2e: real proxy output feeds provenanceReconcile — declared judge-a call passes with per-role ok count 1", async () => {
		const { reg } = freshRegistry();
		const stub = await startStub(); // stub 上游固定返回 { model: "judge-a", ... }
		reg.addCatalogEntry({ id: "inst-judge", kind: "instrument", ref: stub.url, model: "judge-a" });
		reg.createLine("ctl");
		process.env.LAB_TIER = "controlled";
		const run = reg.registerRun({ lineId: "ctl" });
		delete process.env.LAB_TIER;
		const spec: JobSpecInput = {
			populations: [{ id: "pop-main", kind: "held_out", members: ["sc-001"] }],
			instruments: [{ role: "judge", catalog_id: "inst-judge", min_calls: 1 }],
			aggregate: { stat: "mean", over: "score", metric: "weakness_total" },
		};
		reg.declareJob(run.run_key, spec);

		// withInstrumentProxy 内部经 startInstrumentProxy 启动真实代理并注入 env；finally 中 stop
		await withInstrumentProxy(reg, run.run_key, async (env) => {
			// 经真实 HTTP 向代理发一条 model=judge-a 的请求
			const resp = await fetch(`${env.LAB_INSTRUMENT_BASE_URL}/chat/completions`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${env.LAB_INSTRUMENT_TOKEN}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({ model: "judge-a", messages: [{ role: "user", content: "hi" }] }),
			});
			expect(resp.status).toBe(200);
			const body = (await resp.json()) as { model?: string };
			expect(body.model).toBe("judge-a");
		});
		// 对账直接读代理写出的 runDir/audit/instrument_calls.jsonl：role 计数来自真实审计行
		const job = reg.getJobByRun(run.run_key);
		expect(job).toBeDefined();
		const recon = provenanceReconcile(reg, job!);
		expect(recon.status).toBe("pass");
		expect(recon.actual).toMatchObject({ models: ["judge-a"], ok_calls: { judge: 1 }, violations: [] });
	});

	test("e2e: undeclared judge-b request gets 403 and its violation line fails provenanceReconcile", async () => {
		const { reg } = freshRegistry();
		const stub = await startStub();
		reg.addCatalogEntry({ id: "inst-judge", kind: "instrument", ref: stub.url, model: "judge-a" });
		reg.createLine("ctl");
		process.env.LAB_TIER = "controlled";
		const run = reg.registerRun({ lineId: "ctl" });
		delete process.env.LAB_TIER;
		const spec: JobSpecInput = {
			populations: [{ id: "pop-main", kind: "held_out", members: ["sc-001"] }],
			instruments: [{ role: "judge", catalog_id: "inst-judge", min_calls: 1 }],
			aggregate: { stat: "mean", over: "score", metric: "weakness_total" },
		};
		reg.declareJob(run.run_key, spec);

		await withInstrumentProxy(reg, run.run_key, async (env) => {
			// 未声明模型 judge-b：代理 403 拒绝，请求未到达上游
			const resp = await fetch(`${env.LAB_INSTRUMENT_BASE_URL}/chat/completions`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${env.LAB_INSTRUMENT_TOKEN}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({ model: "judge-b", messages: [{ role: "user", content: "hi" }] }),
			});
			expect(resp.status).toBe(403);
			// 探测行先到达上游（模型为 judge-a），未声明的 judge-b 从未到达
			expect(stub.lastRequest.body).not.toContain("judge-b");
		});
		// 403 落下的违规行被对账读到：provenance fail，violation 明细点名行号
		const job = reg.getJobByRun(run.run_key);
		expect(job).toBeDefined();
		const recon = provenanceReconcile(reg, job!);
		expect(recon.status).toBe("fail");
		expect(recon.note).toContain("违规");
		const actual = recon.actual as { violations: { line: number; reason: string }[] };
		expect(actual.violations).toHaveLength(1);
		// 调度方的两次探测先于本请求落账，违规行是第 3 行
		expect(actual.violations[0].line).toBe(3);
	});

	test("stop releases the port: further connections refused and the port can be bound again", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lab-proxy-run-"));
		tempDirs.push(dir);
		const handle = await startInstrumentProxy({ runKey: "r6", runsRoot: dir, allowed: [] });
		proxyHandles.push(handle);
		const port = handle.port;

		handle.stop();
		// stop 后监听已释放：同端口连接被拒绝，进程可立即退出
		await expect(
			fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", body: "{}" }),
		).rejects.toThrow();
		// 释放的端口可供新监听复用
		const reborn: Server = createServer((_req, res) => res.end("ok"));
		try {
			await listen(reborn, port);
		} finally {
			reborn.closeAllConnections();
			reborn.close();
		}
	});

	test("proxy writes an identity file at startup and attaches the declared key to probe forwarding only", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lab-proxy-run-"));
		tempDirs.push(dir);
		const stub = await startStub();
		const handle = await startInstrumentProxy({
			runKey: "r-id",
			runsRoot: join(dir, "runs"),
			allowed: [{ model: "judge-a", catalogId: "inst-a", targetBaseUrl: stub.url, role: "judge" }],
			probeAuth: { header: "x-api-key", value: "secret-key" },
		});
		try {
			// 身份文件：dist 与源码哈希在代理启动时写入，供对账与事后核验
			const identity = JSON.parse(readFileSync(handle.identityPath, "utf-8")) as Record<string, unknown>;
			expect(identity.run_key).toBe("r-id");
			expect(identity.module_sha256).toMatch(/^[0-9a-f]{64}$/);
			expect(identity.source_sha256).toMatch(/^[0-9a-f]{64}$/);
			const expectedIdentity = computeProxyIdentity("r-id");
			expect(identity.module_sha256).toBe(expectedIdentity.module_sha256);
			expect(identity.source_sha256).toBe(expectedIdentity.source_sha256);
			expect(identity.source_origin).toBe("build-embedded");

			// 探测请求由调度方发出，不带被测方的密钥；代理按作业声明补上
			const probe = await fetch(`http://127.0.0.1:${handle.port}/v1/chat/completions`, {
				method: "POST",
				headers: { authorization: `Bearer ${handle.token}`, "content-type": "application/json", [PROBE_HEADER]: "upstream-reject" },
				body: JSON.stringify({ model: "judge-a" }),
			});
			expect(probe.status).toBe(400);
			expect(stub.lastRequest.apiKey).toBe("secret-key");
			// 普通调用不走补全逻辑：客户端自带的头优先，缺头时也不补
			const normal = await callViaProxy(handle, "judge-a");
			expect(normal.status).toBe(200);
			expect(stub.lastRequest.apiKey).toBeUndefined();
			const rows = readJsonl(handle.logPath);
			expect(rows.map((r) => [r.role, r.probe, r.status])).toEqual([
				["probe", "upstream-reject", 400],
				["judge", null, 200],
			]);
		} finally {
			handle.stop();
			for (const server of stubServers.slice()) server.close();
			stubServers.length = 0;
		}
	});
});
