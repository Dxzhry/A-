#!/usr/bin/env python3
"""
A股每日复盘真实数据采集脚本（同花顺核心概念 + 腾讯/新浪/东财多源容错）
修复与增强：
1. 主要指数、两市成交额与全市场涨跌分布采用多源容错（腾讯直连 + 新浪 + 乐咕乐咕 + 东财），彻底解决周末/接口限流导致的 0 值问题
2. 连板天梯从 1板（首板）到最高板 100% 全量列明（不截断），并自动计算 1进2 / 2进3 / 3进4 / 4板+ 真实晋级率
3. 接入同花顺 F10 核心概念（basic.10jqka.com.cn/{code}/concept.html）+ 东财核心题材 API 双源兜底，过滤「融资融券/沪深股通」等伪概念，精准呈现每只连板股的核心炒作概念与炒作逻辑
4. 同花顺概念板块主力资金流向（即时），严格过滤伪概念并正确解析亿/万单位，与连板涨停概念共振联动
"""

from __future__ import annotations

import concurrent.futures
import datetime as dt
import json
import math
import re
import sys
from pathlib import Path
from typing import Any

import pandas as pd
import requests

try:
    import akshare as ak
except ImportError:
    print("未检测到 akshare，请先运行: pip3 install -r requirements.txt", file=sys.stderr)
    sys.exit(1)

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
JSON_PATH = DATA_DIR / "daily_records.json"
JS_PATH = DATA_DIR / "review_data.js"
CONCEPT_CACHE_PATH = DATA_DIR / "concept_cache.json"

WEEKDAYS_ZH = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"]

# 腾讯行情代码映射
TARGET_INDICES = [
    ("000001", "sh000001", "上证指数"),
    ("399001", "sz399001", "深证成指"),
    ("399006", "sz399006", "创业板指"),
    ("000688", "sh000688", "科创50"),
    ("899050", "bj899050", "北证50"),
    ("000300", "sh000300", "沪深300"),
    ("000852", "sh000852", "中证1000"),
]

# 非题材炒作类的宽泛/指数/资金标签黑名单（过滤后只保留真实炒作核心概念）
NOISE_CONCEPT_KEYWORDS = (
    "融资融券", "转融券", "沪股通", "深股通", "陆股通", "北向",
    "MSCI", "标普道琼斯", "富时罗素", "证金持股", "汇金持股",
    "社保重仓", "QFII重仓", "基金重仓", "机构重仓", "百元股",
    "高股息", "昨日涨停", "昨日连板", "昨日触板", "昨日首板",
    "同花顺漂亮", "同花顺中特估", "同花顺出海", "同花顺果指数", "同花顺热股",
    "中证500", "沪深300", "上证180", "上证50", "深证成指", "创业板指",
    "破净股", "低价股", "微盘股", "小盘股", "超跌反弹", "股权转让",
    "核准制次新", "注册制次新", "次新股", "新股与次新股", "ST板块",
    "参股新三板", "参股银行", "参股券商", "参股保险", "AB股", "AH股",
    "专精特新", "人民币贬值受益", "送转填权", "高送转", "举牌",
    "板块", "重仓", "成份", "成分", "标准普尔", "预盈预增", "预亏预减",
    "季报预增", "年报预增", "中报预增", "业绩增长", "业绩预增",
    "高市盈率", "低市盈率", "高市净率", "低市净率",
)

HEADERS_BROWSER = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    ),
    "Accept-Language": "zh-CN,zh;q=0.9",
}


def is_noise_concept(name: str) -> bool:
    s = (name or "").strip()
    if not s or len(s) > 18:
        return True
    for kw in NOISE_CONCEPT_KEYWORDS:
        if kw in s:
            return True
    return False


def safe_float(val: Any, default: float = 0.0) -> float:
    try:
        if val is None or (isinstance(val, float) and math.isnan(val)):
            return default
        s = str(val).replace("%", "").replace(",", "").strip()
        if not s or s in ("-", "--", "nan", "None"):
            return default
        return float(s)
    except Exception:
        return default


def parse_yi_amount(val: Any, default: float = 0.0) -> float:
    """将带 亿/万/元 单位的金额统一解析为「亿元」"""
    if val is None:
        return default
    if isinstance(val, (int, float)):
        if math.isnan(val):
            return default
        # 若数值绝对值很大（>1e6），认为是元，转换为亿
        return float(val) / 1e8 if abs(val) > 1e6 else float(val)
    s = str(val).replace(",", "").strip()
    if not s or s in ("-", "--", "nan", "None"):
        return default
    try:
        if "亿" in s:
            return float(s.replace("亿", ""))
        if "万" in s:
            return float(s.replace("万", "")) / 1e4
        num = float(s)
        return num / 1e8 if abs(num) > 1e6 else num
    except Exception:
        return default


def safe_int(val: Any, default: int = 0) -> int:
    return int(round(safe_float(val, float(default))))


def resolve_trade_date(date_arg: str | None = None) -> dt.date:
    if date_arg:
        return dt.datetime.strptime(date_arg, "%Y-%m-%d").date()
    now = dt.datetime.now()
    d = now.date()
    if d.weekday() == 5:
        d -= dt.timedelta(days=1)
    elif d.weekday() == 6:
        d -= dt.timedelta(days=2)
    elif now.hour < 9 or (now.hour == 9 and now.minute < 30):
        d -= dt.timedelta(days=1)
        while d.weekday() >= 5:
            d -= dt.timedelta(days=1)
    return d


