/**
 * Dashboard HTTP surface — the read/write half of the panel.
 *
 * Three deliberate choices, copied from the one panel plugin on this machine
 * that is already proven to work:
 *
 * 1. **No new port.** The deployment already serves the GUI from
 *    `127.0.0.1:<port>`; the plugin attaches a prefix route to that server
 *    instead of opening one of its own, so the panel is same-origin with the
 *    page that fetches it and needs no CORS story.
 * 2. **A raw `webServer` route does not inherit DSH Connection auth.** The
 *    route is outside the connection layer, so it carries its own rule: reads
 *    are stateless, and every write first checks that `remoteAddress` is
 *    loopback. That is the whole threat model — a browser tab on the same
 *    machine could otherwise reorder somebody's channel chain.
 * 3. **Two front doors to the same data.** `client.js` renders the panel in
 *    React inside DSH; `DASHBOARD_HTML` below is the same panel as a plain
 *    page, useful when the client bundle is not loaded (and cheap insurance
 *    against the slot API changing shape).
 *
 * Nothing here recomputes routing. Every number comes from
 * `adapter.status()` and `store.snapshot()`; the writes go through
 * `store.persistRoutes()` so the on-disk `routes.json` stays the source of
 * truth and a hand edit is indistinguishable from a panel edit.
 *
 * @module dashboard.mjs
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { canonicalize, parseCandidate, candidateKey } from './store.js'

/**
 * Prefix route base. **No trailing slash**: the webserver's prefix test is
 * `pathname === prefix || pathname.startsWith(prefix + '/')`, so registering
 * `'/joint-model-picker/'` would 404 every child path instead of matching them.
 */
export const DASHBOARD_BASE = '/joint-model-picker'

/** The one route that covers the page, the assets and every API call. */
export const DASHBOARD_ROUTES = [
  { name: 'joint-model-picker-dashboard', kind: 'prefix', path: DASHBOARD_BASE },
]

/** Options the panel is allowed to change. Anything else is read-only there. */
const WRITABLE_OPTIONS = [
  'picker',
  'visibleModels',
  'effortMode',
  'effortMismatch',
  'sticky',
  'stickyScope',
  'showInSidebar',
  'sessionStickyTtlMs',
  'maxSessionSticky',
  'discover',
  'appendDiscovered',
  'includeUndiscovered',
  'cooldownMs',
  'maxCooldownMs',
  'providerPriority',
  'denyProviders',
  'autoProbe',
]

/* --------------------------------------------------------------- plumbing */

function pathnameOf(req) {
  const raw = typeof req?.url === 'string' ? req.url : '/'
  const cut = raw.indexOf('?')
  return cut === -1 ? raw : raw.slice(0, cut)
}

/**
 * Reject a cross-site write.
 *
 * `isLoopback` proves the packet came from this machine — not that the person
 * using it asked for anything. Any page open in the same browser can POST to
 * `127.0.0.1:<port>` without a preflight as long as it keeps the body a
 * "simple" type, and the server would happily delete every route. Two checks
 * close that: a JSON content type (which a browser cannot send cross-origin
 * without a preflight this server never answers) and the Fetch metadata the
 * browser stamps on every request. A local script sends neither, so it passes
 * the loopback gate and still works.
 */
function isTrustedWrite(req) {
  const site = req?.headers?.['sec-fetch-site']
  if (typeof site === 'string' && site !== 'same-origin' && site !== 'none') return false
  const origin = req?.headers?.origin
  if (typeof origin === 'string' && origin !== '') {
    // `null` is what a sandboxed same-page frame and a file:// page send; the
    // content-type rule below is the real barrier, so it does not need a host.
    if (origin !== 'null') {
      let host
      try {
        host = new URL(origin).host
      } catch (error) {
        return false
      }
      if (host !== req.headers.host) return false
    }
  }
  const type = String(req?.headers?.['content-type'] ?? '').toLowerCase()
  return type.startsWith('application/json')
}

function isLoopback(req) {
  const address = req?.socket?.remoteAddress
  if (typeof address !== 'string') return false
  return address === '127.0.0.1'
    || address === '::1'
    || address === '::ffff:127.0.0.1'
    || address.startsWith('127.')
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(html),
  })
  res.end(html)
}

function fail(res, status, code, message) {
  sendJson(res, status, { ok: false, error: { code, message } })
}

/** Read a JSON body with a hard size cap — the panel posts small objects only. */
function readJsonBody(req, limit = 512 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > limit) {
        reject(new Error(`request body exceeds ${limit} bytes`))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text.length === 0) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(text))
      } catch (error) {
        reject(new Error(`invalid JSON body: ${error.message}`))
      }
    })
    req.on('error', reject)
  })
}

/* ------------------------------------------------------------------- views */

/**
 * One row per canonical model, flattened for the panel.
 *
 * `status()` already carries everything worth showing, but it is organised for
 * a machine (a `live[]` array parallel to the chain). The panel reads
 * left-to-right, so the chain is merged with its live/effort/cooling facts here
 * — and if a chain entry has no live counterpart, it is still listed with
 * `live: false` rather than silently vanishing: a channel that stopped
 * existing on *this* machine is exactly what a portable table needs to show.
 */
function routeRows(status) {
  const faults = new Map((status.state?.faults ?? []).map(entry => [entry.key, entry]))
  const health = status.state?.health ?? {}
  const collapsed = new Set(status.state?.options?.collapsedRoutes ?? [])
  // A key switched off by 一键清理失效 has no route flag to carry it, so the row
  // has to consult the global list or the channel would look live again.
  const globalOff = new Set(status.state?.options?.disabledChannels ?? [])
  return (status.routes ?? []).map(route => {
    const cooling = new Map((route.cooling ?? []).map(entry => [entry.key, entry]))
    const live = new Map((route.live ?? []).map(entry => [entry.key, entry]))
    const disabledKeys = new Set(Array.isArray(route.disabled) ? route.disabled : [])
    const lastGood = status.state?.lastGood?.[route.model]
    return {
      id: route.model,
      name: route.name,
      source: route.source,
      hidden: route.hidden === true,
      collapsed: collapsed.has(route.model),
      ladder: route.ladders ?? { mode: 'union', published: [], default: undefined },
      publish: Array.isArray(route.publish) ? route.publish : null,
      channelPolicy: route.channelPolicy ?? {},
      lastDispatch: route.lastDispatch ?? null,
      lastGood: typeof lastGood === 'string' ? lastGood : null,
      channels: (route.chain ?? []).map((raw, index) => {
        const parsed = parseCandidate(raw)
        const key = parsed === undefined ? raw : candidateKey(parsed)
        const cooldown = cooling.get(key)
        const info = live.get(key)
        const probe = health[key]
        // `candidates()` drops cooling channels from `live`, so a chain entry
        // that is merely resting must not read as "does not exist".
        return {
          key,
          provider: parsed?.provider ?? raw,
          model: parsed?.model ?? '',
          order: index,
          live: cooldown === undefined,
          disabled: disabledKeys.has(key) || globalOff.has(key),
          preferred: key === lastGood,
          efforts: info?.efforts ?? [],
          // Last probe: `null` means nobody has asked this channel yet, which
          // the panel prints differently from "asked and failed".
          probe: probe === undefined ? null : {
            ok: probe.ok === true,
            permanent: probe.permanent === true,
            at: probe.at,
            ms: probe.ms,
            fails: probe.fails,
            code: probe.code,
            message: probe.message,
          },
          fault: cooldown === undefined
            ? (faults.get(key) === undefined ? null : { code: faults.get(key).code, count: faults.get(key).count })
            : { code: cooldown.code, retryInMs: cooldown.retryInMs, count: faults.get(key)?.count },
        }
      }),
    }
  })
}

