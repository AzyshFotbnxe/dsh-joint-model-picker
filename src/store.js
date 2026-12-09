/**
 * Route storage: one portable JSON file decides which channels serve which
 * canonical model.
 *
 * The file lives outside the plugin directory (`<DSH_HOME>/joint-model-picker/`) so a
 * plugin upgrade never overwrites it, and so it can be copied to another
 * machine unchanged: every provider name it mentions is only a *preference*.
 * Channels that do not exist on the target machine are dropped at candidate
 * time, and `discover: true` grows the table from whatever channels that
 * machine actually has.
 *
 * Nothing here calls the network. `discover()` reads the host's own catalog
 * (`ctx.llm.listProviders` / `ctx.llm.listModels`), which every provider plugin
 * already populated.
 *
 * @module store.js
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { allProvidersOf } from './visibility.js'

/** Level vocabulary, most-restrained first. Unknown ids keep their place at the end. */
export const EFFORT_ORDER = ['off', 'on', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** Chinese labels for known levels; unknown ids are shown verbatim. */
export const EFFORT_LABELS = {
  off: '关',
  on: '开',
  none: '关',
  minimal: '最小',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高',
  max: '最大',
}

export const DEFAULT_OPTIONS = {
  provider: 'router',
  displayName: '联合模型选择器',
  discover: true,
  appendDiscovered: true,
  includeUndiscovered: true,
  maxAutoRoutes: 160,
  effortMode: 'union',
  effortMismatch: 'drop',
  cooldownMs: 120000,
  maxCooldownMs: 1800000,
  sticky: true,
  /**
   * Which memory `sticky` reads.
   *
   * `global` keeps one learned channel per model for the whole host, which is
   * what a single-user desktop wants. `session` keeps one per conversation, so
   * two tabs picking the same model never steal each other's channel — the
   * host stamps `sessionId` on every loop-built request, so the identity costs
   * nothing to obtain.
   *
   * @type {'global'|'session'}
   */
  stickyScope: 'global',
  /**
   * Whether the panel also takes a sidebar seat.
   *
   * Off by default: the panel lives in Settings, and the sidebar icon is an
   * opt-in convenience for people who open it all day.
   */
  showInSidebar: false,
  /** How long a session's learned channel survives without being used. */
  sessionStickyTtlMs: 21600000,
  /** Upper bound on remembered sessions; the least recently used is dropped. */
  maxSessionSticky: 64,
  providerPriority: [],
  denyProviders: ['router'],
  stripPrefixes: [],
  stripSuffixes: [],
  probeOnStart: false,
  probeModel: undefined,
  probeEffort: undefined,
  probeTimeoutMs: 30000,
  /**
   * Model-picker filter, off unless configured:
   * `{ mode: 'keep'|'hide', list: string[], alwaysVisible?: string[] }`.
   * `keep` shows only the listed provider ids; `hide` drops them. Hidden
   * providers stay callable through this route, they just stop appearing as
   * their own group in the picker.
   */
  picker: undefined,
  /**
   * Curated model list for the picker: when non-empty, auto-discovered routes
   * outside this list are marked `hidden` — still dispatchable by id, absent
   * from `listModels`. Explicit `routes` keep their own `hidden` flag.
   * @type {string[]|undefined}
   */
  visibleModels: undefined,
  routes: {},
}

const DATE_SUFFIX = /-\d{6}$/

/**
 * Provider ids the host currently serves, tolerant across DSH minors.
 *
 * The runtime has exposed this as `listProviders()` (and older builds as
 * `providers()` / a `providers` property). Reading it defensively keeps this
 * plugin working on a host it was not written against.
 *
 * @param {object} llm - the `llm` service.
 * @returns {string[]} provider ids, excluding this adapter's own route.
 */
function listProvidersOf(llm) {
  // A picker filter installed by this same plugin hides providers from the
  // Host catalog; discovery must still see every channel, so prefer the
  // unfiltered reader when the filter is active.
  const all = allProvidersOf(llm)
  if (Array.isArray(all) && all.length > 0) {
    return all.map(entry => (typeof entry === 'string' ? entry : entry?.id))
      .filter(id => typeof id === 'string' && id.length > 0)
  }
  const shape = value => (Array.isArray(value) ? value : [])
    .map(entry => (typeof entry === 'string' ? entry : entry?.id))
    .filter(id => typeof id === 'string' && id.length > 0)
  for (const name of ['listProviders', 'providers', 'listAdapters']) {
    try {
      if (typeof llm?.[name] !== 'function') continue
      const shapeOf = shape(llm[name]())
      if (shapeOf.length > 0) return shapeOf
    } catch {
      // try the next spelling
    }
  }
  return shape(llm?.providers)
}

/**
 * One provider's catalog, tolerant across DSH minors (`listModels` today,
 * `models` on older builds).
 *
 * @param {object} llm - the `llm` service.
 * @param {string} provider - provider id.
 * @returns {Promise<Array<{id: string, name?: string}>>} that provider's models.
 */
async function listModelsOf(llm, provider) {
  for (const name of ['listModels', 'models']) {
    if (typeof llm?.[name] !== 'function') continue
    const value = await llm[name](provider)
    if (Array.isArray(value)) return value
  }
  return []
}

/** Resolve `<DSH_HOME>` the way the harness does, then our own subdirectory. */
export function storeDir(env = process.env) {
  const home = env.DSH_HOME && env.DSH_HOME.trim() ? env.DSH_HOME.trim() : path.join(os.homedir(), '.dsh')
  return path.join(home, 'joint-model-picker')
}

/**
 * Fold one channel's model id into the canonical name the user picks.
 *
 * `opencode/deepseek-v4.1-flash-free` and `deepseek-v4.1-flash` both become
 * `deepseek-v4.1-flash`, which is the whole point: the picker shows one entry
 * and the router decides who serves it.
 *
 * @param {string} id - raw model id from a provider catalog.
 * @param {object} [opts] - `stripPrefixes` / `stripSuffixes` from the route file.
 * @returns {string} canonical id.
 */
/**
 * Trailing id segments that carry no model identity of their own.
 *
 * `our-free-model/kilo-auto/free` and `our-free-model/openrouter/free` are two
 * different models that both end in `/free`. Collapsing them into one picker
 * entry named `free` would make "the model I picked" unpredictable, so a generic
 * tail keeps the segment in front of it as part of the name.
 */
const GENERIC_TAIL = new Set(['free', 'auto', 'default', 'latest', 'chat', 'model', 'models', 'api', 'beta', 'preview'])

export function canonicalize(id, opts = DEFAULT_OPTIONS) {
  let out = String(id ?? '').trim().toLowerCase()
  const segments = out.split('/').filter(segment => segment.length > 0)
  while (segments.length > 1) {
    if (GENERIC_TAIL.has(segments[segments.length - 1])) break
    segments.shift()
  }
  out = segments.join('/')
  let changed = true
  while (changed) {
    changed = false
    for (const prefix of opts.stripPrefixes ?? []) {
      if (prefix && out.startsWith(prefix) && out.length > prefix.length) {
        out = out.slice(prefix.length)
        changed = true
      }
    }
    for (const suffix of opts.stripSuffixes ?? []) {
      if (suffix && out.endsWith(suffix) && out.length > suffix.length) {
        out = out.slice(0, -suffix.length)
        changed = true
      }
    }
    if (DATE_SUFFIX.test(out)) {
      out = out.replace(DATE_SUFFIX, '')
      changed = true
    }
  }
  return out
}

/** Sort reasoning levels into the shared vocabulary order; unknown ids last. */
export function sortEfforts(ids) {
  const rank = id => {
    const index = EFFORT_ORDER.indexOf(id)
    return index === -1 ? EFFORT_ORDER.length : index
  }
  return [...new Set(ids)].sort((a, b) => rank(a) - rank(b) || String(a).localeCompare(String(b)))
}

/** Parse `"provider/model"`; the model may itself contain slashes. */
export function parseCandidate(entry) {
  if (typeof entry !== 'string') return undefined
  const trimmed = entry.trim()
  const slash = trimmed.indexOf('/')
  if (slash <= 0 || slash === trimmed.length - 1) return undefined
  return { provider: trimmed.slice(0, slash), model: trimmed.slice(slash + 1), raw: trimmed }
}

export function candidateKey(candidate) {
  return `${candidate.provider}/${candidate.model}`
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, file)
}

