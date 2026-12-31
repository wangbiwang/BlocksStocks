/**
 * BlocksStocks 策略函数模块
 *
 * 板块层（结构强势链）：
 *   B1 自身趋势 → B2 防追高 → B3 资金 → B4 09:35早盘确认 → B-R评分排序 → 前N
 * 个股层：暂时保持原策略不变
 */

const STRATEGY_CONFIG = Object.freeze({
    block: Object.freeze({
        maxStrongBlocks: 5,
        minFundScore: 55,
        minEarlyScore: 55,
        maxEarlyDrop: 0.2,
        overheatMa10Ratio: 1.055,
        overheatMa60Ratio: 1.15,
        weights: Object.freeze({
            relative: 0.4,
            funds: 0.35,
            early: 0.25,
        }),
    }),
})

/* ================================================================
 * 基础数据处理 (与原版 handleRate 相同)
 * ================================================================ */

function handleRate(obj, ele, type, dates) {
    const num = (e) => (e ? Number(Number(e).toFixed(3)) : 0)
    const { nd1, td, pd1, pd2, pd3, pd4 } = dates
    let t = type === 'block' ? '指数@' : ''

    obj[td] = {
        涨跌幅: num(ele[`${t}涨跌幅:前复权[${td}]`]),
        资金流向: num(ele[`${t}资金流向[${td}]`]),
        大单净额: num(ele[`${t}dde大单净额[${td}]`]),
        大单净量: num(ele[`${t}大单净量[${td}]`] || ele[`${t}dde大单净量[${td}]`] || 0),
    }
    obj[`${td} 09:35`] = {
        涨跌幅: num(ele[`${t}分时涨跌幅:前复权[${td} 09:35]`]),
        资金流向: num(ele[`${t}分时资金流向[${td} 09:35]`]),
        大单净额: num(ele[`${t}分时dde大单净额[${td} 09:35]`]),
    }
    obj[`${td} 09:33`] = {
        涨跌幅: num(ele[`${t}分时涨跌幅:前复权[${td} 09:33]`]),
        资金流向: num(ele[`${t}分时资金流向[${td} 09:33]`]),
        大单净额: num(ele[`${t}分时dde大单净额[${td} 09:33]`]),
    }
    obj[pd1] = {
        涨跌幅: num(ele[`${t}涨跌幅:前复权[${pd1}]`] || ele[`${t}分时涨跌幅:前复权[${pd1} 15:00]`]),
        资金流向: num(ele[`${t}资金流向[${pd1}]`] || ele[`${t}分时资金流向[${pd1} 15:00]`]),
        大单净额: num(ele[`${t}dde大单净额[${pd1}]`] || ele[`${t}分时dde大单净额[${pd1} 15:00]`]),
        大单净量: num(ele[`${t}dde大单净量[${pd1}]`] || ele[`${t}分时dde大单净量[${pd1} 15:00]`]),
    }
    obj[nd1] = { 涨跌幅: num(ele[`${t}涨跌幅:前复权[${nd1}]`]) }
    obj[pd2] = { 涨跌幅: num(ele[`${t}涨跌幅:前复权[${pd2}]`]) }

    // === 均线 (字段名：N日均线[DATE] / N日指数@均线[DATE]) ===
    const maPre = type === 'block' ? '日指数@均线' : '日均线'
    obj.M01 = num(ele[`1${maPre}[${pd1}]`])
    obj.M05 = num(ele[`5${maPre}[${pd1}]`])
    obj.M10 = num(ele[`10${maPre}[${pd1}]`])
    obj.M21 = num(ele[`21${maPre}[${pd1}]`])
    obj.M60 = num(ele[`60${maPre}[${pd1}]`])
    obj.prevM05 = num(ele[`5${maPre}[${pd2}]`] || 0)
    obj.prevM10 = num(ele[`10${maPre}[${pd2}]`] || 0)
    obj.prevM21 = num(ele[`21${maPre}[${pd2}]`] || 0)
    obj.prevM60 = num(ele[`60${maPre}[${pd2}]`] || 0)

    // === MACD (字段名：macd(diff值)[DATE] / 指数@macd(diff值)[DATE]) ===
    // Block: macd[DATE], Stock: macd(macd值)[DATE]
    const macdSuffix = type === 'block' ? '' : '(macd值)'
    obj.macdDiff = num(ele[`${t}macd(diff值)[${pd1}]`])
    obj.macdDea  = num(ele[`${t}macd(dea值)[${pd1}]`])
    obj.macdMacd = num(ele[`${t}macd${macdSuffix}[${pd1}]`])
    obj.prevMacdDiff = num(ele[`${t}macd(diff值)[${pd2}]`] || 0)
    obj.prevMacdDea  = num(ele[`${t}macd(dea值)[${pd2}]`] || 0)
    obj.prevMacdMacd = num(ele[`${t}macd${macdSuffix}[${pd2}]`] || 0)

    if (type !== 'block') {
        obj['股票简称'] = ele['股票简称'] || ''
        obj['行业'] = ele['所属同花顺行业']?.split('-')[1] || ''
        obj['三级行业'] = ele['所属同花顺行业']?.split('-')[2] || ''
        obj[pd1]['热度排名'] = ele[`个股热度排名[${pd1}]`] || ele[`个股热度排名[${td}]`]
        obj[pd1]['收盘价'] = num(ele[`收盘价:不复权[${pd1}]`]) || 0
        obj[`${td} 09:35`]['收盘价'] = num(ele[`分时收盘价:不复权[${td} 09:35]`]) || 0
        obj[pd1]['流通市值'] = ele[`a股市值(不含限售股)[${pd1}]`] || 0
        // 前5交易日区间最高价（突破判断）
        const highKey = Object.keys(ele).find(k => k.startsWith('区间最高价:不复权['))
        obj.rangeHigh5 = highKey ? num(ele[highKey]) : 0
        // vol5 对比
        obj.vol5Pd1 = num(ele[`5日vol[${pd1}]`])
        obj.vol5Pd2 = num(ele[`5日vol[${pd2}]`])
        // 日成交量对比
        obj.volDaily1 = num(ele[`成交量[${pd1}]`])
        obj.volDaily2 = num(ele[`成交量[${pd2}]`])
        obj.volDaily3 = num(ele[`成交量[${pd3}]`])
        const code = ele['code'] || ''
        obj['code'] = code
        obj[pd1]['涨停时间'] = ele[`首次涨停时间[${pd1}]`] || ''
        obj[pd1]['连板天数'] = ele[`连续涨停天数[${pd1}]`] || 0
        const isMain = code.startsWith('60') || code.startsWith('00')
        obj['昨日涨停'] = obj[pd1]['涨跌幅'] >= (isMain ? 9.5 : 19.5)
        obj['09:35涨跌幅排名'] = ele['09:35涨跌幅排名'] || 9999
        obj['昨日涨跌幅排名'] = ele['昨日涨跌幅排名'] || 9999
    } else {
        obj['指数简称'] = ele['指数简称'] || ''
        obj.code = ele['code'] || ele['指数代码'] || ''
        obj[`${td} 09:35`]['成交量'] = num(ele[`${t}分时成交量[${td} 09:35]`])
        obj['09:35涨跌幅排名'] = ele['09:35涨跌幅排名'] || 9999
        obj['昨日涨跌幅排名'] = ele['昨日涨跌幅排名'] || 9999
        // 成交量对比用
        obj.volPd1 = num(ele[`${t}成交量[${pd1}]`])
        obj.volPd2 = num(ele[`${t}成交量[${pd2}]`])
        obj.volPd3 = num(ele[`${t}成交量[${pd3}]`] || 0)
        obj.volPd4 = num(ele[`${t}成交量[${pd4}]`] || 0)
        obj.limitUpCount = num(ele[`${t}涨停家数[${pd1}]`] || 0)

        // 板块层结构化策略所需：保留缺失值，避免把“字段缺失”误当成 0
        const rawNum = (value) => {
            if (value === undefined || value === null || value === '') return null
            const n = Number(value)
            return Number.isFinite(n) ? n : null
        }
        const ranges = Object.keys(ele)
            .map((key) => {
                const match = key.match(/区间涨跌幅[^\[]*\[(\d{8})-(\d{8})\]/)
                return match ? { start: match[1], value: rawNum(ele[key]) } : null
            })
            .filter((item) => item && item.value !== null)
            .sort((a, b) => b.start.localeCompare(a.start))

        const early = rawNum(ele[`${t}分时涨跌幅:前复权[${td} 09:35]`])
        const earlyPrev = rawNum(ele[`${t}分时涨跌幅:前复权[${td} 09:33]`])
        obj.blockMetrics = {
            ydChg: rawNum(ele[`${t}涨跌幅:前复权[${pd1}]`]),
            ret3: ranges[0]?.value ?? null,
            ret5: ranges[1]?.value ?? null,
            ret10: ranges[2]?.value ?? null,
            earlyChg: early,
            earlyDelta: early !== null && earlyPrev !== null ? early - earlyPrev : null,
            ydDdeNet: rawNum(ele[`${t}dde大单净额[${pd1}]`]),
            flow0935: rawNum(ele[`${t}分时资金流向[${td} 09:35]`]),
            ddeNet0935: rawNum(ele[`${t}分时dde大单净额[${td} 09:35]`]),
            mainFlow0935: rawNum(ele[`${t}分时主力资金流向[${td} 09:35]`]),
            ddeRatio0935: rawNum(ele[`${t}分时dde大单净量[${td} 09:35]`]),
        }
    }
}

/* ================================================================
 * 个股强势策略（资金持续性 + 开盘质量 + MACD连续放大）
 * ================================================================ */

function evaluateStockStrong(item, dates) {
    const { pd1 } = dates

    const c = item['code'] || ''
    const isMain = c.startsWith('60') || c.startsWith('00')
    const isLimitUp = (item[pd1]?.涨跌幅 || 0) >= (isMain ? 9.5 : 19.5)
    const trend12ma = item.M01 > item.M05 && item.M01 > item.M10 && item.M01 > item.M21 && item.M01 > item.M60 && item.M05 > item.M10
        && item.M05 > item.prevM05 && item.M10 > item.prevM10 && item.M21 > item.prevM21
    const trend12 = trend12ma && (isLimitUp || item.M60 > item.prevM60)
    const trend3 = item.macdDiff > item.macdDea || item.macdMacd > item.prevMacdMacd
    const trend4 = item.macdMacd > item.prevMacdMacd && item.macdDiff > item.prevMacdDiff && item.macdDea > item.prevMacdDea
    const fund1 = (item[pd1]?.大单净额 || 0) > 0
    const change1 = (item[pd1]?.涨跌幅 || 0) > 0
    const fund2 = (item[dates.pd2]?.大单净额 || 0) > 0 || (fund1 && change1)  // 连续2日或pd1主力净流入+涨
    const change2 = (item[`${dates.td} 09:35`]?.涨跌幅 || 0) > 0
    const pd1Chg = item[pd1]?.涨跌幅 || 0
    const c0935Chg = item[`${dates.td} 09:35`]?.涨跌幅 || 0
    const openQuality = pd1Chg > 0.5 && c0935Chg / pd1Chg > 0.2   // 开盘贡献度>20%，避免尾盘偷袭
    // 前一交易日收盘价接近前5日新高（95%以上）
    const breakout = (item[pd1]?.收盘价 || 0) >= item.rangeHigh5 * 0.95
    // pd1成交量 > pd2（较前日放量），涨停豁免
    const volDailyBreak = (item.volDaily1 || 0) > (item.volDaily2 || 0) || isLimitUp
    // MACD柱加速确认（pd1柱 > pd2柱，与trend4交叉验证）
    const macdSeq = item.macdMacd > item.prevMacdMacd
    // 需求差距在扩大（力度加速，不仅是方向）
    const pd2Chg = item[dates.pd2]?.涨跌幅 || 0
    const accel = pd1Chg > pd2Chg || c0935Chg > pd1Chg   // 昨日涨幅>前日 或 今早已超昨日全天

    return {
        isStrong: trend12 && trend3 && trend4 && fund1 && fund2 && change1 && change2 && openQuality && breakout && volDailyBreak && macdSeq && accel,
        conditions: { trend12, trend3, trend4, fund1, fund2, change1, change2, openQuality, breakout, volDailyBreak, macdSeq, accel },
    }
}

/* ================================================================
 * 板块层筛选链（结构强势）
 *   B1 自身趋势 → B2 防追高 → B3 资金 → B4 09:35早盘确认
 *   → B-R 相对强度综合排序 → B-L 前N
 * ================================================================ */

function averageFinite(values) {
    const valid = values.filter((value) => value !== null && value !== undefined && Number.isFinite(value))
    return valid.length ? valid.reduce((sum, value) => sum + value, 0) / valid.length : null
}

/** 将一组数值转换为 0~100 的横截面百分位，缺失值返回 null */
function percentileScores(values) {
    const valid = values.filter((value) => value !== null && value !== undefined && Number.isFinite(value))
    if (!valid.length) return values.map(() => null)
    const sorted = [...valid].sort((a, b) => a - b)
    return values.map((value) => {
        if (value === null || value === undefined || !Number.isFinite(value)) return null
        const below = sorted.findIndex((item) => item >= value)
        const above = sorted.findIndex((item) => item > value)
        const equalStart = below === -1 ? sorted.length : below
        const equalEnd = above === -1 ? sorted.length : above
        const equal = equalEnd - equalStart
        return ((equalStart + equal / 2) / sorted.length) * 100
    })
}

/**
 * 对同一类型（行业或概念）的板块列表计算结构指标、闸门结果与最终前N名额。
 * 这是板块层的唯一计算入口；evaluateBlockStrong 只读取这里写入的结果。
 */
function computeBlockCrossSection(items) {
    if (!Array.isArray(items) || !items.length) return items || []
    const cfg = STRATEGY_CONFIG.block

    const withMetrics = items.filter((item) => item.blockMetrics)
    if (!withMetrics.length) {
        items.forEach((item) => {
            item.blockScores = null
            item.structureScore = null
            item.structureStrong = false
            item.structureRank = null
            item.structureConditions = {}
            item.structureEligible = false
        })
        return items
    }

    const pct = {}
    for (const key of ['ydChg', 'ret3', 'ret5', 'ret10', 'earlyChg', 'earlyDelta', 'ydDdeNet', 'flow0935', 'ddeNet0935', 'mainFlow0935', 'ddeRatio0935']) {
        pct[key] = percentileScores(withMetrics.map((item) => item.blockMetrics[key]))
    }

    withMetrics.forEach((item, index) => {
        const metrics = item.blockMetrics
        const relativeParts = [pct.ydChg[index], pct.ret3[index], pct.ret5[index], pct.ret10[index]].filter((value) => value !== null)
        const fundParts = [pct.ydDdeNet[index], pct.flow0935[index], pct.ddeNet0935[index], pct.mainFlow0935[index], pct.ddeRatio0935[index]].filter((value) => value !== null)
        const earlyParts = [pct.earlyChg[index], pct.earlyDelta[index]].filter((value) => value !== null)

        const relativeScore = relativeParts.length >= 3 ? averageFinite(relativeParts) : null
        const fundScore = fundParts.length >= 3 ? averageFinite(fundParts) : null
        const earlyScore = earlyParts.length ? averageFinite(earlyParts) : null
        const totalScore = relativeScore !== null && fundScore !== null && earlyScore !== null
            ? relativeScore * cfg.weights.relative + fundScore * cfg.weights.funds + earlyScore * cfg.weights.early
            : null

        // B1 沿用原 V7 板块趋势口径（不要求 MA5 > MA21）
        const trendMaOk = item.M01 > item.M05 && item.M01 > item.M10 && item.M01 > item.M21
            && item.M01 > item.M60 && item.M05 > item.prevM05
        const trendMacdOk = item.macdMacd > item.prevMacdMacd && item.macdDiff > item.prevMacdDiff
        const trendOk = item.M60 > 0 && item.M10 > 0 && trendMaOk && trendMacdOk
        const notOverheat = item.M60 > 0 && item.M10 > 0
            && !(item.M01 / item.M10 > cfg.overheatMa10Ratio && item.M01 / item.M60 > cfg.overheatMa60Ratio)
        const fundYdOk = metrics.ydDdeNet !== null && metrics.ydDdeNet > 0
        const fundMainOk = metrics.mainFlow0935 !== null && metrics.mainFlow0935 > 0
        const fundDdeNetOk = metrics.ddeNet0935 !== null && metrics.ddeNet0935 > 0
        const fundDdeRatioOk = metrics.ddeRatio0935 !== null && metrics.ddeRatio0935 > 0
        const fundScoreOk = fundScore !== null && fundScore >= cfg.minFundScore
        const earlyScoreOk = earlyScore !== null && earlyScore >= cfg.minEarlyScore
        const earlyFadeOk = metrics.earlyDelta !== null && metrics.earlyDelta >= -cfg.maxEarlyDrop
        const relativeScoreOk = relativeScore !== null

        const conditions = {
            trendOk,
            notOverheat,
            fundYdOk,
            fundMainOk,
            fundDdeNetOk,
            fundDdeRatioOk,
            fundScoreOk,
            earlyScoreOk,
            earlyFadeOk,
            relativeScoreOk,
        }
        item.blockScores = {
            relative: relativeScore === null ? null : Math.round(relativeScore * 10) / 10,
            funds: fundScore === null ? null : Math.round(fundScore * 10) / 10,
            early: earlyScore === null ? null : Math.round(earlyScore * 10) / 10,
            total: totalScore === null ? null : Math.round(totalScore * 10) / 10,
        }
        item.structureScore = item.blockScores.total
        item.structureConditions = conditions
        item.structureEligible = Object.values(conditions).every(Boolean)
        item.structureStrong = false
        item.structureRank = null
    })

    for (const item of items) {
        if (!item.blockMetrics) {
            item.blockScores = null
            item.structureScore = null
            item.structureConditions = {}
            item.structureEligible = false
            item.structureStrong = false
            item.structureRank = null
        }
    }

    items
        .filter((item) => item.structureEligible)
        .sort((a, b) => (b.structureScore - a.structureScore)
            || ((b.blockMetrics?.earlyChg ?? -1e9) - (a.blockMetrics?.earlyChg ?? -1e9)))
        .forEach((item, index) => {
            item.structureRank = index + 1
            item.structureStrong = index < cfg.maxStrongBlocks
        })
    return items
}

function evaluateBlockStrong(item) {
    return {
        isStrong: item?.structureStrong === true,
        score: item?.structureScore ?? null,
        conditions: item?.structureConditions || {},
    }
}

/* ================================================================
 * 查询构造 (增加 MACD + 前1日均线)
 * ================================================================ */

function getQuestions(type, datas, BlockType, BlockName) {
    const { nd1, td, pd1, pd2, pd3, pd4 } = datas
    let questions = []

    const macdBlock = `${pd1}(MACD(DIFF值);MACD(DEA值);MACD);${pd2}(MACD(DIFF值);MACD(DEA值);MACD)`
    const maBlock   = `${pd1}(1日均线和M5和M10和M21和M60);${pd2}(1日均线和M5和M10和M21和M60)`

    if (type === 'block-行业') {
        questions[0] = `${td}涨跌幅;${td} 09:35涨跌幅降序;${td} 09:35资金流向大单净额;${td} 09:33涨跌幅资金流向大单净额;${pd2}涨跌幅成交量大单净额;${td}前3交易日涨跌幅;${td}前3交易日资金流向;${pd1}前5交易日区间最高价;${pd1}资金流向大单净额;二级行业`
        questions[1] = `${td} 09:35涨跌幅降序;${pd1}涨跌幅;${pd1}成交量;${pd2}成交量;${pd3}成交量;${pd1}涨停家数;${maBlock};二级行业`
        questions[2] = `${td} 09:35涨跌幅降序;${pd1}涨跌幅;${td}涨跌幅;${macdBlock};二级行业`
        questions[3] = `${td} 09:35主力资金流向;dde大单净量;${td}前5交易日涨跌幅;${td}前10交易日涨跌幅;${td} 09:35涨跌幅降序;二级行业`
    } else if (type === 'block-概念') {
        questions[0] = `${td}涨跌幅;${td} 09:35涨跌幅降序;${td} 09:35资金流向大单净额;${td} 09:33涨跌幅资金流向大单净额;${pd2}涨跌幅成交量大单净额;${td}前3交易日涨跌幅;${td}前3交易日资金流向;${pd1}前5交易日区间最高价;${pd1}资金流向大单净额;概念`
        questions[1] = `${td} 09:35涨跌幅降序;${pd1}涨跌幅;${pd1}成交量;${pd2}成交量;${pd3}成交量;${pd1}涨停家数;${maBlock};概念`
        questions[2] = `${td} 09:35涨跌幅降序;${pd1}涨跌幅;${td}涨跌幅;${macdBlock};概念`
        questions[3] = `${td} 09:35主力资金流向;dde大单净量;${td}前5交易日涨跌幅;${td}前10交易日涨跌幅;${td} 09:35涨跌幅降序;概念`
    }
    if (type === 'stock') {
        BlockType = BlockType == '行业' ? '所属行业包含' : '所属概念包含'
        const macdStock = `${pd1}(MACD(DIFF值);MACD(DEA值);MACD);${pd2}(MACD(DIFF值);MACD(DEA值);MACD)`
        questions[0] = `${td} 09:35涨跌幅降序;${pd1}涨跌幅资金流向大单净额;${pd1}收盘价;${pd1}热度排名;${pd1}前5交易日区间最高价不复权;${pd1}成交量;${td} 09:35涨跌幅资金流向大单净额;${td} 09:33涨跌幅资金流向大单净额;行业概念主板创业非ST;${BlockType}${BlockName}`
        questions[1] = `${pd1}涨跌幅降序;${nd1}涨跌幅;${td}涨跌幅;${pd2}涨跌幅;${pd2}成交量;${pd2}大单净额;三级行业;${pd1}(1日均线和M5);${pd2}(1日均线和M5);行业概念主板创业非ST;${BlockType}${BlockName}`
        questions[2] = `${pd1}涨跌幅降序;${macdStock};${pd1}(M10和M21和M60);${pd2}(M10和M21和M60);行业概念主板创业非ST;${BlockType}${BlockName}`
        questions[3] = `${pd1} 首次涨停时间;${pd1} 连续涨停天数;行业概念主板创业非ST;${BlockType}${BlockName}`
    }
    return questions
}
