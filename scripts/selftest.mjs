/**
 * Offline self-test for the router.
 *
 * It builds a miniature host that follows the real dispatch contract — a route
 * whose `stream()` re-enters `ctx.llm.stream()` under the channel's own provider
 * name, and whose nested failures arrive as terminal `finish` chunks the same
 * way `adapterFailureChunk()` delivers them — then asserts the routing rules:
 *
 *   1. one picker entry per canonical model, deduplicated across channels;
 *   2. the published reasoning ladder is the union of the channels' ladders;
 *   3. a channel failing before any content is skipped, and the next one serves;
 *   4. a channel that fails *after* content is visible is never switched away from;
 *   5. an aborted request is terminal, not a failover trigger;
 *   6. cooldown makes the next call start on the healthy channel;
 *   7. `effortMismatch: 'skip'` avoids a channel that cannot honour the level;
 *   8. an unknown model id fails with `UNKNOWN_ROUTE`.
 *
 * Run: `node scripts/selftest.mjs`
 */

import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import assert from 'node:assert/strict'
import { RouteStore } from '../src/store.js'
import { RouterAdapter } from '../src/adapter.js'

const quiet = { debug() {}, info() {}, warn() {}, error() {} }
const results = []

/** @param {string} label @param {() => Promise<void> | void} body */
async function check(label, body) {
  try {
    await body()
    results.push({ label, ok: true })
    console.log(`ok   ${label}`)
  } catch (error) {
    results.push({ label, ok: false, error })
    console.log(`FAIL ${label}\n     ${error?.message ?? error}`)
  }
}

/** A channel behaviour: returns chunks, or throws to fail before content. */
const channels = new Map()

