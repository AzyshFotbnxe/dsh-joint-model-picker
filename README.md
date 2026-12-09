# dsh-joint-model-picker

把「选模型 + 选思考档位」变成唯一操作面：所有通道的模型聚合到一条 `router` 路由下，DSH 自己去挑后面用哪个 provider、哪个密钥、哪套协议。

它**不是**网关，也**不是** model pool 的重写版。它只做一件事——把请求**转发回 DSH 自己的 `ctx.llm.stream()`**，换一个 provider 名字再发一遍。所以每条通道的鉴权、协议、replay state、投影（图片/工具/文件）全部沿用该通道插件的实现，一条都没被复制。

```
你: 模型 deepseek-v4.1-flash + 档位 xhigh
      │
      ▼
router 路由 (adapter.js)
      │  1. 查路由表：这个模型有哪几条通道
      │  2. 排掉冷却中的通道
      │  3. 档位落到具体通道能接受的值
      ▼
ctx.llm.stream({ provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high', ... })
      │
      ▼  正常 chunk 原样吐回；只有「一个可见 chunk 都还没吐」时才换下一条
```

---

## 为什么不做 model pool / magpie 网关

| 方案 | 能省什么 | 换掉什么 | 结论 |
| --- | --- | --- | --- |
| **本插件（进程内 adapter）** | 一个选择面 | 不改任何通道实现；replay state、工具投影、图片投影、计费事件全部保留 | **采用** |
| model pool（旧功能） | 一个选择面 | 需要把各通道的模型归并成池再分发，和本插件的路由表是同一件事 | 已被本插件覆盖，不复活 |
| magpie 网关（外部 OpenAI 兼容代理） | 一个 base_url | ① 通道里那些「非标准」能力被压平：`toolUpdate: in-history`、`systemPromptUpdate`、reasoning replay、文件投影、图片投影；② DSH 侧只剩一个 provider，**任何通道插件升级/新增能力都要改网关**；③ 多一跳网络 + 多一份密钥管理；④ 计费/用量事件归到网关名下 | 不用；只有「多台设备共享一套通道」时才值得单独做 |

判断标准很简单：**路由要发生在能看见 DSH 内部语义的那一层**。网关看不见 `toolUpdate` 和 replay state，adapter 看得见。顺带一提，DSH 的 `llm/stream` 是 waterfall，`ctx.llm.stream()` 嵌套调用是被官方承认的用法（`index.ts:1181` 的注释写明：dispatch 失败会转成 terminal finish chunk，只有中间件/消费侧失败才抛），所以「转发回自己」不是 hack。

---

## 安装

仓库：<https://github.com/AzyshFotbnxe/dsh-joint-model-picker>

```bash
git clone https://github.com/AzyshFotbnxe/dsh-joint-model-picker.git
cd dsh-joint-model-picker

# 1) 离线自测（不需要 DSH 在跑，28 项）
node scripts/selftest.mjs

# 2) 装进当前 profile（用绝对路径）
#    plugin_manager action=install_bundle target=<本目录绝对路径>
```

装完 **重启 DSH**，然后在模型选择器里会出现一条名为「联合模型选择器」的 provider，下面就是所有通道的模型。

> 本插件不 import 任何 `@deepseek-ai/*`，也不碰 profile 的 `package.json` / `cordis.patch.yml`。这是刻意的：跨机器、跨 DSH 版本迁移时，唯一会变的东西只有 `package.json` 里的 `engines.dsh`。

---

## 路由表

位置：`<DSH_HOME>/joint-model-picker/routes.json`（默认 `~/.dsh/joint-model-picker/routes.json`）。**它同时是设置文件**——任何选项都可以写在里面，插件启动时读一次；`routes` 之外的同级字段就是选项。

学到的状态（谁是 last good、谁在冷却）写 `state.json`，**随时可删**，删了只损失「上次成功的是谁」这一条记忆。

