/**
 * Picker visibility — keep the model picker short without losing any channel.
 *
 * The Host builds the browser model catalog from `ctx.llm.listProviders()` +
 * `ctx.llm.listModels(provider)` (see `@deepseek-ai/dsh-api-session-controller`,
 * `src/catalog.ts`). There is no supported filter and no config for it: whatever
 * a provider plugin registers is what the picker shows.
 *
 * So this module patches the one seam every catalog consumer goes through —
 * the `listProviders` method on the live `llm` service instance — and filters
 * its result. Dispatch is untouched: `prepareCall` / `stream` / `listModels`
 * still see every provider, which is why the router's own aggregation keeps
 * working, and why a hidden provider is still reachable *through* the router.
 *
 * Consequence worth knowing: `modelAvailable()` in the same catalog module also
 * reads `listProviders()`, so a hidden provider cannot be a Session's own
 * selection — sending a message from a Session pinned to it fails with
 * `session/model-unavailable`. That is why {@link installPickerFilter} always
 * keeps the deployment default provider visible, and why a hidden provider's
 * models are meant to be picked under the router instead.
 *
 * Robustness rule (learned the hard way): never treat the *current* value of
 * `llm.listProviders` as the original. A reload that mounts before the previous
 * instance's disposer ran would capture an already-filtered function as
 * "previous", and restoring it would keep the filter alive for the whole
 * process. The unfiltered truth is read straight off the adapter registry
 * (`llm.adapters`, a Map of `{ provider, adapter }`), and the host's own method
 * is parked once on the instance under {@link ORIGINAL}.
 *
 * @module visibility.js
 */

/** Symbol under which the unfiltered reader is parked on the `llm` instance. */
const ALL_PROVIDERS = Symbol.for('dsh-joint-model-picker.allProviders')

/** Symbol under which the host's own `listProviders` is parked once per instance. */
const ORIGINAL = Symbol.for('dsh-joint-model-picker.pickerOriginal')

/** Marker on this module's replacement, so a remount can tell it from the real one. */
const PATCHED = Symbol.for('dsh-joint-model-picker.pickerPatched')

/**
 * Normalize the `picker` option.
 *
 * `undefined` disables filtering entirely (the default: installing this plugin
 * must not change anybody's picker).
 *
 * @param {object} [picker] - plugin settings: `{ mode, list, alwaysVisible }`.
 * @returns {{mode: 'hide'|'keep', list: Set<string>, alwaysVisible: Set<string>}|null}
 */
export function normalizePicker(picker) {
  if (picker === undefined || picker === null || picker === false) return null
  if (typeof picker !== 'object') return null
  const mode = picker.mode === 'keep' ? 'keep' : 'hide'
  const list = new Set(
    (Array.isArray(picker.list) ? picker.list : [])
      .filter(entry => typeof entry === 'string')
      .map(entry => entry.trim())
      .filter(entry => entry.length > 0),
  )
  const alwaysVisible = new Set(
    (Array.isArray(picker.alwaysVisible) ? picker.alwaysVisible : [])
      .filter(entry => typeof entry === 'string')
      .map(entry => entry.trim())
      .filter(entry => entry.length > 0),
  )
  if (list.size === 0 && alwaysVisible.size === 0) return null
  return { mode, list, alwaysVisible }
}

/**
 * The deployment default's provider, when the host exposes it.
 *
 * Never hidden: the default is what a brand-new Session starts on, and hiding
 * it would make every new Session unsendable until somebody reselects a model.
 *
 * @param {object} ctx - plugin context.
 * @returns {string|undefined} provider id.
 */
function defaultProviderOf(ctx) {
  try {
    const provider = ctx?.get?.('agentDefaultModel')?.currentSelection?.()?.provider
    return typeof provider === 'string' && provider.length > 0 ? provider : undefined
  } catch {
    return undefined
  }
}

/**
 * Providers straight off the adapter registry — the unfiltered truth.
 *
 * `LlmRuntime` keeps its registrations in `private adapters = new Map()`, which
 * at runtime is a plain own property; TypeScript's `private` does not survive
 * compilation. Reading it bypasses any replacement of `listProviders`, so a
 * filter can never become the new baseline.
 *
 * @param {object} llm - the `llm` service.
 * @returns {object[]} provider descriptors, empty when the registry is unreadable.
 */
function providersFromRegistry(llm) {
  const adapters = llm?.adapters
  if (adapters === null || typeof adapters !== 'object' || typeof adapters.values !== 'function') return []
  const out = []
  try {
    for (const registration of adapters.values()) {
      const provider = registration?.provider
      if (provider !== null && typeof provider === 'object' && typeof provider.id === 'string') {
        out.push({ ...provider })
      }
    }
  } catch {
    return []
  }
  return out
}

/**
 * Park the host's own `listProviders` once per `llm` instance.
 *
 * The first caller wins; later mounts reuse the parked one. If the parked
 * function is this module's replacement (an instance that was polluted before
 * this recovery existed), it is dropped in favour of the registry reader.
 *
 * @param {object} llm - the `llm` service.
 * @returns {Function|undefined} the host method, when there is a usable one.
 */
