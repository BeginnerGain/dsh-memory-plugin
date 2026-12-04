/**
 * Runtime constants and schema definitions for the memory plugin.
 *
 * This file holds the plugin's own numbers, sentinels, lists and the gate error —
 * everything the code reasons with. Two neighbours exist next door because they
 * are a different kind of thing to edit:
 *
 * - `lib/schema.js`     — the tool output contract (`OUTPUT_SCHEMA`, record view)
 * - `lib/tool-text.js`  — the prose the model reads (section and tool descriptions)
 *
 * Both are re-exported at the bottom so `from './constants.js'` keeps working.
 * @module lib/constants
 */

export const UNIT = 'memory'
export const TABLE = 'memories'
export const ARCHIVE_LOG_TABLE = 'archive_log'
export const WRITE_LOG_TABLE = 'write_log'
export const FORGOTTEN_TABLE = 'forgotten'
export const UNIT_VERSION = 1
export const BACKEND = 'json'
export const SCHEMA_VERSION = 2

export const MAX_TITLE = 120
export const MAX_CONTENT = 4000
export const MAX_TAGS = 12
export const MAX_TAG_CHARS = 40
export const DEFAULT_LIMIT = 10
export const MAX_LIMIT = 50
export const PROMPT_RECORDS = 12
export const PROMPT_CONTENT_CHARS = 220
/**
 * How many `self` records go into the identity block. Matches the profile's
 * actual self-layer count (4) so every identity anchor lands in its own block
 * instead of spilling into the main resident block.
 */
export const IDENTITY_RECORDS = 4
export const IDENTITY_CONTENT_CHARS = PROMPT_CONTENT_CHARS
export const IDENTITY_BUDGET_CHARS = 1200

export const MAX_IMPORTANCE = 5
export const DEFAULT_IMPORTANCE = 4
export const RESIDENT_IMPORTANCE = 5
/**
 * Records created before this instant keep resident eligibility regardless of
 * category: they predate the "only 身份锚点 / 用户偏好 become resident" rule.
 *
 * Must stay a **past** timestamp (2026-11-21T00:00Z, the day the rule landed).
 * A future cutoff would also grandfather records created after the rule, which
 * silently promotes new inference records to resident.
 */
export const RESIDENT_GRANDFATHER_MS = 1795219200000
export const NORMAL_IMPORTANCE = 2
export const UNUSED_ARCHIVE_MS = 90 * 24 * 60 * 60 * 1000
/**
 * How long an inferred (`contextual`) record stays recallable without any
 * confirming evidence.
 *
 * A contextual record is a hypothesis: the model concluded it, nobody stated it.
 * One such hypothesis drove the rule — a misdiagnosis was stored as a finding,
 * recalled on a later turn, and acted on. Inferences are still worth keeping,
 * but they should age out of automatic recall unless something confirms them.
 * Expiry only removes a record from *dynamic* recall; it stays searchable.
 */
export const INFERRED_TTL_MS = 60 * 24 * 60 * 60 * 1000
export const DELETE_CANDIDATE_IMPORTANCE = 2
export const MAX_ARCHIVE_LOG = 200
export const RESCORE_BATCH = 4
export const RESCORE_TIMEOUT_MS = 60000
export const AUTO_MERGE_SIMILARITY = 0.72
export const OVERLAP_REVIEW_SIMILARITY = 0.5
export const MAX_MERGE_RECORDS = 10
export const MAX_WRITE_LOG = 500
export const MAX_HISTORY_PER_RECORD = 20

/**
 * Sentinels around the injected digest.
 *
 * DSH folds context providers into the user message, so the digest comes back as
 * part of the next turn's user text. Without markers, dynamic recall seeds on its
 * own output and reinforces whatever it injected last time (a feedback loop).
 */
export const DIGEST_SENTINEL_BEGIN = '<!-- dsh-memory:begin -->'
export const DIGEST_SENTINEL_END = '<!-- dsh-memory:end -->'

/** How many context-relevant cards one turn may add (see `lib/admission`). */
export const DYNAMIC_RECORDS = 3

/** Max records one `bulk` call may touch. */
export const BULK_MAX = 50
/** Max hops a `graph` traversal follows from the starting record. */
export const GRAPH_MAX_DEPTH = 4
export const MAX_EVIDENCE = 3
export const EVIDENCE_CHARS = 240
/**
 * Shortest user message worth keeping as evidence. Acknowledgements like
 * "好" / "继续" / "补上" are harness conversation, not justification — the
 * evidence picker keeps walking back until it finds a real sentence.
 */
export const MIN_EVIDENCE_QUOTE_CHARS = 6

/**
 * Where a record's justification came from, ordered by trust.
 * `user_statement` — the user said it in their own words.
 * `tool_observation` — a tool/command actually showed it.
 * `external_source` — an outside document or service reported it.
 * `model_inference` — the assistant concluded it; never promoted to fact.
 */