def load_existing() -> dict:
    if JSON_PATH.exists():
        return json.loads(JSON_PATH.read_text(encoding="utf-8"))
    return {"meta": {}, "dates": [], "trendHistory": [], "records": {}}


def save_all(data: dict) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    JSON_PATH.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    js_body = (
        "// 自动生成的本地数据快照（供 index.html 直接双击打开使用）\n"
        f"window.ASHARE_REVIEW_DATA = {json.dumps(data, ensure_ascii=False, indent=2)};\n"
    )
    JS_PATH.write_text(js_body, encoding="utf-8")


# ==================== 1. 主要指数、成交额与涨跌分布（多源容错） ====================
def fetch_indices_tencent() -> list[dict]:
    """腾讯财经直连接口：毫秒级返回，周末/盘后均稳定返回最新收盘点位与成交额"""
    codes = ",".join(t[1] for t in TARGET_INDICES)
    url = f"https://qt.gtimg.cn/q={codes}"
    resp = requests.get(url, headers=HEADERS_BROWSER, timeout=10)
    resp.encoding = "gbk"
    text = resp.text

    code_map = {t[1]: (t[0], t[2]) for t in TARGET_INDICES}
    results: list[dict] = []
    for line in text.strip().splitlines():
        m = re.match(r'v_([a-z0-9]+)="([^"]+)"', line.strip())
        if not m:
            continue
        qt_code, payload = m.group(1), m.group(2)
        if qt_code not in code_map:
            continue
        parts = payload.split("~")
        if len(parts) < 38:
            continue
        pure_code, cn_name = code_map[qt_code]
        close_px = safe_float(parts[3])
        change_val = safe_float(parts[31])
        change_pct = safe_float(parts[32])
        # parts[37] 为成交额（单位：万元）
        turnover_wan = safe_float(parts[37])
        turnover_yi = round(turnover_wan / 1e4, 0) if turnover_wan > 0 else 0.0
        results.append(
            {
                "name": cn_name,
                "code": pure_code,
                "close": round(close_px, 2),
                "changePct": round(change_pct, 2),
                "changeVal": round(change_val, 2),
                "turnover": turnover_yi,
            }
        )
    return results


def fetch_indices_sina() -> list[dict]:
    """新浪指数接口备选"""
    df = ak.stock_zh_index_spot_sina()
    results: list[dict] = []
    for pure_code, _, cn_name in TARGET_INDICES:
        row = df[df["代码"].astype(str).str.endswith(pure_code)]
        if not row.empty:
            r = row.iloc[0]
            results.append(
                {
                    "name": cn_name,
                    "code": pure_code,
                    "close": round(safe_float(r.get("最新价")), 2),
                    "changePct": round(safe_float(r.get("涨跌幅")), 2),
                    "changeVal": round(safe_float(r.get("涨跌额")), 2),
                    "turnover": round(safe_float(r.get("成交额")) / 1e8, 0),
                }
            )
    return results


def fetch_indices_and_breadth() -> tuple[list[dict], dict]:
    indices_out: list[dict] = []
    breadth = {
        "totalTurnover": 0.0,
        "upCount": 0,
        "flatCount": 0,
        "downCount": 0,
        "medianChange": 0.0,
        "upPct": 0.0,
        "bigLossCount": 0,
    }

    # --- A. 拉取主要指数（腾讯 -> 新浪 -> 东财） ---
    for fetcher_name, fn in [
        ("腾讯直连", fetch_indices_tencent),
        ("新浪指数", fetch_indices_sina),
    ]:
        try:
            indices_out = fn()
            if len(indices_out) >= 4:
                print(f"[成功] {fetcher_name} 获取 {len(indices_out)} 个主要指数")
                break
        except Exception as exc:
            print(f"[警告] {fetcher_name} 指数接口失败: {exc}")

    if not indices_out:
        try:
            df_idx = ak.stock_zh_index_spot_em(symbol="沪深重要指数")
            for pure_code, _, cn_name in TARGET_INDICES:
                row = df_idx[df_idx["代码"].astype(str).str.endswith(pure_code)]
                if not row.empty:
                    r = row.iloc[0]
                    indices_out.append(
                        {
                            "name": cn_name,
                            "code": pure_code,
                            "close": round(safe_float(r.get("最新价")), 2),
                            "changePct": round(safe_float(r.get("涨跌幅")), 2),
                            "changeVal": round(safe_float(r.get("涨跌额")), 2),
                            "turnover": round(safe_float(r.get("成交额")) / 1e8, 0),
                        }
                    )
        except Exception as exc:
            print(f"[警告] 东财指数接口失败: {exc}")

    # 用上证 + 深证 + 北证成交额作为可靠的成交额基线
    idx_turnover_sum = sum(
        x["turnover"] for x in indices_out if x["code"] in ("000001", "399001", "899050")
    )

    # --- B. 拉取全市场涨跌分布、中位数、大面数与总成交额 ---
    got_spot = False
    for spot_name, spot_fn in [
        ("东财全A", lambda: ak.stock_zh_a_spot_em()),
        ("新浪全A", lambda: ak.stock_zh_a_spot()),
    ]:
        try:
            df_all = spot_fn()
            if df_all is not None and len(df_all) > 1000:
                chg = pd.to_numeric(df_all["涨跌幅"], errors="coerce").dropna()
                amt = pd.to_numeric(df_all["成交额"], errors="coerce").fillna(0)
                up = int((chg > 0).sum())
                flat = int((chg == 0).sum())
                down = int((chg < 0).sum())
                total = max(up + flat + down, 1)

                spot_turnover = round(float(amt.sum()) / 1e8, 0)
                breadth["totalTurnover"] = spot_turnover if spot_turnover > 1000 else round(idx_turnover_sum, 0)
                breadth["upCount"] = up
                breadth["flatCount"] = flat
                breadth["downCount"] = down
                breadth["upPct"] = round(up / total * 100, 1)
                breadth["medianChange"] = round(float(chg.median()), 2)
                breadth["bigLossCount"] = int((chg <= -7.0).sum())
                got_spot = True
                print(f"[成功] {spot_name} 获取全市场 {total} 只个股分布，成交额 {breadth['totalTurnover']} 亿")
                break
        except Exception as exc:
            print(f"[警告] {spot_name} 快照失败: {exc}")

    # 若全A快照接口均不可用，用乐咕乐咕市场活跃度 + 指数成交额兜底，确保绝不为 0
    if not got_spot:
        breadth["totalTurnover"] = round(idx_turnover_sum, 0)
        try:
            df_act = ak.stock_market_activity_legu()
            kv = dict(zip(df_act.iloc[:, 0].astype(str), df_act.iloc[:, 1]))
            up = safe_int(kv.get("上涨", 0))
            down = safe_int(kv.get("下跌", 0))
            flat = safe_int(kv.get("平盘", 0))
            total = max(up + down + flat, 1)
            breadth["upCount"] = up
            breadth["flatCount"] = flat
            breadth["downCount"] = down
            breadth["upPct"] = round(up / total * 100, 1)
            print(f"[成功] 乐咕乐咕兜底获取涨跌家数: 涨{up} / 跌{down} / 成交{breadth['totalTurnover']}亿")
        except Exception as exc:
            print(f"[警告] 乐咕乐咕活跃度接口失败: {exc}")

    return indices_out, breadth


