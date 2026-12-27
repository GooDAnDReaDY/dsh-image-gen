// @ts-check
// tools/workspace-save.js — save_image_to_workspace tool (#510).
// Content-addressed disk persistence with path containment and atomic write.

import { defineTool } from '@deepseek-ai/dsh-tools'
import { saveImageToWorkspace } from '../workspace-save.js'
import { toLosslessJson } from '../providers.js'

export function registerWorkspaceSaveTools(ctx, deps) {
  ctx.effect(() => {
    ctx.tools.register(
      defineTool({
        name: 'save_image_to_workspace',
        description:
          'Persist an image attachment directly to the session workspace disk using deterministic content-addressed naming (image-<digest-prefix>.<ext>). Ensures containment inside the workspace and atomic staged writes (#510).',
        parameters: {
          attachment_id: {
            type: 'string',
            description: 'The attachment ID (sha256:...) or local identifier of the generated image to persist.',
          },
          folder: {
            type: 'string',
            description: 'Optional subfolder within the workspace (e.g. "generated-images" or "assets/images"). Must stay inside the workspace.',
          },
        },
        output: {
          render: (_args, value) => [
            {
              type: 'text',
              text: value.summary || `Image saved to workspace: ${value.path || value.filename}`,
            },
          ],
          schema: {
            type: 'object',
            additionalProperties: true,
            properties: {
              path: { type: 'string' },
              filename: { type: 'string' },
              bytes: { type: 'integer' },
              digest: { type: 'string' },
              summary: { type: 'string' },
            },
          },
        },
        async execute(args, exec) {
          const attachmentId = String(args.attachment_id || '').trim()
          if (!attachmentId) throw new Error('Missing required argument "attachment_id"')

          const sessionCwd = exec?.agent?.session?.header?.cwd || process.cwd()
          let imgBytes = null
          let mediaType = 'image/png'

          const isShaAttachment = /^sha256:[0-9a-f]{64}$/i.test(attachmentId)

          // 1. Try canonical DSH AttachmentStore API first, then legacy helpers.
          if (ctx?.attachments) {
            try {
              if (isShaAttachment && typeof ctx.attachments.readImage === 'function') {
                const stored = await ctx.attachments.readImage({
                  attachmentId,
                  mediaType: 'image/png',
                  bytes: 0,
                  width: 0,
                  height: 0,
                })
                if (stored && stored.data) {
                  imgBytes = Buffer.isBuffer(stored.data) ? stored.data : Buffer.from(stored.data)
                  mediaType = stored.ref?.mediaType || stored.mediaType || mediaType
                }
              }
              if (!imgBytes && typeof ctx.attachments.get === 'function') {
                const att = await ctx.attachments.get(attachmentId)
                if (att && att.data) {
                  imgBytes = att.data
                  mediaType = att.mediaType || mediaType
                }
              }
              if (!imgBytes && typeof ctx.attachments.read === 'function') {
                const att = await ctx.attachments.read(attachmentId)
                if (att && att.data) {
                  imgBytes = att.data
                  mediaType = att.mediaType || mediaType
                }
              }
            } catch (_err) { if (_err) { /* best-effort */ }
              // fall through to image resolve
            }
          }

          // 2. Fallback: resolve attachment/path/URL through the shared resolver.
          if (!imgBytes && typeof deps?.resolveSource === 'function') {
            try {
              const res = await deps.resolveSource(ctx, exec, attachmentId)
              if (res && res.bytes) {
                imgBytes = res.bytes
                mediaType = res.mediaType || mediaType
              }
            } catch (err) {
              ctx?.logger?.debug?.('[dsh-image-gen] resolveSource failed for workspace export', err?.message || err)
            }
          }

          if (!imgBytes && deps?.resolveImageSafe) {
            try {
              const res = await deps.resolveImageSafe(ctx, attachmentId, { cwd: sessionCwd })
              if (res && res.bytes) {
                imgBytes = res.bytes
                mediaType = res.mediaType || mediaType
              }
            } catch (_err) { if (_err) { /* best-effort */ }
              // fallback
            }
          }

          if (!imgBytes) {
            throw new Error(`Could not retrieve image bytes for attachment ID: ${attachmentId}`)
          }

          const saved = await saveImageToWorkspace({
            workspaceRoot: sessionCwd,
            folder: args.folder,
            attachmentId,
            mediaType,
            bytes: Buffer.isBuffer(imgBytes) ? imgBytes : Buffer.from(imgBytes),
          })

          const summary = `Image successfully exported to workspace: \`${saved.path}\` (${saved.filename}, ${saved.bytes} bytes).`

          return toLosslessJson({
            path: saved.path,
            filename: saved.filename,
            bytes: saved.bytes,
            digest: saved.digest,
            summary,
          })
        },
      }),
    )
  }, 'dsh-image-gen: tool save_image_to_workspace')
}