function stateOf({ store, adapter }) {
  return adapter.status().then(status => ({
    ok: true,
    base: DASHBOARD_BASE,
    provider: status.provider,
    options: {
      provider: store.options.provider,
      displayName: store.options.displayName,
      discover: store.options.discover,
      appendDiscovered: store.options.appendDiscovered,
      includeUndiscovered: store.options.includeUndiscovered,
      maxAutoRoutes: store.options.maxAutoRoutes,
      effortMode: store.options.effortMode,
      effortMismatch: store.options.effortMismatch,
      sticky: store.options.sticky,
      stickyScope: store.options.stickyScope,
      showInSidebar: store.options.showInSidebar === true,
      sessionStickyTtlMs: store.options.sessionStickyTtlMs,
      maxSessionSticky: store.options.maxSessionSticky,
      cooldownMs: store.options.cooldownMs,
      maxCooldownMs: store.options.maxCooldownMs,
      providerPriority: store.options.providerPriority,
      denyProviders: store.options.denyProviders,
      picker: store.options.picker === undefined ? null : store.options.picker,
      visibleModels: store.options.visibleModels ?? null,
      autoProbe: store.options.autoProbe,
      collapsedRoutes: store.options.collapsedRoutes ?? [],
      disabledChannels: store.options.disabledChannels ?? [],
      hiddenChannels: store.options.hiddenChannels ?? [],
    },
    files: status.state?.files,
    routes: routeRows(status),
    faults: status.state?.faults ?? [],
    sweep: status.sweep ?? { running: false, total: 0, done: 0 },
    // One flat list so the panel can draw "失效 N" without walking every route.
    health: Object.entries(status.state?.health ?? {}).map(([key, value]) => ({ key, ...value })),
    // A failed write is a fact about the panel, so it travels with the state
    // instead of dying in a log line nobody reads.
    writeError: store.lastWriteError ?? null,
  }))
}

/* ------------------------------------------------------------------- write */

/**
 * Reorder one route's chain.
 *
 * The body carries the *whole* new chain, not a move instruction: the panel
 * knows the rendered order, and a full-chain replacement is the one shape that
 * cannot be applied twice or half-applied. Unknown entries are dropped, so a
 * stale panel cannot resurrect a channel the table no longer has.
 */
/**
 * Put a chain in the order the probes suggest.
 *
 * Free groups are built by pasting twenty channels in, and the order they were
 * pasted in has nothing to do with which one answers. This sorts by the recorded
 * health: channels that answered come first, fastest first; channels with no
 * verdict come next (they are untested, not broken); channels that failed go
 * last, most-recently-failed last. A channel that is switched off stays where it
 * belongs by health — being off is already visible in the row.
 *
 * @returns {{ok: boolean, id?: string, chain?: string[], moved?: number, code?: string, message?: string}}
 */
function applyChainSort(store, body) {
  const id = typeof body?.id === 'string' ? body.id.trim() : ''
  if (id === '') return { ok: false, code: 'BAD_REQUEST', message: 'id is required' }
  const route = store.options.routes[id]
  if (route === undefined) return { ok: false, code: 'NOT_FOUND', message: `route "${id}" is not in routes.json` }
  const chain = Array.isArray(route.chain) ? route.chain : []
  const health = store.snapshot().health ?? {}
  const rank = (key) => {
    const record = health[key]
    if (record === undefined) return [1, 0]
    if (record.ok === true) return [0, record.ms ?? 0]
    return [2, -(record.at ?? 0)]
  }
  const ordered = chain
    .map((key, index) => ({ key, index, rank: rank(key) }))
    .sort((left, right) => {
      const [leftBand, leftValue] = left.rank
      const [rightBand, rightValue] = right.rank
      if (leftBand !== rightBand) return leftBand - rightBand
      if (leftValue !== rightValue) return leftValue - rightValue
      return left.index - right.index
    })
    .map(entry => entry.key)
  const moved = ordered.filter((key, index) => key !== chain[index]).length
  if (moved === 0) return { ok: true, id, chain: ordered, moved: 0 }
  const routes = store.options.routes
  const disabled = Array.isArray(route.disabled) ? route.disabled : []
  const { disabled: _stale, ...rest } = route
  routes[id] = disabled.length > 0 ? { ...rest, chain: ordered, disabled } : { ...rest, chain: ordered }
  store.options.routes = routes
  // Sorting rewrites the priority, and priority is the whole meaning of a
  // chain. Keep a dated copy so the button is safe to press once.
  if (body?.backup !== false) store.backupRoutes?.('sort')
  store.persistRoutes(routes)
  store.invalidate()
  return { ok: true, id, chain: ordered, moved }
}

function applyChainOrder(store, body) {
  const id = typeof body?.id === 'string' ? body.id.trim() : ''
  const chain = Array.isArray(body?.chain) ? body.chain : undefined
  if (id === '' || chain === undefined) return { ok: false, code: 'BAD_REQUEST', message: 'id and chain are required' }
  const routes = store.options.routes
  const route = routes[id]
  if (route === undefined) return { ok: false, code: 'NOT_FOUND', message: `route "${id}" is not in routes.json` }
  const allowed = new Set(route.chain)
  const ordered = chain
    .filter(entry => typeof entry === 'string' && allowed.has(entry))
    .filter((entry, index, all) => all.indexOf(entry) === index)
  if (ordered.length === 0) return { ok: false, code: 'BAD_REQUEST', message: 'the new chain is empty' }
  // A reorder must not strand a `disabled` key on a channel that left the chain.
  const kept = new Set(ordered)
  const disabled = (Array.isArray(route.disabled) ? route.disabled : []).filter(key => kept.has(key))
  const { disabled: _stale, ...rest } = route
  routes[id] = disabled.length > 0 ? { ...rest, chain: ordered, disabled } : { ...rest, chain: ordered }
  store.options.routes = routes
  store.persistRoutes(routes)
  store.invalidate()
  return { ok: true, id, chain: ordered }
}

/**
 * Fold one route into another.
 *
 * The picker shows one entry per route, and two routes that mean the same model
 * (`deepseek-v4.1-flash` and `deepseek-v4.1-flash-261017`) should be one entry
 * with both channels behind it. This is the "cut every channel from A and paste
 * them into B" operation: `target.chain += source.chain`, duplicates skipped,
 * disabled flags carried over.
 *
 * The source is then either hidden (kept in the file, so the merge is
 * reversible) or deleted. Hiding is the default because a merge that eats the
 * other route is not something anybody wants to discover after the fact.
 *
 * @param {object} store - live store.
 * @param {{from?: string, into?: string, mode?: 'hide'|'delete'}} body - request.
 */
function applyRouteMerge(store, body) {
  const from = typeof body?.from === 'string' ? body.from.trim() : ''
  const into = typeof body?.into === 'string' ? body.into.trim() : ''
  const mode = body?.mode === 'delete' ? 'delete' : 'hide'
  if (from === '' || into === '') return { ok: false, code: 'BAD_REQUEST', message: 'from and into are required' }
  if (from === into) return { ok: false, code: 'BAD_REQUEST', message: 'a route cannot be merged into itself' }
  const routes = store.options.routes
  const source = routes[from]
  const target = routes[into]
  if (source === undefined) return { ok: false, code: 'NOT_FOUND', message: `route "${from}" is not in routes.json` }
  if (target === undefined) return { ok: false, code: 'NOT_FOUND', message: `route "${into}" is not in routes.json` }

  const chain = Array.isArray(target.chain) ? [...target.chain] : []
  const before = chain.length
  for (const key of source.chain ?? []) if (!chain.includes(key)) chain.push(key)
  const disabled = new Set(Array.isArray(target.disabled) ? target.disabled : [])
  for (const key of source.disabled ?? []) if (chain.includes(key)) disabled.add(key)

  const next = { ...target, chain }
  const merged = [...disabled].filter(key => chain.includes(key))
  if (merged.length > 0) next.disabled = merged
  else delete next.disabled

  routes[into] = next
  if (mode === 'delete') delete routes[from]
  else routes[from] = { ...source, hidden: true }
  store.options.routes = routes
  store.persistRoutes(routes)
  store.invalidate()
  return { ok: true, from, into, mode, added: chain.length - before, chain, disabled: merged }
}

/**
 * Set the levels one route publishes.
 *
 * `publish` is the last word on the picker's ladder: whatever the channels
 * advertise, only these names are offered. An empty list clears it and hands the
 * decision back to `effortMode`.
 *
 * @param {object} store - live store.
 * @param {{id?: string, publish?: string[]}} body - request.
 */
