/**
 * 桌面端日K悬浮弹框
 * 鼠标在行业、概念、个股行上停留后拉取日K，移出后自动关闭。
 */
(function () {
    'use strict';

    const API_URL = '/api/kline';
    const SHOW_DELAY = 320;
    const HIDE_DELAY = 220;
    const CACHE_TTL = 10 * 60 * 1000;
    const cache = new Map();

    let root = null;
    let chartEl = null;
    let chart = null;
    let badgeEl = null;
    let titleEl = null;
    let codeEl = null;
    let metaEl = null;
    let statusEl = null;
    let rangeEl = null;
    let sourceEl = null;
    let zoomInBtn = null;
    let zoomOutBtn = null;
    let zoomResetBtn = null;

    let current = null;
    let pendingInfo = null;
    let pendingKey = '';
    let showTimer = null;
    let hideTimer = null;
    let requestSeq = 0;
    let abortController = null;
    let anchor = { x: 0, y: 0 };
    let zoomStart = 0;
    let zoomEnd = 100;
    let currentBarCount = 0;

    function ensureDom() {
        if (root) return;
        root = document.createElement('div');
        root.id = 'kline-popover';
        root.className = 'kline-popover';
        root.setAttribute('role', 'tooltip');
        root.innerHTML = [
            '<div class="kline-head">',
            '  <div class="kline-title-row">',
            '    <span class="kline-badge"></span>',
            '    <strong class="kline-title"></strong>',
            '    <span class="kline-code"></span>',
            '  </div>',
            '  <span class="kline-meta"></span>',
            '</div>',
            '<div class="kline-body">',
            '  <div class="kline-chart"></div>',
            '  <div class="kline-status">正在加载日K…</div>',
            '</div>',
            '<div class="kline-foot">',
            '  <span class="kline-range">日K · 加载中…</span>',
            '  <div class="kline-foot-right">',
            '    <span class="kline-source">前120 / 后30交易日 · 同花顺</span>',
            '    <div class="kline-tools" role="group" aria-label="走势图缩放">',
            '      <button type="button" class="kline-tool" data-kline-zoom="in" title="放大（或向上滚动鼠标滚轮）" aria-label="放大走势图">＋</button>',
            '      <button type="button" class="kline-tool" data-kline-zoom="out" title="缩小（或向下滚动鼠标滚轮）" aria-label="缩小走势图">－</button>',
            '      <button type="button" class="kline-tool kline-tool-reset" data-kline-zoom="reset" title="重置显示全部区间" aria-label="重置走势图缩放">重置</button>',
            '    </div>',
            '  </div>',
            '</div>',
        ].join('');
        document.body.appendChild(root);

        chartEl = root.querySelector('.kline-chart');
        badgeEl = root.querySelector('.kline-badge');
        titleEl = root.querySelector('.kline-title');
        codeEl = root.querySelector('.kline-code');
        metaEl = root.querySelector('.kline-meta');
        statusEl = root.querySelector('.kline-status');
        rangeEl = root.querySelector('.kline-range');
        sourceEl = root.querySelector('.kline-source');
        zoomInBtn = root.querySelector('[data-kline-zoom="in"]');
        zoomOutBtn = root.querySelector('[data-kline-zoom="out"]');
        zoomResetBtn = root.querySelector('[data-kline-zoom="reset"]');

        root.addEventListener('mouseenter', cancelHide);
        root.addEventListener('mouseleave', scheduleHide);
        root.querySelectorAll('[data-kline-zoom]').forEach((button) => {
            button.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                const action = button.dataset.klineZoom;
                if (action === 'in') changeZoom(0.7);
                else if (action === 'out') changeZoom(1 / 0.7);
                else if (action === 'reset') resetZoom();
            });
        });
        window.addEventListener('resize', hide);
        document.addEventListener('scroll', hide, true);
    }

    function normalizeRow(kind, row, date) {
        if (!row) return null;
        const code = String(row.code || row['指数代码'] || '').trim();
        if (!/^\d{6}$/.test(code)) return null;
        const anchorDate = /^\d{8}$/.test(String(date || '')) ? String(date) : '';

        if (kind === 'stock') {
            return {
                kind,
                apiKind: 'stock',
                code,
                name: row['股票简称'] || code,
                badge: '个股',
                badgeClass: 'stock',
                date: anchorDate,
                key: `stock:${code}:${anchorDate || 'latest'}`,
            };
        }
        const isConcept = kind === 'concept';
        return {
            kind: isConcept ? 'concept' : 'industry',
            apiKind: 'index',
            code,
            name: row['指数简称'] || code,
            badge: isConcept ? '概念指数' : '行业指数',
            badgeClass: isConcept ? 'concept' : 'industry',
            date: anchorDate,
            key: `index:${code}:${anchorDate || 'latest'}`,
        };
    }

    function enter(kind, row, cell, event, date) {
        ensureDom();
        const info = normalizeRow(kind, row, date);
        if (!info) return;

        cancelHide();
        anchor = {
            x: Number.isFinite(event?.clientX) ? event.clientX : (cell?.getBoundingClientRect().right || 100),
            y: Number.isFinite(event?.clientY) ? event.clientY : (cell?.getBoundingClientRect().top || 100),
        };

        if (current?.key === info.key && root.classList.contains('visible')) return;
        if (pendingKey === info.key) return;

        clearTimeout(showTimer);
        pendingInfo = info;
        pendingKey = info.key;
        showTimer = setTimeout(() => {
            pendingInfo = null;
            pendingKey = '';
            open(info, anchor.x, anchor.y);
        }, SHOW_DELAY);
    }

    function leave() {
        if (pendingKey) {
            clearTimeout(showTimer);
            pendingKey = '';
            pendingInfo = null;
        }
        scheduleHide();
    }

    function scheduleHide() {
        cancelHide();
        hideTimer = setTimeout(hide, HIDE_DELAY);
    }

    function cancelHide() {
        clearTimeout(hideTimer);
        hideTimer = null;
    }

    function hide() {
        clearTimeout(showTimer);
        clearTimeout(hideTimer);
        pendingKey = '';
        pendingInfo = null;
        if (root) root.classList.remove('visible');
    }

    function setStatus(text, type) {
        statusEl.textContent = text;
        root.classList.toggle('is-loading', type === 'loading');
        root.classList.toggle('is-ready', type === 'ready');
        root.classList.toggle('is-error', type === 'error');
    }

    function minZoomSpan() {
        if (!currentBarCount) return 100;
        return Math.max(4, Math.min(100, (12 / currentBarCount) * 100));
    }

    function updateZoomControls() {
        if (!zoomInBtn) return;
        const ready = Boolean(chart && root.classList.contains('is-ready') && currentBarCount > 0);
        const span = zoomEnd - zoomStart;
        zoomInBtn.disabled = !ready || span <= minZoomSpan() + 0.1;
        zoomOutBtn.disabled = !ready || span >= 99.8;
        zoomResetBtn.disabled = !ready || (zoomStart <= 0.2 && zoomEnd >= 99.8);
    }

    function setZoomWindow(start, end) {
        if (!chart || !root.classList.contains('is-ready') || !currentBarCount) return;
        zoomStart = Math.max(0, Math.min(100, start));
        zoomEnd = Math.max(zoomStart, Math.min(100, end));
        chart.dispatchAction({ type: 'dataZoom', dataZoomIndex: 0, start: zoomStart, end: zoomEnd });
        updateZoomControls();
    }

    function changeZoom(factor) {
        if (!chart || !root.classList.contains('is-ready') || !currentBarCount) return;
        const span = zoomEnd - zoomStart;
        const nextSpan = Math.min(100, Math.max(minZoomSpan(), span * factor));
        if (Math.abs(nextSpan - span) < 0.1) return;
        const center = (zoomStart + zoomEnd) / 2;
        let start = center - nextSpan / 2;
        let end = center + nextSpan / 2;
        if (start < 0) {
            end -= start;
            start = 0;
        }
        if (end > 100) {
            start -= end - 100;
            end = 100;
        }
        setZoomWindow(start, end);
    }

    function resetZoom() {
        setZoomWindow(0, 100);
    }

    function ensureChart() {
        if (chart) return;
        chart = window.echarts.init(chartEl, null, { renderer: 'canvas' });
        chart.on('datazoom', () => {
            const zoom = chart.getOption()?.dataZoom?.[0];
            if (!zoom) return;
            const start = Number(zoom.start);
            const end = Number(zoom.end);
            if (Number.isFinite(start) && Number.isFinite(end)) {
                zoomStart = start;
                zoomEnd = end;
            }
            updateZoomControls();
        });
    }

    function position(x, y) {
        const margin = 12;
        const gap = 20;
        const width = root.offsetWidth || 392;
        const height = root.offsetHeight || 318;
        let left = x + gap;
        if (left + width > window.innerWidth - margin) left = x - width - gap;
        left = Math.max(margin, Math.min(window.innerWidth - width - margin, left));
        let top = y - 48;
        top = Math.max(margin, Math.min(window.innerHeight - height - margin, top));
        root.style.left = `${Math.round(left)}px`;
        root.style.top = `${Math.round(top)}px`;
    }

    function open(info, x, y) {
        if (current?.key !== info.key) {
            current = info;
            currentBarCount = 0;
            zoomStart = 0;
            zoomEnd = 100;
            updateZoomControls();
            if (chart) chart.clear();
            rangeEl.textContent = '日K · 加载中…';
            sourceEl.textContent = '前120 / 后30交易日 · 同花顺';
            metaEl.textContent = '';
            metaEl.className = 'kline-meta';
            badgeEl.textContent = info.badge;
            badgeEl.className = `kline-badge ${info.badgeClass}`;
            titleEl.textContent = info.name;
            codeEl.textContent = info.code;
        }
        root.style.left = '0px';
        root.style.top = '0px';
        root.classList.add('visible');
        position(x, y);

        const cached = cache.get(info.key);
        if (cached && cached.expires > Date.now()) {
            renderChart(cached.data);
            return;
        }
        loadKline(info, x, y);
    }

    async function loadKline(info, x, y) {
        const seq = ++requestSeq;
        if (abortController) abortController.abort();
        abortController = new AbortController();
        setStatus('正在加载日K…', 'loading');

        try {
            const params = new URLSearchParams({ kind: info.apiKind, code: info.code });
            if (info.date) params.set('date', info.date);
            const resp = await fetch(`${API_URL}?${params.toString()}`, { signal: abortController.signal });
            const payload = await resp.json().catch(() => null);
            if (!resp.ok || !payload) throw new Error(payload?.error || `HTTP ${resp.status}`);
            if (!Array.isArray(payload.bars) || payload.bars.length === 0) throw new Error('暂无日K数据');

            cache.set(info.key, { data: payload, expires: Date.now() + CACHE_TTL });
            if (seq !== requestSeq || current?.key !== info.key) return;
            renderChart(payload);
        } catch (err) {
            if (err.name === 'AbortError' || seq !== requestSeq || current?.key !== info.key) return;
            currentBarCount = 0;
            if (chart) chart.clear();
            updateZoomControls();
            rangeEl.textContent = '日K · 获取失败';
            sourceEl.textContent = '前120 / 后30交易日 · 同花顺';
            metaEl.textContent = '获取失败';
            metaEl.className = 'kline-meta is-error';
            setStatus(err.message || '日K数据获取失败', 'error');
            position(x, y);
        }
    }

    function calcMA(closes, period) {
        const result = [];
        let sum = 0;
        for (let i = 0; i < closes.length; i += 1) {
            sum += closes[i];
            if (i >= period) sum -= closes[i - period];
            result.push(i >= period - 1 ? Number((sum / period).toFixed(3)) : null);
        }
        return result;
    }

    function formatVolume(value) {
        if (!Number.isFinite(value)) return '--';
        if (value >= 1e8) return `${(value / 1e8).toFixed(2)}亿`;
        if (value >= 1e4) return `${(value / 1e4).toFixed(1)}万`;
        return String(Math.round(value));
    }

    function renderChart(payload) {
        if (!window.echarts) {
            setStatus('图表组件未加载', 'error');
            return;
        }
        const bars = payload.bars;
        const anchorDate = String(payload.anchorDate || '');
        const exactIndex = bars.findIndex((bar) => bar.date === anchorDate);
        let selectedIndex = exactIndex;
        if (selectedIndex < 0) {
            for (let i = 0; i < bars.length; i += 1) {
                if (bars[i].date <= anchorDate) selectedIndex = i;
                else break;
            }
        }
        if (selectedIndex < 0) selectedIndex = 0;
        const dates = bars.map((bar) => `${bar.date.slice(4, 6)}-${bar.date.slice(6, 8)}`);
        const opens = bars.map((bar) => bar.open);
        const closes = bars.map((bar) => bar.close);
        const volumes = bars.map((bar) => bar.volume);
        const ohlc = bars.map((bar) => [bar.open, bar.close, bar.low, bar.high]);
        const ma5 = calcMA(closes, 5);
        const ma10 = calcMA(closes, 10);
        const ma20 = calcMA(closes, 20);

        const style = getComputedStyle(document.body);
        const cssVar = (name, fallback) => style.getPropertyValue(name).trim() || fallback;
        const axisColor = cssVar('--text-secondary', '#8896a6');
        const gridColor = cssVar('--border-row', '#1a212c');
        const tooltipBg = cssVar('--bg-control-bar', '#141922');
        const tooltipBorder = cssVar('--border-control', '#262d38');
        const up = '#f87171';
        const down = '#4ade80';
        const colors = { up, down, ma5: '#f5c542', ma10: '#58a6ff', ma20: '#c084fc' };

        ensureChart();
        currentBarCount = bars.length;
        zoomStart = 0;
        zoomEnd = 100;
        chart.resize();
        chart.setOption({
            animation: false,
            backgroundColor: 'transparent',
            tooltip: {
                trigger: 'axis',
                confine: true,
                backgroundColor: tooltipBg,
                borderColor: tooltipBorder,
                borderWidth: 1,
                padding: [8, 10],
                textStyle: { color: cssVar('--text-table', '#c4c9d1'), fontSize: 11 },
                axisPointer: { type: 'cross', lineStyle: { color: axisColor, opacity: 0.45 } },
                formatter(params) {
                    const i = params?.[0]?.dataIndex;
                    if (i == null || !bars[i]) return '';
                    const bar = bars[i];
                    const prev = i > 0 ? bars[i - 1].close : bar.open;
                    const pct = prev ? (bar.close / prev - 1) * 100 : 0;
                    const color = pct >= 0 ? colors.up : colors.down;
                    const sign = pct > 0 ? '+' : '';
                    const row = (label, value, valueColor) =>
                        `<span style="color:${axisColor}">${label}</span> <b style="color:${valueColor || 'inherit'}">${value}</b>`;
                    return [
                        `<div style="font-weight:700;margin-bottom:5px">${bar.date}</div>`,
                        `<div style="display:grid;grid-template-columns:auto auto;gap:3px 14px;min-width:168px">`,
                        row('开盘', bar.open.toFixed(2)),
                        row('最高', bar.high.toFixed(2), colors.up),
                        row('收盘', bar.close.toFixed(2), color),
                        row('最低', bar.low.toFixed(2), colors.down),
                        row('涨跌幅', `${sign}${pct.toFixed(2)}%`, color),
                        row('成交量', formatVolume(bar.volume)),
                        `</div>`,
                    ].join('');
                },
            },
            grid: [
                { left: 48, right: 10, top: 12, height: 132 },
                { left: 48, right: 10, top: 162, height: 38 },
            ],
            dataZoom: [
                {
                    type: 'inside',
                    xAxisIndex: [0, 1],
                    start: 0,
                    end: 100,
                    minValueSpan: 12,
                    filterMode: 'filter',
                    zoomOnMouseWheel: true,
                    moveOnMouseMove: true,
                    moveOnMouseWheel: false,
                    preventDefaultMouseMove: true,
                },
            ],
            xAxis: [
                {
                    type: 'category',
                    data: dates,
                    boundaryGap: true,
                    axisLine: { lineStyle: { color: gridColor } },
                    axisTick: { show: false },
                    axisLabel: { show: false },
                    splitLine: { show: false },
                },
                {
                    type: 'category',
                    gridIndex: 1,
                    data: dates,
                    boundaryGap: true,
                    axisLine: { lineStyle: { color: gridColor } },
                    axisTick: { show: false },
                    axisLabel: { color: axisColor, fontSize: 9, interval: 'auto', margin: 8 },
                    splitLine: { show: false },
                },
            ],
            yAxis: [
                {
                    scale: true,
                    splitNumber: 3,
                    axisLine: { show: false },
                    axisTick: { show: false },
                    axisLabel: {
                        color: axisColor,
                        fontSize: 9,
                        formatter: (value) => (value >= 100 ? value.toFixed(0) : value.toFixed(2)),
                    },
                    splitLine: { lineStyle: { color: gridColor, opacity: 0.8 } },
                },
                {
                    gridIndex: 1,
                    scale: true,
                    axisLine: { show: false },
                    axisTick: { show: false },
                    axisLabel: { show: false },
                    splitLine: { show: false },
                },
            ],
            series: [
                {
                    name: '日K',
                    type: 'candlestick',
                    data: ohlc,
                    barMaxWidth: 8,
                    markLine: exactIndex >= 0 ? {
                        silent: true,
                        symbol: ['none', 'none'],
                        animation: false,
                        lineStyle: { color: colors.ma10, type: 'dashed', width: 1, opacity: 0.75 },
                        label: {
                            show: true,
                            formatter: '所选日',
                            color: colors.ma10,
                            fontSize: 9,
                            position: 'insideEndTop',
                        },
                        data: [{ xAxis: dates[exactIndex] }],
                    } : undefined,
                    itemStyle: {
                        color: up,
                        color0: down,
                        borderColor: up,
                        borderColor0: down,
                    },
                },
                {
                    name: 'MA5',
                    type: 'line',
                    data: ma5,
                    symbol: 'none',
                    smooth: true,
                    lineStyle: { width: 1, color: colors.ma5 },
                    emphasis: { disabled: true },
                },
                {
                    name: 'MA10',
                    type: 'line',
                    data: ma10,
                    symbol: 'none',
                    smooth: true,
                    lineStyle: { width: 1, color: colors.ma10 },
                    emphasis: { disabled: true },
                },
                {
                    name: 'MA20',
                    type: 'line',
                    data: ma20,
                    symbol: 'none',
                    smooth: true,
                    lineStyle: { width: 1, color: colors.ma20 },
                    emphasis: { disabled: true },
                },
                {
                    name: '成交量',
                    type: 'bar',
                    xAxisIndex: 1,
                    yAxisIndex: 1,
                    data: volumes,
                    barMaxWidth: 8,
                    itemStyle: {
                        color: (params) => {
                            const i = params.dataIndex;
                            return closes[i] >= opens[i] ? 'rgba(248,113,113,.62)' : 'rgba(74,222,128,.62)';
                        },
                    },
                },
            ],
        }, true);

        const selected = bars[selectedIndex];
        const prev = selectedIndex > 0 ? bars[selectedIndex - 1] : null;
        const pct = prev && prev.close ? (selected.close / prev.close - 1) * 100 : 0;
        const sign = pct > 0 ? '+' : '';
        metaEl.textContent = `${selected.close.toFixed(2)}  ${sign}${pct.toFixed(2)}%`;
        metaEl.className = `kline-meta ${pct > 0 ? 'up' : pct < 0 ? 'down' : ''}`;
        const fmtDate = (value) => `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
        rangeEl.textContent = `${fmtDate(bars[0].date)} ~ ${fmtDate(bars[bars.length - 1].date)} · ${bars.length}根`;
        if (Number.isFinite(payload.beforeCount) && Number.isFinite(payload.afterCount)) {
            sourceEl.textContent = `前${payload.beforeCount} / 后${payload.afterCount} · 同花顺`;
        }
        setStatus('', 'ready');
        updateZoomControls();
    }

    window.KlinePopover = { enter, leave, hide };
})();
