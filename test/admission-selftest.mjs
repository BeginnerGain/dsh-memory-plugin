/**
 * Admission self-test — "sharing a keyword is not evidence".
 *
 * Rules pinned here:
 * - a card needs at least `minTerms` distinct query terms;
 * - rare terms weigh more than terms every record shares;
 * - a card dominated by a strictly stronger one is dropped;
 * - an unrelated turn admits nothing (zero cards is a valid answer).
 */
import assert from 'node:assert/strict'
import { admitDynamic, explainAdmission, identifierMatches, identifierTerms, isFragmentTerm, queryTerms, recentUserText, stripInjectedDigest } from '../lib/admission.js'

const rec = (id, title, content) => ({ id, title, content, archived: false, review: 'none' })

// 1. Query terms drop function words
const terms = queryTerms('nginx 报错码 402 怎么处理')
assert.ok(terms.includes('nginx'), 'latin word kept')
assert.ok(!terms.includes('怎么'), 'function word dropped')
// A bare number is not a topic word: it appears in a thousand records ("10 条判据",
// "1024x1024"). Identifier anchoring is the path that makes a code matter.
assert.ok(!terms.includes('402'), 'bare numbers are not topic terms')
assert.deepEqual(identifierTerms('nginx 报错码 402'), ['402'], 'the code is still an identifier')

// 2. The one specific card wins over three near-duplicates
const pool = [
  rec('m-w1', 'nginx 配置', 'nginx 配置模板：反向代理开 http2，超时 30 秒。'),
  rec('m-w2', 'nginx 配置', 'nginx 配置模板：负载均衡用 least_conn 策略。'),
  rec('m-w3', 'nginx 配置', 'nginx 配置模板：开启 gzip 压缩。'),
  rec('m-402', 'nginx 报错码 402', 'nginx 报错码 402：上游余额不足，充值后再跑。'),
]
const admitted = admitDynamic(pool, 'nginx 报错码 402 怎么处理')
assert.deepEqual(admitted.map((record) => record.id), ['m-402'], 'only the card that identifies the turn')

// 2b. If the turn names an identifier nothing contains, no card identifies it.
const withoutCode = pool.filter((record) => record.id !== 'm-402')
assert.deepEqual(
  admitDynamic(withoutCode, 'nginx 报错码 402 怎么处理'),
  [],
  'a named code that no card contains means no admissible evidence',
)
// ...and a card carrying the code is admitted again
assert.deepEqual(admitDynamic(pool, 'nginx 报错码 402 怎么处理', { minTerms: 2 }).map((record) => record.id), ['m-402'])
assert.deepEqual(identifierTerms('帮我看下 p0-2.1 和 402 的情况'), ['p0-2', '402'])
// Dates, clock times and bare short numbers are runtime noise, not identifiers
assert.deepEqual(identifierTerms('Time sampled 2026-11-22T13:31:03 turn 24 step 7'), [])
assert.deepEqual(identifierTerms('ZX-9911 那个准入验证的事怎么说'), ['zx-9911'])

// 3. An unrelated turn admits nothing
assert.deepEqual(admitDynamic(pool, '今天天气怎么样，晚上吃点什么'), [], 'zero cards is a valid answer')
assert.deepEqual(admitDynamic(pool, ''), [], 'empty query admits nothing')

// 4. Dominance: a subset with less to say is dropped
const domination = [
  rec('m-less', 'alpha', 'alpha beta gamma'),
  rec('m-more', 'delta', 'alpha beta gamma delta'),
]
const stronger = admitDynamic(domination, 'alpha beta gamma delta delta')
assert.deepEqual(stronger.map((record) => record.id), ['m-more'], 'the dominated card is dropped')

// 5. Cap is enforced
const many = Array.from({ length: 5 }, (_, index) => rec(`m-cap${index}`, 'cap', 'alpha beta gamma 通用'))
assert.equal(admitDynamic(many, 'alpha beta gamma').length, 3)

// 6. Explanations name the reason
const explanation = explainAdmission(pool, 'nginx 报错码 402 怎么处理')
assert.ok(explanation.admitted.includes('m-402'))
assert.equal(explanation.rejected.find((item) => item.id === 'm-w1')?.reason, 'fewer than minTerms')