function applyRoutePublish(store, body) {
  const id = typeof body?.id === 'string' ? body.id.trim() : ''
  if (id === '') return { ok: false, code: 'BAD_REQUEST', message: 'id is required' }
  const routes = store.options.routes
  const route = routes[id]
  if (route === undefined) return { ok: false, code: 'NOT_FOUND', message: `route "${id}" is not in routes.json` }
  const raw = Array.isArray(body?.publish) ? body.publish : []
  const publish = raw
    .map(level => String(level ?? '').trim())
    .filter(level => level.length > 0)
    .filter((level, index, all) => all.indexOf(level) === index)
  const next = { ...route }
  if (publish.length > 0) next.publish = publish
  else delete next.publish
  routes[id] = next
  store.options.routes = routes
  store.persistRoutes(routes)
  store.invalidate()
  return { ok: true, id, publish }
}

/**
 * Set one channel's reasoning policy inside a route.
 *
 * `alias` translates route-level names into that channel's own vocabulary, so a
 * channel speaking `balanced/deep/light` can answer `low/medium/high` like the
 * rest of the chain. `pin` goes further and ignores the caller entirely.
 *
 * Passing `alias: null` (or an empty object) and `pin: null` clears the entry.
 *
 * @param {object} store - live store.
 * @param {{id?: string, key?: string, alias?: object|null, pin?: string|null}} body - request.
 */
function applyChannelPolicy(store, body) {
  const id = typeof body?.id === 'string' ? body.id.trim() : ''
  if (id === '') return { ok: false, code: 'BAD_REQUEST', message: 'id is required' }
  const parsed = parseCandidate(typeof body?.key === 'string' ? body.key.trim() : '')
  if (parsed === undefined) return { ok: false, code: 'BAD_REQUEST', message: 'key must look like "provider/model"' }
  const key = candidateKey(parsed)
  const routes = store.options.routes
  const route = routes[id]
  if (route === undefined) return { ok: false, code: 'NOT_FOUND', message: `route "${id}" is not in routes.json` }
  if (!Array.isArray(route.chain) || !route.chain.includes(key)) {
    return { ok: false, code: 'NOT_FOUND', message: `${key} is not in route "${id}"` }
  }

  const policy = { ...(route.channelPolicy ?? {}) }
  const entry = { ...(policy[key] ?? {}) }
  if (Object.hasOwn(body ?? {}, 'alias')) {
    if (body.alias === null) delete entry.alias
    else if (typeof body.alias === 'object' && !Array.isArray(body.alias)) {
      const alias = {}
      for (const [level, target] of Object.entries(body.alias)) {
        const name = String(level ?? '').trim()
        if (name === '') continue
        alias[name] = target === null || target === '' || target === false ? null : String(target).trim()
      }
      if (Object.keys(alias).length > 0) entry.alias = alias
      else delete entry.alias
    }
  }
  if (Object.hasOwn(body ?? {}, 'pin')) {
    if (body.pin === null || body.pin === '') delete entry.pin
    else entry.pin = String(body.pin).trim()
  }
  if (Object.keys(entry).length > 0) policy[key] = entry
  else delete policy[key]

  const next = { ...route }
  if (Object.keys(policy).length > 0) next.channelPolicy = policy
  else delete next.channelPolicy
  routes[id] = next
  store.options.routes = routes
  store.persistRoutes(routes)
  store.invalidate()
  return { ok: true, id, key, policy: policy[key] ?? null, channelPolicy: next.channelPolicy ?? {} }
}

/**
 * Hide or show one route in the picker.
 *
 * Only an explicit `routes[id].hidden` flag is toggled — discovery decides the
 * rest, and `visibleModels` (when set) keeps priority, so a route enabled here
 * still will not appear if the curated list excludes it. The panel says so
 * instead of letting the checkbox look broken.
 */
/**
 * Fold or unfold route cards in the panel.
 *
 * The fold is a panel opinion, not a routing fact, so it lives in
 * `options.collapsedRoutes` and never touches `routes.json`. That matters for
 * discovered routes: they have no entry there, and folding twenty of them must
 * not materialise twenty routes.
 *
 * `all: true` folds (or unfolds) every route the panel can currently see, which
 * is the only way to fold a hundred cards by hand-free clicks.
 *
 * @param {object} store
 * @param {{id?: string, collapsed?: boolean, all?: boolean}} body
 */
function applyRouteCollapse(store, body) {
  const collapsed = body?.collapsed !== false
  const current = new Set(store.options.collapsedRoutes ?? [])
  if (body?.all === true) {
    const ids = (store.routesCache?.value === undefined
      ? []
      : [...store.routesCache.value.keys()])
    if (collapsed) {
      for (const id of ids) current.add(id)
    } else {
      current.clear()
    }
    store.options.collapsedRoutes = [...current]
    store.persistRoutes(store.options.routes)
    store.invalidate()
    return { ok: true, all: true, collapsed, count: current.size }
  }
  const id = typeof body?.id === 'string' ? body.id.trim() : ''
  if (id === '') return { ok: false, code: 'BAD_REQUEST', message: 'id is required' }
  if (collapsed) current.add(id)
  else current.delete(id)
  store.options.collapsedRoutes = [...current]
  store.persistRoutes(store.options.routes)
  store.invalidate()
  return { ok: true, id, collapsed, count: current.size }
}

function applyRouteVisibility(store, body) {
  const id = typeof body?.id === 'string' ? body.id.trim() : ''
  const hidden = body?.hidden === true
  if (id === '') return { ok: false, code: 'BAD_REQUEST', message: 'id is required' }
  const routes = store.options.routes
  const route = routes[id]
  if (route !== undefined) {
    routes[id] = hidden ? { ...route, hidden: true } : (() => {
      const { hidden: _ignored, ...rest } = route
      return rest
    })()
    store.options.routes = routes
    store.persistRoutes(routes)
    store.invalidate()
    return { ok: true, id, hidden }
  }
  // A discovered route has no entry in `routes.json` yet. Materialise it as a
  // hidden route over its current chain so the flag has somewhere to live.
  const table = store.routesCache?.value
  const chain = table?.get?.(id)?.chain?.map(entry => entry.raw)
  if (!Array.isArray(chain) || chain.length === 0) {
    return { ok: false, code: 'NOT_FOUND', message: `route "${id}" is not in the table` }
  }
  routes[id] = hidden
    ? { name: table.get(id).name ?? id, hidden: true, chain }
    : { name: table.get(id).name ?? id, chain }
  store.options.routes = routes
  store.persistRoutes(routes)
  store.invalidate()
  return { ok: true, id, hidden, materialised: true }
}

/**
 * Add, remove, disable or enable one channel inside a single route.
 *
 * This is the panel's per-row control, so it is deliberately narrow: the route
 * keeps its identity and every other channel keeps its position. A discovered
 * route has no entry in `routes.json` yet; editing one materialises it over its
 * current chain first, which is the same thing the visibility toggle does.
 *
 * `disable` keeps the channel in `chain` (so the panel can list it and switch
 * it back on) and records its key in `disabled`; dispatch skips it.
 *
 * @param {object} store - the live route store.
 * @param {object} body - `{ id, action: 'add'|'remove'|'disable'|'enable', key }`.
 */
