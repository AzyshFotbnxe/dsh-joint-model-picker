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

/**
 * Failures that come from the host rather than from the channel.
 *
 * Cordis throws `cannot get required service "llm" in inactive context` once the
 * plugin's fiber is gone; anything routed through a disposed context fails the
 * same way. None of it is a statement about the provider.
 */
const INFRASTRUCTURE_FAILURE = /inactive context|context (?:is )?(?:inactive|disposed)|disposed context|plugin (?:was )?(?:unloaded|disposed)/i

function failureOf(error) {  if (error && typeof error === 'object') {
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

/**
 * Failures that mean "this channel will never answer again as configured".
 *
 * The distinction is the whole point of the health sweep: a rate limit, a
 * timeout or a 5xx says *come back later*, so reacting to it would delete a
 * perfectly good channel during a bad minute. A 401/403 means the credential is
 * gone, a 404 or `MODEL_NOT_FOUND` means the id no longer exists, and a 400 on a
 * probe that only sends "ping" means the channel rejects the request shape —
 * none of those heal on their own.
 */
const PERMANENT_CODES = new Set([
  'AUTH',
  'AUTHENTICATION_FAILED',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'PERMISSION_DENIED',
  'INSUFFICIENT_PERMISSION',
  'NOT_FOUND',
  'MODEL_NOT_FOUND',
  'MODEL_GONE',
  'NO_SUCH_MODEL',
  'PROVIDER_NOT_FOUND',
  'INVALID_MODEL',
  'INVALID_API_KEY',
  'INVALID_KEY',
  'BAD_REQUEST',
  'INVALID_REQUEST',
  'INVALID_PARAMETER',
  'UNSUPPORTED',
  'UNSUPPORTED_PARAMETER',
  'DEPRECATED',
  'GONE',
])

const PERMANENT_STATUSES = new Set([400, 401, 402, 403, 404, 410, 422])

/**
 * @param {{code?: string, message?: string, status?: number}|undefined} failure
 * @returns {boolean} true when the channel is dead rather than busy.
 */
export function isPermanentProbeFailure(failure) {
  if (failure === undefined || failure === null) return false
  const code = String(failure.code ?? '').toUpperCase()
  if (PERMANENT_CODES.has(code)) return true
  const status = Number(failure.status ?? failure.statusCode)
  if (Number.isFinite(status) && PERMANENT_STATUSES.has(status)) return true
  // A channel that answers "this model is not served here" in prose, with no
  // code at all, is still dead; match the id-shaped part of the message.
  const text = String(failure.message ?? '').toLowerCase()
  return /model[^\n]{0,40}(not found|does not exist|unknown|unsupported|deprecated)/.test(text)
}

/** `provider/model` for a chain entry, whether parsed or still a string. */
function keyOf(entry) {
  if (typeof entry === 'string') return entry
  if (entry === null || entry === undefined) return ''
  return entry.raw ?? `${entry.provider}/${entry.model}`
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
    /** Sweep progress: read by the panel while a health check is running. */
    this.sweep = { running: false, total: 0, done: 0, startedAt: 0, lastAt: 0, lastCount: 0, error: undefined }
    /** Set by the plugin's dispose hook: a probe after that cannot reach `llm`. */
    this.disposed = false
    this.metadataTtlMs = 120000
  }

  /**
   * Called from the plugin's dispose hook.
   *
   * Cordis throws `cannot get required service "llm" in inactive context` once
   * the fiber is gone, so a probe still in flight must be recognised for what it
   * is: the host going away, not a broken provider.
   */
  dispose() {
    this.disposed = true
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
        // Stop is not a channel fault: the person pressed it. Marking it failed
        // used to push the channel they were using into a 30-minute backoff.
        if (ABORT_CODES.has(failure.code)) throw error
        if (visible) {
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

  /**
   * Ask one channel, directly, whether it still answers.
   *
   * Bypasses the router on purpose: a sweep that went through `stream()` would
   * only ever prove that *the chain* works, and the chain's first live channel
   * would answer for everybody. This calls the host's `llm.stream()` under the
   * channel's own provider id, so the answer is about that channel's
   * credential, model id and protocol — the three things that actually break.
   *
   * @param {string} provider - the channel's provider id.
   * @param {string} model - the channel's model id.
   * @param {{timeoutMs?: number, maxTokens?: number, prompt?: string}} [options]
   * @returns {Promise<object>} the report, also stored in `state.health`.
   */
  async probeChannel(provider, model, options = {}) {
    const key = `${provider}/${model}`
    if (this.disposed === true) {
      return { key, provider, model, ok: false, skipped: true, ms: 0, text: '', error: { code: 'DISPOSED', message: 'plugin context is gone' }, permanent: false, health: null }
    }
    const auto = this.store.options.autoProbe
    const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : auto.timeoutMs
    const started = Date.now()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let failure
    let text = ''
    let hardTimedOut = false
    // The abort above only helps when the provider honours the signal. A channel
    // that simply never answers would keep the `for await` open forever, and one
    // such channel leaves `sweep.running` true for the rest of the session — no
    // further sweep can start, and every later button press reports "skipped".
    const consume = (async () => {
      try {
        for await (const chunk of this.ctx.llm.stream({
          provider,
          model,
          maxTokens: options.maxTokens ?? 32,
          messages: [{
            role: 'user',
            content: [{ type: 'text', text: options.prompt ?? 'Reply with the single word: ping' }],
          }],
          signal: controller.signal,
        })) {
          if (chunk?.type === 'text-delta') text += chunk.text ?? ''
          else if (chunk?.type === 'finish' && chunk.reason?.kind === 'error') failure = chunk.reason.failure ?? { code: 'UPSTREAM_ERROR' }
          else if (chunk?.type === 'finish' && chunk.reason?.kind === 'aborted') failure = { code: 'ABORTED', message: 'probe aborted' }
        }
      } catch (error) {
        failure = failureOf(error)
        if (controller.signal.aborted) failure = { code: 'TIMEOUT', message: `no answer in ${timeoutMs}ms` }
      }
    })()
    const guard = new Promise(resolve => {
      const timer2 = setTimeout(() => { hardTimedOut = true; resolve('guard') }, timeoutMs + 5000)
      timer2.unref?.()
    })
    await Promise.race([consume, guard])
    if (hardTimedOut && failure === undefined) {
      failure = { code: 'TIMEOUT', message: `no answer in ${timeoutMs + 5000}ms` }
    }
    clearTimeout(timer)
    const ms = Date.now() - started
    // A failure the host caused — the plugin was reloaded or the process is
    // shutting down and the service context is gone — says nothing about the
    // channel. Recording it used to paint every badge red at once, so it is
    // reported as `skipped` and never persisted.
    if (failure !== undefined && INFRASTRUCTURE_FAILURE.test(failure.message ?? '')) {
      return { key, provider, model, ok: false, skipped: true, ms, text: '', error: failure, permanent: false, health: null }
    }
    const permanent = isPermanentProbeFailure(failure)
    const health = this.store.recordHealth(key, {
      ok: failure === undefined,
      ms,
      code: failure?.code,
      message: failure?.message,
      permanent,
    })
    return { key, provider, model, ok: failure === undefined, ms, text: text.trim().slice(0, 120), error: failure, permanent, health }
  }

  /**
   * Probe every channel that appears in some route, a few at a time.
   *
   * `scheduled` runs take the gentler path: a channel probed within
   * `staleMs` is skipped, and a channel that is already switched off is only
   * rechecked once every four windows — otherwise `autoDisable` would create a
   * growing set of channels nobody ever tests again, and a channel that comes
   * back to life could never return.
   *
   * @param {{scheduled?: boolean, staleMs?: number, includeDisabled?: boolean, onResult?: Function}} [options]
   * @returns {Promise<object>} `{ total, probed, ok, failed, dead, skipped, results }`.
   */
  async probeAllChannels(options = {}) {
    if (this.sweep.running) {
      // A sweep that has been "running" for longer than any probe could take is
      // a stuck one, not a busy one. Let the next press start over instead of
      // refusing forever.
      const age = Date.now() - (this.sweep.startedAt ?? 0)
      const limit = Math.max(120000, this.store.options.autoProbe.timeoutMs * 4)
      if (age < limit) return { ...this.sweep, skipped: true, results: [] }
      this.logger?.warn?.(`joint-model-picker: sweep stuck for ${Math.round(age / 1000)}s, starting a new one`)
      this.sweep = { ...this.sweep, running: false }
    }
    const config = this.store.options.autoProbe
    const scheduled = options.scheduled === true
    const staleMs = Number.isFinite(options.staleMs) ? options.staleMs : (scheduled ? config.intervalMs : 0)
    const now = Date.now()
    const table = await this.store.table()
    const referenced = new Set()
    const targets = []
    for (const route of table.values()) {
      const off = new Set(Array.isArray(route.disabled) ? route.disabled : [])
      for (const entry of route.chain ?? []) {
        const key = keyOf(entry)
        if (key === '') continue
        referenced.add(key)
        const provider = typeof entry === 'string' ? key.slice(0, key.indexOf('/')) : entry.provider
        if (provider === undefined || provider === '' || provider === this.store.options.provider) continue
        if (this.store.options.denyProviders.includes(provider)) continue
        if (off.has(key) && options.includeDisabled === false) continue
        const window = off.has(key) ? Math.max(staleMs, 60000) * 4 : staleMs
        const record = this.store.state.health[key]
        if (window > 0 && record !== undefined && now - record.at < window) continue
        targets.push({ key, provider, model: typeof entry === 'string' ? key.slice(key.indexOf('/') + 1) : entry.model })
      }
    }
    // A channel switched off by an earlier sweep is no longer in the table, so
    // the loop above cannot see it. It still has to be re-tested occasionally:
    // "auto disable" must not be a one-way door, and its health record is the
    // only evidence of why it was switched off.
    const seen = new Set(targets.map(item => item.key))
    for (const key of this.store.options.disabledChannels ?? []) {
      if (typeof key !== 'string' || key === '') continue
      const slash = key.indexOf('/')
      if (slash <= 0 || seen.has(key)) continue
      const provider = key.slice(0, slash)
      const model = key.slice(slash + 1)
      if (provider === this.store.options.provider) continue
      if (this.store.options.denyProviders.includes(provider)) continue
      referenced.add(key)
      const window = Math.max(staleMs, 60000) * 4
      const record = this.store.state.health[key]
      if (window > 0 && record !== undefined && now - record.at < window) continue
      seen.add(key)
      targets.push({ key, provider, model })
    }
    // A channel that left every chain keeps no history.
    this.store.pruneHealth(referenced)

    this.sweep = {
      running: true,
      total: targets.length,
      done: 0,
      startedAt: Date.now(),
      lastAt: this.sweep.lastAt,
      lastCount: this.sweep.lastCount,
      error: undefined,
    }
    const results = []
    let cursor = 0
    let aborted = false
    const width = Math.min(config.concurrency, Math.max(1, targets.length))
    const worker = async () => {
      while (cursor < targets.length && !aborted) {
        const item = targets[cursor]
        cursor += 1
        let result
        try {
          result = await this.probeChannel(item.provider, item.model)
        } catch (error) {
          result = { key: item.key, ok: false, error: failureOf(error), permanent: false, ms: 0 }
        }
        // The host took the context away: every remaining probe would fail the
        // same way, so stop instead of writing a hundred identical verdicts.
        if (result.skipped === true) {
          aborted = true
          this.sweep.error = result.error?.message ?? 'probe context went away'
          break
        }
        results.push(result)
        this.sweep.done = results.length
        if (typeof options.onResult === 'function') {
          try { options.onResult(result) } catch { /* a listener must not break the sweep */ }
        }
      }
    }
    try {
      if (targets.length > 0) await Promise.all(Array.from({ length: width }, worker))
    } catch (error) {
      this.sweep.error = String(error?.message ?? error)
    } finally {
      this.sweep.running = false
      this.sweep.lastAt = Date.now()
      this.sweep.lastCount = results.length
    }
    const dead = results.filter(entry => entry.ok === false && entry.permanent === true).map(entry => entry.key)
    const failed = results.filter(entry => entry.ok === false).length
    if (scheduled && config.autoDisable && dead.length > 0) {
      const applied = this.store.disableChannels(dead)
      if (applied.channels > 0) {
        this.logger?.info?.(`joint-model-picker: switched off ${applied.channels} dead channel(s) in ${applied.routes} route(s): ${dead.join(', ')}`)
      }
    }
    return {
      total: targets.length,
      probed: results.length,
      ok: results.length - failed,
      failed,
      dead: dead.length,
      deadKeys: dead,
      results,
      aborted,
      at: this.sweep.lastAt,
      autoDisabled: scheduled && config.autoDisable ? dead.length : 0,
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
    return { provider: this.store.options.provider, routes: rows, state: this.store.snapshot(), sweep: { ...this.sweep } }
  }
}

export { EFFORT_ORDER, canonicalize, candidateKey }