/**
 * Owns the route table (`routes.json`), the learned state (`state.json`) and the
 * short-lived catalog cache.
 */
export class RouteStore {
  /**
   * @param {object} init - `{ ctx, options, dir, logger }`.
   */
  constructor({ ctx, options = {}, dir = storeDir(), logger } = {}) {
    this.ctx = ctx
    this.logger = logger
    this.dir = dir
    this.files = { routes: path.join(dir, 'routes.json'), state: path.join(dir, 'state.json') }
    const onDisk = readJson(this.files.routes) ?? {}
    this.options = this.normalizeOptions({ ...DEFAULT_OPTIONS, ...onDisk, ...options })
    this.state = this.normalizeState(readJson(this.files.state))
    this.catalogCache = { at: 0, value: undefined, pending: undefined }
    this.routesCache = { at: 0, value: undefined, pending: undefined }
    this.saveTimer = undefined
    this.discovery = undefined
  }

  normalizeOptions(input) {
    const out = { ...DEFAULT_OPTIONS, ...input }
    out.provider = typeof out.provider === 'string' && out.provider.trim() ? out.provider.trim() : 'router'
    out.routes = normalizeRoutes(out.routes)
    out.providerPriority = Array.isArray(out.providerPriority)
      ? out.providerPriority.filter(entry => typeof entry === 'string' && entry.trim()).map(entry => entry.trim())
      : []
    out.denyProviders = Array.isArray(out.denyProviders)
      ? out.denyProviders.filter(entry => typeof entry === 'string')
      : []
    out.stickyScope = out.stickyScope === 'session' ? 'session' : 'global'
    out.sessionStickyTtlMs = Number.isFinite(out.sessionStickyTtlMs) && out.sessionStickyTtlMs > 0
      ? out.sessionStickyTtlMs
      : DEFAULT_OPTIONS.sessionStickyTtlMs
    out.maxSessionSticky = Number.isFinite(out.maxSessionSticky) && out.maxSessionSticky > 0
      ? Math.floor(out.maxSessionSticky)
      : DEFAULT_OPTIONS.maxSessionSticky
    return out
  }

