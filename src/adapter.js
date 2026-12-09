/**
 * The routing adapter.
 *
 * It registers one provider route (`router` by default) and answers that route
 * with whatever is registered elsewhere in the same host: `stream()` picks the
 * first live candidate from the route table and *forwards* the request into
 * `ctx.llm.stream()` under the candidate's own provider name. Nothing is
 * re-implemented here — each channel keeps its own authentication, protocol,
 * replay state and projections, which is exactly the failure mode an external
 * gateway (dsh-model combos, a magpie-style proxy) cannot avoid.
 *
 * Fallback is only legal before the consumer has seen any content: once a
 * `block-start` / text / reasoning / tool-call chunk has been yielded, switching
 * channels would splice two half answers together, so the failure is reported
 * instead and the channel goes into cooldown for the next call.
 *
 * @module adapter.js
 */

import { candidateKey, canonicalize, EFFORT_LABELS, sortEfforts, EFFORT_ORDER } from './store.js'

/** A failure that must not move on to the next channel (a cancelled request). */
const ABORT_CODES = new Set(['ABORTED', 'CANCELLED', 'CANCELED'])

/** Chunk types that mean the caller has already seen part of an answer. */
const VISIBLE_CHUNKS = new Set([
  'block-start',
  'text-delta',
  'reasoning-delta',
  'tool-call-delta',
  'block-end',
])

function failureOf(error) {
  if (error && typeof error === 'object') {
    return {
      code: typeof error.code === 'string' ? error.code : 'UPSTREAM_THROWN',
      message: typeof error.message === 'string' ? error.message : String(error),
    }
  }
  return { code: 'UPSTREAM_THROWN', message: String(error) }
}

function errorFinish(failure) {
  return { type: 'finish', reason: { kind: 'error', failure } }
}

function abortedFinish() {
  return { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'request aborted' } } }
}

/** @returns {boolean} true when the finish chunk reports a failure. */
function isFailureReason(reason) {
  return reason?.kind === 'error' || reason?.kind === 'aborted'
}

export class RouterAdapter {
  /**
   * @param {object} init - `{ ctx, store, logger }`.
   */
  constructor({ ctx, store, logger }) {
    this.ctx = ctx
    this.store = store
    this.logger = logger
    /** Resolved model metadata per `provider/model`, keyed for `metadataTtlMs`. */
    this.infoCache = new Map()
    /** Last dispatch attempts per canonical model, for the status surface. */
    this.lastDispatch = new Map()
    this.metadataTtlMs = 120000
  }

  /** @param {string} provider - this adapter's route name. */
  providerInfo(provider) {
    return { id: provider, name: this.store.options.displayName || '联合模型选择器' }
  }

  /** The host's default retry policy applies; channel fallback is done here. */
  providerRetryPolicy() {
    return undefined
  }

  /** Drop every cached resolve, e.g. after a channel plugin reloaded. */
  invalidate() {
    this.infoCache.clear()
    this.store.invalidate()
  }

  /**
   * The picker's catalog: one entry per canonical model.
   * @param {string} provider - this adapter's route name.
   */
  async listModels(provider) {
    const table = await this.store.table()
    const models = []
    for (const route of table.values()) {
      if (route.hidden) continue
      models.push({
        provider,
        id: route.id,
        name: route.name || route.id,
        ...route.description === undefined ? {} : { description: route.description },
      })
    }
    return models
  }

