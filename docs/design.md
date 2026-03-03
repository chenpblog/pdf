# H5 PDF 浏览器 — 设计方案（已确认）

> 确认日期：2026-03-02

---

## 一、技术选型

| 模块     | 方案                         | 理由                           |
| -------- | ---------------------------- | ------------------------------ |
| PDF 渲染 | pdf.js CDN 稳定版 v3.x       | 官方维护、兼容性最佳           |
| 渲染模式 | Canvas                       | 跨平台一致性好，无字体问题     |
| 框架     | 纯 Vanilla JS                | 无框架依赖，体积小，兼容老内核 |
| 样式     | CSS3 Flexbox + CSS Variables | 移动端布局友好，主题可扩展     |

---

## 二、文件结构

```
/pdf/
├── viewer.html          # 主入口页面
├── assets/
│   ├── viewer.css       # 样式
│   └── viewer.js        # 逻辑（含 PDF 渲染、手势、下载）
└── docs/
    └── design.md        # 本文档
```

---

## 三、URL 路由设计

```
访问路径：  /pdf/?url={encodedPdfUrl}
```

### URL 参数说明

| 参数           | 必填 | 说明                                                                         |
| -------------- | ---- | ---------------------------------------------------------------------------- |
| `url`          | ✅   | PDF 文件地址，需 `encodeURIComponent` 编码                                   |
| `filename`     | 可选 | 顶栏显示的文件名；有则必显示，同时作为下载文件名                             |
| `showFilename` | 可选 | `true` 时显示从 URL 提取的文件名（无 `filename` 参数时生效）                 |
| `page`         | 可选 | 打开后跳转到指定页码（正整数，超出范围自动忽略）；默认从第 1 页开始           |
| `onlyPage`     | 可选 | 仅渲染并显示第 N 页，禁止滚动翻页（正整数，超出范围自动显示第 1 页）          |

默认不显示文件名（顶栏只显示页码）。

### 示例

```
# 默认：从第 1 页打开，不显示文件名
/pdf?url=https%3A%2F%2Fexample.com%2Freport.pdf

# 从第 10 页打开
/pdf?url=https%3A%2F%2Fexample.com%2Freport.pdf&page=10

# 从第 5 页打开，并显示自定义文件名
/pdf?url=https%3A%2F%2Fexample.com%2Freport.pdf&page=5&filename=2025%E5%B9%B4%E6%8A%A5.pdf

# 显示从 URL 提取的文件名
/pdf?url=https%3A%2F%2Fexample.com%2Freport.pdf&showFilename=true
```

### 解析逻辑（viewer.js）

```javascript
var pdfUrl      = decodeURIComponent(getQueryParam('url') || '');
var paramName   = getQueryParam('filename') || '';
var showName    = getQueryParam('showFilename') === 'true';
var initialPage = parseInt(getQueryParam('page') || '0', 10); // 0 = 未指定

// page 处理规则：
// - 加载完毕、占位 DOM 就绪后，直接设置 elContainer.scrollTop 跳到目标页
// - IntersectionObserver 检测到目标页进入视口后自动触发渲染
// - page <= 1 或非法值 → 忽略，从第 1 页显示
// - page > totalPages → 忽略，从第 1 页显示
```

---

## 四、跨域（CORS）处理

- PDF 所在服务端需配置响应头：
  ```
  Access-Control-Allow-Origin: *
  ```
- pdf.js 加载时启用 `withCredentials: false`（默认）
- 对于无法控制的第三方 PDF，前端无法绕过 CORS，页面将显示友好错误提示

---

## 五、核心功能设计

### 5.1 渲染策略

- **逐页 Canvas 渲染**，每页独立 `<canvas>` 元素
- **懒加载**：使用 `IntersectionObserver` 监听可视区，进入视口才渲染该页
- **内存管理**：非可视页（距当前页 ±5 页之外）销毁 Canvas 内容，保留占位 `<div>` 维持滚动高度
- **高分屏适配**：`canvas.width = viewport.width * devicePixelRatio`，CSS 缩回逻辑尺寸（最多 2x，防低端机 OOM）

#### 100 页 PDF 完整加载流程