  normalizeState(raw) {
    const state = raw && typeof raw === 'object' ? raw : {}
    const lastGood = state.lastGood && typeof state.lastGood === 'object' ? { ...state.lastGood } : {}
    const sessions = {}
    for (const [sessionId, entry] of Object.entries(state.sessions ?? {})) {
      if (!entry || typeof entry !== 'object') continue
      const channels = {}
      for (const [model, pick] of Object.entries(entry.channels ?? {})) {
        if (!pick || typeof pick !== 'object') continue
        if (typeof pick.key !== 'string' || !pick.key) continue
        channels[model] = { key: pick.key, at: Number.isFinite(pick.at) ? pick.at : 0 }
      }
      if (Object.keys(channels).length === 0) continue
      sessions[sessionId] = { channels, at: Number.isFinite(entry.at) ? entry.at : 0 }
    }
    const faults = {}
    for (const [key, value] of Object.entries(state.faults ?? {})) {
      if (!value || typeof value !== 'object') continue
      faults[key] = {
        count: Number.isFinite(value.count) ? value.count : 1,
        until: Number.isFinite(value.until) ? value.until : 0,
        code: typeof value.code === 'string' ? value.code : undefined,
        at: Number.isFinite(value.at) ? value.at : 0,
      }
    }
    return { lastGood, sessions, faults }
  }

