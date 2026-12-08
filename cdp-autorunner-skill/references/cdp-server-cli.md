---
name: cdp-server CLI 参考
description: cdp-server 命令参考文档，包含所有子命令、参数说明和示例。
---

# cdp-server CLI 参考文档

## 概览

`cdp-server` 是 Go 编译的单一二进制文件，零外部依赖，提供两个主要功能：

1. **daemon 管理** — WebSocket 中继服务（与 Chrome 扩展保持长连接）
2. **浏览器控制** — 通过 daemon 转发 CDP 协议命令到 Chrome 扩展，控制真实浏览器

---

## 全局用法

```
cdp-server [命令] [参数...]
cdp-server browser [子命令] [参数...]
```

---

## daemon 管理命令

管理 WS 中继服务的生命周期。

### `cdp-server start`

启动后台 daemon 进程（守护进程方式）。

```
cdp-server start
```

✅ 输出示例：
```
CDP Bridge daemon 已启动 (PID: 12345)
  WS: ws://127.0.0.1:18765
```

### `cdp-server stop`

停止后台 daemon：先请求优雅退出，等端口释放；daemon 卡死时自动强制结束进程，停不掉则以非 0 退出。未在运行时直接提示并返回 0。

```
cdp-server stop
```

✅ 输出示例：
```
daemon 已停止 (PID: 12345)
```

### `cdp-server status`

检查 daemon 运行状态。未运行时退出码为 1。

```
cdp-server status
```

✅ 输出示例：
```
daemon 正在运行 (PID: 12345)
```

### `cdp-server restart`

重启 daemon（stop + start）。

```
cdp-server restart
```

### `cdp-server daemon`

内部命令，直接在前台运行 WS 服务端（通常不手动使用，由 `start` 自动调用）。

### `cdp-server version`

显示版本信息。

```
cdp-server version
```

✅ 输出示例：
```
cdp-server v1.5.0
```

---

## browser 子命令

所有浏览器操作命令，需要通过 `cdp-server browser` 前缀调用。

### 导航与页面控制

#### `goto <url>`

导航到指定 URL，等页面加载完成（`readyState=complete` 且已切到目标页）后输出标题，典型耗时 1s 左右。导航命令失败或扩展未连接时以非 0 退出；页面无标题时输出空标题。

```
cdp-server browser goto "https://www.example.com"
```

✅ 输出格式：
```
TITLE: Example Domain
```

#### `reload`

刷新当前页面。失败时以非 0 退出。

```
cdp-server browser reload
```

✅ 输出：
```
RELOAD: ok
```

#### `scroll <像素>`

滚动页面。正数向下，负数向上。失败时以非 0 退出。

```
cdp-server browser scroll 500    # 向下滚动 500 像素
cdp-server browser scroll -200   # 向上滚动 200 像素
```

✅ 输出：
```
SCROLL: 500
```

---

### JS 执行

#### `eval <代码> [文件]`

在浏览器中执行 JS 表达式。可选将结果写入文件。

```
cdp-server browser eval "document.title"
cdp-server browser eval "document.querySelector('h1')?.textContent"
cdp-server browser eval "JSON.stringify(Array.from(...))" output.json
```

✅ 输出格式：
```
(直接输出结果值)
```

#### `exec <文件路径>`

从本地文件读取 JS 代码并执行。解决 eval 中长代码的 shell 转义问题。

```
cdp-server browser exec script.js
```

✅ 输出格式：同 `eval`。

---

### 等待

#### `wait <毫秒>`

固定等待指定毫秒数。

```
cdp-server browser wait 3000
```

#### `waitfor <选择器> [超时ms]`

等待 DOM 中指定 CSS 选择器的元素出现。使用 MutationObserver 实现，快于固定等待。

```
cdp-server browser waitfor ".item" 5000
cdp-server browser waitfor "#results" 10000
```

✅ 找到时输出：
```
FOUND: .item
```

超时时输出（非错误）：
```
TIMEOUT: .item
```

#### `wait-response <pattern> [超时ms]`

等待匹配 URL 模式的网络请求完成，返回该请求的 URL。只从调用时刻开始监听，此前已完成的请求不补；请求加载失败按错误返回。

```
cdp-server browser wait-response "api.example.com/data" 15000
```

✅ 输出格式：
```
RESPONSE: https://api.example.com/data?page=1
```

---

### 元素交互

#### `click <选择器>`

