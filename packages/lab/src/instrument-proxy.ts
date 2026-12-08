import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createNetServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { nowIso } from "./fingerprint.ts";
import { PROXY_SOURCE_SHA256 } from "./proxy-build-info.ts";
import type { JobSpecInput, LabRegistry } from "./store.ts";

/**
 * 受控作业的仪器调用本地代理：eval 执行期与 verify 复核期共用同一份受控环境。
 * 代理只放行作业规格经目录条目（lab_catalog_register）声明过的仪器模型，其余一律拒绝并落审计；
 * 每次调用（无论成败）都向 runDir/audit/instrument_calls.jsonl 追加一行，provenance 对账据此判定越界。
 * 代理本身不做任何重试——重试语义属于 ResilientLLM 层。
 *
 * 逐调用配对：每个到达代理的请求由代理生成 request_id，写入审计行，并经响应头
 * x-lab-request-id 回给调用方。调用方把自己一侧的调用记录按同一标识回填，两侧审计即可
 * 逐条配对，对账不必只比较计数。上游回执随行记录：上游状态码、上游响应体顶层 id、
 * 回给调用方的响应体字节的 sha256。调用方对收到的响应做同样的计算，即可逐条核对。
 * run_key 与 endpoint 只作说明字段，两侧审计的关联只凭 request_id。
 */

/** 回给调用方的响应头，携带本次请求的 request_id */
export const REQUEST_ID_HEADER = "x-lab-request-id";

/** 探测标记头：带该头的请求由代理判定为探测调用，role 记为 probe，不进入最小调用数计数。
 *  upstream-reject 走正常转发，由上游拒绝缺少 messages 的请求；
 *  upstream-unreachable 不转发到真实端点，改向一个已经关闭的本地端口，强制走 502 分支 */
export const PROBE_HEADER = "x-lab-probe";
export const PROBE_ROLE = "probe";
export const PROBE_MODES = ["upstream-reject", "upstream-unreachable"] as const;
export type ProbeMode = (typeof PROBE_MODES)[number];

/** 上游响应头指纹里剔除的头：随每次响应变化（date）或由代理与 node 重写（长度、编码、逐跳） */
const FINGERPRINT_EXCLUDED = new Set([
	"date",
	"content-length",
	"content-encoding",
	"connection",
	"keep-alive",
	"transfer-encoding",
	"upgrade",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailer",
	REQUEST_ID_HEADER,
]);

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
	/** 代理身份文件路径：<runsRoot>/<runKey>/audit/proxy_identity.json */
	identityPath: string;
	stop(): void;
}

/** 单条仪器调用审计行：provenance 对账与人工排错共用同一份事实 */
interface InstrumentCallLine {
	ts: string;
	/** 代理为本次请求生成的标识，经响应头 REQUEST_ID_HEADER 回给调用方 */
	request_id: string;
	/** 本次请求在代理内的序号，自 1 起，反映到达顺序 */
	seq: number;
	run_key: string;
	/** 命中声明的仪器角色（spec.instruments.role）；未命中声明（违规、坏 token、坏 JSON）时为 null */
	role: string | null;
	declared_model: string | null;
	response_model: string | null;
	endpoint: string | null;
	/** 上游响应头名称与取值的排序指纹，剔除 date 与代理重写的头；调用方从收到的响应头按同一算法计算 */
	upstream_header_names_sha256: string | null;
	/** 上游响应头到达的耗时；请求没有到达上游时为 null */
	upstream_latency_ms: number | null;
	/** 探测模式；普通调用为 null */
	probe: string | null;
	/** 回给调用方的 HTTP 状态码 */
	status: number;
	/** 上游的 HTTP 状态码；请求没有到达上游时为 null */
	upstream_status: number | null;
	/** 上游响应体顶层 id，作为上游回执；上游没有返回或响应体里没有时为 null */
	upstream_id: string | null;
	/** 回给调用方的响应体字节的 sha256 */
	response_sha256: string;
	latency_ms: number;
	ok: boolean;
	violation?: boolean;
	note?: string;
}

/** 审计行里随请求推进逐步确定的字段 */
interface CallFields {
	role: string | null;
	declared_model: string | null;
	response_model: string | null;
	endpoint: string | null;
	upstream_status: number | null;
	upstream_id: string | null;
	upstream_header_names_sha256: string | null;
	upstream_latency_ms: number | null;
	probe: string | null;
}

