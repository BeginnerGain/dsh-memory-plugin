# dsh-memory-plugin

[![Version 0.6.1](https://img.shields.io/badge/version-0.6.1-blue)](https://github.com/BeginnerGain/dsh-memory-plugin/releases)

Cross-session long-term memory for DeepSeek Harness: durable, tiered records recalled into the system prompt, extracted automatically at the end of each turn, and governed through two model-facing tools — with snapshots, reversible archiving, and visible subsystem health.

[Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Security policy](SECURITY.md)

## What it does

- Adds two focused model-facing tools instead of one overloaded 30-action schema:
  - `memory` (daily read/write, 10 actions): `save`, `search`, `list`, `browse`, `get`, `update`, `archive`, `restore`, `invalidate`, `links`.
  - `memory_admin` (maintenance, governance, and diagnostics, 20 actions): `overlaps`, `merge`, `review`, `approve`, `reject`, `forget`, `block`, `unblock`, `forgotten`, `sweep`, `rescore`, `history`, `rollback`, `graph`, `bulk`, `snapshot`, `stats`, `debug`, `audit`, `export`.
- Injects only **resident** memories (`self` / `structural` layers) into the system prompt, within a character budget and with a separate identity block; `knowledge` records stay searchable, archived records stay recoverable. The resident block is **rebuilt only when a write changes it** (see *Injection and rebuilding*).
- **Returns card previews from multi-result actions.** `search` / `list` / `browse` / `review` / `bulk` answer with each record's card body (≤ 220 characters) instead of its full text; `get` and `full: true` return the whole record (see *Tool results*).
- **Merges overlapping memories.** Saving a record whose text strongly overlaps an existing record merges them automatically; `overlaps` lists candidate pairs and `merge` combines chosen ids explicitly. Merging keeps protections, unions tags, keeps the highest importance, sums recall counts, and logs the source snapshots for recovery.
- **Automatically extracts memories at the end of each completed turn.** A small auxiliary model call reads the latest conversation excerpt together with existing memory titles and saves only durable facts, including an importance estimate. It skips aborted or failed turns, very short exchanges, and subagent sessions.
- **Archives instead of deleting.** Low-importance records that go unused can be hidden from prompt recall while remaining searchable and restorable, with an audit log.
- **Reports what is broken instead of failing silently.** A degraded subsystem shows up in the digest header, in `stats`, and in `debug`, and clears itself as soon as that work succeeds again (see *Health and faults*).
- Stores records durably through the Harness storage hub's `json` backend, so they survive restarts and are shared by every session in the profile.

## Importance and tiers

Each record carries `importance` (0-5), `anchor`, `pinned`, `expiresAt`, `useCount`, and `lastUsedAt`.

| Effective score | Tier | Behavior |
|---|---|---|
| `pinned` / `anchor`, or `structural` + importance 5 with a 身份锚点 / 用户偏好 tag | resident | injected into the system prompt (up to 12) |
| 2-3 | normal | not injected; found through `search` / `get` |
| 0-1 | candidate | archived by the next sweep unless used recently |
| — | archived | excluded from the prompt; searchable and restorable |

Importance means **non-reconstructability × future impact**: 4-5 for lasting preferences, boundaries, or decisions that change future work; 2-3 for useful context; 0-1 for transient details.

Hard protection: `pinned` and `anchor` records are never archived automatically. `anchor: true` is for relationship-defining moments, explicit boundaries, and unfinished promises — and it must be granted deliberately: a manual write has to pass `confirm: true` in the same call. Automated extraction never grants an anchor and never picks a resident layer (it is capped at `knowledge`), and `rescore` may re-judge importance but cannot add an anchor. This keeps the identity layer from growing itself out of ordinary conversation.

Archive rule (never applied to protected records):

```text
importance <= 1 AND (never recalled OR last recalled more than 90 days ago)
```

The rule runs only on an explicit `sweep` (with `dryRun` support); the plugin no longer auto-archives on load. Archiving writes an audit entry to `$DSH_HOME/storages/memory/archive_log/`.

`expiresAt` marks a one-off fact that stops being true at a known date. Expired records with importance <= 2 are reported as **delete candidates** by `stats`, but are never deleted automatically.

Records created before this feature default to importance 4 (resident). Run `rescore` (optionally `{"all": true}`) to let the model re-judge them; only never-scored records are rescored by default.

## Overlap merging

Text overlap is scored from latin words and CJK character bigrams. A save whose text scores at or above the auto-merge threshold, or fully contains an existing record, is merged into the protected/primary record instead of creating a near-duplicate. `overlaps` reports review candidates without changing anything; `merge` takes explicit ids (plus optional `keep`, `title`, `content`) and requires `confirm: true`. The merge audit entry stores each source record's id, title, and content snippet under `archive_log`, so an accidental merge can be inspected and rebuilt.

## Write gates, evidence, and audit (phase 1)

- Every `save` / `update` runs deterministic gates: non-empty, non-secret-looking, and not a same-title rewrite with very different content.
- A write reports `committed`, `merged`, `updated`, `rejected`, or `pending_review`. `pending_review` changes nothing; resend with `confirm: true` to overwrite.
- New records carry `schemaVersion: 2`, `layer` (`self` / `structural` / `knowledge` / `contextual`), `evidence` (latest user message, up to 3 quotes), `contentHash`, and `gate`.
- Every write/update/merge/archive/restore appends a `sha256` hash-chained entry to `$DSH_HOME/storages/memory/write_log/`; `audit` verifies the chain. Existing records get one baseline entry, not a rewrite.
- `export` writes a readable Markdown mirror to `$DSH_HOME/storages/memory/export/` (`index.md` plus one file per record), then prunes `records/*.md` files whose record no longer exists — merged or forgotten records leave no stale mirror behind. The result reports the pruned count. The JSON KV store remains the source of truth.
- `forget` and `merge` require `confirm: true`. `sweep` accepts `dryRun: true`.
- Config defaults: `readOnly: false`, `allowSensitive: false`, `promptBudgetChars: 4000`, `maxPromptRecords: 12`, `auditLogLimit: 500`, `snapshotBeforeBulk: true`.
- Legacy records remain readable as `schemaVersion: 1` until they are next updated; no bulk rewrite.

## Layers, budget, and review (phase 2)

- `layer` is explicit on `save` / `update`: `contextual` → `knowledge` → `structural` → `self`. `self` requires `anchor` or `pinned`; `structural` requires importance >= 5.
- Residency follows the layer: `self` and `structural` are injected, `knowledge` is search-only, `contextual` is a candidate.
- Prompt packing respects `promptBudgetChars` (default 4000), `maxPromptRecords` (default 12), and `identityBlock` (default true). Each card gets a per-card content cap and is clipped at a punctuation boundary (`…`), never mid-word. A card that cannot be shortened enough is skipped (not force-inserted), and a later smaller card can still take the remaining room. If no card fits at all the digest says `none of N resident memories fit this turn's budget; they are still stored` — nothing is force-inserted, and omission is never described as deletion. Self records appear in a separate `## Identity anchors` block — at most `identityRecords` (default 4), each capped at `identityContentChars` (default 220) under an `identityBudgetChars` total (default 1200) — and do not consume the memory block budget.
- A same-title rewrite with very different content is queued as `review: pending` instead of overwriting. It stays out of prompt and list until resolved:
  - `review` lists pending records
  - `approve` makes one active
  - `reject` deletes it
- `rescore` recomputes the layer from the new importance unless a protection requires `self`.
- Config defaults: `identityBlock: true`, `identityRecords: 4`, `identityContentChars: 220`, `identityBudgetChars: 1200`; the rest as in phase 1.

## Snapshots

Whole-store actions take a snapshot before they run: `sweep` (not a dry run), `bulk` (when it applies), `forget`, and `merge`. Per-record `history` cannot undo a batch, and the nightly file backup can be a day old.

- Location: `$DSH_HOME/storages/memory/snapshots/<YYYYmmdd-HHmmss>-<8hex>/` (record tables only; indexes are derived).
- Retention: newest 3; older ones are pruned on every new snapshot.
- `memory snapshot` lists them; `memory snapshot { "create": true, "reason": "..." }` takes one on demand.
- `memory snapshot { "id": "<name>", "target": "<absolute new dir>", "confirm": true }` restores **into a new directory**. A non-empty target is refused, and the live store is never overwritten.
- A snapshot failure never blocks the action (it is logged instead), and `snapshotBeforeBulk: false` turns the automatic behaviour off — including the post-save auto-merge, which also needs a recovery point (without snapshots, similar saves stay separate records).
- A restore target must be an absolute directory **inside `$DSH_HOME`** and outside the live `storages/memory` tree; a tool argument is not authorization to write anywhere on the machine.

## Dynamic recall admission

Each turn, the recent user text can add up to `dynamicMaxRecords` extra cards (default 3, was 5). Admission is stricter than keyword search:

- **the current message must supply the evidence.** The last three user messages form the *window* (vocabulary, so a follow-up like "那第二个呢" still has context), but a card has to match at least two terms **from the message being answered**. Without that rule the window became the topic: with three messages in it, generic words from earlier turns (代码 / 检查 / 功能) were enough to re-admit a topic from two turns ago. A message with only one usable term lowers the requirement to one rather than blocking recall;
- a candidate must match at least two distinct query terms (latin words, CJK bigrams; function words are dropped);
- adverbs and quantifiers are not terms: `一遍`, `一下`, `多少`, `几个`, `这些`, `为什么`, `哪里` and friends carry no subject. A real false admission came from `一遍` being the only matching word;
- **bare numbers are not topic terms** (`10` sits in a thousand records: "10 条判据", "1024x1024"); a code that *is* meant as an identifier still matters through the identifier rule below;
- rare terms weigh more — `log1p(pool / occurrences)` — so a term every record shares identifies nothing;
- a card whose matched terms are a subset of a strictly stronger card's is dropped (dominance);
- when the turn names an identifier (`402`, `p0-2`), a card must contain it; if **no** candidate does, nothing is admitted;
- **documents are recalled through their subject, not their body.** A record longer than 600 characters shows only its opening in a ~220-character card, so a body word is not evidence — such a record enters only when the turn hits at least two terms inside its title, summary and tags. On a live store this both drops conversational false recalls and fixes wrong ones: asking about 「订单服务」 used to admit the 「库存服务」 entry because both bodies mention the name. The trade-off is that asking about a detail by name (a parameter inside a long note) no longer injects that note — use `memory search`. Identifier anchoring still reads the full body, so a named code still reaches its document.

Mixed-script runs are split before tokenizing: `插件有bug吗` used to be one term, so it could only match a record containing that exact string — a term nobody can hit is not a term.

An empty result is a valid answer: "no admissible evidence" beats a card that merely shares the subject. `dynamicAdmission: false` restores plain keyword order.

**What this does not solve:** lexical matching cannot tell "another plugin's evaluation" from "this plugin", so a card that literally contains two of the message's words is still admissible. The `pseed` field in the debug log is what makes that visible per turn.

**Cards cool down.** A card injected on one turn is not injected again for `dynamicCooldownTurns` turns (default 3; `0` disables). Without it a topic that stayed put re-injected the same card every turn — budget a fresh card could have used, and "evidence for this turn" degraded into background noise. It is a cool-down, not a per-session exclusion, so the most relevant card always comes back; the filter runs before admission, so the slot goes to the next-best card instead of going empty. `memory` `search` never consults it (asking for something always returns it), and a session compaction releases it, since a folded-away card stops being "already shown".

Two limits worth knowing:

- **Cards arrive on the next turn.** The seed is the user's message, and the digest is assembled before that message event fires; admission therefore runs at message time and the cards show up on the following request. A turn can never be helped by a card derived from its own message.
- **The seed is the user's words only.** DSH folds runtime context into the user message, so the digest, `<system-reminder>` blocks and the `Time sampled…` header are stripped before admission (the digest itself is wrapped in `<!-- dsh-memory:begin/end -->` sentinels so it can be removed exactly). Identifiers must be at least 3 characters and are not allowed to look like dates or clock times — otherwise every turn's timestamp would anchor half the library.

## Tool results: preview vs full

A tool result is re-sent on every later step of the turn, so returning fifty full records would keep tens of thousands of characters in the conversation for the rest of it.

| Actions | Returns |
|---|---|
| `search`, `list`, `browse`, `review`, `bulk` | the **card body**: `summary` when the record has one, otherwise the text clipped at a natural boundary (≤ 220 characters, ending in `…`) |
| `get` | the whole record |
| `save`, `update`, `archive`, `restore`, `invalidate`, `merge`, `approve`, `rollback` | the whole record — a single-record receipt should show what was written |
| `graph`, `stats`, `debug`, `audit`, `categories`, `forgotten`, `overlaps`, `links`, `history`, `snapshot` | unchanged; they carry no body |

Callers that want the text pass `full: true` to any preview action. The rendered result says so once, at the end:

```
(preview only; call action "get" with an id for the full content)
```

Two fields carry the structured facts that used to leak through the stored text: `summary` (the distilled one-liner) and `relatedTo` / `invalidatedAt` / `invalidatedReason`. The `<!-- summary | invalidated | related -->` markers never appear in a tool result — they are a storage encoding, not content.

## Injection and rebuilding

The resident block (identity anchors + resident cards) is cached against `store.digestVersion` and rebuilt **only when a write can change it**. A request that changes nothing reuses the previous block; only the dynamic section is composed per request, because it depends on the turn's own text.

- The counter lives in the store's single write funnel (`persist` / `remove` / `removeMany`), not in each action — one missed bump in thirty call sites would leave the block silently stale.
- `useCount` and `lastUsedAt` are deliberately **excluded**: they are bumped after every search and get, so counting them would make "search once → rebuild next turn".
- The digest is byte-identical to what a full rebuild would produce; a test asserts the split equals the one-call wrapper under five different budget settings.

Cost, measured on a 322-record store: full rebuild 0.36 ms/request → 0.003 ms when only the dynamic section is assembled.

## Health and faults

A subsystem that fails records one line and keeps running; the line clears the next time that work succeeds, so a lingering entry means "still broken", not "broke once".

| Where | What |
|---|---|
| digest header | `⚠ 记忆子系统降级：dynamic, extract（详见 memory debug）` — inside the digest sentinels, one stable line, and **nothing at all when healthy** |
| `memory stats` | one summary sentence at the end, absent when healthy |
| `memory debug` | `Health: …` with each broken subsystem and its reason, plus the tail of the in-memory log when something is down |

Tracked keys: `store`, `index`, `digest`, `dynamic`, `extract`, `replay`. The header line is the one place a *silent* failure cannot hide: `stats`/`debug` only speak when someone asks, and nobody asks during a quiet week.

## Logging

`$DSH_HOME/memory-plugin-debug.log` — one line per event, skipped entirely when the same keyed event repeats unchanged:

- `digest rebuilt` (keyed by version) — written on rebuild, not per request;
- `admission` (keyed by session) — pool size, admitted ids, and the first 40 characters of the user's own words;
- `self-check`, `replay`, `startup` — once each.

The last 200 lines also stay in memory (no disk cost) and appear in `debug` while a fault is active. The file rotates to `.1` at 2 MB on startup. No log message may contain a newline, so one event is always exactly one line.

## Forgotten list

`forget` deletes a record and, by default, adds its topic title and exact content hash to a durable forgotten list. `save` / `update` then reject any candidate with that title or content, including candidates from automatic extraction. The extraction prompt also lists blocked topics with an instruction never to save them.

- `block` adds a topic without deleting a record
- `unblock` removes a topic from the list
- `forgotten` lists blocked topics
- `forget` accepts `block: false` for a one-off cleanup that should not block the topic
- `reject` (dismiss a pending review) does not add a block

## Install

```yaml
# In the profile's cordis.patch.yml (or let the Plugin Manager insert this row):
- insert:
    - id: memory-plugin
      name: 'dsh-memory-plugin'
```

Or install the package directory through the Plugin Manager (`install_bundle` with this directory as the target).

### From GitHub

```bash
git clone https://github.com/BeginnerGain/dsh-memory-plugin.git dsh-memory-plugin
cd dsh-memory-plugin
npm pack   # creates dsh-memory-plugin-<version>.tgz (works even though the package is private)
```

Point the Plugin Manager's `install_bundle` at the cloned directory (or at the generated `.tgz`). A GitHub Release, when one exists, can be used instead of cloning. The package has no runtime dependencies; only Node.js >= 22.15.0 is required. See [CONTRIBUTING.md](CONTRIBUTING.md) for local checks and [SECURITY.md](SECURITY.md) for reporting vulnerabilities.

## Usage

The model can call `memory` directly. Ask in chat, for example:

- “记住：这个项目用 pnpm，不要用 npm。”
- “把那条关于考试日期的记忆标记为重要（importance 4）。”
- “这条已经过时了，归档掉。”
- “把归档里的那条恢复回来。”
- “重新评估一下所有记忆的重要性。”
- Searching returns short cards; ask “把第一条完整读给我” to get the full text (`get`).

## Storage

```text
$DSH_HOME/storages/memory/memories/<id>.json
$DSH_HOME/storages/memory/archive_log/<entry>.json
$DSH_HOME/storages/memory/write_log/<entry>.json
$DSH_HOME/storages/memory/forgotten/<entry>.json
$DSH_HOME/storages/memory/export/index.md
```

Each record is a readable JSON document. Deleting the directory resets the memory.

## Code layout

`index.js` is the composition root and nothing else: parse settings, build the store, wire the pieces, tear them down. Everything with a job of its own lives in `lib/`:

| file | owns |
|---|---|
| `lib/settings.js` | config → one normalized settings object |
| `lib/debug-log.js` | the keyed, rotating one-line log and its in-memory ring |
| `lib/bootstrap.js` | startup: index agreement, self-check, replay, baseline |
| `lib/prompt-injection.js` | the injected block and its rebuild-on-write cache |
| `lib/turn-loop.js` | message / turn-end / compaction handling |
| `lib/seed-text.js` · `lib/admission.js` | what the user actually said / which cards answer this turn |
| `lib/cooldown.js` · `lib/injection-counter.js` · `lib/inject-count.js` | "already shown" and "was shown" bookkeeping |
| `lib/actions.js` | read-only guard, per-result helpers, routing |
| `lib/actions-core.js` | the ten daily actions the `memory` tool advertises |
| `lib/actions-admin.js` + `lib/admin-review.js` · `admin-governance.js` · `admin-versions.js` · `admin-bulk.js` · `admin-diagnostics.js` | the twenty `memory_admin` actions, grouped by what a mistake costs |
| `lib/store.js` + `store-open.js` · `store-writes.js` · `store-logs.js` · `store-history.js` · `store-forgotten.js` · `store-export.js` | durable data: open/fence, the write queue, logs, version files, blocklist, Markdown mirror |
| `lib/operations.js` + `ops-write.js` · `ops-review.js` · `ops-lifecycle.js` · `ops-merge.js` · `ops-links.js` · `ops-usage.js` · `ops-rescore.js` · `ops-evidence.js` · `ops-history.js` · `ops-index.js` | the write path: save/update, review queue, archive/invalidate, merge, links, counters, rescoring |
| `lib/tier.js` · `lib/evidence.js` · `lib/digest.js` · `lib/record-view.js` | recall policy, provenance, prompt wording, tool view |
| `lib/fields.js` · `lib/stored.js` · `lib/hashing.js` · `lib/lookup.js` | parsing tool arguments, normalizing stored shapes, hashes, lookups |
| `lib/search.js` + `index-file.js` · `lib/tokenize.js` · `lib/queries.js` · `lib/graph.js` | inverted index and its file, tokenization, full-scan browse, relations |
| `lib/extract.js` + `extract-stats.js` · `extract-save.js` · `model-call.js` · `session-transcript.js` · `prompts.js` | post-turn extraction, its auxiliary call, and its diagnostics |
| `lib/snapshot.js` · `lib/tool-schema.js` · `lib/faults.js` | recovery points, the tool surface, fault lines |
| `lib/constants.js` + `schema.js` · `tool-text.js` | runtime numbers, the output contract, the prose the model reads |

Seven files are compatibility barrels for paths older code (and tests) still import: `lib/constants.js`, `lib/normalize.js`, `lib/tiers.js`, `lib/graph.js`, `lib/extract.js`, `lib/admission.js` and `lib/utils.js` only re-export the modules that now own each function. New code should import the owning module.

The split follows the tool surface: `CORE_ACTIONS` in `lib/tool-schema.js` is what `memory` advertises, `ADMIN_ACTIONS` is what `memory_admin` advertises, so a bug report ("save lost my note") and a reader both start in the same file. Both tools still share one dispatcher and therefore one store; the schema narrows the surface, it does not fence it. Below the tool surface the split follows the *question*: a module owns "is this record resident", "what is in the store", or "how does this get written" — not a range of lines.

## Limits

- Memory is global to the profile (all workspaces and sessions), not per project.
- Content is capped at 4000 characters. **Longer content is rejected, not cut** — split it or add a `summary`. When a cut is unavoidable (summary/related markers sharing the same budget, a merge, or automatic extraction), the record stores `truncatedFrom` with the original length and `stats` reports how many records lost content.
- Titles are capped at 120 characters, tags at 12.
- The prompt digest shows at most 12 resident records; the tool searches the full store.
- A preview shows the card body (≤ 220 characters); the stored record is unchanged and `get` always returns it whole.
- **Changing `lib/` requires restarting DSH** — the host loads plugin code at startup and does not hot-reload it.
- `rescore` uses one auxiliary model call per 4 records.

## Changes in 0.6.1

No store format change. One recall fix:

- **Word-boundary fragments are no longer evidence.** The CJK tokenizer slides a two-character window, so a sentence also yields pairs that straddle a word boundary — 「吃完了，那句就是我发出来测试的」 produces 句就 / 试的 / 我发 / 来测. Rarity weighting then made those *stronger* than real terms (句就 and 试的 are rarer than 测试), so one real word plus one fragment cleared the two-term threshold and admitted three unrelated cards. A bigram containing a function character (的 / 了 / 着 / 就 / 是 / 在 / 我 / 这 / 那 …) is now treated as a suspected fragment: it still adds to the ranking score, but it cannot count toward `minTerms`. Real words that contain such a character (存在 / 现在 / 了解 / 目的 / 实在 …) are exempt through a small list, so philosophical vocabulary keeps working. Measured against a live store: the three chat turns now admit nothing, while 订单服务 / 库存服务 / 灰度发布 / 连接池 / 存在 still recall. `explainAdmission` reports the new reason `only word-boundary fragments matched`.

Tests: `test/admission-selftest.mjs` §19 pins the rule and its exceptions. `npm test` runs 41 suites — 39 `*-selftest` files (including the optional real-host smoke test, which skips cleanly when no packaged runtime is installed), plus the end-to-end regression run and the real-store migration run.

## Changes in 0.6.0

No record migration; the derived index is rebuilt on restart (`INDEX_VERSION` 5 → 6). Recall behaviour changes:

- **Documents are recalled through their subject.** A record longer than 600 characters is matched against its title, summary and tags only; its body is not evidence. A 220-character card shows the opening of a 3000-character note, so a body word says nothing about whether the turn is about it. Measured: asking about 「订单服务」 used to admit the 「库存服务」 entry because both bodies mention the name; subject matching selects the right one and admits no document at all for ordinary conversation. The trade-off is documented: asking about a detail by name (a parameter inside a long note) no longer injects that note — use `memory search`.
- **Dominance no longer compares documents with short records.** Their match texts are different things, so their term counts are not comparable; a document used to be dropped by a short card with more words.
- **Function words are filtered by class, not one at a time.** Pronouns and determiners (那句 / 这种), copulas (就是 / 是我), directional complements (出来 / 起来), time words (今天 / 刚才), acknowledgements (好吧) and connectives (不过 / 而且). A live turn admitted three unrelated cards on 「那句」+「是我」 and 「就是」+「出来」 alone.
- **Unconfirmed inferences leave dynamic recall after 60 days.** A `contextual` record with no `user_statement` or `tool_observation` evidence stops being injected once it is older than `INFERRED_TTL_MS` (60 days). Nothing is deleted and `memory search` still returns it; the rule exists because a stored hypothesis reads like a finding and gets acted on. Implemented as `isStaleInference` in `lib/tier.js`.
- **New top-level category `阅读记录`.** `INDEX_CATEGORIES` is now 12 entries (the generic set plus 阅读记录) and `INDEX_VERSION` is 6, so the index rebuilds on the next start.

Tests: `test/stale-inference-selftest.mjs` added, and `test/admission-selftest.mjs` pins the document and function-word rules. `npm test` grew to 31 suites with that release.

## Changes in 0.5.14

No store format change; no migration. Release-review fixes; the regressions are pinned in `test/security-hardening-selftest.mjs`:

- **Shutdown no longer loses injection counters.** The final flush is now awaited before the storage unit is closed; previously most of the batch was discarded when `store.unit` was cleared underneath it (a 3-card store persisted 1 count).
- **Auto-merge failures can no longer turn a committed `save` into an error.** Any failure of the merge itself — including a backend write failure part-way through — now skips the merge and leaves the already-committed record intact. If the failure left the store fenced, later calls still report it with the snapshot name.
- **Auto-merge keeps both sides of a relation.** Re-applying the new record's `relatedTo` no longer overwrites the union of links the merge just built.
- **Inverted-list keys are safe.** `tagIndex`, `categoryIndex` and `categoryCounts` use null-prototype maps, so tags such as `__proto__` cannot throw during indexing or pollute `Object.prototype` on restart.
- **Digest sentinels cannot be spoofed by stored card text.** Stripping is greedy to the last end marker, stray markers are removed, and the legacy fallback recognises the current `showing N of M` header.
- **Debug logging redacts secret-looking user text** before it reaches disk or the `debug` tool output.
- **The secret gate is no longer opt-out by tool argument.** `allowSensitive` on a single `memory` call is now a deprecated no-op; only the profile-level setting can relax the gate. A `merge` content override passes the same write and forgotten-topic gates as a normal save, and a gate refusal no longer fences the store.
- **`readOnly` really means no writes.** Startup no longer appends a baseline, `search`/`get` no longer persist usage counters, `export` is refused because it writes and prunes files, and the derived index and the debug log stay in memory instead of being written to disk.
- **Snapshot restore is confined to `$DSH_HOME`** and cannot target the live store; the empty-target check is followed by a non-overwriting copy, and a table that fails to copy is reported instead of being silently skipped.
- **Session ids used for transcript replay must be a single safe path component.**

Documentation: corrected the `identityRecords` default (4), the `structural` threshold (importance 5), and the `rescore` tool description (anchors are never granted automatically). `npm test` now runs 30 suites.

## Changes in 0.5.13

No store format change; no migration. Four fault-injection defects fixed:

- **`save` could fail on the post-write auto-merge.** `mergeRecords` requires a confirmed pre-operation snapshot, but `autoMergeAfterSave` never supplied one, so any save whose text overlapped an existing record by ≥ 0.72 was rejected after the record had already been written. The automatic path now takes its own snapshot; if the snapshot cannot be taken, or a concurrent writer merged one of the two targets away, the merge is skipped and the save still succeeds.
- **A corrupt optional field discarded the whole record on load.** A stored record whose `tags` was not an array made `normalizeStored` throw, and its outer catch turned the record into `undefined` — the memory disappeared at startup. A non-array `tags` now loads as "no tags".
- **A failed index write was erased by the index self-check.** Bootstrap recorded `索引写盘失败` and then the self-check cleared `index` because the in-memory structures looked complete, which hid an index that would be rebuilt (and possibly fail again) on every restart. The write failure now survives the self-check.
- **A store that never opened reported no fault at all.** `openStore` resolves `ready` after its retry window even when every attempt failed, so `bootstrapStore`'s catch never ran and the digest showed an empty memory block instead of an unavailable store. Startup now records the `store` fault with the cause and only clears it when a unit actually opened.

New fault-injection suites: `test/fault-storage-selftest.mjs` (open/write/delete failures, concurrency, teardown, corrupt records), `test/fault-index-selftest.mjs` (garbage/version-mismatched/drifting index, unwritable index, stale `.tmp`), `test/fault-runtime-selftest.mjs` (digest degradation, extraction fail→recover, replay exhaustion, log path/rotation, snapshot/restore boundaries), and `test/fault-recovery-selftest.mjs` (required-snapshot refusal, half-applied merge fencing, read-only mode, permanently unavailable store).

Release tooling: `npm test` runs every suite in `test/` in its own process and stops at the first failure; `npm run release:check` audits the manifest, the tarball's file list, version/README agreement, locale files, and module imports before packaging. Neither ships in the tarball.

`test/host-smoke-selftest.mjs` additionally boots the packaged desktop runtime and mounts the plugin into its real `systemPrompt` / `storage` / `tools` graph (JSON backend included), then saves a record, checks prompt assembly, and restarts the host to read it back. It runs only when a desktop install is found; set `DSH_DESKTOP_EXE` when it lives outside the standard location. Without one it prints `SKIPPED` and exits 0.

## Changes in 0.5.12

No store format change; no migration.

- **Read/usage counters now patch the current record inside the store write queue.** Search usage and prompt-injection counters no longer clone an older record outside the queue and persist the whole clone later, which could overwrite a concurrent content edit. Relation-link maintenance uses the same atomic mutation path.
- If a JSON backend write rejects, its durable outcome may be unknown (for example replacement succeeded but directory sync failed). The current process now marks the store unknown and blocks subsequent writes until restart/reload instead of continuing from a possibly stale in-memory snapshot. Injection counter deltas are not blindly retried in-process after such a failure.
- **approve / merge require a confirmed snapshot first.** Since the current per-record JSON backend has no cross-record transaction, a failure during these multi-record operations reports that the result may be partial, names the snapshot, and fences subsequent writes in the current process. This is a recovery boundary, not a transaction or automatic rollback: after a crash, inspect the affected records against that snapshot before resuming writes.
- `test/digest-cache-selftest.mjs` deterministically pauses a content write, queues a counter mutation, and proves the final durable record has both the new content and counter. It also simulates a backend failure after the write landed and verifies later writes are blocked. `test/store-atomic-mutate-selftest.mjs` covers the same store contract directly.

## Changes in 0.5.11

No store change; no migration.

- **Approving a conflicting rewrite now preserves the record it replaces.** Before `approve` writes pending content over the active target, it captures the target in that record's history with reason `approve`. The history action can then retrieve the previous title/content/metadata, and `rollback` can restore the prior content by its timestamp.
- `test/phase2-selftest.mjs` approves a conflict, confirms the new content is active, then immediately reads history and verifies it contains the original content.

## Changes in 0.5.10

No store change; no migration.

- **`forget` now names the paths it operates on.** Its success receipt gives the removed active record file, the forgotten-list entry (when blocking is enabled), and any pre-forget snapshot path. It also explicitly says that per-record history remains on disk; this action removes the active record, not every historical copy. When no snapshot was confirmed (disabled or failed), the receipt says so rather than implying one exists.
- `test/phase1-selftest.mjs` checks that the receipt identifies the memory, forgotten, history and snapshot locations.

## Changes in 0.5.9

No store change; no migration.

- **`update` can no longer rename a record onto another active record's title.** The conflict is rejected with the existing record id and a direction to merge or choose a different title. Updating the record without changing its title is unaffected. This brings `update` in line with `save`'s same-title guard, instead of allowing duplicate active titles whose later title-based saves would pick whichever record happened to be found first.
- `test/phase1-selftest.mjs` covers both sides: same-title update remains valid; renaming a different record to that title is rejected and leaves its original title intact.

## Changes in 0.5.8

No store change; no migration. Two write paths that could bypass protections now stop before mutation.

- **Pending review stays pending until `approve` or `reject`.** `update` and `save` by explicit id now reject a pending record; bulk pin/retag reports an error for that item instead of silently activating it. This closes the path that could leave two same-title active records after a conflict save.
- **Automatic extraction cannot merge into protected/resident memories.** Extracted records may still deduplicate against ordinary knowledge or contextual notes, but auto-merge skips anchor, pinned, self-layer and other resident targets. Similarity is not permission to rewrite an identity or always-injected memory.
- Regression coverage: `phase2-selftest.mjs` exercises pending update, explicit-id save and bulk retag; `anchor-gate-selftest.mjs` confirms a highly overlapping extracted note stays separate and leaves the anchor body byte-for-byte unchanged.

## Changes in 0.5.7

No store change; no migration. Two admission defects, both found by reading the live log rather than the code.

- **The window stopped being the topic.** `recentUserText` keeps the last three user messages, which is right for a follow-up and wrong as a topic: with 47 characters of three messages, "at least two distinct terms" was satisfied by generic words from earlier turns. On 2026-11-27 a turn that said only "插件有bug吗" was injected three cards about the two previous turns (two plugin evaluations and a debugging note), because the window still contained 检查/代码/功能. Admission now takes the current message separately (`primary`), and a card must match at least `minTerms` **from that message**; the window only contributes vocabulary. The debug log now records `pseed="…"` next to `seed="…"` — the missing field that made this invisible.
- **Junk terms no longer count as evidence.** `一遍` was the only matching word that admitted one of those cards; `一遍`, `一下`, `一点`, `多少`, `几个`, `这些`, `为什么`, `哪里` and similar adverbs/quantifiers are now function words. Bare numbers are dropped from topic terms too (`10` matches a thousand records) — an identifier code still counts through the identifier rule. Mixed-script runs are split (`插件有bug吗` was one unmatchable term; it is now `插件` + `bug`).
- What this does **not** fix: a card that literally contains two of the message's words is still admissible even when it is about something else — lexical matching cannot tell "another plugin's evaluation" from "this plugin". The rule is now "the message must supply the evidence", not "the card is relevant".
- `test/admission-selftest.mjs` pins the 2026-11-27 shape: the same pool admits the stale card with the window alone and admits only the on-topic card once the primary message is supplied.

## Changes in 0.5.6

No store change; no migration. Structure only, plus one defect found while reading the code.

- **Split by function, not by line count.** `index.js` went from 490 to 192 lines and is now purely a composition root; the 895-line action dispatcher became a 106-line router plus `lib/actions-core.js` (the ten daily actions) and `lib/actions-admin.js` (the twenty maintenance actions). The split is anchored to `CORE_ACTIONS` / `ADMIN_ACTIONS` in `lib/tool-schema.js`, so routing cannot drift from the tool surface the model sees.
- The rest of `apply()` was already doing six unrelated jobs inside one function; those moved to `lib/settings.js`, `lib/debug-log.js`, `lib/bootstrap.js`, `lib/prompt-injection.js`, `lib/turn-loop.js` and `lib/injection-counter.js`. Behaviour is unchanged; the doc comments travelled with the code.
- **Fixed: `history` could miss a version it had just written.** `snapshotBefore` is fire-and-forget (`void store.appendHistory(...)`), so `update` followed immediately by `history` — or by `rollback` — could read the directory before the file landed and answer "No history found". History writes now go through a queue and `getHistory` waits for writes already queued. Writers still do not block a save.
- `test/routing-selftest.mjs` calls every action once through the real registered tools (`rescore` excepted: it needs a model) and asserts the result shape, so "an action no longer routes anywhere" is a failing test rather than a runtime 500. `test/phase2-selftest.mjs`, `injection-selftest.mjs` and `digest-selftest.mjs` were adjusted to the 0.5.5 output where they pinned wording.

## Changes in 0.5.5

No store change; no migration. Only what the model is made to read changed.

- **A card no longer restates its own title with tags.** A card shows at most 3 tags, and skips any tag whose text is already visible in the title or summary — `偏好, 语言, 用户偏好, 用户偏好/语言` on a card titled `用户语言偏好` was 28% of all injected card text spent on words the title already said. Stored tags are untouched, and `search` / `browse` / `get` still return the full list; this only caps what reaches the prompt unprompted.
- **The digest header stopped carrying bookkeeping.** It now reads `## Recalled memories (showing 8 of 305 active, dropped 0)` — one number the model can act on ("this is a subset; search for the rest") — instead of `8 resident / 305 active / 150 archived, budget 642/4000, identity 589/1200`, which only a human debugging injection could use. Those numbers moved to `memory_admin` `debug`, as a `Blocks:` line.
- **Omission is now stated as non-deletion.** When a card loses the cut the digest ends with `(cards left out of this block are not deleted; they stay searchable with the `memory` tool)`. A card the model cannot see was previously indistinguishable from a deleted one.
- **A write receipt answers "did this reach the prompt?".** `save` / `update` run the real packer and, when the record does not make its block, append `Not injected: the resident block already holds 12 of at most 12 cards, and this one is below the cut. It stays stored and searchable — free a slot in that block to have it shown.` Before this, saving a 13th resident record returned a clean `Saved memory` and then never showed it. Knowledge and candidate records stay silent: they are search-only by design, not failures.
- On a store whose resident block held the same eight cards: the block went from 1336 to 1188 characters — header 97 → 46, tag spans 276 → 179. The budget was mostly unused, so the saving is noise removed, not room made.
- Tests: `test/injection-selftest.mjs` pins tag de-duplication, the 3-tag cap, the header's shape, the omission line and `injectionStatusOf` / `capacityNotice`; `phase2-selftest.mjs` now asserts the receipt end to end — that the message says "not injected" **and** that the record really is absent from the block.

## Changes in 0.5.4

No store change; no migration. New fields are optional and default to `0` / `null`.

- **Records now record that they were actually shown.** `injectCount` / `lastInjectedAt` are bumped when a card reaches the prompt, which is the one path `useCount` never saw: a resident card is injected every turn and never goes through `search`/`get`, so a memory shown a hundred times still read as "never used". `debug` now reports how many active records have been shown at least once, and how many resident ones never have.
- **They feed no rule — on purpose.** They do not touch ranking, residency, `shouldAutoArchive`, or merging. Adding injection traffic to `useCount` would have made every injected record look "used" and silently disabled auto-archiving; keeping them separate means the archive rule keeps its meaning. The point of these fields is to *produce the data* an anti-churn rule would need, so that rule's threshold can come from observation instead of a guess — which is why no such rule is part of this version.
- **Counting is batched.** The digest callback runs once per request and touches every injected card, so writes are coalesced into a 30 s window (one write per record per window) instead of one per card per request; the window is flushed on unload. Losing a window costs a few counts, not a fact. Counting is skipped under `readOnly`.
- **`injectCount` / `lastInjectedAt` are excluded from the digest cache key.** They change on every request; including them would rebuild the resident block on every request and turn the cache into pure overhead. `test/inject-count-selftest.mjs` pins that, plus "a card dropped for budget was never shown".

## Changes in 0.5.3

No store change; no migration.

- **The extractor is told three things it may not write**: a verdict about a person in place of what they did ("她今天心情不好" vs the occasion and words), a promise on the future self's behalf ("我会继续跟进"), and a to-do invented from a passing thought ("也许该顺便看看 X" is a thought, not a commitment). These are prompt policy, not gates — the plugin cannot police them, and saying otherwise would be a lie; what it can do is stop *feeding* the model a shape that invites them.
- **The record shape printed at the end of the prompt is a legal record again.** 0.5.1 printed `"evidence_kind": "user_statement | external_source | model_inference"` as the example value; a model copying the template verbatim would have emitted that whole string, failed the kind check, and been silently downgraded to `model_inference` — losing the very label 0.5.1 added. The example is a single legal value again and the options are listed in the rule above it.
- `test/extract-prompt-selftest.mjs` now pins the machine-actionable parts: empty inputs, existing/blocked lists reaching the model, archived records not offered as merge targets, the printed shape parsing as JSON with a legal `evidence_kind` and `anchor: false`, the record cap, and non-ASCII conversation text passing through unmangled.

## Changes in 0.5.2

No store change; no migration.

- **Dynamic cards cool down.** A card injected on one turn is not injected again for `dynamicCooldownTurns` turns (default 3, `0` disables). A cool-down, not a per-session exclusion: the most relevant card has to be able to come back, which is the same reason `search` keeps already-seen records in its own top results. Filtering runs before admission, so a cooled card hands its slot to the next-best card instead of leaving the section empty. `search` never consults it; a session compaction releases it.
- **One admission search per turn instead of two.** The turn-end pass now only runs when the turn had no `user/message` refresh — previously every turn searched twice, and with a cool-down the second pass would have hidden the cards the first one had just chosen. The admission log line gains `cooled=N`.
- **Same-turn re-asking is not a repeat injection,** so a batched pair of user messages cannot clear the cards the first one chose.

## Changes in 0.5.1

No store change; no migration.

- **A card now shows where its content came from.** `[外部]` marks a record whose evidence is an outside source with no first-hand backing (neither the user nor one of our own tools corroborates it); `[推断]` still marks a record that is nothing but the model's own conclusion. Both sit inline in the prompt line, before the title, and never both at once. A user statement **or** a tool observation cancels `[外部]` — the same "solid evidence" bar `promoteCandidateLayer` uses, so the label and the promotion rule cannot disagree. Cards with no evidence at all stay unmarked rather than guessed at.
- **Automatic extraction can finally produce `external_source`.** It used to choose between two kinds only, so the third was unreachable and the live store held none of them. The rule is now about the *content*, not the channel it arrived in: material the user pasted or quoted (documentation, a repo README, a web page, someone else's words, a log she copied in) is `external_source` even though it sits inside her own message. `tool_observation` is deliberately *not* offered to the extractor — it counts as solid evidence and would change which records leave the candidate tier, which is a separate decision from labelling provenance.

## Changes in 0.5.0

Behaviour-changing; the store format is unchanged, so no migration is needed.

- **Tool results shrink by default.** `search` / `list` / `browse` / `review` / `bulk` return the card body (≤ 220 characters) instead of the full content; `full: true` restores the old behaviour and `get` always returns the whole record.
- **Records expose `summary` as a field,** and `content` no longer carries the `<!-- summary | invalidated | related -->` storage markers.
- **The resident block is cached** against `store.digestVersion` and rebuilt only after a write that changes it.
- **Faults are visible in three places** — digest header, `stats`, `debug` — and clear themselves on the next success.
- **The debug log dedupes by key,** rotates at 2 MB, and never splits one event across two lines.
- **`search` ranks by matched terms** instead of by protection and importance alone, so a verbatim match is no longer pushed behind a resident anchor that shared one common word with the query.