  /**
   * Resolve one canonical model into the metadata the request pipeline needs.
   *
   * The reasoning levels are the point of this plugin: they are the *union* of
   * the levels the candidate channels publish for the same model, so the user
   * sees one model with one coherent ladder instead of one provider's subset.
   *
   * @param {string} provider - this adapter's route name.
   * @param {string} model - canonical model id.
   * @param {AbortSignal} [signal] - optional cancellation.
   */
  async resolveModel(provider, model, signal) {
    const canonical = this.store.canonicalOf(model)
    const table = await this.store.table()
    const route = table.get(model) ?? table.get(canonical)
    const name = route?.name ?? model
    if (route === undefined) {
      return { provider, id: model, name }
    }
    const resolved = await Promise.all(this.store.activeChain(route)
      .filter(candidate => this.store.hasProvider(candidate.provider))
      .map(candidate => this.resolveCandidate(candidate, signal)))
    const live = resolved.filter(Boolean)
    const primary = live[0]
    const efforts = this.effortsFor(route, live)
    const contextWindow = route.contextWindow
      ?? primary?.context?.contextWindow
      ?? live.map(info => info?.context?.contextWindow).filter(Boolean).sort((a, b) => b - a)[0]
    const info = {
      provider,
      id: model,
      name,
      ...route.description === undefined ? {} : { description: route.description },
      ...contextWindow === undefined ? {} : { context: { contextWindow } },
      ...primary?.defaultMaxTokens === undefined ? {} : { defaultMaxTokens: primary.defaultMaxTokens },
      ...primary?.inputModalities === undefined ? {} : { inputModalities: primary.inputModalities },
      ...primary?.toolUpdate === undefined ? {} : { toolUpdate: primary.toolUpdate },
      ...primary?.systemPromptUpdate === undefined ? {} : { systemPromptUpdate: primary.systemPromptUpdate },
    }
    if (efforts.ids.length === 0) return info
    return {
      ...info,
      reasoning: {
        efforts: efforts.ids.map(id => ({
          id,
          name: EFFORT_LABELS[id] ?? id,
          ...efforts.descriptions[id] === undefined ? {} : { description: efforts.descriptions[id] },
        })),
        ...efforts.defaultEffort === undefined ? {} : { defaultEffort: efforts.defaultEffort },
      },
    }
  }

  /** The one-shot handle the runtime binds before dispatch. */
  async prepareCall(provider, model, signal) {
    const info = await this.resolveModel(provider, model, signal)
    return { model: info, stream: options => this.stream(options) }
  }

  /**
   * Dispatch one request through the route table.
   * @param {object} options - the host's `GenerateOptions` for this route.
   */
  async *stream(options) {
    const canonical = this.store.canonicalOf(options.model)
    const sessionId = typeof options.sessionId === 'string' ? options.sessionId : undefined
    const { route, candidates, cooling } = await this.store.candidates(canonical, sessionId)
    if (route === undefined) {
      yield errorFinish({
        code: 'UNKNOWN_ROUTE',
        message: `joint-model-picker: "${options.model}" is not in the route table (${this.store.files.routes})`,
      })
      return
    }
    if (candidates.length === 0) {
      const detail = cooling.length === 0
        ? 'no live channel advertises this model'
        : cooling.map(entry => `${entry.key} cooling ${Math.ceil((entry.retryAt - Date.now()) / 1000)}s`).join(', ')
      yield errorFinish({
        code: 'ROUTE_EXHAUSTED',
        message: `joint-model-picker: every channel for "${canonical}" is unavailable (${detail})`,
      })
      return
    }
    const attempts = []
    for (const candidate of candidates) {
      if (options.signal?.aborted) {
        yield abortedFinish()
        return
      }
      const plan = await this.planEffort(route, candidate, options.reasoningEffort, options.signal)
      if (plan.skip) {
        attempts.push({ key: candidate.key, code: 'EFFORT_UNSUPPORTED' })
        continue
      }
      const nested = this.nestedOptions(options, candidate, plan.effort)
      let visible = false
      let terminal
      try {
        for await (const chunk of this.ctx.llm.stream(nested)) {
          if (chunk?.type === 'finish') {
            terminal = chunk
            break
          }
          if (VISIBLE_CHUNKS.has(chunk?.type)) visible = true
          yield chunk
        }
      } catch (error) {
        const failure = failureOf(error)
        if (visible || ABORT_CODES.has(failure.code)) {
          this.store.markFailed(canonical, candidate.key, failure.code, sessionId)
          throw error
        }
        attempts.push({ key: candidate.key, ...failure })
        this.cooldown(canonical, candidate.key, failure.code, sessionId)
        continue
      }
      if (terminal === undefined) {
        if (visible) return
        attempts.push({ key: candidate.key, code: 'NO_FINISH', message: 'stream ended without a finish chunk' })
        this.cooldown(canonical, candidate.key, 'NO_FINISH', sessionId)
        continue
      }
      const reason = terminal.reason
      if (reason?.kind === 'aborted') {
        yield terminal
        return
      }
      if (reason?.kind === 'error' && visible) {
        // Half an answer is already on screen; report, cool the channel down and
        // let the next call start elsewhere.
        this.cooldown(canonical, candidate.key, reason.failure?.code ?? 'UPSTREAM_ERROR', sessionId)
        yield terminal
        return
      }
      if (reason?.kind === 'error') {
        const code = reason.failure?.code ?? 'UPSTREAM_ERROR'
        attempts.push({ key: candidate.key, code, message: reason.failure?.message })
        this.cooldown(canonical, candidate.key, code, sessionId)
        continue
      }
      this.store.markGood(canonical, candidate.key, sessionId)
      if (nested.__modelLadderHop > 1) {
        this.logger?.debug?.(`joint-model-picker: served ${canonical} via ${candidate.key}`)
      }
      this.lastDispatch.set(canonical, {
        at: Date.now(),
        key: candidate.key,
        attempts: attempts.length,
        skipped: attempts.map(entry => `${entry.key}:${entry.code}`),
      })
      yield terminal
      return
    }
    this.lastDispatch.set(canonical, {
      at: Date.now(),
      key: undefined,
      attempts: attempts.length,
      skipped: attempts.map(entry => `${entry.key}:${entry.code}`),
    })
    const summary = attempts.map(entry => `${entry.key} -> ${entry.code}`).join('; ')
    yield errorFinish({
      code: attempts.at(-1)?.code ?? 'ROUTE_EXHAUSTED',
      message: `joint-model-picker: every channel for "${canonical}" failed (${summary})`,
    })
  }

