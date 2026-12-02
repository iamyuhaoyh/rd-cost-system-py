# -*- coding: utf-8 -*-
# Copyright (c) 2026 于浩 <yuhao@chiguo.com.cn>
# SPDX-License-Identifier: MIT
"""角色与权限公共常量：供 db.py（默认权限数据迁移）与 api.py（权限校验）共用。

单独成模块以避免 db.py 与 api.py 之间的循环依赖。
注意：PERM_MATRIX 是权限的「默认值」，运行期权限以 sys_role_perm 表为准，
表无记录时回退到本矩阵（兼容迁移异常场景）。
"""

# 四类角色：系统管理员 / 财务负责人 / 研发管理员 / 普通用户
ROLES = ("admin", "finance", "rd_admin", "user")

ROLE_NAMES = {
    "admin": "系统管理员",
    "finance": "财务负责人",
    "rd_admin": "研发管理员",
    "user": "普通用户",
}

# 权限矩阵默认值：模块 -> 可查看角色 / 可修改角色
# 核心原则：研发域与费用域维护权分离，跨域只读，符合研发费用加计扣除合规要求
PERM_MATRIX = {
    "dashboard":    {"view": ("admin", "finance", "rd_admin", "user"),
                     "modify": ("admin", "finance", "rd_admin", "user")},
    "project":      {"view": ("admin", "rd_admin"),
                     "modify": ("admin", "rd_admin")},
    "person":       {"view": ("admin", "rd_admin"),
                     "modify": ("admin", "rd_admin")},
    "achievement":  {"view": ("admin", "rd_admin"),
                     "modify": ("admin", "rd_admin")},
    "workhour":     {"view": ("admin", "finance", "rd_admin", "user"),
                     "modify": ("admin", "rd_admin", "user")},
    "timesheet":    {"view": ("admin", "finance", "rd_admin", "user"),
                     "modify": ("admin", "rd_admin")},
    "salary":       {"view": ("admin", "finance", "rd_admin"),
                     "modify": ("admin", "finance")},
    "institution":  {"view": ("admin", "finance", "rd_admin"),
                     "modify": ("admin", "rd_admin")},
    "org":          {"view": ("admin", "finance", "rd_admin"),
                     "modify": ("admin", "rd_admin")},
    "enterprise":   {"view": ("admin", "finance", "rd_admin"),
                     "modify": ("admin",)},
    "expense":      {"view": ("admin", "finance", "rd_admin"),
                     "modify": ("admin", "finance")},
    "commissioned": {"view": ("admin", "finance", "rd_admin"),
                     "modify": ("admin", "finance")},
    "asset":        {"view": ("admin", "finance", "rd_admin"),
                     "modify": ("admin", "finance")},
    "intangible":   {"view": ("admin", "finance", "rd_admin"),
                     "modify": ("admin", "finance")},
    "disposal":     {"view": ("admin", "finance", "rd_admin"),
                     "modify": ("admin", "finance")},
    "report":       {"view": ("admin", "finance", "rd_admin", "user"),
                     "modify": ("admin", "finance")},
    "policy":       {"view": ("admin", "finance", "rd_admin", "user"),
                     "modify": ("admin", "finance")},
    "user":         {"view": ("admin",),
                     "modify": ("admin",)},
    "dict":         {"view": ("admin", "finance", "rd_admin", "user"),
                     "modify": ("admin",)},
    "config":       {"view": ("admin", "finance", "rd_admin"),
                     "modify": ("admin",)},
}

# 模块展示顺序与中文名（权限配置矩阵页按此顺序渲染行）
MODULE_ORDER = [
    "dashboard", "project", "person", "achievement", "workhour", "timesheet", "salary",
    "institution", "org", "enterprise", "expense", "commissioned", "asset",
    "intangible", "disposal",
    "report", "policy", "user", "dict", "config",
]

MODULE_NAMES = {
    "dashboard": "统计看板",
    "project": "研发项目",
    "person": "研发人员",
    "achievement": "成果管理",
    "workhour": "工时填报",
    "timesheet": "月度工时单",
    "salary": "薪资台账",
    "institution": "研发机构",
    "org": "组织架构",
    "enterprise": "企业信息",
    "expense": "研发费用",
    "commissioned": "委外研发",
    "asset": "研发相关固定资产",
    "intangible": "无形资产管理",
    "disposal": "研发产品处置",
    "report": "统计报表",
    "policy": "政策问答",
    "user": "用户管理",
    "dict": "数据字典",
    "config": "系统配置",
}
