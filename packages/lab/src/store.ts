import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { nowIso, shortHash, stableStringify } from "./fingerprint.ts";
import { sha256File } from "./snapshot.ts";

/** lab_register_run 的 config 常以 JSON 文本到达：写入文件前解码，避免字符串套 JSON。
 *  解码失败时保留原文并包一层 raw_text，config.json 的顶层始终是一个对象。 */
export function normalizeJsonData(data: unknown): unknown {
	if (typeof data !== "string") return data;
	const text = data.trim();
	if (text.startsWith("{") || text.startsWith("[")) {
		try {
			return JSON.parse(text) as unknown;
		} catch {
			return { raw_text: data };
		}
	}
	return { raw_text: data };
}

export interface LineRow {
	id: string;
	title?: string;
	parent_line?: string;
	forked_from_run?: string;
	/** active | paused：连续失败达到阈值后熔断，需显式 resume 才能继续登记 run */
	status: string;
	note?: string;
	consecutive_failures?: number;
	paused_reason?: string;
	created_at: string;
}

export interface RunRow {
	run_key: string;
	line_id: string;
	title?: string;
	/** 绑定的研究假设（H-0001 形式）；方向层据此聚合证据 */
	hypothesis_id?: string;
	/** 受控分层：controlled 的 run 完成前必须声明受控作业并通过三类对账（fail-closed） */
	tier?: string;
	stage?: string;
	model?: string;
	endpoint?: string;
	endpoint_fingerprint?: string;
	config_fingerprint?: string;
	status: string;
	fail_class?: string;
	note?: string;
	/** 评测复现命令（JSON：script/args/tolerance），供独立复核重跑 */
	eval_spec?: string;
	/** pending | verified | mismatch —— 独立复核结果 */
	verification?: string;
	verification_note?: string;
	verified_at?: string;
	/** 评测脚本内容哈希（快照时记录），用于漂移检测 */
	script_hash?: string;
	/** 输入快照采集时间 */
	snapshot_at?: string;
	started_at: string;
	finished_at?: string;
}

export interface MetricRow {
	id: number;
	run_key: string;
	name: string;
	value: number;
	stage?: string;
	context?: string;
	/** 修订序号，从 1 开始；旧版本保留为历史，不被覆盖 */
	revision?: number;
	/** 被哪条新记录取代（null 表示当前生效版本） */
	superseded_by?: number | null;
	/** 修订原因 */
	revise_reason?: string;
	recorded_at: string;
}

export interface ArtifactRow {
	id: number;
	run_key: string;
	rel_path: string;
	kind?: string;
	checksum?: string;
	recorded_at: string;
}

/** 科研判断：结论必须携带证据，证据可推翻判断 */
export interface ClaimRow {
	id: number;
	statement: string;
	line_id?: string;
	evidence?: string;
	/** 结构化方向断言：{metric, lineA, lineB, direction: "A>B"|"B>A"}，供对比工具自动核对 */
	check_json?: string;
	status: "open" | "supported" | "refuted";
	verdict_note?: string;
	created_at: string;
	resolved_at?: string;
}

export interface ClaimInput {
	statement: string;
	lineId?: string;
	/** 证据引用：run_key、工件路径或其它 claim 编号（C3 形式） */
	evidence?: string[];
	/** 可自动核验的方向断言 */
	check?: { metric: string; lineA: string; lineB: string; direction: "A>B" | "B>A" };
}

/** worker：绑定一条实验线的 headless pi 执行进程（router/worker 编排） */
export interface WorkerRow {
	id: number;
	line_id: string;
	task: string;
	status: "running" | "reported" | "failed";
	report?: string;
	pid?: number;
	exit_code?: number;
	created_at: string;
	finished_at?: string;
}

/** 研究假设：方向层的一等对象。proposed（已提议）→ queued（已过闸门可派发）
 *  → running（派发中）→ supported|refuted|killed（终态）；stale 表示证据条件已失效 */
export interface HypothesisRow {
	id: string;
	line_id?: string;
	parent_run?: string;
	parent_hypothesis?: string;
	statement: string;
	/** 若假设成立，哪个指标变化多少 */
	prediction: string;
	/** 哪个观测结果能区分此假设与备择解释 */
	discriminator: string;
	prior: number;
	expected_gain?: number;
	eval_ref?: string;
	anchor_ref?: string;
	held_out_spec?: string;
	budget_cap?: number;
	kill_after?: number;
	/** ≤40 行最小核心雏形：脚本引用 + 判定标准（MVP 闸门） */
	mvp_spec?: string;
	/** 打破了什么旧假设（新颖性判定对照点；防 A+B+C 拼接） */
	broken_assumption?: string;
	/** 核心公式与张量契约（输入输出 shape） */
	core_contract?: string;
	/** 工程降维/加速巧思 */
	accel_trick?: string;
	/** 关键消融敏感区间 */
	ablation_window?: string;
	/** 已知真实失败边界（与下一篇工作的接口） */
	failure_boundary?: string;
	/** 1 = supported 判定必须四维闭环齐备 */
	closure_required?: number;
	/** 四维闭环 JSON：{degradation,theory,repro,physical} 各带 evidence/note */
	closure_json?: string;
	/** claim_conflict | residual | cross_line | saturation | fault_probe | human */
	provenance: string;
	provenance_ref?: string;
	status: string;
	rank_score?: number;
	/** 排序分量 JSON，供事后核对打分依据 */
	rank_components?: string;
	decided_run?: string;
	decision_note?: string;
	created_at: string;
	decided_at?: string;
}

export interface HypothesisInput {
	statement: string;
	prediction: string;
	discriminator: string;
	prior?: number;
	expectedGain?: number;
	lineId?: string;
	parentRun?: string;
	parentHypothesis?: string;
	evalRef?: string;
	anchorRef?: string;
	heldOutSpec?: string;
	budgetCap?: number;
	killAfter?: number;
	mvpSpec?: string;
	brokenAssumption?: string;
	coreContract?: string;
	accelTrick?: string;
	ablationWindow?: string;
	failureBoundary?: string;
	closureRequired?: boolean;
	provenance: string;
	provenanceRef?: string;
}

/** 新颖性检查：检索证据入账，verdict 由会话内模型判定后写入 */
export interface NoveltyCheckRow {
	id: number;
	hypothesis_id: string;
	query: string;
	/** 检索来源与候选 JSON */
	sources?: string;
	/** novel | adjacent | duplicate | insufficient */
	verdict: string;
	/** 证据论文列表 JSON */
	evidence_ids?: string;
	/** 能力缺口矩阵一行：{upstream, downstream, covered_by, strength} */
	gap_json?: string;
	checked_by?: string;
	checked_at: string;
}

/** 提问闸门产生的问题：只问会改变下一步动作的问题，附默认答案 */
export interface QuestionRow {
	id: number;
	hypothesis_id?: string;
	brief_ref?: string;
	field: string;
	question: string;
	default_answer?: string;
	answer?: string;
	/** open | answered | defaulted */
	status: string;
	asked_at: string;
	resolved_at?: string;
}

/** 评测器：某条线的评测脚本及其质量度量（噪声底、审计漏检率） */
export interface EvaluatorRow {
	id: string;
	line_id?: string;
	script_path?: string;
	script_hash?: string;
	metric_names?: string;
	/** JSON：每个指标的 {n, mean, sd}，来自同配置重复 run 实测 */
	noise_floor?: string;
	anchor_id?: string;
	audit_miss_rate?: number;
	last_audit_at?: string;
}

/** 派发记录：一个 dispatch 或 review 角色会话在进度表上的一行 */
export interface DispatchRow {
	id: number;
	line_id?: string;
	hypothesis_id?: string;
	session?: string;
	stage: string;
	/** 显式声明的父阶段：阶段间的上下文分叉关系以此为准 */
	parent_stage?: string;
	goal?: string;
	pid?: number;
	/** running | completed | failed | gate_blocked | gateway_unreachable | stale */
	status: string;
	exit_code?: number;
	summary?: string;
	log_path?: string;
	/** 执行该派发所用模型与 provider（异构编排可审计性） */
	model?: string;
	provider?: string;
	started_at: string;
	finished_at?: string;
}

/** 失效边界：把"跑到崩"的观测变成方向层一等信号（退化/压力条件下核心指标骤降）。
 *  run 必须属于本线；drop_ratio 由 (baseline-stressed)/baseline 自动计算。 */
export interface FailureBoundaryInput {
	runKey: string;
	lineId?: string;
	hypothesisId?: string;
	condition: string;
	metric?: string;
	baseline?: number;
	stressed?: number;
	dropRatio?: number;
	note?: string;
}

export interface FailureBoundaryRow {
	id: number;
	run_key: string;
	line_id?: string;
	hypothesis_id?: string;
	condition: string;
	metric?: string;
	baseline?: number;
	stressed?: number;
	drop_ratio?: number;
	note?: string;
	created_at: string;
}

/** 论文侧对账：figure/table 的每个数字必须锚定 verified run 的工件或指标 */
export interface PaperArtifactInput {
	kind: "figure" | "table" | "text_claim";
	ref: string;
	runKey?: string;
	artifactPath?: string;
	metricName?: string;
	sourceSha256?: string;
	claimId?: number;
	note?: string;
}

export interface PaperArtifactRow {
	id: number;
	kind: string;
	ref: string;
	run_key?: string;
	artifact_path?: string;
	metric_name?: string;
	source_sha256?: string;
	claim_id?: number;
	note?: string;
	created_at: string;
	verified_at?: string;
}

/** 锚：改进信号所依附的、模型改不动的对象 */
export interface AnchorRow {
	id: string;
	/** held_out_split | hidden_scenarios | fixed_budget | external_verifier | human_rubric | sealed_env */
	kind: string;
	/** strong | medium | weak */
	strength: string;
	definition_path?: string;
	/** JSON：{git?, net?, hiddenTests?} 封闭等级 */
	sealing_level?: string;
	note?: string;
}

/** 群聊评审（council）：executor/auditor/chair 三类角色进程在共享会话记录中对抗质证，
 *  chair 给出 approved/rejected 裁决；裁决是 run 完成门禁的依据，fail-closed */
export interface CouncilRow {
	id: string;
	line_id?: string;
	run_key?: string;
	topic: string;
	/** open | approved | rejected | expired */
	status: string;
	max_rounds: number;
	round: number;
	verdict?: string;
	verdict_note?: string;
	verdict_refs?: string;
	/** 升级事项（JSON 数组文本）：修复清单里属于 router 或发起者的动作，执行者无权完成，
	 *  由派发员逐项处理后续跑；与 verdict_note 分开存放，避免把跨角色事项混进执行者清单 */
	escalations?: string;
	created_at: string;
	closed_at?: string;
}

/** 群聊评审中的单条发言：round 内按角色留痕，refs 指向证据（run/工件/claim） */
export interface CouncilMessageRow {
	id: number;
	council_id: string;
	round: number;
	/** executor | auditor | chair 等角色发言 */
	role: string;
	content: string;
	refs?: string;
	/** 审计意见的严重级别：blocking | advisory | note；executor 与 chair 发言可空 */
	severity?: string;
	ts: string;
}

/** 受控作业目录：仪器、数据与评测的一等登记条目。instrument 的 ref 是端点 baseUrl，
 *  dataset/eval 的 ref 是项目相对位置；指纹一经登记不可变，新内容须登记新条目 */
export interface CatalogEntryRow {
	id: string;
	/** instrument | dataset | eval */
	kind: string;
	/** instrument: 端点 baseUrl；dataset/eval: 项目相对位置 */
	ref: string;
	/** instrument: shortHash({ref, model, meta})；dataset/eval: 文件内容 sha256 */
	fingerprint: string;
	/** instrument: 期望的响应 model 字段，provenance 对账据此判定越界 */
	model?: string;
	meta?: string;
	created_at: string;
}

/** 受控作业：controlled tier 的 run 必须先声明作业并通过对账才能标记完成；
 *  spec 是 JobSpecInput 的稳定序列化，spec_hash 供状态卡与提示词引用 */
export interface JobRow {
	id: string;
	run_key: string;
	line_id?: string;
	spec: string;
	spec_hash: string;
	/** open | closed；评测结束后仍 open 属正常，closed 非完成必需 */
	status: string;
	created_at: string;
	closed_at?: string;
}

/** 受控作业对账记录：coverage（场景覆盖）/ aggregation（聚合重算）/ provenance（仪器溯源）
 *  三类各取 id 最大的一条作为最新判定，可重复执行，旧记录保留为历史 */
export interface ReconciliationRow {
	id: number;
	job_id: string;
	run_key: string;
	kind: string;
	/** pass | fail */
	status: string;
	expected?: string;
	actual?: string;
	note?: string;
	ts: string;
}

/** 受控作业规格：populations 声明要覆盖的成员全集，instruments 绑定目录里的仪器条目，
 *  aggregate 声明聚合统计方式（当前只支持 mean）；spec_hash 按稳定序列化计算 */
