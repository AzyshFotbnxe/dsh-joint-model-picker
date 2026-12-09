# 迁移到另一台电脑：安装与配置 prompt

这个包只含**代码与配置样例**，不含任何凭据。

| 内容 | 说明 |
| --- | --- |
| `src/`、`scripts/`、`package.json`、`cordis.patch.yml`、`icon.svg`、`README.md` | 插件本体（纯 ESM，无第三方依赖，无构建步骤） |
| `routes.example.json` | 通用路由表样例 |
| `routes.source-machine.json` | 源机器的真实路由表（8 条路由，**已确认不含任何 key/token/secret**；不需要可删） |
| `MIGRATION-PROMPT.md` | 本文件 |

**不包含**：`~/.dsh/joint-model-picker/state.json`（冷却记录与会话记忆，属于旧机器）、profile 的 `package.json` / `cordis.patch.yml`、任何 API key 或账号凭据。

> 新机上各通道插件（opencode-go、minimax-api、deepseek-official……）必须自己装好并配好各自的密钥。本插件只负责汇聚，不提供通道。

---

## 前置条件

- 新机已安装 DSH，版本 `>= 0.2.0`
- Node.js `>= 22.19.0`（`node --version` 可查）
- 新机上有可用的 agent（能调用 `plugin_manager` 工具）

---

## 方式 A：让 agent 全自动做（推荐）

把压缩包放到新机后，按顺序粘下面三段。

### 1）安装

```text
我在这台机器上放了 dsh-joint-model-picker 插件的压缩包：<ZIP_PATH>（例如 C:\Users\me\Downloads\dsh-joint-model-picker-0.1.0.zip）。
请按以下步骤安装，不要改插件源码：
1. 解压到 <WORKSPACE>\dsh-joint-model-picker（例如 C:\Users\me\Documents\deepseek-harness\default-workspace\dsh-joint-model-picker）。
2. 在该目录用 node 跑 scripts/selftest.mjs，必须 21/21；再跑 scripts/probe-client.mjs，必须 10/10。任何一项失败就停下并把输出贴给我。
3. 两项都通过后，调用 plugin_manager action=install_bundle target=<上面那个绝对路径>。
4. 完成后告诉我是否需要重启 DSH，以及重启后去哪里看效果。
不要创建或填写任何 API key。
```

### 2）导入路由表（可选）

```text
请把源机器的路由表恢复过来：
1. 确保目录 ~/.dsh/joint-model-picker/ 存在（Windows 是 C:\Users\<你>\.dsh\joint-model-picker\）。
2. 把包里解压出来的 routes.source-machine.json 复制为 ~/.dsh/joint-model-picker/routes.json。
3. 绝对不要复制 state.json：里面的冷却时间和"上次成功通道"属于旧机器。
4. 复制完后读取 routes.json，确认 JSON 合法，并列出 provider、路由条数与 picker 配置给我看。
5. 如果这个目录里已经有 routes.json，先备份成 routes.json.bak-<时间戳> 再覆盖。
```

### 3）重启后验证

```text
DSH 已重启。请验证 dsh-joint-model-picker 是否正常工作（GUI 地址是 <GUI_URL>，形如 http://127.0.0.1:50527）：
1. GET <GUI_URL>/joint-model-picker/api/state 应返回 200 和 JSON，里面 provider 是 "router"，routes 非空。
2. GET <GUI_URL>/joint-model-picker 应返回 200 的 HTML 面板。
3. 用 POST <GUI_URL>/joint-model-picker/api/probe，body {"model":"<某条路由 id>"} 发一次真实请求，确认返回 ok:true 和 text。
4. 在模型选择器里确认只看到「联合模型选择器」以及 picker keep 列表里的 provider。
把每一步的返回摘要贴给我；任何一步失败就停下，不要自己改 routes.json 去"修"。
```

---

## 方式 B：手工做

1. 解压到任意目录，例如 `~/dsh-joint-model-picker`。
2. 自测：
   ```bash
   node scripts/selftest.mjs      # 21/21
   node scripts/probe-client.mjs  # 10/10
   ```
3. 装进 profile（二选一）：
   - 在有 DSH 的会话里让 agent 调 `plugin_manager action=install_bundle target=<绝对路径>`；
   - 或手工编辑 `~/.dsh/profiles/<profile>/package.json`：
     - `dependencies` 加 `"dsh-joint-model-picker": "link:<绝对路径>"`（Windows 用正斜杠）；
     - `dsh.profile.bundles` 数组加 `"dsh-joint-model-picker"`；
     - 在 `~/.dsh/profiles/<profile>/node_modules/` 里建链接（Windows 用目录联接
       `mklink /J dsh-joint-model-picker <绝对路径>`，或 PowerShell `New-Item -ItemType Junction`；
       Linux/macOS 用 `ln -s`）。
4. 路由表（可选）：把 `routes.source-machine.json` 放到 `~/.dsh/joint-model-picker/routes.json`
   （已有则先备份）。`state.json` 不要带。
5. 重启 DSH。

---

## 验证清单

- [ ] `node scripts/selftest.mjs` → 21/21
- [ ] `node scripts/probe-client.mjs` → 10/10
- [ ] `GET /joint-model-picker` → 200
- [ ] `GET /joint-model-picker/api/state` → 200，`provider: "router"`
- [ ] `POST /joint-model-picker/api/probe {"model":"<路由 id>"}` → `ok: true`
- [ ] 模型选择器里只出现「联合模型选择器」+ picker keep 列表
- [ ] `~/.dsh/joint-model-picker/state.json` 是新的（没有从旧机复制）

---

## 常见问题

- **面板 404**：插件没装进当前 profile，或没重启。先确认 `~/.dsh/profiles/<profile>/node_modules/dsh-joint-model-picker` 指向源码目录。
- **`/api/probe` 返回 501**：这个构建没有 self-check，属正常降级，不影响路由。
- **某条通道没出现**：那台机器上对应的通道插件没装或没配密钥；发现阶段它贡献 0 个模型，不影响其它通道。
- **档位显示「档位未知」**：该通道没有声明 efforts，属正常（空集合按"未知"处理，不当成"不支持"）。