  /** Write the learned state back, coalescing bursts into one write. */
  persist() {
    if (this.saveTimer !== undefined) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined
      try {
        writeJson(this.files.state, this.state)
      } catch (error) {
        this.logger?.warn?.('joint-model-picker: cannot write state.json')
        this.logger?.warn?.(error)
      }
    }, 250)
    this.saveTimer.unref?.()
  }

  /** Persist the resolved table, so the next machine starts from a real table. */
  persistRoutes(table) {
    try {
      writeJson(this.files.routes, { ...this.options, routes: table })
    } catch (error) {
      this.logger?.warn?.('joint-model-picker: cannot write routes.json')
      this.logger?.warn?.(error)
    }
  }

  /** Drop every cache; called when the host catalog changes. */
  invalidate() {
    this.catalogCache = { at: 0, value: undefined, pending: undefined }
    this.routesCache = { at: 0, value: undefined, pending: undefined }
    this.discovery = undefined
  }

  /**
   * Read the host catalog once every `ttlMs` milliseconds.
   * @returns {Promise<{providers: string[], models: Array<{provider: string, id: string, name: string}>}>}
   */
  async catalog(ttlMs = 60000) {
    const now = Date.now()
    if (this.catalogCache.value !== undefined && now - this.catalogCache.at < ttlMs) return this.catalogCache.value
    if (this.catalogCache.pending !== undefined) return this.catalogCache.pending
    const pending = (async () => {
      const llm = this.ctx.llm
      let providers = []
      try {
        providers = listProvidersOf(llm)
        this.lastProviders = providers
      } catch (error) {
        this.logger?.warn?.('joint-model-picker: cannot list providers')
        this.logger?.warn?.(error)
      }
      const models = []
      await Promise.all(providers.map(async provider => {
        if (provider === this.options.provider || this.options.denyProviders.includes(provider)) return
        try {
          const listed = await listModelsOf(llm, provider)
          for (const model of listed ?? []) {
            models.push({ provider, id: model.id, name: model.name })
          }
        } catch {
          // A channel whose catalog cannot be read right now simply contributes
          // nothing; it is retried on the next invalidation.
        }
      }))
      const value = { providers, models }
      this.catalogCache = { at: Date.now(), value, pending: undefined }
      return value
    })()
    this.catalogCache.pending = pending
    try {
      return await pending
    } finally {
      if (this.catalogCache.pending === pending) this.catalogCache.pending = undefined
    }
  }

  /** True when the host currently serves this provider route. */
  hasProvider(provider) {
    const value = this.catalogCache.value
    if (value === undefined) return true
    return value.providers.includes(provider)
  }

  /**
   * The composed table: explicit routes from the file, plus discovered channels
   * for the same canonical model (or, with `includeUndiscovered`, for models the
   * file never mentions).
   * @returns {Promise<Map<string, {id: string, name: string, chain: Array<object>, source: string}>>}
   */
  async table() {
    const now = Date.now()
    if (this.routesCache.value !== undefined && now - this.routesCache.at < 5000) return this.routesCache.value
    if (this.routesCache.pending !== undefined) return this.routesCache.pending
    const pending = (async () => {
      const explicit = new Map()
      for (const [id, route] of Object.entries(this.options.routes)) {
        if (route.hidden) continue
        explicit.set(id, {
          id,
          name: route.name || id,
          description: route.description,
          contextWindow: route.contextWindow,
          efforts: route.efforts,
          channelEfforts: route.channelEfforts,
          ...Array.isArray(route.publish) && route.publish.length > 0 ? { publish: route.publish } : {},
          ...route.channelPolicy === undefined ? {} : { channelPolicy: route.channelPolicy },
          chain: route.chain.map(parseCandidate).filter(Boolean),
          // Channels kept in the chain but switched off: still listed in the
          // panel so they can be switched back on, never handed to dispatch.
          disabled: Array.isArray(route.disabled) ? route.disabled : [],
          source: 'file',
        })
      }
      const catalog = await this.catalog()
      const discovered = new Map()
      const rank = provider => {
        const index = this.options.providerPriority.indexOf(provider)
        return index === -1 ? this.options.providerPriority.length + 1 : index
      }
      const rows = catalog.models
        .map(model => ({ ...model, canonical: canonicalize(model.id, this.options) }))
        .filter(row => row.canonical.length > 0)
        .sort((a, b) => rank(a.provider) - rank(b.provider) || a.id.localeCompare(b.id))
      for (const row of rows) {
        if (!discovered.has(row.canonical)) discovered.set(row.canonical, [])
        const chain = discovered.get(row.canonical)
        if (!chain.some(entry => entry.provider === row.provider && entry.model === row.id)) chain.push(row)
      }
      const out = new Map()
      for (const [id, route] of explicit) {
        const chain = [...route.chain]
        if (this.options.discover && this.options.appendDiscovered) {
          for (const row of discovered.get(id) ?? []) {
            if (chain.some(entry => entry.provider === row.provider && entry.model === row.id)) continue
            chain.push({ provider: row.provider, model: row.id, raw: `${row.provider}/${row.id}` })
          }
        }
        out.set(id, { ...route, chain })
      }
      if (this.options.discover && this.options.includeUndiscovered) {
        const visible = Array.isArray(this.options.visibleModels) && this.options.visibleModels.length > 0
          ? new Set(this.options.visibleModels.map(id => canonicalize(String(id), this.options)).filter(id => id.length > 0))
          : undefined
        for (const [id, rows] of discovered) {
          if (out.has(id)) continue
          if (out.size >= this.options.maxAutoRoutes) break
          out.set(id, {
            id,
            name: rows[0].canonical,
            chain: rows.map(row => ({ provider: row.provider, model: row.id, raw: `${row.provider}/${row.id}` })),
            disabled: [],
            source: 'discovered',
            // A curated `visibleModels` list keeps every channel but lists only
            // the models somebody actually picks. Hidden routes still dispatch.
            ...visible !== undefined && !visible.has(id) ? { hidden: true } : {},
          })
        }
      }
      this.routesCache = { at: Date.now(), value: out, pending: undefined }
      return out
    })()
    this.routesCache.pending = pending
    try {
      return await pending
    } finally {
      if (this.routesCache.pending === pending) this.routesCache.pending = undefined
    }
  }

  /**
   * Chain entries this route may still dispatch to, in order.
   *
   * `chain` is the full authored list; `disabled` holds the keys switched off
   * in the panel. Everything that resolves a route (dispatch, metadata, the
   * effort ladder) must read this instead of `chain`, or a disabled channel
   * keeps contributing capabilities it can no longer serve.
   *
   * @param {object} route - one row of `table()`.
   * @returns {Array<object>} parsed candidates, disabled ones removed.
   */
  activeChain(route) {
    const disabled = new Set(route?.disabled ?? [])
    return (route?.chain ?? []).filter(candidate => !disabled.has(candidateKey(candidate)))
  }

  /** Canonical id for a raw model id (used when a caller skips `listModels`). */
  canonicalOf(model) {
    const direct = this.routesCache.value?.has?.(model)
    if (direct) return model
    return canonicalize(model, this.options)
  }

  /**
   * Ordered candidates for one canonical model: the last known-good channel
   * first, then file order, then discovery order, minus channels cooling down.
   * @param {string} canonical - canonical model id.
   * @param {string} [sessionId] - host-stamped conversation identity; only
   *   consulted when `stickyScope` is `'session'`.
   * @returns {Promise<{route: object|undefined, candidates: Array<object>, cooling: Array<object>}>}
   */
  async candidates(canonical, sessionId) {
    const table = await this.table()
    const route = table.get(canonical) ?? table.get(this.canonicalOf(canonical))
    if (route === undefined) return { route: undefined, candidates: [], cooling: [] }
    const now = Date.now()
    const live = []
    const cooling = []
    const disabled = new Set(route.disabled ?? [])
    for (const candidate of route.chain) {
      // Switched off in the panel: keep it in the chain, never dispatch to it.
      if (disabled.has(candidateKey(candidate))) continue
      if (!this.hasProvider(candidate.provider)) continue
      const key = candidateKey(candidate)
      const fault = this.state.faults[key]
      const entry = { ...candidate, key }
      if (fault !== undefined && fault.until > now) cooling.push({ ...entry, retryAt: fault.until, code: fault.code })
      else live.push(entry)
    }
    if (this.options.sticky) {
      const good = this.stickyKey(canonical, sessionId)
      if (good !== undefined) {
        const index = live.findIndex(entry => entry.key === good)
        if (index > 0) live.unshift(...live.splice(index, 1))
      }
    }
    return { route, candidates: live, cooling }
  }

  /**
   * The channel remembered as good for one model.
   *
   * With `stickyScope: 'session'` the conversation's own memory is read first
   * and the global one is the fallback, so a fresh tab still starts from
   * whatever worked last anywhere instead of from the head of the chain.
   *
   * @param {string} canonical - canonical model id.
   * @param {string} [sessionId] - host-stamped conversation identity.
   * @returns {string|undefined} remembered channel key.
   */
  stickyKey(canonical, sessionId) {
    if (this.options.stickyScope === 'session' && typeof sessionId === 'string' && sessionId) {
      const pick = this.state.sessions[sessionId]?.channels?.[canonical]
      if (pick !== undefined && Date.now() - pick.at < this.options.sessionStickyTtlMs) return pick.key
    }
    return this.state.lastGood[canonical]
  }

  /** Record one conversation's channel choice, pruning the least recently used. */
  rememberSession(sessionId, canonical, key) {
    if (typeof sessionId !== 'string' || !sessionId) return
    const now = Date.now()
    let entry = this.state.sessions[sessionId]
    if (entry === undefined) entry = { channels: {}, at: now }
    entry.channels[canonical] = { key, at: now }
    entry.at = now
    this.state.sessions[sessionId] = entry
    const ids = Object.keys(this.state.sessions)
    const cap = this.options.maxSessionSticky
    if (ids.length > cap) {
      ids.sort((a, b) => (this.state.sessions[a]?.at ?? 0) - (this.state.sessions[b]?.at ?? 0))
      for (const id of ids.slice(0, ids.length - cap)) delete this.state.sessions[id]
    }
  }

  /** Remember which channel actually served a canonical model. */
  markGood(canonical, key, sessionId) {
    const remembered = this.state.lastGood[canonical] === key && this.state.faults[key]?.count === undefined
    if (remembered && sessionId === undefined) return
    this.state.lastGood[canonical] = key
    this.rememberSession(sessionId, canonical, key)
    const fault = this.state.faults[key]
    if (fault !== undefined) {
      delete this.state.faults[key]
    }
    this.persist()
  }

  /**
   * Put one channel in cooldown after a failure.
   *
   * The learned channel is *not* forgotten: a single failure is exactly what
   * the cooldown window is for, and dropping the memory would send the next
   * call back to the head of the chain even though the channel that worked is
   * about to come back. The memory moves to the next live channel only when
   * the failing one is still the remembered pick after its cooldown — see
   * `candidates`, which skips cooling channels anyway.
   */
  markFailed(canonical, key, code) {
    const previous = this.state.faults[key]
    const count = (previous?.count ?? 0) + 1
    const delayMs = Math.min(this.options.cooldownMs * 2 ** (count - 1), this.options.maxCooldownMs)
    this.state.faults[key] = { count, until: Date.now() + delayMs, code, at: Date.now() }
    this.persist()
    return delayMs
  }

  /** Forget one channel's cooldown (tool/command surface). */
  clearFault(key) {
    if (this.state.faults[key] === undefined) return false
    delete this.state.faults[key]
    this.persist()
    return true
  }

  /** Freeze one channel out until the harness restarts. */
  snapshot() {
    const now = Date.now()
    return {
      options: this.options,
      files: this.files,
      lastGood: { ...this.state.lastGood },
      sessions: Object.fromEntries(Object.entries(this.state.sessions).map(([id, entry]) => [id, {
        at: entry.at,
        channels: { ...entry.channels },
      }])),
      faults: Object.entries(this.state.faults)
        .map(([key, value]) => ({ key, ...value, coolingMs: Math.max(0, value.until - now) }))
        .sort((a, b) => b.coolingMs - a.coolingMs),
    }
  }
}

