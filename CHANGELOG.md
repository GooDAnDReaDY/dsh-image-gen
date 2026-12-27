## 0.12.52 (2026-12-27)

### Compatibility
- DSH `0.4.0-rc.1`: `engines.dsh` and DSH `@deepseek-ai/dsh-*` peer ranges extended with `>=0.4.0-rc.1 <0.5.0-0` while preserving 0.2/0.3 support (#693).
- Verified DSH 0.4 runtime/UI contracts and added semver regression coverage.

## 0.12.51 (2026-12-25)

### Added
- **In-Card Visual Annotation Editor (#680)**: InpaintCanvas adds Box and Arrow tools alongside brush/eraser; annotations are numbered, normalized to 0..1, clipped/validated, included in undo/clear/invert snapshots, and sent as structured JSON alongside the mask in the typed `edit_image` instruction. Added EN/ZH `inpaint.box`, `inpaint.arrow` and created `dsh-russian-lang` issue #724; bundle remains inside the 80% budget.
- **Semantic + Visual Vault Search (#681)**: new `lib/vault-search.js` scores vault prompts/providers/models/styles/aspects with stopwords and synonym concepts, adds 64-bit perceptual dHash similarity (`GET /dsh-image-gen/vault?similarTo=...`), strips path-like fields from responses, rejects symlink escapes via realpath containment, and adds the Vault "Find similar" control with EN/ZH `vault.findSimilar`/`vault.similarResults`.
- **Replay & Provenance Kit (#682)**: `get_image_replay_payload` accepts `format: 'kit'` (portable `dsh-image-gen/replay-kit` v1 manifest with sanitized params/lineage and asset hashes) and `kit` input for validation/normalization with plugin-version drift and asset-hash warnings; no new tools or tool-count changes.

### Fixed
- **`save_image_to_workspace` canonical attachment API (#683)**: reads `sha256:` attachments via `ctx.attachments.readImage` (current DSH AttachmentStore) and falls back to `deps.resolveSource`; legacy `get`/`read` helpers remain only as compatibility fallback.
- **Config GET side effect (#684)**: `GET /dsh-image-gen/config` no longer clears provider cooldowns; only a successful PUT config save resets cooldown state (#541).
- **Cache identity across fallback and autopilot reseed (#685)**: `generate_image` now writes cache/history entries with the original request-identity cache key, so fallback providers and reseeded quality retries are served from cache on the next identical request while history still records the actual provider/model/seed.
- **History and lineage path sanitization (#686)**: shared `stripPathFields` removes local path/root/dir fields and host-path `reference_image` values from `/history`, `/lineage` and vault responses.
- **Zero-cost provider budget reservation (#687)**: removed the `|| 0.02` per-attempt floor that falsely reserved budget for local/subscription providers priced at $0.
- **Replay kit path-like prompt round-trip (#688)**: exported kits sanitize path-like prompts in top-level and lineage nodes so `validateReplayKit` accepts the plugin's own exports without leaking host paths.
- **DSH slot translator compatibility (#692)**: `resolveTranslator` wraps DSH `t(key, params)` and no longer forwards fallback strings as interpolation params, fixing the Image Studio/Vault ErrorBoundary crash on `{n} items`/queue placeholders.
- **Package size gate (#689)** and **dependency audit (#659)**: visual verification PNG optimized and `semver` override raised to `>=7.8.6` (lockfile updated); `npm run check:self` passes and `npm audit --omit=dev` reports 0 vulnerabilities.
- **Documentation truth (#690)**: removed duplicate CHANGELOG heading and documented 0.12.51 features, API usage, compatibility and verification in EN/RU/ZH docs.

## 0.12.50 (2026-12-23)

### Added
- Vendored internal dsh-plugin-kit 0.2.1 into lib/kit/ (no runtime package dependency).
- Standard files and scripts/dsh-plugin-check.mjs; npm run check:self.
- **Quality Autopilot (#672)**: `executeWithQualityGate` now uses bounded defect-aware retry strategies — reseed on `blank_or_solid_frame`/`corrupt_buffer`, same-seed corrective prompt (`crisp focus, clean details, high quality, no artifacts`) on `low_score`/`vision_rejected` — keeps the best-scoring attempt when all attempts are exhausted, preserves `exhausted`/`budgetExceeded` flags, and records `attemptsLog`, `bestAttempt`, `bestScore`, `threshold`, and `autopilot` in `qualityReport`. `generate_image` accepts optional `quality_min_score` (0–1; default 0.5) and appends a compact Quality Autopilot summary when retries occur. History entries persist `latencyMs`, `qualityScore`, `qualityPassed`, `qualityAttempts`, and `qualityRerolls`.
- **Adaptive Router 2.0 (#673)**: new `lib/adaptive-router.js` classifies provider failures (`rate_limit`, `timeout`, `server_error`, `auth`, `quota`, `network`, `policy`, `invalid_request`, `aborted`, `other`), stores sanitized failure events in `$DSH_HOME/dsh-image-gen/router-health.json` via locked atomic 0600 writes (best-effort, bounded), and aggregates history + failures + cooldowns into provider/model health. `resolveOptimalProvider({ health })` skips cooling/circuit-open candidates when healthy alternatives exist, applies health score adjustments with a 3-sample guard, preserves `semanticRouting` overrides and unchanged no-health behavior, and returns `adaptive` metadata + reasoning. `executeWithFallback` records failure telemetry and expands consecutive-failure cooldowns (429/quota 60s, 5xx/timeout 30s, network 15s, capped 5m).
- **Diagnostics routing health (#673)**: protected `GET /dsh-image-gen/diagnostics/health` returns the local health snapshot (`ok`, `generatedAt`, `windowMs`, `providers`, `models`, `summary`) with `isTrustedLocalRequest` + session rejection and `Cache-Control: no-store`. Diagnostics tab gains an explicit 🧭 Routing health button and compact provider status/latency/failure/cooldown view; no request runs on mount. Added EN/ZH `diagnostics.health` key and created the corresponding `dsh-russian-lang` translation issue.

### Fixed
- **Updater profile fallback honors DSH_HOME (#674)**: `lib/updater.js` now resolves the default profile directory from `$DSH_HOME/profiles/web` (with `DSH_PROFILE_DIR` still taking precedence) instead of always falling back to `~/.dsh/profiles/web`; reported by mechanical preflight for the 0.12.50 block.

### Changed
- **Settings hints**: several long settings hints were shortened while preserving meaning to keep `lib/client.js` within the 80% bundle budget (`209,476` bytes ≤ `209,715`).
- **Tests**: `test/quality-autopilot-672-673.test.mjs` covers autopilot policy/best-attempt/budget behavior, generation+history metrics, failure classification/journal/permissions, health aggregation, adaptive selection/override compatibility, protected diagnostics route, auto-route integration, and Diagnostics client wiring.

## 0.12.49 (2026-12-19)

- **DSH 0.3 Desktop Cookie (#667)**: write routes and updater accept loopback requests carrying the host-verified `dsh-desktop-session` cookie without Origin/Referer; legacy guards remain.

## 0.12.48 (2026-12-17)

### Security
- **SSRF Guard Hardening (#644)**: `assertSafeDownloadUrl` now rejects unspecified addresses (`0.0.0.0`, `::`), and `downloadProviderImage`/`resolveSource` resolve hostnames and block private/loopback/link-local/metadata answers; provider downloads follow redirects manually (max 3) with per-hop validation.
- **Download Timeout & Body Limits (#651)**: provider download timeout stays active through body streaming, oversized streaming bodies abort early, and stalled response bodies can no longer hang a tool call.
- **Design Export CWD Containment (#652)**: `/dsh-image-gen/design/export` only accepts workspace cwd values under `DSH_HOME` or a workspace root recorded in history; arbitrary absolute paths are rejected.
- **DSH Desktop Updater Origin (#649)**: updater POST accepts the loopback `dsh-app://app` origin used by DSH Desktop while forged/LAN origins stay rejected.

### Fixed
- **Image Route Query Contract (#645)**: `/dsh-image-gen/image` now accepts the `mt`/`b`/`w`/`h` query names generated by the client and `saveAttachmentSafe` (with legacy long-name fallback) and validates the media type allowlist.
- **Vault Deletion Integrity (#646)**: refused deletion no longer removes the history entry; workspace assets recorded with `workspaceRoot` can be deleted through the vault route.
- **Fallback & Non-FAL Provenance (#647)**: fallback and non-FAL providers now record the actual provider/model in results, history, sidecars, cache keys and cost estimates.
- **Batch Provider Call Limit (#648)**: `generate_image` batch `prompts` now honor `providerCallLimit` per paid provider call and cap a single batch at 100 prompts.
- **Approval Gate Aborted Signal (#650)**: an already-aborted signal no longer leaves a rejected gate in `activeApprovals`.
- **Storage Paths & Atomic Writes (#653)**: project profiles, inpaint staging and variant sessions honor `DSH_HOME` and use locked atomic 0600 writes.
- **Queue Single-Item Cancel (#654)**: cancelling one item no longer aborts other running items in the batch.
- **Live Progress Listeners (#655)**: abort listeners and purge timers are detached/unref'd on completion and abort.

### Added / Changed
- **Settings UI & Opt-In Toolsets (#656)**: the settings card now exposes `watermark`, `defaultAspectRatio`, `organizeBySession` and all eight opt-in toolset switches; `all` + opt-in flat or nested flags registers all 67 tools. Legacy unused `grokKeyEnv`/`chatgptKeyEnv` keys were removed.
- **Documentation Truth (#657, #661)**: CHANGELOG structure, README.zh tool counts, README duplicate text, README Requirements sections, DESIGN settings/line/layout facts and functional Cyrillic decision records were synchronized.
- **Dead-Code Decisions (#658)**: documented/preserved the public `deleteImageFromWorkspace` helper and internal test hooks; removed unused credential config keys.

## 0.12.47 (2026-12-14)

- Fix: provider-level `MODEL_CAPABILITIES` связан с `CAPABILITY_REGISTRY` картой `MATRIX_REGISTRY_MODELS`; `test/model-matrix-consistency.test.mjs` проверяет существование строки реестра и покрытие ratios (#633).
- Fix: в реестр добавлены реальные модели из RATE_CARD: `black-forest-labs/flux-schnell`, `seedream-3.0`, generic custom `default`.
- Docs: DESIGN фиксирует связку matrix↔registry.

## 0.12.46 (2026-12-12)

- Compat: `engines.dsh` теперь покрывает предрелизы 0.3 явно (`>=0.2.1-rc.2 <0.4.0-0 || >=0.3.0-alpha.1 <0.4.0-0`). Прежний диапазон не включал `0.3.0-rc.1` по правилам semver для prerelease, из-за чего загрузчик dsh 0.3.0-rc.1 отсекал бандл (#641).

## 0.12.45 (2026-12-12)

- Compat: диапазоны совместимости с ядром расширены до `>=0.2.1-rc.2 <0.4.0-0`, пиры `@deepseek-ai/dsh-*` — `>=0.3.0-alpha.1 <0.4.0-0`. Проверено установкой в чистый профиль dsh 0.3.0-alpha.1.

## [0.12.44] - 2026-12-11

### Added
- **Queue Visibility & Control (#636)**: `GET /dsh-image-gen/queue` lists every batch with a progress summary, and `POST` supports `cancel`, `retry` and `process` (the latter runs with the registered-tool executor, so no item can be marked successful without a real tool run). Studio gains a collapsed Queue panel with progress, failed-item details and Process/Cancel/Retry controls, polling every 5 s only while open.
- **`productionize_image` (#637)**: one call produces a production set — responsive widths, PNG/WebP/JPEG variants, optional FAL AI upscale and BiRefNet background removal, atomic 0600 writes and a JSON manifest with source metadata, hashes and AI step costs. Implemented in `lib/tools/productionize.js`.

### Changed
- **Registry Counts**: the processing group gains one tool — `all` = 51 and `all` + opt-in toolsets = 67 (`minimal` stays 3). README (EN/RU/ZH), AGENTS, config schema, DESIGN and the count tests are synchronized.
- **Bundle**: `lib/client.js` is 206,247 bytes (78.7% of the Store limit) after the Queue panel; the 80% hard gate passes with 3,468 bytes of headroom.

## [0.12.43] - 2026-12-11

### Added
- **Auto Provider/Model Routing (#626)**: `Auto` is available in the composer provider pill, Studio and settings. The semantic router selects a provider/model from the live registry, and generation cards show `Auto → provider/model` with the routing rationale.
- **Provider Diagnostics Tab (#627)**: Settings → Diagnostics runs an explicit, on-demand check for all eight providers with per-provider state, latency and message; nothing is probed when the tab opens.
- **Budget Dashboard (#628)**: new `GET /dsh-image-gen/spend` returns today's spend, a zero-filled 7-day series, provider/model breakdowns and the most expensive recent generations (no local paths), behind the trusted-local/session gates. Settings → Budget shows totals, daily-limit progress and top spenders.
- **Gallery Search & Favorites (#629)**: prompt search, provider/model filters, recency sort, local favorites and one-click "Open in Studio" handoff.
- **Edit-Capable Model Registry (#630/#631/#632)**: the registry now includes FLUX Kontext dev, Ideogram V3, Qwen-Image, Seedream V4, GPT Image 1 and Gemini 2.5 Flash Image. `edit_image` routes instruction edits to FLUX Kontext and Gemini with model-aware payloads, the auto-router selects models by registry capabilities with alternatives and cost estimates, and `select_image_model` returns size/count-aware total costs.

### Changed
- **Client Bundle Budget (#569 follow-up)**: with owner approval the budget moved from 70% to 80% of the 262,144-byte Store limit (>20% headroom preserved) to ship the new surfaces; the Store limit remains the hard ceiling.
- **Documentation**: README (EN/RU/ZH) gained the Auto Routing, Diagnostics & Budget section; DESIGN.md documents the 0.12.43 block (R9).

## [0.12.42] - 2026-12-11

### Security
- **Reference URL Policy (#606)**: `resolveSource` now reuses the shared download guard — loopback/private-LAN/cloud-metadata targets are blocked by default, redirects (max 3) are followed manually and re-validated per hop, and private targets require the active local provider.
- **Read-Only Design Export (#605)**: `GET /design/export` no longer writes OpenDesign files; project export requires the write-gated POST path.

### Fixed
- **Bounded Provider Requests (#607)**: submit/poll/result/download/upload calls use per-phase timeouts; a hung gateway can no longer stall a turn.
- **Poll Reliability (#608)**: Replicate polling surfaces HTTP errors immediately, polling sleeps are abort-aware, and abort listeners no longer accumulate per iteration.
- **Cache Truth (#609)**: reads and writes share one key builder (model, loras, reference strength, watermark, size), cache writes are atomic (0600), and the L1 cache is bounded to 192 MB / 64 entries.
- **Single Rate Card (#610)**: estimates and spend resolve through `RATE_CARD`; Replicate/custom costs are model-aware instead of flat placeholders.
- **Honest Batches (#611)**: batch items succeed only when a registered tool actually ran; running items are cancellable; a missing executor fails explicitly.
- **Async Cancellation (#612)**: async tasks own an AbortController, cancellation stops provider polling, and timers/registry are disposed with the plugin.
- **ComfyUI Upload (#613)**: a failed source upload is fatal instead of silently switching workflows.
- **Settings Truth (#617)**: save/reset honor the `Promise<boolean>` contract, reset uses `unset`, and Overridden/Reset badges derive from the raw user layer.
- **Client Surfaces (#618)**: CSS is injected on apply and removed on dispose, Gallery receives a translator, locale access uses `bind(NS)`, and the updater waits the full 10-minute server window.
- **Accessibility & Cleanup (#619)**: modals expose dialog semantics, Escape and focus traps; previews, slider, canvas and provider pill are keyboard/aria reachable; dead code removed.
- **Deployment Docs (#620)**: `AGENTS.md` documents port 3080, the system-level unit and 401/404 acceptance instead of the foreign Vite server on 5173.

### Changed
- **Test Truth (#614–#616)**: smoke executes all 66 tools offline, batch tests call the real tool, server source-text assertions were replaced with behavior tests, test artifacts stay in temp directories, `eslint` is a local devDependency, and `DSH_HOME` is restored.
- **Documentation & Line Standard (#621)**: standalone dated 0.12.39 CHANGELOG section, README.zh registry parity, code-derived DESIGN status/counts/bundle, and an 800-line standard with tracked exceptions; network-address and URL-policy helpers were split out of `security.js`.

## [0.12.41] - 2026-12-11

### Security
- **Canvas Route Authorization (#598)**: `/dsh-image-gen/canvas/state` (GET/POST) and `/canvas/clear` (POST) now enforce the same connection-level authorization gates as the studio routes; writes additionally require a matching Origin. The canvas mirror accepts only bounded client ids and keeps at most 32 entries (12 h TTL).
- **Mapped-Address SSRF (#599)**: IPv4-mapped IPv6 literals — including the hexadecimal form WHATWG URL emits (`[::ffff:7f00:1]`) — are normalized to dotted IPv4 before loopback/private/cloud-metadata checks.
- **Gemini Base URL Policy (#600)**: `geminiBaseURL` now follows the same policy as other provider URLs (official Google domains, loopback/LAN, arbitrary relays only with `allowCustomBaseUrl`; metadata/link-local always blocked). The settings-service adapter applies the same validation as `PUT /config`.

### Fixed
- **Released-State Gates (#595)**: `pack-check` no longer exits early when the package version equals the latest tag — bundle budget, per-file Store limit and `npm pack` contents are always verified.
- **Legacy Toolset Idempotency (#597)**: `toolsets.modelMatrix`/`inspiration` no longer duplicate tools already registered by the design/creative groups, which previously aborted plugin load with `tool "..." is already registered`.
- **Fallback Integrity (#601)**: `{ok:false}` subscription results are treated as failed attempts; empty payloads throw instead of producing 0-byte "successful" artifacts; user aborts no longer cascade to another provider.
- **Plugin Manager Configure (#602)**: `plugins.row.config` registers under `@goodandready/dsh-image-gen#dsh-image-gen`, matching the host `rowConfigKey(bundle, rowId)` contract.
- **Image Card Actions (#603)**: card actions use `sessions.binding(sessionId)` (SessionListState has no `current`) and surface delivery errors in the card instead of a silent no-op.
- **Provider Identity (#604)**: UI provider ids map to server generator keys (`openai`→`custom`, `comfy`→`local`, `subscription`→`codex`) in the composer pill, studio and model matrix.

### Changed
- **npm Pack Test Portability (#596)**: the bundled-skill packaging test normalizes both npm 10/11 array output and npm 12 object output, keeping `npm test` green on the current npm.

## [0.12.40] - 2026-12-04

### Added
- Added GitHub Star + Issue CTA banner in `README.zh.md` (#589) and `⭐ Star on GitHub` (`settings.starRepo`) CTA link in SettingsCard footer bar (`src/client/90-settings-card.js`) (#591).

## [0.12.39] - 2026-12-01

- Fix(build): пустые `catch` в сгенерированном `lib/client.js` устранены — источники логируют через `console.debug`, а `scripts/build-client.mjs` нормализует пустые catch и `.catch(<param>=>{})` в бандле (preflight FAIL=0) (Fixes: #584).
- Fix(scripts): пустой `catch(e){}` в `scripts/publish-github.sh` теперь сообщает об ошибке разбора.
- Refactor: `lib/security.js` 822 → 738 строк, санитайзеры SVG/CSS вынесены в `lib/svg-sanitize.js`; `lib/providers.js` 815 → 796, lossless-JSON вынесен в `lib/providers/json-safe.js` (Fixes: #586).
- Chore: удалены мёртвые экспорты `getProviderCallState` и `getLiveProgressStats` вместе с test-only покрытием (Fixes: #585).
- Docs: кириллица в slug-регексе задокументирована как функциональные данные промпта, а не UI-локализация (Fixes: #587).

## [0.12.38] - 2026-11-17

### Fixed
- **Patch-Only Release Validator (#568)**: `pack-check` now mechanically enforces the documented patch-only rule — the package version must be exactly one patch increment above the highest published tag (or a clean minor-line start); larger jumps fail the build. The byte-identical `0.11.15`/`0.11.16` CHANGELOG duplicate was removed.
- **Source-Text Assertion Reduction (#570)**: duplicated locale-parity source assertions (#425) removed — the contract is enforced behaviorally by `build-client.mjs verifyLocales()` on every test run; remaining source-reading checks retargeted from the minified bundle format to the concatenated client sources, constituting the conscious minimum guarding browser-only contracts.

### Changed
- **Client Bundle Minification & Budget Gate (#569)**: the client bundle is now minified with esbuild at build time — `lib/client.js` shrank from ~250 KB to ~163 KB (62% of the DSH Store limit, restoring >30% headroom). `pack-check` enforces a hard bundle budget at 70% of the 262,144-byte Store limit. `esbuild` added as a `devDependency` (build-time only, not shipped). Source-contract tests moved to the concatenated sources via `test/_client-source.mjs`; the vm-execution test still loads the real minified bundle. Lazy per-feature chunking tracked as a separate research issue.

## [0.12.37] - 2026-11-16

### Fixed
- **Documentation Counts Synchronized with the Registry (#563)**: stale claims removed — `AGENTS.md` updated to the current version and the real registry counts (50 in `all`, 66 with opt-in toolsets, 3 in `minimal`); `register-tools.js` header and `config-schema` description corrected; README Overviews state the counts. New audit test derives the counts from the live registry and asserts every document (including `AGENTS.md` version vs `package.json`) stays in sync.
- **README.zh Restructured (#564)**: the Chinese README now carries the current version header, a complete 50-tool registry placed before the License section, and security/installation sections aligned with the English and Russian READMEs.
- **Version-Sync Gate (#565, regression #350)**: `pack-check` now fails when `package-lock.json` version drifts from `package.json`.
- **Smoke Hygiene (#567)**: `pack-check` fails on known smoke artifacts in the checkout root (`manifest.json`, `icons/`, `image-ac*.png`); the smoke suite writes into the system temp directory instead of the checkout.

### Added
- **Bundled Agent Skill Now Ships (#566, regression #164)**: `skills/image-generation/SKILL.md` is included in the npm package (`files`) and the public GitHub mirror (`EXTRA_ALLOW`) — the "Bundled official agent skill" claim is now true. Internal `docs/` remain excluded per the documentation boundary policy.

## [0.12.36] - 2026-11-16

### Fixed
- **Async Task Eviction Safety (#558)**: the async task registry no longer evicts the oldest entry when it is still queued/processing — only terminal tasks are evicted; a registry full of live tasks rejects creation with a descriptive error instead of orphaning a running task.
- **Vault Deletion Containment (#559)**: default deletion roots narrowed to `DSH_HOME` + session cwd; `/dsh-image-gen/design/export` resolves workspace-relative references only against an explicit `cwd` parameter (never the server process CWD); hardcoded user home path replaced with `os.homedir()`.
- **Design Export SVG Passthrough (#562)**: SVG markup forwarded to Figma/Penpot clipboard payloads is hardened — `<script>` blocks, event-handler attributes, `<foreignObject>` and script-style URIs are stripped.

### Security
- **Provider Download Policy (#560)**: all provider-returned image download URLs are now validated before fetching (http/https only, no embedded credentials, cloud metadata/link-local always blocked, private networks only for the local provider with explicit opt-in) with a 100 MB size cap — a compromised gateway can no longer point the harness at internal endpoints.
- **Data-URI Media Allowlist (#561)**: inline `data:` image sources accept only raster media types (png/jpeg/webp/gif); attacker-controlled `image/svg+xml` payloads with active content are rejected.
- **Centralized Markup Sanitization (#562)**: new `sanitizeCssIdentifier`/`sanitizeSvgMarkup` security helpers; image-matrix and model-matrix badges now use full XML escaping (previously partial), spritesheet CSS animation names are constrained to safe identifiers, and theme-pair snippet attributes are escaped with script-scheme neutralization.

## [0.12.35] - 2026-11-16

### Fixed
- **Cache Size Predicate (#553)**: history cache lookups compared `criteria.size !== criteria.size` (always false), so cache hits ignored the requested size; the predicate now compares against the entry, preventing wrong-size cache hits.
- **Batch Queue Persistence Integrity (#554, regressions #365/#338)**: `lib/batch-queue.js` now honors `DSH_HOME`, serializes every read-modify-write under an in-process queue + cross-process `withFileLock`, writes atomically with 0600 permissions, and `processBatchItems` implements a real bounded-concurrency worker pool. Mutating queue APIs are async; tool/route call sites updated.
- **Bounded SSE Sessions (#555)**: subscribing to an unknown `callId` no longer creates a permanent session entry — early subscribers are parked in a TTL-bounded map and absorbed on session start (#379 preserved); `activeSessions` are capped at 500 with a stale-session sweep; the SSE stream no longer sends `Access-Control-Allow-Origin: *`.
- **Studio Routes Trusted-Local Guard (#556)**: all 9 studio/workbench REST routes now enforce `isTrustedLocalRequest` as the first step (403 for untrusted clients), closing the defence-in-depth gap.
- **Canvas Route Registration (#557)**: replaced the non-existent `webServer.registerRoute` call with the canonical `ctx.webServer.register({ kind: 'exact', path, handler })` — canvas sync silently never registered in production; absence of the webServer service is now logged instead of silently ignored.

### Security
- **Studio Routes + SSE Hardening (#555, #556)**: trusted-local enforcement across the whole studio HTTP surface and removal of the wildcard CORS header from the SSE stream.

## [0.12.34] - 2026-11-16

### Fixed
- **Honest Vectorization Failure (#549, regression #399)**: `traceToSvg` no longer returns a synthetic solid rectangle as a successful vectorization when the input cannot be decoded; it throws `Failed to vectorize image` with the underlying reason instead.
- **Gemini API Key Header Hygiene (#550)**: removed the redundant `?key=` query parameter from the `generateContent` endpoint and the provider diagnostics probe; the Gemini key now travels exclusively in the `x-goog-api-key` header, preventing leakage into proxy/CDN logs and error traces.
- **Preserved Gemini Response MIME (#552)**: `ensureImageFormat` now receives `{ fallbackMime: responseMime }`; the previous bare-string third argument destructured away and silently relabelled JPEG/WebP responses as `image/png`, corrupting file extensions and sidecar metadata.

### Security
- **Bounded Design Export Body (#551, #313 class)**: `/dsh-image-gen/design/export` now reads POST bodies through `readBoundedRequestBody` (64 KiB limit, HTTP 413 `Payload Too Large`, socket destroyed on stream overflow) instead of unbounded body accumulation.

## [0.12.33] - 2026-11-16

### Fixed
- **Honest Expected-Elements Verification (#543)**: `inspect_image_quality` no longer claims "Verified presence of …" without an actual check. It now queries a vision tool when `expected_elements` is provided and returns a structured `elementVerification` result (`verified`, `method`, `present`, `verdict`); without a reachable vision service it honestly reports `verified: false`. Vision-reported missing elements fail the inspection.
- **Per-Turn Paid Provider-Call Loop Guard (#544)**: Added `trackProviderCall` counting each billable provider invocation per user turn. All fan-out tools (spritesheet frames, style/image/model matrix cells, theme-pair variants, e-commerce shots, responsive mockups, image-pack ratios) and 17 previously uncovered paid tools now participate in loop-guard protection. New `providerCallLimit` setting (default 24, 0 = off) in the Safety & Budget tab with full en/zh localization.
- **Offline Test Invariant & Injectable Fetch (#545)**: The approval-gate test no longer performs real HTTPS calls to `queue.fal.run`. Provider call sites across all tool modules resolve `deps.fetchImpl` first and only fall back to global `fetch`; `test/_setup.mjs` now installs a global offline guard that fails any non-loopback network request during tests.
- **Reference Integrity — No Local-Path Leaks (#546, regression #375)**: `resolveSource` now supports http(s) reference URLs with scheme validation, embedded-credential rejection, cloud-metadata/link-local blocking, a 50 MB size cap, and image signature verification. Unresolvable local paths in `face_reference`/`reference_image` fail with explicit guidance instead of silently leaking filesystem paths to providers; provider backends (FAL, Replicate, Custom/Midjourney, Seedream) only emit data URIs from bytes or validated http(s) URLs; the facial-identity prompt is only applied when the reference actually resolved.
- **ToolDispatcher Enforcement & Toolset Reactivity (#547, tail #384)**: `toolDispatcher` now routes through the wrapped `execute`, so `enabled: false` blocks recipe/dispatcher paths and live-progress wiring applies everywhere. `computeKey` includes the 8 opt-in toolset flags (`recipes`, `capabilities`, `profiles`, `staging`, `queue`, `variants`, `lineage`, `designExport`) so toggling them applies without a host restart.

### Security
- **Cloud-Metadata & Link-Local Guard for Reference URLs (#546)**: reference downloads reject AWS/GCP/Azure metadata endpoints and link-local addresses, embedded URL credentials, and non-http(s) schemes before any network request is issued.

## [0.12.32] - 2026-11-12

### Fixed
- **Canonical DSH Core Theme Tokens & Zero Color Fallbacks (#538)**: Replaced all non-existent `--dsw-alias-*` CSS variables across `src/client/*` with verified tokens from `@deepseek-ai/dsh-client-ui-theme` (`design-platform.css`) and removed all hardcoded `rgba(...)`, `rgb(...)`, and `#hex` color fallbacks.
- **Clean Checkout Root & Stray Tarball Guard (#539)**: Removed untracked `.tgz` archives from the repository root and added `scripts/pack-check.mjs` to `npm test` to block stray release tarballs inside the checkout tree.
- **DSH Store 262,144-Byte File Size Gate (#540)**: Added `scripts/pack-check.mjs` (`npm run pack:check`) to enforce the 256 KiB (`262,144` bytes) per-file DSH Store limit during `npm test` (`lib/client.js` at `250,237` bytes, `11,907` bytes headroom).
- **Provider Cooldown Reset on Settings Save (#541)**: Integrated `clearAllProviderCooldowns()` into `PUT /dsh-image-gen/config` (`lib/settings-route.js`) so updating provider settings, base URLs, or credentials immediately clears active provider cooldowns.

## [0.12.31] - 2026-11-11

### Added
- **Deep Technical Reverse Prompt (`deep_reverse_prompt`, #526)**: Dissects existing images into precise photographic camera optics (focal length, aperture, angle, depth of field), studio lighting setups, physical surface materials, color grade palettes, and typography directives across 3 depth tiers (`concise`, `standard`, `cinematic`). Added direct action button in Image Card.
- **E-Commerce Multi-Asset Photography Suite (`generate_ecommerce_pack`, #527)**: Synthesizes complete commercial 4-shot product packages (Catalog Hero on pure white, Lifestyle in-situ interior, Macro tactile texture, and 16:9 Marketing Banner with typography negative space) with unified budget metering and structured markdown reporting.

## [0.12.30] - 2026-11-11

### Added
- **ComfyUI PNG Workflow Metadata Extractor & Drag-and-Drop (#525)**: Added `extract_comfy_workflow` tool extracting embedded node graphs, prompts, checkpoints, and LoRAs from PNG `tEXt` and `iTXt` metadata chunks. Added visual drag-and-drop workflow import in Image Studio.
- **Provider Fallback Routing with Health-Aware Cooldown (#528)**: Added automatic cooldown tracking (60s on 429/503 HTTP responses) to prioritize healthy providers in fallback cascades. Enriched provenance metadata `_fallback` and visual fallback badge in Image Card.
- **LoRA & Checkpoint Weights Injection (#529)**: Added `loras` parameter to `generate_image` tool schema and provider payloads, dynamically injecting `LoraLoader` nodes into ComfyUI workflows and serializing LoRAs to FAL FLUX endpoints.

# Changelog

## 0.12.29

### Added
- **Privacy Mode with Keyboard Shortcut (`Alt+Shift+H`) (#524)**:
  - Added global Privacy Mode client state with local storage persistence (`dsh_image_gen_privacy_mode`).
  - Added discrete `PrivacyModeChip` in conversation session header utilities (`conversation.session.header.utilities`) and toggle switcher in the chat composer provider pill.
  - Bound `Alt+Shift+H` shortcut to instantly disguise/blur all image preview surfaces (`.ig-card-preview`, `.ig-progressive-wrap`, `.ig-draft-img`, `.ig-final-img`, `.ig-thumb`, `.ig-sidebar-thumb`, `.ig-matrix-img`, `.ig-vault-thumb`) with smooth hover-to-reveal transitions and privacy badges for public workspaces, screen-sharing, and streaming.
  - Complete English and Chinese localization parity for all privacy indicators.
- **Gemini Native Protocol Toggle (`googleNative`) & Custom BaseURL (#523)**:
  - Added `geminiBaseURL` and `googleNative` configuration options to the Gemini provider schema.
  - Supported standard Google `generateContent` REST endpoint routing for custom OpenAI/Gemini relays and gateway proxies (One-API, New API, LiteLLM) with automatic path resolution.
  - Added multi-format payload response parsing supporting standard Google `inlineData`, Vertex AI / Cloud predictions base64 format, and inline markdown data-URIs.
  - Added comprehensive test coverage for custom base URLs, auth headers, format transcoding, and descriptive error handling.

## 0.12.28

### Security
- **Fail-Closed Core Authorization for History Route (`/dsh-image-gen/history`) (#530)**: Added explicit core route rejection check (`getRouteRejectionStatus(req, { connection })`) preventing unauthenticated reads of prompt history, models, and attachment references from private LAN and Tailscale environments without authenticated DSH session credentials.
- **Fail-Closed Write Authorization for Updater Endpoint (`/api/dsh-image-gen/update`) (#531)**: Added `getRouteWriteRejectionStatus` to the updater endpoint, guarding against unauthorized remote triggers of package updates across local network topologies.
- **Supply-Chain Dependency Vulnerability Remediation (`zod`, `fast-uri`) (#533)**: Fixed development dependency lockfile vulnerabilities by enforcing `overrides` for `zod >=4.6.6` (addressing memory exhaustion advisory GHSA-mrhx-c7xc-m3w5) and `fast-uri >=3.1.9` (addressing GHSA-w74x-v6f9-j3xg), resulting in 0 vulnerabilities in `npm audit`.

### Fixed
- **Integration of Lifecycle, Batch Queue, and Inpaint Compositing Capabilities (#532)**:
  - Connected `clearAllApprovals` to the Cordis plugin lifecycle disposal event (`ctx.on('dispose', ...)`), ensuring pending user confirmation gates are cleanly rejected upon plugin reload.
  - Exposed and wired `processBatchItems` directly into the `manage_batch_queue` tool (`action: 'process'`) for deterministic concurrent queue execution.
  - Connected `compositeInpaintPatch` into `createStagingSession` for local pixel-level patch compositing.
  - Eliminated all heuristic dead-export warnings in preflight verification.

## 0.12.27

### Changed
- **Internal Export Cleanup & Preflight Heuristic Hardening (#521)**: Unexported module-internal storage constants in `lib/gallery-store.js` (`DB_NAME`, `DB_VERSION`, `STORE_NAME`, `TOMBSTONE_STORE`, `FAV_PROMPT_STORE`, `FAV_FOLDER_STORE`), watermark options in `lib/watermark.js` (`WATERMARK_OPTIONS`), loop guard default in `lib/loop-guard.js` (`DEFAULT_MAX_CONSECUTIVE_GENERATIONS`), and filename matching regex in `lib/workspace-save.js` (`GENERATED_IMAGE_NAME_REGEX`), keeping module internals encapsulated while preserving 100% public package API compatibility.
- **Test Simulation Utility Contract Annotations (#521)**: Added explicit `@internal` JSDoc annotations to test-only helpers (`clearAllApprovals` in `lib/approval-gate.js`, `processBatchItems` in `lib/batch-queue.js`, `compositeInpaintPatch` in `lib/inpaint-staging.js`) for clear architectural contracts and preflight heuristic compliance.

## 0.12.26

### Added
- **Composer Provider Button Visibility Setting in Settings Card (`showProviderPill`) (#519)**: Added an accessible, clearly named switch (`showProviderPill`) to the General tab in the Image Generation settings card (`FalSettingsCard`). Allows users to hide or show the chat composer toolbar provider/model switcher button directly through the UI without manual file edits. Persists across application restarts in both DSH Desktop and Web profiles while keeping generation, active provider, models, and gallery capabilities fully operational. Includes complete English and Chinese localization and unit test coverage.

## 0.12.25

### Fixed
- **Preflight Quota Hardening & Offline Dataset Chunking (`awesome-gpt-image-2`, `handraw-style`) (#517)**: Pre-compressed offline inspiration prompt datasets with gzip (`.json.gz`) and chunked the large GPT dataset into two sub-256KB parts (`part1` and `part2`), loaded transparently via native `zlib.gunzipSync` in `lib/inspiration-catalog.js`. Enforces that all published npm package files strictly satisfy the 256 KB preflight quota while preserving 100% of the 970+ curated prompt cases offline.
- **Watermark Parameter Wiring in Tool Schema and Provider Dispatch (#517)**: Fully exposed the `watermark` parameter (`default`, `off`, `on`) in the `generate_image` tool schema in `lib/tools/generation.js` and wired it into `makeProviders` options.
- **ComfyUI Multipart Error Sanitization (#517)**: Sanitized and truncated ComfyUI upload response errors in `lib/comfy-workflow-helpers.js` using `sanitizeErrorAndLogs`, preventing potential secret or internal path leakage into user-facing error messages.
- **Client Catch Hardening & Dead Code Cleanup (#517)**: Annotated silent `catch (_) {}` blocks in `src/client/150-image-studio.js` with explicit intent comments for localStorage quotas and chat input access fallbacks. Removed dead/unused imports from `lib/tools/workspace-save.js`. Rebuilt client bundle with 0 preflight FAILs and all 363 localization keys aligned.

## 0.12.24

### Added
- **Deterministic Content-Addressed Workspace Disk Export (`save_image_to_workspace`) (#510)**: Safely exports generated images directly to the session workspace disk with deterministic content-addressed naming (`image-<digest-prefix>.<ext>`) derived from sha256 attachment ID. Implements dual lexical and realpath containment checks defending against directory traversal and symlink escapes, staged atomic rename preventing half-written files, and idempotent overwriting. Includes safe deletion helper `deleteImageFromWorkspace` strictly guarded by filename regex, lstat regular file verification, and canonical path checks.
- **Watermark Policy Controller (`watermark: default | off | on`) (#509)**: Cross-provider visible watermark capability contract and parameter injection. Provides explicit control for supported cloud providers (Seedream, DashScope Qwen-Image, SenseNova, OpenAI-compatible relays) across generation and editing pipelines, configurable globally via `watermark` setting and per-tool invocations.
- **Native ComfyUI Image-to-Image Upload with LoadImage Subfolder Resolution (#511)**: Implements multipart image upload to ComfyUI `/upload/image` (`uploadSourceImageToComfyUI`) with subfolder tracking. Dynamically injects uploaded server-side image paths (`${subfolder}/${name}`) directly into ComfyUI `LoadImage` nodes and `{{image}}` workflow placeholders, unlocking robust local img2img and inpainting pipelines.
- **IndexedDB Workspace Gallery Store with Tags, Favorites, and Tombstones (`gallery_history`) (#508)**: Lightweight client persistence layer (`lib/gallery-store.js`) indexing generation metadata, seeds, tags, and favorites in IndexedDB while binary image data stays managed by DSH Attachment service. Integrates permanent tombstones (`gallery_tombstones`) ensuring user-deleted images are never resurrected when revisiting historical conversations.

## 0.12.23

### Added
- **5-Dimension Baoyu Style & Composition Prompt Assembler (`compose_baoyu_prompt`) (#505)**: Orthogonal visual design prompt synthesizer based on the battle-tested Baoyu framework. Deconstructs creative briefs across 5 independent axes: Composition Type (hero, split, metaphor, process, minimal, editorial), Color Palette (warm, cool, neon, earth, monochrome, pastel, brutalist, cyber, retro, luxury, duotone), Rendering Medium (flat-vector, 3d-clay, isometric, digital, watercolor, risograph, vintage-engraving), Text Layout (title-subtitle, single-word, multi-stat, none), and Mood Atmosphere (playful, calm, balanced). Generates rigorous Markdown specifications with strict hex/name rendering constraints and bracketed placeholder injection (`list_options: true` for taxonomy discovery).
- **Workbench Infinite Canvas State Inspection Tool (`canvas_state`) (#506)**: Model-facing tool providing real-time awareness of what shapes, generated images (with model and prompt provenance), hand-drawn strokes, and text annotations are currently placed on the image-gen workbench canvas, along with active user selection metrics. Backed by `CanvasMirror` singleton and HTTP receiver endpoints (`/dsh-image-gen/canvas/state`, `/dsh-image-gen/canvas/clear`).
- **Workbench Canvas Selection Screenshot Materialization Tool (`view_canvas`) (#507)**: Captures and materializes the current canvas selection as a durable DSH conversation image attachment (`saveAttachmentSafe`). Unlocks true sketch-to-image workflows and interactive multimodal reasoning on live workbench drawings and annotated crops.

## 0.12.22

### Added
- **Multi-Model Shootout Comparison Matrix Tool (`compare_models_matrix`) (#503)**: Concurrently benchmarks a single prompt across multiple providers and models (Google Imagen 3, FAL FLUX Dev, Replicate FLUX Schnell, Seedream 3.0, OpenAI DALL-E 3, etc.) using `asyncPool`. Features target settings adapters (`buildComparisonTargets`) that automatically adapt aspect ratios and parameters per model with `adjusted` tracking. Automatically composites successful model outputs into a unified Sharp contact sheet grid with model name badges and latency overlays, and outputs a formatted Markdown comparison table with duration, estimated cost, and asset links.
- **Bundled Offline Inspiration Prompt Catalog (`search_inspiration_prompts`) (#504)**: Curated offline database of 970+ production-tested artistic and photographic prompts from `awesome-gpt-image-2` and `handraw-style` collections. Zero token and network overhead. Features rich multi-attribute filtering by category, style tag, scene, keywords, and case ID, plus random creative sampling and taxonomy exploration (`list_categories: true`) with ready-to-use bracketed placeholder templates.

## 0.12.21

### Added
- **Quick Provider Switcher Pill in Chat Composer (`ProviderPill`) (#501)**: Mounted into official DSH slot `conversation.input.right`. Renders interactive provider status pill with active icon and dropdown menu for on-the-fly switching between FAL, Gemini, OpenAI, Replicate, Seedream, ComfyUI, and Subscription providers without opening Settings. Configurable via `showProviderPill` setting.
- **In-Card Regenerate with Prompt Edit Modal (`conversation-regenerate`) (#502)**: Direct `🔄 Regenerate…` action in chat cards opening an in-card overlay with full multi-line prompt editing, aspect ratio preservation, and New vs Same seed controls.

## 0.12.20

### Added
- **Interactive In-Chat A/B Comparison Slider (`ImageCompareSlider`) (#499)**: Touch- and mouse-friendly Before/After split comparison slider with draggable vertical divider handle and translucent badges. Seamlessly reveals original vs enhanced versions in chat cards for face restoration, inpainting, remix variations, and multi-version revisions.
- **Persistent Revision Switcher Carousel in Chat Cards (`ImageRevisionBar`) (#500)**: In-card revision history switcher with `< v1 / N >` navigation buttons, seed / timestamp metadata badges, and client-side `localStorage` caching (`dsh_image_gen_revisions:`) capped at 20 revisions across page reloads.

## 0.12.19

### Fixed
- **Tailscale Mesh Private LAN Trust (#493, upstream korverbot)**: Extended `isPrivateLanAddress()` in `lib/security.js` with RFC 6598 CGNAT subnet `100.64.0.0/10` (`100.64.0.0 - 100.127.255.255`), unblocking Vault, Settings, and Approval Gate routes when accessing DSH over Tailscale VPN networks.
- **FAL Custom Image Size 422 Rejection (#493, upstream devastrar)**: Added fallback mapping from `aspect_ratio` (`16:9`, `9:16`, `4:3`, `3:4`, `1:1`, etc.) to named FAL-recognized sizes (`landscape_16_9`, `portrait_16_9`, `square_hd`, etc.) when `size === 'custom'`.
- **Replicate Model Override & Aspect Ratio String (#493, upstream devastrar)**: Ensure per-call `args.model` and semantic router model selection cleanly override `cfg.replicateModel` in `lib/tools/generation.js`, and format aspect ratio into clean standard ratio strings (`16:9`, `1:1`, etc.) for Replicate predictions.

## 0.12.18

### Added
- **Seamless Tiling Texture and Repetitive Pattern Generator (`generate_seamless_texture`) (#468)**: Generates production-ready seamless repeating textures, architectural materials, game development surfaces, and web backgrounds. Implements Sharp-powered toroidal 50% coordinate wrapping (`shiftImageToroidal`), localized seam-cross edge boundary smoothing (`blendSeamCross`), 3x3 repetition grid preview rendering (`render3x3TiledPreview`), and ready-to-use CSS `background-repeat: repeat` styling snippets.

## 0.12.17

### Added
- **Vision-Driven Reverse Prompt Engineering & Style Recreation (`reverse_prompt_and_recreate`) (#465)**: Deconstructs visual aesthetics of any reference image (lighting profile, camera optics, color palette mood, artistic medium, and compositional layout) using Sharp-based perceptual statistics, synthesizes structured prompts with recommended negative prompts, and optionally renders immediate stylized recreations (`recreate: true`).
- **Localized Face and High-Frequency Detail Restoration (`restore_face_and_details`) (#467)**: Automated high-resolution restoration for facial features, eyes, and fine textures. Employs localized quadrant zone extraction, multi-stage unsharp masking with micro-contrast clarity modulation, and seamless feathered alpha edge blending to integrate enhanced patches into original canvases without visible seams.

## 0.12.16

### Added
- **ControlNet Structural Guidance (`generate_with_control`) (#463)**: Edge, depth, and pose-guided image generation using input control images. Includes Sharp-powered edge convolution with Laplacian filters, sketch thresholding, contrast/depth mapping, and pose bounding box normalization (`mode: "canny" | "depth" | "pose" | "sketch"`). Formats structured Markdown with control mode diagnostics and reference linkages.
- **Multi-Angle Turnaround Sheet Generator (`generate_turnaround_sheet`) (#464)**: Panoramic model sheet generation for 3D modeling, game development, and character/product asset pipelines. Synthesizes synchronized perspective sequences (`front`, `side`, `back`, `three_quarter`), automatically extracts individual camera views into cropped asset slices via Sharp, and generates a structured JSON model sheet manifest with aspect ratios and coordinate bounds.

## 0.12.15

### Added
- **Batch Image Variation Matrix & Unified Contact Sheet (`generate_image_matrix`) (#461)**: Parallel synthesis of 4 (2×2) or 9 (3×3) variations with deterministic seed exploration (`vary: "seed"`) or CFG guidance progression (`vary: "cfg"`). Automatically stitches variations into a Sharp-rendered Contact Sheet preview grid with individual tile badges, generates session manifest JSON, and presents instant seed-selection markdown table.
- **Smart Prompt-to-Model Semantic Router (`semanticRouter`, #462)**: Domain-specific prompt intent classifier (`classifyPromptIntent`) detecting typography/lettering, photorealism, vector icons, technical schematics/diagrams, and rapid draft intentions. Automated model/provider selection in `generate_image` via `model: "auto"` and `provider: "auto"`, with detailed routing reasoning and confidence diagnostics included in tool response.

## 0.12.14

### Added
- **Outpainting and Directional Canvas Expansion (`outpaint_image`) (#459)**: Intelligent canvas expansion across any directional borders (`top`, `bottom`, `left`, `right`) with Sharp-powered transparent composition, SVG outpaint mask generation, and seamless background continuation synthesis.
- **Async Image Generation Pipeline and Task Polling (`async_generate_image`) (#460)**: Non-blocking asynchronous task execution with immediate `task_id` dispatch (`wait: false`), in-memory background worker management, stage/progress tracking (`queued` -> `processing X%` -> `completed`), and exponential backoff polling guard.

## 0.12.13

### Added
- **In-Image Text Translation and Localization (`translate_image_text`) (#454)**: Grounding/OCR text area detection, dictionary and vision localization into RU, EN, and ZH, automatic background inpaint mask generation, and typography re-rendering with matching coordinates, color, and font metrics.
- **Wireframe-to-Design Asset Synthesis (`render_wireframe_asset`) (#455)**: Direct synthesis from UI sketches, whiteboard diagrams, and wireframes into finished design assets using curated design system presets (`modern_saas`, `dark_glassmorphism`, `brutalist`, `apple_minimal`) with calibrated layout fidelity.

## 0.12.12

### Added
- **Standalone Image Studio Workspace Panel in DSH Right Sidebar (`dsh-image-studio`, #452)**:
  - Registered native DSH right sidebar extension slot `sidebarRightTabs` and `sidebar.right.pane.tab` with icon 🎨 and identifier `dsh-image-studio` (with `betterSidebar` fallback).
  - Implemented `SidebarImageStudio` component with:
    - Prompt drafting with 8 quick style auto-completion chips (Photorealistic, Anime, Cyberpunk, Vector, 3D Render, Minimalist, Pixel Art, Watercolor).
    - Negative prompt input with quick exclusion tags (blurry, low quality, watermark, deformed).
    - Provider, dynamic model, aspect ratio (1:1, 16:9, 9:16, 4:3, 3:4, 21:9), and transparent background toggle controls.
    - Compact recent generation gallery grid with live selection.
    - Quick action bar: Copy file path (`copyPath`), Insert markdown snippet into chat (`insertChat`), download, and command generator.
    - Reactive configuration synchronization with server `/dsh-image-gen/config` and `/dsh-image-gen/vault`.
- **Session-Scoped Asset Cataloging & Semantic File Naming (`organizeBySession`, #453)**:
  - Added `organizeBySession: boolean` (default: `true`) configuration option.
  - Automatically isolates generated session files into dedicated directory `<sessionCwd>/assets/images/<sessionSlug>/` while preserving flat legacy path fallback.
  - Implemented `buildSemanticSlug(prompt, tool, index)` domain entity extractor filtering boilerplate stop words in English and Russian (e.g. `futuristic-hero-banner-cyberpunk-v1.png`).
  - Implemented robust `resolveSessionSlug(session)` and `resolveAssetOutputDir(options)`.
  - Maintained full backward compatibility with Asset Vault scanning and deletion across both flat and session-scoped directories.

## 0.12.11

### Added
- **Editable Draw.io / diagrams.net & Interactive Vector Diagrams (`generate_drawio_diagram`, #451)**:
  - Generates valid XML format `mxfile` / `mxGraphModel` (`application/vnd.jgraph.mxfile` / `.drawio`) fully editable in diagrams.net and Draw.io.
  - Supports standard shape libraries: rounded rectangles, sharp boxes, ellipses/circles, decision diamonds, storage/database cylinders, cloud services, UML actors/users, hexagons, parallelograms, and process steps.
  - Implements 5 curated themes: `light`, `dark`, `blueprint`, `corporate`, `nord` with harmonious palettes, strokes, and background styling.
  - Implements automatic topological layout engine (`horizontal`, `vertical`, `grid`, `tree`) with level-based coordinate assignment and collision prevention.
  - Generates standalone, responsive vector SVG preview alongside `.drawio` file for instant rendering in chat cards and right-sidebar canvas.
  - Integrated design clipboard exports (Figma HTML snippet, Penpot SVG snippet, CSS background Data-URL) and direct push into OpenDesign projects.
  - Registered toolview in DSH UI client and wired into the `design` toolset profile (profile `all` now has 31 tools).

### Fixed
- **Duplicate Issue #477 Closed**: Formally verified and closed duplicate issue #477 regarding DSH Desktop `dsh-app://app/` scheme support already resolved in v0.12.9 (#478).

## 0.12.8

### Added
- **Interactive Generation Approval Gate (#450)**: Added interactive approval gate protecting against unintended or autonomous billable generation calls.
  - Added `requireApproval: boolean` (default: `false`) and `approvalTimeoutSec: number` (default: `120`, range: 5-600) to config schema and UI settings card under the `safety` tab.
  - When `requireApproval === true`, `generate_image` calculates preliminary task plan (prompt, provider, model, size, aspect ratio, image count, and estimated cost in USD) before calling billable APIs.
  - Renders interactive `FalApprovalCard` in chat toolview with `[🚀 Confirm Generation]` and `[✏️ Modify / Cancel]` actions.
  - Integrated HTTP coordination endpoint `/dsh-image-gen/approval` supporting `approve` and `reject` actions with full local host security validation.
  - Supported `approved: boolean` parameter to explicitly bypass approval gate when user confirmation is already established.
  - Added fail-fast error for non-interactive execution sessions and automated timeout with complete rollback and zero spend leakage.
  - 100% bilingual dictionary parity across English and Chinese locale fragments.

## 0.12.7

### Security
- **Enforce Session Authentication on Internal Routes (#474)**: Protect all internal HTTP endpoints (`/dsh-image-gen/config`, `/dsh-image-gen/vault`, `/dsh-image-gen/status`, `/dsh-image-gen/image`, `/dsh-image-gen/diagnostics/test`, `/dsh-image-gen/history`, `/dsh-image-gen/recipes`, `/dsh-image-gen/comfy/templates`, `/dsh-image-gen/capabilities`, `/dsh-image-gen/profiles`, `/dsh-image-gen/staging`, `/dsh-image-gen/queue`, `/dsh-image-gen/variants`, `/dsh-image-gen/lineage`, `/dsh-image-gen/offload`, `/dsh-image-gen/design/export`) via `ctx.connection?.requestRejection(req)`. Unauthenticated LAN requests and requests with unknown/missing remote addresses fail closed with 401/403.
- **CSRF Protection on Mutating Routes (#474)**: Implement `getRouteWriteRejectionStatus` to reject cross-site mutating requests (POST, PUT, DELETE) by validating `Sec-Fetch-Site`, `Origin`, and `Referer` headers.
- **SSRF Prevention & Base URL Restriction (#474)**: Enforce strict URL format validation (blocking credentials in URLs and cloud metadata endpoints such as 169.254.169.254) and allowlist check for provider endpoints (`baseURL`, `seedreamBaseURL`, `customBaseURL`, `localBaseURL`). Added explicit administrator toggle `allowCustomBaseUrl` (default `false`) required to point providers at custom or third-party gateways.
- **Thin Host Architectural Refactor (#216, #474)**: Extracted studio and workbench REST endpoints into modular `lib/studio-routes.js`, keeping `lib/index.js` thin and maintainable at ~560 lines (strictly <800 lines).

## 0.12.2

### Fixed
- **Live Settings Adoption & Volatile Updates (#448)**: Corrected `readServedConfig` to accept settings descriptors where `row.status` is undefined or `'ready'`. Restores dynamic adoption of settings card updates and `loader/volatile-update` without requiring process restart.
- **Strict Output Directory Containment Across All Tools (#448)**: Replaced unconstrained `path.resolve` with `resolveInside` across 13 tool output sites (`character-sheet`, `ui-asset`, `vision-ocr`, `diagram`, `style-matrix`, `processing-basic`, `theme-pair`, `pattern`, `spritesheet`, `processing-advanced`). Enforces lexical and symlink containment within session cwd regardless of configured `outputDir`.
- **Loop Guard Reset on User Message Events (#448)**: Bound loop guard counter reset to canonical DSH `user/message` events, ensuring generation counter resets reliably on new user input turns.

## 0.12.1

### Added
- **OpenDesign, Figma & Penpot Integration (#446)**: Added `export_design_asset` tool and `/dsh-image-gen/design/export` endpoint. Formats generated visual assets into design-ready clipboard snippets (Figma HTML image tag, Penpot SVG wrapper, and CSS Data-URL). Pushes files directly into local OpenDesign daemon project directories (`.od/projects/<id>`). Added one-click `🎨 OpenDesign` export button inside Asset Vault inspector modal with full bilingual i18n support.

## 0.11.43

### Fixed
- **Client Fetch Timeout & Composite Abort Fallback (#444)**: Renamed internal helper to `fetchWithTimeout` (aliased to `fetchJson`) to accurately reflect raw `Response` return type. Added robust fallback abort listener for environments lacking `AbortSignal.any` when caller supplies a custom signal. Added 5 behavior tests with a mock server covering hung requests, caller aborts, and missing `AbortSignal.any`.

## 0.11.35

### Fixed
- **Volatile Box Unwrapping & Diagnostics Fallback (#415, #416, #417)**: Deeply unwrap nested Cosmokit/Schemastery Volatile boxes and function getters in `plainConfig`. Prevent diagnostic route `/dsh-image-gen/diagnostics/test` from silently falling back to `fal` when another provider is configured. Guarantee plain unwrapped configs across provider factories (`makeProviders`, `editImageDirect`, `varyImageDirect`, `testProviderConnection`).

## 0.11.34

### Fixed
- **Directory Traversal & Path Containment (#409, #410, #411, #412, #418, #420)**: Enforce workspace containment across all output directories (`saveAndAttachResult`, `generatePwaIconSuite`, `frontend`, `responsive`, `processing-advanced`) via unified `resolveInside()` with lexical and symlink ancestor validation. Restrict `deleteVaultEntry` to allowed system/workspace roots.

## 0.11.33

### Fixed
- **FAL Redux & Face Reference Schema Conformance (#375)**: Include mandatory `image_url` property in submission payloads for style reference (`fal-ai/flux/dev/redux`) and facial identity anchors on FAL platform, strictly conforming to the official FAL Redux API schema. Ensure fallback polling `statusUrl` uses effective `targetModel`.

## 0.11.32

### Fixed
- **Cache Identity with Effective Model & Source Bytes (#404)**: Include provider, effective model (`customModel`/`geminiModel`/`model`), and SHA-256 hashes of actual resolved image buffers (`sourceImage`, `maskImage`, `referenceImage`) in cache identity for disk cache, `cacheBySeed`, and `cacheByPrompt`. Enforce strict criteria matching in `findCached` and `findCachedByPrompt`, preventing stale cache hits after switching models or modifying source image content on disk.
- **Fail-Safe Spend Reservation Release on Failure Paths (#405)**: Wrap all paid processing and generation pipelines (`remove_background`, `upscale_image`, `blend_images`, `character-sheet`, `ui-asset`, `vision-ocr`, `diagram`, `style-matrix`, `theme-pair`, `generation`) in `try ... finally { if (!committed) reservation.release(); }`. Ensure active reservations never leak into memory (`getTotalActiveReservations() === 0`) upon provider exceptions, network timeouts, cancellation signals, or input validation errors.
- **JSX Expression Injection Prevention in SVG to TSX Export (#406)**: Escape curly braces `{` and `}` outside attribute values into safe XML/HTML entities (`&#123;` and `&#125;`) via `escapeJsxText` during SVG optimization in `optimizeSvgContent`. Prevent SVG text content containing JavaScript code or expressions from being executed during React component compilation and runtime rendering.

## 0.11.31

### Fixed
- **Quality Gate Budget Limit on Silent Retries (#353)**: Re-rolls in Quality Gate now verify and reserve daily budget before each generation retry (`rawGenerate`); if budget is exceeded on re-roll, the process halts without error and returns the initial attempt's image marked with `exhausted: true, budgetExceeded: true`.
- **Concurrent Spend Reservations & Atomic Accounting (#355)**: Implement active in-memory spend reservations (`reserveSpend` / `commit` / `release`) and serialized accounting to prevent double-spending across concurrent generation requests; write spend journal atomically via temporary sibling files and atomic rename.
- **Strict Google Gemini 3.1 Model & Clean ImageConfig (#364)**: Upgrade default Gemini model to `gemini-3.1-flash-image` (Nano Banana 2), seamlessly migrate legacy `imagen-*` and preview models, and purge undocumented schema fields (`imageQuality`, `imageStyle`) from `imageConfig` payload.
- **Provider Identity Capabilities & Model Validation (#375)**: Enforce strict identity anchor capability checks before network dispatch, rejecting FaceID/Reference requests on unsupported txt2img models (e.g. `fal-ai/flux/dev`) and local Automatic1111 backends, and validating required IP-Adapter/InstantID nodes in custom ComfyUI workflows.
- **Extended Contract Smoke Suite & Regression Coverage (#382)**: Expand test suite (`test/tools-execute-smoke-382.test.mjs`, `test/providers.test.mjs`, `test/anchor-face-identity-375.test.mjs`) with assertions for concurrent budget reservations, Quality Gate retry cutoff, Gemini payload schema conformance, and identity capability rejection.

## 0.11.30

### Fixed
- **SVG Sanitization & Script Neutralization (#374)**: Harden SVG content optimization against obfuscated script vectors by decoding HTML entities (e.g. `java&#x73;cript:`), sanitizing unquoted and malformed `href`/`xlink:href` attributes, and stripping SMIL animation tags (`<animate>`, `<set>`) that manipulate hyperlinks or target script execution.
- **Live Progress Listeners Preservation (#379)**: Retain existing subscribers in `createLiveProgressSession` when sessions are re-initialized, preventing loss of progress event handlers registered prior to generation dispatch.
- **Turn-Aware Loop Guard & Editing Tools Context (#370)**: Tie conversational turn detection directly to the latest user message (`role === 'user'`) in host session history to prevent assistant follow-ups from evading repetition limits. Forward execution context (`limit`, `prompt`, `exec`, `sessionId`) across all editing and transformation tools (`edit_image`, `upscale_image`, `remove_background`, etc.).
- **Strict History Cache Identity & Cache Provenance (#357)**: Enforce rigorous parameter matching (`format`, `aspectRatio`, `size`, `width`, `height`) during history cache lookups (`findCached`, `findCachedByPrompt`) to eliminate format mismatches and explicitly flag cached responses with `fromCache: true`.
- **Vision OCR Text Replacement & Canvas Dimensions (#360)**: Dynamically measure source image dimensions via Sharp metadata, support grounding lookups without mandatory source refs, resize and position text overlay SVG masks to exactly match inpaint buffer dimensions, and report truthful `replacedCount` (reporting 0 if compositing fails).
- **Strict Image Decoding & Error Propagation (#399)**: Eliminate fallback generation of synthetic PNGs, fake color palettes, and assumed MIME types upon image decoding failures in `blendImageBuffers`, `extractSampleColorsFromBuffer`, and `ensureImageFormat`, failing fast with truthful decode error exceptions.

## 0.11.29

### Fixed
- **Runtime Dependencies Contract (#398)**: Explicitly declare `sharp` (`^0.33.5 || ^0.35.0`) and `@deepseek-ai/dsh-atomic-write` (`^0.1.7-rc.2 || ^0.2.0-rc.1 || ^0.2.0-rc.2`) in `package.json` `dependencies`. Eliminate reliance on ambient or globally installed host modules.
- **Reproducible Clean Installation & Lockfile Synchronization (#397)**: Synchronize `package-lock.json` to guarantee seamless `npm ci` execution on fresh checkouts without `EUSAGE` discrepancies or missing peer dependency errors.
- **Project Agent Standards & Architectural Map (#400)**: Introduce canonical project-level `AGENTS.md` and `index.md` based on DEV root templates, specifying technical boundaries, offline test invariants, and deployment targets while keeping internal workflow documents strictly excluded from public product mirrors.

## 0.11.28

### Fixed
- **Source Archive Contract & Minimal Core Alignment (#383)**: Exclude internal documentation drafts (`docs/plans/`) from `git archive` while preserving canonical design contracts (`docs/design/DESIGN.md`) in release archives. Align minimal toolset profile declarations in documentation with active runtime tools (`generate_image`, `edit_image`, `inspect_image_quality`).
- **Honest Diagnostics States, Health Endpoints & Subscription Contract (#377)**: Overhaul provider diagnostic suite (`testProviderConnection`) to reject unconfigured/unknown providers with honest `unsupported` states and never return synthetic `ok: true` for offline hosts. Bind `/health` and model endpoint reachability checks for local ComfyUI/Automatic1111, and query live `subscriptionImages` cordis service instead of deprecated stubs without triggering billable requests or leaking secret tokens.
- **Face & Reference Identity Anchors Bytes Delivery (#375)**: Support `mode: 'face'` and `anchor_type: 'face'` in `set_style_anchor`, resolve facial reference bytes and weights (`faceReference`, `faceStrength`, `referenceImage`, `referenceStrength`) into generation pipelines, interpolate ComfyUI FaceID/IP-Adapter template placeholders, and forward reference payloads to FAL, Gemini, and Replicate while failing fast on unsupported backends prior to network dispatch.
- **Comprehensive Tool Execution Smoke & Runtime Regression Coverage (#382)**: Expand test coverage to execute real `.execute()` pipelines across all 30 registered tools within isolated test sandbox environments. Eliminate unhandled `TypeError` crashes upon omitted execution contexts or missing parameters, enforce fail-fast validation across design and vision tools, and verify live progress event stream flow.

## 0.11.27

### Fixed
- **Result Cards Structured Presentation & Relative URLs (#378)**: Deliver structured `presentationMeta` in rendered output blocks and enrich result card parsing (`readResult`) to extract image cards, style matrices, and theme pairs from Markdown links, relative URLs (`/dsh-image-gen/image/...`), and canonical attachments.
- **Honest Live Progress & ComfyUI Progressive Preview (#379)**: Connect real-time progress and draft preview frames from ComfyUI WebSocket events and FAL queue polling through a unified server-sent events (`/dsh-image-gen/live-events`) hub. Discontinue fabricated percentages during queue waits, support indeterminate progress states, and ensure proper stream teardown upon abort.
- **Inpaint UI Argument Alignment & Mask Intrinsic Dimensions (#380)**: Align inpaint client builder arguments (`image:` instead of `source_image:`), preserve intrinsic image dimensions on Canvas overlays without 768px downscale clamps, normalize opaque black-and-white canvas masks into alpha-transparent PNGs for OpenAI `/images/edits`, and auto-resize masks to match source dimensions before dispatching.

## 0.11.26

### Fixed
- **Pixel-Accurate Image Heuristics & Seam Analysis (#371)**: Decode raster images to uncompressed raw pixels via Sharp before computing Laplacian gradients, variance, edge wrap seam continuity, and visual diffs. Eliminates compression-ratio artifacts and accurately rejects corrupt/blank images.
- **Alpha-Aware Dominant Color Palette & WCAG Contrast (#372)**: Extract dominant colors, CSS gradients, and contrast ratios directly from decoded raw RGBA pixels. Transparent pixels are filtered out, colors are quantized into 16-level RGB bins, and harmonic shades are provided for monochrome images.
- **Geometric Vectorization & Context Shielding (#373)**: Replace raster base64 SVG container wrapping with a greedy 2D contour-tracing vectorizer producing clean `<path>` geometry across color, grayscale, and binary modes. Omits raw raster data from LLM context to prevent prompt poisoning.
- **Multi-Image Blending & Normalized Weights (#381)**: Require and validate at least two input images before any network requests. Compute mathematically exact weighted pixel composite references via Sharp and pass all normalized weights and image references in provider payloads.
- **Comprehensive PWA Icon Suite & Favicon ICO (#387)**: Generate real PNG icons across all standard sizes (16, 32, 48, 180, 192, 512 px) using Sharp `contain` mode, construct multi-resolution binary `favicon.ico` containers (16/32/48 px frames), and enforce 10% safe zone padding for maskable icons.

## 0.11.25

### Fixed
- **Style Preset Handling & Prompt Sanitation (#376)**: Prevent appending raw `", none"` suffix when style preset is unset or set to default/none. Extend `STYLE_PRESETS` with all curated artistic presets (`editorial`, `product-shot`, `isometric-3d`, `macro-photography`, etc.) and isolate provider-level `style` parameters from user prompts.
- **Batch History Race Condition (#365)**: Guard history reads, unshifts, prunes, and disk writes with process-level FIFO queue and cross-process file locks (`withFileLock` / `writeFileAtomic`). Prevents dropped history entries during concurrent multi-image generations and batch operations.
- **Image Container Format Integrity (#386)**: Detect true media type via magic byte inspection (`detectImageMediaType`) and transcode image containers using Sharp (`ensureImageFormat`) when provider outputs do not match requested format (e.g. converting PNG bytes to true WebP/JPEG containers).
- **Modern Gemini Imagen Model Protocol (#364)**: Update default Gemini model to `gemini-2.0-flash-exp-image-generation`, auto-migrate deprecated `imagen-*` model identifiers, merge quality and style parameters into structured `imageConfig` payload, and enable multimodal image source referencing.
- **Quality Gate Integrity & Redundant Retry Prevention (#353)**: Inspect raw image buffer bytes directly in quality gate checks instead of synthetic metadata. Eliminate false-negative rerolls and duplicate disk writes on valid images, ensuring single-pass artifact generation while properly tracking multi-attempt API costs in Budget Guard.

## 0.11.24

### Fixed
- **Settings Persistence Race Condition (#368)**: Defer mutating live in-memory config and notifying subscribers until settings persistence (`svc.replace` / `svc.update`) succeeds. Failed persist leaves live config and GET endpoints untouched.
- **Settings Reset & Field Deletion Contract (#367)**: Support explicit `resetFields` and `null` values in REST PUT endpoint and client scope delete handler. Correctly clears overrides and restores schema defaults instead of sending empty objects.
- **Client HTTP Fallback Error Handling (#366)**: Check `res.ok` and error payload in HTTP settings fallback. On failure, rollback optimistic snapshot, preserve dirty state, and surface error banner in SettingsCard.
- **Config & UI Field Synchronization (#369)**: Add `comfyWorkflowJson` with JSON graph validation, normalize string `fallbackProviders` to arrays, and align legacy alias fields with schema so all UI controls pass validation without rejection.
- **Reactive Tool Registration on Profile Changes (#384)**: Dynamically re-evaluate and re-register tools when `toolsetProfile` or `toolsets` changes via settings watch, disposing former registrations without requiring a server restart.

## 0.11.15

### Fixed
- **Peer gate on DSH 0.2.0-rc.1** (#58): DSH skips a profile bundle whose `peerDependencies` exclude the running version, so this plugin was absent from the profile with no error in the UI. Every `@deepseek-ai/dsh-*` peer now names both the 0.1.7-rc.2 and 0.2.0-rc.1 lines, because semver does not admit a prerelease of the next minor into a range that does not name it.

Notable changes to `@goodandready/dsh-image-gen`.

## 0.11.0

### Added
- **Fullscreen Image Studio & Navbar Slot (#158)**: Dedicated creative studio layout accessible via DSH sidebar/navigation panel and chat header utility chip. Features a 2-column workstation with parameter controls (prompt draft persistence, style presets, aspect ratios, model/provider selector, seed randomizer), live canvas with multi-image grid preview (`1x1`, `2x2`, `1x4`), quick Markdown/HTML snippet export, and bottom recent strip.
- **Centralized Asset Browser & Vault (#159)**: High-performance indexed local asset vault with backend API (`/dsh-image-gen/vault`). Supports deep text search in prompts, multi-criteria filtering by provider/model, aspect ratios, sorting by timestamp, infinite pagination, one-click re-roll with seed, insert into active chat, and atomic file/sidecar deletion.
- **Agent Skill Definition (#164)**: Bundled official agent skill `skills/image-generation/SKILL.md` declaring full frontmatter, tool decision matrix, structural prompt engineering formulas, aspect ratio guidelines, theme pair rules, and vision validation best practices.
- **Synchronized Dark & Light Theme Pair Generation (#189)**: New tool `generate_theme_pair` generating synchronized artwork paired for light and dark UI themes with automatic contrast tuning, sidecar JSON, and responsive `<picture>` / CSS code snippets. Interactive client preview `ThemePairView` with theme tabs and copyable HTML.
- **Arbitrary ComfyUI Workflow JSON Graphs (#157)**: Native support for custom ComfyUI Workflow API JSON in the `local` provider backend with recursive placeholder interpolation (`{{prompt}}`, `{{seed}}`, `{{width}}`, `{{height}}`, `{{steps}}`, `{{cfg}}`), schema validation, and automatic fallback graph construction.
- **Progressive Draft Preview Rendering (#147)**: Real-time draft preview manifestation in message cards with smooth cross-fade transitions and `prefers-reduced-motion` compliance.
- **Image Revision Chains & In-Card History (#148)**: Multi-version revision tracker in image cards (`◀ vX / Y ▶`) with seed badges and re-roll history navigation.

## 0.10.35

### Fixed
- **Dual Client Settings Compatibility for DSH 0.1.5-rc.3 and 0.1.6+ (#291, GitHub #3)**: Removed hard blocking dependency requirement on `configForms` or `settingsScope` in `exports.inject` (`src/client/130-inject.js`). Implemented dynamic universal scope adapter `createDynamicSettingsScope(ctx)` that seamlessly binds whichever settings service is provided by the DSH host (`lanSettings`, `configForms` on 0.1.6+ / 0.1.7+, or `settingsScope` on 0.1.5-rc.3), including asynchronous Cordis activation. Completely resolves "Failed to load plugins / web boot: 1 entry did not activate" crash on DSH `0.1.5-rc.3` (npm `latest`).

## 0.10.34

### Fixed
- **Tool Output Render Standardization (#275)**: Implemented callable `output.render(args, value)` across all registered tools via unified `renderToolOutput` helper in `lib/attachment-helper.js`. Adheres strictly to the DSH core 0.1.6-alpha.2 tool output specification, eliminating runtime crashes (`TypeError: userRender is not a function`) during tool result card rendering for `assemble_image_grid`, `export_asset_pack`, `remix_image`, and 18 other secondary tools. Added recursive regression test locking this contract across all 26 tools.

### Added
- **Interactive Mask Eraser & Inversion for Inpainting Canvas (#149)**: Expanded in-chat inpainting canvas controls (`src/client/105-inpaint-canvas.js`) with dedicated Eraser mode (`🧹 Eraser`) and one-click Mask Inversion (`🔄 Invert Mask`) with undo preservation, active button states, and English/Chinese localizations.

## 0.10.33

### Fixed
- **Style Matrix Tool Schema Compliance (#288, GitHub #2)**: Declared explicit `additionalProperties: true` on the nested `cells.items.properties.attachment` object schema in `lib/tools/style-matrix.js`. Resolves fatal DSH plugin tree loader failure (`schema.properties.cells.items.properties.attachment.additionalProperties must be explicitly true or false`) when mounting the plugin under strict schema validation environments.

## 0.10.32

### Added
- **Smart Provider Fallback Chain (#282)**: Automatic intelligent failover cascade (`fallbackRouter`). When primary provider encounters HTTP 429 rate limit, 5xx server failure, network timeout, or quota exhaustion, image generation automatically continues with the next eligible provider without aborting the turn or losing user prompts.
- **Character & Style Reference Anchor (#283)**: Session visual identity anchors via `set_style_anchor`. Locks visual characteristics (subject, outfit, palette, lighting, render medium) across subsequent generation calls, maintaining character and stylistic consistency throughout conversations.
- **Specialized UI Asset Generator (#284)**: Layout-aware asset generation via `generate_ui_asset`. Produces clean icons, badges, hero graphics, and stickers with strictly bounded negative space compositions (`isolated`, `centered`, `left_empty`, `right_empty`, `top_empty`, `bottom_empty`) and automatic alpha channel transparency support.
- **In-Chat Inpainting Canvas (#285)**: Direct canvas editing directly on message cards (`src/client/105-inpaint-canvas.js`). Users can brush mask regions and define inpainting boxes within the chat interface, enabling seamless local edits and prompt regenerations without modal disruptions.
- **Style Matrix Explorer & Blind Compare (#286)**: 2x2 visual benchmarking matrix via `generate_style_matrix`. Generates identical concepts across 4 diverse aesthetic presets simultaneously, complete with blind comparison mode and one-click style preset adoption.

## 0.10.31

### Security
- **Strict IP and domain validation against DNS rebinding (GitHub #1, Gitea #280)**: Replaced loose prefix matching in `isLoopback` and `isPrivateLan` (`lib/updater.js`, `lib/security.js`) with anchored regular expressions and strict 0..255 octet range checks. Explicitly blocks attacker domains such as `10.evil.com`, `127.0.0.1.evil.com`, `192.168.evil.com`, `10.0.0.1.nip.io`.
- **Request guards on read routes (#276, #277)**: Added `isTrustedLocalRequest` guard to `/dsh-image-gen/image`, `/dsh-fal-image-gen/image`, `/dsh-image-gen/diagnostics/test`, and `/dsh-image-gen/history`, rejecting cross-site fetches (`sec-fetch-site: cross-site`), spoofed hostnames, and external origin/referer requests with HTTP 403 Forbidden.
- **Server filesystem path masking in history API (#276)**: Stripped local absolute filesystem path (`path`) from the `/dsh-image-gen/history` JSON response to prevent directory structure disclosure.

## 0.10.30

### Fixed
- Settings no longer wait on the removed settingsScope service. The client uses configForms (#278).

## 0.10.29

### Fixed
- **Cancellation propagation across all secondary generation tools (#268)**: `edit_image`, `vary_image`, `remix_image`, `sketch_to_image`, `generate_seamless_pattern`, `generate_spritesheet`, and `generate_responsive_mockup` now forward `signal: exec?.signal` into provider jobs. Cancelling turn or aborting session immediately terminates in-flight remote HTTP requests and polling loops.
- **Provider API resilience & fallback timeouts (#269)**: `createGeminiGenerator` and `createSeedreamGenerator` now enforce a fallback timeout (`cfg.timeoutMs || 120000`) using `AbortSignal.timeout` and `AbortSignal.any`, preventing socket hangs when remote endpoints freeze.
- **Unified image edit and variation execution path (#270)**: `edit_image` and `vary_image` tools now route directly through `editImageDirect` and `varyImageDirect` in `lib/providers.js`, eliminating duplicated provider dispatch logic and ensuring integration tests test the exact production execution path.
- **Performance & memory optimization in image route (#273)**: Route `/dsh-image-gen/image` checks `Buffer.isBuffer(stored.data)` before allocating a new Buffer, eliminating redundant multi-megabyte buffer copies on high-resolution image serving.

### Refactored
- **Tool import cleanup (#272)**: Removed bulk unused provider imports from `processing-basic.js`, `processing-advanced.js`, `frontend.js`, and `inspect.js`.

### Documented
- **Pattern seam analysis pure helpers (#271)**: Documented `scoreEdgeWrap` and `tilePixels` in `docs/design/DESIGN.md` as designated QA and test verification algorithms for seamless repeat boundaries.

## 0.10.28

### Fixed
- **Settings reachable again on the plugin's own page**: the current DSH core
  (0.1.6-alpha.2) renders a plugin's configuration page only for entries registered
  in the plugin-list seat `plugins.item`. The card is now registered there
  (`id: 'dsh-image-gen'`, order 60, static label) and became view-aware: `summary`
  renders the one-line description and `page` renders the form bare and open instead
  of inside our card frame. The legacy `settings.plugin.item` seat stays as a
  fallback. Sources edited in `src/client`, `lib/client.js` rebuilt.

## 0.10.27

### Fixed
- **Settings reachable again**: the card registered into `settings.plugin.item`, a
  slot the current DSH core (0.1.6-alpha.2) no longer renders, so the plugin's
  settings were unreachable. The surface now registers into the Plugins page row
  seat `plugins.row.config`, keyed `@goodandready/dsh-image-gen#dsh-image-gen`
  (`rowConfigKey(package, rowId)`): the plugin's row gains a configure control whose
  page is the settings form (`view: 'page'`, without our card header — the host page
  draws the title, icon, crumb and padding) plus a one-line state for
  `view: 'summary'`. The legacy seat stays registered as a fallback for older cores.
- The docs test no longer requires `AGENTS.md` / `index.md`: commit `338219c`
  untracked them and added them to `.gitignore`, so the test now checks the design
  contract and the published README trio instead.

### Added
- This changelog.
