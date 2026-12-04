/**
 * Output schema for the `memory` / `memory_admin` tools: the record view the
 * model sees back, and the shape of every result.
 *
 * Pure data and deliberately separate from the runtime constants: this schema is
 * the public contract (`OUTPUT_SCHEMA` is handed to the host verbatim), while
 * `lib/constants.js` holds the plugin's own numbers. Changing one should not look
 * like changing the other.
 * @module lib/schema
 */

export const MEMORY_VIEW_PROPERTIES = {
  id: { type: 'string' },
  title: { type: 'string' },
  content: { type: 'string' },
  /** Distilled one-liner stored in the content header; empty when the record has none. */
  summary: { type: 'string' },
  tags: { type: 'array', items: { type: 'string' } },
  pinned: { type: 'boolean' },
  importance: { type: 'integer' },
  tier: { type: 'string' },
  layer: { type: 'string' },
  review: { type: 'string' },
  anchor: { type: 'boolean' },
  archived: { type: 'boolean' },
  archiveReason: { type: 'string' },
  expiresAt: { type: 'integer' },
  invalidatedAt: { type: 'string' },
  invalidatedReason: { type: 'string' },
  relatedTo: { type: 'array', items: { type: 'string' } },
  /** Original length when the stored body had to be cut; 0 when nothing was lost. */
  truncatedFrom: { type: 'integer' },
  evidence: {
    type: 'array',
    items: {
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: { type: 'string' },
        quote: { type: 'string' },
        sessionId: { type: 'string' },
        at: { type: 'integer' },
      },
    },
  },
  createdAt: { type: 'integer' },
  updatedAt: { type: 'integer' },
}

export const MEMORY_VIEW_REQUIRED = [
  'id', 'title', 'content', 'tags', 'pinned', 'importance', 'tier', 'layer', 'review', 'anchor',
  'archived', 'archiveReason', 'expiresAt', 'invalidatedAt', 'invalidatedReason', 'relatedTo', 'truncatedFrom', 'evidence', 'createdAt', 'updatedAt',
]

export const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string' },
    count: { type: 'integer' },
    message: { type: 'string' },
    memories: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: MEMORY_VIEW_PROPERTIES,
        required: MEMORY_VIEW_REQUIRED,
      },
    },
    history: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          at: { type: 'integer' },
          title: { type: 'string' },
          contentPreview: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
          importance: { type: 'integer' },
          reason: { type: 'string' },
        },
      },
    },
    links: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          exists: { type: 'boolean' },
        },
      },
    },
    debug: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ready: { type: 'boolean' },
        degradedReason: { type: 'string' },
        version: { type: 'integer' },
        lastSavedAt: { type: 'number' },
        saveCount: { type: 'integer' },
        tagCount: { type: 'integer' },
        keywordCount: { type: 'integer' },
        categoryCount: { type: 'integer' },
        indexedRecords: { type: 'integer' },
        activeRecords: { type: 'integer' },
        missingFromIndex: { type: 'array', items: { type: 'string' } },
        missingCount: { type: 'integer' },
        hashMatches: { type: 'boolean' },
        storeHash: { type: 'string' },
      },
    },
    graph: {
      type: 'object',
      additionalProperties: false,
      properties: {
        nodes: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              tier: { type: 'string' },
              importance: { type: 'integer' },
              archived: { type: 'boolean' },
            },
          },
        },
        edges: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              from: { type: 'string' },
              to: { type: 'string' },
            },
          },
        },
        depth: { type: 'integer' },
        totalRecords: { type: 'integer' },
        linkedRecords: { type: 'integer' },
        orphanRecords: { type: 'integer' },
        orphanIds: { type: 'array', items: { type: 'string' } },
        edgeCount: { type: 'integer' },
        componentCount: { type: 'integer' },
        largestComponent: { type: 'integer' },
        largestComponentIds: { type: 'array', items: { type: 'string' } },
        multiComponents: { type: 'integer' },
      },
    },
    categories: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          category: { type: 'string' },
          active: { type: 'integer' },
          archived: { type: 'integer' },
        },
      },
    },
    bulk: {
      type: 'object',
      additionalProperties: false,
      properties: {
        operation: { type: 'string' },
        dryRun: { type: 'boolean' },
        affected: { type: 'array', items: { type: 'string' } },
        skipped: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string' },
              reason: { type: 'string' },
            },
          },
        },
        errors: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string' },
              error: { type: 'string' },
            },
          },
        },
      },
    },
  },
}