```
阶段 1 — 结构加载（极快，毫秒级）
  pdfjsLib.getDocument({ url })
  → 仅下载 PDF 交叉引用表（xref）和页面索引
  → 不下载任何页面内容，不渲染任何 canvas

阶段 2 — 创建占位（同步，< 10ms）
  仅取第 1 页计算 fitScale 和页面尺寸
  → 循环创建 100 个占位 <div>（含三点动画）
  → 每个 div 设置正确宽高（维持滚动条真实长度）
  → 此时内存中有 0 个 canvas

阶段 3 — 按需渲染（随用户滚动渐进进行）
  IntersectionObserver（rootMargin: 200px）监听所有占位 div
  → 进入视口 → 加入渲染队列（同时加入前后各 2 页，共最多 5 页）
  → 渲染队列按「距当前页距离近优先」排序
  → 串行逐页执行 pdfDoc.getPage(n) + page.render()
  → canvas 替换占位 div 内容

阶段 4 — 内存回收（随滚动持续进行）
  每次 IntersectionObserver 更新当前页码时调用 destroyFarPages()
  → 距当前页 > 5 页的 canvas 销毁（保留 div 占位高度）
  → 渲染状态重置为 false，再次进视口时重新渲染

稳定状态下实际持有 canvas 数量（以第 50 页为例）：
  最多 11 个 canvas（第 45–55 页），其余 89 页为空占位 div
```

| 阶段     | 网络请求         | 内存占用              | 用户感知             |
| -------- | ---------------- | --------------------- | -------------------- |
| 结构加载 | 1 次（PDF 头部） | 极低                  | 显示「正在连接…」    |
| 创建占位 | 0                | 极低                  | 显示加载进度         |
| 首屏渲染 | 按需（前 3 页）  | 低                    | 首页出现，可开始阅读 |
| 滚动渲染 | 按需（每页独立） | 动态（≤11 页 canvas） | 无感知，流畅滚动     |

### 5.2 缩放功能

```
缩放档位（按钮步进）：50% → 75% → 100% → 125% → 150% → 175% → 200%
初始状态：            自适应宽度（fitWidth）
移动端手势：          双指 pinch-to-zoom（touchstart / touchmove / touchend）
```

- `[−]`：缩小一档
- `[自适应]`：重置为 fitWidth（屏幕宽度自适应）
- `[+]`：放大一档

### 5.3 页码显示

- 顶部栏实时显示：`当前页 / 总页数`
- 滚动时通过 `IntersectionObserver` 更新当前页码

### 5.4 下载功能（兼容矩阵）

```
┌──────────────────────────────────────────────────┐
│  点击下载按钮                                      │
│       ↓                                          │
│  是否微信内核（MicroMessenger UA）                 │
│    是 → 显示蒙层："请点右上角菜单 → 在浏览器中打开" │
│    否 ↓                                          │
│  是否 iOS（非微信）                                │
│    是 → window.open(pdfUrl, '_blank')             │
│         Safari 长按可存储 / 分享                   │
│    否 ↓                                          │
│  是否 Android App WebView（UA 含 "; wv)" 或 inApp=true）│
│    是 → location.href = pdfUrl（App 可在 shouldOverrideUrlLoading 拦截）│
│         同时自动复制链接到剪贴板                           │
│         Toast：「链接已复制，请在浏览器中粘贴打开以下载」    │
│         注：WebView 的 a[download]+Blob 不走系统 Download  │
│             Manager，文件不会落盘，不可使用此方式           │
│    否 ↓                                          │
│  Android 原生浏览器 / PC                         │
│    → fetch(pdfUrl) → Blob → <a download> 触发    │
│    → 失败小底 → window.open(pdfUrl, '_blank')    │
└──────────────────────────────────────────────────┘
```

**Android WebView 检测规则：**

1. UA 含 `; wv)` （Chrome 43+ 以上的 Android WebView 自动添加）
2. App 传入 URL 参数 `?inApp=true` （显式标记，再次作为小底）

**App 端需配合：**

```java
// Android 原生 WebView 需处理 _blank 链接，否则 window.open 不会跳转
webView.setWebViewClient(new WebViewClient() {
    @Override
    public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
        String url = request.getUrl().toString();
        if (url.endsWith(".pdf") || url.contains("/pdf")) {
            // 拉起系统浏览器
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            startActivity(intent);
            return true;
        }
        return false;
    }
});
```

**微信平台细化：**