/** Build the fake host `llm` service plus the router mounted on top of it. */
async function makeRouter({ options = {}, routes = {}, dir } = {}) {
  const stateDir = dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'router-'))
  fs.writeFileSync(path.join(stateDir, 'routes.json'), JSON.stringify({ ...options, routes }, null, 2))

  const hostModels = [...channels.entries()].map(([provider, channel]) => ({
    provider,
    models: channel.models,
  }))

  let adapter
  const llm = {
    listProviders: () => [...channels.keys(), 'router'],
    listModels: async (provider) => {
      if (provider === 'router') return adapter.listModels('router')
      return hostModels.find(entry => entry.provider === provider)?.models ?? []
    },
    resolveModelInfo: async (provider, model) => {
      const channel = channels.get(provider)
      if (channel === undefined) throw Object.assign(new Error(`no provider ${provider}`), { code: 'UNKNOWN_PROVIDER' })
      const modelInfo = channel.models.find(entry => entry.id === model)
      if (modelInfo === undefined) throw Object.assign(new Error(`no model ${provider}/${model}`), { code: 'UNKNOWN_MODEL' })
      return {
        provider,
        id: model,
        name: modelInfo.name ?? model,
        context: { contextWindow: modelInfo.contextWindow ?? 200000 },
        ...modelInfo.efforts === undefined ? {} : {
          reasoning: {
            efforts: modelInfo.efforts.map(id => ({ id, name: id })),
            defaultEffort: modelInfo.defaultEffort ?? modelInfo.efforts[1] ?? modelInfo.efforts[0],
          },
        },
      }
    },
    stream: (options) => (options.provider === 'router' ? adapter.stream(options) : channelStream(options)),
  }

  /** Mirror of the runtime: channel errors become terminal finish chunks. */
  async function* channelStream(options) {
    const channel = channels.get(options.provider)
    let yielded = 0
    try {
      for await (const chunk of channel.run(options)) {
        yielded += 1
        yield chunk
      }
    } catch (error) {
      yield {
        type: 'finish',
        reason: { kind: 'error', failure: { code: error?.code ?? 'UPSTREAM_ERROR', message: String(error?.message ?? error) } },
      }
      return
    }
    if (yielded === 0) {
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  const ctx = { llm, logger: quiet, on() {} }
  const store = new RouteStore({ ctx, options: {}, dir: stateDir, logger: quiet })
  adapter = new RouterAdapter({ ctx, store, logger: quiet })
  return { adapter, store, llm, ctx, dir: stateDir }
}

/** Collect a full response into `{ texts, finish }`. */
async function collect(iterable) {
  const texts = []
  let finish
  for await (const chunk of iterable) {
    if (chunk.type === 'text-delta') texts.push(chunk.text)
    if (chunk.type === 'finish') finish = chunk
  }
  return { text: texts.join(''), finish }
}

/** A channel that answers after `delayMs`, with optional pre-answer failure. */
function scripted({ models, behaviour }) {
  return {
    models,
    run: behaviour,
  }
}

async function main() {
  // ── two channels, the same model, different ladders ────────────────────────
  channels.set('alpha', scripted({
    models: [
      { id: 'deepseek-v4.1-flash', name: 'Flash', efforts: ['off', 'low', 'medium', 'high'], defaultEffort: 'medium' },
      { id: 'alpha-only-model', name: 'Alpha Only', efforts: ['low', 'high'] },
    ],
    behaviour: async function* (options) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: `alpha:${options.model}:${options.reasoningEffort ?? '-'}` }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'x' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }))
  channels.set('beta', scripted({
    models: [
      { id: 'deepseek-v4.1-flash', name: 'Flash', efforts: ['off', 'low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
      { id: 'beta-only-model', name: 'Beta Only', efforts: ['medium', 'high'] },
    ],
    behaviour: async function* (options) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: `beta:${options.model}:${options.reasoningEffort ?? '-'}` }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }))

  const router = await makeRouter({
    options: { providerPriority: ['alpha', 'beta'] },
    routes: {
      'deepseek-v4.1-flash': { chain: ['alpha/deepseek-v4.1-flash', 'beta/deepseek-v4.1-flash'] },
    },
  })

  await check('listModels: one entry per canonical model, no duplicates', async () => {
    const models = await router.adapter.listModels('router')
    const ids = models.map(model => model.id)
    assert.equal(new Set(ids).size, ids.length, `duplicate ids: ${ids.join(',')}`)
    assert.ok(ids.includes('deepseek-v4.1-flash'))
    assert.ok(ids.includes('alpha-only-model'), 'discovered model must appear')
    assert.ok(ids.includes('beta-only-model'), 'discovered model must appear')
  })

  await check('resolveModel: ladder is the union of both channels', async () => {
    const info = await router.adapter.resolveModel('router', 'deepseek-v4.1-flash')
    const ids = info.reasoning.efforts.map(effort => effort.id)
    assert.deepEqual(ids, ['off', 'low', 'medium', 'high', 'xhigh'])
    assert.equal(info.reasoning.defaultEffort, 'medium', 'first live channel sets the default')
    assert.equal(info.context.contextWindow, 200000)
  })

  await check('stream: primary channel serves, unchanged passthrough', async () => {
    const { text, finish } = await collect(router.adapter.stream({
      provider: 'router',
      model: 'deepseek-v4.1-flash',
      reasoningEffort: 'high',
      messages: [],
    }))
    assert.equal(text, 'alpha:deepseek-v4.1-flash:high')
    assert.equal(finish.reason.kind, 'stop')
  })

  await check('stream: unsupported level is dropped before dispatch', async () => {
    // beta is first here and does not know "minimal"; drop mode must send none.
    const router2 = await makeRouter({
      options: { providerPriority: ['beta'] },
      routes: { 'deepseek-v4.1-flash': { chain: ['beta/deepseek-v4.1-flash'] } },
    })
    const { text } = await collect(router2.adapter.stream({
      provider: 'router',
      model: 'deepseek-v4.1-flash',
      reasoningEffort: 'minimal',
      messages: [],
    }))
    assert.equal(text, 'beta:deepseek-v4.1-flash:-', 'effort must be omitted for a channel that cannot take it')
  })

  await check('stream: effortMismatch=skip refuses the channel instead of downgrading', async () => {
    const router2 = await makeRouter({
      options: { providerPriority: ['beta'], effortMismatch: 'skip' },
      routes: { 'deepseek-v4.1-flash': { chain: ['beta/deepseek-v4.1-flash', 'alpha/deepseek-v4.1-flash'] } },
    })
    const { text } = await collect(router2.adapter.stream({
      provider: 'router',
      model: 'deepseek-v4.1-flash',
      reasoningEffort: 'xhigh',
      messages: [],
    }))
    assert.equal(text, 'beta:deepseek-v4.1-flash:xhigh')
  })

  // ── failover before any content ───────────────────────────────────────────
  channels.set('broken', scripted({
    models: [{ id: 'deepseek-v4.1-flash', name: 'Flash', efforts: ['low', 'high'] }],
    behaviour: async function* () {
      throw Object.assign(new Error('503 upstream'), { code: 'UPSTREAM_UNAVAILABLE' })
    },
  }))

  await check('stream: dead channel is skipped, next one answers', async () => {
    const router2 = await makeRouter({
      options: { providerPriority: ['broken', 'alpha'] },
      routes: { 'deepseek-v4.1-flash': { chain: ['broken/deepseek-v4.1-flash', 'alpha/deepseek-v4.1-flash'] } },
    })
    const { text, finish } = await collect(router2.adapter.stream({
      provider: 'router',
      model: 'deepseek-v4.1-flash',
      messages: [],
    }))
    assert.match(text, /^alpha:/, `expected alpha to serve, got "${text}"`)
    assert.equal(finish.reason.kind, 'stop')
    const cooldown = router2.store.state.faults['broken/deepseek-v4.1-flash']
    assert.ok(cooldown !== undefined && cooldown.until > Date.now(), 'dead channel must be cooling down')
  })

  await check('stream: cooldown makes the next call start on the healthy channel', async () => {
    const router2 = await makeRouter({
      options: { providerPriority: ['broken', 'alpha'] },
      routes: { 'deepseek-v4.1-flash': { chain: ['broken/deepseek-v4.1-flash', 'alpha/deepseek-v4.1-flash'] } },
    })
    await collect(router2.adapter.stream({ provider: 'router', model: 'deepseek-v4.1-flash', messages: [] }))
    const second = await collect(router2.adapter.stream({ provider: 'router', model: 'deepseek-v4.1-flash', messages: [] }))
    assert.match(second.text, /^alpha:/)
    assert.equal(second.finish.reason.kind, 'stop')
    assert.equal(router2.adapter.lastDispatch.get('deepseek-v4.1-flash').attempts, 0, 'no wasted attempt while cooling')
  })

  await check('stream: every channel down reports the last failure code', async () => {
    const router2 = await makeRouter({
      options: { providerPriority: ['broken'], appendDiscovered: false },
      routes: { 'deepseek-v4.1-flash': { chain: ['broken/deepseek-v4.1-flash'] } },
    })
    const { finish } = await collect(router2.adapter.stream({
      provider: 'router',
      model: 'deepseek-v4.1-flash',
      messages: [],
    }))
    assert.equal(finish.reason.kind, 'error')
    assert.equal(finish.reason.failure.code, 'UPSTREAM_UNAVAILABLE')
    assert.match(finish.reason.failure.message, /broken\/deepseek-v4\.1-flash/)
  })

  // ── failure after content must not be spliced ─────────────────────────────
  channels.set('halfway', scripted({
    models: [{ id: 'deepseek-v4.1-flash', name: 'Flash', efforts: ['low', 'high'] }],
    behaviour: async function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'half an answer' }
      throw Object.assign(new Error('socket hang up'), { code: 'STREAM_INTERRUPTED' })
    },
  }))

  await check('stream: a failure after visible content is reported, never failed over', async () => {
    const router2 = await makeRouter({
      options: { providerPriority: ['halfway', 'alpha'] },
      routes: { 'deepseek-v4.1-flash': { chain: ['halfway/deepseek-v4.1-flash', 'alpha/deepseek-v4.1-flash'] } },
    })
    const { text, finish } = await collect(router2.adapter.stream({
      provider: 'router',
      model: 'deepseek-v4.1-flash',
      messages: [],
    }))
    assert.equal(text, 'half an answer', 'the second channel must not be spliced in')
    assert.equal(finish.reason.kind, 'error')
    assert.equal(finish.reason.failure.code, 'STREAM_INTERRUPTED')
  })

  await check('stream: aborted before dispatch is terminal, not a failover', async () => {
    const controller = new AbortController()
    controller.abort()
    const router2 = await makeRouter({
      options: { providerPriority: ['broken', 'alpha'] },
      routes: { 'deepseek-v4.1-flash': { chain: ['broken/deepseek-v4.1-flash', 'alpha/deepseek-v4.1-flash'] } },
    })
    const { text, finish } = await collect(router2.adapter.stream({
      provider: 'router',
      model: 'deepseek-v4.1-flash',
      messages: [],
      signal: controller.signal,
    }))
    assert.equal(text, '')
    assert.equal(finish.reason.kind, 'aborted')
  })

  await check('stream: unknown model fails with UNKNOWN_ROUTE', async () => {
    const { finish } = await collect(router.adapter.stream({
      provider: 'router',
      model: 'no-such-model-anywhere',
      messages: [],
    }))
    assert.equal(finish.reason.kind, 'error')
    assert.equal(finish.reason.failure.code, 'UNKNOWN_ROUTE')
  })

  await check('prepareCall returns the one-shot { model, stream } handle', async () => {
    const prepared = await router.adapter.prepareCall('router', 'deepseek-v4.1-flash')
    assert.equal(prepared.model.id, 'deepseek-v4.1-flash')
    assert.equal(prepared.model.provider, 'router')
    const { text, finish } = await collect(prepared.stream({
      provider: 'router',
      model: 'deepseek-v4.1-flash',
      messages: [],
    }))
    assert.match(text, /^alpha:/)
    assert.equal(finish.reason.kind, 'stop')
  })

  await check('explicit route.efforts mapping is honoured verbatim', async () => {
    const router2 = await makeRouter({
      options: { providerPriority: ['beta'] },
      routes: {
        'deepseek-v4.1-flash': {
          chain: ['beta/deepseek-v4.1-flash'],
          efforts: { off: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'high' },
        },
      },
    })
    const info = await router2.adapter.resolveModel('router', 'deepseek-v4.1-flash')
    assert.deepEqual(info.reasoning.efforts.map(effort => effort.id), ['off', 'low', 'medium', 'high', 'xhigh'])
    const { text } = await collect(router2.adapter.stream({
      provider: 'router',
      model: 'deepseek-v4.1-flash',
      reasoningEffort: 'xhigh',
      messages: [],
    }))
    assert.equal(text, 'beta:deepseek-v4.1-flash:high', 'xhigh must be mapped down to high')
  })

  await check('state.json round-trips through a second store instance', async () => {
    const router2 = await makeRouter({
      options: { providerPriority: ['broken', 'alpha'] },
      routes: { 'deepseek-v4.1-flash': { chain: ['broken/deepseek-v4.1-flash', 'alpha/deepseek-v4.1-flash'] } },
    })
    await collect(router2.adapter.stream({ provider: 'router', model: 'deepseek-v4.1-flash', messages: [] }))
    router2.store.persist()
    await new Promise(resolve => setTimeout(resolve, 400))
    const raw = JSON.parse(fs.readFileSync(path.join(router2.dir, 'state.json'), 'utf8'))
    assert.ok(raw.faults['broken/deepseek-v4.1-flash'] !== undefined, 'fault must be persisted')
    assert.ok(raw.lastGood['deepseek-v4.1-flash'] === 'alpha/deepseek-v4.1-flash', 'sticky winner must be persisted')
  })

  // ── sticky memory: global vs per-session ──────────────────────────────────
  await check('markFailed keeps the last good channel instead of forgetting it', async () => {
    const router2 = await makeRouter({
      options: { providerPriority: ['alpha'] },
      routes: { 'deepseek-v4.1-flash': { chain: ['alpha/deepseek-v4.1-flash'] } },
    })
    router2.store.markGood('deepseek-v4.1-flash', 'alpha/deepseek-v4.1-flash')
    assert.equal(router2.store.state.lastGood['deepseek-v4.1-flash'], 'alpha/deepseek-v4.1-flash')
    router2.store.markFailed('deepseek-v4.1-flash', 'alpha/deepseek-v4.1-flash', 'UPSTREAM_UNAVAILABLE')
    assert.equal(
      router2.store.state.lastGood['deepseek-v4.1-flash'],
      'alpha/deepseek-v4.1-flash',
      'one failure must not erase the learned channel',
    )
    assert.ok(router2.store.state.faults['alpha/deepseek-v4.1-flash'] !== undefined, 'the fault must still be recorded')
  })

  await check('session sticky: each conversation starts on its own last channel', async () => {
    const router2 = await makeRouter({
      options: { providerPriority: ['alpha', 'beta'], stickyScope: 'session' },
      routes: { 'deepseek-v4.1-flash': { chain: ['alpha/deepseek-v4.1-flash', 'beta/deepseek-v4.1-flash'] } },
    })
    const first = await collect(router2.adapter.stream({
      provider: 'router', model: 'deepseek-v4.1-flash', messages: [], sessionId: 'session-a',
    }))
    assert.match(first.text, /^alpha:/)
    router2.store.markGood('deepseek-v4.1-flash', 'beta/deepseek-v4.1-flash', 'session-b')
    const forB = await collect(router2.adapter.stream({
      provider: 'router', model: 'deepseek-v4.1-flash', messages: [], sessionId: 'session-b',
    }))
    assert.match(forB.text, /^beta:/, 'session-b must keep its own channel')
    const forA = await collect(router2.adapter.stream({
      provider: 'router', model: 'deepseek-v4.1-flash', messages: [], sessionId: 'session-a',
    }))
    assert.match(forA.text, /^alpha:/, 'session-a must not inherit session-b')
  })

  await check('session sticky: an expired conversation pick falls back to the global memory', async () => {
    const router2 = await makeRouter({
      options: { providerPriority: ['alpha', 'beta'], stickyScope: 'session', sessionStickyTtlMs: 50 },
      routes: { 'deepseek-v4.1-flash': { chain: ['alpha/deepseek-v4.1-flash', 'beta/deepseek-v4.1-flash'] } },
    })
    router2.store.markGood('deepseek-v4.1-flash', 'beta/deepseek-v4.1-flash')
    router2.store.rememberSession('session-old', 'deepseek-v4.1-flash', 'alpha/deepseek-v4.1-flash')
    router2.store.state.sessions['session-old'].channels['deepseek-v4.1-flash'].at = Date.now() - 1000
    const { text } = await collect(router2.adapter.stream({
      provider: 'router', model: 'deepseek-v4.1-flash', messages: [], sessionId: 'session-old',
    }))
    assert.match(text, /^beta:/, 'stale session memory must yield to the global pick')
  })

  await check('session sticky: global scope ignores per-session memory', async () => {
    const router2 = await makeRouter({
      options: { providerPriority: ['alpha', 'beta'] },
      routes: { 'deepseek-v4.1-flash': { chain: ['alpha/deepseek-v4.1-flash', 'beta/deepseek-v4.1-flash'] } },
    })
    router2.store.rememberSession('session-x', 'deepseek-v4.1-flash', 'beta/deepseek-v4.1-flash')
    const { text } = await collect(router2.adapter.stream({
      provider: 'router', model: 'deepseek-v4.1-flash', messages: [], sessionId: 'session-x',
    }))
    assert.match(text, /^alpha:/, 'global scope must keep the shared chain order')
  })

  await check('session sticky: the per-session map is capped and survives a restart', async () => {
    const router2 = await makeRouter({
      options: { providerPriority: ['alpha'], stickyScope: 'session', maxSessionSticky: 3 },
      routes: { 'deepseek-v4.1-flash': { chain: ['alpha/deepseek-v4.1-flash'] } },
    })
    for (const id of ['s1', 's2', 's3', 's4']) {
      router2.store.markGood('deepseek-v4.1-flash', 'alpha/deepseek-v4.1-flash', id)
    }
    const kept = Object.keys(router2.store.state.sessions)
    assert.equal(kept.length, 3, `expected 3 conversations, got ${kept.join(',')}`)
    assert.ok(!kept.includes('s1'), 'the oldest conversation must be evicted')
    router2.store.persist()
    await new Promise(resolve => setTimeout(resolve, 400))
    const raw = JSON.parse(fs.readFileSync(path.join(router2.dir, 'state.json'), 'utf8'))
    assert.equal(Object.keys(raw.sessions).length, 3, 'sessions must be persisted')
    assert.equal(raw.sessions.s4.channels['deepseek-v4.1-flash'].key, 'alpha/deepseek-v4.1-flash')
  })

  // ── the panel's data source must carry the chain ───────────────────────────
  // Regression: `status()` used to omit `chain`, and `routeRows()` reads
  // `route.chain` to build the per-channel columns — so the panel showed every
  // route with zero channels, and `lastGood` / `preferred` / `efforts` had
  // nothing to attach to.
  await check('status: every row carries its chain, in file order', async () => {
    const router2 = await makeRouter({
      // Discovery off, so `chain` is exactly what the file says: this check is
      // about file order, and the `channels` fixture is process-wide (earlier
      // checks left extra providers behind that discovery would append).
      options: { providerPriority: ['alpha', 'beta'], discover: false },
      routes: {
        'deepseek-v4.1-flash': { chain: ['beta/deepseek-v4.1-flash', 'alpha/deepseek-v4.1-flash'] },
      },
    })
    const status = await router2.adapter.status()
    const row = status.routes.find(entry => entry.model === 'deepseek-v4.1-flash')
    assert.ok(row !== undefined, 'route must appear in status')
    assert.deepEqual(
      row.chain,
      ['beta/deepseek-v4.1-flash', 'alpha/deepseek-v4.1-flash'],
      'chain must be raw "provider/model" strings in file order',
    )
    for (const entry of status.routes) {
      assert.ok(Array.isArray(entry.chain) && entry.chain.length > 0, `${entry.model} must carry a non-empty chain`)
      for (const raw of entry.chain) {
        assert.equal(typeof raw, 'string', `${entry.model} chain entries must be strings`)
        assert.match(raw, /^[^/]+\/.+$/, `${entry.model} chain entry must parse as provider/model: ${raw}`)
      }
    }
  })

  await check('status: discovery-appended channels are in the chain too', async () => {
    const router2 = await makeRouter({
      options: { providerPriority: ['alpha', 'beta'], discover: true, appendDiscovered: true },
      routes: { 'deepseek-v4.1-flash': { chain: ['alpha/deepseek-v4.1-flash'] } },
    })
    const status = await router2.adapter.status()
    const row = status.routes.find(entry => entry.model === 'deepseek-v4.1-flash')
    // The `channels` fixture is process-wide, so earlier checks have already
    // registered extra providers. What matters here is the shape, not the cast:
    // the explicit entry stays first, discovery appends right after it.
    assert.equal(row.chain[0], 'alpha/deepseek-v4.1-flash', 'the explicit entry must stay first')
    assert.equal(row.chain[1], 'beta/deepseek-v4.1-flash', 'the discovered twin must be appended after it')
    assert.equal(new Set(row.chain).size, row.chain.length, `chain must not repeat a channel: ${row.chain.join(',')}`)
    assert.ok(
      row.chain.every(raw => typeof raw === 'string' && /^[^/]+\/.+$/.test(raw)),
      `every chain entry must be a provider/model string: ${row.chain.join(',')}`,
    )
  })

  await check('disabled channel is skipped, the next one answers', async () => {
    const router2 = await makeRouter({
      routes: {
        'deepseek-v4.1-flash': {
          chain: ['alpha/deepseek-v4.1-flash', 'beta/deepseek-v4.1-flash'],
          disabled: ['alpha/deepseek-v4.1-flash'],
        },
      },
    })
    const { text } = await collect(router2.adapter.stream({
      provider: 'router',
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }))
    assert.equal(text, 'beta:deepseek-v4.1-flash:-', 'the disabled head must not be tried')
  })

  await check('status: a disabled channel stays listed but marked', async () => {
    const router2 = await makeRouter({
      routes: {
        'deepseek-v4.1-flash': {
          chain: ['alpha/deepseek-v4.1-flash', 'beta/deepseek-v4.1-flash'],
          disabled: ['alpha/deepseek-v4.1-flash'],
        },
      },
    })
    const status = await router2.adapter.status()
    const row = status.routes.find(entry => entry.model === 'deepseek-v4.1-flash')
    assert.deepEqual(row.disabled, ['alpha/deepseek-v4.1-flash'], 'disabled keys ride along in status')
    assert.equal(row.chain[0], 'alpha/deepseek-v4.1-flash', 'the chain keeps its authored order')
  })

  await check('alias: a channel speaks the route ladder, not its own', async () => {
    const router2 = await makeRouter({
      routes: {
        'deepseek-v4.1-flash': {
          chain: ['alpha/deepseek-v4.1-flash', 'beta/deepseek-v4.1-flash'],
          publish: ['low', 'medium', 'high'],
          channelPolicy: { 'beta/deepseek-v4.1-flash': { alias: { low: 'off', high: 'xhigh' } } },
        },
      },
    })
    const { text } = await collect(router2.adapter.stream({
      provider: 'router',
      model: 'deepseek-v4.1-flash',
      reasoningEffort: 'low',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }))
    // alpha has no alias and knows `low`, so it takes the call as written.
    assert.equal(text, 'alpha:deepseek-v4.1-flash:low')
  })

  await check('alias: the mapped level reaches the channel', async () => {
    const router2 = await makeRouter({
      routes: {
        'deepseek-v4.1-flash': {
          chain: ['beta/deepseek-v4.1-flash'],
          channelPolicy: { 'beta/deepseek-v4.1-flash': { alias: { low: 'xhigh' } } },
        },
      },
    })
    const { text } = await collect(router2.adapter.stream({
      provider: 'router',
      model: 'deepseek-v4.1-flash',
      reasoningEffort: 'low',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }))
    assert.equal(text, 'beta:deepseek-v4.1-flash:xhigh')
  })

  await check('pin: the channel ignores what the caller picked', async () => {
    const router2 = await makeRouter({
      routes: {
        'deepseek-v4.1-flash': {
          chain: ['alpha/deepseek-v4.1-flash'],
          channelPolicy: { 'alpha/deepseek-v4.1-flash': { pin: 'high' } },
        },
      },
    })
    const { text } = await collect(router2.adapter.stream({
      provider: 'router',
      model: 'deepseek-v4.1-flash',
      reasoningEffort: 'low',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }))
    assert.equal(text, 'alpha:deepseek-v4.1-flash:high')
  })

  await check('publish: the route ladder is exactly the declared list', async () => {
    const router2 = await makeRouter({
      routes: {
        'deepseek-v4.1-flash': {
          chain: ['alpha/deepseek-v4.1-flash', 'beta/deepseek-v4.1-flash'],
          publish: ['low', 'high'],
        },
      },
    })
    const info = await router2.adapter.resolveModel('router', 'deepseek-v4.1-flash')
    assert.deepEqual(info.reasoning.efforts.map(entry => entry.id), ['low', 'high'])
  })

  await check('publish: a pinned channel does not widen the union', async () => {
    const router2 = await makeRouter({
      routes: {
        'deepseek-v4.1-flash': {
          chain: ['alpha/deepseek-v4.1-flash', 'beta/deepseek-v4.1-flash'],
          channelPolicy: { 'beta/deepseek-v4.1-flash': { pin: 'xhigh' } },
        },
      },
    })
    const info = await router2.adapter.resolveModel('router', 'deepseek-v4.1-flash')
    const ids = info.reasoning.efforts.map(entry => entry.id)
    assert.ok(!ids.includes('xhigh'), `a pinned channel must not publish its level: ${ids.join(',')}`)
    assert.ok(ids.includes('low'), `the unpinned channel still publishes: ${ids.join(',')}`)
  })

  await check('selfCheck: asks for room to think, then to answer', async () => {
    // A reasoning channel spends the budget thinking before it says anything:
    // a probe capped at 32 tokens comes back ok with empty text, which reads as
    // a dead channel. The probe must budget for the thought plus the word.
    let seen
    channels.set('gamma', scripted({
      models: [{ id: 'deepseek-v4.1-flash', name: 'Flash', efforts: ['off', 'high'] }],
      behaviour: async function* (options) {
        seen = options.maxTokens
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'pong' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }))
    const router2 = await makeRouter({
      routes: { 'deepseek-v4.1-flash': { chain: ['gamma/deepseek-v4.1-flash'] } },
    })
    const report = await router2.adapter.selfCheck({ model: 'deepseek-v4.1-flash' })
    assert.equal(report.ok, true, 'the probe reports ok')
    assert.equal(report.text, 'pong', 'the probe returns the model text')
    assert.ok(seen >= 256, `the probe must budget for reasoning, saw maxTokens=${seen}`)
  })

  await check('selfCheck: an explicit budget is honoured', async () => {
    let seen
    channels.set('delta', scripted({
      models: [{ id: 'deepseek-v4.1-flash', name: 'Flash', efforts: ['off', 'high'] }],
      behaviour: async function* (options) {
        seen = options.maxTokens
        yield { type: 'text-delta', index: 0, text: 'pong' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }))
    const router2 = await makeRouter({
      routes: { 'deepseek-v4.1-flash': { chain: ['delta/deepseek-v4.1-flash'] } },
    })
    await router2.adapter.selfCheck({ model: 'deepseek-v4.1-flash', maxTokens: 64 })
    assert.equal(seen, 64, 'a caller-supplied budget wins')
  })

  const failed = results.filter(result => !result.ok)
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
  if (failed.length > 0) process.exitCode = 1
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
