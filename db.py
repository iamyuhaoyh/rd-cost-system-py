# -*- coding: utf-8 -*-
# Copyright (c) 2026 于浩 <yuhao@chiguo.com.cn>
# SPDX-License-Identifier: MIT
"""SQLite 数据库初始化与连接。数据库为单文件，无需启动任何数据库服务。"""
import json
import os
import sqlite3

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.path.join(BASE_DIR, "data", "rd_cost.db")


def get_conn():
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


# 工时「工作内容」两级选项库种子：一级板块=分类，二级=明细（来源：行业工作内容分类表）
# 选择时按一级板块分组、展示二级明细，保存时只保留二级明细文本；
# 自定义输入的明细若与现有不同，会自动归入「自定义类」并持久化共享。
WORK_CONTENT_CATALOG_SEED = [
    {"name": "通用研发辅助", "children": [
        "文献与专利调研", "技术方案论证", "研发方案评审", "试验方案设计", "试验数据整理分析",
        "研发报告撰写", "样机试制跟踪", "研发项目技术协调",
    ]},
    {"name": "煤炭开采", "children": [
        "采煤工艺方案研究", "智能开采工艺设计", "开采参数优化试验", "矿压观测与数据分析",
        "支护参数优化研究", "充填材料配比试验", "充填工艺参数优化", "保水开采方案研究",
        "采空区监测数据分析", "开采工业性试验跟班", "试验数据对比分析", "开采方案迭代修改",
    ]},
    {"name": "煤炭洗选", "children": [
        "选煤工艺调研论证", "分选参数优化试验", "煤质特性分析", "可选性曲线研究",
        "浮选药剂配方试验", "药剂制度优化试验", "重介/跳汰参数试验", "选煤设备工艺优化",
        "耐磨材料选型试验", "在线检测方案研究", "智能选煤控制逻辑开发", "选煤流程诊断优化",
    ]},
    {"name": "煤矿机械研发", "children": [
        "装备总体方案设计", "部件结构设计优化", "液压系统设计仿真", "电控系统开发调试",
        "传动系统参数匹配", "关键零部件材料试验", "样机试制技术跟踪", "样机装配调试",
        "地面试验方案设计", "试验数据分析", "井下工业性试验跟班", "故障根因分析",
        "设计迭代改进", "智能诊断算法开发", "远程运维系统开发",
    ]},
    {"name": "煤矿安全", "children": [
        "瓦斯抽采工艺试验", "增透技术方案研究", "抽采参数优化试验", "瓦斯监测预警算法开发",
        "自燃预警技术研究", "防灭火材料配方试验", "通风系统优化研究", "粉尘防治技术试验",
        "水害监测方案研究", "冲击地压监测分析", "安全监控系统测试", "安全仪器样机研制",
        "灾害数据建模分析", "防控技术集成试验",
    ]},
    {"name": "燃煤发电", "children": [
        "锅炉燃烧调整试验", "煤种适配性试验", "低氮燃烧优化试验", "锅炉效率诊断分析",
        "汽轮机性能试验", "热力系统优化研究", "深度调峰控制策略开发", "供热参数优化试验",
        "节能降耗方案研究", "CCUS技术适应性研究", "环保减排工艺试验", "机组智能预警算法开发",
        "设备状态监测系统调试",
    ]},
    {"name": "铝冶炼加工", "children": [
        "电解槽结构优化设计", "电解工艺参数优化试验", "新槽型研发试验", "降低电耗技术攻关",
        "阳极保护工艺试验", "氟化物减排技术研究", "固废资源化利用试验", "电解装备研发设计",
        "打壳下料系统调试", "智能管控平台开发", "工艺优化模型开发", "氧化铝工艺参数试验",
        "铝合金配方试验", "加工工艺窗口研究",
    ]},
    {"name": "自定义类", "children": []},
]