  /** Put one channel in cooldown and note it in the log at most once per call. */
  cooldown(canonical, key, code, sessionId) {
    const delayMs = this.store.markFailed(canonical, key, code, sessionId)
    this.logger?.debug?.(`joint-model-picker: ${key} failed (${code}); cooling ${Math.round(delayMs / 1000)}s`)
  }

  /** Build the options for one nested dispatch, with this channel's effort. */
  nestedOptions(options, candidate, effort) {
    const nested = { ...options, provider: candidate.provider, model: candidate.model }
    delete nested.__modelLadderHop
    nested.__modelLadderHop = (options.__modelLadderHop ?? 0) + 1
    if (effort === undefined) delete nested.reasoningEffort
    else nested.reasoningEffort = effort
    return nested
  }

  /**
   * Decide which concrete level one candidate should receive.
   *
   * A cold metadata cache is filled on demand: sending a level the channel does
   * not know would be rejected by the runtime's own validation
   * (`UNSUPPORTED_REASONING_EFFORT`), so the answer has to be real, not assumed.
   *
   * @returns {Promise<{skip: boolean, effort?: string}>}
   */
  async planEffort(route, candidate, requested, signal) {
    const policy = route.channelPolicy?.[candidate.key]
    // A pinned channel always runs at its own level; the caller's pick is
    // irrelevant, which is the point of pinning.
    if (policy?.pin !== undefined) return { skip: false, effort: policy.pin }
    // An alias rewrites the route-level name into this channel's vocabulary
    // before anything else looks at it: `low` becomes `light` here, so the
    // channel sees a level it actually knows.
    if (requested !== undefined && policy?.alias !== undefined && Object.hasOwn(policy.alias, requested)) {
      const mapped = policy.alias[requested]
      return { skip: false, effort: mapped === null || mapped === '' ? undefined : String(mapped) }
    }
    const explicit = route.efforts
    if (explicit !== undefined && requested !== undefined && Object.hasOwn(explicit, requested)) {
      const mapped = explicit[requested]
      return { skip: false, effort: mapped === null || mapped === '' ? undefined : String(mapped) }
    }
    // A channel may carry its own default level, used only when the call named
    // none: `channelEfforts` is a per-channel preference, never an override of
    // what the user actually picked.
    if (requested === undefined) {
      const preferred = route.channelEfforts?.[candidate.key]
      if (preferred === undefined || preferred === null || preferred === '') return { skip: false, effort: undefined }
      requested = String(preferred)
    }
    let supported = this.infoCache.get(candidate.key)?.value?.efforts
    if (supported === undefined) {
      const resolved = await this.resolveCandidate(candidate, signal)
      supported = resolved?.efforts
    }
    if (supported === undefined) return { skip: false, effort: undefined }
    if (supported.has(requested)) return { skip: false, effort: requested }
    if (this.store.options.effortMismatch === 'skip') return { skip: true }
    // 'drop': the channel runs at its own default rather than blocking the call.
    return { skip: false, effort: undefined }
  }

