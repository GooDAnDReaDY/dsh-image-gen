// register-tools.js — orchestrates all image-gen tool registrations (#216, #337, #384).
// Supports 'minimal' (default: <= 3 core tools), 'all' (all 51 tools; 67 with opt-in toolsets), and 'custom' (toggled toolsets).
// Reactively updates tool registrations when toolsetProfile or toolsets change.

import { registerGenerationTools } from './tools/generation.js'
import { registerProcessingTools } from './tools/processing-basic.js'
import { registerProcessingAdvancedTools } from './tools/processing-advanced.js'
import { registerEditingTools } from './tools/editing.js'
import { registerInspectTools } from './tools/inspect.js'
import { registerFrontendTools } from './tools/frontend.js'
import { registerSketchTools } from './tools/sketch.js'
import { registerSpritesheetTools } from './tools/spritesheet.js'
import { registerPatternTools } from './tools/pattern.js'
import { registerResponsiveTools } from './tools/responsive.js'
import { registerAnchorTools } from './tools/anchor.js'
import { registerUiAssetTools } from './tools/ui-asset.js'
import { registerStyleMatrixTools } from './tools/style-matrix.js'
import { registerImageMatrixTools } from './tools/image-matrix.js'
import { registerModelMatrixTools } from './tools/model-matrix.js'
import { registerInspirationTools } from './tools/inspiration.js'
import { registerBaoyuComposeTools } from './tools/baoyu-compose.js'
import { registerCanvasTools } from './tools/canvas.js'
import { registerThemePairTools } from './tools/theme-pair.js'
import { registerCharacterSheetTools } from './tools/character-sheet.js'
import { registerVisionOcrTools } from './tools/vision-ocr.js'
import { registerDiagramTools } from './tools/diagram.js'
import { registerDrawioDiagramTools } from './tools/drawio-diagram.js'
import { registerTranslateImageTextTools } from './tools/translate-image-text.js'
import { registerOutpaintTools } from './tools/outpaint.js'
import { registerAsyncGenerationTools } from './tools/async-generation.js'
import { registerControlNetTools } from './tools/controlnet.js'
import { registerTurnaroundTools } from './tools/turnaround.js'
import { registerEcommercePackTools } from './tools/ecommerce-pack.js'
import { registerReversePromptTools } from './tools/reverse-prompt.js'
import { registerRestoreFaceTools } from './tools/restore-face.js'
import { registerWorkspaceSaveTools } from './tools/workspace-save.js'
import { registerTextureTools } from './tools/texture.js'
import { registerWireframeDesignTools } from './tools/wireframe-design.js'
import { registerRecipeTools } from './tools/recipes.js'
import { registerCapabilityTools } from './tools/capabilities.js'
import { registerProjectProfileTools } from './tools/project-profiles.js'
import { registerInpaintStagingTools } from './tools/inpaint-staging.js'
import { registerBatchQueueTools } from './tools/batch-queue.js'
import { registerVariantTools } from './tools/variant-selection.js'
import { registerLineageTools } from './tools/lineage.js'
import { registerDesignExportTools } from './tools/design-export.js'
import {
  createLiveProgressSession,
  publishLiveProgress,
  completeLiveProgress,
  abortLiveProgress,
} from './live-progress.js'

/**
 * Registers every image-gen tool on the host tools service according to toolsetProfile (#337, #384).
 *
 * @param {object} ctx cordis context
 * @param {object} deps shared runtime from apply()
 * @returns {object} { sync, dispose, getRegisteredNames }
 */