SCHEMA = """
CREATE TABLE IF NOT EXISTS enterprise (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    code TEXT,
    address TEXT,
    legal_person TEXT,
    industry TEXT,
    contact_person TEXT,
    contact_phone TEXT,
    revenue REAL DEFAULT 0,
    introduction TEXT,
    innovation TEXT,
    is_high_tech TEXT DEFAULT '否',
    patent_count INTEGER DEFAULT 0,
    rd_institution TEXT,
    rd_institution_name TEXT,
    rd_institution_level TEXT DEFAULT '企业级',
    rd_staff_count INTEGER DEFAULT 0,
    registered_capital REAL DEFAULT 0,
    established_date TEXT,
    enterprise_type TEXT,
    business_scope TEXT,
    email TEXT,
    main_business TEXT,
    org_structure TEXT,
    rd_system TEXT,
    innovation_achievement TEXT,
    is_deleted INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS sys_user (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    password TEXT NOT NULL,
    real_name TEXT,
    role TEXT DEFAULT 'admin',
    enterprise_id INTEGER,
    status INTEGER DEFAULT 1,
    audit_institution_id INTEGER,
    audit_org_id INTEGER,
    phone TEXT,
    email TEXT,
    position TEXT,
    last_login_at TEXT,
    is_deleted INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
);
-- audit_institution_id / audit_org_id：审核管辖范围（研发机构/组织，含下属）。
-- 仅用于工时「一键审核」的数据边界；为空表示不限制（管理员恒为全局）。
-- phone / email / position / last_login_at：「我的桌面-信息维护」由本人自助维护的联系方式与岗位。

CREATE TABLE IF NOT EXISTS rd_institution (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    enterprise_id INTEGER,
    parent_id INTEGER DEFAULT 0,
    level_no INTEGER DEFAULT 1,
    name TEXT NOT NULL,
    org_type TEXT,
    intro TEXT,
    sort_order INTEGER DEFAULT 0,
    is_deleted INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS rd_org (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    enterprise_id INTEGER,
    parent_id INTEGER DEFAULT 0,
    level_no INTEGER DEFAULT 1,
    name TEXT NOT NULL,
    org_type TEXT,
    intro TEXT,
    sort_order INTEGER DEFAULT 0,
    is_deleted INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS rd_project (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_code TEXT,
    project_name TEXT NOT NULL,
    project_type TEXT,
    budget REAL DEFAULT 0,
    start_date TEXT,
    end_date TEXT,
    status TEXT DEFAULT '进行中',
    enterprise_id INTEGER,
    dept TEXT,
    summary TEXT,
    institution_id INTEGER,
    project_level TEXT,
    members TEXT DEFAULT '[]',
    attachments TEXT DEFAULT '[]',
    achievements TEXT,
    is_deleted INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS rd_person (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER,
    name TEXT NOT NULL,
    employee_id TEXT,
    dept TEXT,
    position TEXT,
    phone TEXT,
    monthly_salary REAL DEFAULT 0,
    institution_id INTEGER,
    org_id INTEGER,
    is_rd_person INTEGER DEFAULT 1,
    person_type TEXT DEFAULT '内部员工',
    sys_user_id INTEGER,
    education TEXT,
    job_title TEXT,
    birth_date TEXT,
    resume TEXT,
    attachments TEXT,
    is_deleted INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
);
-- is_rd_person：1=研发人员（必须关联研发机构，可同时关联组织，可填研发工时）；
--              0=科研辅助人员（不得关联研发机构，必须关联组织架构节点，不得填研发工时）。
-- 同一张表一人一条记录，两类身份互斥；历史数据缺省按研发人员处理。
-- person_type：人员类型（内部员工 / 外聘人员），与身份 is_rd_person 正交。
--   内部员工：薪资只能填工资薪金、社保、公积金，外聘人员劳务费必须为 0；
--   外聘人员：薪资只能填外聘人员劳务费，且必须上传外聘合同/劳务协议等证明。

CREATE TABLE IF NOT EXISTS rd_work_hour (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    person_id INTEGER NOT NULL,
    project_id INTEGER,
    work_date TEXT NOT NULL,
    hours REAL NOT NULL,
    work_content TEXT,
    status TEXT DEFAULT '待审核',
    work_type TEXT DEFAULT '研发',
    non_rd_type TEXT,
    period TEXT,
    enterprise_id INTEGER,
    source TEXT DEFAULT 'manual',
    is_overtime INTEGER DEFAULT 0,
    -- time_attr：normal=正常工作时段；workday_ot=工作日延长加班；
    -- weekend_ot=周末加班；holiday_ot=法定节假日加班
    time_attr TEXT NOT NULL DEFAULT 'normal',
    evidence TEXT,
    ot_approved INTEGER DEFAULT 0,
    audit_by INTEGER,
    audit_at TEXT,
    is_deleted INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
);
-- work_type：研发 / 非研发。研发工时 project_id 必填；非研发工时可空，仅计入总工时。
-- non_rd_type：非研发工时细分（管理 / 生产 / 请假 / 其他），仅 work_type=非研发时有值。
-- is_overtime：兼容旧字段，1=加班工时；新口径以 time_attr 为准。
-- evidence / ot_approved：加班工时的佐证说明与审批标志，非应填日加班必填。
-- period：归属月份 YYYY-MM，由 work_date 自动推导，供月度汇总与快照使用。

-- 月度工时单：项目×月×人一条（工资分摊核心凭据），由工时明细自动汇总，不手工填写。
-- project_id = 0 表示该月仅有非研发工时的汇总单（不参与分摊）；>0 为研发项目单。
-- 一人承担多个项目时按项目分别出单，各自可独立提交/锁定/解锁。
CREATE TABLE IF NOT EXISTS rd_timesheet_month (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    person_id INTEGER NOT NULL,
    period TEXT NOT NULL,
    project_id INTEGER NOT NULL DEFAULT 0,
    project_name TEXT,
    enterprise_id INTEGER,
    total_hours REAL DEFAULT 0,
    rd_hours REAL DEFAULT 0,
    non_rd_hours REAL DEFAULT 0,
    rd_ratio REAL DEFAULT 0,
    attendance_hours REAL DEFAULT 0,
    institutional_hours REAL DEFAULT 0,
    rd_ratio_attendance REAL DEFAULT 0,
    rd_ratio_institutional REAL DEFAULT 0,
    allocation_caliber TEXT DEFAULT 'attendance',
    status TEXT DEFAULT '草稿',
    submitted_at TEXT,
    locked_at TEXT,
    locked_by INTEGER,
    is_deleted INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime')),
    UNIQUE(person_id, period, project_id)
);
-- status：草稿 / 已提交 / 已锁定。锁定后该单明细只读；解锁需管理员并留痕。
-- rd_hours：该项目研发工时（项目单）；project_id=0 单的 rd_hours=0。
-- rd_ratio：本单研发工时 / 该人该月考勤工时（attendance 口径）；制度口径见 rd_ratio_institutional。
-- 比例统一保留 4 位小数（百分比后 2 位），展示与分摊计算使用同一精度。
-- 分摊金额 = 薪资基数 × rd_ratio（按口径），与「薪资×研发占比再按项目占比拆分」等价。
-- attendance_hours / institutional_hours：该人该月考勤/制度分母（各项目单冗余存储，便于独立展示）。
-- allocation_caliber：本单采用的费用分摊口径 attendance / institutional，锁定后不可变。

-- 按人按日的考勤基线与差额说明：承接「研发+非研发=有效考勤工时」的口径。
-- attendance_hours>0 时作为该日有效工时基线；否则按工作日历派生（应填日=每日阈值，非应填日=当日已登记合计）。
CREATE TABLE IF NOT EXISTS rd_workhour_day_note (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    enterprise_id INTEGER NOT NULL,
    person_id INTEGER NOT NULL,
    work_date TEXT NOT NULL,
    attendance_hours REAL DEFAULT 0,
    note TEXT,
    updated_at TEXT DEFAULT (datetime('now','localtime')),
    UNIQUE(enterprise_id, person_id, work_date)
);

-- 月度工时快照：锁定时把当月逐项目研发工时冻结，锁定后不可改。
CREATE TABLE IF NOT EXISTS rd_timesheet_snapshot (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    month_id INTEGER NOT NULL,
    person_id INTEGER NOT NULL,
    period TEXT NOT NULL,
    project_id INTEGER,
    project_name TEXT,
    hours REAL DEFAULT 0,
    ratio REAL DEFAULT 0,
    enterprise_id INTEGER,
    created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_ts_snapshot_month ON rd_timesheet_snapshot(month_id);

-- 解锁留痕：每次管理员解锁月度工时单记录一条。
CREATE TABLE IF NOT EXISTS rd_timesheet_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    month_id INTEGER NOT NULL,
    person_id INTEGER,
    period TEXT,
    action TEXT,
    reason TEXT,
    operator_id INTEGER,
    enterprise_id INTEGER,
    created_at TEXT DEFAULT (datetime('now','localtime'))
);

-- 人员薪资台账：人员×月份的工资薪金、社保、公积金等人工费基数。
CREATE TABLE IF NOT EXISTS rd_person_salary (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    person_id INTEGER NOT NULL,
    period TEXT NOT NULL,
    enterprise_id INTEGER,
    salary REAL DEFAULT 0,
    social_insurance REAL DEFAULT 0,
    housing_fund REAL DEFAULT 0,
    other REAL DEFAULT 0,
    voucher_no TEXT,
    voucher_date TEXT,
    remark TEXT,
    attachments TEXT DEFAULT '[]',
    audit_status TEXT DEFAULT '待审核',
    audit_by INTEGER,
    audit_at TEXT,
    audit_revoke_by INTEGER,
    audit_revoke_at TEXT,
    audit_revoke_reason TEXT,
    is_deleted INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime')),
    UNIQUE(person_id, period)
);
-- 薪资台账审核：已审核记录禁止修改/删除/批量导入覆盖；取消审核必填原因并留痕。
-- 合计 = salary + social_insurance + housing_fund + other；仅研发人员计入加计扣除基数。
-- other：外聘人员劳务费（对应 2015 版辅助账 1.3、A107012 第6行）；social_insurance + housing_fund 即 2015 版 1.2 五险一金。
-- voucher_no/voucher_date：工资记账凭证号与凭证日期。
-- attachments：薪资归集要素附件（工资表/薪酬记账凭证/发放凭证/社保凭证等），按「人员人工费用」归集要素校验；研发工时分配表由系统自动生成，不作为上传要素。

-- 人工费分摊结果：由锁定工时+薪资自动算出，落到项目归集单。
CREATE TABLE IF NOT EXISTS rd_labor_allocation (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    person_id INTEGER NOT NULL,
    period TEXT NOT NULL,
    project_id INTEGER NOT NULL,
    enterprise_id INTEGER,
    salary_base REAL DEFAULT 0,
    rd_ratio REAL DEFAULT 0,
    project_ratio REAL DEFAULT 0,
    allocated_amount REAL DEFAULT 0,
    allocated_salary REAL DEFAULT 0,
    allocated_social_insurance REAL DEFAULT 0,
    allocated_housing_fund REAL DEFAULT 0,
    allocated_other REAL DEFAULT 0,
    month_id INTEGER,
    audit_status TEXT DEFAULT '待审核',
    audit_by INTEGER,
    audit_at TEXT,
    audit_revoke_by INTEGER,
    audit_revoke_at TEXT,
    audit_revoke_reason TEXT,
    is_deleted INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime')),
    UNIQUE(person_id, period, project_id)
);
-- 人工费分摊审核历史：与费用归集 / 薪资台账审核口径一致。
-- 已审核的分摊结果禁止重新分摊覆盖；取消审核必填原因并留痕。
CREATE TABLE IF NOT EXISTS rd_labor_allocation_audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    allocation_id INTEGER NOT NULL,
    action TEXT NOT NULL,
    operator_id INTEGER,
    operator_name TEXT,
    reason TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS rd_expense (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL,
    expense_type TEXT NOT NULL,
    amount REAL NOT NULL,
    rd_amount REAL NOT NULL DEFAULT 0,
    expense_date TEXT NOT NULL,
    description TEXT,
    attachment_url TEXT,
    caliber_k REAL DEFAULT 0,
    caliber_g REAL DEFAULT 0,
    caliber_r REAL DEFAULT 0,
    enterprise_id INTEGER,
    expense_sub_type TEXT,
    bill_no TEXT,
    details TEXT DEFAULT '[]',
    allocation TEXT DEFAULT '[]',
    voucher_url TEXT,
    source TEXT DEFAULT '手工录入',
    voucher_no TEXT,
    voucher_date TEXT,
    voucher_summary TEXT,
    account_subject TEXT,
    voucher_snapshot TEXT,
    attachments TEXT DEFAULT '[]',
    deductible_amount REAL DEFAULT 0,
    deductible_suggest REAL DEFAULT 0,
    deductible_reason TEXT,
    deductible_confirmed INTEGER DEFAULT 0,
    allocation_basis TEXT DEFAULT '工时占比',
    ledger_version TEXT DEFAULT '2021',
    rd_form TEXT DEFAULT '自主研发',
    -- 分摊子记录：parent_id 指向生成它的凭证主单；is_voucher_only=1 的凭证主单仅供展示，不参与统计
    parent_id INTEGER DEFAULT 0,
    is_voucher_only INTEGER DEFAULT 0,
    audit_status TEXT DEFAULT '待审核',
    audit_by INTEGER,
    audit_at TEXT,
    audit_revoke_by INTEGER,
    audit_revoke_at TEXT,
    audit_revoke_reason TEXT,
    is_deleted INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
);
-- 审核口径：audit_status 待审核/已审核；已审核单据禁止编辑与删除。
-- audit_by/audit_at 为最近一次审核人与时间；取消审核时保留该信息用于追溯，
-- 另记录 audit_revoke_by/audit_revoke_at/audit_revoke_reason（取消原因为必填）。
CREATE TABLE IF NOT EXISTS rd_expense_audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    expense_id INTEGER NOT NULL,
    action TEXT NOT NULL,
    operator_id INTEGER,
    operator_name TEXT,
    reason TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
);
-- 薪资台账审核历史：与费用归集审核口径一致（审核/取消审核操作人与原因留痕）。
CREATE TABLE IF NOT EXISTS rd_person_salary_audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    salary_id INTEGER NOT NULL,
    action TEXT NOT NULL,
    operator_id INTEGER,
    operator_name TEXT,
    reason TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
);
-- 费用单据范式（摘录会计凭证事实，不做会计核算）：
-- voucher_no/voucher_date/voucher_summary/account_subject：原始记账凭证信息
-- voucher_snapshot：凭证电子版快照；voucher_url：发票/付款单；attachments：相关附件资料 JSON [{name,url,category,size}]
-- deductible_suggest：按政策规则预置的建议金额；deductible_amount：人工确认的可加计扣除金额；
-- deductible_reason：判定原因（为何部分/全部不可扣除）；deductible_confirmed：是否已人工确认
-- allocation_basis：分摊依据类型；allocation JSON 支持 targetType=project/production（研发项目/生产经营）
-- ledger_version：辅助账版本 2015/2021；rd_form：研发形式（自主/委托/合作/集中），2015版辅助账用
-- 单据范式（借鉴用友/金蝶）：一张费用归集单挂三类附件——
-- expense_sub_type：明细子类（直接材料/水电能源消耗/燃料动力/模具/检验检测等）
-- bill_no：单据编号；details：明细表 JSON；allocation：分摊表 JSON [{projectId,amount,basis,ratio}]
-- voucher_url：凭证单据（发票/记账凭证/付款单）；source：手工录入 / 自动分摊（明细行同样带 source）
-- 兼容：原有扁平字段 amount/attachment_url/caliber_* 保留，老数据与老接口照常工作。

-- 费用类别资料模板：不同费用类别所需资料不同，按类别配置应备资料清单与是否关键必传。
CREATE TABLE IF NOT EXISTS rd_expense_doc_template (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    expense_type TEXT NOT NULL,
    doc_name TEXT NOT NULL,
    doc_desc TEXT,
    required INTEGER DEFAULT 0,
    sort_order INTEGER DEFAULT 0,
    is_deleted INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
);

-- 研发费用会计科目：三级科目配置，归集单「会计科目」下拉从此表取选项。
CREATE TABLE IF NOT EXISTS rd_expense_account_subject (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    level1 TEXT NOT NULL,
    level2 TEXT NOT NULL,
    level3 TEXT NOT NULL,
    sort_order INTEGER DEFAULT 0,
    is_active INTEGER DEFAULT 1,
    is_deleted INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
);

-- 归集单明细子类配置：四类可自主设置的费用类别的「明细子类」下拉选项。
-- expense_type：直接投入费用 / 委外研发费 / 新产品设计费 / 其他费用
CREATE TABLE IF NOT EXISTS rd_expense_subtype_config (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    expense_type TEXT NOT NULL,
    sub_type TEXT NOT NULL,
    sort_order INTEGER DEFAULT 0,
    is_active INTEGER DEFAULT 1,
    is_deleted INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
);

-- 费用单据/记账凭证编号流水：按编号类型+日期独立自增，避免删除单据后重号。
CREATE TABLE IF NOT EXISTS rd_expense_number_seq (
    kind TEXT NOT NULL,
    date_key TEXT NOT NULL,
    next_val INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (kind, date_key)
);

-- 系统配置（关键：其他费用限额比例，默认 10%，管理员可配置）。
CREATE TABLE IF NOT EXISTS sys_config (
    config_key TEXT PRIMARY KEY,
    config_value TEXT,
    description TEXT,
    updated_at TEXT DEFAULT (datetime('now','localtime'))
);

-- 工作日历：每企业每天一条，控制工时是否必填。
-- day_type：工作日 / 周末 / 法定节假日 / 调休上班（补班日） / 调休休息（企业安排的补休日）
-- required：1=当日必须登记工时，0=可不填（企业可在系统管理中逐日覆盖）
-- source：national=国家默认安排，custom=企业自定义修改
CREATE TABLE IF NOT EXISTS rd_work_calendar (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    enterprise_id INTEGER NOT NULL,
    cal_date TEXT NOT NULL,
    day_type TEXT NOT NULL DEFAULT '工作日',
    required INTEGER NOT NULL DEFAULT 1,
    holiday_name TEXT,
    source TEXT DEFAULT 'national',
    remark TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime')),
    UNIQUE(enterprise_id, cal_date)
);

-- 在线节假日本地缓存：由服务端从第三方数据源拉取并规范化，供预览/导入/恢复默认复用。
CREATE TABLE IF NOT EXISTS rd_calendar_source (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    year INTEGER NOT NULL,
    provider TEXT NOT NULL,
    source_url TEXT,
    official_url TEXT,
    raw_json TEXT,
    normalized_json TEXT,
    checksum TEXT,
    holiday_count INTEGER DEFAULT 0,
    makeup_count INTEGER DEFAULT 0,
    fetched_at TEXT,
    UNIQUE(year, provider)
);

CREATE TABLE IF NOT EXISTS commissioned_contract (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER,
    contract_code TEXT,
    contract_name TEXT,
    counterparty TEXT,
    amount REAL DEFAULT 0,
    sign_date TEXT,
    caliber_k REAL DEFAULT 0,
    status TEXT DEFAULT '执行中',
    attachments TEXT DEFAULT '[]',
    is_deleted INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS fixed_asset (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    asset_code TEXT,
    asset_name TEXT NOT NULL,
    asset_type TEXT,
    original_value REAL DEFAULT 0,
    purchase_date TEXT,
    useful_life INTEGER DEFAULT 60,
    monthly_depreciation REAL DEFAULT 0,
    project_id INTEGER,
    is_deleted INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
);

-- 无形资产管理：登记研发形成（尤其是研发资本化形成）的无形资产及其摊销情况
CREATE TABLE IF NOT EXISTS rd_intangible_asset (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    enterprise_id INTEGER,
    asset_code TEXT,
    asset_name TEXT NOT NULL,
    asset_type TEXT,
    source_type TEXT,
    project_id INTEGER,
    achievement_id INTEGER,
    capitalization_amount REAL DEFAULT 0,
    capitalize_start TEXT,
    capitalize_end TEXT,
    use_date TEXT,
    useful_life INTEGER DEFAULT 120,
    amortization_method TEXT DEFAULT '直线法',
    accumulated_amortization REAL DEFAULT 0,
    net_value REAL DEFAULT 0,
    status TEXT DEFAULT '在用',
    owner TEXT,
    certificate_no TEXT,
    remark TEXT,
    attachments TEXT DEFAULT '[]',
    is_deleted INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
);

-- 研发产品处置管理：研发形成产品或成果的销售/处置，含收入、成本、
-- 应冲减的直接投入材料费（不得加计扣除）与不可加计扣除的特殊收入
CREATE TABLE IF NOT EXISTS rd_disposal (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    enterprise_id INTEGER,
    disposal_no TEXT,
    disposal_type TEXT,
    object_name TEXT NOT NULL,
    project_id INTEGER,
    achievement_id INTEGER,
    intangible_id INTEGER,
    disposal_date TEXT,
    quantity REAL DEFAULT 0,
    unit TEXT,
    income_amount REAL DEFAULT 0,
    cost_amount REAL DEFAULT 0,
    material_cost REAL DEFAULT 0,
    special_income REAL DEFAULT 0,
    counterparty TEXT,
    invoice_no TEXT,
    voucher_no TEXT,
    status TEXT DEFAULT '已登记',
    remark TEXT,
    attachments TEXT DEFAULT '[]',
    is_deleted INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS rd_achievement (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    enterprise_id INTEGER,
    achievement_name TEXT NOT NULL,
    achievement_type TEXT,
    achievement_code TEXT,
    project_id INTEGER,
    person_id INTEGER,
    complete_date TEXT,
    description TEXT,
    attachments TEXT DEFAULT '[]',
    is_deleted INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
);
-- achievement_type 常见值：专利 / 软件著作权 / 论文 / 新产品 / 新工艺 / 技术标准 / 科技奖励 / 其他；
-- attachments 为 JSON 数组 [{category,name,url,size}]，category 例如：证书、验收报告、成果文件。
-- person_id 保留为历史单值完成人（兼容旧查询），多人关系以 rd_achievement_person 关联表为准。

-- 成果完成人：一个成果可有多个完成人，一个完成人可参与多个成果。
CREATE TABLE IF NOT EXISTS rd_achievement_person (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    achievement_id INTEGER NOT NULL,
    person_id INTEGER NOT NULL,
    enterprise_id INTEGER,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    UNIQUE(achievement_id, person_id)
);
CREATE INDEX IF NOT EXISTS idx_ap_achievement ON rd_achievement_person(achievement_id);
CREATE INDEX IF NOT EXISTS idx_ap_person ON rd_achievement_person(person_id);

-- 项目与成果多对多关联表：一个项目可关联多个成果，一个成果也可归属多个项目。
CREATE TABLE IF NOT EXISTS rd_project_achievement (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL,
    achievement_id INTEGER NOT NULL,
    enterprise_id INTEGER,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    UNIQUE(project_id, achievement_id)
);
CREATE INDEX IF NOT EXISTS idx_pa_project ON rd_project_achievement(project_id);
CREATE INDEX IF NOT EXISTS idx_pa_achievement ON rd_project_achievement(achievement_id);

CREATE TABLE IF NOT EXISTS sys_dict (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dict_type TEXT,
    dict_label TEXT,
    dict_value TEXT,
    sort_order INTEGER DEFAULT 0,
    is_deleted INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS policy_qa (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    question TEXT,
    answer TEXT,
    is_deleted INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS sys_role_perm (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    role TEXT NOT NULL,
    module TEXT NOT NULL,
    can_view INTEGER DEFAULT 0,
    can_modify INTEGER DEFAULT 0,
    is_deleted INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime')),
    UNIQUE (role, module)
);

-- 研发支出辅助账分步生成结果：按「企业×年度×版式×步骤」保存，同一条件重复生成即覆盖。
-- stage：detail=分项目明细账，summary=汇总账，a107012=加计扣除优惠明细表；
-- version：2015 / 2021 / all（A107012 不分版式时用 all）；
-- payload：生成结果 JSON（含所用模板快照，保证历史留档不随模板修改而变）。
CREATE TABLE IF NOT EXISTS rd_ledger_document (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    enterprise_id INTEGER DEFAULT 0,
    year TEXT NOT NULL,
    version TEXT NOT NULL,
    stage TEXT NOT NULL,
    template_key TEXT,
    payload TEXT,
    created_by INTEGER DEFAULT 0,
    created_by_name TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime')),
    UNIQUE (enterprise_id, year, version, stage)
);

-- 站内消息（我的桌面-信息沟通）：一条记录对应一个接收人，群发按接收人展开，
-- 保证每个人的已读/回复状态互不干扰；thread_id 标识同一会话，parent_id 指向被回复的消息。
-- msg_type：普通消息 / 待办事项 / 通知公告（公告仅管理员可发，自动发给本企业全体在职账号）；
-- need_reply=1 且 reply_status='待回复' 时，接收人桌面「待办事宜」会提示回复。
-- related_type/related_id/related_path：可选关联业务对象（如费用单、工时单），用于一键跳转。
CREATE TABLE IF NOT EXISTS sys_message (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    enterprise_id INTEGER,
    thread_id TEXT,
    parent_id INTEGER DEFAULT 0,
    sender_id INTEGER,
    sender_name TEXT,
    receiver_id INTEGER,
    receiver_name TEXT,
    subject TEXT,
    content TEXT,
    -- 附件：JSON 数组 [{name, url, size}]，文件实体存 data/upload/msg/，url 形如 /files/msg/20261201/xxx.pdf
    attachments TEXT DEFAULT '[]',
    msg_type TEXT DEFAULT '普通消息',
    priority TEXT DEFAULT '普通',
    need_reply INTEGER DEFAULT 0,
    reply_status TEXT DEFAULT '无需回复',
    related_type TEXT,
    related_id INTEGER,
    related_path TEXT,
    is_read INTEGER DEFAULT 0,
    read_at TEXT,
    status TEXT DEFAULT '正常',
    is_deleted INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_sys_message_receiver ON sys_message (receiver_id, is_read);
CREATE INDEX IF NOT EXISTS idx_sys_message_sender ON sys_message (sender_id);
CREATE INDEX IF NOT EXISTS idx_sys_message_thread ON sys_message (thread_id);
"""