/**
 * Per-channel reasoning policy for one route.
 *
 * Two knobs, both keyed by channel (`provider/model`):
 *
 * - `alias` maps a level the *route* publishes onto the level that channel
 *   actually accepts: `{ "our-free-model/x": { light: "low" } }` lets a channel
 *   that speaks `balanced/deep/light` sit inside the same `low/medium/high`
 *   ladder as everybody else instead of dragging `deep` and `light` into the
 *   union.
 * - `pin` forces one level for that channel no matter what the caller picked —
 *   for a channel whose own default is the only sane setting.
 *
 * Only keys that are still in the chain survive, so a stale policy can never
 * resurrect a channel that was removed.
 *
 * @param {object|undefined} input - raw `channelPolicy` from routes.json.
 * @param {string[]} chainKeys - the route's chain, after parsing.
 * @returns {object} `{}` or `{ channelPolicy }` ready to spread into a route.
 */
function normalizeChannelPolicy(input, chainKeys) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {}
  const allowed = new Set(chainKeys)
  const policy = {}
  for (const [key, value] of Object.entries(input)) {
    if (!allowed.has(key) || !value || typeof value !== 'object') continue
    const entry = {}
    if (value.alias && typeof value.alias === 'object' && !Array.isArray(value.alias)) {
      const alias = {}
      for (const [from, to] of Object.entries(value.alias)) {
        const level = String(from ?? '').trim()
        if (level === '') continue
        alias[level] = to === null || to === '' || to === false ? null : String(to).trim()
      }
      if (Object.keys(alias).length > 0) entry.alias = alias
    }
    if (typeof value.pin === 'string' && value.pin.trim() !== '') entry.pin = value.pin.trim()
    if (Object.keys(entry).length > 0) policy[key] = entry
  }
  return Object.keys(policy).length > 0 ? { channelPolicy: policy } : {}
}