export function registerAllTools(ctx, deps) {
  let activeDisposers = []
  const registeredNames = new Set()

  const originalToolsRegister = ctx?.tools?.register ? ctx.tools.register.bind(ctx.tools) : null
    const toolMap = new Map()
  const toolDispatcher = async (name, params, exec) => {
    const fn = toolMap.get(name)
    if (!fn) throw new Error(`Tool "${name}" is not registered in current toolset profile`)
    return fn(params, exec)
  }

  const wrappedTools = originalToolsRegister ? Object.create(ctx.tools, {
    register: {
      value: (def) => {
        const originalExecute = def.execute
        const wrappedDef = {
          ...def,
          execute: async (args, exec) => {
            const currentCfg = typeof deps.live === 'function' ? deps.live() : (deps.config || {})
            if (currentCfg && currentCfg.enabled === false) {
              throw new Error('Image generation is disabled in settings (dsh-image-gen.enabled is false); enable it in Settings → Image generation.')
            }
            const safeArgs = args || {}
            const safeExec = exec || {}
            const callId = safeExec.callId || safeExec.rootCallId
            if (callId) {
              createLiveProgressSession(callId, { signal: safeExec.signal })
              safeExec.onProgress = (update) => publishLiveProgress(callId, update)
            }
            try {
              const res = await originalExecute(safeArgs, safeExec)
              if (callId) completeLiveProgress(callId)
              return res
            } catch (err) {
              if (callId) abortLiveProgress(callId, err.message)
              throw err
            }
          },
        }
        const res = originalToolsRegister(wrappedDef)
        registeredNames.add(def.name)
        // #547: the dispatcher must call the WRAPPED execute so enabled:false
        // enforcement and live-progress session wiring apply on every path
        toolMap.set(def.name, (p, e) => wrappedDef.execute(p, e))
        if (typeof res === 'function') {
          activeDisposers.push(res)
        } else {
          activeDisposers.push(() => {
            if (typeof ctx.tools?.unregister === 'function') {
              ctx.tools.unregister(def.name)
            } else if (typeof ctx.tools?.delete === 'function') {
              ctx.tools.delete(def.name)
            } else if (Array.isArray(ctx.tools?.list)) {
              const idx = ctx.tools.list.findIndex((t) => t.name === def.name)
              if (idx !== -1) ctx.tools.list.splice(idx, 1)
            }
          })
        }
        return res
      },
      writable: true,
      configurable: true,
    },
  }) : ctx?.tools

  const targetCtx = originalToolsRegister ? Object.create(ctx, {
    tools: { value: wrappedTools, writable: true, configurable: true }
  }) : ctx

  function doRegister(cfg) {
    const profile = cfg.toolsetProfile || 'minimal'
    const isAll = profile === 'all'
    const sets = cfg.toolsets || {}
    const optIn = (flatKey, ...nestedKeys) => Boolean(cfg[flatKey] || nestedKeys.some((key) => sets[key]))
    const design = isAll || Boolean(sets.design || cfg.toolsetDesign)
    const processing = isAll || Boolean(sets.processing || cfg.toolsetProcessing)
    const frontend = isAll || Boolean(sets.frontend || cfg.toolsetFrontend)
    const creative = isAll || Boolean(sets.creative || cfg.toolsetCreative)
    const recipes = optIn('toolsetRecipes', 'recipes')
    const capabilities = optIn('toolsetCapabilities', 'capabilities')
    const profiles = optIn('toolsetProfiles', 'profiles')
    const staging = optIn('toolsetStaging', 'staging')
    const queue = optIn('toolsetQueue', 'queue')
    const variants = optIn('toolsetVariants', 'variants')
    const lineage = optIn('toolsetLineage', 'lineage')
    const designExport = optIn('toolsetDesignExport', 'designExport', 'design_export')

    // 1. Core tools: generate_image, edit_image, inspect_image_quality (<= 3 tools in minimal)
    registerGenerationTools(targetCtx, deps, { coreOnly: !creative })
    registerEditingTools(targetCtx, deps, { coreOnly: !processing })
    registerInspectTools(targetCtx, deps, { coreOnly: !processing })

    // 2. Processing toolset
    if (processing) {
      registerProcessingTools(targetCtx, deps)
      registerProcessingAdvancedTools(targetCtx, deps)
      registerVisionOcrTools(targetCtx, deps)
      registerTranslateImageTextTools(targetCtx, deps)
      registerOutpaintTools(targetCtx, deps)
      registerAsyncGenerationTools(targetCtx, deps)
      registerControlNetTools(targetCtx, deps)
      registerRestoreFaceTools(targetCtx, deps)
      registerWorkspaceSaveTools(targetCtx, deps)
    }

    // 3. Design toolset
    if (design) {
      registerAnchorTools(targetCtx, deps)
      registerUiAssetTools(targetCtx, deps)
      registerStyleMatrixTools(targetCtx, deps)
      registerImageMatrixTools(targetCtx, deps)
      registerModelMatrixTools(targetCtx, deps)
      registerThemePairTools(targetCtx, deps)
      registerCharacterSheetTools(targetCtx, deps)
      registerDiagramTools(targetCtx, deps)
      registerDrawioDiagramTools(targetCtx, deps)
      registerWireframeDesignTools(targetCtx, deps)
      registerTurnaroundTools(targetCtx, deps)
      registerReversePromptTools(targetCtx, deps)
      registerEcommercePackTools(targetCtx, deps)
      registerTextureTools(targetCtx, deps)
      registerCanvasTools(targetCtx, deps)
    }

    // 4. Frontend toolset
    if (frontend) {
      registerFrontendTools(targetCtx, deps)
      registerResponsiveTools(targetCtx, deps)
    }

    // 5. Creative toolset & Recipes (#432, #433)
    if (creative) {
      registerSketchTools(targetCtx, deps)
      registerSpritesheetTools(targetCtx, deps)
      registerPatternTools(targetCtx, deps)
      registerInspirationTools(targetCtx, deps)
      registerBaoyuComposeTools(targetCtx, deps)
    }

    if (recipes) {
      registerRecipeTools(targetCtx, { ...deps, toolDispatcher })
    }
    if (capabilities) {
      registerCapabilityTools(targetCtx, deps)
    }
    if (profiles) {
      registerProjectProfileTools(targetCtx, deps)
    }
    if (staging) {
      registerInpaintStagingTools(targetCtx, deps)
    }
    if (queue) {
      registerBatchQueueTools(targetCtx, deps)
    }
    if (variants) {
      registerVariantTools(targetCtx, deps)
    }
    if (lineage) {
      registerLineageTools(targetCtx, deps)
    }
    if (designExport) {
      registerDesignExportTools(targetCtx, deps)
    }
    // #597: legacy opt-in flags may coexist with the design/creative groups
    // (e.g. a profile switched to "all" while old flags remain in settings).
    // Register them only when the group has not already registered the same
    // tools — dsh-tools throws on duplicate tool names and would abort apply().
    if (!design && Boolean(sets.modelMatrix || sets.model_matrix)) {
      registerModelMatrixTools(targetCtx, deps)
    }
    if (!creative && Boolean(sets.inspiration)) {
      registerInspirationTools(targetCtx, deps)
      registerBaoyuComposeTools(targetCtx, deps)
    }
  }

  function dispose() {
    for (const d of activeDisposers) {
      if (typeof d === 'function') {
        try { d() } catch (err) { if (err) { /* best-effort */ }
          // Disposer cleanup errors are safely ignored on tool rebuild
        }
      }
    }
    activeDisposers = []
    registeredNames.clear()
  }

  function computeKey(cfg) {
    const profile = cfg.toolsetProfile || 'minimal'
    const isAll = profile === 'all'
    const sets = cfg.toolsets || {}
    return JSON.stringify({
      profile,
      design: isAll || Boolean(sets.design || cfg.toolsetDesign),
      processing: isAll || Boolean(sets.processing || cfg.toolsetProcessing),
      frontend: isAll || Boolean(sets.frontend || cfg.toolsetFrontend),
      creative: isAll || Boolean(sets.creative || cfg.toolsetCreative),
      modelMatrix: Boolean(sets.modelMatrix || sets.model_matrix),
      inspiration: Boolean(sets.inspiration),
      baoyu: Boolean(sets.baoyu || sets.baoyuCompose),
      canvas: Boolean(sets.canvas || sets.workbench),
      // #547: opt-in toolset flags consumed by doRegister() must participate in
      // the recompute key so toggling them applies without a host restart
      recipes: Boolean(sets.recipes || cfg.toolsetRecipes),
      capabilities: Boolean(sets.capabilities || cfg.toolsetCapabilities),
      profiles: Boolean(sets.profiles || cfg.toolsetProfiles),
      staging: Boolean(sets.staging || cfg.toolsetStaging),
      queue: Boolean(sets.queue || cfg.toolsetQueue),
      variants: Boolean(sets.variants || cfg.toolsetVariants),
      lineage: Boolean(sets.lineage || cfg.toolsetLineage),
      designExport: Boolean(sets.designExport || sets.design_export || cfg.toolsetDesignExport),
    })
  }

  let currentKey = ''
  function sync() {
    const currentCfg = typeof deps.live === 'function' ? deps.live() : (deps.config || {})
    const key = computeKey(currentCfg)
    if (key === currentKey) return
    currentKey = key
    dispose()
    doRegister(currentCfg)
  }

  // Initial registration
  const initialCfg = typeof deps.live === 'function' ? deps.live() : (deps.config || {})
  currentKey = computeKey(initialCfg)
  doRegister(initialCfg)

  return {
    sync,
    dispose,
    getRegisteredNames: () => Array.from(registeredNames),
  }
}