export interface JobSpecInput {
	populations: { id: string; kind: string; members: string[] }[];
	instruments: { role: string; catalog_id: string; min_calls?: number }[];
	data?: { catalog_id: string; path: string }[];
	/** 配对对账的两侧审计文件，相对 runDir；缺省为客户端 eval 审计与代理审计 */
	pairing?: { client_audit?: string; proxy_audit?: string };
	/** 代理身份固定：代理启动时把模块文件与源码的 sha256 写入 audit/proxy_identity.json
	 *  （源码哈希来自构建期嵌入的常量）；受控作业在此声明期望值，配对对账逐项核对，
	 *  缺文件或不一致即 fail。module_sha256 可选：仅当声明时才核对 */
	proxy?: { source_sha256?: string; module_sha256?: string };
	/** 调度方探测的声明：状态码按模式精确核对，不符即 fail；
	 *  upstream_key_file 指向鉴权凭据文件，代理转发上游拒绝探测时补上该头，值不落盘 */
	probes?: {
		expect_status?: { upstream_reject?: number; upstream_unreachable?: number };
		upstream_key_file?: string;
		upstream_key_header?: string;
	};
	params?: Record<string, unknown>;
	/** 任务书的验收量：与 aggregate.metric 分开登记，便于核对声明的测量设计
	 *  是否就是验收标准本身。两者不一致时完成门禁 block（另行登记同名指标不能替代）。 */
	acceptance?: { metric: string; threshold?: number };
	aggregate: { stat: "mean"; over: string; metric: string; tolerance?: number };
}

export interface RunInput {
	lineId: string;
	title?: string;
	stage?: string;
	model?: string;
	endpoint?: string;
	config?: unknown;
	note?: string;
	/** 绑定研究假设：dispatch --hypothesis 派发的 run 必须携带 */
	hypothesisId?: string;
	/** 受控分层：缺省按 LAB_TIER 环境变量解析（controlled 之外的取值一律 exploratory） */
	tier?: string;
}

export interface MetricInput {
	stage?: string;
	context?: string;
	/** 更正已存在的同名指标时必填；旧值保留为历史版本 */
	reviseReason?: string;
}

export type FailClass = "infra_error" | "format_violation" | "semantic_fail";

/** 连续失败熔断阈值：同一线累计 3 次 failed 自动暂停 */
export const FAILURE_BREAKER_THRESHOLD = 3;

/** 执行锁默认租期：写入时自动续期，进程死亡后到期可被接管 */
export const DEFAULT_LOCK_TTL_MS = 90 * 60_000;

/** 假设状态机：合法迁移边；terminal 态不支持再迁移 */
export const HYPOTHESIS_TRANSITIONS: Record<string, string[]> = {
	proposed: ["queued", "killed", "stale"],
	queued: ["running", "proposed", "killed", "stale"],
	running: ["supported", "refuted", "killed", "queued", "stale"],
	supported: [],
	refuted: [],
	killed: [],
	stale: ["queued", "proposed", "killed"],
};

/** 执行锁：同一实验线同时只允许一个持有者写入 */
export interface LockRow {
	line_id: string;
	holder: string;
	pid?: number;
	acquired_at: string;
	renewed_at: string;
	ttl_ms: number;
}

