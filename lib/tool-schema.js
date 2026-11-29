/**
 * Tool parameter schema and output renderer for the `memory` tool.
 * @module lib/tool-schema
 */

import {
  MAX_TITLE, MAX_CONTENT, MAX_TAGS, MAX_LIMIT, DEFAULT_LIMIT,
  GRAPH_MAX_DEPTH, OUTPUT_SCHEMA, INDEX_CATEGORIES,
} from './constants.js'

export const CORE_ACTIONS = [
  'save', 'search', 'list', 'browse', 'get',
  'update', 'archive', 'restore', 'invalidate', 'links',
]

export const ADMIN_ACTIONS = [
  'overlaps', 'merge', 'review', 'approve', 'reject',
  'forget', 'block', 'unblock', 'forgotten',
  'sweep', 'rescore', 'history', 'rollback',
  'graph', 'bulk', 'snapshot',
  'stats', 'debug', 'audit', 'export',
]

/**
 * Build the `memory` tool parameter schema for a given category list.
 * @param {string[]} [categories] - configured categories (defaults to INDEX_CATEGORIES).
 * @returns {object} JSON schema.
 */
export function buildToolParameters(categories = INDEX_CATEGORIES) {
  return {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: {
      type: 'string',
      enum: CORE_ACTIONS,
      description: 'Daily memory operation to perform.',
    },
    id: { type: 'string', description: 'Exact memory id, for get/update/archive/restore/invalidate/links.' },
    title: {
      type: 'string',
      description: `Short name for the fact (max ${MAX_TITLE} chars). Saving without an id updates the record with the same title.`,
    },
    content: {
      type: 'string',
      description: `The durable fact to remember, self-contained and concise (max ${MAX_CONTENT} chars).`,
    },
    summary: {
      type: 'string',
      description: 'Optional short summary (50-100 chars) used for prompt injection instead of truncating content.',
    },
    tags: {
      type: 'array',
      items: { type: 'string' },
      description: `Optional labels, at most ${MAX_TAGS}.`,
    },
    query: { type: 'string', description: 'Keywords for search.' },
    category: {
      type: 'string',
      description: 'Filter by category tag (e.g. "技术架构", "用户偏好").',
      enum: [...categories],
    },
    pinned: {
      type: 'boolean',
      description: 'Pin the record so it is always recalled in the prompt.',
    },
    importance: {
      type: 'integer',
      description: 'Long-term importance 0-5. 4-5 = lasting preference/boundary; 2-3 = useful context; 0-1 = transient.',
    },
    anchor: {
      type: 'boolean',
      description: 'Hard protection for relationship-defining moments, explicit boundaries, and unfinished promises; never auto-archived. Granting it requires "confirm": true on the same call.',
    },
    layer: {
      type: 'string',
      enum: ['contextual', 'knowledge', 'structural', 'self'],
      description: 'Explicit memory layer. "self" requires anchor/pinned; "structural" requires importance >= 5.',
    },
    expiresAt: {
      type: 'string',
      description: 'ISO date when a one-off fact stops being true.',
    },
    origin: {
      type: 'string',
      enum: ['user', 'agent'],
      description: 'Set "user" when the user explicitly asked to remember this; otherwise "agent".',
    },
    status: {
      type: 'string',
      enum: ['active', 'archived', 'all'],
      description: 'Which set list/browse returns; default "active".',
    },
    includeArchived: {
      type: 'boolean',
      description: 'Whether search includes archived records; default true.',
    },
    reason: {
      type: 'string',
      description: 'Reason for archive or invalidate.',
    },
    confirm: {
      type: 'boolean',
      description: 'Required for invalidate, for granting anchor: true, and for overwriting a same-title record whose content is very different.',
    },
    allowSensitive: {
      type: 'boolean',
      description: 'Deprecated and ignored. The secret gate is controlled by the profile-level allowSensitive setting only.',
    },
    limit: {
      type: 'integer',
      description: `Maximum results to return (1-${MAX_LIMIT}, default ${DEFAULT_LIMIT}).`,
    },
    full: {
      type: 'boolean',
      description: 'Return full content instead of a preview (search, list, browse).',
    },
    relatedTo: {
      type: 'array',
      items: { type: 'string' },
      description: 'IDs of related memories. Creates bidirectional links.',
    },
  },
  required: ['action'],
  }
}

/** Backward-compatible default-shaped schema (built once from INDEX_CATEGORIES). */
export const TOOL_PARAMETERS = buildToolParameters()

/**
 * Build the `memory_admin` tool parameter schema for a given category list.
 * @param {string[]} [categories] - configured categories (defaults to INDEX_CATEGORIES).
 * @returns {object} JSON schema.
 */