```jsonc
{
  "provider": "router",              // 这条聚合路由的名字，改了就换一个选择器条目
  "displayName": "联合模型选择器",
  "discover": true,                  // 自动从其它通道发现模型
  "appendDiscovered": true,          // 显式 route 后面自动补上同名通道（关键：弃用/新增通道不用改表）
  "includeUndiscovered": true,       // 没有显式 route 的模型也自动上架（默认开，装了就有货）
  "maxAutoRoutes": 160,
  "effortMode": "union",             // union | primary | intersection
  "effortMismatch": "drop",          // drop（通道跑自己的默认档）| skip（换下一条通道）
  "cooldownMs": 120000,              // 首次失败冷却 2 分钟，之后指数退避
  "maxCooldownMs": 1800000,
  "sticky": true,                    // 上次成功的通道优先，避免一会儿 A 一会儿 B
  "providerPriority": ["opencode-go", "minimax-api"],  // 发现顺序 = 尝试顺序
  "denyProviders": ["router"],       // 永不转发到的 provider（默认排除自己）
  "stripPrefixes": [],               // 归并同类模型名用的额外规则，默认不动名字
  "stripSuffixes": [],
  "routes": {
    "deepseek-v4.1-flash": {                      // 键 = 你在选择器里看到的名字
      "name": "DeepSeek V4.1 Flash",
      "chain": ["opencode-go/deepseek-v4.1-flash", "minimax-api/deepseek-v4.1-flash"],
      "efforts": { "off": null, "xhigh": "high" }, // 显式换档；null = 不传档位
      "contextWindow": 200000,                     // 覆盖对外宣称的上下文
      "hidden": false
    }
  }
}
```

`chain` 的**顺序就是尝试顺序**。用了 `sticky` 后，成功过的那条会插到队首；想永久固定顺序，就把它写在 `chain` 最前面，或跑 `favor`。

### 逐通道默认档位（`channelEfforts`）

有的通道只有开到某个档位才好用（旧 model-pool 里的 `entryEfforts` 就是这个意思）。写在路由上，键是 `provider/model`：

```yaml
routes:
  minimax-m4:
    chain: [workbuddy/minimax-m4, minimax-api/MiniMax-M4]
    channelEfforts:
      workbuddy/minimax-m4: max
```

语义严格限定为**「调用没指定档位时」**：你自己选了档位，它就按你选的（或按 `efforts` 映射）走，不会被通道默认值盖掉。通道不认识这个默认档位时按 `effortMismatch` 处理，不会因此让请求失败。

### 归并命名

默认**不改模型名**：`provider/deepseek-v4.1-flash` 与 `minimax-api/deepseek-v4.1-flash` 归到同一个 `deepseek-v4.1-flash`（去掉命名空间前缀，名字一致就合并）。本机实测 131 条通道归成 93 个模型，其中 29 个是多通道。

唯一的例外是**通用尾段**：`free` / `auto` / `default` / `latest` / `chat` / `model` / `models` / `api` / `beta` / `preview`。这类尾段本身不含身份，所以会保留它前面那一段——`our-free-model/kilo-auto/free` 与 `our-free-model/openrouter/free` 是两个不同模型，压成一个 `free` 会让你「选了 free 却不知道谁在答」。加了这条之后它们是 `kilo-auto/free` 与 `openrouter/free`。

只有在你想把不同名字（比如带 `-free` 后缀的免费版）也并进来时，才用 `stripSuffixes`，或者直接写显式 `route`——显式 route 更安全，因为它不会误伤别的名字。

### 思考档位

对外发布的档位是**各通道能接受的档位并集**（`effortMode: union`），但只发布**公共词汇**（`off/none/minimal/low/medium/high/xhigh/max`，以及通道真的在用 `on`）。并集会把各家的私有档位（`default`、`extra_high`、`light`、`balanced`、`deep`）一起捞进来，而选择器里那串东西是给人看的，不该混进厂商黑话。只有当某条路由的通道**只**会说私有档位时，才原样发布。

道理是：你选的是模型，不是通道，档位列表不该因为某条通道恰好在冷却就缩水。

实际的档位落到具体通道时按 `effortMismatch` 处理：

- `drop`（默认）：这条通道不认识这个档位 → 不传档位，让它跑自己的默认值。请求照常成功。
- `skip`：这条通道不认识 → 跳过它，换下一条。适合「档位本身就是重点」的场景。

之所以必须处理，是因为 DSH 运行时会**在发出请求之前**用 `UNSUPPORTED_REASONING_EFFORT` 直接拒绝跨档/越档的档位（`resolveCallWithInfo`，不 clamp 不 alias）。