- iOS 微信（WKWebView）：完全禁止下载，只能引导外部浏览器打开
- Android 微信（X5 内核）：Blob 下载支持有限，同样引导外部浏览器，显示蒙层提示
- 企业微信：同微信策略

---

## 六、UI 布局

```
┌────────────────────────────────┐
│  文件名.pdf          第 1/8 页  │  ← 顶部栏（position: fixed）
├────────────────────────────────┤
│                                │
│                                │
│         PDF 内容区              │  ← overflow-y: scroll
│       （Canvas Pages）          │    -webkit-overflow-scrolling: touch
│                                │
│                                │
├────────────────────────────────┤
│   [−]   [自适应]   [+]   [⬇]  │  ← 底部工具栏（position: fixed）
│              ▲ safe-area       │
└────────────────────────────────┘
```

**状态：**

- 加载中：全屏 loading + 进度百分比（`已加载 xx%`）
- 加载错误：友好提示文字 + 重试按钮
- 渲染错误：单页错误占位，不影响其他页

---

## 七、移动端兼容要点

| 问题                      | 解决方案                                                    |
| ------------------------- | ----------------------------------------------------------- | ------ | --------------------------------- |
| iOS Safari 橡皮筋滚动冲突 | `overscroll-behavior: contain`                              |
| 微信/刘海屏底部遮挡       | `padding-bottom: env(safe-area-inset-bottom)`               |
| 高分屏 Canvas 模糊        | `devicePixelRatio` 缩放 Canvas 物理尺寸                     |
| 大文件内存溢出            | 非可视页销毁 Canvas，保留占位高度                           |
| 横屏切换                  | 监听 `resize` / `orientationchange`，重算 fitWidth 并重渲染 |
| PDF 字体跨域              | pdf.js 内置字体降级，不依赖外部字体文件                     |
| 微信 UA 检测              | `/MicroMessenger/i.test(navigator.userAgent)`               |
| iOS UA 检测               | `/iPad                                                      | iPhone | iPod/i.test(navigator.userAgent)` |

---

## 八、兼容性目标

| 平台           | 版本     | 浏览 | 下载              |
| -------------- | -------- | ---- | ----------------- |
| iOS Safari     | 12+      | ✅   | ✅ 新窗口         |
| 微信 iOS       | 近2年    | ✅   | ⚠️ 引导外部浏览器 |
| 微信 Android   | X5       | ✅   | ⚠️ 引导外部浏览器 |
| Chrome Android | 80+      | ✅   | ✅ Blob 下载      |
| UC / 夸克      | 主流版本 | ✅   | ✅ Blob 下载      |
| PC Chrome/Edge | 新版     | ✅   | ✅ Blob 下载      |
| 企业微信       | -        | ✅   | ⚠️ 同微信策略     |

---

## 九、pdf.js 版本选型

### 9.1 三个主要版本对比

| 维度                | v3.x（3.11.174）         | v4.x（4.10.38）      | v5.x（5.4.149+）     |
| ------------------- | ------------------------ | -------------------- | -------------------- |
| 发布状态            | 停止维护（LTS 尾期）     | 过渡版本             | 当前活跃维护         |
| 模块格式            | UMD（`<script>` 直接用） | ESM（`.mjs`）        | ESM only（`.mjs`）   |
| 最低 Chrome         | ~57+                     | ~80+                 | **118+**（明确要求） |
| 最低 iOS            | Safari 12+               | Safari 14+           | Safari 16+           |
| 微信 X5 内核        | ✅ 兼容                  | ⚠️ 部分兼容          | ❌ 不兼容            |
| Android 5–6 WebView | ✅ 兼容                  | ❌                   | ❌                   |
| iOS 12–13           | ✅ 兼容                  | ⚠️                   | ❌                   |
| CDN 引入方式        | `pdf.min.js`             | `pdf.min.mjs`        | `pdf.min.mjs`        |
| API 变化            | 稳定                     | 较多 Breaking Change | 持续迭代             |
| 渲染质量            | 良好                     | 更好                 | 最佳                 |

### 9.2 版本选型结论

**本项目选用 v3.11.174**，核心原因如下。

---

#### ❌ 不选 v5.x 的原因