async function applyRouteChannel(store, body) {
  const id = typeof body?.id === 'string' ? body.id.trim() : ''
  const action = typeof body?.action === 'string' ? body.action : ''
  const parsed = parseCandidate(typeof body?.key === 'string' ? body.key.trim() : '')
  if (id === '') return { ok: false, code: 'BAD_REQUEST', message: 'id is required' }
  if (parsed === undefined) return { ok: false, code: 'BAD_REQUEST', message: 'key must look like "provider/model"' }
  if (['add', 'remove', 'disable', 'enable'].indexOf(action) === -1) {
    return { ok: false, code: 'BAD_REQUEST', message: 'action must be add, remove, disable or enable' }
  }
  const key = candidateKey(parsed)

  const routes = store.options.routes
  let route = routes[id]
  let materialised = false
  if (route === undefined) {
    // A discovered route: freeze its current chain into routes.json so the
    // edit has somewhere to live. Nothing else about it changes.
    const table = await store.table()
    const row = table.get(id)
    if (row === undefined) return { ok: false, code: 'NOT_FOUND', message: `route "${id}" is not in the table` }
    route = {
      name: row.name ?? id,
      chain: row.chain.map(entry => entry.raw ?? `${entry.provider}/${entry.model}`),
      ...(row.hidden === true ? { hidden: true } : {}),
      ...(Array.isArray(row.disabled) && row.disabled.length > 0 ? { disabled: [...row.disabled] } : {}),
    }
    materialised = true
  }

  const chain = Array.isArray(route.chain) ? [...route.chain] : []
  const disabled = Array.isArray(route.disabled) ? [...route.disabled] : []
  const at = chain.indexOf(key)

  if (action === 'add') {
    if (at === -1) {
      const catalog = await store.catalog()
      const known = new Set(catalog.providers ?? [])
      if (parsed.provider !== store.options.provider && !known.has(parsed.provider)) {
        return { ok: false, code: 'UNKNOWN_PROVIDER', message: `provider not served right now: ${parsed.provider}` }
      }
      chain.push(key)
    }
    // Adding has to undo an earlier global decision, or the table filter drops
    // the row the person just added and the add looks like it did nothing.
    store.enableChannel?.(key)
    const off = disabled.indexOf(key)
    if (off !== -1) disabled.splice(off, 1)
  } else if (action === 'remove') {
    if (at === -1) return { ok: false, code: 'NOT_FOUND', message: `${key} is not in route "${id}"` }
    if (chain.length === 1) {
      return { ok: false, code: 'BAD_REQUEST', message: 'that is the last channel; delete the whole route instead' }
    }
    chain.splice(at, 1)
    const off = disabled.indexOf(key)
    if (off !== -1) disabled.splice(off, 1)
  } else if (action === 'disable') {
    if (at === -1) return { ok: false, code: 'NOT_FOUND', message: `${key} is not in route "${id}"` }
    if (disabled.indexOf(key) === -1) disabled.push(key)
  } else if (action === 'enable') {
    // Lift the global switches too: a key deleted by 一键清理失效 must not look
    // enabled here while `table()` keeps dropping it.
    store.enableChannel(key)
    const off = disabled.indexOf(key)
    if (off !== -1) disabled.splice(off, 1)
  }

  const next = { ...route, chain }
  if (disabled.length > 0) next.disabled = disabled
  else delete next.disabled
  routes[id] = next
  store.options.routes = routes
  store.persistRoutes(routes)
  store.invalidate()
  return { ok: true, id, action, key, chain, disabled, materialised }
}

/**
 * Create or replace one route.
 *
 * The body carries the *whole* route (`{ id, name, description, contextWindow,
 * efforts, channelEfforts, hidden, chain }`), never a patch: a full replacement
 * is the one shape that cannot half-apply, and it is exactly what the panel
 * renders — one row, one form, one save.
 *
 * Channels are deliberately **not** deduplicated across routes. One channel
 * serving several routes is the normal case ("一个通道可以被很多个路由用"), so a
 * route that shares every leg with another one is legal and expected. Only a
 * repeat *inside a single chain* is dropped, because that can only be a paste
 * slip and it would make the ladder try the same leg twice.
 *
 * The provider check runs against the live catalog: `store.hasProvider()`
 * answers `true` for anything while the catalog is cold, so writing a route
 * over a provider that no longer exists would silently produce a channel that
 * `candidates()` skips forever. Awaiting `store.catalog()` first turns that
 * into a rejection the panel can show.
 */
async function applyRouteUpsert(store, body) {
  const id = typeof body?.id === 'string' ? body.id.trim() : ''
  if (id === '') return { ok: false, code: 'BAD_REQUEST', message: 'id is required' }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) {
    return { ok: false, code: 'BAD_REQUEST', message: `id "${id}" may only contain letters, digits, dot, dash and underscore` }
  }
  if (!Array.isArray(body?.chain)) return { ok: false, code: 'BAD_REQUEST', message: 'chain must be an array of "provider/model"' }

  const parsed = []
  const rejected = []
  for (const entry of body.chain) {
    const candidate = parseCandidate(entry)
    if (candidate === undefined) {
      rejected.push(typeof entry === 'string' ? entry : String(entry))
      continue
    }
    parsed.push(candidate)
  }
  if (parsed.length === 0) {
    return {
      ok: false,
      code: 'BAD_REQUEST',
      message: rejected.length > 0
        ? `no usable channel; each entry must look like "provider/model" (rejected: ${rejected.join(', ')})`
        : 'chain must name at least one provider/model',
    }
  }

  const catalog = await store.catalog()
  const known = new Set(catalog.providers ?? [])
  const unknown = parsed.filter(candidate => candidate.provider !== store.options.provider && !known.has(candidate.provider))
  if (unknown.length > 0) {
    return {
      ok: false,
      code: 'UNKNOWN_PROVIDER',
      message: `provider not served right now: ${[...new Set(unknown.map(c => c.provider))].join(', ')}`,
    }
  }

  const chain = parsed
    .map(candidate => candidateKey(candidate))
    .filter((entry, index, all) => all.indexOf(entry) === index)

  // A full replace may carry the switched-off set too; keys outside the new
  // chain are dropped rather than left dangling.
  const disabled = (Array.isArray(body?.disabled) ? body.disabled : [])
    .map(parseCandidate)
    .filter(Boolean)
    .map(candidate => candidateKey(candidate))
    .filter((entry, index, all) => all.indexOf(entry) === index && chain.includes(entry))

  const next = { name: typeof body?.name === 'string' && body.name.trim() ? body.name.trim() : id }
  if (typeof body?.description === 'string' && body.description.trim()) next.description = body.description.trim()
  if (Number.isFinite(body?.contextWindow) && body.contextWindow > 0) next.contextWindow = Math.floor(body.contextWindow)
  if (body?.efforts && typeof body.efforts === 'object' && !Array.isArray(body.efforts)) next.efforts = body.efforts
  if (body?.channelEfforts && typeof body.channelEfforts === 'object' && !Array.isArray(body.channelEfforts)) {
    next.channelEfforts = body.channelEfforts
  }
  if (body?.hidden === true) next.hidden = true
  if (disabled.length > 0) next.disabled = disabled
  next.chain = chain

  const routes = store.options.routes
  const created = routes[id] === undefined
  routes[id] = next
  store.options.routes = routes
  store.persistRoutes(routes)
  store.invalidate()
  return { ok: true, id, created, chain, rejected }
}

/**
 * Delete one route.
 *
 * Only an entry in `routes.json` can be deleted — a discovered route lives in
 * the host catalog and has nothing to remove, so the answer points at the
 * visibility toggle instead of pretending the deletion worked.
 */
function applyRouteDelete(store, body) {
  const id = typeof body?.id === 'string' ? body.id.trim() : ''
  if (id === '') return { ok: false, code: 'BAD_REQUEST', message: 'id is required' }
  const routes = store.options.routes
  if (routes[id] === undefined) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      message: `route "${id}" is not in routes.json (a discovered route is hidden with the picker toggle, not deleted)`,
    }
  }
  delete routes[id]
  store.options.routes = routes
  store.persistRoutes(routes)
  store.invalidate()
  return { ok: true, id }
}

