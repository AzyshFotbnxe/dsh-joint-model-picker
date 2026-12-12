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
 * The same panel as a standalone page.
 *
 * Constraints, all of them learned the hard way in the other panel plugin:
 * zero external resources (no CDN, no font, no image — the deployment has no
 * build toolchain and may be offline), every string written with
 * `textContent` rather than `innerHTML`, and no backslashes or template
 * literals inside the page script because the whole document lives in this
 * one.
 */
export const DASHBOARD_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>联合模型选择器 · 面板</title>
<style>
/* 令牌与面板（client.js）逐字共用：宿主 --dsw-alias-* 优先，字面回退兜底。 */
:root{
--mr-bg:var(--dsw-alias-bg-layer-0,#f6f7f9);
--mr-accent:var(--dsw-alias-brand-primary,var(--dsw-alias-state-business-primary,#2563eb));
--mr-good:var(--dsw-alias-state-success-primary,#15803d);
--mr-warn:var(--dsw-alias-state-warning-primary,var(--dsw-alias-state-warn-primary,#b45309));
--mr-bad:var(--dsw-alias-state-error-primary,#b91c1c);
--mr-fg:var(--dsw-alias-label-primary,#1f2328);
--mr-fg2:var(--dsw-alias-label-secondary,#5b616b);
--mr-fg3:var(--dsw-alias-label-tertiary,#6b717b);
--mr-line:var(--dsw-alias-border-l1,rgba(127,127,127,.22));
--mr-line2:var(--dsw-alias-border-l2,rgba(127,127,127,.34));
--mr-line3:var(--dsw-alias-border-l3,rgba(127,127,127,.55));
--mr-surface:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.05));
--mr-surface2:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.09));
--mr-solid:var(--dsw-alias-bg-layer-3,#fbfbfc);
--mr-bg1:var(--dsw-alias-bg-layer-3,#fbfbfc);
--mr-bg2:var(--dsw-alias-bg-layer-2,#f4f5f7);
--mr-accent-soft:var(--dsw-alias-brand-primary-soft,rgba(37,99,235,.12));
--mr-hover:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1));
--mr-danger-hover:var(--dsw-alias-interactive-bg-hover-danger,rgba(185,28,28,.08));
--mr-on-accent:var(--dsw-alias-label-on-accent,#fff);
--mr-radius:8px;--mr-radius-lg:12px;
--mr-e1:0 1px 2px rgba(16,24,40,.06);
--mr-e2:0 8px 20px rgba(16,24,40,.12);
--mr-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,"PingFang SC","Microsoft YaHei",monospace;
color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{
--mr-bg:var(--dsw-alias-bg-layer-0,#0f1114);
--mr-accent:var(--dsw-alias-brand-primary,var(--dsw-alias-state-business-primary,#60a5fa));
--mr-good:var(--dsw-alias-state-success-primary,#4ade80);
--mr-warn:var(--dsw-alias-state-warning-primary,var(--dsw-alias-state-warn-primary,#fbbf24));
--mr-bad:var(--dsw-alias-state-error-primary,#f87171);
--mr-fg:var(--dsw-alias-label-primary,#e8e8e8);
--mr-fg2:var(--dsw-alias-label-secondary,#a3a9b3);
--mr-fg3:var(--dsw-alias-label-tertiary,#9aa1ab);
--mr-surface:var(--dsw-alias-bg-layer-1,rgba(255,255,255,.04));
--mr-surface2:var(--dsw-alias-bg-layer-2,rgba(255,255,255,.08));
--mr-solid:var(--dsw-alias-bg-layer-3,#1b1e22);
--mr-bg1:var(--dsw-alias-bg-layer-3,#1b1e22);
--mr-bg2:var(--dsw-alias-bg-layer-2,#22262c);
--mr-accent-soft:var(--dsw-alias-brand-primary-soft,rgba(96,165,250,.16));
--mr-hover:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08));
--mr-danger-hover:var(--dsw-alias-interactive-bg-hover-danger,rgba(248,113,113,.12));
--mr-e1:0 1px 2px rgba(0,0,0,.45);
--mr-e2:0 10px 24px rgba(0,0,0,.5)}}
*{box-sizing:border-box}
html,body{margin:0;padding:0}
body{font:13px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;background:var(--mr-bg);color:var(--mr-fg);-webkit-font-smoothing:antialiased}

/* ── 页面外壳：header sticky，main 1120px 居中 ── */
header.mr-hero{position:sticky;top:0;z-index:20;margin:0;padding:12px max(16px,calc((100% - 1120px) / 2 + 16px));border-bottom:1px solid var(--mr-line);background:var(--mr-bg);container-type:inline-size}
header.mr-hero{background:color-mix(in srgb,var(--mr-bg) 88%,transparent);backdrop-filter:saturate(1.4) blur(8px)}
main.mr-page{max-width:1120px;margin:0 auto;padding:16px 16px 72px}
.mr-hide{display:none}
.mr-form{display:none}
.mr-form.mr-open{display:flex}
html::-webkit-scrollbar{width:10px;height:10px}
html::-webkit-scrollbar-thumb{border:2px solid transparent;border-radius:999px;background:var(--dsw-alias-scrollbar-bg-l2,rgba(127,127,127,.3));background-clip:content-box}
html::-webkit-scrollbar-thumb:hover{background:var(--dsw-alias-scrollbar-hover-l2,rgba(127,127,127,.46));background-clip:content-box}

/* ── 以下与 client.js 的组件样式逐字共用 ── */
.mr-page{display:flex;flex-direction:column;gap:14px;min-width:0;container-type:inline-size}
.mr-spacer{flex:1 1 auto;min-width:8px}
.mr-ico{display:block;flex:none}
.mr-mono{font-family:var(--mr-mono)}
.mr-hero{display:flex;align-items:flex-start;gap:12px 16px;flex-wrap:wrap}
.mr-mark{width:34px;height:34px;flex:none;display:flex;align-items:center;justify-content:center;border-radius:10px;border:1px solid var(--mr-line);background:var(--mr-surface2);color:var(--mr-accent)}
.mr-hero-text{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 200px}
.mr-title{font-size:17px;font-weight:650;line-height:1.3;letter-spacing:.01em}
.mr-sub{font-size:12px;line-height:1.5;color:var(--mr-fg2);overflow-wrap:anywhere}
.mr-stats{display:flex;gap:8px;flex:none}
.mr-stat{display:flex;flex-direction:column;gap:1px;min-width:62px;padding:6px 10px;border-radius:var(--mr-radius);border:1px solid var(--mr-line);background:var(--mr-surface)}
.mr-stat b{font-size:16px;font-weight:700;line-height:1.25;font-variant-numeric:tabular-nums}
.mr-stat span{font-size:10.5px;line-height:1.4;color:var(--mr-fg2);white-space:nowrap}
.mr-hero-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-left:auto}
.mr-controls{display:flex;flex-direction:column;border-radius:var(--mr-radius-lg);background:var(--mr-surface);overflow:hidden}
.mr-cgroup{display:flex;flex-direction:column;gap:8px;padding:12px 14px}
.mr-cgroup+.mr-cgroup{border-top:1px solid var(--mr-line)}
.mr-ctitle{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}
.mr-ctitle b{font-size:12px;font-weight:650;letter-spacing:.02em}
.mr-ctitle span{font-size:11.5px;line-height:1.5;color:var(--mr-fg2);min-width:0;overflow-wrap:anywhere}
.mr-crow{display:flex;align-items:center;gap:8px 12px;flex-wrap:wrap}
.mr-seg{display:inline-flex;padding:2px;gap:2px;border:1px solid var(--mr-line2);border-radius:var(--mr-radius);background:var(--mr-surface2);max-width:100%}
.mr-segbtn{cursor:pointer;border:0;border-radius:calc(var(--mr-radius) - 3px);background:transparent;font:inherit;font-size:12px;line-height:1.5;padding:3px 11px;color:var(--mr-fg2);white-space:nowrap;transition:background-color .12s ease,color .12s ease}
.mr-segbtn:hover{background:var(--mr-hover);color:var(--mr-fg)}
.mr-segbtn.mr-on{background:var(--mr-solid);color:var(--mr-accent);font-weight:600;box-shadow:inset 0 0 0 1px var(--mr-accent)}
.mr-chk{display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-size:12px;color:var(--mr-fg2);padding:2px 6px;border-radius:var(--mr-radius);transition:background-color .12s ease,color .12s ease}
.mr-chk:hover{background:var(--mr-hover);color:var(--mr-fg)}
.mr-chk input{cursor:pointer;margin:0;accent-color:var(--mr-accent)}
.mr-search{font:inherit;font-size:12px;line-height:1.5;padding:4px 9px;min-width:0;flex:0 1 190px;max-width:100%;border:1px solid var(--mr-line2);border-radius:var(--mr-radius);background:var(--mr-solid);color:var(--mr-fg);transition:border-color .12s ease,box-shadow .12s ease}
.mr-search::placeholder{color:var(--mr-fg3)}
.mr-btn{cursor:pointer;font:inherit;font-size:12px;line-height:1.5;padding:5px 12px;white-space:nowrap;border:1px solid var(--mr-line2);border-radius:var(--mr-radius);background:var(--mr-surface2);color:var(--mr-fg);transition:background-color .12s ease,border-color .12s ease,transform .06s ease}
.mr-btn:hover:not(:disabled){background:var(--mr-hover);border-color:var(--mr-line3)}
.mr-btn:active:not(:disabled){transform:translateY(1px)}
.mr-btn:disabled{opacity:.5;cursor:not-allowed}
.mr-btn-mini{padding:2px 9px;font-size:11px}
.mr-btn-primary{background:var(--mr-accent);border-color:var(--mr-accent);color:var(--mr-on-accent);font-weight:600}
.mr-btn-primary:hover:not(:disabled){background:var(--mr-accent);border-color:var(--mr-accent);filter:brightness(1.08)}
.mr-btn-ghost{background:transparent;border-color:transparent;color:var(--mr-fg2)}
.mr-btn-ghost:hover:not(:disabled){background:var(--mr-hover);border-color:var(--mr-line);color:var(--mr-fg)}
.mr-btn-danger{color:var(--mr-bad)}
.mr-btn-danger:hover:not(:disabled){background:var(--mr-danger-hover);border-color:var(--mr-bad);color:var(--mr-bad)}
.mr-btn:focus-visible,.mr-segbtn:focus-visible,.mr-search:focus-visible,.mr-input:focus-visible,.mr-textarea:focus-visible,.mr-ch:focus-visible{outline:2px solid var(--mr-accent);outline-offset:1px}
.mr-pill{display:inline-flex;align-items:center;gap:5px;max-width:100%;padding:1px 8px;border-radius:999px;border:1px solid var(--mr-line2);background:var(--mr-surface2);color:var(--mr-fg2);font-size:11px;line-height:1.65;white-space:nowrap}
.mr-pill-txt{min-width:0;overflow:hidden;text-overflow:ellipsis}
.mr-pill-dot{width:6px;height:6px;flex:none;border-radius:50%;background:currentColor}
.mr-pill-good{color:var(--mr-good);border-color:var(--mr-good);background:rgba(21,128,61,.1);background:color-mix(in srgb,var(--mr-good) 12%,transparent)}
.mr-pill-good .mr-pill-dot{background:var(--mr-good)}
.mr-pill-accent{color:var(--mr-accent);border-color:var(--mr-accent);background:rgba(37,99,235,.1);background:color-mix(in srgb,var(--mr-accent) 12%,transparent)}
.mr-pill-accent .mr-pill-dot{background:var(--mr-accent);box-shadow:0 0 0 2px rgba(37,99,235,.25);box-shadow:0 0 0 2px color-mix(in srgb,var(--mr-accent) 25%,transparent)}
.mr-pill-warn{color:var(--mr-warn);border-color:var(--mr-warn);background:rgba(180,83,9,.1);background:color-mix(in srgb,var(--mr-warn) 12%,transparent)}
.mr-pill-warn .mr-pill-dot{background:transparent;box-shadow:inset 0 0 0 1.5px var(--mr-warn)}
.mr-pill-bad{color:var(--mr-bad);border-color:var(--mr-bad);background:rgba(185,28,28,.1);background:color-mix(in srgb,var(--mr-bad) 12%,transparent)}
.mr-pill-bad .mr-pill-dot{border-radius:1px;transform:rotate(45deg);background:var(--mr-bad)}
.mr-pill-muted .mr-pill-dot{width:6px;height:2px;border-radius:1px;background:var(--mr-fg3)}
.mr-routes{display:flex;flex-direction:column;gap:10px;min-width:0}
.mr-route{display:flex;flex-direction:column;gap:8px;padding:12px 13px 13px;border-radius:var(--mr-radius-lg);border:1px solid var(--mr-line);background:var(--mr-surface);box-shadow:var(--mr-e1);container-type:inline-size;transition:border-color .16s ease,box-shadow .16s ease}
.mr-route:hover{border-color:var(--mr-line2);box-shadow:var(--mr-e2)}
.mr-rhead{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.mr-chev{flex:none;width:18px;height:18px;padding:0;display:grid;place-items:center;
font-size:10px;line-height:1;color:var(--mr-fg2);background:var(--mr-bg2);
border:1px solid var(--mr-line);border-radius:5px;cursor:pointer}
.mr-chev:hover{color:var(--mr-accent);border-color:var(--mr-line3)}
.mr-chev:focus-visible{outline:2px solid var(--mr-accent);outline-offset:1px}
.mr-folded{gap:6px}
.mr-stat-bad b,.mr-stat-bad span{color:var(--mr-bad)}
.mr-id{font-family:var(--mr-mono);font-size:13px;font-weight:650;letter-spacing:.01em;min-width:0;overflow-wrap:anywhere}
.mr-ractions{display:flex;align-items:center;gap:4px;margin-left:auto;flex:none}
.mr-rmeta{display:flex;align-items:center;gap:6px 8px;flex-wrap:wrap}
.mr-meta-txt{font-size:11.5px;line-height:1.6;color:var(--mr-fg2);min-width:0;overflow-wrap:anywhere}
.mr-foot{border-top:1px dashed var(--mr-line);padding-top:8px;font-size:11.5px;color:var(--mr-fg3)}
.mr-chain{position:relative;list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:2px}
.mr-chain::before{content:"";position:absolute;left:11px;top:12px;bottom:12px;width:1px;background:var(--mr-line2);pointer-events:none}
.mr-ch{position:relative;display:grid;grid-template-columns:22px minmax(0,1fr) minmax(0,auto) auto;align-items:center;gap:0 10px;padding:5px 8px 5px 0;border-radius:var(--mr-radius);border:1px solid transparent;background:transparent;transition:background-color .12s ease,border-color .12s ease}
.mr-ch:hover{background:var(--mr-hover)}
.mr-idx{position:relative;z-index:1;width:22px;height:22px;display:flex;align-items:center;justify-content:center;border-radius:50%;border:1px solid var(--mr-line3);background:var(--mr-surface),var(--mr-solid);color:var(--mr-fg2);font-size:10.5px;font-weight:650;font-variant-numeric:tabular-nums;cursor:grab;user-select:none}
.mr-ch:active .mr-idx{cursor:grabbing}
.mr-ch.mr-cool .mr-idx{border-style:dashed;border-color:var(--mr-warn);color:var(--mr-warn)}
.mr-ch.mr-dead .mr-idx{border-color:var(--mr-bad);color:var(--mr-bad);font-weight:700}
.mr-ch.mr-pref .mr-idx{border-color:var(--mr-good);color:var(--mr-good)}
.mr-ch:first-child .mr-idx{border-color:var(--mr-accent);color:var(--mr-accent)}
.mr-ch.mr-drag{opacity:.45}
.mr-ch.mr-over{border-color:var(--mr-accent);box-shadow:inset 0 0 0 1px var(--mr-accent)}
.mr-chmain{display:flex;align-items:baseline;gap:2px 8px;flex-wrap:wrap;min-width:0}
.mr-key{font-family:var(--mr-mono);font-size:12.5px;line-height:1.5;min-width:0;overflow-wrap:anywhere;color:var(--mr-fg)}
.mr-ch:first-child .mr-key{font-weight:600}
.mr-ch.mr-cool .mr-key{color:var(--mr-fg2)}
.mr-eff{font-size:11px;line-height:1.5;color:var(--mr-fg2);min-width:0;overflow-wrap:anywhere}
.mr-chstate{display:flex;align-items:center;justify-content:flex-end;gap:6px;min-width:0;justify-self:end}
.mr-chacts{display:flex;align-items:center;justify-content:flex-end;gap:2px;flex-wrap:wrap}
.mr-ch.mr-off{opacity:.66}
.mr-ch.mr-off .mr-key{text-decoration:line-through}
.mr-ch.mr-off .mr-idx{border-style:dashed}
.mr-addch{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:4px 8px 6px 0}
.mr-addch .mr-addsel{flex:1 1 200px;min-width:0;max-width:100%}
.mr-empty{display:flex;flex-direction:column;align-items:center;gap:6px;padding:28px 16px;text-align:center;border-radius:var(--mr-radius-lg);border:1px dashed var(--mr-line2);background:var(--mr-surface)}
.mr-empty-ico{width:34px;height:34px;display:flex;align-items:center;justify-content:center;border-radius:10px;border:1px solid var(--mr-line);background:var(--mr-surface2);color:var(--mr-fg2)}
.mr-empty-t{font-size:13.5px;font-weight:650;line-height:1.4}
.mr-empty-d{font-size:12px;line-height:1.6;color:var(--mr-fg2);max-width:46ch;margin-bottom:4px}
.mr-skel{display:flex;flex-direction:column;gap:8px;padding:12px 13px;border-radius:var(--mr-radius-lg);border:1px solid var(--mr-line);background:var(--mr-surface)}
.mr-skel i{display:block;height:10px;border-radius:6px;background:linear-gradient(90deg,var(--mr-surface2),var(--mr-hover),var(--mr-surface2));background-size:200% 100%;animation:mr-shimmer 1.4s ease-in-out infinite}
.mr-skel .mr-skel-short{width:46%}
@keyframes mr-shimmer{0%{background-position:200% 0}100%{background-position:-200% 0}}
.mr-err{display:flex;flex-direction:column;gap:8px;padding:14px 16px;border-radius:var(--mr-radius-lg);border:1px solid var(--mr-bad);background:var(--mr-danger-hover)}
.mr-err-head{display:flex;align-items:center;gap:8px;font-size:13px;font-weight:650;color:var(--mr-bad)}
.mr-err-body{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;color:var(--mr-fg2)}
.mr-code{font-family:var(--mr-mono);font-size:11px;padding:1px 7px;border-radius:6px;border:1px solid var(--mr-bad);color:var(--mr-bad);background:var(--mr-solid)}
.mr-err-actions{display:flex;gap:8px}
.mr-toast{position:fixed;right:16px;bottom:16px;z-index:40;display:flex;align-items:flex-start;gap:8px;max-width:min(420px,calc(100vw - 32px));padding:9px 12px;border-radius:10px;border:1px solid var(--mr-line2);background:var(--mr-solid);box-shadow:var(--mr-e2);color:var(--mr-fg);font-size:12px;line-height:1.5}
.mr-toast-bad{border-color:var(--mr-bad);color:var(--mr-bad)}
.mr-form{flex-direction:column;gap:10px;margin:0;padding:12px 14px 13px;border-radius:var(--mr-radius-lg);border:1px solid var(--mr-line);background:var(--mr-surface);box-shadow:var(--mr-e1)}
.mr-formhead{display:flex;align-items:center;gap:8px;padding-bottom:9px;border-bottom:1px solid var(--mr-line)}
.mr-formtitle{font-size:12.5px;font-weight:650;letter-spacing:.02em}
.mr-formrow{display:flex;align-items:center;gap:8px 10px;flex-wrap:wrap}
.mr-form>.mr-formrow:last-child{border-top:1px dashed var(--mr-line);padding-top:10px}
.mr-field{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1 1 190px}
.mr-flabel{font-size:11px;letter-spacing:.02em;color:var(--mr-fg2);white-space:nowrap}
.mr-input,.mr-textarea{font:inherit;font-size:12px;line-height:1.5;padding:5px 9px;border-radius:var(--mr-radius);border:1px solid var(--mr-line2);background:var(--mr-solid);color:var(--mr-fg);min-width:0;max-width:100%;transition:border-color .12s ease,box-shadow .12s ease}
.mr-input{flex:0 1 220px}
.mr-field .mr-input{width:100%;flex:1 1 auto}
.mr-textarea{width:100%;resize:vertical;min-height:76px;line-height:1.6;font-family:var(--mr-mono);font-size:11.5px}
.mr-input:focus,.mr-textarea:focus{outline:none;border-color:var(--mr-accent);box-shadow:0 0 0 2px var(--dsw-alias-interactive-bg-hover,rgba(37,99,235,.18))}

/* ── 窄宽：容器查询优先（header 与 main 各自是容器） ── */
@container (max-width:560px){
.mr-hero{gap:10px}
.mr-stats{order:3;flex:1 1 100%}
.mr-stat{flex:1 1 0;min-width:0}
.mr-hero-actions{order:4;margin-left:0;flex:1 1 100%}
.mr-hero-actions .mr-btn{flex:1 1 auto}
.mr-crow{align-items:flex-start}
.mr-search{flex:1 1 100%}
.mr-ractions{margin-left:0;flex:1 1 100%}
.mr-chstate{flex-wrap:wrap;row-gap:4px}
.mr-chstate .mr-pill{white-space:normal;text-align:right}
}
@media (max-width:560px){
header.mr-hero{padding:10px 12px}
main.mr-page{padding:12px 12px 56px}
}

/* ---- 三个编辑器共用的弹窗与筹码 ---- */
.mr-metabtn{display:inline-flex;align-items:center;gap:5px;max-width:100%;padding:1px 8px;border:1px solid var(--mr-line);border-radius:999px;background:transparent;color:var(--mr-fg3);font:inherit;font-size:11.5px;line-height:1.7;cursor:pointer;transition:border-color .15s,color .15s,background .15s}
.mr-metabtn:hover{border-color:var(--mr-accent);color:var(--mr-fg);background:var(--mr-accent-soft)}
.mr-metabtn:focus-visible{outline:2px solid var(--mr-accent);outline-offset:1px}
.mr-metabtn-ico{font-style:normal;font-size:10px;opacity:.55;padding-left:6px;border-left:1px solid var(--mr-line);margin-left:2px}
.mr-polmark{flex:none;padding:0 6px;border-radius:6px;font-size:10.5px;line-height:1.7;background:var(--mr-accent-soft);color:var(--mr-accent);white-space:nowrap}
.mr-scrim{position:fixed;inset:0;z-index:60;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(8,10,14,.42);backdrop-filter:blur(2px);animation:mrFade .12s ease-out}
.mr-modal{display:flex;flex-direction:column;width:min(560px,100%);max-height:min(78vh,720px);border:1px solid var(--mr-line);border-radius:14px;background:var(--mr-solid);box-shadow:var(--mr-e2);overflow:hidden;animation:mrRise .16s ease-out}
.mr-modalhead{display:flex;align-items:center;gap:10px;padding:14px 16px 10px;border-bottom:1px solid var(--mr-line)}
.mr-modaltitle{flex:1 1 auto;min-width:0;font-size:13px;font-weight:600;color:var(--mr-fg);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mr-x{flex:none;width:26px;height:26px;display:flex;align-items:center;justify-content:center;border:1px solid transparent;border-radius:8px;background:transparent;color:var(--mr-fg3);font-size:16px;line-height:1;cursor:pointer}
.mr-x:hover{border-color:var(--mr-line);color:var(--mr-fg);background:var(--mr-bg2)}
.mr-modalbody{flex:1 1 auto;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:10px;padding:14px 16px}
.mr-modalbody .mr-field{flex:none}
.mr-modalbody .mr-seg{display:inline-flex;align-self:flex-start;width:auto}
.mr-modalbody .mr-input,.mr-modalbody select{flex:none}
.mr-modalbody select.mr-input{height:34px;padding:0 10px}
.mr-modalfoot{flex:none;padding:10px 16px 14px;border-top:1px solid var(--mr-line);background:var(--mr-bg2)}
.mr-footrow{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.mr-hint{font-size:11.5px;line-height:1.6;color:var(--mr-fg3)}
.mr-warnbox{padding:10px 12px;border:1px solid var(--mr-line2);border-radius:10px;background:var(--mr-bg2);color:var(--mr-fg);font-size:12px;line-height:1.6}
.mr-chiprow{display:flex;flex-wrap:wrap;gap:7px}
.mr-chip{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;border:1px solid var(--mr-line);background:var(--mr-bg2);color:var(--mr-fg2);font:inherit;font-size:12px;line-height:1.5;cursor:pointer;transition:all .14s}
.mr-chip:hover{border-color:var(--mr-accent);color:var(--mr-fg)}
.mr-chip:focus-visible{outline:2px solid var(--mr-accent);outline-offset:1px}
.mr-chip-on{border-color:var(--mr-accent);background:var(--mr-accent-soft);color:var(--mr-accent);font-weight:600}
.mr-chipn{font-style:normal;font-size:10px;opacity:.6;font-variant-numeric:tabular-nums}
.mr-aliasbox{display:flex;flex-direction:column;align-items:flex-start;gap:6px;flex:1 1 auto;min-width:0}
.mr-aliasrow{display:flex;align-items:center;gap:6px;min-width:0;align-self:stretch}
.mr-aliasrow .mr-input{flex:1 1 0;min-width:0}
.mr-arrow{flex:none;color:var(--mr-fg3);font-size:11px}
@keyframes mrFade{from{opacity:0}to{opacity:1}}
@keyframes mrRise{from{opacity:0;transform:translateY(6px) scale(.99)}to{opacity:1;transform:none}}
@media (max-width:560px){
.mr-scrim{padding:12px}
.mr-modal{max-height:86vh}
}
@media (prefers-reduced-motion:reduce){
*{transition:none;animation:none}
}
</style>
</head>
<body>
<header class="mr-hero">
  <div class="mr-mark" id="mark"></div>
  <div class="mr-hero-text">
    <div class="mr-title">联合模型选择器</div>
    <div class="mr-sub" id="sub">正在读取路由表…</div>
  </div>
  <div class="mr-stats">
    <div class="mr-stat"><b id="sRoutes">—</b><span>路由数</span></div>
    <div class="mr-stat"><b id="sLive">—</b><span>可用通道</span></div>
    <div class="mr-stat"><b id="sCool">—</b><span>冷却数</span></div>
    <div class="mr-stat" id="sBadWrap"><b id="sBad">—</b><span>失效</span></div>
  </div>
  <div class="mr-hero-actions">
    <button class="mr-btn mr-btn-primary" id="newRoute">新建路由</button>
    <button class="mr-btn" id="probeAll">探测全部</button>
    <button class="mr-btn mr-btn-ghost" id="cleanBad">一键清理失效</button>
    <button class="mr-btn mr-btn-ghost" id="resetHealth" title="清空所有探测记录，下一次从零开始">重置探测记录</button>
    <button class="mr-btn" id="refresh">刷新</button>
    <button class="mr-btn mr-btn-ghost" id="clear">清空全部冷却</button>
  </div>
</header>
<main class="mr-page">
  <div class="mr-form" id="form">
    <div class="mr-formhead">
      <span class="mr-formtitle">新建路由</span>
      <span class="mr-spacer"></span>
      <span class="mr-pill mr-pill-warn" id="formClash" style="display:none"><span class="mr-pill-dot"></span><span class="mr-pill-txt">将覆盖已有的同名路由</span></span>
      <button class="mr-btn mr-btn-ghost mr-btn-mini" id="formClose">收起</button>
    </div>
    <div class="mr-formrow">
      <label class="mr-field"><span class="mr-flabel">id</span>
        <input class="mr-input" id="fid" type="text" spellcheck="false" placeholder="例如 free-group">
      </label>
      <label class="mr-field"><span class="mr-flabel">名称（可空）</span>
        <input class="mr-input" id="fname" type="text" placeholder="只影响显示">
      </label>
    </div>
    <label class="mr-field"><span class="mr-flabel">通道（每行一条，或粘贴 JSON 数组）</span>
      <textarea class="mr-textarea" id="fchain" rows="4" spellcheck="false" placeholder="deepseek-api/deepseek-chat&#10;siliconflow/Qwen/Qwen2.5-72B-Instruct"></textarea>
    </label>
    <div class="mr-formrow">
      <select class="mr-input" id="fpick"><option value="">从目录里挑一条…</option></select>
      <button class="mr-btn mr-btn-mini" id="fadd">追加</button>
      <span class="mr-spacer"></span>
      <span class="mr-sub" id="fparsed">解析到 0 条通道</span>
    </div>
    <div class="mr-formrow">
      <label class="mr-chk"><input type="checkbox" id="fhidden">建好后在 picker 里隐藏</label>
      <span class="mr-spacer"></span>
      <button class="mr-btn mr-btn-primary" id="fsave">保存路由</button>
    </div>
  </div>
  <div class="mr-controls">
    <div class="mr-cgroup">
      <div class="mr-ctitle"><b>档位聚合</b><span>决定 picker 里这条路由对外公布哪些档位</span></div>
      <div class="mr-crow">
        <span class="mr-seg" id="effortMode" role="group" aria-label="档位聚合">
          <button class="mr-segbtn" data-v="union" title="所有通道接受的档位都出现在 picker 里">并集</button>
          <button class="mr-segbtn" data-v="primary" title="只发链首那条通道的档位">主通道</button>
          <button class="mr-segbtn" data-v="intersection" title="只发所有通道都接受的档位">交集</button>
        </span>
        <label class="mr-chk" title="同一条链下次先试上次成功的那条，失败后仍按链序回退"><input type="checkbox" id="sticky">记住上次成功的通道</label>
        <span class="mr-flabel">记住范围</span>
        <span class="mr-seg" id="stickyScope" role="group" aria-label="记住范围">
          <button class="mr-segbtn" data-v="global">全局</button>
          <button class="mr-segbtn" data-v="session">按会话</button>
        </span>
        <label class="mr-chk" title="默认只在设置页里打开；勾选后侧边栏多一个图标"><input type="checkbox" id="showInSidebar">在侧边栏显示入口</label>
        <label class="mr-chk" title="把其它通道里同名的模型收进同一条链"><input type="checkbox" id="discover">自动发现同名模型</label>
        <label class="mr-chk" title="关掉时，新发现的通道插在链首（会改变首选通道）"><input type="checkbox" id="appendDiscovered">发现的通道追加到链尾</label>
        <label class="mr-chk" title="只对通道里真实存在、但 routes.json 没写的模型建链"><input type="checkbox" id="includeUndiscovered">为未列出的模型建自动路由</label>
      </div>
    </div>
    <div class="mr-cgroup">
      <div class="mr-ctitle"><b>picker 过滤</b><span id="pickerHint">正在读取…</span></div>
      <div class="mr-crow">
        <span class="mr-seg" id="pickerMode" role="group" aria-label="picker 过滤">
          <button class="mr-segbtn" data-v="off" title="picker 里显示所有通道（包括本插件聚合出来的）">不过滤</button>
          <button class="mr-segbtn" data-v="hide" title="隐藏列表之外的通道，picker 只剩你挑的那几个">只留列表内</button>
          <button class="mr-segbtn" data-v="keep" title="隐藏列表里的通道，用于挡掉不想看见的组">隐藏列表内</button>
        </span>
        <span class="mr-spacer"></span>
        <input class="mr-search" id="search" type="search" placeholder="筛选模型 / 通道">
      </div>
    </div>
  </div>
  <div class="mr-routes" id="rows"></div>
</main>
<div class="mr-toast mr-hide" id="msg" role="status"></div>
<script>
(function () {
  var BASE = ${JSON.stringify(DASHBOARD_BASE)};
  var state = null;
  var loadError = '';
  var msgTimer = null;
  var formOpen = false;
  var catalog = null;
  var needle = '';
  var dragging = false;

  var SVG_NS = 'http://www.w3.org/2000/svg';
  var ICONS = {
    ladder: [
      ['path', { d: 'M2.2 8h3.1' }],
      ['circle', { cx: '6.4', cy: '8', r: '1.15' }],
      ['path', { d: 'M7.6 8h1.5c1.05 0 1.6-.62 2.02-1.5.3-.63.62-1.05 1.28-1.05h1.4' }],
      ['path', { d: 'M7.6 8h1.5c1.05 0 1.6.62 2.02 1.5.3.63.62 1.05 1.28 1.05h1.4' }],
      ['path', { d: 'M7.6 8h6.2', opacity: '0.45' }]
    ],
    routes: [
      ['rect', { x: '2', y: '3', width: '12', height: '3.2', rx: '1.1' }],
      ['rect', { x: '2', y: '8.4', width: '12', height: '3.2', rx: '1.1', opacity: '0.6' }],
      ['path', { d: 'M2 13.6h7', opacity: '0.35' }]
    ],
    search: [
      ['circle', { cx: '7', cy: '7', r: '4.1' }],
      ['path', { d: 'M10.2 10.2 13.6 13.6' }]
    ],
    alert: [
      ['path', { d: 'M8 2.4 14.4 13.4H1.6z' }],
      ['path', { d: 'M8 6.4v3.3' }],
      ['path', { d: 'M8 11.5v.1' }]
    ],
    ok: [
      ['path', { d: 'M3.2 8.4 6.5 11.6 12.8 4.8' }]
    ]
  };

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function icon(name, size) {
    var node = document.createElementNS(SVG_NS, 'svg');
    var parts = ICONS[name] || [];
    node.setAttribute('width', String(size || 16));
    node.setAttribute('height', String(size || 16));
    node.setAttribute('viewBox', '0 0 16 16');
    node.setAttribute('fill', 'none');
    node.setAttribute('stroke', 'currentColor');
    node.setAttribute('stroke-width', '1.4');
    node.setAttribute('stroke-linecap', 'round');
    node.setAttribute('stroke-linejoin', 'round');
    node.setAttribute('aria-hidden', 'true');
    node.setAttribute('class', 'mr-ico');
    for (var i = 0; i < parts.length; i += 1) {
      var shape = document.createElementNS(SVG_NS, parts[i][0]);
      var attrs = parts[i][1];
      for (var key in attrs) {
        if (Object.prototype.hasOwnProperty.call(attrs, key)) shape.setAttribute(key, attrs[key]);
      }
      node.appendChild(shape);
    }
    return node;
  }

  function pill(tone, text, noDot) {
    var node = el('span', 'mr-pill mr-pill-' + tone);
    if (!noDot) {
      var dot = el('span', 'mr-pill-dot');
      dot.setAttribute('aria-hidden', 'true');
      node.appendChild(dot);
    }
    node.appendChild(el('span', 'mr-pill-txt', text));
    return node;
  }

  function msg(text, bad) {
    var box = document.getElementById('msg');
    while (box.firstChild) box.removeChild(box.firstChild);
    box.appendChild(icon(bad ? 'alert' : 'ok', 14));
    box.appendChild(el('span', null, text));
    box.className = 'mr-toast' + (bad ? ' mr-toast-bad' : '');
    if (msgTimer) clearTimeout(msgTimer);
    msgTimer = setTimeout(function () { box.className = 'mr-toast mr-hide'; }, 5000);
  }

  function splitCode(text) {
    var raw = String(text || '');
    var cut = raw.indexOf(': ');
    if (cut > 0) return { code: raw.slice(0, cut), message: raw.slice(cut + 2) };
    return { code: 'READ_FAILED', message: raw };
  }

  function post(path, body) {
    return fetch(BASE + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {})
    }).then(function (res) {
      return res.json().then(function (data) {
        if (!res.ok || data.ok === false) {
          var detail = data && data.error ? (data.error.code + ': ' + data.error.message) : ('HTTP_' + res.status);
          throw new Error(detail);
        }
        return data;
      });
    });
  }

  /* A poll must not tear down a drag or steal keyboard focus mid-reorder. */
  function busy() {
    if (dragging) return true;
    var box = document.getElementById('rows');
    var active = document.activeElement;
    return !!(box && active && box.contains(active));
  }

  function load() {
    return fetch(BASE + '/api/state', { headers: { accept: 'application/json' } })
      .then(function (res) {
        return res.json().then(function (data) {
          if (!res.ok || data.ok === false) {
            var detail = data && data.error ? (data.error.code + ': ' + data.error.message) : ('HTTP_' + res.status);
            throw new Error(detail);
          }
          return data;
        });
      })
      .then(function (data) {
        state = data;
        loadError = '';
        if (busy()) { renderHero(); } else { render(); }
      })
      .catch(function (err) {
        loadError = String(err && err.message ? err.message : err);
        if (state === null) { renderLoading(); } else { msg('读取失败：' + loadError, true); }
      });
  }

  function apply(patch) {
    return post('/api/options', patch)
      .then(function (data) { state = data.state; render(); msg('已保存'); })
      .catch(function (err) { msg('保存失败：' + err.message, true); });
  }

  function effortLabel(ids) {
    if (!ids || ids.length === 0) return '档位未知';
    return ids.join(' / ');
  }

  /* ------------------------------------------------- 排序与筛选（与面板同口径） */

  function weight(route) {
    var file = route.source === 'file' ? 0 : 1;
    var head = (route.channels || [])[0];
    var cool = head && head.live === false ? 1 : 0;
    return file * 2 + cool;
  }

  function sortRoutes(routes) {
    var out = (routes || []).slice();
    out.sort(function (a, b) {
      var d = weight(a) - weight(b);
      if (d !== 0) return d;
      return String(a.id).localeCompare(String(b.id));
    });
    return out;
  }

  function filterRoutes(routes, q) {
    var want = String(q || '').trim().toLowerCase();
    if (want === '') return routes;
    var out = [];
    for (var i = 0; i < routes.length; i += 1) {
      var route = routes[i];
      if (String(route.id).toLowerCase().indexOf(want) !== -1) { out.push(route); continue; }
      if (String(route.name || '').toLowerCase().indexOf(want) !== -1) { out.push(route); continue; }
      var list = route.channels || [];
      var hit = false;
      for (var j = 0; j < list.length; j += 1) {
        if (String(list[j].key).toLowerCase().indexOf(want) !== -1) { hit = true; break; }
      }
      if (hit) out.push(route);
    }
    return out;
  }

  /* ---------------------------------------------------------- new route */

  function isSep(code) {
    return code === 32 || code === 9 || code === 10 || code === 13 || code === 44 || code === 59;
  }

  function isTrim(code) {
    return isSep(code) || code === 34 || code === 39 || code === 91 || code === 93;
  }

  function trimKey(text) {
    var start = 0;
    var end = text.length;
    while (start < end && isTrim(text.charCodeAt(start))) start += 1;
    while (end > start && isTrim(text.charCodeAt(end - 1))) end -= 1;
    return text.slice(start, end);
  }

  /** Split the chain box into channel keys. One channel may serve many routes,
   *  so duplicates are dropped inside a single chain and never across the list. */
  function parseChainText(text) {
    var source = String(text || '');
    var out = [];
    var current = '';
    for (var i = 0; i <= source.length; i += 1) {
      var code = i < source.length ? source.charCodeAt(i) : 32;
      if (isSep(code)) {
        var entry = trimKey(current);
        current = '';
        if (entry === '') continue;
        if (entry.indexOf('/') <= 0) continue;
        if (out.indexOf(entry) !== -1) continue;
        out.push(entry);
      } else {
        current += source.charAt(i);
      }
    }
    return out;
  }

  function formBox() { return document.getElementById('form'); }

  function redrawForm() {
    var text = document.getElementById('fchain').value;
    var chain = parseChainText(text);
    var hint = document.getElementById('fparsed');
    hint.textContent = chain.length === 0
      ? '解析到 0 条通道'
      : ('解析到 ' + chain.length + ' 条通道：' + chain.join(' → '));
    var id = document.getElementById('fid').value.trim();
    var clash = document.getElementById('formClash');
    var known = false;
    if (state && state.routes) {
      for (var i = 0; i < state.routes.length; i += 1) {
        if (state.routes[i].id === id) { known = true; break; }
      }
    }
    clash.style.display = known && id !== '' ? '' : 'none';
    return chain;
  }

  function loadCatalog() {
    if (catalog !== null) return;
    var pick = document.getElementById('fpick');
    fetch(BASE + '/api/catalog', { headers: { accept: 'application/json' } })
      .then(function (res) { return res.json(); })
      .then(function (data) {
        catalog = data.models || [];
        while (pick.firstChild) pick.removeChild(pick.firstChild);
        var none = el('option', null, catalog.length === 0 ? '目录是空的' : '从目录里挑一条…');
        none.value = '';
        pick.appendChild(none);
        catalog.forEach(function (entry) {
          var key = entry.provider + '/' + entry.id;
          var opt = el('option', null, key);
          opt.value = key;
          pick.appendChild(opt);
        });
      })
      .catch(function (err) {
        catalog = [];
        var bad = el('option', null, '读不到通道目录');
        bad.value = '';
        while (pick.firstChild) pick.removeChild(pick.firstChild);
        pick.appendChild(bad);
        msg('通道目录读取失败：' + err.message, true);
      });
  }

  function openForm(open) {
    formOpen = open;
    formBox().className = 'mr-form' + (open ? ' mr-open' : '');
    document.getElementById('newRoute').textContent = open ? '收起新建' : '新建路由';
    if (open) { loadCatalog(); redrawForm(); }
  }

  function submitRoute() {
    var id = document.getElementById('fid').value.trim();
    var name = document.getElementById('fname').value.trim();
    var chain = parseChainText(document.getElementById('fchain').value);
    var hidden = document.getElementById('fhidden').checked;
    if (id === '') { msg('路由 id 不能为空', true); return; }
    if (chain.length === 0) { msg('至少填一条通道，形如 provider/model', true); return; }
    var button = document.getElementById('fsave');
    button.disabled = true;
    button.textContent = '写入中…';
    post('/api/route', { id: id, name: name, chain: chain, hidden: hidden })
      .then(function (data) {
        state = data.state;
        render();
        document.getElementById('fid').value = '';
        document.getElementById('fname').value = '';
        document.getElementById('fchain').value = '';
        document.getElementById('fhidden').checked = false;
        redrawForm();
        msg((data.created ? '已新建路由 ' : '已覆盖路由 ') + data.id + ' · ' + data.chain.length + ' 条通道');
      })
      .catch(function (err) { msg('写入失败：' + err.message, true); })
      .then(function () {
        button.disabled = false;
        button.textContent = '保存路由';
      });
  }

  function deleteRoute(id) {
    if (!window.confirm('删除路由「' + id + '」？它的通道列表会从 routes.json 里移除。')) return;
    post('/api/route/delete', { id: id })
      .then(function (data) { state = data.state; render(); msg('已删除路由 ' + data.id); })
      .catch(function (err) { msg('删除失败：' + err.message, true); });
  }

  /** One channel of one route: add / remove / disable / enable. */
  function channelAction(id, action, key) {
    post('/api/route/channel', { id: id, action: action, key: key })
      .then(function (data) {
        state = data.state;
        render();
        var verb = { add: '已添加 ', remove: '已删除 ', disable: '已禁用 ', enable: '已启用 ' }[action] || '已更新 ';
        msg(verb + key);
      })
      .catch(function (err) { msg('操作失败：' + err.message, true); });
  }

  function moveChannel(id, keys, index, delta) {
    var target = index + delta;
    if (target < 0 || target >= keys.length) return;
    var next = keys.slice();
    var moved = next.splice(index, 1)[0];
    next.splice(target, 0, moved);
    saveChain(id, next, null);
  }

  /** The channel catalog, fetched once and reused by every "add" row. */
  function ensureCatalog(done) {
    if (catalog !== null) { done(catalog); return; }
    fetch(BASE + '/api/catalog', { headers: { accept: 'application/json' } })
      .then(function (res) { return res.json(); })
      .then(function (data) { catalog = data.models || []; done(catalog); })
      .catch(function () { catalog = []; done(catalog); });
  }

  function wireForm() {
    document.getElementById('newRoute').onclick = function () { openForm(!formOpen); };
    document.getElementById('formClose').onclick = function () { openForm(false); };
    document.getElementById('fsave').onclick = submitRoute;
    document.getElementById('fchain').oninput = redrawForm;
    document.getElementById('fid').oninput = redrawForm;
    document.getElementById('fadd').onclick = function () {
      var pick = document.getElementById('fpick');
      var key = pick.value;
      if (!key) return;
      var box = document.getElementById('fchain');
      var chain = parseChainText(box.value);
      if (chain.indexOf(key) === -1) chain.push(key);
      box.value = chain.join(String.fromCharCode(10));
      pick.value = '';
      redrawForm();
    };
    document.getElementById('search').oninput = function () {
      needle = this.value;
      if (state !== null) renderList();
    };
  }

  /* ---------------------------------------------------------- render */

  function renderLoading() {
    var box = document.getElementById('rows');
    while (box.firstChild) box.removeChild(box.firstChild);
    if (loadError !== '') {
      var parts = splitCode(loadError);
      var err = el('div', 'mr-err');
      err.setAttribute('role', 'alert');
      var head = el('div', 'mr-err-head');
      head.appendChild(icon('alert', 16));
      head.appendChild(el('span', null, '读不到路由表'));
      err.appendChild(head);
      var body = el('div', 'mr-err-body');
      body.appendChild(el('code', 'mr-code', parts.code));
      body.appendChild(el('span', null, parts.message));
      err.appendChild(body);
      var actions = el('div', 'mr-err-actions');
      var retry = el('button', 'mr-btn mr-btn-primary', '重试');
      retry.onclick = function () { loadError = ''; renderLoading(); load(); };
      actions.appendChild(retry);
      err.appendChild(actions);
      box.appendChild(err);
      return;
    }
    for (var i = 0; i < 2; i += 1) {
      var skel = el('div', 'mr-skel');
      skel.setAttribute('aria-hidden', 'true');
      skel.appendChild(el('i'));
      skel.appendChild(el('i', 'mr-skel-short'));
      skel.appendChild(el('i'));
      box.appendChild(skel);
    }
  }

  function renderHero() {
    var routes = state.routes || [];
    var live = 0;
    var total = 0;
    var cooling = 0;
    for (var i = 0; i < routes.length; i += 1) {
      var list = routes[i].channels || [];
      for (var j = 0; j < list.length; j += 1) {
        var ch = list[j];
        total += 1;
        if (ch.live !== false) live += 1;
        var fault = ch.fault;
        if (fault && typeof fault.retryInMs === 'number' && fault.retryInMs > 0) cooling += 1;
      }
    }
    document.getElementById('sRoutes').textContent = String(routes.length);
    document.getElementById('sLive').textContent = live + '/' + total;
    document.getElementById('sCool').textContent = String(cooling);
    var invalid = 0;
    var health = state.health || [];
    for (var h = 0; h < health.length; h += 1) if (health[h].permanent === true) invalid += 1;
    document.getElementById('sBad').textContent = String(invalid);
    document.getElementById('sBadWrap').className = invalid > 0 ? 'mr-stat mr-stat-bad' : 'mr-stat';
    document.getElementById('cleanBad').disabled = invalid === 0;
    document.getElementById('cleanBad').textContent = invalid > 0 ? '一键清理失效 ' + invalid : '一键清理失效';
    document.getElementById('sub').textContent = '对外 provider ' + (state.provider || '?') +
      (state.files && state.files.routes ? ' · ' + state.files.routes : '');
  }

  function pickerHintText(picker) {
    if (picker === null || picker === undefined) return '不过滤：picker 里能看到所有通道';
    var list = picker.list || [];
    var always = picker.alwaysVisible || [];
    var tail = always.length > 0 ? '，常显 ' + always.length + ' 项' : '';
    if (picker.mode === 'keep') return '模式 keep：隐藏列表内 ' + list.length + ' 项' + tail;
    return '模式 hide：只留列表内 ' + list.length + ' 项' + tail;
  }

  function markSegs(id, value) {
    var segs = document.querySelectorAll('#' + id + ' button');
    for (var i = 0; i < segs.length; i += 1) {
      var on = segs[i].getAttribute('data-v') === value;
      segs[i].className = on ? 'mr-segbtn mr-on' : 'mr-segbtn';
      segs[i].setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    return segs;
  }

  function renderControls() {
    var opts = state.options || {};
    var segs = markSegs('effortMode', opts.effortMode);
    for (var i = 0; i < segs.length; i += 1) {
      segs[i].onclick = function () { apply({ effortMode: this.getAttribute('data-v') }); };
    }
    document.getElementById('sticky').checked = opts.sticky === true;
    document.getElementById('showInSidebar').checked = opts.showInSidebar === true;
    document.getElementById('showInSidebar').onchange = function () { apply({ showInSidebar: this.checked }); };
    document.getElementById('discover').checked = opts.discover === true;
    document.getElementById('appendDiscovered').checked = opts.appendDiscovered === true;
    document.getElementById('includeUndiscovered').checked = opts.includeUndiscovered === true;
    document.getElementById('sticky').onchange = function () { apply({ sticky: this.checked }); };
    var ssegs = markSegs('stickyScope', opts.stickyScope || 'global');
    for (var k = 0; k < ssegs.length; k += 1) {
      ssegs[k].onclick = function () { apply({ stickyScope: this.getAttribute('data-v') }); };
    }
    document.getElementById('discover').onchange = function () { apply({ discover: this.checked }); };
    document.getElementById('appendDiscovered').onchange = function () { apply({ appendDiscovered: this.checked }); };
    document.getElementById('includeUndiscovered').onchange = function () { apply({ includeUndiscovered: this.checked }); };

    var picker = opts.picker === undefined ? null : opts.picker;
    var pmode = picker === null ? 'off' : (picker.mode === 'keep' ? 'keep' : 'hide');
    var pseg = markSegs('pickerMode', pmode);
    for (var j = 0; j < pseg.length; j += 1) {
      pseg[j].onclick = function () {
        var v = this.getAttribute('data-v');
        if (v === 'off') return apply({ picker: null });
        var list = picker && picker.list ? picker.list : [];
        if (list.length === 0) {
          msg('过滤列表还是空的：先在 routes.json 里写 picker.list，再启用过滤。', true);
          return;
        }
        return apply({ picker: { mode: v, list: list, alwaysVisible: picker ? (picker.alwaysVisible || []) : [] } });
      };
    }
    document.getElementById('pickerHint').textContent = pickerHintText(picker);
  }

  function emptyCard(none) {
    var box = el('div', 'mr-empty');
    var ico = el('div', 'mr-empty-ico');
    ico.appendChild(icon(none ? 'routes' : 'search', 18));
    box.appendChild(ico);
    box.appendChild(el('div', 'mr-empty-t', none ? '还没有任何路由' : '没有匹配的路由'));
    box.appendChild(el('div', 'mr-empty-d', none
      ? '给任意一个通道发一条消息，或者往 routes.json 里写一条，路由就会出现在这里。'
      : '没有匹配「' + needle + '」的路由。换个关键词，或者清掉筛选。'));
    var button = el('button', none ? 'mr-btn mr-btn-primary' : 'mr-btn', none ? '新建路由' : '清除筛选');
    button.onclick = none
      ? function () { openForm(true); }
      : function () { needle = ''; document.getElementById('search').value = ''; renderList(); };
    box.appendChild(button);
    return box;
  }

  function clearButton(key) {
    var reset = el('button', 'mr-btn mr-btn-ghost mr-btn-mini', '解除');
    reset.onclick = function () {
      post('/api/cooldown/clear', { key: key })
        .then(function (data) { state = data.state; render(); msg('已解除 ' + key + ' 的冷却'); })
        .catch(function (err) { msg('操作失败：' + err.message, true); });
    };
    return reset;
  }

  function saveChain(id, chain, focus) {
    post('/api/chain', { id: id, chain: chain })
      .then(function (data) {
        state = data.state;
        render();
        msg('链序已保存');
        if (focus) focusKey(focus);
      })
      .catch(function (err) { msg('保存失败：' + err.message, true); });
  }

  function focusKey(key) {
    var box = document.getElementById('rows');
    if (!box) return;
    var items = box.querySelectorAll('.mr-ch');
    for (var i = 0; i < items.length; i += 1) {
      if (items[i].getAttribute('data-key') === key) { items[i].focus(); return; }
    }
  }

  function chainRow(route, ch, index, keys) {
    var fault = ch.fault;
    var isCooling = !!fault && typeof fault.retryInMs === 'number' && fault.retryInMs > 0;
    var isDead = !!fault && !isCooling;
    var li = el('li', 'mr-ch' + (isCooling ? ' mr-cool' : '') + (isDead ? ' mr-dead' : '') + (ch.disabled ? ' mr-off' : '') + (ch.preferred ? ' mr-pref' : ''));
    li.setAttribute('draggable', 'true');
    li.setAttribute('tabindex', '0');
    li.setAttribute('data-key', ch.key);
    li.setAttribute('data-route', route.id);
    li.title = '拖到另一条通道上换序；聚焦后按 Alt+↑ / Alt+↓ 也能换序';
    li.setAttribute('aria-label', '第 ' + (index + 1) + ' 条通道 ' + ch.key);

    var dot = el('span', 'mr-idx', String(index + 1));
    dot.setAttribute('aria-hidden', 'true');
    li.appendChild(dot);

    var main = el('span', 'mr-chmain');
    main.appendChild(el('span', 'mr-key', ch.key));
    main.appendChild(el('span', 'mr-eff', effortLabel(ch.efforts)));
    if (route.channelPolicy && route.channelPolicy[ch.key]) {
      var mark = el('span', 'mr-polmark', '档位设定');
      mark.title = '这条通道设了档位别名或固定档';
      main.appendChild(mark);
    }
    li.appendChild(main);

    var st = el('span', 'mr-chstate');
    if (ch.disabled) {
      st.appendChild(pill('muted', '已禁用'));
    } else if (isCooling) {
      st.appendChild(pill('warn', '冷却 ' + Math.ceil(fault.retryInMs / 1000) + 's · ' + (fault.code || '?')));
      st.appendChild(clearButton(ch.key));
    } else if (isDead) {
      st.appendChild(pill('bad', '不可用 · ' + (fault.code || '?')));
      st.appendChild(clearButton(ch.key));
    } else if (ch.preferred) {
      st.appendChild(pill('good', '优先'));
    } else if (index === 0) {
      st.appendChild(pill('accent', '链首'));
    }
    li.appendChild(st);

    var acts = el('span', 'mr-chacts');
    var ladder = el('button', 'mr-btn mr-btn-ghost mr-btn-mini', '档位');
    ladder.title = '给这条通道的档位起别名，或固定用某一档';
    ladder.onclick = function () { openPolicy(route, ch.key); };
    var up = el('button', 'mr-btn mr-btn-ghost mr-btn-mini', '↑');
    up.title = '上移一位';
    up.disabled = index === 0;
    up.onclick = function () { moveChannel(route.id, keys, index, -1); };
    var down = el('button', 'mr-btn mr-btn-ghost mr-btn-mini', '↓');
    down.title = '下移一位';
    down.disabled = index === keys.length - 1;
    down.onclick = function () { moveChannel(route.id, keys, index, 1); };
    var flip = el('button', 'mr-btn mr-btn-ghost mr-btn-mini', ch.disabled ? '启用' : '禁用');
    flip.onclick = function () { channelAction(route.id, ch.disabled ? 'enable' : 'disable', ch.key); };
    var drop = el('button', 'mr-btn mr-btn-ghost mr-btn-danger mr-btn-mini', '删除');
    drop.title = '从这条路由里删掉该通道';
    drop.onclick = function () { channelAction(route.id, 'remove', ch.key); };
    acts.appendChild(ladder);
    acts.appendChild(up);
    acts.appendChild(down);
    acts.appendChild(flip);
    acts.appendChild(drop);
    li.appendChild(acts);

    li.addEventListener('dragstart', function (ev) {
      dragging = true;
      ev.dataTransfer.setData('text/plain', ch.key);
      ev.dataTransfer.effectAllowed = 'move';
      li.className += ' mr-drag';
    });
    li.addEventListener('dragend', function () {
      dragging = false;
      li.className = li.className.replace(' mr-drag', '');
    });
    li.addEventListener('dragover', function (ev) {
      ev.preventDefault();
      ev.dataTransfer.dropEffect = 'move';
      if (li.className.indexOf('mr-over') === -1) li.className += ' mr-over';
    });
    li.addEventListener('dragleave', function () {
      li.className = li.className.replace(' mr-over', '');
    });
    li.addEventListener('drop', function (ev) {
      ev.preventDefault();
      dragging = false;
      li.className = li.className.replace(' mr-over', '');
      var from = ev.dataTransfer.getData('text/plain');
      if (!from || from === ch.key) return;
      var at = keys.indexOf(from);
      var to = keys.indexOf(ch.key);
      if (at === -1 || to === -1) return;
      var next = keys.slice();
      next.splice(at, 1);
      next.splice(to, 0, from);
      saveChain(route.id, next, null);
    });
    li.addEventListener('keydown', function (ev) {
      if (ev.altKey !== true) return;
      if (ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown') return;
      ev.preventDefault();
      var target = ev.key === 'ArrowUp' ? index - 1 : index + 1;
      if (target < 0 || target >= keys.length) return;
      var next = keys.slice();
      var at = next.indexOf(ch.key);
      if (at === -1) return;
      next.splice(at, 1);
      next.splice(target, 0, ch.key);
      saveChain(route.id, next, ch.key);
    });

    return li;
  }

  /** Inline "append one channel" row under a route's chain. */
  function addChannelRow(route) {
    var box = el('div', 'mr-addch');
    var sel = el('select', 'mr-input mr-addsel');
    var none = el('option', null, '选择要添加的通道…');
    none.value = '';
    sel.appendChild(none);
    var filled = false;
    var fill = function () {
      if (filled) return;
      filled = true;
      ensureCatalog(function (models) {
        while (sel.firstChild) sel.removeChild(sel.firstChild);
        var empty = el('option', null, models.length === 0 ? '目录是空的' : '选择要添加的通道…');
        empty.value = '';
        sel.appendChild(empty);
        var have = {};
        (route.channels || []).forEach(function (c) { have[c.key] = true; });
        var added = 0;
        models.forEach(function (entry) {
          var key = entry.provider + '/' + entry.id;
          if (have[key]) return;
          var opt = el('option', null, key);
          opt.value = key;
          sel.appendChild(opt);
          added += 1;
        });
        if (added === 0 && models.length > 0) {
          while (sel.firstChild) sel.removeChild(sel.firstChild);
          var full = el('option', null, '目录里的通道都已在链上');
          full.value = '';
          sel.appendChild(full);
        }
      });
    };
    sel.onfocus = fill;
    var add = el('button', 'mr-btn mr-btn-mini', '添加');
    add.onclick = function () { if (sel.value) channelAction(route.id, 'add', sel.value); };
    box.appendChild(sel);
    box.appendChild(add);
    return box;
  }

  /* ------------------------------------------- 档位与合并：三个小编辑器 */

  var EFFORT_ORDER = ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'extra_high'];

  /** 一条路由所有通道接受的档位并集——「并集」模式下 picker 公布的就是这一套。 */
  function unionEfforts(route) {
    var seen = {};
    var out = [];
    var channels = route.channels || [];
    for (var i = 0; i < channels.length; i += 1) {
      var list = channels[i].efforts || [];
      for (var j = 0; j < list.length; j += 1) {
        var name = list[j];
        if (seen[name] === true) continue;
        seen[name] = true;
        out.push(name);
      }
    }
    out.sort(function (a, b) {
      var ia = EFFORT_ORDER.indexOf(a);
      var ib = EFFORT_ORDER.indexOf(b);
      if (ia < 0) ia = 90;
      if (ib < 0) ib = 90;
      return ia - ib;
    });
    return out;
  }

  function effortSupport(route) {
    var counts = {};
    var channels = route.channels || [];
    for (var i = 0; i < channels.length; i += 1) {
      var list = channels[i].efforts || [];
      for (var j = 0; j < list.length; j += 1) counts[list[j]] = (counts[list[j]] || 0) + 1;
    }
    return counts;
  }

  /** 所有编辑器共用的壳：scrim + 卡片，头部和底部固定，中间滚动。 */
  function openModal(title, buildBody, buildFoot) {
    closeModal();
    var scrim = el('div', 'mr-scrim');
    scrim.id = 'mrScrim';
    scrim.onclick = function (ev) { if (ev.target === scrim) closeModal(); };
    var card = el('div', 'mr-modal');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-label', title);
    var head = el('div', 'mr-modalhead');
    head.appendChild(el('div', 'mr-modaltitle', title));
    var x = el('button', 'mr-x', '×');
    x.title = '关闭';
    x.setAttribute('aria-label', '关闭');
    x.onclick = closeModal;
    head.appendChild(x);
    card.appendChild(head);
    var body = el('div', 'mr-modalbody');
    buildBody(body);
    card.appendChild(body);
    var foot = el('div', 'mr-modalfoot');
    buildFoot(foot);
    card.appendChild(foot);
    scrim.appendChild(card);
    document.body.appendChild(scrim);
    document.addEventListener('keydown', escClose);
    return scrim;
  }

  function escClose(ev) {
    if (ev.key === 'Escape') closeModal();
  }

  function closeModal() {
    document.removeEventListener('keydown', escClose);
    var old = document.getElementById('mrScrim');
    if (old && old.parentNode) old.parentNode.removeChild(old);
  }

  function footRow(nodes) {
    var row = el('div', 'mr-footrow');
    for (var i = 0; i < nodes.length; i += 1) if (nodes[i]) row.appendChild(nodes[i]);
    return row;
  }

  /** 对外档位：勾选这条路由在 picker 里公布哪几个档位。 */
  function openPublish(route) {
    var union = unionEfforts(route);
    var support = effortSupport(route);
    var picked = Array.isArray(route.publish) ? route.publish.slice() : [];
    var total = (route.channels || []).length;

    openModal('对外档位 · ' + route.id, function (body) {
      body.appendChild(el('div', 'mr-hint',
        'picker 里这条路由只显示勾选的档位。通道各自的档位没变，只是不再全部对外公布。'));
      if (union.length === 0) {
        body.appendChild(el('div', 'mr-hint', '这条路由还没有读到任何通道的档位——先让通道探测跑一轮。'));
        return;
      }
      var hint = el('div', 'mr-hint', picked.length === 0
        ? '不勾 = 跟随通道并集'
        : '只公布勾选的 ' + picked.length + ' 个档位');
      var row = el('div', 'mr-chiprow');
      union.forEach(function (name) {
        var chip = el('button', 'mr-chip' + (picked.indexOf(name) !== -1 ? ' mr-chip-on' : ''));
        chip.appendChild(el('span', null, name));
        chip.appendChild(el('i', 'mr-chipn', String(support[name] || 0)));
        chip.title = support[name] + ' / ' + total + ' 条通道接受这一档';
        chip.onclick = function () {
          var at = picked.indexOf(name);
          if (at === -1) picked.push(name); else picked.splice(at, 1);
          chip.className = 'mr-chip' + (picked.indexOf(name) !== -1 ? ' mr-chip-on' : '');
          chip.setAttribute('aria-pressed', picked.indexOf(name) !== -1 ? 'true' : 'false');
          hint.textContent = picked.length === 0
            ? '不勾 = 跟随通道并集'
            : '只公布勾选的 ' + picked.length + ' 个档位';
        };
        chip.setAttribute('aria-pressed', picked.indexOf(name) !== -1 ? 'true' : 'false');
        row.appendChild(chip);
      });
      body.appendChild(hint);
      body.appendChild(row);
    }, function (foot) {
      var all = el('button', 'mr-btn mr-btn-ghost', '全选');
      all.onclick = function () {
        picked = union.slice();
        render();
        openPublish(route);
      };
      var none = el('button', 'mr-btn mr-btn-ghost', '清空');
      none.onclick = function () {
        picked = [];
        render();
        openPublish(route);
      };
      var save = el('button', 'mr-btn mr-btn-primary', '保存');
      save.onclick = function () {
        save.disabled = true;
        save.textContent = '保存中…';
        post('/api/route/publish', { id: route.id, publish: picked })
          .then(function (data) {
            state = data.state;
            closeModal();
            render();
            msg(data.publish.length > 0
              ? '对外档位已设为 ' + data.publish.join(' / ')
              : '对外档位已恢复为通道并集');
          })
          .catch(function (err) {
            save.disabled = false;
            save.textContent = '保存';
            msg('保存失败：' + err.message, true);
          });
      };
      foot.appendChild(footRow([all, none, el('span', 'mr-spacer'), save]));
    });
  }

  /** 单条通道的档位：起别名，或固定一档。 */
  function openPolicy(route, key) {
    var channel = null;
    var channels = route.channels || [];
    for (var i = 0; i < channels.length; i += 1) if (channels[i].key === key) channel = channels[i];
    var efforts = channel && channel.efforts ? channel.efforts : [];
    var policy = (route.channelPolicy && route.channelPolicy[key]) || {};
    var alias = policy.alias || {};
    var rows = Object.keys(alias).map(function (level) {
      return { level: level, target: alias[level] === null ? '' : String(alias[level]) };
    });
    if (rows.length === 0) rows = [{ level: '', target: '' }];
    var pin = policy.pin ? String(policy.pin) : '';

    openModal('通道档位 · ' + key, function (body) {
      var pinField = el('div', 'mr-field');
      pinField.appendChild(el('div', 'mr-flabel', '固定档位'));
      var sel = el('select', 'mr-input');
      var off = el('option', null, '不固定（参与并集）');
      off.value = '';
      sel.appendChild(off);
      efforts.forEach(function (name) {
        var opt = el('option', null, '固定为 ' + name);
        opt.value = name;
        sel.appendChild(opt);
      });
      sel.value = pin;
      sel.onchange = function () { pin = sel.value; };
      pinField.appendChild(sel);
      body.appendChild(pinField);
      body.appendChild(el('div', 'mr-hint', '这条通道自己的档位：' +
        (efforts.length === 0 ? '未知' : efforts.join(' / '))));

      var aliasField = el('div', 'mr-field');
      aliasField.appendChild(el('div', 'mr-flabel', '档位别名'));
      var box = el('div', 'mr-aliasbox');
      var draw = function () {
        while (box.firstChild) box.removeChild(box.firstChild);
        rows.forEach(function (row, at) {
          var line = el('div', 'mr-aliasrow');
          var name = el('input', 'mr-input');
          name.placeholder = '对外名字，例如 heavy';
          name.value = row.level;
          name.oninput = function () { row.level = name.value; };
          line.appendChild(name);
          line.appendChild(el('span', 'mr-arrow', '→'));
          var target = el('select', 'mr-input');
          var skip = el('option', null, '不映射');
          skip.value = '';
          target.appendChild(skip);
          efforts.forEach(function (effort) {
            var opt = el('option', null, effort);
            opt.value = effort;
            target.appendChild(opt);
          });
          target.value = row.target;
          target.onchange = function () { row.target = target.value; };
          line.appendChild(target);
          var drop = el('button', 'mr-btn mr-btn-ghost mr-btn-danger mr-btn-mini', '删除');
          drop.title = '删掉这行';
          drop.onclick = function () {
            rows.splice(at, 1);
            if (rows.length === 0) rows.push({ level: '', target: '' });
            draw();
          };
          line.appendChild(drop);
          box.appendChild(line);
        });
        var add = el('button', 'mr-btn mr-btn-ghost mr-btn-mini', '+ 加一行');
        add.onclick = function () {
          rows.push({ level: '', target: '' });
          draw();
        };
        box.appendChild(add);
      };
      draw();
      aliasField.appendChild(box);
      body.appendChild(aliasField);
      body.appendChild(el('div', 'mr-hint', '别名让这条通道接受统一的档位名；固定档会让它不再参与并集。'));
    }, function (foot) {
      var cancel = el('button', 'mr-btn mr-btn-ghost', '取消');
      cancel.onclick = closeModal;
      var save = el('button', 'mr-btn mr-btn-primary', '保存');
      save.onclick = function () {
        var map = {};
        var any = false;
        rows.forEach(function (row) {
          var level = String(row.level || '').trim();
          if (level === '') return;
          map[level] = row.target === '' ? null : row.target;
          any = true;
        });
        save.disabled = true;
        save.textContent = '保存中…';
        post('/api/route/policy', { id: route.id, key: key, alias: any ? map : null, pin: pin === '' ? null : pin })
          .then(function (data) {
            state = data.state;
            closeModal();
            render();
            msg('已保存 ' + key + ' 的档位设定');
          })
          .catch(function (err) {
            save.disabled = false;
            save.textContent = '保存';
            msg('保存失败：' + err.message, true);
          });
      };
      foot.appendChild(footRow([cancel, el('span', 'mr-spacer'), save]));
    });
  }

  /** 路由合并：把一条路由的通道整体并入另一条。 */
  function openMerge(route) {
    var others = (state.routes || []).filter(function (item) {
      return item.id !== route.id && item.source === 'file';
    });
    var into = others.length > 0 ? others[0].id : '';
    var mode = 'hide';
    var count = (route.channels || []).length;

    openModal('合并路由 · ' + route.id, function (body) {
      if (others.length === 0) {
        body.appendChild(el('div', 'mr-warnbox',
          '没有可合并的目标：只有写在 routes.json 里的路由才能接收通道。'));
        return;
      }
      body.appendChild(el('div', 'mr-hint',
        '把「' + route.id + '」的 ' + count + ' 条通道整体并入下面这条路由，相当于剪切-粘贴。'));
      var target = el('div', 'mr-field');
      target.appendChild(el('div', 'mr-flabel', '并入'));
      var sel = el('select', 'mr-input');
      others.forEach(function (item) {
        var opt = el('option', null, item.id + ' · ' + (item.channels || []).length + ' 条通道');
        opt.value = item.id;
        sel.appendChild(opt);
      });
      sel.value = into;
      sel.onchange = function () { into = sel.value; };
      target.appendChild(sel);
      body.appendChild(target);

      var srcField = el('div', 'mr-field');
      srcField.appendChild(el('div', 'mr-flabel', '合并后源路由'));
      var seg = el('div', 'mr-seg');
      [['hide', '保留但隐藏'], ['delete', '直接删除']].forEach(function (pair) {
        var b = el('button', 'mr-segbtn' + (pair[0] === mode ? ' mr-on' : ''), pair[1]);
        b.setAttribute('data-v', pair[0]);
        b.setAttribute('aria-pressed', pair[0] === mode ? 'true' : 'false');
        b.onclick = function () {
          mode = pair[0];
          var kids = seg.querySelectorAll('button');
          for (var k = 0; k < kids.length; k += 1) {
            var on = kids[k].getAttribute('data-v') === mode;
            kids[k].className = on ? 'mr-segbtn mr-on' : 'mr-segbtn';
            kids[k].setAttribute('aria-pressed', on ? 'true' : 'false');
          }
        };
        seg.appendChild(b);
      });
      srcField.appendChild(seg);
      body.appendChild(srcField);
    }, function (foot) {
      var cancel = el('button', 'mr-btn mr-btn-ghost', '取消');
      cancel.onclick = closeModal;
      var go = el('button', 'mr-btn mr-btn-primary', '合并');
      if (others.length === 0) go.disabled = true;
      go.onclick = function () {
        if (into === '') return;
        go.disabled = true;
        go.textContent = '合并中…';
        post('/api/route/merge', { from: route.id, into: into, mode: mode })
          .then(function (data) {
            state = data.state;
            closeModal();
            render();
            msg('已把 ' + data.from + ' 的 ' + data.added + ' 条通道并入 ' + data.into);
          })
          .catch(function (err) {
            go.disabled = false;
            go.textContent = '合并';
            msg('合并失败：' + err.message, true);
          });
      };
      foot.appendChild(footRow([cancel, el('span', 'mr-spacer'), go]));
    });
  }

  function routeCard(route) {
    var box = el('div', 'mr-route');
    var channels = route.channels || [];
    var keys = [];
    for (var i = 0; i < channels.length; i += 1) keys.push(channels[i].key);

    var usable = 0;
    var cooling = 0;
    var dead = 0;
    var off = 0;
    for (var c = 0; c < channels.length; c += 1) {
      var probe = channels[c];
      if (probe.disabled) { off += 1; continue; }
      var fault = probe.fault;
      if (fault) {
        if (typeof fault.retryInMs === 'number' && fault.retryInMs > 0) cooling += 1;
        else dead += 1;
      }
      if (probe.live !== false) usable += 1;
    }
    var tone = 'good';
    var label = '可用';
    if (channels.length === 0) { tone = 'muted'; label = '无通道'; }
    else if (off === channels.length) { tone = 'muted'; label = '全部禁用'; }
    else if (usable === 0) { tone = 'bad'; label = '全部冷却'; }
    else if (cooling > 0) { tone = 'warn'; label = '部分冷却'; }
    else if (dead > 0) { tone = 'warn'; label = '有故障记录'; }
    else if (off > 0) { tone = 'warn'; label = off + ' 条禁用'; }

    var head = el('div', 'mr-rhead');
    var chev = el('button', 'mr-chev', route.collapsed === true ? '▸' : '▾');
    chev.title = route.collapsed === true ? '展开这条路由的通道' : '折叠这条路由的通道';
    chev.onclick = function () {
      post('/api/collapse', { id: route.id, collapsed: route.collapsed !== true })
        .then(function (data) { state = data.state; render(); })
        .catch(function (err) { msg('保存失败：' + err.message, true); });
    };
    head.appendChild(chev);
    head.appendChild(el('span', 'mr-id', route.id));
    head.appendChild(pill(tone, label));
    if (route.hidden) head.appendChild(pill('muted', 'picker 里隐藏'));
    var actions = el('span', 'mr-ractions');
    if (usable > 0) {
      var test = el('button', 'mr-btn mr-btn-ghost mr-btn-mini', '测试');
      test.title = '发一条真实请求，验证这条路由现在能不能打通';
      test.onclick = function () {
        test.disabled = true;
        test.textContent = '测试中…';
        post('/api/probe', { model: route.id })
          .then(function (data) {
            state = data.state;
            render();
            var report = data.report || {};
            msg(report.ok
              ? '探针成功：' + (report.channel || '?') + ' · ' + report.ms + 'ms'
              : '探针失败：' + ((report.error && report.error.code) || '?'), report.ok !== true);
          })
          .catch(function (err) {
            test.disabled = false;
            test.textContent = '测试';
            msg('探针失败：' + err.message, true);
          });
      };
      actions.appendChild(test);
    }
    var toggle = el('button', 'mr-btn mr-btn-ghost mr-btn-mini', route.hidden ? '在 picker 中显示' : '在 picker 中隐藏');
    toggle.onclick = function () {
      post('/api/visibility', { id: route.id, hidden: !route.hidden })
        .then(function (data) { state = data.state; render(); msg('已保存'); })
        .catch(function (err) { msg('保存失败：' + err.message, true); });
    };
    actions.appendChild(toggle);
    if (route.source === 'file') {
      var merge = el('button', 'mr-btn mr-btn-ghost mr-btn-mini', '合并…');
      merge.title = '把这条路由的通道整体并入另一条路由';
      merge.onclick = function () { openMerge(route); };
      actions.appendChild(merge);
    }
    if (route.source === 'file') {
      var del = el('button', 'mr-btn mr-btn-ghost mr-btn-danger mr-btn-mini', '删除');
      del.title = '从 routes.json 里删掉这条路由';
      del.onclick = function () { deleteRoute(route.id); };
      actions.appendChild(del);
    }
    head.appendChild(actions);
    box.appendChild(head);

    var meta = el('div', 'mr-rmeta');
    meta.appendChild(pill(route.source === 'file' ? 'accent' : 'muted', route.source === 'file' ? '手写' : '自动发现', true));
    if (route.name) meta.appendChild(el('span', 'mr-meta-txt', route.name));
    if (route.lastGood) meta.appendChild(pill('good', '上次走 ' + route.lastGood, true));
    var pub = el('button', 'mr-metabtn');
    pub.title = '选择这条路由对外公布哪几个思考档位';
    pub.appendChild(el('span', null, '对外档位：' + effortLabel(route.ladder && route.ladder.published)));
    pub.appendChild(el('i', 'mr-metabtn-ico', '编辑'));
    pub.onclick = function () { openPublish(route); };
    meta.appendChild(pub);
    if (route.ladder && route.ladder['default']) meta.appendChild(pill('muted', '默认档 ' + route.ladder['default'], true));
    box.appendChild(meta);

    if (route.collapsed === true) {
      box.className = 'mr-route mr-folded';
      box.appendChild(el('div', 'mr-foot', channels.length + ' 条通道 · 首 ' + (keys[0] || '空')));
      return box;
    }

    var list = el('ul', 'mr-chain');
    for (var n = 0; n < channels.length; n += 1) list.appendChild(chainRow(route, channels[n], n, keys));
    box.appendChild(list);
    box.appendChild(addChannelRow(route));

    if (route.lastDispatch && route.lastDispatch.at) {
      var when = new Date(route.lastDispatch.at).toLocaleString();
      var skipped = (route.lastDispatch.skipped || []).length;
      box.appendChild(el('div', 'mr-foot', '上次分发 ' + when + ' · 换腿 ' + skipped + ' 次'));
    }
    return box;
  }

  function renderList() {
    var box = document.getElementById('rows');
    while (box.firstChild) box.removeChild(box.firstChild);
    var routes = sortRoutes(state.routes || []);
    var shown = filterRoutes(routes, needle);
    if (shown.length === 0) {
      box.appendChild(emptyCard(routes.length === 0));
      return;
    }
    for (var i = 0; i < shown.length; i += 1) box.appendChild(routeCard(shown[i]));
  }

  function render() {
    if (state === null) { renderLoading(); return; }
    renderHero();
    renderControls();
    renderList();
    if (formOpen) redrawForm();
  }

  document.getElementById('mark').appendChild(icon('ladder', 18));
  document.getElementById('refresh').onclick = load;
  wireForm();
  document.getElementById('probeAll').onclick = function () {
    var button = this;
    button.disabled = true;
    button.textContent = '探测中…';
    msg('开始探测全部通道，进度显示在顶栏…');
    post('/api/probe', { all: true })
      .then(function (data) {
        state = data.state;
        render();
        var report = data.report || {};
        msg('探测完成：' + report.probed + ' 条，可用 ' + report.ok + '，失效 ' + report.dead
          + (report.autoDisabled > 0 ? '，已自动禁用 ' + report.autoDisabled : ''));
      })
      .catch(function (err) { msg('探测失败：' + err.message, true); })
      .then(function () { button.disabled = false; button.textContent = '探测全部'; });
  };

  document.getElementById('cleanBad').onclick = function () {
    post('/api/health', { action: 'disable' })
      .then(function (data) {
        state = data.state;
        render();
        msg('已禁用 ' + (data.channels === undefined ? 0 : data.channels) + ' 条失效通道');
      })
      .catch(function (err) { msg('操作失败：' + err.message, true); });
  };

  document.getElementById('resetHealth').onclick = function () {
    post('/api/health', { action: 'reset' })
      .then(function (data) {
        state = data.state;
        render();
        msg('已清空 ' + (data.dropped === undefined ? 0 : data.dropped) + ' 条探测记录');
      })
      .catch(function (err) { msg('操作失败：' + err.message, true); });
  };

  document.getElementById('clear').onclick = function () {
    post('/api/cooldown/clear-all', {})
      .then(function (data) { state = data.state; render(); msg('清除了 ' + data.cleared + ' 条冷却'); })
      .catch(function (err) { msg('操作失败：' + err.message, true); });
  };

  renderLoading();
  load();
  setInterval(load, 15000);
})();
</script>
</body>
</html>
`