# ==================== 2. 同花顺个股核心概念采集（带本地缓存 + 并发） ====================
def load_concept_cache() -> dict:
    if CONCEPT_CACHE_PATH.exists():
        try:
            return json.loads(CONCEPT_CACHE_PATH.read_text(encoding="utf-8"))
        except Exception:
            return {}
    return {}


def save_concept_cache(cache: dict) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    CONCEPT_CACHE_PATH.write_text(json.dumps(cache, ensure_ascii=False, indent=2), encoding="utf-8")


def fetch_stock_concepts_ths(code: str) -> tuple[list[str], str]:
    """从同花顺 F10 概念题材页抓取个股核心炒作概念与首条核心概念解析"""
    url = f"https://basic.10jqka.com.cn/{code}/concept.html"
    headers = {
        **HEADERS_BROWSER,
        "Referer": f"https://basic.10jqka.com.cn/{code}/",
    }
    resp = requests.get(url, headers=headers, timeout=8)
    resp.encoding = "gbk"
    html = resp.text

    # 提取 <td class="gnName">...</td> 中的概念名称
    raw_names = re.findall(r'class="gnName"[^>]*>(.*?)</td>', html, flags=re.S)
    if not raw_names:
        raw_names = re.findall(r'class="gn_name"[^>]*>(.*?)</', html, flags=re.S)

    concepts: list[str] = []
    for raw in raw_names:
        clean = re.sub(r"<[^>]+>", "", raw)
        clean = re.sub(r"\s+", "", clean)
        if clean and not is_noise_concept(clean) and clean not in concepts:
            concepts.append(clean)

    # 提取第一条概念解析摘要
    reason = ""
    desc_matches = re.findall(r'class="gnContent"[^>]*>(.*?)</td>', html, flags=re.S)
    if desc_matches:
        txt = re.sub(r"<[^>]+>", "", desc_matches[0])
        txt = re.sub(r"\s+", " ", txt).strip()
        if len(txt) > 90:
            txt = txt[:90] + "…"
        reason = txt

    return concepts[:6], reason


def fetch_stock_concepts_em(code: str) -> tuple[list[str], str]:
    """东方财富 F10 核心题材 API 备选（按 BOARD_RANK 排序，核心概念排最前）"""
    url = "https://datacenter.eastmoney.com/securities/api/data/v1/get"
    params = {
        "reportName": "RPT_F10_CORETHEME_BOARDTYPE",
        "columns": "SECURITY_CODE,BOARD_NAME,BOARD_RANK,SELECTED_BOARD_REASON",
        "filter": f'(SECURITY_CODE="{code}")',
        "sortColumns": "BOARD_RANK",
        "sortTypes": "1",
        "pageSize": "25",
    }
    resp = requests.get(url, params=params, headers=HEADERS_BROWSER, timeout=8)
    j = resp.json()
    rows = (j.get("result") or {}).get("data") or []
    concepts: list[str] = []
    reason = ""
    for r in rows:
        name = str(r.get("BOARD_NAME", "")).strip()
        if name and not is_noise_concept(name) and name not in concepts:
            concepts.append(name)
            if not reason and r.get("SELECTED_BOARD_REASON"):
                txt = str(r.get("SELECTED_BOARD_REASON")).strip()
                reason = txt[:90] + ("…" if len(txt) > 90 else "")
    return concepts[:6], reason