/** Patch a whitelist of options; everything else is refused rather than ignored. */
function applyOptions(store, body) {
  const changed = {}
  const rejected = []
  for (const [key, value] of Object.entries(body ?? {})) {
    if (!WRITABLE_OPTIONS.includes(key)) {
      rejected.push(key)
      continue
    }
    if (key === 'picker') {
      if (value === null || value === false) {
        if (store.options.picker !== undefined) {
          delete store.options.picker
          changed.picker = null
        }
        continue
      }
      if (typeof value !== 'object' || Array.isArray(value)) {
        rejected.push(key)
        continue
      }
      const mode = value.mode === 'keep' ? 'keep' : 'hide'
      const list = (Array.isArray(value.list) ? value.list : [])
        .filter(entry => typeof entry === 'string')
        .map(entry => entry.trim())
        .filter(entry => entry.length > 0)
      const alwaysVisible = (Array.isArray(value.alwaysVisible) ? value.alwaysVisible : [])
        .filter(entry => typeof entry === 'string')
        .map(entry => entry.trim())
        .filter(entry => entry.length > 0)
      store.options.picker = { mode, list: [...new Set(list)], alwaysVisible: [...new Set(alwaysVisible)] }
      changed.picker = store.options.picker
      continue
    }
    if (key === 'visibleModels') {
      if (value === null) {
        delete store.options.visibleModels
        changed.visibleModels = null
        continue
      }
      if (!Array.isArray(value)) {
        rejected.push(key)
        continue
      }
      store.options.visibleModels = value
        .filter(entry => typeof entry === 'string' && entry.trim().length > 0)
        .map(entry => entry.trim())
      changed.visibleModels = store.options.visibleModels
      continue
    }
    if (key === 'effortMode') {
      if (value !== 'union' && value !== 'primary' && value !== 'intersection') {
        rejected.push(key)
        continue
      }
      store.options.effortMode = value
      changed.effortMode = value
      continue
    }
    if (key === 'effortMismatch') {
      if (value !== 'drop' && value !== 'skip') {
        rejected.push(key)
        continue
      }
      store.options.effortMismatch = value
      changed.effortMismatch = value
      continue
    }
    if (key === 'stickyScope') {
      if (value !== 'global' && value !== 'session') {
        rejected.push(key)
        continue
      }
      store.options.stickyScope = value
      changed.stickyScope = value
      continue
    }
    if (key === 'sessionStickyTtlMs' || key === 'maxSessionSticky' || key === 'cooldownMs' || key === 'maxCooldownMs' || key === 'maxAutoRoutes') {
      if (!Number.isFinite(value) || value < 0) {
        rejected.push(key)
        continue
      }
      if (key === 'maxSessionSticky') {
        if (value < 1) {
          rejected.push(key)
          continue
        }
        store.options.maxSessionSticky = Math.floor(value)
        changed.maxSessionSticky = store.options.maxSessionSticky
        continue
      }
      store.options[key] = Math.floor(value)
      changed[key] = store.options[key]
      continue
    }
    if (key === 'sticky' || key === 'discover' || key === 'appendDiscovered' || key === 'includeUndiscovered' || key === 'showInSidebar') {
      if (typeof value !== 'boolean') {
        rejected.push(key)
        continue
      }
      store.options[key] = value
      changed[key] = value
      continue
    }
    if (key === 'autoProbe') {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        rejected.push(key)
        continue
      }
      const next = { ...store.options.autoProbe }
      if (typeof value.enabled === 'boolean') next.enabled = value.enabled
      if (typeof value.autoDisable === 'boolean') next.autoDisable = value.autoDisable
      if (Number.isFinite(value.intervalMs) && value.intervalMs >= 0) next.intervalMs = Math.floor(value.intervalMs)
      if (Number.isFinite(value.concurrency)) next.concurrency = value.concurrency
      if (Number.isFinite(value.timeoutMs)) next.timeoutMs = value.timeoutMs
      // Round-trip through the store's own clamp so the panel cannot write a
      // 1ms interval or a 9-way burst even if it asks for one.
      store.options.autoProbe = store.normalizeOptions({ ...store.options, autoProbe: next }).autoProbe
      changed.autoProbe = store.options.autoProbe
      continue
    }
    if (key === 'providerPriority' || key === 'denyProviders') {
      if (!Array.isArray(value)) {
        rejected.push(key)
        continue
      }
      const list = value.filter(entry => typeof entry === 'string' && entry.trim().length > 0).map(entry => entry.trim())
      store.options[key] = key === 'denyProviders' ? list : [...new Set(list)]
      changed[key] = store.options[key]
      continue
    }
  }
  if (Object.keys(changed).length > 0) {
    // Options live in the *same* file as the routes. Persisting the table keeps
    // them; keeping them in memory only would be lost on the next restart.
    store.persistRoutes(store.options.routes)
    store.invalidate()
  }
  return { ok: true, changed, rejected }
}

/* ------------------------------------------------------------------ router */

/**
 * Handle one dashboard request.
 * @param {string} relPath - pathname with the dashboard prefix already removed.
 * @param {object} req - the node request.
 * @param {object} res - the node response.
 * @param {{store: object, adapter: object}} services - live router services.
 */