export const EVIDENCE_KINDS = ['user_statement', 'tool_observation', 'external_source', 'model_inference']

/** Trust rank per evidence kind; higher wins when a record mixes kinds. */
export const EVIDENCE_KIND_RANK = {
  user_statement: 3,
  tool_observation: 2,
  external_source: 2,
  model_inference: 1,
}

/**
 * Default kind for stored evidence that predates the field.
 *
 * Deliberately empty: legacy evidence carries no signal about whether the
 * user stated a fact or the model concluded it, and guessing from `origin`
 * mislabels genuine user statements as inferences. Unattributed evidence is
 * left unmarked rather than given a wrong label.
 */
export const DEFAULT_EVIDENCE_KIND = ''

/**
 * The kinds automatic extraction is allowed to emit.
 *
 * `external_source` is here because pasted or quoted outside material (a
 * document, a repo README, a web page) arrives inside the user's own message
 * but is not something she asserted — without the label it is rendered exactly
 * like her own words.
 *
 * `tool_observation` is deliberately absent: it counts as solid evidence in
 * `promoteCandidateLayer`, so allowing it here would change which records leave
 * the candidate tier. Labelling provenance and promoting a record are two
 * decisions; a prompt edit must not silently make the second one.
 */
export const EXTRACT_EVIDENCE_KINDS = ['user_statement', 'external_source', 'model_inference']
export const PROMPT_BUDGET_CHARS = 4000
export const CONFLICT_SIMILARITY = 0.25

export const SENSITIVE_PATTERNS = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /(?:password|passwd|pwd|密码)\s*[:=是]\s*\S+/i,
]

/** Error carrying a deterministic gate outcome. */
export class MemoryGateError extends Error {
  /**
   * @param {'rejected'|'pending_review'} status - gate outcome.
   * @param {string} reason - human-readable reason.
   * @param {string[]} checks - gate checks performed.
   */
  constructor(status, reason, checks) {
    super(reason)
    this.name = 'MemoryGateError'
    this.status = status
    this.checks = checks
  }
}

export const EXTRACT_DELAY_MS = 400
/**
 * Deadline for one auxiliary model call. Extraction/ rescribe requests now
 * ask for thinking to be off, which usually finishes in a few seconds; the
 * budget stays generous so a model that cannot disable thinking still has
 * room to answer instead of being cut off.
 */
export const EXTRACT_TIMEOUT_MS = 60000
export const EXTRACT_MIN_CHARS = 80
export const EXTRACT_MAX_INPUT_CHARS = 12000
export const EXTRACT_MAX_MESSAGES = 24
export const EXTRACT_MAX_RECORDS = 6

/** @type {string[]} The twelve top-level category tags used for faceted search.
 * Override per profile via plugin config `categories`. */
export const INDEX_CATEGORIES = [
  '身份锚点', '用户偏好', '互动规则', '创作边界',
  '工作规范', '项目事实', '技术架构', '环境配置',
  '工具与插件', '学习计划', '生活事实', '阅读记录',
]

/** Current index file format version. Bumped to 6 when 阅读记录 was added as a category. */
export const INDEX_VERSION = 6

/** Overlap ratio at which a new record is considered a reworded forgotten topic. */
export const FORGOTTEN_SIMILARITY = 0.6

/** Chinese stop words filtered during bigram tokenization. */
export const INDEX_STOP_WORDS = new Set([
  // 高频虚词
  '的', '了', '在', '是', '我', '有', '和', '就', '不', '人', '都', '一',
  '一个', '上', '也', '很', '到', '说', '要', '去', '你', '会', '着',
  '没有', '看', '好', '自己', '这', '那', '他', '她', '它', '们',
  '被', '把', '让', '给', '对', '从', '以', '可', '能', '但', '而',
  '或', '与', '及', '等', '之', '其', '所', '为', '于', '中',
  // 高频动词/形容词 bigram
  '不是', '可以', '已经', '如果', '因为', '所以', '但是', '然后',
  '这个', '那个', '什么', '怎么', '为什么', '没有', '知道', '觉得',
  '需要', '应该', '可能', '直接', '通过', '使用', '进行', '包括',
  '目前', '当前', '其中', '以及', '或者', '不过', '虽然', '只是',
  // 高频名词 bigram（无检索价值）
  '文件', '本机', '记录', '内容', '问题', '方式', '情况', '时候',
  '部分', '结果', '信息', '数据', '系统', '功能', '操作', '设置',
])

/** Default categories eligible for structural resident injection. */
export const DEFAULT_RESIDENT_CATEGORIES = ['身份锚点', '用户偏好']

/**
 * Categories eligible for future resident injection.
 * New structural records only become resident if tagged with one of these.
 * Existing i=5 records are grandfathered regardless of category.
 * Override per profile via plugin config `residentCategories`.
 */
export const RESIDENT_CATEGORIES = new Set(DEFAULT_RESIDENT_CATEGORIES)

export * from './schema.js'
export * from './tool-text.js'