def enrich_stocks_with_ths_concepts(stocks: list[dict]) -> None:
    """并发为所有涨停/连板标的补齐同花顺核心炒作概念与逻辑"""
    cache = load_concept_cache()
    today_str = dt.date.today().isoformat()
    to_fetch: list[str] = []

    for st in stocks:
        code = st["code"]
        entry = cache.get(code)
        # 缓存 7 天内有效且概念非空
        if entry and entry.get("concepts") and entry.get("updated") == today_str:
            continue
        if code not in to_fetch:
            to_fetch.append(code)

    def _worker(code: str) -> tuple[str, list[str], str]:
        concepts, reason = [], ""
        try:
            concepts, reason = fetch_stock_concepts_ths(code)
        except Exception:
            pass
        if not concepts:
            try:
                concepts, reason = fetch_stock_concepts_em(code)
            except Exception:
                pass
        return code, concepts, reason

    if to_fetch:
        print(f"正在并发拉取 {len(to_fetch)} 只涨停标的的同花顺核心概念...")
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            for code, concepts, reason in pool.map(_worker, to_fetch):
                if concepts:
                    cache[code] = {
                        "concepts": concepts,
                        "reason": reason,
                        "updated": today_str,
                    }
        save_concept_cache(cache)

    # 回填到每只股票
    for st in stocks:
        code = st["code"]
        entry = cache.get(code)
        if entry and entry.get("concepts"):
            st["concepts"] = entry["concepts"]
            if entry.get("reason"):
                st["reason"] = f"{entry['reason']}（{st.get('_ztStat', '')}）" if st.get("_ztStat") else entry["reason"]
        st.pop("_ztStat", None)


# ==================== 3. 涨跌停、炸板率、晋级率与完整连板天梯 ====================
def fetch_zt_and_ladder(date_ymd: str) -> tuple[dict, list[dict]]:
    sentiment = {
        "limitUp": 0,
        "naturalLimitUp": 0,
        "oneWordLimitUp": 0,
        "limitDown": 0,
        "brokenCount": 0,
        "brokenRate": 0.0,
        "prevLimitUpAvg": 0.0,
        "prevContinuousAvg": 0.0,
        "promotionRates": [],
    }
    ladder: list[dict] = []

    df_zt = pd.DataFrame()
    df_prev = pd.DataFrame()

    try:
        df_zt = ak.stock_zt_pool_em(date=date_ymd)
    except Exception as exc:
        print(f"[警告] 拉取涨停池失败({date_ymd}): {exc}")

    try:
        df_zb = ak.stock_zt_pool_zbgc_em(date=date_ymd)
        sentiment["brokenCount"] = len(df_zb)
    except Exception as exc:
        print(f"[警告] 拉取炸板池失败: {exc}")

    try:
        df_dt = ak.stock_zt_pool_dtgc_em(date=date_ymd)
        sentiment["limitDown"] = len(df_dt)
    except Exception as exc:
        print(f"[警告] 拉取跌停池失败: {exc}")

    try:
        df_prev = ak.stock_zt_pool_previous_em(date=date_ymd)
        if not df_prev.empty and "涨跌幅" in df_prev.columns:
            chg = pd.to_numeric(df_prev["涨跌幅"], errors="coerce").dropna()
            sentiment["prevLimitUpAvg"] = round(float(chg.mean()), 2)
            if "昨日连板数" in df_prev.columns:
                cont = df_prev[pd.to_numeric(df_prev["昨日连板数"], errors="coerce").fillna(0) >= 2]
                if not cont.empty:
                    sentiment["prevContinuousAvg"] = round(
                        float(pd.to_numeric(cont["涨跌幅"], errors="coerce").dropna().mean()), 2
                    )
    except Exception as exc:
        print(f"[警告] 拉取昨日涨停表现失败: {exc}")

    if not df_zt.empty:
        zt_count = len(df_zt)
        sentiment["limitUp"] = zt_count
        denom = zt_count + sentiment["brokenCount"]
        sentiment["brokenRate"] = round(sentiment["brokenCount"] / denom * 100, 1) if denom > 0 else 0.0

        board_col = "连板数" if "连板数" in df_zt.columns else None
        one_word = 0
        tiers: dict[int, list[dict]] = {}
        all_stock_refs: list[dict] = []

        for _, r in df_zt.iterrows():
            boards = max(safe_int(r.get(board_col), 1), 1) if board_col else 1
            open_times = safe_int(r.get("炸板次数"), 0)
            first_time_raw = str(r.get("首次封板时间", "")).zfill(6)
            first_time = (
                f"{first_time_raw[:2]}:{first_time_raw[2:4]}:{first_time_raw[4:6]}"
                if len(first_time_raw) == 6 and first_time_raw.isdigit()
                else str(r.get("首次封板时间", "--"))
            )
            turnover_rate = round(safe_float(r.get("换手率")), 1)
            is_one_word = first_time.startswith("09:25") and open_times == 0 and turnover_rate < 3.0
            if is_one_word:
                one_word += 1

            code_str = str(r.get("代码", "")).zfill(6)
            if is_one_word:
                board_type = "一字板"
            elif code_str.startswith(("300", "301", "688")):
                board_type = "20cm涨停"
            elif code_str.startswith(("8", "4", "92")):
                board_type = "30cm涨停"
            elif open_times > 0:
                board_type = "分歧回封"
            else:
                board_type = "换手板"

            industry = str(r.get("所属行业", "")).strip()
            zt_stat = str(r.get("涨停统计", "")).strip()

            stock_item = {
                "name": str(r.get("名称", "")),
                "code": code_str,
                "turnover": round(safe_float(r.get("成交额")) / 1e8, 2),
                "turnoverRate": turnover_rate,
                "sealAmount": round(safe_float(r.get("封板资金")) / 1e8, 2),
                "firstSealTime": first_time,
                "openTimes": open_times,
                "boardType": board_type,
                "concepts": [industry] if industry else [],
                "reason": f"所属行业：{industry or '--'} · 涨停统计：{zt_stat or '--'}",
                "_ztStat": f"涨停统计 {zt_stat}" if zt_stat else "",
            }
            tiers.setdefault(boards, []).append(stock_item)
            all_stock_refs.append(stock_item)

        # 为全部涨停标的补齐同花顺核心炒作概念
        enrich_stocks_with_ths_concepts(all_stock_refs)

        sentiment["oneWordLimitUp"] = one_word
        sentiment["naturalLimitUp"] = max(zt_count - one_word, 0)

        # 计算各梯队真实晋级率（基于昨日涨停池的「昨日连板数」）
        prev_counts: dict[int, int] = {}
        if not df_prev.empty and "昨日连板数" in df_prev.columns:
            prev_boards_series = pd.to_numeric(df_prev["昨日连板数"], errors="coerce").fillna(1).astype(int)
            for pb, cnt in prev_boards_series.value_counts().items():
                prev_counts[int(pb)] = int(cnt)

        def _promo_entry(label: str, num: int, den: int) -> dict:
            rate = round(num / den * 100, 1) if den > 0 else 0.0
            return {"label": label, "rate": rate, "detail": f"{num}/{den}"}

        today_2 = len(tiers.get(2, []))
        today_3 = len(tiers.get(3, []))
        today_4 = len(tiers.get(4, []))
        today_5plus = sum(len(v) for k, v in tiers.items() if k >= 5)
        prev_4plus = sum(v for k, v in prev_counts.items() if k >= 4)

        if prev_counts:
            sentiment["promotionRates"] = [
                _promo_entry("1进2", today_2, prev_counts.get(1, 0)),
                _promo_entry("2进3", today_3, prev_counts.get(2, 0)),
                _promo_entry("3进4", today_4, prev_counts.get(3, 0)),
                _promo_entry("4板+", today_5plus, prev_4plus),
            ]

        # 从最高板到 1板 完整连续列明（不截断任何 1 只标的，且保留断层板位提示）
        highest = max(tiers.keys()) if tiers else 1
        for b in range(highest, 0, -1):
            stocks = sorted(tiers.get(b, []), key=lambda x: x["turnover"], reverse=True)
            if b == 1:
                title = "1板 · 首板全览"
                promo = f"今日首板共 {len(stocks)} 家（全部列明）"
            else:
                title = f"{b}连板 · 空间龙" if (b == highest and b >= 3) else f"{b}连板"
                prev_c = prev_counts.get(b - 1, 0)
                if len(stocks) == 0:
                    promo = f"梯队断层（昨日 {b-1}板共 {prev_c} 家，今日无晋级）" if prev_c else "今日无该高度连板（梯队断层）"
                elif prev_c > 0:
                    rate = round(len(stocks) / prev_c * 100, 1)
                    promo = f"{b-1}进{b} 晋级率 {rate}% ({len(stocks)}/{prev_c})"
                else:
                    promo = f"今日 {b} 连板共 {len(stocks)} 家"

            ladder.append(
                {
                    "boards": b,
                    "title": title,
                    "promotionRate": promo,
                    "stocks": stocks,
                }
            )

    return sentiment, ladder