# 企业信息模块扩展字段：(列名, SQLite 列定义)
# 新增字段时同时更新 SCHEMA 与本列表，即可兼容全新安装与已有数据库。
ENTERPRISE_NEW_COLUMNS = [
    ("introduction", "TEXT"),
    ("innovation", "TEXT"),
    ("is_high_tech", "TEXT DEFAULT '否'"),
    ("patent_count", "INTEGER DEFAULT 0"),
    ("rd_institution", "TEXT"),
    ("rd_institution_name", "TEXT"),
    ("rd_institution_level", "TEXT DEFAULT '企业级'"),
    ("rd_staff_count", "INTEGER DEFAULT 0"),
    ("registered_capital", "REAL DEFAULT 0"),
    ("established_date", "TEXT"),
    ("enterprise_type", "TEXT"),
    ("business_scope", "TEXT"),
    ("email", "TEXT"),
    ("main_business", "TEXT"),
    ("org_structure", "TEXT"),
    ("rd_system", "TEXT"),
    ("innovation_achievement", "TEXT"),
]


def _add_column_if_missing(cur, table, name, definition):
    """幂等补列：SQLite 不支持 ADD COLUMN IF NOT EXISTS，先查 PRAGMA 再补。"""
    existing = {row["name"] for row in cur.execute(f"PRAGMA table_info({table})").fetchall()}
    if name not in existing:
        cur.execute(f"ALTER TABLE {table} ADD COLUMN {name} {definition}")


def migrate_user_audit_scope(cur):
    """旧库补齐账号的审核管辖范围列与工时审核留痕列，可重复执行。"""
    _add_column_if_missing(cur, "sys_user", "audit_institution_id", "INTEGER")
    _add_column_if_missing(cur, "sys_user", "audit_org_id", "INTEGER")
    _add_column_if_missing(cur, "rd_work_hour", "audit_by", "INTEGER")
    _add_column_if_missing(cur, "rd_work_hour", "audit_at", "TEXT")


def migrate_user_desk_profile(cur):
    """旧库补齐「我的桌面-信息维护」所需的自助资料列（手机/邮箱/岗位/上次登录）。

    站内消息表与索引写在同一份 SCHEMA 中，由 init_db 的 executescript 幂等建表；
    此处只处理 CREATE TABLE 无法补的列。可重复执行。
    """
    for col, definition in (
        ("phone", "TEXT"),
        ("email", "TEXT"),
        ("position", "TEXT"),
        ("last_login_at", "TEXT"),
    ):
        _add_column_if_missing(cur, "sys_user", col, definition)


def migrate_workhour_caliber_columns(cur):
    """旧库补齐工时时段属性、按日考勤基线与双口径分摊列，可重复执行。"""
    _add_column_if_missing(cur, "rd_work_hour", "time_attr", "TEXT NOT NULL DEFAULT 'normal'")
    _add_column_if_missing(cur, "rd_work_hour", "evidence", "TEXT")
    _add_column_if_missing(cur, "rd_work_hour", "ot_approved", "INTEGER DEFAULT 0")
    # 历史加班记录：按当时日历类型回填时段属性，便于统一统计
    try:
        cur.execute(
            "UPDATE rd_work_hour SET time_attr = CASE "
            "WHEN (SELECT c.day_type FROM rd_work_calendar c "
            "      WHERE c.enterprise_id = rd_work_hour.enterprise_id "
            "        AND c.cal_date = rd_work_hour.work_date) LIKE '%节假日%' "
            "THEN 'holiday_ot' ELSE 'weekend_ot' END "
            "WHERE is_overtime = 1 AND time_attr = 'normal'"
        )
    except Exception:
        cur.execute(
            "UPDATE rd_work_hour SET time_attr = 'weekend_ot' "
            "WHERE is_overtime = 1 AND time_attr = 'normal'"
        )
    for table in ("rd_timesheet_month",):
        _add_column_if_missing(cur, table, "attendance_hours", "REAL DEFAULT 0")
        _add_column_if_missing(cur, table, "institutional_hours", "REAL DEFAULT 0")
        _add_column_if_missing(cur, table, "rd_ratio_attendance", "REAL DEFAULT 0")
        _add_column_if_missing(cur, table, "rd_ratio_institutional", "REAL DEFAULT 0")
        _add_column_if_missing(cur, table, "allocation_caliber", "TEXT DEFAULT 'attendance'")
    cur.execute(
        "UPDATE rd_timesheet_month SET allocation_caliber = 'attendance' "
        "WHERE allocation_caliber IS NULL OR allocation_caliber = ''"
    )


def migrate_enterprise_columns(cur):
    """为已存在的表补齐扩展列，可重复执行。"""
    for name, definition in ENTERPRISE_NEW_COLUMNS:
        _add_column_if_missing(cur, "enterprise", name, definition)
    # 项目、人员关联研发机构的外键
    _add_column_if_missing(cur, "rd_project", "institution_id", "INTEGER")
    _add_column_if_missing(cur, "rd_person", "institution_id", "INTEGER")
    # 研发人员关联登录账号：用于普通用户工时填报的行级数据隔离
    _add_column_if_missing(cur, "rd_person", "sys_user_id", "INTEGER")
    # 人员类型：1 研发人员（关联研发机构）/ 0 科研辅助人员（关联组织架构），一人一条、身份互斥
    _add_column_if_missing(cur, "rd_person", "is_rd_person", "INTEGER DEFAULT 1")
    # 关联企业组织架构节点（行政归属，与研发机构 institution_id 并存、互不替代）
    _add_column_if_missing(cur, "rd_person", "org_id", "INTEGER")
    # 人员档案扩展：学历、职称/职务、出生年月、人员简历、附件清单（JSON）
    for col, definition in (
        ("education", "TEXT"),
        ("job_title", "TEXT"),
        ("birth_date", "TEXT"),
        ("resume", "TEXT"),
        ("attachments", "TEXT"),
    ):
        _add_column_if_missing(cur, "rd_person", col, definition)
    # 项目全生命周期扩展：项目级别、参与人员/分组附件（JSON）、项目成果描述
    for col, definition in (
        ("project_level", "TEXT"),
        ("members", "TEXT DEFAULT '[]'"),
        ("attachments", "TEXT DEFAULT '[]'"),
        ("achievements", "TEXT"),
    ):
        _add_column_if_missing(cur, "rd_project", col, definition)
    # 登录用户的启用状态
    _add_column_if_missing(cur, "sys_user", "status", "INTEGER DEFAULT 1")
    migrate_timesheet_schema(cur)


# 费用类别清单（与前端 EXPENSE_TYPES 一致）
EXPENSE_TYPE_NAMES = [
    "人员人工费用", "直接投入费用", "折旧费用", "无形资产摊销",
    "新产品设计费", "委外研发费", "其他费用",
]
# 分摊依据对应的证明材料：所有费用类别通用，勾选分摊后按依据只显示对应一种
ALLOCATION_DOC_SEED = [
    ("工时证明", "分摊依据为工时占比时，上传对应人员/项目的工时记录或证明"),
    ("费用证明", "分摊依据为费用占比时，上传对应费用发生的凭证或证明"),
    ("人工证明", "分摊依据为人工占比时，上传对应人工费用发生的凭证或证明"),
    ("自定义比例证明", "分摊依据为自定义比例时，上传比例设定依据或证明文件"),
]