export function buildAdminToolParameters(categories = INDEX_CATEGORIES) {
  return {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: {
      type: 'string',
      enum: ADMIN_ACTIONS,
      description: 'Maintenance, governance, or diagnostic operation to perform.',
    },
    id: { type: 'string', description: 'Target memory id (approve/reject/forget/rescore/history/rollback/graph) or snapshot name (snapshot restore).' },
    ids: {
      type: 'array',
      items: { type: 'string' },
      description: 'Record ids for merge or bulk.',
    },
    keep: {
      type: 'string',
      description: 'For merge: id of the record to keep and write the merged content into.',
    },
    title: {
      type: 'string',
      description: `Title for merge override or block/unblock topic (max ${MAX_TITLE} chars).`,
    },
    content: {
      type: 'string',
      description: `Merged content override for merge, or seed text for block (max ${MAX_CONTENT} chars).`,
    },
    tags: {
      type: 'array',
      items: { type: 'string' },
      description: `For bulk retag: tags to add (at most ${MAX_TAGS}).`,
    },
    removeTags: {
      type: 'array',
      items: { type: 'string' },
      description: 'For bulk retag: tags to remove from each record.',
    },
    category: {
      type: 'string',
      description: 'For bulk: target all records in this category.',
      enum: [...categories],
    },
    operation: {
      type: 'string',
      enum: ['archive', 'restore', 'pin', 'unpin', 'retag'],
      description: 'For bulk: the operation applied to every targeted record.',
    },
    reason: {
      type: 'string',
      description: 'Reason recorded in audit/snapshot/archive logs.',
    },
    all: {
      type: 'boolean',
      description: 'For rescore: re-judge every record, not only never-scored ones.',
    },
    confirm: {
      type: 'boolean',
      description: 'Required for destructive actions: merge, forget, rollback, bulk, snapshot restore.',
    },
    at: {
      type: 'integer',
      description: 'Timestamp for rollback target.',
    },
    block: {
      type: 'boolean',
      description: 'For forget: add the topic to the forgotten list (default true).',
    },
    limit: {
      type: 'integer',
      description: `Maximum results to return (1-${MAX_LIMIT}, default ${DEFAULT_LIMIT}).`,
    },
    full: {
      type: 'boolean',
      description: 'Return full content instead of a preview (review, bulk).',
    },
    depth: {
      type: 'integer',
      description: `For graph: max hops from the starting record (1-${GRAPH_MAX_DEPTH}, default 2).`,
    },
    dryRun: {
      type: 'boolean',
      description: 'For sweep and bulk: report what would change without changing anything.',
    },
    create: {
      type: 'boolean',
      description: 'For snapshot: take a new snapshot now (listing is the default).',
    },
    target: {
      type: 'string',
      description: 'For snapshot restore: absolute path of a NEW directory to restore into (the live store is never overwritten).',
    },
  },
  required: ['action'],
  }
}

/** Backward-compatible default-shaped admin schema (built once from INDEX_CATEGORIES). */
export const ADMIN_TOOL_PARAMETERS = buildAdminToolParameters()

/**
 * Actions whose result may hold many records. They return the card body (see
 * `toPreview`) instead of the full content, and say so once at the end.
 */
const PREVIEW_ACTIONS = new Set(['search', 'list', 'browse', 'review', 'bulk'])
const PREVIEW_HINT = '(preview only; call action "get" with an id for the full content)'

export const TOOL_OUTPUT = {
  schema: OUTPUT_SCHEMA,
  render(args, value) {
    const lines = []
    if (value && typeof value.message === 'string' && value.message.length > 0) {
      lines.push(value.message)
    }
    const memories = value && Array.isArray(value.memories) ? value.memories : []
    for (const memory of memories) {
      const tags = Array.isArray(memory.tags) && memory.tags.length > 0
        ? ` [tags: ${memory.tags.join(', ')}]`
        : ''
      const meta = [
        memory.pinned ? 'pinned' : '',
        memory.anchor ? 'anchor' : '',
        memory.archived ? 'archived' : '',
        `i=${memory.importance} ${memory.tier}`,
      ].filter(Boolean).join(', ')
      lines.push(
        `- [${memory.id}] (${meta}) ${memory.title}${tags}`,
      )
      // In a preview the body already IS the summary, so printing both would
      // duplicate the same sentence; print it only when the two differ.
      if (typeof memory.summary === 'string' && memory.summary.length > 0 && memory.summary !== memory.content) {
        lines.push(`  summary: ${memory.summary}`)
      }
      lines.push(`  ${memory.content}`)
    }
    // One line per result, not one per record: a 50-record list would otherwise
    // spend more characters on the hint than on the cards themselves.
    if (memories.length > 0 && args?.full !== true && PREVIEW_ACTIONS.has(args?.action)) {
      lines.push(PREVIEW_HINT)
    }
    return [{ type: 'text', text: lines.join('\n') || 'No memories.' }]
  },
}