# ==================== 4. 每日60日新高标的采集（含换手率 + 同花顺核心概念） ====================
def fetch_60d_new_highs() -> list[dict]:
    """
    采集当日创60日新高股票（剔除ST），包含最新价、涨跌幅、换手率、成交额与同花顺核心概念。
    主通道：东方财富智能选股 API（精准筛选「创60日新高;非ST」）
    兜底通道：同花顺创新高接口（半年新高，必为60日新高子集）+ 腾讯行情补齐换手率与成交额
    """
    items: list[dict] = []

    # 主通道：东方财富智能条件选股（精准 60 日新高）
    try:
        url = "https://np-tjxg-g.eastmoney.com/api/smart-tag/stock/v3/pw/search-code"
        payload = {
            "keyWord": "创60日新高;非ST",
            "pageSize": 100,
            "pageNo": 1,
            "fingerprint": "02efc8ec40c64b0f90a2d9d1f49a6b11",
            "guba": True,
            "market": "all",
            "client": "web",
        }
        headers = {
            **HEADERS_BROWSER,
            "Content-Type": "application/json",
            "Origin": "https://xuangu.eastmoney.com",
            "Referer": "https://xuangu.eastmoney.com/",
        }
        resp = requests.post(url, json=payload, headers=headers, timeout=12)
        j = resp.json()
        data_list = ((j.get("data") or {}).get("result") or {}).get("dataList") or []
        for r in data_list:
            code = str(r.get("SECURITY_CODE", "")).strip().zfill(6)
            name = str(r.get("SECURITY_SHORT_NAME", "")).strip()
            if not code or not name or "ST" in name.upper():
                continue
            # 动态查找涨跌幅/换手率/成交额字段
            close_px = safe_float(r.get("NEWEST_PRICE") or r.get("CLOSE_PRICE"))
            chg_pct = safe_float(r.get("CHG") or r.get("CHANGE_RATE"))
            turn_rate = 0.0
            turnover_yi = 0.0
            for k, v in r.items():
                ku = str(k).upper()
                if "TURNOVER_RATE" in ku or "TURNRATE" in ku:
                    turn_rate = safe_float(v)
                elif "TRADING_VOL" in ku or "AMOUNT" in ku or "DEAL_AMOUNT" in ku:
                    val = parse_yi_amount(v)
                    if val > 0:
                        turnover_yi = val
            items.append(
                {
                    "name": name,
                    "code": code,
                    "close": round(close_px, 2),
                    "changePct": round(chg_pct, 2),
                    "turnoverRate": round(turn_rate, 2),
                    "turnover": round(turnover_yi, 2),
                    "highTag": "创60日新高",
                    "concepts": [],
                    "reason": "",
                }
            )
        if items:
            print(f"[成功] 东财智能选股获取 {len(items)} 只创60日新高标的")
    except Exception as exc:
        print(f"[警告] 东财60日新高选股接口失败，切换同花顺创新高通道: {exc}")

    # 兜底通道：同花顺创新高接口（半年新高 + 创月新高交集/补齐）
    if not items:
        try:
            df_cxg = ak.stock_rank_cxg_ths(symbol="半年新高")
            if df_cxg is not None and not df_cxg.empty:
                for _, r in df_cxg.head(80).iterrows():
                    code = str(r.get("股票代码", "")).strip().zfill(6)
                    name = str(r.get("股票简称", "")).strip()
                    if not code or not name or "ST" in name.upper():
                        continue
                    items.append(
                        {
                            "name": name,
                            "code": code,
                            "close": round(safe_float(r.get("最新价")), 2),
                            "changePct": round(safe_float(r.get("涨跌幅")), 2),
                            "turnoverRate": round(safe_float(r.get("换手率")), 2),
                            "turnover": 0.0,
                            "highTag": "半年新高(含60日新高)",
                            "concepts": [],
                            "reason": "",
                        }
                    )
                print(f"[成功] 同花顺半年新高接口获取 {len(items)} 只标的")
        except Exception as exc:
            print(f"[警告] 同花顺创新高接口失败: {exc}")

    # 若换手率或成交额缺失，用腾讯批量行情接口一次补齐（极快）
    need_quote = [x for x in items if x["turnoverRate"] <= 0 or x["turnover"] <= 0 or x["close"] <= 0]
    if need_quote:
        try:
            qt_codes = []
            for x in need_quote:
                c = x["code"]
                prefix = "sh" if c.startswith(("6", "9")) else ("bj" if c.startswith(("8", "4", "92")) else "sz")
                qt_codes.append(f"{prefix}{c}")
            quote_map: dict[str, tuple[float, float, float, float]] = {}
            for i in range(0, len(qt_codes), 60):
                batch = ",".join(qt_codes[i : i + 60])
                resp = requests.get(f"https://qt.gtimg.cn/q={batch}", headers=HEADERS_BROWSER, timeout=10)
                resp.encoding = "gbk"
                for line in resp.text.strip().splitlines():
                    m = re.match(r'v_[a-z]+(\d{6})="([^"]+)"', line.strip())
                    if not m:
                        continue
                    code_6, payload = m.group(1), m.group(2)
                    parts = payload.split("~")
                    if len(parts) >= 39:
                        px = safe_float(parts[3])
                        chg = safe_float(parts[32])
                        amt_yi = round(safe_float(parts[37]) / 1e4, 2)
                        tr = round(safe_float(parts[38]), 2)
                        quote_map[code_6] = (px, chg, amt_yi, tr)
            for x in items:
                if x["code"] in quote_map:
                    px, chg, amt_yi, tr = quote_map[x["code"]]
                    if x["close"] <= 0:
                        x["close"] = round(px, 2)
                    if x["changePct"] == 0:
                        x["changePct"] = round(chg, 2)
                    if x["turnover"] <= 0:
                        x["turnover"] = amt_yi
                    if x["turnoverRate"] <= 0:
                        x["turnoverRate"] = tr
        except Exception as exc:
            print(f"[警告] 腾讯批量补齐60日新高行情失败: {exc}")

    # 按成交额降序，保留前 80 只活跃标的并并发补齐同花顺核心概念
    items.sort(key=lambda x: (x["turnover"], x["changePct"]), reverse=True)
    items = items[:80]
    if items:
        enrich_stocks_with_ths_concepts(items)

    return items