function parkOriginal(llm) {
  let parked = llm?.[ORIGINAL]
  if (parked !== undefined) return typeof parked === 'function' ? parked : undefined
  const current = llm?.listProviders
  parked = typeof current === 'function' && current[PATCHED] !== true ? current : undefined
  try {
    Object.defineProperty(llm, ORIGINAL, { value: parked ?? null, configurable: true, enumerable: false })
  } catch {
    return parked
  }
  return parked
}

/**
 * The unfiltered reader for one `llm` instance: registry first, host method as
 * a fallback for a host that hides its registry.
 *
 * @param {object} llm - the `llm` service.
 * @returns {() => object[]} reader.
 */
function readAllOf(llm) {
  const parked = parkOriginal(llm)
  return () => {
    const rows = providersFromRegistry(llm)
    if (rows.length > 0) return rows
    try {
      const listed = typeof parked === 'function' ? parked.call(llm) : []
      return Array.isArray(listed) ? listed : []
    } catch {
      return []
    }
  }
}

/**
 * Read every provider, filtered or not.
 *
 * Used by the router's own discovery: a hidden provider must still be a channel
 * the router can offer, otherwise hiding would silently delete its models from
 * the aggregate too.
 *
 * @param {object} llm - the `llm` service.
 * @returns {object[]|undefined} all provider descriptors, or `undefined` when no filter is installed.
 */
export function allProvidersOf(llm) {
  try {
    const reader = llm?.[ALL_PROVIDERS]
    return typeof reader === 'function' ? reader() : undefined
  } catch {
    return undefined
  }
}

/**
 * Install the picker filter on the live `llm` service.
 *
 * @param {object} ctx - plugin context carrying `llm`.
 * @param {ReturnType<typeof normalizePicker>} picker - normalized `picker` option.
 * @param {object} [logger] - host logger.
 * @returns {{installed: boolean, visible: () => string[], hidden: () => string[]}}
 */
export function installPickerFilter(ctx, picker, logger) {
  const empty = { installed: false, visible: () => [], hidden: () => [] }
  if (picker === null) return empty
  const llm = ctx?.llm
  if (llm === undefined || typeof llm.listProviders !== 'function') return empty

  const readAll = readAllOf(llm)
  // Publish the unfiltered reader even when a previous mount still owns the
  // patch: discovery must never be starved by a filter.
  try {
    Object.defineProperty(llm, ALL_PROVIDERS, { value: readAll, configurable: true, enumerable: false })
  } catch {
    // A frozen service keeps the filter off entirely — better than half a patch.
    return empty
  }

  const hides = (id) => {
    if (picker.alwaysVisible.has(id)) return false
    if (id === defaultProviderOf(ctx)) return false
    return picker.mode === 'keep' ? !picker.list.has(id) : picker.list.has(id)
  }

  const patched = function listProvidersVisible() {
    return readAll().filter(provider => !hides(provider?.id))
  }
  patched[PATCHED] = true

  const restore = () => {
    try {
      // Always land on the registry reader: a faithful, unfiltered replacement
      // even when the parked host method is missing or was itself a filter.
      llm.listProviders = function listProvidersUnfiltered() {
        return readAll()
      }
      Reflect.deleteProperty(llm, ALL_PROVIDERS)
    } catch {
      // A host that refuses the restore keeps the filter for its lifetime.
    }
  }

  // Already patched by a live instance: do not stack a second filter, but keep
  // the park above so the eventual restore still lands unfiltered.
  if (llm.listProviders[PATCHED] === true) {
    logger?.info?.('joint-model-picker: picker filter already installed by a live instance; reusing it')
  } else {
    try {
      if (typeof ctx.effect === 'function') {
        // `ctx.effect` runs the body synchronously and owns the disposer, so the
        // filter disappears with this plugin instead of leaking into the next mount.
        ctx.effect(function* installVisibility() {
          llm.listProviders = patched
          yield restore
        }, 'joint-model-picker.picker-filter')
      } else {
        llm.listProviders = patched
      }
    } catch (error) {
      restore()
      logger?.warn?.(`joint-model-picker: cannot install the picker filter: ${error?.message ?? error}`)
      return empty
    }
  }

  const visible = visibleOf(llm)
  const hidden = hiddenOf(llm)
  logger?.info?.(
    `joint-model-picker: picker shows ${visible.length} provider(s) [${visible.join(', ')}]`
    + `; hidden ${hidden.length} (${picker.mode} list of ${picker.list.size})`,
  )
  return { installed: true, visible: () => visibleOf(llm), hidden: () => hiddenOf(llm) }
}

/** @param {object} llm @returns {string[]} provider ids the filter lets through. */
function visibleOf(llm) {
  try {
    return (llm.listProviders() ?? []).map(entry => entry?.id).filter(id => typeof id === 'string')
  } catch {
    return []
  }
}

/** @param {object} llm @returns {string[]} provider ids the filter holds back. */
function hiddenOf(llm) {
  const shown = new Set(visibleOf(llm))
  return (allProvidersOf(llm) ?? []).map(entry => entry?.id).filter(id => typeof id === 'string' && !shown.has(id))
}