async function handleRequest(relPath, req, res, services) {
  const method = (req.method ?? 'GET').toUpperCase()
  const path = relPath === '' ? '/' : relPath

  if (path === '/' || path === '/index.html') {
    if (method !== 'GET' && method !== 'HEAD') return fail(res, 405, 'METHOD_NOT_ALLOWED', 'GET only')
    return sendHtml(res, 200, DASHBOARD_HTML)
  }

  if (path === '/api/state') {
    if (method !== 'GET') return fail(res, 405, 'METHOD_NOT_ALLOWED', 'GET only')
    return sendJson(res, 200, await stateOf(services))
  }

  // The provider/model catalog behind the "new route" form. Read-only, and the
  // same sensitivity as `/api/state`, so it sits with the other GET endpoints
  // rather than behind the write-only loopback gate below. `store.catalog()`
  // caches for a minute, so opening the form repeatedly costs nothing.
  if (path === '/api/catalog') {
    if (method !== 'GET') return fail(res, 405, 'METHOD_NOT_ALLOWED', 'GET only')
    const catalog = await services.store.catalog()
    return sendJson(res, 200, {
      ok: true,
      provider: services.store.options.provider ?? null,
      providers: catalog.providers ?? [],
      models: catalog.models ?? [],
    })
  }

  // A copy of routes.json as a download: the migration path without a terminal.
  // Read-only, same sensitivity as `/api/state`, so it sits with the GET group.
  if (path === '/api/export') {
    if (method !== 'GET') return fail(res, 405, 'METHOD_NOT_ALLOWED', 'GET only')
    const body = JSON.stringify({ ...services.store.options }, null, 2)
    res.statusCode = 200
    res.setHeader?.('content-type', 'application/json; charset=utf-8')
    res.setHeader?.('content-disposition', 'attachment; filename="routes.json"')
    res.setHeader?.('cache-control', 'no-store')
    res.end?.(body)
    return true
  }

  // The copies `backupRoutes` left behind (sort, import, restore). Read-only and
  // the same sensitivity as `/api/state`, so the panel can show what a restore
  // would put back *before* offering the button.
  if (path === '/api/backups') {
    if (method !== 'GET') return fail(res, 405, 'METHOD_NOT_ALLOWED', 'GET only')
    return sendJson(res, 200, { ok: true, backups: services.store.listBackups() })
  }

  // Every remaining endpoint writes. Loopback only, and same-origin only.
  if (path.startsWith('/api/')) {
    if (!isLoopback(req)) {
      return fail(res, 403, 'LOOPBACK_ONLY', 'this endpoint only accepts requests from the local machine')
    }
    if (method !== 'POST') return fail(res, 405, 'METHOD_NOT_ALLOWED', 'POST only')
    if (!isTrustedWrite(req)) {
      return fail(res, 403, 'CROSS_SITE_BLOCKED',
        'writes need content-type: application/json and must come from this page')
    }
    let body
    try {
      body = await readJsonBody(req)
    } catch (error) {
      return fail(res, 400, 'BAD_BODY', error.message)
    }
    const { store } = services
    if (path === '/api/chain/sort') {
      // `id` names one route; no id sorts every file-backed route at once, which
      // is what the hero button does after a sweep.
      if (typeof body?.id === 'string' && body.id.trim() !== '') {
        const result = applyChainSort(store, body)
        if (result.ok !== true) return fail(res, 400, result.code, result.message)
        return sendJson(res, 200, { ...result, state: await stateOf(services) })
      }
      const moved = []
      // One copy for the whole operation, not one per route.
      store.backupRoutes?.('sort')
      for (const id of Object.keys(store.options.routes ?? {})) {
        const result = applyChainSort(store, { id, backup: false })
        if (result.ok === true && result.moved > 0) moved.push({ id, moved: result.moved })
      }
      return sendJson(res, 200, {
        ok: true,
        all: true,
        routes: moved.length,
        moved: moved.reduce((sum, entry) => sum + entry.moved, 0),
        detail: moved,
        state: await stateOf(services),
      })
    }
    if (path === '/api/chain') {
      const result = applyChainOrder(store, body)
      if (result.ok !== true) return fail(res, 400, result.code, result.message)
      return sendJson(res, 200, { ...result, state: await stateOf(services) })
    }
    if (path === '/api/route') {
      const result = await applyRouteUpsert(store, body)
      if (result.ok !== true) return fail(res, 400, result.code, result.message)
      return sendJson(res, 200, { ...result, state: await stateOf(services) })
    }
    if (path === '/api/route/delete') {
      const result = applyRouteDelete(store, body)
      if (result.ok !== true) return fail(res, 400, result.code, result.message)
      return sendJson(res, 200, { ...result, state: await stateOf(services) })
    }
    if (path === '/api/route/channel') {
      const result = await applyRouteChannel(store, body)
      if (result.ok !== true) return fail(res, 400, result.code, result.message)
      return sendJson(res, 200, { ...result, state: await stateOf(services) })
    }
    if (path === '/api/route/merge') {
      const result = applyRouteMerge(store, body)
      if (result.ok !== true) return fail(res, 400, result.code, result.message)
      return sendJson(res, 200, { ...result, state: await stateOf(services) })
    }
    if (path === '/api/route/publish') {
      const result = applyRoutePublish(store, body)
      if (result.ok !== true) return fail(res, 400, result.code, result.message)
      return sendJson(res, 200, { ...result, state: await stateOf(services) })
    }
    if (path === '/api/route/policy') {
      const result = applyChannelPolicy(store, body)
      if (result.ok !== true) return fail(res, 400, result.code, result.message)
      return sendJson(res, 200, { ...result, state: await stateOf(services) })
    }
    if (path === '/api/collapse') {
      const result = applyRouteCollapse(store, body)
      if (result.ok !== true) return fail(res, 400, result.code, result.message)
      return sendJson(res, 200, { ...result, state: await stateOf(services) })
    }
    if (path === '/api/visibility') {
      const result = applyRouteVisibility(store, body)
      if (result.ok !== true) return fail(res, 400, result.code, result.message)
      return sendJson(res, 200, { ...result, state: await stateOf(services) })
    }
    if (path === '/api/restore') {
      // Restore a snapshot the store itself wrote; the name is validated there.
      const name = typeof body?.name === 'string' ? body.name.trim() : ''
      if (name === '') return fail(res, 400, 'BAD_REQUEST', 'name is required')
      try {
        const restored = store.restoreBackup(name)
        services.logger?.info?.(`model-ladder: restored ${restored}`)
        return sendJson(res, 200, { ok: true, restored, state: await stateOf(services) })
      } catch (error) {
        return fail(res, 400, 'RESTORE_FAILED', error?.message ?? 'cannot restore the backup')
      }
    }
    if (path === '/api/import') {
      // The body is a whole routes.json — the same file `/api/export` hands out.
      // Accept it bare, or wrapped as `{ payload }` when a caller wants to add
      // its own envelope fields.
      const payload = body?.routes !== undefined ? body : body?.payload
      try {
        const result = store.importRoutes(payload)
        services.logger?.info?.(`model-ladder: imported ${result.routes} route(s)`)
        return sendJson(res, 200, { ok: true, ...result, state: await stateOf(services) })
      } catch (error) {
        return fail(res, 400, 'IMPORT_FAILED', error?.message ?? 'cannot import this file')
      }
    }
    if (path === '/api/options') {
      const result = applyOptions(store, body)
      return sendJson(res, 200, { ...result, state: await stateOf(services) })
    }
    if (path === '/api/cooldown/clear') {
      const key = typeof body?.key === 'string' ? body.key.trim() : ''
      if (key === '') return fail(res, 400, 'BAD_REQUEST', 'key is required')
      const cleared = store.clearFault(key)
      return sendJson(res, 200, { ok: true, key, cleared, state: await stateOf(services) })
    }
    if (path === '/api/cooldown/clear-all') {
      const keys = (services.store.snapshot().faults ?? []).map(entry => entry.key)
      let cleared = 0
      for (const key of keys) if (store.clearFault(key)) cleared += 1
      return sendJson(res, 200, { ok: true, cleared, state: await stateOf(services) })
    }
    if (path === '/api/health') {
      // Bulk health action. `keys` is optional: without it the target set is
      // every channel the last probe marked as permanently gone, which is what
      // the panel's "一键清理失效" button sends.
      const action = typeof body?.action === 'string' ? body.action.trim() : ''
      const health = store.snapshot().health ?? {}
      const dead = Object.entries(health)
        .filter(([, record]) => record.permanent === true)
        .map(([key]) => key)
      const requested = Array.isArray(body?.keys)
        ? body.keys.filter(entry => typeof entry === 'string' && entry.trim() !== '').map(entry => entry.trim())
        : []
      const keys = requested.length > 0 ? [...new Set(requested)] : dead
      if (action === 'disable' || action === 'clean') {
        if (keys.length === 0) {
          return sendJson(res, 200, { ok: true, action, keys, changed: 0, state: await stateOf(services) })
        }
        const result = action === 'disable' ? store.disableChannels(keys) : store.removeChannels(keys)
        services.logger?.info?.(`model-ladder: ${action} ${keys.length} invalid channel(s) (${result.channels})`)
        return sendJson(res, 200, { ok: true, action, keys, ...result, state: await stateOf(services) })
      }
      if (action === 'reset') {
        // Start the board over: a sweep interrupted by a reload leaves verdicts
        // that describe the host, not the channels.
        const dropped = store.clearHealth()
        return sendJson(res, 200, { ok: true, action, keys: [], changed: 0, dropped, state: await stateOf(services) })
      }
      if (action === 'recheck') {
        if (typeof services.adapter.probeChannel !== 'function') {
          return fail(res, 501, 'UNSUPPORTED', 'this build cannot probe channels')
        }
        if (keys.length === 0) {
          return sendJson(res, 200, { ok: true, action, keys, results: [], state: await stateOf(services) })
        }
        const results = []
        // Sequential on purpose: "recheck the dead ones" is a small set and each
        // row updates the panel as it lands.
        for (const key of keys) {
          const parsed = parseCandidate(key)
          if (parsed === undefined) continue
          results.push(await services.adapter.probeChannel(parsed.provider, parsed.model))
        }
        return sendJson(res, 200, { ok: true, action, keys, results, state: await stateOf(services) })
      }
      return fail(res, 400, 'BAD_REQUEST', `unknown health action "${action}"`)
    }
    if (path === '/api/channels/bulk') {
      // One request for a whole selection. The panel used to need one POST per
      // row, and its 15s poll could paint half-applied states in between.
      const action = typeof body?.action === 'string' ? body.action.trim() : ''
      const requested = Array.isArray(body?.keys)
        ? body.keys
          .filter(entry => typeof entry === 'string' && entry.trim() !== '')
          .map(entry => entry.trim())
        : []
      const keys = [...new Set(requested)].filter(key => parseCandidate(key) !== undefined)
      if (keys.length === 0) return fail(res, 400, 'BAD_REQUEST', 'keys must list at least one "provider/model"')
      if (['disable', 'enable', 'remove'].indexOf(action) === -1) {
        return fail(res, 400, 'BAD_REQUEST', 'action must be disable, enable or remove')
      }
      if (action === 'remove') {
        // Same lesson as the per-row delete: keep a copy before a wide edit.
        store.backupRoutes?.('bulk')
      }
      const result = action === 'disable'
        ? store.disableChannels(keys)
        : action === 'enable'
          ? store.enableChannels(keys)
          : store.removeChannels(keys)
      services.logger?.info?.(`model-ladder: bulk ${action} ${keys.length} channel(s)`)
      return sendJson(res, 200, { ok: true, action, keys, ...result, state: await stateOf(services) })
    }
    if (path === '/api/probe') {
      // The startup probe drives one real request through the table. It is a
      // write because it spends quota and moves cooldown state.
      // `all: true` probes every channel directly (bypassing routing, so a dead
      // head cannot mask the rest of the chain).
      if (body?.all === true && typeof services.adapter.probeAllChannels === 'function') {
        // `scheduled: true` applies `autoDisable` — the panel uses it for the
        // "run the scheduled check now" path; a plain 探测全部 never mutates a
        // chain behind the user's back.
        const report = await services.adapter.probeAllChannels({
          scheduled: body?.scheduled === true,
          staleMs: 0,
          ...(Number.isFinite(body?.concurrency) ? { concurrency: body.concurrency } : {}),
        })
        return sendJson(res, 200, { ok: true, report, state: await stateOf(services) })
      }
      if (typeof body?.channel === 'string' && body.channel.trim() !== ''
        && typeof services.adapter.probeChannel === 'function') {
        const parsed = parseCandidate(body.channel.trim())
        if (parsed === undefined) return fail(res, 400, 'BAD_REQUEST', `cannot parse channel "${body.channel}"`)
        const result = await services.adapter.probeChannel(parsed.provider, parsed.model)
        return sendJson(res, 200, { ok: true, result, state: await stateOf(services) })
      }
      if (typeof services.adapter.selfCheck !== 'function') {
        return fail(res, 501, 'UNSUPPORTED', 'this build has no self-check')
      }
      // `model` names one route to probe; without it the adapter picks the
      // first route that has a live channel. `effort` pins the reasoning level.
      const report = await services.adapter.selfCheck({
        ...(typeof body?.model === 'string' && body.model.trim() !== '' ? { model: body.model.trim() } : {}),
        ...(typeof body?.effort === 'string' && body.effort.trim() !== '' ? { effort: body.effort.trim() } : {}),
      })
      return sendJson(res, 200, { ok: true, report, state: await stateOf(services) })
    }
    return fail(res, 404, 'NOT_FOUND', `unknown endpoint ${path}`)
  }

  return fail(res, 404, 'NOT_FOUND', `unknown path ${path}`)
}