# ==================== 5. 主力资金流向、融资规模与同花顺核心概念资金流 ====================
def fetch_capital_and_margin(ladder: list[dict]) -> dict:
    cap = {
        "mainNetInflow": 0.0,
        "superLargeNet": 0.0,
        "largeNet": 0.0,
        "mediumNet": 0.0,
        "smallNet": 0.0,
        "marginBalance": 0.0,
        "marginNetBuy": 0.0,
        "marginRatio": 0.0,
        "topInflowConcepts": [],
        "topOutflowConcepts": [],
    }

    # 统计连板天梯中每个概念对应的涨停家数（用于共振标注）
    ladder_concept_counts: dict[str, int] = {}
    for tier in ladder:
        for st in tier.get("stocks", []):
            for c in st.get("concepts", []):
                ladder_concept_counts[c] = ladder_concept_counts.get(c, 0) + 1

    # 1. 大盘主力资金流向
    try:
        df_mkt = ak.stock_market_fund_flow()
        if not df_mkt.empty:
            last = df_mkt.iloc[-1]
            cap["mainNetInflow"] = round(safe_float(last.get("主力净流入-净额")) / 1e8, 1)
            cap["superLargeNet"] = round(safe_float(last.get("超大单净流入-净额")) / 1e8, 1)
            cap["largeNet"] = round(safe_float(last.get("大单净流入-净额")) / 1e8, 1)
            cap["mediumNet"] = round(safe_float(last.get("中单净流入-净额")) / 1e8, 1)
            cap["smallNet"] = round(safe_float(last.get("小单净流入-净额")) / 1e8, 1)
    except Exception as exc:
        print(f"[警告] 拉取大盘主力资金失败: {exc}")

    # 2. 同花顺概念板块主力资金流向（严格过滤非题材伪概念）
    try:
        df_c = ak.stock_fund_flow_concept(symbol="即时")
        if df_c is not None and not df_c.empty:
            name_col = "行业" if "行业" in df_c.columns else df_c.columns[1]
            net_col = "净额" if "净额" in df_c.columns else df_c.columns[5]
            chg_col = "行业-涨跌幅" if "行业-涨跌幅" in df_c.columns else ("涨跌幅" if "涨跌幅" in df_c.columns else df_c.columns[3])
            in_col = "流入资金" if "流入资金" in df_c.columns else None
            out_col = "流出资金" if "流出资金" in df_c.columns else None

            rows_parsed = []
            for _, r in df_c.iterrows():
                cname = str(r.get(name_col, "")).strip()
                if is_noise_concept(cname):
                    continue
                net_yi = round(parse_yi_amount(r.get(net_col)), 2)
                chg_pct = round(safe_float(r.get(chg_col)), 2)
                in_yi = parse_yi_amount(r.get(in_col)) if in_col else 0.0
                out_yi = parse_yi_amount(r.get(out_col)) if out_col else 0.0
                total_flow = in_yi + out_yi
                inflow_ratio = round((net_yi / total_flow) * 100, 1) if total_flow > 0 else 0.0
                zt_cnt = ladder_concept_counts.get(cname, 0)

                if net_yi > 0:
                    if zt_cnt >= 3 and chg_pct > 1.5:
                        signal = f"主升共振 · 涨停{zt_cnt}家"
                    elif net_yi >= 15 and chg_pct >= 1.5:
                        signal = "主升放量"
                    elif zt_cnt >= 1:
                        signal = f"涨停{zt_cnt}家"
                    elif chg_pct < 0:
                        signal = "低吸潜伏"
                    else:
                        signal = "主力净流入"
                else:
                    signal = "高位兑现" if chg_pct > 0 else "资金流出"

                rows_parsed.append(
                    {
                        "name": cname,
                        "netInflow": round(net_yi, 1),
                        "changePct": chg_pct,
                        "leader": str(r.get("领涨股", "--")),
                        "inflowRatio": inflow_ratio,
                        "ztCount": zt_cnt,
                        "signal": signal,
                    }
                )

            inflow_sorted = sorted([x for x in rows_parsed if x["netInflow"] > 0], key=lambda x: x["netInflow"], reverse=True)
            outflow_sorted = sorted([x for x in rows_parsed if x["netInflow"] < 0], key=lambda x: x["netInflow"])
            cap["topInflowConcepts"] = inflow_sorted[:12]
            cap["topOutflowConcepts"] = outflow_sorted[:10]
            print(f"[成功] 同花顺概念资金流清洗后保留 {len(rows_parsed)} 个真实题材概念")
    except Exception as exc:
        print(f"[警告] 拉取同花顺概念资金流向失败: {exc}")

    # 3. 融资余额规模
    try:
        df_mg = ak.stock_margin_account_info()
        if not df_mg.empty:
            last = df_mg.iloc[-1]
            prev = df_mg.iloc[-2] if len(df_mg) >= 2 else last
            bal = safe_float(last.get("融资余额"))
            prev_bal = safe_float(prev.get("融资余额"))
            cap["marginBalance"] = round(bal, 1)
            cap["marginNetBuy"] = round(bal - prev_bal, 1)
            cap["marginRatio"] = round(safe_float(last.get("融资融券余额占A股流通市值比", 2.4)), 2)
    except Exception as exc:
        print(f"[警告] 拉取融资规模失败: {exc}")

    return cap


