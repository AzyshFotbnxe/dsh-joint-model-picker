/**
 * dsh-joint-model-picker — one picker, many channels.
 *
 * The plugin registers a single provider route (`router` by default) whose
 * catalog is the *union* of every model the other channels already serve, and
 * whose reasoning ladder is the union of the levels those channels accept.
 * Choosing a model and a level is the whole interface; the adapter then picks
 * the first healthy channel that can serve both, and falls back to the next one
 * only while the caller has not yet seen any content.
 *
 * Route table: `<DSH_HOME>/joint-model-picker/routes.json` (also the settings file —
 * any option may live there). Learned state: `state.json`, safe to delete.
 *
 * No `@deepseek-ai/*` import: everything here goes through the `llm` service on
 * `ctx`, so the same directory installs on another machine and on a host it was
 * not written against.
 *
 * @module index.js
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { RouteStore, storeDir } from './store.js'
import { RouterAdapter } from './adapter.js'
import { installPickerFilter, normalizePicker } from './visibility.js'
import { registerDashboard } from './dashboard.mjs'

/** Cordis plugin name; also the id used by `cordis.patch.yml`. */
export const name = 'joint-model-picker'
/** Bundle package name, as declared in package.json. */
export const packageName = 'dsh-joint-model-picker'
/**
 * `llm` is required — the router is meaningless without the registry it
 * forwards into. Nothing else is injected: tools, credentials and settings are
 * reached through the channels themselves, not here.
 */
export const inject = ['llm']

/**
 * Resolve the state directory from settings.
 * @param {object} config - plugin settings.
 * @returns {string} absolute directory holding `routes.json` / `state.json`.
 */
function resolveDir(config) {
  const configured = typeof config?.dir === 'string' ? config.dir.trim() : ''
  if (configured.length === 0) return storeDir()
  if (configured === '~') return os.homedir()
  if (configured.startsWith('~/') || configured.startsWith('~\\')) return path.join(os.homedir(), configured.slice(2))
  return path.resolve(configured)
}

/**
 * Write the startup snapshot next to the route table.
 *
 * Best effort by design: a read-only or full disk must never stop the router
 * from mounting, so every failure here is swallowed after one log line.
 *
 * @param {string} dir - the route table directory.
 * @param {object} snapshot - what to record.
 */
function writeSnapshot(dir, snapshot) {
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'last-start.json'), `${JSON.stringify(snapshot, null, 2)}\n`)
  } catch {
    // diagnostics only
  }
}

/** The optional startup probe writes its own file; it must not clobber the table snapshot. */
function writeProbeReport(dir, report) {
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'probe.json'), `${JSON.stringify({ at: new Date().toISOString(), ...report }, null, 2)}\n`)
  } catch {
    // diagnostics only
  }
}

/**
 * Mount the router.
 * @param {object} ctx - the plugin context.
 * @param {object} [config] - plugin settings; merged over `routes.json`.
 */