  /** Resolve one channel's metadata, cached. */
  async resolveCandidate(candidate, signal) {
    const cached = this.infoCache.get(candidate.key)
    if (cached !== undefined && Date.now() - cached.at < this.metadataTtlMs) return cached.value
    try {
      const info = await this.ctx.llm.resolveModelInfo(candidate.provider, candidate.model, signal)
      const value = {
        provider: candidate.provider,
        model: candidate.model,
        name: info.name,
        context: info.context,
        defaultMaxTokens: info.defaultMaxTokens,
        inputModalities: info.inputModalities,
        toolUpdate: info.toolUpdate,
        systemPromptUpdate: info.systemPromptUpdate,
        efforts: info.reasoning === undefined ? undefined : new Set(info.reasoning.efforts.map(effort => effort.id)),
        defaultEffort: info.reasoning?.defaultEffort,
        descriptions: Object.fromEntries((info.reasoning?.efforts ?? [])
          .filter(effort => typeof effort.description === 'string')
          .map(effort => [effort.id, effort.description])),
      }
      this.infoCache.set(candidate.key, { at: Date.now(), value })
      return value
    } catch (error) {
      this.logger?.debug?.(`joint-model-picker: cannot resolve ${candidate.key}: ${failureOf(error).message}`)
      return undefined
    }
  }

  /**
   * The reasoning ladder for one canonical model.
   *
   * `union` (default) publishes every level some channel accepts — the user
   * picks a model, not a channel, so the ladder must not shrink when the best
   * channel is momentarily cooling down. `primary` publishes the first live
   * channel's ladder; `intersection` publishes only levels every channel takes.
   *
   * Two per-route knobs then narrow the result, because a union across many
   * channels collects each channel's private vocabulary:
   *
   * - `channelPolicy[key].alias` declares how one channel's levels map onto the
   *   route's levels (`{ light: 'low' }`). A channel with an alias contributes
   *   only the levels that alias names, so `balanced/deep/light` stops dragging
   *   its own words into a `low/medium/high` ladder.
   * - `channelPolicy[key].pin` forces one level for that channel, which means it
   *   contributes nothing to the union at all.
   * - `publish` is the final whitelist: when set, only those levels are offered.
   */
  effortsFor(route, live) {
    const mode = this.store.options.effortMode
    const policy = route.channelPolicy ?? {}
    // A pinned channel accepts whatever the caller sends and runs at its own
    // level, so it has no say in what the route advertises.
    const contributing = live.filter(info => {
      if (info === undefined) return false
      return policy[`${info.provider}/${info.model}`]?.pin === undefined
    })
    const ladders = contributing.map(info => {
      const alias = policy[`${info.provider}/${info.model}`]?.alias
      const own = info?.efforts
      if (own === undefined) return undefined
      if (alias === undefined) return own
      // Route-level names this channel answers to, kept only where the channel
      // really accepts the mapped level.
      const translated = new Set()
      for (const [routeLevel, channelLevel] of Object.entries(alias)) {
        if (channelLevel === null || channelLevel === '') translated.add(routeLevel)
        else if (own.has(channelLevel)) translated.add(routeLevel)
      }
      return translated
    }).filter(set => set !== undefined)
    const descriptions = Object.assign({}, ...live.map(info => info?.descriptions ?? {}))
    const primary = ladders[0]
    let ids = []
    if (ladders.length > 0) {
      if (mode === 'primary') ids = [...(primary ?? [])]
      else if (mode === 'intersection') ids = [...ladders[0]].filter(id => ladders.every(set => set.has(id)))
      else ids = sortEfforts(ladders.flatMap(set => [...set]))
    }
    // A union across many channels collects their private vocabularies too
    // (`default`, `extra_high`, `light`), and those are noise in a picker the
    // user reads as "thinking gear". Advertise the shared vocabulary only, and
    // keep the raw set when a channel speaks nothing else.
    if (ids.length > 0 && mode !== 'primary') {
      const standard = ids.filter(id => EFFORT_ORDER.includes(id))
      if (standard.length > 0) ids = standard
    }
    if (route.efforts !== undefined) {
      const declared = Object.keys(route.efforts)
      ids = ids.length === 0 ? sortEfforts(declared) : sortEfforts([...ids, ...declared])
    }
    // An explicit publish list is the last word: the author decided what this
    // route offers, so a channel's vocabulary cannot widen it again.
    if (Array.isArray(route.publish) && route.publish.length > 0) {
      const wanted = new Set(route.publish)
      const kept = ids.filter(id => wanted.has(id))
      ids = kept.length > 0 ? kept : sortEfforts(route.publish)
    }
    const defaultEffort = (() => {
      if (ids.length === 0) return undefined
      const candidate = contributing.map(info => info?.defaultEffort).find(id => id !== undefined && ids.includes(id))
      if (candidate !== undefined) return candidate
      if (ids.includes('medium')) return 'medium'
      if (ids.includes('high')) return 'high'
      return ids[Math.min(1, ids.length - 1)]
    })()
    return { ids, defaultEffort, descriptions }
  }

