# -*- coding: utf-8 -*-
# Copyright (c) 2026 于浩 <yuhao@chiguo.com.cn>
# SPDX-License-Identifier: MIT
"""业务 API：认证、各模块 CRUD、多口径统计。仅使用 Python 标准库 + SQLite。"""
import ast
import hashlib
import html
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta

import auth
from db import get_conn, CUSTOM_SUBTYPE_EXPENSE_TYPES
from perm import ROLES, ROLE_NAMES, PERM_MATRIX, MODULE_ORDER, MODULE_NAMES

COMMISSIONED_RATIO = 0.8   # 委外研发费用计入比例上限（兜底默认值）
OTHER_EXPENSE_RATIO = 0.1  # 其他费用占研发费用总额比例上限（财税〔2015〕119号=10%，兜底默认值）
DAILY_HOURS_ALERT = 8      # 每日工时合计提醒阈值（兜底默认值）
HOUR_ALLOCATION_CALIBER = "attendance"  # 人员人工分摊口径：attendance / institutional


def get_config(key, default=None, as_float=False):
    """读取系统配置；未配置或异常时回退默认值。配置由管理员在系统配置中维护。"""
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT config_value FROM sys_config WHERE config_key = ?", (key,)
        ).fetchone()
    except Exception:
        row = None
    finally:
        conn.close()
    value = row["config_value"] if row else None
    if value is None or str(value).strip() == "":
        return default
    if as_float:
        try:
            return float(value)
        except (TypeError, ValueError):
            return default
    return value


def other_expense_ratio():
    """其他费用限额比例，默认 10%，可由管理员配置。"""
    return get_config("other_expense_ratio", OTHER_EXPENSE_RATIO, as_float=True)


def allocation_caliber():
    """人员人工费用分摊口径：attendance=实际考勤工时（推荐），institutional=制度工时。"""
    v = str(get_config("hour_allocation_caliber", HOUR_ALLOCATION_CALIBER) or "").strip()
    return v if v in ("attendance", "institutional") else HOUR_ALLOCATION_CALIBER


def commissioned_ratio():
    return get_config("commissioned_ratio", COMMISSIONED_RATIO, as_float=True)


def config_list():
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT config_key, config_value, description, updated_at FROM sys_config ORDER BY config_key"
        ).fetchall()
    finally:
        conn.close()
    return {"configs": [row_to_dict(r) for r in rows]}


def config_update(body):
    key = (body or {}).get("configKey")
    value = (body or {}).get("configValue")
    if not key or value is None:
        return err("缺少配置项")
    # 校验数值型配置，防止非法值导致统计异常
    if key in ("other_expense_ratio", "commissioned_ratio"):
        try:
            v = float(value)
            if not (0 < v <= 1):
                return err("比例须在 0~1 之间")
        except (TypeError, ValueError):
            return err("比例必须为数字")
    if key == "daily_hours_alert":
        try:
            float(value)
        except (TypeError, ValueError):
            return err("工时阈值必须为数字")
    if key == "hour_allocation_caliber":
        if str(value) not in ("attendance", "institutional"):
            return err("分摊口径只能是 attendance（实际考勤工时）或 institutional（制度工时）")
        conn = get_conn()
        try:
            locked = conn.execute(
                "SELECT COUNT(*) AS c FROM rd_timesheet_month "
                "WHERE status = '已锁定' AND is_deleted = 0"
            ).fetchone()["c"]
            old = conn.execute(
                "SELECT config_value FROM sys_config WHERE config_key = ?", (key,)
            ).fetchone()
            if locked and old and old["config_value"] != str(value):
                return err("已有月份工时单锁定，分摊口径不可变更；请先由管理员解锁后再调整")
        finally:
            conn.close()
    conn = get_conn()
    conn.execute(
        "INSERT INTO sys_config (config_key, config_value, updated_at) VALUES (?, ?, datetime('now','localtime')) "
        "ON CONFLICT(config_key) DO UPDATE SET config_value = excluded.config_value, "
        "updated_at = datetime('now','localtime')",
        (key, str(value)),
    )
    conn.commit()
    conn.close()
    return ok(None, "配置已保存")


# ---------- 研发费用会计配置：单据/凭证编号格式 + 三级会计科目 ----------

EXPENSE_BILL_FORMAT_KEY = "expense_bill_no_format"
EXPENSE_VOUCHER_FORMAT_KEY = "expense_voucher_no_format"
DEFAULT_EXPENSE_BILL_FORMAT = "FY-{YYYYMM}-{SEQ3}"
DEFAULT_EXPENSE_VOUCHER_FORMAT = "记-{YYYYMM}-{SEQ3}"


def _expense_number_seq(kind, advance=False):
    """按编号类型+日期独立取号；advance=True 时同时推进流水（避免删除单据后重号）。"""
    now = datetime.now()
    date_key = now.strftime("%Y-%m-%d")
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT next_val FROM rd_expense_number_seq WHERE kind = ? AND date_key = ?",
            (kind, date_key),
        ).fetchone()
        seq = int(row["next_val"]) if row else 1
        if advance:
            conn.execute(
                "INSERT INTO rd_expense_number_seq (kind, date_key, next_val) VALUES (?, ?, ?) "
                "ON CONFLICT(kind, date_key) DO UPDATE SET next_val = excluded.next_val",
                (kind, date_key, seq + 1),
            )
            conn.commit()
        return seq, now
    finally:
        conn.close()


def format_expense_number(fmt, seq, now=None):
    """渲染编号格式：{YYYY}/{YY}/{MM}/{DD}/{YYYYMM}/{YYMM}/{YYYYMMDD}/{SEQ}/{SEQ2}/{SEQ3}/{SEQ4}。
    未包含流水占位符时自动追加 -NNN，保证同一天内编号唯一。"""
    now = now or datetime.now()
    raw = str(fmt or "").strip()
    if not raw:
        raw = DEFAULT_EXPENSE_BILL_FORMAT
    values = {
        "{YYYYMMDD}": now.strftime("%Y%m%d"), "{YYYYMM}": now.strftime("%Y%m"),
        "{YYMM}": now.strftime("%y%m"),
        "{YYYY}": now.strftime("%Y"), "{YY}": now.strftime("%y"),
        "{MM}": now.strftime("%m"), "{DD}": now.strftime("%d"),
        "{SEQ}": str(seq), "{SEQ2}": "%02d" % seq, "{SEQ3}": "%03d" % seq,
        "{SEQ4}": "%04d" % seq,
    }
    has_seq = any(k in raw for k in ("{SEQ}", "{SEQ2}", "{SEQ3}", "{SEQ4}"))
    for k, v in values.items():
        raw = raw.replace(k, v)
    return raw if has_seq else (raw + "-%03d" % seq)


def _expense_period_dt(period):
    """归属月份 YYYY-MM -> 当月 1 日；无效时回退当前月，保证格式中的日期占位符随月份走。"""
    month = str(period or "").strip()[:7]
    try:
        return datetime.strptime(month, "%Y-%m")
    except (TypeError, ValueError):
        now = datetime.now()
        return datetime(now.year, now.month, 1)


def _expense_month_number(kind, period):
    """按归属月份取号：库内该月主单编号末尾数字最大值 + 1，再按配置格式渲染。
    分摊子记录继承主单编号，统计时排除，避免同号干扰序号。"""
    if kind == "voucher":
        key, default = EXPENSE_VOUCHER_FORMAT_KEY, DEFAULT_EXPENSE_VOUCHER_FORMAT
        field = "voucher_no"
    else:
        key, default = EXPENSE_BILL_FORMAT_KEY, DEFAULT_EXPENSE_BILL_FORMAT
        field = "bill_no"
    fmt = get_config(key, default)
    month = str(period or "").strip()[:7]
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT %s AS no FROM rd_expense WHERE is_deleted = 0 "
            "AND COALESCE(parent_id, 0) = 0 AND substr(expense_date, 1, 7) = ?" % field,
            (month,),
        ).fetchall()
    finally:
        conn.close()
    max_seq = 0
    for r in rows:
        m = re.search(r"(\d+)\s*$", str(r["no"] or ""))
        if m:
            max_seq = max(max_seq, int(m.group(1)))
    return format_expense_number(fmt, max_seq + 1, _expense_period_dt(month))


def expense_number_preview(period=None):
    """归集单新建/切换归属月份时的预填编号（按归属月份，取号不占用流水）。"""
    period = str(period or "").strip()[:7] or datetime.now().strftime("%Y-%m")
    return {
        "billNo": _expense_month_number("bill", period),
        "voucherNo": _expense_month_number("voucher", period),
    }


def next_expense_number(kind, period=None):
    """保存归集单时按归属月份补号（库内最大序号 + 1）。"""
    period = str(period or "").strip()[:7] or datetime.now().strftime("%Y-%m")
    return _expense_month_number(kind, period)


def _expense_bill_no_taken(bill_no, exclude_id=None):
    """单据编号全局唯一校验；分摊子记录继承主单编号，校验时排除。"""
    conn = get_conn()
    try:
        sql = ("SELECT id FROM rd_expense WHERE is_deleted = 0 "
               "AND COALESCE(parent_id, 0) = 0 AND bill_no = ?")
        params = [str(bill_no or "").strip()]
        if exclude_id:
            sql += " AND id <> ?"
            params.append(int(exclude_id))
        return bool(conn.execute(sql, params).fetchone())
    finally:
        conn.close()


def expense_subtypes_config():
    """归集单明细子类配置：四类可自主设置的子类下拉选项（有费用查看权即可读）。"""
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT id, expense_type, sub_type, sort_order, is_active "
            "FROM rd_expense_subtype_config WHERE is_deleted = 0 "
            "ORDER BY sort_order, id"
        ).fetchall()
    finally:
        conn.close()
    by_type = {}
    for r in rows:
        d = row_to_dict(r)
        by_type.setdefault(d["expenseType"], []).append(d)
    ordered = []
    for t in CUSTOM_SUBTYPE_EXPENSE_TYPES:
        ordered.extend(by_type.pop(t, []))
    for t in sorted(by_type):
        ordered.extend(by_type[t])
    return {"subtypes": ordered, "customTypes": list(CUSTOM_SUBTYPE_EXPENSE_TYPES)}


def expense_account_config():
    """读取编号格式、下一个可用编号、三级会计科目与明细子类清单。"""
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT id, level1, level2, level3, sort_order, is_active "
            "FROM rd_expense_account_subject WHERE is_deleted = 0 "
            "ORDER BY sort_order, id"
        ).fetchall()
    finally:
        conn.close()
    subjects = []
    for r in rows:
        d = row_to_dict(r)
        d["subjectName"] = "-".join((d.get("level1") or "", d.get("level2") or "",
                                     d.get("level3") or ""))
        subjects.append(d)
    preview = expense_number_preview()
    return {
        "billNoFormat": get_config(EXPENSE_BILL_FORMAT_KEY, DEFAULT_EXPENSE_BILL_FORMAT),
        "voucherNoFormat": get_config(EXPENSE_VOUCHER_FORMAT_KEY, DEFAULT_EXPENSE_VOUCHER_FORMAT),
        "previewBillNo": preview["billNo"],
        "previewVoucherNo": preview["voucherNo"],
        "subjects": subjects,
        "subtypes": expense_subtypes_config()["subtypes"],
        "customTypes": list(CUSTOM_SUBTYPE_EXPENSE_TYPES),
    }


def save_expense_account_config(body):
    """整体保存编号格式、三级会计科目与四类明细子类；提交中消失的做软删除。"""
    body = body or {}
    bill_fmt = str(body.get("billNoFormat") or "").strip()
    voucher_fmt = str(body.get("voucherNoFormat") or "").strip()
    if not bill_fmt or not voucher_fmt:
        return err("费用单据编号格式与记账凭证号格式均不能为空")
    if len(bill_fmt) > 80 or len(voucher_fmt) > 80:
        return err("编号格式不能超过 80 个字符")
    raw_subjects = body.get("subjects")
    if raw_subjects is None:
        raw_subjects = []
    if not isinstance(raw_subjects, list):
        return err("会计科目格式不正确")
    subjects = []
    for s in raw_subjects:
        if not isinstance(s, dict):
            continue
        levels = [str(s.get(k) or "").strip() for k in ("level1", "level2", "level3")]
        if not all(levels):
            return err("会计科目须填写一级、二级、三级科目")
        try:
            order = int(s.get("sortOrder") or 0)
        except (TypeError, ValueError):
            order = 0
        subjects.append((s.get("id"), levels[0], levels[1], levels[2], order,
                         1 if s.get("isActive") else 0))
    # 明细子类：仅四类可自主设置的费用类别允许提交；同一类别下名称不重复
    raw_subtypes = body.get("subtypes")
    if raw_subtypes is None:
        raw_subtypes = []
    if not isinstance(raw_subtypes, list):
        return err("明细子类格式不正确")
    subtypes, seen = [], set()
    for s in raw_subtypes:
        if not isinstance(s, dict):
            continue
        expense_type = str(s.get("expenseType") or "").strip()
        sub_type = str(s.get("subType") or "").strip()
        if not expense_type or not sub_type:
            return err("明细子类须填写费用类别与子类名称")
        if expense_type not in CUSTOM_SUBTYPE_EXPENSE_TYPES:
            return err("该费用类别的明细子类不可配置：" + expense_type)
        if (expense_type, sub_type) in seen:
            return err("同一费用类别下的明细子类不能重名：" + sub_type)
        seen.add((expense_type, sub_type))
        try:
            order = int(s.get("sortOrder") or 0)
        except (TypeError, ValueError):
            order = 0
        subtypes.append((s.get("id"), expense_type, sub_type, order,
                         1 if s.get("isActive") else 0))
    conn = get_conn()
    try:
        for key, value in ((EXPENSE_BILL_FORMAT_KEY, bill_fmt),
                           (EXPENSE_VOUCHER_FORMAT_KEY, voucher_fmt)):
            conn.execute(
                "INSERT INTO sys_config (config_key, config_value, updated_at) VALUES (?, ?, datetime('now','localtime')) "
                "ON CONFLICT(config_key) DO UPDATE SET config_value = excluded.config_value, "
                "updated_at = datetime('now','localtime')", (key, value),
            )
        existing = {r["id"] for r in conn.execute(
            "SELECT id FROM rd_expense_account_subject WHERE is_deleted = 0").fetchall()}
        kept = set()
        for sid, l1, l2, l3, order, active in subjects:
            try:
                sid = int(sid) if sid else 0
            except (TypeError, ValueError):
                sid = 0
            if sid and sid in existing:
                conn.execute(
                    "UPDATE rd_expense_account_subject SET level1=?, level2=?, level3=?, "
                    "sort_order=?, is_active=?, updated_at=datetime('now','localtime') WHERE id=?",
                    (l1, l2, l3, order, active, sid),
                )
                kept.add(sid)
            else:
                cur = conn.execute(
                    "INSERT INTO rd_expense_account_subject "
                    "(level1, level2, level3, sort_order, is_active) VALUES (?, ?, ?, ?, ?)",
                    (l1, l2, l3, order, active),
                )
                kept.add(cur.lastrowid)
        removed = list(existing - kept)
        if removed:
            conn.execute(
                "UPDATE rd_expense_account_subject SET is_deleted = 1, "
                "updated_at = datetime('now','localtime') WHERE id IN (%s)"
                % ",".join("?" * len(removed)), removed,
            )
        # 明细子类：按 id 更新、无 id 新增、提交中消失的软删除
        existing_st = {r["id"] for r in conn.execute(
            "SELECT id FROM rd_expense_subtype_config WHERE is_deleted = 0").fetchall()}
        kept_st = set()
        for sid, expense_type, sub_type, order, active in subtypes:
            try:
                sid = int(sid) if sid else 0
            except (TypeError, ValueError):
                sid = 0
            if sid and sid in existing_st:
                conn.execute(
                    "UPDATE rd_expense_subtype_config SET expense_type=?, sub_type=?, "
                    "sort_order=?, is_active=?, updated_at=datetime('now','localtime') WHERE id=?",
                    (expense_type, sub_type, order, active, sid),
                )
                kept_st.add(sid)
            else:
                cur = conn.execute(
                    "INSERT INTO rd_expense_subtype_config "
                    "(expense_type, sub_type, sort_order, is_active) VALUES (?, ?, ?, ?)",
                    (expense_type, sub_type, order, active),
                )
                kept_st.add(cur.lastrowid)
        removed_st = list(existing_st - kept_st)
        if removed_st:
            conn.execute(
                "UPDATE rd_expense_subtype_config SET is_deleted = 1, "
                "updated_at = datetime('now','localtime') WHERE id IN (%s)"
                % ",".join("?" * len(removed_st)), removed_st,
            )
        conn.commit()
    finally:
        conn.close()
    return ok(None, "研发费用会计配置已保存")


# ---------- 工时「工作内容」两级选项库 ----------

WORK_CONTENT_KEY = "work_content_catalog"
WORK_CONTENT_CUSTOM_GROUP = "自定义类"


def work_content_catalog():
    """读取两级选项库：一级板块分类 + 二级明细。任何有工时查看权的人都可读取。"""
    raw = get_config(WORK_CONTENT_KEY, None)
    try:
        catalog = json.loads(raw) if raw else []
    except (TypeError, ValueError):
        catalog = []
    if not isinstance(catalog, list):
        catalog = []
    # 保证「自定义类」分组存在（历史库可能缺失）
    if not any(isinstance(g, dict) and g.get("name") == WORK_CONTENT_CUSTOM_GROUP for g in catalog):
        catalog.append({"name": WORK_CONTENT_CUSTOM_GROUP, "children": []})
    return {"catalog": catalog}


def work_content_add_option(name):
    """新增一个二级工作内容明细。
    若与现有任意二级明细同名则不做变更（幂等）；否则归入「自定义类」并持久化，供全员共享。"""
    text = str(name or "").strip()
    if not text:
        return err("工作内容不能为空", 400)
    if len(text) > 100:
        return err("工作内容过长（最多100字）", 400)
    # 读取当前库（带连接，便于在同一连接内读改写）
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT config_value FROM sys_config WHERE config_key = ?", (WORK_CONTENT_KEY,)
        ).fetchone()
        raw = row["config_value"] if row else None
        try:
            catalog = json.loads(raw) if raw else []
        except (TypeError, ValueError):
            catalog = []
        if not isinstance(catalog, list):
            catalog = []
        # 去重：任意一级板块下已有同名明细则直接返回
        for g in catalog:
            if isinstance(g, dict) and text in (g.get("children") or []):
                return ok({"catalog": catalog})
        # 定位/创建「自定义类」
        custom = next(
            (g for g in catalog if isinstance(g, dict) and g.get("name") == WORK_CONTENT_CUSTOM_GROUP),
            None,
        )
        if custom is None:
            custom = {"name": WORK_CONTENT_CUSTOM_GROUP, "children": []}
            catalog.append(custom)
        children = custom.get("children")
        if not isinstance(children, list):
            children = []
            custom["children"] = children
        children.append(text)
        conn.execute(
            "INSERT INTO sys_config (config_key, config_value, description, updated_at) "
            "VALUES (?, ?, ?, datetime('now','localtime')) "
            "ON CONFLICT(config_key) DO UPDATE SET config_value = excluded.config_value, "
            "updated_at = datetime('now','localtime')",
            (WORK_CONTENT_KEY, json.dumps(catalog, ensure_ascii=False),
             "工时工作内容选项库：一级板块分类、二级明细，自定义明细自动归入“自定义类”"),
        )
        conn.commit()
    finally:
        conn.close()
    return ok({"catalog": catalog})


def work_content_save(catalog):
    """在「系统管理 → 研发内容设置」中全量保存两级选项库。
    校验并规范化：分类/明细去空白、丢弃空项、明细全局去重（同名只留一处）、
    分类名去重、强制保留「自定义类」分组（自定义输入需要归档入口）。"""
    if not isinstance(catalog, list):
        return err("目录格式错误", 400)
    cleaned = []
    seen_groups = set()
    seen_items = set()
    for g in catalog:
        if not isinstance(g, dict):
            continue
        gname = str(g.get("name") or "").strip()
        if not gname or gname in seen_groups:
            continue
        seen_groups.add(gname)
        children = []
        for c in (g.get("children") or []):
            cname = str(c or "").strip()
            if not cname or cname in seen_items:
                continue
            seen_items.add(cname)
            children.append(cname)
        cleaned.append({"name": gname, "children": children})
    if not cleaned:
        return err("至少保留一个分类", 400)
    if not any(g["name"] == WORK_CONTENT_CUSTOM_GROUP for g in cleaned):
        cleaned.append({"name": WORK_CONTENT_CUSTOM_GROUP, "children": []})
    conn = get_conn()
    try:
        conn.execute(
            "INSERT INTO sys_config (config_key, config_value, description, updated_at) "
            "VALUES (?, ?, ?, datetime('now','localtime')) "
            "ON CONFLICT(config_key) DO UPDATE SET config_value = excluded.config_value, "
            "updated_at = datetime('now','localtime')",
            (WORK_CONTENT_KEY, json.dumps(cleaned, ensure_ascii=False),
             "工时工作内容选项库：一级板块分类、二级明细，自定义明细自动归入“自定义类”"),
        )
        conn.commit()
    finally:
        conn.close()
    # 清空前端共享缓存的失效由前端保存成功后主动重载承担
    return ok({"catalog": cleaned})


# ---------- 工作日历：法定工作日 / 节假日 / 调休上班，企业可逐日覆盖 ----------

CALENDAR_DAY_TYPES = ("工作日", "周末", "法定节假日", "调休上班", "调休休息")
OVERTIME_TIME_ATTRS = ("workday_ot", "weekend_ot", "holiday_ot")
TIME_ATTR_LABELS = {
    "normal": "正常工作",
    "workday_ot": "工作日加班",
    "weekend_ot": "周末加班",
    "holiday_ot": "法定节假日加班",
}

# 在线节假日数据源：仅服务端调用，前端不直连第三方接口；用户可在界面切换来源
CALENDAR_ONLINE_PROVIDER = "timor"
CALENDAR_ONLINE_PROVIDERS = {
    "timor": {"name": "timor.tech（免费公开）", "source": "timor.tech"},
    "apihubs": {"name": "接口坞 api.apihubs.cn", "source": "api.apihubs.cn"},
    "gov": {"name": "国务院办公厅公告（权威）", "source": "gov.cn"},
}
CALENDAR_ONLINE_PROVIDER_ORDER = ("timor", "apihubs", "gov")
CALENDAR_ONLINE_URL = "https://timor.tech/api/holiday/year/{year}/?type=Y&week=N"
CALENDAR_APIHUBS_URL = "https://api.apihubs.cn/holiday/get"
CALENDAR_ONLINE_TIMEOUT = 8
CALENDAR_OFFICIAL_URLS = {
    2027: "https://www.gov.cn/gongbao/2026/issue_13106/202611/content_7086651.html",
}
CALENDAR_LUNAR_NAMES = {
    "除夕", "初一", "初二", "初三", "初四", "初五",
    "初六", "初七", "初八", "初九", "初十",
}
CALENDAR_FESTIVAL_ALIASES = {
    "元旦": "元旦", "春节": "春节", "除夕": "春节",
    "清明节": "清明节", "清明": "清明节",
    "劳动节": "劳动节", "五一": "劳动节",
    "端午节": "端午节", "端午": "端午节",
    "中秋节": "中秋节", "中秋": "中秋节",
    "国庆节": "国庆节", "国庆": "国庆节",
}

# 时段属性对象 -> 是否应填日；用于日校验与加班证据要求
def calendar_day_info(enterprise_id, dates, conn=None):
    """返回 {date: {dayType, required, baseline}}。
    baseline：应填日=每日阈值（默认8h），非应填日=0（当日实际登记即有效考勤）。"""
    if not dates:
        return {}
    uniq = sorted(set(d for d in dates if d))
    if not uniq:
        return {}
    own = conn is None
    if own:
        conn = get_conn()
    try:
        placeholders = ",".join("?" * len(uniq))
        rows = conn.execute(
            f"SELECT cal_date, day_type, required FROM rd_work_calendar "
            f"WHERE enterprise_id = ? AND cal_date IN ({placeholders})",
            (enterprise_id, *uniq),
        ).fetchall()
        stored = {r["cal_date"]: r for r in rows}
    finally:
        if own:
            conn.close()
    import datetime as _dt
    limit = get_config("daily_hours_alert", DAILY_HOURS_ALERT, as_float=True)
    result = {}
    for ds in uniq:
        r = stored.get(ds)
        if r:
            day_type = r["day_type"]
            required = bool(r["required"])
        else:
            day_type = ""
            try:
                d = _dt.date(int(ds[:4]), int(ds[5:7]), int(ds[8:10]))
                weekend = d.weekday() >= 5
            except (ValueError, IndexError):
                weekend = False
            day_type = day_type or ("周末" if weekend else "工作日")
            required = not weekend
        result[ds] = {
            "dayType": day_type,
            "required": required,
            "baseline": limit if required else 0,
        }
    return result


def day_note_map(enterprise_id, person_ids, start_date, end_date, conn=None):
    """按人×日读取考勤基线/差额说明；无记录时返回空字典。"""
    if not person_ids or not start_date or not end_date:
        return {}
    pids = sorted({int(p) for p in person_ids if str(p).isdigit()})
    if not pids:
        return {}
    own = conn is None
    if own:
        conn = get_conn()
    try:
        placeholders = ",".join("?" * len(pids))
        rows = conn.execute(
            f"SELECT person_id, work_date, attendance_hours, note FROM rd_workhour_day_note "
            f"WHERE enterprise_id = ? AND person_id IN ({placeholders}) "
            f"AND work_date >= ? AND work_date <= ?",
            (enterprise_id, *pids, start_date, end_date),
        ).fetchall()
        return {(r["person_id"], r["work_date"]): r for r in rows}
    except Exception:
        return {}
    finally:
        if own:
            conn.close()


def save_day_notes(enterprise_id, notes, conn):
    """批量写入按人×日考勤基线/说明，供有效工时校验。notes 为 camelCase 列表。"""
    for n in (notes or []):
        if not isinstance(n, dict):
            continue
        try:
            pid = int(n.get("personId"))
        except (TypeError, ValueError):
            continue
        ds = str(n.get("workDate") or "")
        if len(ds) != 10 or ds[4:5] != "-":
            continue
        try:
            hours = float(n.get("attendanceHours") or 0)
        except (TypeError, ValueError):
            hours = 0
        hours = max(0, min(24, hours))
        note = str(n.get("note") or "").strip()[:500]
        conn.execute(
            "INSERT INTO rd_workhour_day_note "
            "(enterprise_id, person_id, work_date, attendance_hours, note, updated_at) "
            "VALUES (?, ?, ?, ?, ?, datetime('now','localtime')) "
            "ON CONFLICT(enterprise_id, person_id, work_date) DO UPDATE SET "
            "attendance_hours = excluded.attendance_hours, note = excluded.note, "
            "updated_at = datetime('now','localtime')",
            (enterprise_id, pid, ds, hours, note),
        )



def calendar_list(enterprise_id, year=None, month=None):
    """按月（或整年）返回工作日历。缺失日期按基础规则即时派生（不落库），
    保证企业新增年份或跨年查询也有可用日历。"""
    conn = get_conn()
    try:
        clauses = ["enterprise_id = ?"]
        args = [enterprise_id]
        if year:
            clauses.append("cal_date >= ? AND cal_date <= ?")
            args.extend([f"{int(year):04d}-01-01", f"{int(year):04d}-12-31"])
        if month:
            clauses.append("substr(cal_date, 1, 7) = ?")
            args.append(month)
        rows = conn.execute(
            "SELECT cal_date, day_type, required, holiday_name, source, remark "
            "FROM rd_work_calendar WHERE " + " AND ".join(clauses)
            + " ORDER BY cal_date", args,
        ).fetchall()
        stored = {r["cal_date"]: row_to_dict(r) for r in rows}
    finally:
        conn.close()
    # 派生缺失日期（如企业新增年份尚未初始化）
    import calendar as _cal
    result = []
    if year and not month:
        dates = [f"{int(year):04d}-{m:02d}-{d:02d}"
                 for m in range(1, 13)
                 for d in range(1, _cal.monthrange(int(year), m)[1] + 1)]
    elif month:
        y, mo = int(month[:4]), int(month[5:7])
        dates = [f"{y:04d}-{mo:02d}-{d:02d}" for d in range(1, _cal.monthrange(y, mo)[1] + 1)]
    else:
        dates = sorted(stored.keys())
    for ds in dates:
        if ds in stored:
            result.append(stored[ds])
        else:
            import datetime as _dt
            d = _dt.date(int(ds[:4]), int(ds[5:7]), int(ds[8:10]))
            weekend = d.weekday() >= 5
            result.append({
                "calDate": ds,
                "dayType": "周末" if weekend else "工作日",
                "required": 0 if weekend else 1,
                "holidayName": None,
                "source": "derived",
                "remark": None,
            })
    return {"days": result, "year": year, "month": month}


def calendar_update(enterprise_id, body):
    """单日修改：dayType + required；标记 source=custom。"""
    ds = (body or {}).get("calDate")
    day_type = (body or {}).get("dayType")
    if not ds or len(ds) != 10:
        return err("日期格式应为 YYYY-MM-DD")
    if day_type not in CALENDAR_DAY_TYPES:
        return err("日期类型不合法")
    try:
        required = 1 if (body or {}).get("required") else 0
    except (TypeError, ValueError):
        required = 1
    remark = (body or {}).get("remark")
    holiday_name = (body or {}).get("holidayName")
    conn = get_conn()
    try:
        conn.execute(
            "INSERT INTO rd_work_calendar "
            "(enterprise_id, cal_date, day_type, required, holiday_name, source, remark, updated_at) "
            "VALUES (?, ?, ?, ?, ?, 'custom', ?, datetime('now','localtime')) "
            "ON CONFLICT(enterprise_id, cal_date) DO UPDATE SET "
            "day_type = excluded.day_type, required = excluded.required, "
            "holiday_name = excluded.holiday_name, source = 'custom', "
            "remark = excluded.remark, updated_at = datetime('now','localtime')",
            (enterprise_id, ds, day_type, required, holiday_name, remark),
        )
        conn.commit()
    finally:
        conn.close()
    return ok(None, "日历已更新")


def _calendar_online_source_get(year, provider=CALENDAR_ONLINE_PROVIDER):
    """读取某年在线节假日本地缓存；无记录或异常时返回 None。"""
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT year, provider, source_url, official_url, raw_json, normalized_json, "
            "checksum, holiday_count, makeup_count, fetched_at "
            "FROM rd_calendar_source WHERE year = ? AND provider = ?",
            (year, provider),
        ).fetchone()
        if not row and provider == "timor":
            # 兼容早期版本写入的 timor.tech 缓存
            row = conn.execute(
                "SELECT year, provider, source_url, official_url, raw_json, normalized_json, "
                "checksum, holiday_count, makeup_count, fetched_at "
                "FROM rd_calendar_source WHERE year = ? AND provider = ?",
                (year, "timor.tech"),
            ).fetchone()
        return row_to_dict(row) if row else None
    except Exception:
        return None
    finally:
        conn.close()


def calendar_online_providers():
    """返回可选的在线节假日数据源，供前端下拉框展示。"""
    return {
        "default": CALENDAR_ONLINE_PROVIDER,
        "providers": [
            {"id": key, "name": value["name"], "source": value["source"]}
            for key, value in CALENDAR_ONLINE_PROVIDERS.items()
        ],
    }


def _calendar_online_canonical_name(name):
    name = str(name or "").strip()
    if name in CALENDAR_FESTIVAL_ALIASES:
        return CALENDAR_FESTIVAL_ALIASES[name]
    if name in CALENDAR_LUNAR_NAMES:
        return "春节"
    return name or "法定节假日"


def _calendar_online_normalize(year, payload):
    """把第三方年份 JSON 规范化为现有导入结构 [(名称, 放假日, 调休上班日)]。"""
    if not isinstance(payload, dict) or payload.get("code") != 0:
        raise ValueError("在线数据源返回格式不正确")
    holiday_map = payload.get("holiday")
    if not isinstance(holiday_map, dict) or not holiday_map:
        raise ValueError("在线数据源暂无该年份节假日安排")

    groups = {}

    def _group(name):
        key = _calendar_online_canonical_name(name)
        return groups.setdefault(key, {"name": key, "dates": [], "makeups": []})

    for key, item in holiday_map.items():
        if not isinstance(item, dict):
            continue
        ds = str(item.get("date") or "").strip()
        if len(ds) != 10 and isinstance(key, str) and len(key) == 5:
            ds = f"{year:04d}-{key}"
        if not ds.startswith(f"{year:04d}-"):
            continue
        flag = item.get("holiday")
        if flag is not True and flag is not False:
            continue
        name = str(item.get("name") or "").strip()
        if flag is True:
            _group(name)["dates"].append(ds)
        else:
            target = str(item.get("target") or "").strip()
            if target:
                gname = _calendar_online_canonical_name(target)
            else:
                base = re.sub(r"(前|后)?(补班|调休)$", "", name).strip()
                gname = _calendar_online_canonical_name(base)
            groups.setdefault(gname, {"name": gname, "dates": [], "makeups": []})["makeups"].append(ds)

    result = []
    for g in groups.values():
        g["dates"] = sorted(set(g["dates"]))
        g["makeups"] = sorted(set(g["makeups"]))
        g["holidayCount"] = len(g["dates"])
        g["makeupCount"] = len(g["makeups"])
        if g["dates"] or g["makeups"]:
            result.append(g)
    if not result:
        raise ValueError("在线数据源未返回可用的放假日或调休上班日")
    result.sort(key=lambda x: (x["dates"] or x["makeups"])[0])
    return result


def _calendar_rules_for_year(year):
    """返回 (假期规则, source)：优先系统内置；否则取在线缓存；都没有则返回 (None, None)。"""
    import db as _db
    if year in _db.NATIONAL_HOLIDAYS:
        return _db.NATIONAL_HOLIDAYS[year], "national"
    for provider in CALENDAR_ONLINE_PROVIDER_ORDER:
        row = _calendar_online_source_get(year, provider)
        if row and row.get("normalizedJson"):
            try:
                normalized = json.loads(row["normalizedJson"])
                if normalized:
                    return _normalize_import_holidays(normalized), "national_online"
            except (ValueError, TypeError):
                continue
    return None, None


def _calendar_groups_from_dict(groups):
    result = []
    for name, g in groups.items():
        dates = sorted(set(g.get("dates") or []))
        makeups = sorted(set(g.get("makeups") or []))
        if not dates and not makeups:
            continue
        result.append({
            "name": name, "dates": dates, "makeups": makeups,
            "holidayCount": len(dates), "makeupCount": len(makeups),
        })
    result.sort(key=lambda x: (x["dates"] or x["makeups"])[0])
    return result


def _calendar_online_get_bytes(url):
    req = urllib.request.Request(url, headers={"User-Agent": "rd-cost-system/1.0"})
    with urllib.request.urlopen(req, timeout=CALENDAR_ONLINE_TIMEOUT) as resp:
        return resp.read()


def _calendar_fetch_timor(year):
    url = CALENDAR_ONLINE_URL.format(year=year)
    payload = json.loads(_calendar_online_get_bytes(url).decode("utf-8"))
    normalized = _calendar_online_normalize(year, payload)
    raw_json = json.dumps(payload, ensure_ascii=False, sort_keys=True)
    return normalized, url, CALENDAR_OFFICIAL_URLS.get(year), raw_json


def _calendar_fetch_apihubs(year):
    query = urllib.parse.urlencode({"year": year, "cn": 1, "size": 366})
    url = CALENDAR_APIHUBS_URL + "?" + query
    payload = json.loads(_calendar_online_get_bytes(url).decode("utf-8"))
    if payload.get("code") != 0:
        raise ValueError(str(payload.get("msg") or "接口坞返回异常"))
    rows = ((payload.get("data") or {}).get("list") or [])
    groups = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        raw_date = str(row.get("date") or "")
        if len(raw_date) != 8 or not raw_date.isdigit():
            continue
        ds = f"{raw_date[:4]}-{raw_date[4:6]}-{raw_date[6:]}"
        if row.get("holiday_recess") == 1:
            name = _calendar_online_canonical_name(
                row.get("holiday_cn") or row.get("holiday_or_cn"))
            groups.setdefault(name, {"dates": [], "makeups": []})["dates"].append(ds)
        if row.get("holiday_overtime") not in (None, 10) and row.get("workday") == 1:
            raw_name = re.sub(r"调休$", "", str(row.get("holiday_overtime_cn") or "")).strip()
            name = _calendar_online_canonical_name(raw_name)
            groups.setdefault(name, {"dates": [], "makeups": []})["makeups"].append(ds)
    normalized = _calendar_groups_from_dict(groups)
    if not normalized:
        raise ValueError("接口坞暂无该年份节假日安排")
    raw_json = json.dumps(payload, ensure_ascii=False, sort_keys=True)
    return normalized, url, CALENDAR_OFFICIAL_URLS.get(year), raw_json


def _calendar_fetch_gov(year):
    url = CALENDAR_OFFICIAL_URLS.get(year)
    if not url:
        raise ValueError("国务院官网源暂未录入该年份公告链接，请切换其他接口")
    raw = _calendar_online_get_bytes(url).decode("utf-8", "ignore")
    raw = re.sub(r"<script[\s\S]*?</script>|<style[\s\S]*?</style>", " ", raw)
    text = html.unescape(re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", raw)))
    section_re = re.compile(
        r"([一二三四五六七八九十]+)、([^：:]{1,12})[：:](.*?)"
        r"(?=[一二三四五六七八九十]+、(?:元旦|春节|清明|劳动节|端午|中秋|国庆)|鼓励|节假日期间|$)")
    groups = {}
    for match in section_re.finditer(text):
        body = match.group(3) or ""
        name = _calendar_online_canonical_name(match.group(2))
        rng = re.search(
            r"(\d{1,2})月(\d{1,2})日(?:（[^）]*）)?至"
            r"(?:(\d{1,2})月)?(\d{1,2})日(?:（[^）]*）)?放假", body)
        single = re.search(r"(\d{1,2})月(\d{1,2})日(?:（[^）]*）)?放假", body)
        if rng:
            sm, sd = int(rng.group(1)), int(rng.group(2))
            em = int(rng.group(3)) if rng.group(3) else sm
            ed = int(rng.group(4))
            d, end = date(year, sm, sd), date(year, em, ed)
            while d <= end:
                groups.setdefault(name, {"dates": [], "makeups": []})["dates"].append(d.isoformat())
                d += timedelta(days=1)
        elif single:
            d = date(year, int(single.group(1)), int(single.group(2)))
            groups.setdefault(name, {"dates": [], "makeups": []})["dates"].append(d.isoformat())
        for segment in re.findall(r"([^。；]*?)上班", body):
            for mk in re.finditer(r"(\d{1,2})月(\d{1,2})日(?:（[^）]*）)?", segment):
                d = date(year, int(mk.group(1)), int(mk.group(2)))
                groups.setdefault(name, {"dates": [], "makeups": []})["makeups"].append(d.isoformat())
    normalized = _calendar_groups_from_dict(groups)
    if not normalized:
        raise ValueError("未能从国务院公告中解析出节假日安排")
    raw_json = json.dumps({"text": text}, ensure_ascii=False)
    return normalized, url, url, raw_json


def calendar_online_fetch(year, refresh=False, provider=None):
    """服务端获取指定年份在线节假日安排，并缓存原始响应与规范化结果。"""
    try:
        y = int(year)
    except (TypeError, ValueError):
        return err("请指定有效年份")
    if y < 2004 or y > 2200:
        return err("在线节假日目前仅支持 2004~2200 年")
    p = str(provider or CALENDAR_ONLINE_PROVIDER).strip()
    if p not in CALENDAR_ONLINE_PROVIDERS:
        return err("不支持的数据源，请在界面重新选择")
    meta = CALENDAR_ONLINE_PROVIDERS[p]

    cached = _calendar_online_source_get(y, p)

    def cached_result(warnings):
        if not cached or not cached.get("normalizedJson"):
            return None
        try:
            normalized = json.loads(cached["normalizedJson"])
            if not normalized:
                return None
            return ok({
                "year": y, "providerId": p, "provider": meta["source"],
                "sourceUrl": cached.get("sourceUrl"),
                "officialUrl": cached.get("officialUrl") or CALENDAR_OFFICIAL_URLS.get(y),
                "fetchedAt": cached.get("fetchedAt"), "checksum": cached.get("checksum"),
                "cacheHit": True, "holidays": normalized,
                "totalHolidayDays": int(cached.get("holidayCount") or 0),
                "totalMakeupDays": int(cached.get("makeupCount") or 0),
                "warnings": warnings,
            }, "已读取本地缓存")
        except (ValueError, TypeError):
            return None

    if not refresh:
        result = cached_result([])
        if result:
            return result

    try:
        if p == "timor":
            normalized, url, official_url, raw_json = _calendar_fetch_timor(y)
        elif p == "apihubs":
            normalized, url, official_url, raw_json = _calendar_fetch_apihubs(y)
        else:
            normalized, url, official_url, raw_json = _calendar_fetch_gov(y)
    except Exception as e:
        result = cached_result(["在线获取失败，已使用本地缓存：" + str(e)])
        if result:
            return result
        return err("从%s获取数据失败：%s。可切换其他数据源重试。" % (meta["source"], e), 502)

    checksum = hashlib.sha256(raw_json.encode("utf-8")).hexdigest()
    fetched_at = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    holiday_days = sum(len(g["dates"]) for g in normalized)
    makeup_days = sum(len(g["makeups"]) for g in normalized)
    conn = get_conn()
    try:
        conn.execute(
            "INSERT INTO rd_calendar_source "
            "(year, provider, source_url, official_url, raw_json, normalized_json, checksum, "
            "holiday_count, makeup_count, fetched_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) "
            "ON CONFLICT(year, provider) DO UPDATE SET "
            "source_url = excluded.source_url, official_url = excluded.official_url, "
            "raw_json = excluded.raw_json, normalized_json = excluded.normalized_json, "
            "checksum = excluded.checksum, holiday_count = excluded.holiday_count, "
            "makeup_count = excluded.makeup_count, fetched_at = excluded.fetched_at",
            (y, p, url, official_url, raw_json,
             json.dumps(normalized, ensure_ascii=False), checksum,
             holiday_days, makeup_days, fetched_at),
        )
        conn.commit()
    finally:
        conn.close()

    return ok({
        "year": y, "providerId": p, "provider": meta["source"],
        "sourceUrl": url, "officialUrl": official_url,
        "fetchedAt": fetched_at, "checksum": checksum,
        "cacheHit": False, "holidays": normalized,
        "totalHolidayDays": holiday_days, "totalMakeupDays": makeup_days,
        "warnings": [],
    }, "在线节假日已获取，请核对后导入")


def calendar_reset(enterprise_id, body):
    """恢复某年国家默认安排：内置年份用系统数据，其余年份用已缓存的在线数据。"""
    year = (body or {}).get("year")
    try:
        year = int(year)
    except (TypeError, ValueError):
        return err("请指定年份")
    rules, source = _calendar_rules_for_year(year)
    if rules is None:
        return err(f"系统未内置 {year} 年安排，请先在线获取并导入", 400)
    import db as _db
    rows = _db.national_calendar_rows(year, holidays=rules, source=source)
    conn = get_conn()
    try:
        conn.execute(
            "DELETE FROM rd_work_calendar WHERE enterprise_id = ? AND substr(cal_date,1,4) = ?",
            (enterprise_id, f"{year:04d}"),
        )
        for r in rows:
            conn.execute(
                "INSERT INTO rd_work_calendar "
                "(enterprise_id, cal_date, day_type, required, holiday_name, source, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, datetime('now','localtime')) "
                "ON CONFLICT(enterprise_id, cal_date) DO UPDATE SET "
                "day_type = excluded.day_type, required = excluded.required, "
                "holiday_name = excluded.holiday_name, source = excluded.source, "
                "remark = NULL, updated_at = datetime('now','localtime')",
                (enterprise_id, r["cal_date"], r["day_type"], r["required"],
                 r["holiday_name"], r.get("source") or source),
            )
        conn.commit()
    finally:
        conn.close()
    label = "国家默认安排" if source == "national" else "在线国家安排缓存"
    return ok(None, f"{year} 年已恢复{label}")


def _normalize_import_holidays(holidays):
    """把前端假期数组规范化为 [(名称, [放假日], [调休上班日])]，并校验日期格式。"""
    import datetime as _dt

    def _dates(raw):
        out = []
        if not isinstance(raw, list):
            return out
        for v in raw:
            s = str(v or "").strip()
            if not s:
                continue
            if (len(s) != 10 or s[4] != "-" or s[7] != "-"
                    or not (s[:4].isdigit() and s[5:7].isdigit() and s[8:10].isdigit())):
                raise ValueError(f"日期格式不正确：{s}（应为 YYYY-MM-DD）")
            try:
                _dt.date(int(s[:4]), int(s[5:7]), int(s[8:10]))
            except ValueError:
                raise ValueError(f"日期不存在：{s}")
            out.append(s)
        return out

    result = []
    for h in holidays or []:
        if not isinstance(h, dict):
            continue
        name = str(h.get("name") or "法定节假日").strip()
        days = _dates(h.get("dates") or h.get("days") or [])
        makeups = _dates(h.get("makeups") or h.get("makeupDays") or [])
        result.append((name, days, makeups))
    return result


def calendar_builtin_years():
    """返回系统内置国家安排的年份及假期概况，供导入对话框展示。"""
    import db as _db
    import datetime as _dt
    years = []
    for y in sorted(_db.NATIONAL_HOLIDAYS.keys(), reverse=True):
        rules = _db.NATIONAL_HOLIDAYS[y]
        years.append({
            "year": y,
            "holidayCount": len(rules),
            "holidays": [{"name": name, "days": len(days), "makeups": len(makeups)}
                         for name, days, makeups in rules],
        })
    return {"years": years, "currentYear": _dt.datetime.now().year}


def calendar_import(enterprise_id, body):
    """随时导入国家安排。
    mode=builtin：按 years 用系统内置数据；mode=custom：企业自录数据；
    mode=online：在线获取并预览确认后的结构化数据，来源标记为 national_online。
    overwrite=true 覆盖该年全部日期；false 保留企业自定义的日期，仅更新/补充其余日期。
    返回新增 / 更新 / 跳过的天数统计。"""
    import db as _db
    import datetime as _dt
    body = body or {}
    mode = body.get("mode") or "builtin"
    overwrite = bool(body.get("overwrite"))
    prepared = {}
    try:
        if mode == "builtin":
            years = body.get("years") or []
            if not isinstance(years, list) or not years:
                return err("请选择要导入的年份")
            for raw in years:
                try:
                    y = int(raw)
                except (TypeError, ValueError):
                    return err("年份格式不正确")
                if y not in _db.NATIONAL_HOLIDAYS:
                    return err(f"系统未内置 {y} 年安排，请在「自行录入」中填写该年假期")
                prepared[y] = _db.national_calendar_rows(y)
        elif mode == "custom":
            try:
                y = int(body.get("year"))
            except (TypeError, ValueError):
                return err("请指定导入年份")
            holidays = body.get("holidays")
            if not isinstance(holidays, list) or not holidays:
                return err("请至少录入一个假期")
            normalized = _normalize_import_holidays(holidays)
            in_year = {d for _, days, makeups in normalized for d in (days + makeups)
                       if d.startswith(f"{y:04d}-")}
            if not in_year:
                return err(f"所录假期日期均不在 {y} 年，请检查年份后重试")
            prepared[y] = _db.national_calendar_rows(y, holidays=normalized)
        elif mode == "online":
            try:
                y = int(body.get("year"))
            except (TypeError, ValueError):
                return err("请指定导入年份")
            holidays = body.get("holidays")
            if not isinstance(holidays, list) or not holidays:
                return err("请先在线获取节假日并完成预览")
            normalized = _normalize_import_holidays(holidays)
            in_year = {d for _, days, makeups in normalized for d in (days + makeups)
                       if d.startswith(f"{y:04d}-")}
            if not in_year:
                return err(f"所获假期日期均不在 {y} 年，请重新获取后重试")
            prepared[y] = _db.national_calendar_rows(
                y, holidays=normalized, source="national_online")
        else:
            return err("导入方式不正确")
    except ValueError as e:
        return err(str(e))

    conn = get_conn()
    stats = {"inserted": 0, "updated": 0, "skipped": 0, "years": []}
    try:
        for y, rows in prepared.items():
            yprefix = f"{y:04d}"
            ystat = {"year": y, "inserted": 0, "updated": 0, "skipped": 0}
            if overwrite:
                conn.execute(
                    "DELETE FROM rd_work_calendar WHERE enterprise_id = ? "
                    "AND substr(cal_date,1,4) = ?", (enterprise_id, yprefix))
                existing = {}
            else:
                exist_rows = conn.execute(
                    "SELECT cal_date, source FROM rd_work_calendar "
                    "WHERE enterprise_id = ? AND substr(cal_date,1,4) = ?",
                    (enterprise_id, yprefix),
                ).fetchall()
                existing = {r["cal_date"]: r["source"] for r in exist_rows}
            for r in rows:
                ds = r["cal_date"]
                src = existing.get(ds)
                if src == "custom" and not overwrite:
                    ystat["skipped"] += 1
                    continue
                row_source = r.get("source") or "national"
                if src:
                    conn.execute(
                        "UPDATE rd_work_calendar SET day_type = ?, required = ?, "
                        "holiday_name = ?, source = ?, remark = NULL, "
                        "updated_at = datetime('now','localtime') "
                        "WHERE enterprise_id = ? AND cal_date = ?",
                        (r["day_type"], r["required"], r["holiday_name"], row_source,
                         enterprise_id, ds),
                    )
                    ystat["updated"] += 1
                else:
                    conn.execute(
                        "INSERT INTO rd_work_calendar "
                        "(enterprise_id, cal_date, day_type, required, holiday_name, source) "
                        "VALUES (?, ?, ?, ?, ?, ?)",
                        (enterprise_id, ds, r["day_type"], r["required"],
                         r["holiday_name"], row_source),
                    )
                    ystat["inserted"] += 1
            for k in ("inserted", "updated", "skipped"):
                stats[k] += ystat[k]
            stats["years"].append(ystat)
        conn.commit()
    except Exception as e:
        conn.rollback()
        return err("导入失败：" + str(e))
    finally:
        conn.close()
    msg = f"导入完成：新增 {stats['inserted']} 天、更新 {stats['updated']} 天"
    if stats["skipped"]:
        msg += f"，保留 {stats['skipped']} 天自定义设置"
    return ok(stats, msg)


def calendar_required_dates(enterprise_id, dates, conn=None):
    """给定日期列表，返回其中「必须登记工时」的日期集合。未配置的日期按基础规则派生。"""
    if not dates:
        return set()
    uniq = sorted(set(d for d in dates if d))
    if not uniq:
        return set()
    own = conn is None
    if own:
        conn = get_conn()
    try:
        placeholders = ",".join("?" * len(uniq))
        rows = conn.execute(
            f"SELECT cal_date, required FROM rd_work_calendar "
            f"WHERE enterprise_id = ? AND cal_date IN ({placeholders})",
            (enterprise_id, *uniq),
        ).fetchall()
        required_map = {r["cal_date"]: int(r["required"] or 0) for r in rows}
    finally:
        if own:
            conn.close()
    import datetime as _dt
    result = set()
    for ds in uniq:
        if ds in required_map:
            if required_map[ds]:
                result.add(ds)
        else:
            try:
                d = _dt.date(int(ds[:4]), int(ds[5:7]), int(ds[8:10]))
                if d.weekday() < 5:
                    result.add(ds)
            except (ValueError, IndexError):
                continue
    return result


def workhour_missing_dates(enterprise_id, person_id, start_date, end_date, conn=None):
    """检查某人在日期区间内的工作日是否都已登记工时，返回缺登记的日期列表。
    用于日/周工时提交前的硬拦截（工作日与调休上班日必须登记）。
    conn 可选：批量保存时传入同一连接，使校验能看到未提交的写入。"""
    if not person_id or not start_date or not end_date:
        raise ValueError("缺少人员或日期区间")
    import datetime as _dt
    s = _dt.date(int(start_date[:4]), int(start_date[5:7]), int(start_date[8:10]))
    e = _dt.date(int(end_date[:4]), int(end_date[5:7]), int(end_date[8:10]))
    all_dates = []
    d = s
    while d <= e:
        all_dates.append(d.isoformat())
        d += _dt.timedelta(days=1)
    required = calendar_required_dates(enterprise_id, all_dates, conn=conn)
    own = conn is None
    if own:
        conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT DISTINCT work_date FROM rd_work_hour "
            "WHERE person_id = ? AND is_deleted = 0 AND work_date >= ? AND work_date <= ?",
            (person_id, start_date, end_date),
        ).fetchall()
        logged = {r["work_date"] for r in rows}
    finally:
        if own:
            conn.close()
    return sorted(ds for ds in required if ds not in logged)


def workhour_insufficient_days(enterprise_id, person_ids, start_date, end_date, conn=None):
    """检查应填日（工作日/调休上班）研发+非研发合计是否达到每日上限，
    返回不足清单 [{personId, personName, date, total, limit, gap}]。
    用于「研发不足须补非研发」的提交拦截与实时提示。周末/节假日不计入。"""
    if not person_ids or not start_date or not end_date:
        return []
    own = conn is None
    if own:
        conn = get_conn()
    try:
        pids = sorted({int(p) for p in person_ids if str(p).isdigit()})
        if not pids:
            return []
        import datetime as _dt
        s = _dt.date(int(start_date[:4]), int(start_date[5:7]), int(start_date[8:10]))
        e = _dt.date(int(end_date[:4]), int(end_date[5:7]), int(end_date[8:10]))
        all_dates = []
        d = s
        while d <= e:
            all_dates.append(d.isoformat())
            d += _dt.timedelta(days=1)
        day_info = calendar_day_info(enterprise_id, all_dates, conn=conn)
        notes = day_note_map(enterprise_id, pids, start_date, end_date, conn=conn)
        placeholders = ",".join("?" * len(pids))
        rows = conn.execute(
            "SELECT person_id, work_date, COALESCE(SUM(hours),0) s FROM rd_work_hour "
            "WHERE is_deleted = 0 AND person_id IN (" + placeholders + ") "
            "AND work_date >= ? AND work_date <= ? GROUP BY person_id, work_date",
            (*pids, start_date, end_date),
        ).fetchall()
        totals = {(r["person_id"], r["work_date"]): (r["s"] or 0) for r in rows}
        names = {}
        for r in conn.execute(
            "SELECT id, name FROM rd_person WHERE id IN (" + placeholders + ")", tuple(pids),
        ).fetchall():
            names[r["id"]] = r["name"]
        result = []
        for pid in pids:
            for ds in all_dates:
                info = day_info.get(ds) or {}
                nt = notes.get((pid, ds))
                total = totals.get((pid, ds), 0)
                note_hours = float(nt["attendance_hours"] or 0) if nt else 0
                if not info.get("required") and not note_hours and not total:
                    continue
                # 有效考勤工时：优先按人按日考勤记录；否则应填日按每日阈值，非应填日按当日已登记合计
                effective = note_hours or info.get("baseline") or total
                effective = max(float(effective), total)
                if total + 1e-6 < effective:
                    result.append({
                        "personId": pid,
                        "personName": names.get(pid, f"人员#{pid}"),
                        "date": ds,
                        "total": round(total, 2),
                        "limit": round(effective, 2),
                        "gap": round(effective - total, 2),
                        "dayType": info.get("dayType") or "",
                        "note": (nt["note"] if nt else "") or "",
                    })
        return sorted(result, key=lambda x: (x["date"], x["personId"]))
    finally:
        if own:
            conn.close()


# ---------- 工具 ----------

def ok(data=None, message="success"):
    return {"code": 200, "message": message, "data": data}


def err(message, code=500):
    return {"code": code, "message": message, "data": None}


def snake_to_camel(name):
    return re.sub(r"_([a-z])", lambda m: m.group(1).upper(), name)


def camel_to_snake(name):
    return re.sub(r"([A-Z])", lambda m: "_" + m.group(1).lower(), name)


def row_to_dict(row):
    return {snake_to_camel(k): row[k] for k in row.keys()}


def body_to_snake(body, allowed):
    """将前端 camelCase 字段转 snake_case，并过滤白名单字段。"""
    data = {}
    for k, v in (body or {}).items():
        sk = camel_to_snake(k)
        if sk in allowed:
            data[sk] = v
    return data


# 各表允许写入的字段（snake_case）
FIELDS = {
    "enterprise": ["name", "code", "address", "legal_person", "industry",
                   "contact_person", "contact_phone", "revenue",
                   "introduction", "innovation", "is_high_tech", "patent_count",
                   "rd_institution", "rd_institution_name", "rd_institution_level",
                   "rd_staff_count", "registered_capital", "established_date",
                   "enterprise_type", "business_scope", "email",
                   "main_business", "org_structure", "rd_system", "innovation_achievement"],
    "rd_institution": ["enterprise_id", "parent_id", "level_no", "name", "org_type",
                       "intro", "sort_order"],
    "rd_org": ["enterprise_id", "parent_id", "level_no", "name", "org_type",
               "intro", "sort_order"],
    # 成果登记统一在成果管理模块；项目侧只保留关联ID（写入关联表，非本表列）
    "rd_project": ["project_code", "project_name", "project_type", "budget",
                   "start_date", "end_date", "status", "enterprise_id", "dept", "summary",
                   "institution_id", "project_level", "members", "attachments"],
    # 项目关系不在人员端维护：project_id 仅保留历史读取兼容，写入白名单已移除
    "rd_person": ["name", "employee_id", "dept", "phone",
                  "institution_id", "org_id", "is_rd_person", "person_type", "sys_user_id",
                  "education", "job_title", "birth_date", "resume", "attachments"],
    "rd_achievement": ["enterprise_id", "achievement_name", "achievement_type",
                       "achievement_code", "project_id", "person_id", "complete_date",
                       "description", "attachments"],
    "rd_work_hour": ["person_id", "project_id", "work_date", "hours", "work_content", "status",
                     "work_type", "non_rd_type", "period", "enterprise_id", "source", "is_overtime",
                     "time_attr", "evidence", "ot_approved"],
    "rd_expense": ["project_id", "expense_type", "amount", "rd_amount", "expense_date", "description",
                   "attachment_url", "caliber_k", "caliber_g", "caliber_r", "enterprise_id",
                   "expense_sub_type", "bill_no", "details", "allocation", "voucher_url", "source",
                   "voucher_no", "voucher_date", "voucher_summary", "account_subject",
                   "voucher_snapshot", "attachments", "deductible_amount", "deductible_suggest",
                   "deductible_reason", "deductible_confirmed", "allocation_basis",
                   "ledger_version", "rd_form", "parent_id", "is_voucher_only"],
    # 费用类别资料模板配置（管理员维护，前端按类别读取应备资料清单）
    "rd_expense_doc_template": ["expense_type", "doc_name", "doc_desc", "required", "sort_order"],
    "rd_person_salary": ["person_id", "period", "enterprise_id", "salary", "social_insurance",
                         "housing_fund", "other", "voucher_no", "voucher_date", "remark", "attachments"],
    "commissioned_contract": ["project_id", "contract_code", "contract_name", "counterparty",
                              "amount", "sign_date", "caliber_k", "status", "attachments"],
    "fixed_asset": ["asset_code", "asset_name", "asset_type", "original_value",
                    "purchase_date", "useful_life", "monthly_depreciation", "project_id"],
    # 无形资产管理：研发形成（含研发资本化形成）的无形资产登记与摊销
    "rd_intangible_asset": ["enterprise_id", "asset_code", "asset_name", "asset_type",
                            "source_type", "project_id", "achievement_id",
                            "capitalization_amount", "capitalize_start", "capitalize_end",
                            "use_date", "useful_life", "amortization_method",
                            "accumulated_amortization", "net_value", "status", "owner",
                            "certificate_no", "remark", "attachments"],
    # 研发产品处置：研发成果销售/处置的成本、收入与加计扣除冲减项
    "rd_disposal": ["enterprise_id", "disposal_no", "disposal_type", "object_name",
                    "project_id", "achievement_id", "intangible_id", "disposal_date",
                    "quantity", "unit", "income_amount", "cost_amount", "material_cost",
                    "special_income", "counterparty", "invoice_no", "voucher_no",
                    "status", "remark", "attachments"],
    "sys_dict": ["dict_type", "dict_label", "dict_value", "sort_order"],
    "policy_qa": ["question", "answer"],
}


# ---------- 角色与权限 ----------
# 角色常量、默认权限矩阵、模块中文名统一从 perm.py 导入，
# 运行期权限以 sys_role_perm 表为准（管理员可动态调整，调整后即时生效）。


def _caller_role(conn, user):
    """以数据库中的角色为准，避免 token 快照过期。"""
    row = conn.execute("SELECT role FROM sys_user WHERE id = ?",
                       (user["userId"],)).fetchone()
    return row["role"] if row else user.get("role", "user")


def _perm_row(conn, role, module):
    """读取角色对某模块的权限记录（含软删除行，避免重复写入）；无记录返回 None。"""
    return conn.execute(
        "SELECT can_view, can_modify FROM sys_role_perm WHERE role = ? AND module = ?",
        (role, module),
    ).fetchone()


def can_view(conn, user, module):
    """当前登录用户是否可查看指定模块：实时查 sys_role_perm，无记录时回退默认矩阵。"""
    role = _caller_role(conn, user)
    row = _perm_row(conn, role, module)
    if row is not None:
        return bool(row["can_view"])
    return role in PERM_MATRIX.get(module, {}).get("view", ())


def can_modify(conn, user, module):
    """当前登录用户是否可修改指定模块：实时查 sys_role_perm，无记录时回退默认矩阵。"""
    role = _caller_role(conn, user)
    row = _perm_row(conn, role, module)
    if row is not None:
        return bool(row["can_modify"])
    return role in PERM_MATRIX.get(module, {}).get("modify", ())


def my_permissions(user):
    """当前登录人的模块权限快照（供前端按钮态使用）：实时查 sys_role_perm，与后端校验同源。

    管理员在「角色权限配置」中调整权限后，前端无需改代码即可同步；返回
    {role, permissions: {module: {canView, canModify}}}。
    """
    conn = get_conn()
    try:
        role = _caller_role(conn, user)
        perms = {}
        for m in MODULE_ORDER:
            perms[m] = {
                "canView": can_view(conn, user, m),
                "canModify": can_modify(conn, user, m),
            }
        return {"role": role, "permissions": perms}
    finally:
        conn.close()


def role_perm_list(user):
    """权限配置页数据：模块 × 角色的完整权限矩阵（仅系统管理员可调用）。"""
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT role, module, can_view, can_modify FROM sys_role_perm "
            "WHERE is_deleted = 0"
        ).fetchall()
    finally:
        conn.close()
    matrix = {}
    for r in rows:
        matrix.setdefault(r["module"], {})[r["role"]] = {
            "canView": bool(r["can_view"]),
            "canModify": bool(r["can_modify"]),
        }
    # 按固定模块顺序输出，缺失的模块回退默认矩阵，保证前端矩阵完整
    modules = []
    for m in MODULE_ORDER:
        perms = matrix.get(m) or {}
        if not perms:
            default = PERM_MATRIX.get(m, {})
            perms = {
                role: {"canView": role in default.get("view", ()),
                       "canModify": role in default.get("modify", ())}
                for role in ROLES
            }
        modules.append({"module": m, "name": MODULE_NAMES.get(m, m), "perms": perms})
    return ok({
        "roles": [{"value": r, "label": ROLE_NAMES[r]} for r in ROLES],
        "modules": modules,
    })


def role_perm_update(user, body):
    """保存权限矩阵：按 角色×模块 逐项 upsert（仅系统管理员可调用）。
    body 格式：{"modules": [{"module": "project", "perms": {"admin": {"canView": 1, "canModify": 1}, ...}}, ...]}
    """
    conn = get_conn()
    try:
        modules = body.get("modules")
        if not isinstance(modules, list) or not modules:
            return err("缺少权限矩阵数据")
        cur = conn.cursor()
        for m in modules:
            module = (m.get("module") or "").strip()
            if not module or module not in PERM_MATRIX:
                return err(f"模块不合法：{module}")
            perms = m.get("perms")
            if not isinstance(perms, dict):
                return err(f"模块 {module} 的权限数据不合法")
            for role, p in perms.items():
                if role not in ROLES:
                    return err(f"角色不合法：{role}")
                cv = 1 if p.get("canView") else 0
                cm = 1 if p.get("canModify") else 0
                cur.execute(
                    "INSERT INTO sys_role_perm (role, module, can_view, can_modify, updated_at) "
                    "VALUES (?, ?, ?, ?, datetime('now','localtime')) "
                    "ON CONFLICT(role, module) DO UPDATE SET "
                    "can_view = excluded.can_view, can_modify = excluded.can_modify, "
                    "updated_at = datetime('now','localtime')",
                    (role, module, cv, cm),
                )
        conn.commit()
    finally:
        conn.close()
    return ok(None, "权限配置已保存，即时生效")


def _safe_int(value, default):
    """分页参数容错：'null'/非数字等异常值回退默认值。"""
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def list_records(table, page=1, size=10, where="", params=(), order_by="created_at DESC"):
    page = max(_safe_int(page, 1), 1)
    size = min(max(_safe_int(size, 10), 1), 500)
    offset = (page - 1) * size
    conn = get_conn()
    cur = conn.cursor()
    base = f"FROM {table} WHERE is_deleted = 0"
    if where:
        base += " AND " + where
    total = cur.execute(f"SELECT COUNT(*) AS c {base}", params).fetchone()["c"]
    rows = cur.execute(
        f"SELECT * {base} ORDER BY {order_by} LIMIT ? OFFSET ?", (*params, size, offset)
    ).fetchall()
    conn.close()
    records = [row_to_dict(r) for r in rows]
    return {
        "records": records,
        "total": total,
        "size": size,
        "current": page,
        "pages": (total + size - 1) // size if total else 0,
    }


def get_record(table, rid):
    conn = get_conn()
    row = conn.execute(
        f"SELECT * FROM {table} WHERE id = ? AND is_deleted = 0", (rid,)
    ).fetchone()
    conn.close()
    return row_to_dict(row) if row else None


def create_record(table, body):
    data = body_to_snake(body, FIELDS[table])
    if not data:
        raise ValueError("无有效字段")
    cols = ", ".join(data.keys())
    marks = ", ".join(["?"] * len(data))
    conn = get_conn()
    cur = conn.cursor()
    cur.execute(f"INSERT INTO {table} ({cols}) VALUES ({marks})", tuple(data.values()))
    rid = cur.lastrowid
    conn.commit()
    conn.close()
    return rid


def update_record(table, body):
    rid = (body or {}).get("id")
    if not rid:
        raise ValueError("缺少ID")
    data = body_to_snake(body, FIELDS[table])
    if not data:
        return
    data["updated_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
    sets = ", ".join(f"{k} = ?" for k in data)
    conn = get_conn()
    conn.execute(f"UPDATE {table} SET {sets} WHERE id = ?", (*data.values(), rid))
    conn.commit()
    conn.close()


def delete_record(table, rid):
    conn = get_conn()
    conn.execute(f"UPDATE {table} SET is_deleted = 1 WHERE id = ?", (rid,))
    conn.commit()
    conn.close()


# ---------- 认证 ----------

def register(body):
    username = (body.get("username") or "").strip()
    password = body.get("password") or ""
    enterprise_name = body.get("enterpriseName") or (username + "的企业")
    if not username or not password:
        return err("用户名和密码不能为空")
    conn = get_conn()
    cur = conn.cursor()
    if cur.execute("SELECT id FROM sys_user WHERE username = ?", (username,)).fetchone():
        conn.close()
        return err("用户名已存在")
    cur.execute("INSERT INTO enterprise (name) VALUES (?)", (enterprise_name,))
    enterprise_id = cur.lastrowid
    cur.execute(
        "INSERT INTO sys_user (username, password, role, enterprise_id) VALUES (?, ?, ?, ?)",
        (username, auth.hash_password(password), "admin", enterprise_id),
    )
    uid = cur.lastrowid
    conn.commit()
    conn.close()
    return ok(uid, "注册成功")


def login(body):
    username = (body.get("username") or "").strip()
    password = body.get("password") or ""
    conn = get_conn()
    row = conn.execute(
        "SELECT * FROM sys_user WHERE username = ? AND is_deleted = 0", (username,)
    ).fetchone()
    conn.close()
    if not row:
        return err("用户不存在")
    if row["status"] == 0:
        return err("账号已被停用，请联系管理员")
    if not auth.verify_password(password, row["password"]):
        return err("密码错误")
    # 记录最近登录时间：我的桌面「信息维护」与欢迎区展示，便于自查账号是否被他人使用
    conn = get_conn()
    try:
        conn.execute(
            "UPDATE sys_user SET last_login_at = datetime('now','localtime') WHERE id = ?",
            (row["id"],))
        conn.commit()
    finally:
        conn.close()
    token = auth.make_token(row["id"], row["username"], row["enterprise_id"])
    return ok({
        "token": token,
        "userId": row["id"],
        "username": row["username"],
        "enterpriseId": row["enterprise_id"],
        "role": row["role"],
    }, "登录成功")


def me(user):
    conn = get_conn()
    row = conn.execute(
        "SELECT id, username, real_name, role, enterprise_id FROM sys_user WHERE id = ?",
        (user["userId"],),
    ).fetchone()
    conn.close()
    if not row:
        return err("用户不存在", 404)
    return ok(row_to_dict(row))


# ---------- 我的桌面：个人资料 / 待办聚合 / 站内消息（信息沟通） ----------
# 设计口径：
# 1) 桌面只展示与「当前登录人」相关的信息，待办按模块权限实时计算，无权限的角色看不到对应卡片；
# 2) 站内消息按接收人一行展开（群发即多行），保证各自已读/回复状态独立；
# 3) 消息仅在本企业内流转，收发双方都用企业归属校验，不跨企业泄露；
# 4) 通知公告仅系统管理员可发，自动发给本企业全体在职账号。

DESK_MSG_TYPES = ("普通消息", "待办事项", "通知公告")
DESK_MSG_PRIORITIES = ("普通", "重要", "紧急")
DESK_MSG_MAX_LEN = 4000
# 消息附件：条数与单文件体积上限（前端 el-upload 同步限制），文件实体由 /api/message/upload 落盘
DESK_MSG_ATTACH_MAX = 10
DESK_MSG_ATTACH_EXT = (
    ".pdf", ".ofd", ".doc", ".docx", ".xls", ".xlsx", ".csv", ".ppt", ".pptx",
    ".txt", ".md", ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".webp", ".zip", ".rar", ".7z",
)


def normalize_message_attachments(raw):
    """清洗消息附件为 [{name, url, size}]：只接受本站上传接口产出的 /files/ 地址，
    去重后按条数上限截断；非法项直接丢弃（不因单个附件异常阻断整条消息）。"""
    out, seen = [], set()
    for item in (raw or []):
        if not isinstance(item, dict):
            continue
        url = str(item.get("url") or "").strip()
        # 只允许本站文件服务地址，避免被写成外链或 javascript: 等危险链接
        if not url.startswith("/files/") or ".." in url:
            continue
        if url in seen:
            continue
        name = str(item.get("name") or "").strip() or url.rsplit("/", 1)[-1]
        if len(name) > 120:
            name = name[:120]
        try:
            size = int(float(item.get("size") or 0))
        except (TypeError, ValueError):
            size = 0
        seen.add(url)
        out.append({"name": name, "url": url, "size": max(0, size)})
        if len(out) >= DESK_MSG_ATTACH_MAX:
            break
    return out


def _msg_attachments(value):
    """读取库里存的 attachments JSON，异常/为空时返回空数组。"""
    if not value:
        return []
    try:
        arr = json.loads(value) if isinstance(value, str) else value
    except (ValueError, TypeError):
        return []
    return normalize_message_attachments(arr) if isinstance(arr, list) else []


def _desk_int(value, default=0):
    """安全转整数：URL 查询串或前端传值异常时回退默认值。"""
    try:
        num = int(str(value).strip())
        return num if num > 0 else default
    except (TypeError, ValueError):
        return default


def _desk_count(conn, sql, params=()):
    row = conn.execute(sql, params).fetchone()
    return int((row[0] if row else 0) or 0)


def _query_value(query, key, default=""):
    """取查询串参数：兼容 parse_qs 的列表形态与直接传字符串的内部调用。"""
    value = (query or {}).get(key, default)
    if isinstance(value, (list, tuple)):
        value = value[0] if value else default
    return default if value is None else str(value)


def _desk_node_path(conn, table, node_id):
    """机构/组织完整路径（根 → 当前），如「研究院 / 一所」；table 只允许两张树表。"""
    if not node_id or table not in ("rd_institution", "rd_org"):
        return ""
    rows = conn.execute(
        f"SELECT id, parent_id, name FROM {table} WHERE is_deleted = 0").fetchall()
    node_map = {r["id"]: r for r in rows}
    parts, seen, cur = [], set(), node_id
    while cur and cur in node_map and cur not in seen:
        seen.add(cur)
        parts.append(node_map[cur]["name"])
        cur = node_map[cur]["parent_id"]
    return " / ".join(reversed(parts))


def _desk_person(conn, user_id):
    """当前账号关联的研发人员档案（一个人最多一条，取最早一条避免历史重复）。"""
    return conn.execute(
        "SELECT * FROM rd_person WHERE sys_user_id = ? AND is_deleted = 0 ORDER BY id ASC LIMIT 1",
        (user_id,),
    ).fetchone()


def desk_overview(user):
    """我的桌面首屏数据：个人资料 + 待办事宜 + 我的项目/工时 + 最近消息与公告。"""
    conn = get_conn()
    try:
        eid = _caller_enterprise(conn, user)
        u = conn.execute(
            "SELECT * FROM sys_user WHERE id = ? AND is_deleted = 0", (user["userId"],)
        ).fetchone()
        if not u:
            return err("用户不存在", 404)
        role = u["role"]
        ent = conn.execute("SELECT name FROM enterprise WHERE id = ?", (eid,)).fetchone() if eid else None
        person = _desk_person(conn, user["userId"])
        person_id = person["id"] if person else 0
        now = datetime.now()
        month, year, today = now.strftime("%Y-%m"), now.strftime("%Y"), now.strftime("%Y-%m-%d")

        profile = {
            "userId": u["id"],
            "username": u["username"] or "",
            "realName": u["real_name"] or "",
            "displayName": u["real_name"] or u["username"] or "",
            "role": role,
            "roleName": ROLE_NAMES.get(role, "用户"),
            "enterpriseName": (ent["name"] if ent else "") or "",
            "phone": u["phone"] or "",
            "email": u["email"] or "",
            "position": u["position"] or "",
            "lastLoginAt": u["last_login_at"] or "",
            "createdAt": u["created_at"] or "",
            "personId": person_id,
            "personIdentity": ("研发人员" if person["is_rd_person"] else "科研辅助人员") if person else "",
            "personType": normalize_person_type(person["person_type"]) if person else "",
            "institutionPath": _desk_node_path(conn, "rd_institution", person["institution_id"]) if person else "",
            "orgPath": _desk_node_path(conn, "rd_org", person["org_id"]) if person else "",
            "jobTitle": (person["job_title"] if person else "") or "",
        }

        # ---- 待办事宜：按模块权限出卡片，数量为 0 也展示（灰显），便于知道「暂无积压」 ----
        todos = []

        def add_todo(key, title, count, unit, path, hint, icon, level="info"):
            todos.append({
                "key": key, "title": title, "count": count, "unit": unit,
                "path": path, "hint": hint, "icon": icon,
                "level": level if count else "empty",
            })

        if can_modify(conn, user, "expense"):
            n = _desk_count(
                conn,
                "SELECT COUNT(*) FROM rd_expense WHERE is_deleted = 0 "
                "AND COALESCE(audit_status, '待审核') = '待审核' "
                "AND COALESCE(parent_id, 0) = 0 AND enterprise_id IS ?", (eid,))
            add_todo("expenseAudit", "费用归集单待审核", n, "笔", "/expense",
                     "审核通过后单据锁定，不可再编辑", "Wallet")
        if can_modify(conn, user, "salary"):
            n = _desk_count(
                conn,
                "SELECT COUNT(*) FROM rd_person_salary WHERE is_deleted = 0 "
                "AND COALESCE(audit_status, '待审核') = '待审核' AND enterprise_id IS ?", (eid,))
            add_todo("salaryAudit", "薪资台账待审核", n, "条", "/salary-manage?tab=ledger",
                     "薪资审核后进入人工费分摊基数", "Money")
            n = _desk_count(
                conn,
                "SELECT COUNT(*) FROM rd_labor_allocation WHERE is_deleted = 0 "
                "AND COALESCE(audit_status, '待审核') = '待审核' AND enterprise_id IS ?", (eid,))
            add_todo("laborAudit", "人工费分摊待审核", n, "条", "/salary-manage?tab=allocation",
                     "分摊结果审核后计入人员人工费用", "Share")
        if can_modify(conn, user, "timesheet"):
            n = _desk_count(
                conn,
                "SELECT COUNT(*) FROM rd_timesheet_month WHERE is_deleted = 0 "
                "AND status = '已提交' AND enterprise_id IS ?", (eid,))
            add_todo("timesheetLock", "工时单待锁定", n, "张", "/workhour-manage?tab=timesheet",
                     "锁定后工时单才参与人工费分摊", "Lock")

        missing_days = 0
        if person_id:
            n = _desk_count(
                conn,
                "SELECT COUNT(*) FROM rd_timesheet_month WHERE is_deleted = 0 "
                "AND person_id = ? AND status = '草稿'", (person_id,))
            add_todo("myTimesheet", "我的工时单待提交", n, "张", "/workhour-manage?tab=timesheet",
                     "草稿工时单不计入分摊基数", "Tickets")
            # 本月应填未填：按工作日历「应填日」且已到期（含今天）统计，历史月份全部计入
            cal_rows = conn.execute(
                "SELECT cal_date FROM rd_work_calendar "
                "WHERE enterprise_id IS ? AND cal_date LIKE ? AND required = 1",
                (eid, month + "%")).fetchall()
            due = [r["cal_date"] for r in cal_rows
                   if month < today[:7] or r["cal_date"] <= today]
            filled = {r["work_date"] for r in conn.execute(
                "SELECT DISTINCT work_date FROM rd_work_hour "
                "WHERE person_id = ? AND is_deleted = 0 AND work_date LIKE ?",
                (person_id, month + "%")).fetchall()}
            missing_days = len([d for d in due if d not in filled])
            add_todo("myWorkhour", "本月工时待填报", missing_days, "天", "/workhour-manage?tab=fill",
                     "按工作日历应填日统计，周末节假日可自愿加班填报", "Clock")

        unread = _desk_count(
            conn, "SELECT COUNT(*) FROM sys_message WHERE is_deleted = 0 "
                  "AND receiver_id = ? AND is_read = 0", (user["userId"],))
        reply_todo = _desk_count(
            conn, "SELECT COUNT(*) FROM sys_message WHERE is_deleted = 0 "
                  "AND receiver_id = ? AND need_reply = 1 AND reply_status = '待回复'",
            (user["userId"],))
        add_todo("messageReply", "待回复的消息", reply_todo, "条", "/desk",
                 "勾选「需要回复」的消息回复后自动销办", "ChatDotSquare")
        add_todo("messageUnread", "未读消息", unread, "条", "/desk",
                 "点开消息即自动标记已读", "Bell")

        # ---- 我的项目 / 工时 / 成果 ----
        my_projects, month_hours, year_hours = [], 0.0, 0.0
        project_count, achievement_count = 0, 0
        if person_id:
            person_projects, _pp, _pm = person_project_relations(
                eid, rd_person_ids=[person_id], conn=conn)
            ids = list(person_projects.get(person_id, []))
            hours_map = {}
            if ids:
                ph = ",".join("?" * len(ids))
                for r in conn.execute(
                        "SELECT project_id, COALESCE(SUM(hours), 0) AS h, MAX(work_date) AS last_date "
                        f"FROM rd_work_hour WHERE is_deleted = 0 AND person_id = ? "
                        f"AND project_id IN ({ph}) GROUP BY project_id",
                        [person_id] + ids).fetchall():
                    hours_map[r["project_id"]] = (round(float(r["h"] or 0), 2), r["last_date"] or "")
                rows = conn.execute(
                    "SELECT id, project_name, project_type, status, start_date, end_date "
                    f"FROM rd_project WHERE is_deleted = 0 AND id IN ({ph}) "
                    "ORDER BY COALESCE(start_date, '') DESC, id DESC", ids).fetchall()
                for r in rows:
                    h, last = hours_map.get(r["id"], (0.0, ""))
                    my_projects.append({
                        "id": r["id"], "name": r["project_name"],
                        "type": r["project_type"] or "", "status": r["status"] or "",
                        "startDate": r["start_date"] or "", "endDate": r["end_date"] or "",
                        "myHours": h, "lastWorkDate": last,
                    })
                project_count = len(my_projects)
            month_hours = round(float(conn.execute(
                "SELECT COALESCE(SUM(hours), 0) FROM rd_work_hour WHERE is_deleted = 0 "
                "AND person_id = ? AND work_date LIKE ?", (person_id, month + "%")).fetchone()[0] or 0), 2)
            year_hours = round(float(conn.execute(
                "SELECT COALESCE(SUM(hours), 0) FROM rd_work_hour WHERE is_deleted = 0 "
                "AND person_id = ? AND work_date LIKE ?", (person_id, year + "%")).fetchone()[0] or 0), 2)
            try:
                achievement_count = _desk_count(
                    conn,
                    "SELECT COUNT(DISTINCT a.id) FROM rd_achievement a "
                    "JOIN rd_achievement_person ap ON ap.achievement_id = a.id "
                    "WHERE a.is_deleted = 0 AND ap.person_id = ?", (person_id,))
            except Exception:
                achievement_count = 0
        else:
            project_count = _desk_count(
                conn, "SELECT COUNT(*) FROM rd_project WHERE is_deleted = 0 AND enterprise_id IS ?", (eid,))
            month_hours = round(float(conn.execute(
                "SELECT COALESCE(SUM(hours), 0) FROM rd_work_hour WHERE is_deleted = 0 "
                "AND enterprise_id IS ? AND work_date LIKE ?", (eid, month + "%")).fetchone()[0] or 0), 2)
            year_hours = round(float(conn.execute(
                "SELECT COALESCE(SUM(hours), 0) FROM rd_work_hour WHERE is_deleted = 0 "
                "AND enterprise_id IS ? AND work_date LIKE ?", (eid, year + "%")).fetchone()[0] or 0), 2)

        # 年度研发费用（研发口径：仅统计实际归集行，排除凭证主单）——便于桌面直接看规模
        year_expense = round(float(conn.execute(
            "SELECT COALESCE(SUM(COALESCE(rd_amount, amount)), 0) FROM rd_expense "
            "WHERE is_deleted = 0 AND COALESCE(is_voucher_only, 0) = 0 "
            "AND enterprise_id IS ? AND substr(expense_date, 1, 4) = ?", (eid, year)).fetchone()[0] or 0), 2)

        # ---- 最近消息 / 通知公告 ----
        recent_rows = conn.execute(
            "SELECT * FROM sys_message WHERE is_deleted = 0 AND receiver_id = ? "
            "ORDER BY id DESC LIMIT 6", (user["userId"],)).fetchall()
        recent_messages = [{
            "id": r["id"], "subject": r["subject"] or "", "senderName": r["sender_name"] or "",
            "msgType": r["msg_type"] or "普通消息", "priority": r["priority"] or "普通",
            "needReply": bool(r["need_reply"]), "replyStatus": r["reply_status"] or "无需回复",
            "isRead": bool(r["is_read"]), "createdAt": r["created_at"] or "",
            "attachCount": len(_msg_attachments(r["attachments"])),
        } for r in recent_rows]
        notice_rows = conn.execute(
            "SELECT * FROM sys_message WHERE is_deleted = 0 AND receiver_id = ? "
            "AND msg_type = '通知公告' ORDER BY id DESC LIMIT 3", (user["userId"],)).fetchall()
        notices = [{
            "id": r["id"], "subject": r["subject"] or "", "content": r["content"] or "",
            "senderName": r["sender_name"] or "", "createdAt": r["created_at"] or "",
            "isRead": bool(r["is_read"]),
            "attachments": _msg_attachments(r["attachments"]),
        } for r in notice_rows]

        # ---- 快捷入口：按查看权限过滤，避免点了跳 403 ----
        quick_defs = [
            ("project", "项目管理", "/project", "Folder"),
            ("workhour", "工时填报", "/workhour-manage?tab=fill", "Clock"),
            ("expense", "费用归集", "/expense", "Wallet"),
            ("salary", "研发人工费", "/salary-manage", "Money"),
            ("report", "研发支出辅助账", "/auxiliary-ledger", "Document"),
            ("config", "系统参数配置", "/sysconfig", "Setting"),
        ]
        quick_links = [{"key": k, "label": lbl, "path": p, "icon": i}
                       for k, lbl, p, i in quick_defs if can_view(conn, user, k)]

        audit_pending = sum(t["count"] for t in todos
                            if t["key"] in ("expenseAudit", "salaryAudit", "laborAudit", "timesheetLock"))
        return ok({
            "profile": profile,
            "today": today,
            "month": month,
            "todos": todos,
            "todoTotal": sum(t["count"] for t in todos),
            "auditPending": audit_pending,
            "unread": unread,
            "replyTodo": reply_todo,
            "stats": {
                "projectCount": project_count,
                "myProjects": len(my_projects),
                "monthHours": month_hours,
                "yearHours": year_hours,
                "achievementCount": achievement_count,
                "yearExpense": year_expense,
                "unread": unread,
                "todoTotal": sum(t["count"] for t in todos),
            },
            "myProjects": my_projects[:8],
            "recentMessages": recent_messages,
            "notices": notices,
            "quickLinks": quick_links,
        })
    finally:
        conn.close()


def desk_update_profile(user, body):
    """信息维护：本人维护姓名/手机/邮箱/岗位；用户名与密码仍走顶栏自助入口。"""
    body = body or {}
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT * FROM sys_user WHERE id = ? AND is_deleted = 0", (user["userId"],)).fetchone()
        if not row:
            return err("用户不存在", 404)
        real_name = str(body.get("realName", row["real_name"] or "") or "").strip()
        phone = str(body.get("phone", row["phone"] or "") or "").strip()
        email = str(body.get("email", row["email"] or "") or "").strip()
        position = str(body.get("position", row["position"] or "") or "").strip()
        if not real_name:
            return err("姓名不能为空")
        if len(real_name) > 30:
            return err("姓名不能超过 30 个字")
        if len(position) > 40:
            return err("岗位不能超过 40 个字")
        if phone and not re.match(r"^[0-9+\-\s()]{5,24}$", phone):
            return err("手机号格式不正确")
        if email and not re.match(r"^[^@\s]+@[^@\s]+\.[^@\s]+$", email):
            return err("邮箱格式不正确")
        conn.execute(
            "UPDATE sys_user SET real_name = ?, phone = ?, email = ?, position = ?, "
            "updated_at = datetime('now','localtime') WHERE id = ?",
            (real_name, phone, email, position, user["userId"]))
        conn.commit()
        return ok({"realName": real_name, "phone": phone, "email": email,
                   "position": position}, "个人信息已保存")
    finally:
        conn.close()


def _contact_node_map(conn, table, eid):
    """机构/组织节点映射 {id: (parentId, name)}，用于回溯每人所属层级路径。
    兼容历史数据未写 enterprise_id 的节点（否则祖先链会断掉、按机构筛选失效）。"""
    rows = conn.execute(
        f"SELECT id, parent_id, name FROM {table} WHERE is_deleted = 0 "
        f"AND (enterprise_id IS ? OR enterprise_id IS NULL)", (eid,)).fetchall()
    return {r["id"]: (r["parent_id"] or 0, r["name"] or "") for r in rows}


def _contact_chain(node_map, node_id):
    """回溯某节点的祖先链，返回 (ids 根→当前, names 根→当前)，用于「选上级机构=含下级人员」。"""
    ids, names, cur, seen = [], [], node_id, set()
    while cur and cur in node_map and cur not in seen:
        seen.add(cur)
        parent, name = node_map[cur]
        ids.append(cur)
        names.append(name)
        cur = parent
    ids.reverse()
    names.reverse()
    return ids, names


def desk_contacts(user):
    """可发送消息的联系人 + 收件人筛选维度。

    人员多时逐个勾选不现实，因此一并返回：
      1) 每人所属研发机构 / 组织架构的祖先链（选上级即命中下级所有人）；
      2) 每人参与项目（来自项目档案的参与人员）；
      3) 机构树 / 组织树 / 项目清单，供前端「机构 → 组织 → 项目」逐级筛选。
    机构与组织属于企业内部公开的通讯录信息，这里不做模块权限拦截。
    """
    conn = get_conn()
    try:
        eid = _caller_enterprise(conn, user)
        rows = conn.execute(
            "SELECT u.id, u.username, u.real_name, u.role, u.position, "
            "  p.id AS person_id, p.dept, p.institution_id, p.org_id, "
            "  p.is_rd_person, p.person_type "
            "FROM sys_user u LEFT JOIN rd_person p "
            "  ON p.sys_user_id = u.id AND p.is_deleted = 0 "
            "WHERE u.is_deleted = 0 AND u.status = 1 "
            "AND u.enterprise_id IS ? AND u.id <> ? "
            "ORDER BY u.role, u.username, p.id", (eid, user["userId"])).fetchall()

        inst_map = _contact_node_map(conn, "rd_institution", eid)
        org_map = _contact_node_map(conn, "rd_org", eid)

        person_ids = [r["person_id"] for r in rows if r["person_id"]]
        person_projects, _pp, _pm = person_project_relations(
            eid, rd_person_ids=person_ids, conn=conn) if person_ids else ({}, {}, {})
        project_names = {r["id"]: r["project_name"] or "" for r in conn.execute(
            "SELECT id, project_name FROM rd_project WHERE is_deleted = 0 "
            "AND enterprise_id IS ?", (eid,)).fetchall()}

        contacts, seen_users = [], set()
        for r in rows:
            # 同一账号理论上只有一条人员档案；历史脏数据（多条）只取第一条
            if r["id"] in seen_users:
                continue
            seen_users.add(r["id"])
            inst_ids, inst_names = _contact_chain(inst_map, r["institution_id"])
            org_ids, org_names = _contact_chain(org_map, r["org_id"])
            pids = person_projects.get(r["person_id"], []) if r["person_id"] else []
            contacts.append({
                "id": r["id"],
                "username": r["username"] or "",
                "name": r["real_name"] or r["username"] or "",
                "role": r["role"], "roleName": ROLE_NAMES.get(r["role"], "用户"),
                "position": r["position"] or "",
                "dept": r["dept"] or "",
                "personId": r["person_id"] or 0,
                "identity": ("研发人员" if r["is_rd_person"] else "科研辅助人员")
                if r["person_id"] else "",
                "personType": normalize_person_type(r["person_type"]) if r["person_id"] else "",
                "institutionId": r["institution_id"] or 0,
                "institutionName": inst_names[-1] if inst_names else "",
                "institutionPath": " / ".join(inst_names),
                "institutionIds": inst_ids,
                "orgId": r["org_id"] or 0,
                "orgName": org_names[-1] if org_names else "",
                "orgPath": " / ".join(org_names),
                "orgIds": org_ids,
                "projectIds": pids,
                "projectNames": [project_names.get(p, "") for p in pids if project_names.get(p)],
            })
        projects = [{"id": pid, "name": name}
                    for pid, name in project_names.items() if name]
        projects.sort(key=lambda x: x["name"])
        return ok({
            "contacts": contacts,
            "institutionTree": institution_tree(eid)["tree"],
            "orgTree": org_tree(eid)["tree"],
            "projects": projects,
        })
    finally:
        conn.close()


# ---------- 站内消息：列表 / 详情 / 发送 / 回复 / 已读 / 删除 ----------

def message_list(user, query=None):
    """消息列表。box：inbox=收件箱（默认）、todo=待我回复、sent=我发出的、unread=未读。"""
    query = query or {}
    box = _query_value(query, "box", "inbox").strip()
    box = box if box in ("inbox", "todo", "sent", "unread") else "inbox"
    keyword = _query_value(query, "keyword").strip()
    page = max(1, _desk_int(_query_value(query, "page", "1"), 1))
    size = _desk_int(_query_value(query, "size", "10"), 10)
    size = min(50, max(1, size))
    conn = get_conn()
    try:
        where = ["m.is_deleted = 0", "m.status = '正常'"]
        params = []
        if box == "sent":
            where.append("m.sender_id = ?")
            params.append(user["userId"])
        elif box == "todo":
            where.append("m.receiver_id = ? AND m.need_reply = 1 AND m.reply_status = '待回复'")
            params.append(user["userId"])
        elif box == "unread":
            where.append("m.receiver_id = ? AND m.is_read = 0")
            params.append(user["userId"])
        else:
            where.append("m.receiver_id = ?")
            params.append(user["userId"])
        if keyword:
            where.append("(m.subject LIKE ? OR m.content LIKE ? OR m.sender_name LIKE ? "
                         "OR m.receiver_name LIKE ?)")
            kw = "%" + keyword + "%"
            params.extend([kw, kw, kw, kw])
        where_sql = " AND ".join(where)
        total = _desk_count(conn, "SELECT COUNT(*) FROM sys_message m WHERE " + where_sql, params)
        rows = conn.execute(
            "SELECT m.* FROM sys_message m WHERE " + where_sql +
            " ORDER BY m.id DESC LIMIT ? OFFSET ?",
            params + [size, (page - 1) * size]).fetchall()
        return ok({
            "records": [{
                "id": r["id"], "threadId": r["thread_id"],
                "senderId": r["sender_id"], "senderName": r["sender_name"] or "",
                "receiverId": r["receiver_id"], "receiverName": r["receiver_name"] or "",
                "subject": r["subject"] or "", "content": r["content"] or "",
                "attachments": _msg_attachments(r["attachments"]),
                "msgType": r["msg_type"] or "普通消息",
                "priority": r["priority"] or "普通",
                "needReply": bool(r["need_reply"]),
                "replyStatus": r["reply_status"] or "无需回复",
                "isRead": bool(r["is_read"]), "readAt": r["read_at"] or "",
                "createdAt": r["created_at"] or "",
            } for r in rows],
            "total": total, "page": page, "size": size, "box": box,
        })
    finally:
        conn.close()


def message_unread(user):
    """顶栏未读角标：未读数 + 待回复数（两者口径不同，分别展示）。"""
    conn = get_conn()
    try:
        unread = _desk_count(
            conn, "SELECT COUNT(*) FROM sys_message WHERE is_deleted = 0 "
                  "AND receiver_id = ? AND is_read = 0", (user["userId"],))
        todo = _desk_count(
            conn, "SELECT COUNT(*) FROM sys_message WHERE is_deleted = 0 "
                  "AND receiver_id = ? AND need_reply = 1 AND reply_status = '待回复'",
            (user["userId"],))
        return ok({"unread": unread, "todo": todo})
    finally:
        conn.close()


def message_detail(user, mid):
    """消息详情：返回会话线程（同 thread_id、我可看到的部分），并自动标记已读。

    replyTo 为线程中最后一条「对方发来的」消息 id，前端回复时用它作为 parentId，
    保证回复落在正确的会话与对方账号上。
    """
    if not mid:
        return err("缺少消息ID")
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT * FROM sys_message WHERE id = ? AND is_deleted = 0", (mid,)).fetchone()
        if not row or user["userId"] not in (row["receiver_id"], row["sender_id"]):
            return err("消息不存在或无权查看", 404)
        if row["receiver_id"] == user["userId"] and not row["is_read"]:
            conn.execute(
                "UPDATE sys_message SET is_read = 1, read_at = datetime('now','localtime'), "
                "updated_at = datetime('now','localtime') WHERE id = ?", (mid,))
            conn.commit()
            row = conn.execute("SELECT * FROM sys_message WHERE id = ?", (mid,)).fetchone()
        if not row["thread_id"]:
            conn.execute("UPDATE sys_message SET thread_id = ? WHERE id = ?",
                         ("t%d" % row["id"], row["id"]))
            conn.commit()
            row = conn.execute("SELECT * FROM sys_message WHERE id = ?", (mid,)).fetchone()
        thread_rows = conn.execute(
            "SELECT * FROM sys_message WHERE is_deleted = 0 AND thread_id = ? "
            "AND (receiver_id = ? OR sender_id = ?) ORDER BY id ASC",
            (row["thread_id"], user["userId"], user["userId"])).fetchall()
        # 群发时发件人侧会有多条内容相同的副本，按（发件人+时间+内容摘要）去重
        seen, thread, reply_to = set(), [], None
        for r in thread_rows:
            key = (r["sender_id"], r["created_at"], (r["content"] or "")[:80])
            if key in seen:
                continue
            seen.add(key)
            mine = r["sender_id"] == user["userId"]
            if not mine and r["receiver_id"] == user["userId"]:
                reply_to = r["id"]
            thread.append({
                "id": r["id"], "senderId": r["sender_id"], "senderName": r["sender_name"] or "",
                "receiverId": r["receiver_id"], "receiverName": r["receiver_name"] or "",
                "subject": r["subject"] or "", "content": r["content"] or "",
                "attachments": _msg_attachments(r["attachments"]),
                "msgType": r["msg_type"] or "普通消息", "priority": r["priority"] or "普通",
                "needReply": bool(r["need_reply"]), "replyStatus": r["reply_status"] or "无需回复",
                "createdAt": r["created_at"] or "", "mine": mine,
            })
        if reply_to is None:
            # 我发出的会话：回复对象为最后一条接收人（对方）
            reply_to = thread[-1]["id"] if thread else row["id"]
        counterpart = row["sender_name"] if row["receiver_id"] == user["userId"] else row["receiver_name"]
        return ok({
            "message": {
                "id": row["id"], "threadId": row["thread_id"],
                "senderId": row["sender_id"], "senderName": row["sender_name"] or "",
                "receiverId": row["receiver_id"], "receiverName": row["receiver_name"] or "",
                "subject": row["subject"] or "", "content": row["content"] or "",
                "attachments": _msg_attachments(row["attachments"]),
                "msgType": row["msg_type"] or "普通消息", "priority": row["priority"] or "普通",
                "needReply": bool(row["need_reply"]),
                "replyStatus": row["reply_status"] or "无需回复",
                "isRead": bool(row["is_read"]), "createdAt": row["created_at"] or "",
            },
            "thread": thread,
            "replyTo": reply_to,
            "counterpart": counterpart or "",
        })
    finally:
        conn.close()


def _message_insert(conn, enterprise_id, thread_id, parent_id, sender, receiver,
                    subject, content, msg_type, priority, need_reply, reply_status,
                    is_read=0, attachments=None):
    """写入一条消息（一个接收人一行）。is_read 仅用于公告：发布人自己的副本直接置为已读。
    群发时每行都带同一份 attachments（JSON），保证每个收件人都能看到同样的附件。"""
    conn.execute(
        "INSERT INTO sys_message (enterprise_id, thread_id, parent_id, sender_id, sender_name, "
        "receiver_id, receiver_name, subject, content, attachments, msg_type, priority, need_reply, "
        "reply_status, is_read, status) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '正常')",
        (enterprise_id, thread_id, parent_id, sender["id"], sender["name"],
         receiver["id"], receiver["name"], subject, content,
         json.dumps(attachments or [], ensure_ascii=False), msg_type, priority,
         need_reply, reply_status, 1 if is_read else 0))


def message_send(user, body):
    """发送消息 / 回复消息。

    - 无 parentId：新会话，收件人可多选；msgType=通知公告 时仅管理员可用，自动群发全企业；
    - 带 parentId：回复，收件人固定为原消息对方，标题自动加「Re: 」，
      若原消息是「待办事项」且由我回复，则原消息自动置为「已回复」。
    """
    body = body or {}
    content = str(body.get("content") or "").strip()
    attachments = normalize_message_attachments(body.get("attachments"))
    # 「消息存成文件」：允许只发附件不写正文（如直接把合同/报表甩给对方）
    if not content and not attachments:
        return err("消息内容不能为空")
    if len(content) > DESK_MSG_MAX_LEN:
        return err("消息内容过长（不超过 %d 字）" % DESK_MSG_MAX_LEN)
    conn = get_conn()
    try:
        eid = _caller_enterprise(conn, user)
        urow = conn.execute(
            "SELECT * FROM sys_user WHERE id = ? AND is_deleted = 0", (user["userId"],)).fetchone()
        if not urow:
            return err("用户不存在", 404)
        sender = {"id": urow["id"], "name": urow["real_name"] or urow["username"]}
        parent_id = _desk_int(body.get("parentId"))

        if parent_id:
            parent = conn.execute(
                "SELECT * FROM sys_message WHERE id = ? AND is_deleted = 0", (parent_id,)).fetchone()
            if not parent or user["userId"] not in (parent["receiver_id"], parent["sender_id"]):
                return err("原消息不存在或无权回复", 404)
            if parent["receiver_id"] == user["userId"]:
                receiver_id = parent["sender_id"]
            else:
                receiver_id = parent["receiver_id"]
            rec = conn.execute(
                "SELECT * FROM sys_user WHERE id = ? AND is_deleted = 0", (receiver_id,)).fetchone()
            if not rec:
                return err("对方账号不存在，无法回复")
            thread_id = parent["thread_id"] or ("t%d" % parent["id"])
            base_subject = re.sub(r"^(Re|回复)\s*[:：]\s*", "", parent["subject"] or "")
            subject = "Re: " + (base_subject or "消息")
            msg_type = parent["msg_type"] if parent["msg_type"] in DESK_MSG_TYPES else "普通消息"
            priority = parent["priority"] if parent["priority"] in DESK_MSG_PRIORITIES else "普通"
            _message_insert(conn, eid, thread_id, parent_id, sender,
                            {"id": rec["id"], "name": rec["real_name"] or rec["username"]},
                            subject, content, msg_type, priority, 0, "无需回复",
                            attachments=attachments)
            # 我回复了对方发来的待办事项 → 原消息销办并标记已读
            if parent["receiver_id"] == user["userId"] and parent["need_reply"]:
                conn.execute(
                    "UPDATE sys_message SET reply_status = '已回复', is_read = 1, "
                    "read_at = COALESCE(read_at, datetime('now','localtime')), "
                    "updated_at = datetime('now','localtime') WHERE id = ?", (parent["id"],))
            conn.commit()
            return ok({"count": 1}, "回复已发送")

        msg_type = str(body.get("msgType") or "普通消息").strip()
        msg_type = msg_type if msg_type in DESK_MSG_TYPES else "普通消息"
        priority = str(body.get("priority") or "普通").strip()
        priority = priority if priority in DESK_MSG_PRIORITIES else "普通"
        need_reply = 1 if body.get("needReply") and msg_type != "通知公告" else 0
        subject = str(body.get("subject") or "").strip()
        if not subject:
            # 只发附件的消息没有正文，用附件名兜底作标题，避免列表出现空标题
            base = content or (attachments[0]["name"] if attachments else "")
            subject = (base[:20] + "…") if len(base) > 20 else base
        if len(subject) > 120:
            return err("标题不能超过 120 个字")

        if msg_type == "通知公告":
            if _caller_role(conn, user) != "admin":
                return err("仅系统管理员可发布通知公告", 403)
            receivers = conn.execute(
                "SELECT id, real_name, username FROM sys_user "
                "WHERE is_deleted = 0 AND status = 1 AND enterprise_id IS ?", (eid,)).fetchall()
            if not receivers:
                return err("本企业暂无其他在职账号")
        else:
            raw_ids = body.get("receiverIds") or []
            ids = []
            for i in raw_ids:
                n = _desk_int(i)
                if n and n not in ids:
                    ids.append(n)
            if not ids:
                return err("请选择收件人")
            receivers = conn.execute(
                "SELECT id, real_name, username FROM sys_user "
                "WHERE is_deleted = 0 AND status = 1 AND enterprise_id IS ? "
                "AND id IN (%s)" % ",".join("?" * len(ids)), [eid] + ids).fetchall()
            if not receivers:
                return err("收件人不存在或已停用")
            if any(r["id"] == user["userId"] for r in receivers):
                return err("不能给自己发送消息")
        thread_id = "t" + str(int(time.time() * 1000)) + "-" + str(urow["id"])
        name_of = lambda r: r["real_name"] or r["username"]
        for r in receivers:
            _message_insert(conn, eid, thread_id, 0, sender,
                            {"id": r["id"], "name": name_of(r)},
                            subject, content, msg_type, priority, need_reply,
                            "待回复" if need_reply else "无需回复",
                            is_read=(r["id"] == urow["id"]), attachments=attachments)
        conn.commit()
        return ok({"count": len(receivers)}, "消息已发送")
    finally:
        conn.close()


def message_read(user, body):
    """标记已读：all=true 清空本人未读，或按 ids 精确标记（仅能标记发给自己的）。"""
    body = body or {}
    conn = get_conn()
    try:
        if body.get("all"):
            conn.execute(
                "UPDATE sys_message SET is_read = 1, read_at = datetime('now','localtime'), "
                "updated_at = datetime('now','localtime') "
                "WHERE receiver_id = ? AND is_read = 0 AND is_deleted = 0", (user["userId"],))
        else:
            ids = [n for n in (_desk_int(i) for i in (body.get("ids") or [])) if n]
            if not ids:
                return err("请选择要标记的消息")
            conn.execute(
                "UPDATE sys_message SET is_read = 1, read_at = datetime('now','localtime'), "
                "updated_at = datetime('now','localtime') "
                "WHERE receiver_id = ? AND id IN (%s)" % ",".join("?" * len(ids)),
                [user["userId"]] + ids)
        conn.commit()
        return ok(None, "已标记为已读")
    finally:
        conn.close()


def message_delete(user, mid):
    """删除消息：仅参与者可删除自己这一侧的记录（发件人删除不影响收件人）。"""
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT * FROM sys_message WHERE id = ? AND is_deleted = 0", (mid,)).fetchone()
        if not row or user["userId"] not in (row["receiver_id"], row["sender_id"]):
            return err("消息不存在或无权删除", 404)
        conn.execute(
            "UPDATE sys_message SET is_deleted = 1, updated_at = datetime('now','localtime') "
            "WHERE id = ?", (mid,))
        conn.commit()
        return ok(None, "已删除")
    finally:
        conn.close()


# ---------- 研发人员（新增时同步开通登录权限） ----------

# 机构名称常见尾部后缀：生成机构简称时依次去掉（按长度降序匹配）
INSTITUTION_SHORT_SUFFIXES = ("研发中心", "研究所", "研究院", "部门", "中心", "部", "室", "科")


def _institution_short_name(conn, institution_id):
    """取机构名称生成简称：去掉尾部常见后缀（如「研发中心」→「研发」）。
    无机构或机构不存在时返回空串，由调用方兜底。"""
    if not institution_id:
        return ""
    row = conn.execute(
        "SELECT name FROM rd_institution WHERE id = ? AND is_deleted = 0",
        (institution_id,),
    ).fetchone()
    name = (row["name"] or "").strip() if row else ""
    if not name:
        return ""
    for suf in INSTITUTION_SHORT_SUFFIXES:
        if name.endswith(suf) and len(name) > len(suf):
            return name[:-len(suf)]
    return name


def _org_short_name(conn, org_id):
    """取组织架构节点名称生成简称：去掉尾部常见后缀（如「财务部」→「财务」）。"""
    if not org_id:
        return ""
    row = conn.execute(
        "SELECT name FROM rd_org WHERE id = ? AND is_deleted = 0", (org_id,)
    ).fetchone()
    name = (row["name"] or "").strip() if row else ""
    if not name:
        return ""
    for suf in ("事业部", "研发中心", "管理处", "管理部", "中心", "部门", "部", "处", "室", "科"):
        if name.endswith(suf) and len(name) > len(suf):
            return name[:-len(suf)]
    return name


def _unique_username(conn, base):
    """生成不重复的登录用户名：base 被占用时追加 _2、_3 ……
    唯一性检查包含已软删除账号——sys_user.username 有唯一约束，软删除行仍占用用户名。"""
    candidate = base
    n = 2
    while conn.execute("SELECT id FROM sys_user WHERE username = ?",
                       (candidate,)).fetchone():
        candidate = f"{base}_{n}"
        n += 1
    return candidate


def has_external_contract(*sources):
    """外聘人员证明校验：附件分类或文件名命中「合同/协议」即视为已上传外聘合同/劳务协议。
    sources 可传 JSON 字符串或附件数组，允许多处合并判断（人员档案 + 薪资单附件）。"""
    for src in sources:
        items = _parse_json_field(src, []) if not isinstance(src, list) else src
        for a in items or []:
            if not isinstance(a, dict):
                continue
            text = "%s %s" % (a.get("category") or "", a.get("name") or "")
            if any(k in text for k in EXTERNAL_CONTRACT_KEYS):
                return True
    return False


def person_person_type(conn, person_id):
    """读取人员类型（内部员工/外聘人员），人员不存在时按内部员工处理。"""
    row = conn.execute(
        "SELECT person_type FROM rd_person WHERE id = ? AND is_deleted = 0", (person_id,)
    ).fetchone()
    return normalize_person_type(row["person_type"] if row else None)


def _checked_person_data(body, conn):
    """人员表单统一校验（新增/编辑共用），返回 (清洗后的数据, 错误信息)。

    规则（单表两类身份互斥）：
    - is_rd_person=1 研发人员：必须关联研发机构 institution_id；org_id 可选。
    - is_rd_person=0 辅助人员：不得关联研发机构（自动清空）；必须关联组织 org_id。
    - person_type 人员类型（内部员工/外聘人员，与身份正交）：缺省或非法值按内部员工处理；
      外聘人员须上传外聘合同/劳务协议等证明，工资薪金、社保、公积金在薪资台账中不得填报。
    - sys_user_id 不允许前端传入，账号绑定只由后端维护。
    """
    data = body_to_snake(body, FIELDS["rd_person"])
    data.pop("sys_user_id", None)
    for key in ("institution_id", "org_id", "project_id"):
        if key in data and str(data[key]).strip() in ("", "null", "undefined", "None"):
            data[key] = None
    if "person_type" in data:
        data["person_type"] = normalize_person_type(data.get("person_type"))
    if "is_rd_person" in data:
        v = data["is_rd_person"]
        data["is_rd_person"] = 1 if (v is True or str(v).strip() in ("1", "true", "是")) else 0
    # 附件清单统一存 JSON 字符串：前端传数组时在此序列化，空值归一化为 "[]"
    if "attachments" in data:
        atts = data["attachments"]
        if isinstance(atts, (list, dict)):
            data["attachments"] = json.dumps(atts, ensure_ascii=False)
        elif atts is None or str(atts).strip() == "":
            data["attachments"] = "[]"
        else:
            data["attachments"] = str(atts)
    existing = None
    rid = (body or {}).get("id") or data.get("id")
    if rid:
        row = conn.execute(
            "SELECT * FROM rd_person WHERE id = ? AND is_deleted = 0", (rid,)
        ).fetchone()
        if not row:
            return None, err("人员不存在", 404)
        existing = dict(row)
    merged = dict(existing or {})
    merged.update(data)
    is_rd = merged.get("is_rd_person", 1)
    if not is_rd:
        # 辅助人员切换身份时自动解除研发机构与项目关联，避免残留脏数据
        for key in ("institution_id", "project_id"):
            if merged.get(key):
                data[key] = None
                merged[key] = None
        if not merged.get("org_id"):
            return None, err("科研辅助人员必须选择所属组织")
    elif not merged.get("institution_id"):
        return None, err("研发人员必须选择所属研发机构")
    # 人员类型：外聘人员必须有外聘合同/劳务协议等证明，否则不得进入薪资与劳务费归集
    ptype = normalize_person_type(merged.get("person_type"))
    if "person_type" in data:
        data["person_type"] = ptype
    if ptype == PERSON_TYPE_EXTERNAL and not has_external_contract(merged.get("attachments")):
        return None, err("外聘人员须上传外聘合同/劳务协议等证明材料"
                         "（附件资料-外聘合同/劳务协议）")
    return data, None


def update_person(user, body):
    """编辑人员：先做类型与关联校验，再更新（账号绑定不允许改）。"""
    conn = get_conn()
    try:
        data, error = _checked_person_data(body, conn)
        if error:
            return error
        data.pop("id", None)
        if not data:
            return ok(None, "更新成功")
        # 编辑前记录旧附件，更新后清理被移除且无其他引用的文件
        old_row = conn.execute(
            "SELECT attachments FROM rd_person WHERE id = ? AND is_deleted = 0",
            (body.get("id"),),
        ).fetchone()
        old_urls = _urls_from_attachments(old_row["attachments"]) if old_row else []
        data["updated_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
        sets = ", ".join(f"{k} = ?" for k in data)
        conn.execute(f"UPDATE rd_person SET {sets} WHERE id = ?",
                     (*data.values(), body.get("id")))
        conn.commit()
        if "attachments" in data:
            new_urls = _urls_from_attachments(data["attachments"])
            removed = [u for u in old_urls if u not in new_urls]
            # 更新已提交，引用检查看到的是最新数据
            cleanup_unreferenced_files(conn, removed)
    finally:
        conn.close()
    return ok(None, "更新成功")


def create_person_with_account(user, body):
    """新增人员并同步开通基础 user 账号：
    - 研发人员：用户名 = 姓名_研发机构简称，可填报工时；
    - 科研辅助人员：用户名 = 姓名_组织简称，不得填报工时。
    初始密码统一 123456，重名自动加序号；账号 ID 回写 sys_user_id。"""
    conn = get_conn()
    try:
        data, error = _checked_person_data(body, conn)
        if error:
            return error
        name = (data.get("name") or "").strip()
        if not name:
            return err("人员姓名不能为空")
        eid = _caller_enterprise(conn, user)
        is_rd = data.get("is_rd_person", 1)
        short = (_institution_short_name(conn, data.get("institution_id")) if is_rd
                 else _org_short_name(conn, data.get("org_id")))
        base = f"{name}_{short}" if short else name
        username = _unique_username(conn, base)
        cols = ", ".join(data.keys())
        marks = ", ".join(["?"] * len(data))
        cur = conn.execute(
            f"INSERT INTO rd_person ({cols}) VALUES ({marks})", tuple(data.values())
        )
        pid = cur.lastrowid
        # 两类人员均开通基础 user 角色；工时权限由 person.is_rd_person + sys_user_id 双重控制
        cur = conn.execute(
            "INSERT INTO sys_user (username, password, real_name, role, enterprise_id, status) "
            "VALUES (?, ?, ?, ?, ?, 1)",
            (username, auth.hash_password("123456"), name, "user", eid),
        )
        uid = cur.lastrowid
        conn.execute("UPDATE rd_person SET sys_user_id = ? WHERE id = ?", (uid, pid))
        conn.commit()
    finally:
        conn.close()
    tip = "新增成功，已开通登录权限" if is_rd else "新增成功，已开通登录权限（辅助人员不可填报研发工时）"
    return ok({"id": pid, "username": username}, tip)


def _urls_from_attachments(raw):
    """从人员 attachments（JSON 字符串）中取出所有 url。"""
    if not raw:
        return []
    try:
        items = json.loads(raw) if isinstance(raw, str) else raw
    except (ValueError, TypeError):
        return []
    if not isinstance(items, list):
        return []
    return [a.get("url") for a in items if isinstance(a, dict) and a.get("url")]


def cleanup_unreferenced_files(conn, urls):
    """删除不再被引用的上传文件。

    安全策略：附件 url 可能被多处引用（人员档案、费用单据、企业富文本），
    仅当全库所有活动记录都不再引用时，才物理删除对应文件，避免误删他人资料。
    """
    from db import BASE_DIR
    urls = [u for u in set(urls or []) if u and u.startswith("/files/")]
    if not urls:
        return
    # 汇总所有活动记录仍引用的 url（文本片段匹配即可，url 形如 /files/日期/文件名）
    referenced = []
    for row in conn.execute("SELECT attachments FROM rd_person WHERE is_deleted = 0"):
        referenced.extend(_urls_from_attachments(row["attachments"]))
    for row in conn.execute("SELECT attachments FROM rd_project WHERE is_deleted = 0"):
        referenced.extend(_urls_from_attachments(row["attachments"]))
    for row in conn.execute("SELECT attachments FROM rd_achievement WHERE is_deleted = 0"):
        referenced.extend(_urls_from_attachments(row["attachments"]))
    for row in conn.execute("SELECT attachments FROM commissioned_contract WHERE is_deleted = 0"):
        referenced.extend(_urls_from_attachments(row["attachments"]))
    for row in conn.execute("SELECT attachment_url FROM rd_expense WHERE is_deleted = 0"):
        if row["attachment_url"]:
            referenced.append(row["attachment_url"])
    # 企业富文本字段内嵌图片
    rich_cols = ("introduction", "innovation", "main_business", "org_structure",
                 "rd_system", "innovation_achievement", "rd_institution")
    for row in conn.execute("SELECT * FROM enterprise WHERE is_deleted = 0"):
        for col in rich_cols:
            val = row[col] if col in row.keys() else None
            if val:
                referenced.append(str(val))
    blob = " | ".join(referenced)
    upload_dir = os.path.join(BASE_DIR, "data", "upload")
    for url in urls:
        if url in blob:
            continue  # 仍被引用，保留文件
        rel = url[len("/files/"):].replace("\\", "/")
        full = os.path.normpath(os.path.join(upload_dir, rel))
        # 防目录穿越：必须在 upload_dir 之内
        if not full.startswith(os.path.normpath(upload_dir) + os.sep):
            continue
        try:
            if os.path.isfile(full):
                os.remove(full)
        except OSError:
            pass  # 文件删除失败不影响业务主流程


def delete_person(user, pid):
    """删除人员，并按数据归属分别处理关联记录。

    原则：区分「多人共享实体」与「个人专属记录」——
      * 多人共享实体（项目、成果）只摘除该人的引用，不删实体本体：
        - rd_project.members：移除 personId = pid 的参与人项
        - rd_achievement_person：移除该人的完成人关联；历史单值 person_id
          若指向该人则顺延为剩余第一个完成人（成果、附件、项目-成果关联保留）
        这样删除一个人不会连带删掉整个项目或成果，其他人仍可继续使用。
      * 个人专属记录（完全属于该人，人不在了记录即无意义）才删除：
        - 软删（有 is_deleted）：工时 rd_work_hour、月度工时单 rd_timesheet_month、
          薪酬 rd_person_salary、人工分摊 rd_labor_allocation
        - 物理删（无 is_deleted）：审核记录 rd_timesheet_audit、
          月度快照 rd_timesheet_snapshot、每日考勤备注 rd_workhour_day_note
      * 人员本体软删、登录账号停用；人员自身附件若无人引用则物理删除。

    审核人/操作人字段（audit_by、operator_id、locked_by）存的是 sys_user_id，
    属于审计主体，不是该人的业务数据，予以保留。
    """
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT id, sys_user_id, attachments FROM rd_person WHERE id = ? AND is_deleted = 0",
            (pid,),
        ).fetchone()
        if not row:
            return err("人员不存在", 404)
        urls = _urls_from_attachments(row["attachments"])
        now = "datetime('now','localtime')"

        # 1) 多人共享实体：只摘除该人引用，不删实体、附件与项目-成果关联
        # 1a) 成果完成人：摘除该人关联；历史单值 person_id 顺延给剩余第一个完成人
        conn.execute("DELETE FROM rd_achievement_person WHERE person_id = ?", (pid,))
        conn.execute(
            f"UPDATE rd_achievement SET person_id = ("
            f"SELECT person_id FROM rd_achievement_person WHERE achievement_id = rd_achievement.id "
            f"ORDER BY id ASC LIMIT 1), updated_at = {now} "
            f"WHERE person_id = ? AND is_deleted = 0", (pid,),
        )
        # 1b) 项目参与人 members JSON 摘除该项（不动项目本体）
        proj_rows = conn.execute(
            "SELECT id, members FROM rd_project WHERE is_deleted = 0 AND members IS NOT NULL"
        ).fetchall()
        for pr in proj_rows:
            try:
                members = json.loads(pr["members"]) if isinstance(pr["members"], str) else pr["members"]
            except (ValueError, TypeError):
                continue
            if not isinstance(members, list):
                continue
            kept = [m for m in members
                    if not (isinstance(m, dict) and str(m.get("personId")) == str(pid))]
            if len(kept) != len(members):
                conn.execute(
                    f"UPDATE rd_project SET members = ?, updated_at = {now} WHERE id = ?",
                    (json.dumps(kept, ensure_ascii=False), pr["id"]),
                )

        # 2) 个人专属记录：软删有 is_deleted 的表
        for table in ("rd_work_hour", "rd_timesheet_month",
                      "rd_person_salary", "rd_labor_allocation"):
            conn.execute(
                f"UPDATE {table} SET is_deleted = 1, updated_at = {now} "
                f"WHERE person_id = ? AND is_deleted = 0", (pid,),
            )

        # 3) 个人专属记录：物理删无 is_deleted 的表
        for table in ("rd_timesheet_audit", "rd_timesheet_snapshot", "rd_workhour_day_note"):
            conn.execute(f"DELETE FROM {table} WHERE person_id = ?", (pid,))

        # 4) 人员本体与登录账号
        conn.execute(
            f"UPDATE rd_person SET is_deleted = 1, updated_at = {now} WHERE id = ?", (pid,),
        )
        if row["sys_user_id"]:
            conn.execute(
                f"UPDATE sys_user SET is_deleted = 1, updated_at = {now} WHERE id = ?",
                (row["sys_user_id"],),
            )
        conn.commit()
        # 人员已软删，其自身附件若未被其他地方引用则物理删除（成果附件不动）
        cleanup_unreferenced_files(conn, urls)
    finally:
        conn.close()
    return ok(None, "删除成功")


# ---------- 项目管理（全生命周期附件与参与人员） ----------

def _project_json_fields(data):
    """把项目的 members / attachments 数组字段归一化为 JSON 字符串。"""
    for key in ("members", "attachments"):
        if key in data:
            val = data[key]
            if isinstance(val, (list, dict)):
                data[key] = json.dumps(val, ensure_ascii=False)
            elif val is None or str(val).strip() == "":
                data[key] = "[]"
            else:
                data[key] = str(val)
    return data


# ---------- 项目 ⇄ 成果 多对多关联 ----------

def _parse_id_list(val):
    """把前端传来的关联 ID 规范化为去重后的正整数列表。"""
    if val is None or val == "":
        return []
    raw = val
    if isinstance(val, str):
        try:
            parsed = json.loads(val)
            raw = parsed if isinstance(parsed, list) else [val]
        except (ValueError, TypeError):
            raw = [val]
    elif not isinstance(val, (list, tuple)):
        raw = [val]
    out = []
    for item in raw:
        try:
            n = int(item)
        except (ValueError, TypeError):
            continue
        if n > 0 and n not in out:
            out.append(n)
    return out


def _achievement_person_ids(body):
    """取成果完成人 ID 列表；新前端传 personIds，旧客户端单值 personId 仍兼容。"""
    ids = body.get("personIds")
    if ids is None:
        pid = body.get("personId")
        ids = [pid] if pid else []
    return ids


def sync_achievement_person_links(conn, aid, ids):
    """同步成果完成人多对多关联，并把第一个完成人回写历史单值 person_id 列。"""
    table = "rd_achievement_person"
    wanted = _parse_id_list(ids)
    if wanted:
        marks = ", ".join("?" * len(wanted))
        valid = {r["id"] for r in conn.execute(
            f"SELECT id FROM rd_person WHERE id IN ({marks}) AND is_deleted = 0", wanted).fetchall()}
        wanted = [x for x in wanted if x in valid]
    current_order = [r["person_id"] for r in conn.execute(
        f"SELECT person_id FROM {table} WHERE achievement_id = ? ORDER BY id ASC", (aid,)).fetchall()]
    # 有变化时整组重建，保证列表/详情中的完成人顺序与提交顺序一致
    if current_order != wanted:
        conn.execute(f"DELETE FROM {table} WHERE achievement_id = ?", (aid,))
        for pid in wanted:
            conn.execute(
                f"INSERT OR IGNORE INTO {table} (achievement_id, person_id) VALUES (?, ?)",
                (aid, pid),
            )
    conn.execute("UPDATE rd_achievement SET person_id = ? WHERE id = ?",
                 (wanted[0] if wanted else None, aid))
    return wanted


def sync_project_achievement_links(conn, entity, rid, ids):
    """同步多对多关联。entity=project 时 ids 为成果ID；entity=achievement 时 ids 为项目ID。"""
    table = "rd_project_achievement"
    if entity == "project":
        owner_col, linked_col, target = "project_id", "achievement_id", "rd_achievement"
    else:
        owner_col, linked_col, target = "achievement_id", "project_id", "rd_project"
    wanted = _parse_id_list(ids)
    if wanted:
        marks = ", ".join("?" * len(wanted))
        valid = {r["id"] for r in conn.execute(
            f"SELECT id FROM {target} WHERE id IN ({marks}) AND is_deleted = 0", wanted).fetchall()}
        wanted = [x for x in wanted if x in valid]
    current = {r[linked_col] for r in conn.execute(
        f"SELECT {linked_col} FROM {table} WHERE {owner_col} = ?", (rid,)).fetchall()}
    for linked_id in sorted(current - set(wanted)):
        conn.execute(f"DELETE FROM {table} WHERE {owner_col} = ? AND {linked_col} = ?",
                     (rid, linked_id))
    for linked_id in sorted(set(wanted) - current):
        conn.execute(f"INSERT OR IGNORE INTO {table} ({owner_col}, {linked_col}) VALUES (?, ?)",
                     (rid, linked_id))
    # 兼容历史字段：成果的 project_id 回写第一个关联项目，便于旧查询/统计继续使用
    if entity == "achievement":
        conn.execute("UPDATE rd_achievement SET project_id = ? WHERE id = ?",
                     (wanted[0] if wanted else None, rid))
    return wanted


def linked_ids(conn, entity, rid):
    """取项目关联的全部成果ID，或成果关联的全部项目ID。"""
    if entity == "project":
        owner_col, linked_col = "project_id", "achievement_id"
    else:
        owner_col, linked_col = "achievement_id", "project_id"
    return [r[linked_col] for r in conn.execute(
        f"SELECT {linked_col} FROM rd_project_achievement "
        f"WHERE {owner_col} = ? ORDER BY id ASC", (rid,)).fetchall()]


def attach_link_ids(records, entity):
    """为项目/成果记录附加关联 ID 数组，供列表展示与编辑回显。"""
    if not records:
        return records
    if entity == "project":
        owner_col, linked_col, key = "project_id", "achievement_id", "achievementIds"
    else:
        owner_col, linked_col, key = "achievement_id", "project_id", "projectIds"
    ids = [r["id"] for r in records]
    marks = ",".join("?" * len(ids))
    conn = get_conn()
    try:
        rows = conn.execute(
            f"SELECT {owner_col} AS owner, {linked_col} AS linked FROM rd_project_achievement "
            f"WHERE {owner_col} IN ({marks}) ORDER BY id ASC", ids).fetchall()
        prows = []
        if entity == "achievement":
            prows = conn.execute(
                f"SELECT achievement_id AS owner, person_id AS linked FROM rd_achievement_person "
                f"WHERE achievement_id IN ({marks}) ORDER BY id ASC", ids).fetchall()
    finally:
        conn.close()
    mapping = {}
    for r in rows:
        mapping.setdefault(r["owner"], []).append(r["linked"])
    for rec in records:
        rec[key] = mapping.get(rec["id"], [])
    if entity == "achievement":
        # 成果完成人：关联表为准；历史单值 person_id 作为兜底，保证老数据回显不丢失
        person_map = {}
        for r in prows:
            person_map.setdefault(r["owner"], []).append(r["linked"])
        for rec in records:
            person_ids = person_map.get(rec["id"])
            if not person_ids and rec.get("personId"):
                person_ids = [rec["personId"]]
            rec["personIds"] = person_ids or []
    return records


def project_detail(pid):
    rec = get_record("rd_project", pid)
    return attach_link_ids([rec], "project")[0] if rec else None


def achievement_detail(aid):
    rec = get_record("rd_achievement", aid)
    return attach_link_ids([rec], "achievement")[0] if rec else None


def create_project(body):
    """新增项目：参与人员、分组附件统一存 JSON 字符串。"""
    conn = get_conn()
    try:
        data = body_to_snake(body, FIELDS["rd_project"])
        if not (data.get("project_name") or "").strip():
            return err("项目名称不能为空")
        _project_json_fields(data)
        cols = ", ".join(data.keys())
        marks = ", ".join(["?"] * len(data))
        cur = conn.execute(
            f"INSERT INTO rd_project ({cols}) VALUES ({marks})", tuple(data.values())
        )
        pid = cur.lastrowid
        sync_project_achievement_links(conn, "project", pid, body.get("achievementIds"))
        conn.commit()
    finally:
        conn.close()
    return ok(pid, "创建成功")


def update_project(body):
    """编辑项目：记录旧附件，更新后物理清理被移除且无引用的文件。"""
    rid = (body or {}).get("id")
    if not rid:
        return err("缺少ID")
    conn = get_conn()
    try:
        old_row = conn.execute(
            "SELECT attachments FROM rd_project WHERE id = ? AND is_deleted = 0", (rid,)
        ).fetchone()
        old_urls = _urls_from_attachments(old_row["attachments"]) if old_row else []
        data = body_to_snake(body, FIELDS["rd_project"])
        data.pop("id", None)
        _project_json_fields(data)
        # 即使只提交关联变更（无其它字段），也要同步关联表
        link_only = "achievementIds" in body
        if link_only:
            sync_project_achievement_links(conn, "project", rid, body.get("achievementIds"))
        if not data:
            conn.commit()
            return ok(None, "更新成功")
        data["updated_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
        sets = ", ".join(f"{k} = ?" for k in data)
        conn.execute(f"UPDATE rd_project SET {sets} WHERE id = ?", (*data.values(), rid))
        conn.commit()
        if "attachments" in data:
            new_urls = _urls_from_attachments(data["attachments"])
            removed = [u for u in old_urls if u not in new_urls]
            cleanup_unreferenced_files(conn, removed)
    finally:
        conn.close()
    return ok(None, "更新成功")


def delete_project(pid):
    """软删除项目，并物理清理其不再被任何活动记录引用的附件。"""
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT attachments FROM rd_project WHERE id = ? AND is_deleted = 0", (pid,)
        ).fetchone()
        if not row:
            return err("项目不存在", 404)
        urls = _urls_from_attachments(row["attachments"])
        conn.execute(
            "UPDATE rd_project SET is_deleted = 1, updated_at = datetime('now','localtime') "
            "WHERE id = ?", (pid,),
        )
        conn.execute("DELETE FROM rd_project_achievement WHERE project_id = ?", (pid,))
        conn.commit()
        cleanup_unreferenced_files(conn, urls)
    finally:
        conn.close()
    return ok(None, "删除成功")


# ---------- 成果管理 ----------

def create_achievement(body):
    """新增成果：附件清单按 JSON 字符串存储，完成人写入多对多关联表。"""
    conn = get_conn()
    try:
        data = body_to_snake(body, FIELDS["rd_achievement"])
        if not (data.get("achievement_name") or "").strip():
            return err("成果名称不能为空")
        _project_json_fields(data)  # 复用：将 attachments 归一化为 JSON 字符串
        cols = ", ".join(data.keys())
        marks = ", ".join(["?"] * len(data))
        cur = conn.execute(
            f"INSERT INTO rd_achievement ({cols}) VALUES ({marks})", tuple(data.values())
        )
        aid = cur.lastrowid
        sync_project_achievement_links(conn, "achievement", aid, body.get("projectIds"))
        sync_achievement_person_links(conn, aid, _achievement_person_ids(body))
        conn.commit()
    finally:
        conn.close()
    return ok(aid, "创建成功")


def update_achievement(body):
    """编辑成果：更新后清理被移除且无其他引用的附件文件。"""
    rid = (body or {}).get("id")
    if not rid:
        return err("缺少ID")
    conn = get_conn()
    try:
        old_row = conn.execute(
            "SELECT attachments FROM rd_achievement WHERE id = ? AND is_deleted = 0", (rid,)
        ).fetchone()
        old_urls = _urls_from_attachments(old_row["attachments"]) if old_row else []
        data = body_to_snake(body, FIELDS["rd_achievement"])
        data.pop("id", None)
        _project_json_fields(data)
        # 即使只提交关联变更（无其它字段），也要同步关联表
        link_only = "projectIds" in body
        if link_only:
            sync_project_achievement_links(conn, "achievement", rid, body.get("projectIds"))
        person_sync = "personIds" in body or "personId" in body
        if person_sync:
            sync_achievement_person_links(conn, rid, _achievement_person_ids(body))
        if not data:
            conn.commit()
            return ok(None, "更新成功")
        data["updated_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
        sets = ", ".join(f"{k} = ?" for k in data)
        conn.execute(f"UPDATE rd_achievement SET {sets} WHERE id = ?", (*data.values(), rid))
        conn.commit()
        if "attachments" in data:
            new_urls = _urls_from_attachments(data["attachments"])
            removed = [u for u in old_urls if u not in new_urls]
            cleanup_unreferenced_files(conn, removed)
    finally:
        conn.close()
    return ok(None, "更新成功")


def delete_achievement(aid):
    """软删除成果并物理清理不再引用的附件。"""
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT attachments FROM rd_achievement WHERE id = ? AND is_deleted = 0", (aid,)
        ).fetchone()
        if not row:
            return err("成果不存在", 404)
        urls = _urls_from_attachments(row["attachments"])
        conn.execute(
            "UPDATE rd_achievement SET is_deleted = 1, updated_at = datetime('now','localtime') "
            "WHERE id = ?", (aid,),
        )
        conn.execute("DELETE FROM rd_project_achievement WHERE achievement_id = ?", (aid,))
        conn.execute("DELETE FROM rd_achievement_person WHERE achievement_id = ?", (aid,))
        conn.commit()
        cleanup_unreferenced_files(conn, urls)
    finally:
        conn.close()
    return ok(None, "删除成功")


# ---------- 委外研发合同（附件：合同电子版 / 科技部门合同登记证 / 其他资料） ----------

# 科技部门合同登记证因登记存在滞后性，与其他资料一样为选填；仅合同电子版必填
COMMISSIONED_REQUIRED_ATTACHMENTS = ("合同电子版",)


def _normalize_commissioned_attachments(data):
    """把委外合同的 attachments 数组归一化为 JSON 字符串，并校验必填分类。
    必填：合同电子版至少一份（新增/编辑均要求）；登记证及其他资料选填。"""
    raw = data.get("attachments")
    if isinstance(raw, str):
        try:
            items = json.loads(raw)
        except (ValueError, TypeError):
            items = []
    elif isinstance(raw, list):
        items = raw
    else:
        items = []
    items = [a for a in (items or []) if isinstance(a, dict) and a.get("url")]
    data["attachments"] = json.dumps(items, ensure_ascii=False)
    cats = {a.get("category") for a in items}
    missing = [c for c in COMMISSIONED_REQUIRED_ATTACHMENTS if c not in cats]
    return missing


def create_commissioned(body):
    """新增委外合同：合同电子版必须上传；登记证及其他资料选填。"""
    conn = get_conn()
    try:
        data = body_to_snake(body, FIELDS["commissioned_contract"])
        if not (data.get("contract_name") or "").strip():
            return err("合同名称不能为空")
        missing = _normalize_commissioned_attachments(data)
        if missing:
            return err("请上传：" + "、".join(missing))
        cols = ", ".join(data.keys())
        marks = ", ".join(["?"] * len(data))
        cur = conn.execute(
            f"INSERT INTO commissioned_contract ({cols}) VALUES ({marks})", tuple(data.values())
        )
        cid = cur.lastrowid
        conn.commit()
        return ok(cid, "创建成功")
    finally:
        conn.close()


def update_commissioned(body):
    """编辑委外合同：更新后清理被移除且无其他引用的附件；合同电子版仍须保留。"""
    rid = (body or {}).get("id")
    if not rid:
        return err("缺少ID")
    conn = get_conn()
    try:
        old_row = conn.execute(
            "SELECT attachments, contract_name FROM commissioned_contract WHERE id = ? AND is_deleted = 0",
            (rid,),
        ).fetchone()
        if not old_row:
            return err("合同不存在", 404)
        old_urls = _urls_from_attachments(old_row["attachments"])
        data = body_to_snake(body, FIELDS["commissioned_contract"])
        data.pop("id", None)
        missing = _normalize_commissioned_attachments(data)
        if missing:
            return err("请上传：" + "、".join(missing))
        if not (data.get("contract_name") or "").strip():
            return err("合同名称不能为空")
        data["updated_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
        sets = ", ".join(f"{k} = ?" for k in data)
        conn.execute(f"UPDATE commissioned_contract SET {sets} WHERE id = ?", (*data.values(), rid))
        conn.commit()
        new_urls = _urls_from_attachments(data["attachments"])
        removed = [u for u in old_urls if u not in new_urls]
        cleanup_unreferenced_files(conn, removed)
        return ok(None, "更新成功")
    finally:
        conn.close()


def delete_commissioned(cid):
    """软删除委外合同并物理清理不再引用的附件。"""
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT attachments FROM commissioned_contract WHERE id = ? AND is_deleted = 0", (cid,)
        ).fetchone()
        if not row:
            return err("合同不存在", 404)
        urls = _urls_from_attachments(row["attachments"])
        conn.execute(
            "UPDATE commissioned_contract SET is_deleted = 1, updated_at = datetime('now','localtime') "
            "WHERE id = ?", (cid,),
        )
        conn.commit()
        cleanup_unreferenced_files(conn, urls)
        return ok(None, "删除成功")
    finally:
        conn.close()


# ---------- 人员（登录用户）管理 ----------

def _caller_enterprise(conn, user):
    """以数据库中的企业归属为准，避免 token 快照过期。"""
    row = conn.execute("SELECT enterprise_id FROM sys_user WHERE id = ?",
                       (user["userId"],)).fetchone()
    return row["enterprise_id"] if row else user.get("enterpriseId")


def user_list(user, query=None):
    """登录用户列表。账号表本身无人事属性，通过 rd_person.sys_user_id 关联带出
    人员类型 / 研发机构 / 所属组织，并支持按这些属性及关键字、角色、状态筛选。"""
    conn = get_conn()
    eid = _caller_enterprise(conn, user)
    conds = ["u.is_deleted = 0", "u.enterprise_id IS ?"]
    params = [eid]
    query = query or {}
    q = lambda k: (query.get(k, [""])[0] or "").strip()
    if q("keyword"):
        conds.append("(u.username LIKE ? OR u.real_name LIKE ?)")
        kw = f"%{q('keyword')}%"
        params.extend([kw, kw])
    if q("role"):
        conds.append("u.role = ?")
        params.append(q("role"))
    if q("status") != "":
        conds.append("u.status = ?")
        try:
            params.append(int(q("status")))
        except (TypeError, ValueError):
            params.append(q("status"))
    if q("isRdPerson") != "":
        conds.append("rp.is_rd_person = ?")
        try:
            params.append(int(q("isRdPerson")))
        except (TypeError, ValueError):
            params.append(q("isRdPerson"))
    # 研发机构 / 所属组织：按节点及其所有子孙筛选，节点不在本企业树中时返回空
    for key, table, col in (
        ("institutionId", "rd_institution", "rp.institution_id"),
        ("orgId", "rd_org", "rp.org_id"),
    ):
        if q(key):
            try:
                root = int(q(key))
            except (TypeError, ValueError):
                return ok([])
            ids = _descendant_ids(table, eid, root)
            if not ids:
                return ok([])
            conds.append(f"{col} IN (%s)" % ",".join("?" * len(ids)))
            params.extend(ids)
    # 一个账号理论上对应一条人员档案；用子查询取最早一条，避免历史重复数据导致行膨胀
    rows = conn.execute(
        "SELECT u.id, u.username, u.real_name, u.role, u.enterprise_id, u.status, u.created_at, "
        "u.audit_institution_id, u.audit_org_id, "
        "rp.is_rd_person, rp.institution_id, rp.org_id, rp.name AS person_name "
        "FROM sys_user u "
        "LEFT JOIN rd_person rp ON rp.id = ("
        "  SELECT p.id FROM rd_person p WHERE p.sys_user_id = u.id AND p.is_deleted = 0 "
        "  ORDER BY p.id LIMIT 1"
        ") "
        "WHERE " + " AND ".join(conds) + " ORDER BY u.id ASC",
        params,
    ).fetchall()
    conn.close()
    return ok([row_to_dict(r) for r in rows])


def user_create(user, body):
    username = (body.get("username") or "").strip()
    password = body.get("password") or ""
    real_name = (body.get("realName") or "").strip()
    role = body.get("role") or "user"
    if not username or not password:
        return err("用户名和密码不能为空")
    if role not in ROLES:
        return err("角色不合法")
    conn = get_conn()
    eid = _caller_enterprise(conn, user)
    # 用户名全局唯一：sys_user.username 唯一约束包含已软删除账号，检查时不能过滤 is_deleted
    if conn.execute("SELECT id FROM sys_user WHERE username = ?",
                    (username,)).fetchone():
        conn.close()
        return err("用户名已存在")
    audit_inst = body.get("auditInstitutionId") or None
    audit_org = body.get("auditOrgId") or None
    cur = conn.execute(
        "INSERT INTO sys_user (username, password, real_name, role, enterprise_id, status, "
        "audit_institution_id, audit_org_id) VALUES (?, ?, ?, ?, ?, 1, ?, ?)",
        (username, auth.hash_password(password), real_name or username, role, eid,
         audit_inst, audit_org),
    )
    uid = cur.lastrowid
    conn.commit()
    conn.close()
    return ok(uid, "新增成功")


def user_update(user, body):
    """编辑姓名、角色、启用状态、用户名。
    - 本人可修改自己的用户名（需验证原密码）与姓名；非管理员改自己时不能改角色/状态；
    - 系统管理员可修改本企业任何人的用户名、姓名、角色、状态；
    - 非管理员修改他人信息一律拒绝；
    - 不允许把自己降级或停用。"""
    uid = body.get("id")
    if not uid:
        return err("缺少用户ID")
    conn = get_conn()
    eid = _caller_enterprise(conn, user)
    target = conn.execute(
        "SELECT * FROM sys_user WHERE id = ? AND is_deleted = 0 AND enterprise_id IS ?",
        (uid, eid),
    ).fetchone()
    if not target:
        conn.close()
        return err("用户不存在", 404)
    # 调用者权限判断：管理员或本人，否则拒绝
    caller = conn.execute("SELECT role FROM sys_user WHERE id = ?",
                          (user["userId"],)).fetchone()
    caller_role = caller["role"] if caller else user.get("role", "user")
    is_admin = caller_role == "admin"
    is_self = int(uid) == user["userId"]
    if not is_admin and not is_self:
        conn.close()
        return err("仅本人或系统管理员可修改该用户", 403)

    # 用户名修改：本人需验证原密码；用户名全局唯一（含软删除账号占用）
    username = (body.get("username") or target["username"]).strip()
    if not username:
        conn.close()
        return err("用户名不能为空")
    if username != target["username"]:
        if is_self:
            old_password = body.get("oldPassword") or ""
            if not auth.verify_password(old_password, target["password"]):
                conn.close()
                return err("原密码错误")
        if conn.execute("SELECT id FROM sys_user WHERE username = ?",
                        (username,)).fetchone():
            conn.close()
            return err("用户名已存在")

    role = body.get("role", target["role"])
    status = body.get("status", target["status"])
    real_name = body.get("realName", target["real_name"])
    # 非管理员改自己：角色与状态保持原值，不允许自我变更
    if is_self and not is_admin:
        role = target["role"]
        status = target["status"]
    # 降级/停用校验仅对管理员账号生效：防止管理员把自己降级或停用导致系统失去管理入口
    if is_self and target["role"] == "admin":
        if role != "admin":
            conn.close()
            return err("不能取消自己的管理员角色")
        if int(status) == 0:
            conn.close()
            return err("不能停用自己")
    if role not in ROLES:
        conn.close()
        return err("角色不合法")
    # 审核管辖范围：仅管理员可为账号设置；非管理员改自己时不改管辖范围
    if is_admin:
        audit_inst = body.get("auditInstitutionId") or None
        audit_org = body.get("auditOrgId") or None
    else:
        audit_inst = target["audit_institution_id"]
        audit_org = target["audit_org_id"]
    conn.execute(
        "UPDATE sys_user SET real_name = ?, role = ?, status = ?, username = ?, "
        "audit_institution_id = ?, audit_org_id = ?, "
        "updated_at = datetime('now','localtime') WHERE id = ?",
        (real_name, role, int(status), username, audit_inst, audit_org, uid),
    )
    conn.commit()
    conn.close()
    return ok(None, "更新成功")


def user_delete(user, target_id):
    """软删除本企业用户，禁止删除自己，且至少保留一名管理员。"""
    conn = get_conn()
    eid = _caller_enterprise(conn, user)
    target = conn.execute(
        "SELECT * FROM sys_user WHERE id = ? AND is_deleted = 0 AND enterprise_id IS ?",
        (target_id, eid),
    ).fetchone()
    if not target:
        conn.close()
        return err("用户不存在", 404)
    if int(target_id) == user["userId"]:
        conn.close()
        return err("不能删除自己")
    if target["role"] == "admin":
        admins = conn.execute(
            "SELECT COUNT(*) AS c FROM sys_user WHERE is_deleted = 0 AND enterprise_id IS ? "
            "AND role = 'admin' AND status = 1", (eid,)
        ).fetchone()["c"]
        if admins <= 1:
            conn.close()
            return err("至少保留一名启用状态的管理员")
    conn.execute("UPDATE sys_user SET is_deleted = 1 WHERE id = ?", (target_id,))
    conn.commit()
    conn.close()
    return ok(None, "删除成功")


def user_password(user, body):
    """修改密码：改他人密码需自己是管理员；改自己密码需提供旧密码。"""
    uid = body.get("id") or user["userId"]
    new_password = body.get("newPassword") or ""
    if not new_password:
        return err("新密码不能为空")
    conn = get_conn()
    eid = _caller_enterprise(conn, user)
    target = conn.execute(
        "SELECT * FROM sys_user WHERE id = ? AND is_deleted = 0 AND enterprise_id IS ?",
        (uid, eid),
    ).fetchone()
    if not target:
        conn.close()
        return err("用户不存在", 404)
    if int(uid) == user["userId"]:
        old_password = body.get("oldPassword") or ""
        if not auth.verify_password(old_password, target["password"]):
            conn.close()
            return err("原密码错误")
    else:
        caller = conn.execute("SELECT role FROM sys_user WHERE id = ?",
                              (user["userId"],)).fetchone()
        if not caller or caller["role"] != "admin":
            conn.close()
            return err("仅管理员可重置他人密码")
    conn.execute("UPDATE sys_user SET password = ? WHERE id = ?",
                 (auth.hash_password(new_password), uid))
    conn.commit()
    conn.close()
    return ok(None, "密码修改成功")


# ---------- 组织类型字典 ----------

def ensure_org_type(org_type):
    """机构/组织保存时自动登记自定义组织类型到字典。
    用户在下拉框 allow-create 输入的新类型，随机构/组织一起保存；
    这里按 dict_label 去重后追加，使其立即出现在所有人的下拉选项中。
    不覆盖已有项；空值直接忽略。返回 True 表示新增了字典项。"""
    label = (org_type or "").strip()
    if not label:
        return False
    conn = get_conn()
    try:
        exists = conn.execute(
            "SELECT id FROM sys_dict WHERE dict_type = 'org_type' AND dict_label = ?",
            (label,),
        ).fetchone()
        if exists:
            return False
        max_order = conn.execute(
            "SELECT COALESCE(MAX(sort_order), 0) AS m FROM sys_dict WHERE dict_type = 'org_type'"
        ).fetchone()["m"]
        conn.execute(
            "INSERT INTO sys_dict (dict_type, dict_label, dict_value, sort_order) "
            "VALUES ('org_type', ?, ?, ?)",
            (label, label, max_order + 1),
        )
        conn.commit()
        return True
    finally:
        conn.close()


def org_type_options():
    """返回组织类型下拉选项（label/value 均为中文名，按 sort_order 排序）。"""
    conn = get_conn()
    rows = conn.execute(
        "SELECT dict_label, dict_value FROM sys_dict "
        "WHERE dict_type = 'org_type' AND is_deleted = 0 ORDER BY sort_order ASC, id ASC"
    ).fetchall()
    conn.close()
    return [{"label": r["dict_label"], "value": r["dict_value"] or r["dict_label"]} for r in rows]


# ---------- 研发机构 ----------

def current_enterprise(user):
    """获取当前登录用户绑定的企业；未绑定或不存在时自动建一条并回写绑定。
    企业 ID 以数据库 sys_user 表为准（token 中的快照可能已过期）。"""
    conn = get_conn()
    urow = conn.execute("SELECT enterprise_id, username FROM sys_user WHERE id = ?",
                        (user["userId"],)).fetchone()
    eid = urow["enterprise_id"] if urow else user.get("enterpriseId")
    row = None
    if eid:
        row = conn.execute(
            "SELECT * FROM enterprise WHERE id = ? AND is_deleted = 0", (eid,)
        ).fetchone()
    if row is None:
        name = ((urow["username"] if urow else None) or user.get("username") or "企业") + "的企业"
        cur = conn.execute("INSERT INTO enterprise (name) VALUES (?)", (name,))
        new_id = cur.lastrowid
        conn.execute("UPDATE sys_user SET enterprise_id = ? WHERE id = ?",
                     (new_id, user["userId"]))
        conn.commit()
        row = conn.execute("SELECT * FROM enterprise WHERE id = ?", (new_id,)).fetchone()
    conn.close()
    return row_to_dict(row)


def _build_tree(table, enterprise_id):
    """按 parent_id 组装多级树（通用，用于 rd_institution / rd_org）；enterprise_id 为 0 时返回全部。"""
    conn = get_conn()
    params = []
    where = "is_deleted = 0"
    if enterprise_id:
        where += " AND enterprise_id = ?"
        params.append(enterprise_id)
    rows = conn.execute(
        f"SELECT * FROM {table} WHERE {where} ORDER BY sort_order ASC, id ASC",
        params,
    ).fetchall()
    conn.close()
    nodes = {}
    for r in rows:
        d = row_to_dict(r)
        d["children"] = []
        d["label"] = d.get("name") or ""
        nodes[d["id"]] = d
    roots = []
    for d in nodes.values():
        parent = nodes.get(d.get("parentId") or 0)
        if parent:
            parent["children"].append(d)
        else:
            roots.append(d)
    return {"tree": roots, "total": len(rows)}


def institution_tree(enterprise_id):
    """按 parent_id 组装多级研发机构树；enterprise_id 为 0 时返回全部。"""
    return _build_tree("rd_institution", enterprise_id)


def org_tree(enterprise_id):
    """按 parent_id 组装多级企业组织架构树；enterprise_id 为 0 时返回全部。"""
    return _build_tree("rd_org", enterprise_id)


def institution_persons(enterprise_id, institution_id):
    """查询指定机构及其所有下属机构关联的研发人员，返回总数与名单。"""
    conn = get_conn()
    where = "is_deleted = 0"
    params = []
    if enterprise_id:
        where += " AND enterprise_id = ?"
        params.append(enterprise_id)
    rows = conn.execute(
        f"SELECT id, parent_id FROM rd_institution WHERE {where}", params
    ).fetchall()
    # 构建 parent_id -> 子机构 id 列表映射
    children_map = {}
    for r in rows:
        children_map.setdefault(r["parent_id"] or 0, []).append(r["id"])
    # 递归收集目标机构及其所有子孙机构 id
    target_ids = []
    stack = [institution_id]
    while stack:
        cur = stack.pop()
        target_ids.append(cur)
        stack.extend(children_map.get(cur, []))
    placeholders = ",".join("?" * len(target_ids))
    prows = conn.execute(
        f"SELECT id, name, employee_id, dept, position, phone FROM rd_person "
        f"WHERE is_deleted = 0 AND is_rd_person = 1 AND institution_id IN ({placeholders}) "
        f"ORDER BY id ASC",
        target_ids,
    ).fetchall()
    conn.close()
    persons = [row_to_dict(r) for r in prows]
    return {"total": len(persons), "persons": persons}


def institution_options(enterprise_id):
    """供项目/人员表单级联选择：扁平列表 + 带层级路径的 label。"""
    tree = institution_tree(enterprise_id)["tree"]
    options = []

    def walk(items, path):
        for it in items:
            full = path + [it["name"]]
            options.append({
                "id": it["id"],
                "value": it["id"],
                "label": " / ".join(full),
                "levelNo": it.get("levelNo"),
                "name": it["name"],
            })
            walk(it.get("children") or [], full)

    walk(tree, [])
    return {"options": options}


def org_options(enterprise_id):
    """供人员表单级联选择组织架构：扁平列表 + 带层级路径的 label。"""
    tree = org_tree(enterprise_id)["tree"]
    options = []

    def walk(items, path):
        for it in items:
            full = path + [it["name"]]
            options.append({
                "id": it["id"], "value": it["id"], "label": " / ".join(full),
                "levelNo": it.get("levelNo"), "name": it["name"],
            })
            walk(it.get("children") or [], full)

    walk(tree, [])
    return {"options": options}


def _descendant_ids(table, enterprise_id, root_id):
    """取某节点及其所有子孙 id；节点不在本企业树中时返回空列表（防越权跨企业查询）。"""
    conn = get_conn()
    params = []
    where = "is_deleted = 0"
    if enterprise_id:
        where += " AND enterprise_id = ?"
        params.append(enterprise_id)
    rows = conn.execute(
        f"SELECT id, parent_id FROM {table} WHERE {where}", params
    ).fetchall()
    conn.close()
    children_map = {}
    all_ids = set()
    for r in rows:
        all_ids.add(r["id"])
        children_map.setdefault(r["parent_id"] or 0, []).append(r["id"])
    if root_id not in all_ids:
        return []
    found = []
    stack = [root_id]
    while stack:
        cur = stack.pop()
        found.append(cur)
        stack.extend(children_map.get(cur, []))
    return found


def org_persons(enterprise_id, org_id):
    """组织架构详情：按 org_id（含下属组织）返回两类人员，按人员身份分组。
    辅助人员不返回薪酬字段，避免进入费用口径。"""
    if not org_id:
        return {"rdPersons": [], "supportPersons": [], "total": 0}
    ids = _descendant_ids("rd_org", enterprise_id, org_id)
    if not ids:
        return {"rdPersons": [], "supportPersons": [], "total": 0}
    placeholders = ",".join("?" * len(ids))
    conn = get_conn()
    rows = conn.execute(
        f"SELECT id, name, employee_id, dept, position, phone, is_rd_person FROM rd_person "
        f"WHERE is_deleted = 0 AND org_id IN ({placeholders}) "
        f"ORDER BY is_rd_person DESC, id ASC",
        ids,
    ).fetchall()
    conn.close()
    rd, support = [], []
    for r in rows:
        item = row_to_dict(r)
        (rd if r["is_rd_person"] else support).append(item)
    return {"rdPersons": rd, "supportPersons": support, "total": len(rows)}


def person_options(enterprise_id):
    """工时填报人员下拉：仅本企业的研发人员（最小字段），
    辅助人员即使有 user 账号也不会出现在工时口径中。"""
    conn = get_conn()
    inst_ids = [r["id"] for r in conn.execute(
        "SELECT id FROM rd_institution WHERE is_deleted = 0 AND enterprise_id IS ?",
        (enterprise_id,),
    ).fetchall()]
    conn.close()
    if not inst_ids:
        return {"options": []}
    placeholders = ",".join("?" * len(inst_ids))
    conn = get_conn()
    rows = conn.execute(
        f"SELECT id, name FROM rd_person WHERE is_deleted = 0 AND is_rd_person = 1 "
        f"AND institution_id IN ({placeholders}) ORDER BY name ASC",
        inst_ids,
    ).fetchall()
    conn.close()
    return {"options": [row_to_dict(r) for r in rows]}


def workhour_options(enterprise_id):
    """工时填报页下拉数据：仅需工时模块查看权即可读取本企业的项目与研发人员。
    研发人员口径与 person_options 一致，辅助人员不会出现在下拉中。
    项目附带类型、人员附带研发机构完整路径，避免重名难以区分。"""
    conn = get_conn()
    projects = conn.execute(
        "SELECT id, project_code, project_name, project_type, status, start_date, end_date FROM rd_project "
        "WHERE is_deleted = 0 AND enterprise_id IS ? ORDER BY id DESC",
        (enterprise_id,),
    ).fetchall()
    inst_rows = conn.execute(
        "SELECT id, parent_id, name FROM rd_institution "
        "WHERE is_deleted = 0 AND enterprise_id IS ?",
        (enterprise_id,),
    ).fetchall()
    org_rows = conn.execute(
        "SELECT id, parent_id, name FROM rd_org "
        "WHERE is_deleted = 0 AND enterprise_id IS ?",
        (enterprise_id,),
    ).fetchall()
    inst_map = {r["id"]: r for r in inst_rows}
    org_map = {r["id"]: r for r in org_rows}

    def node_path(node_map, nid):
        """沿 parent_id 向上拼接完整路径，如「研究院 / 一所」。"""
        parts, seen, cur = [], set(), nid
        while cur and cur in node_map and cur not in seen:
            seen.add(cur)
            parts.append(node_map[cur]["name"])
            cur = node_map[cur]["parent_id"]
        return " / ".join(reversed(parts)) if parts else ""

    def inst_path(iid):
        return node_path(inst_map, iid)

    inst_ids = list(inst_map.keys())
    persons = []
    if inst_ids:
        placeholders = ",".join("?" * len(inst_ids))
        persons = conn.execute(
            f"SELECT id, name, institution_id, dept, org_id, person_type, attachments "
            f"FROM rd_person WHERE is_deleted = 0 "
            f"AND is_rd_person = 1 AND institution_id IN ({placeholders}) ORDER BY name ASC",
            inst_ids,
        ).fetchall()
    conn.close()
    # 人员↔项目双向关系：用于工时填报联动筛选（依据人员档案与项目档案中已建立的关系）
    person_projects, project_persons, project_member_map = person_project_relations(
        enterprise_id, inst_ids=inst_ids, rd_person_ids=[p["id"] for p in persons]
    )
    proj_map = {p["id"]: p for p in projects}
    person_map = {p["id"]: p for p in persons}
    # 研发机构清单：供按人员填报时按机构（含下级机构）筛选填报人员
    institutions = [{"id": r["id"], "name": r["name"],
                     "path": inst_path(r["id"]), "parentId": r["parent_id"]}
                    for r in inst_rows]
    institutions.sort(key=lambda x: x["path"])
    # 组织架构清单：供薪资台账等页面按人员所属组织（含下级）筛选
    organizations = [{"id": r["id"], "name": r["name"],
                      "path": node_path(org_map, r["id"]), "parentId": r["parent_id"]}
                     for r in org_rows]
    organizations.sort(key=lambda x: x["path"])
    return {
        "projects": [{"id": r["id"], "name": r["project_name"],
                      "code": r["project_code"] or "",
                      "type": r["project_type"] or "",
                      "status": r["status"] or "",
                      "startDate": r["start_date"] or "",
                      "endDate": r["end_date"] or "",
                      "personIds": project_member_map.get(r["id"], [])} for r in projects],
        "persons": [{"id": r["id"], "name": r["name"],
                     "institutionId": r["institution_id"],
                     "institutionPath": inst_path(r["institution_id"]),
                     "dept": r["dept"] or "", "orgId": r["org_id"],
                     "orgPath": node_path(org_map, r["org_id"]),
                     "personType": normalize_person_type(r["person_type"]),
                     "hasContract": has_external_contract(r["attachments"]),
                     "projectIds": person_projects.get(r["id"], [])} for r in persons],
        "institutions": institutions,
        "organizations": organizations,
        # 双向关系映射：personProjects[personId]=[projectId..]；projectPersons[projectId]=[personId..]
        "personProjects": person_projects,
        "projectPersons": project_persons,
        "dailyHoursAlert": get_config("daily_hours_alert", DAILY_HOURS_ALERT, as_float=True),
    }


def person_project_relations(enterprise_id, inst_ids=None, rd_person_ids=None, conn=None):
    """构建人员↔项目双向关系。
    关系来源（两处取并集）：
      1) rd_person.project_id —— 人员档案里的「所属项目」（单值）
      2) rd_project.members JSON 数组每项的 personId —— 项目档案里的「参与人员」
    参数 rd_person_ids 为本企业研发人员 ID 集合，用于过滤跨企业/辅助人员。
    返回：
      person_projects: {person_id: [project_id, ...]}
      project_persons: {project_id: [person_id, ...]}
      project_member_map: {project_id: [person_id, ...]}（同 project_persons，便于前端读取）
    """
    own = conn is None
    if own:
        conn = get_conn()
    try:
        valid_ids = set(rd_person_ids or [])
        # 项目档案的参与人员（members JSON）
        rows = conn.execute(
            "SELECT id, members FROM rd_project WHERE is_deleted = 0 AND enterprise_id IS ?",
            (enterprise_id,),
        ).fetchall()
        project_persons = {}
        for r in rows:
            ids = []
            raw = r["members"]
            if raw:
                try:
                    arr = json.loads(raw) if isinstance(raw, str) else raw
                    for m in (arr or []):
                        if isinstance(m, dict):
                            pid = m.get("personId")
                        else:
                            pid = m
                        try:
                            pid = int(pid)
                        except (ValueError, TypeError):
                            continue
                        # 只保留本企业研发人员；未提供白名单时不裁剪（兼容独立调用）
                        if pid and pid not in ids and (not valid_ids or pid in valid_ids):
                            ids.append(pid)
                except (ValueError, TypeError):
                    ids = []
            if ids:
                project_persons[r["id"]] = ids
        # 关系唯一来源：项目管理模块的参与人员（members）。
        # 人员档案的 project_id 已废弃为写入字段，不再作为关系来源，保证关系唯一性。
        person_projects = {}
        # 由 project_persons 反推 person_projects
        for pid, persons in project_persons.items():
            for person_id in persons:
                lst = person_projects.setdefault(person_id, [])
                if pid not in lst:
                    lst.append(pid)
        return person_projects, project_persons, project_persons
    finally:
        if own:
            conn.close()


def workhour_range(enterprise_id, person_id=None, project_id=None,
                   start_date=None, end_date=None, include_member_nonrd=False):
    """按日期区间加载已登记工时明细，供日填/周填/月填互相引用。
    返回 camelCase 数组，前端按「人员/项目 + 日期」还原到填报表格；
    同一条记录既可能是日填写入，也可能是周填写入（source 仅标记最后写入方式）。
    include_member_nonrd=True 时，按项目查询会一并返回该项目参与人的非研发工时
    （非研发记录 project_id=0，按人不按项目），与 filled-dates 口径一致，
    供填报页补足行回显；内部统计调用仍用默认 False 保持原口径。"""
    if not start_date or not end_date:
        raise ValueError("缺少日期区间")
    conn = get_conn()
    try:
        clauses = ["is_deleted = 0", "work_date >= ?", "work_date <= ?"]
        args = [start_date, end_date]
        if person_id:
            clauses.append("person_id = ?")
            args.append(person_id)
        if project_id:
            if include_member_nonrd:
                pids = project_member_person_ids(project_id)
                if pids:
                    ph = ",".join("?" * len(pids))
                    clauses.append(f"(project_id = ? OR (work_type = '非研发' AND person_id IN ({ph})))")
                    args.extend([project_id, *pids])
                else:
                    clauses.append("project_id = ?")
                    args.append(project_id)
            else:
                clauses.append("project_id = ?")
                args.append(project_id)
        if enterprise_id:
            clauses.append("(enterprise_id IS ? OR enterprise_id IS NULL)")
            args.append(enterprise_id)
        rows = conn.execute(
            "SELECT * FROM rd_work_hour WHERE " + " AND ".join(clauses)
            + " ORDER BY work_date, person_id, project_id", args,
        ).fetchall()
        return [row_to_dict(r) for r in rows]
    finally:
        conn.close()


def workhour_filled_dates(enterprise_id, person_id=None, project_id=None, year=None):
    """返回指定年份内已登记过工时的日期，供日期面板区分「已填/未填」。
    按人员=该人全部工时；按项目=该项目研发工时 + 项目参与人员的非研发工时。"""
    conn = get_conn()
    try:
        clauses = ["is_deleted = 0", "hours > 0"]
        args = []
        if year and str(year).isdigit() and len(str(year)) == 4:
            clauses.append("work_date >= ? AND work_date <= ?")
            args.extend([f"{year}-01-01", f"{year}-12-31"])
        if enterprise_id:
            clauses.append("(enterprise_id IS ? OR enterprise_id IS NULL)")
            args.append(enterprise_id)
        if person_id:
            clauses.append("person_id = ?")
            args.append(person_id)
        elif project_id:
            pids = project_member_person_ids(project_id)
            if pids:
                ph = ",".join("?" * len(pids))
                clauses.append(f"(project_id = ? OR (work_type = '非研发' AND person_id IN ({ph})))")
                args.extend([project_id, *pids])
            else:
                clauses.append("project_id = ?")
                args.append(project_id)
        rows = conn.execute(
            "SELECT DISTINCT work_date FROM rd_work_hour WHERE " + " AND ".join(clauses)
            + " ORDER BY work_date", args,
        ).fetchall()
        return [r["work_date"] for r in rows if r["work_date"]]
    finally:
        conn.close()


def workhour_day_basis(enterprise_id, person_ids, start_date, end_date):
    """按人×天返回工时基线，供「研发不足须用非研发补足」的实时测算与默认值。
    days：{personId: {date: {rd, nonRd, total, rdByProject, nonRdByType,
                            required, dayType, baseline, attendanceHours, effectiveHours,
                            attendedHours, timeAttrs, note}}}
    有效考勤工时（effectiveHours）：优先按人按日考勤记录；未录入时，应填日=每日阈值，
    非应填日=当日已登记合计。研发+非研发须与有效考勤工时一致，差额需在按日说明中注明。"""
    if not start_date or not end_date:
        raise ValueError("缺少日期区间")
    pids = sorted({int(p) for p in (person_ids or []) if str(p).isdigit()})
    limit = get_config("daily_hours_alert", DAILY_HOURS_ALERT, as_float=True)
    if not pids:
        return {"limit": limit, "days": {}}
    import datetime as _dt
    s = _dt.date(int(start_date[:4]), int(start_date[5:7]), int(start_date[8:10]))
    e = _dt.date(int(end_date[:4]), int(end_date[5:7]), int(end_date[8:10]))
    all_dates = []
    d = s
    while d <= e:
        all_dates.append(d.isoformat())
        d += _dt.timedelta(days=1)
    day_info = calendar_day_info(enterprise_id, all_dates)
    conn = get_conn()
    try:
        placeholders = ",".join("?" * len(pids))
        rows = conn.execute(
            "SELECT person_id, project_id, work_date, work_type, non_rd_type, hours, time_attr "
            "FROM rd_work_hour WHERE is_deleted = 0 AND person_id IN (" + placeholders + ") "
            "AND work_date >= ? AND work_date <= ?",
            (*pids, start_date, end_date),
        ).fetchall()
        notes = day_note_map(enterprise_id, pids, start_date, end_date, conn=conn)
    finally:
        conn.close()

    def blank(pid, ds):
        info = day_info.get(ds) or {}
        nt = notes.get((pid, ds))
        att = float(nt["attendance_hours"] or 0) if nt else 0
        return {
            "rd": 0, "nonRd": 0, "total": 0, "rdByProject": {}, "nonRdByType": {},
            "required": bool(info.get("required")), "dayType": info.get("dayType") or "",
            "baseline": info.get("baseline") or 0, "attendanceHours": att,
            "effectiveHours": 0, "attendedHours": 0,
            "timeAttrs": {}, "note": (nt["note"] if nt else "") or "",
        }

    days = {}
    for r in rows:
        pid, ds = r["person_id"], r["work_date"]
        slot = days.setdefault(str(pid), {}).setdefault(ds, blank(pid, ds))
        h = r["hours"] or 0
        slot["total"] += h
        attr = r["time_attr"] or "normal"
        slot["timeAttrs"][attr] = slot["timeAttrs"].get(attr, 0) + h
        if r["work_type"] == "非研发":
            slot["nonRd"] += h
            nt = r["non_rd_type"] or "其他"
            slot["nonRdByType"][nt] = slot["nonRdByType"].get(nt, 0) + h
        else:
            slot["rd"] += h
            pk = str(r["project_id"] or 0)
            slot["rdByProject"][pk] = slot["rdByProject"].get(pk, 0) + h
    for pid in pids:
        pdays = days.setdefault(str(pid), {})
        for ds in all_dates:
            slot = pdays.setdefault(ds, blank(pid, ds))
            # 有效考勤工时（校验基线）：按日考勤记录 > 应填日阈值 > 当日已登记合计
            eff = slot["attendanceHours"] or slot["baseline"] or slot["total"]
            slot["effectiveHours"] = round(max(float(eff), slot["total"]), 2)
            # 实际出勤工时（费用分摊分母）：只计有考勤记录或已登记工时的日期，
            # 未出勤且未登记的应填日不虚增分母。
            slot["attendedHours"] = round(max(float(slot["attendanceHours"]), slot["total"]), 2)
    return {"limit": limit, "days": days}


def workhour_person_periods(enterprise_id, person_ids, project_id=None):
    """按人返回「有效考勤区间」{person_id: (start_date, end_date)}，与前端 selectionRange 一致：
      * 指定 project_id：取该项目周期（所有人同一区间）；
      * 否则：取该人进行中项目的最早 start_date ~ 最晚 end_date 的并集区间。
    用于制度工时统计：只在考勤起止日期内累加应填日制度工时，不按整年统计。
    """
    pids = sorted({int(p) for p in (person_ids or []) if str(p).isdigit()})
    if not pids:
        return {}
    conn = get_conn()
    try:
        if project_id:
            row = conn.execute(
                "SELECT start_date, end_date FROM rd_project WHERE id = ? AND is_deleted = 0",
                (project_id,),
            ).fetchone()
            if row:
                rng = (row["start_date"] or "", row["end_date"] or "")
                return {pid: rng for pid in pids}
            return {}
        rows = conn.execute(
            "SELECT start_date, end_date, members FROM rd_project "
            "WHERE is_deleted = 0 AND enterprise_id IS ? AND status = '进行中'",
            (enterprise_id,),
        ).fetchall()
        acc = {}
        for r in rows:
            raw = r["members"]
            if not raw:
                continue
            try:
                arr = json.loads(raw) if isinstance(raw, str) else raw
            except (ValueError, TypeError):
                continue
            for m in (arr or []):
                mp = m.get("personId") if isinstance(m, dict) else m
                try:
                    mp = int(mp)
                except (ValueError, TypeError):
                    continue
                if mp not in pids:
                    continue
                starts, ends = acc.setdefault(mp, [[], []])
                if r["start_date"]:
                    starts.append(r["start_date"])
                if r["end_date"]:
                    ends.append(r["end_date"])
        return {pid: (min(v[0]) if v[0] else "", max(v[1]) if v[1] else "")
                for pid, v in acc.items()}
    finally:
        conn.close()


def workhour_monthly_stats(enterprise_id, person_id=None, project_id=None, month=None):
    """月统计（只读）：明细来自日填/周填，分母来自按人按日考勤基线与工作日历。
    同时输出制度工时、有效考勤工时、两种研发工时占比及当前分摊口径。"""
    if not month or len(month) != 7 or month[4:5] != "-":
        raise ValueError("月份格式应为 YYYY-MM")
    y, m = int(month[:4]), int(month[5:7])
    start = f"{month}-01"
    last = (datetime(y + (1 if m == 12 else 0), 1 if m == 12 else m + 1, 1)
            - timedelta(days=1)).strftime("%Y-%m-%d")
    records = workhour_range(enterprise_id, person_id, project_id, start, last)
    limit = get_config("daily_hours_alert", DAILY_HOURS_ALERT, as_float=True)
    caliber = allocation_caliber()

    # 统计口径白名单：仅在册（未删除）研发人员纳入工时统计与展示。
    # 辅助人员（is_rd_person=0）与已删除人员的残留工时都不统计、不展示。
    conn = get_conn()
    try:
        active_rd = {r["id"] for r in conn.execute(
            "SELECT id FROM rd_person WHERE is_deleted = 0 AND is_rd_person = 1"
        ).fetchall()}
    finally:
        conn.close()
    records = [r for r in records
               if str(r.get("personId") or "").isdigit()
               and int(r["personId"]) in active_rd]
    # 查询口径：仅「已审核」工时计入研发/非研发/加班统计；未审核工时单列为 pendingHours，
    # 不计入任何占比与汇总，避免把待审核数据当成已确认成果。
    pending_hours = round(sum((r.get("hours") or 0) for r in records
                              if r.get("status") != "已审核"), 2)
    records = [r for r in records if r.get("status") == "已审核"]
    pids = {int(r["personId"]) for r in records}
    if person_id:
        # 指定人员：只统计该在册研发人员
        pids = {int(person_id)} if int(person_id) in active_rd else set()
    elif not project_id and enterprise_id:
        pids |= active_rd
    pids = sorted(pids)
    basis = workhour_day_basis(enterprise_id, pids, start, last) if pids else {"days": {}}

    names = {}
    if pids:
        conn = get_conn()
        try:
            ph = ",".join("?" * len(pids))
            for r in conn.execute(
                f"SELECT id, name, is_rd_person FROM rd_person WHERE id IN ({ph})", tuple(pids),
            ).fetchall():
                names[r["id"]] = {"name": r["name"], "isRdPerson": bool(r["is_rd_person"])}
        finally:
            conn.close()

    # 制度工时统计区间：与考勤一致，只取各人有效项目周期（∩ 所选月份）内的应填日
    periods = workhour_person_periods(enterprise_id, pids, project_id=project_id)

    person_stats = []
    for pid in pids:
        pdays = basis["days"].get(str(pid), {})
        att = round(sum((s.get("attendedHours") or 0) for s in pdays.values()), 2)
        p_start, p_end = periods.get(pid, ("", ""))
        inst = round(sum(limit for ds, s in pdays.items()
                         if s.get("required")
                         and (not p_start or ds >= p_start) and (not p_end or ds <= p_end)), 2)
        rd = round(sum((r["hours"] or 0) for r in records
                       if r.get("personId") == pid and r.get("workType") == "研发"), 2)
        non_rd = round(sum((r["hours"] or 0) for r in records
                           if r.get("personId") == pid and r.get("workType") == "非研发"), 2)
        r_att = round(rd / att, 6) if att > 0 else 0
        r_inst = round(rd / inst, 6) if inst > 0 else 0
        meta = names.get(pid) or {}
        rd_person = bool(meta.get("isRdPerson"))
        selected = r_att if caliber == "attendance" else r_inst
        level = ""
        warning = ""
        if rd_person:
            if selected <= 0.5 + 1e-9:
                level = "risk"
                warning = "当期研发工时占比未超过50%，按发行类第9号原则上不应认定为研发人员"
            elif selected < 0.55:
                level = "watch"
                warning = "研发工时占比接近50%红线，请核实跨岗记录是否完整"
            elif selected < 0.9:
                level = "part"
            else:
                level = "full"
        person_stats.append({
            "personId": pid,
            "personName": meta.get("name") or f"人员#{pid}",
            "isRdPerson": rd_person,
            "rdHours": rd, "nonRdHours": non_rd, "totalHours": round(rd + non_rd, 2),
            "attendanceHours": att, "institutionalHours": inst,
            "rdRatioAttendance": r_att, "rdRatioInstitutional": r_inst,
            "allocationRatio": selected,
            "ipoLevel": level, "ipoWarning": warning,
        })

    total_rd = round(sum(x["rdHours"] for x in person_stats), 2)
    total_att = round(sum(x["attendanceHours"] for x in person_stats), 2)
    total_inst = round(sum(x["institutionalHours"] for x in person_stats), 2)
    overtime_hours = round(sum((r["hours"] or 0) for r in records
                               if r.get("isOvertime") or (r.get("timeAttr") or "normal") != "normal"), 2)
    locked = False
    if enterprise_id:
        conn = get_conn()
        try:
            locked = bool(conn.execute(
                "SELECT 1 FROM rd_timesheet_month WHERE period = ? AND status = '已锁定' "
                "AND is_deleted = 0 LIMIT 1", (month,),
            ).fetchone())
        finally:
            conn.close()
    day_notes = []
    if pids:
        for (pid, ds), row in day_note_map(enterprise_id, pids, start, last).items():
            day_notes.append({
                "personId": pid, "workDate": ds,
                "attendanceHours": row["attendance_hours"], "note": row["note"],
            })
    return {
        "month": month,
        "startDate": start,
        "endDate": last,
        "monthDays": int(last[8:10]),
        "dailyLimit": limit,
        "records": records,
        "rdHours": total_rd,
        "nonRdHours": round(sum(x["nonRdHours"] for x in person_stats), 2),
        "attendanceHours": total_att,
        "institutionalHours": total_inst,
        "overtimeHours": overtime_hours,
        "pendingHours": pending_hours,
        "attendanceRatio": round(total_rd / total_att, 6) if total_att > 0 else 0,
        "institutionalRatio": round(total_rd / total_inst, 6) if total_inst > 0 else 0,
        "allocationCaliber": caliber,
        "allocationRatio": (round(total_rd / total_att, 6) if caliber == "attendance" and total_att > 0
                            else round(total_rd / total_inst, 6) if total_inst > 0 else 0),
        "monthLocked": locked,
        "personStats": sorted(person_stats, key=lambda x: (x["ipoLevel"] != "risk", x["personName"])),
        "dayNotes": sorted(day_notes, key=lambda x: (x["workDate"], x["personId"])),
    }


def workhour_day_note_save(enterprise_id, body):
    """单独保存按人按日考勤基线/差额说明（不改动工时明细）。"""
    conn = get_conn()
    try:
        save_day_notes(enterprise_id, (body or {}).get("notes"), conn)
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
    return ok(None, "按日考勤基线已保存")


def workhour_yearly_stats(enterprise_id, year, person_id=None, project_id=None):
    """年度工时统计（只读）：按人全年汇总 + 按月分布。
    考勤/制度工时按人按日基线派生；研发/非研发工时来自日填/周填明细。
    研发工时占比 = 研发工时 / 考勤总工时（与需求口径一致）。
    返回：
      personStats: [{personId, personName, attendanceHours, rdHours, nonRdHours,
                     rdRatio, institutionalHours, months:[{month, attendanceHours, rdHours, rdRatio}]}]
      monthKeys: 全年有数据的月份列表（YYYY-MM）
    """
    if not str(year).isdigit() or len(str(year)) != 4:
        raise ValueError("年度格式应为 YYYY")
    y = int(year)
    start, last = f"{y:04d}-01-01", f"{y:04d}-12-31"
    records = workhour_range(enterprise_id, person_id, project_id, start, last)
    limit = get_config("daily_hours_alert", DAILY_HOURS_ALERT, as_float=True)

    # 统计口径白名单：仅在册（未删除）研发人员纳入工时统计与展示。
    # 辅助人员（is_rd_person=0）与已删除人员的残留工时都不统计、不展示。
    conn = get_conn()
    try:
        active_rd = {r["id"] for r in conn.execute(
            "SELECT id FROM rd_person WHERE is_deleted = 0 AND is_rd_person = 1"
        ).fetchall()}
    finally:
        conn.close()
    records = [r for r in records
               if str(r.get("personId") or "").isdigit()
               and int(r["personId"]) in active_rd]
    # 查询口径：仅「已审核」工时计入统计；未审核工时单列为 pendingHours。
    pending_hours = round(sum((r.get("hours") or 0) for r in records
                              if r.get("status") != "已审核"), 2)
    records = [r for r in records if r.get("status") == "已审核"]
    pids = {int(r["personId"]) for r in records}
    if person_id:
        # 指定人员：只统计该在册研发人员
        pids = {int(person_id)} if int(person_id) in active_rd else set()
    elif not project_id and enterprise_id:
        pids |= active_rd
    pids = sorted(pids)
    basis = workhour_day_basis(enterprise_id, pids, start, last) if pids else {"days": {}}

    names = {}
    if pids:
        conn = get_conn()
        try:
            ph = ",".join("?" * len(pids))
            for r in conn.execute(
                f"SELECT id, name FROM rd_person WHERE id IN ({ph})", tuple(pids),
            ).fetchall():
                names[r["id"]] = r["name"]
        finally:
            conn.close()

    # 制度工时统计区间：与考勤一致，只取各人有效项目周期（∩ 所选年度）内的应填日，
    # 不按整年统计；周末/节假日加班等 required=False 的日期一律不计。
    periods = workhour_person_periods(enterprise_id, pids, project_id=project_id)

    # 按人×月聚合：考勤总工时、制度工时（应填日×每日阈值）、研发/非研发工时
    agg = {}  # pid -> month -> dict
    def slot(pid, month):
        return agg.setdefault(pid, {}).setdefault(
            month, {"att": 0.0, "inst": 0.0, "rd": 0.0, "nonRd": 0.0})

    for pid in pids:
        p_start, p_end = periods.get(pid, ("", ""))
        for ds, s in (basis["days"].get(str(pid)) or {}).items():
            # 制度工时：仅在考勤起止（项目周期∩年度）内的应填日累加
            if s.get("required") and (not p_start or ds >= p_start) and (not p_end or ds <= p_end):
                slot(pid, ds[:7])["inst"] += limit
            # 考勤工时：沿用实际考勤/登记数据（本就在项目周期内）
            sl = slot(pid, ds[:7])
            sl["att"] += s.get("attendedHours") or 0
    for r in records:
        pid = r.get("personId")
        mo = (r.get("workDate") or "")[:7]
        if not str(pid).isdigit() or not mo:
            continue
        sl = slot(int(pid), mo)
        h = r.get("hours") or 0
        if r.get("workType") == "非研发":
            sl["nonRd"] += h
        else:
            sl["rd"] += h

    person_stats = []
    for pid in pids:
        months_raw = agg.get(pid, {})
        att = round(sum(v["att"] for v in months_raw.values()), 2)
        inst = round(sum(v["inst"] for v in months_raw.values()), 2)
        # 全年制度工时：所选年度全部应填日×每日阈值，不受项目周期/考勤起止限制
        full_inst = round(sum(limit for s in (basis["days"].get(str(pid)) or {}).values()
                              if s.get("required")), 2)
        rd = round(sum(v["rd"] for v in months_raw.values()), 2)
        non_rd = round(sum(v["nonRd"] for v in months_raw.values()), 2)
        months = []
        for mo in sorted(months_raw):
            v = months_raw[mo]
            m_att = round(v["att"], 2)
            m_rd = round(v["rd"], 2)
            m_nonrd = round(v["nonRd"], 2)
            # 只保留有实际考勤或工时记录的月份，避免分布表出现整列空数据
            if not (m_att > 0 or m_rd > 0 or m_nonrd > 0):
                continue
            months.append({
                "month": mo,
                "attendanceHours": m_att,
                "rdHours": m_rd,
                "nonRdHours": m_nonrd,
                "rdRatio": round(m_rd / m_att, 6) if m_att > 0 else 0,
            })
        person_stats.append({
            "personId": pid,
            "personName": names.get(pid) or f"人员#{pid}",
            "attendanceHours": att,
            "rdHours": rd,
            "nonRdHours": non_rd,
            "rdRatio": round(rd / att, 6) if att > 0 else 0,
            "institutionalHours": inst,
            "fullYearInstitutionalHours": full_inst,
            "fullYearInstitutionalRatio": round(rd / full_inst, 6) if full_inst > 0 else 0,
            "months": months,
        })
    person_stats.sort(key=lambda x: x["personName"])

    # 按项目×人员聚合：只保留真实研发项目（project_id>0），非研发记录（project_id=0）
    # 不进入项目表。考勤/制度工时按该人在真实项目的研发工时占比分摊（非研发部分按相同
    # 比例并入项目考勤，使行研发占比等于该人实际研发占比），保证跨项目合计与按人汇总一致。
    person_by_id = {p["personId"]: p for p in person_stats}
    person_month_rd = {
        p["personId"]: {m["month"]: m["rdHours"] for m in p["months"]}
        for p in person_stats
    }
    person_total_rd = {pid: sum(v.values()) for pid, v in person_month_rd.items()}
    conn = get_conn()
    try:
        project_names = {r["id"]: r["project_name"] for r in conn.execute(
            "SELECT id, project_name FROM rd_project WHERE is_deleted = 0").fetchall()}
    finally:
        conn.close()
    proj_agg = {}
    for r in records:
        pid = int(r["personId"])
        projid = int(r.get("projectId") or 0)
        if projid <= 0:
            continue
        mo = (r.get("workDate") or "")[:7]
        h = r.get("hours") or 0
        g = proj_agg.setdefault((pid, projid), {"rd": 0.0, "nonRd": 0.0,
                                                "months": {}, "nonMonths": {}})
        if r.get("workType") == "非研发":
            g["nonRd"] += h
            if mo:
                g["nonMonths"][mo] = g["nonMonths"].get(mo, 0) + h
        else:
            g["rd"] += h
            if mo:
                g["months"][mo] = g["months"].get(mo, 0) + h
    project_stats = []
    single_project = bool(project_id)  # 指定项目时，该员工考勤全部计入所选项目
    for (pid, projid), g in proj_agg.items():
        p = person_by_id.get(pid)
        if not p:
            continue
        total_rd = person_total_rd.get(pid, 0)
        share = (g["rd"] / total_rd) if total_rd > 0 else 0
        att = round(p["attendanceHours"] * share, 2)
        inst = round(p["institutionalHours"] * share, 2)
        rd = round(g["rd"], 2)
        non_rd = round(g["nonRd"], 2)
        months = []
        for m in p["months"]:
            mo = m["month"]
            m_rd = round(g["months"].get(mo, 0), 2)
            m_nonrd = round(g["nonMonths"].get(mo, 0), 2)
            pm_rd = person_month_rd.get(pid, {}).get(mo, 0)
            if pm_rd > 0:
                m_share = 1.0 if single_project else (m_rd / pm_rd)
            else:
                # 当月只有非研发工时：按该人全年项目占比分摊，保证逐月合计=按人考勤
                m_share = 1.0 if single_project else share
            m_att = round(m["attendanceHours"] * m_share, 2)
            if not (m_att > 0 or m_rd > 0 or m_nonrd > 0):
                continue
            months.append({
                "month": mo,
                "attendanceHours": m_att,
                "rdHours": m_rd,
                "rdRatio": round(m_rd / m_att, 6) if m_att > 0 else 0,
            })
        project_stats.append({
            "projectId": projid,
            "projectName": project_names.get(projid) or ("（非研发）" if projid == 0 else "项目#" + str(projid)),
            "personId": pid, "personName": p["personName"],
            "attendanceHours": att, "institutionalHours": inst,
            "rdHours": rd, "nonRdHours": non_rd,
            "rdRatio": round(rd / att, 6) if att > 0 else 0,
            "months": months,
        })
    project_stats.sort(key=lambda x: (x["projectName"], x["personName"]))

    month_keys = sorted({m["month"] for p in person_stats for m in p["months"]})
    # 当年（或当前筛选范围内）无任何实际考勤/工时记录时，整体留空：
    # 不返回在册人员全 0 的清单，避免表格显示空数据行。制度工时按项目周期推算，不代表有考勤。
    if not month_keys:
        person_stats = []
        records = []
        day_notes = []
    total_rd = round(sum(x["rdHours"] for x in person_stats), 2)
    total_att = round(sum(x["attendanceHours"] for x in person_stats), 2)
    total_inst = round(sum(x["institutionalHours"] for x in person_stats), 2)
    total_full_inst = round(sum(x["fullYearInstitutionalHours"] for x in person_stats), 2)
    overtime_hours = round(sum((r["hours"] or 0) for r in records
                               if r.get("isOvertime") or (r.get("timeAttr") or "normal") != "normal"), 2)
    return {
        "year": y,
        "records": records,
        "rdHours": total_rd,
        "nonRdHours": round(sum(x["nonRdHours"] for x in person_stats), 2),
        "attendanceHours": total_att,
        "institutionalHours": total_inst,
        "attendanceRatio": round(total_rd / total_att, 6) if total_att > 0 else 0,
        "institutionalRatio": round(total_rd / total_inst, 6) if total_inst > 0 else 0,
        "fullYearInstitutionalHours": total_full_inst,
        "fullYearInstitutionalRatio": round(total_rd / total_full_inst, 6) if total_full_inst > 0 else 0,
        "overtimeHours": overtime_hours,
        "pendingHours": pending_hours,
        "allocationCaliber": allocation_caliber(),
        "personStats": person_stats,
        "projectStats": project_stats,
        "monthKeys": month_keys,
    }


def _workhour_period_options(enterprise_id, start, last):
    """给定日期区间，返回该区间实际有数据的人员与项目（在册研发人员口径）。
      * 人员：区间内有工时明细或按日考勤记录的在册研发人员；
      * 项目：区间内有研发工时明细的项目（未删除）。
    选项 label 结构与 workhour_options 一致。"""
    conn = get_conn()
    try:
        active_rd = [r["id"] for r in conn.execute(
            "SELECT id FROM rd_person WHERE is_deleted = 0 AND is_rd_person = 1 ORDER BY name"
        ).fetchall()]
        result = {"persons": [], "projects": []}
        if not active_rd:
            return result
        ph = ",".join("?" * len(active_rd))
        hour_rows = conn.execute(
            f"SELECT person_id, project_id FROM rd_work_hour WHERE is_deleted = 0 "
            f"AND work_date >= ? AND work_date <= ? AND person_id IN ({ph})",
            (start, last, *active_rd),
        ).fetchall()
        note_rows = conn.execute(
            f"SELECT person_id FROM rd_workhour_day_note WHERE work_date >= ? AND work_date <= ? "
            f"AND person_id IN ({ph})", (start, last, *active_rd),
        ).fetchall()
        person_ids = sorted(
            {int(r["person_id"]) for r in hour_rows}
            | {int(r["person_id"]) for r in note_rows})
        project_ids = sorted({int(r["project_id"]) for r in hour_rows
                              if r["project_id"] and int(r["project_id"]) > 0})
        inst_rows = conn.execute(
            "SELECT id, parent_id, name FROM rd_institution "
            "WHERE is_deleted = 0 AND enterprise_id IS ?", (enterprise_id,),
        ).fetchall()
        inst_map = {r["id"]: r for r in inst_rows}

        def inst_path(iid):
            parts, seen, cur = [], set(), iid
            while cur and cur in inst_map and cur not in seen:
                seen.add(cur)
                parts.append(inst_map[cur]["name"])
                cur = inst_map[cur]["parent_id"]
            return " / ".join(reversed(parts)) if parts else ""

        if person_ids:
            pph = ",".join("?" * len(person_ids))
            pmap = {r["id"]: r for r in conn.execute(
                f"SELECT id, name, institution_id FROM rd_person WHERE id IN ({pph})", person_ids,
            ).fetchall()}
            for pid in person_ids:
                r = pmap.get(pid)
                if not r:
                    continue
                result["persons"].append({
                    "id": pid, "name": r["name"],
                    "institutionId": r["institution_id"],
                    "institutionPath": inst_path(r["institution_id"]),
                })
        if project_ids:
            pph = ",".join("?" * len(project_ids))
            for r in conn.execute(
                f"SELECT id, project_code, project_name FROM rd_project "
                f"WHERE is_deleted = 0 AND id IN ({pph})", project_ids,
            ).fetchall():
                result["projects"].append({
                    "id": r["id"], "name": r["project_name"], "code": r["project_code"] or "",
                })
        return result
    finally:
        conn.close()


def workhour_year_options(enterprise_id, year):
    """工时查询页年度联动选项：只返回该年度实际有数据的人员与项目。"""
    if not str(year).isdigit() or len(str(year)) != 4:
        raise ValueError("年度格式应为 YYYY")
    y = int(year)
    return _workhour_period_options(enterprise_id, f"{y:04d}-01-01", f"{y:04d}-12-31")


def workhour_month_options(enterprise_id, month):
    """工时审核页月度联动选项：只返回该月份实际有数据的人员与项目。"""
    if not month or len(month) != 7 or month[4:5] != "-":
        raise ValueError("月份格式应为 YYYY-MM")
    y, m = int(month[:4]), int(month[5:7])
    start = f"{month}-01"
    last = (datetime(y + (1 if m == 12 else 0), 1 if m == 12 else m + 1, 1)
            - timedelta(days=1)).strftime("%Y-%m-%d")
    return _workhour_period_options(enterprise_id, start, last)


def workhour_ipo_warning(enterprise_id, year):
    """IPO 研发人员 50% 认定预警：按观察年度测算。
    研发人员占比 = 观察年份内库内已审核研发工时合计 ÷ 全年制度工时（应填日×每日阈值），
    不按单月测算；仅用于发行类第9号人员认定提示，不改变研发费用加计扣除口径。"""
    data = workhour_yearly_stats(enterprise_id, year)
    persons = []
    for x in data["personStats"]:
        ratio = x.get("fullYearInstitutionalRatio") or 0
        level = ""
        warning = ""
        if ratio <= 0.5 + 1e-9:
            level, warning = "risk", "观察年度研发工时占全年制度工时未超过50%，按发行类第9号原则上不应认定为研发人员"
        elif ratio < 0.55:
            level, warning = "watch", "研发工时占全年制度工时接近50%红线，请核实跨岗记录是否完整"
        elif ratio < 0.9:
            level = "part"
        else:
            level = "full"
        persons.append({
            "personId": x["personId"], "personName": x["personName"],
            "isRdPerson": True,
            "rdHours": x["rdHours"],
            "fullYearInstitutionalHours": x["fullYearInstitutionalHours"],
            "allocationRatio": ratio,
            "ipoLevel": level, "ipoWarning": warning,
        })
    return {
        "year": year,
        "note": "依据证监会《监管规则适用指引——发行类第9号》：按观察年度测算，研发工时÷全年制度工时低于50%原则上不认定为研发人员；该口径仅用于IPO认定，不影响研发费用加计扣除本身。",
        "persons": persons,
    }


def workhour_hours_check(person_id, date=None, week_start=None, month=None,
                         amount=0, exclude_id=None):
    """实时测算某人某日/某周/某月的已登记工时，结合本次填报判断是否超出理论最大值。
    理论最大值：每日 = daily_hours_alert（可配置，默认8h）；每周 = 每日×7；每月 = 每日×当月天数。
    返回 dict：
      day/week/month: {used, limit, remain, over}（仅返回请求的范围）
      maxSingle: 单日上限；ok: 是否全部未超限
    """
    if not person_id:
        raise ValueError("缺少人员")
    limit_day = get_config("daily_hours_alert", DAILY_HOURS_ALERT, as_float=True)
    conn = get_conn()
    try:
        def _sum_between(start, end):
            row = conn.execute(
                "SELECT COALESCE(SUM(hours),0) s FROM rd_work_hour "
                "WHERE person_id = ? AND is_deleted = 0 AND work_date >= ? AND work_date <= ? "
                "AND COALESCE(is_overtime, 0) = 0 "
                "AND (? IS NULL OR id != ?)",
                (person_id, start, end, exclude_id, exclude_id),
            ).fetchone()
            return row["s"] or 0

        result = {"ok": True, "maxSingle": limit_day}
        add = float(amount or 0)
        if date:
            used = _sum_between(date, date) + add
            lim = limit_day
            result["day"] = {"date": date, "used": round(used, 2), "limit": lim,
                             "remain": round(lim - used, 2), "over": used > lim + 1e-6}
        if week_start:
            d = datetime.strptime(week_start, "%Y-%m-%d")
            end = (d + timedelta(days=6)).strftime("%Y-%m-%d")
            used = _sum_between(week_start, end) + add
            lim = limit_day * 7
            result["week"] = {"start": week_start, "end": end, "used": round(used, 2),
                              "limit": lim, "remain": round(lim - used, 2), "over": used > lim + 1e-6}
        if month:
            y, m = int(month[:4]), int(month[5:7])
            start = f"{y:04d}-{m:02d}-01"
            if m == 12:
                end = f"{y + 1:04d}-01-01"
            else:
                end = f"{y:04d}-{m + 1:02d}-01"
            # 用 <= 末日
            last = (datetime(y + (1 if m == 12 else 0), 1 if m == 12 else m + 1, 1) - timedelta(days=1))
            end = last.strftime("%Y-%m-%d")
            used = _sum_between(start, end) + add
            days = (last.day)
            lim = limit_day * days
            result["month"] = {"month": month, "used": round(used, 2), "limit": lim,
                               "remain": round(lim - used, 2), "over": used > lim + 1e-6}
        for k in ("day", "week", "month"):
            if k in result and result[k]["over"]:
                result["ok"] = False
        return result
    finally:
        conn.close()


# ============================================================================
# 工时精细化：明细写入 / 月度汇总 / 锁定快照 / 解锁留痕
# ============================================================================

def _month_of(date_str):
    """由 YYYY-MM-DD 取 YYYY-MM；非法值返回空串。"""
    s = str(date_str or "")
    return s[:7] if len(s) >= 7 and s[4:5] == "-" else ""


def _month_locked(conn, person_id, period):
    """判断某人某月是否已锁定。"""
    row = conn.execute(
        "SELECT status FROM rd_timesheet_month WHERE person_id = ? AND period = ? "
        "AND is_deleted = 0", (person_id, period)
    ).fetchone()
    return bool(row and row["status"] == "已锁定")


def ensure_not_locked(person_id, period):
    """若该人该月工时单已锁定，返回错误提示；否则返回 None。"""
    if not person_id or not period:
        return None
    conn = get_conn()
    try:
        if _month_locked(conn, person_id, period):
            return f"{period} 工时单已锁定，如需修改请先由管理员解锁"
    finally:
        conn.close()
    return None


def project_member_person_ids(project_id):
    """按项目 ID 返回其参与人员 ID 列表（关系唯一来源：项目 members）。"""
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT members FROM rd_project WHERE id = ? AND is_deleted = 0", (project_id,)
        ).fetchone()
        return _project_member_ids(row["members"]) if row else []
    finally:
        conn.close()


def _project_member_ids(raw_members):
    """从项目 members JSON 字段解析出人员 ID 列表。"""
    if not raw_members:
        return []
    try:
        arr = json.loads(raw_members) if isinstance(raw_members, str) else raw_members
    except (ValueError, TypeError):
        return []
    ids = []
    for m in (arr or []):
        pid = m.get("personId") if isinstance(m, dict) else m
        try:
            pid = int(pid)
        except (ValueError, TypeError):
            continue
        if pid and pid not in ids:
            ids.append(pid)
    return ids


def normalize_workhour(body, default_pid=None, conn=None, enterprise_id=None):
    """工时明细写入前统一派生 period、work_type 默认值；校验锁定与研发人员口径。
    conn 可选：批量写入时传入共用连接，保证校验与插入处于同一事务。
    enterprise_id 可选：用于工作日历硬校验，禁止在周末/节假日等非应填日填报工时。"""
    data = dict(body or {})
    pid = data.get("personId") or default_pid
    if not pid:
        raise ValueError("缺少人员")
    date = data.get("workDate")
    if not date:
        raise ValueError("缺少工作日期")
    period = _month_of(date)
    if not period:
        raise ValueError("工作日期格式不正确")
    wt = data.get("workType") or "研发"
    if wt not in ("研发", "非研发"):
        raise ValueError("工时类型只能是研发/非研发")
    own = conn is None
    if own:
        conn = get_conn()
    try:
        if _month_locked(conn, pid, period):
            raise ValueError(f"{period} 工时单已锁定，如需修改请先由管理员解锁")
        prow = conn.execute(
            "SELECT is_rd_person FROM rd_person WHERE id = ? AND is_deleted = 0", (pid,)
        ).fetchone()
        if not prow:
            raise ValueError("人员不存在")
        # 工作日历与时段属性：应填日默认正常工作；非应填日（周末/节假日/调休休息）
        # 一律按加班登记；工作日延长加班可显式指定 workday_ot。
        # 所有加班工时必须有佐证说明且经审批，确保按日可核查。
        eid = enterprise_id
        info = calendar_day_info(eid, [date], conn=conn).get(date, {}) if eid else {}
        required = bool(info.get("required", True))
        day_type = info.get("dayType") or ""
        attr = data.get("timeAttr")
        if attr and attr not in TIME_ATTR_LABELS:
            raise ValueError("工时时段属性不合法")
        if not attr:
            if not required:
                attr = "holiday_ot" if "节假日" in day_type else "weekend_ot"
            else:
                attr = "normal"
        if attr in OVERTIME_TIME_ATTRS:
            evidence = str(data.get("evidence") or "").strip()
            scene = day_type or TIME_ATTR_LABELS[attr]
            if not evidence:
                raise ValueError(
                    f"{date} 属于{scene}加班，请填写佐证说明（如实验记录/任务单/审批单号）后再提交"
                )
            if not data.get("otApproved"):
                raise ValueError(f"{date} 的加班工时须经研发负责人审批后方可登记")
            data["evidence"] = evidence[:500]
            data["otApproved"] = 1
            is_ot = 1
        else:
            data["evidence"] = None
            data["otApproved"] = 0
            is_ot = 0
        data["timeAttr"] = attr
        if wt == "研发":
            if not prow["is_rd_person"]:
                raise ValueError("辅助人员不可填报研发工时")
            if not data.get("projectId"):
                raise ValueError("研发工时必须选择项目")
            # 研发工时必须有工作内容支撑（加计扣除留痕口径），不允许留空。
            if float(data.get("hours") or 0) > 0 and not str(data.get("workContent") or "").strip():
                raise ValueError(f"{date} 的研发工时必须选择工作内容，不能留空")
            # 项目状态与起止日期硬约束：仅「进行中」项目可填报，且工作日期必须落在项目周期内
            project_id = data.get("projectId")
            if project_id:
                prow2 = conn.execute(
                    "SELECT members, status, start_date, end_date FROM rd_project "
                    "WHERE id = ? AND is_deleted = 0", (project_id,)
                ).fetchone()
                if not prow2:
                    raise ValueError("项目不存在或已删除，不能填报工时")
                if (prow2["status"] or "") != "进行中":
                    raise ValueError("项目状态不是「进行中」（当前："
                                     + (prow2["status"] or "未设置") + "），不能填报工时")
                start_date = (prow2["start_date"] or "").strip()
                end_date = (prow2["end_date"] or "").strip()
                if start_date and date < start_date:
                    raise ValueError(f"{date} 早于项目开始日期 {start_date}，不能填报工时")
                if end_date and date > end_date:
                    raise ValueError(f"{date} 晚于项目结束日期 {end_date}，不能填报工时")
                # 参与人员校验：项目若已维护参与人员名单，则填报人必须在名单内（或人员档案所属项目=本项目）
                member_ids = _project_member_ids(prow2["members"])
                person_proj = conn.execute(
                    "SELECT project_id FROM rd_person WHERE id = ? AND is_deleted = 0", (pid,)
                ).fetchone()
                linked_by_person = bool(person_proj and person_proj["project_id"] == project_id)
                if member_ids and pid not in member_ids and not linked_by_person:
                    raise ValueError("该人员不是本项目的参与人员，不能填报本项目工时")
    finally:
        if own:
            conn.close()
    data["personId"] = pid
    data["workType"] = wt
    data["period"] = period
    data["isOvertime"] = 1 if is_ot else 0  # 兼容旧字段
    if wt == "非研发":
        # 用 0 作哨兵而非 NULL：兼容历史库 project_id NOT NULL 约束，
        # 所有项目维度统计/快照均按 work_type='研发' 过滤，0 不会进入任何项目口径。
        data["projectId"] = 0
        if not data.get("nonRdType"):
            data["nonRdType"] = "其他"
    else:
        data["nonRdType"] = None
    return data


def batch_save_workhour(records, enterprise_id=None, allowed_person_id=None,
                        check_ranges=None, check_full_days=None, day_notes=None):
    """一次事务内批量保存工时（按人/按项目列表化填报）。
    日填与周填共用同一条记录：以「人员+项目+日期+工时类型+非研发细分」为业务键，
    已存在则更新（含工作内容、来源标记），不存在才新增，双向引用不产生重复工时。
    逐条复用 normalize_workhour 的锁定/研发人员/项目参与人员校验，
    再按「人员+日期」汇总「库内已有 - 被覆盖旧值 + 本次新值」校验每日上限。
    allowed_person_id：普通用户强制绑定本人，防止代他人填报。
    check_ranges：[{personId, startDate, endDate}]，提交后按工作日历校验这些区间内
    每个工作日/调休上班日是否都已登记工时；缺失则整体回滚并提示，实现工作日必填硬约束。
    check_full_days：[{personId, startDate, endDate}]，提交后校验研发+非研发是否
    达到当日有效考勤工时；不足则整体回滚并提示（研发不足须补非研发）。
    day_notes：[{personId, workDate, attendanceHours, note}]，按人按日的考勤基线与差额说明。
    返回保存条数。"""
    if not isinstance(records, list) or not records:
        raise ValueError("没有需要保存的工时")
    conn = get_conn()
    try:
        if enterprise_id:
            save_day_notes(enterprise_id, day_notes, conn)
        # 1) 归一化 + 业务键去重（同键后写覆盖先写）
        ordered, by_key, clear_keys = [], {}, []
        all_person_dates = set()
        for raw in records:
            if not isinstance(raw, dict):
                raise ValueError("工时数据格式不正确")
            rec = dict(raw)
            try:
                hours = float(rec.get("hours"))
            except (TypeError, ValueError):
                hours = 0
            is_clear = bool(rec.get("clear")) and hours <= 0
            if hours <= 0 and not is_clear:
                continue
            if allowed_person_id is not None:
                if rec.get("personId") and str(rec.get("personId")) != str(allowed_person_id):
                    raise ValueError("普通用户只能填报本人工时")
                rec["personId"] = allowed_person_id
            rec["hours"] = hours
            data = normalize_workhour(rec, conn=conn, enterprise_id=enterprise_id)
            row = body_to_snake(data, FIELDS["rd_work_hour"])
            if enterprise_id and not row.get("enterprise_id"):
                row["enterprise_id"] = enterprise_id
            key = (row["person_id"], row["project_id"], row["work_date"],
                   row["work_type"], row.get("non_rd_type") or "")
            all_person_dates.add((row["person_id"], row["work_date"]))
            if is_clear:
                clear_keys.append(key)
                continue
            if key not in by_key:
                ordered.append(key)
            by_key[key] = row
        if not by_key and not clear_keys:
            raise ValueError("没有有效工时（工时须大于 0）")

        # 2) 查询被本次覆盖/清除的已有记录（同业务键）
        existing_rows = []
        for pid, d in all_person_dates:
            existing_rows.extend(conn.execute(
                "SELECT * FROM rd_work_hour WHERE person_id = ? AND work_date = ? AND is_deleted = 0",
                (pid, d),
            ).fetchall())
        existing_by_key = {}
        sum_by_person_date = {}
        for r in existing_rows:
            ek = (r["person_id"], r["project_id"], r["work_date"],
                  r["work_type"], r["non_rd_type"] or "")
            existing_by_key[ek] = r
            k2 = (r["person_id"], r["work_date"])
            sum_by_person_date[k2] = sum_by_person_date.get(k2, 0) + (r["hours"] or 0)

        # 3) 每日上限：库内总量 - 被覆盖旧值 + 本次新值
        # 只校验「本次实际变更」的人日：月填会整月一次性提交，未修改的日期即便历史合计
        # 偏高也不应阻止本次提交；否则会出现「没动某天却报某天超限」的误报。
        limit = get_config("daily_hours_alert", DAILY_HOURS_ALERT, as_float=True)
        replace_by_person_date = {}
        touched_person_dates = set()
        for key in ordered:
            row = by_key[key]
            old = existing_by_key.get(key)
            if old:
                k2 = (old["person_id"], old["work_date"])
                replace_by_person_date[k2] = replace_by_person_date.get(k2, 0) + (old["hours"] or 0)
            k2 = (row["person_id"], row["work_date"])
            before = sum_by_person_date.get(k2, 0)
            after = before - (old["hours"] if old else 0) + row["hours"]
            sum_by_person_date[k2] = after
            # 相对库内总量确有增减才算本次变更
            if abs(after - before) > 1e-6:
                touched_person_dates.add(k2)
        for key in clear_keys:
            old = existing_by_key.get(key)
            if old:
                k2 = (old["person_id"], old["work_date"])
                sum_by_person_date[k2] = sum_by_person_date.get(k2, 0) - (old["hours"] or 0)
                touched_person_dates.add(k2)
        # 非应填日（加班）不套用应填日上限，由录入框的 24h 上限兜底
        check_dates = [d for _, d in touched_person_dates]
        required_dates = (calendar_required_dates(enterprise_id, check_dates, conn=conn)
                          if enterprise_id else set(check_dates))
        # 上限口径与前端一致：优先取当日按日考勤基线（有效考勤工时），否则用制度工时阈值。
        day_notes = (day_note_map(enterprise_id, sorted({pid for pid, _ in touched_person_dates}),
                                  min(check_dates), max(check_dates), conn=conn)
                     if (enterprise_id and check_dates) else {})
        for (pid, date), used in sum_by_person_date.items():
            if (pid, date) not in touched_person_dates:
                continue
            if date not in required_dates:
                continue
            nt = day_notes.get((pid, date))
            cap = float(nt["attendance_hours"] or 0) if nt else 0
            if cap <= 0:
                cap = limit
            if used > cap + 1e-6:
                pname = conn.execute("SELECT name FROM rd_person WHERE id = ?", (pid,)).fetchone()
                who = pname["name"] if pname else f"人员#{pid}"
                raise ValueError(f"{who} 在 {date} 合计 {round(used, 2)}h，超出当日有效考勤工时 {round(cap, 2)}h")

        # 4) 统一写入：同键更新，新键插入；clear 标记则软删除对应记录
        #    已审核工时受内控保护：不得修改/删除。若提交值与库内一致（如月填整月提交时
        #    未改动的已审核格），则跳过写入，避免前端随附的 status='待审核' 冲掉审核状态。
        now = time.strftime("%Y-%m-%d %H:%M:%S")
        audited_fields = (("hours", "工时"), ("work_content", "工作内容"),
                          ("non_rd_type", "非研发内容"), ("work_type", "工时类型"),
                          ("time_attr", "时段属性"))
        def audited_diff(old, row):
            diffs = []
            for col, label in audited_fields:
                ov = old[col] if col in old.keys() else None
                nv = row.get(col)
                if col == "hours":
                    differs = abs(float(ov or 0) - float(nv or 0)) > 1e-6
                else:
                    differs = str(ov or "") != str(nv or "")
                if differs:
                    diffs.append(label)
            return diffs
        def audited_who(old):
            prow = conn.execute("SELECT name FROM rd_person WHERE id = ?",
                                (old["person_id"],)).fetchone()
            return (prow["name"] if prow else f"人员#{old['person_id']}") + " " + (old["work_date"] or "")
        for key in clear_keys:
            old = existing_by_key.get(key)
            if old:
                if old["status"] == "已审核":
                    raise ValueError(f"{audited_who(old)} 的工时已审核，不能删除；如需修改请先取消审核")
                conn.execute(
                    "UPDATE rd_work_hour SET is_deleted = 1, updated_at = ? WHERE id = ?",
                    (now, old["id"]),
                )
        for key in ordered:
            row = by_key[key]
            old = existing_by_key.get(key)
            if old and old["status"] == "已审核":
                diffs = audited_diff(old, row)
                if diffs:
                    raise ValueError(f"{audited_who(old)} 的工时已审核，不能修改{'、'.join(diffs)}；如需修改请先取消审核")
                continue
            row["updated_at"] = now
            if old:
                sets = ", ".join(f"{k} = ?" for k in row)
                conn.execute(
                    f"UPDATE rd_work_hour SET {sets} WHERE id = ?",
                    (*row.values(), old["id"]),
                )
            else:
                row.setdefault("status", "待审核")
                row["created_at"] = now
                row["updated_at"] = now
                cols = ", ".join(row.keys())
                marks = ", ".join("?" for _ in row)
                conn.execute(f"INSERT INTO rd_work_hour ({cols}) VALUES ({marks})", tuple(row.values()))

        # 5) 工作日必填硬校验：写入后按日历检查各人员区间内的应填日是否都有工时
        if check_ranges:
            missing_msgs = []
            for rg in check_ranges:
                if not isinstance(rg, dict):
                    continue
                # 普通用户强制校验本人，防止传他人ID绕过/误判
                rg_pid = allowed_person_id if allowed_person_id is not None else rg.get("personId")
                try:
                    missing = workhour_missing_dates(
                        enterprise_id,
                        rg_pid, rg.get("startDate"), rg.get("endDate"),
                        conn=conn,
                    )
                except ValueError:
                    continue
                if missing:
                    pname = conn.execute(
                        "SELECT name FROM rd_person WHERE id = ?", (rg_pid,)
                    ).fetchone()
                    who = pname["name"] if pname else f"人员#{rg_pid}"
                    missing_msgs.append(f"{who}：{'、'.join(missing)}")
            if missing_msgs:
                raise ValueError(
                    "以下工作日尚未登记工时，请补填后再提交：\n" + "；".join(missing_msgs)
                )

        # 6) 工时达标硬校验：应填日的研发+非研发合计须达到每日上限
        if check_full_days:
            insufficient = []
            seen_pairs = set()
            for rg in check_full_days:
                if not isinstance(rg, dict):
                    continue
                rg_pid = allowed_person_id if allowed_person_id is not None else rg.get("personId")
                try:
                    rows = workhour_insufficient_days(
                        enterprise_id, [rg_pid], rg.get("startDate"), rg.get("endDate"), conn=conn,
                    )
                except (ValueError, TypeError):
                    continue
                for x in rows:
                    pair = (x["personId"], x["date"])
                    if pair not in seen_pairs:
                        seen_pairs.add(pair)
                        insufficient.append(x)
            if insufficient:
                limit = get_config("daily_hours_alert", DAILY_HOURS_ALERT, as_float=True)
                lines = [f"{x['personName']} {x['date']} 仅 {x['total']}h，差 {x['gap']}h"
                         for x in insufficient]
                raise ValueError(
                    f"以下工作日研发+非研发合计未达上限 {limit}h，请补足非研发工时后再提交：\n"
                    + "；".join(lines)
                )
        conn.commit()
        return len(by_key)
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def workhour_audit_all(user, body=None, revoke=False):
    """一键审核 / 一键取消审核：把当前审核人「管辖范围」内的工时批量改变审核状态。
    权限由路由层校验（财务负责人 / 研发管理员 / 管理员）。
    revoke=False：待审核 → 已审核；revoke=True：已审核 → 待审核并清空审核人/时间。
    管辖范围（按账号配置）：
      - 管理员：本企业全部人员；
      - 其他审核角色：若配置了审核研发机构或审核组织，则限该节点及其所有下属
        机构/组织下的研发人员；两者都未配置时也按本企业全部（避免无从审核）。
    前端可叠加 projectId/personId/workType/period 进一步收窄范围（所见即所审）；
    body.ids 可限定单条记录（用于单个单据取消审核）。
    返回 {count, scope}，scope=全部/机构/组织/机构+组织。
    """
    body = body or {}
    conn = get_conn()
    try:
        eid = _caller_enterprise(conn, user)
        role = _caller_role(conn, user)
        row = conn.execute(
            "SELECT audit_institution_id, audit_org_id FROM sys_user WHERE id = ?",
            (user["userId"],),
        ).fetchone()
        audit_inst = row["audit_institution_id"] if row else None
        audit_org = row["audit_org_id"] if row else None

        # 界定可审核的人员集合
        person_ids = None  # None = 本企业全部
        scope = "全部"
        if role != "admin" and (audit_inst or audit_org):
            ids = set()
            if audit_inst:
                inst_ids = _descendant_ids("rd_institution", eid, audit_inst)
                if inst_ids:
                    rows = conn.execute(
                        "SELECT id FROM rd_person WHERE is_deleted = 0 AND is_rd_person = 1 "
                        "AND institution_id IN (%s)" % ",".join("?" * len(inst_ids)),
                        inst_ids,
                    ).fetchall()
                    ids.update(r["id"] for r in rows)
            if audit_org:
                org_ids = _descendant_ids("rd_org", eid, audit_org)
                if org_ids:
                    rows = conn.execute(
                        "SELECT id FROM rd_person WHERE is_deleted = 0 "
                        "AND org_id IN (%s)" % ",".join("?" * len(org_ids)),
                        org_ids,
                    ).fetchall()
                    ids.update(r["id"] for r in rows)
            person_ids = list(ids)
            scope = ("机构+组织" if audit_inst and audit_org
                     else ("机构" if audit_inst else "组织"))

        # 构造审核记录筛选（UPDATE 语句不能用表别名，列名不加前缀）
        target_status = '已审核' if revoke else '待审核'
        where = ["is_deleted = 0", "status = '%s'" % target_status]
        params = []
        # 单条记录限定（单个单据取消审核），同样受上面的管辖范围约束
        ids = body.get("ids")
        if isinstance(ids, (list, tuple)) and ids:
            valid_ids = [int(i) for i in ids if str(i).isdigit()]
            if valid_ids:
                where.append("id IN (%s)" % ",".join("?" * len(valid_ids)))
                params.extend(valid_ids)
            else:
                where.append("1 = 0")
        if eid:
            where.append("enterprise_id IS ?")
            params.append(eid)
        if person_ids is not None:
            if not person_ids:
                return ok({"count": 0, "scope": scope}, "管辖范围内暂无待审核工时")
            where.append("person_id IN (%s)" % ",".join("?" * len(person_ids)))
            params.extend(person_ids)
        # 前端叠加的研发机构筛选：含该机构及其所有下级机构的研发人员
        inst_filter = body.get("institutionId")
        if inst_filter not in (None, "", 0, "0"):
            inst_ids = _descendant_ids("rd_institution", eid, int(inst_filter))
            if inst_ids:
                where.append("person_id IN (SELECT id FROM rd_person WHERE institution_id IN (%s))"
                             % ",".join("?" * len(inst_ids)))
                params.extend(inst_ids)
            else:
                where.append("1 = 0")
        for key, col in (("projectId", "project_id"), ("personId", "person_id"),
                         ("workType", "work_type"), ("period", "period")):
            v = body.get(key)
            if v not in (None, "", 0, "0"):
                where.append(f"{col} = ?")
                params.append(v)

        if revoke:
            # 取消审核：回退为待审核，并清空审核人/时间（重新审核会重新写入）
            sql = ("UPDATE rd_work_hour SET status = '待审核', audit_by = NULL, audit_at = NULL "
                   "WHERE " + " AND ".join(where))
            cur = conn.execute(sql, params)
        else:
            now = conn.execute("SELECT datetime('now','localtime') AS n").fetchone()["n"]
            sql = ("UPDATE rd_work_hour SET status = '已审核', audit_by = ?, audit_at = ? "
                   "WHERE " + " AND ".join(where))
            cur = conn.execute(sql, [user["userId"], now] + params)
        count = cur.rowcount
        conn.commit()
        verb = '已取消审核' if revoke else '已审核'
        return ok({"count": count, "scope": scope},
                  f"{verb} {count} 条工时记录（管辖范围：{scope}）")
    finally:
        conn.close()


def create_workhour(body, default_pid=None, enterprise_id=None):
    data = normalize_workhour(body, default_pid, enterprise_id=enterprise_id)
    if enterprise_id:
        data["enterpriseId"] = enterprise_id
    return create_record("rd_work_hour", data)


def update_workhour(body):
    data = dict(body or {})
    rid = data.get("id")
    if not rid:
        raise ValueError("缺少ID")
    conn = get_conn()
    old = conn.execute("SELECT * FROM rd_work_hour WHERE id = ? AND is_deleted = 0", (rid,)).fetchone()
    conn.close()
    if not old:
        raise ValueError("工时记录不存在")
    if old["status"] == "已审核":
        raise ValueError("该工时已审核，不能修改；如需修改请先取消审核")
    body = dict(old)
    body["personId"] = old["person_id"]
    data = normalize_workhour({**row_to_dict(old), **data}, enterprise_id=old["enterprise_id"])
    return update_record("rd_work_hour", data)


def rebuild_month(person_id, period, enterprise_id=None):
    """由工时明细重算某人某月的项目级工时单（项目×月×人各一张）。

    研发工时按项目分组，每个项目一张单：单的 rd_ratio = 该项目研发工时 ÷ 该人该月考勤工时。
    比例统一保存 4 位小数（即百分比后 2 位），显示与分摊计算使用同一精度。
    各项目单 rd_ratio 相加 = 该人月研发占比，故「薪资×各单 rd_ratio」与
    「薪资×研发占比再按项目占比拆分」完全等价，且一人多项目可各自独立锁定/分摊。
    project_id=0 的单承载该月非研发工时（rd_hours=0，不参与分摊）。
    已锁定的单不改动数值，仅保留其冻结的分摊口径。返回生成的项目单列表。
    """
    conn = get_conn()
    rows = conn.execute(
        "SELECT h.project_id, h.hours, h.work_type, h.enterprise_id, p.project_name "
        "FROM rd_work_hour h LEFT JOIN rd_project p ON p.id = h.project_id "
        "WHERE h.person_id = ? AND h.period = ? AND h.is_deleted = 0",
        (person_id, period),
    ).fetchall()
    if not enterprise_id:
        for r in rows:
            if r["enterprise_id"]:
                enterprise_id = r["enterprise_id"]
                break
    total = sum((r["hours"] or 0) for r in rows)
    rd = sum((r["hours"] or 0) for r in rows if r["work_type"] == "研发")
    non_rd = total - rd
    # 双口径分母：考勤工时（含审批加班）与制度工时（应填日×每日阈值）
    y, mo = int(period[:4]), int(period[5:7])
    last = (datetime(y + (1 if mo == 12 else 0), 1 if mo == 12 else mo + 1, 1)
            - timedelta(days=1)).strftime("%Y-%m-%d")
    basis = workhour_day_basis(enterprise_id, [person_id], f"{period}-01", last)
    slots = list((basis.get("days") or {}).get(str(person_id), {}).values())
    limit_day = get_config("daily_hours_alert", DAILY_HOURS_ALERT, as_float=True)
    att = round(sum((s.get("attendedHours") or 0) for s in slots), 2)
    inst = round(sum(limit_day for s in slots if s.get("required")), 2)
    caliber = allocation_caliber()

    # 按项目汇总研发工时
    dist = {}
    for r in rows:
        if r["work_type"] == "研发" and r["project_id"]:
            d = dist.setdefault(r["project_id"], {"project_id": r["project_id"],
                                "project_name": r["project_name"] or "", "hours": 0})
            d["hours"] += r["hours"] or 0
    # 已有单的状态/口径（按项目索引），锁定的单不覆盖数值
    existing = {}
    for x in conn.execute(
        "SELECT * FROM rd_timesheet_month WHERE person_id=? AND period=? AND is_deleted=0",
        (person_id, period),
    ).fetchall():
        existing[x["project_id"]] = x
    conn.close()

    targets = []
    for d in sorted(dist.values(), key=lambda x: -x["hours"]):
        h = round(d["hours"], 2)
        targets.append({
            "project_id": d["project_id"], "project_name": d["project_name"],
            "rd_hours": h, "non_rd_hours": 0, "total_hours": h,
            # 统一到百分比后 2 位，即小数 4 位；与前端展示、分摊计算精度一致
            "ratio_att": round(h / att, 4) if att > 0 else 0,
            "ratio_inst": round(h / inst, 4) if inst > 0 else 0,
        })
    if not targets and non_rd > 0:
        # 该月只有非研发工时：保留一张非项目单
        targets.append({
            "project_id": 0, "project_name": "（仅非研发）",
            "rd_hours": 0, "non_rd_hours": round(non_rd, 2), "total_hours": round(non_rd, 2),
            "ratio_att": 0, "ratio_inst": 0,
        })

    now_keys = {t["project_id"] for t in targets}
    conn = get_conn()
    saved = []
    for t in targets:
        old = existing.get(t["project_id"])
        if old and old["status"] == "已锁定":
            saved.append({"id": old["id"], "projectId": t["project_id"],
                          "projectName": t["project_name"], "hours": t["rd_hours"],
                          "locked": True, "status": "已锁定"})
            continue
        frozen = (old["allocation_caliber"] if old and old["allocation_caliber"] else caliber)
        rd_ratio = t["ratio_att"] if frozen == "attendance" else t["ratio_inst"]
        vals = (t["total_hours"], t["rd_hours"], t["non_rd_hours"], rd_ratio,
                att, inst, t["ratio_att"], t["ratio_inst"], frozen)
        if old:
            conn.execute(
                "UPDATE rd_timesheet_month SET total_hours=?, rd_hours=?, non_rd_hours=?, rd_ratio=?, "
                "attendance_hours=?, institutional_hours=?, rd_ratio_attendance=?, "
                "rd_ratio_institutional=?, allocation_caliber=?, project_name=?, "
                "updated_at=datetime('now','localtime') WHERE id=?",
                (*vals, t["project_name"], old["id"]))
            mid = old["id"]
        else:
            cur = conn.execute(
                "INSERT INTO rd_timesheet_month (person_id, period, project_id, project_name, enterprise_id, "
                "total_hours, rd_hours, non_rd_hours, rd_ratio, attendance_hours, institutional_hours, "
                "rd_ratio_attendance, rd_ratio_institutional, allocation_caliber, status) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'草稿')",
                (person_id, period, t["project_id"], t["project_name"], enterprise_id, *vals))
            mid = cur.lastrowid
        saved.append({"id": mid, "projectId": t["project_id"], "projectName": t["project_name"],
                      "hours": t["rd_hours"], "locked": False, "status": "草稿"})
    # 删除该项目月已无工时对应的旧单（软删）
    for pid, old in existing.items():
        if pid not in now_keys:
            conn.execute("UPDATE rd_timesheet_month SET is_deleted=1, updated_at=datetime('now','localtime') WHERE id=?",
                         (old["id"],))
    conn.commit()
    conn.close()
    return {"totalHours": total, "rdHours": rd, "nonRdHours": non_rd,
            "attendanceHours": att, "institutionalHours": inst,
            "allocationCaliber": caliber, "sheets": saved}


def timesheet_list(enterprise_id, period=None, person_id=None, status=None,
                   project_id=None, locked=None, submitted=None, period_from=None, period_to=None):
    """工时单列表：项目级单。默认按 项目→月份→人员 排序。
    locked/submitted 取值 'yes'/'no'，用于「是否已锁定/是否已提交」独立筛选。"""
    conn = get_conn()
    conds, params = ["m.is_deleted = 0"], []
    if enterprise_id:
        conds.append("m.enterprise_id IS ?"); params.append(enterprise_id)
    if period:
        conds.append("m.period = ?"); params.append(period)
    if period_from:
        conds.append("m.period >= ?"); params.append(period_from)
    if period_to:
        conds.append("m.period <= ?"); params.append(period_to)
    if person_id:
        conds.append("m.person_id = ?"); params.append(person_id)
    if project_id:
        conds.append("m.project_id = ?"); params.append(project_id)
    if status:
        conds.append("m.status = ?"); params.append(status)
    if locked == "yes":
        conds.append("m.status = '已锁定'")
    elif locked == "no":
        conds.append("m.status <> '已锁定'")
    if submitted == "yes":
        conds.append("m.status IN ('已提交','已锁定')")
    elif submitted == "no":
        conds.append("m.status = '草稿'")
    # 委外（委托研发）项目不涉及人工分摊，不出现在工时单
    conds.append("NOT EXISTS (SELECT 1 FROM rd_project pr WHERE pr.id = m.project_id "
                 "AND pr.project_type = '委托研发')")
    rows = conn.execute(
        "SELECT m.*, p.name AS person_name FROM rd_timesheet_month m "
        "LEFT JOIN rd_person p ON p.id = m.person_id WHERE " + " AND ".join(conds) +
        " ORDER BY m.project_name ASC, m.project_id ASC, m.period DESC, p.name ASC", params,
    ).fetchall()
    conn.close()
    return {"records": [row_to_dict(r) for r in rows]}


def timesheet_periods(enterprise_id):
    """返回所有有工时发生的月份（YYYY-MM，倒序），供工时单月份下拉。"""
    conn = get_conn()
    params = []
    sql = "SELECT DISTINCT substr(work_date,1,7) AS period FROM rd_work_hour WHERE is_deleted=0 AND work_date IS NOT NULL"
    if enterprise_id:
        sql += " AND enterprise_id IS ?"; params.append(enterprise_id)
    sql += " ORDER BY period DESC"
    rows = conn.execute(sql, params).fetchall()
    conn.close()
    return {"periods": [r["period"] for r in rows if r["period"]]}


def timesheet_readiness(enterprise_id, period=None):
    """工时单制作前置校验：项目工时登记完成情况（宽松口径）。

    对每个「有效期内」的项目（起止日期覆盖所选月份，或当前时间在项目周期内），
    取其 members 中的在册研发人员，检查该人是否有该项目的已审核工时记录。
    口径：只要项目有效期内有该人该项目的已审核工时即算完成（不逐日核对）。
    返回总体完成度指标 + 未完成清单（项目/人员/原因），供前端阻断与提示。
    """
    conn = get_conn()
    try:
        # 在册研发人员白名单
        active_rd = {r["id"]: r["name"] for r in conn.execute(
            "SELECT id, name FROM rd_person WHERE is_deleted=0 AND is_rd_person=1").fetchall()}
        # 有效项目：未删除；有起止日期时按所选月份或今天落入区间
        today = datetime.now().strftime("%Y-%m-%d")
        check_date = f"{period}-15" if period else today
        projects = conn.execute(
            "SELECT id, project_name, start_date, end_date, members FROM rd_project "
            "WHERE is_deleted=0 AND enterprise_id IS ? "
            "AND (project_type IS NULL OR project_type <> '委托研发')", (enterprise_id,),
        ).fetchall()
        # 按 人×项目 统计工时总条数与已审核条数：必须全部已审核才算完成
        rec_stat = {}
        for r in conn.execute(
            "SELECT person_id, project_id, COUNT(*) AS total, "
            "SUM(CASE WHEN status='已审核' THEN 1 ELSE 0 END) AS audited "
            "FROM rd_work_hour WHERE is_deleted=0 AND work_type='研发' AND project_id IS NOT NULL "
            "GROUP BY person_id, project_id",
        ).fetchall():
            rec_stat[(r["person_id"], r["project_id"])] = (r["total"], r["audited"] or 0)
        total_pairs = done_pairs = pending_records = 0
        project_total = project_ready = 0
        pending = []
        project_details = []
        for p in projects:
            start, end = p["start_date"], p["end_date"]
            if start and check_date < start or end and check_date > end:
                continue  # 所选月份/当前不在项目有效期
            members = [pid for pid in _project_member_ids(p["members"]) if pid in active_rd]
            if not members:
                # 无在册研发成员的项目不纳入完成度，单独标注
                project_details.append({"projectId": p["id"], "projectName": p["project_name"],
                                        "total": 0, "done": 0, "ready": None, "noMembers": True})
                continue
            project_total += 1
            p_done = 0
            for pid in members:
                total_pairs += 1
                total, done_cnt = rec_stat.get((pid, p["id"]), (0, 0))
                if total > 0 and done_cnt == total:
                    done_pairs += 1; p_done += 1
                else:
                    if total == 0:
                        reason = "项目有效期内无该人员的本项目工时记录"
                    else:
                        n = int(total - done_cnt)
                        pending_records += n
                        reason = f"有 {n} 条工时记录未审核，请完成审批"
                    pending.append({"projectId": p["id"], "projectName": p["project_name"],
                                    "personId": pid, "personName": active_rd[pid],
                                    "reason": reason})
            ready = (p_done == len(members))
            if ready:
                project_ready += 1
            project_details.append({"projectId": p["id"], "projectName": p["project_name"],
                                    "total": len(members), "done": p_done, "ready": ready,
                                    "noMembers": False, "memberNames": [active_rd[m] for m in members]})
        ratio = round(done_pairs / total_pairs, 6) if total_pairs > 0 else (1 if project_total == 0 else 0)
        return {
            "ready": not pending,
            "period": period,
            "projectTotal": project_total, "projectReady": project_ready, "projectPending": project_total - project_ready,
            "pairTotal": total_pairs, "pairDone": done_pairs, "pairPending": total_pairs - done_pairs,
            "pendingRecords": pending_records,
            "ratio": ratio, "projects": project_details, "pending": pending,
        }
    finally:
        conn.close()


def timesheet_month_status(enterprise_id, project_id=None):
    """按月份×项目统计工时登记完成状态，供工时单月份选择器标注。

    对每个有研发项目工时的月份，按项目有效期取在册研发成员，
    检查该月是否有该人该项目的已审核工时：全部完成=complete，部分=partial，无=none。
    无工时数据的月份不返回，前端据此禁用，避免选到查不到结果的月份。
    """
    conn = get_conn()
    try:
        active_rd = {r["id"]: r["name"] for r in conn.execute(
            "SELECT id, name FROM rd_person WHERE is_deleted=0 AND is_rd_person=1").fetchall()}
        period_sql = ("SELECT DISTINCT period FROM rd_work_hour WHERE is_deleted=0 "
                      "AND work_type='研发' AND project_id IS NOT NULL AND period IS NOT NULL AND period<>''")
        period_params = []
        if project_id:
            period_sql += " AND project_id = ?"
            period_params.append(project_id)
        periods = [r["period"] for r in conn.execute(period_sql + " ORDER BY period", period_params)]
        # 按 月×人×项目 统计总条数与已审核条数，全部审核才算完成
        rec_stat = {}
        for r in conn.execute(
            "SELECT period, person_id, project_id, COUNT(*) AS total, "
            "SUM(CASE WHEN status='已审核' THEN 1 ELSE 0 END) AS audited "
            "FROM rd_work_hour WHERE is_deleted=0 AND work_type='研发' AND project_id IS NOT NULL "
            "GROUP BY period, person_id, project_id"):
            rec_stat[(r["period"], r["person_id"], r["project_id"])] = (r["total"], r["audited"] or 0)
        sql = ("SELECT id, project_name, start_date, end_date, members FROM rd_project "
               "WHERE is_deleted=0 AND enterprise_id IS ? "
               "AND (project_type IS NULL OR project_type <> '委托研发')")
        params = [enterprise_id]
        if project_id:
            sql += " AND id = ?"
            params.append(project_id)
        projects = conn.execute(sql, params).fetchall()
        months = {}
        for period in periods:
            check_date = period + "-15"
            pair_total = pair_done = proj_total = proj_ready = 0
            for p in projects:
                start, end = p["start_date"], p["end_date"]
                if (start and check_date < start) or (end and check_date > end):
                    continue
                members = [pid for pid in _project_member_ids(p["members"]) if pid in active_rd]
                if not members:
                    continue
                proj_total += 1
                done = 0
                for pid in members:
                    pair_total += 1
                    total, done_cnt = rec_stat.get((period, pid, p["id"]), (0, 0))
                    if total > 0 and done_cnt == total:
                        pair_done += 1
                        done += 1
                if done == len(members):
                    proj_ready += 1
            if pair_total and pair_done == pair_total:
                state = "complete"
            elif pair_done > 0:
                state = "partial"
            else:
                state = "none"
            months[period] = {"state": state, "pairTotal": pair_total, "pairDone": pair_done,
                              "projectTotal": proj_total, "projectReady": proj_ready}
        return {"months": months, "periods": periods}
    finally:
        conn.close()


def timesheet_detail(month_id, enterprise_id=None):
    conn = get_conn()
    m = conn.execute(
        "SELECT m.*, p.name AS person_name FROM rd_timesheet_month m "
        "LEFT JOIN rd_person p ON p.id = m.person_id WHERE m.id = ? AND m.is_deleted = 0", (month_id,)
    ).fetchone()
    if not m:
        conn.close()
        return None
    snaps = conn.execute(
        "SELECT * FROM rd_timesheet_snapshot WHERE month_id = ? ORDER BY hours DESC", (month_id,)
    ).fetchall()
    audits = conn.execute(
        "SELECT * FROM rd_timesheet_audit WHERE month_id = ? ORDER BY created_at DESC", (month_id,)
    ).fetchall()
    conn.close()
    result = row_to_dict(m)
    # 项目级单：本单即对应一个项目，直接展示其工时；已锁定时展示冻结快照数值
    if snaps:
        result["project"] = {"projectId": m["project_id"], "projectName": m["project_name"],
                             "hours": snaps[0]["hours"], "ratio": snaps[0]["ratio"]}
        result["source"] = "snapshot"
    else:
        result["project"] = {"projectId": m["project_id"], "projectName": m["project_name"],
                             "hours": m["rd_hours"], "ratio": m["rd_ratio"]}
        result["source"] = "live"
    result["audits"] = [row_to_dict(a) for a in audits]
    return result


def _require_rd_admin(conn, user):
    """校验当前用户是否研发管理员/管理员（锁定/解锁等高权限操作）。"""
    row = conn.execute("SELECT role FROM sys_user WHERE id = ?", (user["userId"],)).fetchone()
    role = row["role"] if row else "user"
    if role not in ("admin", "rd_admin"):
        raise PermissionError("仅管理员或研发管理员可执行此操作")
    return role


def timesheet_submit(body, user):
    month_id = (body or {}).get("monthId") or (body or {}).get("id")
    if not month_id:
        return err("缺少工时单ID")
    conn = get_conn()
    try:
        _require_rd_admin(conn, user)
        m = conn.execute("SELECT * FROM rd_timesheet_month WHERE id = ?", (month_id,)).fetchone()
        if not m:
            return err("工时单不存在", 404)
        if m["status"] == "已锁定":
            return err("已锁定的工时单不可提交")
        conn.execute(
            "UPDATE rd_timesheet_month SET status='已提交', submitted_at=datetime('now','localtime'), "
            "updated_at=datetime('now','localtime') WHERE id=?", (month_id,))
        conn.execute(
            "INSERT INTO rd_timesheet_audit (month_id, person_id, period, action, operator_id, enterprise_id) "
            "VALUES (?,?,?,'提交',?,?)",
            (month_id, m["person_id"], m["period"], user["userId"], m["enterprise_id"]))
        conn.commit()
    except PermissionError as e:
        conn.close()
        return err(str(e), 403)
    finally:
        if conn:
            try:
                conn.close()
            except Exception:
                pass
    return ok(None, "已提交")


def timesheet_lock(body, user):
    month_id = (body or {}).get("monthId") or (body or {}).get("id")
    if not month_id:
        return err("缺少工时单ID")
    conn = get_conn()
    try:
        role = _require_rd_admin(conn, user)
        m = conn.execute("SELECT * FROM rd_timesheet_month WHERE id = ?", (month_id,)).fetchone()
        if not m:
            return err("工时单不存在", 404)
        if m["status"] == "已锁定":
            return err("该工时单已锁定")
        # 锁定前重算该项目单的最新口径，再冻结本单快照（仅本项目一条）
        rebuild_month(m["person_id"], m["period"], m["enterprise_id"])
        _freeze_timesheet_snapshot(conn, m, user)
        conn.commit()
    except PermissionError as e:
        conn.close()
        return err(str(e), 403)
    except Exception as e:
        conn.close()
        return err("锁定失败：" + str(e))
    finally:
        if conn:
            try:
                conn.close()
            except Exception:
                pass
    return ok(None, "已锁定，明细转为只读")


def timesheet_unlock(body, user):
    data = body or {}
    month_id = data.get("monthId") or data.get("id")
    reason = (data.get("reason") or "").strip()
    if not month_id:
        return err("缺少工时单ID")
    if not reason:
        return err("解锁必须填写原因（留痕）")
    conn = get_conn()
    try:
        _require_rd_admin(conn, user)
        m = conn.execute("SELECT * FROM rd_timesheet_month WHERE id = ?", (month_id,)).fetchone()
        if not m:
            return err("工时单不存在", 404)
        conn.execute(
            "UPDATE rd_timesheet_month SET status='草稿', locked_at=NULL, locked_by=NULL, "
            "updated_at=datetime('now','localtime') WHERE id=?", (month_id,))
        conn.execute("DELETE FROM rd_timesheet_snapshot WHERE month_id = ?", (month_id,))
        conn.execute(
            "INSERT INTO rd_timesheet_audit (month_id, person_id, period, action, reason, operator_id, enterprise_id) "
            "VALUES (?,?,?,'解锁',?,?,?)",
            (month_id, m["person_id"], m["period"], reason, user["userId"], m["enterprise_id"]))
        # 解锁后清除该月人工费分摊结果，避免沿用旧快照；已审核记录保留（需先取消审核）
        conn.execute(
            "UPDATE rd_labor_allocation SET is_deleted=1 "
            "WHERE person_id=? AND period=? AND audit_status != '已审核'",
            (m["person_id"], m["period"]))
        conn.commit()
    except PermissionError as e:
        conn.close()
        return err(str(e), 403)
    finally:
        if conn:
            try:
                conn.close()
            except Exception:
                pass
    return ok(None, "已解锁，可继续编辑明细")


def _timesheet_batch_scope(body, enterprise_id, extra_conds=None):
    """批量操作的作用范围：与工时单列表使用同一套筛选条件，避免按钮与列表口径不一致。"""
    body = body or {}
    conds = ["m.is_deleted = 0"]
    params = []
    if enterprise_id:
        conds.append("m.enterprise_id IS ?"); params.append(enterprise_id)
    period = str(body.get("period") or "").strip() or None
    project_id = body.get("projectId") or body.get("project_id")
    locked = str(body.get("locked") or "").strip() or None
    submitted = str(body.get("submitted") or "").strip() or None
    if period:
        conds.append("m.period = ?"); params.append(period)
    if project_id:
        conds.append("m.project_id = ?"); params.append(project_id)
    if locked == "yes":
        conds.append("m.status = '已锁定'")
    elif locked == "no":
        conds.append("m.status <> '已锁定'")
    if submitted == "yes":
        conds.append("m.status IN ('已提交','已锁定')")
    elif submitted == "no":
        conds.append("m.status = '草稿'")
    # 委外项目不涉及人工分摊，与列表口径一致
    conds.append("NOT EXISTS (SELECT 1 FROM rd_project pr WHERE pr.id = m.project_id "
                 "AND pr.project_type = '委托研发')")
    for c in (extra_conds or []):
        conds.append(c)
    return " AND ".join(conds), params, period


def _freeze_timesheet_snapshot(conn, m, user):
    """冻结该单快照并置为已锁定（重算由调用方在同一写事务前完成）。"""
    m2 = conn.execute("SELECT * FROM rd_timesheet_month WHERE id = ?", (m["id"],)).fetchone()
    conn.execute("DELETE FROM rd_timesheet_snapshot WHERE month_id = ?", (m["id"],))
    ratio = m2["rd_ratio"] if m2 and m2["rd_ratio"] is not None else 0
    conn.execute(
        "INSERT INTO rd_timesheet_snapshot (month_id, person_id, period, project_id, project_name, "
        "hours, ratio, enterprise_id) VALUES (?,?,?,?,?,?,?,?)",
        (m["id"], m["person_id"], m["period"], m["project_id"], m["project_name"] or "",
         m2["rd_hours"] if m2 else 0, ratio, m["enterprise_id"]))
    conn.execute(
        "UPDATE rd_timesheet_month SET status='已锁定', locked_at=datetime('now','localtime'), "
        "locked_by=?, updated_at=datetime('now','localtime') WHERE id=?", (user["userId"], m["id"]))
    conn.execute(
        "INSERT INTO rd_timesheet_audit (month_id, person_id, period, action, operator_id, enterprise_id) "
        "VALUES (?,?,?,'锁定',?,?)",
        (m["id"], m["person_id"], m["period"], user["userId"], m["enterprise_id"]))


def timesheet_batch_submit(body, user, enterprise_id=None):
    """一键提交：按当前筛选条件将范围内的草稿工时单批量提交（已提交/已锁定跳过）。"""
    conn = get_conn()
    try:
        _require_rd_admin(conn, user)
        where, params, period = _timesheet_batch_scope(body, enterprise_id, ["m.status = '草稿'"])
        rows = conn.execute(
            "SELECT m.* FROM rd_timesheet_month m WHERE " + where, params).fetchall()
        for m in rows:
            conn.execute(
                "UPDATE rd_timesheet_month SET status='已提交', "
                "submitted_at=datetime('now','localtime'), updated_at=datetime('now','localtime') WHERE id=?",
                (m["id"],))
            conn.execute(
                "INSERT INTO rd_timesheet_audit (month_id, person_id, period, action, operator_id, enterprise_id) "
                "VALUES (?,?,?,'提交',?,?)",
                (m["id"], m["person_id"], m["period"], user["userId"], m["enterprise_id"]))
        conn.commit()
    except PermissionError as e:
        conn.close()
        return err(str(e), 403)
    except Exception as e:
        conn.close()
        return err("一键提交失败：" + str(e))
    finally:
        if conn:
            try:
                conn.close()
            except Exception:
                pass
    return ok({"submitted": len(rows), "period": period}, "已提交 " + str(len(rows)) + " 张工时单")


def timesheet_batch_lock(body, user, enterprise_id=None):
    """一键锁定：按当前筛选条件将范围内未锁定的工时单批量冻结快照并锁定。"""
    conn = get_conn()
    try:
        _require_rd_admin(conn, user)
        where, params, period = _timesheet_batch_scope(body, enterprise_id, ["m.status <> '已锁定'"])
        rows = conn.execute(
            "SELECT m.* FROM rd_timesheet_month m WHERE " + where, params).fetchall()
        if rows:
            # 同一人同月只需重算一次（rebuild_month 覆盖该项目月全部单）
            seen = set()
            for m in rows:
                k = (m["person_id"], m["period"], m["enterprise_id"])
                if k in seen:
                    continue
                seen.add(k)
                rebuild_month(m["person_id"], m["period"], m["enterprise_id"])
            # 重算后重新取数，跳过已被软删的单
            for m in rows:
                cur = conn.execute(
                    "SELECT * FROM rd_timesheet_month WHERE id=? AND is_deleted=0", (m["id"],)).fetchone()
                if cur and cur["status"] != "已锁定":
                    _freeze_timesheet_snapshot(conn, cur, user)
        conn.commit()
    except PermissionError as e:
        conn.close()
        return err(str(e), 403)
    except Exception as e:
        conn.close()
        return err("一键锁定失败：" + str(e))
    finally:
        if conn:
            try:
                conn.close()
            except Exception:
                pass
    return ok({"locked": len(rows), "period": period}, "已锁定 " + str(len(rows)) + " 张工时单")


def timesheet_batch_unlock(body, user, enterprise_id=None):
    """一键解锁：按当前筛选条件批量解锁已锁定工时单，统一使用一次录入的解锁原因。"""
    data = body or {}
    reason = str(data.get("reason") or "").strip()
    if not reason:
        return err("解锁必须填写原因（留痕）")
    conn = get_conn()
    try:
        _require_rd_admin(conn, user)
        where, params, period = _timesheet_batch_scope(data, enterprise_id, ["m.status = '已锁定'"])
        rows = conn.execute(
            "SELECT m.* FROM rd_timesheet_month m WHERE " + where, params).fetchall()
        for m in rows:
            conn.execute(
                "UPDATE rd_timesheet_month SET status='草稿', locked_at=NULL, locked_by=NULL, "
                "updated_at=datetime('now','localtime') WHERE id=?", (m["id"],))
            conn.execute("DELETE FROM rd_timesheet_snapshot WHERE month_id = ?", (m["id"],))
            conn.execute(
                "INSERT INTO rd_timesheet_audit (month_id, person_id, period, action, reason, operator_id, enterprise_id) "
                "VALUES (?,?,?,'解锁',?,?,?)",
                (m["id"], m["person_id"], m["period"], reason, user["userId"], m["enterprise_id"]))
            # 解锁后清除该月人工费分摊结果；已审核记录保留（需先取消审核）
            conn.execute(
                "UPDATE rd_labor_allocation SET is_deleted=1 "
                "WHERE person_id=? AND period=? AND audit_status != '已审核'",
                (m["person_id"], m["period"]))
        conn.commit()
    except PermissionError as e:
        conn.close()
        return err(str(e), 403)
    except Exception as e:
        conn.close()
        return err("一键解锁失败：" + str(e))
    finally:
        if conn:
            try:
                conn.close()
            except Exception:
                pass
    return ok({"unlocked": len(rows), "period": period}, "已解锁 " + str(len(rows)) + " 张工时单")


def timesheet_batch_recalc(enterprise_id=None, period=None):
    """批量重算：按 person×period 扫描有工时记录者，重算其项目级工时单；返回处理条数。
    指定 period 时只重算该月。已锁定的单不会被改动数值。"""
    conn = get_conn()
    sql = ("SELECT DISTINCT h.person_id, h.period FROM rd_work_hour h WHERE h.is_deleted = 0 "
           "AND h.period IS NOT NULL AND h.period <> ''")
    params = []
    if enterprise_id:
        sql += (" AND h.enterprise_id IS ?")
        params.append(enterprise_id)
    if period:
        sql += " AND h.period = ?"
        params.append(period)
    rows = conn.execute(sql, params).fetchall()
    conn.close()
    n = 0
    for r in rows:
        eid = enterprise_id
        if not eid:
            conn2 = get_conn()
            pe = conn2.execute(
                "SELECT enterprise_id FROM rd_work_hour WHERE person_id=? AND period=? "
                "AND enterprise_id IS NOT NULL LIMIT 1", (r["person_id"], r["period"])).fetchone()
            conn2.close()
            eid = pe["enterprise_id"] if pe else None
        rebuild_month(r["person_id"], r["period"], eid)
        n += 1
    return {"recalculated": n}


# ============================================================================
# 人员薪资台账 + 人工费自动分摊（工时驱动）
# ============================================================================

def salary_total(row):
    return (row["salary"] or 0) + (row["social_insurance"] or 0) + \
           (row["housing_fund"] or 0) + (row["other"] or 0)


def salary_list(enterprise_id, period=None, person_id=None, institution_id=None, org_id=None,
                audit_status=None):
    """薪资台账列表：支持按研发机构（含下级）与所属组织（含下级）筛选，并回传凭证与审核信息。"""
    conn = get_conn()
    conds, params = ["s.is_deleted = 0"], []
    if enterprise_id:
        conds.append("s.enterprise_id IS ?"); params.append(enterprise_id)
    if period:
        conds.append("s.period = ?"); params.append(period)
    if person_id:
        conds.append("s.person_id = ?"); params.append(person_id)
    if audit_status:
        conds.append("s.audit_status = ?"); params.append(audit_status)
    if org_id:
        org_ids = _descendant_ids("rd_org", enterprise_id, org_id)
        if not org_ids:
            conn.close()
            return {"records": []}
        conds.append("p.org_id IN (%s)" % ",".join("?" * len(org_ids)))
        params.extend(org_ids)
    if institution_id:
        inst_rows = conn.execute(
            "SELECT id, parent_id FROM rd_institution WHERE is_deleted = 0 "
            "AND enterprise_id IS ?", (enterprise_id,)
        ).fetchall()
        children = {}
        for ir in inst_rows:
            children.setdefault(ir["parent_id"], []).append(ir["id"])
        ids, queue = set(), [int(institution_id)]
        while queue:
            cur = queue.pop()
            if cur in ids:
                continue
            ids.add(cur)
            queue.extend(children.get(cur, []))
        placeholders = ",".join("?" * len(ids))
        conds.append("p.institution_id IN (%s)" % placeholders)
        params.extend(sorted(ids))
    rows = conn.execute(
        "SELECT s.*, p.name AS person_name, p.is_rd_person, p.org_id, p.institution_id, "
        "p.person_type "
        "FROM rd_person_salary s LEFT JOIN rd_person p ON p.id = s.person_id WHERE " +
        " AND ".join(conds) + " ORDER BY s.period DESC, p.name ASC", params,
    ).fetchall()
    inst_rows = conn.execute(
        "SELECT id, parent_id, name FROM rd_institution WHERE is_deleted = 0 "
        "AND enterprise_id IS ?", (enterprise_id,)
    ).fetchall()
    org_rows = conn.execute(
        "SELECT id, parent_id, name FROM rd_org WHERE is_deleted = 0 "
        "AND enterprise_id IS ?", (enterprise_id,)
    ).fetchall()
    # 审核/取消审核人展示姓名
    audit_uids = set()
    for r in rows:
        for k in ("audit_by", "audit_revoke_by"):
            if r[k]:
                audit_uids.add(r[k])
    audit_names = {}
    if audit_uids:
        urows = conn.execute(
            "SELECT id, real_name, username FROM sys_user WHERE id IN (%s)"
            % ",".join("?" * len(audit_uids)), list(audit_uids)).fetchall()
        audit_names = {u["id"]: (u["real_name"] or u["username"]) for u in urows}
    conn.close()
    inst_map = {r["id"]: r for r in inst_rows}
    org_map = {r["id"]: r for r in org_rows}

    def path_of(node_map, nid):
        parts, seen, cur = [], set(), nid
        while cur and cur in node_map and cur not in seen:
            seen.add(cur)
            parts.append(node_map[cur]["name"])
            cur = node_map[cur]["parent_id"]
        return " / ".join(reversed(parts)) if parts else ""

    records = []
    for r in rows:
        d = row_to_dict(r)
        d["total"] = salary_total(r)
        d["institutionId"] = r["institution_id"]
        d["institutionPath"] = path_of(inst_map, r["institution_id"])
        d["orgId"] = r["org_id"]
        d["orgPath"] = path_of(org_map, r["org_id"])
        d["voucherNo"] = r["voucher_no"] or ""
        d["voucherDate"] = r["voucher_date"] or ""
        d["personType"] = normalize_person_type(r["person_type"])
        d["auditByName"] = audit_names.get(r["audit_by"], "") if r["audit_by"] else ""
        d["auditRevokeByName"] = audit_names.get(r["audit_revoke_by"], "") if r["audit_revoke_by"] else ""
        records.append(d)
    return {"records": records}


def _months_between(start_date, end_date):
    """把起止日期（YYYY-MM-DD 或 YYYY-MM）展开为其覆盖的 YYYY-MM 列表；缺日期或倒置返回空。"""
    def ym(s):
        m = re.match(r"^(\d{4})-(\d{2})", str(s or ""))
        if not m:
            return None
        y, mo = int(m.group(1)), int(m.group(2))
        return (y, mo) if 1 <= mo <= 12 else None
    a, b = ym(start_date), ym(end_date)
    if not a or not b or a > b:
        return []
    out = []
    y, mo = a
    while (y, mo) <= b and len(out) < 600:  # 防御异常超长周期
        out.append("%04d-%02d" % (y, mo))
        mo += 1
        if mo == 13:
            y, mo = y + 1, 1
    return out


def salary_summary(enterprise_id, institution_id=None, org_id=None, period=None):
    """薪资填报进度统计（项目口径，与页面筛选无关）。
    口径：
    - 人员 = 全部有效项目 members 中的研发人员（以 rd_person.is_rd_person=1 且未删除为准），去重
    - 月份 = 上述人员参与项目的 start_date~end_date 覆盖月份并集（全部显示）
    - 应填 = 该月处于其参与项目周期内的研发人员数
    - 已填 = 应填人员中该月有有效薪资记录（is_deleted=0）的人数
    - 剩余 = max(应填 - 已填, 0)
    institution_id / org_id / period 仅为兼容旧调用保留，不参与统计。
    """
    conn = get_conn()
    try:
        projects = conn.execute(
            "SELECT start_date, end_date, members FROM rd_project "
            "WHERE is_deleted = 0 AND enterprise_id IS ?", (enterprise_id,)).fetchall()
        # 研发人员身份以 rd_person 表为准（members 里的 isRdPerson 是项目保存时的快照）。
        # 项目已按 enterprise_id 过滤，成员天然属于本企业，无需再按企业筛人员。
        rd_ids = {r["id"] for r in conn.execute(
            "SELECT id FROM rd_person WHERE is_deleted = 0 AND is_rd_person = 1").fetchall()}
        # person -> 应填月份集合
        person_months = {}
        all_months = set()
        for pr in projects:
            try:
                members = json.loads(pr["members"] or "[]") or []
            except Exception:
                members = []
            pids = []
            for m in members:
                pid = m.get("personId") if isinstance(m, dict) else m
                try:
                    pid = int(pid)
                except (TypeError, ValueError):
                    continue
                if pid in rd_ids:
                    pids.append(pid)
            if not pids:
                continue
            months = _months_between(pr["start_date"], pr["end_date"])
            if not months:
                continue
            all_months.update(months)
            for pid in pids:
                person_months.setdefault(pid, set()).update(months)
        # 已填：仅统计应填人员，且只在其应填月份内计数
        filled_map = {}
        if person_months:
            placeholders = ",".join("?" * len(person_months))
            srows = conn.execute(
                "SELECT DISTINCT period, person_id FROM rd_person_salary "
                "WHERE is_deleted = 0 AND person_id IN (%s)" % placeholders,
                list(person_months.keys())).fetchall()
            for r in srows:
                if r["period"]:
                    filled_map.setdefault(str(r["period"])[:7], set()).add(r["person_id"])
        rows = []
        for m in sorted(all_months, reverse=True):
            expected_ids = {pid for pid, months in person_months.items() if m in months}
            filled = len(expected_ids & filled_map.get(m, set()))
            rows.append({"period": m, "expected": len(expected_ids),
                         "filled": filled, "remaining": max(0, len(expected_ids) - filled),
                         # 该月参与项目的研发人员 id，供薪资录入弹窗按月份过滤人员下拉
                         "personIds": sorted(expected_ids)})
        return {"rows": rows, "expected": len(person_months)}
    finally:
        conn.close()


def salary_save(body, enterprise_id=None, check_docs=True):
    """按 person+period upsert 薪资记录，仅研发人员的基数可进入加计扣除分摊。
    check_docs=True（单条录入）时校验归集要素必传；批量导入传 False 跳过附件校验。
    注意：连接必须用 try/finally 兜底关闭，否则任何异常都会留下未提交写事务，锁死整个库。"""
    data = body or {}
    pid = data.get("personId")
    # period 规整为 YYYY-MM
    period = str(data.get("period") or "")[:7]
    if not pid or not period or len(period) != 7:
        return err("缺少人员或月份（YYYY-MM）")
    conn = get_conn()
    try:
        prow = conn.execute(
            "SELECT is_rd_person, name, person_type, attachments FROM rd_person "
            "WHERE id=? AND is_deleted=0", (pid,)
        ).fetchone()
        if not prow:
            return err("人员不存在")
        # 软删除记录仍占用 UNIQUE(person_id, period)：必须一并查出并复用，
        # 否则删除后重新录入同人同月会触发 UNIQUE constraint failed。
        existing = conn.execute(
            "SELECT id, attachments, voucher_no, voucher_date, is_deleted, audit_status "
            "FROM rd_person_salary "
            "WHERE person_id=? AND period=? ORDER BY is_deleted ASC LIMIT 1",
            (pid, period)
        ).fetchone()
        # 审核锁定：已审核记录禁止修改与批量导入覆盖，需先取消审核
        if existing and existing["is_deleted"] == 0 and existing["audit_status"] == "已审核":
            return err("该薪资记录已审核，不能修改；如需修改请先取消审核")
        # 人员类型口径：外聘人员只能填报外聘人员劳务费，内部员工不得填报劳务费
        ptype = normalize_person_type(prow["person_type"])
        salary_amt = round(float(data.get("salary") or 0), 2)
        social_amt = round(float(data.get("socialInsurance", data.get("social_insurance")) or 0), 2)
        housing_amt = round(float(data.get("housingFund", data.get("housing_fund")) or 0), 2)
        other_amt = round(float(data.get("other") or 0), 2)
        if ptype == PERSON_TYPE_EXTERNAL:
            if salary_amt or social_amt or housing_amt:
                return err("外聘人员只能填报「外聘人员劳务费」，工资薪金、社保、公积金应为 0")
            if not other_amt:
                return err("外聘人员请填写「外聘人员劳务费」金额")
        elif other_amt:
            return err("内部员工不能填报「外聘人员劳务费」；如为外聘人员，"
                       "请先在人员管理中把人员类型改为外聘人员")
        # 归集要素附件：按「人员人工费用」类别校验必传，分摊证明类不适用薪资录入（薪资不分摊）
        if "attachments" in data:
            attachments = _parse_json_field(data.get("attachments"), [])
        elif existing:
            # 批量导入只更新金额：未提交附件时保留已有文件，避免被清空
            attachments = _parse_json_field(existing["attachments"], [])
        else:
            attachments = []
        if check_docs:
            # 分摊证明不适用薪资录入；研发工时分配表由系统自动生成，无需上传
            skip_docs = ALLOC_DOCS | {"研发工时分配表"}
            if ptype == PERSON_TYPE_EXTERNAL:
                # 外聘人员：以合同/协议为关键资料，工资薪酬类凭证不适用
                skip_docs |= {"工资表", "薪酬记账凭证", "发放凭证"}
                if not has_external_contract(attachments, prow["attachments"]):
                    return err("外聘人员须上传外聘合同/劳务协议等证明材料后再保存")
            missing = validate_expense_documents("人员人工费用", attachments, skip_docs)
            if missing:
                return err("缺少关键资料（" + "、".join(missing) + "），请先上传后再保存")
        attachments_json = json.dumps(attachments, ensure_ascii=False)
        # 批量导入未提交凭证字段时保留已有值；空串统一落库为 NULL
        if "voucherNo" in data or "voucher_no" in data:
            voucher_no = str(data.get("voucherNo", data.get("voucher_no")) or "").strip() or None
        else:
            voucher_no = existing["voucher_no"] if existing else None
        if "voucherDate" in data or "voucher_date" in data:
            voucher_date = str(data.get("voucherDate", data.get("voucher_date")) or "").strip()[:10] or None
        else:
            voucher_date = existing["voucher_date"] if existing else None
        vals = (
            float(data.get("salary") or 0), float(data.get("socialInsurance") or 0),
            float(data.get("housingFund") or 0), float(data.get("other") or 0),
            voucher_no, voucher_date, data.get("remark") or "", attachments_json,
        )
        if existing:
            # is_deleted=0 同时恢复软删除记录，使删除后重新录入可正常保存
            conn.execute(
                "UPDATE rd_person_salary SET salary=?, social_insurance=?, housing_fund=?, other=?, "
                "voucher_no=?, voucher_date=?, remark=?, attachments=?, is_deleted=0, "
                "updated_at=datetime('now','localtime') WHERE id=?", (*vals, existing["id"]))
            sid = existing["id"]
        else:
            conn.execute(
                "INSERT INTO rd_person_salary (person_id, period, enterprise_id, salary, social_insurance, "
                "housing_fund, other, voucher_no, voucher_date, remark, attachments) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                (pid, period, enterprise_id, *vals))
            sid = conn.execute("SELECT last_insert_rowid() AS id").fetchone()["id"]
        conn.commit()
        return ok({"id": sid, "isRdPerson": bool(prow["is_rd_person"])}, "薪资已保存")
    except Exception as e:
        conn.rollback()
        return err("薪资保存失败：" + str(e))
    finally:
        conn.close()


def salary_batch_import(body, enterprise_id=None):
    """批量导入薪资：rows=[{personName/employeeId, period, salary, socialInsurance, housingFund, other}]。
    按姓名或工号匹配人员，返回成功/失败明细。"""
    rows = (body or {}).get("rows") or []
    if not isinstance(rows, list) or not rows:
        return err("导入数据为空")
    conn = get_conn()
    persons = conn.execute("SELECT id, name, employee_id FROM rd_person WHERE is_deleted=0").fetchall()
    conn.close()
    by_name = {}
    for p in persons:
        by_name.setdefault(p["name"], []).append(p)
    by_emp = {p["employee_id"]: p for p in persons if p["employee_id"]}
    ok_n, fail = 0, []
    for i, r in enumerate(rows, 1):
        pid = None
        if r.get("employeeId") and r["employeeId"] in by_emp:
            pid = by_emp[r["employeeId"]]["id"]
        elif r.get("personName") and by_name.get(r["personName"]):
            candidates = by_name[r["personName"]]
            pid = candidates[0]["id"]  # 同名取第一条，导入结果可在页面核对
        if not pid:
            fail.append({"row": i, "reason": "人员未匹配：%s" % (r.get("personName") or r.get("employeeId") or "")})
            continue
        period = str(r.get("period") or "")[:7]
        if len(period) != 7:
            fail.append({"row": i, "reason": "月份格式错误"}); continue
        res = salary_save({**r, "personId": pid, "period": period}, enterprise_id, check_docs=False)
        if res.get("code") == 200:
            ok_n += 1
        else:
            fail.append({"row": i, "reason": res.get("message")})
    return ok({"success": ok_n, "failed": len(fail), "failures": fail}, "导入完成")


def salary_delete(sid):
    conn = get_conn()
    try:
        rec = conn.execute(
            "SELECT audit_status FROM rd_person_salary WHERE id = ?", (sid,)).fetchone()
        if not rec:
            return err("记录不存在")
        if rec["audit_status"] == "已审核":
            return err("该薪资记录已审核，不能删除；如需删除请先取消审核")
        conn.execute("UPDATE rd_person_salary SET is_deleted=1 WHERE id=?", (sid,))
        conn.commit()
        return ok(None, "已删除")
    except Exception as e:
        conn.rollback()
        return err("删除失败：" + str(e))
    finally:
        conn.close()


def salary_audit_logs(salary_id):
    """薪资台账审核历史（倒序），含审核/取消审核的操作人与原因。"""
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT * FROM rd_person_salary_audit_log WHERE salary_id = ? ORDER BY id DESC",
            (salary_id,)).fetchall()
        return [row_to_dict(r) for r in rows]
    finally:
        conn.close()


def salary_audit(user, body=None, revoke=False):
    """薪资台账批量审核 / 批量取消审核（口径同费用归集审核）。

    审核：待审核 → 已审核，写入审核人与审核时间，审核后记录禁止修改与删除；
    取消审核：已审核 → 待审核，原因必填，写入取消操作人与原因，清空当前审核人。
    每次操作写入 rd_person_salary_audit_log 留痕。
    body.ids 可限定记录；period/personId/institutionId/orgId/auditStatus 按当前查询条件收窄范围
    （一键审核只作用于当前筛选出来的记录，与费用归集「所见即所审」一致）。
    """
    body = body or {}
    reason = str(body.get("reason") or "").strip()
    if revoke and not reason:
        return err("取消审核必须填写取消原因")
    conn = get_conn()
    try:
        eid = _caller_enterprise(conn, user)
        urow = conn.execute(
            "SELECT real_name, username FROM sys_user WHERE id = ?",
            (user["userId"],)).fetchone()
        operator_name = ((urow["real_name"] or urow["username"]) if urow
                         else str(user.get("userId")))

        where = ["s.is_deleted = 0", "s.audit_status = ?"]
        params = ["已审核" if revoke else "待审核"]
        ids = body.get("ids")
        if isinstance(ids, (list, tuple)) and ids:
            valid = [int(i) for i in ids if str(i).isdigit()]
            if valid:
                where.append("s.id IN (%s)" % ",".join("?" * len(valid)))
                params.extend(valid)
            else:
                where.append("1 = 0")
        if eid:
            where.append("s.enterprise_id IS ?")
            params.append(eid)
        if body.get("period") not in (None, "", 0, "0"):
            where.append("s.period = ?")
            params.append(str(body["period"])[:7])
        if body.get("personId") not in (None, "", 0, "0"):
            where.append("s.person_id = ?")
            params.append(body["personId"])
        if body.get("institutionId") not in (None, "", 0, "0"):
            sub = _descendant_ids("rd_institution", eid, body["institutionId"])
            if not sub:
                return ok({"count": 0}, "当前范围内没有可操作的薪资记录")
            where.append("p.institution_id IN (%s)" % ",".join("?" * len(sub)))
            params.extend(sub)
        if body.get("orgId") not in (None, "", 0, "0"):
            sub = _descendant_ids("rd_org", eid, body["orgId"])
            if not sub:
                return ok({"count": 0}, "当前范围内没有可操作的薪资记录")
            where.append("p.org_id IN (%s)" % ",".join("?" * len(sub)))
            params.extend(sub)

        rows = conn.execute(
            "SELECT s.id FROM rd_person_salary s "
            "LEFT JOIN rd_person p ON p.id = s.person_id WHERE " +
            " AND ".join(where), params).fetchall()
        if not rows:
            return ok({"count": 0}, "当前范围内没有可操作的薪资记录")
        id_list = [r["id"] for r in rows]
        ph = ",".join("?" * len(id_list))
        now = conn.execute("SELECT datetime('now','localtime') AS n").fetchone()["n"]
        if revoke:
            conn.execute(
                "UPDATE rd_person_salary SET audit_status = '待审核', audit_by = NULL, "
                "audit_at = NULL, audit_revoke_by = ?, audit_revoke_at = ?, "
                "audit_revoke_reason = ? WHERE id IN (%s)" % ph,
                [user["userId"], now, reason] + id_list)
        else:
            conn.execute(
                "UPDATE rd_person_salary SET audit_status = '已审核', audit_by = ?, "
                "audit_at = ?, audit_revoke_by = NULL, audit_revoke_at = NULL, "
                "audit_revoke_reason = NULL WHERE id IN (%s)" % ph,
                [user["userId"], now] + id_list)
        action = "取消审核" if revoke else "审核"
        conn.executemany(
            "INSERT INTO rd_person_salary_audit_log "
            "(salary_id, action, operator_id, operator_name, reason, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            [(rid_, action, user["userId"], operator_name,
              reason if revoke else None, now) for rid_ in id_list])
        conn.commit()
        return ok({"count": len(id_list)},
                  "已%s %d 条薪资记录" % (action, len(id_list)))
    finally:
        conn.close()


def labor_allocate(body, user, enterprise_id=None):
    """人工费自动分摊（核心）：
    工时单已改为「项目×月×人」独立单。每张已锁定的项目单：
      该项目可加计人工费 = 薪资基数 × 该单 rd_ratio（该项目研发工时 ÷ 该人月考勤工时）。
    rd_ratio 统一按百分比后 2 位（小数 4 位）参与计算与存储，和前端展示精度一致。
    同一人多个项目各自出单、独立锁定；已锁定项目单的金额之和 = 薪资×该人研发占比。
    仅纳入：①研发人员 ②项目工时单已锁定 ③有薪资基数。生成 rd_labor_allocation。
    """
    data = body or {}
    period = str(data.get("period") or "")[:7]
    if len(period) != 7:
        return err("请选择月份（YYYY-MM）")
    conn = get_conn()
    try:
        _require_rd_admin(conn, user)
        # 已审核的分摊结果禁止重新分摊覆盖（口径同薪资台账/费用归集：审核后锁定）
        audited = conn.execute(
            "SELECT COUNT(*) c FROM rd_labor_allocation "
            "WHERE period=? AND audit_status='已审核' AND is_deleted=0", (period,)
        ).fetchone()["c"]
        if audited:
            conn.close()
            return err("该月已有 %d 条分摊结果审核通过，请先取消审核后再重新分摊" % audited)
        # 该月所有已锁定的研发项目工时单
        months = conn.execute(
            "SELECT m.*, p.name AS person_name FROM rd_timesheet_month m "
            "JOIN rd_person p ON p.id=m.person_id "
            "WHERE m.period=? AND m.status='已锁定' AND m.is_deleted=0 AND p.is_rd_person=1 "
            "AND p.is_deleted=0 AND m.project_id IS NOT NULL AND m.project_id>0 "
            "AND NOT EXISTS (SELECT 1 FROM rd_project pr WHERE pr.id = m.project_id "
            "AND pr.project_type = '委托研发')", (period,),
        ).fetchall()
        if enterprise_id:
            months = [m for m in months if m["enterprise_id"] == enterprise_id]
        allocated, skipped = 0, []
        missing_people = set()
        for m in months:
            sal = conn.execute(
                "SELECT * FROM rd_person_salary WHERE person_id=? AND period=? AND is_deleted=0",
                (m["person_id"], period),
            ).fetchone()
            base = salary_total(sal) if sal else 0
            if base <= 0:
                if m["person_id"] not in missing_people:
                    skipped.append({"person": m["person_name"], "reason": "无薪资基数"})
                    missing_people.add(m["person_id"])
                continue
            # 历史已锁定工时单可能保存了 6 位比例，分摊时统一量化到百分比后 2 位（小数 4 位）
            rd_ratio = round(float(m["rd_ratio"] or 0), 4)
            if rd_ratio <= 0:
                continue  # 该项目占比为 0，无需生成分摊
            # 薪资四项明细按同一研发占比分别分摊；合计取四项之和，保证明细与总额展示一致
            a_salary = round(float(sal["salary"] or 0) * rd_ratio, 2)
            a_social = round(float(sal["social_insurance"] or 0) * rd_ratio, 2)
            a_housing = round(float(sal["housing_fund"] or 0) * rd_ratio, 2)
            a_other = round(float(sal["other"] or 0) * rd_ratio, 2)
            amt = round(a_salary + a_social + a_housing + a_other, 2)
            conn.execute(
                "INSERT INTO rd_labor_allocation (person_id, period, project_id, enterprise_id, "
                "salary_base, rd_ratio, project_ratio, allocated_amount, "
                "allocated_salary, allocated_social_insurance, allocated_housing_fund, allocated_other, "
                "month_id) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(person_id, period, project_id) DO UPDATE SET "
                "salary_base=excluded.salary_base, rd_ratio=excluded.rd_ratio, "
                "project_ratio=excluded.project_ratio, allocated_amount=excluded.allocated_amount, "
                "allocated_salary=excluded.allocated_salary, "
                "allocated_social_insurance=excluded.allocated_social_insurance, "
                "allocated_housing_fund=excluded.allocated_housing_fund, "
                "allocated_other=excluded.allocated_other, "
                "month_id=excluded.month_id, is_deleted=0, updated_at=datetime('now','localtime')",
                (m["person_id"], period, m["project_id"], m["enterprise_id"], base, rd_ratio,
                 rd_ratio, amt, a_salary, a_social, a_housing, a_other, m["id"]))
            allocated += 1
        # 清理该月已无对应锁定项目单的旧分摊（如解锁后）
        valid_keys = {(m["person_id"], m["project_id"]) for m in months if (m["rd_ratio"] or 0) > 0}
        for a in conn.execute(
            "SELECT id, person_id, project_id FROM rd_labor_allocation WHERE period=? AND is_deleted=0",
            (period,),
        ).fetchall():
            if (a["person_id"], a["project_id"]) not in valid_keys:
                conn.execute("UPDATE rd_labor_allocation SET is_deleted=1 WHERE id=?", (a["id"],))
        conn.commit()
    except PermissionError as e:
        conn.close()
        return err(str(e), 403)
    except Exception as e:
        conn.close()
        return err("分摊失败：" + str(e))
    finally:
        if conn:
            try:
                conn.close()
            except Exception:
                pass
    return ok({"allocations": allocated, "skipped": skipped, "period": period}, "人工费分摊完成")


def labor_allocation_list(enterprise_id, period=None, project_id=None, audit_status=None, year=None):
    conn = get_conn()
    conds, params = ["a.is_deleted = 0"], []
    if enterprise_id:
        conds.append("a.enterprise_id IS ?"); params.append(enterprise_id)
    if period:
        conds.append("a.period = ?"); params.append(period)
    elif year:
        # 未选月份时默认查询当年全部月份
        conds.append("substr(a.period,1,4) = ?"); params.append(str(year))
    if project_id:
        conds.append("a.project_id = ?"); params.append(project_id)
    if audit_status:
        conds.append("a.audit_status = ?"); params.append(audit_status)
    rows = conn.execute(
        "SELECT a.*, p.name AS person_name, pr.project_name FROM rd_labor_allocation a "
        "LEFT JOIN rd_person p ON p.id=a.person_id "
        "LEFT JOIN rd_project pr ON pr.id=a.project_id "
        "WHERE " + " AND ".join(conds) + " ORDER BY a.period DESC, pr.project_name, p.name", params,
    ).fetchall()
    # 审核/取消审核人展示姓名而非数字 ID
    audit_uids = set()
    for r in rows:
        for k in ("audit_by", "audit_revoke_by"):
            if r[k]:
                audit_uids.add(r[k])
    audit_names = {}
    if audit_uids:
        urows = conn.execute(
            "SELECT id, real_name, username FROM sys_user WHERE id IN (%s)"
            % ",".join("?" * len(audit_uids)), list(audit_uids)).fetchall()
        audit_names = {u["id"]: (u["real_name"] or u["username"]) for u in urows}
    conn.close()
    records = []
    for r in rows:
        d = row_to_dict(r)
        d["auditByName"] = audit_names.get(r["audit_by"], "") if r["audit_by"] else ""
        d["auditRevokeByName"] = audit_names.get(r["audit_revoke_by"], "") if r["audit_revoke_by"] else ""
        records.append(d)
    return {"records": records}


def labor_allocate_all(user, enterprise_id=None):
    """一键分摊：把所有「有当月薪资台账 且 有锁定工时单」的月份一次性分摊完。

    逐月复用 labor_allocate 的核心逻辑，保证与单月执行分摊口径一致；
    已有审核通过分摊记录的月份跳过（审核后锁定，需先取消审核才能重分摊）。
    """
    conn = get_conn()
    try:
        _require_rd_admin(conn, user)
        # 有已锁定项目工时单的月份（非委外）
        ts_conds = ["m.is_deleted = 0", "m.status = '已锁定'", "m.project_id > 0",
                    "NOT EXISTS (SELECT 1 FROM rd_project pr WHERE pr.id = m.project_id "
                    "AND pr.project_type = '委托研发')"]
        ts_params = []
        if enterprise_id:
            ts_conds.append("m.enterprise_id IS ?")
            ts_params.append(enterprise_id)
        ts_periods = {r["period"] for r in conn.execute(
            "SELECT DISTINCT m.period FROM rd_timesheet_month m WHERE " +
            " AND ".join(ts_conds), ts_params).fetchall() if r["period"]}
        # 有薪资台账的月份
        sal_conds = ["is_deleted = 0"]
        sal_params = []
        if enterprise_id:
            sal_conds.append("enterprise_id IS ?")
            sal_params.append(enterprise_id)
        sal_periods = {r["period"] for r in conn.execute(
            "SELECT DISTINCT period FROM rd_person_salary WHERE " +
            " AND ".join(sal_conds), sal_params).fetchall() if r["period"]}
        target = sorted(ts_periods & sal_periods)
        # 已审核的月份（审核后锁定，跳过）
        aud_conds = ["audit_status = '已审核'", "is_deleted = 0"]
        aud_params = []
        if enterprise_id:
            aud_conds.append("enterprise_id IS ?")
            aud_params.append(enterprise_id)
        audited = {r["period"] for r in conn.execute(
            "SELECT DISTINCT period FROM rd_labor_allocation WHERE " +
            " AND ".join(aud_conds), aud_params).fetchall()}
    except PermissionError as e:
        return err(str(e), 403)
    except Exception as e:
        return err("一键分摊失败：" + str(e))
    finally:
        conn.close()

    done, skipped = [], []
    for period in target:
        if period in audited:
            skipped.append({"period": period, "reason": "已有审核通过的分摊，需先取消审核"})
            continue
        res = labor_allocate({"period": period}, user, enterprise_id)
        if res.get("code") == 200:
            done.append({"period": period, "allocations": (res.get("data") or {}).get("allocations", 0)})
        else:
            skipped.append({"period": period, "reason": res.get("message", "分摊失败")})
    total = sum(d["allocations"] for d in done)
    return ok({"months": len(done), "allocations": total, "done": done, "skipped": skipped},
              "一键分摊完成：%d 个月，共 %d 条分摊明细" % (len(done), total))


def allocation_lock_summary(enterprise_id, year=None):
    """人工费分摊准备情况：按月份统计工时单的锁定状态（分摊只取已锁定单）。

    供分摊页顶部进度表展示（口径同薪资台账月度统计：按项目工时单统计，
    与页面查询条件无关）。子项：工时单数、已锁定、未锁定、已分摊。
    ready = 该月有工时单且全部已锁定（全部锁定才允许分摊）。
    """
    try:
        year = int(year or datetime.now().year)
    except (ValueError, TypeError):
        year = datetime.now().year
    conn = get_conn()
    try:
        conds = ["m.is_deleted = 0", "m.project_id > 0",
                 "NOT EXISTS (SELECT 1 FROM rd_project pr WHERE pr.id = m.project_id "
                 "AND pr.project_type = '委托研发')"]
        params = []
        if enterprise_id:
            conds.append("m.enterprise_id IS ?")
            params.append(enterprise_id)
        rows = conn.execute(
            "SELECT m.period, COUNT(*) AS sheet_total, "
            "SUM(CASE WHEN m.status = '已锁定' THEN 1 ELSE 0 END) AS locked, "
            "SUM(CASE WHEN m.status <> '已锁定' THEN 1 ELSE 0 END) AS unlocked "
            "FROM rd_timesheet_month m WHERE " + " AND ".join(conds) +
            " AND substr(m.period,1,4) = ? GROUP BY m.period ORDER BY m.period",
            params + [str(year)]).fetchall()
        # 各月已分摊条数
        alloc_conds = ["is_deleted = 0", "substr(period,1,4) = ?"]
        alloc_params = [str(year)]
        if enterprise_id:
            alloc_conds.append("enterprise_id IS ?")
            alloc_params.append(enterprise_id)
        alloc = {}
        for r in conn.execute(
            "SELECT period, COUNT(*) AS c FROM rd_labor_allocation WHERE " +
            " AND ".join(alloc_conds) + " GROUP BY period", alloc_params).fetchall():
            alloc[r["period"]] = r["c"]
        result = []
        for r in rows:
            d = row_to_dict(r)
            d["allocated"] = alloc.get(r["period"], 0)
            d["ready"] = bool(d["sheetTotal"] and d["locked"] == d["sheetTotal"])
            result.append(d)
        return {"year": year, "rows": result}
    finally:
        conn.close()


def allocation_audit_logs(allocation_id):
    """人工费分摊审核历史（倒序），含审核/取消审核的操作人与原因。"""
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT * FROM rd_labor_allocation_audit_log WHERE allocation_id = ? ORDER BY id DESC",
            (allocation_id,)).fetchall()
        return [row_to_dict(r) for r in rows]
    finally:
        conn.close()


def allocation_audit(user, body=None, revoke=False):
    """人工费分摊批量审核 / 批量取消审核（口径同费用归集 / 薪资台账）。

    审核：待审核 → 已审核，写入审核人与时间；取消审核：已审核 → 待审核，
    原因必填，写入取消操作人与原因。每次操作写入 rd_labor_allocation_audit_log 留痕。
    body.ids 可限定记录；按 period（或跨月查询时的 year）/ projectId 收窄范围（所见即所审）。
    """
    body = body or {}
    reason = str(body.get("reason") or "").strip()
    if revoke and not reason:
        return err("取消审核必须填写取消原因")
    conn = get_conn()
    try:
        eid = _caller_enterprise(conn, user)
        urow = conn.execute(
            "SELECT real_name, username FROM sys_user WHERE id = ?",
            (user["userId"],)).fetchone()
        operator_name = ((urow["real_name"] or urow["username"]) if urow
                         else str(user.get("userId")))

        where = ["a.is_deleted = 0", "a.audit_status = ?"]
        params = ["已审核" if revoke else "待审核"]
        ids = body.get("ids")
        if isinstance(ids, (list, tuple)) and ids:
            valid = [int(i) for i in ids if str(i).isdigit()]
            if valid:
                where.append("a.id IN (%s)" % ",".join("?" * len(valid)))
                params.extend(valid)
            else:
                where.append("1 = 0")
        if eid:
            where.append("a.enterprise_id IS ?")
            params.append(eid)
        if body.get("period") not in (None, "", 0, "0"):
            where.append("a.period = ?")
            params.append(str(body["period"])[:7])
        elif body.get("year") not in (None, "", 0, "0"):
            where.append("substr(a.period,1,4) = ?")
            params.append(str(body["year"]))
        if body.get("projectId") not in (None, "", 0, "0"):
            where.append("a.project_id = ?")
            params.append(body["projectId"])

        rows = conn.execute(
            "SELECT a.id FROM rd_labor_allocation a WHERE " + " AND ".join(where),
            params).fetchall()
        if not rows:
            return ok({"count": 0}, "当前范围内没有可操作的分摊记录")
        id_list = [r["id"] for r in rows]
        ph = ",".join("?" * len(id_list))
        now = conn.execute("SELECT datetime('now','localtime') AS n").fetchone()["n"]
        action = "取消审核" if revoke else "审核"
        if revoke:
            conn.execute(
                "UPDATE rd_labor_allocation SET audit_status = '待审核', audit_by = NULL, "
                "audit_at = NULL, audit_revoke_by = ?, audit_revoke_at = ?, "
                "audit_revoke_reason = ? WHERE id IN (%s)" % ph,
                [user["userId"], now, reason] + id_list)
        else:
            conn.execute(
                "UPDATE rd_labor_allocation SET audit_status = '已审核', audit_by = ?, "
                "audit_at = ?, audit_revoke_by = NULL, audit_revoke_at = NULL, "
                "audit_revoke_reason = NULL WHERE id IN (%s)" % ph,
                [user["userId"], now] + id_list)
        conn.executemany(
            "INSERT INTO rd_labor_allocation_audit_log "
            "(allocation_id, action, operator_id, operator_name, reason, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            [(rid_, action, user["userId"], operator_name,
              reason if revoke else None, now) for rid_ in id_list])
        conn.commit()
        return ok({"count": len(id_list)},
                  "已%s %d 条分摊记录" % (action, len(id_list)))
    finally:
        conn.close()


# ============================================================================
# 费用单据：明细表 / 分摊表 / 凭证 校验 + 项目辅助账
# ============================================================================

def _parse_json_field(value, default):
    if not value:
        return default
    try:
        v = json.loads(value) if isinstance(value, str) else value
        return v if isinstance(v, list) else default
    except (ValueError, TypeError):
        return default


# 来源只允许两类：手工录入 / 自动分摊。历史口径（手工、人工费自动分摊）写入时归一。
EXPENSE_SOURCE_MANUAL = "手工录入"
EXPENSE_SOURCE_AUTO = "自动分摊"
EXPENSE_SOURCE_ALIAS = {"手工": EXPENSE_SOURCE_MANUAL, "人工费自动分摊": EXPENSE_SOURCE_AUTO}


def normalize_expense_source(value):
    v = str(value or "").strip()
    v = EXPENSE_SOURCE_ALIAS.get(v, v)
    return v if v in (EXPENSE_SOURCE_MANUAL, EXPENSE_SOURCE_AUTO) else EXPENSE_SOURCE_MANUAL


# ---------- 人员类型（内部员工 / 外聘人员），与研发/辅助身份正交 ----------
PERSON_TYPES = ("内部员工", "外聘人员")
PERSON_TYPE_INTERNAL = "内部员工"
PERSON_TYPE_EXTERNAL = "外聘人员"
# 外聘证明材料关键字：附件分类或文件名命中即视为已上传外聘合同/劳务协议
EXTERNAL_CONTRACT_KEYS = ("合同", "协议")


def normalize_person_type(value):
    v = str(value or "").strip()
    return v if v in PERSON_TYPES else PERSON_TYPE_INTERNAL


# 六类费用可加计扣除默认规则：委外按 80%，其他费用受限额约束，其余默认全额。
# 规则预置仅给出"建议金额"，最终金额与原因由录入人确认（真实发生、自行判别）。
DEDUCTIBLE_RULES = {
    "人员人工费用": 1.0,
    "直接投入费用": 1.0,
    "折旧费用": 1.0,
    "无形资产摊销": 1.0,
    "新产品设计费": 1.0,
    "委外研发费": 0.8,
    "其他费用": 1.0,  # 其他费用限额按全企业统一测算，单笔建议按全额，超限在辅助账/报表提示
}


def deduction_suggestion(expense_type, amount, expense_sub_type=""):
    """按费用类别给出可加计扣除建议金额与判定依据说明。
    规则预置 + 人工确认：返回建议值，录入人可调整并填写最终原因。"""
    rate = DEDUCTIBLE_RULES.get(expense_type, 1.0)
    suggest = round(float(amount or 0) * rate, 2)
    reason = ""
    if expense_type == "委外研发费":
        reason = "委托外部研发费用按实际发生额的 80% 计入加计扣除基数（财税〔2015〕119号）。"
    elif expense_type == "其他费用":
        reason = ("其他相关费用需与研发活动直接相关，且全企业总额不得超过五项费用之和的 "
                  "10%/(1-10%) 限额，超限部分不得加计扣除。")
    elif expense_type == "人员人工费用":
        reason = "直接从事研发活动人员的工资薪金及社保、公积金可加计；兼岗人员按工时占比分摊。"
    return {"suggest": suggest, "rate": rate, "reason": reason}


def _validate_expense_allocation(allocation, amount):
    """分摊表校验：
    - 分摊各行金额合计 = 凭证金额（尾差 0.01）；
    - targetType=project 需有 projectId；targetType=production 视为生产经营分摊（不加计）。
    返回 (alloc_list, error_message)。"""
    alloc = _parse_json_field(allocation, [])
    if not alloc:
        return [], None
    total = 0.0
    for row in alloc:
        if not isinstance(row, dict):
            return alloc, "分摊表存在无效行"
        ttype = row.get("targetType") or ("project" if row.get("projectId") else "production")
        row["targetType"] = ttype
        if ttype == "project" and not row.get("projectId"):
            return alloc, "分摊到研发项目的行必须选择项目"
        row["amount"] = float(row.get("amount") or 0)
        row["ratio"] = float(row.get("ratio") or 0)
        total += row["amount"]
    if abs(total - float(amount or 0)) > 0.01:
        return alloc, "分摊表合计 %.2f 与凭证金额 %.2f 不一致" % (total, float(amount or 0))
    return alloc, None


def _date_bound(value, is_end=False):
    """把项目起止日期规整为 YYYY-MM-DD；YYYY-MM 补月初/月末，供字符串比较。"""
    s = str(value or "").strip()[:10]
    if len(s) == 7:
        return s + ("-31" if is_end else "-01")
    return s


def _check_expense_date_in_project(project_id, expense_date):
    """费用日期必须落在所选项目的起止日期内（所有费用类别统一口径）。
    返回错误信息；通过返回 None。项目不存在/日期缺失时不拦截（由必填校验负责）。"""
    if not project_id or not expense_date:
        return None
    # 归属月份统一按「月」比较：expenseDate 为 YYYY-MM，项目起止为 YYYY-MM-DD 或 YYYY-MM
    d = str(expense_date).strip()[:7]
    conn = get_conn()
    try:
        prow = conn.execute(
            "SELECT project_name, start_date, end_date FROM rd_project WHERE id=? AND is_deleted=0",
            (project_id,)).fetchone()
    finally:
        conn.close()
    if not prow:
        return None
    start = str(prow["start_date"] or "").strip()[:7]
    end = str(prow["end_date"] or "").strip()[:7]
    name = prow["project_name"] or "该项目"
    if start and d < start:
        return "归属月份 %s 早于项目「%s」开始月份 %s，不能录入" % (d, name, start)
    if end and d > end:
        return "归属月份 %s 晚于项目「%s」结束月份 %s，不能录入" % (d, name, end)
    return None


def _prepare_expense_data(data, amount, is_create=False):
    """费用单据写入前统一序列化与规则预置，返回 (data, error)。"""
    data = dict(data or {})
    amount = float(amount or 0)
    # 其中研发金额：凭证集中归集时，仅其中一部分属于研发活动；辅助账按该口径引用。
    # 未传时默认与凭证金额一致（新建、老客户端/批量导入均兼容），且不得大于凭证金额。
    raw_rd = data.get("rdAmount", data.get("rd_amount"))
    rd_amount = amount if raw_rd in (None, "") else float(raw_rd or 0)
    if rd_amount < -0.01 or rd_amount > amount + 0.01:
        return data, "其中研发金额须在 0 与凭证金额 %.2f 元之间" % amount
    rd_amount = round(min(max(rd_amount, 0.0), amount), 2)
    data["rdAmount"] = rd_amount
    # 单据编号：留空时按归属月份自动取号；手工填写须与库内主单编号不重复。
    # 记账凭证号：留空时按归属月份自动取号，允许用户手工改正（分摊子记录继承同号，不校验唯一）。
    period = str(data.get("expenseDate") or "").strip()[:7]
    bill_no = str(data.get("billNo") or "").strip()
    if not bill_no:
        data["billNo"] = next_expense_number("bill", period)
    elif _expense_bill_no_taken(bill_no, data.get("id")):
        return data, "单据编号「%s」已存在，请更换一个" % bill_no
    else:
        data["billNo"] = bill_no
    if not str(data.get("voucherNo") or "").strip():
        data["voucherNo"] = next_expense_number("voucher", period)
    # 委外研发费研发形式固定为「委托研发」，忽略前端传入的其他形式（防止绕过界面提交）；
    # 非委外费用不允许「委托研发」形式（该形式仅委外费用适用），归一为「自主研发」
    if data.get("expenseType") == "委外研发费":
        data["rdForm"] = "委托研发"
    elif data.get("rdForm") == "委托研发":
        data["rdForm"] = "自主研发"
    # 项目周期校验：费用日期须在项目起止日内（委外/直接投入/折旧/新品设计/其他费用等全类别统一）
    period_err = _check_expense_date_in_project(data.get("projectId"), data.get("expenseDate"))
    if period_err:
        return data, period_err
    details = _parse_json_field(data.get("details"), [])
    # 明细合计校验：有明细录入时各行金额之和必须等于凭证金额（前后端口径一致）
    if details:
        dtotal = 0.0
        for row in details:
            if not isinstance(row, dict):
                return data, "明细表存在无效行"
            # 明细来源归一：手工录入 / 自动分摊（历史「人工费自动分摊」不再入库）
            row["source"] = normalize_expense_source(row.get("source"))
            dtotal += float(row.get("amount") or 0)
        if abs(dtotal - amount) > 0.01:
            return data, "明细合计 %.2f 与凭证金额 %.2f 不一致" % (dtotal, amount)
    data["source"] = normalize_expense_source(data.get("source"))
    alloc, alloc_err = _validate_expense_allocation(data.get("allocation"), amount)
    if alloc_err:
        return data, alloc_err
    data["details"] = json.dumps(details, ensure_ascii=False)
    # 分摊方式以单据整体「分摊依据」为准：逐行 basis 仅是历史冗余字段，
    # 归一后再落库，避免主单选择「工时占比」而某一行残留「自定义比例」。
    doc_basis = data.get("allocationBasis") or data.get("allocation_basis") or ""
    if doc_basis:
        for row in alloc:
            row["basis"] = doc_basis
    data["allocation"] = json.dumps(alloc, ensure_ascii=False)
    # 关键必传校验：该费用类别模板中标记为必传的资料，须在附件清单中出现。
    # 仅在新建或显式提交 attachments 时校验，避免局部更新（如只改说明）被误拦截。
    if is_create or "attachments" in data:
        attachments = _parse_json_field(data.get("attachments"), [])
        # 分摊证明按当前依据只校验对应一种：未分摊时全部豁免；有分摊时豁免其余三种
        skip_docs = set(ALLOC_DOCS)
        if alloc:
            basis = (data.get("allocation_basis") or data.get("allocationBasis")
                     or (alloc[0].get("basis") if alloc else ""))
            active_doc = ALLOC_BASIS_DOC.get(basis, "工时证明")
            skip_docs.discard(active_doc)
        missing = validate_expense_documents(data.get("expenseType"), attachments, skip_docs)
        if missing:
            return data, "缺少关键资料（" + "、".join(missing) + "），请先上传后再保存"
        # 人员人工费用中的外聘劳务：须以外聘合同/劳务协议为证明（与薪资台账同口径）
        sub_type = str(data.get("expenseSubType") or data.get("expense_sub_type") or "")
        if (data.get("expenseType") == "人员人工费用"
                and any(k in sub_type for k in ("外聘", "劳务"))
                and not has_external_contract(attachments)):
            return data, "外聘人员劳务费用须上传外聘合同/劳务协议等证明材料"
        data["attachments"] = json.dumps(attachments, ensure_ascii=False)
    # 加计扣除：建议与上限按「研发口径金额」测算——分摊到生产经营的部分不参与加计扣除。
    # 存在生产经营分摊时，改用分摊到研发项目的金额合计作为基数，避免把非研发费用算进建议值。
    rd_alloc = 0.0
    prod_alloc = 0.0
    for row in alloc:
        if not isinstance(row, dict):
            continue
        row_amt = float(row.get("amount") or 0)
        if row_amt <= 0:
            continue
        if row.get("targetType") == "project" and row.get("projectId"):
            rd_alloc += row_amt
        elif row.get("targetType") == "production":
            prod_alloc += row_amt
    ded_base = round(rd_alloc, 2) if prod_alloc > 0 else rd_amount
    deductible_amount = float(data.get("deductibleAmount") or 0)
    if deductible_amount > ded_base + 0.01:
        if prod_alloc > 0:
            return data, ("可加计扣除金额不能大于分摊到研发项目的金额 %.2f 元"
                          "（分摊到生产经营的部分不计加计扣除）" % ded_base)
        return data, "可加计扣除金额不能大于其中研发金额 %.2f 元" % ded_base
    if is_create or data.get("deductibleSuggest") in (None, ""):
        rule = deduction_suggestion(data.get("expenseType"), ded_base, data.get("expenseSubType", ""))
        data["deductibleSuggest"] = rule["suggest"]
    if data.get("deductibleAmount") in (None, ""):
        data["deductibleAmount"] = data.get("deductibleSuggest") or 0
    return data, None


# 分摊费用落库：分摊行与手工录入费用同为 rd_expense 记录，仅 source 不同。
# 主单保留凭证事实并标记 is_voucher_only=1，统计口径排除主单，避免凭证全额与分摊行重复计入。
EXPENSE_CHILD_COLS = [
    "project_id", "expense_type", "amount", "rd_amount", "expense_date",
    "description", "caliber_k", "caliber_g", "caliber_r", "enterprise_id",
    "expense_sub_type", "bill_no", "details", "allocation", "source",
    "voucher_no", "voucher_date", "voucher_summary", "account_subject",
    "voucher_snapshot", "attachments", "deductible_amount", "deductible_suggest",
    "deductible_reason", "deductible_confirmed", "allocation_basis", "ledger_version",
    "rd_form", "parent_id", "is_voucher_only", "audit_status",
]


def _split_alloc_amounts(amounts, base):
    """把主单口径金额（可加计扣除额/建议额）按各研发分摊行金额占比拆分。

    尾差计入最后一行，保证各子记录合计恰好等于 base（与主单口径一致，不产生分位漂移）。
    base 已按研发口径封顶（≤ 研发分摊合计），故单行拆分值不会超过该行金额。
    """
    amounts = [round(float(a or 0), 2) for a in amounts]
    total = round(sum(amounts), 2)
    base = round(float(base or 0), 2)
    out, acc = [], 0.0
    for i, amt in enumerate(amounts):
        if i == len(amounts) - 1:
            val = round(base - acc, 2)
        else:
            val = round(base * (amt / total), 2) if total > 0 else 0.0
            acc += val
        out.append(round(max(0.0, min(val, amt)), 2))
    return out


def _allocation_child_values(master_id, master_row, row, ded, suggest):
    """生成一条分摊子记录的字段值。

    除项目、分摊方式（依据/基数/占比/分摊证明）和金额外，其余属性全部继承主单：
    凭证号/凭证日期/凭证摘要/会计科目/凭证快照/附件证明/费用类别/归属月份/研发形式等。
    ded/suggest 为该行应承担的可加计扣除额与建议额（由 _split_alloc_amounts 按占比拆好），
    因此子记录合计与主单研发口径一致，不做二次缩放。
    """
    child = {c: (master_row[c] if c in master_row.keys() else None)
             for c in EXPENSE_CHILD_COLS}
    amount = round(float(row.get("amount") or 0), 2)
    ded = round(float(ded or 0), 2)
    suggest = round(float(suggest or 0), 2)
    # 分摊依据统一取主单整体口径，忽略分摊行里可能残留的历史逐行差异
    basis = (master_row["allocation_basis"] if "allocation_basis" in master_row.keys()
             and master_row["allocation_basis"] else row.get("basis", "工时占比"))
    row = dict(row)
    row["basis"] = basis
    child.update({
        "project_id": int(row.get("projectId") or 0),
        "amount": amount,
        "rd_amount": amount,
        "details": "[]",
        # 子记录保留本行的分摊方式（依据/基数/占比/分摊证明），凭证属性仍随主单
        "allocation": json.dumps([row], ensure_ascii=False),
        "source": EXPENSE_SOURCE_AUTO,
        "parent_id": master_id,
        "is_voucher_only": 0,
        "audit_status": master_row["audit_status"] if "audit_status" in master_row.keys() else "待审核",
        "deductible_amount": ded,
        "deductible_suggest": suggest,
    })
    return [child.get(c) for c in EXPENSE_CHILD_COLS]


def _sync_allocation_children(conn, master_id, master_row, alloc):
    """按主单分摊表重建分摊子记录（先软删旧子记录，再按现行分摊行生成）。"""
    conn.execute(
        "UPDATE rd_expense SET is_deleted = 1 WHERE parent_id = ?", (master_id,))
    project_rows = []
    for row in alloc or []:
        if not isinstance(row, dict):
            continue
        ttype = row.get("targetType") or ("project" if row.get("projectId") else "production")
        if ttype != "project" or not row.get("projectId"):
            continue  # 分摊到生产经营的金额不进入研发费用库
        if round(float(row.get("amount") or 0), 2) <= 0:
            continue
        project_rows.append(row)
    # 研发金额基数：研发项目分摊行合计（生产经营分摊行不进入研发费用库，也不参与加计）
    rd_base = round(sum(float(r.get("amount") or 0) for r in project_rows), 2)
    mkeys = master_row.keys()
    ded_base = float(master_row["deductible_amount"] or 0) if "deductible_amount" in mkeys else 0
    suggest_base = float(master_row["deductible_suggest"] or 0) if "deductible_suggest" in mkeys else 0
    # 口径红线：分摊到生产经营的费用不计入研发费用，也不计入加计扣除。
    # 主单的可加计额/建议额在保存时已按研发口径封顶（≤ 研发分摊合计），
    # 此处只需再按研发分摊合计兜底封顶（防历史数据超限），不再按占比二次缩放，
    # 否则「主单研发114 元 → 子记录只剩 6.59」的双重缩放会漏计加计扣除。
    ded_base = min(ded_base, rd_base)
    suggest_base = min(suggest_base, rd_base)
    amounts = [round(float(r.get("amount") or 0), 2) for r in project_rows]
    deds = _split_alloc_amounts(amounts, ded_base)
    suggests = _split_alloc_amounts(amounts, suggest_base)
    values = [_allocation_child_values(master_id, master_row, r, d, s)
              for r, d, s in zip(project_rows, deds, suggests)]
    if values:
        conn.executemany(
            "INSERT INTO rd_expense (%s) VALUES (%s)"
            % (",".join(EXPENSE_CHILD_COLS), ",".join("?" * len(EXPENSE_CHILD_COLS))),
            values)
    conn.execute("UPDATE rd_expense SET is_voucher_only = ? WHERE id = ?",
                 (1 if values else 0, master_id))
    return len(values)


def create_expense(body, enterprise_id=None):
    """费用归集单：校验分摊表并落库；分摊行生成独立费用记录（source=自动分摊）。"""
    data = dict(body or {})
    amount = float(data.get("amount") or 0)
    data, pre_err = _prepare_expense_data(data, amount, is_create=True)
    if pre_err:
        return err(pre_err)
    data["source"] = normalize_expense_source(data.get("source"))
    if enterprise_id:
        data["enterpriseId"] = enterprise_id
    rid = create_record("rd_expense", data)
    conn = get_conn()
    try:
        master = conn.execute("SELECT * FROM rd_expense WHERE id = ?", (rid,)).fetchone()
        alloc = _parse_json_field(master["allocation"], [])
        _sync_allocation_children(conn, rid, master, alloc)
        conn.commit()
    finally:
        conn.close()
    return ok({"id": rid}, "费用归集单已保存")


def update_expense(body):
    data = dict(body or {})
    rid = data.get("id")
    if rid:
        conn = get_conn()
        try:
            old = conn.execute(
                "SELECT audit_status, parent_id FROM rd_expense WHERE id = ?", (rid,)).fetchone()
            if old and old["audit_status"] == "已审核":
                return err("该费用归集单已审核，不能修改；如需修改请先取消审核")
            if old and old["parent_id"]:
                return err("该记录由费用分摊自动生成，请编辑对应的凭证主单；如需删除，删除主单即可")
        finally:
            conn.close()
    # 更新时若金额变化，重新预置建议金额（未人工覆盖的情况下由前端传回旧值则保留）
    amount = float(data.get("amount") or 0)
    data, pre_err = _prepare_expense_data(data, amount, is_create=False)
    if pre_err:
        return err(pre_err)
    update_record("rd_expense", data)
    conn = get_conn()
    try:
        master = conn.execute("SELECT * FROM rd_expense WHERE id = ?", (rid,)).fetchone()
        if master:
            _sync_allocation_children(conn, int(rid), master,
                                      _parse_json_field(master["allocation"], []))
        conn.commit()
    finally:
        conn.close()
    return ok(None, "费用归集单已更新")


def delete_expense_with_children(rid):
    """删除归集单时联动软删除其分摊子记录，避免遗留孤儿费用。"""
    conn = get_conn()
    try:
        rec = conn.execute(
            "SELECT audit_status, parent_id FROM rd_expense WHERE id = ?", (rid,)).fetchone()
        if rec and rec["audit_status"] == "已审核":
            return err("该费用归集单已审核，不能删除；如需删除请先取消审核")
        if rec and rec["parent_id"]:
            return err("该记录由费用分摊自动生成，请删除对应的凭证主单")
        conn.execute("UPDATE rd_expense SET is_deleted = 1 WHERE id = ? OR parent_id = ?",
                     (rid, rid))
        conn.commit()
        return ok(None, "删除成功")
    finally:
        conn.close()


def expense_alloc_summary(records):
    """列表补充主单（合并项目行）的分摊口径汇总。

    主单的凭证金额可能含分摊到生产经营的部分，主单自身「其中研发金额」「可加计扣除」
    是凭证口径。列表展示改用研发分摊口径，避免把非研发费用算进研发：
      allocRdAmount / allocProductionAmount：分摊表中研发项目、生产经营各自合计；
      childCount / childAmount / childDeductible：落库的研发项目子记录条数、金额、可加计合计；
      effectiveRdAmount / effectiveDeductible：有生产经营分摊时按研发分摊口径折算的展示值。
    """
    rows = records or []
    masters = [r for r in rows if r.get("isVoucherOnly") and not r.get("parentId")]
    if not masters:
        return rows
    ids = []
    for r in masters:
        try:
            rid = int(r.get("id") or 0)
        except (TypeError, ValueError):
            rid = 0
        if rid:
            ids.append(rid)
    child = {}
    if ids:
        conn = get_conn()
        try:
            for s in conn.execute(
                    "SELECT parent_id, COUNT(*) AS cnt, COALESCE(SUM(rd_amount), 0) AS rd, "
                    "COALESCE(SUM(deductible_amount), 0) AS ded FROM rd_expense "
                    "WHERE is_deleted = 0 AND parent_id IN (%s) GROUP BY parent_id"
                    % ",".join("?" * len(ids)), ids).fetchall():
                child[s["parent_id"]] = s
        finally:
            conn.close()
    for r in masters:
        alloc = _parse_json_field(r.get("allocation"), [])
        rd_alloc = 0.0
        prod_alloc = 0.0
        for a in alloc:
            if not isinstance(a, dict):
                continue
            amt = float(a.get("amount") or 0)
            if amt <= 0:
                continue
            ttype = a.get("targetType") or ("project" if a.get("projectId") else "production")
            if ttype == "project" and a.get("projectId"):
                rd_alloc += amt
            elif ttype == "production":
                prod_alloc += amt
        rd_alloc = round(rd_alloc, 2)
        prod_alloc = round(prod_alloc, 2)
        s = child.get(r.get("id"))
        child_cnt = int(s["cnt"]) if s else 0
        child_amt = round(float(s["rd"]) if s else 0.0, 2)
        child_ded = round(float(s["ded"]) if s else 0.0, 2)
        r["allocRdAmount"] = rd_alloc
        r["allocProductionAmount"] = prod_alloc
        r["childCount"] = child_cnt
        r["childAmount"] = child_amt
        r["childDeductible"] = child_ded
        rd_total = float(r.get("rdAmount") or 0)
        ded_total = float(r.get("deductibleAmount") or 0)
        if prod_alloc > 0:
            # 存在生产经营分摊：研发口径以分摊到研发项目的金额为准，
            # 可加计按研发分摊占「其中研发金额」的比例折算（与子记录生成口径一致）
            r["effectiveRdAmount"] = rd_alloc
            if child_cnt:
                r["effectiveDeductible"] = child_ded
            elif rd_total > 0:
                r["effectiveDeductible"] = round(ded_total * rd_alloc / rd_total, 2)
            else:
                r["effectiveDeductible"] = 0.0
        else:
            r["effectiveRdAmount"] = rd_total
            r["effectiveDeductible"] = ded_total
    return rows


def expense_detail(eid):
    rec = get_record("rd_expense", eid)
    if not rec:
        return None
    rec["details"] = _parse_json_field(rec.get("details"), [])
    rec["allocation"] = _parse_json_field(rec.get("allocation"), [])
    rec["attachments"] = _parse_json_field(rec.get("attachments"), [])
    rec["auditLogs"] = expense_audit_logs(eid)
    # 审核/取消审核人展示姓名而非数字 ID
    uids = [i for i in (rec.get("auditBy"), rec.get("auditRevokeBy")) if i]
    names = {}
    if uids:
        conn = get_conn()
        try:
            urows = conn.execute(
                "SELECT id, real_name, username FROM sys_user WHERE id IN (%s)"
                % ",".join("?" * len(uids)), uids).fetchall()
            names = {r["id"]: (r["real_name"] or r["username"]) for r in urows}
        finally:
            conn.close()
    rec["auditByName"] = names.get(rec.get("auditBy"), "")
    rec["auditRevokeByName"] = names.get(rec.get("auditRevokeBy"), "")
    return rec


def expense_audit_logs(expense_id):
    """费用归集单审核历史（倒序），含审核/取消审核的操作人与原因。"""
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT * FROM rd_expense_audit_log WHERE expense_id = ? ORDER BY id DESC",
            (expense_id,)).fetchall()
        return [row_to_dict(r) for r in rows]
    finally:
        conn.close()


def expense_audit(user, body=None, revoke=False):
    """费用归集单批量审核 / 批量取消审核（所有费用类别通用）。

    审核：待审核 → 已审核，写入审核人与审核时间，审核后单据禁止编辑与删除；
    取消审核：已审核 → 待审核，原因必填，写入取消操作人与原因，清空当前审核人。
    每次操作都写入 rd_expense_audit_log 留痕。
    body.ids 可限定单据；projectId/expenseType/period/source 按当前查询条件收窄范围
    （一键审核只作用于当前筛选出来的单据）。
    """
    body = body or {}
    reason = str(body.get("reason") or "").strip()
    if revoke and not reason:
        return err("取消审核必须填写取消原因")
    conn = get_conn()
    try:
        eid = _caller_enterprise(conn, user)
        urow = conn.execute(
            "SELECT real_name, username FROM sys_user WHERE id = ?",
            (user["userId"],)).fetchone()
        operator_name = ((urow["real_name"] or urow["username"]) if urow
                         else str(user.get("userId")))

        # 分摊子记录随主单审核状态联动，单独审核入口只作用于主单（含凭证主单）；
        # 子记录（parent_id > 0）禁止单独审核/取消审核，必须随主单联动。
        where = ["is_deleted = 0", "audit_status = ?",
                 "COALESCE(parent_id,0) = 0"]
        params = ["已审核" if revoke else "待审核"]
        ids = body.get("ids")
        if isinstance(ids, (list, tuple)) and ids:
            valid = [int(i) for i in ids if str(i).isdigit()]
            if valid:
                where.append("id IN (%s)" % ",".join("?" * len(valid)))
                params.extend(valid)
            else:
                where.append("1 = 0")
        if eid:
            where.append("enterprise_id IS ?")
            params.append(eid)
        if body.get("projectId") not in (None, "", 0, "0"):
            where.append("project_id = ?")
            params.append(body["projectId"])
        et = body.get("expenseType")
        if et not in (None, "", 0, "0"):
            types = [t.strip() for t in str(et).split(",") if t.strip()]
            if len(types) == 1:
                where.append("expense_type = ?")
                params.append(types[0])
            elif types:
                where.append("expense_type IN (%s)" % ",".join("?" * len(types)))
                params.extend(types)
        if body.get("source") not in (None, "", 0, "0"):
            where.append("source = ?")
            params.append(body["source"])
        if body.get("period") not in (None, "", 0, "0"):
            where.append("substr(expense_date,1,7) = ?")
            params.append(str(body["period"])[:7])

        rows = conn.execute(
            "SELECT id FROM rd_expense WHERE " + " AND ".join(where), params).fetchall()
        if not rows:
            return ok({"count": 0}, "当前范围内没有可操作的费用归集单")
        id_list = [r["id"] for r in rows]
        ph = ",".join("?" * len(id_list))
        now = conn.execute("SELECT datetime('now','localtime') AS n").fetchone()["n"]
        if revoke:
            conn.execute(
                "UPDATE rd_expense SET audit_status = '待审核', audit_by = NULL, "
                "audit_at = NULL, audit_revoke_by = ?, audit_revoke_at = ?, "
                "audit_revoke_reason = ? WHERE id IN (%s)" % ph,
                [user["userId"], now, reason] + id_list)
        else:
            conn.execute(
                "UPDATE rd_expense SET audit_status = '已审核', audit_by = ?, "
                "audit_at = ?, audit_revoke_by = NULL, audit_revoke_at = NULL, "
                "audit_revoke_reason = NULL WHERE id IN (%s)" % ph,
                [user["userId"], now] + id_list)
        # 同步分摊子记录审核状态（与主单一致），避免主单已审核而子记录仍待审核
        conn.execute(
            "UPDATE rd_expense SET audit_status = ?, audit_by = ?, audit_at = ?, "
            "audit_revoke_by = ?, audit_revoke_at = ?, audit_revoke_reason = ? "
            "WHERE parent_id IN (%s) AND is_deleted = 0" % ph,
            (["待审核" if revoke else "已审核", None if revoke else user["userId"],
              None if revoke else now, user["userId"] if revoke else None,
              now if revoke else None, reason if revoke else None] + id_list))
        action = "取消审核" if revoke else "审核"
        conn.executemany(
            "INSERT INTO rd_expense_audit_log "
            "(expense_id, action, operator_id, operator_name, reason, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            [(rid_, action, user["userId"], operator_name,
              reason if revoke else None, now) for rid_ in id_list])
        conn.commit()
        return ok({"count": len(id_list)},
                  "已%s %d 条费用归集单" % (action, len(id_list)))
    finally:
        conn.close()


# ---------- 费用类别资料模板 ----------

def expense_doc_templates(expense_type=None):
    """按费用类别读取应备资料清单；不传类别返回全部，供管理页配置。"""
    conn = get_conn()
    conds, params = ["is_deleted = 0"], []
    if expense_type:
        conds.append("expense_type = ?"); params.append(expense_type)
    rows = conn.execute(
        "SELECT * FROM rd_expense_doc_template WHERE " + " AND ".join(conds) +
        " ORDER BY expense_type, sort_order, id", params,
    ).fetchall()
    conn.close()
    return [row_to_dict(r) for r in rows]


def save_expense_doc_template(body, user):
    """新增/修改资料模板项；required 为关键必传标记。"""
    data = dict(body or {})
    if not data.get("expenseType") or not data.get("docName"):
        return err("费用类别与资料名称不能为空")
    try:
        data["required"] = 1 if data.get("required") else 0
        data["sortOrder"] = int(data.get("sortOrder") or 0)
    except (ValueError, TypeError):
        return err("排序值无效")
    if data.get("id"):
        update_record("rd_expense_doc_template", data)
        return ok(None, "资料模板已更新")
    rid = create_record("rd_expense_doc_template", data)
    return ok({"id": rid}, "资料模板已新增")


def delete_expense_doc_template(tid):
    delete_record("rd_expense_doc_template", tid)
    return ok(None, "资料模板已删除")


# 委外费用由「研发管理-委外管理」引用合同、发票走 voucherUrl 字段，归集单附件清单不再要求这两项
OUTSOURCE_VIRTUAL_DOCS = {"委托研发合同", "受托方发票及付款凭证"}
# 分摊依据 → 证明材料；四种均为分摊证明，按当前依据只校验对应一种
ALLOC_BASIS_DOC = {
    "工时占比": "工时证明", "费用占比": "费用证明",
    "人工占比": "人工证明", "自定义比例": "自定义比例证明",
}
ALLOC_DOCS = set(ALLOC_BASIS_DOC.values())


def validate_expense_documents(expense_type, attachments, skip=None):
    """关键必传校验：某类别模板标记为必传的资料，须在附件清单中按 category 出现。
    返回缺失的资料名称列表。委外费用跳过由委外管理/独立字段提供的虚拟项；
    skip 用于按当前录入状态动态豁免（如未做费用分摊时豁免工时证明）。"""
    templates = expense_doc_templates(expense_type)
    skip = set(skip or ())
    if expense_type == "委外研发费":
        skip |= OUTSOURCE_VIRTUAL_DOCS
    required_names = [t["docName"] for t in templates if t.get("required") and t["docName"] not in skip]
    if not required_names:
        return []
    provided = set()
    for a in _parse_json_field(attachments, []):
        if isinstance(a, dict):
            if a.get("category"):
                provided.add(str(a["category"]).strip())
            if a.get("name"):
                provided.add(str(a["name"]).strip())
    return [name for name in required_names if name not in provided]


# ---------- 研发支出辅助账（2015版 / 2021版） ----------

def expense_rd_amount(rec):
    """费用单据的研发金额口径：优先「其中研发金额」，历史数据回退凭证金额。
    兼容 sqlite3.Row 与 row_to_dict 后的 camelCase 字典。"""
    if rec is None:
        return 0.0
    def pick(key):
        try:
            return rec[key]
        except (KeyError, IndexError, TypeError):
            return None
    val = pick("rdAmount")
    if val is None:
        val = pick("rd_amount")
    if val in (None, ""):
        val = pick("amount")
    return float(val or 0)


EXPENSE_CATEGORY_ORDER = [
    "人员人工费用", "直接投入费用", "折旧费用", "无形资产摊销",
    "新产品设计费", "委外研发费", "其他费用",
]


def _labor_allocation_auxiliary_records(enterprise_id=None, project_id=None,
                                        year=None, period=None,
                                        month_from=None, month_to=None,
                                        project_type=None):
    """人工费分摊结果转换成辅助账凭证事实记录（人员人工费用/自动分摊）。"""
    conn = get_conn()
    conds, params = ["a.is_deleted = 0"], []
    if enterprise_id:
        conds.append("a.enterprise_id IS ?"); params.append(enterprise_id)
    if project_id:
        conds.append("a.project_id = ?"); params.append(project_id)
    if period:
        conds.append("a.period = ?"); params.append(str(period)[:7])
    elif year:
        conds.append("substr(a.period,1,4) = ?"); params.append(str(year))
    # 归属月份区间（YYYY-MM），供研发项目费用报表等按区间筛选的场景使用
    if month_from:
        conds.append("substr(a.period,1,7) >= ?"); params.append(str(month_from)[:7])
    if month_to:
        conds.append("substr(a.period,1,7) <= ?"); params.append(str(month_to)[:7])
    if project_type:
        conds.append("pr.project_type = ?"); params.append(project_type)
    rows = conn.execute(
        "SELECT a.*, pr.project_name, pr.project_code, pr.project_type, p.name AS person_name "
        "FROM rd_labor_allocation a "
        "LEFT JOIN rd_project pr ON pr.id = a.project_id "
        "LEFT JOIN rd_person p ON p.id = a.person_id "
        "WHERE " + " AND ".join(conds) +
        " ORDER BY pr.project_name, a.period, a.id", params,
    ).fetchall()
    conn.close()

    out = []
    for r in rows:
        amount = round(float(r["allocated_amount"] or 0), 2)
        if amount == 0:
            continue
        ratio = float(r["rd_ratio"] or 0)
        person = r["person_name"] or ("人员#%s" % r["person_id"])
        deductible = round(amount * DEDUCTIBLE_RULES.get("人员人工费用", 1.0), 2)
        out.append({
            "id": r["id"],
            "expenseDate": r["period"],
            "expenseType": "人员人工费用",
            "expenseSubType": "人工费分摊",
            "billNo": "LABOR-%s" % r["id"],
            "voucherNo": "%s-人工费分摊" % r["period"],
            "voucherDate": r["period"],
            "voucherSummary": "人工费分摊：%s / %s（研发占比 %.2f%%）"
                              % (person, r["period"], ratio * 100),
            "accountSubject": "",
            "description": "%s %s 研发人工费按锁定工时单分摊" % (person, r["period"]),
            "amount": amount,
            "deductibleAmount": deductible,
            "deductibleReason": "直接从事研发活动人员人工费按工时占比分摊，默认全额可加计扣除",
            "hasSnapshot": False,
            "attachmentCount": 0,
            "allocation": [],
            "rdForm": "委托研发" if (r["project_type"] or "") == "委托研发" else "自主研发",
            "source": "自动分摊",
            "personName": person,
            "period": r["period"],
            # 四项明细：供 2015 版辅助账按 1.1 工资薪金 / 1.2 五险一金 / 1.3 其他 拆分
            "laborSalary": round(float(r["allocated_salary"] or 0), 2),
            "laborInsurance": round(float(r["allocated_social_insurance"] or 0)
                                    + float(r["allocated_housing_fund"] or 0), 2),
            "laborOther": round(float(r["allocated_other"] or 0), 2),
            "projectId": r["project_id"] or 0,
            "projectName": r["project_name"] or ("项目#%s" % r["project_id"]),
            "projectCode": r["project_code"] or "",
            "auditStatus": r["audit_status"] or "待审核",
        })
    return out


def auxiliary_ledger(enterprise_id, project_id=None, year=None, version="2021"):
    """按项目/年度/版本生成研发支出辅助账数据。

    2021版：一张辅助账（六大类费用合计，含委托境外列）+ 汇总表；
    2015版：按研发形式（自主/委托/合作/集中）分列六大类明细与借贷方信息。
    人员人工费用同时纳入「人工费分摊」结果，与费用归集单凭证事实合并展示。
    费用归集单一律按「其中研发金额」入账（历史单据未记录时回退凭证金额）。
    系统不产生会计分录，借贷方等会计信息仅摘录已录入的凭证事实。
    """
    conn = get_conn()
    # 已分摊的凭证主单只作凭证事实展示，统计以落库的分摊子记录为准，避免重复计入
    conds = ["e.is_deleted = 0", "COALESCE(e.is_voucher_only,0) = 0"]
    params = []
    if enterprise_id:
        conds.append("e.enterprise_id IS ?"); params.append(enterprise_id)
    if project_id:
        conds.append("e.project_id = ?"); params.append(project_id)
    if year:
        conds.append("substr(e.expense_date,1,4) = ?"); params.append(str(year))
    rows = conn.execute(
        "SELECT e.*, pr.project_name, pr.project_code FROM rd_expense e "
        "LEFT JOIN rd_project pr ON pr.id = e.project_id "
        "WHERE " + " AND ".join(conds) +
        " ORDER BY pr.project_name, e.expense_date, e.id", params,
    ).fetchall()
    conn.close()

    projects = {}
    for r in rows:
        rec = row_to_dict(r)
        pid = rec.get("projectId") or 0
        pname = rec.get("projectName") or ("未指定项目" if pid == 0 else "项目#%s" % pid)
        group = projects.setdefault(pid, {
            "projectId": pid, "projectName": pname, "projectCode": rec.get("projectCode") or "",
            "rdForm": rec.get("rdForm") or "自主研发",
            "categories": {c: {"amount": 0.0, "deductible": 0.0, "count": 0}
                           for c in EXPENSE_CATEGORY_ORDER},
            "records": [],
        })
        cat = rec.get("expenseType") or "其他费用"
        if cat not in group["categories"]:
            group["categories"][cat] = {"amount": 0.0, "deductible": 0.0, "count": 0}
        # 辅助账引用「其中研发金额」，凭证金额仅作凭证事实展示
        amount = expense_rd_amount(rec)
        deductible = float(rec.get("deductibleAmount") or 0)
        group["categories"][cat]["amount"] += amount
        group["categories"][cat]["deductible"] += deductible
        group["categories"][cat]["count"] += 1
        group["records"].append({
            "id": rec.get("id"), "expenseDate": rec.get("expenseDate"),
            "expenseType": cat, "expenseSubType": rec.get("expenseSubType") or "",
            "billNo": rec.get("billNo") or "", "voucherNo": rec.get("voucherNo") or "",
            "voucherDate": rec.get("voucherDate") or "", "voucherSummary": rec.get("voucherSummary") or "",
            "accountSubject": rec.get("accountSubject") or "",
            "description": rec.get("description") or "",
            "amount": amount, "voucherAmount": float(rec.get("amount") or 0),
            "rdAmount": amount, "deductibleAmount": deductible,
            "deductibleReason": rec.get("deductibleReason") or "",
            "hasSnapshot": bool(rec.get("voucherSnapshot")),
            "attachmentCount": len(_parse_json_field(rec.get("attachments"), [])),
            "allocation": _parse_json_field(rec.get("allocation"), []),
            "rdForm": rec.get("rdForm") or "自主研发",
        })
    # 人工费分摊结果并入「人员人工费用」，与费用归集单凭证事实共同构成辅助账
    for rec in _labor_allocation_auxiliary_records(enterprise_id, project_id, year):
        pid = rec.get("projectId") or 0
        group = projects.setdefault(pid, {
            "projectId": pid, "projectName": rec.get("projectName") or "未指定项目",
            "projectCode": rec.get("projectCode") or "",
            "rdForm": rec.get("rdForm") or "自主研发",
            "categories": {c: {"amount": 0.0, "deductible": 0.0, "count": 0}
                           for c in EXPENSE_CATEGORY_ORDER},
            "records": [],
        })
        cat = "人员人工费用"
        amount = float(rec.get("amount") or 0)
        deductible = float(rec.get("deductibleAmount") or 0)
        group["categories"][cat]["amount"] += amount
        group["categories"][cat]["deductible"] += deductible
        group["categories"][cat]["count"] += 1
        group["records"].append(rec)

    # 计算每项目合计与其他费用限额（五项费用 × 10%/(1-10%)）
    ratio = other_expense_ratio()
    for g in projects.values():
        cats = g["categories"]
        five = sum(cats[c]["amount"] for c in EXPENSE_CATEGORY_ORDER if c != "其他费用")
        g["fiveItems"] = round(five, 2)
        g["otherCap"] = round(five * ratio / (1 - ratio), 2) if ratio < 1 else 0
        g["totalAmount"] = round(sum(c["amount"] for c in cats.values()), 2)
        g["totalDeductible"] = round(sum(c["deductible"] for c in cats.values()), 2)

    return {
        "version": version, "year": year,
        "categoryOrder": EXPENSE_CATEGORY_ORDER,
        "ratio": ratio,
        "projects": [projects[k] for k in sorted(projects, key=lambda x: str(projects[x]["projectName"]))],
    }


def project_auxiliary_ledger(enterprise_id, project_id=None, period=None):
    """项目辅助账：按项目+类别汇总已归集费用，含人工费自动分摊，联动 K/G/R 口径。"""
    conn = get_conn()
    # 凭证主单不参与汇总，以分摊子记录为费用事实
    conds, params = ["e.is_deleted = 0", "COALESCE(e.is_voucher_only,0) = 0"], []
    if enterprise_id:
        conds.append("e.enterprise_id IS ?"); params.append(enterprise_id)
    if project_id:
        conds.append("e.project_id = ?"); params.append(project_id)
    if period:
        conds.append("substr(e.expense_date,1,7) = ?"); params.append(period)
    rows = conn.execute(
        "SELECT e.project_id, pr.project_name, e.expense_type, "
        "COUNT(*) AS cnt, COALESCE(SUM(e.rd_amount),0) AS amount, "
        "COALESCE(SUM(e.amount),0) AS voucherAmount, "
        "COALESCE(SUM(e.caliber_k),0) AS k, COALESCE(SUM(e.caliber_g),0) AS g, "
        "COALESCE(SUM(e.caliber_r),0) AS r "
        "FROM rd_expense e LEFT JOIN rd_project pr ON pr.id=e.project_id "
        "WHERE " + " AND ".join(conds) + " GROUP BY e.project_id, e.expense_type "
        "ORDER BY pr.project_name, e.expense_type", params,
    ).fetchall()

    # 人工费分摊默认全额进入人员人工费用与 K/G/R 口径，与费用归集单同表展示
    lconds, lparams = ["a.is_deleted = 0"], []
    if enterprise_id:
        lconds.append("a.enterprise_id IS ?"); lparams.append(enterprise_id)
    if project_id:
        lconds.append("a.project_id = ?"); lparams.append(project_id)
    if period:
        lconds.append("a.period = ?"); lparams.append(str(period)[:7])
    labor_rows = conn.execute(
        "SELECT a.project_id, pr.project_name, '人员人工费用' AS expense_type, "
        "COUNT(*) AS cnt, COALESCE(SUM(a.allocated_amount),0) AS amount, "
        "COALESCE(SUM(a.allocated_amount),0) AS k, "
        "COALESCE(SUM(a.allocated_amount),0) AS g, "
        "COALESCE(SUM(a.allocated_amount),0) AS r "
        "FROM rd_labor_allocation a LEFT JOIN rd_project pr ON pr.id=a.project_id "
        "WHERE " + " AND ".join(lconds) + " GROUP BY a.project_id, pr.project_name",
        lparams,
    ).fetchall()
    conn.close()

    merged = {}
    for r in rows:
        d = row_to_dict(r)
        merged[(d.get("projectId"), d.get("expenseType"))] = d
    for r in labor_rows:
        d = row_to_dict(r)
        key = (d.get("projectId"), d.get("expenseType"))
        if key not in merged:
            merged[key] = d
            continue
        base = merged[key]
        for field in ("cnt", "amount", "k", "g", "r"):
            base[field] = float(base.get(field) or 0) + float(d.get(field) or 0)
    records = sorted(merged.values(),
                     key=lambda d: (d.get("projectName") or "", d.get("expenseType") or ""))
    return {"records": records}


def project_expense_report(enterprise_id, project_id=None, month_from=None,
                           month_to=None, detail=False, year=None, project_type=None):
    """研发项目费用报表：集中展示各项目在筛选期间发生的各类研发费用。

    口径与研发支出辅助账完全一致：
    - 合并展示用的凭证主单（is_voucher_only=1）不参与汇总，避免与分摊子记录重复；
    - 费用金额取「其中研发金额」（历史单据回退凭证金额），非研发分摊不进入报表；
    - 人工费分摊结果并入「人员人工费用」，与费用归集单同为费用事实。

    year：默认按当年度汇总（项目下拉只保留与年度有交集的项目）；
    project_type：按项目类型筛选，与项目下拉联动；
    auditSummary：按费用类别统计应审核/已审核笔数，提示先审核再统计。
    """
    def _month_of(value):
        return (str(value or "")[:7]) or "未填月份"

    conn = get_conn()
    conds = ["e.is_deleted = 0", "COALESCE(e.is_voucher_only,0) = 0"]
    params = []
    if enterprise_id:
        conds.append("e.enterprise_id IS ?"); params.append(enterprise_id)
    if project_id:
        conds.append("e.project_id = ?"); params.append(project_id)
    if month_from:
        conds.append("substr(e.expense_date,1,7) >= ?"); params.append(str(month_from)[:7])
    if month_to:
        conds.append("substr(e.expense_date,1,7) <= ?"); params.append(str(month_to)[:7])
    if year:
        conds.append("substr(e.expense_date,1,4) = ?"); params.append(str(year))
    if project_type:
        conds.append("pr.project_type = ?"); params.append(project_type)
    rows = conn.execute(
        "SELECT e.id, e.project_id, e.expense_date, e.expense_type, e.expense_sub_type, "
        "e.bill_no, e.voucher_no, e.voucher_date, e.voucher_summary, e.description, "
        "e.amount, e.rd_amount, e.deductible_amount, e.source, e.rd_form, e.account_subject, "
        "e.audit_status, pr.project_name, pr.project_code, pr.project_type "
        "FROM rd_expense e LEFT JOIN rd_project pr ON pr.id = e.project_id "
        "WHERE " + " AND ".join(conds) +
        " ORDER BY pr.project_name, e.expense_date, e.id", params,
    ).fetchall()
    # 全量项目（用于「含无费用项目」与筛选下拉的对照）：
    # 默认只保留与当年度有交集的项目，未填起止日期的项目也纳入。
    proj_conds, proj_params = ["is_deleted = 0"], []
    if enterprise_id:
        # 历史项目（如委外研发项目）可能未分配企业，需一并纳入筛选下拉与「无费用项目」
        proj_conds.append("(enterprise_id = ? OR enterprise_id IS NULL)")
        proj_params.append(enterprise_id)
    if year:
        proj_conds.append("(COALESCE(start_date,'') = '' OR substr(start_date,1,4) <= ?)")
        proj_params.append(str(year))
        proj_conds.append("(COALESCE(end_date,'') = '' OR substr(end_date,1,4) >= ?)")
        proj_params.append(str(year))
    # 注：项目下拉/类型选项始终返回当年度全部项目，类型过滤由前端联动完成，
    # 避免选中某类型后下拉只剩该类型、无法切换回全部类型。
    proj_rows = conn.execute(
        "SELECT id, project_code, project_name, project_type, start_date, end_date, "
        "status FROM rd_project "
        "WHERE " + " AND ".join(proj_conds) + " ORDER BY project_name", proj_params,
    ).fetchall()
    proj_meta = {r["id"]: r for r in proj_rows}
    conn.close()

    projects = {}

    def _group(pid, pname, pcode, rform):
        g = projects.get(pid)
        if g is None:
            meta = proj_meta.get(pid) if pid else None
            g = {
                "projectId": pid, "projectName": pname, "projectCode": pcode or "",
                "projectType": (meta["project_type"] if meta else "") or "",
                "startDate": (meta["start_date"] if meta else "") or "",
                "endDate": (meta["end_date"] if meta else "") or "",
                "rdForm": rform or "自主研发",
                "categories": {c: {"amount": 0.0, "deductible": 0.0, "count": 0}
                               for c in EXPENSE_CATEGORY_ORDER},
                "auditCategories": {c: {"expected": 0, "audited": 0}
                                    for c in EXPENSE_CATEGORY_ORDER},
                "months": {},
                "totalAmount": 0.0, "totalDeductible": 0.0, "recordCount": 0,
                "records": [] if detail else None,
            }
            projects[pid] = g
        return g

    def _add(g, cat, month, amount, deductible, audited=False):
        if cat not in g["categories"]:
            g["categories"][cat] = {"amount": 0.0, "deductible": 0.0, "count": 0}
        audit = g["auditCategories"].setdefault(cat, {"expected": 0, "audited": 0})
        audit["expected"] += 1
        if audited:
            audit["audited"] += 1
        g["categories"][cat]["amount"] += amount
        g["categories"][cat]["deductible"] += deductible
        g["categories"][cat]["count"] += 1
        m = g["months"].setdefault(month, {"amount": 0.0, "deductible": 0.0, "count": 0,
                                           "categories": {}})
        mc = m["categories"].setdefault(cat, {"amount": 0.0, "deductible": 0.0, "count": 0})
        mc["amount"] += amount
        mc["deductible"] += deductible
        mc["count"] += 1
        m["amount"] += amount
        m["deductible"] += deductible
        m["count"] += 1
        g["totalAmount"] += amount
        g["totalDeductible"] += deductible
        g["recordCount"] += 1

    for r in rows:
        rec = row_to_dict(r)
        pid = rec.get("projectId") or 0
        pname = rec.get("projectName") or ("未指定项目" if pid == 0 else "项目#%s" % pid)
        rform = rec.get("rdForm") or ("委托研发" if (rec.get("projectType") or "") == "委托研发"
                                      else "自主研发")
        g = _group(pid, pname, rec.get("projectCode"), rform)
        cat = rec.get("expenseType") or "其他费用"
        month = _month_of(rec.get("expenseDate"))
        amount = round(expense_rd_amount(rec), 2)
        deductible = round(float(rec.get("deductibleAmount") or 0), 2)
        _add(g, cat, month, amount, deductible,
             audited=(rec.get("auditStatus") == "已审核"))
        if detail:
            g["records"].append({
                "id": rec.get("id"), "projectId": pid, "projectName": pname,
                "expenseDate": rec.get("expenseDate") or "", "month": month,
                "expenseType": cat, "expenseSubType": rec.get("expenseSubType") or "",
                "billNo": rec.get("billNo") or "", "voucherNo": rec.get("voucherNo") or "",
                "voucherDate": rec.get("voucherDate") or "",
                "voucherSummary": rec.get("voucherSummary") or "",
                "accountSubject": rec.get("accountSubject") or "",
                "description": rec.get("description") or "",
                "voucherAmount": round(float(rec.get("amount") or 0), 2),
                "amount": amount, "deductibleAmount": deductible,
                "source": rec.get("source") or "手工录入",
                "auditStatus": rec.get("auditStatus") or "待审核",
                "rdForm": rform,
            })

    # 人工费分摊结果并入「人员人工费用」（来源标记为自动分摊）
    for rec in _labor_allocation_auxiliary_records(
            enterprise_id, project_id, year=year, month_from=month_from,
            month_to=month_to, project_type=project_type):
        pid = rec.get("projectId") or 0
        pname = rec.get("projectName") or "未指定项目"
        g = _group(pid, pname, rec.get("projectCode"), rec.get("rdForm"))
        month = _month_of(rec.get("period") or rec.get("expenseDate"))
        amount = round(float(rec.get("amount") or 0), 2)
        deductible = round(float(rec.get("deductibleAmount") or 0), 2)
        _add(g, "人员人工费用", month, amount, deductible,
             audited=(rec.get("auditStatus") == "已审核"))
        if detail:
            g["records"].append({
                "id": rec.get("id"), "projectId": pid, "projectName": pname,
                "expenseDate": rec.get("expenseDate") or month, "month": month,
                "expenseType": "人员人工费用", "expenseSubType": rec.get("expenseSubType") or "人工费分摊",
                "billNo": rec.get("billNo") or "", "voucherNo": rec.get("voucherNo") or "",
                "voucherDate": rec.get("voucherDate") or "",
                "voucherSummary": rec.get("voucherSummary") or "",
                "accountSubject": "", "description": rec.get("description") or "",
                "voucherAmount": amount, "amount": amount, "deductibleAmount": deductible,
                "source": "人工费分摊",
                "auditStatus": rec.get("auditStatus") or "待审核",
                "rdForm": rec.get("rdForm") or "自主研发",
            })

    # 研发产品处置冲减：已售产品对应的直接投入材料费不得加计扣除，
    # 下脚料/残次品/中间试制品等特殊收入需从加计扣除基数中扣减
    dconds, dparams = ["is_deleted = 0"], []
    if enterprise_id:
        dconds.append("enterprise_id IS ?"); dparams.append(enterprise_id)
    if project_id:
        dconds.append("project_id = ?"); dparams.append(project_id)
    if month_from:
        dconds.append("substr(disposal_date,1,7) >= ?"); dparams.append(str(month_from)[:7])
    if month_to:
        dconds.append("substr(disposal_date,1,7) <= ?"); dparams.append(str(month_to)[:7])
    if year:
        dconds.append("substr(disposal_date,1,4) = ?"); dparams.append(str(year))
    conn = get_conn()
    d_rows = conn.execute(
        "SELECT project_id, substr(disposal_date,1,7) AS month, disposal_type, "
        "COALESCE(income_amount,0) AS income, COALESCE(cost_amount,0) AS cost, "
        "COALESCE(material_cost,0) AS material, COALESCE(special_income,0) AS special "
        "FROM rd_disposal WHERE " + " AND ".join(dconds), dparams,
    ).fetchall()
    conn.close()

    disposal_by_project = {}
    disposal_by_month = {}
    for r in d_rows:
        pid = r["project_id"] or 0
        if project_type:
            # 处置记录按项目类型收窄，与费用/人工分摊筛选保持一致
            meta = proj_meta.get(pid)
            if not meta or (meta["project_type"] or "") != project_type:
                continue
        month = (r["month"] or "").strip() or "未填月份"
        for bucket, key in ((disposal_by_project, pid), (disposal_by_month, month)):
            b = bucket.setdefault(key, {"income": 0.0, "cost": 0.0, "material": 0.0,
                                        "special": 0.0, "count": 0})
            b["income"] += float(r["income"] or 0)
            b["cost"] += float(r["cost"] or 0)
            b["material"] += float(r["material"] or 0)
            b["special"] += float(r["special"] or 0)
            b["count"] += 1

    # 仅有处置记录、当期无费用归集的项目也要出现在报表中（否则材料费冲减无处体现）
    for pid in disposal_by_project:
        if pid in projects:
            continue
        meta = proj_meta.get(pid) if pid else None
        _group(pid,
               (meta["project_name"] if meta else ("未指定项目" if not pid else "项目#%s" % pid)),
               (meta["project_code"] if meta else ""),
               ("委托研发" if meta and (meta["project_type"] or "") == "委托研发" else "自主研发"))

    # 其他费用限额（五项费用 × 比例/(1-比例)）与合计
    ratio = other_expense_ratio()
    for g in projects.values():
        cats = g["categories"]
        five = sum(cats[c]["amount"] for c in EXPENSE_CATEGORY_ORDER if c != "其他费用")
        g["fiveItems"] = round(five, 2)
        g["otherCap"] = round(five * ratio / (1 - ratio), 2) if ratio < 1 else 0
        g["otherAmount"] = round(cats.get("其他费用", {}).get("amount", 0.0), 2)
        g["otherOver"] = bool(g["otherCap"]) and g["otherAmount"] > g["otherCap"] + 0.005
        d = disposal_by_project.get(g["projectId"]) or {}
        g["disposalIncome"] = round(d.get("income", 0.0), 2)
        g["disposalCost"] = round(d.get("cost", 0.0), 2)
        g["materialCost"] = round(d.get("material", 0.0), 2)
        g["specialIncome"] = round(d.get("special", 0.0), 2)
        g["disposalCount"] = d.get("count", 0)
        for c, v in cats.items():
            v["amount"] = round(v["amount"], 2)
            v["deductible"] = round(v["deductible"], 2)
        for m in g["months"].values():
            m["amount"] = round(m["amount"], 2)
            m["deductible"] = round(m["deductible"], 2)
            for c, cv in m["categories"].items():
                cv["amount"] = round(cv["amount"], 2)
                cv["deductible"] = round(cv["deductible"], 2)
        g["totalAmount"] = round(g["totalAmount"], 2)
        g["totalDeductible"] = round(g["totalDeductible"], 2)
        # 扣除处置冲减后的研发费用与可加计扣除基数
        g["netAmount"] = round(max(g["totalAmount"] - g["materialCost"] - g["specialIncome"], 0), 2)
        g["deductibleBase"] = round(
            max(g["totalDeductible"] - g["materialCost"] - g["specialIncome"], 0), 2)

    # 月份维度：按区间内有数据的月份汇总（各项目月度数据在 _add 中已按类别归集）
    months = sorted({m for g in projects.values() for m in g["months"]} | set(disposal_by_month),
                    key=lambda x: ("9999-99" if x == "未填月份" else x))
    monthly = []
    for m in months:
        cats = {}
        total = 0.0
        ded = 0.0
        cnt = 0
        for g in projects.values():
            mv = g["months"].get(m)
            if not mv:
                continue
            for c, cv in mv["categories"].items():
                t = cats.setdefault(c, {"amount": 0.0, "deductible": 0.0, "count": 0})
                t["amount"] += cv["amount"]
                t["deductible"] += cv["deductible"]
                t["count"] += cv["count"]
            total += mv["amount"]
            ded += mv["deductible"]
            cnt += mv["count"]
        d = disposal_by_month.get(m) or {}
        material = round(d.get("material", 0.0), 2)
        special = round(d.get("special", 0.0), 2)
        monthly.append({
            "month": m,
            "categories": {c: {"amount": round(v["amount"], 2),
                               "deductible": round(v["deductible"], 2),
                               "count": v["count"]} for c, v in cats.items()},
            "totalAmount": round(total, 2), "totalDeductible": round(ded, 2),
            "recordCount": cnt,
            "disposalIncome": round(d.get("income", 0.0), 2),
            "disposalCost": round(d.get("cost", 0.0), 2),
            "materialCost": material, "specialIncome": special,
            "netAmount": round(max(total - material - special, 0), 2),
            "deductibleBase": round(max(ded - material - special, 0), 2),
        })

    totals_cats = {c: {"amount": 0.0, "deductible": 0.0, "count": 0} for c in EXPENSE_CATEGORY_ORDER}
    for g in projects.values():
        for c, v in g["categories"].items():
            totals_cats.setdefault(c, {"amount": 0.0, "deductible": 0.0, "count": 0})
            totals_cats[c]["amount"] += v["amount"]
            totals_cats[c]["deductible"] += v["deductible"]
            totals_cats[c]["count"] += v["count"]
    for v in totals_cats.values():
        v["amount"] = round(v["amount"], 2)
        v["deductible"] = round(v["deductible"], 2)

    project_list = sorted(projects.values(), key=lambda g: str(g["projectName"]))
    total_amount = round(sum(g["totalAmount"] for g in project_list), 2)
    total_deductible = round(sum(g["totalDeductible"] for g in project_list), 2)
    five_total = round(sum(g["fiveItems"] for g in project_list), 2)
    other_total = round(totals_cats.get("其他费用", {}).get("amount", 0.0), 2)
    other_cap_total = round(five_total * ratio / (1 - ratio), 2) if ratio < 1 else 0
    material_cost_total = round(sum(g["materialCost"] for g in project_list), 2)
    special_income_total = round(sum(g["specialIncome"] for g in project_list), 2)
    disposal_income_total = round(sum(g["disposalIncome"] for g in project_list), 2)
    disposal_cost_total = round(sum(g["disposalCost"] for g in project_list), 2)

    # 费用审核情况：应审核项 = 参与报表统计的费用事实笔数（含人工费分摊），
    # 已审核项按各来源 audit_status 判定，用于提示「先完成审核，再做费用统计」。
    audit_categories = []
    for c in EXPENSE_CATEGORY_ORDER:
        expected = sum(g["auditCategories"].get(c, {}).get("expected", 0)
                       for g in project_list)
        if not expected:
            continue
        audited = sum(g["auditCategories"].get(c, {}).get("audited", 0)
                      for g in project_list)
        audit_categories.append({
            "category": c, "expected": expected, "audited": audited,
            "pending": expected - audited,
            "progress": round(audited * 100.0 / expected, 2),
        })
    audit_summary = {
        "categories": audit_categories,
        "expected": sum(x["expected"] for x in audit_categories),
        "audited": sum(x["audited"] for x in audit_categories),
        "pending": sum(x["pending"] for x in audit_categories),
        "allAudited": all(x["pending"] == 0 for x in audit_categories)
                      if audit_categories else True,
    }

    return {
        "categoryOrder": EXPENSE_CATEGORY_ORDER,
        "ratio": ratio,
        "filters": {"projectId": project_id or None, "projectType": project_type or "",
                    "year": year or "", "monthFrom": month_from or "",
                    "monthTo": month_to or ""},
        "auditSummary": audit_summary,
        "projects": project_list,
        "months": months,
        "monthly": monthly,
        "totals": {
            "categories": totals_cats,
            "totalAmount": total_amount,
            "totalDeductible": total_deductible,
            "projectCount": len(project_list),
            "recordCount": sum(g["recordCount"] for g in project_list),
            "fiveItems": five_total,
            "otherCap": other_cap_total,
            "otherAmount": other_total,
            "otherOver": bool(other_cap_total) and other_total > other_cap_total + 0.005,
            # 处置冲减口径：材料费不得加计、特殊收入冲减研发费用
            "materialCost": material_cost_total,
            "specialIncome": special_income_total,
            "disposalIncome": disposal_income_total,
            "disposalCost": disposal_cost_total,
            "disposalProfit": round(disposal_income_total - disposal_cost_total, 2),
            "disposalCount": sum(g["disposalCount"] for g in project_list),
            "netAmount": round(max(total_amount - material_cost_total - special_income_total, 0), 2),
            "deductibleBase": round(
                max(total_deductible - material_cost_total - special_income_total, 0), 2),
        },
        "allProjects": [{"id": r["id"], "projectCode": r["project_code"] or "",
                         "projectName": r["project_name"],
                         "projectType": r["project_type"] or "",
                         "startDate": r["start_date"] or "",
                         "endDate": r["end_date"] or "",
                         "status": r["status"] or ""}
                        for r in proj_rows],
    }


# ---------- 统计 ----------

def _sum(rows, key):
    return sum((r[key] or 0) for r in rows)


def project_summary(project_id):
    """项目统计：费用归集单 + 人工费分摊统一纳入费用总额与 K/G/R 口径。"""
    conn = get_conn()
    project = conn.execute(
        "SELECT project_name FROM rd_project WHERE id = ?", (project_id,)
    ).fetchone()
    expenses = conn.execute(
        "SELECT * FROM rd_expense WHERE project_id = ? AND is_deleted = 0 "
        "AND COALESCE(is_voucher_only,0) = 0", (project_id,)
    ).fetchall()
    # 人工费分摊结果（rd_labor_allocation）与费用归集单同为研发费用事实，
    # 默认全额计入人员人工费用及 K/G/R，口径与辅助账/项目辅助账保持一致。
    labor = conn.execute(
        "SELECT COUNT(*) AS cnt, COALESCE(SUM(allocated_amount),0) AS amount "
        "FROM rd_labor_allocation WHERE project_id = ? AND is_deleted = 0", (project_id,),
    ).fetchone()
    hours = conn.execute(
        "SELECT COALESCE(SUM(hours),0) AS h FROM rd_work_hour WHERE project_id = ? AND is_deleted = 0",
        (project_id,),
    ).fetchone()["h"]
    conn.close()

    ratio = other_expense_ratio()
    commissioned_ratio_v = commissioned_ratio()
    labor_amount = round(float(labor["amount"] or 0), 2)
    # 费用归集单按「其中研发金额」计入研发费用总额与限额测算，凭证金额仅作记录
    rd_total = round(sum(expense_rd_amount(e) for e in expenses), 2)
    expense_total = round(rd_total + labor_amount, 2)
    commissioned = round(sum(expense_rd_amount(e) for e in expenses
                             if e["expense_type"] == "委外研发费"), 2)
    other = round(sum(expense_rd_amount(e) for e in expenses
                      if e["expense_type"] == "其他费用"), 2)
    # 119号文：其他费用限额 = 五项费用之和 × 比例 ÷ (1-比例)，五项 = 总额 - 其他费用
    five_items = expense_total - other
    other_cap = five_items * ratio / (1 - ratio) if ratio < 1 else 0
    return {
        "projectId": project_id,
        "projectName": project["project_name"] if project else "",
        "expenseCount": len(expenses),
        "laborAllocationCount": labor["cnt"],
        "laborAllocationAmount": labor_amount,
        "expenseTotal": expense_total,
        "caliberK": round(_sum(expenses, "caliber_k") + labor_amount, 2),
        "caliberG": round(_sum(expenses, "caliber_g") + labor_amount, 2),
        "caliberR": round(_sum(expenses, "caliber_r") + labor_amount, 2),
        "commissionedExpense": commissioned,
        "commissionedCapped": commissioned * commissioned_ratio_v,
        "otherExpense": other,
        "otherExpenseRatio": ratio,
        "otherExpenseCap": other_cap,
        "otherExpenseOverCap": other > other_cap,
        "totalWorkHours": hours,
    }


def expense_structure(project_id):
    """项目费用结构：费用归集单 + 人工费分摊（人员人工费用）合并统计。"""
    conn = get_conn()
    rows = conn.execute(
        "SELECT expense_type, COALESCE(SUM(rd_amount),0) AS total FROM rd_expense "
        "WHERE project_id = ? AND is_deleted = 0 AND COALESCE(is_voucher_only,0) = 0 "
        "GROUP BY expense_type",
        (project_id,),
    ).fetchall()
    labor_total = conn.execute(
        "SELECT COALESCE(SUM(allocated_amount),0) AS total FROM rd_labor_allocation "
        "WHERE project_id = ? AND is_deleted = 0", (project_id,),
    ).fetchone()["total"]
    conn.close()
    by_type = {(r["expense_type"] or "未分类"): r["total"] for r in rows}
    if labor_total:
        by_type["人员人工费用"] = round(by_type.get("人员人工费用", 0) + labor_total, 2)
    return {"byType": by_type, "total": round(sum(by_type.values()), 2)}


def commissioned_summary(project_id):
    conn = get_conn()
    rows = conn.execute(
        "SELECT * FROM commissioned_contract WHERE project_id = ? AND is_deleted = 0",
        (project_id,),
    ).fetchall()
    conn.close()
    ratio = commissioned_ratio()
    items = [{
        "id": r["id"],
        "contractName": r["contract_name"],
        "counterparty": r["counterparty"],
        "amount": r["amount"],
        "cappedAmount": (r["amount"] or 0) * ratio,
    } for r in rows]
    total = sum((r["amount"] or 0) for r in rows)
    return {"contracts": items, "total": total, "cappedTotal": total * ratio}


def enterprise_overview(enterprise_id):
    conn = get_conn()
    # 历史项目（如委外研发项目）可能未分配企业，需一并纳入总览，避免只统计部分项目
    projects = conn.execute(
        "SELECT id FROM rd_project WHERE (enterprise_id = ? OR enterprise_id IS NULL) "
        "AND is_deleted = 0", (enterprise_id,),
    ).fetchall()
    conn.close()
    project_ids = [p["id"] for p in projects]
    summaries = [project_summary(pid) for pid in project_ids]
    totals = {
        "expenseTotal": sum(s["expenseTotal"] for s in summaries),
        "caliberK": sum(s["caliberK"] for s in summaries),
        "caliberG": sum(s["caliberG"] for s in summaries),
        "caliberR": sum(s["caliberR"] for s in summaries),
        "commissionedExpense": sum(s["commissionedExpense"] for s in summaries),
        "commissionedCapped": sum(s["commissionedCapped"] for s in summaries),
        "otherExpense": sum(s["otherExpense"] for s in summaries),
        "laborAllocation": round(sum(s.get("laborAllocationAmount", 0) for s in summaries), 2),
    }
    ratio = other_expense_ratio()
    five_items = totals["expenseTotal"] - totals["otherExpense"]
    totals["otherExpenseRatio"] = ratio
    totals["otherExpenseCap"] = five_items * ratio / (1 - ratio) if ratio < 1 else 0
    totals["otherExpenseOverCap"] = totals["otherExpense"] > totals["otherExpenseCap"]
    totals["deductionAmount"] = totals["caliberK"]
    return {"projectCount": len(project_ids), "totals": totals, "projects": summaries}


# ============================================================================
# 研发支出辅助账：五步生成（年度 → 版式 → 分项目明细 → 汇总账 → A107012）
# 报表格式（列/行）全部由「系统参数配置 - 辅助账模板」维护，存 sys_config，
# 生成时把模板快照一并写入 rd_ledger_document，历史文档不随模板修改而变。
# ============================================================================

LEDGER_TPL_PREFIX = "ledger_tpl_"
LEDGER_STAGE_NAMES = {"detail": "分项目辅助账明细", "summary": "研发费用汇总账",
                      "a107012": "加计扣除优惠明细表"}


def _tpl_col(key, label, width=120, type_="text", align="left", sum_=False,
             visible=True, group=""):
    """模板列定义：key 同时是明细行的取值字段名。

    group 非空时表示该列属于某个上级分组（如「一、人员人工费用」），
    前端与导出按连续同组列渲染多级表头，实现「大费用 → 小费用」的官方样式。
    """
    return {"key": key, "label": label, "width": width, "type": type_,
            "align": align, "sum": sum_, "visible": visible,
            **({"group": group} if group else {})}


def _tpl_auto(line, label, field, indent=0, format_="money"):
    return {"line": line, "label": label, "indent": indent,
            "source": "auto:" + field, "format": format_, "editable": False}


def _tpl_calc(line, label, expr, indent=0, format_="money"):
    return {"line": line, "label": label, "indent": indent,
            "source": "calc:" + expr, "format": format_, "editable": False}


def _tpl_manual(line, label, field, indent=0, format_="money"):
    return {"line": line, "label": label, "indent": indent,
            "source": "manual:" + field, "format": format_, "editable": True}


def _tpl_fixed(line, label, text, indent=0, format_="text"):
    return {"line": line, "label": label, "indent": indent,
            "source": "fixed:" + text, "format": format_, "editable": False}


# 2015版辅助账（97号公告附件1~5）的大类下明细子项：序号与官方表头一一对应。
# 结构：(分组表头, [(列 key, 列名, 宽度, 归集关键字)])
LEDGER_2015_SUB_SPEC = [
    ("一、人员人工费用", [
        ("sub11", "1.1 工资薪金", 110, ("工资", "薪金")),
        ("sub12", "1.2 五险一金", 110,
         ("社保", "五险", "公积金", "养老", "医疗", "失业", "工伤", "生育")),
        ("sub13", "1.3 外聘研发人员的劳务费用", 150, ("劳务", "外聘")),
    ]),
    ("二、直接投入费用", [
        ("sub21", "2.1 材料", 100, ("材料",)),
        ("sub22", "2.2 燃料", 100, ("燃料",)),
        ("sub23", "2.3 动力费用", 110, ("动力", "水电", "能源")),
        ("sub24", "2.4 用于中间试验和产品试制的模具、工艺装备开发及制造费", 150,
         ("模具", "工艺装备")),
        ("sub25", "2.5 用于不构成固定资产的样品、样机及一般测试手段购置费", 150,
         ("样品", "样机")),
        ("sub26", "2.6 用于试制产品的检验费", 130, ("检验", "检测")),
        ("sub27", "2.7 用于研发活动的仪器、设备的运行维护、调整、检验、维修等费用", 150,
         ("维护", "维修", "运维", "调整")),
        ("sub28", "2.8 通过经营租赁方式租入的用于研发活动的仪器、设备租赁费", 150,
         ("租赁",)),
    ]),
    ("三、折旧费用", [
        ("sub31", "3.1 用于研发活动的仪器的折旧费", 130, ("仪器",)),
        ("sub32", "3.2 用于研发活动的设备的折旧费", 130, ("设备",)),
    ]),
    ("四、无形资产摊销", [
        ("sub41", "4.1 用于研发活动的软件的摊销费用", 140, ("软件",)),
        ("sub42", "4.2 用于研发活动的专利权的摊销费用", 140, ("专利",)),
        ("sub43", "4.3 用于研发活动的非专利技术的摊销费用", 150,
         ("非专利", "专有技术", "许可证")),
    ]),
    ("五、新产品设计费等", [
        ("sub51", "5.1 新产品设计费", 120, ("新产品", "设计")),
        ("sub52", "5.2 新工艺规程制定费", 130, ("新工艺", "规程")),
        ("sub53", "5.3 新药研制的临床试验费", 130, ("临床",)),
        ("sub54", "5.4 勘探开发技术的现场试验费", 140, ("勘探", "现场试验")),
    ]),
    ("六、其他相关费用", [
        ("sub61", "6.1 技术图书资料费、资料翻译费、专家咨询费、研发保险费", 150,
         ("图书", "资料", "翻译", "咨询", "保险")),
        ("sub62", "6.2 研发成果的检索、分析、评议、论证、鉴定、评审、评估、验收费用", 150,
         ("检索", "评议", "论证", "鉴定", "评审", "评估", "验收")),
        ("sub63", "6.3 知识产权的申请费、注册费、代理费", 140,
         ("知识产权", "申请费", "注册费", "代理费")),
        ("sub64", "6.4 差旅费、会议费", 110, ("差旅", "会议")),
        ("sub65", "6.5 职工福利费、补充养老及补充医疗保险费", 140,
         ("福利", "补充养老", "补充医疗")),
    ]),
]

# 七、委托外部研发：明细账列 7.0；汇总表另列 7.1「其中：委托境外」
LEDGER_2015_ENTRUST_SUBS = [
    ("sub70", "7.0 委托外部机构或个人进行研发活动所发生的费用", 150),
    ("sub71", "7.1 其中：委托境外进行研发活动所发生的费用", 150),
]

LEDGER_2015_SUB_KEYS = ([k for _, subs in LEDGER_2015_SUB_SPEC for k, _, _, _ in subs]
                        + [k for k, _, _ in LEDGER_2015_ENTRUST_SUBS])


def _ledger_2015_sub_columns(with_overseas=False):
    """2015版明细子项列：按官方三级表头分组，可复用于明细账与汇总表。"""
    cols = []
    for group, subs in LEDGER_2015_SUB_SPEC:
        for key, label, width, _kw in subs:
            cols.append(_tpl_col(key, label, width, "money", "right", True, True, group))
    entrust = LEDGER_2015_ENTRUST_SUBS if with_overseas else LEDGER_2015_ENTRUST_SUBS[:1]
    for key, label, width in entrust:
        cols.append(_tpl_col(key, label, width, "money", "right", True, True,
                             "七、委托外部研发费用"))
    return cols


def _ledger_2015_sub_key(cat, sub, rec=None):
    """把单条费用按明细子类归入 2015 版子项列；匹配不到时归入该类第一项。"""
    s = str(sub or "")
    if cat == "人员人工费用":
        if _ledger_sub_match(s, ("劳务", "外聘")):
            return "sub13"
        if _ledger_sub_match(s, ("社保", "五险", "公积金", "养老", "医疗", "失业", "工伤", "生育")):
            return "sub12"
        return "sub11"
    if cat == "直接投入费用":
        for key, kws in (("sub21", ("材料",)), ("sub22", ("燃料",)),
                         ("sub23", ("动力", "水电", "能源")), ("sub24", ("模具", "工艺装备")),
                         ("sub25", ("样品", "样机")), ("sub26", ("检验", "检测")),
                         ("sub27", ("维护", "维修", "运维", "调整")), ("sub28", ("租赁",))):
            if _ledger_sub_match(s, kws):
                return key
        return "sub21"
    if cat == "折旧费用":
        return "sub31" if _ledger_sub_match(s, ("仪器",)) else "sub32"
    if cat == "无形资产摊销":
        if _ledger_sub_match(s, ("软件",)):
            return "sub41"
        if _ledger_sub_match(s, ("专利",)):
            return "sub42"
        return "sub43"
    if cat == "新产品设计费":
        for key, kws in (("sub52", ("新工艺", "规程")), ("sub53", ("临床",)),
                         ("sub54", ("勘探", "现场试验"))):
            if _ledger_sub_match(s, kws):
                return key
        return "sub51"
    if cat == "其他费用":
        for key, kws in (("sub61", ("图书", "资料", "翻译", "咨询", "保险")),
                         ("sub62", ("检索", "评议", "论证", "鉴定", "评审", "评估", "验收")),
                         ("sub63", ("知识产权", "申请费", "注册费", "代理费")),
                         ("sub64", ("差旅", "会议")),
                         ("sub65", ("福利", "补充养老", "补充医疗"))):
            if _ledger_sub_match(s, kws):
                return key
        return "sub61"
    if cat == "委外研发费":
        return "sub71" if _ledger_is_overseas(rec) else "sub70"
    return ""


def _ledger_record_subs(rec, amount):
    """单条凭证事实拆分到 2015 版明细子项：返回 {列 key: 金额}，合计等于该条金额。"""
    amt = round(float(amount or 0), 2)
    if not amt:
        return {}
    cat = (rec or {}).get("expenseType") or ""
    # 人工费分摊：按 工资薪金 / 五险一金（社保＋公积金） / 外聘人员劳务费 三项拆分
    # 严格按薪资台账四项的比例还原，台账「外聘人员劳务费」为 0 时 1.3 不出数（残差回落 1.1）
    if cat == "人员人工费用" and (rec or {}).get("laborSalary") is not None:
        salary = round(float(rec.get("laborSalary") or 0), 2)
        insurance = round(float(rec.get("laborInsurance") or 0), 2)
        external = round(float(rec.get("laborOther") or 0), 2)
        base = salary + insurance + external
        if base > 0:
            out = {"sub11": round(amt * salary / base, 2),
                   "sub12": round(amt * insurance / base, 2)}
            if external > 0:
                out["sub13"] = round(amt - out["sub11"] - out["sub12"], 2)
            else:
                # 无外聘劳务费：尾差归工资薪金，避免 1.3 出现无来源的零星金额
                out["sub11"] = round(amt - out["sub12"], 2)
            diff = round(amt - sum(out.values()), 2)
            if diff:
                out["sub11"] = round(out.get("sub11", 0.0) + diff, 2)
            return {k: v for k, v in out.items() if v > 0}
    key = _ledger_2015_sub_key(cat, (rec or {}).get("expenseSubType"), rec)
    if not key:
        return {}
    out = {key: amt}
    if key == "sub71":
        out["sub70"] = amt  # 委托境外同时计入 7.0 委托外部合计
    return out


def _ledger_default_templates():
    """五套官方样式模板的默认定义（依据 2015年第97号公告、2021年第28号公告、2025年第1号 A107012）。"""
    detail_2021 = {
        "key": "ledger_2021_detail", "name": "2021版分项目辅助账", "kind": "columns",
        "title": "研发支出辅助账（2021版）",
        "header": [
            {"key": "projectCode", "label": "项目编号"},
            {"key": "projectName", "label": "项目名称"},
            {"key": "completion", "label": "完成情况"},
            {"key": "expenseType", "label": "支出类型"},
        ],
        "columns": [
            _tpl_col("voucherDate", "日期", 110),
            _tpl_col("voucherType", "种类", 80, align="center"),
            _tpl_col("voucherNo", "号数", 120),
            _tpl_col("voucherSummary", "摘要", 220),
            _tpl_col("voucherAmount", "会计凭证记载金额", 140, "money", "right", True),
            _tpl_col("taxAmount", "税法规定的归集金额", 140, "money", "right", True),
            _tpl_col("catPersonnel", "人员人工费用", 130, "money", "right", True),
            _tpl_col("catDirect", "直接投入费用", 130, "money", "right", True),
            _tpl_col("catDepreciation", "折旧费用", 120, "money", "right", True),
            _tpl_col("catIntangible", "无形资产摊销", 130, "money", "right", True),
            _tpl_col("catDesign", "新产品设计费等", 130, "money", "right", True),
            _tpl_col("catOther", "其他相关费用", 130, "money", "right", True),
            _tpl_col("catEntrustDomestic", "委托境内机构或个人", 160, "money", "right", True),
            _tpl_col("catEntrustOverseas", "委托境外机构", 140, "money", "right", True),
            _tpl_col("rowTotal", "合计金额", 130, "money", "right", True),
        ],
        "rows": [],
        "notes": [
            "按项目设置辅助账，多个研发形式合并为一套账；凭证信息与金额取自费用归集单的凭证事实与「其中研发金额」。",
            "人员人工费用包含薪资台账按锁定工时单分摊生成的结果。系统不产生会计分录。",
        ],
    }

    summary_2021 = {
        "key": "ledger_2021_summary", "name": "2021版研发支出辅助账汇总表", "kind": "columns",
        "title": "研发支出辅助账汇总表（2021版）",
        "header": [
            {"key": "enterpriseName", "label": "纳税人名称"},
            {"key": "period", "label": "属期"},
        ],
        "columns": [
            _tpl_col("projectCode", "项目编号", 130),
            _tpl_col("projectName", "项目名称", 220),
            _tpl_col("completion", "完成情况", 90, align="center"),
            _tpl_col("expenseType", "支出类型", 90, align="center"),
            _tpl_col("totalAllowed", "允许加计扣除金额合计", 150, "money", "right", True),
            _tpl_col("personnel", "人员人工费用", 130, "money", "right", True),
            _tpl_col("direct", "直接投入费用", 130, "money", "right", True),
            _tpl_col("depreciation", "折旧费用", 120, "money", "right", True),
            _tpl_col("intangible", "无形资产摊销", 130, "money", "right", True),
            _tpl_col("design", "新产品设计费等", 130, "money", "right", True),
            _tpl_col("firstFive", "前五项小计", 130, "money", "right", True),
            _tpl_col("otherTotal", "其他相关费用合计", 140, "money", "right", True),
            _tpl_col("otherAdjusted", "经限额调整后的其他相关费用", 190, "money", "right", True),
            _tpl_col("entrustDomestic", "委托境内机构或个人费用", 170, "money", "right", True),
            _tpl_col("entrustDomesticAllowed", "允许加计的委托境内费用", 170, "money", "right", True),
            _tpl_col("entrustOverseas", "委托境外机构费用", 150, "money", "right", True),
            _tpl_col("entrustOverseasAllowed", "经限额调整后的委托境外费用", 190, "money", "right", True),
        ],
        "rows": [],
        "notes": [
            "第6列=第1~5列之和；第7.2列按第7.1列合计与第6列×10%/(1-10%)孰小值填写；第8.2列=第8.1列×80%；第8.4列按（第6列+第7.2列+第8.2列）×2/3与第8.3列×80%孰小值填写。",
            "系统未采集资本化/费用化分期，默认全部按费用化项目列示；如需资本化项目请在项目资料中确认后按模板调整。",
        ],
    }

    detail_2015 = {
        "key": "ledger_2015_detail", "name": "2015版分项目辅助账", "kind": "columns",
        "title": "研发支出辅助账（2015版）",
        "header": [
            {"key": "projectName", "label": "项目名称"},
            {"key": "projectCode", "label": "项目编号"},
            {"key": "expenseType", "label": "资本化/费用化"},
            {"key": "projectStatus", "label": "项目实施状态"},
            {"key": "achievement", "label": "研发成果"},
            {"key": "achievementNo", "label": "研发成果证书号"},
        ],
        "columns": [
            _tpl_col("month", "月", 60, align="center"),
            _tpl_col("day", "日", 60, align="center"),
            _tpl_col("voucherType", "凭证种类", 90, align="center"),
            _tpl_col("voucherNo", "号数", 120),
            _tpl_col("voucherSummary", "摘要", 220),
            _tpl_col("debitAmount", "借方金额", 130, "money", "right", True),
            _tpl_col("creditAmount", "贷方金额", 130, "money", "right", True),
            _tpl_col("balance", "余额", 130, "money", "right", True),
            # 费用明细（借方）：大类 → 小类三级表头，与 97 号公告附件 1~4 一致
            *_ledger_2015_sub_columns(),
            _tpl_col("rowTotal", "合计", 130, "money", "right", True),
        ],
        "rows": [],
        "notes": [
            "本表依据 2015年第97号公告附件1~4 设置：费用明细（借方）按「大类 → 小类」三级表头列示，小类序号 1.1~6.5、7.0 与官方样式一致。",
            "明细子类按费用归集单的「明细子类」关键字自动归入对应小类（如 直接材料→2.1、设备折旧→3.2、差旅费→6.4）；未登记子类的费用归入该大类第一项。",
            "人工费分摊按工资薪金→1.1、五险一金（社保+公积金）→1.2、其他人工→1.3 拆分列示，口径与 A107012 第4~6行一致；补充养老/补充医疗如需单列可改由「其他费用」录入。",
            "系统仅摘录凭证事实，不产生会计分录；借方金额取「其中研发金额」，贷方与余额不自动结转。",
        ],
    }

    summary_2015 = {
        "key": "ledger_2015_summary", "name": "2015版辅助账汇总表", "kind": "columns",
        "title": "研发支出辅助账汇总表（2015版）",
        "header": [
            {"key": "enterpriseName", "label": "纳税人名称"},
            {"key": "period", "label": "年度"},
        ],
        "columns": [
            _tpl_col("projectName", "项目名称", 220),
            _tpl_col("projectCode", "项目编号", 130),
            _tpl_col("rdForm", "研发形式", 100, align="center"),
            _tpl_col("expenseType", "资本化/费用化", 110, align="center"),
            _tpl_col("projectStatus", "项目实施状态", 110, align="center"),
            _tpl_col("relatedParty", "委托方与受托方关联关系", 160, align="center"),
            _tpl_col("overseasFlag", "是否委托境外", 110, align="center"),
            # 费用明细列：与官方汇总表一致，按大类分组、小类取数（1.1~6.5、7.0、7.1）
            *_ledger_2015_sub_columns(with_overseas=True),
            _tpl_col("firstFive", "八、允许加计扣除的第1至5类费用合计", 180, "money", "right", True),
            _tpl_col("otherCap", "其他相关费用限额=第8项×10%÷(1-10%)", 190, "money", "right", True),
            _tpl_col("currentDeductible", "九、当期费用化支出可加计扣除总额", 190, "money", "right", True),
            _tpl_col("capRatio", "当期资本化可加计扣除的研发费用率", 190, "percent", "right", True),
        ],
        "rows": [],
        "notes": [
            "本表依据 2015年第97号公告附件5 设置：费用明细按「大类 → 小类」分组列示，小类金额为各项目辅助账同序号明细的合计。",
            "第9项：自主研发/合作研发/集中研发项目 = 第1~5类费用合计 + 其他相关费用（不超过限额）；委托研发项目 = 委托费用×80%。",
            "期初/期末余额、借贷方结转需企业会计核算数据，系统未采集，仅列示本期借方（研发金额）。",
        ],
    }

    a107012 = {
        "key": "ledger_a107012", "name": "研发费用加计扣除优惠明细表（A107012）", "kind": "rows",
        "title": "研发费用加计扣除优惠明细表（A107012，2025版）",
        "header": [
            {"key": "enterpriseName", "label": "纳税人名称"},
            {"key": "period", "label": "年度"},
        ],
        "columns": [],
        "rows": [
            _tpl_auto("1", "本年可享受研发费用加计扣除项目数量", "projectCount", 0, "int"),
            _tpl_calc("2", "一、自主研发、合作研发、集中研发（3＋7＋16＋19＋23＋34）", "R3+R7+R16+R19+R23+R34"),
            _tpl_calc("3", "（一）人员人工费用（4＋5＋6）", "R4+R5+R6"),
            _tpl_auto("4", "1.直接从事研发活动人员工资薪金", "laborSalary", 1),
            _tpl_auto("5", "2.直接从事研发活动人员五险一金", "laborInsurance", 1),
            _tpl_auto("6", "3.外聘研发人员的劳务费用", "laborExternal", 1),
            _tpl_calc("7", "（二）直接投入费用（8＋9＋10＋11＋12＋13＋14＋15）",
                      "R8+R9+R10+R11+R12+R13+R14+R15"),
            _tpl_auto("8", "1.研发活动直接消耗材料费用", "directMaterial", 1),
            _tpl_auto("9", "2.研发活动直接消耗燃料费用", "directFuel", 1),
            _tpl_auto("10", "3.研发活动直接消耗动力费用", "directPower", 1),
            _tpl_auto("11", "4.用于中间试验和产品试制的模具、工艺装备开发及制造费", "directMould", 1),
            _tpl_auto("12", "5.用于不构成固定资产的样品、样机及一般测试手段购置费", "directSample", 1),
            _tpl_auto("13", "6.用于试制产品的检验费", "directTest", 1),
            _tpl_auto("14", "7.用于研发活动的仪器、设备的运行维护、调整、检验、维修等费用", "directMaintain", 1),
            _tpl_auto("15", "8.通过经营租赁方式租入的用于研发活动的仪器、设备租赁费", "directLease", 1),
            _tpl_calc("16", "（三）折旧费用（17＋18）", "R17+R18"),
            _tpl_auto("17", "1.用于研发活动的仪器的折旧费", "depInstrument", 1),
            _tpl_auto("18", "2.用于研发活动的设备的折旧费", "depEquipment", 1),
            _tpl_calc("19", "（四）无形资产摊销（20＋21＋22）", "R20+R21+R22"),
            _tpl_auto("20", "1.用于研发活动的软件的摊销费用", "amortSoftware", 1),
            _tpl_auto("21", "2.用于研发活动的专利权的摊销费用", "amortPatent", 1),
            _tpl_auto("22", "3.用于研发活动的非专利技术（包括许可证、专有技术、设计和计算方法等）的摊销费用", "amortOther", 1),
            _tpl_calc("23", "（五）新产品设计费等（24＋25＋26＋27）", "R24+R25+R26+R27"),
            _tpl_auto("24", "1.新产品设计费", "designNew", 1),
            _tpl_auto("25", "2.新工艺规程制定费", "designCraft", 1),
            _tpl_auto("26", "3.新药研制的临床试验费", "designClinical", 1),
            _tpl_auto("27", "4.勘探开发技术的现场试验费", "designField", 1),
            _tpl_calc("28", "（六）其他相关费用（29＋30＋31＋32＋33）", "R29+R30+R31+R32+R33"),
            _tpl_auto("29", "1.技术图书资料费、资料翻译费、专家咨询费、高新科技研发保险费", "otherBook", 1),
            _tpl_auto("30", "2.研发成果的检索、分析、评议、论证、鉴定、评审、评估、验收费用", "otherEvaluate", 1),
            _tpl_auto("31", "3.知识产权的申请费、注册费、代理费", "otherIp", 1),
            _tpl_auto("32", "4.职工福利费、补充养老保险费、补充医疗保险费", "otherWelfare", 1),
            _tpl_auto("33", "5.差旅费、会议费", "otherTravel", 1),
            _tpl_calc("34", "（七）经限额调整后的其他相关费用", "min(R28,(R3+R7+R16+R19+R23)*0.1/0.9)"),
            _tpl_calc("35", "二、委托研发（36＋37＋39）", "R36+R37+R39"),
            _tpl_auto("36", "（一）委托境内机构或个人进行研发活动所发生的费用", "entrustDomestic", 1),
            _tpl_auto("37", "（二）委托境外机构进行研发活动发生的费用", "entrustOverseas", 1),
            _tpl_calc("38", "其中：允许加计扣除的委托境外机构进行研发活动发生的费用",
                      "min(R37*0.8,R2*2/3)"),
            _tpl_auto("39", "（三）委托境外个人进行研发活动发生的费用", "entrustOverseasPerson", 1),
            _tpl_calc("40", "三、年度研发费用小计（2＋36×80%＋38）", "R2+R36*0.8+R38"),
            _tpl_auto("41", "（一）本年费用化金额", "expensedAmount", 1),
            _tpl_auto("42", "（二）本年资本化金额", "capitalizedAmount", 1),
            _tpl_auto("43", "四、本年形成无形资产摊销额", "amortizationCurrent", 0),
            _tpl_auto("44", "五、以前年度形成无形资产本年摊销额", "amortizationPrior", 0),
            _tpl_calc("45", "六、允许扣除的研发费用合计（41＋43＋44）", "R41+R43+R44"),
            _tpl_manual("46", "减：特殊收入部分", "specialIncome", 0),
            _tpl_calc("47", "七、允许扣除的研发费用抵减特殊收入后的金额（45－46）", "R45-R46"),
            _tpl_manual("48", "减：当年销售研发活动直接形成产品（包括组成部分）对应的材料部分", "materialCost", 0),
            _tpl_manual("49", "减：以前年度销售研发活动直接形成产品对应材料部分结转金额", "priorMaterialCost", 0),
            _tpl_auto("50", "八、加计扣除比例及计算方法", "deductRatio", 0, "percent"),
            _tpl_calc("51", "九、本年研发费用加计扣除总额（47－48－49）×50", "max(0,(R47-R48-R49)*R50)"),
            _tpl_calc("52", "十、销售研发活动直接形成产品对应材料部分结转以后年度扣减金额",
                      "max(0,-(R47-R48-R49))"),
        ],
        "notes": [
            "第34行其他相关费用限额＝（第3＋7＋16＋19＋23行）×10%÷（1－10%），与第28行取孰小值。",
            "第38行委托境外可加计金额＝min（第37行×80%，第2行×2/3）；委托境外个人费用不参与加计。",
            "第46/48/49行可由研发产品处置记录自动带出，也可在本页手工调整后保存。",
        ],
    }

    return {t["key"]: t for t in (detail_2021, summary_2021, detail_2015, summary_2015, a107012)}


_LEDGER_TEMPLATES = _ledger_default_templates()


def ledger_template_default(key):
    """返回模板默认定义的深拷贝，避免调用方修改全局常量。"""
    tpl = _LEDGER_TEMPLATES.get(key)
    return json.loads(json.dumps(tpl, ensure_ascii=False)) if tpl else None


def ledger_templates():
    """模板列表：名称、类型、是否被用户改过。"""
    out = []
    for key, dft in _LEDGER_TEMPLATES.items():
        tpl = ledger_template_get(key)
        out.append({
            "key": key, "name": tpl.get("name") or dft["name"],
            "kind": tpl.get("kind") or dft["kind"], "title": tpl.get("title") or "",
            "columnCount": len(tpl.get("columns") or []),
            "rowCount": len(tpl.get("rows") or []),
            "isCustom": bool(tpl.get("isCustom")),
            "updatedAt": tpl.get("updatedAt") or "",
        })
    return {"templates": out}


def ledger_template_get(key):
    """读取模板：用户改过则返回自定义版本，否则返回默认定义。"""
    dft = ledger_template_default(key)
    if not dft:
        return None
    raw = get_config(LEDGER_TPL_PREFIX + key, None)
    if not raw:
        return {**dft, "isCustom": False, "updatedAt": ""}
    try:
        saved = json.loads(raw)
        if not isinstance(saved, dict):
            raise ValueError
    except Exception:
        return {**dft, "isCustom": False, "updatedAt": ""}
    merged = {**dft, **saved, "key": key, "isCustom": True}
    # 列/行必须为列表，避免脏数据导致生成报错
    if not isinstance(merged.get("columns"), list):
        merged["columns"] = dft.get("columns") or []
    if not isinstance(merged.get("rows"), list):
        merged["rows"] = dft.get("rows") or []
    if not isinstance(merged.get("header"), list):
        merged["header"] = dft.get("header") or []
    merged["updatedAt"] = (saved.get("updatedAt") or "")
    return merged


def _ledger_clean_template(payload):
    """清洗前端提交的模板：只保留白名单字段，剔除空列/空行。"""
    if not isinstance(payload, dict):
        return None
    cols, rows, header = [], [], []
    for c in payload.get("columns") or []:
        if not isinstance(c, dict):
            continue
        key = str(c.get("key") or "").strip()
        label = str(c.get("label") or "").strip()
        if not key or not label:
            continue
        ctype = str(c.get("type") or "text").strip()
        if ctype not in ("text", "money", "int", "percent"):
            ctype = "text"
        align = str(c.get("align") or ("right" if ctype in ("money", "int", "percent") else "left"))
        if align not in ("left", "center", "right"):
            align = "left"
        try:
            width = int(c.get("width") or 120)
        except (TypeError, ValueError):
            width = 120
        cols.append({"key": key, "label": label, "width": width, "type": ctype,
                     "align": align, "sum": bool(c.get("sum")),
                     "visible": c.get("visible") is not False,
                     **({"group": str(c.get("group")).strip()}
                        if str(c.get("group") or "").strip() else {})})
    for r in payload.get("rows") or []:
        if not isinstance(r, dict):
            continue
        label = str(r.get("label") or "").strip()
        source = str(r.get("source") or "").strip()
        if not label or not source:
            continue
        fmt = str(r.get("format") or "money").strip()
        if fmt not in ("money", "int", "percent", "text"):
            fmt = "money"
        try:
            indent = int(r.get("indent") or 0)
        except (TypeError, ValueError):
            indent = 0
        rows.append({"line": str(r.get("line") or "").strip(), "label": label,
                     "indent": max(0, min(indent, 4)), "source": source,
                     "format": fmt, "editable": bool(r.get("editable"))})
    for h in payload.get("header") or []:
        if not isinstance(h, dict):
            continue
        key = str(h.get("key") or "").strip()
        label = str(h.get("label") or "").strip()
        if key and label:
            header.append({"key": key, "label": label})
    notes = [str(n).strip() for n in (payload.get("notes") or []) if str(n).strip()]
    title = str(payload.get("title") or "").strip()
    name = str(payload.get("name") or "").strip()
    if not title or not name:
        return None
    return {"name": name, "title": title, "header": header, "columns": cols,
            "rows": rows, "notes": notes}


def save_ledger_template(body):
    """保存模板到 sys_config；只允许修改列/行/标题等格式，不允许改模板 key 与类型。"""
    key = str((body or {}).get("key") or "").strip()
    dft = _LEDGER_TEMPLATES.get(key)
    if not dft:
        return {"ok": False, "error": "模板不存在"}
    cleaned = _ledger_clean_template((body or {}).get("template") or body)
    if not cleaned:
        return {"ok": False, "error": "模板内容不合法：标题、列名与行定义不能为空"}
    if dft["kind"] == "columns" and not cleaned["columns"]:
        return {"ok": False, "error": "列式模板至少需要保留一列"}
    if dft["kind"] == "rows" and not cleaned["rows"]:
        return {"ok": False, "error": "行式模板至少需要保留一行"}
    cleaned["kind"] = dft["kind"]
    cleaned["updatedAt"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    conn = get_conn()
    try:
        conn.execute(
            "INSERT INTO sys_config (config_key, config_value, description, updated_at) "
            "VALUES (?, ?, ?, datetime('now','localtime')) "
            "ON CONFLICT(config_key) DO UPDATE SET config_value=excluded.config_value, "
            "description=excluded.description, updated_at=datetime('now','localtime')",
            (LEDGER_TPL_PREFIX + key, json.dumps(cleaned, ensure_ascii=False),
             "研发支出辅助账模板：" + dft["name"]),
        )
        conn.commit()
    finally:
        conn.close()
    return {"ok": True, "template": ledger_template_get(key)}


def reset_ledger_template(key):
    """恢复默认模板：删除自定义配置。"""
    if key not in _LEDGER_TEMPLATES:
        return {"ok": False, "error": "模板不存在"}
    conn = get_conn()
    try:
        conn.execute("DELETE FROM sys_config WHERE config_key = ?", (LEDGER_TPL_PREFIX + key,))
        conn.commit()
    finally:
        conn.close()
    return {"ok": True, "template": ledger_template_get(key)}


def _ledger_calc(expr, values):
    """安全计算公式：支持 R行号、四则运算、括号、min/max，其他写法一律按 0 处理。"""
    expr = str(expr or "").strip()
    if not expr:
        return 0.0
    try:
        tree = ast.parse(expr, mode="eval")
    except SyntaxError:
        return 0.0

    def ev(node):
        if isinstance(node, ast.Expression):
            return ev(node.body)
        if isinstance(node, ast.Constant):
            return float(node.value) if isinstance(node.value, (int, float)) else 0.0
        if isinstance(node, ast.BinOp):
            a, b = ev(node.left), ev(node.right)
            if isinstance(node.op, ast.Add):
                return a + b
            if isinstance(node.op, ast.Sub):
                return a - b
            if isinstance(node.op, ast.Mult):
                return a * b
            if isinstance(node.op, ast.Div):
                return a / b if b else 0.0
            raise ValueError("unsupported op")
        if isinstance(node, ast.UnaryOp):
            if isinstance(node.op, ast.USub):
                return -ev(node.operand)
            if isinstance(node.op, ast.UAdd):
                return ev(node.operand)
            raise ValueError("unsupported unary")
        if isinstance(node, ast.Name):
            m = re.fullmatch(r"[Rr](\d+)", node.id.strip())
            if not m:
                raise ValueError("unsupported name")
            return float(values.get(int(m.group(1)), 0.0) or 0.0)
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) \
                and node.func.id in ("min", "max") and len(node.args) == 2:
            a, b = ev(node.args[0]), ev(node.args[1])
            return min(a, b) if node.func.id == "min" else max(a, b)
        raise ValueError("unsupported node")

    try:
        return round(ev(tree), 2)
    except Exception:
        return 0.0


# ---------- 辅助账生成：公共取数 ----------

# 费用类别 → 明细列 key（2015版委外列名为 catEntrust）
LEDGER_CAT_COL = {
    "人员人工费用": "catPersonnel", "直接投入费用": "catDirect",
    "折旧费用": "catDepreciation", "无形资产摊销": "catIntangible",
    "新产品设计费": "catDesign", "其他费用": "catOther",
    "委外研发费": "catEntrust",
}


def _ledger_year_list(enterprise_id):
    """可选年度：库内有费用/人工分摊的年度 + 当前年度，倒序。"""
    conn = get_conn()
    years = set()
    try:
        for sql in (
            "SELECT DISTINCT substr(expense_date,1,4) AS y FROM rd_expense "
            "WHERE is_deleted = 0 AND substr(expense_date,1,4) <> ''",
            "SELECT DISTINCT substr(period,1,4) AS y FROM rd_labor_allocation "
            "WHERE is_deleted = 0 AND substr(period,1,4) <> ''",
            "SELECT DISTINCT substr(disposal_date,1,4) AS y FROM rd_disposal "
            "WHERE is_deleted = 0 AND substr(disposal_date,1,4) <> ''",
        ):
            for r in conn.execute(sql):
                if re.fullmatch(r"\d{4}", str(r["y"] or "")):
                    years.add(int(r["y"]))
    except Exception:
        pass
    finally:
        conn.close()
    years.add(datetime.now().year)
    return sorted(years, reverse=True)


def _ledger_enterprise_name(enterprise_id):
    conn = get_conn()
    try:
        row = conn.execute("SELECT * FROM enterprise WHERE id = ?", (enterprise_id,)).fetchone()
    except Exception:
        row = None
    finally:
        conn.close()
    if not row:
        return ""
    for k in ("enterprise_name", "name", "ent_name"):
        try:
            if row[k]:
                return str(row[k])
        except Exception:
            continue
    return ""


def _ledger_project_meta(enterprise_id):
    """项目元数据：编号/名称/类型/状态/起止日期。"""
    conn = get_conn()
    conds, params = ["is_deleted = 0"], []
    if enterprise_id:
        conds.append("(enterprise_id IS ? OR enterprise_id IS NULL)")
        params.append(enterprise_id)
    rows = conn.execute(
        "SELECT id, project_code, project_name, project_type, status, start_date, end_date "
        "FROM rd_project WHERE " + " AND ".join(conds), params,
    ).fetchall()
    conn.close()
    return {r["id"]: row_to_dict(r) for r in rows}


def _ledger_completion(meta):
    """完成情况：项目状态已结项/已完成，或结束日期早于当前 → 已结束。"""
    status = str((meta or {}).get("status") or "")
    if status in ("已结项", "已完成", "验收完成"):
        return "已结束"
    return "未结束"


def _ledger_split_md(date_str):
    s = str(date_str or "")
    m = re.match(r"^(\d{4})-(\d{1,2})-(\d{1,2})", s)
    if m:
        return m.group(2).zfill(2), m.group(3).zfill(2)
    m = re.match(r"^(\d{4})-(\d{1,2})$", s)
    if m:
        return m.group(2).zfill(2), ""
    return "", ""


def _ledger_is_overseas(rec):
    """委外费用是否委托境外：按明细子类（如「境外委托」）判断。"""
    sub = str((rec or {}).get("expenseSubType") or "")
    return ("境外" in sub) or ("国外" in sub)


def _ledger_disposal_summary(enterprise_id, year):
    """研发产品处置：应冲减材料费 + 特殊收入。"""
    conn = get_conn()
    conds, params = ["is_deleted = 0", "substr(disposal_date,1,4) = ?"], [str(year)]
    if enterprise_id:
        conds.append("enterprise_id IS ?"); params.append(enterprise_id)
    row = conn.execute(
        "SELECT COALESCE(SUM(material_cost),0) AS material, "
        "COALESCE(SUM(special_income),0) AS special, "
        "COALESCE(SUM(income_amount),0) AS income, "
        "COALESCE(SUM(cost_amount),0) AS cost, COUNT(*) AS cnt "
        "FROM rd_disposal WHERE " + " AND ".join(conds), params,
    ).fetchone()
    conn.close()
    return {"materialCost": round(float(row["material"] or 0), 2),
            "specialIncome": round(float(row["special"] or 0), 2),
            "income": round(float(row["income"] or 0), 2),
            "cost": round(float(row["cost"] or 0), 2),
            "count": int(row["cnt"] or 0)}


def _ledger_labor_split(records, personnel=None):
    """人员人工费用拆分为 工资薪金 / 五险一金（社保＋公积金）/ 外聘人员劳务费。

    逐条沿用 `_ledger_record_subs` 的拆分口径（人工费分摊按薪资台账四项比例还原，
    手工归集单按明细子类归集），保证 A107012 第4/5/6行合计与第3行、与人员人工
    费用类别合计三者一致；无记录时返回全 0。
    """
    f = {"salary": 0.0, "insurance": 0.0, "external": 0.0}
    for rec in records or []:
        if (rec.get("expenseType") or "") != "人员人工费用":
            continue
        amt = round(float(rec.get("amount") or 0), 2)
        if not amt:
            continue
        subs = _ledger_record_subs(rec, amt)
        f["salary"] += subs.get("sub11", 0.0)
        f["insurance"] += subs.get("sub12", 0.0)
        f["external"] += subs.get("sub13", 0.0)
    f = {k: round(v, 2) for k, v in f.items()}
    # 尾差归工资薪金，确保三项合计等于人员人工费用类别合计
    if personnel is not None:
        diff = round(float(personnel or 0) - sum(f.values()), 2)
        if diff:
            f["salary"] = round(f["salary"] + diff, 2)
    return f


def _ledger_sub_match(sub, keywords):
    s = str(sub or "")
    return any(k in s for k in keywords)


def _ledger_split_subtypes(records):
    """按明细子类把六类费用拆到 A107012 明细行（匹配不到时归入该类第一行）。"""
    f = {
        "directMaterial": 0.0, "directFuel": 0.0, "directPower": 0.0,
        "directMould": 0.0, "directSample": 0.0, "directTest": 0.0,
        "directMaintain": 0.0, "directLease": 0.0,
        "depInstrument": 0.0, "depEquipment": 0.0,
        "amortSoftware": 0.0, "amortPatent": 0.0, "amortOther": 0.0,
        "designNew": 0.0, "designCraft": 0.0, "designClinical": 0.0, "designField": 0.0,
        "otherBook": 0.0, "otherEvaluate": 0.0, "otherIp": 0.0,
        "otherWelfare": 0.0, "otherTravel": 0.0,
        "entrustDomestic": 0.0, "entrustOverseas": 0.0,
    }
    for rec in records or []:
        cat = rec.get("expenseType") or ""
        amt = round(float(rec.get("amount") or 0), 2)
        if not amt:
            continue
        sub = rec.get("expenseSubType")
        if cat == "直接投入费用":
            if _ledger_sub_match(sub, ("材料",)):
                f["directMaterial"] += amt
            elif _ledger_sub_match(sub, ("燃料",)):
                f["directFuel"] += amt
            elif _ledger_sub_match(sub, ("动力", "水电", "能源")):
                f["directPower"] += amt
            elif _ledger_sub_match(sub, ("模具", "工艺装备")):
                f["directMould"] += amt
            elif _ledger_sub_match(sub, ("样品", "样机")):
                f["directSample"] += amt
            elif _ledger_sub_match(sub, ("检验", "检测")):
                f["directTest"] += amt
            elif _ledger_sub_match(sub, ("维护", "维修", "运维", "调整")):
                f["directMaintain"] += amt
            elif _ledger_sub_match(sub, ("租赁",)):
                f["directLease"] += amt
            else:
                f["directMaterial"] += amt
        elif cat == "折旧费用":
            if _ledger_sub_match(sub, ("仪器",)):
                f["depInstrument"] += amt
            else:
                f["depEquipment"] += amt
        elif cat == "无形资产摊销":
            if _ledger_sub_match(sub, ("软件",)):
                f["amortSoftware"] += amt
            elif _ledger_sub_match(sub, ("专利",)):
                f["amortPatent"] += amt
            else:
                f["amortOther"] += amt
        elif cat == "新产品设计费":
            if _ledger_sub_match(sub, ("新工艺",)):
                f["designCraft"] += amt
            elif _ledger_sub_match(sub, ("临床",)):
                f["designClinical"] += amt
            elif _ledger_sub_match(sub, ("现场试验", "勘探")):
                f["designField"] += amt
            else:
                f["designNew"] += amt
        elif cat == "其他费用":
            if _ledger_sub_match(sub, ("图书", "翻译", "咨询", "保险")):
                f["otherBook"] += amt
            elif _ledger_sub_match(sub, ("检索", "评议", "论证", "鉴定", "评审", "评估", "验收")):
                f["otherEvaluate"] += amt
            elif _ledger_sub_match(sub, ("知识产权", "申请费", "注册费", "代理费")):
                f["otherIp"] += amt
            elif _ledger_sub_match(sub, ("福利", "补充养老", "补充医疗")):
                f["otherWelfare"] += amt
            elif _ledger_sub_match(sub, ("差旅", "会议")):
                f["otherTravel"] += amt
            else:
                f["otherBook"] += amt
        elif cat == "委外研发费":
            if _ledger_is_overseas(rec):
                f["entrustOverseas"] += amt
            else:
                f["entrustDomestic"] += amt
    return {k: round(v, 2) for k, v in f.items()}


def _ledger_agg_fields(enterprise_id, year):
    """年度汇总口径（与 2021版汇总表、A107012 一致）：六大类 + 委托 + 限额调整。"""
    data = auxiliary_ledger(enterprise_id, None, year, "2021")
    ratio = data.get("ratio") or other_expense_ratio()
    projects = [p for p in data.get("projects", []) if float(p.get("totalAmount") or 0) > 0]
    records = []
    for p in projects:
        records.extend(p.get("records") or [])
    cat_totals = {c: 0.0 for c in EXPENSE_CATEGORY_ORDER}
    for p in projects:
        for c in EXPENSE_CATEGORY_ORDER:
            node = (p.get("categories") or {}).get(c) or {}
            cat_totals[c] += float(node.get("amount") or 0)
    cat_totals = {k: round(v, 2) for k, v in cat_totals.items()}

    personnel = cat_totals.get("人员人工费用", 0)
    direct = cat_totals.get("直接投入费用", 0)
    depreciation = cat_totals.get("折旧费用", 0)
    intangible = cat_totals.get("无形资产摊销", 0)
    design = cat_totals.get("新产品设计费", 0)
    other_total = cat_totals.get("其他费用", 0)
    entrust_total = cat_totals.get("委外研发费", 0)
    first_five = round(personnel + direct + depreciation + intangible + design, 2)

    subtypes = _ledger_split_subtypes(records)
    # 委外境内外以子类为准；若拆分后与类别合计不符（历史数据无子类），差额按境内处理
    split_entrust = round(subtypes["entrustDomestic"] + subtypes["entrustOverseas"], 2)
    if abs(split_entrust - entrust_total) > 0.005:
        subtypes["entrustDomestic"] = round(
            subtypes["entrustDomestic"] + (entrust_total - split_entrust), 2)

    cap = round(first_five * ratio / (1 - ratio), 2) if ratio < 1 else 0.0
    other_adjusted = round(min(other_total, cap), 2)
    entrust_domestic_allowed = round(subtypes["entrustDomestic"] * 0.8, 2)
    overseas_cap = round((first_five + other_adjusted + entrust_domestic_allowed) * 2 / 3, 2)
    entrust_overseas_allowed = round(min(subtypes["entrustOverseas"] * 0.8, overseas_cap), 2)

    labor = _ledger_labor_split(records, personnel)
    # 行6「外聘研发人员的劳务费用」直接取拆分结果（不再用残差，避免把社保/公积金挤到第6行）
    labor_external = labor["external"]
    disposal = _ledger_disposal_summary(enterprise_id, year)

    annual = round(first_five + other_adjusted + entrust_domestic_allowed
                   + entrust_overseas_allowed, 2)
    fields = {
        "projectCount": len(projects),
        "personnel": personnel, "direct": direct, "depreciation": depreciation,
        "intangible": intangible, "design": design, "otherTotal": other_total,
        "entrustDomestic": round(subtypes["entrustDomestic"], 2),
        "entrustOverseas": round(subtypes["entrustOverseas"], 2),
        "entrustTotal": entrust_total,
        "firstFive": first_five,
        "otherCap": cap, "otherAdjusted": other_adjusted,
        "entrustDomesticAllowed": entrust_domestic_allowed,
        "entrustOverseasAllowed": entrust_overseas_allowed,
        "totalAllowed": annual,
        "expensedAmount": annual, "capitalizedAmount": 0.0,
        "amortizationCurrent": 0.0, "amortizationPrior": 0.0,
        "entrustOverseasPerson": 0.0,
        "laborSalary": labor["salary"], "laborInsurance": labor["insurance"],
        "laborExternal": labor_external, "laborOther": labor["external"],
        "specialIncome": disposal["specialIncome"],
        "materialCost": disposal["materialCost"],
        "priorMaterialCost": 0.0,
        "deductRatio": 1.0,
        "ratio": ratio,
        "disposal": disposal,
        "expenseRecordCount": len(records),
        "totalAmount": round(sum(cat_totals.values()), 2),
    }
    fields.update(subtypes)
    return fields


def _ledger_block_meta(enterprise_id, meta, rd_form, enterprise_name, year):
    """项目辅助账表头字段值（各版式共用，模板按需取用）。"""
    meta = meta or {}
    form = rd_form or "自主研发"
    return {
        "projectCode": meta.get("projectCode") or "",
        "projectName": meta.get("projectName") or "",
        "completion": _ledger_completion(meta),
        "expenseType": "费用化",
        "projectStatus": "未完成" if _ledger_completion(meta) == "未结束" else "已完成",
        "rdForm": form,
        "relatedParty": "不存在" if form == "委托研发" else "—",
        "overseasFlag": "—" if form != "委托研发" else "委托境内",
        "achievement": "—",
        "achievementNo": "—",
        "enterpriseName": enterprise_name,
        "period": str(year) + " 年度",
    }


def _ledger_detail_rows(records, version, form):
    """把辅助账凭证事实转成模板行（列 key 与模板列定义一一对应）。"""
    rows = []
    for rec in records or []:
        cat = rec.get("expenseType") or ""
        amount = round(float(rec.get("amount") or 0), 2)
        if not amount:
            continue
        voucher_amount = round(float(rec.get("voucherAmount") or amount), 2)
        date = rec.get("voucherDate") or rec.get("expenseDate") or ""
        no = rec.get("voucherNo") or rec.get("billNo") or ""
        summary = rec.get("voucherSummary") or rec.get("description") or ""
        row = {"voucherType": "记", "voucherNo": no, "voucherSummary": summary,
               "rowTotal": amount, "rowDate": str(date)[:10]}
        for k in ("catPersonnel", "catDirect", "catDepreciation", "catIntangible",
                  "catDesign", "catOther", "catEntrust", "catEntrustDomestic",
                  "catEntrustOverseas"):
            row[k] = 0.0
        for k in LEDGER_2015_SUB_KEYS:
            row[k] = 0.0
        col = LEDGER_CAT_COL.get(cat)
        if cat == "委外研发费":
            # 2021版区分境内外，2015版只列七、委托外部费用
            if version == "2021":
                row["catEntrustDomestic" if not _ledger_is_overseas(rec) else "catEntrustOverseas"] = amount
            else:
                row["catEntrust"] = amount
        elif col:
            row[col] = amount
        if version == "2015":
            # 大类下的小类明细（1.1~6.5、7.0/7.1）
            row.update(_ledger_record_subs(rec, amount))
        if version == "2021":
            row.update({"voucherDate": str(date)[:10], "voucherAmount": voucher_amount,
                        "taxAmount": amount})
        else:
            month, day = _ledger_split_md(date)
            row.update({"month": month, "day": day, "debitAmount": amount,
                        "creditAmount": 0.0, "balance": 0.0,
                        "voucherAmount": voucher_amount, "taxAmount": amount})
        rows.append(row)
    return rows


def _ledger_total_row(rows, columns, label="合计"):
    """合计行：对模板标记 sum=True 的列求和，首个可见文本列显示「合计」。"""
    total = {}
    for c in columns or []:
        key = c.get("key")
        if c.get("sum"):
            total[key] = round(sum(float(r.get(key) or 0) for r in rows), 2)
        elif c.get("type") in ("money", "int", "percent"):
            total[key] = 0.0
        else:
            total[key] = ""
    first_text = next((c["key"] for c in (columns or []) if c.get("type") == "text"), None)
    if first_text:
        total[first_text] = label
    return total


def _ledger_detail_document(enterprise_id, year, version, project_id=None, user=None):
    """第3步：按模板生成分项目辅助账明细。"""
    tpl_key = "ledger_2015_detail" if version == "2015" else "ledger_2021_detail"
    tpl = ledger_template_get(tpl_key) or {}
    columns = [c for c in (tpl.get("columns") or []) if c.get("visible", True)]
    data = auxiliary_ledger(enterprise_id, project_id, year, version)
    meta_map = _ledger_project_meta(enterprise_id)
    ent_name = _ledger_enterprise_name(enterprise_id)
    blocks = []
    total_amount = 0.0
    record_count = 0
    for g in data.get("projects") or []:
        pid = g.get("projectId") or 0
        meta = meta_map.get(pid) or {"projectCode": g.get("projectCode"),
                                     "projectName": g.get("projectName")}
        form = g.get("rdForm") or "自主研发"
        rows = _ledger_detail_rows(g.get("records") or [], version, form)
        if not rows:
            continue
        header_values = _ledger_block_meta(enterprise_id, meta, form, ent_name, year)
        total_row = _ledger_total_row(rows, columns)
        amount = round(sum(float(r.get("rowTotal") or 0) for r in rows), 2)
        total_amount += amount
        record_count += len(rows)
        blocks.append({
            "projectId": pid,
            "projectCode": header_values["projectCode"],
            "projectName": header_values["projectName"] or g.get("projectName") or "",
            "rdForm": form,
            "headerValues": header_values,
            "rows": rows,
            "totalRow": total_row,
            "count": len(rows),
            "amount": round(amount, 2),
        })
    payload = {
        "stage": "detail", "stageName": LEDGER_STAGE_NAMES["detail"],
        "version": version, "year": str(year),
        "templateKey": tpl_key, "templateName": tpl.get("name") or "",
        "title": tpl.get("title") or "",
        "header": tpl.get("header") or [], "columns": columns,
        "blocks": blocks, "notes": tpl.get("notes") or [],
        "totals": {"projectCount": len(blocks), "recordCount": record_count,
                   "amount": round(total_amount, 2)},
    }
    return payload


def _ledger_summary_2021(enterprise_id, year):
    """第4步（2021版）：按官方汇总表勾稽生成项目行与小计/合计行。"""
    tpl_key = "ledger_2021_summary"
    tpl = ledger_template_get(tpl_key) or {}
    columns = [c for c in (tpl.get("columns") or []) if c.get("visible", True)]
    data = auxiliary_ledger(enterprise_id, None, year, "2021")
    ratio = data.get("ratio") or other_expense_ratio()
    meta_map = _ledger_project_meta(enterprise_id)
    ent_name = _ledger_enterprise_name(enterprise_id)

    project_rows = []
    for g in data.get("projects") or []:
        if float(g.get("totalAmount") or 0) <= 0:
            continue
        pid = g.get("projectId") or 0
        meta = meta_map.get(pid) or {"projectCode": g.get("projectCode"),
                                     "projectName": g.get("projectName")}
        cats = {c: float((g.get("categories") or {}).get(c, {}).get("amount") or 0)
                for c in EXPENSE_CATEGORY_ORDER}
        records = g.get("records") or []
        entrust_domestic = round(sum(float(r.get("amount") or 0) for r in records
                                     if r.get("expenseType") == "委外研发费"
                                     and not _ledger_is_overseas(r)), 2)
        entrust_total = cats.get("委外研发费", 0)
        # 历史数据无子类时，委外全部按境内列示
        if entrust_domestic <= 0 and entrust_total > 0:
            entrust_domestic = entrust_total
        entrust_overseas = round(max(0.0, entrust_total - entrust_domestic), 2)
        first_five = round(cats["人员人工费用"] + cats["直接投入费用"] + cats["折旧费用"]
                           + cats["无形资产摊销"] + cats["新产品设计费"], 2)
        meta_values = _ledger_block_meta(enterprise_id, meta, g.get("rdForm"),
                                         ent_name, year)
        project_rows.append({
            "kind": "project", "projectId": pid,
            "projectCode": meta_values["projectCode"],
            "projectName": meta_values["projectName"] or g.get("projectName") or "",
            "completion": meta_values["completion"],
            "expenseType": "费用化",
            "personnel": round(cats["人员人工费用"], 2),
            "direct": round(cats["直接投入费用"], 2),
            "depreciation": round(cats["折旧费用"], 2),
            "intangible": round(cats["无形资产摊销"], 2),
            "design": round(cats["新产品设计费"], 2),
            "otherTotal": round(cats["其他费用"], 2),
            "firstFive": first_five,
            "entrustDomestic": entrust_domestic,
            "entrustOverseas": entrust_overseas,
            "otherAdjusted": 0.0, "entrustDomesticAllowed": 0.0,
            "entrustOverseasAllowed": 0.0, "totalAllowed": 0.0,
        })

    total_other = round(sum(r["otherTotal"] for r in project_rows), 2)
    total_five = round(sum(r["firstFive"] for r in project_rows), 2)
    total_domestic = round(sum(r["entrustDomestic"] for r in project_rows), 2)
    total_overseas = round(sum(r["entrustOverseas"] for r in project_rows), 2)
    cap = round(total_five * ratio / (1 - ratio), 2) if ratio < 1 else 0.0
    total_other_adjusted = round(min(total_other, cap), 2)
    total_domestic_allowed = round(total_domestic * 0.8, 2)
    overseas_cap = round((total_five + total_other_adjusted + total_domestic_allowed) * 2 / 3, 2)
    total_overseas_allowed = round(min(total_overseas * 0.8, overseas_cap), 2)
    # 其他相关费用按各项 7.1 占比分摊；委托境外按 8.3 占比分摊（官方分摊规则）
    for r in project_rows:
        if total_other > 0:
            r["otherAdjusted"] = round(total_other_adjusted * r["otherTotal"] / total_other, 2)
        r["entrustDomesticAllowed"] = round(r["entrustDomestic"] * 0.8, 2)
        if total_overseas > 0:
            r["entrustOverseasAllowed"] = round(
                total_overseas_allowed * r["entrustOverseas"] / total_overseas, 2)
        r["totalAllowed"] = round(r["firstFive"] + r["otherAdjusted"]
                                  + r["entrustDomesticAllowed"] + r["entrustOverseasAllowed"], 2)

    def subtotal(kind, label):
        row = {"kind": kind, "projectCode": label}
        for key in ("personnel", "direct", "depreciation", "intangible", "design",
                    "otherTotal", "firstFive", "otherAdjusted", "entrustDomestic",
                    "entrustDomesticAllowed", "entrustOverseas", "entrustOverseasAllowed",
                    "totalAllowed"):
            row[key] = round(sum(r[key] for r in project_rows), 2)
        row["projectName"] = ""; row["completion"] = ""; row["expenseType"] = ""
        return row

    capitalize_row = {"kind": "subtotal", "projectCode": "资本化金额小计",
                      "projectName": "", "completion": "", "expenseType": "",
                      **{k: 0.0 for k in ("personnel", "direct", "depreciation", "intangible",
                                          "design", "otherTotal", "firstFive", "otherAdjusted",
                                          "entrustDomestic", "entrustDomesticAllowed",
                                          "entrustOverseas", "entrustOverseasAllowed",
                                          "totalAllowed")}}
    expensed_row = subtotal("subtotal", "费用化金额小计")
    other_row = {"kind": "subtotal", "projectCode": "其中：其他事项",
                 "projectName": "", "completion": "", "expenseType": "",
                 **{k: 0.0 for k in ("personnel", "direct", "depreciation", "intangible",
                                     "design", "otherTotal", "firstFive", "otherAdjusted",
                                     "entrustDomestic", "entrustDomesticAllowed",
                                     "entrustOverseas", "entrustOverseasAllowed",
                                     "totalAllowed")}}
    total_row = {"kind": "total", "projectCode": "金额合计", "projectName": "",
                 "completion": "", "expenseType": ""}
    for key in ("personnel", "direct", "depreciation", "intangible", "design", "otherTotal",
                "firstFive", "otherAdjusted", "entrustDomestic", "entrustDomesticAllowed",
                "entrustOverseas", "entrustOverseasAllowed", "totalAllowed"):
        total_row[key] = round(capitalize_row[key] + expensed_row[key] + other_row[key], 2)

    rows = project_rows + [capitalize_row, expensed_row, other_row, total_row]
    payload = {
        "stage": "summary", "stageName": LEDGER_STAGE_NAMES["summary"],
        "version": "2021", "year": str(year),
        "templateKey": tpl_key, "templateName": tpl.get("name") or "",
        "title": tpl.get("title") or "",
        "header": tpl.get("header") or [], "columns": columns,
        "headerValues": {"enterpriseName": ent_name, "period": str(year) + " 年度"},
        "rows": rows, "notes": tpl.get("notes") or [],
        "totals": {"projectCount": len(project_rows), "totalAllowed": total_row["totalAllowed"],
                   "otherCap": cap, "otherAdjusted": total_other_adjusted},
    }
    return payload


def _ledger_summary_2015(enterprise_id, year):
    """第4步（2015版）：项目明细 + 期初/借贷/结转/期末行。"""
    tpl_key = "ledger_2015_summary"
    tpl = ledger_template_get(tpl_key) or {}
    columns = [c for c in (tpl.get("columns") or []) if c.get("visible", True)]
    data = auxiliary_ledger(enterprise_id, None, year, "2015")
    ratio = data.get("ratio") or other_expense_ratio()
    meta_map = _ledger_project_meta(enterprise_id)
    ent_name = _ledger_enterprise_name(enterprise_id)

    project_rows = []
    for g in data.get("projects") or []:
        if float(g.get("totalAmount") or 0) <= 0:
            continue
        pid = g.get("projectId") or 0
        meta = meta_map.get(pid) or {"projectCode": g.get("projectCode"),
                                     "projectName": g.get("projectName")}
        form = g.get("rdForm") or "自主研发"
        cats = {c: float((g.get("categories") or {}).get(c, {}).get("amount") or 0)
                for c in EXPENSE_CATEGORY_ORDER}
        records = g.get("records") or []
        entrust = round(cats.get("委外研发费", 0), 2)
        overseas = round(sum(float(r.get("amount") or 0) for r in records
                             if r.get("expenseType") == "委外研发费"
                             and _ledger_is_overseas(r)), 2)
        first_five = round(cats["人员人工费用"] + cats["直接投入费用"] + cats["折旧费用"]
                           + cats["无形资产摊销"] + cats["新产品设计费"], 2)
        cap = round(first_five * ratio / (1 - ratio), 2) if ratio < 1 else 0.0
        if form == "委托研发":
            # 委托研发：委托费用×80%（委托境外个人不享受，系统未采集，按机构处理）
            current = round(entrust * commissioned_ratio(), 2)
        else:
            current = round(first_five + min(cats["其他费用"], cap), 2)
        mv = _ledger_block_meta(enterprise_id, meta, form, ent_name, year)
        # 费用明细小类：按项目逐笔归集，口径与明细账小类完全一致
        subs = {k: 0.0 for k in LEDGER_2015_SUB_KEYS}
        for rec in records:
            rec_amt = round(float(rec.get("amount") or 0), 2)
            for key, val in _ledger_record_subs(rec, rec_amt).items():
                if key in subs:
                    subs[key] = round(subs[key] + val, 2)
        project_rows.append({
            "kind": "project", "projectId": pid,
            "projectName": mv["projectName"] or g.get("projectName") or "",
            "projectCode": mv["projectCode"],
            "rdForm": form, "expenseType": "费用化",
            "projectStatus": mv["projectStatus"],
            "relatedParty": mv["relatedParty"],
            "overseasFlag": ("委托境外" if overseas > 0 else "委托境内") if form == "委托研发" else "—",
            "achievement": mv["achievement"], "achievementNo": mv["achievementNo"],
            "catPersonnel": round(cats["人员人工费用"], 2),
            "catDirect": round(cats["直接投入费用"], 2),
            "catDepreciation": round(cats["折旧费用"], 2),
            "catIntangible": round(cats["无形资产摊销"], 2),
            "catDesign": round(cats["新产品设计费"], 2),
            "catOther": round(cats["其他费用"], 2),
            "catEntrust": entrust, "entrustOverseas": overseas,
            **subs,
            "firstFive": first_five, "otherCap": cap,
            "currentDeductible": current, "capRatio": 0.0,
        })

    money_keys = ("catPersonnel", "catDirect", "catDepreciation", "catIntangible",
                  "catDesign", "catOther", "catEntrust", "entrustOverseas",
                  "firstFive", "otherCap", "currentDeductible") + tuple(LEDGER_2015_SUB_KEYS)
    summed = {k: round(sum(r[k] for r in project_rows), 2) for k in money_keys}

    def flow_row(label, values, kind="subtotal"):
        row = {"kind": kind, "projectName": label, "projectCode": "", "rdForm": "",
               "expenseType": "", "projectStatus": "", "relatedParty": "",
               "overseasFlag": "", "achievement": "", "achievementNo": "", "capRatio": 0.0}
        row.update(values)
        return row

    zero = {k: 0.0 for k in money_keys}
    opening = flow_row("1.0 期初余额", dict(zero))
    debit = flow_row("2.0 本期借方发生额", dict(summed))
    credit = flow_row("3.0 本期贷方发生额", dict(zero))
    to_admin = flow_row("4.0 其中：结转管理费用", dict(summed))
    to_asset = flow_row("5.0 结转无形资产", dict(zero))
    closing = flow_row("6.0 期末余额", dict(zero))
    rows = [opening, debit, credit, to_admin, to_asset, closing] + project_rows
    payload = {
        "stage": "summary", "stageName": LEDGER_STAGE_NAMES["summary"],
        "version": "2015", "year": str(year),
        "templateKey": tpl_key, "templateName": tpl.get("name") or "",
        "title": tpl.get("title") or "",
        "header": tpl.get("header") or [], "columns": columns,
        "headerValues": {"enterpriseName": ent_name, "period": str(year) + " 年度"},
        "rows": rows, "notes": tpl.get("notes") or [],
        "totals": {"projectCount": len(project_rows),
                   "currentDeductible": summed["currentDeductible"],
                   "otherCap": summed["otherCap"]},
    }
    return payload


def _ledger_summary_document(enterprise_id, year, version):
    return (_ledger_summary_2015(enterprise_id, year) if version == "2015"
            else _ledger_summary_2021(enterprise_id, year))


def _ledger_a107012_document(enterprise_id, year, version, overrides=None):
    """第5步：A107012（2025版）按模板行定义生成，calc 行由公式实时计算。"""
    tpl_key = "ledger_a107012"
    tpl = ledger_template_get(tpl_key) or {}
    fields = _ledger_agg_fields(enterprise_id, year)
    overrides = {k: v for k, v in (overrides or {}).items() if isinstance(v, (int, float))}
    fields.update(overrides)
    ent_name = _ledger_enterprise_name(enterprise_id)

    values = {}
    out_rows = []
    calc_entries = []
    for row in tpl.get("rows") or []:
        source = str(row.get("source") or "")
        fmt = row.get("format") or "money"
        entry = {
            "line": str(row.get("line") or ""), "label": row.get("label") or "",
            "indent": int(row.get("indent") or 0), "format": fmt,
            "editable": bool(row.get("editable")),
            "field": source.split(":", 1)[1] if ":" in source else "",
            "source": source, "value": 0.0, "text": "",
        }
        out_rows.append(entry)
        if source.startswith("calc:"):
            # 官方行号存在「前行引用后行」（如第2行引用3/7/16…），先占位后迭代计算
            calc_entries.append(entry)
            continue
        if source.startswith("auto:"):
            entry["value"] = round(float(fields.get(source[5:]) or 0), 2)
        elif source.startswith("manual:"):
            entry["value"] = round(float(fields.get(source[7:]) or 0), 2)
        elif source.startswith("fixed:"):
            entry["text"] = source[6:]
            try:
                entry["value"] = float(entry["text"])
            except ValueError:
                entry["value"] = 0.0
        if re.fullmatch(r"\d+", entry["line"].strip()):
            values[int(entry["line"].strip())] = entry["value"]

    # 迭代求解公式行，直到数值稳定（依赖为有向无环图，通常 2~3 轮即收敛）
    for _ in range(60):
        changed = False
        for entry in calc_entries:
            new_value = _ledger_calc(entry["source"][5:], values)
            if abs(float(new_value) - float(entry["value"])) > 0.005:
                entry["value"] = new_value
                changed = True
            if re.fullmatch(r"\d+", entry["line"].strip()):
                values[int(entry["line"].strip())] = new_value
        if not changed:
            break

    payload = {
        "stage": "a107012", "stageName": LEDGER_STAGE_NAMES["a107012"],
        "version": version, "year": str(year),
        "templateKey": tpl_key, "templateName": tpl.get("name") or "",
        "title": tpl.get("title") or "",
        "header": tpl.get("header") or [],
        "headerValues": {"enterpriseName": ent_name, "period": str(year) + " 年度"},
        "rows": out_rows, "notes": tpl.get("notes") or [],
        "overrides": overrides,
        "fields": {k: v for k, v in fields.items() if isinstance(v, (int, float))},
        "totals": {"deductTotal": values.get(51, 0.0), "annual": values.get(40, 0.0),
                   "deductibleBase": values.get(47, 0.0)},
    }
    return payload


def _ledger_save_document(enterprise_id, year, version, stage, payload, template_key, user):
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    payload["generatedAt"] = now
    payload["generatedBy"] = (user or {}).get("name") or (user or {}).get("username") or ""
    payload["generatedById"] = (user or {}).get("id") or 0
    conn = get_conn()
    try:
        conn.execute(
            "INSERT INTO rd_ledger_document (enterprise_id, year, version, stage, template_key, "
            "payload, created_by, created_by_name, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now','localtime'), datetime('now','localtime')) "
            "ON CONFLICT(enterprise_id, year, version, stage) DO UPDATE SET "
            "template_key=excluded.template_key, payload=excluded.payload, "
            "created_by=excluded.created_by, created_by_name=excluded.created_by_name, "
            "created_at=excluded.created_at, updated_at=datetime('now','localtime')",
            (enterprise_id or 0, str(year), version, stage, template_key,
             json.dumps(payload, ensure_ascii=False), (user or {}).get("id") or 0,
             (user or {}).get("name") or (user or {}).get("username") or ""),
        )
        conn.commit()
    finally:
        conn.close()
    return payload


def ledger_document_get(enterprise_id, year, version, stage):
    conn = get_conn()
    row = conn.execute(
        "SELECT * FROM rd_ledger_document WHERE enterprise_id = ? AND year = ? "
        "AND version = ? AND stage = ?", (enterprise_id or 0, str(year), version, stage),
    ).fetchone()
    conn.close()
    if not row:
        return None
    try:
        payload = json.loads(row["payload"] or "{}")
    except Exception:
        return None
    payload["generatedAt"] = row["updated_at"] or payload.get("generatedAt") or ""
    payload["generatedBy"] = row["created_by_name"] or payload.get("generatedBy") or ""
    return payload


def ledger_overview(enterprise_id, year=None):
    """第1步：年度概览 + 已生成步骤状态。"""
    year = str(year or datetime.now().year)
    data = auxiliary_ledger(enterprise_id, None, year, "2021")
    projects = [p for p in data.get("projects", []) if float(p.get("totalAmount") or 0) > 0]
    records = []
    for p in projects:
        records.extend(p.get("records") or [])
    labor = _ledger_labor_split(records)
    disposal = _ledger_disposal_summary(enterprise_id, year)
    report = project_expense_report(enterprise_id, year=int(year))
    audit = report.get("auditSummary") or {}

    conn = get_conn()
    docs = conn.execute(
        "SELECT version, stage, updated_at, created_by_name, template_key "
        "FROM rd_ledger_document WHERE enterprise_id = ? AND year = ?",
        (enterprise_id or 0, year),
    ).fetchall()
    conn.close()
    documents = {}
    for d in docs:
        documents[d["version"] + ":" + d["stage"]] = {
            "version": d["version"], "stage": d["stage"],
            "generatedAt": d["updated_at"] or "",
            "generatedBy": d["created_by_name"] or "",
            "templateKey": d["template_key"] or "",
        }
    return {
        "year": year,
        "years": _ledger_year_list(enterprise_id),
        "enterpriseName": _ledger_enterprise_name(enterprise_id),
        "totals": {
            "projectCount": len(projects),
            "expenseCount": sum(int((p.get("categories") or {}).get(c, {}).get("count") or 0)
                                for p in projects for c in EXPENSE_CATEGORY_ORDER),
            "expenseTotal": round(sum(float(p.get("totalAmount") or 0) for p in projects), 2),
            "laborTotal": round(labor["salary"] + labor["insurance"] + labor["external"], 2),
            "deductibleTotal": round(sum(float(p.get("totalDeductible") or 0)
                                         for p in projects), 2),
            "materialCost": disposal["materialCost"],
            "specialIncome": disposal["specialIncome"],
        },
        "audit": {"expected": audit.get("expected") or 0,
                  "audited": audit.get("audited") or 0,
                  "pending": audit.get("pending") or 0},
        "documents": documents,
        "templates": ledger_templates()["templates"],
    }


def ledger_generate(enterprise_id, year, version, stage, user=None, overrides=None):
    """按步骤生成并落库：detail → summary → a107012，前置步骤缺失时自动补生成。"""
    year = str(year or "").strip()
    if not re.fullmatch(r"\d{4}", year):
        return {"ok": False, "error": "请先选择辅助账年度（YYYY）"}
    version = "2015" if str(version) == "2015" else "2021"
    stage = str(stage or "").strip()
    if stage not in LEDGER_STAGE_NAMES:
        return {"ok": False, "error": "未知的生成步骤"}

    auto_generated = []
    if stage in ("summary", "a107012"):
        if not ledger_document_get(enterprise_id, year, version, "detail"):
            payload = _ledger_detail_document(enterprise_id, year, version, user=user)
            _ledger_save_document(enterprise_id, year, version, "detail", payload,
                                  payload.get("templateKey") or "", user)
            auto_generated.append("detail")
    if stage == "a107012":
        if not ledger_document_get(enterprise_id, year, version, "summary"):
            payload = _ledger_summary_document(enterprise_id, year, version)
            _ledger_save_document(enterprise_id, year, version, "summary", payload,
                                  payload.get("templateKey") or "", user)
            auto_generated.append("summary")

    if stage == "detail":
        payload = _ledger_detail_document(enterprise_id, year, version, user=user)
    elif stage == "summary":
        payload = _ledger_summary_document(enterprise_id, year, version)
    else:
        payload = _ledger_a107012_document(enterprise_id, year, version, overrides)
    _ledger_save_document(enterprise_id, year, version, stage, payload,
                          payload.get("templateKey") or "", user)
    return {"ok": True, "document": payload, "autoGenerated": auto_generated,
            "overview": ledger_overview(enterprise_id, year)}