/**
 * Attach the dashboard to the host webserver.
 *
 * The service may not exist yet (plugin order is not guaranteed), so the mount
 * goes through `ctx.inject(['webServer'], ...)` when available. The registration
 * itself is wrapped in `ctx.effect`: `register()` returns a disposer, and the
 * webserver outlives this plugin — without the effect, disabling the plugin
 * would leave the route serving and re-enabling it would double-register.
 *
 * @param {object} ctx - plugin context.
 * @param {{store: object, adapter: object, logger?: object}} services - live router services.
 * @returns {{installed: boolean, base: string}}
 */
export function registerDashboard(ctx, services) {
  const empty = { installed: false, base: DASHBOARD_BASE }
  const logger = services?.logger ?? ctx?.logger
  const handler = async (req, res) => {
    try {
      const pathname = pathnameOf(req)
      // The registry may hand us the full pathname (an exact route) or the
      // already-stripped remainder (a prefix route). Accept both spellings.
      const candidates = [pathname]
      if (pathname.startsWith(DASHBOARD_BASE)) candidates.push(pathname.slice(DASHBOARD_BASE.length))
      let relPath = null
      for (const candidate of candidates) {
        if (candidate === DASHBOARD_BASE || candidate.startsWith(`${DASHBOARD_BASE}/`)) {
          relPath = candidate.slice(DASHBOARD_BASE.length)
          break
        }
      }
      if (relPath === null) relPath = pathname
      await handleRequest(relPath, req, res, services)
    } catch (error) {
      logger?.warn?.(`joint-model-picker: dashboard request failed: ${error?.message ?? error}`)
      if (!res.headersSent) {
        fail(res, 500, 'INTERNAL', String(error?.message ?? error))
      } else {
        try {
          res.end()
        } catch {
          // the response is already half-written; ending it is all that is left
        }
      }
    }
  }

  const routes = DASHBOARD_ROUTES.map(descriptor => ({ ...descriptor, handler }))
  const attach = scope => {
    const server = (scope && scope.webServer) || (ctx && ctx.webServer)
    if (!server || typeof server.register !== 'function') {
      logger?.warn?.('joint-model-picker: no webServer service; the panel is unavailable (routing is unaffected)')
      return
    }
    for (const route of routes) {
      ctx.effect(() => server.register(route), `joint-model-picker: dashboard route ${route.path}`)
    }
  }
  try {
    if (ctx && typeof ctx.inject === 'function') ctx.inject(['webServer'], attach)
    else attach(ctx)
    return { installed: true, base: DASHBOARD_BASE }
  } catch (error) {
    logger?.warn?.(`joint-model-picker: cannot attach the dashboard: ${error?.message ?? error}`)
    return empty
  }
}

/* -------------------------------------------------------------------- page */

/**
 * The status page.
 *
 * **One stylesheet, one UI.** The panel in `client.js` is the only place a
 * route gets edited: it is a React surface mounted into DSH's own slots, and
 * DSH hands a browser artifact React from its module table, so a page served
 * by this module cannot host the same component tree — `ui-plugin.md` states
 * it plainly: "React comes from the browser module table; no duplicate React
 * installation, CDN script, or UMD search is needed."
 *
 * Keeping a second renderer here is how this file grew to 1585 lines that
 * disagreed with the panel in a dozen small ways. So the page is now a
 * read-only status board plus an endpoint index, and it borrows the panel's
 * real stylesheet at request time, which makes token, colour and type drift
 * impossible. Editing lives in the panel: 侧栏「面板」→ 联合模型选择器, or
 * 设置 → 模型路由.
 */

/** The panel stylesheet, read out of `client.js` once per process. */
let cssCache
function sharedCss() {
  if (cssCache !== undefined) return cssCache
  try {
    const here = fileURLToPath(new URL('./client.js', import.meta.url))
    const source = readFileSync(here, 'utf8')
    const React = {
      createElement: () => null,
      Fragment: 'Fragment',
      useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
      useEffect: () => {},
      useMemo: (f) => f(),
      useRef: (v) => ({ current: v }),
      useCallback: (f) => f,
      useContext: () => ({}),
    }
    let mod = null
    const win = {
      __ModuleLoader__: {
        load(spec) {
          mod = spec.factory((name) => {
            if (name === 'react') return React
            throw new Error('unexpected require: ' + name)
          })
          return mod
        },
      },
      setInterval: () => 0,
      clearInterval: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      location: { href: 'http://127.0.0.1/' },
      fetch: () => Promise.reject(new Error('offline')),
    }
    new Function('window', 'document', 'console', source)(win, undefined, console)
    cssCache = (mod && mod.__internals && mod.__internals.CSS) || ''
    if (!cssCache) {
      console.error('[joint-model-picker] client.js exposed no __internals.CSS; the status page is unstyled')
    }
  } catch (error) {
    cssCache = ''
    console.error('[joint-model-picker] could not load the panel stylesheet:', error && error.message)
  }
  return cssCache
}

/* Page shell only — every component rule comes from the shared stylesheet. */
const PAGE_CSS = [
  'body.mr-page-body{margin:0;padding:18px 0 40px;background:var(--mr-bg);color:var(--mr-fg)}',
  '.mr-panel.mr-page{max-width:920px;margin:0 auto;padding:0 16px;gap:12px}',
  '.mr-page-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;flex-wrap:wrap}',
  '.mr-page-title{margin:0;font-size:16px;font-weight:650;letter-spacing:-.01em}',
  '.mr-page-sub{margin:3px 0 0;font-size:12px;color:var(--mr-fg3);line-height:1.6}',
  '.mr-page-meta{font-size:11.5px;color:var(--mr-fg3);font-variant-numeric:tabular-nums;white-space:nowrap}',
  '.mr-page-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(96px,1fr));gap:8px}',
  '.mr-page-cell{border:1px solid var(--mr-line);border-radius:9px;background:var(--mr-surface);padding:9px 11px}',
  '.mr-page-num{font-size:19px;font-weight:650;font-variant-numeric:tabular-nums;line-height:1.2}',
  '.mr-page-num.mr-bad{color:var(--mr-bad)}',
  '.mr-page-num.mr-warn{color:var(--mr-warn)}',
  '.mr-page-num.mr-good{color:var(--mr-good)}',
  '.mr-page-cap{font-size:11px;color:var(--mr-fg3);margin-top:2px}',
  '.mr-page-sec{border:1px solid var(--mr-line);border-radius:10px;background:var(--mr-surface);padding:12px 13px}',
  '.mr-page-h2{margin:0 0 9px;font-size:12px;font-weight:600;color:var(--mr-fg2);letter-spacing:.02em}',
  '.mr-page-empty{font-size:12px;color:var(--mr-fg3)}',
  '.mr-page-problems{display:flex;flex-direction:column;gap:5px}',
  '.mr-page-problem{display:flex;gap:9px;align-items:baseline;font-size:12px;min-width:0}',
  '.mr-page-code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;color:var(--mr-bad);flex:none}',
  '.mr-page-keys{color:var(--mr-fg2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  '.mr-page-api{width:100%;border-collapse:collapse;font-size:12px}',
  '.mr-page-api td{padding:4px 0;border-top:1px solid var(--mr-line);vertical-align:top}',
  '.mr-page-api tr:first-child td{border-top:0}',
  '.mr-page-api td:first-child{width:210px;padding-right:12px}',
  '.mr-page-api a{color:var(--mr-accent);text-decoration:none;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px}',
  '.mr-page-api a:hover{text-decoration:underline}',
  '.mr-page-api span{color:var(--mr-fg3)}',
  '.mr-page-foot{margin:2px 0 0;font-size:11px;color:var(--mr-fg3);line-height:1.7}',
].join('\n')