// 7. minTerms is configurable (1 admits the weaker duplicates too)
const loose = admitDynamic(pool, 'nginx 报错码 402 怎么处理', { minTerms: 1 })
assert.ok(loose.some((record) => record.id === 'm-402'), 'the strong card survives a loose threshold')

// 8. Archived and pending records never enter the pool
const dirty = [
  { ...rec('m-arch', 'alpha', 'alpha beta'), archived: true },
  { ...rec('m-pend', 'alpha', 'alpha beta'), review: 'pending' },
  rec('m-ok', 'alpha', 'alpha beta gamma'),
]
assert.deepEqual(admitDynamic(dirty, 'alpha beta').map((record) => record.id), ['m-ok'])

// 9. Seeding text: newest messages survive truncation
const history = [
  { role: 'user', content: '第一条消息' },
  { role: 'assistant', content: '回复不算' },
  { role: 'user', content: [{ type: 'text', text: '第二条消息' }] },
  { role: 'user', content: 'ZX-9911 那个准入验证的事怎么说' },
]
const seeded = recentUserText(history)
assert.equal(seeded, 'ZX-9911 那个准入验证的事怎么说 第二条消息 第一条消息', 'newest first, injected context stripped')
assert.ok(recentUserText(history, '', 12).startsWith('ZX-9911'), 'the newest message survives the cap')
assert.equal(recentUserText(history, 'ZX-9911 那个准入验证的事怎么说'), seeded, 'no duplicate when the message is already there')
assert.equal(recentUserText([], '刚说的这句'), '刚说的这句', 'extra text works on an empty history')

// 10. Self-pollution: our own injected digest must not become the seed
const polluted = 'ZX-9911 那个准入验证的事怎么说\n<!-- dsh-memory:begin -->\n## Recalled memories (9 resident / 180 active / 12 archived, budget 851/4000)\n- [m-x] (knowledge) 准入验证-甲: 旧内容\n<!-- dsh-memory:end -->'
assert.equal(stripInjectedDigest(polluted), 'ZX-9911 那个准入验证的事怎么说')
// Legacy digest without sentinels (injected before this change)
const legacy = '帮我看看这个\n## Recalled memories (9 resident / 180 active / 12 archived, budget 851/4000)\n- [m-x] 记忆内容'
assert.equal(stripInjectedDigest(legacy), '帮我看看这个')
assert.equal(recentUserText([{ role: 'user', content: polluted }]), 'ZX-9911 那个准入验证的事怎么说', 'the seed is what the user wrote')

// 11. Real message shape: user text first, injected context appended after it.
const realShape = [
  'ZX-9911 那个准入验证的事怎么说',
  '',
  '<system-reminder>',
  'The following information describes your current session:',
  'Approval prompts are enabled in this session: operations that require approval may ask through the configured answerers; without an available answerer, the request fails closed.',
  '<!-- dsh-memory:begin -->',
  '## Recalled memories (9 resident / 188 active / 12 archived, budget 851/4000)',
  '- [m-x] (knowledge) 准入验证-甲: 旧内容',
  '<!-- dsh-memory:end -->',
  '</system-reminder>',
].join('\n')
const realSeed = recentUserText([{ role: 'user', content: realShape }], '', 500)
assert.ok(realSeed.startsWith('ZX-9911'), `seed must start with the user text, got "${realSeed.slice(0, 40)}"`)
assert.ok(!realSeed.includes('准入验证-甲'), 'the injected digest must not reach the seed')
const zxPool = [
  rec('m-zx', '准入验证-ZX-9911', '准入验证 ZX-9911：唯一编号版本，按新规则应当只选这一条。'),
  rec('m-zx-a', '准入验证-甲', '准入验证甲：nginx 走 http2。'),
]
assert.deepEqual(admitDynamic(zxPool, realSeed).map((record) => record.id), ['m-zx'], 'the real shape admits the right card')
assert.ok(recentUserText([{ role: 'user', content: realShape }], '', 40).startsWith('ZX-9911'), 'a tight cap still keeps the user text')
// A message that is only runtime context carries no user text at all
const contextOnly = '<system-reminder>\nThe following information describes your current session:\nApproval prompts are enabled.\n</system-reminder>'
assert.equal(stripInjectedDigest(contextOnly), '')
assert.equal(recentUserText([{ role: 'user', content: contextOnly }], '', 500), '', 'context-only messages must not seed')

