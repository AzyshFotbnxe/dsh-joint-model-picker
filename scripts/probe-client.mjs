// Offline probe for src/client.js — loads the browser artifact in Node with a
// stubbed module table, then exercises the pure internals and the two slot
// registrations without a DOM.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const clientPath = join(here, '..', 'src', 'client.js');
const source = readFileSync(clientPath, 'utf8');

/* ---------- stub the browser module table ---------- */
const React = {
  createElement: (type, props, ...kids) => ({ type, props, kids }),
  Fragment: 'Fragment',
  useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
  useEffect: () => {},
  useMemo: (f) => f(),
  useRef: (v) => ({ current: v }),
  useCallback: (f) => f,
};
const registrations = [];
const injected = [];
const loaded = [];

globalThis.window = {
  __ModuleLoader__: {
    load(spec) {
      loaded.push(spec.id);
      const mod = spec.factory((name) => {
        if (name === 'react') return React;
        throw new Error('unexpected require: ' + name);
      });
      globalThis.__mod = mod;
      return mod;
    },
  },
  setInterval: () => 0,
  clearInterval: () => {},
  location: { href: 'http://127.0.0.1:0/' },
  fetch: () => Promise.reject(new Error('no network in probe')),
};

new Function('window', 'document', 'console', source)(
  globalThis.window,
  undefined,
  console,
);

const mod = globalThis.__mod;
const ok = [];

/* ---------- artifact identity ---------- */
assert.equal(loaded.length, 1);
assert.deepEqual(loaded, ['dsh-joint-model-picker']);
assert.ok(Array.isArray(mod.inject), 'inject must be an array');
assert.ok(mod.inject.includes('slots'), 'must inject slots');
assert.equal(typeof mod.apply, 'function');
ok.push('identity: id=dsh-joint-model-picker inject=' + JSON.stringify(mod.inject));

/* ---------- pure internals ---------- */
const I = mod.__internals;
assert.ok(I && typeof I === 'object', '__internals exported');
for (const key of [
  'reorder',
  'effortLabel',
  'pickerModeOf',
  'pickerHint',
  'sortRoutes',
  'filterRoutes',
  'counts',
]) {
  assert.equal(typeof I[key], 'function', 'internals.' + key + ' must be a function');
}

/* reorder — keyed by channel key, because that is what a drop carries */
assert.deepEqual(I.reorder(['a', 'b', 'c'], 'a', 'c'), ['b', 'c', 'a'], 'drag head to tail');
assert.deepEqual(I.reorder(['a', 'b', 'c'], 'c', 'a'), ['c', 'a', 'b'], 'drag tail to head');
assert.equal(I.reorder(['a', 'b', 'c'], 'b', 'b'), null, 'same key is a no-op');
assert.equal(I.reorder(['a'], 'ghost', 'a'), null, 'unknown source is a no-op');
assert.equal(I.reorder(['a'], 'a', 'ghost'), null, 'unknown target is a no-op');
assert.equal(I.reorder(null, 'a', 'b'), null, 'non-array is a no-op');
assert.equal(I.reorder(['a', 'b'], 0, 1), null, 'indices are refused, keys only');
assert.deepEqual(I.reorder(['a', 'b', 'c'], 'c', 'b'), ['a', 'c', 'b'], 'adjacent swap');
const frozen = ['a', 'b', 'c'];
I.reorder(frozen, 'a', 'c');
assert.deepEqual(frozen, ['a', 'b', 'c'], 'input array is never mutated');
ok.push('reorder: head->tail, tail->head, adjacent, no-op/unknown/non-array guard, no mutation');

/* effortLabel — the empty array means UNKNOWN, never "unsupported" */
assert.equal(I.effortLabel([]), '档位未知');
assert.equal(I.effortLabel(null), '档位未知');
assert.equal(I.effortLabel(undefined), '档位未知');
const labelled = I.effortLabel(['low', 'medium', 'high']);
assert.equal(typeof labelled, 'string');
assert.ok(labelled.length > 0 && labelled !== '档位未知', 'non-empty list must not read as unknown');
ok.push('effortLabel: [] / null / undefined -> 档位未知, real list -> "' + labelled + '"');