| 原因                                   | 详情                                                                                                                                                           |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **微信 X5 内核直接不兼容**             | 微信 Android 版内置 X5 内核，基于 Chromium 87（截至 2025 年仍大量使用）；v5.x 在构建时明确声明最低要求 Chrome 118+，差距超过 30 个大版本，运行时直接报错或白屏 |
| **iOS 12/13 用户被切断**               | v5.x 要求 Safari 16+（iOS 16）；国内 iOS 12/13 存量设备仍占约 5–10%，v5.x 无法在这些设备上运行                                                                 |
| **ESM-only，无法 `<script>` 直接引用** | v5.x 仅提供 `.mjs` ESM 模块，CDN 直接 `<script src>` 引入后 `pdfjsLib` 全局变量不存在；必须引入打包工具（Vite/Webpack），与本项目零构建的部署目标冲突          |
| **pdf.worker 需自托管**                | v5.x 官方 CDN（cdnjs）尚未收录最新版 worker，必须自行打包或上传 worker 文件，增加运维复杂度                                                                    |

---

#### ❌ 不选 v4.x 的原因

| 原因                           | 详情                                                                                                                                |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| **定位是过渡版本，已停止维护** | v4.x 发布周期极短（2024 年初到中期），官方已快速推进到 v5.x，v4.x 本身不是长期维护目标                                              |
| **大量 Breaking API 变更**     | v4.x 将核心 API 从回调/Promise 混用全面改为 async/await + ESM，同时废弃了多个 v3.x 的 UMD 全局导出方式，迁移成本高                  |
| **微信 X5 仍部分不兼容**       | v4.x 对 Chromium 80 以上有要求，X5 的 Chromium 87 勉强满足，但实测存在 Worker 初始化失败、Canvas 渲染卡顿等问题，属于非官方支持区间 |
| **无 UMD 格式**                | v4.x 同样切换到 ESM，`<script>` 标签引入行不通，需要额外 shim，与零构建目标冲突                                                     |

---

#### ✅ 选 v3.11.174 的原因

| 原因                         | 详情                                                                                                                                     |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **微信 X5 完整兼容**         | v3.x 最低要求 Chromium 57，远低于 X5 的 Chromium 87，所有 API 正常运行                                                                   |
| **iOS 12+ 全覆盖**           | 兼容 Safari 12+，可覆盖近 5 年内几乎所有 iOS 设备                                                                                        |
| **UMD 格式，零构建部署**     | `pdf.min.js` 挂载 `pdfjsLib` 全局变量，`<script>` 一行引入，静态文件直接部署到 Nginx/CDN，无需 Node.js 构建环境                          |
| **官方 CDN 齐全**            | cdnjs 和 jsdelivr 均已收录 `pdf.min.js` + `pdf.worker.min.js`，无需自托管任何文件                                                        |
| **v3.x 系列的最终稳定版**    | 3.11.174 是 v3 系列最后一个正式版本（2023-12 发布），包含完整的 Bug 修复积累，不会再有非兼容性变更，可长期锁版使用                       |
| **社区资源最丰富**           | GitHub issues、Stack Overflow 解答均以 v3.x 为主，遇到问题查找解决方案效率最高                                                           |
| **核心场景渲染质量满足需求** | 对于"展示 PDF 内容"的业务场景，v3.x Canvas 渲染质量完全达标；v4/v5 的渲染提升主要体现在复杂矢量图、特殊字体，普通文档 PDF 差异肉眼不可见 |

---

> **升级建议**：若未来业务明确要求 Android 10+、iOS 16+、微信 8.0.44+（X5 Chromium 120+），届时再评估迁移至 v5.x，渲染性能和复杂 PDF 支持会有明显提升。迁移需引入打包工具，工作量约 2–3 天。

### 9.3 CDN 依赖

```html
<!-- pdf.js 核心库（UMD 格式，直接 script 引入） -->
<script src="https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js"></script>
```

```javascript
// Worker 必须与主库版本严格一致
pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
```

**备用 CDN（cdn.jsdelivr.net，国内速度更稳定）：**

```html
<script src="https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js"></script>
```

```javascript
pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';
```

> Worker CDN 被 App WebView 拦截时，降级策略见第十一节（禁用 Worker，单线程模式）。

---

## 十、使用方法

### 10.0 本地调试

项目为纯静态文件，无需 Node.js 后端。任意静态文件服务器均可，选一种即可：