export function apply(ctx, config = {}) {
  const logger = ctx?.logger
  const dir = resolveDir(config)
  const store = new RouteStore({ ctx, options: config, dir, logger })
  const adapter = new RouterAdapter({ ctx, store, logger })
  const providers = [store.options.provider]

  // Shorten the model picker: register the filter **before** this route goes in,
  // so the picker never flashes the full provider list on a fresh start. The
  // router keeps reading every provider through the unfiltered reader parked by
  // `installPickerFilter`, so a hidden channel is still aggregated here — which
  // is the whole point: fewer groups in the picker, no capability lost.
  const picker = installPickerFilter(ctx, normalizePicker(store.options.picker), logger)

  // A duplicated registration means the route name is already taken by another
  // install of this plugin; say so instead of letting cordis surface a raw code.
  try {
    ctx.llm.registerAdapter(providers, adapter)
  } catch (error) {
    logger?.warn?.(`joint-model-picker: cannot register route "${store.options.provider}": ${error?.message ?? error}`)
    throw error
  }

  // Any channel appearing, disappearing or re-listing its models changes what
  // this route should offer, so drop both caches on the host's own signals.
  const invalidate = () => adapter.invalidate()
  for (const event of ['llm/adapters-updated', 'llm/models-updated']) {
    try {
      ctx.on?.(event, invalidate)
    } catch {
      // A host without this event simply relies on the TTLs.
    }
  }

  // One line at startup: what the router will actually offer. Async on purpose —
  // the catalog belongs to other plugins and may still be settling. The same
  // snapshot is written next to the route table, because the host console is not
  // always reachable (packaged app, another machine) and `scripts/router.mjs`
  // needs something to read.
  Promise.resolve()
    .then(() => adapter.status())
    .then((status) => {
      const models = status.routes.length
      const listed = status.routes.filter(route => route.hidden !== true).length
      const channels = status.routes.reduce((total, route) => total + route.live.length, 0)
      logger?.info?.(`joint-model-picker: route "${store.options.provider}" offers ${models} model(s) (${listed} listed in the picker) over ${channels} channel(s); table ${store.files.routes}`)
      for (const route of status.routes) {
        logger?.debug?.(`joint-model-picker: ${route.id} <- ${route.live.map(live => live.key).join(', ') || '(no live channel)'} [${route.ladders.published.join(',')}]`)
      }
      writeSnapshot(store.dir, {
        at: new Date().toISOString(),
        provider: store.options.provider,
        models,
        listed,
        channels,
        ...(Array.isArray(store.lastProviders) ? { discoveredFrom: store.lastProviders } : {}),
        ...(picker.installed
          ? { picker: { shows: picker.visible(), hidden: picker.hidden() } }
          : {}),
        routes: status.routes.map(route => ({
          id: route.model,
          name: route.name,
          live: route.live.map(live => live.key),
          efforts: route.ladders.published,
        })),
      })
      // Optional end-to-end probe: one tiny real request through the table, so a
      // fresh machine can prove the nested dispatch works without opening the
      // picker. Off by default — it costs one request per start.
      if (store.options.probeOnStart) {
        return adapter
          .selfCheck({
            model: store.options.probeModel,
            effort: store.options.probeEffort,
            timeoutMs: store.options.probeTimeoutMs,
          })
          .then((probe) => {
            if (probe.ok) logger?.info?.(`joint-model-picker: probe ok via ${probe.channel ?? '?'} in ${probe.ms}ms`)
            else logger?.warn?.(`joint-model-picker: probe failed: ${probe.error?.code ?? '?'} ${probe.error?.message ?? ''}`)
            writeProbeReport(store.dir, probe)
            return probe
          })
      }
      return undefined
    })
    .catch((error) => {
      logger?.warn?.(`joint-model-picker: initial catalog read failed: ${error?.message ?? error}`)
      writeSnapshot(store.dir, { at: new Date().toISOString(), provider: store.options.provider, error: String(error?.message ?? error) })
    })

  // ---- scheduled health sweep -------------------------------------------------
  //
  // A `setTimeout` chain, not `setInterval`: the panel can change the interval
  // or switch the sweep off at any moment, and only re-reading the options on
  // every tick makes that take effect without restarting the host. The first
  // tick is deliberately late — a machine that starts with 190 channels should
  // not fire 190 probes before the window has even painted.
  let sweepTimer
  let sweepStopped = false
  const armSweep = (delayMs) => {
    if (sweepStopped) return
    clearTimeout(sweepTimer)
    sweepTimer = setTimeout(runSweep, delayMs)
    sweepTimer.unref?.()
  }
  const runSweep = async () => {
    if (sweepStopped) return
    const config = store.options.autoProbe
    if (!config.enabled || config.intervalMs <= 0) {
      // Idle re-check every minute, so switching it on in the panel works.
      armSweep(60000)
      return
    }
    try {
      const report = await adapter.probeAllChannels({ scheduled: true, staleMs: config.intervalMs })
      if (report.aborted === true) {
        // The host is going away; the next instance will arm its own timer.
        logger?.info?.('joint-model-picker: health sweep stopped — the plugin context is gone')
        return
      }
      if (report.probed > 0) {
        logger?.info?.(`joint-model-picker: health sweep probed ${report.probed}/${report.total} channel(s) — ${report.ok} ok, ${report.failed} failed, ${report.dead.length} dead`)
      }
    } catch (error) {
      logger?.warn?.(`joint-model-picker: health sweep failed: ${error?.message ?? error}`)
    }
    armSweep(Math.max(60000, store.options.autoProbe.intervalMs))
  }
  armSweep(120000)
  try {
    ctx.effect?.(() => () => {
      sweepStopped = true
      clearTimeout(sweepTimer)
      adapter.dispose?.()
    })
  } catch {
    // `effect` is optional; a host without it just leaves the timer running.
  }

  // The panel: a prefix route on the host webserver plus the JSON API behind
  // it. Attached after the adapter is live so `/api/state` never answers from a
  // half-built table, and before `provide` so a diagnostic caller sees the
  // dashboard handle too.
  const dashboard = registerDashboard(ctx, { store, adapter, logger })

  // Expose the store for diagnostics from another plugin or a dev console.
  try {
    ctx.provide?.('joint-model-picker', { store, adapter, dir, picker, dashboard, status: () => adapter.status() })
  } catch {
    // `provide` is optional; nothing breaks without it.
  }
}
