import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { nowIso } from "./fingerprint.ts";
import type { JobSpecInput, LabRegistry } from "./store.ts";

/**
 * 受控作业的仪器调用本地代理：eval 执行期与 verify 复核期共用同一份受控环境。
 * 代理只放行作业规格经目录条目（lab_catalog_register）声明过的仪器模型，其余一律拒绝并落审计；
 * 每次调用（无论成败）都向 runDir/audit/instrument_calls.jsonl 追加一行，provenance 对账据此判定越界。
 * 代理本身不做任何重试——重试语义属于 ResilientLLM 层。
 */

/** 允许经代理调用的仪器：由作业 spec.instruments 对照目录条目构建 */
export interface AllowedInstrument {
	/** 目录条目登记的期望响应 model；请求体 model 与之精确匹配才放行 */
	model: string;
	/** 来源目录条目 id，供审计排错 */
	catalogId: string;
	/** 仪器端点 baseUrl，转发目标为 <targetBaseUrl>/chat/completions */
	targetBaseUrl: string;
	/** 作业声明中的仪器角色；命中声明的审计行据此落 role，provenance 对账按 role 计数 */
	role: string;
}

/** startInstrumentProxy 返回的句柄：port/token 注入受控 env，stop 释放监听与遗留连接 */
export interface ProxyHandle {
	port: number;
	token: string;
	/** 仪器调用审计 JSONL 路径：<runsRoot>/<runKey>/audit/instrument_calls.jsonl */
	logPath: string;
	stop(): void;
}

/** 单条仪器调用审计行：provenance 对账与人工排错共用同一份事实 */
interface InstrumentCallLine {
	ts: string;
	run_key: string;
	/** 命中声明的仪器角色（spec.instruments.role）；未命中声明（违规、坏 token、坏 JSON）时为 null */
	role: string | null;
	declared_model: string | null;
	response_model: string | null;
	endpoint: string | null;
	latency_ms: number;
	ok: boolean;
	violation?: boolean;
	note?: string;
}

/** 读取完整请求体 */
function readBody(req: IncomingMessage): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => resolve(Buffer.concat(chunks)));
		req.on("error", reject);
	});
}

/** 回复一段 JSON 并结束响应 */
function replyJson(res: ServerResponse, status: number, payload: unknown): void {
	res.statusCode = status;
	res.setHeader("content-type", "application/json");
	res.end(JSON.stringify(payload));
}

/** 逐跳头与长度相关头不透传：代理重新编码响应体，长度由 node 自行计算 */
const HOP_BY_HOP = new Set([
	"connection",
	"keep-alive",
	"transfer-encoding",
	"upgrade",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailer",
]);

interface CallContext {
	runKey: string;
	allowed: AllowedInstrument[];
	token: string;
	writeLine(line: InstrumentCallLine): void;
	t0: number;
}