### 档位治理：公布什么、怎么落

并集是默认，但不总是对的：某条通道的 `light/balanced/deep` 会带偏整条路由的并集，而你想公布的也许只有两档。三个旋钮，面板上都有入口：

| 层级 | 字段 | 作用 |
| --- | --- | --- |
| 整条路由 | `routes[id].publish` | 只公布列出的档位；空数组 = 跟随并集 |
| 单条通道 | `routes[id].channelPolicy[key].pin` | 固定用某一档，且不再参与并集 |
| 单条通道 | `routes[id].channelPolicy[key].alias` | `{对外档位: 通道自己的档位}`，值为 `null` 表示该档位不映射 |

`pin` 和 `alias` 都不改通道能力，只改「这条路由对外怎么说」和「请求怎么落到这条通道」。落点顺序是先把 `alias` 翻译成通道自己的名字，再判断它认不认这个档位，不认仍按 `effortMismatch` 处理。

面板上：路由卡片的「对外档位：… 编辑」= `publish`，通道行的「档位」= `pin` + `alias`，路由卡片的「合并…」= 把一条路由的通道整体并入另一条（`POST /api/route/merge`，`mode` 取 `hide` 或 `delete`）。合并是剪切-粘贴，源路由的通道按并集去重后落到目标链尾。

---

## 故障语义（这是本插件最不能出错的部分）

| 情形 | 行为 |
| --- | --- |
| 通道在**第一个字节前**报错（401/429/503/超时/未知模型） | 记冷却，换下一条；全都失败才报错，错误码是最后一条的，消息里带完整尝试链 |
| 通道**已经吐出可见 chunk 后**断流 | **不换通道**。把错误原样交给上层，并给这条通道记冷却（下一次从别的通道开局）。换通道会把两半答案拼成一段 |
| 请求被 abort | 直接终止，不算失败、不换通道 |
| 某条通道名字不认识这个档位 | 按 `effortMismatch` 处理（见上） |
| 全部通道都在冷却 | 立刻报 `ROUTE_EXHAUSTED`，消息里列出每条还剩多少秒 |
| 模型 id 不在表里 | `UNKNOWN_ROUTE`，消息里带上路由表文件路径 |

`VISIBLE_CHUNKS = block-start / text-delta / reasoning-delta / tool-call-delta / block-end`——只要出现其中任何一个，就不再降级。这条规则是硬约束，不是可配置项。

---

## 运维

```bash
node scripts/router.mjs status                   # 表 + chain + 冷却 + lastGood
node scripts/router.mjs favor <model> <provider> # 把某通道提到队首（永久）
node scripts/router.mjs add <model> provider/model ...
node scripts/router.mjs efforts <model> xhigh=high off=null
node scripts/router.mjs hide <model>
node scripts/router.mjs prune                    # 清冷却状态
node scripts/router.mjs dir
```

插件启动时会在日志里打一行：`joint-model-picker: route "router" offers N model(s) over M channel(s)`。`debug` 级别还会逐模型打出实际链路和发布档位。

宿主侧诊断：插件 `ctx.provide('joint-model-picker', …)`，在 dev console 或别的插件里可以 `status()` 拿到实时快照（每条 route 的 live 通道、各通道自己的档位、冷却、最近一次 dispatch 的尝试记录）。

---

## 启动自检（验证「真的打通了」）

装完插件、重启 DSH 之后，你怎么知道它不只是「挂上了但没通」？把 `routes.json` 里 `probeOnStart` 设成 `true`，下一次启动会真的发一次请求（32 token，回一个词），结果写进 `<DSH_HOME>/joint-model-picker/probe.json`：

```json
{"ok": true, "model": "deepseek-v4.1-flash", "channel": "dsh-opencode-go/deepseek-v4.1-flash", "text": "pong", "ms": 4623}
```

它走的是和真实对话**同一条**代码路径：`probe` → `Adapter.stream({provider:'router', model})` → 选通道 → 嵌套 `ctx.llm.stream()` 用内层 provider 名发出去。所以 `ok: true` 意味着「选择器里挑这个模型、发消息、通道接住、流回来了」整条链路都活着。验证完把它关回 `false`——没必要每次启动都花一个请求。

