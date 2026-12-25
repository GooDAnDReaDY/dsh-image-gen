import {
  getImageLineage,
  getReplayPayload,
} from '../lineage.js'
import { buildReplayKit, validateReplayKit } from '../replay-kit.js'
import { readHistory } from '../history.js'

/**
 * Registers lineage inspection and replay tools (#439).
 */
export function registerLineageTools(ctx, deps = {}) {
  ctx.tools.register({
    name: 'inspect_image_lineage',
    description: 'Inspects generation and edit history ancestry DAG for an image revision, showing parents, branches, and prompts.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        revisionId: {
          type: 'string',
          description: 'Revision ID, attachment ID, or image file path to inspect.',
        },
      },
      required: ['revisionId'],
    },
    output: {
      render(args, value) {
        if (!value?.target) return [{ type: 'text', text: `No lineage found for "${args.revisionId}".` }]
        const t = value.target
        const ancestryLines = (value.ancestry || []).map((a, i) => `  [Parent ${i + 1}] (${a.operation}) ${a.prompt || a.revisionId}`).join('\n')
        const childrenLines = (value.children || []).map((c) => `  [Child] (${c.operation}) ${c.prompt || c.revisionId}`).join('\n')

        return [
          {
            type: 'text',
            text: `Lineage for Revision: [${t.revisionId}]\n` +
              `Branch: ${t.branchId} | Operation: ${t.operation}\n` +
              `Prompt: "${t.prompt}"\n` +
              (ancestryLines ? `Ancestry (${value.depth}):\n${ancestryLines}\n` : 'Root generation (no parents)\n') +
              (childrenLines ? `Children:\n${childrenLines}` : 'Leaf revision (no children yet)'),
          },
        ]
      },
    },
    async execute(args) {
      const entries = typeof deps.readHistory === 'function' ? await deps.readHistory() : await readHistory()
      return getImageLineage(args.revisionId, entries)
    },
  })

  ctx.tools.register({
    name: 'get_image_replay_payload',
    description: 'Extracts a sanitized replay payload or portable provenance kit from a past image revision, or validates an imported replay kit before re-running generation.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        revisionId: {
          type: 'string',
          description: 'Revision ID to extract replay configuration from (required unless kit is supplied).',
        },
        format: {
          type: 'string',
          enum: ['payload', 'kit'],
          description: 'payload = legacy compact params; kit = portable sanitized provenance manifest.',
        },
        kit: {
          type: 'object',
          additionalProperties: true,
          description: 'Optional imported replay kit to validate and normalize; no paid call is executed.',
        },
      },
    },
    output: {
      render(args, value) {
        if (!value?.ok) return [{ type: 'text', text: `Replay extraction failed: ${value?.error}` }]
        if (value.kit) {
          const kit = value.kit
          return [{
            type: 'text',
            text: `Replay Kit for [${kit.revisionId}]:\n`
              + `Tool: ${kit.tool} (${kit.provider}/${kit.model})\n`
              + `Prompt: ${kit.prompt}\n`
              + `Schema: ${kit.schema} v${kit.schemaVersion} | Plugin: ${kit.pluginVersion}\n`
              + `Assets: ${JSON.stringify(kit.assets)}\n`
              + `Params: ${JSON.stringify(kit.params, null, 2)}`,
          }]
        }
        if (value.requiresAssets !== undefined || Array.isArray(value.warnings)) {
          return [{
            type: 'text',
            text: `Replay Kit validated: ${value.tool} (${value.provider || 'unknown'}/${value.model || 'unknown'})\n`
              + `Params: ${JSON.stringify(value.params, null, 2)}\n`
              + `Requires assets: ${Boolean(value.requiresAssets)}\n`
              + (value.warnings?.length ? `Warnings: ${value.warnings.join(', ')}` : 'Warnings: none'),
          }]
        }
        return [
          {
            type: 'text',
            text: `Replay Payload for [${value.revisionId}]:\n` +
              `Tool: ${value.tool} (${value.provider}/${value.model})\n` +
              `Parameters: ${JSON.stringify(value.params, null, 2)}\n` +
              `Notes: ${value.reproducibilityNotes}`,
          },
        ]
      },
    },
    async execute(args) {
      if (args.kit) return validateReplayKit(args.kit)
      if (!args.revisionId) return { ok: false, error: 'Pass revisionId or an imported kit.' }
      const entries = typeof deps.readHistory === 'function' ? await deps.readHistory() : await readHistory()
      if (args.format === 'kit') return buildReplayKit(args.revisionId, entries)
      return getReplayPayload(args.revisionId, entries)
    },
  })
}