```bash
# 方式 1：npx serve（推荐，无需安装）
npx serve .
# 访问：http://localhost:3000/pdf/?url=https://example.com/file.pdf

# 方式 2：Python（系统自带）
python3 -m http.server 8080
# 访问：http://localhost:8080/pdf/?url=https://example.com/file.pdf

# 方式 3：VS Code 插件 Live Server
# 安装 "Live Server" 插件 → 右键 viewer.html → Open with Live Server
```

> **注意**：本地调试跨域 PDF 时，浏览器仍会执行 CORS 策略。如需测试本地 PDF，直接用本地服务器路径：
>
> ```
> http://localhost:8080/pdf/?url=http%3A%2F%2Flocalhost%3A8080%2Fassets%2Ftemp.pdf
> ```

### 10.1 部署方式

将以下文件放置到静态服务器或 CDN 对应路径下：

```nginx
# ?url= 是 query string，Nginx 路由只匹配路径部分 /pdf/
location ^~ /pdf/ {
    alias /Users/chenping/mac_2026/dev/pdf/;
    index viewer.html;
    add_header Cache-Control "no-cache";
    add_header Access-Control-Allow-Origin *;
}
```

> **`^~` vs `=` 的区别（为什么用 `^~` 而不是 `=`）：**
>
> | 修饰符     | 匹配方式               | 能匹配的路径                                 | 阻止正则 |
> | ---------- | ---------------------- | -------------------------------------------- | -------- |
> | `= /pdf/`  | 精确匹配               | 仅 `/pdf/`，不匹配 `/pdf/viewer.html`        | ✅       |
> | `^~ /pdf/` | 前缀匹配（优先级最高） | `/pdf/`、`/pdf/viewer.html`、`/pdf/anything` | ✅       |
>
> 本项目访问路径为 `/pdf/?url=...`，query string 对 Nginx 路由透明，实际匹配的路径只有 `/pdf/`。
> 虽然 `=` 精确匹配理论上也能工作，但：
>
> - 用 `^~` 可同时覆盖 `/pdf/viewer.html` 直接访问、子资源请求等边缘情况
> - `^~` 明确阻止后续正则 location 干扰，行为更可预期
> - 生产环境推荐 `^~`，更健壮

> **`alias` vs `root` 路径对比：**
>
> | 指令                        | 请求 `/pdf/xxx` | 实际磁盘路径                            |
> | --------------------------- | --------------- | --------------------------------------- |
> | `root /Users/.../dev/pdf`   | root + 完整URI  | `.../dev/pdf`**`/pdf/`**`xxx` ❌ 多一层 |
> | `alias /Users/.../dev/pdf/` | 去掉前缀再拼    | `.../dev/pdf/`**`xxx`** ✅ 正确         |

### 10.2 调用示例

```
# 不显示文件名
https://m.deep-tek.com/pdf/?url=https%3A%2F%2Fm.deep-tek.com%2Falist%2Fd%2Ffiles%2Fpdf%2F10-mb.pdf

# 显示从 URL 提取的文件名
https://m.deep-tek.com/pdf/?url=https%3A%2F%2Fm.deep-tek.com%2Falist%2Fd%2Ffiles%2Fpdf%2Ffreakonomics.pdf&showFilename=true

# 显示从 URL 提取的文件名
https://m.deep-tek.com/pdf/?url=https%3A%2F%2Fm.deep-tek.com%2Falist%2Fd%2Ffiles%2Fpdf%2Fskills.pdf&showFilename=true

# 显示自定义文件名
https://m.deep-tek.com/pdf/?url=https%3A%2F%2Fm.deep-tek.com%2Falist%2Fd%2Ffiles%2Fpdf%2Frotated.pdf&filename=%E6%97%8B%E8%BD%AC%E6%B5%8B%E8%AF%95.pdf
```

### 10.3 前端 / App 中跳转示例

```javascript
// 前端构造跳转链接
const pdfUrl = 'https://m.deep-tek.com/alist/d/files/pdf/freakonomics.pdf';
const viewerUrl = '/pdf/?url=' + encodeURIComponent(pdfUrl);
window.open(viewerUrl, '_blank');

// App（Android / iOS）WebView 加载
webView.loadUrl('https://m.deep-tek.com/pdf/?url=' + Uri.encode(pdfUrl));
```

### 10.4 PDF 文件的 CORS 要求

PDF 文件所在服务（CDN 或文件服务器）必须返回：