export const DASHBOARD_HTML = '<!doctype html>\n' +
  '<html lang="zh-CN">\n' +
  '<head>\n' +
  '<meta charset="utf-8">\n' +
  '<meta name="viewport" content="width=device-width,initial-scale=1">\n' +
  '<title>联合模型选择器 · 状态</title>\n' +
  '<style>\n' + sharedCss() + '\n' + PAGE_CSS + '\n</style>\n' +
  '</head>\n' +
  '<body class="mr-page-body">\n' +
  '<main class="mr-panel mr-page">\n' +
  '  <header class="mr-page-head">\n' +
  '    <div>\n' +
  '      <h1 class="mr-page-title">联合模型选择器</h1>\n' +
  '      <p class="mr-page-sub">只读状态页。编辑在 DSH 面板里：侧栏「面板」→ 联合模型选择器，或 设置 → 模型路由。</p>\n' +
  '    </div>\n' +
  '    <div class="mr-page-meta" id="stamp">读取中…</div>\n' +
  '  </header>\n' +
  '  <section class="mr-page-stats" id="stats"></section>\n' +
  '  <section class="mr-page-sec">\n' +
  '    <h2 class="mr-page-h2">问题汇总</h2>\n' +
  '    <div class="mr-page-problems" id="problems"><span class="mr-page-empty">读取中…</span></div>\n' +
  '  </section>\n' +
  '  <section class="mr-page-sec">\n' +
  '    <h2 class="mr-page-h2">接口</h2>\n' +
  '    <table class="mr-page-api">\n' +
  '      <tbody>\n' +
  '        <tr><td><a href="' + DASHBOARD_BASE + '/api/state">GET /api/state</a></td><td><span>完整状态：选项、路由、通道、探测、冷却</span></td></tr>\n' +
  '        <tr><td><a href="' + DASHBOARD_BASE + '/api/catalog">GET /api/catalog</a></td><td><span>宿主此刻能服务的 provider / model</span></td></tr>\n' +
  '        <tr><td><a href="' + DASHBOARD_BASE + '/api/health">GET /api/health</a></td><td><span>每个通道最近一次探测的结果</span></td></tr>\n' +
  '        <tr><td><a href="' + DASHBOARD_BASE + '/api/backups">GET /api/backups</a></td><td><span>routes.json 的历史备份</span></td></tr>\n' +
  '        <tr><td><a href="' + DASHBOARD_BASE + '/api/export">GET /api/export</a></td><td><span>可搬运的路由表快照</span></td></tr>\n' +
  '      </tbody>\n' +
  '    </table>\n' +
  '    <p class="mr-page-foot">写操作（POST）只接受来自环回的请求，且不在这里暴露按钮 —— 它们在面板里。</p>\n' +
  '  </section>\n' +
  '</main>\n' +
  '<script>\n' +
  '(function () {\n  var BASE = \'' + DASHBOARD_BASE + '\';\n' +
  '  var state = null;\n' +
  '\n' +
  '  function text(node, value) { node.textContent = value; }\n' +
  '\n' +
  '  function stamp(at) {\n' +
  '    var el = document.getElementById("stamp");\n' +
  '    if (!at) { text(el, "尚未探测"); return; }\n' +
  '    var ago = Math.round((Date.now() - at) / 1000);\n' +
  '    var when = ago < 60 ? ago + " 秒前" : ago < 3600 ? Math.round(ago / 60) + " 分钟前" : Math.round(ago / 3600) + " 小时前";\n' +
  '    text(el, "探测于 " + when);\n' +
  '  }\n' +
  '\n' +
  '  function cells() {\n' +
  '    var routes = state.routes || [];\n' +
  '    var channels = 0, off = 0, ok = 0, bad = 0;\n' +
  '    for (var i = 0; i < routes.length; i++) {\n' +
  '      var list = routes[i].channels || [];\n' +
  '      for (var j = 0; j < list.length; j++) {\n' +
  '        var ch = list[j];\n' +
  '        channels++;\n' +
  '        if (ch.disabled) off++;\n' +
  '        if (ch.probe && ch.probe.ok === true) ok++;\n' +
  '        if (ch.probe && ch.probe.ok === false && ch.probe.permanent === true) bad++;\n' +
  '      }\n' +
  '    }\n' +
  '    return [\n' +
  '      { n: routes.length, cap: "路由" },\n' +
  '      { n: channels, cap: "通道" },\n' +
  '      { n: ok, cap: "探测通过", tone: "mr-good" },\n' +
  '      { n: bad, cap: "永久失效", tone: bad ? "mr-bad" : "" },\n' +
  '      { n: off, cap: "已禁用", tone: "" },\n' +
  '      { n: (state.faults || []).length, cap: "冷却中", tone: (state.faults || []).length ? "mr-warn" : "" },\n' +
  '    ];\n' +
  '  }\n' +
  '\n' +
  '  function renderStats() {\n' +
  '    var box = document.getElementById("stats");\n' +
  '    box.textContent = "";\n' +
  '    var list = cells();\n' +
  '    for (var i = 0; i < list.length; i++) {\n' +
  '      var cell = document.createElement("div");\n' +
  '      cell.className = "mr-page-cell";\n' +
  '      var num = document.createElement("div");\n' +
  '      num.className = "mr-page-num " + (list[i].tone || "");\n' +
  '      text(num, String(list[i].n));\n' +
  '      var cap = document.createElement("div");\n' +
  '      cap.className = "mr-page-cap";\n' +
  '      text(cap, list[i].cap);\n' +
  '      cell.appendChild(num);\n' +
  '      cell.appendChild(cap);\n' +
  '      box.appendChild(cell);\n' +
  '    }\n' +
  '  }\n' +
  '\n' +
  '  function renderProblems() {\n' +
  '    var box = document.getElementById("problems");\n' +
  '    box.textContent = "";\n' +
  '    var byCode = {};\n' +
  '    var keys = [];\n' +
  '    var i, j;\n' +
  '    for (i = 0; i < (state.routes || []).length; i++) {\n' +
  '      var list = state.routes[i].channels || [];\n' +
  '      for (j = 0; j < list.length; j++) {\n' +
  '        var probe = list[j].probe;\n' +
  '        if (!probe || probe.ok !== false) continue;\n' +
  '        var code = probe.code || "失败";\n' +
  '        if (!byCode[code]) { byCode[code] = []; keys.push(code); }\n' +
  '        if (byCode[code].length < 6) byCode[code].push(list[j].key);\n' +
  '      }\n' +
  '    }\n' +
  '    if (!keys.length) {\n' +
  '      var none = document.createElement("span");\n' +
  '      none.className = "mr-page-empty";\n' +
  '      text(none, "没有失败记录。" + ((state.options && state.options.autoProbe && state.options.autoProbe.enabled) ? "定时探测开着，到点自动更新。" : "定时探测关着。"));\n' +
  '      box.appendChild(none);\n' +
  '      return;\n' +
  '    }\n' +
  '    for (i = 0; i < keys.length; i++) {\n' +
  '      var row = document.createElement("div");\n' +
  '      row.className = "mr-page-problem";\n' +
  '      var code = document.createElement("span");\n' +
  '      code.className = "mr-page-code";\n' +
  '      text(code, keys[i]);\n' +
  '      var list2 = document.createElement("span");\n' +
  '      list2.className = "mr-page-keys";\n' +
  '      text(list2, byCode[keys[i]].join(" · "));\n' +
  '      row.appendChild(code);\n' +
  '      row.appendChild(list2);\n' +
  '      box.appendChild(row);\n' +
  '    }\n' +
  '  }\n' +
  '\n' +
  '  function load() {\n' +
  '    fetch(BASE + "/api/state", { headers: { accept: "application/json" } })\n' +
  '      .then(function (res) { return res.json(); })\n' +
  '      .then(function (data) {\n' +
  '        state = data;\n' +
  '        renderStats();\n' +
  '        renderProblems();\n' +
  '        stamp(state.sweep && state.sweep.lastAt);\n' +
  '      })\n' +
  '      .catch(function (err) {\n' +
  '        text(document.getElementById("stamp"), "读取失败：" + err.message);\n' +
  '      });\n' +
  '  }\n' +
  '\n' +
  '  load();\n' +
  '  setInterval(load, 15000);\n' +
  '})();\n' +
  '</script>\n' +
  '</body>\n' +
  '</html>\n'
