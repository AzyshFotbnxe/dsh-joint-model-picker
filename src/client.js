/**
 * dsh-joint-model-picker — the in-app panel.
 *
 * Two entry points, registered as a pair the way the slot API wants them:
 * a central panel (`main`) and its rail icon (`sidebar.panellist`). The icon
 * opens the panel; without it a `main` registration is unreachable from the UI.
 *
 * This file is *only* presentation. It reads `GET /joint-model-picker/api/state` and
 * writes through `/joint-model-picker/api/{chain,visibility,options,cooldown/*}` —
 * the same endpoints `DASHBOARD_HTML` uses, mounted on the host webserver by
 * `dashboard.mjs`. Nothing here recomputes routing, so the panel and the
 * standalone page can never disagree about what the chain is.
 *
 * Constraints, all of them learned from the client bundle that already works on
 * this machine (`dsh-xuanji/lib/client.js`):
 *
 * 1. Shipped as-is — no build step. `window.__ModuleLoader__.load` with a lazy
 *    CJS factory, React taken from the browser module table.
 * 2. No JSX, no template literals with backslashes: the whole document lives in
 *    one file and a stray backtick would end it.
 * 3. Styles injected once under `style[data-plugin="dsh-joint-model-picker"]`, so a
 *    reload of the bundle replaces rather than stacks them.
 * 4. `inject` lists only `slots`. Anything else (`configForms`, workspace,
 *    locale) is probed at call time — a static dependency that is absent stops
 *    the whole plugin from applying.
 *
 * Visual system (shared with the standalone page in `dashboard.mjs`):
 * three surface levels — the page itself has no container, the control area is
 * one flat surface card, a route card is surface + hairline + e1 shadow and
 * only lifts to e2 on hover. Colours come from the host `--dsw-alias-*` tokens
 * with literal fallbacks, because two of those names resolve to nothing in
 * every shell this ships against.
 *
 * @module client.js
 */