点击匹配 CSS 选择器的元素。元素不存在或命令失败时以非 0 退出。

```
cdp-server browser click ".btn-submit"
cdp-server browser click "#search-btn"
```

✅ 输出：
```
CLICK: .btn-submit
```

❌ 元素不存在时：
```
ERROR: 元素未找到: .btn-submit
```

#### `fill <选择器> <文本>`

在输入框中填入文本。自动触发 `input` 和 `change` 事件。元素不存在或命令失败时以非 0 退出。

```
cdp-server browser fill "#search" "keyword"
cdp-server browser fill "#email" "user@example.com"
```

✅ 输出：
```
FILL: #search = keyword
```

#### `hover <选择器>`

鼠标悬停到元素上（触发 mouseenter / mouseover 事件）。元素不存在或命令失败时以非 0 退出。

```
cdp-server browser hover ".menu-item"
```

✅ 输出：
```
HOVER: .menu-item
```

#### `select <选择器> <值>`

选择下拉框（`<select>`）的选项值。元素不存在或命令失败时以非 0 退出。

```
cdp-server browser select "#sort" "price"
cdp-server browser select "#per-page" "50"
```

✅ 输出：
```
SELECT: #sort = price
```

---

### 元素查询

#### `text <选择器>`

获取匹配元素的 textContent。

```
cdp-server browser text "h1"
cdp-server browser text ".title"
```

✅ 输出：
```
Page Title Here
```

#### `html <选择器>`

获取匹配元素的 outerHTML。

```
cdp-server browser html ".card"
```

✅ 输出：
```
<div class="card">...</div>
```

#### `attr <选择器> <属性名>`

获取匹配元素的指定属性值。

```
cdp-server browser attr "a.link" "href"
cdp-server browser attr "img" "src"
```

✅ 输出：
```
https://www.example.com/page
```

#### `count <选择器>`

统计匹配 CSS 选择器的元素数量。

```
cdp-server browser count ".item"
```

✅ 输出：
```
42
```

#### `css <选择器> [@属性|html]`

批量获取所有匹配元素的文本（默认）、属性值或 HTML。返回 JSON 数组。

```
# 取所有标题文本
cdp-server browser css ".item .title"

# 取所有图片的 src 属性（用 @ 前缀）
cdp-server browser css ".item img" @src

# 取所有项的 outerHTML
cdp-server browser css ".item" html
```

✅ 输出格式：
```json
["标题1", "标题2", "标题3"]
```

---

### 截图

#### `screenshot [文件]`

截取当前页面截图。不指定文件名时自动生成 `screenshot-{时间戳}.png`。

```
cdp-server browser screenshot
cdp-server browser screenshot page.png
```

✅ 输出：
```
FILE: /current/dir/screenshot-1719298800000.png
```

---

### 标签页管理

#### `new-tab [url]`

新建标签页，可选指定初始 URL。

```
cdp-server browser new-tab
cdp-server browser new-tab "https://www.example.com"
```

✅ 输出：
```
NEW-TAB: {targetId}
```

#### `switch-tab <索引>`

切换到指定索引的标签页（从 0 开始）。索引越界时报错并以非 0 退出。需扩展 v2.4.1 及以上。

```
cdp-server browser switch-tab 0
cdp-server browser switch-tab 1
```

✅ 输出：
```
SWITCH-TAB: ok
```

#### `close-tab [targetId]`

关闭标签页。不指定参数时关闭当前活动标签页（需扩展 v2.4.1 及以上）；指定 `targetId` 时按 targetId 精确关闭，**并发安全**——扩展端通过 `chrome.debugger.getTargets()` 反查 tabId 后关闭，不会误关其他并发单元的活动标签页。关闭失败时以非 0 退出。

```
# 关闭当前活动标签页（旧行为）
cdp-server browser close-tab

# 按 targetId 精确关闭（并发清理，推荐）
cdp-server browser close-tab {targetId}
```

✅ 输出（指定 targetId 时）：
```
CLOSE-TAB: {targetId}
```

✅ 输出（未指定参数时）：
```
CLOSE-TAB: ok
```

---

### 多 target 并发操作

`new-tab` 返回的 `targetId` 可被 `goto-target` / `eval-target` / `waitfor-target` 复用，从而在**多个独立标签页上并行执行**，互不干扰。这是实现多 Worker 并发的核心机制。