# 各类费用应备资料模板种子：按费用类别给出资料清单，required=1 为关键必传。
EXPENSE_DOC_TEMPLATE_SEED = [
    # (费用类别, 资料名称, 说明, 是否关键必传)
    ('人员人工费用', '工资表', '研发人员工资薪金明细表，需体现人员与期间', 1),
    ('人员人工费用', '薪酬记账凭证', '工资薪酬计提/记账凭证，含凭证号与凭证日期', 1),
    ('人员人工费用', '发放凭证', '工资薪酬银行发放流水或签收凭证', 1),
    ('人员人工费用', '社保缴纳凭证', '养老/医疗/失业/工伤/生育保险缴纳明细', 0),
    ('人员人工费用', '住房公积金缴存凭证', '研发人员公积金缴存明细', 0),
    ('直接投入费用', '领料单/出库单', '研发领用材料、燃料、动力的出库凭证', 1),
    ('直接投入费用', '采购发票', '材料/燃料/动力采购发票', 1),
    ('直接投入费用', '检验检测报告', '模具、样品、检验检测相关凭证', 0),
    ('折旧费用', '固定资产折旧计算表', '研发用仪器设备折旧分摊明细', 1),
    ('折旧费用', '资产使用记录', '设备用于研发活动的使用记录/工时记录', 0),
    ('无形资产摊销', '无形资产摊销计算表', '软件、专利等无形资产摊销明细', 1),
    ('无形资产摊销', '无形资产权属证明', '软件著作权/专利证书等', 0),
    ('新产品设计费', '设计合同/协议', '新产品设计、新工艺规程制定等合同', 1),
    ('新产品设计费', '设计成果文件', '设计图纸、工艺规程等成果资料', 0),
    ('委外研发费', '委托研发合同', '委外研发合同（需明确研发内容与成果归属）', 1),
    ('委外研发费', '受托方发票及付款凭证', '委外研发费用发票与付款记录', 1),
    ('委外研发费', '成果验收报告', '委外研发成果验收证明', 0),
    ('委外研发费', '工时证明', '分摊依据为工时占比时，上传对应人员/项目的工时记录或证明', 0),
    ('其他费用', '费用发票及明细', '技术图书资料、咨询、差旅、会议等费用凭证', 1),
    ('其他费用', '其他费用限额测算表', '其他费用占五项费用比例的测算依据', 0),
]

# 研发费用会计科目种子（三级）：常规「研发支出-费用化/资本化支出-明细科目」，
# 管理员可在「系统参数配置 → 研发费用会计配置」中增删改，已有科目不覆盖。
EXPENSE_ACCOUNT_SUBJECT_SEED = [
    ('研发支出', '费用化支出', '科研人工费'),
    ('研发支出', '费用化支出', '直接投入费'),
    ('研发支出', '费用化支出', '折旧费用与长期待摊费用'),
    ('研发支出', '费用化支出', '无形资产摊销'),
    ('研发支出', '费用化支出', '新产品设计费'),
    ('研发支出', '费用化支出', '委外研发费'),
    ('研发支出', '费用化支出', '其他相关费用'),
    ('研发支出', '资本化支出', '科研人工费'),
    ('研发支出', '资本化支出', '直接投入费'),
    ('研发支出', '资本化支出', '折旧费用与长期待摊费用'),
    ('研发支出', '资本化支出', '无形资产摊销'),
    ('研发支出', '资本化支出', '新产品设计费'),
    ('研发支出', '资本化支出', '委外研发费'),
    ('研发支出', '资本化支出', '其他相关费用'),
]

# 可自主设置明细子类的费用类别（仅「人员人工费用」保持系统内置）
CUSTOM_SUBTYPE_EXPENSE_TYPES = [
    '直接投入费用', '委外研发费', '新产品设计费', '其他费用', '折旧费用', '无形资产摊销',
]

# 明细子类种子：与历史硬编码选项一致，管理员可在「研发费用会计配置」中增删改、启停、排序。
EXPENSE_SUBTYPE_SEED = [
    ('直接投入费用', '直接材料', 1),
    ('直接投入费用', '水电能源消耗', 2),
    ('直接投入费用', '燃料动力', 3),
    ('直接投入费用', '模具', 4),
    ('直接投入费用', '半成品', 5),
    ('直接投入费用', '检验检测', 6),
    ('直接投入费用', '其他', 7),
    ('委外研发费', '境内委托', 1),
    ('委外研发费', '境外委托', 2),
    ('新产品设计费', '新产品设计', 1),
    ('新产品设计费', '新工艺规程制定', 2),
    ('新产品设计费', '新药临床试验', 3),
    ('新产品设计费', '勘探开发现场试验', 4),
    ('其他费用', '技术图书资料', 1),
    ('其他费用', '资料翻译', 2),
    ('其他费用', '专家咨询', 3),
    ('其他费用', '研发保险', 4),
    ('其他费用', '检索论证验收', 5),
    ('其他费用', '知识产权', 6),
    ('其他费用', '差旅费', 7),
    ('其他费用', '会议费', 8),
    ('其他费用', '其他', 9),
    ('折旧费用', '仪器设备折旧', 1),
    ('无形资产摊销', '软件摊销', 1),
    ('无形资产摊销', '专利摊销', 2),
]


def migrate_expense_module(cur):
    """研发费用辅助账模块：为已有库补齐 rd_expense 扩展列，并初始化资料模板种子。"""
    for col, definition in (
        ("voucher_no", "TEXT"),
        ("voucher_date", "TEXT"),
        ("voucher_summary", "TEXT"),
        ("account_subject", "TEXT"),
        ("voucher_snapshot", "TEXT"),
        ("attachments", "TEXT DEFAULT '[]'"),
        ("deductible_amount", "REAL DEFAULT 0"),
        ("deductible_suggest", "REAL DEFAULT 0"),
        ("deductible_reason", "TEXT"),
        ("deductible_confirmed", "INTEGER DEFAULT 0"),
        ("allocation_basis", "TEXT DEFAULT '工时占比'"),
        ("ledger_version", "TEXT DEFAULT '2021'"),
        ("rd_form", "TEXT DEFAULT '自主研发'"),
        ("parent_id", "INTEGER DEFAULT 0"),
        ("is_voucher_only", "INTEGER DEFAULT 0"),
    ):
        _add_column_if_missing(cur, "rd_expense", col, definition)
    # 研发金额：凭证中属于研发活动的部分（辅助账引用口径）。
    # 旧库新增该列时按凭证金额一次性回填，之后用户手工调低研发金额不再被覆盖。
    expense_cols = {row["name"] for row in cur.execute("PRAGMA table_info(rd_expense)").fetchall()}
    if "rd_amount" not in expense_cols:
        _add_column_if_missing(cur, "rd_expense", "rd_amount", "REAL NOT NULL DEFAULT 0")
        cur.execute("UPDATE rd_expense SET rd_amount = amount WHERE rd_amount IS NULL OR rd_amount = 0")
    cur.execute(
        "UPDATE rd_expense SET rd_amount = amount WHERE rd_amount IS NULL"
    )
    cur.execute(
        "UPDATE rd_expense SET attachments = '[]' WHERE attachments IS NULL OR TRIM(attachments) = ''"
    )
    cur.execute(
        "UPDATE rd_expense SET ledger_version = '2021' "
        "WHERE ledger_version IS NULL OR TRIM(ledger_version) = ''"
    )
    cur.execute(
        "UPDATE rd_expense SET rd_form = '自主研发' "
        "WHERE rd_form IS NULL OR TRIM(rd_form) = ''"
    )
    cur.execute(
        "UPDATE rd_expense SET allocation_basis = '工时占比' "
        "WHERE allocation_basis IS NULL OR TRIM(allocation_basis) = ''"
    )
    # 资料模板种子：逐项补齐缺失项（保留管理员后续自定义与已删除项，不覆盖已有配置）
    for etype, name, desc, required in EXPENSE_DOC_TEMPLATE_SEED:
        cur.execute(
            "SELECT COUNT(*) AS c FROM rd_expense_doc_template "
            "WHERE expense_type = ? AND doc_name = ?", (etype, name)
        )
        if cur.fetchone()["c"] == 0:
            cur.execute(
                "INSERT INTO rd_expense_doc_template "
                "(expense_type, doc_name, doc_desc, required, sort_order) "
                "VALUES (?, ?, ?, ?, 0)", (etype, name, desc, required)
            )
    # 分摊证明材料：所有费用类别通用，逐项补齐缺失项（默认可选，管理员可在要素管理改必传）
    for etype in EXPENSE_TYPE_NAMES:
        for name, desc in ALLOCATION_DOC_SEED:
            cur.execute(
                "SELECT COUNT(*) AS c FROM rd_expense_doc_template "
                "WHERE expense_type = ? AND doc_name = ?", (etype, name)
            )
            if cur.fetchone()["c"] == 0:
                cur.execute(
                    "INSERT INTO rd_expense_doc_template "
                    "(expense_type, doc_name, doc_desc, required, sort_order) "
                    "VALUES (?, ?, ?, 0, 0)", (etype, name, desc)
                )


