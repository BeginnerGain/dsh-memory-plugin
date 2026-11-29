/**
 * Evidence-badge self-test — where a card's content came from is visible in the
 * prompt.
 *
 * Why this exists: a record's `evidence` array already told the *store* whether
 * a fact came from the user, from a tool of ours, from an outside document, or
 * from our own inference. The prompt renderer, however, only honoured the last
 * one (`[推断]`), so an extracted README paragraph and something the user said
 * arrived at the model looking identical — third-party text laundered into
 * "words she said", which is the strongest trust frame the plugin has.
 *
 * Rules pinned here:
 * - `[外部]` marks a record with **no first-hand backing**: an outside source is
 *   cited and neither the user nor one of our own tools corroborates it.
 * - Any first-hand evidence cancels `[外部]` — a user statement or a tool
 *   observation. Same "solid" bar as `promoteCandidateLayer`, so the label and
 *   the promotion rule cannot drift apart.
 * - `[推断]` still marks a record with nothing but the model's own conclusion.
 * - Never both badges; records with no evidence stay unmarked rather than
 *   guessed at.
 * - The badge reaches the actual digest, not just the line helper.
 */
import assert from 'node:assert/strict'
import { promptDigest, formatPromptLine, cardBody, evidenceBadge } from '../lib/tiers.js'
import { saveExtracted } from '../lib/extract.js'
import { PROMPT_CONTENT_CHARS } from '../lib/constants.js'

const CUTOFF = 1795219200000

function evidence(kind, quote = `${kind} quote`) {
  return [{ kind, quote, sessionId: 's1', at: CUTOFF - 500 }]
}

function record(overrides = {}) {
  return {
    id: overrides.id ?? `m-${Math.random().toString(16).slice(2, 10)}`,
    title: overrides.title ?? '徽标测试',
    content: overrides.content ?? '这是一条用于验证来源徽标的测试记录，长度足够产生一行完整卡片。',
    tags: overrides.tags ?? [],
    pinned: overrides.pinned ?? false,
    anchor: overrides.anchor ?? false,
    layer: overrides.layer ?? 'self',
    importance: overrides.importance ?? 5,
    review: 'none',
    archived: false,
    useCount: 0,
    lastUsedAt: null,
    evidence: overrides.evidence ?? [],
    createdAt: overrides.createdAt ?? CUTOFF - 1000,
    updatedAt: overrides.updatedAt ?? CUTOFF - 1000,
  }
}

// 1. An outside source with no first-hand backing is marked
assert.equal(evidenceBadge(record({ evidence: evidence('external_source') })), '[外部] ')

// 2. A first-hand user statement is not marked, and outranks an outside source
assert.equal(evidenceBadge(record({ evidence: evidence('user_statement') })), '')
assert.equal(
  evidenceBadge(record({ evidence: [...evidence('external_source'), ...evidence('user_statement')] })),
  '',
  'what she said herself is not "outside material"',
)

// 3. A tool observation is first-hand too, and cancels [外部]
assert.equal(evidenceBadge(record({ evidence: evidence('tool_observation') })), '')
assert.equal(
  evidenceBadge(record({ evidence: [...evidence('external_source'), ...evidence('tool_observation')] })),
  '',
  'our own machine saw it, so it is corroborated',
)

// 4. Pure inference keeps its existing marker
assert.equal(evidenceBadge(record({ evidence: evidence('model_inference') })), '[推断] ')

// 5. External outranks inference: one badge, the strongest true claim
const mixedInference = evidenceBadge(
  record({ evidence: [...evidence('model_inference'), ...evidence('external_source')] }),
)
assert.equal(mixedInference, '[外部] ')

// 6. No evidence at all stays unmarked — never guess at legacy rows
assert.equal(evidenceBadge(record({ evidence: [] })), '')
assert.equal(evidenceBadge(record()), '')

// 7. The badge is inline, before the title, and both markers never co-occur
const externalLine = formatPromptLine(record({ title: '外部标题', evidence: evidence('external_source') }), PROMPT_CONTENT_CHARS)
assert.ok(externalLine.includes('[外部] 外部标题'), `badge must sit before the title: ${externalLine}`)
const inferredLine = formatPromptLine(record({ title: '推断标题', evidence: evidence('model_inference') }), PROMPT_CONTENT_CHARS)
assert.ok(inferredLine.includes('[推断] 推断标题'), `inference badge before the title: ${inferredLine}`)
for (const line of [externalLine, inferredLine]) {
  const both = line.includes('[外部]') && line.includes('[推断]')
  assert.equal(both, false, 'exactly one provenance badge per card')
}

// 8. Badge does not disturb the body/preview contract
assert.ok(externalLine.endsWith(cardBody(record({ evidence: evidence('external_source') }), PROMPT_CONTENT_CHARS)))

// 9. It reaches the real digest, which is what the model actually reads
const digest = promptDigest(
  new Map([[
    'm-external',
    record({ id: 'm-external', title: '外部来源一条', evidence: evidence('external_source') }),
  ]]),
  { promptBudgetChars: 600 },
)
assert.match(digest, /\[外部\] 外部来源一条/)
assert.doesNotMatch(digest, /\[推断\]/)

const clean = promptDigest(
  new Map([['m-user', record({ id: 'm-user', title: '用户亲述一条', evidence: evidence('user_statement') })]]),
  { promptBudgetChars: 600 },
)
assert.match(clean, /用户亲述一条/)
assert.doesNotMatch(clean, /\[外部\]/)
assert.doesNotMatch(clean, /\[推断\]/)

// 10. The extractor may actually EMIT the label — otherwise the badge above is
// decoration. Before this, extraction could only produce two kinds
// (`user_statement` / `model_inference`), so `external_source` was unreachable
// from the automatic path and the live store had exactly 0 of them.
async function capturedWrite(candidate) {
  let captured = null
  const saved = await saveExtracted(
    { id: 's-trace' },
    candidate,
    { records: new Map() },
    async (args) => { captured = args; return { ok: true } },
  )
  assert.equal(saved, true, 'the candidate should be written')
  return captured
}

const external = await capturedWrite({
  title: '外部来源测试',
  content: '某个仓库的 README 里写着这个项目的部署方式，值得记住以备后用。',
  importance: 3,
  evidence_kind: 'external_source',
  evidence_quote: '某段被粘贴进来的原文',
})
assert.equal(external.evidenceKind, 'external_source', 'the extractor must be able to say "outside source"')
assert.equal(external.evidenceQuote, '某段被粘贴进来的原文', 'the pasted passage is the quote for an external source')

// 11. Anything else still degrades to an inference — an unlabelled fact is a
// claim of ours, never a claim of hers.
for (const kind of ['tool_observation', 'nonsense', undefined]) {
  const captured = await capturedWrite({
    title: `降级测试 ${String(kind)}`,
    content: '一条没有明确出处的候选记录，应当按推断处理而不是冒充用户亲述。',
    evidence_kind: kind,
  })
  assert.equal(captured.evidenceKind, 'model_inference', `${String(kind)} must not be accepted from the extractor`)
}

// 12. Labelling provenance must not become a promotion: extraction still lands
// in the candidate tier and still may not anchor.
assert.equal(external.anchor, false)
assert.equal(external.layer, 'contextual')
assert.equal(external.origin, 'extracted')

console.log('memory evidence-badge self-test: OK')