```
Access-Control-Allow-Origin: *
# 或精确指定来源
Access-Control-Allow-Origin: https://yourdomain.com
```

若为 OSS/S3/COS 等云存储，在 Bucket CORS 配置中添加允许来源即可。

---

## 十一、App 内置 WebView 兼容性

App 通过系统 WebView 打开本 PDF 浏览器时，需额外关注以下差异：

### 11.1 WebView 类型及内核

| 平台                  | 常见 WebView                 | JS 引擎        | 已知风险点                               |
| --------------------- | ---------------------------- | -------------- | ---------------------------------------- |
| Android 5–6           | System WebView (旧 Chromium) | V8 旧版        | Canvas 性能差、Worker 可能不支持         |
| Android 7+            | Chrome 自动更新的 WebView    | V8 现代        | 基本无问题                               |
| Android（腾讯系 App） | X5 内核（TBS）               | V8 定制        | Blob 下载受限，Worker CDN 跨域可能被拦截 |
| iOS 14 以下           | WKWebView                    | JavaScriptCore | Blob URL 受限、`a[download]` 无效        |
| iOS 14+               | WKWebView                    | JavaScriptCore | 基本正常，download 属性仍受限            |

### 11.2 关键兼容处理

**（1）PDF.js Worker 被 WebView 拦截问题**

部分 App 的 WebView 会拦截 CDN 请求或 Worker 线程，降级处理：

```javascript
// 优先尝试 CDN Worker，失败则 fallback 到 fake worker（单线程模式）
try {
  pdfjsLib.GlobalWorkerOptions.workerSrc = CDN_WORKER_URL;
} catch (e) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = ''; // 禁用 Worker，主线程渲染
}
```

**（2）Android 低版本 Canvas 内存限制**

- 单个 Canvas 最大尺寸限制（部分机型 4096px）
- 应对：渲染前检测 canvas 实际尺寸，超限时降低 `devicePixelRatio` 倍率（从 2x 降为 1x）

**（3）iOS WKWebView 下载限制**

- `a[download]` 属性完全无效
- `Blob URL` 无法触发保存
- 解决策略：统一走 `window.open(pdfUrl, '_blank')` 新窗口打开，由 Safari 接管

**（4）App 白名单 / CSP 限制**

如 App 配置了 WebView URL 白名单或 CSP，需将以下域名加入允许列表：

```
cdnjs.cloudflare.com          # pdf.js CDN
yourdomain.com                # 本服务域名
cdn.example.com               # PDF 文件来源域
```

**（5）App 与 H5 通信（可选扩展）**

如 App 需要知道 PDF 加载状态，可通过 `postMessage` / JSBridge 通知：

```javascript
// H5 → App：PDF 加载完成
window.ReactNativeWebView?.postMessage(JSON.stringify({ type: 'PDF_LOADED', pages: totalPages }));
// 或
window.webkit?.messageHandlers?.pdfViewer?.postMessage({ type: 'PDF_LOADED' });
```

### 11.3 App WebView 兼容性矩阵

| 场景                       | 渲染        | 缩放手势          | 下载           |
| -------------------------- | ----------- | ----------------- | -------------- |
| Android 7+ 原生 WebView    | ✅          | ✅                | ✅ Blob        |
| Android 5–6 旧 WebView     | ⚠️ 降级渲染 | ✅                | ✅ Blob        |
| **Android App WebView**    | ✅          | ✅                | ⚠️ location.href + 自动复制链接 |
| Android X5（微信/QQ/钉钉） | ✅          | ✅                | ⚠️ 引导外部    |
| iOS WKWebView（14+）       | ✅          | ✅                | ⚠️ 新窗口      |
| iOS WKWebView（12–13）     | ✅          | ✅                | ⚠️ 新窗口      |
| React Native WebView       | ✅          | ✅                | ⚠️ 需 JSBridge |
| Flutter WebView            | ✅          | ⚠️ 手势冲突需配置 | ⚠️ 需 JSBridge |

**Flutter 手势冲突解决：**

```dart
WebView(
  gestureRecognizers: {
    Factory<OneSequenceGestureRecognizer>(() => EagerGestureRecognizer()),
  },
)
```

---

## 十二、兜底方案

当 pdf.js 渲染失败或运行环境不支持时，按以下优先级依次尝试：

