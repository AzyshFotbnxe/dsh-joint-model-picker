#!/usr/bin/env node
/**
 * Standalone preview: serve DASHBOARD_HTML against a stubbed store so the page
 * can be rendered (and screenshotted) without a running host.
 *
 *   node scripts/preview.mjs [--port 7711]
 *
 * The stub answers /api/state with two routes, one of them carrying the
 * publish list and a channel policy, so the three editors have something to
 * open. Only the endpoints the page calls are implemented.
 */
import http from 'node:http'
import path from 'node:path'
import { DASHBOARD_HTML } from '../src/dashboard.mjs'
import { storeDir } from '../src/store.js'

const port = (() => {
  const at = process.argv.indexOf('--port')
  return at > 0 ? Number(process.argv[at + 1]) : 7711
})()

const channel = (provider, id, efforts, extra = {}) => ({
  key: `${provider}/${id}`,
  provider,
  model: id,
  efforts,
  live: true,
  ...extra,
})

const routes = [
  {
    id: 'deepseek-v4.1-flash',
    name: 'DeepSeek V4.1 Flash',
    source: 'file',
    hidden: false,
    publish: ['low', 'high'],
    ladder: { published: ['low', 'high'], default: 'high' },
    channelPolicy: {
      'doubao/person-deepseek-v4-1-flash-261017': { pin: 'high' },
    },
    lastGood: 'dsh-opencode-go/deepseek-v4.1-flash',
    channels: [
      channel('our-free-model', 'deepseek-v4.1-flash-free', ['balanced', 'deep', 'light'], {
        fault: { code: 'RATE_LIMIT', retryInMs: 42000 },
      }),
      channel('dsh-opencode-go', 'deepseek-v4.1-flash', ['low', 'high', 'max'], { preferred: true }),
      channel('doubao', 'person-deepseek-v4-1-flash-261017', ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']),
      channel('workbuddy', 'deepseek-v4.1-flash', ['low', 'high', 'max']),
    ],
    lastDispatch: { at: new Date().toISOString(), skipped: [{ key: 'our-free-model/deepseek-v4.1-flash-free' }] },
  },
  {
    id: 'free-group',
    name: '免费组',
    source: 'file',
    hidden: false,
    publish: null,
    ladder: { published: ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], default: 'high' },
    channelPolicy: {},
    lastGood: 'workbuddy/hy4flash-free',
    channels: [
      channel('workbuddy', 'hy4flash-free', ['high'], { preferred: true }),
      channel('our-free-model', 'hy4-flash-free', ['balanced', 'deep', 'light'], {
        fault: { code: 'RATE_LIMIT', retryInMs: 12000 },
      }),
      channel('dsh-opencode-free', 'big-pickle', null, { fault: { code: 'FREE_QUOTA' } }),
      channel('cline', 'cline-free/nemotron-3.5-super-v1', ['none', 'low', 'medium', 'high', 'max']),
      channel('dsh-model-free', 'free/auto', ['off', 'low', 'medium', 'high'], { disabled: true }),
    ],
    lastDispatch: null,
  },
]

const state = {
  provider: 'router',
  files: { routes: path.join(storeDir(), 'routes.json') },
  options: {
    effortMode: 'union',
    effortMismatch: 'drop',
    sticky: true,
    stickyScope: 'session',
    discover: true,
    appendDiscovered: true,
    includeUndiscovered: true,
    showInSidebar: true,
    picker: { mode: 'keep', list: ['router', 'dsh-opencode-go', 'deepseek-official'] },
  },
  routes,
}

const ok = (body) => ({ ok: true, ...body })

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  const send = (code, body, type = 'application/json; charset=utf-8') => {
    res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' })
    res.end(typeof body === 'string' ? body : JSON.stringify(body))
  }
  if (url.pathname === '/' || url.pathname === '/joint-model-picker' || url.pathname === '/joint-model-picker/') {
    const open = url.searchParams.get('open')
    if (!open) return send(200, DASHBOARD_HTML, 'text/html; charset=utf-8')
    // Preview-only: click one control after the page settles, so a screenshot
    // can show a modal without a driver.
    const click = {
      publish: "[].slice.call(document.querySelectorAll('.mr-metabtn'))[0]",
      policy: "[].slice.call(document.querySelectorAll('.mr-chacts .mr-btn'))[0]",
      merge: "[].slice.call(document.querySelectorAll('.mr-ractions .mr-btn')).filter(function(b){return b.textContent.indexOf('合并')===0})[0]",
    }[open]
    if (!click) return send(200, DASHBOARD_HTML, 'text/html; charset=utf-8')
    const tail = `<script>setTimeout(function(){var n=${click};if(n)n.click()},600)</script>`
    return send(200, DASHBOARD_HTML.replace('</body>', tail + '</body>'), 'text/html; charset=utf-8')
  }
  if (url.pathname === '/joint-model-picker/api/state') return send(200, state)
  if (url.pathname === '/joint-model-picker/api/catalog') {
    return send(200, {
      ok: true,
      provider: 'router',
      providers: [],
      models: [
        { provider: 'dsh-opencode-go', id: 'deepseek-v4.1-flash' },
        { provider: 'workbuddy', id: 'hy4flash-free' },
        { provider: 'cline', id: 'cline-free/nemotron-3.5-super-v1' },
      ],
    })
  }
  if (url.pathname.startsWith('/joint-model-picker/api/')) {
    // Every write echoes the state back, exactly like the real endpoints.
    return send(200, ok({ state }))
  }
  return send(404, { ok: false, error: { code: 'NOT_FOUND', message: 'preview: ' + url.pathname } })
})

server.listen(port, '127.0.0.1', () => {
  console.log('preview: http://127.0.0.1:' + port + '/joint-model-picker')
})