function normalizeRoutes(input) {
  const out = {}
  for (const [id, route] of Object.entries(input ?? {})) {
    if (!route || typeof route !== 'object') continue
    const chain = Array.isArray(route.chain) ? route.chain.map(parseCandidate).filter(Boolean) : []
    const chainKeys = chain.map(candidate => candidate.raw)
    const disabled = (Array.isArray(route.disabled) ? route.disabled : [])
      .map(parseCandidate)
      .filter(Boolean)
      .map(candidate => candidate.raw)
      .filter((key, index, all) => all.indexOf(key) === index && chainKeys.includes(key))
    const publish = Array.isArray(route.publish)
      ? route.publish.map(level => String(level ?? '').trim()).filter(level => level.length > 0)
        .filter((level, index, all) => all.indexOf(level) === index)
      : []
    const channelPolicy = normalizeChannelPolicy(route.channelPolicy, chainKeys)
    out[id] = {
      name: typeof route.name === 'string' && route.name.trim() ? route.name.trim() : id,
      ...typeof route.description === 'string' ? { description: route.description } : {},
      ...Number.isFinite(route.contextWindow) ? { contextWindow: route.contextWindow } : {},
      ...route.efforts && typeof route.efforts === 'object' ? { efforts: route.efforts } : {},
      ...route.channelEfforts && typeof route.channelEfforts === 'object' ? { channelEfforts: route.channelEfforts } : {},
      ...publish.length > 0 ? { publish } : {},
      ...channelPolicy,
      ...route.hidden === true ? { hidden: true } : {},
      ...disabled.length > 0 ? { disabled } : {},
      chain: chainKeys,
    }
  }
  return out
}
