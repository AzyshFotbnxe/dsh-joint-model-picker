#!/usr/bin/env node
/**
 * End-to-end check of `stickyScope: 'session'` against the REAL route table.
 *
 * Unlike selftest.mjs (which builds a fixture host), this reads the live
 * `routes.json` and `state.json` exactly as the running host does, drives the
 * real RouteStore through the real candidate ordering, and asserts that two
 * conversations get their own remembered channel while a third one with no
 * memory still starts from the head of the chain.
 *
 *   node scripts/verify-sticky.mjs [model]
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { RouteStore, storeDir } from '../src/store.js'

const dir = storeDir()
const routesFile = path.join(dir, 'routes.json')
const stateFile = path.join(dir, 'state.json')

const raw = JSON.parse(fs.readFileSync(routesFile, 'utf8'))
const model = process.argv[2] || 'deepseek-v4.1-flash'
const route = raw.routes?.[model]
if (route === undefined) {
  console.error(`verify-sticky: "${model}" is not in routes.json`)
  process.exit(1)
}
const chain = route.chain ?? []
if (chain.length < 3) {
  console.error(`verify-sticky: "${model}" has ${chain.length} channel(s); need 3 to prove isolation`)
  process.exit(1)
}

const keyOf = (entry) => (typeof entry === 'string' ? entry : `${entry.provider}/${entry.model}`)
const keys = chain.map(keyOf)
const [a, b, c] = keys

/* A host that serves every provider in the real chain, so the store runs its
 * real ordering instead of a fixture one. */
const providers = [...new Set(keys.map((key) => key.split('/')[0]))]
const ctx = {
  llm: {
    listProviders: () => providers,
    listModels: async (provider) =>
      keys
        .filter((key) => key.startsWith(provider + '/'))
        .map((key) => ({ id: key.slice(provider.length + 1), name: key })),
  },
}

/* A throwaway state directory: the real state.json is never touched. */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-sticky-'))
const store = new RouteStore({
  ctx,
  dir: sandbox,
  options: { ...raw, sticky: true, stickyScope: 'session', sessionStickyTtlMs: 21600000 },
  logger: null,
})

const SESSION_A = 'verify-sticky-session-A'
const SESSION_B = 'verify-sticky-session-B'
const SESSION_C = 'verify-sticky-session-C'

const results = []
const check = (name, ok, detail) => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`)
}

const head = async (sessionId) => {
  const { candidates } = await store.candidates(model, sessionId)
  return candidates[0]?.key
}

// Both conversations remember a channel that is not the head, and not the same one.
store.rememberSession(SESSION_A, model, c)
store.rememberSession(SESSION_B, model, b)
store.markGood(model, a)

const headA = await head(SESSION_A)
const headB = await head(SESSION_B)
const headC = await head(SESSION_C)

check('session A starts from its own channel', headA === c, `${headA}`)
check('session B starts from its own channel', headB === b, `${headB}`)
check('a conversation with no memory starts from the head', headC === a, `${headC}`)
check('A and B do not share a pick', headA !== headB, `${headA} vs ${headB}`)

// Expiry: past the TTL the session memory is ignored, not silently kept.
store.options.sessionStickyTtlMs = 1
store.state.sessions[SESSION_A].channels[model].at = Date.now() - 10
const expired = await head(SESSION_A)
check('an expired session memory falls back to lastGood', expired === a, `${expired}`)

// A channel in cooldown is skipped even when the session remembers it.
store.options.sessionStickyTtlMs = 21600000
store.state.sessions[SESSION_A].channels[model].at = Date.now()
store.state.faults[c] = { count: 1, until: Date.now() + 60000, code: 'RATE_LIMIT' }
const cooled = await head(SESSION_A)
check('a cooling channel is skipped, the next one answers', cooled !== c, `${cooled}`)
delete store.state.faults[c]

// Global scope still works when the panel is switched back.
store.options.stickyScope = 'global'
const globalHead = await head(SESSION_B)
check('global scope ignores the session memory', globalHead === a, `${globalHead}`)

// The real state.json proves the host actually stamps sessionId.
let live = 0
try {
  const onDisk = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  live = Object.keys(onDisk.sessions ?? {}).length
} catch {
  live = 0
}
check('the running host has recorded real conversations', live > 0, `${live} session(s) in state.json`)

fs.rmSync(sandbox, { recursive: true, force: true })

const failed = results.filter((r) => !r.ok)
console.log(`\nverify-sticky: ${results.length - failed.length}/${results.length} checks passed`)
console.log(`model: ${model} · ${chain.length} channels · head = ${a}`)
process.exit(failed.length === 0 ? 0 : 1)