  /**
   * Drive one tiny real request through the table end to end.
   *
   * `status()` only proves the table resolves; it cannot prove that a nested
   * `llm.stream` call with the inner provider name actually reaches that
   * channel's adapter. This does, and it reports which channel served the
   * answer, so the wiring can be checked on a new machine without touching the
   * model picker.
   *
   * @param {object} [options] - `model`, `effort`, `prompt`, `timeoutMs`.
   * @returns {Promise<object>} `{ ok, model, channel, effort, text, ms, error }`
   */
  async selfCheck(options = {}) {
    const table = await this.store.table()
    let canonical = options.model
    if (canonical === undefined || !table.has(canonical)) {
      canonical = undefined
      for (const id of table.keys()) {
        const probe = await this.store.candidates(id)
        if (probe.candidates.length > 0) {
          canonical = id
          break
        }
      }
    }
    if (canonical === undefined) return { ok: false, error: 'no route with a live channel' }
    const started = Date.now()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 30000)
    let text = ''
    let failure
    try {
      for await (const chunk of this.stream({
        provider: this.store.options.provider,
        model: canonical,
        ...options.effort === undefined ? {} : { reasoningEffort: options.effort },
        // A reasoning model spends its budget thinking before it says anything:
        // 32 tokens buys a finish chunk with no text at all. 512 leaves room for
        // the thought plus the one word being asked for, and the probe still
        // stops as soon as the model finishes on its own.
        maxTokens: options.maxTokens ?? 512,
        messages: [{ role: 'user', content: [{ type: 'text', text: options.prompt ?? 'Reply with the single word: pong' }] }],
        signal: controller.signal,
      })) {
        if (chunk?.type === 'text-delta') text += chunk.text ?? ''
        else if (chunk?.type === 'finish' && chunk.reason?.kind === 'error') failure = chunk.reason.failure
      }
    } catch (error) {
      failure = { code: failureOf(error).code, message: error?.message ?? String(error) }
    } finally {
      clearTimeout(timer)
    }
    const served = this.store.state.lastGood?.[canonical] ?? this.lastDispatch.get(canonical)?.key
    return {
      ok: failure === undefined,
      model: canonical,
      channel: served,
      effort: options.effort,
      text: text.trim().slice(0, 200),
      ms: Date.now() - started,
      ...failure === undefined ? {} : { error: failure },
    }
  }

  /** Snapshot for the status tool: what the table resolves to right now. */
  async status() {
    const table = await this.store.table()
    const rows = []
    for (const route of table.values()) {
      const { candidates, cooling } = await this.store.candidates(route.id)
      const resolved = await Promise.all(candidates.map(candidate => this.resolveCandidate(candidate)))
      const efforts = this.effortsFor(route, resolved.filter(Boolean))
      rows.push({
        model: route.id,
        name: route.name,
        source: route.source,
        hidden: route.hidden === true,
        ...Array.isArray(route.publish) && route.publish.length > 0 ? { publish: route.publish } : {},
        ...route.channelPolicy === undefined ? {} : { channelPolicy: route.channelPolicy },
        // The panel reads the chain left-to-right and merges it with `live` /
        // `cooling`; without it every channel column renders empty. Strings, not
        // objects: `routeRows()` re-parses each entry through `parseCandidate()`.
        chain: route.chain.map(entry => entry.raw ?? `${entry.provider}/${entry.model}`),
        // Kept in `chain` but switched off in the panel: listed, never dispatched.
        disabled: route.disabled ?? [],
        live: candidates.map((candidate, index) => ({
          key: candidate.key,
          efforts: resolved[index]?.efforts === undefined ? [] : sortEfforts([...resolved[index].efforts]),
        })),
        cooling: cooling.map(entry => ({ key: entry.key, code: entry.code, retryInMs: entry.retryAt - Date.now() })),
        ladders: { mode: this.store.options.effortMode, published: efforts.ids, default: efforts.defaultEffort },
        lastDispatch: this.lastDispatch.get(route.id),
      })
    }
    return { provider: this.store.options.provider, routes: rows, state: this.store.snapshot() }
  }
}

export { EFFORT_ORDER, canonicalize, candidateKey }