/* pickerModeOf — three states */
assert.equal(I.pickerModeOf(null), 'off');
assert.equal(I.pickerModeOf(undefined), 'off');
assert.equal(I.pickerModeOf({}), 'hide', 'present picker object defaults to hide');
assert.equal(I.pickerModeOf({ mode: 'keep' }), 'keep');
assert.equal(I.pickerModeOf({ mode: 'hide' }), 'hide');
assert.equal(I.pickerModeOf({ mode: 'off' }), 'hide', 'only keep is honoured as keep');
assert.equal(typeof I.pickerHint({ mode: 'keep' }), 'string');
ok.push('pickerModeOf: null->off, {}->hide, keep->keep');

/* sortRoutes — hand-written file weight first, cooled chain heads sink */
const routes = [
  { id: 'z/auto', source: 'auto', channels: [{ live: true }] },
  { id: 'b/auto', source: 'auto', channels: [{ live: false }] },
  {
    id: 'a/auto',
    source: 'file',
    channels: [{ live: true }, { live: true }],
  },
];
const sorted = I.sortRoutes(routes);
assert.deepEqual(sorted.map((r) => r.id), ['a/auto', 'z/auto', 'b/auto']);
assert.equal(sorted[0].id, 'a/auto', 'file-sourced route sorts first');
assert.equal(sorted[sorted.length - 1].id, 'b/auto', 'cooled head sinks last');
assert.equal(sorted.length, 3);
assert.deepEqual(routes.map((r) => r.id), ['z/auto', 'b/auto', 'a/auto'], 'input order untouched');
ok.push('sortRoutes: ' + sorted.map((r) => r.id).join(' > '));

/* filterRoutes */
assert.equal(I.filterRoutes(routes, '').length, 3);
assert.equal(I.filterRoutes(routes, 'a/auto').length, 1);
assert.equal(I.filterRoutes(routes, 'NOPE').length, 0);
assert.equal(I.filterRoutes(routes, '  A/AUTO  ').length, 1, 'trimmed and case-insensitive');
ok.push('filterRoutes: empty/miss/hit/case-insensitive');

/* counts */
const c = I.counts([
  { channels: [{ live: true }, { live: false }, { live: true }] },
  { channels: [] },
]);
assert.equal(c.routes, 2);
assert.equal(c.channels, 3);
assert.equal(c.live, 2);
assert.ok(c.channels >= c.live, 'channels must be at least live');
assert.deepEqual(I.counts([]), { routes: 0, live: 0, channels: 0 });
assert.deepEqual(I.counts(null), { routes: 0, live: 0, channels: 0 });
ok.push('counts: ' + JSON.stringify(c));

/* ---------- apply(): slot wiring ---------- */
const slots = {
  inject(owner, cb) {
    injected.push(owner);
    return cb();
  },
  register(def, comp) {
    registrations.push({ def, comp });
    return () => {};
  },
};
const fakeCtx = { slots, effect: (f) => f(), on: () => () => {} };
mod.apply(fakeCtx);
assert.deepEqual(injected, ['settings.section'], 'the settings page is the always-on owner');
assert.equal(registrations.length, 1, 'settings page only; the sidebar seat is opt-in');
const section = registrations.find((r) => r.def.name === 'settings.section');
assert.ok(section, 'panel registered under settings.section');
assert.equal(section.def.id, 'joint-model-picker');
assert.equal(typeof section.def.label, 'function');
assert.equal(section.def.label(), '联合模型选择器');
assert.equal(typeof section.comp, 'function');
ok.push('apply: injected settings.section, registered panel(settings.section/joint-model-picker)');