// 12. Identifier anchoring does not depend on the index
assert.deepEqual(identifierMatches(zxPool, 'ZX-9911 那个准入验证的事怎么说').map((record) => record.id), ['m-zx'])
assert.deepEqual(identifierMatches(zxPool, '没有编号的普通提问'), [])

// 13. The window is vocabulary; the current message is the topic.
//
// This is the 2026-11-27 defect, reduced: three user messages in the window made
// "at least two distinct terms" satisfiable by generic words from earlier turns
// (`代码`, `检查`, `功能`), so two records about something else were admitted to a
// turn that never mentioned them. The card that must answer the *current*
// message is the only one that survives now.
const stale = [
  rec('m-old-eval', '旧插件评估', '评估一个候选插件：检查了它的代码与记录方式，结论是不装。'),
  rec('m-old-bug', '改动后必须跑一遍看数据', '这类改动要靠重启跑 stats 核对；插件里的 bug 只有跑数据才会暴露。'),
]
const window3 = '插件有bug吗 检查代码一遍按功能拆分文件 按10分制打分你会给这个插件打多少分'
const windowOnly = admitDynamic(stale, window3).map((record) => record.id)
assert.ok(windowOnly.includes('m-old-eval'), 'the window alone still admits the stale evaluation card (the old behaviour)')
assert.deepEqual(
  admitDynamic(stale, window3, { primary: '插件有bug吗' }).map((record) => record.id),
  ['m-old-bug'],
  'with the current message, only the card that answers it survives',
)
const explained = explainAdmission(stale, window3, { primary: '插件有bug吗' })
assert.equal(explained.rejected[0].reason, 'fewer than minTerms from the current message')

// 13b. A primary message with a single usable term must not make admission
//      impossible: the requirement shrinks to what the message actually offers.
assert.deepEqual(
  admitDynamic([rec('m-bug', 'bug 记录', '插件的 bug：重启后跑 stats 才发现。')], '插件的 bug', { primary: 'bug' }).map((record) => record.id),
  ['m-bug'],
)

// 14. Adverbs and quantifiers are not evidence. `一遍` used to be the term that
//     let a debugging note into an unrelated turn.
assert.ok(!queryTerms('检查代码一遍按功能拆分文件').includes('一遍'), '`一遍` is not a term')
assert.ok(!queryTerms('这个插件大概有多少个动作').includes('多少'), '`多少` is not a term')
assert.deepEqual(
  admitDynamic([rec('m-adv', '调试', '改动后跑一遍，看一下结果。')], '这道题我不会，讲解一遍', { primary: '讲解一遍' }),
  [],
  'a card matching only the adverb is not evidence',
)

// 15. Mixed-script runs are split, not treated as one unmatchable atom.
const mixed = queryTerms('插件有bug吗')
assert.ok(mixed.includes('插件'), 'the Han half is a term')
assert.ok(mixed.includes('bug'), 'the Latin half is a term')
assert.ok(!mixed.includes('插件有bug吗'), 'the raw mixed run is not a term')