> 原理：每个 target 操作走 `chrome.debugger.attach({targetId}) → 操作 → detach`，不同 target 之间完全独立、可并行；同一 target 上的操作按到达顺序排队（一个 target 同时只能挂一个调试会话）。同时进行的 attach 类操作上限 8 条，超出的排队等待，不会报错。

#### `goto-target <targetId> <url>`

在指定 target 上导航，等页面加载完成后输出标题（判定条件与 `goto` 相同）。

```
cdp-server browser goto-target {targetId} "https://www.example.com"
```

✅ 输出格式：
```
TITLE: Example Domain
```

#### `eval-target <targetId> <代码> [文件]`

在指定 target 上执行 JS 表达式。可选将结果写入文件。

```
cdp-server browser eval-target {targetId} "document.title"
cdp-server browser eval-target {targetId} "JSON.stringify(...)" output.json
```

✅ 输出格式：同 `eval`（直接输出结果值）。

#### `waitfor-target <targetId> <选择器> [超时ms]`

在指定 target 上等待 DOM 中指定 CSS 选择器的元素出现。

```
cdp-server browser waitfor-target {targetId} ".item" 5000
```

✅ 找到时输出：
```
FOUND: .item
```

超时时输出（非错误）：
```
TIMEOUT: .item
```

#### 并发工作流示例

```bash
# 1. 为每个 Worker 创建独立标签页，保存各自的 targetId
T1=$(cdp-server browser new-tab "about:blank" | sed 's/NEW-TAB: //')
T2=$(cdp-server browser new-tab "about:blank" | sed 's/NEW-TAB: //')

# 2. 各 target 独立导航（真正并行，互不干扰）
cdp-server browser goto-target "$T1" "https://www.example.com/page1"
cdp-server browser goto-target "$T2" "https://www.example.com/page2"

# 3. 各 target 独立执行 JS
cdp-server browser eval-target "$T1" "document.title"
cdp-server browser eval-target "$T2" "document.title"

# 4. 结束后按 targetId 精确关闭各标签页（并发安全，不误关其他 Worker 的标签页）
cdp-server browser close-tab "$T1"
cdp-server browser close-tab "$T2"
```

---

### 批量执行（`batch`）

在一次进程、一条 WS 连接上顺序执行多条命令，省掉每条命令建连的开销。命令文件是 JSON 数组，每项 `cmd` 为命令名、`args` 为参数数组：

```json
[
  {"cmd": "goto", "args": ["https://www.example.com"]},
  {"cmd": "waitfor", "args": [".content", "8000"]},
  {"cmd": "css", "args": [".item .title"]}
]
```

```
cdp-server browser batch steps.json
```

✅ 每条命令输出一行 JSON：
```
{"cmd":"goto","index":0,"ok":true,"output":"TITLE: Example Domain"}
{"cmd":"css","index":1,"ok":true,"output":["标题一","标题二"]}
```

❌ 任一条失败即中止，后续命令不执行，退出码非 0：
```
{"cmd":"click","error":"元素未找到: .btn","index":1,"ok":false}
ERROR: 第 2 条 click 失败: 元素未找到: .btn
```

`frame` 与 `batch` 本身不能出现在命令文件里；其余命令（含 `wait` / `waitfor` / `screenshot`）都可用。每条命令沿用各自超时，批处理整体不设上限。

---

### iframe 操作（`frame` 子命令）

在 iframe 中执行操作。自动判断同域/跨域（OOPIF）iframe，对用户透明。

**内部流程（跨域）：**
1. 父页面获取 iframe src，滚动触发加载
2. `chrome.debugger.getTargets()` 找到 OOPIF 目标
3. `chrome.debugger.attach({targetId})` 附着到 OOPIF
4. 发送 CDP 命令直接操作 iframe 内 DOM

同域 iframe 不走 OOPIF，直接用 `contentDocument` 访问，性能更优。同域时表达式里的 `document` 指向 iframe 文档，`window` / `location` 仍属父页面。

#### `frame <iframe选择器> eval <代码>`

在 iframe 中执行任意 JS 表达式。

```
cdp-server browser frame "#desc_ifr" eval "document.title"
cdp-server browser frame "#myframe" eval "document.querySelector('h1')?.textContent"
```

✅ 输出：JS 表达式的结果值。

#### `frame <iframe选择器> text <选择器>`

获取 iframe 内匹配元素的 textContent。

```
cdp-server browser frame "#desc_ifr" text "#policybox"
cdp-server browser frame "#myframe" text "h1"
```