def compute_sentiment_score(sentiment: dict, breadth: dict, ladder: list[dict]) -> tuple[int, str, str]:
    limit_up = sentiment.get("limitUp", 0)
    limit_down = sentiment.get("limitDown", 0)
    broken_rate = sentiment.get("brokenRate", 30.0)
    up_pct = breadth.get("upPct", 50.0)
    max_board = next((t["boards"] for t in ladder if t.get("stocks")), 1)

    score = 50.0
    score += min(limit_up, 120) * 0.25
    score -= min(limit_down, 60) * 0.6
    score += (up_pct - 50.0) * 0.35
    score -= max(broken_rate - 25.0, 0) * 0.5
    score += min(max_board, 8) * 1.8
    score = int(max(5, min(98, round(score))))

    if score >= 78:
        stage, desc = "主升发酵期", f"涨停 {limit_up} 家，最高 {max_board} 板，炸板率 {broken_rate}%，赚钱效应强劲"
    elif score >= 62:
        stage, desc = "偏强活跃期", f"结构性赚钱效应良好，红盘率 {up_pct}%，主线承接有力"
    elif score >= 45:
        stage, desc = "震荡分歧期", f"炸板率 {broken_rate}%，红盘率 {up_pct}%，市场呈轮动分化格局，注意去弱留强"
    else:
        stage, desc = "退潮/冰点期", f"跌停 {limit_down} 家，红盘率仅 {up_pct}%，控仓防守、等待冰点修复"
    return score, stage, desc