/** 活动日志：账本上每一次变更动作的统一留痕 */
export interface ActivityRow {
	id: number;
	ts: string;
	actor: string;
	action: string;
	line_id?: string;
	run_key?: string;
	claim_id?: number;
	worker_id?: number;
	detail?: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS lines (
  id TEXT PRIMARY KEY,
  title TEXT,
  parent_line TEXT,
  forked_from_run TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  note TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  paused_reason TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS runs (
  run_key TEXT PRIMARY KEY,
  line_id TEXT NOT NULL REFERENCES lines(id),
  title TEXT,
  stage TEXT,
  model TEXT,
  endpoint TEXT,
  endpoint_fingerprint TEXT,
  config_fingerprint TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  fail_class TEXT,
  note TEXT,
  eval_spec TEXT,
  verification TEXT,
  verification_note TEXT,
  verified_at TEXT,
  script_hash TEXT,
  snapshot_at TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_runs_line ON runs(line_id);
CREATE TABLE IF NOT EXISTS metrics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_key TEXT NOT NULL REFERENCES runs(run_key),
  name TEXT NOT NULL,
  value REAL NOT NULL,
  stage TEXT,
  context TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  superseded_by INTEGER,
  revise_reason TEXT,
  recorded_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_metrics_run ON metrics(run_key);
CREATE INDEX IF NOT EXISTS idx_metrics_name ON metrics(name);
CREATE TABLE IF NOT EXISTS artifacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_key TEXT NOT NULL REFERENCES runs(run_key),
  rel_path TEXT NOT NULL,
  kind TEXT,
  checksum TEXT,
  recorded_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_artifacts_run ON artifacts(run_key);
CREATE TABLE IF NOT EXISTS claims (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  statement TEXT NOT NULL,
  line_id TEXT,
  evidence TEXT,
  check_json TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  verdict_note TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE TABLE IF NOT EXISTS workers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  line_id TEXT NOT NULL REFERENCES lines(id),
  task TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  report TEXT,
  pid INTEGER,
  exit_code INTEGER,
  created_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_workers_line ON workers(line_id);
CREATE TABLE IF NOT EXISTS line_locks (
  line_id TEXT PRIMARY KEY REFERENCES lines(id),
  holder TEXT NOT NULL,
  pid INTEGER,
  acquired_at TEXT NOT NULL,
  renewed_at TEXT NOT NULL,
  ttl_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  line_id TEXT,
  run_key TEXT,
  claim_id INTEGER,
  worker_id INTEGER,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_activity_line ON activity(line_id);
CREATE INDEX IF NOT EXISTS idx_activity_run ON activity(run_key);
CREATE TABLE IF NOT EXISTS hypotheses (
  id TEXT PRIMARY KEY,
  line_id TEXT,
  parent_run TEXT,
  parent_hypothesis TEXT,
  statement TEXT NOT NULL,
  prediction TEXT NOT NULL,
  discriminator TEXT NOT NULL,
  prior REAL NOT NULL DEFAULT 0.5,
  expected_gain REAL,
  eval_ref TEXT,
  anchor_ref TEXT,
  held_out_spec TEXT,
  budget_cap REAL,
  kill_after INTEGER NOT NULL DEFAULT 3,
  provenance TEXT NOT NULL,
  provenance_ref TEXT,
  status TEXT NOT NULL DEFAULT 'proposed',
  rank_score REAL,
  rank_components TEXT,
  decided_run TEXT,
  decision_note TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_hypotheses_line ON hypotheses(line_id);
CREATE INDEX IF NOT EXISTS idx_hypotheses_status ON hypotheses(status);
CREATE TABLE IF NOT EXISTS novelty_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hypothesis_id TEXT NOT NULL REFERENCES hypotheses(id),
  query TEXT NOT NULL,
  sources TEXT,
  verdict TEXT NOT NULL,
  evidence_ids TEXT,
  checked_by TEXT,
  checked_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_novelty_hypothesis ON novelty_checks(hypothesis_id);
CREATE TABLE IF NOT EXISTS questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hypothesis_id TEXT,
  brief_ref TEXT,
  field TEXT NOT NULL,
  question TEXT NOT NULL,
  default_answer TEXT,
  answer TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  asked_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_questions_hypothesis ON questions(hypothesis_id);
CREATE TABLE IF NOT EXISTS evaluators (
  id TEXT PRIMARY KEY,
  line_id TEXT,
  script_path TEXT,
  script_hash TEXT,
  metric_names TEXT,
  noise_floor TEXT,
  anchor_id TEXT,
  audit_miss_rate REAL,
  last_audit_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_evaluators_line ON evaluators(line_id);
CREATE TABLE IF NOT EXISTS anchors (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  strength TEXT NOT NULL,
  definition_path TEXT,
  sealing_level TEXT,
  note TEXT
);
CREATE TABLE IF NOT EXISTS dispatches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  line_id TEXT,
  hypothesis_id TEXT,
  session TEXT,
  stage TEXT NOT NULL,
  parent_stage TEXT,
  goal TEXT,
  pid INTEGER,
  status TEXT NOT NULL DEFAULT 'running',
  exit_code INTEGER,
  summary TEXT,
  log_path TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_dispatches_stage ON dispatches(stage);
CREATE INDEX IF NOT EXISTS idx_dispatches_status ON dispatches(status);
CREATE TABLE IF NOT EXISTS councils (
  id TEXT PRIMARY KEY,
  line_id TEXT,
  run_key TEXT,
  topic TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  max_rounds INTEGER NOT NULL DEFAULT 3,
  round INTEGER NOT NULL DEFAULT 0,
  verdict TEXT,
  verdict_note TEXT,
  verdict_refs TEXT,
  escalations TEXT,
  created_at TEXT NOT NULL,
  closed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_councils_status ON councils(status);
CREATE TABLE IF NOT EXISTS council_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  council_id TEXT NOT NULL REFERENCES councils(id),
  round INTEGER NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  refs TEXT,
  severity TEXT,
  ts TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_council_messages_council ON council_messages(council_id);
CREATE TABLE IF NOT EXISTS catalog (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,           -- instrument|dataset|eval
  ref TEXT NOT NULL,            -- instrument: 端点 baseUrl；dataset/eval: 项目相对位置
  fingerprint TEXT NOT NULL,
  model TEXT,                   -- instrument: 期望的响应 model 字段
  meta TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,          -- job-<run_key>
  run_key TEXT NOT NULL,
  line_id TEXT,
  spec TEXT NOT NULL,
  spec_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',   -- open|closed
  created_at TEXT NOT NULL, closed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_jobs_run ON jobs(run_key);
CREATE TABLE IF NOT EXISTS reconciliations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  run_key TEXT NOT NULL,
  kind TEXT NOT NULL,           -- coverage|aggregation|provenance
  status TEXT NOT NULL,         -- pass|fail
  expected TEXT, actual TEXT,
  note TEXT, ts TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recon_job ON reconciliations(job_id);
CREATE TABLE IF NOT EXISTS failure_boundaries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_key TEXT NOT NULL REFERENCES runs(run_key),
  line_id TEXT,
  hypothesis_id TEXT,
  condition TEXT NOT NULL,
  metric TEXT,
  baseline REAL,
  stressed REAL,
  drop_ratio REAL,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_failure_boundaries_line ON failure_boundaries(line_id);
CREATE INDEX IF NOT EXISTS idx_failure_boundaries_hypothesis ON failure_boundaries(hypothesis_id);
CREATE TABLE IF NOT EXISTS paper_artifacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  run_key TEXT,
  artifact_path TEXT,
  metric_name TEXT,
  source_sha256 TEXT,
  claim_id INTEGER,
  note TEXT,
  created_at TEXT NOT NULL,
  verified_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_paper_artifacts_run ON paper_artifacts(run_key);
`;

export class LabRegistry {
	readonly db: DatabaseSync;
	readonly runsRoot: string;

	constructor(opts: { dbPath: string; runsRoot: string }) {
		mkdirSync(opts.runsRoot, { recursive: true });
		this.runsRoot = opts.runsRoot;
		this.db = new DatabaseSync(opts.dbPath);
		this.db.exec("PRAGMA journal_mode = WAL;");
		// 多角色评审等场景下多个 router 进程并发写账本：写锁竞争时等待而不是报 BUSY
		this.db.exec("PRAGMA busy_timeout = 10000;");
		this.db.exec(SCHEMA);
		this.migrate();
	}

	/** 老账本补齐新列：CREATE TABLE IF NOT EXISTS 不会给已存在的表加字段 */
	private migrate(): void {
		const add = (table: string, column: string, ddl: string) => {
			const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[];
			if (!cols.some((c) => c.name === column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
		};
		add("lines", "consecutive_failures", "consecutive_failures INTEGER NOT NULL DEFAULT 0");
		add("lines", "paused_reason", "paused_reason TEXT");
		add("runs", "eval_spec", "eval_spec TEXT");
		add("runs", "verification", "verification TEXT");
		add("runs", "verification_note", "verification_note TEXT");
		add("runs", "verified_at", "verified_at TEXT");
		add("runs", "script_hash", "script_hash TEXT");
		add("runs", "snapshot_at", "snapshot_at TEXT");
		add("metrics", "revision", "revision INTEGER NOT NULL DEFAULT 1");
		add("metrics", "superseded_by", "superseded_by INTEGER");
		add("metrics", "revise_reason", "revise_reason TEXT");
		add("runs", "hypothesis_id", "hypothesis_id TEXT");
		add("dispatches", "parent_stage", "parent_stage TEXT");
		add("council_messages", "severity", "severity TEXT");
		add("councils", "escalations", "escalations TEXT");
		add("runs", "tier", "tier TEXT NOT NULL DEFAULT 'exploratory'");
		// 异构编排：模型身份入派发表（可审计"谁在用什么模型发言"）
		add("dispatches", "model", "model TEXT");
		add("dispatches", "provider", "provider TEXT");
		// 方向层扩展：MVP 闸门、五大创新要素、四维闭环
		add("hypotheses", "mvp_spec", "mvp_spec TEXT");
		add("hypotheses", "broken_assumption", "broken_assumption TEXT");
		add("hypotheses", "core_contract", "core_contract TEXT");
		add("hypotheses", "accel_trick", "accel_trick TEXT");
		add("hypotheses", "ablation_window", "ablation_window TEXT");
		add("hypotheses", "failure_boundary", "failure_boundary TEXT");
		add("hypotheses", "closure_required", "closure_required INTEGER NOT NULL DEFAULT 0");
		add("hypotheses", "closure_json", "closure_json TEXT");
		// 能力缺口矩阵：新颖性检查附带缺口四元组
		add("novelty_checks", "gap_json", "gap_json TEXT");
	}

	close(): void {
		this.db.close();
	}

	createLine(
		id: string,
		opts: { title?: string; parentLine?: string; forkedFromRun?: string; note?: string } = {},
	): LineRow {
		if (this.getLine(id)) throw new Error(`实验线已存在: ${id}`);
		this.db
			.prepare(
				`INSERT INTO lines (id, title, parent_line, forked_from_run, status, note, created_at)
         VALUES (?, ?, ?, ?, 'active', ?, ?)`,
			)
			.run(id, opts.title ?? null, opts.parentLine ?? null, opts.forkedFromRun ?? null, opts.note ?? null, nowIso());
		this.act("line.create", { lineId: id }, opts.title ?? "");
		return this.getLine(id)!;
	}

	forkLine(
		newId: string,
		from: { lineId?: string; runKey?: string },
		note?: string,
	): { line: LineRow; inheritedRuns: number } {
		let parentLine: string | undefined;
		let forkedFromRun: string | undefined;
		if (from.runKey) {
			const run = this.getRun(from.runKey);
			if (!run) throw new Error(`fork 来源 run 不存在: ${from.runKey}`);
			parentLine = run.line_id;
			forkedFromRun = run.run_key;
		} else if (from.lineId) {
			if (!this.getLine(from.lineId)) throw new Error(`fork 来源线不存在: ${from.lineId}`);
			parentLine = from.lineId;
		} else {
			throw new Error("fork 需要 lineId 或 runKey 之一");
		}
		const line = this.createLine(newId, { parentLine, forkedFromRun, note });
		this.act("line.fork", { lineId: newId }, `from ${forkedFromRun ?? parentLine ?? ""}`);
		let inheritedRuns = 0;
		if (forkedFromRun !== undefined && parentLine !== undefined) {
			const cnt = this.db
				.prepare(
					`SELECT COUNT(*) AS n FROM runs WHERE line_id = ? AND started_at <= (SELECT started_at FROM runs WHERE run_key = ?)`,
				)
				.get(parentLine, forkedFromRun) as unknown as { n: number };
			inheritedRuns = Number(cnt.n);
		}
		return { line, inheritedRuns };
	}

	getLine(id: string): LineRow | undefined {
		return this.db.prepare(`SELECT * FROM lines WHERE id = ?`).get(id) as unknown as LineRow | undefined;
	}

	listLines(): LineRow[] {
		return this.db.prepare(`SELECT * FROM lines ORDER BY created_at`).all() as unknown as LineRow[];
	}

	registerRun(input: RunInput): RunRow {
		const line = this.getLine(input.lineId);
		if (!line) throw new Error(`实验线不存在: ${input.lineId}`);
		if (line.status === "paused") {
			throw new Error(
				`实验线「${input.lineId}」已熔断暂停（${line.paused_reason ?? "连续失败"}）。先排查失败原因，再 lab_line_resume 显式恢复。`,
			);
		}
		if (input.hypothesisId) {
			const hyp = this.getHypothesis(input.hypothesisId);
			if (!hyp) throw new Error(`假设不存在: ${input.hypothesisId}`);
			if (hyp.status !== "queued" && hyp.status !== "running") {
				throw new Error(`假设 ${input.hypothesisId} 状态为 ${hyp.status}，只有 queued 或 running 的假设可登记 run`);
			}
		}
		// 执行锁：同线只允许一个进程持有写入权；同进程重入即续期
		this.acquireLineLock(input.lineId);
		const seqRow = this.db
			.prepare(`SELECT COUNT(*) AS n FROM runs WHERE line_id = ?`)
			.get(input.lineId) as unknown as { n: number };
		const seq = Number(seqRow.n) + 1;
		const runKey = `${input.lineId}-${String(seq).padStart(3, "0")}`;
		const configFp = input.config !== undefined ? shortHash(stableStringify(input.config)) : null;
		const endpointFp = input.endpoint ? shortHash(input.endpoint) : null;
		// 受控分层：LAB_TIER=controlled 登记为受控 run，完成门禁要求受控作业对账通过
		const tier = input.tier ?? (process.env.LAB_TIER === "controlled" ? "controlled" : "exploratory");
		this.db
			.prepare(
				`INSERT INTO runs (run_key, line_id, title, stage, model, endpoint, endpoint_fingerprint,
                       config_fingerprint, status, note, hypothesis_id, tier, started_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?)`,
			)
			.run(
				runKey,
				input.lineId,
				input.title ?? null,
				input.stage ?? null,
				input.model ?? null,
				input.endpoint ?? null,
				endpointFp,
				configFp,
				input.note ?? null,
				input.hypothesisId ?? null,
				tier,
				nowIso(),
			);
		mkdirSync(this.runDir(runKey), { recursive: true });
		mkdirSync(join(this.runDir(runKey), "logs"), { recursive: true });
		mkdirSync(join(this.runDir(runKey), "results"), { recursive: true });
		if (input.config !== undefined) {
			this.attachJsonArtifact(runKey, "config.json", input.config, "config");
		}
		this.act(
			"run.register",
			{ lineId: input.lineId, runKey },
			`stage=${input.stage ?? "-"} model=${input.model ?? "-"}`,
		);
		return this.getRun(runKey)!;
	}

	updateRun(runKey: string, patch: { status?: string; failClass?: FailClass | null; note?: string }): RunRow {
		const run = this.getRun(runKey);
		if (!run) throw new Error(`run 不存在: ${runKey}`);
		const nextStatus = patch.status ?? run.status;
		this.db
			.prepare(`UPDATE runs SET status = ?, fail_class = ?, note = ?, finished_at = ? WHERE run_key = ?`)
			.run(
				nextStatus,
				patch.failClass === undefined ? (run.fail_class ?? null) : (patch.failClass ?? null),
				patch.note ?? run.note ?? null,
				nextStatus !== "running" ? (nowIso() as string) : (run.finished_at ?? null),
				runKey,
			);
		if (patch.status && patch.status !== run.status) {
			this.act(
				"run.status",
				{ lineId: run.line_id, runKey },
				`${run.status}→${patch.status}${patch.failClass ? ` (${patch.failClass})` : ""}`,
			);
			if (patch.status === "failed") this.noteLineFailure(run.line_id, patch.failClass ?? null);
			if (patch.status === "completed") this.resetLineFailures(run.line_id);
			if (patch.status !== "running") this.maybeReleaseLineLock(run.line_id);
		}
		return this.getRun(runKey) as RunRow;
	}

	/** 任务书修订的发起者确认：把「这份任务书当前内容是发起者本人的决定」写成账本事件。
	 *  测量之后修订任务书天然可疑（照着答案出题），账本事件让复审能核对确认动作本身，
	 *  而不是只看文件 mtime 推断作者。sha256 由调用方传入，账本记录内容指纹。 */
	confirmBrief(input: { path: string; sha256?: string; note?: string; lineId?: string }): void {
		this.act(
			"brief.confirm",
			{ lineId: input.lineId },
			`${input.path} sha256=${input.sha256 ?? "未提供"}${input.note ? ` ${input.note}` : ""}`,
		);
	}

	/** 自动处置被否决的旧 run：同一线内仍挂 running、且存在 rejected/expired 场次、
	 *  又不是要保留的 run（approved 的交付 run 或正在修复的 run），统一收为 failed，
	 *  fail_class=semantic_fail，note 引用裁决场次并声明不作为结果引用。走独立更新
	 *  而非 updateRun，避免处置动作计入连续失败熔断（被否决是设计判定，非环境故障）。 */
	disposeSupersededRuns(input: { lineId: string; keepRunKey?: string; note?: string }): string[] {
		const disposed: string[] = [];
		for (const run of this.listRuns(input.lineId)) {
			if (run.status !== "running" || run.run_key === input.keepRunKey) continue;
			const verdicts = this.listCouncils({ runKey: run.run_key }).map((c) => c.status);
			if (!verdicts.some((s) => s === "rejected" || s === "expired")) continue;
			this.db
				.prepare(`UPDATE runs SET status = ?, fail_class = ?, note = ?, finished_at = ? WHERE run_key = ?`)
				.run(
					"failed",
					"semantic_fail",
					(input.note ?? "被质证否决后由驱动处置") + `；不作为结果引用`,
					nowIso(),
					run.run_key,
				);
			this.act(
				"run.dispose",
				{ lineId: input.lineId, runKey: run.run_key },
				`running→failed（${verdicts.filter((s) => s === "rejected" || s === "expired").join("/")} 场次）；不作为结果引用`,
			);
			disposed.push(run.run_key);
		}
		return disposed;
	}

	/** 连续失败熔断：同一线累计失败达到阈值即暂停登记，避免在坏环境里继续烧时间 */
	private noteLineFailure(lineId: string, failClass: FailClass | null): void {
		const line = this.getLine(lineId);
		if (!line) return;
		const n = Number(line.consecutive_failures ?? 0) + 1;
		const paused = n >= FAILURE_BREAKER_THRESHOLD;
		this.db
			.prepare(`UPDATE lines SET consecutive_failures = ?, status = ?, paused_reason = ? WHERE id = ?`)
			.run(
				n,
				paused ? "paused" : line.status,
				paused ? `连续 ${n} 次 failed（最近一次 ${failClass ?? "未分类"}）` : (line.paused_reason ?? null),
				lineId,
			);
		if (paused) this.act("line.breaker", { lineId }, `连续 ${n} 次 failed，线暂停`);
	}

	private resetLineFailures(lineId: string): void {
		this.db
			.prepare(`UPDATE lines SET consecutive_failures = 0, paused_reason = NULL WHERE id = ? AND status = 'active'`)
			.run(lineId);
	}

	resumeLine(lineId: string, note?: string): LineRow {
		const line = this.getLine(lineId);
		if (!line) throw new Error(`实验线不存在: ${lineId}`);
		this.db
			.prepare(`UPDATE lines SET status = 'active', consecutive_failures = 0, paused_reason = ? WHERE id = ?`)
			.run(note ? `resumed: ${note}` : null, lineId);
		this.act("line.resume", { lineId }, note ?? "");
		return this.getLine(lineId)!;
	}

	/** 记录评测复现命令：独立复核据此重跑，执行者不能自证。probes 是审计漏检率用的
	 *  故障探针（故意写坏的脚本变体，应产出与参考值不同的结果）；不写则 audit 的
	 *  漏检率分支按无探针处理 */
	setRunEvalSpec(
		runKey: string,
		spec: { script: string; args?: string[]; tolerance?: number; timeoutSec?: number; probes?: { script: string; args?: string[] }[] },
	): RunRow {
		const run = this.getRun(runKey);
		if (!run) throw new Error(`run 不存在: ${runKey}`);
		this.db.prepare(`UPDATE runs SET eval_spec = ? WHERE run_key = ?`).run(JSON.stringify(spec), runKey);
		this.act("run.eval_spec", { lineId: run.line_id, runKey }, spec.script);
		const updated = this.getRun(runKey)!;
		this.annotateConfigWithSnapshot(runKey, {
			scriptHash: updated.script_hash ?? null,
			snapshotAt: updated.snapshot_at ?? null,
		});
		return updated;
	}

	setSnapshotMeta(runKey: string, scriptHash: string, snapshotAt: string): RunRow {
		const run = this.getRun(runKey);
		if (!run) throw new Error(`run 不存在: ${runKey}`);
		this.db
			.prepare(`UPDATE runs SET script_hash = ?, snapshot_at = ? WHERE run_key = ?`)
			.run(scriptHash, snapshotAt, runKey);
		this.act("run.snapshot", { lineId: run.line_id, runKey }, `script_hash=${scriptHash.slice(0, 12)}`);
		this.annotateConfigWithSnapshot(runKey, { scriptHash, snapshotAt });
		return this.getRun(runKey)!;
	}

	setVerification(runKey: string, status: "verified" | "mismatch" | "unverified" | "drift", note: string): RunRow {
		const run = this.getRun(runKey);
		if (!run) throw new Error(`run 不存在: ${runKey}`);
		this.db
			.prepare(`UPDATE runs SET verification = ?, verification_note = ?, verified_at = ? WHERE run_key = ?`)
			.run(status, note, nowIso(), runKey);
		this.act(status === "drift" ? "run.drift" : "run.verify", { lineId: run.line_id, runKey }, `${status}: ${note}`);
		return this.getRun(runKey)!;
	}

	getRun(runKey: string): RunRow | undefined {
		return this.db.prepare(`SELECT * FROM runs WHERE run_key = ?`).get(runKey) as unknown as RunRow | undefined;
	}

	listRuns(lineId?: string): RunRow[] {
		if (lineId) {
			return this.db
				.prepare(`SELECT * FROM runs WHERE line_id = ? ORDER BY started_at`)
				.all(lineId) as unknown as RunRow[];
		}
		return this.db.prepare(`SELECT * FROM runs ORDER BY started_at`).all() as unknown as RunRow[];
	}

	recordMetric(runKey: string, name: string, value: number, opts: MetricInput = {}): MetricRow {
		if (!this.getRun(runKey)) throw new Error(`run 不存在: ${runKey}`);
		const latest = this.db
			.prepare(
				`SELECT * FROM metrics WHERE run_key = ? AND name = ? AND superseded_by IS NULL ORDER BY id DESC LIMIT 1`,
			)
			.get(runKey, name) as unknown as (MetricRow & { superseded_by: number | null }) | undefined;
		if (latest) {
			// 账本不可覆盖：同名指标重复写入需要修订理由，旧值保留为历史版本
			if (!opts.reviseReason) {
				throw new Error(
					`指标 ${name} 已记录（值 ${latest.value}）。账本条目不可覆盖——如需更正请提供 revise_reason（说明更正原因），旧值将保留为历史版本。`,
				);
			}
			const insert = this.db
				.prepare(
					`INSERT INTO metrics (run_key, name, value, stage, context, revision, revise_reason, recorded_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					runKey,
					name,
					value,
					opts.stage ?? latest.stage ?? null,
					opts.context ?? latest.context ?? null,
					Number(latest.revision ?? 1) + 1,
					opts.reviseReason,
					nowIso(),
				);
			const newId = Number(insert.lastInsertRowid);
			this.db.prepare(`UPDATE metrics SET superseded_by = ? WHERE id = ?`).run(newId, latest.id);
			const run = this.getRun(runKey);
			if (run) this.touchLock(run.line_id);
			this.act(
				"metric.revise",
				{ lineId: run?.line_id, runKey },
				`${name}: ${latest.value}→${value}（r${Number(latest.revision ?? 1) + 1}，${opts.reviseReason}）`,
			);
			return this.getMetric(newId);
		}
		this.db
			.prepare(`INSERT INTO metrics (run_key, name, value, stage, context, recorded_at) VALUES (?, ?, ?, ?, ?, ?)`)
			.run(runKey, name, value, opts.stage ?? null, opts.context ?? null, nowIso());
		const row = this.db
			.prepare(`SELECT * FROM metrics WHERE run_key = ? AND name = ? ORDER BY id DESC LIMIT 1`)
			.get(runKey, name) as unknown as MetricRow;
		const run = this.getRun(runKey);
		if (run) this.touchLock(run.line_id);
		this.act("metric.record", { lineId: run?.line_id, runKey }, `${name}=${value}`);
		return row;
	}

	private getMetric(id: number): MetricRow {
		return this.db.prepare(`SELECT * FROM metrics WHERE id = ?`).get(id) as unknown as MetricRow;
	}

	/** 同名指标的全部历史版本（含被取代的旧值），用于审计更正过程 */
	metricHistory(runKey: string, name: string): MetricRow[] {
		return this.db
			.prepare(`SELECT * FROM metrics WHERE run_key = ? AND name = ? ORDER BY id`)
			.all(runKey, name) as unknown as MetricRow[];
	}

	listMetrics(
		filter: { lineId?: string; runKey?: string; name?: string; stage?: string } = {},
		opts: { includeHistory?: boolean } = {},
	): MetricRow[] {
		const conds: string[] = [];
		const params: string[] = [];
		if (!opts.includeHistory) conds.push("m.superseded_by IS NULL");
		if (filter.runKey) {
			conds.push("m.run_key = ?");
			params.push(filter.runKey);
		}
		if (filter.lineId) {
			conds.push("r.line_id = ?");
			params.push(filter.lineId);
		}
		if (filter.name) {
			conds.push("m.name = ?");
			params.push(filter.name);
		}
		if (filter.stage) {
			conds.push("m.stage = ?");
			params.push(filter.stage);
		}
		const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
		return this.db
			.prepare(
				`SELECT m.*, r.line_id, r.model, r.endpoint FROM metrics m JOIN runs r ON r.run_key = m.run_key ${where} ORDER BY m.recorded_at, m.id`,
			)
			.all(...params) as unknown as MetricRow[];
	}

	runDir(runKey: string): string {
		return join(this.runsRoot, runKey);
	}

	attachJsonArtifact(runKey: string, relPath: string, data: unknown, kind = "result"): ArtifactRow {
		const abs = join(this.runDir(runKey), relPath);
		mkdirSync(join(abs, ".."), { recursive: true });
		writeFileSync(abs, stableStringify(normalizeJsonData(data)), "utf-8");
		return this.attachArtifact(runKey, relPath, kind);
	}

	/** 登记评测命令时把快照元数据写进 config.json：调用参数与它所属的那版脚本、
	 *  快照时刻同处一个文件，核对时不必再跨表拼接。字符串形式的 config 先解码，
	 *  避免把一段 JSON 文本再序列化一层。 */
	annotateConfigWithSnapshot(
		runKey: string,
		meta: { scriptHash?: string | null; snapshotAt?: string | null },
	): void {
		const path = join(this.runDir(runKey), "config.json");
		if (!existsSync(path)) return;
		let current: unknown;
		try {
			current = normalizeJsonData(JSON.parse(readFileSync(path, "utf-8")));
		} catch {
			return;
		}
		const base = current && typeof current === "object" && !Array.isArray(current)
			? (current as Record<string, unknown>)
			: { config: current };
		writeFileSync(
			path,
			stableStringify({
				...base,
				snapshot_at: meta.snapshotAt ?? null,
				script_hash: meta.scriptHash ?? null,
			}),
			"utf-8",
		);
		this.attachArtifact(runKey, "config.json", "config");
	}

	attachArtifact(runKey: string, relPath: string, kind = "other"): ArtifactRow {
		const run = this.getRun(runKey);
		if (!run) throw new Error(`run 不存在: ${runKey}`);
		const abs = join(this.runDir(runKey), relPath);
		// 内容码统一为原始 sha256 全位十六进制；12 位短码只用于目录指纹这类标识，不再承担内容核验
		const checksum = sha256File(abs);
		this.db
			.prepare(`INSERT INTO artifacts (run_key, rel_path, kind, checksum, recorded_at) VALUES (?, ?, ?, ?, ?)`)
			.run(runKey, relPath, kind, checksum, nowIso());
		this.touchLock(run.line_id);
		this.act("artifact.attach", { lineId: run.line_id, runKey }, `${relPath} (${kind})`);
		return this.db
			.prepare(`SELECT * FROM artifacts WHERE run_key = ? AND rel_path = ? ORDER BY id DESC LIMIT 1`)
			.get(runKey, relPath) as unknown as ArtifactRow;
	}

	listArtifacts(runKey: string): ArtifactRow[] {
		return this.db
			.prepare(`SELECT * FROM artifacts WHERE run_key = ? ORDER BY id`)
			.all(runKey) as unknown as ArtifactRow[];
	}

	// ---------- 科研判断（claims）----------

	addClaim(input: ClaimInput): ClaimRow {
		if (!input.statement?.trim()) throw new Error("判断陈述不能为空");
		this.db
			.prepare(
				`INSERT INTO claims (statement, line_id, evidence, check_json, status, created_at)
         VALUES (?, ?, ?, ?, 'open', ?)`,
			)
			.run(
				input.statement,
				input.lineId ?? null,
				input.evidence?.length ? JSON.stringify(input.evidence) : null,
				input.check ? JSON.stringify(input.check) : null,
				nowIso(),
			);
		const claim = this.db.prepare(`SELECT * FROM claims ORDER BY id DESC LIMIT 1`).get() as unknown as ClaimRow;
		this.act("claim.add", { lineId: input.lineId, claimId: claim.id }, input.statement.slice(0, 120));
		return claim;
	}

	getClaim(id: number): ClaimRow | undefined {
		return this.db.prepare(`SELECT * FROM claims WHERE id = ?`).get(id) as unknown as ClaimRow | undefined;
	}

	listClaims(filter: { status?: string; lineId?: string } = {}): ClaimRow[] {
		const conds: string[] = [];
		const params: string[] = [];
		if (filter.status) {
			conds.push("status = ?");
			params.push(filter.status);
		}
		if (filter.lineId) {
			conds.push("line_id = ?");
			params.push(filter.lineId);
		}
		const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
		return this.db.prepare(`SELECT * FROM claims ${where} ORDER BY id`).all(...params) as unknown as ClaimRow[];
	}

	resolveClaim(id: number, verdict: "supported" | "refuted", note?: string): ClaimRow {
		const claim = this.getClaim(id);
		if (!claim) throw new Error(`判断不存在: C${id}`);
		this.db
			.prepare(`UPDATE claims SET status = ?, verdict_note = ?, resolved_at = ? WHERE id = ?`)
			.run(verdict, note ?? null, nowIso(), id);
		this.act("claim.resolve", { lineId: claim.line_id, claimId: id }, `${verdict}: ${note ?? ""}`);
		return this.getClaim(id)!;
	}

	// ---------- 方向层：假设账本 ----------

	private nextSeqId(prefix: string, table: string, width: number): string {
		const row = this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as unknown as { n: number };
		return `${prefix}-${String(Number(row.n) + 1).padStart(width, "0")}`;
	}

	addHypothesis(input: HypothesisInput): HypothesisRow {
		if (!input.statement?.trim()) throw new Error("假设陈述不能为空");
		if (!input.prediction?.trim()) throw new Error("假设必须给出预测（若成立，哪个指标变化多少）");
		if (!input.discriminator?.trim()) throw new Error("假设必须给出判别条件（哪个观测能区分此假设与备择解释）");
		if (!input.provenance?.trim())
			throw new Error("假设必须注明来源（claim_conflict|residual|cross_line|saturation|human）");
		const id = this.nextSeqId("H", "hypotheses", 4);
		this.db
			.prepare(
				`INSERT INTO hypotheses (id, line_id, parent_run, parent_hypothesis, statement, prediction, discriminator,
				   prior, expected_gain, eval_ref, anchor_ref, held_out_spec, budget_cap, kill_after,
				   mvp_spec, broken_assumption, core_contract, accel_trick, ablation_window, failure_boundary,
				   closure_required,
				   provenance, provenance_ref, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?)`,
			)
			.run(
				id,
				input.lineId ?? null,
				input.parentRun ?? null,
				input.parentHypothesis ?? null,
				input.statement,
				input.prediction,
				input.discriminator,
				input.prior ?? 0.5,
				input.expectedGain ?? null,
				input.evalRef ?? null,
				input.anchorRef ?? null,
				input.heldOutSpec ?? null,
				input.budgetCap ?? null,
				input.killAfter ?? 3,
				input.mvpSpec ?? null,
				input.brokenAssumption ?? null,
				input.coreContract ?? null,
				input.accelTrick ?? null,
				input.ablationWindow ?? null,
				input.failureBoundary ?? null,
				input.closureRequired ? 1 : 0,
				input.provenance,
				input.provenanceRef ?? null,
				nowIso(),
			);
		this.act("hypothesis.create", { lineId: input.lineId }, `${id} ${input.statement.slice(0, 100)}`);
		return this.getHypothesis(id)!;
	}

	getHypothesis(id: string): HypothesisRow | undefined {
		return this.db.prepare(`SELECT * FROM hypotheses WHERE id = ?`).get(id) as unknown as HypothesisRow | undefined;
	}

	listHypotheses(filter: { lineId?: string; status?: string; limit?: number } = {}): HypothesisRow[] {
		const conds: string[] = [];
		const params: (string | number)[] = [];
		if (filter.lineId) {
			conds.push("line_id = ?");
			params.push(filter.lineId);
		}
		if (filter.status) {
			conds.push("status = ?");
			params.push(filter.status);
		}
		const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
		const limit = Math.min(filter.limit ?? 200, 1000);
		params.push(limit);
		return this.db
			.prepare(`SELECT * FROM hypotheses ${where} ORDER BY rank_score DESC, created_at LIMIT ?`)
			.all(...params) as unknown as HypothesisRow[];
	}

	/** 状态迁移：只允许假设状态机定义的边，非法迁移直接报错 */
	updateHypothesis(
		id: string,
		patch: {
			status?: string;
			lineId?: string | null;
			evalRef?: string | null;
			anchorRef?: string | null;
			heldOutSpec?: string | null;
			budgetCap?: number | null;
			killAfter?: number;
			expectedGain?: number | null;
			decisionNote?: string;
			mvpSpec?: string | null;
			brokenAssumption?: string | null;
			coreContract?: string | null;
			accelTrick?: string | null;
			ablationWindow?: string | null;
			failureBoundary?: string | null;
			closureRequired?: boolean;
			closureJson?: string | null;
		},
	): HypothesisRow {
		const hyp = this.getHypothesis(id);
		if (!hyp) throw new Error(`假设不存在: ${id}`);
		if (patch.status && patch.status !== hyp.status) {
			const allowed = HYPOTHESIS_TRANSITIONS[hyp.status] ?? [];
			if (!allowed.includes(patch.status)) {
				throw new Error(`假设状态迁移非法: ${hyp.status}→${patch.status}（允许: ${allowed.join(", ") || "无"}）`);
			}
		}
		const next = {
			status: patch.status ?? hyp.status,
			line_id: patch.lineId === undefined ? hyp.line_id : patch.lineId,
			eval_ref: patch.evalRef === undefined ? hyp.eval_ref : patch.evalRef,
			anchor_ref: patch.anchorRef === undefined ? hyp.anchor_ref : patch.anchorRef,
			held_out_spec: patch.heldOutSpec === undefined ? hyp.held_out_spec : patch.heldOutSpec,
			budget_cap: patch.budgetCap === undefined ? hyp.budget_cap : patch.budgetCap,
			kill_after: patch.killAfter ?? hyp.kill_after,
			expected_gain: patch.expectedGain === undefined ? hyp.expected_gain : patch.expectedGain,
			decision_note: patch.decisionNote ?? hyp.decision_note,
			mvp_spec: patch.mvpSpec === undefined ? hyp.mvp_spec : patch.mvpSpec,
			broken_assumption: patch.brokenAssumption === undefined ? hyp.broken_assumption : patch.brokenAssumption,
			core_contract: patch.coreContract === undefined ? hyp.core_contract : patch.coreContract,
			accel_trick: patch.accelTrick === undefined ? hyp.accel_trick : patch.accelTrick,
			ablation_window: patch.ablationWindow === undefined ? hyp.ablation_window : patch.ablationWindow,
			failure_boundary: patch.failureBoundary === undefined ? hyp.failure_boundary : patch.failureBoundary,
			closure_required: patch.closureRequired === undefined ? hyp.closure_required : patch.closureRequired ? 1 : 0,
			closure_json: patch.closureJson === undefined ? hyp.closure_json : patch.closureJson,
		};
		this.db
			.prepare(
				`UPDATE hypotheses SET status = ?, line_id = ?, eval_ref = ?, anchor_ref = ?, held_out_spec = ?,
				   budget_cap = ?, kill_after = ?, expected_gain = ?, decision_note = ?,
				   mvp_spec = ?, broken_assumption = ?, core_contract = ?, accel_trick = ?, ablation_window = ?,
				   failure_boundary = ?, closure_required = ?, closure_json = ? WHERE id = ?`,
			)
			.run(
				next.status,
				next.line_id ?? null,
				next.eval_ref ?? null,
				next.anchor_ref ?? null,
				next.held_out_spec ?? null,
				next.budget_cap ?? null,
				next.kill_after ?? 3,
				next.expected_gain ?? null,
				next.decision_note ?? null,
				next.mvp_spec ?? null,
				next.broken_assumption ?? null,
				next.core_contract ?? null,
				next.accel_trick ?? null,
				next.ablation_window ?? null,
				next.failure_boundary ?? null,
				next.closure_required ?? 0,
				next.closure_json ?? null,
				id,
			);
		if (patch.status && patch.status !== hyp.status) {
			this.act("hypothesis.status", { lineId: hyp.line_id ?? undefined }, `${id} ${hyp.status}→${patch.status}`);
		}
		return this.getHypothesis(id)!;
	}

	setHypothesisRank(id: string, score: number, components: unknown): HypothesisRow {
		const hyp = this.getHypothesis(id);
		if (!hyp) throw new Error(`假设不存在: ${id}`);
		this.db
			.prepare(`UPDATE hypotheses SET rank_score = ?, rank_components = ? WHERE id = ?`)
			.run(score, JSON.stringify(components), id);
		return this.getHypothesis(id)!;
	}

	/** 判定假设：supported 必须附已验证的 run，证据一并入账 */
	decideHypothesis(
		id: string,
		decision: "supported" | "refuted" | "killed",
		opts: { runKey?: string; note?: string } = {},
	): HypothesisRow {
		const hyp = this.getHypothesis(id);
		if (!hyp) throw new Error(`假设不存在: ${id}`);
		const allowed = HYPOTHESIS_TRANSITIONS[hyp.status] ?? [];
		if (!allowed.includes(decision)) {
			throw new Error(`假设状态迁移非法: ${hyp.status}→${decision}（允许: ${allowed.join(", ") || "无"}）`);
		}
		if (decision === "supported") {
			if (!opts.runKey) throw new Error("supported 必须给出支撑该判断的 run_key");
			const run = this.getRun(opts.runKey);
			if (!run) throw new Error(`run 不存在: ${opts.runKey}`);
			if (run.verification !== "verified") {
				throw new Error(`run ${opts.runKey} 的复核状态为 ${run.verification ?? "未复核"}，不能作为支撑证据`);
			}
			if (run.tier !== "controlled") {
				throw new Error(
					`run ${opts.runKey} 的 tier 为 ${run.tier ?? "exploratory"}，supported 判定必须以 controlled run 为支撑（exploratory run 是探索数据，升级为 controlled 需声明作业重跑）`,
				);
			}
			// 四维立体闭环（可选硬门禁）：closure_required=1 时四键必须带证据
			if (hyp.closure_required) {
				let closure: Record<string, { evidence?: unknown[]; note?: string }> = {};
				try {
					closure = JSON.parse(hyp.closure_json ?? "{}") as typeof closure;
				} catch {
					closure = {};
				}
				const holes = ["degradation", "theory", "repro", "physical"].filter((k) => {
					const c = closure[k];
					if (!c) return true;
					const hasEvidence = Array.isArray(c.evidence) && c.evidence.length > 0;
					const hasNote = typeof c.note === "string" && c.note.trim().length > 0;
					return !(hasEvidence || hasNote);
				});
				if (holes.length > 0) {
					throw new Error(
						`假设 ${id} 要求四维闭环，但 ${holes.join(" / ")} 缺证据（先 lab_record_closure 补齐再判定 supported）`,
					);
				}
			}
		}
		this.db
			.prepare(`UPDATE hypotheses SET status = ?, decided_run = ?, decision_note = ?, decided_at = ? WHERE id = ?`)
			.run(decision, opts.runKey ?? null, opts.note ?? null, nowIso(), id);
		this.act(
			"hypothesis.decide",
			{ lineId: hyp.line_id ?? undefined, runKey: opts.runKey },
			`${id} ${decision}${opts.note ? `: ${opts.note}` : ""}`,
		);
		return this.getHypothesis(id)!;
	}

	// ---------- 方向层：新颖性检查 ----------

	addNoveltyCheck(input: {
		hypothesisId: string;
		query: string;
		sources?: unknown;
		verdict: "novel" | "adjacent" | "duplicate" | "insufficient";
		evidenceIds?: unknown;
		/** 能力缺口矩阵一行：{upstream, downstream, covered_by, strength} */
		gap?: { upstream?: string; downstream?: string; coveredBy?: string; covered_by?: string; strength?: number };
		checkedBy?: string;
	}): NoveltyCheckRow {
		if (!this.getHypothesis(input.hypothesisId)) throw new Error(`假设不存在: ${input.hypothesisId}`);
		const gap = input.gap === undefined ? null : JSON.stringify(input.gap);
		this.db
			.prepare(
				`INSERT INTO novelty_checks (hypothesis_id, query, sources, verdict, evidence_ids, gap_json, checked_by, checked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				input.hypothesisId,
				input.query,
				input.sources === undefined ? null : JSON.stringify(input.sources),
				input.verdict,
				input.evidenceIds === undefined ? null : JSON.stringify(input.evidenceIds),
				gap,
				input.checkedBy ?? null,
				nowIso(),
			);
		const row = this.db
			.prepare(`SELECT * FROM novelty_checks ORDER BY id DESC LIMIT 1`)
			.get() as unknown as NoveltyCheckRow;
		this.act("novelty.check", {}, `${input.hypothesisId} ${input.verdict} (${input.query.slice(0, 80)})`);
		return row;
	}

	listNoveltyChecks(hypothesisId: string): NoveltyCheckRow[] {
		return this.db
			.prepare(`SELECT * FROM novelty_checks WHERE hypothesis_id = ? ORDER BY id DESC`)
			.all(hypothesisId) as unknown as NoveltyCheckRow[];
	}

	latestNoveltyCheck(hypothesisId: string): NoveltyCheckRow | undefined {
		return this.db
			.prepare(`SELECT * FROM novelty_checks WHERE hypothesis_id = ? ORDER BY id DESC LIMIT 1`)
			.get(hypothesisId) as unknown as NoveltyCheckRow | undefined;
	}

	// ---------- 方向层：提问闸门 ----------

	addQuestion(input: {
		hypothesisId?: string;
		briefRef?: string;
		field: string;
		question: string;
		defaultAnswer?: string;
	}): QuestionRow {
		this.db
			.prepare(
				`INSERT INTO questions (hypothesis_id, brief_ref, field, question, default_answer, status, asked_at)
         VALUES (?, ?, ?, ?, ?, 'open', ?)`,
			)
			.run(
				input.hypothesisId ?? null,
				input.briefRef ?? null,
				input.field,
				input.question,
				input.defaultAnswer ?? null,
				nowIso(),
			);
		const row = this.db.prepare(`SELECT * FROM questions ORDER BY id DESC LIMIT 1`).get() as unknown as QuestionRow;
		this.act("question.ask", {}, `${input.field}: ${input.question.slice(0, 100)}`);
		return row;
	}

	answerQuestion(id: number, answer: string, defaulted = false): QuestionRow {
		const q = this.db.prepare(`SELECT * FROM questions WHERE id = ?`).get(id) as unknown as QuestionRow | undefined;
		if (!q) throw new Error(`问题不存在: Q${id}`);
		this.db
			.prepare(`UPDATE questions SET answer = ?, status = ?, resolved_at = ? WHERE id = ?`)
			.run(answer, defaulted ? "defaulted" : "answered", nowIso(), id);
		this.act("question.answer", {}, `Q${id} ${defaulted ? "defaulted" : "answered"}: ${answer.slice(0, 100)}`);
		return this.db.prepare(`SELECT * FROM questions WHERE id = ?`).get(id) as unknown as QuestionRow;
	}

	listQuestions(filter: { hypothesisId?: string; status?: string; limit?: number } = {}): QuestionRow[] {
		const conds: string[] = [];
		const params: (string | number)[] = [];
		if (filter.hypothesisId) {
			conds.push("hypothesis_id = ?");
			params.push(filter.hypothesisId);
		}
		if (filter.status) {
			conds.push("status = ?");
			params.push(filter.status);
		}
		const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
		const limit = Math.min(filter.limit ?? 100, 500);
		params.push(limit);
		return this.db
			.prepare(`SELECT * FROM questions ${where} ORDER BY id DESC LIMIT ?`)
			.all(...params) as unknown as QuestionRow[];
	}

	// ---------- 方向层：评测器与锚 ----------

	addEvaluator(input: {
		id?: string;
		lineId?: string;
		scriptPath?: string;
		scriptHash?: string;
		metricNames?: unknown;
		anchorId?: string;
	}): EvaluatorRow {
		const id = input.id ?? this.nextSeqId("EV", "evaluators", 4);
		if (this.getEvaluator(id)) throw new Error(`评测器已存在: ${id}`);
		this.db
			.prepare(
				`INSERT INTO evaluators (id, line_id, script_path, script_hash, metric_names, anchor_id)
         VALUES (?, ?, ?, ?, ?, ?)`,
			)
			.run(
				id,
				input.lineId ?? null,
				input.scriptPath ?? null,
				input.scriptHash ?? null,
				input.metricNames === undefined ? null : JSON.stringify(input.metricNames),
				input.anchorId ?? null,
			);
		this.act("evaluator.register", { lineId: input.lineId }, id);
		return this.getEvaluator(id)!;
	}

	getEvaluator(id: string): EvaluatorRow | undefined {
		return this.db.prepare(`SELECT * FROM evaluators WHERE id = ?`).get(id) as unknown as EvaluatorRow | undefined;
	}

	listEvaluators(filter: { lineId?: string } = {}): EvaluatorRow[] {
		if (filter.lineId) {
			return this.db
				.prepare(`SELECT * FROM evaluators WHERE line_id = ? ORDER BY id`)
				.all(filter.lineId) as unknown as EvaluatorRow[];
		}
		return this.db.prepare(`SELECT * FROM evaluators ORDER BY id`).all() as unknown as EvaluatorRow[];
	}

	updateEvaluatorAudit(id: string, patch: { noiseFloor?: unknown; missRate?: number }): EvaluatorRow {
		const ev = this.getEvaluator(id);
		if (!ev) throw new Error(`评测器不存在: ${id}`);
		this.db
			.prepare(`UPDATE evaluators SET noise_floor = ?, audit_miss_rate = ?, last_audit_at = ? WHERE id = ?`)
			.run(
				patch.noiseFloor === undefined ? (ev.noise_floor ?? null) : JSON.stringify(patch.noiseFloor),
				patch.missRate === undefined ? (ev.audit_miss_rate ?? null) : patch.missRate,
				nowIso(),
				id,
			);
		this.act(
			"evaluator.audit",
			{ lineId: ev.line_id ?? undefined },
			`${id} noise=${patch.noiseFloor ? "set" : "-"} miss=${patch.missRate ?? "-"}`,
		);
		return this.getEvaluator(id)!;
	}

	addAnchor(input: {
		id?: string;
		kind: string;
		strength: string;
		definitionPath?: string;
		sealingLevel?: unknown;
		note?: string;
	}): AnchorRow {
		const id = input.id ?? this.nextSeqId("AN", "anchors", 3);
		if (this.getAnchor(id)) throw new Error(`锚已存在: ${id}`);
		this.db
			.prepare(
				`INSERT INTO anchors (id, kind, strength, definition_path, sealing_level, note) VALUES (?, ?, ?, ?, ?, ?)`,
			)
			.run(
				id,
				input.kind,
				input.strength,
				input.definitionPath ?? null,
				input.sealingLevel === undefined ? null : JSON.stringify(input.sealingLevel),
				input.note ?? null,
			);
		this.act("anchor.register", {}, `${id} ${input.kind} ${input.strength}`);
		return this.getAnchor(id)!;
	}

	getAnchor(id: string): AnchorRow | undefined {
		return this.db.prepare(`SELECT * FROM anchors WHERE id = ?`).get(id) as unknown as AnchorRow | undefined;
	}

	listAnchors(kind?: string): AnchorRow[] {
		if (kind) {
			return this.db.prepare(`SELECT * FROM anchors WHERE kind = ? ORDER BY id`).all(kind) as unknown as AnchorRow[];
		}
		return this.db.prepare(`SELECT * FROM anchors ORDER BY id`).all() as unknown as AnchorRow[];
	}

	// ---------- 派发进度表：每次 dispatch/review 在账本留一行，progress 据此渲染 ----------

	addDispatch(input: {
		lineId?: string;
		hypothesisId?: string;
		session?: string;
		stage: string;
		parentStage?: string;
		goal?: string;
		logPath?: string;
		model?: string;
		provider?: string;
	}): number {
		const r = this.db
			.prepare(
				`INSERT INTO dispatches (line_id, hypothesis_id, session, stage, parent_stage, goal, status, log_path, model, provider, started_at)
         VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?)`,
			)
			.run(
				input.lineId ?? null,
				input.hypothesisId ?? null,
				input.session ?? null,
				input.stage,
				input.parentStage ?? null,
				input.goal ?? null,
				input.logPath ?? null,
				input.model ?? null,
				input.provider ?? null,
				nowIso(),
			);
		this.act("dispatch.start", { lineId: input.lineId }, `${input.stage}: ${(input.goal ?? "").slice(0, 100)}`);
		return Number(r.lastInsertRowid);
	}

	updateDispatch(
		id: number,
		patch: { status?: string; exitCode?: number | null; pid?: number | null; summary?: string; model?: string; provider?: string },
	): void {
		const row = this.db.prepare(`SELECT * FROM dispatches WHERE id = ?`).get(id) as { status: string } | undefined;
		if (!row) throw new Error(`派发记录不存在: D${id}`);
		const status = patch.status ?? row.status;
		const terminal = ["completed", "failed", "gate_blocked", "gateway_unreachable", "stale"].includes(status);
		this.db
			.prepare(
				`UPDATE dispatches SET status = ?, exit_code = ?, pid = COALESCE(?, pid), summary = ?, model = COALESCE(?, model), provider = COALESCE(?, provider), finished_at = ? WHERE id = ?`,
			)
			.run(
				status,
				patch.exitCode === undefined ? null : patch.exitCode,
				patch.pid === undefined ? null : patch.pid,
				patch.summary ?? null,
				patch.model === undefined ? null : patch.model,
				patch.provider === undefined ? null : patch.provider,
				terminal ? nowIso() : null,
				id,
			);
		this.act("dispatch.finish", {}, `D${id} ${status}${patch.summary ? `: ${patch.summary.slice(0, 100)}` : ""}`);
	}

	listDispatches(filter: { status?: string; lineId?: string; limit?: number } = {}): DispatchRow[] {
		const conds: string[] = [];
		const params: (string | number)[] = [];
		if (filter.status) {
			conds.push("status = ?");
			params.push(filter.status);
		}
		if (filter.lineId) {
			conds.push("line_id = ?");
			params.push(filter.lineId);
		}
		const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
		const limit = Math.min(filter.limit ?? 100, 1000);
		params.push(limit);
		return this.db
			.prepare(`SELECT * FROM dispatches ${where} ORDER BY id DESC LIMIT ?`)
			.all(...params) as unknown as DispatchRow[];
	}

	// ---------- MVP 闸门：controlled 派发前必须有一条通过的 exploratory 雏形 ----------

	hasMvpProbe(hypothesisId: string): boolean {
		const row = this.db
			.prepare(
				`SELECT 1 AS ok FROM runs
         WHERE hypothesis_id = ? AND tier = 'exploratory' AND status = 'completed' AND verification = 'verified'
         LIMIT 1`,
			)
			.get(hypothesisId) as unknown as { ok: number } | undefined;
		return Boolean(row);
	}

	// ---------- 失效边界：把"跑到崩"变成方向层一等信号 ----------

	recordFailureBoundary(input: FailureBoundaryInput): FailureBoundaryRow {
		const run = this.getRun(input.runKey);
		if (!run) throw new Error(`run 不存在: ${input.runKey}`);
		if (!input.condition?.trim()) throw new Error("失效边界必须给出条件（退化/压力设置）");
		const drop =
			input.dropRatio ??
			(input.baseline !== undefined &&
			input.stressed !== undefined &&
			Number.isFinite(input.baseline) &&
			Number.isFinite(input.stressed) &&
			input.baseline !== 0
				? (input.baseline - input.stressed) / Math.abs(input.baseline)
				: undefined);
		this.db
			.prepare(
				`INSERT INTO failure_boundaries (run_key, line_id, hypothesis_id, condition, metric, baseline, stressed, drop_ratio, note, created_at)
	         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				input.runKey,
				input.lineId ?? run.line_id ?? null,
				input.hypothesisId ?? run.hypothesis_id ?? null,
				input.condition,
				input.metric ?? null,
				input.baseline ?? null,
				input.stressed ?? null,
				drop ?? null,
				input.note ?? null,
				nowIso(),
			);
		const row = this.db
			.prepare(`SELECT * FROM failure_boundaries ORDER BY id DESC LIMIT 1`)
			.get() as unknown as FailureBoundaryRow;
		this.act(
			"failure.boundary",
			{ lineId: row.line_id, runKey: input.runKey },
			`${input.condition}${input.metric ? ` @${input.metric}` : ""}${drop !== undefined ? ` drop=${(drop * 100).toFixed(1)}%` : ""}`,
		);
		return row;
	}

	listFailureBoundaries(filter: { lineId?: string; hypothesisId?: string; runKey?: string; limit?: number } = {}): FailureBoundaryRow[] {
		const conds: string[] = [];
		const params: (string | number)[] = [];
		if (filter.lineId) {
			conds.push("line_id = ?");
			params.push(filter.lineId);
		}
		if (filter.hypothesisId) {
			conds.push("hypothesis_id = ?");
			params.push(filter.hypothesisId);
		}
		if (filter.runKey) {
			conds.push("run_key = ?");
			params.push(filter.runKey);
		}
		const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
		const limit = Math.min(filter.limit ?? 100, 1000);
		params.push(limit);
		return this.db
			.prepare(`SELECT * FROM failure_boundaries ${where} ORDER BY id DESC LIMIT ?`)
			.all(...params) as unknown as FailureBoundaryRow[];
	}

	// ---------- 论文侧对账：figure/table 数字锚定 verified run ----------

	registerPaperArtifact(input: PaperArtifactInput): PaperArtifactRow {
		if (!input.kind || !["figure", "table", "text_claim"].includes(input.kind))
			throw new Error(`paper artifact kind 非法: ${input.kind}（figure|table|text_claim）`);
		if (!input.ref?.trim()) throw new Error("paper artifact 必须给出 ref（论文中的位置，如 Fig.3 / Table 2）");
		if (input.runKey) {
			const run = this.getRun(input.runKey);
			if (!run) throw new Error(`run 不存在: ${input.runKey}`);
			if (run.verification !== "verified")
				throw new Error(`run ${input.runKey} 复核状态为 ${run.verification ?? "未复核"}，不能锚定论文数字`);
			if (input.artifactPath) {
				// 同一路径可能被多次 attach（如 config.json 在快照注解后重写），取最新一行做锚定
				const art = this.db
					.prepare(`SELECT checksum FROM artifacts WHERE run_key = ? AND rel_path = ? ORDER BY id DESC LIMIT 1`)
					.get(input.runKey, input.artifactPath) as unknown as { checksum: string } | undefined;
				if (!art)
					throw new Error(`工件 ${input.artifactPath} 未在 run ${input.runKey} 登记，先 attachArtifact 再锚定`);
				if (!input.sourceSha256) input.sourceSha256 = art.checksum;
			}
			if (input.metricName) {
				const m = this.db
					.prepare(`SELECT 1 AS ok FROM metrics WHERE run_key = ? AND name = ? AND superseded_by IS NULL LIMIT 1`)
					.get(input.runKey, input.metricName) as unknown as { ok: number } | undefined;
				if (!m) throw new Error(`指标 ${input.metricName} 未在 run ${input.runKey} 登记，禁止凭空引用`);
			}
		}
		this.db
			.prepare(
				`INSERT INTO paper_artifacts (kind, ref, run_key, artifact_path, metric_name, source_sha256, claim_id, note, created_at)
	         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				input.kind,
				input.ref,
				input.runKey ?? null,
				input.artifactPath ?? null,
				input.metricName ?? null,
				input.sourceSha256 ?? null,
				input.claimId ?? null,
				input.note ?? null,
				nowIso(),
			);
		const row = this.db
			.prepare(`SELECT * FROM paper_artifacts ORDER BY id DESC LIMIT 1`)
			.get() as unknown as PaperArtifactRow;
		this.act("paper.artifact", {}, `${input.kind} ${input.ref}${input.runKey ? ` <- ${input.runKey}` : ""}`);
		return row;
	}

	listPaperArtifacts(filter: { runKey?: string; kind?: string; limit?: number } = {}): PaperArtifactRow[] {
		const conds: string[] = [];
		const params: (string | number)[] = [];
		if (filter.runKey) {
			conds.push("run_key = ?");
			params.push(filter.runKey);
		}
		if (filter.kind) {
			conds.push("kind = ?");
			params.push(filter.kind);
		}
		const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
		const limit = Math.min(filter.limit ?? 200, 1000);
		params.push(limit);
		return this.db
			.prepare(`SELECT * FROM paper_artifacts ${where} ORDER BY id DESC LIMIT ?`)
			.all(...params) as unknown as PaperArtifactRow[];
	}

	markPaperArtifactVerified(id: number, verifiedAt: string): PaperArtifactRow {
		const row = this.db
			.prepare(`SELECT * FROM paper_artifacts WHERE id = ?`)
			.get(id) as unknown as PaperArtifactRow | undefined;
		if (!row) throw new Error(`paper artifact 不存在: P${id}`);
		this.db.prepare(`UPDATE paper_artifacts SET verified_at = ? WHERE id = ?`).run(verifiedAt, id);
		return this.getPaperArtifact(id)!;
	}

	getPaperArtifact(id: number): PaperArtifactRow | undefined {
		return this.db.prepare(`SELECT * FROM paper_artifacts WHERE id = ?`).get(id) as unknown as
			| PaperArtifactRow
			| undefined;
	}

	// ---------- workers（router/worker 编排）----------

	addWorker(lineId: string, task: string, pid?: number): WorkerRow {
		if (!this.getLine(lineId)) throw new Error(`实验线不存在: ${lineId}`);
		this.db
			.prepare(`INSERT INTO workers (line_id, task, status, pid, created_at) VALUES (?, ?, 'running', ?, ?)`)
			.run(lineId, task, pid ?? null, nowIso());
		const worker = this.db.prepare(`SELECT * FROM workers ORDER BY id DESC LIMIT 1`).get() as unknown as WorkerRow;
		this.act("worker.spawn", { lineId, workerId: worker.id }, task.slice(0, 120));
		return worker;
	}

	getWorker(id: number): WorkerRow | undefined {
		return this.db.prepare(`SELECT * FROM workers WHERE id = ?`).get(id) as unknown as WorkerRow | undefined;
	}

	listWorkers(filter: { lineId?: string; status?: string } = {}): WorkerRow[] {
		const conds: string[] = [];
		const params: string[] = [];
		if (filter.lineId) {
			conds.push("line_id = ?");
			params.push(filter.lineId);
		}
		if (filter.status) {
			conds.push("status = ?");
			params.push(filter.status);
		}
		const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
		return this.db.prepare(`SELECT * FROM workers ${where} ORDER BY id`).all(...params) as unknown as WorkerRow[];
	}

	countRunningWorkers(): number {
		const row = this.db.prepare(`SELECT COUNT(*) AS n FROM workers WHERE status = 'running'`).get() as unknown as {
			n: number;
		};
		return Number(row.n);
	}

	finishWorker(id: number, status: "reported" | "failed", report: string, exitCode: number | null): WorkerRow {
		const worker = this.getWorker(id);
		this.db
			.prepare(`UPDATE workers SET status = ?, report = ?, exit_code = ?, finished_at = ? WHERE id = ?`)
			.run(status, report, exitCode, nowIso(), id);
		if (worker) {
			this.act("worker.finish", { lineId: worker.line_id, workerId: id }, `${status} exit=${exitCode}`);
			this.maybeReleaseLineLock(worker.line_id);
		}
		return this.getWorker(id)!;
	}

	// ---------- 群聊评审（council）：executor/auditor/chair 质证与裁决 ----------

	openCouncil(opts: { lineId?: string; runKey?: string; topic: string; maxRounds?: number }): CouncilRow {
		if (!opts.topic?.trim()) throw new Error("council 必须给出议题（topic）");
		if (!opts.runKey && !opts.lineId) throw new Error("openCouncil 需要 runKey 或 lineId 之一");
		// 同一 runKey / 同一实验线同时只允许一个进行中的 council，避免裁决口径分裂
		if (opts.runKey) {
			const existing = this.db
				.prepare(`SELECT id FROM councils WHERE run_key = ? AND status = 'open'`)
				.get(opts.runKey) as unknown as { id: string } | undefined;
			if (existing)
				throw new Error(`run ${opts.runKey} 已有进行中的 council: ${existing.id}（先裁决或关闭再开新的）`);
		}
		if (opts.lineId) {
			const existing = this.db
				.prepare(`SELECT id FROM councils WHERE line_id = ? AND status = 'open'`)
				.get(opts.lineId) as unknown as { id: string } | undefined;
			if (existing)
				throw new Error(`实验线 ${opts.lineId} 已有进行中的 council: ${existing.id}（先裁决或关闭再开新的）`);
		}
		let id: string;
		if (opts.runKey) {
			// 同一 run 的旧 council 已关闭（rejected/expired）时允许再开，id 带序号去重
			id = `council-${opts.runKey}`;
			if (this.getCouncil(id)) {
				const row = this.db
					.prepare(`SELECT COUNT(*) AS n FROM councils WHERE id LIKE ?`)
					.get(`council-${opts.runKey}-%`) as unknown as { n: number };
				id = `council-${opts.runKey}-${String(Number(row.n) + 2).padStart(3, "0")}`;
			}
		} else if (opts.lineId) {
			// 序号覆盖该线全部 council：含 runKey 绑定的（其 line_id 为空但属于本线的 run）
			const row = this.db
				.prepare(
					`SELECT COUNT(*) AS n FROM councils WHERE line_id = ?
					   OR run_key IN (SELECT run_key FROM runs WHERE line_id = ?)`,
				)
				.get(opts.lineId, opts.lineId) as unknown as { n: number };
			id = `council-${opts.lineId}-${String(Number(row.n) + 1).padStart(3, "0")}`;
		} else {
			throw new Error("openCouncil 需要 runKey 或 lineId 之一");
		}
		this.db
			.prepare(
				`INSERT INTO councils (id, line_id, run_key, topic, status, max_rounds, round, created_at)
         VALUES (?, ?, ?, ?, 'open', ?, 0, ?)`,
			)
			.run(id, opts.lineId ?? null, opts.runKey ?? null, opts.topic, opts.maxRounds ?? 3, nowIso());
		this.act("council.open", { lineId: opts.lineId, runKey: opts.runKey }, `${id} ${opts.topic.slice(0, 100)}`);
		return this.getCouncil(id)!;
	}

	getCouncil(id: string): CouncilRow | undefined {
		return this.db.prepare(`SELECT * FROM councils WHERE id = ?`).get(id) as unknown as CouncilRow | undefined;
	}

	listCouncils(filter: { status?: string; lineId?: string; runKey?: string } = {}): CouncilRow[] {
		const conds: string[] = [];
		const params: string[] = [];
		if (filter.status) {
			conds.push("status = ?");
			params.push(filter.status);
		}
		if (filter.lineId) {
			conds.push("line_id = ?");
			params.push(filter.lineId);
		}
		if (filter.runKey) {
			conds.push("run_key = ?");
			params.push(filter.runKey);
		}
		const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
		return this.db
			.prepare(`SELECT * FROM councils ${where} ORDER BY created_at, id`)
			.all(...params) as unknown as CouncilRow[];
	}

	addCouncilMessage(opts: {
		councilId: string;
		round: number;
		role: string;
		content: string;
		refs?: string;
		/** blocking | advisory | note；不传表示未分级（executor/chair 发言） */
		severity?: string;
	}): number {
		const council = this.getCouncil(opts.councilId);
		if (!council) throw new Error(`council 不存在: ${opts.councilId}`);
		if (council.status !== "open")
			throw new Error(`council ${opts.councilId} 已关闭（${council.status}），不能再发言`);
		if (!Number.isInteger(opts.round) || opts.round < 1)
			throw new Error(`round 非法: ${opts.round}（轮次从 1 开始）`);
		if (opts.round > council.max_rounds) {
			throw new Error(`round ${opts.round} 超出 council ${opts.councilId} 的轮次上限 ${council.max_rounds}`);
		}
		if (!opts.content?.trim()) throw new Error("发言内容不能为空");
		if (opts.severity !== undefined && !["blocking", "advisory", "note"].includes(opts.severity)) {
			throw new Error(`severity 非法: ${opts.severity}（只允许 blocking|advisory|note）`);
		}
		const r = this.db
			.prepare(
				`INSERT INTO council_messages (council_id, round, role, content, refs, severity, ts) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(opts.councilId, opts.round, opts.role, opts.content, opts.refs ?? null, opts.severity ?? null, nowIso());
		this.act(
			"council.message",
			{ lineId: council.line_id ?? undefined, runKey: council.run_key ?? undefined },
			`${opts.councilId} R${opts.round} ${opts.role}${opts.severity ? `[${opts.severity}]` : ""}: ${opts.content.slice(0, 80)}`,
		);
		return Number(r.lastInsertRowid);
	}

	councilTranscript(councilId: string): CouncilMessageRow[] {
		return this.db
			.prepare(`SELECT * FROM council_messages WHERE council_id = ? ORDER BY id`)
			.all(councilId) as unknown as CouncilMessageRow[];
	}

	closeCouncil(
		id: string,
		status: "approved" | "rejected" | "expired",
		verdictNote?: string,
		verdictRefs?: string,
		escalations?: string,
	): CouncilRow {
		const council = this.getCouncil(id);
		if (!council) throw new Error(`council 不存在: ${id}`);
		if (council.status !== "open")
			throw new Error(`council ${id} 已关闭（${council.status}），裁决只能从 open 状态做出`);
		this.db
			.prepare(
				`UPDATE councils SET status = ?, verdict = ?, verdict_note = ?, verdict_refs = ?, escalations = ?, closed_at = ? WHERE id = ?`,
			)
			.run(status, status, verdictNote ?? null, verdictRefs ?? null, escalations ?? null, nowIso(), id);
		this.act(
			"council.verdict",
			{ lineId: council.line_id ?? undefined, runKey: council.run_key ?? undefined },
			`${id} ${status}${verdictNote ? `: ${verdictNote.slice(0, 100)}` : ""}`,
		);
		return this.getCouncil(id)!;
	}

	bumpCouncilRound(id: string): CouncilRow {
		const council = this.getCouncil(id);
		if (!council) throw new Error(`council 不存在: ${id}`);
		if (council.status !== "open") throw new Error(`council ${id} 已关闭（${council.status}），无法推进轮次`);
		this.db.prepare(`UPDATE councils SET round = round + 1 WHERE id = ?`).run(id);
		return this.getCouncil(id)!;
	}

	// ---------- 受控作业：目录（catalog）、作业声明（jobs）与对账账本（reconciliations）----------

	/** 项目根：runsRoot 即 <project>/runs，dataset/eval 的 ref 按项目相对位置解析到此处 */
	private projectRoot(): string {
		return dirname(this.runsRoot);
	}

	/** 登记目录条目：instrument 指纹锚定 {ref, model}，dataset/eval 锚定文件内容 sha256。
	 *  同 id 同指纹幂等返回现有条目；同 id 异指纹抛错——目录条目不可变 */
	addCatalogEntry(input: {
		id: string;
		kind: "instrument" | "dataset" | "eval";
		ref: string;
		model?: string;
		meta?: Record<string, unknown>;
	}): CatalogEntryRow {
		if (!["instrument", "dataset", "eval"].includes(input.kind)) {
			throw new Error(`目录条目 kind 非法: ${input.kind}（只允许 instrument|dataset|eval）`);
		}
		let fingerprint: string;
		if (input.kind === "instrument") {
			// 指纹锚定 {ref, model, meta}：端点与模型相同而 meta 不同的条目（例如代理源码哈希
			// 不同的版本）可区分，目录里不再出现同指纹的多条仪器
			fingerprint = shortHash(stableStringify({ ref: input.ref, model: input.model ?? null, meta: input.meta ?? null }));
		} else {
			const abs = join(this.projectRoot(), input.ref);
			if (!existsSync(abs)) {
				throw new Error(`目录条目引用的文件不存在: ${input.ref}（期望位置 ${abs}）`);
			}
			fingerprint = sha256File(abs);
		}
		const existing = this.getCatalogEntry(input.id);
		if (existing) {
			if (existing.fingerprint === fingerprint) return existing;
			throw new Error(
				`目录条目不可变: ${input.id} 已存在且指纹不同（现有 ${existing.fingerprint}，本次 ${fingerprint}）。内容变化应登记新的目录条目`,
			);
		}
		this.db
			.prepare(
				`INSERT INTO catalog (id, kind, ref, fingerprint, model, meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				input.id,
				input.kind,
				input.ref,
				fingerprint,
				input.model ?? null,
				input.meta === undefined ? null : JSON.stringify(input.meta),
				nowIso(),
			);
		this.act("catalog.add", {}, `${input.id} ${input.kind} fp=${fingerprint.slice(0, 12)}`);
		return this.getCatalogEntry(input.id)!;
	}

	getCatalogEntry(id: string): CatalogEntryRow | undefined {
		return this.db.prepare(`SELECT * FROM catalog WHERE id = ?`).get(id) as unknown as CatalogEntryRow | undefined;
	}

	listCatalog(kind?: string): CatalogEntryRow[] {
		if (kind) {
			return this.db
				.prepare(`SELECT * FROM catalog WHERE kind = ? ORDER BY id`)
				.all(kind) as unknown as CatalogEntryRow[];
		}
		return this.db.prepare(`SELECT * FROM catalog ORDER BY id`).all() as unknown as CatalogEntryRow[];
	}

	/** 声明受控作业：run 必须是 controlled tier；同 run 已有 open 作业时先 close 再声明。
	 *  规格校验通过后落账并写入 job.json 工件（kind=job），spec_hash 按稳定序列化计算 */
	declareJob(runKey: string, spec: JobSpecInput): JobRow {
		const run = this.getRun(runKey);
		if (!run) throw new Error(`run 不存在: ${runKey}`);
		if (run.tier !== "controlled") {
			throw new Error(
				`run ${runKey} 的 tier 为 ${run.tier ?? "exploratory"}，受控作业只能声明在 controlled run 上（登记 run 前设置 LAB_TIER=controlled）`,
			);
		}
		const open = this.db
			.prepare(`SELECT id FROM jobs WHERE run_key = ? AND status = 'open'`)
			.get(runKey) as unknown as { id: string } | undefined;
		if (!Array.isArray(spec.populations) || spec.populations.length === 0) {
			throw new Error("作业规格必须给出至少一个 population（populations 不能为空）");
		}
		for (const p of spec.populations) {
			if (!Array.isArray(p.members) || p.members.length === 0) {
				throw new Error(`population ${p.id} 的 members 不能为空`);
			}
		}
		for (const inst of spec.instruments ?? []) {
			const entry = this.getCatalogEntry(inst.catalog_id);
			if (!entry) throw new Error(`仪器引用的目录条目不存在: ${inst.catalog_id}（先 addCatalogEntry 登记）`);
			if (entry.kind !== "instrument") {
				throw new Error(`目录条目 ${inst.catalog_id} 的 kind 为 ${entry.kind}，仪器必须引用 instrument 条目`);
			}
		}
		for (const d of spec.data ?? []) {
			const entry = this.getCatalogEntry(d.catalog_id);
			if (!entry) throw new Error(`数据引用的目录条目不存在: ${d.catalog_id}（先 addCatalogEntry 登记）`);
			if (entry.kind !== "dataset" && entry.kind !== "eval") {
				throw new Error(`目录条目 ${d.catalog_id} 的 kind 为 ${entry.kind}，数据必须引用 dataset 或 eval 条目`);
			}
		}
		if (spec.aggregate?.stat !== "mean") {
			throw new Error(`聚合统计暂只支持 mean（收到 ${spec.aggregate?.stat ?? "缺失"}）`);
		}
		if (open) throw new Error(`run ${runKey} 已有进行中的作业 ${open.id}（先 closeJob 关闭后再声明新作业）`);
		const specHash = shortHash(stableStringify(spec));
		// 同 run 关闭旧作业后可再次声明：id 沿用 council 的序号去重惯例
		let id = `job-${runKey}`;
		if (this.getJob(id)) {
			const row = this.db
				.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE id LIKE ?`)
				.get(`job-${runKey}-%`) as unknown as { n: number };
			id = `job-${runKey}-${String(Number(row.n) + 2).padStart(3, "0")}`;
		}
		this.db
			.prepare(
				`INSERT INTO jobs (id, run_key, line_id, spec, spec_hash, status, created_at) VALUES (?, ?, ?, ?, ?, 'open', ?)`,
			)
			.run(id, runKey, run.line_id ?? null, stableStringify(spec), specHash, nowIso());
		this.attachJsonArtifact(runKey, "job.json", spec, "job");
		this.act("job.declare", { lineId: run.line_id, runKey }, `${id} hash=${specHash.slice(0, 12)}`);
		return this.getJob(id)!;
	}

	/** 关闭作业：只允许 open→closed；closed 之后同 run 可声明新作业 */
	closeJob(id: string): JobRow {
		const job = this.getJob(id);
		if (!job) throw new Error(`作业不存在: ${id}`);
		if (job.status !== "open") throw new Error(`作业 ${id} 已关闭（${job.status}），只能从 open 状态关闭`);
		this.db.prepare(`UPDATE jobs SET status = 'closed', closed_at = ? WHERE id = ?`).run(nowIso(), id);
		this.act("job.close", { lineId: job.line_id ?? undefined, runKey: job.run_key }, id);
		return this.getJob(id)!;
	}

	getJob(id: string): JobRow | undefined {
		return this.db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(id) as unknown as JobRow | undefined;
	}

	/** 该 run 最新一条作业（含 closed），完成门禁据此判断 */
	getJobByRun(runKey: string): JobRow | undefined {
		return this.db
			.prepare(`SELECT * FROM jobs WHERE run_key = ? ORDER BY created_at DESC, id DESC LIMIT 1`)
			.get(runKey) as unknown as JobRow | undefined;
	}

	listJobs(filter: { runKey?: string; status?: string } = {}): JobRow[] {
		const conds: string[] = [];
		const params: string[] = [];
		if (filter.runKey) {
			conds.push("run_key = ?");
			params.push(filter.runKey);
		}
		if (filter.status) {
			conds.push("status = ?");
			params.push(filter.status);
		}
		const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
		return this.db
			.prepare(`SELECT * FROM jobs ${where} ORDER BY created_at, id`)
			.all(...params) as unknown as JobRow[];
	}

	/** 对账落账：expected/actual 按稳定序列化存 TEXT，可重复执行，旧记录保留为历史 */
	addReconciliation(input: {
		jobId: string;
		runKey: string;
		kind: "coverage" | "aggregation" | "provenance" | "pairing";
		status: "pass" | "fail";
		expected?: unknown;
		actual?: unknown;
		note?: string;
	}): number {
		const job = this.getJob(input.jobId);
		if (!job) throw new Error(`作业不存在: ${input.jobId}`);
		if (!["coverage", "aggregation", "provenance", "pairing"].includes(input.kind)) {
			throw new Error(`对账 kind 非法: ${input.kind}（只允许 coverage|aggregation|provenance|pairing）`);
		}
		if (!["pass", "fail"].includes(input.status)) {
			throw new Error(`对账 status 非法: ${input.status}（只允许 pass|fail）`);
		}
		const r = this.db
			.prepare(
				`INSERT INTO reconciliations (job_id, run_key, kind, status, expected, actual, note, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				input.jobId,
				input.runKey,
				input.kind,
				input.status,
				input.expected === undefined ? null : stableStringify(input.expected),
				input.actual === undefined ? null : stableStringify(input.actual),
				input.note ?? null,
				nowIso(),
			);
		this.act(
			"job.reconcile",
			{ runKey: input.runKey },
			`${input.jobId} ${input.kind} ${input.status}${input.note ? `: ${input.note.slice(0, 80)}` : ""}`,
		);
		return Number(r.lastInsertRowid);
	}

	/** 每个 kind 取 id 最大的一条：对账可重复执行，门禁只看最新判定 */
	latestReconciliations(jobId: string): ReconciliationRow[] {
		const rows = this.db
			.prepare(`SELECT * FROM reconciliations WHERE job_id = ? ORDER BY id`)
			.all(jobId) as unknown as ReconciliationRow[];
		const latest = new Map<string, ReconciliationRow>();
		for (const row of rows) latest.set(row.kind, row);
		return [...latest.values()];
	}

	listReconciliations(
		filter: { jobId?: string; runKey?: string; kind?: string; status?: string } = {},
	): ReconciliationRow[] {
		const conds: string[] = [];
		const params: string[] = [];
		if (filter.jobId) {
			conds.push("job_id = ?");
			params.push(filter.jobId);
		}
		if (filter.runKey) {
			conds.push("run_key = ?");
			params.push(filter.runKey);
		}
		if (filter.kind) {
			conds.push("kind = ?");
			params.push(filter.kind);
		}
		if (filter.status) {
			conds.push("status = ?");
			params.push(filter.status);
		}
		const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
		return this.db
			.prepare(`SELECT * FROM reconciliations ${where} ORDER BY id`)
			.all(...params) as unknown as ReconciliationRow[];
	}

	// ---------- 执行锁：同一实验线同时只允许一个进程写入 ----------

	private actor(): string {
		// 多角色质证：LAB_ROLE 声明进程角色（executor/auditor/chair），活动日志按角色记名
		const role = process.env.LAB_ROLE;
		if (role) return `${role}:pid${process.pid}`;
		return `${process.env.LAB_LINE_ID ? "worker" : "router"}:pid${process.pid}`;
	}

	private act(
		action: string,
		refs: { lineId?: string; runKey?: string; claimId?: number; workerId?: number } = {},
		detail?: string,
	): void {
		this.db
			.prepare(
				`INSERT INTO activity (ts, actor, action, line_id, run_key, claim_id, worker_id, detail)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				nowIso(),
				this.actor(),
				action,
				refs.lineId ?? null,
				refs.runKey ?? null,
				refs.claimId ?? null,
				refs.workerId ?? null,
				detail ?? null,
			);
	}

	getLineLock(lineId: string): LockRow | undefined {
		return this.db.prepare(`SELECT * FROM line_locks WHERE line_id = ?`).get(lineId) as unknown as
			| LockRow
			| undefined;
	}

	listLineLocks(): LockRow[] {
		return this.db.prepare(`SELECT * FROM line_locks ORDER BY acquired_at`).all() as unknown as LockRow[];
	}

	private static lockExpired(row: LockRow): boolean {
		return Date.now() - Date.parse(row.renewed_at) > row.ttl_ms;
	}

	/** 占线：同持有者重入即续期；他人持锁且未过期则拒绝；过期锁自动接管 */
	acquireLineLock(lineId: string, opts: { holder?: string; ttlMs?: number } = {}): LockRow {
		if (!this.getLine(lineId)) throw new Error(`实验线不存在: ${lineId}`);
		const holder = opts.holder ?? `pid:${process.pid}`;
		const ttlMs = opts.ttlMs ?? DEFAULT_LOCK_TTL_MS;
		const row = this.getLineLock(lineId);
		if (row && row.holder !== holder && !LabRegistry.lockExpired(row)) {
			const heldSec = Math.round((Date.now() - Date.parse(row.renewed_at)) / 1000);
			throw new Error(
				`实验线「${lineId}」正被 ${row.holder} 占用（心跳 ${heldSec}s 前，租期 ${Math.round(row.ttl_ms / 60000)} 分钟）。等待其结束；确认占用进程已死后用 forceReleaseLineLock 释放。`,
			);
		}
		const now = nowIso();
		if (row && row.holder === holder) {
			this.db.prepare(`UPDATE line_locks SET renewed_at = ?, ttl_ms = ? WHERE line_id = ?`).run(now, ttlMs, lineId);
		} else {
			if (row) this.act("lock.steal", { lineId }, `旧持有者 ${row.holder} 心跳过期，由 ${holder} 接管`);
			this.db
				.prepare(
					`INSERT INTO line_locks (line_id, holder, pid, acquired_at, renewed_at, ttl_ms) VALUES (?, ?, ?, ?, ?, ?)
					 ON CONFLICT(line_id) DO UPDATE SET holder = excluded.holder, pid = excluded.pid,
					   acquired_at = excluded.acquired_at, renewed_at = excluded.renewed_at, ttl_ms = excluded.ttl_ms`,
				)
				.run(lineId, holder, process.pid, now, now, ttlMs);
			this.act(row ? "lock.steal_done" : "lock.acquire", { lineId }, holder);
		}
		return this.getLineLock(lineId)!;
	}

	/** 写入时顺带续期：只续自己持有的锁，锁不存在则静默跳过 */
	private touchLock(lineId: string): void {
		this.db
			.prepare(`UPDATE line_locks SET renewed_at = ? WHERE line_id = ? AND holder = ?`)
			.run(nowIso(), lineId, `pid:${process.pid}`);
	}

	renewLineLock(lineId: string, holder: string): boolean {
		const r = this.db
			.prepare(`UPDATE line_locks SET renewed_at = ? WHERE line_id = ? AND holder = ?`)
			.run(nowIso(), lineId, holder);
		return Number(r.changes) > 0;
	}

	releaseLineLock(lineId: string, holder: string, note?: string): boolean {
		const r = this.db.prepare(`DELETE FROM line_locks WHERE line_id = ? AND holder = ?`).run(lineId, holder);
		if (Number(r.changes) > 0) {
			this.act("lock.release", { lineId }, note ?? holder);
			return true;
		}
		return false;
	}

	/** 强制释放：仅用于确认占用进程已死的场景，动作进活动日志 */
	forceReleaseLineLock(lineId: string, note: string): boolean {
		const row = this.getLineLock(lineId);
		if (!row) return false;
		this.db.prepare(`DELETE FROM line_locks WHERE line_id = ?`).run(lineId);
		this.act("lock.force_release", { lineId }, `${row.holder} ${note}`);
		return true;
	}

	/** 线上既无进行中的 run 也无进行中的 worker 时释放锁 */
	maybeReleaseLineLock(lineId: string): boolean {
		const lock = this.getLineLock(lineId);
		if (!lock) return false;
		const runs = this.db
			.prepare(`SELECT COUNT(*) AS n FROM runs WHERE line_id = ? AND status = 'running'`)
			.get(lineId) as unknown as { n: number };
		const workers = this.db
			.prepare(`SELECT COUNT(*) AS n FROM workers WHERE line_id = ? AND status = 'running'`)
			.get(lineId) as unknown as { n: number };
		if (Number(runs.n) > 0 || Number(workers.n) > 0) return false;
		this.db.prepare(`DELETE FROM line_locks WHERE line_id = ?`).run(lineId);
		this.act("lock.release", { lineId }, "线内无进行中的 run 与 worker");
		return true;
	}

	// ---------- 活动日志 ----------

	listActivity(filter: { lineId?: string; runKey?: string; action?: string; limit?: number } = {}): ActivityRow[] {
		const conds: string[] = [];
		const params: (string | number)[] = [];
		if (filter.lineId) {
			conds.push("line_id = ?");
			params.push(filter.lineId);
		}
		if (filter.runKey) {
			conds.push("run_key = ?");
			params.push(filter.runKey);
		}
		if (filter.action) {
			conds.push("action = ?");
			params.push(filter.action);
		}
		const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
		const limit = Math.min(filter.limit ?? 50, 500);
		params.push(limit);
		const rows = this.db
			.prepare(`SELECT * FROM activity ${where} ORDER BY id DESC LIMIT ?`)
			.all(...params) as unknown as ActivityRow[];
		return rows.reverse();
	}
}
