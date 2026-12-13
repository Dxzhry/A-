(function () {
  "use strict";

  const STORAGE_KEY = "ashare_daily_review_v1";
  const THEME_STORAGE_KEY = "ashare_review_ui_theme";

  let appData = null;
  let currentDate = "";
  let selectedTierBoards = null; // null 表示选中最高板，'ALL' 表示展开全部梯队
  let activeConceptFilter = "";
  let conceptFlowMode = "inflow"; // inflow | outflow
  let sentimentChartMode = "limit"; // limit | score
  let newHighSortBy = "turnover"; // turnover | changePct | turnoverRate
  let activeHighConceptFilter = "";
  let isServerMode = false;

  const charts = {
    gauge: null,
    sentimentTrend: null,
    capitalFlow: null,
    marginTrend: null,
  };

  // ==================== 工具函数 ====================
  const $ = (id) => document.getElementById(id);

  function fmtSigned(val, decimals = 2, suffix = "") {
    if (val === null || val === undefined || isNaN(val)) return "--";
    const num = Number(val);
    const sign = num > 0 ? "+" : "";
    return `${sign}${num.toFixed(decimals)}${suffix}`;
  }

  function clsBySign(val) {
    const num = Number(val);
    if (num > 0) return "up";
    if (num < 0) return "down";
    return "";
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function showToast(msg, duration = 2600) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => el.classList.remove("show"), duration);
  }

  function getWeekdayZh(dateStr) {
    const days = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
    const d = new Date(dateStr + "T12:00:00");
    return isNaN(d.getTime()) ? "" : days[d.getDay()];
  }

  // ==================== 数据加载与持久化 ====================
  async function initData() {
    // 1. 尝试从本地服务加载最新数据
    if (location.protocol.startsWith("http")) {
      try {
        const res = await fetch("/api/data", { cache: "no-store" });
        if (res.ok) {
          appData = await res.json();
          isServerMode = true;
          mergeLocalOverrides();
          return;
        }
      } catch (_) {
        // 静态托管或无后端时回退
      }
    }

    // 2. 回退到 review_data.js 与 localStorage 合并
    const seed = window.ASHARE_REVIEW_DATA
      ? JSON.parse(JSON.stringify(window.ASHARE_REVIEW_DATA))
      : { meta: {}, dates: [], trendHistory: [], records: {} };

    appData = seed;
    mergeLocalOverrides();
  }

  function mergeLocalOverrides() {
    try {
      const savedRaw = localStorage.getItem(STORAGE_KEY);
      if (!savedRaw) return;
      const saved = JSON.parse(savedRaw);
      if (!saved || !saved.records) return;

      // 合并用户在本地编辑的主线、笔记以及手动新增的日期
      Object.keys(saved.records).forEach((d) => {
        if (!appData.records[d]) {
          appData.records[d] = saved.records[d];
        } else if (saved.records[d].themes) {
          appData.records[d].themes = saved.records[d].themes;
        }
      });

      const dateSet = new Set([...(appData.dates || []), ...Object.keys(appData.records)]);
      appData.dates = Array.from(dateSet).sort().reverse();
    } catch (err) {
      console.warn("读取本地缓存失败:", err);
    }
  }

  async function persistData() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(appData));
    } catch (err) {
      console.warn("写入 localStorage 失败:", err);
    }

    if (isServerMode) {
      try {
        const res = await fetch("/api/save", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(appData),
        });
        if (res.ok) {
          showToast("已保存到本地 JSON 文件与浏览器缓存");
          return;
        }
      } catch (_) {
        // ignore
      }
    }
    showToast("已保存到本地浏览器缓存");
  }

  // ==================== 主题切换 ====================
  function initTheme() {
    const saved = localStorage.getItem(THEME_STORAGE_KEY) || "dark";
    applyTheme(saved);
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem(THEME_STORAGE_KEY, theme);
    $("themeToggleBtn").textContent = theme === "dark" ? "☀" : "☾";
    if (appData && currentDate) {
      renderCharts();
    }
  }

  // ==================== 日期选择器 ====================
  function renderDateSelector() {
    const sel = $("dateSelect");
    const dates = (appData.dates || []).slice().sort().reverse();
    appData.dates = dates;
    sel.innerHTML = dates
      .map((d) => {
        const rec = appData.records[d];
        const wd = rec?.weekday || getWeekdayZh(d);
        return `<option value="${d}">${d} (${wd})</option>`;
      })
      .join("");

    if (!currentDate || !appData.records[currentDate]) {
      currentDate = dates[0] || "";
    }
    sel.value = currentDate;

    const idx = dates.indexOf(currentDate);
    $("prevDateBtn").disabled = idx >= dates.length - 1;
    $("nextDateBtn").disabled = idx <= 0;
  }

  // ==================== 渲染总入口 ====================
  function renderAll() {
        renderDateSelector();
        const rec = appData.records[currentDate];
    if (!rec) return;
    

      renderMarket(rec);
    renderSentiment(rec);
    renderLadder(rec);
    renderCapital(rec);
    renderThemes(rec);
    renderThemeTimeline();
    renderNewHigh60(rec);
    renderCharts();

    const modeText = isServerMode ? "本地服务已连接" : "本地离线模式";
    const updated = appData.meta?.lastUpdated ? ` · 更新于 ${appData.meta.lastUpdated}` : "";
    $("dataSourceBadge").textContent = `${modeText}${updated}`;
  }

  // ==================== 1. 市场成交与指数 ====================
  function renderMarket(rec) {
    const m = rec.marketSummary || {};
    $("marketMetaLine").textContent = `交易日：${rec.date} (${rec.weekday || getWeekdayZh(rec.date)}) · 红涨绿跌 · 单位：亿元`;

    $("totalTurnoverVal").textContent = (m.totalTurnover || 0).toLocaleString("zh-CN");
    const diff = Number(m.turnoverDiff || 0);
    const diffPct = Number(m.turnoverDiffPct || 0);
    const diffEl = $("turnoverDiffBadge");
    diffEl.textContent = `${diff >= 0 ? "放量" : "缩量"} ${fmtSigned(diff, 0, "亿")} (${fmtSigned(diffPct, 2, "%")})`;
    diffEl.className = `pill ${diff >= 0 ? "up" : "down"}`;

    $("prevTurnoverVal").textContent = `${(m.prevTurnover || 0).toLocaleString("zh-CN")} 亿`;
    $("ma5TurnoverVal").textContent = `${(m.ma5Turnover || 0).toLocaleString("zh-CN")} 亿`;

    const vsMa5 = m.ma5Turnover ? ((m.totalTurnover - m.ma5Turnover) / m.ma5Turnover) * 100 : 0;
    const volStateEl = $("volumeStateVal");
    volStateEl.textContent = `${vsMa5 >= 0 ? "高于" : "低于"}5日均量 ${Math.abs(vsMa5).toFixed(1)}%`;
    volStateEl.className = vsMa5 >= 0 ? "up" : "down";

    // 涨跌分布
    const up = m.upCount || 0;
    const flat = m.flatCount || 0;
    const down = m.downCount || 0;
    const total = Math.max(up + flat + down, 1);

    $("upCountVal").textContent = up;
    $("flatCountVal").textContent = flat;
    $("downCountVal").textContent = down;
    const upPct = m.upPct ?? (up / total) * 100;
    $("upPctVal").textContent = `${Number(upPct).toFixed(1)}%`;
    $("upPctVal").className = upPct >= 50 ? "up" : "down";

    $("barUp").style.width = `${(up / total) * 100}%`;
    $("barFlat").style.width = `${(flat / total) * 100}%`;
    $("barDown").style.width = `${(down / total) * 100}%`;

    const med = Number(m.medianChange || 0);
    const medEl = $("medianChangeVal");
    medEl.textContent = `全市场涨跌幅中位数 ${fmtSigned(med, 2, "%")}`;
    medEl.className = `median-pill ${clsBySign(med)}`;

    let hint = "";
    if (upPct >= 65) hint = "普涨赚钱效应极佳，市场风险偏好显著提升";
    else if (upPct >= 50) hint = "结构性偏强行情，资金聚焦核心主线";
    else if (upPct >= 35) hint = "分化震荡格局，注意去弱留强、防范后排回撤";
    else hint = "普跌亏钱效应偏重，严格控制仓位、等待冰点修复";
    $("breadthHint").textContent = hint;

    // 快捷标签
    const s = rec.sentiment || {};
    $("marketQuickBadges").innerHTML = `
      <span class="pill ${s.score >= 65 ? "up" : s.score <= 45 ? "down" : "warn"}">情绪：${escapeHtml(s.stage || "--")} (${s.score ?? "--"}分)</span>
      <span class="pill up">涨停 ${s.limitUp ?? "--"} 家</span>
      <span class="pill ${Number(s.brokenRate) > 30 ? "warn" : "down"}">炸板率 ${s.brokenRate ?? "--"}%</span>
    `;

    // 指数卡片
    const indices = rec.indices || [];
    $("indicesGrid").innerHTML = indices
      .map((idx) => {
        const cls = clsBySign(idx.changePct);
        return `
          <div class="index-card">
            <div class="index-top">
              <span class="index-name">${escapeHtml(idx.name)}</span>
              <span class="index-code">${escapeHtml(idx.code)}</span>
            </div>
            <div class="index-price ${cls}">${Number(idx.close || 0).toFixed(2)}</div>
            <div class="index-meta">
              <span class="${cls}"><strong>${fmtSigned(idx.changePct, 2, "%")}</strong> (${fmtSigned(idx.changeVal, 2)})</span>
              <span class="muted">${idx.turnover ? `${Number(idx.turnover).toFixed(0)}亿` : ""}</span>
            </div>
          </div>
        `;
      })
      .join("");
  }

  // ==================== 2. 情绪指标 ====================
  function renderSentiment(rec) {
    const s = rec.sentiment || {};
    $("sentimentStageTag").textContent = `${s.stage || "--"} · ${s.score ?? "--"}分`;
    $("sentimentStageDesc").textContent = s.stageDesc || "暂无情绪周期点评";

    $("limitUpVal").textContent = s.limitUp ?? "--";
    $("limitUpDetail").textContent = `自然涨停 ${s.naturalLimitUp ?? "--"} / 一字板 ${s.oneWordLimitUp ?? "--"}`;

    $("limitDownVal").textContent = s.limitDown ?? "--";
    $("bigLossDetail").textContent = `大面(<-7%) ${s.bigLossCount ?? "--"} 家`;

    const br = Number(s.brokenRate || 0);
    const brEl = $("brokenRateVal");
    brEl.textContent = `${br.toFixed(1)}%`;
    brEl.className = `kpi-val ${br >= 35 ? "down" : br >= 28 ? "warn" : "up"}`;
    $("brokenCountDetail").textContent = `今日炸板 ${s.brokenCount ?? "--"} 家`;
    const bar = $("brokenRateBar");
    bar.style.width = `${Math.min(br, 100)}%`;
    bar.style.background = br >= 35 ? "var(--down)" : br >= 28 ? "var(--warn)" : "var(--up)";

    const prevAvg = Number(s.prevLimitUpAvg || 0);
    const prevEl = $("prevLimitUpVal");
    prevEl.textContent = fmtSigned(prevAvg, 2, "%");
    prevEl.className = `kpi-val ${clsBySign(prevAvg)}`;
    $("prevContVal").textContent = `昨日连板今日溢价 ${fmtSigned(s.prevContinuousAvg, 2, "%")}`;

    const promos = s.promotionRates || [];
    $("promotionGrid").innerHTML = promos
      .map(
        (p) => `
        <div class="promo-item">
          <span class="promo-label">${escapeHtml(p.label)}</span>
          <strong class="promo-rate ${Number(p.rate) >= 35 ? "up" : ""}">${Number(p.rate || 0).toFixed(1)}%</strong>
          <span class="promo-detail">${escapeHtml(p.detail || "")}</span>
        </div>
      `
      )
      .join("");
  }

  // ==================== 3. 连板天梯（核心交互） ====================
  function renderLadder(rec) {
    const ladder = rec.ladder || [];
    if (!ladder.length) {
      $("ladderConceptChips").innerHTML = `<span class="muted">当日暂无连板数据</span>`;
      $("ladderTiersGrid").innerHTML = "";
      $("ladderDetailTbody").innerHTML = `<tr><td colspan="8" class="muted" style="text-align:center;padding:24px;">暂无连板梯队记录</td></tr>`;
      return;
    }

    // 统计概念共振频次
    const conceptFreq = {};
    ladder.forEach((tier) => {
      (tier.stocks || []).forEach((st) => {
        (st.concepts || []).forEach((c) => {
          conceptFreq[c] = (conceptFreq[c] || 0) + 1;
        });
      });
    });
    const topConcepts = Object.entries(conceptFreq)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 16);

    $("ladderConceptChips").innerHTML = topConcepts
      .map(
        ([name, count]) => `
        <button class="concept-chip ${activeConceptFilter === name ? "active" : ""}" data-concept="${escapeHtml(name)}">
          ${escapeHtml(name)}<span class="chip-count">${count}</span>
        </button>
      `
      )
      .join("");

    $("clearConceptFilterBtn").style.display = activeConceptFilter ? "inline-flex" : "none";

    // 默认选中最高连板板块
    const validBoards = ladder.map((t) => t.boards);
    if (selectedTierBoards !== "ALL" && !validBoards.includes(selectedTierBoards)) {
      selectedTierBoards = validBoards[0];
    }

    // 渲染每个连板高度板块卡片（从最高板到1板连续完整列明，断层梯队以虚线标识）
    $("ladderTiersGrid").innerHTML = ladder
      .map((tier) => {
        const stocks = tier.stocks || [];
        const isGap = stocks.length === 0;
        const isActive = !isGap && (selectedTierBoards === "ALL" || selectedTierBoards === tier.boards);
        const hasConceptMatch =
          activeConceptFilter &&
          stocks.some((st) => (st.concepts || []).includes(activeConceptFilter));

        // 统计本梯队高频概念
        const tierConcepts = [];
        stocks.forEach((st) => (st.concepts || []).forEach((c) => {
          if (!tierConcepts.includes(c)) tierConcepts.push(c);
        }));

        const previewHtml = isGap
          ? `<span class="mini-stock-tag gap-tag">今日断层（0家）</span>`
          : stocks
              .slice(0, 5)
              .map((st) => {
                const hl = activeConceptFilter && (st.concepts || []).includes(activeConceptFilter);
                return `<span class="mini-stock-tag ${hl ? "highlight" : ""}">${escapeHtml(st.name)}</span>`;
              })
              .join("");

        return `
          <div class="tier-block ${isGap ? "tier-gap" : ""} ${isActive ? "active" : ""} ${hasConceptMatch ? "has-match" : ""}" data-boards="${tier.boards}">
            <div class="tier-top">
              <span class="tier-badge">${escapeHtml(tier.title || `${tier.boards}连板`)}</span>
              <span class="tier-count">${stocks.length} 家</span>
            </div>
            <div class="tier-promo">${escapeHtml(tier.promotionRate || "--")}</div>
            <div class="tier-stock-preview">
              ${previewHtml}
              ${stocks.length > 5 ? `<span class="mini-stock-tag">+${stocks.length - 5}</span>` : ""}
            </div>
            <div class="tier-concepts-preview" title="${escapeHtml(tierConcepts.join(" / "))}">
              核心概念：${escapeHtml(tierConcepts.slice(0, 5).join(" · ") || (isGap ? "无晋级标的" : "--"))}
            </div>
          </div>
        `;
      })
      .join("");

    $("toggleAllTiersBtn").textContent = selectedTierBoards === "ALL" ? "仅看单个梯队" : "展开全部梯队";

    renderLadderDetailTable(rec);
  }

  function renderLadderDetailTable(rec) {
    const ladder = rec.ladder || [];
    const keyword = ($("ladderSearchInput").value || "").trim().toLowerCase();

    let rows = [];
    if (selectedTierBoards === "ALL") {
      $("detailTierTitle").textContent = activeConceptFilter
        ? `全部梯队 · 概念筛选「${activeConceptFilter}」`
        : "全部连板梯队标的明细";
      ladder.forEach((tier) => {
        (tier.stocks || []).forEach((st) => rows.push({ ...st, _boards: tier.boards, _tierTitle: tier.title }));
      });
    } else {
      const target = ladder.find((t) => t.boards === selectedTierBoards);
      if (target) {
        $("detailTierTitle").textContent = `${target.title || `${target.boards}连板`} · 标的明细（共 ${target.stocks.length} 家）`;
        $("detailTierMeta").textContent = `晋级率：${target.promotionRate || "--"} · 点击任意概念标签可跨梯队筛选共振标的`;
        rows = (target.stocks || []).map((st) => ({ ...st, _boards: target.boards, _tierTitle: target.title }));
      }
    }

    if (selectedTierBoards === "ALL") {
      $("detailTierMeta").textContent = `共收录 ${rows.length} 只连板/核心涨停标的`;
    }

    // 按概念或关键词筛选
    const filtered = rows.filter((st) => {
      if (activeConceptFilter && !(st.concepts || []).includes(activeConceptFilter)) {
        return false;
      }
      if (!keyword) return true;
      const hay = `${st.name} ${st.code} ${(st.concepts || []).join(" ")} ${st.reason || ""}`.toLowerCase();
      return hay.includes(keyword);
    });

    if (!filtered.length) {
      $("ladderDetailTbody").innerHTML = `<tr><td colspan="8" class="muted" style="text-align:center;padding:24px;">当前筛选条件下无匹配标的，可点击「展开全部梯队」或清除筛选条件</td></tr>`;
      return;
    }

    $("ladderDetailTbody").innerHTML = filtered
      .map((st) => {
        const conceptsHtml = (st.concepts || [])
          .map(
            (c) =>
              `<span class="concept-tag ${activeConceptFilter === c ? "active" : ""}" data-concept="${escapeHtml(c)}">${escapeHtml(c)}</span>`
          )
          .join("");
        const openTxt = Number(st.openTimes) > 0 ? `炸${st.openTimes}次` : "零炸板";
        return `
          <tr class="${activeConceptFilter ? "row-highlight" : ""}">
            <td>
              <div class="stock-name-cell">
                <strong>${escapeHtml(st.name)}</strong>
                <span>${escapeHtml(st.code)}</span>
              </div>
            </td>
            <td>
              <span class="board-tag">${st._boards}板</span>
              <span class="type-tag">${escapeHtml(st.boardType || "换手板")}</span>
            </td>
            <td class="num"><strong>${Number(st.turnover || 0).toFixed(2)}</strong></td>
            <td class="num">${Number(st.turnoverRate || 0).toFixed(1)}%</td>
            <td class="num up">${Number(st.sealAmount || 0).toFixed(2)}</td>
            <td>
              <div>${escapeHtml(st.firstSealTime || "--")}</div>
              <span class="muted">${openTxt}</span>
            </td>
            <td>${conceptsHtml || "--"}</td>
            <td class="muted" style="max-width:260px;">${escapeHtml(st.reason || "--")}</td>
          </tr>
        `;
      })
      .join("");
  }

  // ==================== 4. 资金流向 ====================
  function renderCapital(rec) {
    const c = rec.capitalFlow || {};
    const m = rec.marketSummary || {};

    const mainFlow = Number(c.mainNetInflow || 0);
    const mainEl = $("mainNetInflowVal");
    mainEl.textContent = fmtSigned(mainFlow, 1, " 亿");
    mainEl.className = `cap-val ${clsBySign(mainFlow)}`;
    $("superLargeDetail").textContent = `超大单 ${fmtSigned(c.superLargeNet, 1, "亿")} / 大单 ${fmtSigned(c.largeNet, 1, "亿")}`;

    $("marginBalanceVal").textContent = `${Number(c.marginBalance || 0).toLocaleString("zh-CN", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} 亿`;
    const mNet = Number(c.marginNetBuy || 0);
    $("marginNetBuyDetail").innerHTML = `单日融资净买入 <strong class="${clsBySign(mNet)}">${fmtSigned(mNet, 1, " 亿")}</strong> · 占流通市值 ${c.marginRatio ?? "--"}%`;

    $("capTurnoverVal").textContent = `${Number(m.totalTurnover || 0).toLocaleString("zh-CN")} 亿`;
    const vsMa5 = m.ma5Turnover ? ((m.totalTurnover - m.ma5Turnover) / m.ma5Turnover) * 100 : 0;
    $("capTurnoverRatio").innerHTML = `5日均量 ${Number(m.ma5Turnover || 0).toLocaleString("zh-CN")}亿 (<span class="${clsBySign(vsMa5)}">${fmtSigned(vsMa5, 1, "%")}</span>)`;

    // 资金分层结构条
    const layers = [
      { label: "超大单", val: Number(c.superLargeNet || 0) },
      { label: "大单", val: Number(c.largeNet || 0) },
      { label: "中单", val: Number(c.mediumNet || 0) },
      { label: "小单", val: Number(c.smallNet || 0) },
    ];
    const maxAbs = Math.max(...layers.map((x) => Math.abs(x.val)), 1);
    $("flowBreakdownBars").innerHTML = layers
      .map((item) => {
        const pct = (Math.abs(item.val) / maxAbs) * 100;
        const color = item.val >= 0 ? "var(--up)" : "var(--down)";
        return `
          <div class="fb-row">
            <span class="muted">${item.label}</span>
            <div class="fb-track"><div class="fb-fill" style="width:${pct}%;background:${color}"></div></div>
            <span class="${clsBySign(item.val)}" style="text-align:right;font-variant-numeric:tabular-nums;">${fmtSigned(item.val, 1)}</span>
          </div>
        `;
      })
      .join("");

    renderConceptFlowList(rec);
  }

  function renderConceptFlowList(rec) {
    const c = rec.capitalFlow || {};
    const list = conceptFlowMode === "inflow" ? c.topInflowConcepts || [] : c.topOutflowConcepts || [];
    if (!list.length) {
      $("conceptFlowList").innerHTML = `<div class="muted" style="padding:20px;text-align:center;">暂无概念资金流向数据</div>`;
      return;
    }

    const maxAbs = Math.max(...list.map((x) => Math.abs(Number(x.netInflow || 0))), 1);
    $("conceptFlowList").innerHTML = list
      .map((item, i) => {
        const net = Number(item.netInflow || 0);
        const chg = Number(item.changePct || 0);
        const widthPct = (Math.abs(net) / maxAbs) * 100;
        const barColor = net >= 0 ? "var(--up)" : "var(--down)";
        const jumpAttr = item.ztCount > 0 ? `data-jump-concept="${escapeHtml(item.name)}" title="点击跳转连板天梯查看该概念涨停股"` : "";
        return `
          <div class="cf-row ${item.ztCount > 0 ? "cf-clickable" : ""}" ${jumpAttr}>
            <div class="cf-top">
              <div class="cf-name-wrap">
                <span class="cf-rank ${i < 3 && net >= 0 ? "top3" : ""}">${i + 1}</span>
                <span class="cf-name">${escapeHtml(item.name)}</span>
                ${item.signal ? `<span class="cf-signal">${escapeHtml(item.signal)}</span>` : ""}
              </div>
              <div class="cf-nums">
                <strong class="${clsBySign(net)}">${fmtSigned(net, 1, " 亿")}</strong>
                <span class="${clsBySign(chg)}">${fmtSigned(chg, 2, "%")}</span>
              </div>
            </div>
            <div class="cf-bar-bg">
              <div class="cf-bar-fill" style="width:${widthPct}%;background:${barColor}"></div>
            </div>
            <div class="cf-bottom">
              <span>领涨/核心标的：${escapeHtml(item.leader || "--")}</span>
              <span>主力净占比：${fmtSigned(item.inflowRatio, 1, "%")}</span>
            </div>
          </div>
        `;
      })
      .join("");
  }

  // ==================== 5. 每日主线与时间轴 ====================
  function renderThemes(rec) {
    const t = rec.themes || {};
    const p = t.primary || {};
    const s = t.secondary || {};

    $("primaryRating").textContent = p.rating || "--";
    $("primaryStage").textContent = p.stage || "--";
    $("primaryName").textContent = p.name || "未记录（点击右上角编辑）";
    $("primaryChange").textContent = p.changePct !== undefined ? fmtSigned(p.changePct, 2, "%") : "--";
    $("primaryChange").className = clsBySign(p.changePct);
    $("primaryInflow").textContent = p.mainInflow !== undefined ? fmtSigned(p.mainInflow, 1, " 亿") : "--";
    $("primaryInflow").className = clsBySign(p.mainInflow);
    $("primaryLeaders").innerHTML = (p.leaders || []).length
      ? p.leaders.map((l) => `<span class="leader-chip">${escapeHtml(l)}</span>`).join("")
      : `<span class="muted">--</span>`;
    $("primaryLogic").textContent = p.logic || "暂无驱动逻辑记录";

    $("secondaryRating").textContent = s.rating || "--";
    $("secondaryStage").textContent = s.stage || "--";
    $("secondaryName").textContent = s.name || "未记录（点击右上角编辑）";
    $("secondaryChange").textContent = s.changePct !== undefined ? fmtSigned(s.changePct, 2, "%") : "--";
    $("secondaryChange").className = clsBySign(s.changePct);
    $("secondaryInflow").textContent = s.mainInflow !== undefined ? fmtSigned(s.mainInflow, 1, " 亿") : "--";
    $("secondaryInflow").className = clsBySign(s.mainInflow);
    $("secondaryLeaders").innerHTML = (s.leaders || []).length
      ? s.leaders.map((l) => `<span class="leader-chip">${escapeHtml(l)}</span>`).join("")
      : `<span class="muted">--</span>`;
    $("secondaryLogic").textContent = s.logic || "暂无驱动逻辑记录";

    const sides = t.sideThemes || [];
    $("sideThemesList").innerHTML = sides.length
      ? sides.map((x) => `<span class="type-tag">${escapeHtml(x)}</span>`).join("")
      : `<span class="muted">无</span>`;
    $("dailyNotesText").textContent = t.notes || "暂无当日复盘总结，点击「编辑当日主线与复盘」记录明日计划。";
  }

  function renderThemeTimeline() {
    const dates = (appData.dates || []).slice().sort().reverse();
    $("themeTimelineTbody").innerHTML = dates
      .map((d) => {
        const rec = appData.records[d];
        if (!rec) return "";
        const s = rec.sentiment || {};
        const t = rec.themes || {};
        const m = rec.marketSummary || {};
        const isCurrent = d === currentDate;
        return `
          <tr class="${isCurrent ? "active-date" : ""}" data-date="${d}">
            <td><strong>${d}</strong> <span class="muted">${rec.weekday || getWeekdayZh(d)}</span></td>
            <td><span class="pill ${s.score >= 65 ? "up" : s.score <= 45 ? "down" : "warn"}">${escapeHtml(s.stage || "--")} · ${s.score ?? "--"}</span></td>
            <td class="num">${(m.totalTurnover || 0).toLocaleString("zh-CN")}</td>
            <td><strong class="up">${escapeHtml(t.primary?.name || "--")}</strong> <span class="muted">${escapeHtml(t.primary?.stage || "")}</span></td>
            <td><strong>${escapeHtml(t.secondary?.name || "--")}</strong></td>
            <td class="muted" style="max-width:300px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${escapeHtml(t.notes || "")}">${escapeHtml(t.notes || "--")}</td>
          </tr>
        `;
      })
      .join("");
  }

  // ==================== 6. 每日60日新高标的 ====================
  function renderNewHigh60(rec) {
    const list = rec.newHigh60 || [];
    $("newHighCountBadge").textContent = `今日 ${list.length} 只`;

    if (!list.length) {
      $("newHighConceptChips").innerHTML = `<span class="muted">当日暂无60日新高数据（点击右上角「拉取收盘数据」自动同步）</span>`;
      $("clearHighConceptBtn").style.display = "none";
      $("newHighTbody").innerHTML = `<tr><td colspan="8" class="muted" style="text-align:center;padding:24px;">暂无60日新高标的记录</td></tr>`;
      return;
    }

    // 统计60日新高高频概念
    const freq = {};
    list.forEach((st) => {
      (st.concepts || []).forEach((c) => {
        freq[c] = (freq[c] || 0) + 1;
      });
    });
    const topConcepts = Object.entries(freq)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 14);

    $("newHighConceptChips").innerHTML = topConcepts
      .map(
        ([name, count]) => `
        <button class="concept-chip ${activeHighConceptFilter === name ? "active" : ""}" data-high-concept="${escapeHtml(name)}">
          ${escapeHtml(name)}<span class="chip-count">${count}</span>
        </button>
      `
      )
      .join("");
    $("clearHighConceptBtn").style.display = activeHighConceptFilter ? "inline-flex" : "none";

    renderNewHighTable(rec);
  }

  function renderNewHighTable(rec) {
    const list = (rec.newHigh60 || []).slice();
    const kw = ($("newHighSearchInput").value || "").trim().toLowerCase();

    const filtered = list.filter((st) => {
      if (activeHighConceptFilter && !(st.concepts || []).includes(activeHighConceptFilter)) {
        return false;
      }
      if (!kw) return true;
      const hay = `${st.name} ${st.code} ${(st.concepts || []).join(" ")} ${st.reason || ""}`.toLowerCase();
      return hay.includes(kw);
    });

    filtered.sort((a, b) => Number(b[newHighSortBy] || 0) - Number(a[newHighSortBy] || 0));

    if (!filtered.length) {
      $("newHighTbody").innerHTML = `<tr><td colspan="8" class="muted" style="text-align:center;padding:24px;">当前筛选条件下无匹配标的</td></tr>`;
      return;
    }

    $("newHighTbody").innerHTML = filtered
      .map((st) => {
        const chg = Number(st.changePct || 0);
        const conceptsHtml = (st.concepts || [])
          .map(
            (c) =>
              `<span class="concept-tag ${activeHighConceptFilter === c ? "active" : ""}" data-high-concept="${escapeHtml(c)}">${escapeHtml(c)}</span>`
          )
          .join("");
        return `
          <tr class="${activeHighConceptFilter ? "row-highlight" : ""}">
            <td>
              <div class="stock-name-cell">
                <strong>${escapeHtml(st.name)}</strong>
                <span>${escapeHtml(st.code)}</span>
              </div>
            </td>
            <td class="num">${Number(st.close || 0).toFixed(2)}</td>
            <td class="num"><strong class="${clsBySign(chg)}">${fmtSigned(chg, 2, "%")}</strong></td>
            <td class="num"><strong>${Number(st.turnoverRate || 0).toFixed(2)}%</strong></td>
            <td class="num">${Number(st.turnover || 0).toFixed(2)}</td>
            <td><span class="board-tag">${escapeHtml(st.highTag || "创60日新高")}</span></td>
            <td>${conceptsHtml || "--"}</td>
            <td class="muted" style="max-width:260px;">${escapeHtml(st.reason || "--")}</td>
          </tr>
        `;
      })
      .join("");
  }

  // ==================== ECharts 图表渲染 ====================
  function getChartColors() {
    const isLight = document.documentElement.getAttribute("data-theme") === "light";
    return {
      text: isLight ? "#475569" : "#94a3b8",
      gridLine: isLight ? "rgba(15,23,42,0.08)" : "rgba(148,163,184,0.12)",
      up: isLight ? "#e11d48" : "#f23645",
      down: isLight ? "#059669" : "#00b87c",
      accent: isLight ? "#2563eb" : "#3b82f6",
      warn: "#f59e0b",
      purple: "#a855f7",
      tooltipBg: isLight ? "rgba(255,255,255,0.96)" : "rgba(18,24,38,0.95)",
      tooltipBorder: isLight ? "#cbd5e1" : "#334155",
      tooltipText: isLight ? "#0f172a" : "#e2e8f0",
    };
  }

  function renderCharts() {
    if (typeof echarts === "undefined") {
      // 离线无CDN时优雅降级
      const score = appData.records[currentDate]?.sentiment?.score ?? "--";
      $("sentimentGaugeChart").innerHTML = `<div style="display:flex;align-items:center;justify-content:center;height:100%;font-size:32px;font-weight:800;color:var(--up);">${score}分</div>`;
      return;
    }

    const rec = appData.records[currentDate];
    const history = appData.trendHistory || [];
    const colors = getChartColors();

    // 1. 情绪仪表盘
    if (!charts.gauge) charts.gauge = echarts.init($("sentimentGaugeChart"));
    const score = Number(rec?.sentiment?.score || 0);
    charts.gauge.setOption({
      series: [
        {
          type: "gauge",
          startAngle: 205,
          endAngle: -25,
          min: 0,
          max: 100,
          radius: "96%",
          progress: { show: true, width: 11, roundCap: true },
          axisLine: {
            roundCap: true,
            lineStyle: {
              width: 11,
              color: [
                [0.35, colors.down],
                [0.65, colors.warn],
                [1, colors.up],
              ],
            },
          },
          pointer: { show: false },
          axisTick: { show: false },
          splitLine: { show: false },
          axisLabel: { show: false },
          detail: {
            valueAnimation: true,
            offsetCenter: [0, "10%"],
            fontSize: 26,
            fontWeight: 800,
            color: score >= 65 ? colors.up : score <= 40 ? colors.down : colors.warn,
            formatter: "{value}",
          },
          title: {
            offsetCenter: [0, "42%"],
            fontSize: 11,
            color: colors.text,
          },
          data: [{ value: score, name: "情绪温度" }],
        },
      ],
    });

    // 2. 情绪周期趋势图
    if (!charts.sentimentTrend) charts.sentimentTrend = echarts.init($("sentimentTrendChart"));
    const dates = history.map((h) => h.date);

    if (sentimentChartMode === "limit") {
      charts.sentimentTrend.setOption(
        {
          tooltip: {
            trigger: "axis",
            backgroundColor: colors.tooltipBg,
            borderColor: colors.tooltipBorder,
            textStyle: { color: colors.tooltipText, fontSize: 12 },
          },
          legend: { top: 0, textStyle: { color: colors.text, fontSize: 12 } },
          grid: { left: 42, right: 48, top: 36, bottom: 26 },
          xAxis: { type: "category", data: dates, axisLabel: { color: colors.text, fontSize: 11 } },
          yAxis: [
            {
              type: "value",
              name: "家数",
              nameTextStyle: { color: colors.text, fontSize: 11 },
              axisLabel: { color: colors.text, fontSize: 11 },
              splitLine: { lineStyle: { color: colors.gridLine } },
            },
            {
              type: "value",
              name: "炸板率%",
              min: 0,
              max: 60,
              nameTextStyle: { color: colors.text, fontSize: 11 },
              axisLabel: { color: colors.text, fontSize: 11, formatter: "{value}%" },
              splitLine: { show: false },
            },
          ],
          series: [
            { name: "涨停家数", type: "bar", barMaxWidth: 16, itemStyle: { color: colors.up, borderRadius: [3, 3, 0, 0] }, data: history.map((h) => h.limitUp) },
            { name: "跌停家数", type: "bar", barMaxWidth: 16, itemStyle: { color: colors.down, borderRadius: [3, 3, 0, 0] }, data: history.map((h) => h.limitDown) },
            { name: "炸板率", type: "line", yAxisIndex: 1, smooth: true, symbolSize: 6, lineStyle: { width: 2.5, color: colors.warn }, itemStyle: { color: colors.warn }, data: history.map((h) => h.brokenRate) },
          ],
        },
        true
      );
    } else {
      charts.sentimentTrend.setOption(
        {
          tooltip: {
            trigger: "axis",
            backgroundColor: colors.tooltipBg,
            borderColor: colors.tooltipBorder,
            textStyle: { color: colors.tooltipText, fontSize: 12 },
          },
          legend: { top: 0, textStyle: { color: colors.text, fontSize: 12 } },
          grid: { left: 42, right: 46, top: 36, bottom: 26 },
          xAxis: { type: "category", data: dates, axisLabel: { color: colors.text, fontSize: 11 } },
          yAxis: [
            {
              type: "value",
              name: "情绪分",
              min: 0,
              max: 100,
              nameTextStyle: { color: colors.text, fontSize: 11 },
              axisLabel: { color: colors.text, fontSize: 11 },
              splitLine: { lineStyle: { color: colors.gridLine } },
            },
            {
              type: "value",
              name: "最高连板",
              min: 0,
              max: 10,
              nameTextStyle: { color: colors.text, fontSize: 11 },
              axisLabel: { color: colors.text, fontSize: 11, formatter: "{value}板" },
              splitLine: { show: false },
            },
          ],
          series: [
            {
              name: "情绪温度分",
              type: "line",
              smooth: true,
              areaStyle: { color: "rgba(242, 54, 69, 0.14)" },
              lineStyle: { width: 2.5, color: colors.up },
              itemStyle: { color: colors.up },
              data: history.map((h) => h.sentimentScore),
            },
            {
              name: "最高连板高度",
              type: "bar",
              yAxisIndex: 1,
              barMaxWidth: 18,
              itemStyle: { color: colors.purple, borderRadius: [3, 3, 0, 0] },
              data: history.map((h) => h.maxBoard),
            },
          ],
        },
        true
      );
    }

    // 3. 成交额 & 主力资金净流入
    if (!charts.capitalFlow) charts.capitalFlow = echarts.init($("capitalFlowChart"));
    charts.capitalFlow.setOption({
      tooltip: {
        trigger: "axis",
        backgroundColor: colors.tooltipBg,
        borderColor: colors.tooltipBorder,
        textStyle: { color: colors.tooltipText, fontSize: 12 },
      },
      legend: { top: 0, textStyle: { color: colors.text, fontSize: 11 } },
      grid: { left: 52, right: 48, top: 32, bottom: 24 },
      xAxis: { type: "category", data: dates, axisLabel: { color: colors.text, fontSize: 11 } },
      yAxis: [
        {
          type: "value",
          name: "成交额",
          nameTextStyle: { color: colors.text, fontSize: 10 },
          axisLabel: { color: colors.text, fontSize: 10 },
          splitLine: { lineStyle: { color: colors.gridLine } },
        },
        {
          type: "value",
          name: "主力净额",
          nameTextStyle: { color: colors.text, fontSize: 10 },
          axisLabel: { color: colors.text, fontSize: 10 },
          splitLine: { show: false },
        },
      ],
      series: [
        {
          name: "两市成交额(亿)",
          type: "line",
          smooth: true,
          lineStyle: { width: 2.2, color: colors.accent },
          itemStyle: { color: colors.accent },
          data: history.map((h) => h.turnover),
        },
        {
          name: "主力净流入(亿)",
          type: "bar",
          yAxisIndex: 1,
          barMaxWidth: 16,
          data: history.map((h) => ({
            value: h.mainFlow,
            itemStyle: { color: h.mainFlow >= 0 ? colors.up : colors.down, borderRadius: [2, 2, 2, 2] },
          })),
        },
      ],
    });

    // 4. 融资余额趋势
    if (!charts.marginTrend) charts.marginTrend = echarts.init($("marginTrendChart"));
    const marginVals = history.map((h) => h.marginBalance);
    const minMargin = Math.floor(Math.min(...marginVals, 18000) / 100) * 100 - 100;
    charts.marginTrend.setOption({
      tooltip: {
        trigger: "axis",
        backgroundColor: colors.tooltipBg,
        borderColor: colors.tooltipBorder,
        textStyle: { color: colors.tooltipText, fontSize: 12 },
      },
      grid: { left: 56, right: 20, top: 20, bottom: 24 },
      xAxis: { type: "category", data: dates, axisLabel: { color: colors.text, fontSize: 11 } },
      yAxis: {
        type: "value",
        min: minMargin > 0 ? minMargin : 0,
        axisLabel: { color: colors.text, fontSize: 10 },
        splitLine: { lineStyle: { color: colors.gridLine } },
      },
      series: [
        {
          name: "融资余额(亿)",
          type: "line",
          smooth: true,
          lineStyle: { width: 2.5, color: colors.warn },
          itemStyle: { color: colors.warn },
          areaStyle: { color: "rgba(245, 158, 11, 0.14)" },
          data: marginVals,
        },
      ],
    });
  }

  // ==================== 弹窗交互：编辑主线 ====================
  function openThemeModal() {
    const rec = appData.records[currentDate];
    if (!rec) return;
    const t = rec.themes || { primary: {}, secondary: {}, sideThemes: [], notes: "" };
    const p = t.primary || {};
    const s = t.secondary || {};

    $("themeModalTitle").textContent = `编辑 ${currentDate} 主线与复盘笔记`;
    $("fPrimaryName").value = p.name || "";
    $("fPrimaryRating").value = p.rating || "S";
    $("fPrimaryStage").value = p.stage || "";
    $("fPrimaryChange").value = p.changePct ?? "";
    $("fPrimaryInflow").value = p.mainInflow ?? "";
    $("fPrimaryLeaders").value = (p.leaders || []).join(", ");
    $("fPrimaryLogic").value = p.logic || "";

    $("fSecondaryName").value = s.name || "";
    $("fSecondaryRating").value = s.rating || "A";
    $("fSecondaryStage").value = s.stage || "";
    $("fSecondaryChange").value = s.changePct ?? "";
    $("fSecondaryInflow").value = s.mainInflow ?? "";
    $("fSecondaryLeaders").value = (s.leaders || []).join(", ");
    $("fSecondaryLogic").value = s.logic || "";

    $("fSideThemes").value = (t.sideThemes || []).join(", ");
    $("fNotes").value = t.notes || "";

    $("themeModal").hidden = false;
  }

  function closeThemeModal() {
    $("themeModal").hidden = true;
  }

  function splitCsv(str) {
    return (str || "")
      .split(/[,，、]/)
      .map((x) => x.trim())
      .filter(Boolean);
  }

  // ==================== 新增日期 ====================
  function createEmptyRecord(dateStr) {
    const latest = appData.records[appData.dates[0]];
    return {
      date: dateStr,
      weekday: getWeekdayZh(dateStr),
      marketSummary: {
        totalTurnover: 0,
        prevTurnover: latest?.marketSummary?.totalTurnover || 0,
        turnoverDiff: 0,
        turnoverDiffPct: 0,
        ma5Turnover: latest?.marketSummary?.ma5Turnover || 0,
        upCount: 0,
        flatCount: 0,
        downCount: 0,
        medianChange: 0,
        upPct: 0,
      },
      indices: (latest?.indices || []).map((x) => ({ ...x, changePct: 0, changeVal: 0 })),
      sentiment: {
        score: 50,
        stage: "待复盘",
        stageDesc: "点击「拉取收盘数据」可自动填充当日行情与情绪指标",
        limitUp: 0,
        naturalLimitUp: 0,
        oneWordLimitUp: 0,
        limitDown: 0,
        bigLossCount: 0,
        brokenCount: 0,
        brokenRate: 0,
        prevLimitUpAvg: 0,
        prevContinuousAvg: 0,
        promotionRates: [],
      },
      ladder: [],
      newHigh60: [],
      capitalFlow: {
        mainNetInflow: 0,
        superLargeNet: 0,
        largeNet: 0,
        mediumNet: 0,
        smallNet: 0,
        marginBalance: latest?.capitalFlow?.marginBalance || 0,
        marginNetBuy: 0,
        marginRatio: latest?.capitalFlow?.marginRatio || 0,
        topInflowConcepts: [],
        topOutflowConcepts: [],
      },
      themes: {
        primary: { name: "", rating: "A", stage: "", changePct: 0, mainInflow: 0, leaders: [], logic: "" },
        secondary: { name: "", rating: "B+", stage: "", changePct: 0, mainInflow: 0, leaders: [], logic: "" },
        sideThemes: [],
        notes: "",
      },
    };
  }

  // ==================== 事件绑定 ====================
  function bindEvents() {
    $("dateSelect").addEventListener("change", (e) => {
      currentDate = e.target.value;
      selectedTierBoards = null;
      activeConceptFilter = "";
      activeHighConceptFilter = "";
      renderAll();
    });

    $("prevDateBtn").addEventListener("click", () => {
      const idx = appData.dates.indexOf(currentDate);
      if (idx < appData.dates.length - 1) {
        currentDate = appData.dates[idx + 1];
        selectedTierBoards = null;
        activeConceptFilter = "";
        renderAll();
      }
    });

    $("nextDateBtn").addEventListener("click", () => {
      const idx = appData.dates.indexOf(currentDate);
      if (idx > 0) {
        currentDate = appData.dates[idx - 1];
        selectedTierBoards = null;
        activeConceptFilter = "";
        renderAll();
      }
    });

    // 连板板块点击
    $("ladderTiersGrid").addEventListener("click", (e) => {
      const block = e.target.closest(".tier-block");
      if (!block) return;
      selectedTierBoards = Number(block.dataset.boards);
      renderLadder(appData.records[currentDate]);
    });

    $("toggleAllTiersBtn").addEventListener("click", () => {
      if (selectedTierBoards === "ALL") {
        const first = appData.records[currentDate]?.ladder?.[0]?.boards ?? null;
        selectedTierBoards = first;
      } else {
        selectedTierBoards = "ALL";
      }
      renderLadder(appData.records[currentDate]);
    });

    // 概念共振筛选（支持顶部热词条、表格内概念标签，以及资金流向概念联动跳转）
    document.addEventListener("click", (e) => {
      const jump = e.target.closest("[data-jump-concept]");
      if (jump) {
        activeConceptFilter = jump.dataset.jumpConcept;
        selectedTierBoards = "ALL";
        renderLadder(appData.records[currentDate]);
        $("sec-ladder").scrollIntoView({ behavior: "smooth" });
        showToast(`已在连板天梯中筛选概念「${activeConceptFilter}」`);
        return;
      }
      const chip = e.target.closest("[data-concept]");
      if (chip) {
        const concept = chip.dataset.concept;
        if (activeConceptFilter === concept) {
          activeConceptFilter = "";
        } else {
          activeConceptFilter = concept;
          selectedTierBoards = "ALL"; // 筛选概念时自动跨梯队展示所有共振标的
        }
        renderLadder(appData.records[currentDate]);
        return;
      }

      const highChip = e.target.closest("[data-high-concept]");
      if (highChip) {
        const concept = highChip.dataset.highConcept;
        activeHighConceptFilter = activeHighConceptFilter === concept ? "" : concept;
        renderNewHigh60(appData.records[currentDate]);
      }
    });

    $("clearHighConceptBtn").addEventListener("click", () => {
      activeHighConceptFilter = "";
      renderNewHigh60(appData.records[currentDate]);
    });

    $("newHighSortTabs").addEventListener("click", (e) => {
      const btn = e.target.closest(".tab-pill");
      if (!btn) return;
      newHighSortBy = btn.dataset.sort;
      $("newHighSortTabs").querySelectorAll(".tab-pill").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      renderNewHighTable(appData.records[currentDate]);
    });

    $("newHighSearchInput").addEventListener("input", () => {
      renderNewHighTable(appData.records[currentDate]);
    });

    $("clearConceptFilterBtn").addEventListener("click", () => {
      activeConceptFilter = "";
      renderLadder(appData.records[currentDate]);
    });

    $("ladderSearchInput").addEventListener("input", () => {
      renderLadderDetailTable(appData.records[currentDate]);
    });

    // 情绪图切换
    $("sentimentChartTabs").addEventListener("click", (e) => {
      const btn = e.target.closest(".tab-pill");
      if (!btn) return;
      sentimentChartMode = btn.dataset.mode;
      $("sentimentChartTabs").querySelectorAll(".tab-pill").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      renderCharts();
    });

    // 概念资金流向切换
    $("conceptFlowTabs").addEventListener("click", (e) => {
      const btn = e.target.closest(".tab-pill");
      if (!btn) return;
      conceptFlowMode = btn.dataset.flow;
      $("conceptFlowTabs").querySelectorAll(".tab-pill").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      renderConceptFlowList(appData.records[currentDate]);
    });

    // 主线编辑弹窗
    $("editThemeBtn").addEventListener("click", openThemeModal);
    $("quickEditNotesBtn").addEventListener("click", openThemeModal);
    $("closeThemeModal").addEventListener("click", closeThemeModal);
    $("cancelThemeModal").addEventListener("click", closeThemeModal);

    $("themeForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const rec = appData.records[currentDate];
      if (!rec) return;
      rec.themes = {
        primary: {
          name: $("fPrimaryName").value.trim(),
          rating: $("fPrimaryRating").value,
          stage: $("fPrimaryStage").value.trim(),
          changePct: parseFloat($("fPrimaryChange").value) || 0,
          mainInflow: parseFloat($("fPrimaryInflow").value) || 0,
          leaders: splitCsv($("fPrimaryLeaders").value),
          logic: $("fPrimaryLogic").value.trim(),
        },
        secondary: {
          name: $("fSecondaryName").value.trim(),
          rating: $("fSecondaryRating").value,
          stage: $("fSecondaryStage").value.trim(),
          changePct: parseFloat($("fSecondaryChange").value) || 0,
          mainInflow: parseFloat($("fSecondaryInflow").value) || 0,
          leaders: splitCsv($("fSecondaryLeaders").value),
          logic: $("fSecondaryLogic").value.trim(),
        },
        sideThemes: splitCsv($("fSideThemes").value),
        notes: $("fNotes").value.trim(),
      };
      closeThemeModal();
      renderThemes(rec);
      renderThemeTimeline();
      await persistData();
    });

    // 时间轴点击切换日期
    $("themeTimelineTbody").addEventListener("click", (e) => {
      const tr = e.target.closest("tr[data-date]");
      if (!tr) return;
      currentDate = tr.dataset.date;
      selectedTierBoards = null;
      activeConceptFilter = "";
      renderAll();
      window.scrollTo({ top: 0, behavior: "smooth" });
    });

    // 新增日期弹窗
    $("addDateBtn").addEventListener("click", () => {
      const today = new Date();
      const iso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
      $("newDateInput").value = iso;
      $("addDateModal").hidden = false;
    });
    $("closeAddDateModal").addEventListener("click", () => ($("addDateModal").hidden = true));
    $("cancelAddDateModal").addEventListener("click", () => ($("addDateModal").hidden = true));

    $("addDateForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const d = $("newDateInput").value;
      if (!d) return;
      if (!appData.records[d]) {
        appData.records[d] = createEmptyRecord(d);
        appData.dates = Array.from(new Set([d, ...(appData.dates || [])])).sort().reverse();
      }
      currentDate = d;
      selectedTierBoards = null;
      $("addDateModal").hidden = true;
      renderAll();
      await persistData();
      openThemeModal();
    });

    // 一键拉取最新收盘数据
    $("refreshLiveBtn").addEventListener("click", async () => {
      if (!isServerMode) {
        showToast("请在终端运行 python3 server.py 启动本地服务后再点击拉取实时数据", 4000);
        return;
      }
      const btn = $("refreshLiveBtn");
      btn.disabled = true;
      btn.textContent = "正在拉取A股数据...";
      try {
        const res = await fetch("/api/refresh", { method: "POST" });
        const payload = await res.json();
        if (res.ok && payload.ok) {
          appData = payload.data;
          currentDate = appData.dates[0];
          selectedTierBoards = null;
          renderAll();
          showToast(`拉取成功！已更新至 ${currentDate} 真实收盘数据`, 3500);
        } else {
          showToast(`拉取失败：${payload.error || "请检查网络或 akshare 依赖"}`, 4500);
        }
      } catch (err) {
        showToast(`请求异常：${err.message}`, 4000);
      } finally {
        btn.disabled = false;
        btn.innerHTML = `<span class="btn-icon">↻</span> 拉取收盘数据`;
      }
    });

    // 导出 / 导入
    $("exportBtn").addEventListener("click", () => {
      const blob = new Blob([JSON.stringify(appData, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `A股每日复盘备份_${currentDate || "data"}.json`;
      a.click();
      URL.revokeObjectURL(url);
      showToast("已导出 JSON 备份文件");
    });

    $("importFile").addEventListener("change", (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          const parsed = JSON.parse(reader.result);
          if (!parsed.records) throw new Error("文件格式不正确");
          appData = parsed;
          currentDate = (appData.dates || Object.keys(appData.records)).sort().reverse()[0];
          renderAll();
          await persistData();
          showToast("数据导入成功！");
        } catch (err) {
          showToast(`导入失败：${err.message}`, 3500);
        }
      };
      reader.readAsText(file);
      e.target.value = "";
    });

    // 主题切换
    $("themeToggleBtn").addEventListener("click", () => {
      const cur = document.documentElement.getAttribute("data-theme") || "dark";
      applyTheme(cur === "dark" ? "light" : "dark");
    });

    // 窗口缩放时自适应图表
    window.addEventListener("resize", () => {
      Object.values(charts).forEach((ch) => ch && ch.resize());
    });
  }

  // ==================== 启动 ====================
  window.addEventListener("DOMContentLoaded", async () => {
    initTheme();
    await initData();
    bindEvents();
    renderAll();
  });
})();
