# H5 PDF Viewer

一个面向移动端的轻量 PDF 在线预览器，基于 [pdf.js v3.11.174](https://mozilla.github.io/pdf.js/)，纯静态文件，无需任何构建工具或后端服务，开箱即用。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

---

## ✨ 特性

- **零依赖**：纯 Vanilla JS，无框架，无需 Node.js / Webpack
- **懒渲染**：`IntersectionObserver` 按需渲染，100 页 PDF 稳定保持 ≤11 个 Canvas 在内存中
- **宽兼容**：iOS Safari 12+、微信 X5 内核（Chromium 87）、Android WebView、PC 浏览器
- **多级兜底**：pdf.js → Microsoft Office Online → 浏览器内嵌 → 友好提示 UI
- **下载适配**：自动识别微信/iOS/Android，分别走引导蒙层 / 新窗口 / Blob 下载
- **双指缩放**：原生 pinch-to-zoom 手势，7 档按钮缩放（50%–200%）
- **横屏自适应**：监听 `resize` / `orientationchange`，自动重算 fitWidth
- **高分屏清晰**：`devicePixelRatio` 物理像素渲染，最高 2× 防低端机 OOM

---

## 📁 文件结构

```
/pdf/
├── viewer.html          # 主入口页面
├── assets/
│   ├── viewer.css       # 样式（Flexbox + CSS Variables + safe-area）
│   ├── viewer.js        # 渲染 / 缩放 / 手势 / 下载 / 兜底逻辑（开发版）
│   └── viewer.min.js    # 压缩版（生产使用，68% 体积减少）
├── docs/
│   └── design.md        # 详细设计文档
├── README.md
└── LICENSE
```

---

## 🚀 快速开始

### 本地运行

项目为纯静态文件，任意静态服务器均可：

```bash
# 方式 1：npx serve（推荐）
npx serve .
# 访问：http://localhost:3000/pdf/?url=https://example.com/file.pdf

# 方式 2：Python
python3 -m http.server 8080
# 访问：http://localhost:8080/pdf/?url=https://example.com/file.pdf
```

### 在线预览示例

```
# 默认（不显示文件名，从第 1 页打开）
/pdf/?url=https%3A%2F%2Fm.deep-tek.com%2Falist%2Fd%2Ffiles%2Fpdf%2F10-mb.pdf

# 显示从 URL 提取的文件名
/pdf/?url=https%3A%2F%2Fm.deep-tek.com%2Falist%2Fd%2Ffiles%2Fpdf%2Ffreakonomics.pdf&showFilename=true

# 显示自定义文件名
/pdf/?url=https%3A%2F%2Fm.deep-tek.com%2Falist%2Fd%2Ffiles%2Fpdf%2Frotated.pdf&filename=%E6%97%8B%E8%BD%AC%E6%B5%8B%E8%AF%95.pdf

# 从第 10 页打开
/pdf/?url=https%3A%2F%2Fm.deep-tek.com%2Falist%2Fd%2Ffiles%2Fpdf%2Freport.pdf&page=10

# 仅展示第 3 页（禁止翻页）
/pdf/?url=https%3A%2F%2Fm.deep-tek.com%2Falist%2Fd%2Ffiles%2Fpdf%2Freport.pdf&onlyPage=3
```

---

## 🔗 URL 参数

| 参数           | 必填 | 说明                                                                                      |
| -------------- | ---- | ----------------------------------------------------------------------------------------- |
| `url`          | ✅   | PDF 文件地址，需 `encodeURIComponent` 编码                                                |
| `filename`     | 可选 | 顶栏显示的自定义文件名，同时作为下载文件名                                                |
| `showFilename` | 可选 | `true` 时显示从 URL 提取的文件名（`filename` 优先）                                       |
| `page`         | 可选 | 打开后跳转到指定页码（正整数）；超出范围自动忽略，默认从第 1 页开始                       |
| `onlyPage`     | 可选 | 仅渲染并显示第 N 页，禁止滚动翻页（正整数）；超出范围自动显示第 1 页                     |

默认不显示文件名（顶栏仅显示页码）。

### 前端构造跳转

```javascript
const pdfUrl = 'https://cdn.example.com/report.pdf';
const viewerUrl = '/pdf/?url=' + encodeURIComponent(pdfUrl);
window.open(viewerUrl, '_blank');
```

---

## 🌐 兼容性

| 平台               | 版本         | 浏览 | 下载              |
| ------------------ | ------------ | ---- | ----------------- |
| iOS Safari         | 12+          | ✅   | ✅ 新窗口         |
| 微信 iOS           | 近 2 年      | ✅   | ⚠️ 引导外部浏览器 |
| 微信 Android（X5） | Chromium 87+ | ✅   | ⚠️ 引导外部浏览器 |
| Chrome Android     | 80+          | ✅   | ✅ Blob 下载      |
| UC / 夸克          | 主流版本     | ✅   | ✅ Blob 下载      |
| PC Chrome / Edge   | 新版         | ✅   | ✅ Blob 下载      |
| 企业微信           | -            | ✅   | ⚠️ 同微信策略     |

---

## 📦 部署（Nginx）

### 构建压缩版

生产环境建议使用 `viewer.min.js`（38 KB → 12 KB，减少 68%）：

```bash
npx terser assets/viewer.js \
  --compress drop_console=false,passes=2 \
  --mangle \
  --output assets/viewer.min.js
```

然后在 `viewer.html` 中替换引用：

```html
<!-- 开发环境 -->
<script src="assets/viewer.js"></script>

<!-- 生产环境 -->
<script src="assets/viewer.min.js"></script>
```

> `drop_console=false` 保留 `console.warn`，便于线上排查问题。

### Nginx 配置

- ^~ 前缀匹配，优先级高于正则，覆盖 /pdf/ 及所有子路径

```conf

location ^~ /pdf/ {
    alias /path/to/pdf/;
    index viewer.html;
    add_header Cache-Control "no-cache";
    add_header Access-Control-Allow-Origin \*;
}

```

> **`^~` vs `=` 的区别：**
>
> | 修饰符     | 匹配范围                                | 适用场景           |
> | ---------- | --------------------------------------- | ------------------ |
> | `= /pdf/`  | 仅精确匹配 `/pdf/`，不覆盖子路径        | 路径固定且无子资源 |
> | `^~ /pdf/` | 匹配 `/pdf/` 及所有子路径，阻止正则干扰 | **推荐，更健壮**   |
>
> **CORS 要求**：PDF 文件所在服务器须返回 `Access-Control-Allow-Origin: *`，OSS/S3/COS 在控制台 CORS 配置中添加即可。

---

## 🔄 多级兜底策略

```

Level 1：pdf.js Canvas 渲染（主方案）
↓ 失败
Level 2：Microsoft Office Online / Google Docs 在线预览
↓ 失败
Level 3：浏览器原生 <embed> 渲染
↓ 失败
Level 4：友好提示 UI + 「在浏览器中打开」+「复制链接」

```

---

## 🛠 技术选型

| 模块     | 方案                         | 原因                                |
| -------- | ---------------------------- | ----------------------------------- |
| PDF 渲染 | pdf.js v3.11.174 (UMD)       | 兼容 X5 / iOS 12+，CDN 直引，零构建 |
| 渲染模式 | Canvas                       | 跨端一致性，无字体问题              |
| 框架     | 纯 Vanilla JS                | 体积小，兼容老内核                  |
| 样式     | CSS3 Flexbox + CSS Variables | 移动端友好，safe-area 适配          |

---

## 📄 License

[MIT](LICENSE) © 2026

```

```