def _split_alloc_amounts(amounts, base):
    """把主单口径金额（可加计扣除额/建议额）按各研发分摊行金额占比拆分。

    尾差计入最后一行，保证各子记录合计恰好等于 base；base 已按研发口径封顶。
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


def migrate_expense_allocation_children(cur):
    """分摊费用落库：把凭证主单分摊表中的每个研发项目行，落成一条独立费用记录。

    - 子记录 source='自动分摊'、parent_id=主单ID、保留主单的凭证/类别/月份等事实；
    - 主单打上 is_voucher_only=1，仅作凭证事实展示，统计口径排除以避免重复；
    - 幂等：仅处理尚无子记录且分摊表非空的主单；生产经营行不落研发费用库。
    """
    # 仅处理「尚无子记录」或「旧版子记录未保留分摊方式」的主单，避免每次启动都重建导致ID漂移
    # 只处理凭证主单（parent_id=0）：子记录自身携带的当行分摊信息不得再次展开成孙记录
    masters = cur.execute(
        "SELECT * FROM rd_expense WHERE is_deleted = 0 "
        "AND COALESCE(parent_id,0) = 0 "
        "AND allocation IS NOT NULL AND allocation != '[]' "
        "AND (id NOT IN (SELECT parent_id FROM rd_expense WHERE parent_id > 0 AND is_deleted = 0) "
        "     OR id IN (SELECT parent_id FROM rd_expense "
        "               WHERE parent_id > 0 AND is_deleted = 0 "
        "               AND (allocation IS NULL OR allocation = '[]')))"
    ).fetchall()
    child_cols = [
        "project_id", "expense_type", "amount", "rd_amount", "expense_date",
        "description", "caliber_k", "caliber_g", "caliber_r", "enterprise_id",
        "expense_sub_type", "bill_no", "details", "allocation", "source",
        "voucher_no", "voucher_date", "voucher_summary", "account_subject",
        "voucher_snapshot", "attachments", "deductible_amount", "deductible_suggest",
        "deductible_reason", "deductible_confirmed", "allocation_basis", "ledger_version",
        "rd_form", "parent_id", "is_voucher_only", "audit_status",
    ]
    for m in masters:
        try:
            rows = json.loads(m["allocation"] or "[]")
        except (ValueError, TypeError):
            continue
        if not isinstance(rows, list):
            continue
        project_rows = [
            r for r in rows if isinstance(r, dict)
            and (r.get("targetType") or ("project" if r.get("projectId") else "production")) == "project"
            and r.get("projectId") and float(r.get("amount") or 0) > 0
        ]
        # 已有子记录时先软删，按现行规则重建，保证迁移幂等且属性与主单一致
        cur.execute("UPDATE rd_expense SET is_deleted = 1 WHERE parent_id = ?", (m["id"],))
        rd_base = round(sum(float(r.get("amount") or 0) for r in project_rows), 2)
        ded_base = float(m["deductible_amount"] or 0)
        suggest_base = float(m["deductible_suggest"] or 0)
        # 口径：分摊到生产经营的部分不计入加计扣除。主单可加计额本身已按研发口径封顶，
        # 这里仅按研发分摊合计兜底封顶，不能再按占比缩放（否则会二次缩水）。
        ded_base = min(ded_base, rd_base)
        suggest_base = min(suggest_base, rd_base)
        ded_split = _split_alloc_amounts([float(r.get("amount") or 0) for r in project_rows], ded_base)
        sug_split = _split_alloc_amounts([float(r.get("amount") or 0) for r in project_rows], suggest_base)
        created = 0
        for idx, row in enumerate(project_rows):
            amount = round(float(row.get("amount") or 0), 2)
            # 分摊依据取主单整体口径，归一逐行历史残留差异
            row = dict(row)
            row["basis"] = m["allocation_basis"] or row.get("basis") or "工时占比"
            child = dict(m)
            child.update({
                "project_id": int(row["projectId"]),
                "amount": amount,
                "rd_amount": amount,   # 分摊到项目的金额全部属于研发
                "details": "[]",
                "allocation": json.dumps([row], ensure_ascii=False),  # 分摊方式与主单一致
                "source": "自动分摊",
                "parent_id": m["id"],
                "is_voucher_only": 0,
                "audit_status": m["audit_status"] or "待审核",
                "deductible_amount": ded_split[idx],
                "deductible_suggest": sug_split[idx],
            })
            vals = [child.get(c) for c in child_cols]
            cur.execute(
                "INSERT INTO rd_expense (%s) VALUES (%s)"
                % (",".join(child_cols), ",".join("?" * len(child_cols))), vals)
            created += 1
        if created:
            cur.execute("UPDATE rd_expense SET is_voucher_only = 1 WHERE id = ?", (m["id"],))


def migrate_expense_production_deduction(cur):
    """口径修复：分摊到生产经营的费用不计入加计扣除。

    对「含生产经营分摊」的主单：
      - 主单可加计扣除额/建议额封顶为「研发项目分摊合计」（超出即历史凭证口径残留）；
      - 子记录按各研发分摊行金额占比重算，合计等于封顶后的主单值。
    历史版本曾按「研发分摊/其中研发金额」再缩放一次，而主单值本身已是研发口径，
    导致子记录被二次缩水（如研发 123.71 元 → 可加计 6.59 元），此处一并纠正。幂等。
    """
    masters = cur.execute(
        "SELECT id, rd_amount, deductible_amount, deductible_suggest, allocation "
        "FROM rd_expense WHERE is_deleted = 0 AND COALESCE(parent_id,0) = 0 "
        "AND allocation IS NOT NULL AND allocation != '[]'"
    ).fetchall()
    for m in masters:
        try:
            alloc = json.loads(m["allocation"] or "[]")
        except (ValueError, TypeError):
            continue
        if not isinstance(alloc, list):
            continue
        project_amounts, has_production = [], False
        for a in alloc:
            if not isinstance(a, dict):
                continue
            amt = float(a.get("amount") or 0)
            if amt <= 0:
                continue
            ttype = a.get("targetType") or ("project" if a.get("projectId") else "production")
            if ttype == "production":
                has_production = True
            elif a.get("projectId"):
                project_amounts.append(amt)
        if not has_production or not project_amounts:
            continue
        rd_base = round(sum(project_amounts), 2)
        if rd_base <= 0:
            continue
        old_ded = round(float(m["deductible_amount"] or 0), 2)
        old_sug = round(float(m["deductible_suggest"] or 0), 2)
        ded_base = min(old_ded, rd_base)
        suggest_base = min(old_sug, rd_base)
        if abs(old_ded - ded_base) > 0.005 or abs(old_sug - suggest_base) > 0.005:
            cur.execute(
                "UPDATE rd_expense SET deductible_amount = ?, deductible_suggest = ? "
                "WHERE id = ?", (ded_base, suggest_base, m["id"])
            )
        children = cur.execute(
            "SELECT id, amount, deductible_amount, deductible_suggest FROM rd_expense "
            "WHERE parent_id = ? AND is_deleted = 0 ORDER BY id", (m["id"],)
        ).fetchall()
        if not children:
            continue
        amounts = [float(c["amount"] or 0) for c in children]
        deds = _split_alloc_amounts(amounts, ded_base)
        sugs = _split_alloc_amounts(amounts, suggest_base)
        for c, ded, sug in zip(children, deds, sugs):
            if (abs(float(c["deductible_amount"] or 0) - ded) > 0.005
                    or abs(float(c["deductible_suggest"] or 0) - sug) > 0.005):
                cur.execute(
                    "UPDATE rd_expense SET deductible_amount = ?, deductible_suggest = ? "
                    "WHERE id = ?", (ded, sug, c["id"])
                )


def migrate_expense_account_subjects(cur):
    """研发费用会计科目三级种子：按完整科目路径补缺，不覆盖管理员已改/已删项。"""
    for l1, l2, l3 in EXPENSE_ACCOUNT_SUBJECT_SEED:
        cur.execute(
            "SELECT COUNT(*) AS c FROM rd_expense_account_subject "
            "WHERE level1 = ? AND level2 = ? AND level3 = ?", (l1, l2, l3)
        )
        if cur.fetchone()["c"] == 0:
            cur.execute(
                "INSERT INTO rd_expense_account_subject "
                "(level1, level2, level3, sort_order, is_active) VALUES (?, ?, ?, ?, 1)",
                (l1, l2, l3, 0),
            )


def migrate_expense_subtypes(cur):
    """归集单明细子类种子：按类别补缺，仅在该类别完全无记录时初始化；
    已维护的类别不覆盖，管理员删除的项不会被重新补回。"""
    for expense_type in CUSTOM_SUBTYPE_EXPENSE_TYPES:
        cur.execute(
            "SELECT COUNT(*) AS c FROM rd_expense_subtype_config WHERE expense_type = ?",
            (expense_type,),
        )
        if cur.fetchone()["c"] > 0:
            continue
        cur.executemany(
            "INSERT INTO rd_expense_subtype_config "
            "(expense_type, sub_type, sort_order, is_active) VALUES (?, ?, ?, 1)",
            [(expense_type, sub_type, order)
             for et, sub_type, order in EXPENSE_SUBTYPE_SEED if et == expense_type],
        )


def migrate_expense_audit(cur):
    """费用归集单审核机制：旧库补齐审核字段与审核历史表，可重复执行。"""
    for col, definition in (
        ("audit_status", "TEXT DEFAULT '待审核'"),
        ("audit_by", "INTEGER"),
        ("audit_at", "TEXT"),
        ("audit_revoke_by", "INTEGER"),
        ("audit_revoke_at", "TEXT"),
        ("audit_revoke_reason", "TEXT"),
    ):
        _add_column_if_missing(cur, "rd_expense", col, definition)
    cur.execute(
        "UPDATE rd_expense SET audit_status = '待审核' "
        "WHERE audit_status IS NULL OR TRIM(audit_status) = ''"
    )
    cur.execute(
        "CREATE TABLE IF NOT EXISTS rd_expense_audit_log ("
        "id INTEGER PRIMARY KEY AUTOINCREMENT,"
        "expense_id INTEGER NOT NULL,"
        "action TEXT NOT NULL,"
        "operator_id INTEGER,"
        "operator_name TEXT,"
        "reason TEXT,"
        "created_at TEXT DEFAULT (datetime('now','localtime'))"
        ")"
    )


def migrate_salary_audit(cur):
    """薪资台账审核机制：旧库补齐审核字段与审核历史表，可重复执行。"""
    for col, definition in (
        ("audit_status", "TEXT DEFAULT '待审核'"),
        ("audit_by", "INTEGER"),
        ("audit_at", "TEXT"),
        ("audit_revoke_by", "INTEGER"),
        ("audit_revoke_at", "TEXT"),
        ("audit_revoke_reason", "TEXT"),
    ):
        _add_column_if_missing(cur, "rd_person_salary", col, definition)
    cur.execute(
        "UPDATE rd_person_salary SET audit_status = '待审核' "
        "WHERE audit_status IS NULL OR TRIM(audit_status) = ''"
    )
    cur.execute(
        "CREATE TABLE IF NOT EXISTS rd_person_salary_audit_log ("
        "id INTEGER PRIMARY KEY AUTOINCREMENT,"
        "salary_id INTEGER NOT NULL,"
        "action TEXT NOT NULL,"
        "operator_id INTEGER,"
        "operator_name TEXT,"
        "reason TEXT,"
        "created_at TEXT DEFAULT (datetime('now','localtime'))"
        ")"
    )


def migrate_labor_allocation_audit(cur):
    """人工费分摊审核机制：旧库补齐审核字段与审核历史表，可重复执行。"""
    for col, definition in (
        ("audit_status", "TEXT DEFAULT '待审核'"),
        ("audit_by", "INTEGER"),
        ("audit_at", "TEXT"),
        ("audit_revoke_by", "INTEGER"),
        ("audit_revoke_at", "TEXT"),
        ("audit_revoke_reason", "TEXT"),
    ):
        _add_column_if_missing(cur, "rd_labor_allocation", col, definition)
    cur.execute(
        "UPDATE rd_labor_allocation SET audit_status = '待审核' "
        "WHERE audit_status IS NULL OR TRIM(audit_status) = ''"
    )
    cur.execute(
        "CREATE TABLE IF NOT EXISTS rd_labor_allocation_audit_log ("
        "id INTEGER PRIMARY KEY AUTOINCREMENT,"
        "allocation_id INTEGER NOT NULL,"
        "action TEXT NOT NULL,"
        "operator_id INTEGER,"
        "operator_name TEXT,"
        "reason TEXT,"
        "created_at TEXT DEFAULT (datetime('now','localtime'))"
        ")"
    )


def migrate_labor_allocation_details(cur):
    """人工费分摊明细：旧库补齐薪资四项分摊额，并回填历史记录（薪资明细×研发占比），可重复执行。"""
    for col in ("allocated_salary", "allocated_social_insurance",
                "allocated_housing_fund", "allocated_other"):
        _add_column_if_missing(cur, "rd_labor_allocation", col, "REAL DEFAULT 0")
    rows = cur.execute(
        "SELECT id, person_id, period, rd_ratio FROM rd_labor_allocation "
        "WHERE salary_base > 0 AND COALESCE(allocated_salary,0)=0 "
        "AND COALESCE(allocated_social_insurance,0)=0 "
        "AND COALESCE(allocated_housing_fund,0)=0 AND COALESCE(allocated_other,0)=0"
    ).fetchall()
    for r in rows:
        s = cur.execute(
            "SELECT salary, social_insurance, housing_fund, other FROM rd_person_salary "
            "WHERE person_id=? AND period=? AND is_deleted=0 LIMIT 1",
            (r["person_id"], r["period"])).fetchone()
        if not s:
            continue
        ratio = r["rd_ratio"] or 0
        cur.execute(
            "UPDATE rd_labor_allocation SET allocated_salary=?, allocated_social_insurance=?, "
            "allocated_housing_fund=?, allocated_other=? WHERE id=?",
            (round((s["salary"] or 0) * ratio, 2),
             round((s["social_insurance"] or 0) * ratio, 2),
             round((s["housing_fund"] or 0) * ratio, 2),
             round((s["other"] or 0) * ratio, 2), r["id"]))


def migrate_rd_ratio_precision(cur):
    """历史研发占比统一到百分比后 2 位（小数 4 位），并按同精度重算人工费分摊入库结果。

    可重复执行：
    - 工时单、工时单快照的比例字段统一 ROUND(...,4)；
    - 人工费分摊记录按「薪资四项 × 量化后的研发占比」重新落库，
      合计取四项四舍五入后的和，保证明细、合计、展示比例口径一致。
    """
    for col in ("rd_ratio", "rd_ratio_attendance", "rd_ratio_institutional"):
        cur.execute(
            "UPDATE rd_timesheet_month SET %s = ROUND(COALESCE(%s, 0), 4) "
            "WHERE %s IS NOT NULL" % (col, col, col))
    cur.execute(
        "UPDATE rd_timesheet_snapshot SET ratio = ROUND(COALESCE(ratio, 0), 4) "
        "WHERE ratio IS NOT NULL")

    rows = cur.execute(
        "SELECT id, person_id, period, rd_ratio, project_ratio, salary_base "
        "FROM rd_labor_allocation"
    ).fetchall()
    for r in rows:
        raw_ratio = r["rd_ratio"] if r["rd_ratio"] is not None else r["project_ratio"]
        ratio = round(float(raw_ratio or 0), 4)
        s = cur.execute(
            "SELECT salary, social_insurance, housing_fund, other FROM rd_person_salary "
            "WHERE person_id=? AND period=? AND is_deleted=0 LIMIT 1",
            (r["person_id"], r["period"])).fetchone()
        if not s:
            # 历史薪资台账已删除时保留原金额，仅统一比例精度，避免凭空造金额
            cur.execute(
                "UPDATE rd_labor_allocation SET rd_ratio=?, project_ratio=? WHERE id=?",
                (ratio, ratio, r["id"]))
            continue
        salary = round(float(s["salary"] or 0) * ratio, 2)
        social = round(float(s["social_insurance"] or 0) * ratio, 2)
        housing = round(float(s["housing_fund"] or 0) * ratio, 2)
        other = round(float(s["other"] or 0) * ratio, 2)
        total = round(salary + social + housing + other, 2)
        base = round(float(s["salary"] or 0) + float(s["social_insurance"] or 0)
                     + float(s["housing_fund"] or 0) + float(s["other"] or 0), 2)
        cur.execute(
            "UPDATE rd_labor_allocation SET salary_base=?, rd_ratio=?, project_ratio=?, "
            "allocated_amount=?, allocated_salary=?, allocated_social_insurance=?, "
            "allocated_housing_fund=?, allocated_other=? WHERE id=?",
            (base, ratio, ratio, total, salary, social, housing, other, r["id"]))


def migrate_timesheet_schema(cur):
    """工时精细化 + 费用单据范式升级：为已有库补齐所有新增列与新表，可重复执行。"""
    # 工时明细扩展
    for col, definition in (
        ("work_type", "TEXT DEFAULT '研发'"),
        ("non_rd_type", "TEXT"),
        ("period", "TEXT"),
        ("enterprise_id", "INTEGER"),
        ("source", "TEXT DEFAULT 'manual'"),
        ("is_overtime", "INTEGER DEFAULT 0"),
    ):
        _add_column_if_missing(cur, "rd_work_hour", col, definition)
    # 来源标记：day=日填录入、week=周填录入、manual=明细单条录入；
    # 日填与周填共用同一条记录（双向同步），source 仅表示最后一次由哪种填报方式写入。
    cur.execute(
        "UPDATE rd_work_hour SET source = 'manual' "
        "WHERE source IS NULL OR TRIM(source) = ''"
    )
    # 费用单据范式扩展
    for col, definition in (
        ("enterprise_id", "INTEGER"),
        ("expense_sub_type", "TEXT"),
        ("bill_no", "TEXT"),
        ("details", "TEXT DEFAULT '[]'"),
        ("allocation", "TEXT DEFAULT '[]'"),
        ("voucher_url", "TEXT"),
        ("source", "TEXT DEFAULT '手工录入'"),
    ):
        _add_column_if_missing(cur, "rd_expense", col, definition)
    # 历史工时数据回填：work_type / period / enterprise_id
    cur.execute(
        "UPDATE rd_work_hour SET work_type = '研发' "
        "WHERE work_type IS NULL OR TRIM(work_type) = ''"
    )
    cur.execute(
        "UPDATE rd_work_hour SET period = substr(work_date, 1, 7) "
        "WHERE period IS NULL AND work_date IS NOT NULL"
    )
    # 历史工时按人员回填企业（人员表无企业列，经项目反查；再退到登录用户企业由接口兜底）
    cur.execute(
        "UPDATE rd_work_hour SET enterprise_id = ("
        "  SELECT p.enterprise_id FROM rd_project p WHERE p.id = rd_work_hour.project_id LIMIT 1"
        ") WHERE enterprise_id IS NULL"
    )
    # 历史费用回填语义字段：来源统一为「手工录入 / 自动分摊」，企业经项目反查
    cur.execute(
        "UPDATE rd_expense SET source = '手工录入' "
        "WHERE source IS NULL OR TRIM(source) IN ('', '手工')"
    )
    cur.execute(
        "UPDATE rd_expense SET source = '自动分摊' WHERE TRIM(source) = '人工费自动分摊'"
    )
    # 明细 JSON 中的来源同步归一（历史数据无来源时按手工录入补齐）
    for exp in cur.execute(
        "SELECT id, details FROM rd_expense WHERE details IS NOT NULL AND TRIM(details) <> ''"
    ).fetchall():
        try:
            rows = json.loads(exp["details"])
        except (ValueError, TypeError):
            continue
        if not isinstance(rows, list):
            continue
        changed = False
        for row in rows:
            if not isinstance(row, dict):
                continue
            src = str(row.get("source") or "").strip()
            new_src = "自动分摊" if src in ("自动分摊", "人工费自动分摊") else "手工录入"
            if src != new_src:
                row["source"] = new_src
                changed = True
        if changed:
            cur.execute(
                "UPDATE rd_expense SET details = ? WHERE id = ?",
                (json.dumps(rows, ensure_ascii=False), exp["id"]),
            )
    cur.execute(
        "UPDATE rd_expense SET enterprise_id = ("
        "  SELECT p.enterprise_id FROM rd_project p WHERE p.id = rd_expense.project_id LIMIT 1"
        ") WHERE enterprise_id IS NULL"
    )
    # 新表在 SCHEMA 中已建，这里再执行一次确保老库升级路径也建表
    cur.executescript("""
        CREATE TABLE IF NOT EXISTS rd_timesheet_month (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            person_id INTEGER NOT NULL, period TEXT NOT NULL, enterprise_id INTEGER,
            total_hours REAL DEFAULT 0, rd_hours REAL DEFAULT 0, non_rd_hours REAL DEFAULT 0,
            rd_ratio REAL DEFAULT 0, status TEXT DEFAULT '草稿',
            submitted_at TEXT, locked_at TEXT, locked_by INTEGER,
            is_deleted INTEGER DEFAULT 0,
            created_at TEXT DEFAULT (datetime('now','localtime')),
            updated_at TEXT DEFAULT (datetime('now','localtime')),
            UNIQUE(person_id, period)
        );
        CREATE TABLE IF NOT EXISTS rd_timesheet_snapshot (
            id INTEGER PRIMARY KEY AUTOINCREMENT, month_id INTEGER NOT NULL,
            person_id INTEGER NOT NULL, period TEXT NOT NULL, project_id INTEGER,
            project_name TEXT, hours REAL DEFAULT 0, ratio REAL DEFAULT 0,
            enterprise_id INTEGER, created_at TEXT DEFAULT (datetime('now','localtime'))
        );
        CREATE INDEX IF NOT EXISTS idx_ts_snapshot_month ON rd_timesheet_snapshot(month_id);
        CREATE TABLE IF NOT EXISTS rd_timesheet_audit (
            id INTEGER PRIMARY KEY AUTOINCREMENT, month_id INTEGER NOT NULL,
            person_id INTEGER, period TEXT, action TEXT, reason TEXT,
            operator_id INTEGER, enterprise_id INTEGER,
            created_at TEXT DEFAULT (datetime('now','localtime'))
        );
        CREATE TABLE IF NOT EXISTS rd_person_salary (
            id INTEGER PRIMARY KEY AUTOINCREMENT, person_id INTEGER NOT NULL,
            period TEXT NOT NULL, enterprise_id INTEGER,
            salary REAL DEFAULT 0, social_insurance REAL DEFAULT 0,
            housing_fund REAL DEFAULT 0, other REAL DEFAULT 0, remark TEXT,
            is_deleted INTEGER DEFAULT 0,
            created_at TEXT DEFAULT (datetime('now','localtime')),
            updated_at TEXT DEFAULT (datetime('now','localtime')),
            UNIQUE(person_id, period)
        );
        CREATE TABLE IF NOT EXISTS rd_labor_allocation (
            id INTEGER PRIMARY KEY AUTOINCREMENT, person_id INTEGER NOT NULL,
            period TEXT NOT NULL, project_id INTEGER NOT NULL, enterprise_id INTEGER,
            salary_base REAL DEFAULT 0, rd_ratio REAL DEFAULT 0,
            project_ratio REAL DEFAULT 0, allocated_amount REAL DEFAULT 0,
            month_id INTEGER, is_deleted INTEGER DEFAULT 0,
            created_at TEXT DEFAULT (datetime('now','localtime')),
            updated_at TEXT DEFAULT (datetime('now','localtime')),
            UNIQUE(person_id, period, project_id)
        );
        CREATE TABLE IF NOT EXISTS sys_config (
            config_key TEXT PRIMARY KEY, config_value TEXT, description TEXT,
            updated_at TEXT DEFAULT (datetime('now','localtime'))
        );
    """)


def migrate_timesheet_project_level(cur):
    """把月度工时单从「一人一月一条」升级为「项目×月×人一条」，可重复执行。

    历史每人的月单按其当月研发工时的项目分布拆成多张项目单；
    无研发工时（仅非研发）保留 project_id=0 的单。状态/锁定/分摊口径沿用原单。
    """
    cols = {row["name"] for row in cur.execute("PRAGMA table_info(rd_timesheet_month)").fetchall()}
    if "project_id" in cols:
        return  # 已是项目级结构
    # 1) 备份原始人月单到临时表
    cur.execute("DROP TABLE IF EXISTS rd_timesheet_month_old")
    cur.execute("ALTER TABLE rd_timesheet_month RENAME TO rd_timesheet_month_old")
    # 2) 按新结构建表（含 project_id / project_name，UNIQUE 三列）
    cur.execute("""
        CREATE TABLE rd_timesheet_month (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            person_id INTEGER NOT NULL,
            period TEXT NOT NULL,
            project_id INTEGER NOT NULL DEFAULT 0,
            project_name TEXT,
            enterprise_id INTEGER,
            total_hours REAL DEFAULT 0,
            rd_hours REAL DEFAULT 0,
            non_rd_hours REAL DEFAULT 0,
            rd_ratio REAL DEFAULT 0,
            attendance_hours REAL DEFAULT 0,
            institutional_hours REAL DEFAULT 0,
            rd_ratio_attendance REAL DEFAULT 0,
            rd_ratio_institutional REAL DEFAULT 0,
            allocation_caliber TEXT DEFAULT 'attendance',
            status TEXT DEFAULT '草稿',
            submitted_at TEXT,
            locked_at TEXT,
            locked_by INTEGER,
            is_deleted INTEGER DEFAULT 0,
            created_at TEXT DEFAULT (datetime('now','localtime')),
            updated_at TEXT DEFAULT (datetime('now','localtime')),
            UNIQUE(person_id, period, project_id)
        )
    """)
    # 3) 按人月遍历：研发工时按项目分组拆单；无研发则保留一张 project_id=0 单
    old = cur.execute("SELECT * FROM rd_timesheet_month_old WHERE is_deleted=0").fetchall()
    for m in old:
        person, period = m["person_id"], m["period"]
        rd = cur.execute(
            "SELECT h.project_id, p.project_name, SUM(h.hours) AS hours "
            "FROM rd_work_hour h LEFT JOIN rd_project p ON p.id=h.project_id "
            "WHERE h.person_id=? AND h.period=? AND h.is_deleted=0 AND h.work_type='研发' "
            "AND h.project_id IS NOT NULL GROUP BY h.project_id", (person, period),
        ).fetchall()
        base = dict(m)
        base.pop("id", None)
        if not rd:
            base["project_id"] = 0
            base["project_name"] = "（仅非研发）"
            cols2 = list(base.keys())
            cur.execute(
                f"INSERT INTO rd_timesheet_month ({','.join(cols2)}) VALUES ({','.join('?'*len(cols2))})",
                tuple(base.values()))
            continue
        total_rd = sum((r["hours"] or 0) for r in rd) or 0
        for r in rd:
            row = dict(base)
            h = r["hours"] or 0
            row["project_id"] = r["project_id"]
            row["project_name"] = r["project_name"] or ""
            row["rd_hours"] = h
            row["non_rd_hours"] = 0
            row["rd_ratio"] = round(h / total_rd, 6) if total_rd > 0 else 0
            cols2 = list(row.keys())
            cur.execute(
                f"INSERT INTO rd_timesheet_month ({','.join(cols2)}) VALUES ({','.join('?'*len(cols2))})",
                tuple(row.values()))
    # 4) 删除临时表
    cur.execute("DROP TABLE rd_timesheet_month_old")


def migrate_project_achievement(cur):
    """项目-成果多对多关联：建表并迁移历史单值关联与成果描述文本，可重复执行。"""
    cur.execute(
        "CREATE TABLE IF NOT EXISTS rd_project_achievement ("
        "id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL, "
        "achievement_id INTEGER NOT NULL, enterprise_id INTEGER, "
        "created_at TEXT DEFAULT (datetime('now','localtime')), "
        "UNIQUE(project_id, achievement_id))"
    )
    cur.execute("CREATE INDEX IF NOT EXISTS idx_pa_project ON rd_project_achievement(project_id)")
    cur.execute("CREATE INDEX IF NOT EXISTS idx_pa_achievement ON rd_project_achievement(achievement_id)")
    # 成果表历史单项目关联 → 关联表
    for row in cur.execute(
        "SELECT id, project_id, enterprise_id FROM rd_achievement "
        "WHERE project_id IS NOT NULL AND project_id > 0 AND is_deleted = 0"
    ).fetchall():
        cur.execute(
            "INSERT OR IGNORE INTO rd_project_achievement (project_id, achievement_id, enterprise_id) "
            "VALUES (?, ?, ?)", (row["project_id"], row["id"], row["enterprise_id"]))
    # 项目表历史成果描述 → 成果记录并关联；按名称+描述去重，保证可重复执行
    for row in cur.execute(
        "SELECT id, achievements, enterprise_id, project_name FROM rd_project "
        "WHERE achievements IS NOT NULL AND TRIM(achievements) <> '' AND is_deleted = 0"
    ).fetchall():
        name = (row["project_name"] or "项目") + "—成果"
        dup = cur.execute(
            "SELECT 1 FROM rd_achievement WHERE achievement_name = ? AND description = ? "
            "AND is_deleted = 0 LIMIT 1", (name, row["achievements"])).fetchone()
        if dup:
            continue
        cur.execute(
            "INSERT INTO rd_achievement (enterprise_id, achievement_name, achievement_type, description) "
            "VALUES (?, ?, ?, ?)", (row["enterprise_id"], name, "其他", row["achievements"]))
        cur.execute(
            "INSERT OR IGNORE INTO rd_project_achievement (project_id, achievement_id, enterprise_id) "
            "VALUES (?, ?, ?)", (row["id"], cur.lastrowid, row["enterprise_id"]))


def migrate_achievement_persons(cur):
    """成果完成人多对多关联：建表并把历史单值 person_id 迁到关联表，可重复执行。"""
    cur.execute(
        "CREATE TABLE IF NOT EXISTS rd_achievement_person ("
        "id INTEGER PRIMARY KEY AUTOINCREMENT, achievement_id INTEGER NOT NULL, "
        "person_id INTEGER NOT NULL, enterprise_id INTEGER, "
        "created_at TEXT DEFAULT (datetime('now','localtime')), "
        "UNIQUE(achievement_id, person_id))"
    )
    cur.execute("CREATE INDEX IF NOT EXISTS idx_ap_achievement ON rd_achievement_person(achievement_id)")
    cur.execute("CREATE INDEX IF NOT EXISTS idx_ap_person ON rd_achievement_person(person_id)")
    for row in cur.execute(
        "SELECT id, person_id, enterprise_id FROM rd_achievement "
        "WHERE person_id IS NOT NULL AND person_id > 0 AND is_deleted = 0"
    ).fetchall():
        cur.execute(
            "INSERT OR IGNORE INTO rd_achievement_person "
            "(achievement_id, person_id, enterprise_id) VALUES (?, ?, ?)",
            (row["id"], row["person_id"], row["enterprise_id"]),
        )


def migrate_role_perm(cur):
    """同步角色权限矩阵：按 perm.py 默认矩阵补齐缺失的 角色×模块 组合。
    已有组合（含管理员调整过的）一律不覆盖；新增模块在老库中也能
    自动出现在权限配置页，可重复执行。"""
    from perm import ROLES, PERM_MATRIX
    existing = {
        (r["role"], r["module"])
        for r in cur.execute("SELECT role, module FROM sys_role_perm").fetchall()
    }
    rows = []
    for module, spec in PERM_MATRIX.items():
        for role in ROLES:
            if (role, module) in existing:
                continue
            rows.append((
                role, module,
                1 if role in spec["view"] else 0,
                1 if role in spec["modify"] else 0,
            ))
    if rows:
        cur.executemany(
            "INSERT OR IGNORE INTO sys_role_perm (role, module, can_view, can_modify) "
            "VALUES (?, ?, ?, ?)",
            rows,
        )


def migrate_org_type_dict(cur):
    """组织类型字典补种：按 dict_label 检查缺失项并追加，可重复执行。
    已有项（含用户自定义与改名后的）一律不动，保证升级不覆盖既有配置。"""
    existing = {
        r["dict_label"]
        for r in cur.execute(
            "SELECT dict_label FROM sys_dict WHERE dict_type = 'org_type'"
        ).fetchall()
    }
    start = cur.execute(
        "SELECT COALESCE(MAX(sort_order), 0) AS m FROM sys_dict WHERE dict_type = 'org_type'"
    ).fetchone()["m"]
    rows = [
        ("org_type", label, label, start + i + 1)
        for i, label in enumerate(ORG_TYPE_DICT)
        if label not in existing
    ]
    if rows:
        cur.executemany(
            "INSERT INTO sys_dict (dict_type, dict_label, dict_value, sort_order) "
            "VALUES (?, ?, ?, ?)",
            rows,
        )


# 组织类型预置项（企业组织架构 / 研发机构设置共用）。
# ---------------------------------------------------------------------------
# 工作日历：国家法定节假日与调休安排（作为默认，企业可在系统管理中逐日修改）
# 数据依据：国务院办公厅关于 2025/2026 年部分节假日安排的通知
# 每个假期：(名称, [放假日...], [调休上班日...])
# ---------------------------------------------------------------------------
NATIONAL_HOLIDAYS = {
    2025: [
        ("元旦", ["2025-01-01"], []),
        ("春节", ["2025-01-28", "2025-01-29", "2025-01-30", "2025-01-31",
                 "2025-02-01", "2025-02-02", "2025-02-03", "2025-02-04"],
         ["2025-01-26", "2025-02-08"]),
        ("清明节", ["2025-04-04", "2025-04-05", "2025-04-06"], []),
        ("劳动节", ["2025-05-01", "2025-05-02", "2025-05-03", "2025-05-04", "2025-05-05"],
         ["2025-04-27"]),
        ("端午节", ["2025-05-31", "2025-06-01", "2025-06-02"], []),
        ("国庆节·中秋节", ["2025-10-01", "2025-10-02", "2025-10-03", "2025-10-04",
                        "2025-10-05", "2025-10-06", "2025-10-07", "2025-10-08"],
         ["2025-09-28", "2025-10-11"]),
    ],
    2026: [
        ("元旦", ["2026-01-01", "2026-01-02", "2026-01-03"], ["2026-01-04"]),
        ("春节", ["2026-02-15", "2026-02-16", "2026-02-17", "2026-02-18", "2026-02-19",
                 "2026-02-20", "2026-02-21", "2026-02-22", "2026-02-23"],
         ["2026-02-14", "2026-02-28"]),
        ("清明节", ["2026-04-04", "2026-04-05", "2026-04-06"], []),
        ("劳动节", ["2026-05-01", "2026-05-02", "2026-05-03", "2026-05-04", "2026-05-05"],
         ["2026-05-09"]),
        ("端午节", ["2026-06-19", "2026-06-20", "2026-06-21"], []),
        ("中秋节", ["2026-09-25", "2026-09-26", "2026-09-27"], []),
        ("国庆节", ["2026-10-01", "2026-10-02", "2026-10-03", "2026-10-04",
                "2026-10-05", "2026-10-06", "2026-10-07"],
         ["2026-09-20", "2026-10-10"]),
    ],
}


def national_calendar_rows(year, holidays=None, source="national"):
    """生成某年国家默认日历：周一~周五=工作日必填，周六日=周末免填，
    法定放假日=节假日免填，调休上班日=调休上班必填。返回按日期排序的字典列表。
    holidays 可选：自定义安排 [(名称, [放假日...], [调休上班日...]), ...]；
    不传则使用系统内置的 NATIONAL_HOLIDAYS[year]。
    source 用于区分 national / national_online。"""
    import datetime as _dt
    rules = {}
    start = _dt.date(year, 1, 1)
    end = _dt.date(year, 12, 31)
    d = start
    while d <= end:
        ds = d.isoformat()
        is_weekend = d.weekday() >= 5
        rules[ds] = {
            "cal_date": ds,
            "day_type": "周末" if is_weekend else "工作日",
            "required": 0 if is_weekend else 1,
            "holiday_name": None,
            "source": source,
        }
        d += _dt.timedelta(days=1)
    rules_source = holidays if holidays is not None else NATIONAL_HOLIDAYS.get(year, [])
    for name, days, makeups in rules_source:
        for ds in days:
            if ds in rules:
                rules[ds].update(day_type="法定节假日", required=0, holiday_name=name, source=source)
        for ds in makeups:
            if ds in rules:
                rules[ds].update(day_type="调休上班", required=1, holiday_name=name, source=source)
    return [rules[k] for k in sorted(rules)]


# dict_label=dict_value=中文名，与 rd_institution.org_type / rd_org.org_type 存储值一致。
ORG_TYPE_DICT = [
    "公司本部", "行政管理", "专业科室", "专业研发机构", "分公司",
    "全资子公司", "控股子公司", "参股公司",
]

SEED_DICT = [
    ("project_type", "自主研发", "self", 1),
    ("project_type", "委托研发", "commissioned", 2),
    ("project_type", "合作研发", "cooperative", 3),
    ("expense_type", "材料费", "material", 1),
    ("expense_type", "人员人工", "labor", 2),
    ("expense_type", "设备费", "equipment", 3),
    ("expense_type", "委外研发费", "commissioned", 4),
    ("expense_type", "无形资产摊销", "intangible", 5),
    ("expense_type", "其他费用", "other", 6),
    ("asset_type", "仪器", "instrument", 1),
    ("asset_type", "设备", "equipment", 2),
    ("asset_type", "软件", "software", 3),
]

SEED_POLICY = [
    ("什么是研发费用加计扣除？",
     "研发费用加计扣除是企业所得税的一项优惠政策。企业开展研发活动中实际发生的研发费用，未形成无形资产计入当期损益的，在按规定据实扣除的基础上，再按照实际发生额的一定比例在税前加计扣除；形成无形资产的，按照无形资产成本的一定比例在税前摊销。目前制造业企业按 100% 比例加计扣除，其他企业按 100% 比例（政策可能有调整，以最新文件为准）。"),
    ("研发费用归集的 K/G/R 三口径有什么区别？",
     "K 口径指加计扣除口径，用于企业所得税研发费用加计扣除申报；G 口径指高新技术企业认定口径，用于高企认定中的研发费用归集；R 口径指财政核算口径，用于财政部门的研发费用统计核算。三者在费用范围、归集规则上存在差异，例如委外研发费在加计扣除口径下按 80% 计入，而高企认定口径可能有所不同。"),
    ("委外研发费用如何计入加计扣除？",
     "企业委托外部机构或个人进行研发活动所发生的费用，按照费用实际发生额的 80% 计入委托方研发费用并计算加计扣除，受托方不得再进行加计扣除。委托境外（不含个人）进行研发活动所发生的费用，按照费用实际发生额的 80% 计入委托方的委托境外研发费用，委托境外研发费用不超过境内符合条件的研发费用三分之二的部分，可以按规定在企业所得税前加计扣除。"),
    ("“其他费用”的 10% 限额是什么意思？",
     "根据财税〔2015〕119号及现行政策，与研发活动直接相关的其他费用（如技术图书资料费、资料翻译费、专家咨询费、高新科技研发保险费，研发成果的检索、分析、评议、论证、鉴定、评审、评估、验收费用，知识产权的申请费、注册费、代理费，差旅费、会议费等）总额不得超过可加计扣除研发费用总额的 10%。系统默认按 10% 预警，管理员可在系统配置中调整该比例。"),
    ("研发人员工时如何归集？",
     "直接从事研发活动人员的工资薪金、基本养老保险费、基本医疗保险费、失业保险费、工伤保险费、生育保险费和住房公积金，以及外聘研发人员的劳务费用，可以计入研发费用。对于同时从事研发和非研发活动的人员，应按实际工时占比等合理方法在研发费用和生产经营费用间分配，未分配的不得加计扣除。系统通过工时填报记录研发人员在各项目上的实际投入。"),
    ("科技管理、财务等科研辅助人员的人工费能否计入研发费用？",
     "科技管理人员、财务人员等虽为科研提供帮助，但不属于直接从事研发活动的人员，其薪酬不得直接计入研发费用加计扣除口径。系统在人员信息中以「是否研发人员」区分：辅助人员不得关联研发机构、不得填报研发工时、薪酬不进入 K/G/R 三口径统计。若某人实际直接参与研发活动，应标记为研发人员并按实际工时占比归集。"),
]


def migrate_project_member_person_id(cur):
    """回填项目 members JSON 中缺失的 personId。
    历史数据里参与人员只存了姓名/工号，personId 为 null，导致人员↔项目联动失效。
    按「姓名 + 工号」匹配 rd_person 回填；匹配不到则按姓名唯一匹配。幂等，只补 null。
    """
    import json as _json
    persons = cur.execute(
        "SELECT id, name, employee_id FROM rd_person WHERE is_deleted = 0"
    ).fetchall()
    by_name_emp = {}
    by_name = {}
    for p in persons:
        key = (p["name"] or "", p["employee_id"] or "")
        by_name_emp.setdefault(key, p["id"])
        by_name.setdefault(p["name"] or "", []).append(p["id"])
    rows = cur.execute(
        "SELECT id, members FROM rd_project WHERE is_deleted = 0 AND members IS NOT NULL"
    ).fetchall()
    for r in rows:
        try:
            arr = _json.loads(r["members"])
        except (ValueError, TypeError):
            continue
        if not isinstance(arr, list):
            continue
        changed = False
        for m in arr:
            if not isinstance(m, dict) or m.get("personId"):
                continue
            name = m.get("name") or ""
            emp = m.get("employeeId") or ""
            pid = by_name_emp.get((name, emp))
            if not pid and name:
                cand = by_name.get(name, [])
                if len(cand) == 1:
                    pid = cand[0]
            if pid:
                m["personId"] = pid
                changed = True
        if changed:
            cur.execute("UPDATE rd_project SET members = ? WHERE id = ?",
                        (_json.dumps(arr, ensure_ascii=False), r["id"]))


def migrate_commissioned_columns(cur):
    """委外合同附件字段：为已有库幂等补列（合同电子版/登记证/其他资料按分类存 JSON 数组）。"""
    _add_column_if_missing(cur, "commissioned_contract", "attachments", "TEXT DEFAULT '[]'")
    cur.execute("UPDATE commissioned_contract SET attachments = '[]' WHERE attachments IS NULL")


def migrate_person_type(cur):
    """人员类型字段：区分内部员工 / 外聘人员，已有库幂等补列，历史数据按内部员工处理。"""
    _add_column_if_missing(cur, "rd_person", "person_type", "TEXT DEFAULT '内部员工'")
    cur.execute(
        "UPDATE rd_person SET person_type = '内部员工' "
        "WHERE person_type IS NULL OR TRIM(person_type) = ''")
    cur.execute(
        "UPDATE rd_person SET person_type = '内部员工' "
        "WHERE person_type NOT IN ('内部员工', '外聘人员')")
    # 外聘合同资料：人员人工费用类别下新增上传项（必传与否由人员类型在录入时动态判定）
    exists = cur.execute(
        "SELECT COUNT(*) AS c FROM rd_expense_doc_template "
        "WHERE expense_type = '人员人工费用' AND doc_name = '外聘合同/劳务协议'"
    ).fetchone()["c"]
    if not exists:
        cur.execute(
            "INSERT INTO rd_expense_doc_template "
            "(expense_type, doc_name, doc_desc, required, sort_order) VALUES (?, ?, ?, ?, ?)",
            ("人员人工费用", "外聘合同/劳务协议",
             "外聘研发人员的劳务合同或协议，外聘人员必传", 0, 50))


def migrate_message_attachments(cur):
    """站内消息附件字段：消息随附文件按 JSON 数组存 attachments，已有库幂等补列。"""
    _add_column_if_missing(cur, "sys_message", "attachments", "TEXT DEFAULT '[]'")
    cur.execute(
        "UPDATE sys_message SET attachments = '[]' "
        "WHERE attachments IS NULL OR TRIM(attachments) = ''")


def migrate_salary_attachments(cur):
    """薪资归集要素附件字段：为已有库幂等补列（工资表/社保凭证等按分类存 JSON 数组）。"""
    _add_column_if_missing(cur, "rd_person_salary", "attachments", "TEXT DEFAULT '[]'")
    cur.execute("UPDATE rd_person_salary SET attachments = '[]' WHERE attachments IS NULL OR TRIM(attachments) = ''")


def migrate_salary_voucher_and_docs(cur):
    """薪资凭证字段 + 归集要素拆分：
    1) rd_person_salary 补 voucher_no / voucher_date；
    2) 旧要素「工资表/薪酬发放凭证」拆为工资表、薪酬记账凭证、发放凭证；
       「研发工时分配表」由系统自动生成，不再作为上传要素（软删除）；
    3) 历史薪资附件分类「工资表/薪酬发放凭证」归一为「工资表」，避免旧资料失效。"""
    for col, definition in (("voucher_no", "TEXT"), ("voucher_date", "TEXT")):
        _add_column_if_missing(cur, "rd_person_salary", col, definition)
    for old_name in ("工资表/薪酬发放凭证", "研发工时分配表"):
        cur.execute(
            "UPDATE rd_expense_doc_template SET is_deleted = 1 "
            "WHERE expense_type = '人员人工费用' AND doc_name = ? AND is_deleted = 0", (old_name,))
    for name, desc, required in (
        ("工资表", "研发人员工资薪金明细表，需体现人员与期间", 1),
        ("薪酬记账凭证", "工资薪酬计提/记账凭证，含凭证号与凭证日期", 1),
        ("发放凭证", "工资薪酬银行发放流水或签收凭证", 1),
    ):
        exists = cur.execute(
            "SELECT COUNT(*) AS c FROM rd_expense_doc_template "
            "WHERE expense_type = '人员人工费用' AND doc_name = ?", (name,)
        ).fetchone()["c"]
        if not exists:
            cur.execute(
                "INSERT INTO rd_expense_doc_template "
                "(expense_type, doc_name, doc_desc, required, sort_order) VALUES (?, ?, ?, ?, 0)",
                ("人员人工费用", name, desc, required))
    for r in cur.execute("SELECT id, attachments FROM rd_person_salary").fetchall():
        raw = r["attachments"] or ""
        if "工资表/薪酬发放凭证" not in raw:
            continue
        try:
            items = json.loads(raw)
        except (ValueError, TypeError):
            continue
        if not isinstance(items, list):
            continue
        changed = False
        for a in items:
            if isinstance(a, dict) and a.get("category") == "工资表/薪酬发放凭证":
                a["category"] = "工资表"
                changed = True
        if changed:
            cur.execute("UPDATE rd_person_salary SET attachments = ? WHERE id = ?",
                        (json.dumps(items, ensure_ascii=False), r["id"]))


def seed_work_calendar(cur, enterprise_id=None, years=None):
    """为指定企业补齐国家默认工作日历；已存在（含企业自定义）的日期不覆盖。
    enterprise_id 为空时处理全部企业；years 为空时处理预置的所有年份。"""
    if enterprise_id:
        ent_ids = [enterprise_id]
    else:
        ent_ids = [r["id"] for r in cur.execute(
            "SELECT id FROM enterprise WHERE is_deleted = 0").fetchall()]
    years = years or sorted(NATIONAL_HOLIDAYS.keys())
    for eid in ent_ids:
        for year in years:
            rows = national_calendar_rows(year)
            for r in rows:
                cur.execute(
                    "INSERT OR IGNORE INTO rd_work_calendar "
                    "(enterprise_id, cal_date, day_type, required, holiday_name, source) "
                    "VALUES (?, ?, ?, ?, ?, ?)",
                    (eid, r["cal_date"], r["day_type"], r["required"],
                     r["holiday_name"], r["source"]),
                )


def init_db():
    conn = get_conn()
    # WAL 模式：多线程/多请求下读写不再互相阻塞，页面并发加载接口更快
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA synchronous = NORMAL")
    cur = conn.cursor()
    cur.executescript(SCHEMA)
    # 兼容旧数据库：CREATE TABLE IF NOT EXISTS 不会补列，此处按列检查后增量迁移
    migrate_enterprise_columns(cur)
    # 研发费用辅助账模块：费用单据扩展列 + 资料模板种子
    migrate_expense_module(cur)
    # 分摊费用落库：分摊行生成独立费用记录，主单标记仅凭证展示
    migrate_expense_allocation_children(cur)
    # 口径修复：分摊到生产经营的费用不计入加计扣除（按研发分摊占比缩小子记录可加计额）
    migrate_expense_production_deduction(cur)
    # 研发费用会计配置：三级会计科目种子 + 编号格式默认配置
    migrate_expense_account_subjects(cur)
    # 归集单明细子类配置：四类可自主设置的明细子类种子
    migrate_expense_subtypes(cur)
    # 费用归集单审核机制：审核状态字段 + 审核历史表
    migrate_expense_audit(cur)
    # 薪资台账审核机制：审核状态字段 + 审核历史表（与费用归集口径一致）
    migrate_salary_audit(cur)
    # 人工费分摊审核机制：审核状态字段 + 审核历史表（口径同上）
    migrate_labor_allocation_audit(cur)
    # 人工费分摊明细：薪资四项（工资薪金/社保/公积金/其他）分摊额 + 历史回填
    migrate_labor_allocation_details(cur)
    migrate_commissioned_columns(cur)
    # 人员类型（内部员工/外聘人员）：薪资台账按类型限制可填项并要求外聘合同
    migrate_person_type(cur)
    migrate_salary_attachments(cur)
    migrate_salary_voucher_and_docs(cur)
    migrate_user_audit_scope(cur)
    # 我的桌面：账号自助资料列（手机/邮箱/岗位/上次登录），站内消息表随 SCHEMA 建表
    migrate_user_desk_profile(cur)
    # 消息附件：消息可随附文件（合同、报表、截图等），文件实体落 data/upload/msg/
    migrate_message_attachments(cur)
    migrate_workhour_caliber_columns(cur)
    # 月度工时单升级为项目级（项目×月×人），历史人月单按项目分布拆分
    migrate_timesheet_project_level(cur)
    # 历史研发占比统一到百分比后 2 位，并按同精度重算人工费分摊入库结果
    migrate_rd_ratio_precision(cur)
    # 项目-成果多对多关联表建表与历史数据迁移
    migrate_project_achievement(cur)
    # 成果完成人多对多关联表建表与历史单值完成人迁移
    migrate_achievement_persons(cur)
    # 项目参与人员 personId 回填（历史只有姓名/工号时）
    migrate_project_member_person_id(cur)
    # 角色权限矩阵默认数据（sys_role_perm 表为空时写入，已有数据不覆盖）
    migrate_role_perm(cur)

    # 初始化企业 + 种子用户（admin / admin123）
    # 保证首次启动即有一家企业，且 admin 从一开始就隶属于它；
    # 已有库若 admin 尚未绑定企业，则补绑定（优先复用已存在的企业，避免产生重复企业）。
    from auth import hash_password
    cur.execute("SELECT id, enterprise_id FROM sys_user WHERE username = 'admin'")
    admin_row = cur.fetchone()
    if admin_row is None:
        cur.execute("INSERT INTO enterprise (name) VALUES (?)", ("我的企业",))
        ent_id = cur.lastrowid
        cur.execute(
            "INSERT INTO sys_user (username, password, real_name, role, enterprise_id) "
            "VALUES (?, ?, ?, ?, ?)",
            ("admin", hash_password("admin123"), "管理员", "admin", ent_id),
        )
    elif not admin_row["enterprise_id"]:
        cur.execute("SELECT id FROM enterprise WHERE is_deleted = 0 ORDER BY id ASC LIMIT 1")
        existing = cur.fetchone()
        if existing:
            ent_id = existing["id"]
        else:
            cur.execute("INSERT INTO enterprise (name) VALUES (?)", ("我的企业",))
            ent_id = cur.lastrowid
        cur.execute("UPDATE sys_user SET enterprise_id = ? WHERE id = ?",
                    (ent_id, admin_row["id"]))

    # 字典种子数据
    cur.execute("SELECT COUNT(*) AS c FROM sys_dict")
    if cur.fetchone()["c"] == 0:
        cur.executemany(
            "INSERT INTO sys_dict (dict_type, dict_label, dict_value, sort_order) VALUES (?, ?, ?, ?)",
            SEED_DICT,
        )
    # 组织类型字典：按 label 补缺，已有库升级也能收到 7 个预置项，不覆盖用户已改/已加的类型
    migrate_org_type_dict(cur)

    # 政策问答种子数据：按问题补缺，已有库也能收到新增条目，且不覆盖管理员改过的答案
    existing_q = {r["question"] for r in cur.execute("SELECT question FROM policy_qa").fetchall()}
    new_policy = [p for p in SEED_POLICY if p[0] not in existing_q]
    if new_policy:
        cur.executemany(
            "INSERT INTO policy_qa (question, answer) VALUES (?, ?)",
            new_policy,
        )
    # 旧版 20% 口径问答升级为 10% 新口径（保留 id，不改管理员新增的其它问答）
    cur.execute(
        "UPDATE policy_qa SET question = ?, answer = ? WHERE question LIKE '%20%上限%'",
        (SEED_POLICY[3][0], SEED_POLICY[3][1]),
    )

    # 工作日历种子：为每个企业补齐国家默认安排（已自定义的不覆盖）
    seed_work_calendar(cur)

    # 系统配置种子：其他费用限额比例默认 10%（财税〔2015〕119号），管理员可改，已有值不覆盖
    for key, value, desc in (
        ("other_expense_ratio", "0.10", "其他费用占可加计扣除研发费用总额比例上限（119号文=10%）"),
        ("daily_hours_alert", "8", "每日工时合计提醒阈值（小时），超出标黄不强制拦截"),
        ("commissioned_ratio", "0.8", "委外研发费用计入比例上限（80%）"),
        ("hour_allocation_caliber", "attendance",
         "人员人工费用分摊口径：attendance=按实际考勤工时（含审批加班，推荐）；institutional=按制度工时（出勤日×每日阈值）"),
        ("expense_bill_no_format", "FY-{YYYYMM}-{SEQ3}",
         "费用单据编号格式，支持 {YYYY}/{YY}/{MM}/{DD}/{YYYYMM}/{SEQ}/{SEQ3} 等占位符"),
        ("expense_voucher_no_format", "记-{YYYYMM}-{SEQ3}",
         "记账凭证号格式，支持 {YYYY}/{YY}/{MM}/{DD}/{YYYYMM}/{SEQ}/{SEQ3} 等占位符"),
    ):
        cur.execute(
            "INSERT OR IGNORE INTO sys_config (config_key, config_value, description) VALUES (?, ?, ?)",
            (key, value, desc),
        )

    # 工时工作内容两级选项库种子：一级板块分类 + 二级明细；已存在则不覆盖（保留自定义沉淀结果）
    cur.execute(
        "INSERT OR IGNORE INTO sys_config (config_key, config_value, description) VALUES (?, ?, ?)",
        (
            "work_content_catalog",
            json.dumps(WORK_CONTENT_CATALOG_SEED, ensure_ascii=False),
            "工时工作内容选项库：一级板块分类、二级明细，自定义明细自动归入“自定义类”",
        ),
    )

    conn.commit()
    conn.close()


if __name__ == "__main__":
    init_db()
    print("database initialized:", DB_PATH)