/** 单次代理请求的完整处理：token 校验、路径匹配、模型声明匹配、转发与审计 */
async function handleCall(req: IncomingMessage, res: ServerResponse, ctx: CallContext): Promise<void> {
	const { runKey, allowed, token, writeLine, t0 } = ctx;
	// token 校验在最前：Bearer <token> 不符即 401 并落违规行（此时 body 尚未读取，declared_model 记 null）
	if ((req.headers.authorization ?? "") !== `Bearer ${token}`) {
		writeLine({
			ts: nowIso(),
			run_key: runKey,
			role: null,
			declared_model: null,
			response_model: null,
			endpoint: null,
			latency_ms: Date.now() - t0,
			ok: false,
			violation: true,
			note: "bad token",
		});
		replyJson(res, 401, {
			error: { message: "仪器代理 token 校验失败：authorization 必须为 Bearer <LAB_INSTRUMENT_TOKEN>" },
		});
		return;
	}
	// 只放行两种声明路径，其余一律 404
	const pathname = (req.url ?? "").split("?")[0] ?? "";
	if (req.method !== "POST" || (pathname !== "/v1/chat/completions" && pathname !== "/chat/completions")) {
		replyJson(res, 404, {
			error: { message: "仪器代理只接受 POST /v1/chat/completions 与 POST /chat/completions" },
		});
		return;
	}
	const raw = await readBody(req);
	let body: { model?: unknown } | undefined;
	try {
		body = JSON.parse(raw.toString("utf-8")) as { model?: unknown };
	} catch {
		body = undefined;
	}
	if (!body || typeof body !== "object") {
		writeLine({
			ts: nowIso(),
			run_key: runKey,
			role: null,
			declared_model: null,
			response_model: null,
			endpoint: null,
			latency_ms: Date.now() - t0,
			ok: false,
			violation: true,
			note: "请求体不是合法 JSON，无法解析 model",
		});
		replyJson(res, 400, { error: { message: "仪器代理要求请求体为合法 JSON" } });
		return;
	}
	const declaredModel = typeof body.model === "string" && body.model.length > 0 ? body.model : null;
	// 按请求体 model 精确匹配声明集合：未声明即拒绝，受控作业只允许经目录声明的仪器
	const hit = declaredModel ? allowed.find((a) => a.model === declaredModel) : undefined;
	if (!hit) {
		writeLine({
			ts: nowIso(),
			run_key: runKey,
			role: null,
			declared_model: declaredModel,
			response_model: null,
			endpoint: null,
			latency_ms: Date.now() - t0,
			ok: false,
			violation: true,
			note: "declared model 未在作业声明中",
		});
		replyJson(res, 403, {
			error: {
				message: `仪器未在作业声明中：${declaredModel ?? "（请求体缺少 model 字段）"}。受控作业只允许经目录声明的仪器（lab_catalog_register 由 router 维护）。`,
			},
		});
		return;
	}
	// 命中声明：headers（含 apiKey 所在的 authorization）与 body 原样透传到目录登记的端点
	const endpoint = `${hit.targetBaseUrl.replace(/\/+$/, "")}/chat/completions`;
	const forwardHeaders: Record<string, string> = {};
	for (const [name, value] of Object.entries(req.headers)) {
		if (value === undefined || HOP_BY_HOP.has(name) || name === "host" || name === "content-length") continue;
		forwardHeaders[name] = Array.isArray(value) ? value.join(", ") : value;
	}
	let upstream: Response;
	try {
		upstream = await fetch(endpoint, { method: "POST", headers: forwardHeaders, body: new Uint8Array(raw) });
	} catch (err) {
		// 上游不可达（连接拒绝等）：502 显式返回，代理本身不重试
		const message = err instanceof Error ? err.message : String(err);
		writeLine({
			ts: nowIso(),
			run_key: runKey,
			role: hit.role,
			declared_model: declaredModel,
			response_model: null,
			endpoint,
			latency_ms: Date.now() - t0,
			ok: false,
			note: `上游错误：${message}`,
		});
		replyJson(res, 502, { error: { message: `仪器代理转发失败：${message}` } });
		return;
	}
	const respBody = Buffer.from(await upstream.arrayBuffer());
	// 解析响应体顶层 model 作为 response_model：对账据此发现静默换模；非 JSON 或缺字段记 null 并注明
	let responseModel: string | null = null;
	let note: string | undefined;
	try {
		const parsed = JSON.parse(respBody.toString("utf-8")) as { model?: unknown };
		if (typeof parsed.model === "string" && parsed.model.length > 0) responseModel = parsed.model;
		else note = "响应体 JSON 缺少顶层 model 字段";
	} catch {
		note = "响应体不是合法 JSON，无法解析 model";
	}
	writeLine({
		ts: nowIso(),
		run_key: runKey,
		role: hit.role,
		declared_model: declaredModel,
		response_model: responseModel,
		endpoint,
		latency_ms: Date.now() - t0,
		ok: upstream.ok,
		...(note ? { note } : {}),
	});
	// 完整回传上游响应：status 与安全头对齐，body 原字节透传
	res.statusCode = upstream.status;
	for (const [name, value] of upstream.headers) {
		if (HOP_BY_HOP.has(name) || name === "content-length" || name === "content-encoding") continue;
		res.setHeader(name, value);
	}
	res.end(respBody);
}

/**
 * 启动仪器代理：监听 127.0.0.1 随机端口，返回注入用句柄。
 * fail-closed——token 不符 401、路径未知 404、模型未声明 403、上游不可达 502，
 * 与成功调用一起逐行落 JSONL 审计。
 */