### 12.1 兜底策略总览

```
┌─────────────────────────────────────────────────────────────────┐
│  Level 1：pdf.js Canvas 渲染（主方案）                           │
│      ↓ 失败（Worker 报错 / CORS / 内存溢出 / 超时）              │
│  Level 2：Google Docs 在线预览（无需 CORS，外链直接渲染）         │
│      ↓ 失败（网络不通 / 被墙 / PDF URL 不可公开访问）             │
│  Level 3：浏览器原生 <embed> / <object> 渲染                     │
│      ↓ 失败（移动端浏览器不支持内嵌 PDF）                         │
│  Level 4：提示用户 + 提供「直接打开」和「复制链接」按钮            │
└─────────────────────────────────────────────────────────────────┘
```

### 12.2 Level 1 → Level 2：Google Docs 预览

```javascript
// 检测 pdf.js 加载失败后自动切换
const googleDocsUrl = `https://docs.google.com/viewer?url=${encodeURIComponent(pdfUrl)}&embedded=true`;

document.getElementById('pdf-container').innerHTML =
  `<iframe src="${googleDocsUrl}" style="width:100%;height:100%;border:none;"></iframe>`;
```

> **局限性：**
>
> - 需要目标 PDF 可公网访问
> - 中国大陆访问 Google Docs 可能受限（可替换为微软 Office Online：`https://view.officeapps.live.com/op/view.aspx?src=${url}`）

**备选：微软 Office Online（国内可访问）**

```javascript
const msViewerUrl = `https://view.officeapps.live.com/op/view.aspx?src=${encodeURIComponent(pdfUrl)}`;
```

### 12.3 Level 3：浏览器原生嵌入

```html
<!-- PC 浏览器内置 PDF 插件支持，移动端基本无效 -->
<embed src="${pdfUrl}" type="application/pdf" width="100%" height="100%" />
```

### 12.4 Level 4：最终兜底 UI

当所有渲染方案均失败时，展示友好的降级页面：

```
┌────────────────────────────────┐
│                                │
│   📄 PDF 无法在当前环境预览     │
│                                │
│   [  在浏览器中打开  ]          │
│   [  复制链接       ]          │
│                                │
│  提示：如在微信中，请点右上角    │
│  菜单选择「在浏览器中打开」      │
│                                │
└────────────────────────────────┘
```

### 12.5 错误分类与处理

错误全部由 pdf.js 自身抛出后，由 `handleLoadError()` 统一分类处理，**无需服务端预检接口**。

| 错误类型               | pdf.js 抛出              | 用户看到                     |
| ---------------------- | ------------------------ | ---------------------------- |
| 文件不存在（HTTP 404） | `MissingPDFException`    | 🔍 "PDF 文件不存在"          |
| CORS 跨域限制          | 网络/fetch 错误          | 🚫 "跨域限制，无法预览"      |
| 网络超时               | 30s 触发 triggerFallback | 重试按钮 → 仍失败则 Level 2  |
| PDF 格式损坏           | invalid/parsing 异常     | ⚠️ "文件格式异常"            |
| Worker 失败            | worker 相关错误          | 自动禁用 Worker 后单线程重试 |
| 环境不支持             | Canvas API 缺失          | 直接 Level 4                 |

> **与服务端预检的区别**：无预检时错误延迟约 1–3s（pdf.js 尝试加载后才抛出），但无需任何后端服务，可完全静态部署。

### 12.6 超时检测代码逻辑

```javascript
const LOAD_TIMEOUT = 30000; // 30秒

const timer = setTimeout(() => {
  if (!pdfLoaded) {
    fallbackToNextLevel();
  }
}, LOAD_TIMEOUT);

pdfDoc.promise
  .then(() => {
    clearTimeout(timer);
    pdfLoaded = true;
  })
  .catch((err) => {
    clearTimeout(timer);
    handleError(err);
  });
```

---

## 十三、交付物清单

| 文件                | 说明                                 |
| ------------------- | ------------------------------------ |
| `viewer.html`       | 主页面，引入 css/js                  |
| `assets/viewer.css` | 全部样式，含移动端适配               |
| `assets/viewer.js`  | PDF 渲染、缩放、手势、下载、兜底逻辑 |
| `docs/design.md`    | 本设计文档                           |

---

_方案已完整确认，可开始开发。_
