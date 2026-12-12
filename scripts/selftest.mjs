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

  // ── health: permanent-failure classification, probe bookkeeping, bulk repair ─
  await check('isPermanentProbeFailure: only a "this model is gone" verdict counts', async () => {
    const { isPermanentProbeFailure } = await import('../src/adapter.js')
    assert.equal(isPermanentProbeFailure(undefined), false, 'a healthy channel is not a failure')
    assert.equal(isPermanentProbeFailure({ code: 'RATE_LIMIT' }), false, '429 is temporary')
    assert.equal(isPermanentProbeFailure({ code: 'TIMEOUT' }), false, 'a timeout is temporary')
    assert.equal(isPermanentProbeFailure({ code: 'UPSTREAM_UNAVAILABLE' }), false)
    assert.equal(isPermanentProbeFailure({ code: 'MODEL_NOT_FOUND' }), true)
    assert.equal(isPermanentProbeFailure({ code: 'SOMETHING', status: 404 }), true)
    assert.equal(isPermanentProbeFailure({ code: 'SOMETHING', status: 429 }), false)
    assert.equal(
      isPermanentProbeFailure({ code: 'UPSTREAM_ERROR', message: 'model deepseek-v4 has been deprecated' }),
      true,
      'the message is the fallback when the code says nothing',
    )
  })

  channels.set('gone', scripted({
    models: [{ id: 'retired-model', name: 'Retired', efforts: ['high'] }],
    behaviour: async function* () {
      throw Object.assign(new Error('model retired-model not found'), { code: 'MODEL_NOT_FOUND' })
    },
  }))
  channels.set('flaky', scripted({
    models: [{ id: 'retired-model', name: 'Retired', efforts: ['high'] }],
    behaviour: async function* () {
      throw Object.assign(new Error('429 too many requests'), { code: 'RATE_LIMIT' })
    },
  }))

  await check('probeChannel: records health, and a 404 reads as permanent', async () => {
    const router2 = await makeRouter({
      options: { discover: false },
      routes: { 'retired-model': { chain: ['alpha/deepseek-v4.1-flash@nope'] } },
    })
    const gone = await router2.adapter.probeChannel('gone', 'retired-model')
    assert.equal(gone.ok, false)
    assert.equal(gone.permanent, true, 'a missing model must be flagged permanent')
    assert.equal(router2.store.state.health['gone/retired-model'].permanent, true)

    const flaky = await router2.adapter.probeChannel('flaky', 'retired-model')
    assert.equal(flaky.ok, false)
    assert.equal(flaky.permanent, false, 'a rate limit must not be flagged permanent')

    const good = await router2.adapter.probeChannel('alpha', 'deepseek-v4.1-flash')
    assert.equal(good.ok, true)
    assert.equal(router2.store.state.health['alpha/deepseek-v4.1-flash'].fails, 0)
  })

  await check('recordHealth: success clears the fault, failure counts up', async () => {
    const router2 = await makeRouter({
      options: { discover: false },
      routes: { 'deepseek-v4.1-flash': { chain: ['alpha/deepseek-v4.1-flash'] } },
    })
    router2.store.markFailed('deepseek-v4.1-flash', 'alpha/deepseek-v4.1-flash', 'UPSTREAM_UNAVAILABLE')
    assert.ok(router2.store.state.faults['alpha/deepseek-v4.1-flash'] !== undefined)
    router2.store.recordHealth('alpha/deepseek-v4.1-flash', { ok: false, code: 'MODEL_NOT_FOUND', permanent: true })
    const first = router2.store.recordHealth('alpha/deepseek-v4.1-flash', { ok: false, code: 'MODEL_NOT_FOUND', permanent: true })
    assert.equal(first.fails, 2, 'repeated failures accumulate')
    const recovered = router2.store.recordHealth('alpha/deepseek-v4.1-flash', { ok: true, ms: 12 })
    assert.equal(recovered.fails, 0)
    assert.equal(recovered.permanent, false)
    assert.equal(router2.store.state.faults['alpha/deepseek-v4.1-flash'], undefined, 'a good probe lifts the cooldown')
  })

  await check('probeAllChannels: scheduled run disables what it proved dead', async () => {
    const router2 = await makeRouter({
      options: { discover: false, autoProbe: { enabled: true, autoDisable: true } },
      routes: { 'retired-model': { chain: ['gone/retired-model', 'flaky/retired-model'] } },
    })
    const report = await router2.adapter.probeAllChannels({ scheduled: true, staleMs: 0 })
    assert.equal(report.probed, 2, 'both channels were probed')
    assert.equal(report.dead, 1, 'only the permanently gone one counts as dead')
    assert.deepEqual(router2.store.options.routes['retired-model'].disabled, ['gone/retired-model'])
    const status = await router2.adapter.status()
    assert.equal(status.sweep.running, false)
    assert.ok(status.sweep.lastAt > 0, 'the sweep stamps itself')
  })

  await check('probeAllChannels: autoDisable=false leaves the chain alone', async () => {
    const router2 = await makeRouter({
      options: { discover: false, autoProbe: { enabled: true, autoDisable: false } },
      routes: { 'retired-model': { chain: ['gone/retired-model'] } },
    })
    const report = await router2.adapter.probeAllChannels({ scheduled: true, staleMs: 0 })
    assert.equal(report.dead, 1)
    assert.equal(report.autoDisabled, 0)
    assert.equal(router2.store.options.routes['retired-model'].disabled, undefined)
  })

  await check('disableChannels / removeChannels: one is reversible, one is not', async () => {
    const router2 = await makeRouter({
      options: { discover: false },
      routes: {
        'retired-model': { chain: ['gone/retired-model', 'flaky/retired-model'] },
        'single-model': { chain: ['gone/retired-model'] },
      },
    })
    const disabled = router2.store.disableChannels(['gone/retired-model'])
    assert.equal(disabled.channels, 2, 'both routes that use the channel are marked')
    assert.deepEqual(router2.store.options.routes['retired-model'].disabled, ['gone/retired-model'])

    const removed = router2.store.removeChannels(['gone/retired-model'])
    assert.equal(removed.channels, 2)
    assert.deepEqual(router2.store.options.routes['retired-model'].chain, ['flaky/retired-model'])
    assert.equal(router2.store.options.routes['single-model'], undefined, 'a route with no channels left is dropped')
    assert.ok(
      removed.dropped.some(entry => String(entry).startsWith('single-model:')),
      `dropped routes are reported: ${removed.dropped.join(',')}`,
    )
  })

  await check('collapsedRoutes: normalised, persisted, and not per-route', async () => {
    const router2 = await makeRouter({
      options: { discover: false, collapsedRoutes: ['a', 'a', '  b  ', '', 7] },
      routes: { 'deepseek-v4.1-flash': { chain: ['alpha/deepseek-v4.1-flash'] } },
    })
    assert.deepEqual(router2.store.options.collapsedRoutes, ['a', 'b'], 'trimmed and deduplicated, non-strings dropped')
    router2.store.options.collapsedRoutes = ['deepseek-v4.1-flash']
    router2.store.persistRoutes(router2.store.options.routes)
    const raw = JSON.parse(fs.readFileSync(path.join(router2.dir, 'routes.json'), 'utf8'))
    assert.deepEqual(raw.collapsedRoutes, ['deepseek-v4.1-flash'], 'the fold survives a restart')
    assert.equal(raw.routes['deepseek-v4.1-flash'].collapsed, undefined, 'the fold is not written per route')
  })

  await check('autoProbe: an out-of-range interval is clamped, not rejected', async () => {
    const router2 = await makeRouter({ options: { discover: false }, routes: {} })
    const normalized = router2.store.normalizeOptions({ autoProbe: { intervalMs: 5, concurrency: 99, timeoutMs: 1 } })
    assert.equal(normalized.autoProbe.concurrency, 8, 'concurrency is capped')
    assert.equal(normalized.autoProbe.timeoutMs, 5000, 'timeout has a floor')
    assert.ok(normalized.autoProbe.intervalMs >= 60000, 'a 5ms interval is not honoured')
  })

  await check('health: a host-side failure is skipped, not recorded', async () => {
    const router2 = await makeRouter({
      routes: {
        'deepseek-v4.1-flash': { chain: ['alpha/deepseek-v4.1-flash', 'beta/deepseek-v4.1-flash'] },
      },
    })
    // What Cordis throws once the plugin fiber is gone, mid-sweep.
    const dead = new Error('cannot get required service "llm" in inactive context')
    router2.ctx.llm = {
      ...router2.llm,
      stream: () => { throw dead },
    }
    router2.adapter.ctx.llm = router2.ctx.llm
    const result = await router2.adapter.probeChannel('alpha', 'deepseek-v4.1-flash')
    assert.equal(result.skipped, true, 'the probe reports skipped')
    assert.equal(result.health, null, 'nothing is written')
    assert.deepEqual(router2.store.snapshot().health, {}, 'the health board stays empty')
  })

  await check('health: a dead context stops the sweep and records nothing', async () => {
    const router2 = await makeRouter({
      routes: {
        'deepseek-v4.1-flash': { chain: ['alpha/deepseek-v4.1-flash', 'beta/deepseek-v4.1-flash', 'gamma/deepseek-v4.1-flash'] },
      },
    })
    router2.adapter.ctx.llm = {
      ...router2.llm,
      stream: () => { throw new Error('cannot get required service "llm" in inactive context') },
    }
    const report = await router2.adapter.probeAllChannels({ scheduled: true, staleMs: 0 })
    assert.equal(report.aborted, true, 'the sweep says why it stopped')
    assert.equal(report.probed, 0, 'no channel was judged')
    assert.deepEqual(router2.store.snapshot().health, {}, 'no verdicts were written')
  })

  await check('health: clearHealth empties the board and persists it', async () => {
    const router2 = await makeRouter({
      routes: {
        'deepseek-v4.1-flash': { chain: ['alpha/deepseek-v4.1-flash'] },
      },
    })
    router2.store.recordHealth('alpha/deepseek-v4.1-flash', { ok: false, code: 'AUTH', permanent: true })
    assert.equal(Object.keys(router2.store.snapshot().health).length, 1, 'one verdict recorded')
    const dropped = router2.store.clearHealth()
    assert.equal(dropped, 1, 'one verdict dropped')
    assert.deepEqual(router2.store.snapshot().health, {}, 'the board is empty')
    // `persist()` is debounced by 250 ms so a sweep does not write per channel.
    await new Promise(resolve => setTimeout(resolve, 400))
    const onDisk = JSON.parse(fs.readFileSync(path.join(router2.dir, 'state.json'), 'utf8'))
    assert.deepEqual(onDisk.health ?? {}, {}, 'the empty board reached state.json')
  })

  // A channel that lives only as a discovered model has no route to hold its
  // `disabled` flag. 一键清理失效 must still reach it, or the button silently
  // does nothing for exactly the population a probe reports dead most often.
  channels.set('orphan', scripted({
    models: [{ id: 'orphan-model', name: 'Orphan', efforts: ['high'] }],
    behaviour: async function* () {
      throw Object.assign(new Error('model orphan-model has been removed'), { code: 'MODEL_NOT_FOUND' })
    },
  }))

  await check('cleanup: a discovered-only channel is switched off globally', async () => {
    const router2 = await makeRouter({ options: { includeUndiscovered: true }, routes: {} })
    const before = await router2.store.table()
    assert.ok(before.has('orphan-model'), 'the model is reachable before cleanup')

    const result = router2.store.disableChannels(['orphan/orphan-model'])
    assert.equal(result.routes, 0, 'no route carries it, so no chain changes')
    assert.equal(result.global, 1, 'the global switch is what takes effect')
    assert.deepEqual(router2.store.options.disabledChannels, ['orphan/orphan-model'])

    const after = await router2.store.table()
    assert.equal(after.has('orphan-model'), false, 'a disabled key never reaches the table')

    const back = router2.store.enableChannel('orphan/orphan-model')
    assert.equal(back.global, true, 'enabling lifts the global switch')
    assert.deepEqual(router2.store.options.disabledChannels, [])
    assert.ok((await router2.store.table()).has('orphan-model'), 'and the model comes back')
  })

  await check('cleanup: deleting a discovered-only channel hides it for good', async () => {
    const router2 = await makeRouter({ options: { includeUndiscovered: true }, routes: {} })
    const result = router2.store.removeChannels(['orphan/orphan-model'])
    assert.equal(result.global, 1, 'nothing was in a chain, so the hidden list carries it')
    assert.deepEqual(router2.store.options.hiddenChannels, ['orphan/orphan-model'])
    assert.equal((await router2.store.table()).has('orphan-model'), false)
  })

  await check('removeChannels: a chain key stays removed after the table rebuilds', async () => {
    // The regression M4 found: deleting a channel only spliced it out of the
    // chain, and `appendDiscovered` put it straight back on the next rebuild —
    // the panel said "已删除" and the channel kept answering.
    const { store } = await makeRouter({
      options: { discover: true, appendDiscovered: true },
      routes: { m1: { name: 'm1', chain: ['p1/m1', 'p2/m1'] } },
    })
    const removed = store.removeChannels(['p1/m1'])
    assert.equal(removed.channels, 1, 'one channel left the chain')
    store.invalidate()
    const table = await store.table()
    const route = table.get('m1')
    assert.deepEqual(route.chain.map(entry => entry.raw ?? `${entry.provider}/${entry.model}`), ['p2/m1'],
      'the deleted channel must not be re-appended from the catalog')
  })

  await check('table: a hidden route leaves the picker but still dispatches', async () => {
    // `hidden` used to be read as "drop the row", which turned a hidden route
    // into UNKNOWN_ROUTE at dispatch time. It must only leave the picker.
    channels.clear()
    channels.set('p1', { models: [{ id: 'm1', name: 'm1' }], run: async function* () {} })
    const { adapter, store } = await makeRouter({
      options: { discover: true, includeUndiscovered: false },
      routes: { m1: { name: 'm1', chain: ['p1/m1'], hidden: true } },
    })
    const table = await store.table()
    assert.equal(table.get('m1')?.hidden, true, 'the row survives with its hidden flag')
    const { candidates } = await store.candidates('m1')
    assert.equal(candidates.length, 1, 'a hidden route still has its chain')
    const listed = await adapter.listModels('router')
    assert.equal(listed.some(entry => entry.id === 'm1'), false, 'hidden models are not offered')
  })

  await check('importRoutes / restoreBackup: validated, backed up, and reversible', async () => {
    const { store, dir } = await makeRouter({
      routes: { m1: { name: 'm1', chain: ['p1/m1'] } },
    })
    assert.throws(() => store.importRoutes({ routes: { bad: { chain: ['not-a-channel'] } } }),
      /not a channel/, 'an unreadable chain entry is refused')

    const imported = store.importRoutes({ routes: { m2: { name: 'm2', chain: ['p2/m1'] } } })
    assert.equal(imported.routes, 1, 'the imported table replaced the old one')
    assert.deepEqual(Object.keys(store.options.routes), ['m2'])

    const backups = store.listBackups()
    const before = backups.find(entry => entry.tag === 'import')
    assert.ok(before !== undefined, 'the pre-import table was copied aside')

    store.restoreBackup(before.name)
    assert.deepEqual(Object.keys(store.options.routes), ['m1'], 'restoring brings the old table back')
    assert.equal(fs.existsSync(path.join(dir, 'routes.json')), true)
  })

  const failed = results.filter(result => !result.ok)
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
  if (failed.length > 0) process.exitCode = 1
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
