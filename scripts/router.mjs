#!/usr/bin/env node
/**
 * File-level control for the route table, so the same edits work on any machine
 * with Node and this directory — no host process, no plugin API.
 *
 *   node scripts/router.mjs status
 *   node scripts/router.mjs favor deepseek-v4.1-flash opencode-go
 *   node scripts/router.mjs add deepseek-v4.1-flash opencode-go/deepseek-v4.1-flash minimax-api/deepseek-v4.1-flash
 *   node scripts/router.mjs efforts deepseek-v4.1-flash off= null=null low=low high=high xhigh=high
 *   node scripts/router.mjs hide deepseek-v4.1-flash
 *   node scripts/router.mjs prune            # drop cooling/fault state
 *   node scripts/router.mjs dir              # print the table directory
 *
 * `favor` rewrites the chain order (the router tries chains top-down), which is
 * the one edit worth making most often: it pins your cheap channel first without
 * losing the others as fallbacks.
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { storeDir, parseCandidate } from '../src/store.js'

const dir = storeDir()
const routesFile = path.join(dir, 'routes.json')
const stateFile = path.join(dir, 'state.json')

/** Read the table, tolerating a missing file. */
function read() {
  try {
    return JSON.parse(fs.readFileSync(routesFile, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return { routes: {} }
    throw new Error(`${routesFile}: ${error.message}`)
  }
}

/** Write the table atomically, so a half-written file can never be read back. */
function write(data) {
  fs.mkdirSync(dir, { recursive: true })
  const temporary = `${routesFile}.tmp`
  fs.writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`)
  fs.renameSync(temporary, routesFile)
}

/** The chain of one route as `provider/model` strings. */
function chainOf(route) {
  return (route?.chain ?? []).map(entry => (typeof entry === 'string' ? entry : entry?.raw ?? `${entry?.provider}/${entry?.model}`))
}

const [command, ...rest] = process.argv.slice(2)

switch (command) {
  case 'dir':
    console.log(dir)
    break

  case 'status': {
    const data = read()
    let state = { lastGood: {}, faults: {} }
    try {
      state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    } catch {
      // no learned state yet
    }
    const routes = Object.entries(data.routes ?? {})
    console.log(`# ${routesFile}`)
    console.log(`provider: ${data.provider ?? 'router'}  effortMode: ${data.effortMode ?? 'union'}  effortMismatch: ${data.effortMismatch ?? 'drop'}`)
    console.log(`discover: ${data.discover ?? true}  appendDiscovered: ${data.appendDiscovered ?? true}  includeUndiscovered: ${data.includeUndiscovered ?? true}`)
    console.log(`providerPriority: ${(data.providerPriority ?? []).join(' > ') || '(none)'}`)
    console.log(`routes: ${routes.length}`)
    for (const [id, route] of routes) {
      const good = state.lastGood?.[id]
      const faults = Object.entries(state.faults ?? {})
        .filter(([key]) => (route.chain ?? []).some(entry => String(entry).includes(key)))
        .map(([key, value]) => `${key}${value.until > Date.now() ? ' (cooling)' : ''}`)
      console.log(`\n${id}${route.hidden ? ' [hidden]' : ''}${good ? `  lastGood=${good}` : ''}`)
      for (const [index, entry] of chainOf(route).entries()) {
        console.log(`  ${index + 1}. ${entry}${entry === good ? '  ←' : ''}`)
      }
      if (route.efforts !== undefined) {
        console.log(`  efforts: ${Object.entries(route.efforts).map(([from, to]) => `${from}->${to === null ? 'auto' : to}`).join(' ')}`)
      }
      if (faults.length > 0) console.log(`  faults: ${faults.join(', ')}`)
    }
    if (routes.length === 0) {
      console.log('\n(no explicit routes yet — the router publishes every discovered model;')
      console.log(' run it once under the host, then `status` again to see what it learned.)')
    }
    break
  }

  case 'favor': {
    const [id, provider] = rest
    if (id === undefined || provider === undefined) throw new Error('usage: favor <model> <provider>')
    const data = read()
    const route = data.routes?.[id]
    if (route === undefined) throw new Error(`no route "${id}" in ${routesFile}`)
    const chain = chainOf(route)
    const picked = chain.filter(entry => entry.split('/')[0] === provider)
    if (picked.length === 0) throw new Error(`route "${id}" has no channel from "${provider}" (has: ${chain.join(', ')})`)
    const rest2 = chain.filter(entry => entry.split('/')[0] !== provider)
    route.chain = [...picked, ...rest2]
    write(data)
    console.log(`${id}: ${chain.join(' > ')}\n  -> ${chainOf(route).join(' > ')}`)
    break
  }

  case 'add': {
    const [id, ...entries] = rest
    if (id === undefined || entries.length === 0) throw new Error('usage: add <model> <provider/model ...>')
    const data = read()
    data.routes ??= {}
    const route = data.routes[id] ?? { chain: [] }
    const chain = chainOf(route)
    for (const entry of entries) {
      if (parseCandidate(entry) === undefined) throw new Error(`not a provider/model pair: ${entry}`)
      if (!chain.includes(entry)) chain.push(entry)
    }
    route.chain = chain
    data.routes[id] = route
    write(data)
    console.log(`${id}: ${chain.join(' > ')}`)
    break
  }

  case 'efforts': {
    const [id, ...pairs] = rest
    if (id === undefined || pairs.length === 0) throw new Error('usage: efforts <model> <level=target|level=null ...>')
    const data = read()
    const route = data.routes?.[id]
    if (route === undefined) throw new Error(`no route "${id}" in ${routesFile}`)
    route.efforts ??= {}
    for (const pair of pairs) {
      const [from, to] = pair.split('=')
      if (from === undefined || from.length === 0) throw new Error(`bad pair: ${pair}`)
      route.efforts[from] = to === undefined || to === 'null' || to === '' ? null : to
    }
    write(data)
    console.log(`${id} efforts: ${JSON.stringify(route.efforts)}`)
    break
  }

  case 'hide': {
    const [id, value = 'true'] = rest
    if (id === undefined) throw new Error('usage: hide <model> [false]')
    const data = read()
    const route = data.routes?.[id]
    if (route === undefined) throw new Error(`no route "${id}" in ${routesFile}`)
    route.hidden = value !== 'false'
    write(data)
    console.log(`${id} hidden=${route.hidden}`)
    break
  }

  case 'prune': {
    try {
      fs.rmSync(stateFile)
      console.log(`removed ${stateFile}`)
    } catch (error) {
      console.log(error.code === 'ENOENT' ? 'no state to prune' : String(error))
    }
    break
  }

  default:
    console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0].replace(/^\/\*\*?/, '').replace(/^ \* ?/gm, ''))
    console.log(`\nDSH_HOME default: ${path.join(os.homedir(), '.dsh')}`)
    process.exitCode = command === undefined ? 0 : 1
}
