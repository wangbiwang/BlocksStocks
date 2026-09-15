/**
 * V9 个股走势弹窗（hover 蜡烛图）
 *
 * 数据源：腾讯行情（公开 GET，响应头 Access-Control-Allow-Origin: *，可直连）
 *   K 线  https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get?param=sz000823,day,,,320,qfq
 *         取 data[symbol].qfq{day|week|month}，每根为
 *         [日期, 开, 收, 高, 低, 成交量(手), {}, 换手率, 成交额(万), ...]
 *   分时  https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=sz000823
 *         取 data[symbol].data.data，每点为 "0930 18.63 36711 68392593.00"（时刻 价格 累计量 累计额）
 *
 * 交互：鼠标进入表格里的股票简称 → 弹出；离开链接与弹窗后延迟关闭。
 * 图表：蜡烛图 + MA5/10/20/30 + 成交量 + MACD，三网格十字准星联动。
 */

const KlinePopover = (() => {
    const PERIODS = [
        { key: 'minute', label: '分时' },
        { key: 'day', label: '日K' },
        { key: 'week', label: '周K' },
        { key: 'month', label: '月K' },
    ]

    const MAS = [
        { n: 5, color: '#e8c15a' },
        { n: 10, color: '#d98cf0' },
        { n: 20, color: '#7fa6ff' },
        { n: 30, color: '#6bd4c8' },
    ]

    const KLINE_COUNT = { day: 320, week: 260, month: 200 }
    const KLINE_TTL = 5 * 60 * 1000
    const MINUTE_TTL = 60 * 1000
    const LOOKAHEAD_DAYS = 60
    const MINUTE_TICKS = ['09:30', '10:30', '11:30', '13:30', '14:30']

    const cache = new Map()

    let root = null
    let chartDom = null
    let chart = null
    let stateEl = null
    let nameEl = null
    let codeEl = null
    let priceEl = null
    let pctEl = null
    let metaEl = null
    let tabEls = []

    let anchorEl = null
    let curCode = ''
    let curDate = ''
    let curPeriod = 'day'
    let klineItems = null
    let minutePoints = null
    let minutePrev = 0
    let hideTimer = null
    let reqSeq = 0

    /* ================================================================
     * 数据源
     * ================================================================ */

    function symbolOf(rawCode) {
        const s = String(rawCode || '')
        if (/^(6|9)/.test(s)) return 'sh' + s
        if (/^(4|8)/.test(s)) return 'bj' + s
        return 'sz' + s
    }

    /** 用一根 K 线（或分时最后一点）拼出头部显示的价格与涨跌幅 */
    function quoteOfBar(price, prev) {
        const base = prev || price
        const chg = price - base
        return { price, prev: base, chg, pct: base ? (chg / base) * 100 : 0 }
    }

    async function loadKline(rawCode, p, targetDate) {
        const symbol = symbolOf(rawCode)
        const end = klineEndDate(targetDate)
        const key = `${rawCode}|${p}|${end}`
        const hit = cache.get(key)
        if (hit && Date.now() - hit.at < KLINE_TTL) return hit.value

        const url =
            `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get` +
            `?param=${symbol},${p},,${end},${KLINE_COUNT[p] || 320},qfq`
        const resp = await fetch(url)
        if (!resp.ok) throw new Error(`行情接口 ${resp.status}`)
        const json = await resp.json()
        const block = json?.data?.[symbol]
        const rows = block?.[`qfq${p}`] || block?.[p] || []
        if (!rows.length) throw new Error('暂无K线数据')

        const value = {
            items: rows.map((r) => ({
                date: String(r[0]),
                open: safeNum(r[1]),
                close: safeNum(r[2]),
                high: safeNum(r[3]),
                low: safeNum(r[4]),
                volume: safeNum(r[5]),
            })),
        }
        cache.set(key, { at: Date.now(), value })
        return value
    }

    async function loadMinute(rawCode, targetDate) {
        const symbol = symbolOf(rawCode)
        const key = `${rawCode}|minute|${targetDate || ''}`
        const hit = cache.get(key)
        if (hit && Date.now() - hit.at < MINUTE_TTL) return hit.value

        // day/query 一次给出最近几个交易日的分时，按筛选日挑出对应的那一天
        const url = `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/day/query?code=${symbol}`
        const resp = await fetch(url)
        if (!resp.ok) throw new Error(`分时接口 ${resp.status}`)
        const json = await resp.json()
        const block = json?.data?.[symbol]
        const days = Array.isArray(block?.data) ? block.data : []
        if (!days.length) throw new Error('暂无分时数据')

        let day = days[0]
        if (targetDate) {
            day = days.find((d) => normalizeDate(d.date) === targetDate)
            if (!day) {
                const oldest = normalizeDate(days[days.length - 1].date)
                const newest = normalizeDate(days[0].date)
                throw new Error(`分时数据只覆盖 ${oldest} ~ ${newest}，该日期无分时`)
            }
        }

        const lines = Array.isArray(day.data) ? day.data : []

        const points = lines
            .map((line) => {
                const parts = String(line).trim().split(/\s+/)
                if (parts.length < 4) return null
                const vol = safeNum(parts[2])
                const amount = safeNum(parts[3])
                return {
                    t: parts[0],
                    price: safeNum(parts[1]),
                    vol,
                    // 均价 = 累计成交额 / 累计成交股数（成交量单位为手）
                    avg: vol > 0 ? amount / (vol * 100) : safeNum(parts[1]),
                }
            })
            .filter(Boolean)

        const value = { points, prev: safeNum(day.prec), date: normalizeDate(day.date) }
        cache.set(key, { at: Date.now(), value })
        return value
    }

    /* ================================================================
     * 指标计算
     * ================================================================ */

    function ma(values, n) {
        const out = new Array(values.length).fill(null)
        let sum = 0
        for (let i = 0; i < values.length; i++) {
            sum += values[i]
            if (i >= n) sum -= values[i - n]
            if (i >= n - 1) out[i] = +(sum / n).toFixed(2)
        }
        return out
    }

    function ema(values, n) {
        const k = 2 / (n + 1)
        const out = []
        let prev = values[0]
        values.forEach((v, i) => {
            prev = i === 0 ? v : v * k + prev * (1 - k)
            out.push(prev)
        })
        return out
    }

    function calcMacd(closes) {
        const e12 = ema(closes, 12)
        const e26 = ema(closes, 26)
        const dif = e12.map((v, i) => v - e26[i])
        const dea = ema(dif, 9)
        return { dif, dea, macd: dif.map((v, i) => (v - dea[i]) * 2) }
    }

    /* ================================================================
     * 主题取色
     * ================================================================ */

    function colors() {
        const cs = getComputedStyle(document.body)
        const pick = (name, fallback) => (cs.getPropertyValue(name) || '').trim() || fallback
        const light = document.body.classList.contains('light-theme')
        return {
            up: pick('--color-up', '#f87171'),
            down: pick('--color-down', '#4ade80'),
            text: pick('--text-table', '#c4c9d1'),
            sub: pick('--text-secondary', '#8896a6'),
            grid: pick('--border-row', '#1a212c'),
            accent: pick('--color-accent', '#58a6ff'),
            axis: light ? '#c9cdd4' : '#2a3242',
            tipBg: light ? 'rgba(255,255,255,0.97)' : 'rgba(20,25,34,0.97)',
            tipBorder: light ? '#e5e7eb' : '#2a3242',
        }
    }

    function fmtVol(v) {
        if (v >= 1e8) return (v / 1e8).toFixed(2) + '亿'
        if (v >= 1e4) return (v / 1e4).toFixed(2) + '万'
        return String(Math.round(v))
    }

    function fmtTime(t) {
        return `${t.slice(0, 2)}:${t.slice(2)}`
    }

    /** '20240103' → '2024-01-03'（腾讯 K 线的日期口径） */
    function normalizeDate(raw) {
        const s = String(raw || '').replace(/\D/g, '')
        if (s.length !== 8) return ''
        return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6)}`
    }

    function fmtDate(d) {
        const y = d.getFullYear()
        const m = String(d.getMonth() + 1).padStart(2, '0')
        const day = String(d.getDate()).padStart(2, '0')
        return `${y}-${m}-${day}`
    }

    /**
     * K 线请求的结束日期：取目标日之后一小段，既能保证窗口包含筛选那根，
     * 又保留信号之后的走势；没有筛选日时才回到“取最新行情”。
     */
    function klineEndDate(targetDate) {
        if (!targetDate) return ''
        const end = new Date(`${targetDate}T00:00:00`)
        end.setDate(end.getDate() + LOOKAHEAD_DAYS)
        const today = new Date()
        return fmtDate(end > today ? today : end)
    }

    /**
     * 定位筛选日对应的那根：
     *   日K   —— 不晚于目标日的最后一根（目标日停牌时回退到最近交易日）
     *   周/月K —— 第一个不早于目标日的周期（数据日期是周期结束日）
     */
    function locateIndex(items, targetDate, period) {
        if (!targetDate) return -1
        if (period === 'day') {
            let idx = -1
            for (let i = 0; i < items.length; i++) {
                if (items[i].date <= targetDate) idx = i
                else break
            }
            return idx
        }
        for (let i = 0; i < items.length; i++) {
            if (items[i].date >= targetDate) return i
        }
        return items.length - 1
    }

    /** 让目标那根落在窗口中约 2/3 处，前面留出足够的历史走势 */
    function zoomRange(n, idx) {
        const windowSize = 120
        if (idx < 0 || n <= windowSize) return { start: 0, end: 100 }
        const head = Math.max(0, Math.min(idx - Math.round(windowSize * 0.65), n - windowSize))
        return { start: (head / n) * 100, end: ((head + windowSize) / n) * 100 }
    }

    function tipLine(c, label, value, color) {
        return (
            `<div style="display:flex;gap:12px;justify-content:space-between">` +
            `<span style="color:${c.sub}">${label}</span>` +
            `<span style="color:${color || c.text}">${value}</span></div>`
        )
    }

    /* ================================================================
     * 图表配置
     * ================================================================ */

    function klineOption(data, c, targetIdx = -1) {
        const items = data.items
        const dates = items.map((i) => i.date)
        const values = items.map((i) => [i.open, i.close, i.low, i.high])
        const closes = items.map((i) => i.close)
        const macd = calcMacd(closes)
        const target = targetIdx >= 0 ? items[targetIdx] : null
        const zoom = zoomRange(items.length, targetIdx)

        const volBars = items.map((i) => ({
            value: i.volume,
            itemStyle: { color: i.close >= i.open ? c.up : c.down, opacity: 0.5 },
        }))
        const macdBars = macd.macd.map((v) => ({
            value: +v.toFixed(3),
            itemStyle: { color: v >= 0 ? c.up : c.down, opacity: 0.75 },
        }))

        const axisLabel = { color: c.sub, fontSize: 10 }
        const splitLine = { lineStyle: { color: c.grid, type: 'dashed' } }
        const axis = (gridIndex, showLabel) => ({
            type: 'category',
            data: dates,
            gridIndex,
            boundaryGap: true,
            axisLine: { lineStyle: { color: c.grid } },
            axisTick: { show: false },
            axisLabel: showLabel ? { ...axisLabel, hideOverlap: true } : { show: false },
            splitLine: { show: false },
        })
        const yAxis = (gridIndex, formatter, splitNumber) => ({
            gridIndex,
            position: 'right',
            splitNumber,
            axisLine: { show: false },
            axisTick: { show: false },
            axisLabel: { ...axisLabel, formatter },
            splitLine,
        })

        return {
            backgroundColor: 'transparent',
            animation: false,
            textStyle: { color: c.text, fontSize: 11 },
            axisPointer: {
                link: [{ xAxisIndex: 'all' }],
                label: { backgroundColor: c.axis, color: c.text, fontSize: 10, borderWidth: 0 },
            },
            tooltip: {
                trigger: 'axis',
                backgroundColor: c.tipBg,
                borderColor: c.tipBorder,
                borderWidth: 1,
                padding: [8, 10],
                textStyle: { color: c.text, fontSize: 11 },
                axisPointer: { type: 'line', lineStyle: { color: c.sub, type: 'dashed' } },
                formatter: (params) => {
                    const idx = params?.[0]?.dataIndex
                    const it = items[idx]
                    if (!it) return ''
                    const prev = idx > 0 ? items[idx - 1].close : it.open
                    const pct = prev ? ((it.close - prev) / prev) * 100 : 0
                    const tone = it.close >= prev ? c.up : c.down
                    return (
                        `<div style="min-width:150px">` +
                        tipLine(c, it.date, pct.toFixed(2) + '%', tone) +
                        tipLine(c, '开', it.open.toFixed(2)) +
                        tipLine(c, '收', it.close.toFixed(2)) +
                        tipLine(c, '高', it.high.toFixed(2)) +
                        tipLine(c, '低', it.low.toFixed(2)) +
                        tipLine(c, '量', fmtVol(it.volume)) +
                        '</div>'
                    )
                },
            },
            grid: [
                { left: 8, right: 52, top: 22, height: 196 },
                { left: 8, right: 52, top: 240, height: 52 },
                { left: 8, right: 52, top: 310, height: 52 },
            ],
            xAxis: [axis(0, false), axis(1, false), axis(2, true)],
            yAxis: [
                { ...yAxis(0, (v) => v.toFixed(2)), scale: true },
                yAxis(1, (v) => fmtVol(v), 2),
                yAxis(2, (v) => v.toFixed(2), 2),
            ],
            dataZoom: [
                {
                    type: 'inside',
                    xAxisIndex: [0, 1, 2],
                    start: zoom.start,
                    end: zoom.end,
                    minValueSpan: 20,
                },
            ],
            series: [
                {
                    name: 'K线',
                    type: 'candlestick',
                    data: values,
                    itemStyle: {
                        color: c.up,
                        color0: c.down,
                        borderColor: c.up,
                        borderColor0: c.down,
                    },
                    // 筛选日：竖直虚线标注
                    markLine: target
                        ? {
                              silent: true,
                              symbol: 'none',
                              label: {
                                  show: true,
                                  position: 'start',
                                  formatter: target.date,
                                  color: c.accent,
                                  fontSize: 10,
                                  backgroundColor: c.tipBg,
                                  padding: [2, 4],
                                  borderRadius: 3,
                              },
                              lineStyle: { color: c.accent, type: 'dashed', width: 1 },
                              data: [{ xAxis: target.date }],
                          }
                        : undefined,
                },
                ...MAS.map((m) => ({
                    name: `MA${m.n}`,
                    type: 'line',
                    data: ma(closes, m.n),
                    smooth: false,
                    symbol: 'none',
                    lineStyle: { width: 1, color: m.color },
                    itemStyle: { color: m.color },
                    z: 3,
                    emphasis: { disabled: true },
                })),
                {
                    name: '成交量',
                    type: 'bar',
                    xAxisIndex: 1,
                    yAxisIndex: 1,
                    data: volBars,
                    barWidth: '62%',
                    emphasis: { disabled: true },
                },
                {
                    name: 'MACD',
                    type: 'bar',
                    xAxisIndex: 2,
                    yAxisIndex: 2,
                    data: macdBars,
                    barWidth: '40%',
                    emphasis: { disabled: true },
                },
                {
                    name: 'DIF',
                    type: 'line',
                    xAxisIndex: 2,
                    yAxisIndex: 2,
                    data: macd.dif.map((v) => +v.toFixed(3)),
                    smooth: false,
                    symbol: 'none',
                    lineStyle: { width: 1, color: '#e8c15a' },
                    itemStyle: { color: '#e8c15a' },
                    emphasis: { disabled: true },
                },
                {
                    name: 'DEA',
                    type: 'line',
                    xAxisIndex: 2,
                    yAxisIndex: 2,
                    data: macd.dea.map((v) => +v.toFixed(3)),
                    smooth: false,
                    symbol: 'none',
                    lineStyle: { width: 1, color: '#d98cf0' },
                    itemStyle: { color: '#d98cf0' },
                    emphasis: { disabled: true },
                },
            ],
        }
    }

    function minuteOption(data, c) {
        const points = data.points
        const times = points.map((p) => fmtTime(p.t))
        const prices = points.map((p) => p.price)
        const avgs = points.map((p) => +p.avg.toFixed(2))
        const vols = points.map((p, i) => {
            const prevVol = i > 0 ? points[i - 1].vol : 0
            return Math.max(0, p.vol - prevVol)
        })
        const prev = data.prev || prices[0]

        // 以昨收为中心左右对称，便于观察涨跌幅度
        const span = Math.max(...prices.map((v) => Math.abs(v - prev)), prev * 0.002) * 1.1
        const axisLabel = { color: c.sub, fontSize: 10 }
        const splitLine = { lineStyle: { color: c.grid, type: 'dashed' } }

        return {
            backgroundColor: 'transparent',
            animation: false,
            textStyle: { color: c.text, fontSize: 11 },
            tooltip: {
                trigger: 'axis',
                backgroundColor: c.tipBg,
                borderColor: c.tipBorder,
                borderWidth: 1,
                padding: [8, 10],
                textStyle: { color: c.text, fontSize: 11 },
                axisPointer: { type: 'line', lineStyle: { color: c.sub, type: 'dashed' } },
                formatter: (params) => {
                    const idx = params?.[0]?.dataIndex
                    const p = points[idx]
                    if (!p) return ''
                    const pct = prev ? ((p.price - prev) / prev) * 100 : 0
                    const tone = p.price >= prev ? c.up : c.down
                    return (
                        `<div style="min-width:140px">` +
                        tipLine(c, fmtTime(p.t), pct.toFixed(2) + '%', tone) +
                        tipLine(c, '价', p.price.toFixed(2)) +
                        tipLine(c, '均', p.avg.toFixed(2)) +
                        tipLine(c, '量', fmtVol(vols[idx])) +
                        '</div>'
                    )
                },
            },
            grid: [
                { left: 8, right: 52, top: 22, height: 248 },
                { left: 8, right: 52, top: 300, height: 62 },
            ],
            xAxis: [
                {
                    type: 'category',
                    data: times,
                    gridIndex: 0,
                    boundaryGap: false,
                    axisLine: { lineStyle: { color: c.grid } },
                    axisTick: { show: false },
                    axisLabel: { show: false },
                    splitLine: { show: false },
                },
                {
                    type: 'category',
                    data: times,
                    gridIndex: 1,
                    boundaryGap: false,
                    axisLine: { lineStyle: { color: c.grid } },
                    axisTick: { show: false },
                    axisLabel: { ...axisLabel, interval: (index, value) => MINUTE_TICKS.includes(value) },
                    splitLine: { show: false },
                },
            ],
            yAxis: [
                {
                    gridIndex: 0,
                    position: 'right',
                    min: +(prev - span).toFixed(2),
                    max: +(prev + span).toFixed(2),
                    axisLine: { show: false },
                    axisTick: { show: false },
                    axisLabel: { ...axisLabel, formatter: (v) => v.toFixed(2) },
                    splitLine,
                },
                {
                    gridIndex: 1,
                    position: 'right',
                    splitNumber: 2,
                    axisLine: { show: false },
                    axisTick: { show: false },
                    axisLabel: { ...axisLabel, formatter: (v) => fmtVol(v) },
                    splitLine,
                },
            ],
            series: [
                {
                    name: '价格',
                    type: 'line',
                    data: prices,
                    smooth: false,
                    symbol: 'none',
                    lineStyle: { width: 1.2, color: '#4da3ff' },
                    itemStyle: { color: '#4da3ff' },
                    areaStyle: {
                        color: {
                            type: 'linear',
                            x: 0,
                            y: 0,
                            x2: 0,
                            y2: 1,
                            colorStops: [
                                { offset: 0, color: 'rgba(77,163,255,0.28)' },
                                { offset: 1, color: 'rgba(77,163,255,0.02)' },
                            ],
                        },
                    },
                    markLine: {
                        silent: true,
                        symbol: 'none',
                        label: { show: false },
                        lineStyle: { color: c.sub, type: 'dashed', width: 1 },
                        data: [{ yAxis: prev }],
                    },
                },
                {
                    name: '均价',
                    type: 'line',
                    data: avgs,
                    smooth: false,
                    symbol: 'none',
                    lineStyle: { width: 1, color: '#e8c15a' },
                    itemStyle: { color: '#e8c15a' },
                },
                {
                    name: '成交量',
                    type: 'bar',
                    xAxisIndex: 1,
                    yAxisIndex: 1,
                    data: vols.map((v, i) => ({
                        value: v,
                        itemStyle: {
                            color: points[i].price >= (i > 0 ? points[i - 1].price : prev) ? c.up : c.down,
                            opacity: 0.5,
                        },
                    })),
                    barWidth: '62%',
                    emphasis: { disabled: true },
                },
            ],
        }
    }

    /* ================================================================
     * DOM
     * ================================================================ */

    function buildDom() {
        root = document.createElement('div')
        root.className = 'kline-popover'

        const head = document.createElement('div')
        head.className = 'kline-head'

        const title = document.createElement('div')
        title.className = 'kline-title'
        nameEl = document.createElement('span')
        nameEl.className = 'kline-name'
        codeEl = document.createElement('span')
        codeEl.className = 'kline-code'
        title.append(nameEl, codeEl)

        const quote = document.createElement('div')
        quote.className = 'kline-quote'
        priceEl = document.createElement('span')
        priceEl.className = 'kline-price'
        pctEl = document.createElement('span')
        pctEl.className = 'kline-pct'
        quote.append(priceEl, pctEl)

        head.append(title, quote)

        metaEl = document.createElement('div')
        metaEl.className = 'kline-meta'

        const tabs = document.createElement('div')
        tabs.className = 'kline-tabs'
        tabEls = PERIODS.map((p) => {
            const btn = document.createElement('button')
            btn.type = 'button'
            btn.className = 'kline-tab'
            btn.textContent = p.label
            btn.addEventListener('click', () => setPeriod(p.key))
            tabs.appendChild(btn)
            return { key: p.key, el: btn }
        })

        chartDom = document.createElement('div')
        chartDom.className = 'kline-chart'

        stateEl = document.createElement('div')
        stateEl.className = 'kline-state'

        root.append(head, metaEl, tabs, chartDom, stateEl)
        root.addEventListener('mouseenter', cancelHide)
        root.addEventListener('mouseleave', () => scheduleHide(60))
        document.body.appendChild(root)

        chart = echarts.init(chartDom, null, { renderer: 'canvas' })
        chart.on('updateAxisPointer', (e) => {
            const value = e?.axesInfo?.[0]?.value
            if (value == null) return
            // category 轴的 pointer 值是数据索引（数字），不是分类名
            if (curPeriod === 'minute') updateMinuteMeta(value)
            else updateMeta(value)
        })

        // 列表滚动 / 窗口缩放时跟随或收起，避免弹窗与锚点错位
        window.addEventListener('scroll', onScroll, true)
        window.addEventListener('resize', onResize)
    }

    function onScroll(e) {
        if (!root || root.style.display === 'none') return
        if (e.target instanceof Node && root.contains(e.target)) return
        hide()
    }

    function onResize() {
        if (root && root.style.display !== 'none') place()
    }

    function setState(text) {
        stateEl.textContent = text || ''
        stateEl.style.display = text ? 'flex' : 'none'
    }

    function updateHead(quote) {
        if (!quote) {
            priceEl.textContent = ''
            pctEl.textContent = ''
            return
        }
        const tone = quote.chg > 0 ? 'up' : quote.chg < 0 ? 'down' : ''
        priceEl.textContent = quote.price.toFixed(2)
        priceEl.className = 'kline-price ' + tone
        const signChg = quote.chg >= 0 ? '+' : ''
        const signPct = quote.pct >= 0 ? '+' : ''
        pctEl.textContent = `${signChg}${quote.chg.toFixed(2)} ${signPct}${quote.pct.toFixed(2)}%`
        pctEl.className = 'kline-pct ' + tone
    }

    function updateMeta(index) {
        if (!klineItems?.length) return
        const idx = typeof index === 'number' ? index : klineItems.findIndex((i) => i.date === index)
        if (idx < 0 || !klineItems[idx]) return
        const it = klineItems[idx]
        const prev = idx > 0 ? klineItems[idx - 1].close : it.open
        const chg = it.close - prev
        const pct = prev ? (chg / prev) * 100 : 0
        metaEl.textContent =
            `${it.date} 开:${it.open.toFixed(2)} 高:${it.high.toFixed(2)} ` +
            `低:${it.low.toFixed(2)} 收:${it.close.toFixed(2)} ` +
            `涨跌:${chg >= 0 ? '+' : ''}${chg.toFixed(2)} 涨幅:${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`
    }

    function updateMinuteMeta(index) {
        const p = minutePoints?.[typeof index === 'number' ? index : 0]
        if (!p) return
        const pct = minutePrev ? ((p.price - minutePrev) / minutePrev) * 100 : 0
        metaEl.textContent =
            `${fmtTime(p.t)} 价:${p.price.toFixed(2)} 均:${p.avg.toFixed(2)} ` +
            `涨幅:${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`
    }

    function updateMinuteMetaLatest() {
        if (!minutePoints?.length) {
            metaEl.textContent = ''
            return
        }
        updateMinuteMeta(minutePoints.length - 1)
    }

    /* ================================================================
     * 定位与显隐
     * ================================================================ */

    function place() {
        if (!anchorEl) return
        const width = root.offsetWidth || 520
        const height = root.offsetHeight || 470
        const gapX = 10
        const gapY = 8
        const rect = anchorEl.getBoundingClientRect()

        let left = rect.right + gapX
        if (left + width > window.innerWidth - gapY) left = rect.left - width - gapX
        if (left < gapY) left = Math.max(gapY, Math.min(rect.left, window.innerWidth - width - gapY))

        // 优先与锚点行顶部对齐；下方空间不足时上移，让锚点行保持可见
        let top = rect.top - 6
        if (top + height > window.innerHeight - gapY) top = rect.bottom - height + 20
        if (top < gapY) top = gapY
        if (top + height > window.innerHeight - gapY) top = window.innerHeight - height - gapY

        root.style.left = left + 'px'
        root.style.top = top + 'px'
    }

    function cancelHide() {
        if (hideTimer) {
            clearTimeout(hideTimer)
            hideTimer = null
        }
    }

    function scheduleHide(delay = 180) {
        cancelHide()
        hideTimer = setTimeout(hide, delay)
    }

    function hide() {
        cancelHide()
        anchorEl = null
        if (root) root.style.display = 'none'
    }

    /* ================================================================
     * 渲染
     * ================================================================ */

    async function render() {
        const id = ++reqSeq
        chartDom.style.visibility = 'hidden'
        setState('加载中…')
        metaEl.textContent = ''

        try {
            const data =
                curPeriod === 'minute'
                    ? await loadMinute(curCode, curDate)
                    : await loadKline(curCode, curPeriod, curDate)
            if (id !== reqSeq) return

            if (curPeriod === 'minute') {
                if (!data.points.length) throw new Error('暂无分时数据')
                klineItems = null
                minutePoints = data.points
                minutePrev = data.prev || data.points[0].price
                updateHead(quoteOfBar(data.points[data.points.length - 1].price, minutePrev))
                updateMinuteMetaLatest()
                chart.clear()
                chart.setOption(minuteOption(data, colors()))
            } else {
                klineItems = data.items
                minutePoints = null
                const targetIdx = locateIndex(klineItems, curDate, curPeriod)
                const barIdx = targetIdx >= 0 ? targetIdx : klineItems.length - 1
                const bar = klineItems[barIdx]
                const prevClose = barIdx > 0 ? klineItems[barIdx - 1].close : bar.open
                updateHead(quoteOfBar(bar.close, prevClose))
                updateMeta(barIdx)
                chart.clear()
                chart.setOption(klineOption(data, colors(), targetIdx))
            }

            chartDom.style.visibility = 'visible'
            setState('')
            place()
            chart.resize()
        } catch (err) {
            if (id !== reqSeq) return
            chartDom.style.visibility = 'hidden'
            setState(err?.message || '加载失败')
        }
    }

    function setPeriod(key) {
        if (curPeriod === key) return
        curPeriod = key
        syncTabs()
        if (curCode) render()
    }

    function syncTabs() {
        tabEls.forEach((t) => t.el.classList.toggle('active', t.key === curPeriod))
    }

    /* ================================================================
     * 对外接口
     * ================================================================ */

    function show(options) {
        const nextCode = String(options?.code || '')
        if (!nextCode) return
        cancelHide()
        if (!root) buildDom()

        const nextDate = normalizeDate(options?.date)
        const sameStock = curCode === nextCode && curDate === nextDate && anchorEl === options.anchor
        anchorEl = options.anchor || anchorEl
        curCode = nextCode
        curDate = nextDate
        nameEl.textContent = options.name || ''
        codeEl.textContent = curCode
        root.style.display = 'block'
        syncTabs()
        place()

        if (sameStock) {
            chart.resize()
            return
        }
        klineItems = null
        minutePoints = null
        render()
    }

    function destroy() {
        cancelHide()
        window.removeEventListener('scroll', onScroll, true)
        window.removeEventListener('resize', onResize)
        if (chart) chart.dispose()
        if (root) root.remove()
        root = null
        chart = null
        chartDom = null
        anchorEl = null
        curCode = ''
    }

    return { show, hide, scheduleHide, cancelHide, destroy }
})()