window.__ModuleLoader__.load({
  id: 'dsh-joint-model-picker',
  factory: function (require) {
    var React = require('react')
    /*
     * 弹窗必须挂到 body 上，不能留在面板自己的 DOM 里。
     *
     * 面板住在 `settings.section`（设置弹窗内）或侧栏 `main` 里，这两处祖先都带
     * `transform` / `overflow`。`position: fixed` 一旦遇到带 transform 的祖先就
     * 改成相对它定位，并被它的 overflow 裁掉：于是遮罩只盖住设置卡、卡片被裁成一条，
     * 整块变成半透明的糊。portals 到 body 才是真正的视口级浮层。
     *
     * 探测不到 react-dom（离线探针）时退化成原地渲染，功能不受影响。
     */
    var ReactDOM = null
    try { ReactDOM = require('react-dom') } catch (err) { ReactDOM = null }
    var h = React.createElement
    var useState = React.useState
    var useEffect = React.useEffect
    var useMemo = React.useMemo
    var useRef = React.useRef
    var useCallback = React.useCallback

    /** Slot key. Also the DOM data attribute and the rail-panel id. */
    var PANEL_ID = 'joint-model-picker'
    /** Prefix route path registered by `dashboard.mjs` — no trailing slash. */
    var API_BASE = '/joint-model-picker'
    /** Idle poll interval. The panel is a monitor, not a chat surface. */
    var POLL_MS = 15000

    /* ================================================================== *
     * 纯函数（全部经 __internals 导出，便于离线探针直接跑，不用起浏览器）
     * ================================================================== */

    /**
     * Move one chain member, keeping the rest in order.
     *
     * The panel renders `channels` in chain order, and the write endpoint
     * replaces the *whole* chain, so a reorder is expressed as "the array the
     * user now sees". Unknown keys are dropped by the server; here we only
     * refuse to invent one.
     *
     * @param {string[]} keys - current chain, in order.
     * @param {string} from - key being dragged.
     * @param {string} to - key it is dropped onto.
     * @returns {string[]|null} new chain, or null when the move is a no-op.
     */
    function reorder(keys, from, to) {
      if (!Array.isArray(keys)) return null
      if (typeof from !== 'string' || typeof to !== 'string') return null
      if (from === to) return null
      var at = keys.indexOf(from)
      var target = keys.indexOf(to)
      if (at === -1 || target === -1) return null
      var next = keys.slice()
      next.splice(at, 1)
      next.splice(target, 0, from)
      return next
    }

    /**
     * Effort ids as the panel prints them.
     *
     * An empty list is *unknown*, not "supports nothing": the adapter treats
     * `efforts: []` as "not declared yet" precisely so a chain whose channels
     * all report empty is not silently pruned to nothing. Printing "档位未知"
     * keeps that distinction visible instead of looking like a broken channel.
     *
     * @param {string[]|undefined} ids
     * @returns {string}
     */
    function effortLabel(ids) {
      if (!Array.isArray(ids) || ids.length === 0) return '档位未知'
      return ids.join(' / ')
    }

    /**
     * The three picker states, collapsed from the on-disk shape.
     *
     * `null` means "no filter at all"; `{ mode: 'keep' }` hides the listed
     * models; anything else with a list hides everything *outside* the list.
     *
     * @param {object|null|undefined} picker - `options.picker`.
     * @returns {'off'|'hide'|'keep'}
     */
    function pickerModeOf(picker) {
      if (picker === null || picker === undefined) return 'off'
      if (picker.mode === 'keep') return 'keep'
      return 'hide'
    }

    /** One-line description of what the picker filter is doing right now. */
    function pickerHint(picker) {
      if (picker === null || picker === undefined) return '不过滤：picker 里能看到所有通道'
      var list = Array.isArray(picker.list) ? picker.list : []
      var always = Array.isArray(picker.alwaysVisible) ? picker.alwaysVisible : []
      var tail = always.length > 0 ? '，常显 ' + always.length + ' 项' : ''
      if (picker.mode === 'keep') return '模式 keep：隐藏列表内 ' + list.length + ' 项' + tail
      return '模式 hide：只留列表内 ' + list.length + ' 项' + tail
    }

    /**
     * Split routes into "the ones this panel exists for" and the rest.
     *
     * Hand-written rows (`source: 'file'`) come first: they are the chains a
     * person actually composed, and auto-discovered rows can number in the
     * hundreds. Within a group, cooling routes sink — a chain with a live head
     * is what a reader is looking for.
     */
    function sortRoutes(routes) {
      if (!Array.isArray(routes)) return []
      var weight = function (route) {
        var file = route.source === 'file' ? 0 : 1
        var head = (route.channels || [])[0]
        var cool = head && head.live === false ? 1 : 0
        return file * 2 + cool
      }
      return routes.slice().sort(function (a, b) {
        var d = weight(a) - weight(b)
        if (d !== 0) return d
        return String(a.id).localeCompare(String(b.id))
      })
    }

    /** Filter routes by a free-text needle over id, name and channel keys. */
    function filterRoutes(routes, needle) {
      if (!Array.isArray(routes)) return []
      var q = String(needle || '').trim().toLowerCase()
      if (q === '') return routes
      return routes.filter(function (route) {
        if (String(route.id).toLowerCase().indexOf(q) !== -1) return true
        if (String(route.name || '').toLowerCase().indexOf(q) !== -1) return true
        return (route.channels || []).some(function (ch) {
          return String(ch.key).toLowerCase().indexOf(q) !== -1
        })
      })
    }

    /** Total live / total channels, for the header line. */
    function counts(routes) {
      var live = 0
      var total = 0
      for (var i = 0; i < (routes || []).length; i += 1) {
        var list = routes[i].channels || []
        total += list.length
        for (var j = 0; j < list.length; j += 1) if (list[j].live !== false) live += 1
      }
      return { routes: (routes || []).length, live: live, channels: total }
    }

    /**
     * Channels currently parked in a cooldown, across every route.
     *
     * A fault *with* `retryInMs` is a live cooldown; a fault without one is a
     * recorded failure on a channel that is already serving again, so it is
     * deliberately not counted here.
     */
    function coolingCount(routes) {
      var total = 0
      for (var i = 0; i < (routes || []).length; i += 1) {
        var list = routes[i].channels || []
        for (var j = 0; j < list.length; j += 1) {
          var fault = list[j].fault
          if (fault && typeof fault.retryInMs === 'number' && fault.retryInMs > 0) total += 1
        }
      }
      return total
    }

    /**
     * Split the chain textarea into channel keys.
     *
     * Chains get pasted from `routes.json`, from logs and from probe output, so
     * the separator is "anything that cannot appear inside a key": whitespace,
     * commas, semicolons. Quotes and brackets are stripped rather than refused,
     * because copying a JSON array is the most likely way a person fills this in.
     *
     * Deduplication happens *inside one chain only*. One channel serving many
     * routes is normal, so nothing here looks at the rest of the table.
     */
    function parseChainText(text) {
      var raw = String(text || '').split(/[\s,;]+/)
      var out = []
      for (var i = 0; i < raw.length; i += 1) {
        var entry = raw[i].replace(/^["'\[\],]+|["'\[\],]+$/g, '').trim()
        if (entry === '') continue
        if (entry.indexOf('/') <= 0) continue
        if (out.indexOf(entry) !== -1) continue
        out.push(entry)
      }
      return out
    }

    /* ================================================================== *
     * HTTP
     * ================================================================== */

    /**
     * One call against the dashboard API.
     *
     * GET when `body` is omitted, POST otherwise. Errors are normalised to the
     * server's `{ code, message }` shape so the panel can print the code the
     * server chose (`LOOPBACK_ONLY` and `BAD_BODY` mean different things to a
     * reader than a bare "request failed").
     */
    function api(path, body) {
      var init = body === undefined
        ? { headers: { accept: 'application/json' }, credentials: 'same-origin' }
        : {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify(body || {}),
          }
      return fetch(API_BASE + path, init).then(function (res) {
        return res.json().catch(function () { return {} }).then(function (data) {
          if (!res.ok || data.ok === false) {
            var code = data && data.error ? data.error.code : 'HTTP_' + res.status
            var message = data && data.error ? data.error.message : ''
            throw new Error(message ? code + ': ' + message : String(code))
          }
          return data
        })
      })
    }

    /* ================================================================== *
     * 状态
     * ================================================================== */

    /**
     * Read `/api/state`, keep it, and re-read when the panel is visible.
     *
     * `apply` returns the state embedded in every write response, so a toggle
     * does not need a second round trip — the setter takes the whole envelope.
     */
    function useRouterState() {
      var [state, setState] = useState(null)
      var [error, setError] = useState(null)
      var [loading, setLoading] = useState(true)
      var alive = useRef(true)

      var reload = useCallback(function () {
        return api('/api/state')
          .then(function (data) {
            if (!alive.current) return data
            setState(data)
            setError(null)
            return data
          })
          .catch(function (err) {
            if (alive.current) setError(err.message)
            return null
          })
          .then(function (data) {
            if (alive.current) setLoading(false)
            return data
          })
      }, [])

      useEffect(function () {
        alive.current = true
        reload()
        var timer = setInterval(function () { reload() }, POLL_MS)
        return function () {
          alive.current = false
          clearInterval(timer)
        }
      }, [reload])

      return { state: state, setState: setState, error: error, loading: loading, reload: reload }
    }

    /* ================================================================== *
     * 小组件
     * ================================================================== */

    var S = {
      panel: 'mr-panel',
      page: 'mr-page',
      hero: 'mr-hero',
      mark: 'mr-mark',
      heroText: 'mr-hero-text',
      title: 'mr-title',
      sub: 'mr-sub',
      stats: 'mr-stats',
      stat: 'mr-stat',
      chev: 'mr-chev',
      heroActions: 'mr-hero-actions',
      spacer: 'mr-spacer',
      controls: 'mr-controls',
      cgroup: 'mr-cgroup',
      ctitle: 'mr-ctitle',
      crow: 'mr-crow',
      seg: 'mr-seg',
      segBtn: 'mr-segbtn',
      chk: 'mr-chk',
      search: 'mr-search',
      toast: 'mr-toast',
      routes: 'mr-routes',
      route: 'mr-route',
      rhead: 'mr-rhead',
      id: 'mr-id',
      ractions: 'mr-ractions',
      rmeta: 'mr-rmeta',
      metaTxt: 'mr-meta-txt',
      chain: 'mr-chain',
      ch: 'mr-ch',
      idx: 'mr-idx',
      chmain: 'mr-chmain',
      key: 'mr-key',
      eff: 'mr-eff',
      chstate: 'mr-chstate',
      chacts: 'mr-chacts',
      addch: 'mr-addch',
      foot: 'mr-foot',
      empty: 'mr-empty',
      skel: 'mr-skel',
      err: 'mr-err',
      form: 'mr-form',
      formHead: 'mr-formhead',
      formRow: 'mr-formrow',
      field: 'mr-field',
      flabel: 'mr-flabel',
      input: 'mr-input',
      textarea: 'mr-textarea',
      pill: 'mr-pill',
      btn: 'mr-btn',
      metaBtn: 'mr-metabtn',
      scrim: 'mr-scrim',
      modal: 'mr-modal',
      modalHead: 'mr-modalhead',
      modalTitle: 'mr-modaltitle',
      modalBody: 'mr-modalbody',
      modalFoot: 'mr-modalfoot',
      x: 'mr-x',
      chip: 'mr-chip',
      chipOn: 'mr-chip-on',
      chipRow: 'mr-chiprow',
      hint: 'mr-hint',
      aliasRow: 'mr-aliasrow',
      seg2: 'mr-seg2',
      pick: 'mr-pick',
      warnBox: 'mr-warnbox',
    }

    var TONE = {
      good: 'mr-pill-good',
      accent: 'mr-pill-accent',
      warn: 'mr-pill-warn',
      bad: 'mr-pill-bad',
      muted: 'mr-pill-muted',
    }

    /**
     * Inline glyphs. Stroke-only, `currentColor`, no external asset.
     *
     * The rail icon is the same "one line splitting into three" the sidebar
     * shows; the hero mark reuses it so the panel and its entry point read as
     * the same thing.
     */
    function Icon(props) {
      var size = typeof props.size === 'number' ? props.size : 16
      var name = props.name
      var body = null
      if (name === 'ladder') {
        body = [
          h('path', { key: 'a', d: 'M2.2 8h3.1' }),
          h('circle', { key: 'b', cx: 6.4, cy: 8, r: 1.15 }),
          h('path', { key: 'c', d: 'M7.6 8h1.5c1.05 0 1.6-.62 2.02-1.5.3-.63.62-1.05 1.28-1.05h1.4' }),
          h('path', { key: 'd', d: 'M7.6 8h1.5c1.05 0 1.6.62 2.02 1.5.3.63.62 1.05 1.28 1.05h1.4' }),
          h('path', { key: 'e', d: 'M7.6 8h6.2', opacity: 0.45 }),
        ]
      } else if (name === 'routes') {
        body = [
          h('rect', { key: 'a', x: 2, y: 3, width: 12, height: 3.2, rx: 1.1 }),
          h('rect', { key: 'b', x: 2, y: 8.4, width: 12, height: 3.2, rx: 1.1, opacity: 0.6 }),
          h('path', { key: 'c', d: 'M2 13.6h7', opacity: 0.35 }),
        ]
      } else if (name === 'search') {
        body = [
          h('circle', { key: 'a', cx: 7, cy: 7, r: 4.1 }),
          h('path', { key: 'b', d: 'M10.2 10.2 13.6 13.6' }),
        ]
      } else if (name === 'alert') {
        body = [
          h('path', { key: 'a', d: 'M8 2.4 14.4 13.4H1.6z' }),
          h('path', { key: 'b', d: 'M8 6.4v3.3' }),
          h('path', { key: 'c', d: 'M8 11.5v.1' }),
        ]
      } else if (name === 'ok') {
        body = [h('path', { key: 'a', d: 'M3.2 8.4 6.5 11.6 12.8 4.8' })]
      } else {
        body = [h('path', { key: 'a', d: 'M4 4l8 8M12 4l-8 8' })]
      }
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        className: props.className || 'mr-ico',
      }, body)
    }

    /**
     * The one status pill. Tone is never the only cue: every pill carries a
     * word, and the leading mark changes *shape* per tone (filled dot, hollow
     * ring, diamond, dash) so a red/green reader still sees the difference.
     */
    function Pill(props) {
      var tone = props.tone && TONE[props.tone] ? props.tone : 'muted'
      return h('span', {
        className: S.pill + ' ' + TONE[tone] + (props.mono === true ? ' mr-mono' : ''),
        title: props.title,
      },
        props.icon === false ? null : h('span', { className: 'mr-pill-dot', 'aria-hidden': 'true' }),
        h('span', { className: 'mr-pill-txt' }, props.children))
    }

    /** Three button levels: primary, secondary (default), ghost. Danger is ghost-only. */
    function Button(props) {
      var cls = S.btn
      if (props.variant === 'primary') cls += ' mr-btn-primary'
      else if (props.variant === 'ghost') cls += ' mr-btn-ghost'
      if (props.danger === true) cls += ' mr-btn-danger'
      if (props.mini === true) cls += ' mr-btn-mini'
      return h('button', {
        type: 'button',
        className: cls,
        disabled: props.disabled === true,
        title: props.title,
        onClick: props.onClick,
      }, props.children)
    }

    /** A three-way segmented control; `onPick` receives the chosen value. */
    function Segmented(props) {
      return h('span', { className: S.seg, role: 'group', 'aria-label': props.label },
        props.options.map(function (opt) {
          var on = opt.value === props.value
          return h('button', {
            key: opt.value,
            type: 'button',
            className: S.segBtn + (on ? ' mr-on' : ''),
            'aria-pressed': on ? 'true' : 'false',
            title: opt.title,
            onClick: function () { props.onPick(opt.value) },
          }, opt.label)
        }))
    }

    function Check(props) {
      return h('label', { className: S.chk, title: props.title },
        h('input', {
          type: 'checkbox',
          checked: props.checked === true,
          onChange: function (ev) { props.onChange(ev.target.checked) },
        }),
        h('span', null, props.label))
    }

    function Field(props) {
      return h('label', { className: S.field },
        h('span', { className: S.flabel }, props.label),
        props.children)
    }

    /* ================================================================== *
     * 新建路由
     * ================================================================== */

    /**
     * The "new route" form.
     *
     * Deliberately not a modal: the panel already scrolls, the chain is a
     * multi-line paste target, and a dialog over a slot panel fights the host's
     * own layer stack. It expands in place under the header instead.
     *
     * The chain box accepts pasted keys *or* a picked provider/model pair. The
     * picker exists because key spelling is the one thing a person gets wrong:
     * `parseCandidate` wants `provider/model` with exactly one slash, and a
     * model id that itself contains a slash would split wrong, so the pair is
     * assembled from the catalog rather than typed.
     */
    function NewRouteForm(props) {
      var [id, setId] = useState('')
      var [name, setName] = useState('')
      var [text, setText] = useState('')
      var [catalog, setCatalog] = useState(null)
      var [pick, setPick] = useState('')
      var [hidden, setHidden] = useState(false)
      var [busy, setBusy] = useState(false)
      var existing = props.existing || {}

      useEffect(function () {
        var alive = true
        api('/api/catalog').then(function (data) {
          if (!alive) return
          setCatalog({ providers: data.providers || [], models: data.models || [] })
        }).catch(function () {
          if (alive) setCatalog({ providers: [], models: [], error: true })
        })
        return function () { alive = false }
      }, [])

      var chain = parseChainText(text)
      var clash = Object.prototype.hasOwnProperty.call(existing, id) ? existing[id] : null

      var submit = function () {
        if (busy) return undefined
        if (id === '') return props.onSay('路由 id 不能为空', true)
        if (chain.length === 0) return props.onSay('至少填一条通道，形如 provider/model', true)
        setBusy(true)
        return props.onSubmit({
          id: id,
          name: name,
          chain: chain,
          hidden: hidden,
        }).then(function () {
          setId('')
          setName('')
          setText('')
          setHidden(false)
          setBusy(false)
        }).catch(function () { setBusy(false) })
      }

      var addPick = function () {
        if (pick === '') return
        if (chain.indexOf(pick) !== -1) { setPick(''); return }
        setText(chain.concat([pick]).join('\n'))
        setPick('')
      }

      var modelOptions = []
      if (catalog !== null) {
        modelOptions.push(h('option', { key: '__none', value: '' },
          catalog.error ? '读不到通道目录' : '从目录里挑一条…'))
        for (var i = 0; i < catalog.models.length; i += 1) {
          var entry = catalog.models[i]
          var key = entry.provider + '/' + entry.id
          modelOptions.push(h('option', { key: key, value: key }, key))
        }
      }

      return h('div', { className: S.form },
        h('div', { className: S.formHead },
          h('span', { className: 'mr-formtitle' }, '新建路由'),
          h('span', { className: S.spacer }),
          clash === null ? null : h(Pill, { tone: 'warn' }, '将覆盖已有的同名路由'),
          h(Button, { mini: true, variant: 'ghost', onClick: props.onClose }, '收起')),
        h('div', { className: S.formRow },
          h(Field, { label: 'id' },
            h('input', {
              className: S.input,
              type: 'text',
              spellCheck: false,
              placeholder: '例如 free-group',
              value: id,
              onChange: function (ev) { setId(ev.target.value.trim()) },
            })),
          h(Field, { label: '名称（可空）' },
            h('input', {
              className: S.input,
              type: 'text',
              placeholder: '只影响显示',
              value: name,
              onChange: function (ev) { setName(ev.target.value) },
            }))),
        h(Field, { label: '通道（每行一条，或粘贴 JSON 数组）' },
          h('textarea', {
            className: S.textarea,
            spellCheck: false,
            rows: 4,
            placeholder: 'deepseek-api/deepseek-chat\nsiliconflow/Qwen/Qwen2.5-72B-Instruct',
            value: text,
            onChange: function (ev) { setText(ev.target.value) },
          })),
        h('div', { className: S.formRow },
          h('select', {
            className: S.input,
            value: pick,
            onChange: function (ev) { setPick(ev.target.value) },
          }, modelOptions),
          h(Button, { mini: true, onClick: addPick, disabled: pick === '' }, '追加'),
          h('span', { className: S.spacer }),
          h('span', { className: S.sub }, chain.length === 0 ? '解析到 0 条通道' : '解析到 ' + chain.length + ' 条通道：' + chain.join(' → '))),
        h('div', { className: S.formRow },
          h(Check, {
            checked: hidden,
            label: '建好后在 picker 里隐藏',
            onChange: setHidden,
          }),
          h('span', { className: S.spacer }),
          h(Button, { variant: 'primary', onClick: submit, disabled: busy }, busy ? '写入中…' : '保存路由')))
    }

    /* ================================================================== *
     * 一条链
     * ================================================================== */

    /**
     * One route: its published ladder, its chain, and the two writes that
     * belong to it (reorder, show/hide in the picker).
     *
     * The head row keeps only the id and its status pills; everything else
     * (source, last winner, published ladder, last dispatch) sinks to the meta
     * row underneath, so a scan of the list reads as "which route, is it up".
     */
    /* ================================================================== *
     * 档位与合并：三个小编辑器
     * ================================================================== */

    /** 从弱到强的展示顺序；不认识的档位排到末尾，仍然显示。 */
    var EFFORT_ORDER = ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'extra_high']

    /** 这条路由所有通道接受的档位并集——「并集」模式下 picker 公布的就是这一套。 */
    function unionEfforts(route) {
      var seen = {}
      var out = []
      var channels = route.channels || []
      for (var i = 0; i < channels.length; i += 1) {
        var list = channels[i].efforts || []
        for (var j = 0; j < list.length; j += 1) {
          var name = list[j]
          if (seen[name] === true) continue
          seen[name] = true
          out.push(name)
        }
      }
      return out.sort(function (a, b) {
        var ia = EFFORT_ORDER.indexOf(a)
        var ib = EFFORT_ORDER.indexOf(b)
        if (ia < 0) ia = 90
        if (ib < 0) ib = 90
        return ia - ib
      })
    }

    /** 每个档位有几条通道接受，用来在档位旁边标一个数字。 */
    function effortSupport(route) {
      var counts = {}
      var channels = route.channels || []
      for (var i = 0; i < channels.length; i += 1) {
        var list = channels[i].efforts || []
        for (var j = 0; j < list.length; j += 1) {
          counts[list[j]] = (counts[list[j]] || 0) + 1
        }
      }
      return counts
    }

    /**
     * 把节点搬到 body 上，拿回真正的视口级定位。
     *
     * 探针环境没有 document / react-dom，就地返回，调用方逻辑不变。
     */
    function portal(node) {
      if (
        ReactDOM !== null
        && typeof ReactDOM.createPortal === 'function'
        && typeof document !== 'undefined'
        && document !== null
        && document.body
      ) {
        return ReactDOM.createPortal(node, document.body)
      }
      return node
    }

    function Modal(props) {
      var scrimRef = useRef(null)

      useEffect(function () {
        if (typeof document === 'undefined' || document === null) return undefined
        var node = scrimRef.current

        /*
         * 宿主设置弹窗/侧栏靠 document 上的 pointerdown 判「点到外面了」。我们的浮层
         * 现在挂在 body 下，对它来说就是外面 —— 不拦住的话，点档位筹码的同一拍里
         * 宿主会把自己的弹窗关掉，看起来就是「一按就没了，面板跟着变透明」。
         * 只拦 pointerdown / mousedown（宿主判外点的依据），click / change 照常派发，
         * 所以按钮和输入框不受影响。
         */
        var swallow = function (ev) {
          if (node !== null && node.contains(ev.target)) ev.stopPropagation()
        }
        var onKey = function (ev) {
          if (ev.key === 'Escape' || ev.key === 'Esc') {
            ev.stopPropagation()
            props.onClose()
          }
        }
        document.addEventListener('pointerdown', swallow, true)
        document.addEventListener('mousedown', swallow, true)
        document.addEventListener('keydown', onKey, true)

        // 浮层打开时锁住页面滚动，关掉后原样还回去。
        var root = document.body
        var prevOverflow = root ? root.style.overflow : ''
        if (root) root.style.overflow = 'hidden'

        return function () {
          document.removeEventListener('pointerdown', swallow, true)
          document.removeEventListener('mousedown', swallow, true)
          document.removeEventListener('keydown', onKey, true)
          if (root) root.style.overflow = prevOverflow
        }
        // props.onClose 每次渲染都是新函数，但重挂监听只会换来多余的 add/remove，
        // 语义不变；依赖留空避免每帧重挂。
      }, [])

      return portal(h('div', {
        className: S.scrim,
        ref: scrimRef,
        onClick: function (ev) { if (ev.target === ev.currentTarget) props.onClose() },
      },
        h('div', { className: S.modal, role: 'dialog', 'aria-modal': 'true', 'aria-label': props.title },
          h('div', { className: S.modalHead },
            h('div', { className: S.modalTitle }, props.title),
            h('button', {
              className: S.x, title: '关闭', 'aria-label': '关闭', onClick: props.onClose,
            }, '×')),
          h('div', { className: S.modalBody }, props.children),
          h('div', { className: S.modalFoot }, props.foot))))
    }

    /** 对外档位：勾选这条路由在 picker 里公布哪几个档位，全不勾 = 跟随并集。 */
    function PublishDialog(props) {
      var route = props.route
      var union = unionEfforts(route)
      var support = effortSupport(route)
      var [picked, setPicked] = useState(Array.isArray(route.publish) ? route.publish.slice() : [])
      var [busy, setBusy] = useState(false)

      var toggle = function (name) {
        setPicked(function (prev) {
          return prev.indexOf(name) === -1
            ? prev.concat([name])
            : prev.filter(function (item) { return item !== name })
        })
      }
      var save = function () {
        setBusy(true)
        props.onSave(picked).catch(function () { setBusy(false) })
      }

      var chips = union.length === 0
        ? h('div', { className: S.hint }, '这条路由还没有读到任何通道的档位——先让通道探测跑一轮。')
        : h('div', { className: S.chipRow }, union.map(function (name) {
          var on = picked.indexOf(name) !== -1
          return h('button', {
            key: name,
            className: S.chip + (on ? ' ' + S.chipOn : ''),
            'aria-pressed': on ? 'true' : 'false',
            title: support[name] + ' / ' + (route.channels || []).length + ' 条通道接受这一档',
            onClick: function () { toggle(name) },
          }, name, h('i', { className: 'mr-chipn' }, String(support[name] || 0)))
        }))

      var foot = h('div', { className: 'mr-footrow' },
        h('span', { className: S.hint }, picked.length === 0
          ? '不勾 = 跟随通道并集'
          : '只公布勾选的 ' + picked.length + ' 个档位'),
        h('span', { className: S.spacer }),
        h(Button, { variant: 'ghost', onClick: function () { setPicked(union.slice()) } }, '全选'),
        h(Button, { variant: 'ghost', onClick: function () { setPicked([]) } }, '清空'),
        h(Button, { disabled: busy, onClick: save }, busy ? '保存中…' : '保存'))

      return h(Modal, { title: '对外档位 · ' + route.id, onClose: props.onClose, foot: foot },
        h('div', { className: S.hint },
          'picker 里这条路由只显示勾选的档位。通道各自的档位没变，只是不再全部对外公布。'),
        chips)
    }

    /** 单条通道的档位：起别名（把通道自己的档位名映射成对外的统一名字），或固定一档。 */
    function PolicyDialog(props) {
      var route = props.route
      var key = props.channelKey
      var channel = null
      var channels = route.channels || []
      for (var i = 0; i < channels.length; i += 1) {
        if (channels[i].key === key) channel = channels[i]
      }
      var efforts = channel && Array.isArray(channel.efforts) ? channel.efforts : []
      var policy = (route.channelPolicy && route.channelPolicy[key]) || {}
      var alias = policy.alias || {}
      var initial = Object.keys(alias).map(function (level) {
        return { level: level, target: alias[level] === null ? '' : String(alias[level]) }
      })
      if (initial.length === 0) initial = [{ level: '', target: '' }]

      var [rows, setRows] = useState(initial)
      var [pin, setPin] = useState(policy.pin ? String(policy.pin) : '')
      var [busy, setBusy] = useState(false)

      var setRow = function (index, patch) {
        setRows(function (prev) {
          return prev.map(function (row, at) {
            return at === index ? { level: patch.level !== undefined ? patch.level : row.level, target: patch.target !== undefined ? patch.target : row.target } : row
          })
        })
      }
      var addRow = function () {
        setRows(function (prev) { return prev.concat([{ level: '', target: '' }]) })
      }
      var dropRow = function (index) {
        setRows(function (prev) {
          return prev.filter(function (_, at) { return at !== index })
        })
      }
      var save = function () {
        var map = {}
        var any = false
        for (var i = 0; i < rows.length; i += 1) {
          var level = rows[i].level.trim()
          if (level === '') continue
          map[level] = rows[i].target === '' ? null : rows[i].target
          any = true
        }
        setBusy(true)
        props.onSave({
          alias: any ? map : null,
          pin: pin === '' ? null : pin,
        }).catch(function () { setBusy(false) })
      }

      var targetOptions = [h('option', { key: '__none', value: '' }, '不映射')].concat(efforts.map(function (name) {
        return h('option', { key: name, value: name }, name)
      }))

      var aliasRows = rows.map(function (row, index) {
        return h('div', { className: S.aliasRow, key: 'row' + index },
          h('input', {
            className: S.input,
            placeholder: '对外名字，例如 heavy',
            value: row.level,
            onChange: function (ev) { setRow(index, { level: ev.target.value }) },
          }),
          h('span', { className: 'mr-arrow' }, '→'),
          h('select', {
            className: S.input,
            value: row.target,
            onChange: function (ev) { setRow(index, { target: ev.target.value }) },
          }, targetOptions),
          h(Button, {
            mini: true, variant: 'ghost', danger: true, title: '删掉这行',
            onClick: function () { dropRow(index) },
          }, '删除'))
      })

      var pinOptions = [h('option', { key: '__none', value: '' }, '不固定（参与并集）')].concat(efforts.map(function (name) {
        return h('option', { key: name, value: name }, '固定为 ' + name)
      }))

      var foot = h('div', { className: 'mr-footrow' },
        h('span', { className: S.hint }, '别名让这条通道接受统一的档位名；固定档会让它不再参与并集。'),
        h('span', { className: S.spacer }),
        h(Button, { variant: 'ghost', onClick: props.onClose }, '取消'),
        h(Button, { disabled: busy, onClick: save }, busy ? '保存中…' : '保存'))

      return h(Modal, { title: '通道档位 · ' + key, onClose: props.onClose, foot: foot },
        h('div', { className: S.formRow },
          h('label', { className: S.flabel }, '固定档位'),
          h('select', {
            className: S.input, value: pin, onChange: function (ev) { setPin(ev.target.value) },
          }, pinOptions)),
        h('div', { className: S.hint }, '这条通道自己的档位：' + (efforts.length === 0 ? '未知' : efforts.join(' / '))),
        h('div', { className: S.formRow },
          h('label', { className: S.flabel }, '档位别名'),
          h('div', { className: 'mr-aliasbox' },
            aliasRows,
            h(Button, { mini: true, variant: 'ghost', onClick: addRow }, '+ 加一行'))))
    }

    /** 路由合并：把一条路由的通道整体并入另一条。 */
    function MergeDialog(props) {
      var route = props.route
      var others = (props.routes || []).filter(function (item) {
        return item.id !== route.id && item.source === 'file'
      })
      var [into, setInto] = useState(others.length > 0 ? others[0].id : '')
      var [mode, setMode] = useState('hide')
      var [busy, setBusy] = useState(false)

      var save = function () {
        if (into === '') return undefined
        setBusy(true)
        return props.onSave({ from: route.id, into: into, mode: mode }).catch(function () { setBusy(false) })
      }

      var count = (route.channels || []).length
      var foot = h('div', { className: 'mr-footrow' },
        h('span', { className: S.hint }, '重复的通道自动跳过，链序保持目标路由原有顺序。'),
        h('span', { className: S.spacer }),
        h(Button, { variant: 'ghost', onClick: props.onClose }, '取消'),
        h(Button, { variant: 'primary', disabled: busy || into === '', onClick: save },
          busy ? '合并中…' : '合并'))

      if (others.length === 0) {
        return h(Modal, { title: '合并路由 · ' + route.id, onClose: props.onClose, foot: foot },
          h('div', { className: S.warnBox },
            '没有可合并的目标：只有写在 routes.json 里的路由才能接收通道。'))
      }

      return h(Modal, { title: '合并路由 · ' + route.id, onClose: props.onClose, foot: foot },
        h('div', { className: S.hint },
          '把「' + route.id + '」的 ' + count + ' 条通道整体并入下面这条路由，相当于剪切-粘贴。'),
        h('div', { className: S.formRow },
          h('label', { className: S.flabel }, '并入'),
          h('select', {
            className: S.input, value: into, onChange: function (ev) { setInto(ev.target.value) },
          }, others.map(function (item) {
            return h('option', { key: item.id, value: item.id },
              item.id + ' · ' + (item.channels || []).length + ' 条通道')
          }))),
        h('div', { className: S.formRow },
          h('label', { className: S.flabel }, '源路由'),
          h(Segmented, {
            label: '合并后源路由',
            value: mode,
            onPick: setMode,
            options: [
              { value: 'hide', label: '保留但隐藏', title: 'routes.json 里留着，picker 里不再显示' },
              { value: 'delete', label: '直接删除', title: '把源路由整条从 routes.json 删掉' },
            ],
          })))
    }

    /**
     * The `routes.json` copies sitting next to the table.
     *
     * Sorting, importing and restoring each leave a dated copy behind, and this
     * is the only place they are visible — so each row says *why* the copy
     * exists instead of showing a bare file name.
     */
    function RestoreDialog(props) {
      var backups = props.backups || []
      var [busy, setBusy] = useState('')
      var labels = { sort: '排序前', import: '导入前', restore: '恢复前', bak: '手动' }
      var pad = function (value) { return (value < 10 ? '0' : '') + value }
      var when = function (ms) {
        if (!ms) return ''
        var date = new Date(ms)
        return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
          + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds())
      }
      var size = function (bytes) {
        return bytes >= 1024 ? (bytes / 1024).toFixed(1) + ' KB' : String(bytes) + ' B'
      }
      var pick = function (name) {
        setBusy(name)
        Promise.resolve(props.onRestore(name)).then(function () {
          setBusy('')
        }).catch(function () {
          setBusy('')
        })
      }

      var foot = h('div', { className: 'mr-footrow' },
        h('span', { className: S.hint }, '回滚本身也会先备份当前表，恢复错了还能再退回来。'),
        h('span', { className: S.spacer }),
        h(Button, { variant: 'ghost', onClick: props.onClose }, '关闭'))

      if (props.busy === true) {
        return h(Modal, { title: '路由表快照', onClose: props.onClose, foot: foot },
          h('div', { className: S.hint }, '正在读取…'))
      }
      if (backups.length === 0) {
        return h(Modal, { title: '路由表快照', onClose: props.onClose, foot: foot },
          h('div', { className: S.hint },
            '还没有快照。点「全部按探测排序」、导入或恢复时都会自动留一份。'))
      }
      return h(Modal, { title: '路由表快照 · ' + backups.length, onClose: props.onClose, foot: foot },
        h('div', { className: 'mr-snaplist' }, backups.map(function (entry) {
          return h('div', { className: 'mr-snaprow', key: entry.name },
            h('span', { className: 'mr-snaptag' }, labels[entry.tag] || entry.tag),
            h('span', { className: 'mr-snapat' }, when(entry.at)),
            h('span', { className: 'mr-snapsz' }, size(entry.size)),
            h('span', { className: S.spacer }),
            h(Button, {
              variant: 'ghost',
              disabled: busy !== '',
              title: '用这一份覆盖当前路由表',
              onClick: function () { pick(entry.name) },
            }, busy === entry.name ? '恢复中…' : '恢复'))
        })))
    }

    /**
     * Row actions. Only two controls stay inline — the one you flip most
     * (禁用/启用) and a menu — because five text buttons per channel is what
     * pushed the row to three lines on a narrow panel.
     */
    function ChannelMenu(props) {
      var ch = props.ch
      var route = props.route
      var [open, setOpen] = useState(false)
      var box = useRef(null)

      useEffect(function () {
        if (open !== true) return undefined
        var onDown = function (ev) {
          if (box.current && box.current.contains(ev.target)) return
          setOpen(false)
        }
        var onKey = function (ev) {
          if (ev.key === 'Escape') setOpen(false)
        }
        document.addEventListener('pointerdown', onDown, true)
        document.addEventListener('keydown', onKey)
        return function () {
          document.removeEventListener('pointerdown', onDown, true)
          document.removeEventListener('keydown', onKey)
        }
      }, [open])

      var item = function (label, title, run, disabled, danger) {
        return h('button', {
          type: 'button',
          role: 'menuitem',
          className: 'mr-mitem' + (danger === true ? ' mr-mitem-danger' : ''),
          title: title,
          disabled: disabled === true,
          onClick: function () { setOpen(false); run() },
        }, label)
      }

      return h('span', { className: S.chacts, ref: box },
        ch.disabled
          ? h(Button, {
            mini: true, variant: 'ghost', title: '恢复这条通道参与分发',
            onClick: function () { props.onChannel(route.id, 'enable', ch.key) },
          }, '启用')
          : h(Button, {
            mini: true, variant: 'ghost', title: '跳过这条通道，链里保留位置',
            onClick: function () { props.onChannel(route.id, 'disable', ch.key) },
          }, '禁用'),
        h('button', {
          type: 'button',
          className: 'mr-more' + (open === true ? ' mr-more-on' : ''),
          title: '更多：档位、排序、删除',
          'aria-haspopup': 'menu',
          'aria-expanded': open === true ? 'true' : 'false',
          onClick: function () { setOpen(!open) },
        }, '⋯'),
        open !== true ? null : h('span', { className: 'mr-menu', role: 'menu' },
          item('档位设定', '给这条通道的对外档位起别名，或固定只用某一档', function () {
            props.onEdit('policy', route.id, ch.key)
          }),
          item('上移', '与上一条交换位置', function () { props.onMove(-1) }, props.index === 0),
          item('下移', '与下一条交换位置', function () { props.onMove(1) }, props.last === true),
          item('从路由中删除', '只删这条链里的一格，通道本身还在', function () {
            props.onChannel(route.id, 'remove', ch.key)
          }, false, true)))
    }

    function RouteCard(props) {
      var route = props.route
      var [dragKey, setDragKey] = useState(null)
      var [overKey, setOverKey] = useState(null)
      var [adding, setAdding] = useState(false)
      var [pick, setPick] = useState('')
      var channels = route.channels || []
      var keys = channels.map(function (ch) { return ch.key })

      /** Explicit arrows: drag is nice, but a list this dense needs a keyboard path. */
      var move = function (index, delta) {
        var target = index + delta
        if (target < 0 || target >= keys.length) return
        var next = reorder(keys, keys[index], keys[target])
        if (next !== null) props.onChain(route.id, next)
      }

      var onDrop = function (targetKey) {
        var next = reorder(keys, dragKey, targetKey)
        setDragKey(null)
        setOverKey(null)
        if (next === null) return
        props.onChain(route.id, next)
      }

      /** Alt+Up / Alt+Down moves the focused channel one slot. */
      var onKeyDown = function (ev, index, key) {
        if (ev.altKey !== true) return
        if (ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown') return
        ev.preventDefault()
        var target = ev.key === 'ArrowUp' ? index - 1 : index + 1
        if (target < 0 || target >= keys.length) return
        var next = reorder(keys, key, keys[target])
        if (next === null) return
        props.onChain(route.id, next)
      }

      var usable = 0
      var cooling = 0
      var dead = 0
      var off = 0
      for (var ci = 0; ci < channels.length; ci += 1) {
        var probe = channels[ci]
        if (probe.disabled) { off += 1; continue }
        var probeFault = probe.fault
        if (probeFault) {
          if (typeof probeFault.retryInMs === 'number' && probeFault.retryInMs > 0) cooling += 1
          else dead += 1
        }
        if (probe.live !== false) usable += 1
      }
      var status = { tone: 'good', text: '可用' }
      if (channels.length === 0) status = { tone: 'muted', text: '无通道' }
      else if (off === channels.length) status = { tone: 'muted', text: '全部禁用' }
      else if (usable === 0) status = { tone: 'bad', text: '全部冷却' }
      else if (cooling > 0) status = { tone: 'warn', text: '部分冷却' }
      else if (dead > 0) status = { tone: 'warn', text: '有故障记录' }
      else if (off > 0) status = { tone: 'warn', text: off + ' 条禁用' }

      var head = h('div', { className: S.rhead },
        h('button', {
          className: S.chev,
          title: route.collapsed === true ? '展开这条路由的通道' : '折叠这条路由的通道',
          'aria-expanded': route.collapsed === true ? 'false' : 'true',
          onClick: function () { props.onCollapse(route.id, route.collapsed !== true) },
        }, route.collapsed === true ? '▸' : '▾'),
        h('span', { className: S.id, title: route.id }, route.id),
        h(Pill, { tone: status.tone }, status.text),
        route.hidden ? h(Pill, { tone: 'muted' }, 'picker 里隐藏') : null,
        h('span', { className: S.ractions },
          usable > 0
            ? h(Button, {
              mini: true,
              variant: 'ghost',
              title: '发一条真实请求，验证这条路由现在能不能打通',
              onClick: function () { props.onProbe(route.id) },
            }, '测试')
            : null,
          h(Button, {
            mini: true,
            variant: 'ghost',
            title: '按最近一次探测结果重排：能通的在前、越快的越前，没测过的次之，失败的垫底',
            onClick: function () { props.onSortChain(route.id) },
          }, '按探测排序'),
          h(Button, {
            mini: true,
            variant: 'ghost',
            onClick: function () { props.onVisibility(route.id, !route.hidden) },
          }, route.hidden ? '在 picker 中显示' : '在 picker 中隐藏'),
          route.source === 'file'
            ? h(Button, {
              mini: true,
              variant: 'ghost',
              title: '把这条路由的通道整体并入另一条路由',
              onClick: function () { props.onEdit('merge', route.id, null) },
            }, '合并…')
            : null,
          route.source === 'file'
            ? h(Button, {
              mini: true,
              variant: 'ghost',
              danger: true,
              title: '从 routes.json 里删掉这条路由',
              onClick: function () { props.onDelete(route.id) },
            }, '删除')
            : null))

      var meta = h('div', { className: S.rmeta },
        h(Pill, { tone: route.source === 'file' ? 'accent' : 'muted', icon: false },
          route.source === 'file' ? '手写' : '自动发现'),
        route.name ? h('span', { className: S.metaTxt }, route.name) : null,
        route.lastGood ? h(Pill, { tone: 'good', icon: false }, '上次走 ' + route.lastGood) : null,
        h('button', {
          className: S.metaBtn,
          title: '选择这条路由对外公布哪几个思考档位',
          onClick: function () { props.onEdit('publish', route.id, null) },
        },
          '对外档位：' + effortLabel(route.ladder && route.ladder.published),
          h('i', { className: 'mr-metabtn-ico' }, '✎')),
        route.ladder && route.ladder.default
          ? h(Pill, { tone: 'muted', icon: false }, '默认档 ' + route.ladder.default)
          : null)

      var list = h('ul', { className: S.chain }, channels.map(function (ch, index) {
        var cls = S.ch
        var fault = ch.fault
        var isCooling = fault !== null && fault !== undefined
          && typeof fault.retryInMs === 'number' && fault.retryInMs > 0
        var isDead = fault !== null && fault !== undefined && !isCooling
        if (isCooling) cls += ' mr-cool'
        if (isDead) cls += ' mr-dead'
        if (ch.disabled) cls += ' mr-off'
        if (ch.preferred) cls += ' mr-pref'
        if (dragKey === ch.key) cls += ' mr-drag'
        if (overKey === ch.key) cls += ' mr-over'

        var state = null
        var probe = ch.probe
        if (probe !== null && probe !== undefined && probe.ok === false) {
          // The probe is the only authority on "this model is gone"; a cooldown
          // that happened to expire says nothing. Rendered next to the fault so
          // a recovered channel visibly loses the badge.
          state = h('span', { className: S.chstate },
            h(Pill, { tone: probe.permanent ? 'bad' : 'warn' },
              (probe.permanent ? '失效 · ' : '探针失败 · ') + (probe.code || '?')),
            h(Button, {
              mini: true,
              variant: 'ghost',
              title: probe.message || '重新发一条真实请求',
              onClick: function () { props.onProbeChannel(ch.key) },
            }, '重测'))
        } else if (ch.disabled) {
          state = h('span', { className: S.chstate }, h(Pill, { tone: 'muted' }, '已禁用'))
        } else if (isCooling) {
          state = h('span', { className: S.chstate },
            h(Pill, { tone: 'warn' }, '冷却 ' + Math.ceil(fault.retryInMs / 1000) + 's · ' + (fault.code || '?')),
            h(Button, {
              mini: true,
              variant: 'ghost',
              onClick: function () { props.onClear(ch.key) },
            }, '解除'))
        } else if (isDead) {
          state = h('span', { className: S.chstate },
            h(Pill, { tone: 'bad' }, '不可用 · ' + (fault.code || '?')),
            h(Button, {
              mini: true,
              variant: 'ghost',
              onClick: function () { props.onClear(ch.key) },
            }, '解除'))
        } else if (ch.preferred) {
          state = h('span', { className: S.chstate }, h(Pill, { tone: 'good' }, '优先'))
        } else if (index === 0) {
          state = h('span', { className: S.chstate }, h(Pill, { tone: 'accent' }, '链首'))
        }

        return h('li', {
          key: ch.key,
          className: cls,
          draggable: true,
          tabIndex: 0,
          title: '拖到另一条通道上换序；聚焦后按 Alt+↑ / Alt+↓ 也能换序',
          'aria-label': '第 ' + (index + 1) + ' 条通道 ' + ch.key,
          onKeyDown: function (ev) { onKeyDown(ev, index, ch.key) },
          onDragStart: function (ev) {
            setDragKey(ch.key)
            try {
              ev.dataTransfer.setData('text/plain', ch.key)
              ev.dataTransfer.effectAllowed = 'move'
            } catch (err) { /* 某些环境禁写 dataTransfer，键位状态已经够用 */ }
          },
          onDragEnd: function () { setDragKey(null); setOverKey(null) },
          onDragOver: function (ev) {
            ev.preventDefault()
            try { ev.dataTransfer.dropEffect = 'move' } catch (err) { /* 同上 */ }
            if (overKey !== ch.key) setOverKey(ch.key)
          },
          onDragLeave: function () {
            if (overKey === ch.key) setOverKey(null)
          },
          onDrop: function (ev) {
            ev.preventDefault()
            onDrop(ch.key)
          },
        },
          h('span', { className: S.idx, 'aria-hidden': 'true' }, String(index + 1)),
          h('input', {
            type: 'checkbox',
            className: 'mr-pick',
            checked: props.selected !== undefined && props.selected[ch.key] === true,
            title: '选中后可在顶部批量禁用 / 启用 / 删除',
            'aria-label': '选择通道 ' + ch.key,
            onChange: function (ev) { props.onSelect(ch.key, ev.target.checked) },
            // The row is draggable; a checkbox must not start a drag.
            onMouseDown: function (ev) { ev.stopPropagation() },
            draggable: false,
            onDragStart: function (ev) { ev.preventDefault(); ev.stopPropagation() },
          }),
          h('span', { className: S.chmain },
            h('span', { className: S.key, title: ch.key }, ch.key),
            h('span', { className: S.eff }, effortLabel(ch.efforts)),
            route.channelPolicy && route.channelPolicy[ch.key]
              ? h('span', {
                className: 'mr-polmark',
                title: '这条通道设了档位别名或固定档',
              }, '档位设定')
              : null),
          state,
          h(ChannelMenu, {
            route: route,
            ch: ch,
            index: index,
            last: index === keys.length - 1,
            onEdit: props.onEdit,
            onMove: function (delta) { move(index, delta) },
            onChannel: props.onChannel,
          }))
      }))

      var foot = null
      if (route.lastDispatch && route.lastDispatch.at) {
        var when = new Date(route.lastDispatch.at).toLocaleString()
        var skipped = (route.lastDispatch.skipped || []).length
        foot = h('div', { className: S.foot }, '上次分发 ' + when + ' · 换腿 ' + skipped + ' 次')
      }

      var addRow
      if (adding) {
        var catalog = props.catalog
        var modelOptions = [h('option', { key: '__none', value: '' },
          catalog === null ? '正在读取通道目录…' : '选择要添加的通道…')]
        if (catalog !== null) {
          var grouped = {}
          for (var mi = 0; mi < (catalog.models || []).length; mi += 1) {
            var entry = catalog.models[mi]
            var value = entry.provider + '/' + entry.id
            if (keys.indexOf(value) !== -1) continue
            if (grouped[entry.provider] === undefined) grouped[entry.provider] = []
            grouped[entry.provider].push(entry.id)
          }
          Object.keys(grouped).sort().forEach(function (provider) {
            modelOptions.push(h('optgroup', { key: provider, label: provider },
              grouped[provider].map(function (model) {
                var value = provider + '/' + model
                return h('option', { key: value, value: value }, model)
              })))
          })
        }
        addRow = h('div', { className: S.addch },
          h('select', {
            className: S.input + ' mr-addsel',
            value: pick,
            onChange: function (ev) { setPick(ev.target.value) },
          }, modelOptions),
          h(Button, {
            mini: true,
            disabled: pick === '',
            onClick: function () {
              props.onChannel(route.id, 'add', pick)
              setPick('')
            },
          }, '添加'),
          h(Button, { mini: true, variant: 'ghost', onClick: function () { setAdding(false) } }, '收起'))
      } else {
        addRow = h('div', { className: S.addch },
          h(Button, {
            mini: true, variant: 'ghost',
            onClick: function () {
              setAdding(true)
              if (props.catalog === null) props.onNeedCatalog()
            },
          }, '+ 添加通道'))
      }

      var folded = route.collapsed === true
        ? h('div', { className: S.foot },
          channels.length + ' 条通道 · 首 ' + (channels.length > 0 ? channels[0].key : '空')
          + (cooling > 0 ? ' · 冷却 ' + cooling : '')
          + (off > 0 ? ' · 禁用 ' + off : ''))
        : null

      return h('div', {
        className: S.route + (route.collapsed === true ? ' mr-folded' : ''),
        'data-problem': props.problem === true ? '1' : '0',
      },
        head, meta, route.collapsed === true ? null : list,
        route.collapsed === true ? null : addRow,
        route.collapsed === true ? folded : foot)
    }

    /* ================================================================== *
     * 面板
     * ================================================================== */

    /** Skeleton cards: the shape of the answer, before the answer arrives. */
    function Skeleton() {
      return h('div', { className: S.skel, 'aria-hidden': 'true' },
        h('i', null),
        h('i', { className: 'mr-skel-short' }),
        h('i', null))
    }

    function RouterPanel() {
      var store = useRouterState()
      var state = store.state
      var [toast, setToast] = useState(null)
      var [needle, setNeedle] = useState(null)
      var [formOpen, setFormOpen] = useState(false)
      var [catalog, setCatalog] = useState(null)
      var [dlg, setDlg] = useState(null)
      var [probingBusy, setProbing] = useState(false)
      var [snaps, setSnaps] = useState(null)
      var [snapBusy, setSnapBusy] = useState(false)
      // Bulk selection: keys, not row objects, so a poll that rebuilds the list
      // cannot leave a stale card ticked while the channel is gone.
      var [chosen, setChosen] = useState([])
      // Which slice of the list is on screen: null = everything, 'any' = every
      // route with at least one problem, otherwise one specific kind.
      var [focus, setFocus] = useState(null)
      var [density, setDensity] = useState(function () {
        try {
          return window.localStorage.getItem('joint-picker.density') === 'compact' ? 'compact' : 'cozy'
        } catch (err) {
          return 'cozy'
        }
      })
      var pickDensity = function (next) {
        setDensity(next)
        try {
          window.localStorage.setItem('joint-picker.density', next)
        } catch (err) {
          // A blocked localStorage only costs the next session's default.
        }
      }

      // A filter that leaves the damage below the fold is a filter you cannot
      // use: after the list re-renders, bring the first hit into view.
      useEffect(function () {
        if (focus === null) return undefined
        var timer = setTimeout(function () {
          if (typeof document === 'undefined') return
          var first = document.querySelector('.mr-route[data-problem="1"]')
          if (first && typeof first.scrollIntoView === 'function') {
            first.scrollIntoView({ block: 'nearest' })
          }
        }, 80)
        return function () { clearTimeout(timer) }
      }, [focus])
      var fileInput = useRef(null)

      /** The channel catalog is only needed once somebody opens an "add" row. */
      var loadCatalog = function () {
        if (catalog !== null) return
        api('/api/catalog').then(function (data) {
          setCatalog({ providers: data.providers || [], models: data.models || [] })
        }).catch(function () {
          setCatalog({ providers: [], models: [], error: true })
        })
      }

      var say = useCallback(function (text, bad) {
        setToast({ text: text, bad: bad === true })
      }, [])

      useEffect(function () {
        if (toast === null) return undefined
        var timer = setTimeout(function () { setToast(null) }, 5000)
        return function () { clearTimeout(timer) }
      }, [toast])

      // A write that never reached the disk is the one failure a person cannot
      // see: the panel refreshes, looks right, and the change is gone after a
      // restart. Say it out loud, once per failed write.
      var warnedWrite = useRef(null)
      useEffect(function () {
        var failure = state && state.writeError
        if (!failure || warnedWrite.current === failure.at) return
        warnedWrite.current = failure.at
        say('写不进 routes.json：' + failure.message, true)
      }, [state, say])

      /** Every write answers with the fresh state; adopt it instead of re-reading. */
      var write = useCallback(function (path, body, ok) {
        return api(path, body).then(function (data) {
          if (data && data.state) store.setState(data.state)
          else store.reload()
          if (ok) say(typeof ok === 'function' ? ok(data) : ok)
          return data
        }).catch(function (err) {
          say('失败：' + err.message, true)
          throw err
        })
      }, [store, say])

      /** Snapshots are only read when the dialog opens; they change only when we write. */
      var openSnaps = function () {
        setSnaps(null)
        setSnapBusy(true)
        api('/api/backups').then(function (data) {
          setSnaps(data.backups || [])
        }).catch(function (err) {
          setSnaps([])
          say('读不到快照：' + err.message, true)
        }).then(function () { setSnapBusy(false) })
      }
      var onRestore = function (name) {
        if (typeof window !== 'undefined'
          && !window.confirm('用 ' + name + ' 覆盖当前路由表？当前这份会先自动存一份。')) {
          return undefined
        }
        return write('/api/restore', { name: name }, '已恢复到 ' + name).then(function () {
          setSnaps(null)
        }).catch(function () {})
      }
      /** A whole routes.json dropped on the panel: validated server-side, then adopted. */
      /**
       * One file in, one whole routes.json out.
       *
       * Shared by the picker and by drag-and-drop: the file dialog is a browser
       * affordance the host can swallow, so the panel keeps a second way in.
       */
      var importFile = function (file) {
        if (!file) return undefined
        return file.text().then(function (text) {
          var payload
          try {
            payload = JSON.parse(text)
          } catch (error) {
            say('这不是合法 JSON：' + error.message, true)
            return undefined
          }
          return write('/api/import', payload, function (data) {
            return '已导入 ' + (data.routes || 0) + ' 条路由'
          }).catch(function () {})
        }).catch(function (error) {
          say('读文件失败：' + error.message, true)
        })
      }

      var onPickFile = function (event) {
        var file = event.target.files && event.target.files[0]
        event.target.value = ''
        return importFile(file)
      }

      /**
       * Download without `window.open`.
       *
       * `window.open(url, '_blank')` is the obvious way to hand over a JSON
       * file, and it is also the first thing an Electron shell denies: the click
       * lands, the handler runs, and nothing appears — a silent no-op that reads
       * as "导出 does not work". A Blob URL plus `a[download]` goes through
       * Chromium's own download path and needs no new window.
       */
      var onExport = function () {
        var stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
        return api('/api/export').then(function (data) {
          var text = JSON.stringify(data, null, 2)
          var name = 'routes-' + stamp + '.json'
          if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof Blob === 'undefined') {
            say('这个环境不能下载文件，请直接打开 ' + API_BASE + '/api/export', true)
            return
          }
          var url = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
          var link = document.createElement('a')
          link.href = url
          link.download = name
          link.rel = 'noopener'
          link.style.display = 'none'
          document.body.appendChild(link)
          link.click()
          setTimeout(function () {
            try { URL.revokeObjectURL(url) } catch (error) { /* already gone */ }
            if (link.parentNode) link.parentNode.removeChild(link)
          }, 4000)
          say('已导出 ' + name)
        }).catch(function (error) {
          say('导出失败：' + error.message, true)
        })
      }

      /** Dropping a file on the panel is the same import, minus the dialog. */
      var onDropFile = function (event) {
        var files = event.dataTransfer && event.dataTransfer.files
        if (!files || files.length === 0) return
        event.preventDefault()
        return importFile(files[0])
      }

      var onOptions = function (patch) {
        write('/api/options', patch, '已保存').then(function () {
          if (Object.prototype.hasOwnProperty.call(patch, 'showInSidebar')) {
            setSidebarSeat(patch.showInSidebar === true)
          }
        }).catch(function () {})
      }
      var onChannel = function (id, action, key) {
        var done = {
          add: '已添加 ',
          remove: '已删除 ',
          disable: '已禁用 ',
          enable: '已启用 ',
        }[action] || '已更新 '
        return write('/api/route/channel', { id: id, action: action, key: key }, done + key).catch(function () {})
      }
      var onProbe = function (id) {
        return write('/api/probe', { model: id }, function (data) {
          var report = data.report || {}
          if (report.ok) return '探针成功：' + (report.channel || '?') + ' · ' + report.ms + 'ms'
          return '探针失败：' + ((report.error && report.error.code) || report.error || '?')
        }).catch(function () {})
      }
      var onVisibility = function (id, hidden) {
        write('/api/visibility', { id: id, hidden: hidden }, '已保存').catch(function () {})
      }
      var onChain = function (id, chain) {
        write('/api/chain', { id: id, chain: chain }, '链序已保存').catch(function () {})
      }
      var onClear = function (key) {
        write('/api/cooldown/clear', { key: key }, '已解除 ' + key + ' 的冷却').catch(function () {})
      }
      var onClearAll = function () {
        write('/api/cooldown/clear-all', {}, function (data) { return '清除了 ' + data.cleared + ' 条冷却' }).catch(function () {})
      }
      var onCollapse = function (id, collapsed) {
        write('/api/collapse', { id: id, collapsed: collapsed },
          (collapsed ? '已折叠 ' : '已展开 ') + id).catch(function () {})
      }
      var onCollapseAll = function (collapsed) {
        write('/api/collapse', { all: true, collapsed: collapsed }, function (data) {
          return collapsed ? '已折叠 ' + data.count + ' 条路由' : '已全部展开'
        }).catch(function () {})
      }
      var onSortChain = function (id) {
        return write('/api/chain/sort', { id: id }, function (data) {
          return data.moved > 0
            ? '已按探测结果重排「' + id + '」：' + data.moved + ' 条通道换了位置'
            : '「' + id + '」的顺序已经是最优，没动'
        }).catch(function () {})
      }
      var onProbeChannel = function (key) {
        return write('/api/probe', { channel: key }, function (data) {
          var r = data.result || {}
          if (r.ok === true) return '通道可用：' + key + ' · ' + r.ms + 'ms'
          return '通道不可用：' + key + ' · ' + ((r.error && r.error.code) || '?')
        }).catch(function () {})
      }
      var onSortAll = function () {
        return write('/api/chain/sort', {}, function (data) {
          if (data.moved === 0) return '所有路由的顺序都已经是最优，没动'
          return '已重排 ' + data.routes + ' 条路由，共 ' + data.moved + ' 条通道换了位置'
        }).catch(function () {})
      }
      var onProbeAll = function () {
        setProbing(true)
        say('开始探测全部通道，进度会显示在顶栏…')
        return write('/api/probe', { all: true }, function (data) {
          var r = data.report || {}
          return '探测完成：' + r.probed + ' 条，可用 ' + r.ok + '，失效 ' + r.dead
            + (r.autoDisabled > 0 ? '，已自动禁用 ' + r.autoDisabled : '')
        }).catch(function () {}).then(function () { setProbing(false) })
      }
      var onCleanInvalid = function (mode) {        return write('/api/health', { action: mode }, function (data) {
          if (mode === 'reset') return '已清空 ' + (data.dropped || 0) + ' 条探测记录'
          var n = data.changed === undefined
            ? (data.channels || 0) + (data.global || 0)
            : data.changed
          if (mode === 'disable') return '已禁用 ' + n + ' 条失效通道（可在各自行里重新启用）'
          return '已删除 ' + n + ' 条失效通道'
        }).catch(function () {})
      }
      var onSubmitRoute = function (draft) {
        return write('/api/route', draft, function (data) {
          return (data.created ? '已新建路由 ' : '已覆盖路由 ') + data.id + ' · ' + data.chain.length + ' 条通道'
        })
      }

      /** Bring one globally disabled channel back. */
      var onEnableOne = function (key) {
        return write('/api/channels/bulk', { action: 'enable', keys: [key] }, '已启用 ' + key)
          .catch(function () {})
      }

      /** Tick / untick one channel in the bulk bar. */
      var onSelect = function (key, on) {
        setChosen(function (prev) {
          var next = prev.filter(function (entry) { return entry !== key })
          if (on === true) next.push(key)
          return next
        })
      }

      /** One request for the whole selection, then clear it. */
      var bulkAction = function (action) {
        var keys = chosen.slice()
        if (keys.length === 0) return Promise.resolve()
        if (action === 'remove' && typeof window !== 'undefined' && typeof window.confirm === 'function'
            && !window.confirm('把选中的 ' + keys.length + ' 条通道从所有路由里彻底删除？前面会自动留一份快照。')) {
          return Promise.resolve()
        }
        return write('/api/channels/bulk', { action: action, keys: keys }, function (data) {
          var n = (data.channels || 0) + (data.global || 0)
          if (action === 'remove') return '已删除 ' + keys.length + ' 条通道'
          if (action === 'enable') return '已启用 ' + n + ' 条通道'
          return '已禁用 ' + n + ' 条通道'
        }).then(function () { setChosen([]) }).catch(function () {})
      }
      var onDeleteRoute = function (id) {
        if (typeof window !== 'undefined' && typeof window.confirm === 'function'
            && !window.confirm('删除路由「' + id + '」？它的通道列表会从 routes.json 里移除。')) {
          return undefined
        }
        return write('/api/route/delete', { id: id }, '已删除路由 ' + id).catch(function () {})
      }

      /** 三个编辑器共用一套打开/关闭语义：路由 id + 可选通道 key。 */
      var onEdit = function (kind, id, key) {
        setDlg({ kind: kind, id: id, key: key === undefined ? null : key })
      }
      var closeDlg = function () { setDlg(null) }

      var onPublish = function (id, list) {
        return write('/api/route/publish', { id: id, publish: list }, function (data) {
          return data.publish.length > 0
            ? '对外档位已设为 ' + data.publish.join(' / ')
            : '对外档位已恢复为通道并集'
        })
      }
      var onPolicy = function (id, key, patch) {
        return write('/api/route/policy', {
          id: id,
          key: key,
          alias: patch.alias,
          pin: patch.pin,
        }, '已保存 ' + key + ' 的档位设定')
      }
      var onMerge = function (from, into, mode) {
        return write('/api/route/merge', { from: from, into: into, mode: mode }, function (data) {
          return '已把 ' + data.from + ' 的 ' + data.added + ' 条通道并入 ' + data.into
        })
      }

      if (store.loading && state === null) {
        return h('div', { className: S.panel + (density === 'compact' ? ' mr-compact' : '') },
          h('div', { className: S.page },
            h('div', { className: S.hero },
              h('div', { className: S.mark }, h(Icon, { name: 'ladder', size: 18 })),
              h('div', { className: S.heroText },
                h('div', { className: S.title }, '联合模型选择器'),
                h('div', { className: S.sub }, '正在读取路由表…'))),
            h(Skeleton, null),
            h(Skeleton, null)))
      }

      if (state === null) {
        var raw = String(store.error || '未知原因')
        var cut = raw.indexOf(': ')
        var code = cut > 0 ? raw.slice(0, cut) : 'READ_FAILED'
        var message = cut > 0 ? raw.slice(cut + 2) : raw
        return h('div', { className: S.panel + (density === 'compact' ? ' mr-compact' : '') },
          h('div', { className: S.page },
            h('div', { className: S.err, role: 'alert' },
              h('div', { className: 'mr-err-head' },
                h(Icon, { name: 'alert', size: 16 }),
                h('span', null, '读不到路由表')),
              h('div', { className: 'mr-err-body' },
                h('code', { className: 'mr-code' }, code),
                h('span', null, message)),
              h('div', { className: 'mr-err-actions' },
                h(Button, { variant: 'primary', onClick: store.reload }, '重试')))))
      }

      var opts = state.options || {}
      var autoProbe = Object.assign({ enabled: true, intervalMs: 1800000, autoDisable: true },
        opts.autoProbe === undefined ? {} : opts.autoProbe)
      var routes = sortRoutes(state.routes)
      // One pass turns every route into the set of things wrong with it, so the
      // strip, the filter and the badge all read the same numbers.
      var tagsOf = function (route) {
        var list = route.channels || []
        var tags = []
        var cool = 0
        var dead = 0
        var off = 0
        for (var pi = 0; pi < list.length; pi += 1) {
          var ch = list[pi]
          if (ch.disabled === true) off += 1
          if (ch.fault) {
            if (typeof ch.fault.retryInMs === 'number' && ch.fault.retryInMs > 0) cool += 1
            else dead += 1
          } else if (ch.live === false) dead += 1
        }
        if (cool > 0) tags.push('cooling')
        if (dead > 0) tags.push('dead')
        if (off > 0) tags.push('off')
        if (route.hidden === true) tags.push('hidden')
        if (list.length === 0) tags.push('empty')
        return tags
      }
      var tagMap = {}
      var tally = { cooling: 0, dead: 0, off: 0, hidden: 0, empty: 0 }
      for (var ti = 0; ti < routes.length; ti += 1) {
        var tags = tagsOf(routes[ti])
        tagMap[routes[ti].id] = tags
        for (var tj = 0; tj < tags.length; tj += 1) tally[tags[tj]] += 1
      }
      var problemOf = function (route) { return (tagMap[route.id] || []).length > 0 }
      var problemCount = routes.filter(problemOf).length
      var shown = filterRoutes(routes, needle || '')
      if (focus !== null) {
        shown = shown.filter(function (route) {
          var own = tagMap[route.id] || []
          return focus === 'any' ? own.length > 0 : own.indexOf(focus) >= 0
        })
      }
      var stat = counts(routes)
      var cooling = coolingCount(routes)
      var sweep = state.sweep || { running: false, done: 0, total: 0 }
      var invalid = (state.health || []).filter(function (entry) { return entry.permanent === true })
      var collapsedCount = (opts.collapsedRoutes || []).length
      var probing = probingBusy || sweep.running === true
      var pmode = pickerModeOf(opts.picker)
      var byId = {}
      for (var ri = 0; ri < routes.length; ri += 1) byId[routes[ri].id] = routes[ri]

      var hero = h('div', { className: S.hero },
        h('div', { className: S.mark }, h(Icon, { name: 'ladder', size: 18 })),
        h('div', { className: S.heroText },
          h('div', { className: S.title }, '联合模型选择器'),
          h('div', { className: S.sub },
            '对外 provider ' + (state.provider || '?') +
            (state.files && state.files.routes ? ' · ' + state.files.routes : ''))),
        h('div', { className: S.stats },
          h('div', { className: S.stat },
            h('b', null, String(stat.routes)),
            h('span', null, '路由数')),
          h('div', { className: S.stat },
            h('b', null, stat.live + '/' + stat.channels),
            h('span', null, '可用通道')),
          h('button', {
            className: 'mr-stat mr-stat-btn',
            type: 'button',
            disabled: cooling === 0,
            title: cooling === 0 ? '没有冷却中的通道' : '只看冷却中的通道',
            onClick: function () { setFocus(focus === 'cooling' ? null : 'cooling') },
          },
          h('b', null, String(cooling)),
          h('span', null, '冷却数')),
          h('button', {
            className: 'mr-stat mr-stat-btn' + (invalid.length > 0 ? ' mr-stat-bad' : ''),
            type: 'button',
            disabled: invalid.length === 0,
            title: invalid.length === 0 ? '还没有失效通道' : '只看含失效通道的路由',
            onClick: function () { setFocus(focus === 'dead' ? null : 'dead') },
          },
          h('b', null, String(invalid.length)),
          h('span', null, '失效')),
          sweep.running === true
            ? h('div', { className: S.stat },
              h('b', null, sweep.done + '/' + sweep.total),
              h('span', null, '探测中'))
            : null),
        h('div', { className: S.heroActions },
          h(Button, { variant: 'primary', onClick: function () { setFormOpen(!formOpen) } },
            formOpen ? '收起新建' : '新建路由'),
          h(Button, {
            disabled: probing,
            title: '逐条直连探测每个通道（绕过路由），不消耗对话额度',
            onClick: onProbeAll,
          }, probing ? '探测中…' : '探测全部'),
          h(Button, {
            variant: invalid.length > 0 ? 'primary' : 'ghost',
            disabled: invalid.length === 0,
            title: invalid.length === 0
              ? '还没有探针判定为失效的通道；先点「探测全部」'
              : '把探针判定已失效的通道标记为禁用（可逆，不删链）',
            onClick: function () { onCleanInvalid('disable') },
          }, '一键清理失效' + (invalid.length > 0 ? ' ' + invalid.length : '')),
          h(Button, {
            variant: 'ghost',
            title: '折叠所有路由卡片，只留标题行',
            onClick: function () { onCollapseAll(collapsedCount === 0) },
          }, collapsedCount === 0 ? '折叠全部' : '展开全部'),
          h(Button, {
            variant: 'ghost',
            title: '把所有手写路由的链按探测结果重排一遍',
            onClick: onSortAll,
          }, '全部按探测排序'),
          h(Button, { onClick: function () { store.reload(); say('已刷新') } }, '刷新'),
          h(Button, { variant: 'ghost', onClick: onClearAll }, '清空全部冷却'),
          h(Button, {
            variant: 'ghost',
            title: '下载一份 routes.json 备份',
            onClick: onExport,
          }, '导出'),
          h(Button, {
            variant: 'ghost',
            title: '查看排序 / 导入 / 恢复留下的 routes.json 快照，并可一键回滚',
            onClick: openSnaps,
          }, '快照'),
          h(Button, {
            variant: 'ghost',
            title: '从一份 routes.json 恢复整张路由表（当前表会先自动备份）；也可以把文件直接拖到面板上',
            onClick: function () { if (fileInput.current) fileInput.current.click() },
          }, '导入'),
          /*
           * `display: none` is the usual way to hide this, and in an embedded
           * shell it is also the way a file dialog quietly never opens: some
           * Chromium builds refuse to act on a click routed through a box that
           * has no layout at all. One pixel, invisible, still laid out.
           */
          h('input', {
            type: 'file',
            accept: '.json,application/json',
            ref: fileInput,
            style: {
              position: 'absolute',
              width: '1px',
              height: '1px',
              opacity: 0,
              pointerEvents: 'none',
            },
            onChange: onPickFile,
          })))

      var controls = h('div', { className: S.controls },
        h('div', { className: S.cgroup },
          h('div', { className: S.ctitle },
            h('b', null, '档位聚合'),
            h('span', null, '决定 picker 里这条路由对外公布哪些档位')),
          h('div', { className: S.crow },
            h(Segmented, {
              label: '档位聚合',
              value: opts.effortMode,
              onPick: function (v) { onOptions({ effortMode: v }) },
              options: [
                { value: 'union', label: '并集', title: '所有通道接受的档位都出现在 picker 里' },
                { value: 'primary', label: '主通道', title: '只发链首那条通道的档位' },
                { value: 'intersection', label: '交集', title: '只发所有通道都接受的档位' },
              ],
            }),
            h(Check, {
              checked: opts.sticky, label: '记住上次成功的通道',
              title: '同一条链下次先试上次成功的那条，失败后仍按链序回退',
              onChange: function (v) { onOptions({ sticky: v }) },
            }),
            h(Check, {
              checked: opts.showInSidebar === true, label: '在侧边栏显示入口',
              title: '默认只在设置页里打开；勾选后侧边栏多一个图标',
              onChange: function (v) { onOptions({ showInSidebar: v }) },
            }),
            h(Check, {
              checked: opts.discover, label: '自动发现同名模型',
              title: '把其它通道里同名的模型收进同一条链',
              onChange: function (v) { onOptions({ discover: v }) },
            }),
            h(Check, {
              checked: opts.appendDiscovered, label: '发现的通道追加到链尾',
              title: '关掉时，新发现的通道插在链首（会改变首选通道）',
              onChange: function (v) { onOptions({ appendDiscovered: v }) },
            }),
            h(Check, {
              checked: opts.includeUndiscovered, label: '为未列出的模型建自动路由',
              title: '只对通道里真实存在、但 routes.json 没写的模型建链',
              onChange: function (v) { onOptions({ includeUndiscovered: v }) },
            }))),
        h('div', { className: S.cgroup },
          h('div', { className: S.ctitle },
            h('b', null, 'picker 过滤'),
            h('span', null, pickerHint(opts.picker))),
          h('div', { className: S.crow },
            h(Segmented, {
              label: 'picker 过滤',
              value: pmode,
              onPick: function (v) {
                if (v === 'off') return onOptions({ picker: null })
                var list = opts.picker && Array.isArray(opts.picker.list) ? opts.picker.list : []
                if (list.length === 0) {
                  say('过滤列表还是空的：先往 routes.json 里写 picker.list，再启用过滤。', true)
                  return undefined
                }
                return onOptions({
                  picker: {
                    mode: v,
                    list: list,
                    alwaysVisible: opts.picker && Array.isArray(opts.picker.alwaysVisible) ? opts.picker.alwaysVisible : [],
                  },
                })
              },
              options: [
                { value: 'off', label: '不过滤', title: 'picker 里显示所有通道（包括本插件聚合出来的）' },
                { value: 'hide', label: '只留列表内', title: '隐藏列表之外的通道，picker 只剩你挑的那几个' },
                { value: 'keep', label: '隐藏列表内', title: '隐藏列表里的通道，用于挡掉不想看见的组' },
              ],
            }),
            h('span', { className: S.spacer }),
            h('input', {
              className: S.search,
              type: 'search',
              placeholder: '筛选模型 / 通道',
              value: needle === null ? '' : needle,
              onChange: function (ev) { setNeedle(ev.target.value) },
            }))),
        h('div', { className: S.cgroup },
          h('div', { className: S.ctitle },
            h('b', null, '视图'),
            h('span', null, '只影响本机显示，不写进 routes.json')),
          h('div', { className: S.crow },
            h(Check, {
              checked: focus !== null,
              label: '只看有问题的路由' + (problemCount > 0 ? '（' + problemCount + '）' : ''),
              title: '冷却中、有故障记录、含禁用通道、或在 picker 里隐藏的路由',
              onChange: function (v) { setFocus(v ? 'any' : null) },
            }),
            h(Segmented, {
              label: '列表密度',
              value: density,
              onPick: pickDensity,
              options: [
                { value: 'cozy', label: '舒适', title: '默认行高与留白' },
                { value: 'compact', label: '紧凑', title: '同一屏多显示约三分之一，通道行更贴' },
              ],
            }),
            focus !== null
              ? h('span', { className: 'mr-meta-txt' },
                '已滤掉 ' + Math.max(0, routes.length - shown.length) + ' 条')
              : null)),
        h('div', { className: S.cgroup },
          h('div', { className: S.ctitle },
            h('b', null, '健康检查'),
            h('span', null, '定时直连探测每条通道，判定失效的可自动禁用或一键清理')),
          h('div', { className: S.crow },
            h(Check, {
              checked: autoProbe.enabled !== false,
              label: '定时自动探测',
              title: '后台按间隔直连每条通道发一次极短请求；不会占用对话',
              onChange: function (v) { onOptions({ autoProbe: { enabled: v } }) },
            }),
            h('select', {
              className: S.input + ' mr-interval',
              value: String(autoProbe.intervalMs),
              title: '探测间隔',
              onChange: function (ev) { onOptions({ autoProbe: { intervalMs: Number(ev.target.value) } }) },
            }, [[900000, '15 分钟'], [1800000, '30 分钟'], [3600000, '1 小时'], [21600000, '6 小时']]
              .map(function (pair) {
                return h('option', { key: pair[0], value: String(pair[0]) }, pair[1])
              })),
            h(Check, {
              checked: autoProbe.autoDisable !== false,
              label: '失效自动禁用',
              title: '定时探测判定为永久失效（模型已下架 / 无权限）时，自动标记为禁用；禁用可逆',
              onChange: function (v) { onOptions({ autoProbe: { autoDisable: v } }) },
            }),
            h(Button, {
              mini: true,
              variant: 'ghost',
              danger: true,
              disabled: invalid.length === 0,
              title: '把失效通道从链里彻底删掉（不可逆）',
              onClick: function () {
                if (typeof window !== 'undefined' && typeof window.confirm === 'function'
                    && !window.confirm('从链里彻底删除 ' + invalid.length + ' 条失效通道？这一步不可逆，建议先用「一键清理失效」禁用。')) {
                  return undefined
                }
                return onCleanInvalid('clean')
              },
            }, '彻底删除失效'),
            h(Button, {
              variant: 'ghost',
              title: '把所有探针记录清空，下一次探测从零开始',
              onClick: function () { return onCleanInvalid('reset') },
            }, '重置探测记录'),
            sweep.lastAt
              ? h('span', { className: S.metaTxt }, '上次探测 ' + new Date(sweep.lastAt).toLocaleString()
                + (sweep.error ? ' · 中断：' + sweep.error : ''))
              : h('span', { className: S.metaTxt }, '还没探测过'))))

      var body
      // Selection lives in the panel, not in the cards: collapsing or filtering
      // a route must not silently drop what the person already ticked.
      var chosenMap = {}
      for (var bk = 0; bk < chosen.length; bk += 1) chosenMap[chosen[bk]] = true
      var bulkBar = null
      if (chosen.length > 0) {
        bulkBar = h('div', { className: 'mr-bulk', role: 'toolbar', 'aria-label': '批量操作' },
          h('span', { className: 'mr-bulk-n' }, '已选 ' + chosen.length + ' 条通道'),
          h(Button, { mini: true, onClick: function () { bulkAction('disable') } }, '禁用'),
          h(Button, { mini: true, onClick: function () { bulkAction('enable') } }, '启用'),
          h(Button, { mini: true, danger: true, onClick: function () { bulkAction('remove') } }, '删除'),
          h(Button, { mini: true, variant: 'ghost', onClick: function () { setChosen([]) } }, '清空选择'))
      }

      if (shown.length === 0) {
        var none = routes.length === 0
        body = h('div', { className: S.empty },
          h('div', { className: 'mr-empty-ico' }, h(Icon, { name: none ? 'routes' : 'search', size: 18 })),
          h('div', { className: 'mr-empty-t' }, none ? '还没有任何路由' : '没有匹配的路由'),
          h('div', { className: 'mr-empty-d' }, none
            ? '给任意一个通道发一条消息，或者往 routes.json 里写一条，路由就会出现在这里。'
            : '没有匹配「' + (needle || '') + '」的路由。换个关键词，或者清掉筛选。'),
          none
            ? h(Button, { variant: 'primary', onClick: function () { setFormOpen(true) } }, '新建路由')
            : h(Button, {
              onClick: function () { setNeedle(null); setFocus(null) },
            }, '清除筛选'))
      } else {
        body = h('div', { className: S.routes }, shown.map(function (route) {
          return h(RouteCard, {
            key: route.id,
            route: route,
            onChain: onChain,
            onVisibility: onVisibility,
            onClear: onClear,
            onDelete: onDeleteRoute,
            onChannel: onChannel,
            onProbe: onProbe,
            onEdit: onEdit,
            onCollapse: onCollapse,
            onProbeChannel: onProbeChannel,
            onSortChain: onSortChain,
            catalog: catalog,
            onNeedCatalog: loadCatalog,
            selected: chosenMap,
            onSelect: onSelect,
            problem: problemOf(route),
          })
        }))
      }

      // Channels switched off globally do not sit in any chain, so no card can
      // show them. Without this list an auto-disabled channel is invisible and
      // one-way — the README promises it can come back.
      var offList = state !== null && state.options !== undefined && Array.isArray(state.options.disabledChannels)
        ? state.options.disabledChannels
        : []
      var globalOff = offList.length === 0 ? null : h('div', { className: 'mr-globaloff' },
        h('div', { className: 'mr-gt' }, '全局已禁用 · ' + offList.length + ' 条'),
        h('div', { className: 'mr-gd' }, '探针判死或手动关掉的通道。它们不在任何链里，启用即可恢复。'),
        h('div', { className: 'mr-gchips' }, offList.map(function (key) {
          return h('span', { className: 'mr-gchip', key: key },
            h('span', { className: 'mr-gkey' }, key),
            h(Button, {
              mini: true,
              variant: 'ghost',
              onClick: function () { return onEnableOne(key) },
            }, '启用'))
        })))

      // Cross-route tally: "where is the damage" answered before a single card
      // is read. A chip filters, and the effect above jumps to the first hit.
      var chip = function (kind, text, count, bad) {
        return h('button', {
          key: kind,
          type: 'button',
          className: 'mr-chip' + (bad === true ? ' mr-chip-bad' : '')
            + (focus === kind ? ' mr-chip-on' : ''),
          title: '只看' + text + '的路由',
          onClick: function () { setFocus(focus === kind ? null : kind) },
        }, h('b', null, String(count)), h('span', null, ' 条' + text))
      }
      var chipList = []
      if (tally.cooling > 0) chipList.push(chip('cooling', '冷却中', tally.cooling, false))
      if (tally.dead > 0) chipList.push(chip('dead', '含失效通道', tally.dead, true))
      if (tally.off > 0) chipList.push(chip('off', '含禁用通道', tally.off, false))
      if (tally.hidden > 0) chipList.push(chip('hidden', '在 picker 里隐藏', tally.hidden, false))
      if (tally.empty > 0) chipList.push(chip('empty', '空链', tally.empty, false))
      var problemStrip = chipList.length === 0 ? null : h('div', { className: 'mr-report' },
        h('span', { className: 'mr-report-t' },
          h(Icon, { name: 'alert', size: 13 }),
          h('span', null, '问题清单')),
        h('div', { className: 'mr-report-chips' }, chipList),
        focus !== null
          ? h('button', {
            type: 'button',
            className: 'mr-report-clear',
            title: '显示全部路由',
            onClick: function () { setFocus(null) },
          }, '清除筛选')
          : null)

      var dialogNode = null
      if (dlg !== null) {
        var target = byId[dlg.id]
        if (target !== undefined) {
          if (dlg.kind === 'publish') {
            dialogNode = h(PublishDialog, {
              route: target,
              onClose: closeDlg,
              onSave: function (list) {
                return onPublish(dlg.id, list).then(closeDlg)
              },
            })
          } else if (dlg.kind === 'policy' && dlg.key !== null) {
            dialogNode = h(PolicyDialog, {
              route: target,
              channelKey: dlg.key,
              onClose: closeDlg,
              onSave: function (patch) {
                return onPolicy(dlg.id, dlg.key, patch).then(closeDlg)
              },
            })
          } else if (dlg.kind === 'merge') {
            dialogNode = h(MergeDialog, {
              route: target,
              routes: routes,
              onClose: closeDlg,
              onSave: function (draft) {
                return onMerge(draft.from, draft.into, draft.mode).then(closeDlg)
              },
            })
          }
        }
      }

      // About the file, not about one route — so it sits outside the route map.
      if (snaps !== null || snapBusy === true) {
        dialogNode = h(RestoreDialog, {
          backups: snaps || [],
          busy: snapBusy,
          onClose: function () { setSnaps(null) },
          onRestore: onRestore,
        })
      }

      return h('div', { className: S.panel + (density === 'compact' ? ' mr-compact' : '') },
        h('div', {
          className: S.page,
          /*
           * A second way in for the same import: dragging a file onto the panel
           * goes through no dialog at all, so it still works where a file
           * picker does not open.
           */
          onDragOver: function (event) {
            if (!event.dataTransfer) return
            var types = event.dataTransfer.types
            if (types && Array.prototype.indexOf.call(types, 'Files') < 0) return
            event.preventDefault()
            event.dataTransfer.dropEffect = 'copy'
          },
          onDrop: onDropFile,
        },
          hero,
          formOpen
            ? h(NewRouteForm, {
              existing: byId,
              onSay: say,
              onSubmit: onSubmitRoute,
              onClose: function () { setFormOpen(false) },
            })
            : null,
          controls,
          problemStrip,
          bulkBar,
          body,
          globalOff),
        dialogNode,
        toast === null ? null : portal(h('div', {
          className: S.toast + (toast.bad ? ' mr-toast-bad' : ''),
          role: 'status',
        },
          h(Icon, { name: toast.bad ? 'alert' : 'ok', size: 14 }),
          h('span', null, toast.text))))
    }

    /* ================================================================== *
     * 侧栏图标
     * ================================================================== */

    /** Rail glyph: one line splitting into three — one model, many channels. */
    function RailIcon(props) {
      var size = props && typeof props.size === 'number' ? props.size : 16
      return h(Icon, { name: 'ladder', size: size, className: 'mr-rail-icon' })
    }

    /* ================================================================== *
     * 样式
     * ================================================================== */

    var CSS = [
      /* 令牌：全部来自宿主 --dsw-alias-*，每个都带字面回退。
         声明挂在 `.mr-panel` 和 `.mr-scrim` 两处：弹窗是 portal 到 body 的，
         不再是 .mr-panel 的后代，变量必须在自己那一层的根上再落一份 ——
         少一份就是卡片没背景、标题没颜色，看起来整块透明。 */
      '.mr-panel,.mr-scrim{',
      '--mr-accent:var(--dsw-alias-brand-primary,var(--dsw-alias-state-business-primary,#2563eb));',
      '--mr-accent-soft:var(--dsw-alias-brand-primary-soft,rgba(37,99,235,.12));',
      '--mr-good:var(--dsw-alias-state-success-primary,#15803d);',
      '--mr-warn:var(--dsw-alias-state-warning-primary,var(--dsw-alias-state-warn-primary,#b45309));',
      '--mr-warn-line:var(--dsw-alias-state-warning-primary,rgba(180,83,9,.38));',
      '--mr-warn-soft:rgba(214,158,46,.12);',
      '--mr-bad:var(--dsw-alias-state-error-primary,#b91c1c);',
      '--mr-fg:var(--dsw-alias-label-primary,#1f2328);',
      '--mr-fg1:var(--dsw-alias-label-primary,#1f2328);',
      '--mr-fg2:var(--dsw-alias-label-secondary,#5b616b);',
      '--mr-fg3:var(--dsw-alias-label-tertiary,#6b717b);',
      '--mr-line:var(--dsw-alias-border-l1,rgba(127,127,127,.22));',
      '--mr-line2:var(--dsw-alias-border-l2,rgba(127,127,127,.34));',
      '--mr-line3:var(--dsw-alias-border-l3,rgba(127,127,127,.55));',
      '--mr-surface:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.05));',
      '--mr-surface2:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.09));',
      '--mr-solid:var(--dsw-alias-bg-layer-3,#fbfbfc);',
      '--mr-bg1:var(--dsw-alias-bg-layer-3,#fbfbfc);',
      '--mr-bg2:var(--dsw-alias-bg-layer-2,#f4f5f7);',
      '--mr-hover:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1));',
      '--mr-danger-hover:var(--dsw-alias-interactive-bg-hover-danger,rgba(185,28,28,.08));',
      '--mr-on-accent:var(--dsw-alias-label-on-accent,#fff);',
      '--mr-radius:8px;',
      '--mr-radius-lg:12px;',
      '--mr-e1:0 1px 2px rgba(16,24,40,.06);',
      '--mr-e2:0 8px 20px rgba(16,24,40,.12);',
      '--mr-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,"PingFang SC","Microsoft YaHei",monospace;',
      '}',
      '.mr-panel{',
      'display:flex;flex-direction:column;box-sizing:border-box;',
      'height:100%;min-height:0;max-width:100%;overflow:auto;padding:16px 18px 56px;',
      'color:var(--mr-fg);font-size:13px;line-height:1.55;',
      'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;',
      '-webkit-font-smoothing:antialiased}',
      '@media (prefers-color-scheme:dark){',
      '.mr-panel,.mr-scrim{',
      '--mr-accent:var(--dsw-alias-brand-primary,var(--dsw-alias-state-business-primary,#60a5fa));',
      '--mr-accent-soft:var(--dsw-alias-brand-primary-soft,rgba(96,165,250,.16));',
      '--mr-good:var(--dsw-alias-state-success-primary,#4ade80);',
      '--mr-warn:var(--dsw-alias-state-warning-primary,var(--dsw-alias-state-warn-primary,#fbbf24));',
      '--mr-warn-line:var(--dsw-alias-state-warning-primary,rgba(251,191,36,.4));',
      '--mr-warn-soft:rgba(251,191,36,.12);',
      '--mr-bad:var(--dsw-alias-state-error-primary,#f87171);',
      '--mr-fg:var(--dsw-alias-label-primary,#e8e8e8);',
      '--mr-fg1:var(--dsw-alias-label-primary,#e8e8e8);',
      '--mr-fg2:var(--dsw-alias-label-secondary,#a3a9b3);',
      '--mr-fg3:var(--dsw-alias-label-tertiary,#9aa1ab);',
      '--mr-surface:var(--dsw-alias-bg-layer-1,rgba(255,255,255,.04));',
      '--mr-surface2:var(--dsw-alias-bg-layer-2,rgba(255,255,255,.08));',
      '--mr-solid:var(--dsw-alias-bg-layer-3,#1b1e22);',
      '--mr-bg1:var(--dsw-alias-bg-layer-3,#1b1e22);',
      '--mr-bg2:var(--dsw-alias-bg-layer-2,#22262c);',
      '--mr-hover:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08));',
      '--mr-danger-hover:var(--dsw-alias-interactive-bg-hover-danger,rgba(248,113,113,.12));',
      '--mr-e1:0 1px 2px rgba(0,0,0,.45);',
      '--mr-e2:0 10px 24px rgba(0,0,0,.5);',
      '}',
      '}',
      '.mr-panel *{box-sizing:border-box}',
      '.mr-scrim *{box-sizing:border-box}',
      '.mr-page{display:flex;flex-direction:column;gap:14px;min-width:0;container:page / inline-size}',
      '.mr-spacer{flex:1 1 auto;min-width:8px}',
      '.mr-ico{display:block;flex:none}',
      '.mr-mono{font-family:var(--mr-mono)}',

      /* ── hero：34px 图标 mark + 17px 标题 + 12px 副标题 + 三个数字块 ── */
      '.mr-hero{display:flex;align-items:flex-start;gap:12px 16px;flex-wrap:wrap}',
      '.mr-mark{width:34px;height:34px;flex:none;display:flex;align-items:center;justify-content:center;',
      'border-radius:10px;border:1px solid var(--mr-line);background:var(--mr-surface2);color:var(--mr-accent)}',
      '.mr-hero-text{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 200px}',
      '.mr-title{font-size:17px;font-weight:650;line-height:1.3;letter-spacing:.01em}',
      '.mr-sub{font-size:12px;line-height:1.5;color:var(--mr-fg2);overflow-wrap:anywhere}',
      '.mr-stats{display:flex;gap:8px;flex:none}',
      '.mr-stat{display:flex;flex-direction:column;gap:1px;min-width:62px;padding:6px 10px;',
      'border-radius:var(--mr-radius);border:1px solid var(--mr-line);background:var(--mr-surface)}',
      '.mr-stat b{font-size:16px;font-weight:700;line-height:1.25;font-variant-numeric:tabular-nums}',
      '.mr-stat span{font-size:10.5px;line-height:1.4;color:var(--mr-fg2);white-space:nowrap}',
      '.mr-hero-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-left:auto}',

      /* ── 控制区：唯一一张 surface 卡，12px 圆角、无阴影、无边框 ── */
      '.mr-controls{display:flex;flex-direction:column;border-radius:var(--mr-radius-lg);',
      'background:var(--mr-surface);overflow:hidden}',
      '.mr-cgroup{display:flex;flex-direction:column;gap:8px;padding:12px 14px}',
      '.mr-cgroup+.mr-cgroup{border-top:1px solid var(--mr-line)}',
      '.mr-ctitle{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}',
      '.mr-ctitle b{font-size:12px;font-weight:650;letter-spacing:.02em}',
      '.mr-ctitle span{font-size:11.5px;line-height:1.5;color:var(--mr-fg2);min-width:0;overflow-wrap:anywhere}',
      '.mr-crow{display:flex;align-items:center;gap:8px 12px;flex-wrap:wrap}',

      /* ── 控件 ── */
      '.mr-seg{display:inline-flex;padding:2px;gap:2px;border:1px solid var(--mr-line2);',
      'border-radius:var(--mr-radius);background:var(--mr-surface2);max-width:100%}',
      '.mr-segbtn{cursor:pointer;border:0;border-radius:calc(var(--mr-radius) - 3px);background:transparent;',
      'font:inherit;font-size:12px;line-height:1.5;padding:3px 11px;color:var(--mr-fg2);white-space:nowrap;',
      'transition:background-color .12s ease,color .12s ease}',
      '.mr-segbtn:hover{background:var(--mr-hover);color:var(--mr-fg)}',
      '.mr-segbtn.mr-on{background:var(--mr-solid);color:var(--mr-accent);font-weight:600;',
      'box-shadow:inset 0 0 0 1px var(--mr-accent)}',
      '.mr-chk{display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-size:12px;',
      'color:var(--mr-fg2);padding:2px 6px;border-radius:var(--mr-radius);',
      'transition:background-color .12s ease,color .12s ease}',
      '.mr-chk:hover{background:var(--mr-hover);color:var(--mr-fg)}',
      '.mr-chk input{cursor:pointer;margin:0;accent-color:var(--mr-accent)}',
      '.mr-search{font:inherit;font-size:12px;line-height:1.5;padding:4px 9px;min-width:0;flex:0 1 190px;',
      'max-width:100%;border:1px solid var(--mr-line2);border-radius:var(--mr-radius);',
      'background:var(--mr-solid);color:var(--mr-fg);',
      'transition:border-color .12s ease,box-shadow .12s ease}',
      '.mr-search::placeholder{color:var(--mr-fg3)}',

      /* ── 按钮三级：主 / 次 / ghost；删除是危险 ghost ── */
      '.mr-btn{cursor:pointer;font:inherit;font-size:12px;line-height:1.5;padding:5px 12px;white-space:nowrap;',
      'border:1px solid var(--mr-line2);border-radius:var(--mr-radius);',
      'background:var(--mr-surface2);color:var(--mr-fg);',
      'transition:background-color .12s ease,border-color .12s ease,transform .06s ease}',
      '.mr-btn:hover:not(:disabled){background:var(--mr-hover);border-color:var(--mr-line3)}',
      '.mr-btn:active:not(:disabled){transform:translateY(1px)}',
      '.mr-btn:disabled{opacity:.5;cursor:not-allowed}',
      '.mr-btn-mini{padding:2px 9px;font-size:11px}',
      '.mr-btn-primary{background:var(--mr-accent);border-color:var(--mr-accent);color:var(--mr-on-accent);font-weight:600}',
      '.mr-btn-primary:hover:not(:disabled){background:var(--mr-accent);border-color:var(--mr-accent);filter:brightness(1.08)}',
      '.mr-btn-ghost{background:transparent;border-color:transparent;color:var(--mr-fg2)}',
      '.mr-btn-ghost:hover:not(:disabled){background:var(--mr-hover);border-color:var(--mr-line);color:var(--mr-fg)}',
      '.mr-btn-danger{color:var(--mr-bad)}',
      '.mr-btn-danger:hover:not(:disabled){background:var(--mr-danger-hover);border-color:var(--mr-bad);color:var(--mr-bad)}',
      '.mr-btn:focus-visible,.mr-segbtn:focus-visible,.mr-search:focus-visible,',
      '.mr-input:focus-visible,.mr-textarea:focus-visible,.mr-ch:focus-visible{',
      'outline:2px solid var(--mr-accent);outline-offset:1px}',

      /* ── 状态药丸：统一组件，色相之外还有形状和文字 ── */
      '.mr-pill{display:inline-flex;align-items:center;gap:5px;max-width:100%;padding:1px 8px;',
      'border-radius:999px;border:1px solid var(--mr-line2);background:var(--mr-surface2);',
      'color:var(--mr-fg2);font-size:11px;line-height:1.65;white-space:nowrap}',
      '.mr-pill-txt{min-width:0;overflow:hidden;text-overflow:ellipsis}',
      '.mr-pill-dot{width:6px;height:6px;flex:none;border-radius:50%;background:currentColor}',
      '.mr-pill-good{color:var(--mr-good);border-color:var(--mr-good);background:rgba(21,128,61,.1);',
      'background:color-mix(in srgb,var(--mr-good) 12%,transparent)}',
      '.mr-pill-good .mr-pill-dot{background:var(--mr-good)}',
      '.mr-pill-accent{color:var(--mr-accent);border-color:var(--mr-accent);background:rgba(37,99,235,.1);',
      'background:color-mix(in srgb,var(--mr-accent) 12%,transparent)}',
      '.mr-pill-accent .mr-pill-dot{background:var(--mr-accent);box-shadow:0 0 0 2px rgba(37,99,235,.25);',
      'box-shadow:0 0 0 2px color-mix(in srgb,var(--mr-accent) 25%,transparent)}',
      '.mr-pill-warn{color:var(--mr-warn);border-color:var(--mr-warn);background:rgba(180,83,9,.1);',
      'background:color-mix(in srgb,var(--mr-warn) 12%,transparent)}',
      '.mr-pill-warn .mr-pill-dot{background:transparent;box-shadow:inset 0 0 0 1.5px var(--mr-warn)}',
      '.mr-pill-bad{color:var(--mr-bad);border-color:var(--mr-bad);background:rgba(185,28,28,.1);',
      'background:color-mix(in srgb,var(--mr-bad) 12%,transparent)}',
      '.mr-pill-bad .mr-pill-dot{border-radius:1px;transform:rotate(45deg);background:var(--mr-bad)}',
      '.mr-pill-muted .mr-pill-dot{width:6px;height:2px;border-radius:1px;background:var(--mr-fg3)}',

      /* ── 路由卡：surface + 1px 边框 + e1，hover 才升 e2 ── */
      '.mr-routes{display:flex;flex-direction:column;gap:10px}',
      '.mr-route{display:flex;flex-direction:column;gap:8px;padding:12px 13px 13px;',
      'border-radius:var(--mr-radius-lg);border:1px solid var(--mr-line);background:var(--mr-surface);',
      'box-shadow:var(--mr-e1);container:route / inline-size;',
      'transition:border-color .16s ease,box-shadow .16s ease}',
      '.mr-route:hover{border-color:var(--mr-line2);box-shadow:var(--mr-e2)}',
      '.mr-rhead{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.mr-chev{flex:none;width:18px;height:18px;padding:0;display:grid;place-items:center;',
      'font-size:10px;line-height:1;color:var(--mr-fg2);background:var(--mr-bg2);',
      'border:1px solid var(--mr-line);border-radius:5px;cursor:pointer}',
      '.mr-chev:hover{color:var(--mr-accent);border-color:var(--mr-line3)}',
      '.mr-chev:focus-visible{outline:2px solid var(--mr-accent);outline-offset:1px}',
      '.mr-folded{gap:6px}',
      '.mr-stat-btn{font:inherit;text-align:left;cursor:pointer;color:inherit;',
      'transition:border-color .14s ease,background-color .14s ease}',
      '.mr-stat-btn:hover:enabled{border-color:var(--mr-accent);background:var(--mr-accent-soft)}',
      '.mr-stat-btn:disabled{cursor:default}',
      '.mr-stat-bad b{color:var(--mr-bad)}',
      '.mr-stat-bad span{color:var(--mr-bad)}',
      '.mr-interval{flex:none;width:auto;min-width:96px}',
      '.mr-id{font-family:var(--mr-mono);font-size:13px;font-weight:650;letter-spacing:.01em;',
      'min-width:0;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.mr-ractions{display:flex;align-items:center;gap:4px;margin-left:auto;flex:none}',
      '.mr-rmeta{display:flex;align-items:center;gap:6px 8px;flex-wrap:wrap}',
      '.mr-meta-txt{font-size:11.5px;line-height:1.6;color:var(--mr-fg2);min-width:0;overflow-wrap:anywhere}',
      '.mr-foot{border-top:1px dashed var(--mr-line);padding-top:8px;font-size:11.5px;color:var(--mr-fg3)}',

      /* ── 链行：22px | minmax(0,1fr) | auto，序号圆点兼拖拽把手，左侧贯穿竖线 ── */
      '.mr-chain{position:relative;list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:2px}',
      '.mr-chain::before{content:"";position:absolute;left:11px;top:0;bottom:0;width:1px;',
      'background:var(--mr-line2);pointer-events:none}',
      '.mr-ch{position:relative;display:grid;',
      'grid-template-columns:22px 14px minmax(120px,1fr) minmax(0,auto) auto;',
      'grid-template-areas:"idx pick key state acts";',
      'align-items:center;gap:0 10px;padding:5px 8px 5px 0;border-radius:var(--mr-radius);',
      'border:1px solid transparent;background:transparent;',
      'transition:background-color .12s ease,border-color .12s ease}',
      '.mr-ch:hover{background:var(--mr-hover)}',
      '.mr-idx{position:relative;z-index:1;width:22px;height:22px;display:flex;align-items:center;',
      'justify-content:center;border-radius:50%;border:1px solid var(--mr-line3);',
      'background:var(--mr-surface),var(--mr-solid);color:var(--mr-fg2);',
      'font-size:10.5px;font-weight:650;font-variant-numeric:tabular-nums;cursor:grab;user-select:none}',
      '.mr-ch:active .mr-idx{cursor:grabbing}',
      '.mr-ch.mr-cool .mr-idx{border-style:dashed;border-color:var(--mr-warn);color:var(--mr-warn)}',
      '.mr-ch.mr-dead .mr-idx{border-color:var(--mr-bad);color:var(--mr-bad);font-weight:700}',
      '.mr-ch.mr-pref .mr-idx{border-color:var(--mr-good);color:var(--mr-good)}',
      '.mr-ch:first-child .mr-idx{border-color:var(--mr-accent);color:var(--mr-accent)}',
      '.mr-ch.mr-drag{opacity:.45}',
      '.mr-ch.mr-over{border-color:var(--mr-accent);box-shadow:inset 0 0 0 1px var(--mr-accent)}',
      '.mr-chmain{grid-area:key;display:flex;align-items:baseline;gap:2px 8px;flex-wrap:wrap;min-width:0}',
      '.mr-chstate{grid-area:state;display:flex;align-items:center;justify-content:flex-end;gap:6px;min-width:0;justify-self:end}',
      '.mr-chacts{grid-area:acts;position:relative;display:flex;align-items:center;justify-content:flex-end;gap:2px;flex-wrap:wrap}',
      // Two controls per row instead of five: the toggle stays reachable and
      // everything else hides behind the menu.
      '.mr-more{appearance:none;border:1px solid transparent;border-radius:6px;background:transparent;',
      '  color:var(--mr-fg3);font:inherit;font-size:15px;line-height:1;letter-spacing:1px;padding:2px 5px;cursor:pointer;',
      '  transition:background .12s,border-color .12s,color .12s}',
      '.mr-more:hover{border-color:var(--mr-line);background:var(--mr-surface);color:var(--mr-fg)}',
      '.mr-more-on{border-color:var(--mr-accent);background:var(--mr-accent-soft);color:var(--mr-accent)}',
      '.mr-menu{position:absolute;right:0;top:calc(100% + 5px);z-index:30;display:flex;flex-direction:column;',
      '  min-width:142px;padding:5px;border:1px solid var(--mr-line2);border-radius:8px;',
      '  background:var(--mr-solid);box-shadow:0 14px 30px -12px rgba(0,0,0,.3);isolation:isolate}',
      '.mr-mitem{appearance:none;border:0;border-radius:5px;background:transparent;color:var(--mr-fg);',
      '  font:inherit;font-size:12.5px;line-height:1.3;text-align:left;padding:6px 8px;cursor:pointer;',
      '  white-space:nowrap}',
      '.mr-mitem:hover:enabled{background:var(--mr-accent-soft);color:var(--mr-accent)}',
      '.mr-mitem:disabled{color:var(--mr-fg3);cursor:default;opacity:.55}',
      '.mr-mitem-danger{color:var(--mr-bad)}',
      '.mr-mitem-danger:hover:enabled{background:rgba(185,28,28,.12);color:var(--mr-bad)}',
      // Problem strip: one line above the list, click to narrow.
      '.mr-report{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:7px 11px;',
      '  border:1px solid var(--mr-line);border-radius:9px;background:var(--mr-surface)}',
      '.mr-report-t{display:inline-flex;align-items:center;gap:5px;color:var(--mr-fg3);font-size:12px;',
      '  font-weight:600;letter-spacing:.02em;white-space:nowrap}',
      '.mr-report-chips{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}',
      // 问题筹码是 `.mr-chip` 的第二个用途，必须挂 `.mr-report` 前缀：
      // 档位筹码也用它，两条无前缀规则会互相覆盖，最后一条赢。
      '.mr-report .mr-chip{appearance:none;border:1px solid var(--mr-line);border-radius:999px;background:transparent;',
      '  color:var(--mr-fg);font:inherit;font-size:12px;line-height:1;padding:4px 9px;cursor:pointer;',
      '  display:inline-flex;align-items:baseline;gap:3px;max-width:100%;white-space:nowrap}',
      '.mr-report .mr-chip b{font-weight:650;font-variant-numeric:tabular-nums}',
      '.mr-report .mr-chip:hover{border-color:var(--mr-accent);color:var(--mr-accent)}',
      '.mr-report .mr-chip-on{border-color:var(--mr-accent);background:var(--mr-accent-soft);color:var(--mr-accent);font-weight:600}',
      '.mr-report .mr-chip-bad{border-color:rgba(185,28,28,.42);color:var(--mr-bad)}',
      '.mr-report .mr-chip-bad.mr-chip-on{background:rgba(185,28,28,.12);border-color:var(--mr-bad)}',
      '.mr-report-clear{appearance:none;border:0;background:transparent;color:var(--mr-fg3);font:inherit;margin-left:auto;',
      '  font-size:12px;padding:3px 4px;cursor:pointer;text-decoration:underline;text-underline-offset:3px}',
      '.mr-report-clear:hover{color:var(--mr-accent)}',
      /* 键名一行截断，绝不逐字换行：窄宽下 overflow-wrap:anywhere 会把 key 拆成字母塔 */
      '.mr-key{font-family:var(--mr-mono);font-size:12.5px;line-height:1.5;min-width:0;max-width:100%;',
      'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--mr-fg)}',
      '.mr-ch:first-child .mr-key{font-weight:600}',
      '.mr-ch.mr-cool .mr-key{color:var(--mr-fg2)}',
      '.mr-eff{font-size:11px;line-height:1.5;color:var(--mr-fg2);min-width:0;overflow-wrap:anywhere}',
      '.mr-ch.mr-off{opacity:.66}',
      '.mr-ch.mr-off .mr-key{text-decoration:line-through}',
      '.mr-ch.mr-off .mr-idx{border-style:dashed}',
      '.mr-addch{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:4px 8px 6px 0}',
      '.mr-addch .mr-addsel{flex:1 1 200px;min-width:0;max-width:100%}',

      /* ── 空态 / 骨架 / 错误态 ── */
      '.mr-empty{display:flex;flex-direction:column;align-items:center;gap:6px;padding:28px 16px;',
      'text-align:center;border-radius:var(--mr-radius-lg);border:1px dashed var(--mr-line2);',
      'background:var(--mr-surface)}',
      '.mr-empty-ico{width:34px;height:34px;display:flex;align-items:center;justify-content:center;',
      'border-radius:10px;border:1px solid var(--mr-line);background:var(--mr-surface2);color:var(--mr-fg2)}',
      '.mr-empty-t{font-size:13.5px;font-weight:650;line-height:1.4}',
      '.mr-empty-d{font-size:12px;line-height:1.6;color:var(--mr-fg2);max-width:46ch;margin-bottom:4px}',
      '.mr-skel{display:flex;flex-direction:column;gap:8px;padding:12px 13px;',
      'border-radius:var(--mr-radius-lg);border:1px solid var(--mr-line);background:var(--mr-surface)}',
      '.mr-skel i{display:block;height:10px;border-radius:6px;',
      'background:linear-gradient(90deg,var(--mr-surface2),var(--mr-hover),var(--mr-surface2));',
      'background-size:200% 100%;animation:mr-shimmer 1.4s ease-in-out infinite}',
      '.mr-skel .mr-skel-short{width:46%}',
      '@keyframes mr-shimmer{0%{background-position:200% 0}100%{background-position:-200% 0}}',
      '.mr-err{display:flex;flex-direction:column;gap:8px;padding:14px 16px;',
      'border-radius:var(--mr-radius-lg);border:1px solid var(--mr-bad);background:var(--mr-danger-hover)}',
      '.mr-err-head{display:flex;align-items:center;gap:8px;font-size:13px;font-weight:650;color:var(--mr-bad)}',
      '.mr-err-body{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;color:var(--mr-fg2)}',
      '.mr-code{font-family:var(--mr-mono);font-size:11px;padding:1px 7px;border-radius:6px;',
      'border:1px solid var(--mr-bad);color:var(--mr-bad);background:var(--mr-solid)}',
      '.mr-err-actions{display:flex;gap:8px}',

      /* ── Toast：fixed 右下角，不顶开页面；同样 portal 到 body，否则会被设置弹窗裁掉 ── */
      /* 紧凑密度：只收紧留白，不动字号（字号再小就看不清了） */
      '.mr-compact .mr-routes{gap:7px}',
      '.mr-compact .mr-route{padding:9px 11px 10px;gap:6px}',
      '.mr-compact .mr-ch{padding:3px 8px 3px 0}',
      '.mr-compact .mr-cgroup{padding:9px 12px;gap:6px}',
      '.mr-compact .mr-foot{padding-top:6px}',
      '.mr-toast{position:fixed;right:16px;bottom:16px;z-index:1400;display:flex;align-items:flex-start;gap:8px;',
      'max-width:min(420px,calc(100vw - 32px));padding:9px 12px;border-radius:10px;',
      'border:1px solid var(--mr-line2);background:var(--mr-solid);box-shadow:var(--mr-e2);',
      'color:var(--mr-fg);font-size:12px;line-height:1.5}',
      '.mr-toast-bad{border-color:var(--mr-bad);color:var(--mr-bad)}',

      /* ── 新建路由表单 ── */
      '.mr-form{display:flex;flex-direction:column;gap:10px;margin:0;padding:12px 14px 13px;',
      'border-radius:var(--mr-radius-lg);border:1px solid var(--mr-line);background:var(--mr-surface);',
      'box-shadow:var(--mr-e1)}',
      '.mr-formhead{display:flex;align-items:center;gap:8px;padding-bottom:9px;border-bottom:1px solid var(--mr-line)}',
      '.mr-formtitle{font-size:12.5px;font-weight:650;letter-spacing:.02em}',
      '.mr-formrow{display:flex;align-items:center;gap:8px 10px;flex-wrap:wrap}',
      '.mr-form>.mr-formrow:last-child{border-top:1px dashed var(--mr-line);padding-top:10px}',
      '.mr-field{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1 1 190px}',
      '.mr-flabel{font-size:11px;letter-spacing:.02em;color:var(--mr-fg2);white-space:nowrap}',
      '.mr-input,.mr-textarea{font:inherit;font-size:12px;line-height:1.5;padding:5px 9px;',
      'border-radius:var(--mr-radius);border:1px solid var(--mr-line2);',
      'background:var(--mr-solid);color:var(--mr-fg);',
      'min-width:0;max-width:100%;transition:border-color .12s ease,box-shadow .12s ease}',
      '.mr-input{flex:0 1 220px}',
      '.mr-field .mr-input{width:100%;flex:1 1 auto}',
      '.mr-textarea{width:100%;resize:vertical;min-height:76px;line-height:1.6;',
      'font-family:var(--mr-mono);font-size:11.5px}',
      '.mr-input:focus,.mr-textarea:focus{outline:none;border-color:var(--mr-accent);',
      'box-shadow:0 0 0 2px var(--dsw-alias-interactive-bg-hover,rgba(37,99,235,.18))}',

      '.mr-rail-icon{display:block;flex:none}',
      '.mr-panel::-webkit-scrollbar{width:10px;height:10px}',
      '.mr-panel::-webkit-scrollbar-thumb{border:2px solid transparent;border-radius:999px;',
      'background:var(--dsw-alias-scrollbar-bg-l2,rgba(127,127,127,.3));background-clip:content-box}',
      '.mr-panel::-webkit-scrollbar-thumb:hover{',
      'background:var(--dsw-alias-scrollbar-hover-l2,rgba(127,127,127,.46));background-clip:content-box}',

      /* ── 窄宽：容器查询优先（面板窄不窄，看的是面板本身，不是视口） ── */
      /* 面板级窄宽：量的是 .mr-page，不是视口（设置弹窗在 1920 屏上也只有 ~500px） */
      '@container page (max-width:560px){',
      '.mr-hero{gap:10px}',
      '.mr-stats{order:3;flex:1 1 100%}',
      '.mr-stat{flex:1 1 0;min-width:0}',
      '.mr-hero-actions{order:4;margin-left:0;flex:1 1 100%}',
      '.mr-hero-actions .mr-btn{flex:1 1 auto}',
      '.mr-crow{align-items:flex-start}',
      '.mr-search{flex:1 1 100%}',
      '.mr-ractions{margin-left:0;flex:1 1 100%}',
      '}',
      /* 卡片级窄宽：量的是 .mr-route，链行在这里改成两行，键名独占一行 */
      '@container route (max-width:520px){',
      '.mr-ch{grid-template-columns:22px 14px minmax(0,1fr) auto;',
      'grid-template-areas:"idx pick key key" "idx pick state acts";row-gap:4px;padding:6px 8px 6px 0}',
      '.mr-idx{grid-area:idx;align-self:start;margin-top:2px}',
      '.mr-pick{grid-area:pick;align-self:start;margin-top:5px}',
      '.mr-chstate{grid-area:state;justify-self:start;justify-content:flex-start;flex-wrap:wrap;row-gap:3px}',
      '.mr-eff{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}',
      '}',

      /* 元行里的「对外档位」是个按钮：看起来像 pill，点开是编辑器。 */
      '.mr-metabtn{display:inline-flex;align-items:center;gap:5px;max-width:100%;padding:1px 8px;',
      'border:1px solid var(--mr-line);border-radius:999px;background:transparent;color:var(--mr-fg3);',
      'font:inherit;font-size:11.5px;line-height:1.7;cursor:pointer;transition:border-color .15s,color .15s,background .15s}',
      '.mr-metabtn:hover{border-color:var(--mr-accent);color:var(--mr-fg1);background:var(--mr-accent-soft)}',
      '.mr-metabtn:focus-visible{outline:2px solid var(--mr-accent);outline-offset:1px}',
      '.mr-metabtn-ico{font-style:normal;font-size:10px;opacity:.65}',

      /* 通道行上的「档位设定」标记。 */
      '.mr-polmark{flex:none;padding:0 6px;border-radius:6px;font-size:10.5px;line-height:1.7;',
      'background:var(--mr-accent-soft);color:var(--mr-accent);white-space:nowrap}',

      /* 弹窗：一个 scrim + 一张卡，卡片自己滚动，头部和底部不动。 */
      /* 1300 是宿主弹窗层（1100–1250）之上、宿主调试浮层（10000+）之下的一档；
         这个 scrim 是 portal 到 body 的，所以只在 body 那一层参与比较。 */
      '.mr-scrim{position:fixed;inset:0;z-index:1300;display:flex;align-items:center;justify-content:center;',
      'padding:24px;background:rgba(8,10,14,.42);backdrop-filter:blur(2px);animation:mr-fade .12s ease-out;',
      /* 这一层是弹窗的根：它已经不在 .mr-panel 里，字色、字号、字体都得自己立一份，
         否则继承到的是宿主页面的正文色（浅底浅字 = 看不清）。 */
      'color:var(--mr-fg);font-size:13px;line-height:1.55;',
      'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;',
      '-webkit-font-smoothing:antialiased}',
      '.mr-modal{isolation:isolate;display:flex;flex-direction:column;width:min(560px,100%);max-height:min(78vh,720px);',
      'border:1px solid var(--mr-line);border-radius:14px;background:var(--mr-bg1);',
      'box-shadow:0 18px 48px rgba(0,0,0,.28);overflow:hidden;animation:mr-rise .16s ease-out}',
      '.mr-modalhead{display:flex;align-items:center;gap:10px;padding:14px 16px 10px;border-bottom:1px solid var(--mr-line)}',
      '.mr-modaltitle{flex:1 1 auto;min-width:0;font-size:13px;font-weight:600;color:var(--mr-fg1);',
      'overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.mr-x{flex:none;width:26px;height:26px;display:flex;align-items:center;justify-content:center;',
      'border:1px solid transparent;border-radius:8px;background:transparent;color:var(--mr-fg3);',
      'font-size:16px;line-height:1;cursor:pointer}',
      '.mr-x:hover{border-color:var(--mr-line);color:var(--mr-fg1);background:var(--mr-bg2)}',
      '.mr-modalbody{flex:1 1 auto;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:10px;padding:14px 16px}',
      '.mr-modalfoot{flex:none;padding:10px 16px 14px;border-top:1px solid var(--mr-line);background:var(--mr-bg2)}',
      '.mr-footrow{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.mr-hint{font-size:11.5px;line-height:1.6;color:var(--mr-fg3)}',

      /* 快照列表：一行一份 routes.json 副本，标签说明它是谁留下的。 */
      '.mr-snaplist{display:flex;flex-direction:column;gap:6px}',
      '.mr-snaprow{display:flex;align-items:center;gap:10px;padding:7px 10px;border:1px solid var(--mr-line);',
      'border-radius:9px;background:var(--mr-bg2);font-size:12px}',
      '.mr-snaptag{flex:none;min-width:40px;padding:1px 7px;border-radius:999px;border:1px solid var(--mr-line);',
      'color:var(--mr-fg2);font-size:11px;line-height:1.6;text-align:center}',
      '.mr-snapat{flex:none;color:var(--mr-fg1);font-variant-numeric:tabular-nums}',
      '.mr-snapsz{flex:none;color:var(--mr-fg3);font-variant-numeric:tabular-nums}',
      '.mr-pick{grid-area:pick;margin:0;flex:0 0 auto;width:13px;height:13px;accent-color:var(--mr-accent);cursor:pointer}',
      '.mr-bulk{position:sticky;top:0;z-index:6;display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 12px;',
      '  border:1px solid var(--mr-line2);background:var(--mr-accent-soft);border-radius:10px}',
      '.mr-bulk-n{font-size:12px;font-weight:600;color:var(--mr-fg)}',
      '.mr-globaloff{display:flex;flex-direction:column;gap:6px;padding:10px 12px;',
      '  border:1px solid var(--mr-line);border-radius:10px;background:var(--mr-surface)}',
      '.mr-gt{font-size:12px;font-weight:600;color:var(--mr-fg2)}',
      '.mr-gd{font-size:11px;color:var(--mr-fg3)}',
      '.mr-gchips{display:flex;flex-wrap:wrap;gap:6px}',
      '.mr-gchip{display:inline-flex;align-items:center;gap:6px;padding:2px 4px 2px 8px;',
      '  border:1px solid var(--mr-line);border-radius:999px;background:var(--mr-bg1)}',
      '.mr-gkey{font-size:11px;color:var(--mr-fg2);font-family:var(--mr-mono);min-width:0;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.mr-warnbox{padding:10px 12px;border:1px solid var(--mr-warn-line,var(--mr-line));border-radius:10px;',
      'background:var(--mr-warn-soft,rgba(214,158,46,.1));color:var(--mr-fg2);font-size:12px;line-height:1.6}',

      /* 档位筹码：点一下切换，数字是「有几条通道接受这一档」。 */
      '.mr-chiprow{display:flex;flex-wrap:wrap;gap:7px}',
      '.mr-chip{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;',
      'border:1px solid var(--mr-line);background:var(--mr-bg2);color:var(--mr-fg2);',
      'font:inherit;font-size:12px;line-height:1.5;cursor:pointer;transition:all .14s}',
      '.mr-chip:hover{border-color:var(--mr-accent);color:var(--mr-fg1)}',
      '.mr-chip:focus-visible{outline:2px solid var(--mr-accent);outline-offset:1px}',
      '.mr-chip-on{border-color:var(--mr-accent);background:var(--mr-accent-soft);color:var(--mr-accent);font-weight:600}',
      '.mr-chipn{font-style:normal;font-size:10px;opacity:.6;font-variant-numeric:tabular-nums}',

      /* 别名表：一行 = 对外名字 → 通道自己的档位名。 */
      '.mr-aliasbox{display:flex;flex-direction:column;gap:6px;flex:1 1 auto;min-width:0}',
      '.mr-aliasrow{display:flex;align-items:center;gap:6px;min-width:0}',
      '.mr-aliasrow .mr-input{flex:1 1 0;min-width:0}',
      '.mr-arrow{flex:none;color:var(--mr-fg3);font-size:11px}',
      /* 入场只做「亮一点、抬一点」，不是从 0 开始淡入：
         动画一旦被环境暂停/不推进（无头渲染、窗口在后台、宿主的 motion 开关），
         从 0 开始的淡入就等于把弹窗永久留在透明状态。保留可读的起始值更安全。 */
      '@keyframes mr-fade{from{opacity:.35}to{opacity:1}}',
      '@keyframes mr-rise{from{opacity:.55;transform:translateY(4px) scale(.995)}to{opacity:1;transform:none}}',
      '@media (max-width:560px){',
      '.mr-panel{padding:12px 12px 48px}',
      '.mr-scrim{padding:12px}',
      '.mr-modal{max-height:86vh}',
      '}',
      '@media (prefers-reduced-motion:reduce){',
      '.mr-panel *,.mr-scrim *{transition:none;animation:none}',
      '}',
    ].join('')

    /* 一次性注入：重载时先摘掉旧节点，避免样式越叠越多。 */
    if (typeof document !== 'undefined') {
      try {
        var stale = document.querySelector('style[data-plugin="dsh-joint-model-picker"]')
        if (stale !== null && stale.parentNode) stale.parentNode.removeChild(stale)
        var style = document.createElement('style')
        style.setAttribute('data-plugin', 'dsh-joint-model-picker')
        style.textContent = CSS
        document.head.appendChild(style)
      } catch (err) {
        // 无 document（离线探针）或 head 不可写：样式缺失不影响功能
      }
    }

    /* ================================================================== *
     * 槽位
     * ================================================================== */

    var inject = ['slots']

    /**
     * The optional sidebar seat.
     *
     * The panel's home is the Settings dialog (`settings.section`). The sidebar
     * icon is a convenience the person switches on from inside the panel, so
     * the seat has to be mountable and removable at runtime instead of being
     * decided once at module load.
     */
    var sidebarSeat = { ctx: null, dispose: null }

    function mountSidebarSeat() {
      var ctx = sidebarSeat.ctx
      if (sidebarSeat.dispose !== null || !ctx) return
      sidebarSeat.dispose = ctx.slots.inject('main', function () {
        return ctx.slots.inject('sidebar.panellist', function () {
          var disposeMain = ctx.slots.register({ name: 'main', key: PANEL_ID }, RouterPanel)
          var disposeIcon
          try {
            disposeIcon = ctx.slots.register({
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 42,
              label: function () { return '联合模型选择器' },
            }, RailIcon)
          } catch (err) {
            disposeMain()
            throw err
          }
          return function () {
            if (disposeIcon) disposeIcon()
            disposeMain()
          }
        })
      })
    }

    function unmountSidebarSeat() {
      if (sidebarSeat.dispose === null) return
      try { sidebarSeat.dispose() } catch (err) { /* already disposed */ }
      sidebarSeat.dispose = null
    }

    function setSidebarSeat(enabled) {
      if (enabled) mountSidebarSeat()
      else unmountSidebarSeat()
    }

    function warnClient(ctx, message) {
      try {
        if (ctx && typeof ctx.logger === 'function') {
          var log = ctx.logger(PANEL_ID)
          if (log && typeof log.warn === 'function') {
            log.warn(message)
            return
          }
        }
      } catch (err) {
        // 落到 console
      }
      try { console.warn('[joint-model-picker] ' + message) } catch (err) { /* 无 console */ }
    }

    function apply(ctx) {
      if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function') {
        warnClient(ctx, 'slots service is missing; the panel stays unmounted')
        return
      }

      sidebarSeat.ctx = ctx

      // 主入口：设置 → 联合模型选择器。常驻，不受侧栏开关影响。
      ctx.slots.inject('settings.section', function () {
        return ctx.slots.register({
          name: 'settings.section',
          id: PANEL_ID,
          order: 60,
          label: function () { return '联合模型选择器' },
        }, RouterPanel)
      })

      // 侧栏入口是可选装饰：读一次路由表，只有显式打开时才挂载。
      api('/api/state').then(function (data) {
        if (data && data.options && data.options.showInSidebar === true) mountSidebarSeat()
        else unmountSidebarSeat()
      }).catch(function () { /* 读不到就按默认（不占侧栏）处理 */ })
    }

    return {
      inject: inject,
      apply: apply,
      __internals: {
        reorder: reorder,
        effortLabel: effortLabel,
        pickerModeOf: pickerModeOf,
        pickerHint: pickerHint,
        sortRoutes: sortRoutes,
        filterRoutes: filterRoutes,
        counts: counts,
        unionEfforts: unionEfforts,
        effortSupport: effortSupport,
        PublishDialog: PublishDialog,
        PolicyDialog: PolicyDialog,
        MergeDialog: MergeDialog,
        RestoreDialog: RestoreDialog,
        RouterPanel: RouterPanel,
        CSS: CSS,
        apiBase: API_BASE,
        panelId: PANEL_ID,
      },
    }
  },
})
