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
  /**
   * Channels switched off everywhere, not only inside one chain.
   *
   * A route's own `disabled` array can only cover a channel that sits in that
   * route. Plenty of channels never sit in any chain — they exist only as
   * discovered models — and those have nowhere to be switched off. This list is
   * that somewhere: `table()` drops every key named here, whichever road it
   * would have taken into a chain.
   */
  disabledChannels: [],
  /**
   * Channels removed everywhere, chain or not.
   *
   * The destructive twin of `disabledChannels`: 一键清理失效 with `delete`
   * writes here, so neither a written chain nor a discovered model can bring
   * the key back. One line in routes.json undoes it.
   */
  hiddenChannels: [],
  stripPrefixes: [],
  stripSuffixes: [],
  probeOnStart: false,
  probeModel: undefined,
  probeEffort: undefined,
  probeTimeoutMs: 30000,
  /**
   * Scheduled health sweep.
   *
   * Every `intervalMs` the adapter probes each channel that appears in some
   * chain and writes the answer into `state.health`. A channel that answers
   * with a *permanent* failure (401/403/404, unknown model, bad request) is
   * switched off by `autoDisable`; a rate limit or a timeout is left alone,
   * because those are exactly what the cooldown is for.
   *
   * `intervalMs: 0` or `enabled: false` stops the timer — the panel still
   * offers a manual sweep, which is the only way to run this on a metered
   * connection.
   */
  /**
   * Routes whose card is drawn folded in the panel.
   *
   * A plain id list rather than a per-route flag: a discovered route has no entry
   * in `routes.json` until somebody edits it, and folding a card must not be the
   * thing that materialises 160 of them into the file.
   *
   * @type {string[]}
   */
  collapsedRoutes: [],
  autoProbe: {
    enabled: true,
    intervalMs: 1800000,
    autoDisable: true,
    concurrency: 3,
    timeoutMs: 20000,
  },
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
    this.lastWriteError = undefined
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
    out.autoProbe = normalizeAutoProbe(out.autoProbe)
    out.disabledChannels = normalizeKeyList(out.disabledChannels)
    out.hiddenChannels = normalizeKeyList(out.hiddenChannels)
    out.collapsedRoutes = Array.isArray(out.collapsedRoutes)
      ? out.collapsedRoutes
        .filter(entry => typeof entry === 'string' && entry.trim() !== '')
        .map(entry => entry.trim())
        .filter((entry, index, all) => all.indexOf(entry) === index)
      : []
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
    const health = {}
    for (const [key, value] of Object.entries(state.health ?? {})) {
      if (!value || typeof value !== 'object') continue
      if (typeof key !== 'string' || key.indexOf('/') === -1) continue
      health[key] = {
        ok: value.ok === true,
        at: Number.isFinite(value.at) ? value.at : 0,
        ms: Number.isFinite(value.ms) ? value.ms : 0,
        ...typeof value.code === 'string' ? { code: value.code } : {},
        ...typeof value.message === 'string' ? { message: value.message.slice(0, 240) } : {},
        // A permanent failure is the only kind that may be auto-disabled:
        // "rate limited" and "timed out" both mean the channel is reachable.
        permanent: value.permanent === true,
        fails: Number.isFinite(value.fails) ? value.fails : 0,
      }
    }
    return { lastGood, sessions, faults, health }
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

  /**
   * Copy `routes.json` aside before an operation that rewrites its order.
   *
   * Sorting by probe result is the one bulk edit with no undo: the chain order
   * *is* the priority, so a sort silently changes which channel answers first.
   * A dated copy costs 6 KB and makes the button safe to press.
   *
   * @param {string} tag - short label, e.g. `sort`.
   * @returns {string|undefined} the copy's path.
   */
  backupRoutes(tag = 'bak') {
    try {
      const now = new Date()
      const pad = value => String(value).padStart(2, '0')
      // Local time, not ISO/UTC: the person reading the directory compares it
      // with the clock on their taskbar, not with a Z suffix.
      const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
        + `T${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`
      const target = `${this.files.routes}.bak-${tag}-${stamp}`
      fs.copyFileSync(this.files.routes, target)
      // Keep the last five copies of each kind: enough to walk back a mistake,
      // few enough that the directory stays readable.
      const dir = path.dirname(this.files.routes)
      const base = path.basename(this.files.routes)
      const mine = fs.readdirSync(dir)
        .filter(name => name.startsWith(`${base}.bak-${tag}-`))
        .sort()
      for (const stale of mine.slice(0, Math.max(0, mine.length - 5))) {
        try { fs.unlinkSync(path.join(dir, stale)) } catch (err) { /* leave it */ }
      }
      return target
    } catch (error) {
      this.logger?.warn?.('joint-model-picker: cannot back up routes.json')
      return undefined
    }
  }

  /**
   * The copies sitting next to `routes.json`, newest first.
   *
   * The tag is whatever wrote the copy (`sort`, `restore`, `import`), so the
   * panel can say *why* a snapshot exists instead of showing a bare timestamp.
   *
   * @returns {Array<{name: string, tag: string, size: number, at: number}>}
   */
  listBackups() {
    const dir = path.dirname(this.files.routes)
    const base = path.basename(this.files.routes)
    try {
      return fs.readdirSync(dir)
        .filter(name => name.startsWith(`${base}.bak-`))
        .map(name => {
          let size = 0
          let at = 0
          try {
            const info = fs.statSync(path.join(dir, name))
            size = info.size
            at = info.mtimeMs
          } catch (error) { /* a vanished file is simply not listed */ }
          return { name, tag: name.slice(base.length + 5).split('-')[0], size, at }
        })
        .filter(entry => entry.at > 0)
        .sort((left, right) => right.at - left.at)
        .slice(0, 20)
    } catch (error) {
      this.logger?.warn?.('joint-model-picker: cannot list backups')
      return []
    }
  }

  /**
   * Put one copy back.
   *
   * Restoring is itself a rewrite, so the table being replaced is copied aside
   * first: picking the wrong row must not be the last thing that happens to the
   * person's routing.
   *
   * @param {string} name - file name from {@link listBackups}.
   */
  restoreBackup(name) {
    const base = path.basename(this.files.routes)
    // The name arrives from HTTP; accept only what this store itself wrote.
    if (typeof name !== 'string' || !/^[A-Za-z0-9._-]+$/.test(name) || !name.startsWith(`${base}.bak-`)) {
      throw new Error(`not a routes backup: ${String(name)}`)
    }
    const dir = path.dirname(this.files.routes)
    const source = path.join(dir, name)
    if (!fs.existsSync(source)) throw new Error(`no such backup: ${name}`)
    this.backupRoutes('restore')
    fs.copyFileSync(source, this.files.routes)
    this.reloadFromDisk()
    return name
  }

  /**
   * Replace the whole table with a `routes.json` someone handed us.
   *
   * Validated before anything is written, and the previous table is copied
   * aside first — an import is the one action that can delete every route at
   * once, so it has to be both strict and reversible.
   *
   * @param {unknown} payload - parsed JSON, with or without the options wrapper.
   * @returns {{routes: number}}
   */
  importRoutes(payload) {
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('routes.json must be a JSON object')
    }
    const table = payload.routes === undefined ? payload : payload.routes
    if (table === null || typeof table !== 'object' || Array.isArray(table)) {
      throw new Error('routes.json has no routes object')
    }
    const ids = Object.keys(table)
    if (ids.length === 0) throw new Error('routes.json contains no routes')
    for (const id of ids) {
      const route = table[id]
      if (route === null || typeof route !== 'object' || Array.isArray(route)) {
        throw new Error(`route "${id}" is not an object`)
      }
      if (!Array.isArray(route.chain)) throw new Error(`route "${id}" has no chain array`)
      route.chain.forEach((entry, index) => {
        if (typeof entry !== 'string' || parseCandidate(entry) === undefined) {
          throw new Error(`route "${id}" chain[${index}] is not a channel: ${String(entry)}`)
        }
      })
      if (route.disabled !== undefined && !Array.isArray(route.disabled)) {
        throw new Error(`route "${id}" has a disabled field that is not an array`)
      }
    }
    this.backupRoutes('import')
    writeJson(this.files.routes, { ...this.options, ...payload, routes: table })
    this.reloadFromDisk()
    return { routes: Object.keys(this.options.routes).length }
  }

  /** Re-read `routes.json` after something rewrote it underneath us. */
  reloadFromDisk() {
    const onDisk = readJson(this.files.routes) ?? {}
    this.options = this.normalizeOptions({ ...DEFAULT_OPTIONS, ...onDisk })
    this.invalidate()
    return this.options
  }

  /** Persist the resolved table, so the next machine starts from a real table. */
  persistRoutes(table) {
    try {
      writeJson(this.files.routes, { ...this.options, routes: table })
      this.lastWriteError = undefined
      return true
    } catch (error) {
      // Kept, not swallowed: the panel used to answer "已保存" while the disk
      // still held the old table, and the next restart quietly undid the work.
      this.lastWriteError = { at: Date.now(), message: String(error?.message ?? error) }
      this.logger?.warn?.('joint-model-picker: cannot write routes.json')
      this.logger?.warn?.(error)
      return false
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
      // Two global lists, applied at the one place where every road into a
      // chain converges: `hiddenChannels` (deleted by 一键清理失效) and
      // `disabledChannels` (switched off). A channel reachable only as a
      // discovered model has no route to hold its `disabled` flag, so this is
      // the only layer that can silence it.
      const off = new Set(this.options.disabledChannels ?? [])
      const gone = new Set(this.options.hiddenChannels ?? [])
      const keyOf = entry => entry.raw ?? `${entry.provider}/${entry.model}`
      const keepable = entry => !off.has(keyOf(entry)) && !gone.has(keyOf(entry))
      for (const [id, route] of Object.entries(this.options.routes)) {
        // `hidden` takes a route out of the picker, not out of the table: the
        // README promises it still dispatches, and dropping it here made an
        // explicit route answer UNKNOWN_ROUTE while the host happily listed it.
        explicit.set(id, {
          id,
          name: route.name || id,
          ...route.hidden === true ? { hidden: true } : {},
          description: route.description,
          contextWindow: route.contextWindow,
          efforts: route.efforts,
          channelEfforts: route.channelEfforts,
          ...Array.isArray(route.publish) && route.publish.length > 0 ? { publish: route.publish } : {},
          ...route.channelPolicy === undefined ? {} : { channelPolicy: route.channelPolicy },
          chain: route.chain.map(parseCandidate).filter(Boolean).filter(keepable),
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
        if (off.has(`${row.provider}/${row.id}`) || gone.has(`${row.provider}/${row.id}`)) continue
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

  /**
   * Record the answer of one channel probe.
   *
   * Health is cumulative on purpose: `fails` counts consecutive non-answers so
   * the panel can say "失败 3 次" instead of only the last code, and a success
   * resets it to zero. A success also clears the cooldown, because a probe that
   * answered is stronger evidence than a cooldown timer.
   *
   * @param {string} key - `provider/model`.
   * @param {{ok: boolean, ms?: number, code?: string, message?: string, permanent?: boolean}} result
   * @returns {object} the stored record.
   */
  recordHealth(key, result) {
    const previous = this.state.health[key]
    const ok = result.ok === true
    const record = {
      ok,
      at: Date.now(),
      ms: Number.isFinite(result.ms) ? result.ms : 0,
      ...ok ? {} : { code: typeof result.code === 'string' ? result.code : 'PROBE_FAILED' },
      ...!ok && typeof result.message === 'string' ? { message: result.message.slice(0, 240) } : {},
      permanent: ok ? false : result.permanent === true,
      fails: ok ? 0 : (previous?.fails ?? 0) + 1,
    }
    this.state.health[key] = record
    if (ok) delete this.state.faults[key]
    this.persist()
    return record
  }

  /**
   * Drop health records for channels nothing references any more.   *
   * Called after a sweep with the set of live keys: without it, every channel
   * somebody ever added would keep a row in `state.json` forever.
   *
   * @param {Set<string>|string[]} live - keys still present in some chain.
   * @returns {number} how many records were dropped.
   */
  pruneHealth(live) {
    const keep = live instanceof Set ? live : new Set(live ?? [])
    let dropped = 0
    for (const key of Object.keys(this.state.health)) {
      if (keep.has(key)) continue
      delete this.state.health[key]
      dropped += 1
    }
    if (dropped > 0) this.persist()
    return dropped
  }

  /**
   * Forget every health record.
   *
   * A probe that fails for a reason outside the channel — the host is shutting
   * down, the plugin was reloaded mid-sweep — is not evidence about the
   * channel, so the record it leaves behind is noise. This clears the board so
   * the next sweep starts from nothing instead of showing a hundred "failed"
   * badges that all mean the same thing.
   *
   * @returns {number} how many records were dropped.
   */
  clearHealth() {
    const count = Object.keys(this.state.health).length
    this.state.health = {}
    if (count > 0) this.persist()
    return count
  }

  /**
   * Bring one channel back everywhere: inside chains and globally.
   *
   * Re-enabling a channel has to lift both switches, otherwise a key deleted by
   * 一键清理失效 would look enabled in the panel while `table()` kept dropping
   * it — the worst possible state, because the row would be a lie.
   *
   * @param {string} key - `provider/model`.
   * @returns {{routes: number, global: boolean}}
   */
  enableChannel(key) {
    const routes = this.options.routes
    let touchedRoutes = 0
    for (const [id, route] of Object.entries(routes)) {
      const disabled = Array.isArray(route.disabled) ? route.disabled : []
      if (disabled.indexOf(key) === -1) continue
      const next = disabled.filter(entry => entry !== key)
      const copy = { ...route }
      if (next.length > 0) copy.disabled = next
      else delete copy.disabled
      routes[id] = copy
      touchedRoutes += 1
    }
    const off = (this.options.disabledChannels ?? []).filter(entry => entry !== key)
    const gone = (this.options.hiddenChannels ?? []).filter(entry => entry !== key)
    const global = off.length !== (this.options.disabledChannels ?? []).length
      || gone.length !== (this.options.hiddenChannels ?? []).length
    this.options.disabledChannels = off
    this.options.hiddenChannels = gone
    if (touchedRoutes > 0 || global) {
      this.options.routes = routes
      this.persistRoutes(routes)
      this.invalidate()
    }
    return { routes: touchedRoutes, global }
  }

  /**
   * Bring several channels back at once (the bulk bar's "启用").
   *
   * One pass, one write: a per-key loop would rebuild the table once per key and
   * hand the panel a stream of half-applied states while it polls.
   */
  enableChannels(keys) {
    const wanted = new Set((keys ?? []).map(key => String(key).trim()).filter(key => key !== ''))
    if (wanted.size === 0) return { routes: 0, channels: 0 }
    const routes = this.options.routes
    let touchedRoutes = 0
    let channels = 0
    for (const [id, route] of Object.entries(routes)) {
      const disabled = Array.isArray(route.disabled) ? route.disabled : []
      const next = disabled.filter(entry => !wanted.has(entry))
      if (next.length === disabled.length) continue
      channels += disabled.length - next.length
      const copy = { ...route }
      if (next.length > 0) copy.disabled = next
      else delete copy.disabled
      routes[id] = copy
      touchedRoutes += 1
    }
    const off = (this.options.disabledChannels ?? []).filter(entry => !wanted.has(entry))
    const gone = (this.options.hiddenChannels ?? []).filter(entry => !wanted.has(entry))
    const global = off.length !== (this.options.disabledChannels ?? []).length
      || gone.length !== (this.options.hiddenChannels ?? []).length
    this.options.disabledChannels = off
    this.options.hiddenChannels = gone
    if (touchedRoutes > 0 || global) {
      this.options.routes = routes
      this.persistRoutes(routes)
      this.invalidate()
    }
    return { routes: touchedRoutes, channels, global }
  }

  /**
   * Switch these channels off in every route that carries them.
   *
   * `disable` is the reversible half of cleanup: the key stays in `chain`, so the
   * panel still lists it and one click brings it back. This is what the scheduled
   * sweep applies when a channel answers with a permanent failure.
   *
   * @param {Iterable<string>} keys - `provider/model` keys.
   * @returns {{routes: number, channels: number}}
   */
  disableChannels(keys) {
    const wanted = new Set(keys)
    if (wanted.size === 0) return { routes: 0, channels: 0, global: 0 }
    const routes = this.options.routes
    let touchedRoutes = 0
    let touchedChannels = 0
    const matched = new Set()
    for (const [id, route] of Object.entries(routes)) {
      const chainKeys = (route.chain ?? []).map(entry => (typeof entry === 'string' ? entry : entry.raw))
      const hits = chainKeys.filter(key => wanted.has(key))
      if (hits.length === 0) continue
      const disabled = new Set(Array.isArray(route.disabled) ? route.disabled : [])
      let added = 0
      for (const key of hits) {
        matched.add(key)
        if (disabled.has(key)) continue
        disabled.add(key)
        added += 1
      }
      if (added === 0) continue
      routes[id] = { ...route, disabled: [...disabled] }
      touchedRoutes += 1
      touchedChannels += added
    }
    // A channel that is not in any chain still has to obey the switch. Without
    // this the button silently did nothing for discovered-only models, which is
    // exactly the population a probe reports as dead most often.
    const orphan = [...wanted].filter(key => !matched.has(key))
    const off = new Set(this.options.disabledChannels ?? [])
    let addedGlobal = 0
    for (const key of orphan) {
      if (off.has(key)) continue
      off.add(key)
      addedGlobal += 1
    }
    if (addedGlobal > 0) this.options.disabledChannels = [...off]
    if (touchedChannels > 0 || addedGlobal > 0) {
      this.options.routes = routes
      this.persistRoutes(routes)
      this.invalidate()
    }
    return { routes: touchedRoutes, channels: touchedChannels, global: addedGlobal }
  }

  /**
   * Delete these channels from every route's chain.
   *
   * The destructive half of cleanup — the one behind 一键清理失效. A route left
   * with an empty chain is removed outright rather than kept as a model that can
   * never answer.
   *
   * @param {Iterable<string>} keys - `provider/model` keys.
   * @returns {{routes: number, channels: number, dropped: string[]}}
   */
  removeChannels(keys) {
    const wanted = new Set(keys)
    if (wanted.size === 0) return { routes: 0, channels: 0, dropped: [] }
    const routes = this.options.routes
    let touchedRoutes = 0
    let touchedChannels = 0
    const dropped = []
    const matched = new Set()
    for (const [id, route] of Object.entries(routes)) {
      const chainKeys = (route.chain ?? []).map(entry => (typeof entry === 'string' ? entry : entry.raw))
      const keep = chainKeys.filter(key => !wanted.has(key))
      const removed = chainKeys.length - keep.length
      if (removed === 0) continue
      touchedChannels += removed
      for (const key of chainKeys) {
        if (!wanted.has(key)) continue
        matched.add(key)
        dropped.push(`${id}:${key}`)
      }
      if (keep.length === 0) {
        delete routes[id]
        touchedRoutes += 1
        continue
      }
      const disabled = (Array.isArray(route.disabled) ? route.disabled : []).filter(key => !wanted.has(key))
      const next = { ...route, chain: keep }
      if (disabled.length > 0) next.disabled = disabled
      else delete next.disabled
      routes[id] = next
      touchedRoutes += 1
    }
    // Deleting has to stick. A key removed from a chain is still in the host
    // catalog, so `appendDiscovered` would put it straight back on the next
    // rebuild — which is how "已删除" turned into "still dispatched" five
    // seconds later. Every wanted key goes on the hidden list, whether it was
    // in a chain or only reachable as a discovered model.
    const wasOff = new Set(this.options.disabledChannels ?? [])
    const gone = new Set(this.options.hiddenChannels ?? [])
    let addedGlobal = 0
    for (const key of wanted) {
      wasOff.delete(key)
      if (gone.has(key)) continue
      gone.add(key)
      // Counted separately so the panel can say "9 条不在任何链上" and the
      // toast does not double-count a channel it also reports as removed.
      if (!matched.has(key)) addedGlobal += 1
    }
    if (wanted.size > 0) {
      this.options.hiddenChannels = [...gone]
      this.options.disabledChannels = [...wasOff]
    }
    const orphan = [...wanted].filter(key => !matched.has(key))
    if (touchedChannels > 0 || touchedRoutes > 0 || addedGlobal > 0) {
      this.options.routes = routes
      this.persistRoutes(routes)
      this.invalidate()
    }
    return { routes: touchedRoutes, channels: touchedChannels, dropped, global: addedGlobal }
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
      health: { ...this.state.health },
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

/**
 * Clamp the scheduled-probe settings.
 *
 * Every field is independently defaulted, so a hand-edited routes.json with only
 * `{ "autoProbe": { "intervalMs": 600000 } }` keeps the shipped defaults for
 * everything else instead of silently turning the sweep off.
 *
 * @param {object|undefined} input - raw `autoProbe` from routes.json.
 * @returns {{enabled: boolean, intervalMs: number, autoDisable: boolean, concurrency: number, timeoutMs: number}}
 */
/**
 * Trim, drop blanks and dedupe a list of `provider/model` keys.
 *
 * These lists live in routes.json and are edited by hand as often as by the
 * panel, so a stray space or a repeated key must not become a channel that is
 * half-switched-off.
 *
 * @param {unknown} input
 * @returns {string[]}
 */
function normalizeKeyList(input) {
  if (!Array.isArray(input)) return []
  return input
    .filter(entry => typeof entry === 'string' && entry.trim() !== '')
    .map(entry => entry.trim())
    .filter((entry, index, all) => all.indexOf(entry) === index)
}

function normalizeAutoProbe(input) {
  const base = DEFAULT_OPTIONS.autoProbe
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  return {
    enabled: raw.enabled !== false,
    // A floor, not a preference: a 5ms interval would hammer every provider in
    // the table. One minute is the fastest cadence that is still polite.
    intervalMs: Number.isFinite(raw.intervalMs) ? Math.max(60000, Math.floor(raw.intervalMs)) : base.intervalMs,
    autoDisable: raw.autoDisable !== false,
    concurrency: Number.isFinite(raw.concurrency)
      ? Math.min(8, Math.max(1, Math.floor(raw.concurrency)))
      : base.concurrency,
    timeoutMs: Number.isFinite(raw.timeoutMs)
      ? Math.min(120000, Math.max(5000, Math.floor(raw.timeoutMs)))
      : base.timeoutMs,
  }
}

function normalizeRoutes(input) {  const out = {}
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