顺带一个坑：`RuntimeRef.stream` 自带的同名 `probe` 是**只读元数据探测**，从不发请求。本插件的 `probe` 是重写的，两者别混。

## 迁移到另一台设备

整套东西只有两类东西：

1. **代码**：本目录（纯 ESM，无依赖、无构建步骤、无 `@deepseek-ai/*` import）。
2. **表**：`<DSH_HOME>/joint-model-picker/routes.json`（可选，没有它也能靠发现自动上架）。

```bash
# 旧机
cp -r dsh-joint-model-picker /somewhere/
cp ~/.dsh/joint-model-picker/routes.json /somewhere/routes.json.bak

# 新机
scp -r old:/somewhere/dsh-joint-model-picker ./
mkdir -p ~/.dsh/joint-model-picker
scp old:/somewhere/routes.json.bak ~/.dsh/joint-model-picker/routes.json   # 可选
node dsh-joint-model-picker/scripts/selftest.mjs                            # 28 项
# plugin_manager action=install_bundle target="$PWD/dsh-joint-model-picker"
# 重启 DSH
```

`state.json` **不要**带过去：里面是别的机器的冷却时间和 lastGood，没有意义，甚至会让新机开局就跳过某条通道。

新机上通道插件（opencode-go / minimax-api / …）必须已经装好——本插件不提供通道，只提供汇聚。凡是 `listProviders()` 里出现、且不在 `denyProviders` 里的 provider，都会被聚合进来；某条通道没装、或没配密钥，它在发现阶段贡献 0 个模型，不影响其它通道。

---

## 自测覆盖了什么

`scripts/selftest.mjs` 用一个按真实分发契约搭出来的迷你宿主跑 28 项：目录去重、档位并集、正常透传、越档降级 / 跳过、失败前换通道、冷却生效、全灭报错码、**可见后失败不拼接**、abort 终止、未知模型、`prepareCall` 返回 `{model, stream}`、显式 `efforts` 映射、`state.json` 往返、通道级增删禁用、`publish` 收窄并集、`channelPolicy` 的 `pin` / `alias` 落点、合并去重。

它断言的是「和 DSH 的契约」，不是「我的实现内部」——所以宿主升级后用 `node scripts/selftest.mjs` 就能知道要不要改。

`scripts/probe-client.mjs` 用 stub React 把面板组件渲染一遍（15 项），覆盖三个编辑器的结构：档位并集与支持计数、`PublishDialog` 的勾选态、`PolicyDialog` 的别名行、`MergeDialog` 只列文件路由。

`scripts/verify-sticky.mjs` 拿**真实**的 `~/.dsh/joint-model-picker/routes.json` 跑 8 项，验证 `stickyScope: "session"` 端到端成立：两个会话各自记住自己的通道、没记忆的会话仍从链首开始、TTL 过期回落 `lastGood`、冷却中的通道即使被会话记住也跳过、切回 `global` 时忽略会话记忆。它只读真实路由表、状态写到临时目录，不会碰你的 `state.json`。

`scripts/preview.mjs` 起一个 7711 端口的小服务，用 stub 状态把独立页面渲染出来（`?open=publish|policy|merge` 会自动点开对应弹窗），改完 UI 不用装插件就能看效果。

## 模型选择器瘦身（picker）

`routes.json` 里加一段 `picker`，就能只让选定的 provider 出现在模型选择器里，其余 provider 的模型**一个都不少**，照样经 `router` 聚合后可选用。默认不写 = 完全不动选择器。

```jsonc
{
  "picker": {
    "mode": "keep",                                  // keep = 只留 list 里的；hide = 只藏 list 里的
    "list": ["router", "dsh-opencode-go", "deepseek-official"],
    "alwaysVisible": []                              // 额外钉住、永不隐藏的 provider
  }
}
```

实测（本机 29 个 provider / 141 条通道 / 93 个模型）：`picker` 生效后选择器只剩 `deepseek-official`、`subq`、`dsh-opencode-go`、`router` 四组，另外 25 个 provider 进入 `hidden`，而 `router` 仍能路由到全部 141 条通道。

语义与三条硬约束：