#### `frame <iframe选择器> html <选择器>`

获取 iframe 内匹配元素的 outerHTML。

```
cdp-server browser frame "#desc_ifr" html "title"
```

#### `frame <iframe选择器> click <选择器>`

点击 iframe 内匹配的元素。元素不存在时明确报错。

```
cdp-server browser frame "#desc_ifr" click "label[for='tab4']"
```

✅ 输出：
```
CLICK: label[for='tab4']
```

❌ 元素不存在时：
```
ERROR: 元素未找到: #nonexistent
```

#### `frame <iframe选择器> fill <选择器> <文本>`

在 iframe 内的输入框中填入文本。

```
cdp-server browser frame "#desc_ifr" fill "#search" "keyword"
```

✅ 输出：
```
FILL: #search = keyword
```

#### `frame <iframe选择器> css <选择器> [@属性|html]`

批量提取 iframe 内所有匹配元素的数据。默认取文本，支持 @属性 和 html 模式。返回 JSON 数组。

```
# 取所有 h1 文本
cdp-server browser frame "#desc_ifr" css "h1"

# 取所有图片 src
cdp-server browser frame "#desc_ifr" css "img" @src

# 取所有项 HTML
cdp-server browser frame "#desc_ifr" css ".item" html
```

✅ 输出格式：
```json
["值1", "值2", "值3"]
```

---

## 组合使用示例

### 批量提取列表数据

```bash
# 1. 启动 daemon（如未运行）
cdp-server start

# 2. 导航到目标页面
cdp-server browser goto "https://www.example.com/list"

# 3. 等待列表渲染
cdp-server browser waitfor ".item" 5000

# 4. 统计总数
cdp-server browser count ".item"

# 5. 提取标题列表
cdp-server browser css ".item .title"

# 6. 截图
cdp-server browser screenshot
```

### 等待 API 响应

```bash
cdp-server browser goto "https://www.example.com"
cdp-server browser wait-response "api.example.com" 10000
```

### 多标签页操作

```bash
cdp-server browser goto "https://www.example.com/page1"
cdp-server browser new-tab "https://www.example.com/page2"
cdp-server browser switch-tab 0
cdp-server browser close-tab
```

---

## 错误处理

| 现象 | 原因 | 解决方案 |
|:-----|:-----|:---------|
| `ERROR: 连接 daemon 失败` | daemon 未运行 | `cdp-server start` |
| `ERROR: 扩展未连接` | Chrome 扩展未加载或 SW 休眠 | 检查 chrome://extensions |
| `ERROR: 命令超时 (Xs)` | **① 扩展未连接（最常见，见下）② 页面真的慢** | **先探扩展在线，再考虑加 wait** |
| `ERROR: 元素未找到: <选择器>` | `click`/`fill`/`hover`/`select` 的选择器没匹配到元素 | 先用 `count` 验命中数，再修选择器 |
| 返回空结果 | `text`/`html`/`attr` 的选择器不匹配（这三条不报错） | 同上 |

### ⚠️ 「命令超时」的真实含义

**v1.3.1 起已修复。** 旧版本在扩展未连接时，daemon 回的错误没带 `id`，客户端按 id 匹配不到就丢弃 → **静默挂满整个超时**再报 `命令超时 (Xs)`，看起来像页面慢，其实是扩展没连上。

实测复现（旧版本）：`start` 起 daemon 后立刻 `browser eval "1+1"` → `ERROR: 命令超时 (30s)`，**实际耗时 30449 ms**。

先探扩展在不在线：

```bash
cdp-server browser new-tab "about:blank"   # 秒回 = 在线；超时 = 没连上
```

### 超时值不是统一的 30s

`defaultTimeout = 30s` 只是兜底，实际每条命令自己传：

| 超时 | 命令 |
|--:|:--|
| 30s | `eval` · `exec` · `goto-target` · `eval-target` |
| 15s | `new-tab` · `close-tab` |
| 10s | `click` · `fill` · `text` · `html` · `attr` · `count` |
| 5s | `scroll` · `hover` |
| `timeoutMs+2s` | `waitfor` · `waitfor-target`（默认 12s） |
| 每条各自算 | `batch`（整体无上限） |

命令超时被 kill 的是 cdp-server 子进程，**扩展端不受影响** —— 页面上的操作可能还在跑，重试前先 `wait` 一下。


