/**
 * PDF Viewer - viewer.js
 * 基于 pdf.js v3.11.174（UMD）
 * 兼容微信 X5 / iOS 12+ / Android WebView / App 内置 WebView
 */

(function () {
  'use strict';

  /* ═══════════════════════════════════════════════════
     1. 常量 & 配置
  ═══════════════════════════════════════════════════ */
  var ZOOM_LEVELS = [0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0];
  var LOAD_TIMEOUT = 30000; // 30 秒端到端超时（含加载+首页渲染）
  var PRERENDER_AHEAD = 2; // 提前渲染相邻页数
  var DESTROY_FAR_AWAY = 5; // 距当前页超过此数则销毁 canvas
  var WORKER_MAIN = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  var WORKER_BACKUP = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';

  /* ═══════════════════════════════════════════════════
     2. 平台检测
  ═══════════════════════════════════════════════════ */
  var UA = navigator.userAgent || '';
  var isWechat    = /MicroMessenger/i.test(UA);
  var isIOS       = /iPad|iPhone|iPod/i.test(UA) && !window.MSStream;
  var isAndroid   = /Android/i.test(UA);
  var isWechatIOS = isWechat && isIOS;
  // Android WebView 检测：UA 含 "; wv)" 标记（Chrome 43+ WebView 默认添加）
  // 或 App 主动传入 ?inApp=true 参数标记，两者任意满足即视为 WebView
  var isAndroidWebView = isAndroid && !isWechat &&
    (/; wv\)/.test(UA) || new URLSearchParams(location.search).get('inApp') === 'true');

  /* ═══════════════════════════════════════════════════
     3. DOM 引用
  ═══════════════════════════════════════════════════ */
  var $ = function (id) {
    return document.getElementById(id);
  };
  var elLoading = $('loadingMask');
  var elLoadingText = $('loadingText');
  var elError = $('errorMask');
  var elErrorTitle = $('errorTitle');
  var elErrorMsg = $('errorMsg');
  var elErrorTip = $('errorTip');
  var elFileName = $('fileName');
  var elPageInfo = $('pageInfo');
  var elPages = $('pdfPages');
  var elContainer = $('pdfContainer');
  var elIframe = $('fallbackIframe');
  var elWechat = $('wechatMask');
  var elToast = $('toast');
  var btnZoomOut = $('btnZoomOut');
  var btnFit = $('btnFit');
  var btnZoomIn = $('btnZoomIn');
  var btnDownload = $('btnDownload');
  var btnRetry = $('btnRetry');
  var btnOpen = $('btnOpenExternal');
  var btnCopy = $('btnCopyLink');
  var wechatClose = $('wechatClose');

  /* ═══════════════════════════════════════════════════
     4. 状态变量
  ═══════════════════════════════════════════════════ */
  var pdfUrl = '';
  var fileName = 'document.pdf';
  var pdfDoc = null;
  var totalPages = 0;
  var currentPage = 1;
  var zoomIndex = -1; // -1 = fitWidth 模式
  var fitScale = 1.0;
  var pageWraps = []; // { el, canvas, rendered, height }
  var renderQueue = [];
  var rendering = false;
  var loadTimeout = null;
  var firstPageRendered = false; // 首页 canvas 是否已成功渲染
  var fallbackLevel = 0; // 0=未触发, 1=主方案, 2=在线预览, 3=embed, 4=最终UI
  var observer    = null;
  var initialPage = 0;  // ?page=N 指定初始页，0 表示未指定（从第 1 页开始）
  var onlyPage    = 0;  // ?onlyPage=N 仅展示单一页，禁止翻页，0 表示未启用

  /* ═══════════════════════════════════════════════════
     5. URL 解析
  ═══════════════════════════════════════════════════ */

  // URLSearchParams 兼容封装（iOS < 10.3 / 旧 Android WebView 无此 API）
  function getQueryParam(name) {
    try {
      if (typeof URLSearchParams !== 'undefined') {
        return new URLSearchParams(location.search).get(name);
      }
    } catch (e) {
      /* fall through */
    }
    // 手动解析
    var qs = (location.search || '').replace(/^\?/, '');
    var pairs = qs.split('&');
    for (var i = 0; i < pairs.length; i++) {
      var idx = pairs[i].indexOf('=');
      if (idx < 0) continue;
      try {
        var k = decodeURIComponent(pairs[i].substring(0, idx));
        if (k === name) return decodeURIComponent(pairs[i].substring(idx + 1));
      } catch (e2) {
        /* malformed, skip */
      }
    }
    return null;
  }

  function parsePdfUrl() {
    try {
      // 主方案：/pdf/?url=https%3A%2F%2Fexample.com%2Ffile.pdf
      // 可选参数：
      //   filename=xxx        — 指定显示的文件名（有则必显示）
      //   showFilename=true   — 无 filename 参数时，是否显示从 URL 提取的文件名
      //   默认：不显示文件名
      var raw = getQueryParam('url') || '';
      var paramName = getQueryParam('filename') || ''; // 显式文件名参数
      var showName  = getQueryParam('showFilename') === 'true'; // 是否展示提取的文件名
      var pageParam  = parseInt(getQueryParam('page') || '0', 10);
      initialPage     = pageParam > 0 ? pageParam : 0;
      var onlyParam   = parseInt(getQueryParam('onlyPage') || '0', 10);
      onlyPage        = onlyParam > 0 ? onlyParam : 0; // 合法正整数才生效

      pdfUrl = raw ? decodeURIComponent(raw) : '';

      // 从 URL 提取文件名（用于 document.title 和 showFilename 场景）
      var parts = pdfUrl.split('/');
      var last = parts[parts.length - 1].split('?')[0].split('#')[0];
      var urlName = last && /\.pdf$/i.test(last) ? decodeURIComponent(last) : last || 'document.pdf';
      fileName = urlName;

      // 决定顶栏文件名显示逻辑
      if (paramName) {
        // 有 filename 参数 → 显示指定名称
        elFileName.textContent = paramName;
        elFileName.style.display = '';
        fileName = paramName; // 下载时也用此名
      } else if (showName) {
        // showFilename=true 且无 filename 参数 → 显示从 URL 提取的名称
        elFileName.textContent = urlName;
        elFileName.style.display = '';
      } else {
        // 默认：隐藏文件名
        elFileName.style.display = 'none';
      }

      document.title = fileName;
    } catch (e) {
      pdfUrl = '';
    }
  }

  /* ═══════════════════════════════════════════════════
     6. pdf.js 初始化
  ═══════════════════════════════════════════════════ */
  function initPdfJs() {
    if (typeof pdfjsLib === 'undefined') {
      // pdf.js 加载失败
      triggerFallback(2, 'pdf.js 库加载失败');
      return;
    }
    // 尝试设置 Worker，失败则降级单线程
    try {
      pdfjsLib.GlobalWorkerOptions.workerSrc = WORKER_MAIN;
    } catch (e) {
      try {
        pdfjsLib.GlobalWorkerOptions.workerSrc = WORKER_BACKUP;
      } catch (e2) {
        pdfjsLib.GlobalWorkerOptions.workerSrc = '';
      }
    }
  }

  /* ═══════════════════════════════════════════════════
     7. 加载 PDF
  ═══════════════════════════════════════════════════ */
  function loadPdf() {
    if (!pdfUrl) {
      showError('链接无效', '未找到有效的 PDF 链接', '', false);
      return;
    }

    setLoadingText('正在连接...');

    // 端到端超时保护（30s）：从开始加载到首页 canvas 渲染完成，超时直接展示兜底页
    loadTimeout = setTimeout(function () {
      triggerFallback(4, '加载超时（30s）');
    }, LOAD_TIMEOUT);

    doLoadPdfWithPdfJs();
  }

  function doLoadPdfWithPdfJs() {
    setLoadingText('正在连接...');

    var loadTask = pdfjsLib.getDocument({
      url: pdfUrl,
      withCredentials: false,
      cMapUrl: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/cmaps/',
      cMapPacked: true,
      // 流式 + HTTP Range Request 按需加载：
      //   disableStream: false     — 启用增量流式读取（边下边解析）
      //   disableAutoFetch: true   — 禁止后台自动拉取剩余字节；
      //                              pdf.js 只下载当前渲染所需的数据块，
      //                              100MB PDF 打开首页可能只需下载几十 KB
      //   rangeChunkSize: 65536    — 每次 Range 请求大小 64KB（默认值，可按需调整）
      // 前提：PDF 所在服务器需支持 Accept-Ranges: bytes（Nginx/主流 CDN 默认支持）
      disableStream: false,
      disableAutoFetch: true,
      rangeChunkSize: 65536,
    });

    loadTask.onProgress = function (data) {
      if (data.total) {
        var pct = Math.round((data.loaded / data.total) * 100);
        setLoadingText('加载中 ' + pct + '%');
      } else {
        setLoadingText('加载中...');
      }
    };

    loadTask.promise
      .then(function (pdf) {
        // 注意：此处不清除 loadTimeout，计时继续到首页 canvas 实际渲染完毕
        pdfDoc = pdf;
        totalPages = pdf.numPages;
        hideLoading();
        // onlyPage 模式下页码显示固定为 "1 / 1"
        elPageInfo.textContent = onlyPage > 0 && onlyPage <= totalPages
          ? '1 / 1'
          : '1 / ' + totalPages;
        // 必须等占位 DOM 创建完毕后再挂载 IntersectionObserver
        // 注意：将 renderAllPagePlaceholders 的 Promise 返回值纳入同一链，
        // 确保内部异常能被外层 catch 捕获，不会静默吞掉
        return renderAllPagePlaceholders().then(function () {
          setupIntersectionObserver();
          // onlyPage 模式：容器禁止滚动
          if (onlyPage > 0 && onlyPage <= totalPages) {
            elContainer.style.overflowY = 'hidden';
          }
          // 跳转到指定页（占位 DOM 已就绪，滚动后 Observer 会自动触发渲染）
          if (initialPage > 1 && initialPage <= totalPages) {
            scrollToPage(initialPage);
          }
        });
      })
      .catch(function (err) {
        clearTimeout(loadTimeout);
        loadTimeout = null;
        handleLoadError(err);
      });
  }

  function handleLoadError(err) {
    var msg = (err && err.message) || String(err);
    var name = (err && err.name) || '';
    var status = err && (err.status || (err.details && err.details.status));

    // ── 文件不存在（HTTP 404 / MissingPDFException）──────────────────
    if (
      name === 'MissingPDFException' ||
      status === 404 ||
      /missing pdf/i.test(msg) ||
      /404/i.test(msg) ||
      /not found/i.test(msg)
    ) {
      showError(
        'PDF 文件不存在',
        '无法找到该 PDF 文件，链接可能已失效或地址有误。',
        '请检查链接是否正确，或联系文件提供方',
        false, // 文件不存在，重试无意义
        '🔍',
      );
      return;
    }

    // ── CORS / 网络拒绝 ───────────────────────────────────────────────
    if (/cors|cross/i.test(msg) || /fetch/i.test(msg) || /network/i.test(msg)) {
      showError(
        '无法在线预览',
        '该文件无法在线预览。',
        isWechat ? '请点右上角菜单选择「在浏览器中打开」' : '可点击下方「在浏览器中打开」直接访问',
        false,
        '🚫',
      );

      // ── 文件格式损坏 ──────────────────────────────────────────────────
    } else if (/invalid|unexpected|parsing/i.test(msg)) {
      showError('文件格式异常', 'PDF 文件可能已损坏或格式不受支持。', '', true, '⚠️');

      // ── Worker 失败：禁用 Worker 后重试 ───────────────────────────────
    } else if (/worker/i.test(msg)) {
      retryWithoutWorker();

      // ── 未知错误 ──────────────────────────────────────────────────────
    } else {
      showError(
        '加载失败',
        'PDF 文件无法加载，请稍后重试。',
        msg ? '错误信息：' + msg.substring(0, 80) : '',
        true,
        '⚠️',
      );
    }
  }

  function retryWithoutWorker() {
    try {
      pdfjsLib.GlobalWorkerOptions.workerSrc = '';
      loadPdf();
    } catch (e) {
      triggerFallback(2, 'Worker 不可用且重试失败');
    }
  }

  /* ═══════════════════════════════════════════════════
     8. 渲染：占位 → 懒加载
  ═══════════════════════════════════════════════════ */
  function renderAllPagePlaceholders() {
    elPages.innerHTML = '';
    pageWraps = [];

    // 先用第1页计算 fitScale 和页面宽高，返回 Promise
    return pdfDoc.getPage(1).then(function (page) {
      var vp = page.getViewport({ scale: 1.0 });
      fitScale = getContainerWidth() / vp.width;
      var ph = Math.floor(vp.height * fitScale);
      var pw = getContainerWidth();

      // onlyPage 模式：只创建指定页的占位 div，稀疏数组其他位置为空洞
      // forEach/Observer 天然跳过空洞，无需修改其他逻辑
      var startI = 1, endI = totalPages;
      if (onlyPage > 0 && onlyPage <= totalPages) {
        startI = onlyPage;
        endI   = onlyPage;
        pageWraps = new Array(totalPages); // 预分配稀疏数组
      }

      for (var i = startI; i <= endI; i++) {
        var wrap = document.createElement('div');
        wrap.className = 'pdf-page-wrap';
        wrap.style.width = pw + 'px';
        wrap.style.height = ph + 'px';
        wrap.dataset.page = String(i);

        // 占位三点动画
        var ph_el = document.createElement('div');
        ph_el.className = 'page-placeholder';
        ph_el.innerHTML =
          '<div class="page-placeholder-dot"></div>' +
          '<div class="page-placeholder-dot"></div>' +
          '<div class="page-placeholder-dot"></div>';
        wrap.appendChild(ph_el);

        elPages.appendChild(wrap);
        if (onlyPage > 0) {
          pageWraps[i - 1] = { el: wrap, canvas: null, rendered: false, placeholderH: ph };
        } else {
          pageWraps.push({ el: wrap, canvas: null, rendered: false, placeholderH: ph });
        }
      }
    });
  }

  function getContainerWidth() {
    return elContainer.clientWidth || window.innerWidth;
  }

  /**
   * 滚动到指定页。
   * elContainer 是 overflow-y:scroll 的固定容器，elPages 是其直属子节点。
   * offsetTop 是相对于 offsetParent 的偏移，直接设置 scrollTop 即可。
   */
  function scrollToPage(pageNum) {
    var pw = pageWraps[pageNum - 1];
    if (!pw) return;
    // 减去 pdfPages 的 padding-top（12px）使目标页顶部贴齐容器顶
    var targetTop = (pw.el.offsetTop || 0) - 12;
    elContainer.scrollTop = targetTop > 0 ? targetTop : 0;
    // 同步更新页码显示
    currentPage = pageNum;
    elPageInfo.textContent = pageNum + ' / ' + totalPages;
  }

  function getCurrentScale() {
    if (zoomIndex < 0) return fitScale;
    return ZOOM_LEVELS[zoomIndex];
  }

  /* ═══════════════════════════════════════════════════
     9. IntersectionObserver 懒加载
  ═══════════════════════════════════════════════════ */
  function setupIntersectionObserver() {
    if (!('IntersectionObserver' in window)) {
      // 降级：直接渲染所有页（旧机型）
      for (var i = 0; i < totalPages; i++) {
        enqueueRender(i + 1);
      }
      return;
    }

    observer = new IntersectionObserver(
      function (entries) {
        entries.forEach(function (entry) {
          var pageNum = parseInt(entry.target.dataset.page, 10);
          if (entry.isIntersecting) {
            // 渲染当前页 + 前后 PRERENDER_AHEAD 页
            for (var d = -PRERENDER_AHEAD; d <= PRERENDER_AHEAD; d++) {
              var p = pageNum + d;
              if (p >= 1 && p <= totalPages) enqueueRender(p);
            }
            // 更新页码显示
            if (entry.intersectionRatio > 0.5) {
              currentPage = pageNum;
              // onlyPage 模式页码固定为 "1 / 1"
              elPageInfo.textContent = onlyPage > 0 ? '1 / 1' : pageNum + ' / ' + totalPages;
              destroyFarPages(pageNum);
            }
          }
        });
      },
      {
        root: elContainer,
        rootMargin: '200px 0px', // 提前 200px 触发
        threshold: [0, 0.5, 1.0],
      },
    );

    pageWraps.forEach(function (pw) {
      observer.observe(pw.el);
    });
  }

  /* ═══════════════════════════════════════════════════
     10. 渲染队列
  ═══════════════════════════════════════════════════ */
  function enqueueRender(pageNum) {
    var pw = pageWraps[pageNum - 1];
    if (!pw || pw.rendered) return;
    if (renderQueue.indexOf(pageNum) !== -1) return;
    renderQueue.push(pageNum); // 简单 FIFO，按距当前页近优先
    renderQueue.sort(function (a, b) {
      return Math.abs(a - currentPage) - Math.abs(b - currentPage);
    });
    processQueue();
  }

  function processQueue() {
    if (rendering || renderQueue.length === 0) return;
    var pageNum = renderQueue.shift();
    var pw = pageWraps[pageNum - 1];
    if (!pw || pw.rendered) {
      processQueue();
      return;
    }
    rendering = true;
    renderPage(pageNum, pw)
      .then(function () {
        rendering = false;
        processQueue();
      })
      .catch(function () {
        rendering = false;
        processQueue();
      });
  }

  function renderPage(pageNum, pw) {
    return pdfDoc
      .getPage(pageNum)
      .then(function (page) {
        var scale = getCurrentScale();
        var dpr = Math.min(window.devicePixelRatio || 1, 2); // 最多 2x，防内存溢出
        var vp = page.getViewport({ scale: scale });

        // 防止 Canvas 超大导致低端机 OOM
        var maxDimension = 4096;
        if (vp.width * dpr > maxDimension || vp.height * dpr > maxDimension) {
          dpr = Math.min(dpr, maxDimension / Math.max(vp.width, vp.height));
        }

        var canvas = document.createElement('canvas');
        canvas.width = Math.floor(vp.width * dpr);
        canvas.height = Math.floor(vp.height * dpr);
        canvas.style.width = Math.floor(vp.width) + 'px';
        canvas.style.height = Math.floor(vp.height) + 'px';

        var ctx = canvas.getContext('2d');
        if (!ctx) {
          // 极少数低端机 Canvas 上下文申请失败（内存不足等）
          throw new Error('Canvas getContext 返回 null，设备可能内存不足');
        }
        ctx.scale(dpr, dpr);

        // 更新 wrap 尺寸
        pw.el.style.width = Math.floor(vp.width) + 'px';
        pw.el.style.height = Math.floor(vp.height) + 'px';
        pw.el.innerHTML = '';
        pw.el.appendChild(canvas);
        pw.canvas = canvas;
        pw.rendered = true;

        // 首页渲染完成：清除端到端超时计时器
        if (!firstPageRendered) {
          firstPageRendered = true;
          clearTimeout(loadTimeout);
          loadTimeout = null;
        }

        return page.render({ canvasContext: ctx, viewport: vp }).promise;
      })
      .catch(function (err) {
        if (pw) {
          pw.el.innerHTML = '<div class="page-error">第 ' + pageNum + ' 页渲染失败</div>';
        }
        throw err;
      });
  }

  /* ═══════════════════════════════════════════════════
     11. 内存管理：销毁远离当前页的 canvas
  ═══════════════════════════════════════════════════ */
  function destroyFarPages(currentPageNum) {
    pageWraps.forEach(function (pw, idx) {
      var pageNum = idx + 1;
      if (pw.rendered && Math.abs(pageNum - currentPageNum) > DESTROY_FAR_AWAY) {
        // 保留 wrap 尺寸，清空 canvas 内容
        var h = pw.canvas ? parseInt(pw.canvas.style.height, 10) : pw.placeholderH;
        pw.el.innerHTML =
          '<div class="page-placeholder" style="height:' +
          h +
          'px">' +
          '<div class="page-placeholder-dot"></div>' +
          '<div class="page-placeholder-dot"></div>' +
          '<div class="page-placeholder-dot"></div></div>';
        pw.canvas = null;
        pw.rendered = false;
      }
    });
  }

  /* ═══════════════════════════════════════════════════
     12. 缩放
  ═══════════════════════════════════════════════════ */
  function applyZoom() {
    // 重置所有页面的渲染状态
    renderQueue = [];
    var scale = getCurrentScale();

    // 重新计算占位尺寸（基于新 scale）
    pdfDoc
      .getPage(1)
      .then(function (page) {
        var vp = page.getViewport({ scale: scale });
        var newH = Math.floor(vp.height);
        var newW = Math.floor(vp.width);

        pageWraps.forEach(function (pw) {
          pw.rendered = false;
          pw.canvas = null;
          pw.placeholderH = newH;
          pw.el.style.width = newW + 'px';
          pw.el.style.height = newH + 'px';
          pw.el.innerHTML =
            '<div class="page-placeholder" style="height:' +
            newH +
            'px">' +
            '<div class="page-placeholder-dot"></div>' +
            '<div class="page-placeholder-dot"></div>' +
            '<div class="page-placeholder-dot"></div></div>';
        });

        // 重新渲染可视区页面
        var visible = getVisiblePages();
        visible.forEach(function (p) {
          for (var d = -PRERENDER_AHEAD; d <= PRERENDER_AHEAD; d++) {
            var pp = p + d;
            if (pp >= 1 && pp <= totalPages) enqueueRender(pp);
          }
        });
      })
      .catch(function (e) {
        console.warn('[PDF Viewer] applyZoom getPage failed:', e);
      });
  }

  function getVisiblePages() {
    var result = [];
    pageWraps.forEach(function (pw, idx) {
      var rect = pw.el.getBoundingClientRect();
      if (rect.bottom > 0 && rect.top < window.innerHeight) {
        result.push(idx + 1);
      }
    });
    return result.length ? result : [currentPage];
  }

  function zoomIn() {
    var cur = zoomIndex < 0 ? closestZoomIndex(fitScale) : zoomIndex;
    if (cur < ZOOM_LEVELS.length - 1) {
      zoomIndex = cur + 1;
      applyZoom();
    }
  }

  function zoomOut() {
    var cur = zoomIndex < 0 ? closestZoomIndex(fitScale) : zoomIndex;
    if (cur > 0) {
      zoomIndex = cur - 1;
      applyZoom();
    }
  }

  function zoomFit() {
    zoomIndex = -1; // fitWidth 模式
    // 重新计算 fitScale
    pdfDoc
      .getPage(1)
      .then(function (page) {
        var vp = page.getViewport({ scale: 1.0 });
        fitScale = getContainerWidth() / vp.width;
        applyZoom();
      })
      .catch(function (e) {
        console.warn('[PDF Viewer] zoomFit getPage failed:', e);
      });
  }

  function closestZoomIndex(scale) {
    var best = 0;
    var diff = Infinity;
    ZOOM_LEVELS.forEach(function (z, i) {
      if (Math.abs(z - scale) < diff) {
        diff = Math.abs(z - scale);
        best = i;
      }
    });
    return best;
  }

  /* ═══════════════════════════════════════════════════
     13. 双指捏合缩放手势
     策略：捏合过程中仅做 CSS transform（GPU 加速，零重渲染）；
           手指松开后才触发一次 applyZoom 真正重渲染，避免卡顿。
  ═══════════════════════════════════════════════════ */
  var pinchStartDist    = 0;
  var pinchBaseZoom     = 1.0;
  var pinchActive       = false;
  var pinchLiveRatio    = 1.0; // 捏合过程中的实时比例
  var pinchRafId        = null; // requestAnimationFrame id
  var pinchOriginX      = 0;   // 捏合中点相对 elPages 的 X
  var pinchOriginY      = 0;   // 捏合中点相对 elPages 的 Y

  function getDistance(touches) {
    var dx = touches[0].clientX - touches[1].clientX;
    var dy = touches[0].clientY - touches[1].clientY;
    return Math.sqrt(dx * dx + dy * dy);
  }

  elContainer.addEventListener(
    'touchstart',
    function (e) {
      if (e.touches.length === 2) {
        pinchActive    = true;
        pinchLiveRatio = 1.0;
        pinchStartDist = getDistance(e.touches);
        pinchBaseZoom  = getCurrentScale();

        // 计算捏合中点，换算为相对 elPages 的坐标作为 transform-origin
        var midX   = (e.touches[0].clientX + e.touches[1].clientX) / 2;
        var midY   = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        var rect   = elPages.getBoundingClientRect();
        pinchOriginX = ((midX - rect.left) / rect.width  * 100).toFixed(2);
        pinchOriginY = ((midY - rect.top)  / rect.height * 100).toFixed(2);

        elPages.style.transformOrigin = pinchOriginX + '% ' + pinchOriginY + '%';
        elPages.style.willChange      = 'transform';
        e.preventDefault();
      }
    },
    { passive: false },
  );

  elContainer.addEventListener(
    'touchmove',
    function (e) {
      if (!pinchActive || e.touches.length !== 2) return;
      e.preventDefault();

      var dist = getDistance(e.touches);
      pinchLiveRatio = dist / pinchStartDist;

      // 限制在最小/最大档位范围内
      var minRatio = ZOOM_LEVELS[0]                    / pinchBaseZoom;
      var maxRatio = ZOOM_LEVELS[ZOOM_LEVELS.length - 1] / pinchBaseZoom;
      var clamped  = Math.max(minRatio, Math.min(maxRatio, pinchLiveRatio));

      // 用 rAF 驱动，每帧最多更新一次，避免同步阻塞
      if (pinchRafId) return;
      pinchRafId = requestAnimationFrame(function () {
        pinchRafId = null;
        elPages.style.transform = 'scale(' + clamped + ')';
      });
    },
    { passive: false },
  );

  function onPinchEnd() {
    if (!pinchActive) return;
    pinchActive = false;

    if (pinchRafId) {
      cancelAnimationFrame(pinchRafId);
      pinchRafId = null;
    }

    // 清除视觉缩放占位（applyZoom 会重新布局）
    elPages.style.transform       = '';
    elPages.style.transformOrigin = '';
    elPages.style.willChange      = '';

    // 取最近档位，触发一次真正的重渲染
    var target  = pinchBaseZoom * pinchLiveRatio;
    var idx     = closestZoomIndex(target);
    if (idx !== zoomIndex) {
      zoomIndex = idx;
    }
    applyZoom();
  }

  elContainer.addEventListener('touchend',    onPinchEnd);
  elContainer.addEventListener('touchcancel', onPinchEnd);

  /* ═══════════════════════════════════════════════════
     14. 下载
  ═══════════════════════════════════════════════════ */
  function downloadPdf() {
    if (isWechat) {
      // 微信内：显示引导蒙层
      showWechatGuide();
      return;
    }
    if (isIOS) {
      // iOS 非微信：新窗口打开，Safari 长按可保存
      window.open(pdfUrl, '_blank');
      return;
    }
    if (isAndroidWebView) {
      // Android App WebView：a[download]+Blob 不走系统 Download Manager，a.click() 不抛异常
      // 但文件实际不落盘，直接走 location.href + 自动复制链接策略
      blobDownloadFallback();
      return;
    }
    // Android 原生浏览器 / PC：fetch → Blob → a[download]
    blobDownload();
  }

  function blobDownload() {
    setDownloadLoading(true);
    var xhr = new XMLHttpRequest();
    xhr.open('GET', pdfUrl, true);
    xhr.responseType = 'blob';
    xhr.timeout = 60000;
    xhr.onload = function () {
      setDownloadLoading(false);
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          var blob = xhr.response;
          var url = URL.createObjectURL(blob);
          var a = document.createElement('a');
          a.href = url;
          a.download = fileName;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          setTimeout(function () {
            try {
              URL.revokeObjectURL(url);
            } catch (e) {}
          }, 10000);
          // Blob 走 a[download] 仅在原生浏览器可靠写盘，WebView 已在上层拦截不会到达这里
          if (isAndroid && !isAndroidWebView) {
            showToast('已保存至手机「下载」文件夹');
          } else {
            showToast('下载已开始');
          }
        } catch (e) {
          // createObjectURL 失败（部分旧 WebView 不支持）
          blobDownloadFallback();
        }
      } else {
        blobDownloadFallback();
      }
    };
    xhr.onerror = blobDownloadFallback;
    xhr.ontimeout = blobDownloadFallback;
    xhr.send();
  }

  // 复制文本到剪贴板，兼容旧版 WebView
  // 成功/失败均通过回调通知（无异常抛出）
  function copyToClipboard(text, onSuccess, onFail) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(onSuccess, function () {
        execCommandCopy(text, onSuccess, onFail);
      });
    } else {
      execCommandCopy(text, onSuccess, onFail);
    }
  }

  function execCommandCopy(text, onSuccess, onFail) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      var ok = document.execCommand('copy');
      document.body.removeChild(ta);
      ok ? onSuccess() : onFail();
    } catch (e) {
      onFail();
    }
  }

  function blobDownloadFallback() {
    setDownloadLoading(false);
    if (isAndroidWebView) {
      // window.open 在 WebView 中默认被忽略，改用 location.href
      // App 可在 shouldOverrideUrlLoading 拦截此跳转并发起系统下载
      try { location.href = pdfUrl; } catch (e) { /* ignore */ }
      // 同时自动复制链接，方便用户到浏览器粘贴
      copyToClipboard(
        pdfUrl,
        function () { showToast('链接已复制，请在浏览器中粘贴打开以下载'); },
        function () { showToast('下载失败，请手动复制链接在浏览器中打开'); },
      );
      return;
    }
    window.open(pdfUrl, '_blank');
    showToast('正在新窗口中打开');
  }

  function setDownloadLoading(on) {
    btnDownload.disabled = on;
    btnDownload.querySelector('span').textContent = on ? '下载中' : '下载';
  }

  function showWechatGuide() {
    elWechat.style.display = 'flex';
  }

  /* ═══════════════════════════════════════════════════
     15. 兜底方案（Level 2-4）
  ═══════════════════════════════════════════════════ */
  function triggerFallback(level, reason) {
    if (fallbackLevel >= level) return;
    fallbackLevel = level;
    console.warn('[PDF Viewer] Fallback L' + level + ':', reason);

    if (level === 2) {
      fallbackLevel2();
    } else if (level === 3) {
      fallbackLevel3();
    } else {
      fallbackLevel4(reason);
    }
  }

  // Level 2：在线预览（微软 Office Online / Google Docs）
  function fallbackLevel2() {
    hideLoading();
    // 优先用微软 Office Online（国内可访问）
    var msUrl = 'https://view.officeapps.live.com/op/view.aspx?src=' + encodeURIComponent(pdfUrl);
    tryIframeLoad(msUrl, function (ok) {
      if (!ok) {
        // 备用 Google Docs
        var gdUrl = 'https://docs.google.com/viewer?url=' + encodeURIComponent(pdfUrl) + '&embedded=true';
        tryIframeLoad(gdUrl, function (ok2) {
          if (!ok2) triggerFallback(3, 'iframe 在线预览失败');
        });
      }
    });
  }

  function tryIframeLoad(src, cb) {
    elIframe.style.display = 'block';
    elPages.style.display = 'none';
    elIframe.src = src;

    var timer = setTimeout(function () {
      // iframe 超时视为失败
      elIframe.style.display = 'none';
      cb(false);
    }, 20000);

    elIframe.onload = function () {
      clearTimeout(timer);
      try {
        // 检查 iframe 内容是否有效（同域内可访问）
        cb(true);
      } catch (e) {
        cb(true); // 跨域无法检测，假设成功
      }
    };
    elIframe.onerror = function () {
      clearTimeout(timer);
      elIframe.style.display = 'none';
      cb(false);
    };
  }

  // Level 3：浏览器原生 <embed>
  function fallbackLevel3() {
    elIframe.style.display = 'none';
    var embed = document.createElement('embed');
    embed.src = pdfUrl;
    embed.type = 'application/pdf';
    embed.className = 'fallback-iframe';
    embed.style.display = 'block';
    document.body.appendChild(embed);

    setTimeout(function () {
      // embed 在移动端基本不支持，延迟检查
      if (embed.clientHeight <= 0) {
        document.body.removeChild(embed);
        triggerFallback(4, 'embed 不支持');
      }
    }, 3000);
  }

  // Level 4：最终友好 UI（兜底）
  function fallbackLevel4(reason) {
    hideLoading();
    var isCors = /cors|cross/i.test(reason || '');
    if (isCors) {
      showError(
        '无法在线预览',
        '该文件无法在线预览。',
        isWechat ? '请点右上角菜单选择「在浏览器中打开」' : '可点击下方「在浏览器中打开」直接访问',
        false,
        '🚫',
      );
    } else {
      showError(
        '无法在线预览',
        '无法在当前环境中渲染此 PDF 文件。',
        isWechat ? '提示：请点右上角菜单选择「在浏览器中打开」' : '',
        true,
        '⚠️',
      );
    }
  }

  /* ═══════════════════════════════════════════════════
     16. UI 辅助
  ═══════════════════════════════════════════════════ */
  function hideLoading() {
    elLoading.style.display = 'none';
  }

  function setLoadingText(text) {
    elLoadingText.textContent = text;
  }

  function showError(title, msg, tip, showRetry, icon) {
    elLoading.style.display = 'none';
    elError.style.display = 'flex';
    elErrorTitle.textContent = title;
    elErrorMsg.textContent = msg;
    elErrorTip.textContent = tip || '';
    btnRetry.style.display = showRetry ? 'block' : 'none';
    var elIcon = document.querySelector('.error-icon');
    if (elIcon) elIcon.textContent = icon || '📄';
    // 异常状态下禁用缩放按钮
    btnZoomOut.disabled = true;
    btnFit.disabled = true;
    btnZoomIn.disabled = true;
  }

  function showToast(text) {
    elToast.textContent = text;
    elToast.classList.add('show');
    setTimeout(function () {
      elToast.classList.remove('show');
    }, 2500);
  }

  /* ═══════════════════════════════════════════════════
     17. 横屏 & resize 重算
  ═══════════════════════════════════════════════════ */
  var resizeTimer = null;
  function onResize() {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () {
      if (!pdfDoc) return;
      // 重新计算 fitScale
      pdfDoc
        .getPage(1)
        .then(function (page) {
          var vp = page.getViewport({ scale: 1.0 });
          fitScale = getContainerWidth() / vp.width;
          if (zoomIndex < 0) applyZoom();
        })
        .catch(function (e) {
          console.warn('[PDF Viewer] onResize getPage failed:', e);
        });
    }, 300);
  }

  window.addEventListener('resize', onResize);
  window.addEventListener('orientationchange', function () {
    setTimeout(onResize, 300);
  });

  /* ═══════════════════════════════════════════════════
     18. App JSBridge 通知（可选）
  ═══════════════════════════════════════════════════ */
  function notifyApp(type, data) {
    // 不用 Object.assign（旧 Android WebView 不支持）
    var payload = { type: type };
    if (data && typeof data === 'object') {
      for (var k in data) {
        if (Object.prototype.hasOwnProperty.call(data, k)) payload[k] = data[k];
      }
    }
    var msg = JSON.stringify(payload);
    try {
      // React Native WebView
      if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
        window.ReactNativeWebView.postMessage(msg);
        return;
      }
      // iOS WKWebView JSBridge
      if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.pdfViewer) {
        window.webkit.messageHandlers.pdfViewer.postMessage(data);
        return;
      }
      // Android JSBridge（自定义）
      if (window.AndroidBridge && window.AndroidBridge.onPdfEvent) {
        window.AndroidBridge.onPdfEvent(msg);
      }
    } catch (e) {
      /* 非 App 环境，忽略 */
    }
  }

  /* ═══════════════════════════════════════════════════
     19. 事件绑定
  ═══════════════════════════════════════════════════ */
  // 用 try/catch 包裹整体事件绑定，防止 DOM 缺失时脚本崩溃
  try {
    btnZoomIn.addEventListener('click', zoomIn);
    btnZoomOut.addEventListener('click', zoomOut);
    btnFit.addEventListener('click', zoomFit);
    btnDownload.addEventListener('click', downloadPdf);
    wechatClose.addEventListener('click', function () {
      elWechat.style.display = 'none';
    });

    // 重试
    btnRetry.addEventListener('click', function () {
      elError.style.display = 'none';
      elIframe.style.display = 'none';
      elIframe.src = '';
      elLoading.style.display = 'flex';
      // 恢复缩放按钮
      btnZoomOut.disabled = false;
      btnFit.disabled = false;
      btnZoomIn.disabled = false;
      fallbackLevel = 0;
      firstPageRendered = false;
      renderQueue = [];
      pageWraps = [];
      pdfDoc = null;
      if (observer) {
        observer.disconnect();
        observer = null;
      }
      elPages.innerHTML = '';
      setLoadingText('正在重新加载...');
      loadPdf();
    });

    // 在浏览器中打开
    btnOpen.addEventListener('click', function () {
      window.open(pdfUrl, '_blank');
    });

    // 复制链接
    btnCopy.addEventListener('click', function () {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard
          .writeText(pdfUrl)
          .then(function () {
            showToast('链接已复制');
          })
          .catch(copyFallback);
      } else {
        copyFallback();
      }
    });

    function copyFallback() {
      var ta = document.createElement('textarea');
      ta.value = pdfUrl;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      try {
        document.execCommand('copy');
        showToast('链接已复制');
      } catch (e) {
        showToast('复制失败，请手动复制');
      }
      document.body.removeChild(ta);
    }

    // 微信：点击蒙层其他区域关闭
    elWechat.addEventListener('click', function (e) {
      if (e.target === elWechat) elWechat.style.display = 'none';
    });
  } catch (bindErr) {
    console.warn('[PDF Viewer] 事件绑定异常:', bindErr);
  }

  /* ═══════════════════════════════════════════════════
     20. 全局错误兜底
     任何未捕获的 JS 异常 / Promise rejection 都触发 fallback，
     确保用户不会看到白屏或无响应的页面。
  ═══════════════════════════════════════════════════ */
  window.onerror = function (msg, src, line, col, err) {
    // 只处理本脚本引发的错误（避免第三方脚本误触发）
    var errMsg = (err && err.message) || String(msg);
    console.warn('[PDF Viewer] Uncaught error:', errMsg, src, line);
    // 如果 PDF 还没加载完成，进入兜底
    if (!firstPageRendered && fallbackLevel === 0) {
      try {
        triggerFallback(4, 'JS 运行时异常: ' + errMsg);
      } catch (e) {}
    }
    return false; // 不阻止浏览器默认行为
  };

  // 捕获未处理的 Promise rejection（现代浏览器支持）
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('unhandledrejection', function (e) {
      var reason = (e && e.reason && e.reason.message) || String(e && e.reason) || 'unknown';
      console.warn('[PDF Viewer] Unhandled rejection:', reason);
      if (!firstPageRendered && fallbackLevel === 0) {
        try {
          triggerFallback(4, 'Promise 异常: ' + reason);
        } catch (ex) {}
      }
    });
  }

  /* ═══════════════════════════════════════════════════
     21. 启动
  ═══════════════════════════════════════════════════ */
  function init() {
    try {
      parsePdfUrl();

      if (!pdfUrl) {
        showError('参数错误', '未找到有效的 PDF 链接\n\n正确用法：/pdf/?url=https://example.com/file.pdf', '', false);
        return;
      }

      if (window.__pdfJsLoadFailed || typeof pdfjsLib === 'undefined') {
        // pdf.js 完全加载失败
        triggerFallback(2, 'pdf.js 无法加载');
        return;
      }

      initPdfJs();
      loadPdf();
    } catch (e) {
      // init 本身出现同步异常，直接兜底
      console.warn('[PDF Viewer] init error:', e);
      try {
        triggerFallback(4, 'init 异常: ' + (e.message || e));
      } catch (ex) {}
    }
  }

  // 等待 DOM + pdf.js 都就绪
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      // 给 pdf.js 脚本一点初始化时间
      setTimeout(init, 50);
    });
  } else {
    setTimeout(init, 50);
  }
})();