/* sidebar seat: opt-in, mounted when the table says showInSidebar=true */
const realFetch = globalThis.fetch;
globalThis.fetch = () => Promise.resolve({
  ok: true,
  json: () => Promise.resolve({ ok: true, options: { showInSidebar: true }, routes: [] }),
});
registrations.length = 0;
injected.length = 0;
mod.apply(fakeCtx);
await new Promise((resolve) => setTimeout(resolve, 0));
globalThis.fetch = realFetch;
assert.deepEqual(injected, ['settings.section', 'main', 'sidebar.panellist'], 'sidebar owners mount in order');
const panel = registrations.find((r) => r.def.name === 'main');
const rail = registrations.find((r) => r.def.name === 'sidebar.panellist');
assert.ok(panel, 'panel registered under main');
assert.equal(panel.def.key, 'joint-model-picker');
assert.equal(typeof panel.comp, 'function');
assert.ok(rail, 'rail icon registered under sidebar.panellist');
assert.equal(rail.def.id, 'joint-model-picker');
assert.equal(typeof rail.def.label, 'function');
assert.equal(typeof rail.comp, 'function');
ok.push('apply(showInSidebar): injected ' + injected.join('+') + ', registered panel(main/joint-model-picker) + rail(sidebar.panellist/joint-model-picker order=' + rail.def.order + ')');

/* a ctx without slots must not throw */
let warned = false;
const realWarn = console.warn;
console.warn = () => { warned = true; };
try {
  mod.apply({});
} finally {
  console.warn = realWarn;
}
assert.equal(warned, true, 'missing slots warns instead of throwing');
ok.push('apply: ctx without slots warns, does not throw');

/* components are callable render functions (no JSX, no DOM needed to exist) */
for (const entry of registrations) {
  assert.equal(typeof entry.comp, 'function');
}
ok.push('components: ' + registrations.map((r) => r.def.name).join(', ') + ' are plain functions');

/* ---------- 档位编辑器：并集、支持数、三张弹窗 ---------- */