/** 请求在到达上游之前就被代理拒绝时，审计行的字段取值 */
const NOT_REACHED: CallFields = {
	role: null,
	declared_model: null,
	response_model: null,
	endpoint: null,
	upstream_status: null,
	upstream_id: null,
	upstream_header_names_sha256: null,
	upstream_latency_ms: null,
	probe: null,
};

interface CallContext {
	runKey: string;
	allowed: AllowedInstrument[];
	token: string;
	/** 探测转发所需的鉴权头：仅对带探测标记的请求补上，值不写入任何文件或审计行 */
	probeAuth: { header: string; value: string } | null;
	writeLine(line: InstrumentCallLine): void;
	t0: number;
	requestId: string;
	seq: number;
	/** 本次请求的审计行是否已经落账：同一次请求至多一条 */
	recorded: boolean;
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

function sha256Hex(data: Buffer | string): string {
	return createHash("sha256").update(data).digest("hex");
}

/** 上游响应头指纹：剔除 date 与代理重写的头，名称与取值的排序串接，调用方按同一算法复算 */
export function fingerprintHeaders(entries: [string, string][]): string {
	const lines = entries
		.map(([name, value]) => [name.toLowerCase(), value] as const)
		.filter(([name]) => !FINGERPRINT_EXCLUDED.has(name))
		.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
		.map(([name, value]) => `${name}: ${value}`);
	return sha256Hex(lines.join("\n"));
}

/** 一个刚刚关闭的本地端口：连接必然被拒绝，用于强制走 502 上游不可达分支 */
async function unreachableEndpoint(): Promise<string> {
	const server = createNetServer();
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const address = server.address();
	const port = address && typeof address === "object" ? address.port : 0;
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return `http://127.0.0.1:${port}/chat/completions`;
}

/** 代理为每个请求生成的标识：12 字节随机数，两侧审计凭它逐条配对 */
function newRequestId(): string {
	return randomBytes(12).toString("hex");
}

/** 追加一条审计行。每次仪器调用无论成败恰好一条，先于响应发出 */
function recordCall(
	ctx: CallContext,
	fields: CallFields,
	status: number,
	responseBody: Buffer | string,
	ok: boolean,
	extra: { violation?: boolean; note?: string } = {},
): void {
	const line: InstrumentCallLine = {
		ts: nowIso(),
		request_id: ctx.requestId,
		seq: ctx.seq,
		run_key: ctx.runKey,
		role: fields.role,
		declared_model: fields.declared_model,
		response_model: fields.response_model,
		endpoint: fields.endpoint,
		status,
		upstream_status: fields.upstream_status,
		upstream_id: fields.upstream_id,
		upstream_header_names_sha256: fields.upstream_header_names_sha256,
		upstream_latency_ms: fields.upstream_latency_ms,
		probe: fields.probe,
		response_sha256: sha256Hex(responseBody),
		latency_ms: Date.now() - ctx.t0,
		ok,
	};
	if (extra.violation !== undefined) line.violation = extra.violation;
	if (extra.note !== undefined) line.note = extra.note;
	ctx.recorded = true;
	ctx.writeLine(line);
}

/** 代理自己生成 JSON 响应：先落审计再回复，调用方收到响应时审计行已经在文件里 */
function replyRecorded(
	res: ServerResponse,
	ctx: CallContext,
	fields: CallFields,
	status: number,
	payload: unknown,
	ok: boolean,
	extra: { violation?: boolean; note?: string } = {},
): void {
	const body = JSON.stringify(payload);
	recordCall(ctx, fields, status, body, ok, extra);
	res.statusCode = status;
	res.setHeader("content-type", "application/json");
	res.end(body);
}

/** 解析上游响应体：顶层 model 用于发现静默换模，顶层 id 作为上游回执 */
function parseUpstreamBody(
	respBody: Buffer,
	upstreamOk: boolean,
): { responseModel: string | null; upstreamId: string | null; note: string | undefined } {
	try {
		const parsed = JSON.parse(respBody.toString("utf-8")) as { model?: unknown; id?: unknown; error?: { message?: unknown } };
		const responseModel = typeof parsed.model === "string" && parsed.model.length > 0 ? parsed.model : null;
		const upstreamId = typeof parsed.id === "string" && parsed.id.length > 0 ? parsed.id : null;
		let note: string | undefined;
		if (!responseModel) {
			const message = typeof parsed.error?.message === "string" ? parsed.error.message : "";
			note = upstreamOk ? "响应体 JSON 缺少顶层 model 字段" : `上游返回错误响应${message ? `：${message.slice(0, 200)}` : ""}`;
		}
		return { responseModel, upstreamId, note };
	} catch {
		return { responseModel: null, upstreamId: null, note: "响应体不是合法 JSON，无法解析 model" };
	}
}

/** 单次代理请求的完整处理：token 校验、路径匹配、模型声明匹配、转发与审计 */
async function handleCall(req: IncomingMessage, res: ServerResponse, ctx: CallContext): Promise<void> {
	const { runKey, allowed, token } = ctx;
	// token 校验在最前：Bearer <token> 不符即 401 并落违规行（此时 body 尚未读取，declared_model 记 null）
	if ((req.headers.authorization ?? "") !== `Bearer ${token}`) {
		replyRecorded(
			res,
			ctx,
			NOT_REACHED,
			401,
			{ error: { message: "仪器代理 token 校验失败：authorization 必须为 Bearer <LAB_INSTRUMENT_TOKEN>" } },
			false,
			{ violation: true, note: "bad token" },
		);
		return;
	}
	// 只放行两种声明路径，其余一律 404（不落审计行：这不是仪器调用）
	const pathname = (req.url ?? "").split("?")[0] ?? "";
	if (req.method !== "POST" || (pathname !== "/v1/chat/completions" && pathname !== "/chat/completions")) {
		res.statusCode = 404;
		res.setHeader("content-type", "application/json");
		res.end(JSON.stringify({ error: { message: "仪器代理只接受 POST /v1/chat/completions 与 POST /chat/completions" } }));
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
		replyRecorded(res, ctx, NOT_REACHED, 400, { error: { message: "仪器代理要求请求体为合法 JSON" } }, false, {
			violation: true,
			note: "请求体不是合法 JSON，无法解析 model",
		});
		return;
	}
	const declaredModel = typeof body.model === "string" && body.model.length > 0 ? body.model : null;
	// 探测标记：只有两种取值；role 由代理判定为 probe，普通调用无法借这个头改记角色
	const probeHeader = req.headers[PROBE_HEADER];
	const probeMode = typeof probeHeader === "string" ? probeHeader.trim() : "";
	if (probeMode && !(PROBE_MODES as readonly string[]).includes(probeMode)) {
		replyRecorded(res, ctx, NOT_REACHED, 400, { error: { message: `未知的探测标记：${probeMode}` } }, false, {
			violation: true,
			note: "未知的探测标记",
		});
		return;
	}
	// 按请求体 model 精确匹配声明集合：未声明即拒绝，受控作业只允许经目录声明的仪器
	const hit = declaredModel ? allowed.find((a) => a.model === declaredModel) : undefined;
	if (!hit) {
		replyRecorded(
			res,
			ctx,
			{ ...NOT_REACHED, declared_model: declaredModel },
			403,
			{
				error: {
					message: `仪器未在作业声明中：${declaredModel ?? "（请求体缺少 model 字段）"}。受控作业只允许经目录声明的仪器（lab_catalog_register 由 router 维护）。`,
				},
			},
			false,
			{ violation: true, note: "declared model 未在作业声明中" },
		);
		return;
	}
	// 命中声明：headers（含 apiKey 所在的 authorization）与 body 原样透传到目录登记的端点；
	// 上游不可达探测不转发到真实端点，改向一个已经关闭的本地端口
	const endpoint =
		probeMode === "upstream-unreachable"
			? await unreachableEndpoint()
			: `${hit.targetBaseUrl.replace(/\/+$/, "")}/chat/completions`;
	const forwarded: CallFields = {
		role: probeMode ? PROBE_ROLE : hit.role,
		declared_model: declaredModel,
		response_model: null,
		endpoint,
		upstream_status: null,
		upstream_id: null,
		upstream_header_names_sha256: null,
		upstream_latency_ms: null,
		probe: probeMode || null,
	};
	const forwardHeaders: Record<string, string> = {};
	for (const [name, value] of Object.entries(req.headers)) {
		if (value === undefined || HOP_BY_HOP.has(name) || name === "host" || name === "content-length") continue;
		forwardHeaders[name] = Array.isArray(value) ? value.join(", ") : value;
	}
	// 探测请求由调度方发出，不带被测方的上游密钥；作业声明了凭据文件时在此补上，
	// 使 upstream-reject 探测真正走到上游的请求体校验，而不是停在鉴权层。
	if (probeMode && ctx.probeAuth && forwardHeaders[ctx.probeAuth.header] === undefined) {
		forwardHeaders[ctx.probeAuth.header] = ctx.probeAuth.value;
	}
	const fetchStart = Date.now();
	let upstream: Response;
	try {
		upstream = await fetch(endpoint, { method: "POST", headers: forwardHeaders, body: new Uint8Array(raw) });
	} catch (err) {
		// 上游不可达（连接拒绝等）：502 显式返回，代理本身不重试
		forwarded.upstream_latency_ms = Date.now() - fetchStart;
		const message = err instanceof Error ? err.message : String(err);
		replyRecorded(res, ctx, forwarded, 502, { error: { message: `仪器代理转发失败：${message}` } }, false, {
			note: `上游错误：${message}`,
		});
		return;
	}
	forwarded.upstream_latency_ms = Date.now() - fetchStart;
	const respBody = Buffer.from(await upstream.arrayBuffer());
	const parsed = parseUpstreamBody(respBody, upstream.ok);
	forwarded.response_model = parsed.responseModel;
	forwarded.upstream_status = upstream.status;
	forwarded.upstream_id = parsed.upstreamId;
	// 上游响应头按回传集合取指纹：调用方在收到的响应头上按同一算法复算，两侧应相等
	const headerEntries: [string, string][] = [];
	for (const [name, value] of upstream.headers) {
		if (HOP_BY_HOP.has(name) || name === "content-length" || name === "content-encoding") continue;
		headerEntries.push([name, String(value)]);
	}
	forwarded.upstream_header_names_sha256 = fingerprintHeaders(headerEntries);
	// 先落审计再回传：完整回传上游响应，status 与安全头对齐，body 原字节透传
	recordCall(ctx, forwarded, upstream.status, respBody, upstream.ok, parsed.note ? { note: parsed.note } : {});
	res.statusCode = upstream.status;
	for (const [name, value] of headerEntries) {
		res.setHeader(name, value);
	}
	// request_id 最后设置，保证不被上游的同名响应头覆盖
	res.setHeader(REQUEST_ID_HEADER, ctx.requestId);
	res.end(respBody);
}

/**
 * 启动仪器代理：监听 127.0.0.1 随机端口，返回注入用句柄。
 * fail-closed——token 不符 401、路径未知 404、模型未声明 403、上游不可达 502，
 * 与成功调用一起逐行落 JSONL 审计。每个请求带代理生成的 request_id，经响应头回给调用方。
 */
/** 代理身份：把产生本 run 审计的实现自身的哈希写入 run 工件，信任锚随 run 固定，
 *  不再依赖目录条目是否被同步更新。源码哈希来自构建期嵌入的常量（部署形态是打包
 *  chunk，运行时读不到源码文件）；模块文件哈希按运行时自算，两者一起落身份文件。 */
export interface ProxyIdentity {
	run_key: string;
	started_at: string;
	/** 装载本实现的模块文件（dist 单文件或打包 chunk）路径与运行时哈希 */
	module_path: string | null;
	module_sha256: string | null;
	/** 实现源码的 sha256：构建期嵌入；常量为空时回退到模块旁的源码文件 */
	source_sha256: string | null;
	/** source_sha256 的来源：build-embedded 或 fs */
	source_origin: string;
}

export function computeProxyIdentity(runKey: string): ProxyIdentity {
	let modulePath: string | null = null;
	try {
		modulePath = fileURLToPath(import.meta.url);
	} catch {
		modulePath = null;
	}
	const hashOf = (path: string | null): string | null => {
		if (!path) return null;
		try {
			return sha256Hex(readFileSync(path));
		} catch {
			return null;
		}
	};
	let sourceSha = PROXY_SOURCE_SHA256 || null;
	let sourceOrigin = "build-embedded";
	if (!sourceSha) {
		const fallback = modulePath ? join(dirname(modulePath), "..", "src", "instrument-proxy.ts") : null;
		const fsHash = hashOf(existsSync(fallback ?? "") ? fallback : null);
		if (fsHash) {
			sourceSha = fsHash;
			sourceOrigin = "fs";
		}
	}
	return {
		run_key: runKey,
		started_at: nowIso(),
		module_path: modulePath,
		module_sha256: hashOf(modulePath),
		source_sha256: sourceSha,
		source_origin: sourceOrigin,
	};
}

export async function startInstrumentProxy(opts: {
	runKey: string;
	/** <project>/runs */
	runsRoot: string;
	allowed: AllowedInstrument[];
	/** 探测转发时补上的鉴权头；值来自作业声明的凭据文件，不落盘 */
	probeAuth?: { header: string; value: string } | null;
}): Promise<ProxyHandle> {
	const { runKey, runsRoot, allowed } = opts;
	const token = randomBytes(16).toString("hex");
	const logPath = join(runsRoot, runKey, "audit", "instrument_calls.jsonl");
	const identityPath = join(runsRoot, runKey, "audit", "proxy_identity.json");
	const probeAuth = opts.probeAuth ?? null;
	mkdirSync(dirname(identityPath), { recursive: true });
	// 只写一次：复核阶段会再次启动代理，重写身份文件会改动已被快照锚定的工件
	if (!existsSync(identityPath)) {
		writeFileSync(identityPath, `${JSON.stringify(computeProxyIdentity(runKey), null, 2)}\n`, "utf-8");
	}

	// 每次仪器调用（无论成败）追加一行 JSONL；目录缺则递归创建
	const writeLine = (line: InstrumentCallLine): void => {
		mkdirSync(dirname(logPath), { recursive: true });
		appendFileSync(logPath, `${JSON.stringify(line)}\n`, "utf-8");
	};

	let seq = 0;
	const server: Server = createServer((req, res) => {
		const t0 = Date.now();
		seq += 1;
		const ctx: CallContext = { runKey, allowed, token, probeAuth, writeLine, t0, requestId: newRequestId(), seq, recorded: false };
		res.setHeader(REQUEST_ID_HEADER, ctx.requestId);
		handleCall(req, res, ctx).catch((err: unknown) => {
			// 兜底：处理函数自身异常也必须显式回复，绝不悬挂调用方
			const message = err instanceof Error ? err.message : String(err);
			const payload = { error: { message: `仪器代理内部错误：${message}` } };
			if (!ctx.recorded) {
				replyRecorded(res, ctx, NOT_REACHED, 500, payload, false, { note: `代理内部错误：${message}` });
				return;
			}
			// 审计行已经落账：只补发错误响应，同一次请求不重复记账
			if (!res.headersSent) {
				res.statusCode = 500;
				res.setHeader("content-type", "application/json");
				res.end(JSON.stringify(payload));
			} else {
				res.end();
			}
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
		identityPath,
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
	opts: { probes?: boolean } = {},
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
	// 作业声明了探测凭据文件时，代理在转发上游拒绝探测时补上鉴权头；
	// 只读取值，不写日志、不写审计、不写工件。读不到时保持 null，探测停在鉴权层并由对账判 fail。
	let probeAuth: { header: string; value: string } | null = null;
	const keyFile = spec.probes?.upstream_key_file;
	if (keyFile) {
		try {
			const value = readFileSync(keyFile, "utf-8").trim();
			if (value) probeAuth = { header: spec.probes?.upstream_key_header ?? "x-api-key", value };
		} catch {
			probeAuth = null;
		}
	}
	const handle = await startInstrumentProxy({ runKey, runsRoot: reg.runsRoot, allowed, probeAuth });
	// 探测由调度方发出，独立于被测脚本：一次上游拒绝，一次上游不可达（502 分支）。
	// 复核重跑是零调用阶段，不重复发探测，否则会改动已被快照锚定的代理审计。
	if (opts.probes !== false && allowed.length > 0) {
		const probeUrl = `http://127.0.0.1:${handle.port}/v1/chat/completions`;
		const fire = async (mode: ProbeMode, body: unknown): Promise<void> => {
			try {
				const reply = await fetch(probeUrl, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						authorization: `Bearer ${handle.token}`,
						[PROBE_HEADER]: mode,
					},
					body: JSON.stringify(body),
				});
				await reply.arrayBuffer();
			} catch {
				// 探测自身失败不影响作业：代理审计缺失探测行时由配对对账判 fail
			}
		};
		const model = allowed[0].model;
		await fire("upstream-reject", { model });
		await fire("upstream-unreachable", { model, messages: [{ role: "user", content: "probe" }] });
	}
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