// 16. Documents are recalled through their subject, never through their body.
//
// A document shows at most ~220 characters in a card, so the model reads its
// opening — which has nothing to do with the turn that matched a word on page
// nine. Body vocabulary is therefore not evidence: a long record enters only
// when the turn names something in its title / summary / tags.
const doc = (id, title, content, extra = {}) => ({ ...rec(id, title, content), ...extra })
const documents = [
  doc('m-doc-a', '库存服务迁移纪要（完结）：分库、冷备与灰度', `${'库存服务的正文。'.repeat(120)} 订单服务也提过一次。`),
  doc('m-doc-b', '订单服务迁移纪要（完结）：路由、缓存与回滚', `${'订单服务的正文。'.repeat(120)} 库存服务也提过一次。`, { tags: ['迁移', '订单服务'] }),
  rec('m-short', '订单那批慢查询后来变少了', '订单的慢查询两年前变少，一天不到八十条。'),
]
// Both bodies mention both places; only one title names this one.
assert.deepEqual(
  admitDynamic(documents, '订单服务那批慢查询后来怎么样了').map((record) => record.id).sort(),
  ['m-doc-b', 'm-short'],
  'the document whose subject names the place is recalled, the other is not',
)
// Naming the subject does recall the document.
assert.deepEqual(
  admitDynamic(documents, '库存服务那次灰度后来去哪了').map((record) => record.id),
  ['m-doc-a'],
  'naming the subject recalls the document',
)
// Body noise alone admits nothing.
const bodyOnly = [doc('m-doc-noisy', '杂记', `${'杂记正文。'.repeat(120)} 里面突然提到召回两个字。`)]
assert.deepEqual(
  admitDynamic(bodyOnly, '召回机制怎么调'),
  [],
  'a body word alone does not admit a document',
)
// A short record keeps the old rule: body text counts.
assert.deepEqual(
  admitDynamic([rec('m-short2', '订单服务', '订单服务的慢查询。')], '订单服务那批慢查询').map((record) => record.id),
  ['m-short2'],
  'short records still match on body text',
)
// A named identifier still reaches a document that holds it in its body.
const coded = [doc('m-doc-code', '报错速查', `${'普通说明。'.repeat(120)} 402 余额不足。`)]
assert.deepEqual(
  admitDynamic(coded, '402 怎么处理').map((record) => record.id),
  ['m-doc-code'],
  'a named code reaches a document whose body holds it',
)
assert.match(
  explainAdmission(bodyOnly, '召回机制怎么调').rejected[0].reason,
  /long record/,
  'the rejection says why a document was skipped',
)

// 18. Function words are not evidence, by class.
//
// A live turn («吃完了，那句就是我发出来测试的») admitted three unrelated cards
// because two function words cleared the two-term threshold together: 那句 + 是我,
// 就是 + 出来, 那句 + 测试. Each class is pinned separately so a later edit cannot
// silently un-filter one of them.
for (const word of ['那句', '这句', '就是', '是我', '出来', '起来', '今天', '刚才', '好吧', '对的', '不过', '而且', '东西']) {
  assert.ok(!queryTerms(`那段 ${word} 的事`).includes(word), `${word} must not be a term`)
}
assert.deepEqual(
  admitDynamic([rec('m-fill', '杂记', '那句就是我说出来的，今天没事。')], '吃完了，那句就是我发出来测试的'),
  [],
  'a turn made of function words plus filler does not admit a card',
)
// …while a real noun still carries the turn.
assert.deepEqual(
  admitDynamic([rec('m-noun', '读书笔记', '柏拉图说消灭自己才获得自己。')], '接着读柏拉图吧').map((record) => record.id),
  ['m-noun'],
  'a real noun still admits a card',
)

// 19. Word-boundary fragments are not evidence.
//
// The sliding window turns 「吃完了，那句就是我发出来测试的」 into 句就 / 试的 /
// 我发 / 来测. Those are artefacts of the cut, and rarity weighting made them
// *stronger* than real terms (句就 and 试的 are rarer than 测试), so one real word
// plus one fragment cleared the threshold. A fragment now only adds to the ranking
// score; it cannot count toward minTerms.
assert.ok(isFragmentTerm('句就') && isFragmentTerm('试的') && isFragmentTerm('我发'), 'straddling pairs are fragments')
assert.ok(!isFragmentTerm('测试') && !isFragmentTerm('库存') && !isFragmentTerm('订单'), 'content words are solid')
// Real words that contain a function character stay evidence.
assert.ok(!isFragmentTerm('存在') && !isFragmentTerm('了解') && !isFragmentTerm('现在'), 'exception words stay solid')

const fragmentStore = [rec('m-meta', '切词说明', '跨词碎片如句就、试的会命中，测试时要注意。')]
assert.deepEqual(
  admitDynamic(fragmentStore, '吃完了，那句就是我发出来测试的'),
  [],
  'one real word plus fragments does not admit a card',
)
assert.match(
  explainAdmission(fragmentStore, '吃完了，那句就是我发出来测试的').rejected[0].reason,
  /fragment/,
  'the rejection names the fragment rule',
)
// …while two solid terms still carry the turn.
assert.deepEqual(
  admitDynamic(fragmentStore, '碎片和测试').map((record) => record.id),
  ['m-meta'],
  'two solid terms still admit a card',
)

console.log('memory admission self-test: OK')