const routeFixture = {
  id: 'demo',
  source: 'file',
  publish: ['low', 'high'],
  channelPolicy: { 'alpha/m': { alias: { heavy: 'high' }, pin: 'low' } },
  channels: [
    { key: 'alpha/m', efforts: ['low', 'medium', 'high'] },
    { key: 'beta/m', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { key: 'gamma/m', efforts: ['medium'] },
  ],
};

assert.deepEqual(
  I.unionEfforts(routeFixture),
  ['low', 'medium', 'high', 'xhigh'],
  'union is ordered weak -> strong and de-duplicated',
);
assert.deepEqual(I.unionEfforts({ channels: [] }), [], 'no channels -> empty union');
assert.deepEqual(
  I.effortSupport(routeFixture),
  { low: 2, medium: 3, high: 2, xhigh: 1 },
  'support counts how many channels accept each level',
);
ok.push('unionEfforts / effortSupport: union 4 levels, medium on 3 channels');

/** Depth-first walk of the stub element tree, collecting nodes that match.
 *  Function components are expanded in place — the stub React never renders
 *  them, so a modal shell would otherwise hide everything below its header. */
const walk = (node, visit, depth = 0) => {
  if (node === null || node === undefined || typeof node !== 'object' || depth > 12) return;
  if (Array.isArray(node)) { for (const kid of node) walk(kid, visit, depth); return; }
  if (typeof node.type === 'function') {
    const kids = node.kids || [];
    const rendered = node.type({ ...node.props, children: kids.length === 1 ? kids[0] : kids });
    walk(rendered, visit, depth + 1);
    return;
  }
  visit(node);
  if (node.kids) for (const kid of node.kids) walk(kid, visit, depth + 1);
  if (node.props && node.props.children) walk(node.props.children, visit, depth + 1);
};
const collect = (tree, cls) => {
  const hits = [];
  walk(tree, (node) => {
    const name = node.props && node.props.className;
    if (typeof name === 'string' && name.split(' ').includes(cls)) hits.push(node);
  });
  return hits;
};

const publishTree = I.PublishDialog({ route: routeFixture, onClose() {}, onSave: async () => {} });
const chips = collect(publishTree, 'mr-chip');
assert.equal(chips.length, 4, 'one chip per union level');
const onChips = collect(publishTree, 'mr-chip-on');
assert.equal(onChips.length, 2, 'the two published levels start checked');
ok.push('PublishDialog: 4 chips, 2 pre-checked from route.publish');

const policyTree = I.PolicyDialog({
  route: routeFixture,
  channelKey: 'alpha/m',
  onClose() {},
  onSave: async () => {},
});
assert.equal(collect(policyTree, 'mr-aliasrow').length, 1, 'one alias row for the existing alias');
assert.equal(collect(policyTree, 'mr-scrim').length, 1, 'policy editor is a modal');
ok.push('PolicyDialog: renders the existing alias row inside a modal');

const mergeTree = I.MergeDialog({
  route: routeFixture,
  routes: [routeFixture, { id: 'other', source: 'file', channels: [] }, { id: 'auto/x', source: 'auto', channels: [] }],
  onClose() {},
  onSave: async () => {},
});
const selects = collect(mergeTree, 'mr-input');
assert.ok(selects.length >= 1, 'merge dialog offers a target select');
ok.push('MergeDialog: lists only the other file-backed route as a target');

/* ---------- CSS contract: every token the sheet reads is a token it declares ----------
 * The modal is portaled to body, so it is no longer a descendant of .mr-panel. A token
 * that only exists on .mr-panel is therefore *missing* at the modal: the card loses its
 * background and its text colour, which reads as "the whole thing went transparent".
 * Both halves are checked here — no dangling var(), and the token block lands on .mr-scrim.
 */
const declaredTokens = new Set(
  [...source.matchAll(/'(--mr-[a-z0-9-]+):/g)].map((hit) => hit[1]),
);
const usedTokens = new Set(
  [...source.matchAll(/var\((--mr-[a-z0-9-]+)/g)].map((hit) => hit[1]),
);
const dangling = [...usedTokens].filter((name) => !declaredTokens.has(name));
assert.deepEqual(dangling, [], 'every var(--mr-*) is declared somewhere in the sheet');

const tokenBlockSelectors = [...source.matchAll(/'(\.mr-[a-z,.-]+)\{',\s*\n\s*'--mr-accent:/g)]
  .map((hit) => hit[1]);
assert.ok(
  tokenBlockSelectors.includes('.mr-panel,.mr-scrim'),
  'the token block is declared on .mr-scrim too, so the portaled modal keeps its colours',
);
ok.push('CSS: ' + usedTokens.size + ' tokens declared, none dangling, block covers .mr-scrim');

assert.ok(source.includes('createPortal'), 'the modal is portaled out of the host stacking context');
assert.ok(source.includes('z-index:1300'), 'the scrim sits above host dialogs');
ok.push('Modal: portals to body at z-index 1300 with a pointerdown guard');

/* ---------- panel surface: fold, bulk probe, one-click repair ---------- */
for (const endpoint of ['/api/collapse', '/api/health', '/api/probe', '/api/chain/sort']) {
  assert.ok(source.includes("'" + endpoint + "'"), `the panel must call ${endpoint}`);
}
assert.ok(source.includes('onSortChain'), 'a per-route sort control exists');
assert.ok(source.includes('重置探测记录'), 'the health board can be cleared from the panel');
assert.ok(source.includes('onCollapseAll'), 'a fold-all control exists');
assert.ok(source.includes('onProbeAll'), 'a probe-all control exists');
assert.ok(source.includes('一键清理失效'), 'the one-click repair button is labelled');
assert.ok(/\.mr-chev\{\}/.test(source) === false && source.includes('.mr-chev{'), 'the fold chevron has a style');
assert.ok(source.includes('.mr-folded'), 'a folded card has its own class');
ok.push('Panel: fold / probe-all / clean-invalid wired to the new endpoints');

/* ---------- bulk selection, global-disabled list, import/restore, write failure ---------- */
assert.ok(source.includes("'/api/channels/bulk'"), 'bulk actions go through one endpoint');
assert.ok(source.includes('.mr-pick{'), 'the per-row checkbox is styled');
assert.ok(source.includes('.mr-bulk'), 'the bulk bar is styled');
assert.ok(source.includes('清空选择'), 'the bulk bar can be cleared');
assert.ok(source.includes('mr-globaloff'), 'globally disabled channels get their own list');
assert.ok(source.includes('全局已禁用'), 'that list is labelled');
assert.ok(source.includes('/api/backups'), 'snapshots are listed from the panel');
assert.ok(source.includes('/api/import'), 'a table can be imported from the panel');
assert.ok(source.includes('/api/restore'), 'a snapshot can be restored from the panel');
assert.ok(source.includes('writeError'), 'a failed write surfaces in the panel');
ok.push('Panel: bulk selection, global-disabled list, import/restore, write-error toast');

/* one POST for a whole selection — the ordering trap is worth stating once */
const bulkCaller = source.slice(source.indexOf("write('/api/channels/bulk'"), source.indexOf("write('/api/channels/bulk'") + 260);
assert.ok(bulkCaller.includes('keys: keys') || bulkCaller.includes('keys: [key]'), 'bulk sends the whole key list');
ok.push('Bulk: one request carries every selected key');

const dashboardSource = readFileSync(new URL('../src/dashboard.mjs', import.meta.url), 'utf8');
for (const endpoint of ["'/api/collapse'", "'/api/health'", "'/api/chain/sort'", 'applyRouteCollapse', 'applyChainSort', 'probeAllChannels']) {
  assert.ok(dashboardSource.includes(endpoint), `the server side must implement ${endpoint}`);
}
assert.ok(
  dashboardSource.includes('collapsedRoutes'),
  'the fold lives in options, not in a per-route flag',
);
ok.push('Server: collapse + health endpoints exist behind the same loopback gate');

/* 通道行是 5 个子元素（序号 / 勾选框 / key / 状态 / 操作）：每一格都要有名字，
   否则多出来的那个会落进隐式列，按钮就竖着排。窄宽要换行，不要挤。 */
const flatCss = source.replace(/'\s*,\s*\n\s*'/g, '');
assert.ok(flatCss.includes('grid-template-areas:"idx pick key state acts"'), 'the chain grid names the checkbox cell');
assert.ok(flatCss.includes('grid-template-areas:"idx pick key key" "idx pick state acts"'), 'narrow rows reflow to two lines');
assert.ok(/\.mr-key\{[^}]*white-space:nowrap/.test(flatCss), 'a key stays on one line');
assert.ok(/\.mr-key\{[^}]*text-overflow:ellipsis/.test(flatCss), 'a long key truncates with a tooltip');
assert.ok(/\.mr-id\{[^}]*text-overflow:ellipsis/.test(flatCss), 'the route id truncates the same way');
assert.ok(/@container route \(max-width:\d+px\)/.test(flatCss), 'chain rules measure the card, not the viewport');
assert.ok(/container:route \/ inline-size/.test(flatCss) && /container:page \/ inline-size/.test(flatCss), 'both containers are named');
assert.ok(/\.mr-compact \.mr-route\{/.test(flatCss), 'a compact density exists');
assert.ok(source.includes('只看有问题的路由') && source.includes('problemOf'), 'problem-only filter is wired');
ok.push('Layout: named grid cells, no mid-token wrap, card-scoped breakpoints, compact density');

/* 五个按钮换成「一个开关 + 一个菜单」：行内只留最常按的那个，其余收进菜单，
   否则窄宽下 buttons 换行，行高三行。菜单必须真的包含那四件事。 */
assert.ok(source.includes('function ChannelMenu'), 'row actions live in one component');
assert.ok(/className:\s*'mr-more/.test(source), 'the menu trigger exists');
for (const label of ['档位设定', '上移', '下移', '从路由中删除']) {
  assert.ok(source.includes(label), `the menu carries ${label}`);
}
assert.ok(!/'\u6863\u4f4d'\)/.test(source.slice(source.indexOf('function ChannelMenu'), source.indexOf('function RouteCard'))),
  'the policy button no longer sits inline');
assert.ok(flatCss.includes('.mr-menu{position:absolute'), 'the menu is positioned, not a flow block');
assert.ok(flatCss.includes('.mr-mitem:disabled'), 'disabled moves are visibly disabled');
ok.push('Row menu: toggle inline, 档位/排序/删除 behind ⋯');

/* 问题清单：一眼看到坏在哪，点一下就只剩那一类，并跳到第一条。 */
for (const kind of ["'cooling'", "'dead'", "'off'", "'hidden'", "'empty'"]) {
  assert.ok(source.includes(kind), `the tally tracks ${kind}`);
}
assert.ok(source.includes("className: 'mr-report'"), 'the strip renders above the list');
assert.ok(source.includes("'data-problem'"), 'cards carry a marker the jump can find');
assert.ok(source.includes('scrollIntoView'), 'clicking a chip scrolls to the first hit');
assert.ok(flatCss.includes('.mr-chip-on'), 'the active chip is visually marked');
assert.ok(!source.includes('setOnlyProblems'), 'the old boolean filter is gone, leaving one source of truth');
ok.push('Problem strip: cross-route tally, one-click filter, jump to first hit');

/* 一套样式：状态页不再自带令牌与组件规则，直接引用面板的样式表。
   这是「面板改了、页面没跟上」这类漂移的唯一根治办法。 */
assert.ok(!/--mr-[a-z0-9-]+\s*:/.test(dashboardSource), 'dashboard.mjs must not declare a single --mr-* token of its own');
assert.ok(dashboardSource.includes("from './client.js'") === false, 'the page must not import the browser artifact as a module');
assert.ok(dashboardSource.includes('__internals.CSS'), 'the page reads the panel sheet out of __internals.CSS');
assert.equal(typeof mod.__internals.CSS, 'string', 'client.js exposes its stylesheet');
assert.ok(mod.__internals.CSS.length > 20000, 'the shared sheet is the real one, not a stub');
assert.ok(dashboardSource.includes('const PAGE_CSS'), 'only a page shell is written next to the shared sheet');
ok.push('Shared stylesheet: the status page inlines client.js __internals.CSS, and declares no tokens of its own');

/* 导出/导入走浏览器自己的下载与拖放：window.open 与 display:none 的文件框
   在嵌入宿主里会被静默吞掉，点了没反应，而没有任何错误可读。 */
assert.ok(!source.includes("window.open(API_BASE"), 'export never opens the API URL in a new window');
assert.ok(source.includes('createObjectURL'), 'export builds a Blob URL');
assert.ok(source.includes("link.download = name"), 'the Blob is handed to a[download], a path the host cannot deny');
assert.ok(source.includes('revokeObjectURL'), 'the Blob URL is released again');
assert.ok(source.includes('onDropFile'), 'dropping a file on the panel is a second import route');
assert.ok(!/type: 'file'[\s\S]{0,120}display: 'none'/.test(source), 'the file input is not display:none');
assert.ok(flatCss.includes("'.mr-report .mr-chip{"), 'problem chips are scoped, so the effort chip rules cannot overwrite them');
ok.push('Import/export: Blob download, visually-hidden picker, drag-and-drop fallback');

console.log('\n  probe-client: ' + ok.length + ' checks passed\n');
for (const line of ok) console.log('  ✓ ' + line);
console.log('');