1. **它过滤的是「列举」，不是「能不能用」。** 拦截点是 `llm.listProviders()` 这一个方法（`@deepseek-ai/dsh-api-session-controller` 的 `catalog.ts` 用它建选择器目录），`prepareCall` / `stream` / `listModels` 完全不受影响 —— 这才是「隐藏但可用」的前提。
2. **部署默认 provider 永不被藏。** `catalog.ts` 里同一份 `listProviders()` 还喂给 `modelAvailable()`（`requireModel()` 用），藏掉它会让新会话直接发不出消息（`session/model-unavailable`）。所以 `alwaysVisible` 里会自动加上 `agentDefaultModel` 当前选的 provider。本机的默认还是 `subq`，要连它一起藏，得先把默认模型换成 `router/<model>`。
3. **别把「当前值」当原始值。** 重载若发生在上一个实例的 disposer 之前，会把**已过滤的**函数当成 `previous` 存下来，restore 之后过滤器就永久留在进程里（本机真踩过：模型数从 93 掉到 9）。现在的做法是把未过滤的真相直接从适配器注册表读出来（`llm.adapters` 是运行时普通字段，`private` 只是 TS 修饰符），宿主自己的方法只在那一个实例上 park 一次（`Symbol.for('dsh-joint-model-picker.pickerOriginal')`），restore 一律落到注册表读取器上。

验证：`last-start.json` 里会写出 `models`（全部路由）/ `listed`（选择器里真正列出的）/ `picker: {shows, hidden}` / `discoveredFrom`（发现阶段看到的**全部** provider）。`shows` 是选择器实际可见的，`discoveredFrom` 必须包含被藏的那些 —— 两者不一致就说明过滤器把发现也饿死了。客户端有缓存，改完刷新页面即可看到。

### 连 router 里的模型也挑一遍（visibleModels）

provider 只剩三组还不够：router 这一组底下仍是 93 个模型。再给一个白名单，其余自动发现的路由标 `hidden`——**通道全留、名字按 id 照样能调**，只是不进选择器。

```jsonc
{
  "visibleModels": [
    "deepseek-v4.1-flash", "deepseek-v4-pro", "deepseek-flash",
    "glm-5.3", "kimi-k31", "minimax-m3", "minimax-m3.1-flash", "minimax-m4",
    "qwen4-max", "step-5", "grok-4.7", "hy4",
    "doubao-seed-2.1-turbo", "mimo-v2.6-flash", "subq-savant-1.4"
  ]
}
```

本机实测：`models 93 / listed 16 / channels 141` —— 选择器里 router 组从 93 项降到 16 项，141 条通道一条没少。空数组或不写 = 全列。单条也可以用 `node scripts/router.mjs hide <model>` 临时摘掉。

`hidden` 只影响 `listModels`，不影响 `table()` / `candidates()` / 派发，所以已钉在某个隐藏模型上的会话照常工作；显式 `routes` 里的模型自带 `hidden` 开关，不受白名单影响。

## 已知边界

- 只覆盖 `llm.stream` 这条路。子代理、compaction、title 生成走的是同一个服务，因此自动受益；**不覆盖**媒体类能力（图片/视频/语音），那些不经过 `llm`。
- **子代理照常能生成**（默认继承父路由），但 `subagent` / `cross_session_spawn` **不能点名任意 provider**：会得到 `child LLM route "router/x" is not allowed for this Session; without a recorded model-selection policy, explicit selection is limited to the parent route`。这是宿主的会话级模型选择策略，与本插件无关。要让子代理吃到路由，把 `agent-default-model` 指到 `router`——新 agent 默认就走路由，不需要点名。
- `toolUpdate` / `systemPromptUpdate` / `inputModalities` / `context` 取自**优先级最高的那条存活通道**（chain 顺序第一个能解析出元数据的）。若你的通道之间这几项差异很大，把它们写进显式 route 或在 `providerPriority` 里排好序。
- 档位并集可能比单条通道更宽：某些档位只是「传下去，通道自己识别」。这正是 `drop` 模式的语义。
- `picker` 是**进程级补丁**（改 `llm` 实例上的方法），不是宿主支持的接口。宿主升级若改了 `catalog.ts` 的取数方式（例如改成读新的服务），选择器瘦身会静默失效——`last-start.json` 的 `picker.shows` 会等于 `discoveredFrom`，一眼能看出来。聚合路由不依赖这个补丁，失效也不会影响模型可用性。