export async function startInstrumentProxy(opts: {
	runKey: string;
	/** <project>/runs */
	runsRoot: string;
	allowed: AllowedInstrument[];
}): Promise<ProxyHandle> {
	const { runKey, runsRoot, allowed } = opts;
	const token = randomBytes(16).toString("hex");
	const logPath = join(runsRoot, runKey, "audit", "instrument_calls.jsonl");

	// 每次仪器调用（无论成败）追加一行 JSONL；目录缺则递归创建
	const writeLine = (line: InstrumentCallLine): void => {
		mkdirSync(dirname(logPath), { recursive: true });
		appendFileSync(logPath, `${JSON.stringify(line)}\n`, "utf-8");
	};

	const server: Server = createServer((req, res) => {
		const t0 = Date.now();
		handleCall(req, res, { runKey, allowed, token, writeLine, t0 }).catch((err: unknown) => {
			// 兜底：处理函数自身异常也必须显式回复，绝不悬挂调用方
			const message = err instanceof Error ? err.message : String(err);
			writeLine({
				ts: nowIso(),
				run_key: runKey,
				role: null,
				declared_model: null,
				response_model: null,
				endpoint: null,
				latency_ms: Date.now() - t0,
				ok: false,
				note: `代理内部错误：${message}`,
			});
			if (!res.headersSent) replyJson(res, 500, { error: { message: `仪器代理内部错误：${message}` } });
			else res.end();
		});
	});

	await new Promise<void>((resolve, reject) => {
		server.once("listening", () => resolve());
		server.once("error", reject);
		server.listen(0, "127.0.0.1");
	});
	const address = server.address();
	if (address === null || typeof address === "string") {
		throw new Error(`仪器代理监听地址异常: ${String(address)}`);
	}
	return {
		port: address.port,
		token,
		logPath,
		stop(): void {
			// 关闭监听并强制断开遗留连接，保证测试与进程可立即退出
			server.close();
			server.closeIdleConnections();
			server.closeAllConnections();
		},
	};
}

/**
 * 受控执行环境的统一入口：eval 执行期与 verify 复核期共用同一份实现。
 * controlled run 且已声明作业时，按 spec.instruments 对照目录条目构建 allowed 并启动代理，
 * env 注入 LAB_RUN_KEY、LAB_RUNS_ROOT、LAB_INSTRUMENT_BASE_URL、LAB_INSTRUMENT_TOKEN 四个键；
 * exploratory、未声明作业或作业未声明仪器时只注入前两个键，不启代理。
 * fn 执行完毕（无论成败）在 finally 中停掉代理，保证进程可立即退出。
 */
export async function withInstrumentProxy<T>(
	reg: LabRegistry,
	runKey: string,
	fn: (env: Record<string, string>) => Promise<T> | T,
): Promise<T> {
	const run = reg.getRun(runKey);
	if (!run) throw new Error(`run 不存在: ${runKey}`);
	const baseEnv: Record<string, string> = { LAB_RUN_KEY: runKey, LAB_RUNS_ROOT: reg.runsRoot };
	// exploratory run 或未声明受控作业：无约束对象，只注入 run 标识
	if (run.tier !== "controlled") return await fn(baseEnv);
	const job = reg.getJobByRun(runKey);
	if (!job) return await fn(baseEnv);
	const spec = JSON.parse(job.spec) as JobSpecInput;
	// 作业未声明仪器：没有需要约束的调用，与 provenance 空对账语义一致，不启代理
	if (spec.instruments.length === 0) return await fn(baseEnv);
	const allowed: AllowedInstrument[] = [];
	for (const inst of spec.instruments) {
		const entry = reg.getCatalogEntry(inst.catalog_id);
		// 目录条目缺 model 的仪器无法按 model 精确匹配，保持不在 allowed 中（fail-closed：调用一律拒绝）
		if (entry && entry.kind === "instrument" && entry.model) {
			allowed.push({ model: entry.model, catalogId: entry.id, targetBaseUrl: entry.ref, role: inst.role });
		}
	}
	const handle = await startInstrumentProxy({ runKey, runsRoot: reg.runsRoot, allowed });
	try {
		return await fn({
			...baseEnv,
			LAB_INSTRUMENT_BASE_URL: `http://127.0.0.1:${handle.port}/v1`,
			LAB_INSTRUMENT_TOKEN: handle.token,
		});
	} finally {
		handle.stop();
	}
}