def run_fetch(date_arg: str | None = None) -> dict:
    trade_date = resolve_trade_date(date_arg)
    date_iso = trade_date.strftime("%Y-%m-%d")
    date_ymd = trade_date.strftime("%Y%m%d")
    weekday = WEEKDAYS_ZH[trade_date.weekday()]

    print(f"开始拉取 {date_iso} ({weekday}) A股收盘复盘数据...")
    data = load_existing()

    indices, breadth = fetch_indices_and_breadth()
    sentiment, ladder = fetch_zt_and_ladder(date_ymd)
    new_high_60 = fetch_60d_new_highs()
    capital = fetch_capital_and_margin(ladder)

    score, stage, stage_desc = compute_sentiment_score(sentiment, breadth, ladder)
    sentiment["score"] = score
    sentiment["stage"] = stage
    sentiment["stageDesc"] = stage_desc
    sentiment["bigLossCount"] = breadth.get("bigLossCount", 0)

    prev_dates = [d for d in sorted(data.get("records", {}).keys(), reverse=True) if d < date_iso]
    prev_turnover = (
        data["records"][prev_dates[0]]["marketSummary"]["totalTurnover"]
        if prev_dates
        else breadth["totalTurnover"]
    )
    diff = round(breadth["totalTurnover"] - prev_turnover, 0)
    diff_pct = round(diff / prev_turnover * 100, 2) if prev_turnover > 0 else 0.0
    recent_turnovers = [breadth["totalTurnover"]] + [
        data["records"][d]["marketSummary"]["totalTurnover"] for d in prev_dates[:4]
    ]
    ma5 = round(sum(recent_turnovers) / max(len(recent_turnovers), 1), 0)

    # 保留用户已手写的主线和复盘笔记；否则根据同花顺核心概念资金流自动生成初稿
    existing_themes = data.get("records", {}).get(date_iso, {}).get("themes")
    if existing_themes and existing_themes.get("primary", {}).get("name"):
        themes = existing_themes
    else:
        top_in = capital.get("topInflowConcepts", [])
        p_c = top_in[0] if len(top_in) > 0 else {}
        s_c = top_in[1] if len(top_in) > 1 else {}
        themes = {
            "primary": {
                "name": p_c.get("name", "待人工确认"),
                "rating": "A+",
                "stage": p_c.get("signal", "资金领涨"),
                "changePct": p_c.get("changePct", 0.0),
                "mainInflow": p_c.get("netInflow", 0.0),
                "leaders": [p_c["leader"]] if p_c.get("leader") else [],
                "logic": "由同花顺主力资金净流入排名第1核心概念自动生成，可点击右上角编辑补充深度逻辑。",
            },
            "secondary": {
                "name": s_c.get("name", "待人工确认"),
                "rating": "A",
                "stage": s_c.get("signal", "资金活跃"),
                "changePct": s_c.get("changePct", 0.0),
                "mainInflow": s_c.get("netInflow", 0.0),
                "leaders": [s_c["leader"]] if s_c.get("leader") else [],
                "logic": "由同花顺主力资金净流入排名第2核心概念自动生成，可点击右上角编辑补充。",
            },
            "sideThemes": [x["name"] for x in top_in[2:6]],
            "notes": "已同步同花顺核心概念与收盘行情数据，请结合盘面补充明日操盘计划。",
        }

    record = {
        "date": date_iso,
        "weekday": weekday,
        "marketSummary": {
            "totalTurnover": breadth["totalTurnover"],
            "prevTurnover": prev_turnover,
            "turnoverDiff": diff,
            "turnoverDiffPct": diff_pct,
            "ma5Turnover": ma5,
            "upCount": breadth["upCount"],
            "flatCount": breadth["flatCount"],
            "downCount": breadth["downCount"],
            "medianChange": breadth["medianChange"],
            "upPct": breadth["upPct"],
        },
        "indices": indices,
        "sentiment": sentiment,
        "ladder": ladder,
        "newHigh60": new_high_60,
        "capitalFlow": capital,
        "themes": themes,
    }

    data.setdefault("records", {})[date_iso] = record
    data["dates"] = sorted(data["records"].keys(), reverse=True)
    data["meta"] = {
        "lastUpdated": dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "source": "ths_tencent_live",
        "note": "同花顺核心概念 + 腾讯/新浪/东财多源收盘数据",
    }

    short_date = date_iso[5:]
    max_board = next((t["boards"] for t in ladder if t.get("stocks")), 1)
    trend_entry = {
        "date": short_date,
        "turnover": breadth["totalTurnover"],
        "limitUp": sentiment["limitUp"],
        "limitDown": sentiment["limitDown"],
        "brokenRate": sentiment["brokenRate"],
        "mainFlow": capital["mainNetInflow"],
        "marginBalance": capital["marginBalance"],
        "maxBoard": max_board,
        "sentimentScore": score,
    }
    history = [h for h in data.get("trendHistory", []) if h.get("date") != short_date]
    history.append(trend_entry)
    data["trendHistory"] = history[-15:]

    save_all(data)
    print(f"完成！已更新 {date_iso} 复盘数据并写入 {JSON_PATH} 与 {JS_PATH}")
    return data


if __name__ == "__main__":
    arg = sys.argv[1] if len(sys.argv) > 1 else None
    run_fetch(arg)
