# -*- coding: utf-8 -*-
# Copyright (c) 2026 于浩 <yuhao@chiguo.com.cn>
# SPDX-License-Identifier: MIT
"""研费通 - Python + SQLite 版
仅使用 Python 标准库，零第三方依赖。双击 start.bat 或运行 python app.py 即可。
启动后自动用系统默认浏览器（非 IE）打开 http://localhost:8080
"""
import hashlib
import json
import os
import re
import socket
import threading
import time
import uuid
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

import api
import auth
from db import init_db, get_conn

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(BASE_DIR, "static")
UPLOAD_DIR = os.path.join(BASE_DIR, "data", "upload")
# 站内消息附件单文件上限（20MB）：消息附件只是沟通用的资料随手传，
# 与业务单据（费用/薪资）的附件不同，不做归集要素校验
MESSAGE_UPLOAD_MAX = 20 * 1024 * 1024
PORT = int(os.environ.get("PORT", "8080"))

ENTITY_TABLE = {
    "enterprise": "enterprise",
    "institution": "rd_institution",
    "org": "rd_org",
    "project": "rd_project",
    "person": "rd_person",
    "achievement": "rd_achievement",
    "workhour": "rd_work_hour",
    "expense": "rd_expense",
    "commissioned": "commissioned_contract",
    "asset": "fixed_asset",
    "intangible": "rd_intangible_asset",
    "disposal": "rd_disposal",
    "dict": "sys_dict",
    "policy": "policy_qa",
}

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
}


def parse_id(value, default=None):
    """安全解析 URL 中的 ID：'null'/'undefined'/空串/非数字一律视为无效，避免 int() 抛异常。"""
    if value is None:
        return default
    s = str(value).strip()
    if not s or s.lower() in ("null", "undefined", "none", "nan"):
        return default
    try:
        num = int(s)
    except (TypeError, ValueError):
        return default
    return num if num > 0 else default


def _check_perm(user, module, modify=False):
    """角色权限校验：无权时返回 403 响应，有权返回 None。"""
    conn = get_conn()
    try:
        allowed = api.can_modify(conn, user, module) if modify else api.can_view(conn, user, module)
    finally:
        conn.close()
    if not allowed:
        action = "修改" if modify else "查看"
        return {"code": 403, "message": f"无权限{action}该模块", "data": None}
    return None


def _is_rd_person(person_id):
    """校验工时记录归属人员是否为研发人员；辅助人员不得进入研发工时口径。"""
    if not person_id:
        return False
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT 1 FROM rd_person WHERE id = ? AND is_deleted = 0 AND is_rd_person = 1",
            (person_id,),
        ).fetchone()
        return bool(row)
    finally:
        conn.close()


def _is_admin(user):
    """直接校验数据库中的角色是否为系统管理员。
    权限配置接口专用：不经过权限矩阵，避免管理员调整权限时把自己锁死。"""
    conn = get_conn()
    try:
        row = conn.execute("SELECT role FROM sys_user WHERE id = ?",
                           (user["userId"],)).fetchone()
    finally:
        conn.close()
    return bool(row) and row["role"] == "admin"


def _descendant_ids(table, root_id):
    """返回指定节点及其所有下属节点的 id（按 parent_id 递归，含自身）。"""
    from db import get_conn as _get_conn
    conn = _get_conn()
    try:
        rows = conn.execute(
            f"SELECT id, parent_id FROM {table} WHERE is_deleted = 0"
        ).fetchall()
    finally:
        conn.close()
    children = {}
    for r in rows:
        children.setdefault(r["parent_id"], []).append(r["id"])
    ids, stack = [], [int(root_id)]
    while stack:
        cur = stack.pop()
        ids.append(cur)
        stack.extend(children.get(cur, []))
    return ids


def build_list_query(entity, query, eid=0):
    """根据查询参数构造 WHERE 条件与排序。eid=当前企业 id，用于机构下级过滤。"""
    where, params, order_by = "", [], "created_at DESC"
    q = lambda k: (query.get(k, [""])[0] or "").strip()
    if entity == "project":
        conds, params = [], []
        if q("keyword"):
            conds.append("(project_name LIKE ? OR project_code LIKE ?)")
            params.extend([f"%{q('keyword')}%", f"%{q('keyword')}%"])
        if q("status"):
            conds.append("status = ?"); params.append(q("status"))
        if q("projectLevel"):
            conds.append("project_level = ?"); params.append(q("projectLevel"))
        if q("projectType"):
            conds.append("project_type = ?"); params.append(q("projectType"))
        if q("achievementId"):
            conds.append("id IN (SELECT project_id FROM rd_project_achievement WHERE achievement_id = ?)")
            params.append(q("achievementId"))
        where = " AND ".join(conds)
    elif entity == "person":
        conds, params = [], []
        if q("keyword"):
            conds.append("name LIKE ?"); params.append(f"%{q('keyword')}%")
        if q("projectId"):
            # 关系唯一来源：项目管理模块的参与人员（members JSON）
            member_ids = api.project_member_person_ids(q("projectId"))
            if member_ids:
                conds.append("id IN (%s)" % ",".join("?" * len(member_ids)))
                params.extend(member_ids)
            else:
                conds.append("1 = 0")  # 项目无参与人员时不返回任何人
        if q("isRdPerson"):
            conds.append("is_rd_person = ?"); params.append(1 if q("isRdPerson") == "1" else 0)
        if q("personType"):
            # 人员类型筛选：内部员工 / 外聘人员
            conds.append("person_type = ?"); params.append(q("personType"))
        if q("orgId"):
            # 按所属组织筛选：包含该组织及其所有下属组织的人员
            ids = _descendant_ids("rd_org", q("orgId"))
            conds.append("org_id IN (%s)" % ",".join("?" * len(ids)))
            params.extend(ids)
        if q("institutionId"):
            # 按研发机构筛选：包含该机构及其所有下属机构的人员
            ids = _descendant_ids("rd_institution", q("institutionId"))
            conds.append("institution_id IN (%s)" % ",".join("?" * len(ids)))
            params.extend(ids)
        where = " AND ".join(conds)
    elif entity == "achievement":
        conds, params = [], []
        if q("keyword"):
            conds.append("(achievement_name LIKE ? OR achievement_code LIKE ?)")
            params.extend([f"%{q('keyword')}%", f"%{q('keyword')}%"])
        if q("achievementType"):
            conds.append("achievement_type = ?"); params.append(q("achievementType"))
        if q("projectId"):
            # 多对多关联优先；兼容历史 project_id 单值字段
            conds.append("(id IN (SELECT achievement_id FROM rd_project_achievement "
                         "WHERE project_id = ?) OR project_id = ?)")
            params.extend([q("projectId"), q("projectId")])
        where = " AND ".join(conds)
        order_by = "complete_date DESC"
    elif entity == "workhour":
        conds, params = [], []
        if q("institutionId"):
            # 研发机构筛选：含该机构及其所有下级机构的研发人员
            inst_ids = api._descendant_ids("rd_institution", eid, parse_id(q("institutionId"))) if eid else []
            if inst_ids:
                conds.append("person_id IN (SELECT id FROM rd_person WHERE institution_id IN (%s))"
                             % ",".join("?" * len(inst_ids)))
                params.extend(inst_ids)
            else:
                conds.append("1 = 0")
        if q("projectId"):
            conds.append("project_id = ?"); params.append(q("projectId"))
        if q("personId"):
            conds.append("person_id = ?"); params.append(q("personId"))
        if q("workType"):
            conds.append("work_type = ?"); params.append(q("workType"))
        if q("period"):
            conds.append("period = ?"); params.append(q("period"))
        if q("status"):
            conds.append("status = ?"); params.append(q("status"))
        where = " AND ".join(conds)
        order_by = "work_date DESC"
        # 表头排序：白名单映射，防止注入；派生列（人员/机构/项目）用子查询按名称排序
        sort_map = {
            "workDate": "work_date",
            "personId": "(SELECT name FROM rd_person WHERE id = rd_work_hour.person_id)",
            "institutionId": "(SELECT name FROM rd_institution WHERE id = "
                             "(SELECT institution_id FROM rd_person WHERE id = rd_work_hour.person_id))",
            "workType": "work_type",
            "projectId": "COALESCE((SELECT project_name FROM rd_project WHERE id = rd_work_hour.project_id), "
                         "non_rd_type, '')",
            "hours": "hours",
            "workContent": "work_content",
            "period": "period",
            "status": "status",
        }
        if q("sortBy") in sort_map:
            direction = "DESC" if q("sortOrder").lower() == "desc" else "ASC"
            order_by = f"{sort_map[q('sortBy')]} {direction}, work_date DESC"
    elif entity == "expense":
        conds, params = [], []
        if q("projectId"):
            conds.append("project_id = ?"); params.append(q("projectId"))
        if q("expenseType"):
            # 支持逗号分隔的多个类别（如折旧摊销同时覆盖折旧费用与无形资产摊销）
            types = [t.strip() for t in q("expenseType").split(",") if t.strip()]
            if len(types) == 1:
                conds.append("expense_type = ?"); params.append(types[0])
            elif types:
                conds.append("expense_type IN (%s)" % ",".join("?" for _ in types))
                params.extend(types)
        if q("expenseSubType"):
            conds.append("expense_sub_type = ?"); params.append(q("expenseSubType"))
        if q("period"):
            conds.append("substr(expense_date,1,7) = ?"); params.append(q("period"))
        if q("source"):
            src = q("source")
            # 兼容历史口径的查询（迁移后新口径为唯一存储值）
            if src == "手工录入":
                conds.append("source IN ('手工录入','手工')")
            elif src == "自动分摊":
                conds.append("source IN ('自动分摊','人工费自动分摊')")
            else:
                conds.append("source = ?"); params.append(src)
        if q("auditStatus"):
            conds.append("COALESCE(audit_status, '待审核') = ?")
            params.append(q("auditStatus"))
        where = " AND ".join(conds)
        order_by = "expense_date DESC"
    elif entity == "commissioned":
        conds, params = [], []
        if q("projectId"):
            conds.append("project_id = ?"); params.append(q("projectId"))
        if q("status"):
            conds.append("status = ?"); params.append(q("status"))
        where = " AND ".join(conds)
    elif entity == "asset":
        if q("keyword"):
            where, params = "asset_name LIKE ?", [f"%{q('keyword')}%"]
        if q("assetType"):
            where = (where + " AND " if where else "") + "asset_type = ?"
            params.append(q("assetType"))
    elif entity == "enterprise":
        if q("keyword"):
            where, params = "(name LIKE ? OR code LIKE ?)", [f"%{q('keyword')}%", f"%{q('keyword')}%"]
    elif entity == "dict":
        if q("dictType"):
            where, params = "dict_type = ?", [q("dictType")]
        order_by = "sort_order ASC"
    elif entity == "policy":
        if q("keyword"):
            where, params = "(question LIKE ? OR answer LIKE ?)", [f"%{q('keyword')}%", f"%{q('keyword')}%"]
    return where, params, order_by


def parse_multipart(body, content_type):
    """解析 multipart/form-data，返回 (filename, content)。Python 3.13 无 cgi 模块，手动解析。"""
    m = re.search(r"boundary=([^;]+)", content_type or "")
    if not m:
        return None, None
    boundary = m.group(1).strip().strip('"')
    delim = ("--" + boundary).encode()
    for part in body.split(delim):
        if b"Content-Disposition" not in part or b"filename=" not in part:
            continue
        header, _, content = part.partition(b"\r\n\r\n")
        fm = re.search(rb'filename="([^"]*)"', header)
        filename = fm.group(1).decode("utf-8", "ignore") if fm else "file"
        content = content.rstrip(b"\r\n")
        return filename, content
    return None, None


class Handler(BaseHTTPRequestHandler):
    server_version = "RdCost/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass  # 静默访问日志

    # ---------- 响应工具 ----------
    def _send(self, status, payload, content_type="application/json; charset=utf-8"):
        if isinstance(payload, (dict, list)):
            payload = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        elif isinstance(payload, str):
            payload = payload.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
        self.end_headers()
        self.wfile.write(payload)

    def _send_static(self, status, data, ctype, etag=None):
        """静态资源响应：支持 ETag 协商缓存，未改动时只回 304 空响应。"""
        if isinstance(data, str):
            data = data.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Access-Control-Allow-Origin", "*")
        if etag:
            self.send_header("ETag", etag)
            self.send_header("Cache-Control", "no-cache")
        if status == 304:
            self.end_headers()
            return
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _body(self):
        # 缓存请求体：同一请求内可能被多次读取（如上传接口在 _json_body 之后再次读取），
        # 若重复调用 rfile.read 会因流已读完而阻塞，故首次读取后缓存返回。
        if getattr(self, "_body_cache", None) is not None:
            return self._body_cache
        length = int(self.headers.get("Content-Length", 0) or 0)
        self._body_cache = self.rfile.read(length) if length else b""
        return self._body_cache

    def _json_body(self):
        raw = self._body()
        if not raw:
            return {}
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception:
            return {}

    def _user(self):
        header = self.headers.get("Authorization", "")
        if header.startswith("Bearer "):
            return auth.verify_token(header[7:])
        return None

    # ---------- 静态文件 ----------
    def _serve_static(self, path):
        if path in ("/", ""):
            path = "/index.html"
        # 防目录穿越
        safe = os.path.normpath(path.lstrip("/")).replace("\\", "/")
        if safe.startswith(".."):
            self._send(403, {"code": 403, "message": "forbidden"})
            return
        full = os.path.join(STATIC_DIR, safe)
        if not os.path.isfile(full):
            # SPA 路由回退
            full = os.path.join(STATIC_DIR, "index.html")
            if not os.path.isfile(full):
                self._send(404, {"code": 404, "message": "not found"})
                return
        ext = os.path.splitext(full)[1].lower()
        ctype = MIME.get(ext, "application/octet-stream")
        # 用文件内容 MD5 生成 ETag：内容一变 ETag 必变，彻底避免「同秒改动+大小相同」
        # 导致的陈旧缓存；未改动时浏览器仍收到 304，Element Plus 等大文件不重复下载。
        with open(full, "rb") as f:
            data = f.read()
        etag = '"%s"' % hashlib.md5(data).hexdigest()
        if self.headers.get("If-None-Match") == etag:
            self._send_static(304, b"", ctype, etag)
            return
        self._send_static(200, data, ctype, etag)

    # ---------- API 分发 ----------
    def _handle_api(self, method, path, query):
        self._body_cache = None  # 每个请求重置 body 缓存
        parts = [p for p in path.split("/") if p]  # ['api', ...]
        body = self._json_body() if method in ("POST", "PUT") else {}

        # 认证（无需登录）
        if path == "/api/auth/register" and method == "POST":
            return api.register(body)
        if path == "/api/auth/login" and method == "POST":
            return api.login(body)

        # 其余 API 需登录
        user = self._user()
        if not user:
            return {"code": 401, "message": "未登录或登录已过期，请先登录", "data": None}

        if path == "/api/auth/me" and method == "GET":
            return api.me(user)

        # 当前登录人的实时权限矩阵：前端据此控制「信息修改」等按钮状态，
        # 避免前端硬编码权限表与后端 sys_role_perm 调整后不一致
        if path == "/api/auth/permissions" and method == "GET":
            return api.ok(api.my_permissions(user))

        # 我的桌面：与登录人相关的工作台数据（个人资料 + 待办 + 项目工时 + 最近消息）
        # 仅返回本人数据，不涉及他人隐私；待办数量按当前角色权限实时计算
        if path == "/api/desk/overview" and method == "GET":
            return api.desk_overview(user)
        if path == "/api/desk/profile" and method == "PUT":
            return api.desk_update_profile(user, body)
        if path == "/api/desk/contacts" and method == "GET":
            return api.desk_contacts(user)

        # 站内消息（信息沟通）：所有在职账号可用，仅限本企业内收发
        if path == "/api/message/list" and method == "GET":
            return api.message_list(user, query)
        if path == "/api/message/unread" and method == "GET":
            return api.message_unread(user)
        if path == "/api/message/detail" and method == "GET":
            return api.message_detail(user, parse_id(query.get("id", [None])[0]))
        if path == "/api/message/send" and method == "POST":
            return api.message_send(user, body)
        if path == "/api/message/read" and method == "PUT":
            return api.message_read(user, body)
        if len(parts) == 3 and parts[1] == "message" and parts[2].isdigit() and method == "DELETE":
            return api.message_delete(user, int(parts[2]))

        # 站内消息附件上传：所有在职账号可用（不依赖费用/人员模块的修改权），
        # 仅做类型与体积限制；文件落在 data/upload/msg/日期/ 下，消息里只存 {name,url,size}
        if path == "/api/message/upload" and method == "POST":
            raw = self._body()
            if len(raw) > MESSAGE_UPLOAD_MAX + 4096:
                return api.err("附件不能超过 %d MB" % (MESSAGE_UPLOAD_MAX // 1024 // 1024))
            filename, content = parse_multipart(raw, self.headers.get("Content-Type", ""))
            if not filename or content is None:
                return api.err("上传文件不能为空")
            if len(content) > MESSAGE_UPLOAD_MAX:
                return api.err("附件不能超过 %d MB" % (MESSAGE_UPLOAD_MAX // 1024 // 1024))
            ext = os.path.splitext(filename)[1].lower()
            if ext not in api.DESK_MSG_ATTACH_EXT:
                return api.err("不支持该文件类型（%s）：可上传 PDF/Office/图片/文本/压缩包"
                               % (ext or "无扩展名"))
            date_dir = time.strftime("%Y%m%d")
            target_dir = os.path.join(UPLOAD_DIR, "msg", date_dir)
            os.makedirs(target_dir, exist_ok=True)
            stored = uuid.uuid4().hex + ext
            with open(os.path.join(target_dir, stored), "wb") as f:
                f.write(content)
            return api.ok({
                "url": f"/files/msg/{date_dir}/{stored}",
                "originalName": filename,
                "name": filename,
                "size": len(content),
            }, "上传成功")

        # 人员（登录用户）管理：仅系统管理员
        if path == "/api/user/list" and method == "GET":
            denied = _check_perm(user, "user")
            return denied if denied else api.user_list(user, query)
        if path == "/api/user" and method == "POST":
            denied = _check_perm(user, "user", modify=True)
            return denied if denied else api.user_create(user, body)
        if path == "/api/user" and method == "PUT":
            # 本人可修改自己的信息（用户名/姓名），改他人需管理员权限
            if (body or {}).get("id") != user["userId"]:
                denied = _check_perm(user, "user", modify=True)
                return denied if denied else api.user_update(user, body)
            return api.user_update(user, body)
        if path == "/api/user/password" and method == "PUT":
            # 改自己密码需验原密码、改他人需管理员，鉴权在 api.user_password 内部完成
            return api.user_password(user, body)
        if len(parts) == 3 and parts[1] == "user" and parts[2].isdigit() and method == "DELETE":
            denied = _check_perm(user, "user", modify=True)
            return denied if denied else api.user_delete(user, int(parts[2]))

        # 角色权限配置（仅系统管理员）：查看权限矩阵 / 保存权限矩阵
        if path == "/api/role/perm/list" and method == "GET":
            if not _is_admin(user):
                return {"code": 403, "message": "仅系统管理员可查看权限配置", "data": None}
            return api.role_perm_list(user)
        if path == "/api/role/perm" and method == "PUT":
            if not _is_admin(user):
                return {"code": 403, "message": "仅系统管理员可调整权限配置", "data": None}
            return api.role_perm_update(user, body)

        # 文件上传：费用域或人员域有修改权的角色均可上传
        # （附件既用于费用/委外/资产单据，也用于人员档案的学历/合同/证书等资料）
        if path == "/api/file/upload" and method == "POST":
            expense_denied = _check_perm(user, "expense", modify=True)
            person_denied = _check_perm(user, "person", modify=True)
            commissioned_denied = _check_perm(user, "commissioned", modify=True)
            if expense_denied and person_denied and commissioned_denied:
                return commissioned_denied
            raw = self._body()
            filename, content = parse_multipart(raw, self.headers.get("Content-Type", ""))
            if not filename or content is None:
                return api.err("上传文件不能为空")
            os.makedirs(UPLOAD_DIR, exist_ok=True)
            ext = os.path.splitext(filename)[1]
            stored = uuid.uuid4().hex + ext
            date_dir = time.strftime("%Y%m%d")
            target_dir = os.path.join(UPLOAD_DIR, date_dir)
            os.makedirs(target_dir, exist_ok=True)
            with open(os.path.join(target_dir, stored), "wb") as f:
                f.write(content)
            url = f"/files/{date_dir}/{stored}"
            return api.ok({"url": url, "originalName": filename, "size": len(content)}, "上传成功")

        # 当前企业（不存在则自动创建并绑定）：登录上下文接口，仅返回企业名称等基础信息，所有登录用户可读
        if path == "/api/enterprise/current" and method == "GET":
            return api.ok(api.current_enterprise(user))

        # 组织类型下拉选项：机构/组织表单共用，所有登录用户可读（字典查看权开放给全部角色）
        if path == "/api/org-type/options" and method == "GET":
            return api.ok({"options": api.org_type_options()})

        # 研发机构树形结构与级联选项
        if len(parts) >= 3 and parts[1] == "institution":
            denied = _check_perm(user, "institution")
            if denied:
                return denied
            eid = parse_id(query.get("enterpriseId", [None])[0]) or parse_id(user.get("enterpriseId")) or 0
            if parts[2] == "tree" and method == "GET":
                return api.ok(api.institution_tree(eid))
            if parts[2] == "options" and method == "GET":
                return api.ok(api.institution_options(eid))
            if parts[2] == "persons" and method == "GET":
                iid = parse_id(query.get("institutionId", [None])[0])
                return api.ok(api.institution_persons(eid, iid)) if iid else api.err("缺少机构ID")

        # 工时填报人员下拉：仅需工时模块查看权，且只返回研发人员，
        # 修复普通 user 角色访问 /api/person/list 被 403 导致下拉为空的问题
        if path == "/api/person/options" and method == "GET":
            denied = _check_perm(user, "workhour")
            if denied:
                return denied
            eid = parse_id(query.get("enterpriseId", [None])[0]) or parse_id(user.get("enterpriseId")) or 0
            return api.ok(api.person_options(eid))

        # 人员↔项目关系映射（关系唯一来源：项目管理模块的参与人员）
        # 供人员管理页只读展示「所属项目」，以及工时填报联动
        if path == "/api/person/project-relations" and method == "GET":
            denied = _check_perm(user, "person")
            if denied:
                return denied
            eid = parse_id(query.get("enterpriseId", [None])[0]) or parse_id(user.get("enterpriseId")) or 0
            pp, pr, _ = api.person_project_relations(eid)
            return api.ok({"personProjects": pp, "projectPersons": pr})

        # 工时填报页下拉：一次取回本企业项目 + 研发人员，避免 user 角色访问
        # /api/project/list 与 /api/person/list 被权限拦截导致下拉为空
        if path == "/api/workhour/options" and method == "GET":
            denied = _check_perm(user, "workhour")
            if denied:
                return denied
            eid = parse_id(query.get("enterpriseId", [None])[0]) or parse_id(user.get("enterpriseId")) or 0
            return api.ok(api.workhour_options(eid))

        # 工时「工作内容」两级选项库（一级板块分类 + 二级明细）
        if path == "/api/workhour/content-catalog" and method == "GET":
            denied = _check_perm(user, "workhour")
            if denied:
                return denied
            return api.ok(api.work_content_catalog())

        # 新增自定义工作内容明细：去重后归入「自定义类」，全员共享
        if path == "/api/workhour/content-option" and method == "POST":
            denied = _check_perm(user, "workhour", modify=True)
            if denied:
                return denied
            return api.work_content_add_option(body.get("name"))

        # 研发内容设置：全量保存两级选项库（管理员）
        if path == "/api/workhour/content-save" and method == "POST":
            denied = _check_perm(user, "config", modify=True)
            if denied:
                return denied
            return api.work_content_save(body.get("catalog"))

        # 工时实时测算：某人某日/周/月已登记工时 + 本次填报，是否超出理论最大值
        if path == "/api/workhour/hours-check" and method == "GET":
            denied = _check_perm(user, "workhour")
            if denied:
                return denied
            pid = parse_id(query.get("personId", [None])[0])
            amount = query.get("amount", [None])[0]
            exclude_id = parse_id(query.get("excludeId", [None])[0])
            try:
                chk = api.workhour_hours_check(
                    pid,
                    date=query.get("date", [None])[0],
                    week_start=query.get("weekStart", [None])[0],
                    month=query.get("month", [None])[0],
                    amount=float(amount) if amount else 0,
                    exclude_id=exclude_id,
                )
            except ValueError as ex:
                return api.err(str(ex), 400)
            return api.ok(chk)

        # 按日期区间加载已登记工时：日填/周填互相引用同一条记录（只读，需工时查看权）
        if path == "/api/workhour/range" and method == "GET":
            denied = _check_perm(user, "workhour")
            if denied:
                return denied
            try:
                rows = api.workhour_range(
                    api.current_enterprise(user)["id"],
                    person_id=parse_id(query.get("personId", [None])[0]),
                    project_id=parse_id(query.get("projectId", [None])[0]),
                    start_date=query.get("startDate", [None])[0],
                    end_date=query.get("endDate", [None])[0],
                    include_member_nonrd=True,
                )
            except ValueError as ex:
                return api.err(str(ex), 400)
            return api.ok(rows)

        # 已填工时日期：日期面板区分已填/未填
        if path == "/api/workhour/filled-dates" and method == "GET":
            denied = _check_perm(user, "workhour")
            if denied:
                return denied
            try:
                dates = api.workhour_filled_dates(
                    api.current_enterprise(user)["id"],
                    person_id=parse_id(query.get("personId", [None])[0]),
                    project_id=parse_id(query.get("projectId", [None])[0]),
                    year=query.get("year", [None])[0],
                )
            except ValueError as ex:
                return api.err(str(ex), 400)
            return api.ok(dates)

        # 按人×天工时基线：供「研发不足须补非研发」实时测算与默认值
        if path == "/api/workhour/day-basis" and method == "GET":
            denied = _check_perm(user, "workhour")
            if denied:
                return denied
            try:
                data = api.workhour_day_basis(
                    api.current_enterprise(user)["id"],
                    person_ids=query.get("personIds", [""])[0].split(","),
                    start_date=query.get("startDate", [None])[0],
                    end_date=query.get("endDate", [None])[0],
                )
            except ValueError as ex:
                return api.err(str(ex), 400)
            return api.ok(data)
        # 应填日达标检查：研发+非研发合计是否达到每日上限
        if path == "/api/workhour/insufficient-days" and method == "GET":
            denied = _check_perm(user, "workhour")
            if denied:
                return denied
            try:
                rows = api.workhour_insufficient_days(
                    api.current_enterprise(user)["id"],
                    person_ids=query.get("personIds", [""])[0].split(","),
                    start_date=query.get("startDate", [None])[0],
                    end_date=query.get("endDate", [None])[0],
                )
            except ValueError as ex:
                return api.err(str(ex), 400)
            return api.ok(rows)

        # 月统计：完全由日填/周填明细汇总而来，只读，不单独写入月度工时
        if path == "/api/workhour/monthly-stats" and method == "GET":
            denied = _check_perm(user, "workhour")
            if denied:
                return denied
            try:
                data = api.workhour_monthly_stats(
                    api.current_enterprise(user)["id"],
                    person_id=parse_id(query.get("personId", [None])[0]),
                    project_id=parse_id(query.get("projectId", [None])[0]),
                    month=query.get("month", [None])[0],
                )
            except ValueError as ex:
                return api.err(str(ex), 400)
            return api.ok(data)

        if path == "/api/workhour/yearly-stats" and method == "GET":
            denied = _check_perm(user, "workhour")
            if denied:
                return denied
            try:
                data = api.workhour_yearly_stats(
                    api.current_enterprise(user)["id"],
                    year=query.get("year", [None])[0],
                    person_id=parse_id(query.get("personId", [None])[0]),
                    project_id=parse_id(query.get("projectId", [None])[0]),
                )
            except ValueError as ex:
                return api.err(str(ex), 400)
            return api.ok(data)

        if path == "/api/workhour/year-options" and method == "GET":
            denied = _check_perm(user, "workhour")
            if denied:
                return denied
            try:
                data = api.workhour_year_options(
                    api.current_enterprise(user)["id"],
                    year=query.get("year", [None])[0],
                )
            except ValueError as ex:
                return api.err(str(ex), 400)
            return api.ok(data)

        if path == "/api/workhour/month-options" and method == "GET":
            denied = _check_perm(user, "workhour")
            if denied:
                return denied
            try:
                data = api.workhour_month_options(
                    api.current_enterprise(user)["id"],
                    month=query.get("month", [None])[0],
                )
            except ValueError as ex:
                return api.err(str(ex), 400)
            return api.ok(data)

        # 按人按日考勤基线 / 差额说明（用于有效工时校验）
        if path == "/api/workhour/day-note" and method == "POST":
            denied = _check_perm(user, "workhour", modify=True)
            if denied:
                return denied
            return api.workhour_day_note_save(
                api.current_enterprise(user)["id"], body)

        # IPO 研发人员占比预警（50% 红线，仅提示，不改变加计扣除口径）
        if path == "/api/workhour/ipo-warning" and method == "GET":
            denied = _check_perm(user, "workhour")
            if denied:
                return denied
            try:
                data = api.workhour_ipo_warning(
                    api.current_enterprise(user)["id"],
                    year=query.get("year", [None])[0],
                )
            except ValueError as ex:
                return api.err(str(ex), 400)
            return api.ok(data)

        # 批量保存工时：按人/按项目列表化填报一次提交；同一事务校验+写入，失败整体回滚
        if path == "/api/workhour/batch-save" and method == "POST":
            denied = _check_perm(user, "workhour", modify=True)
            if denied:
                return denied
            role = "user"
            allowed_pid = None
            conn = get_conn()
            try:
                urow = conn.execute("SELECT role FROM sys_user WHERE id = ?",
                                    (user["userId"],)).fetchone()
                role = urow["role"] if urow else "user"
                if role == "user":
                    prow = conn.execute(
                        "SELECT id FROM rd_person WHERE sys_user_id = ? AND is_deleted = 0 "
                        "AND is_rd_person = 1 LIMIT 1", (user["userId"],)).fetchone()
                    allowed_pid = prow["id"] if prow else None
            finally:
                conn.close()
            if role == "user" and allowed_pid is None:
                return api.err("当前账号未关联研发人员，无法填报工时", 403)
            try:
                n = api.batch_save_workhour(
                    (body or {}).get("records"),
                    enterprise_id=api.current_enterprise(user)["id"],
                    allowed_person_id=allowed_pid,
                    check_ranges=(body or {}).get("checkRanges"),
                    check_full_days=(body or {}).get("checkFullDays"),
                    day_notes=(body or {}).get("dayNotes"),
                )
            except ValueError as ex:
                return api.err(str(ex), 400)
            return api.ok({"saved": n}, f"已保存 {n} 条工时")

        # 工时一键审核 / 一键取消审核：财务负责人 / 研发管理员 / 管理员，普通用户无审核权
        if path in ("/api/workhour/audit-all", "/api/workhour/revoke-all") and method == "POST":
            conn = get_conn()
            try:
                urow = conn.execute("SELECT role FROM sys_user WHERE id = ?",
                                    (user["userId"],)).fetchone()
                role = urow["role"] if urow else "user"
            finally:
                conn.close()
            if role not in ("admin", "finance", "rd_admin"):
                return api.err("无工时审核权限", 403)
            result = api.workhour_audit_all(user, body, revoke=(path == "/api/workhour/revoke-all"))
            return result

        # ---------- 系统配置（其他费用比例等）：查看按角色，修改仅管理员 ----------
        if path == "/api/config/list" and method == "GET":
            denied = _check_perm(user, "config")
            if denied:
                return denied
            return api.ok(api.config_list())
        if path == "/api/config" and method == "PUT":
            denied = _check_perm(user, "config", modify=True)
            if denied:
                return denied
            return api.config_update(body)

        # ---------- 研发费用会计配置：编号格式 + 三级会计科目（配置页可看，管理员可改） ----------
        if path == "/api/expense-account/config" and method == "GET":
            denied = _check_perm(user, "config")
            if denied:
                return denied
            return api.ok(api.expense_account_config())
        if path == "/api/expense-account/config" and method == "PUT":
            denied = _check_perm(user, "config", modify=True)
            if denied:
                return denied
            return api.save_expense_account_config(body)
        if path == "/api/expense-number/preview" and method == "GET":
            denied = _check_perm(user, "expense")
            if denied:
                return denied
            period = (query.get("period") or [None])[0]
            return api.ok(api.expense_number_preview(period))
        # 归集单明细子类下拉选项：费用查看权限即可读（无需配置权限）
        if path == "/api/expense/subtypes" and method == "GET":
            denied = _check_perm(user, "expense")
            if denied:
                return denied
            return api.ok(api.expense_subtypes_config())

        # ---------- 工作日历：法定工作日 / 节假日 / 调休上班，管理员可逐日修改 ----------
        if path == "/api/calendar/list" and method == "GET":
            denied = _check_perm(user, "workhour")
            if denied:
                return denied
            eid = parse_id(query.get("enterpriseId", [None])[0]) or parse_id(user.get("enterpriseId")) or 0
            return api.ok(api.calendar_list(
                eid,
                year=parse_id(query.get("year", [None])[0]),
                month=query.get("month", [None])[0],
            ))
        if path == "/api/calendar/day" and method == "PUT":
            denied = _check_perm(user, "config", modify=True)
            if denied:
                return denied
            eid = parse_id(query.get("enterpriseId", [None])[0]) or parse_id(user.get("enterpriseId")) or 0
            return api.calendar_update(eid, body)
        if path == "/api/calendar/reset" and method == "POST":
            denied = _check_perm(user, "config", modify=True)
            if denied:
                return denied
            eid = parse_id(query.get("enterpriseId", [None])[0]) or parse_id(user.get("enterpriseId")) or 0
            return api.calendar_reset(eid, body)
        # 内置国家安排年份列表（供导入对话框展示）
        if path == "/api/calendar/builtin-years" and method == "GET":
            denied = _check_perm(user, "workhour")
            if denied:
                return denied
            return api.ok(api.calendar_builtin_years())
        # 可选在线节假日数据源列表
        if path == "/api/calendar/online-providers" and method == "GET":
            denied = _check_perm(user, "workhour")
            if denied:
                return denied
            return api.ok(api.calendar_online_providers())
        # 在线获取节假日：仅服务端请求第三方数据源，返回结构化预览，不写入企业日历
        if path == "/api/calendar/online" and method == "POST":
            denied = _check_perm(user, "config", modify=True)
            if denied:
                return denied
            return api.calendar_online_fetch(
                body.get("year"), refresh=bool(body.get("refresh")),
                provider=body.get("provider"))
        # 随时导入国家安排：内置年份一键导入 / 企业自行录入任意年份 / 在线获取后导入
        if path == "/api/calendar/import" and method == "POST":
            denied = _check_perm(user, "config", modify=True)
            if denied:
                return denied
            eid = parse_id(query.get("enterpriseId", [None])[0]) or parse_id(user.get("enterpriseId")) or 0
            return api.calendar_import(eid, body)
        # 工作日缺勤检查：列出指定人员、日期区间内未登记工时的工作日
        if path == "/api/workhour/missing-dates" and method == "GET":
            denied = _check_perm(user, "workhour")
            if denied:
                return denied
            eid = parse_id(query.get("enterpriseId", [None])[0]) or parse_id(user.get("enterpriseId")) or 0
            try:
                missing = api.workhour_missing_dates(
                    eid,
                    parse_id(query.get("personId", [None])[0]),
                    query.get("startDate", [None])[0],
                    query.get("endDate", [None])[0],
                )
            except ValueError as ex:
                return api.err(str(ex), 400)
            return api.ok({"dates": missing})

        # ---------- 月度工时单：列表 / 详情 / 重算 / 提交 / 锁定 / 解锁 ----------
        if path == "/api/timesheet/list" and method == "GET":
            denied = _check_perm(user, "timesheet")
            if denied:
                return denied
            eid = parse_id(query.get("enterpriseId", [None])[0]) or parse_id(user.get("enterpriseId")) or 0
            period = (query.get("period", [""])[0] or "").strip() or None
            pid = parse_id(query.get("personId", [None])[0])
            project_id = parse_id(query.get("projectId", [None])[0])
            status = (query.get("status", [""])[0] or "").strip() or None
            locked = (query.get("locked", [""])[0] or "").strip() or None
            submitted = (query.get("submitted", [""])[0] or "").strip() or None
            period_from = (query.get("periodFrom", [""])[0] or "").strip() or None
            period_to = (query.get("periodTo", [""])[0] or "").strip() or None
            return api.ok(api.timesheet_list(eid, period, pid, status, project_id, locked, submitted,
                                             period_from, period_to))
        if path == "/api/timesheet/periods" and method == "GET":
            denied = _check_perm(user, "timesheet")
            if denied:
                return denied
            eid = parse_id(query.get("enterpriseId", [None])[0]) or parse_id(user.get("enterpriseId")) or 0
            return api.ok(api.timesheet_periods(eid))
        if path == "/api/timesheet/month-status" and method == "GET":
            denied = _check_perm(user, "timesheet")
            if denied:
                return denied
            eid = parse_id(query.get("enterpriseId", [None])[0]) or parse_id(user.get("enterpriseId")) or 0
            pid = parse_id(query.get("projectId", [None])[0])
            return api.ok(api.timesheet_month_status(eid, pid))
        if path == "/api/timesheet/readiness" and method == "GET":
            denied = _check_perm(user, "timesheet")
            if denied:
                return denied
            eid = parse_id(query.get("enterpriseId", [None])[0]) or parse_id(user.get("enterpriseId")) or 0
            period = (query.get("period", [""])[0] or "").strip() or None
            return api.ok(api.timesheet_readiness(eid, period))
        if len(parts) == 4 and parts[1] == "timesheet" and parts[2] == "detail" and method == "GET":
            denied = _check_perm(user, "timesheet")
            if denied:
                return denied
            rec = api.timesheet_detail(parse_id(parts[3]))
            return api.ok(rec) if rec else api.err("工时单不存在", 404)
        if path == "/api/timesheet/recalc" and method == "POST":
            denied = _check_perm(user, "timesheet", modify=True)
            if denied:
                return denied
            eid = parse_id((body or {}).get("enterpriseId")) or parse_id(user.get("enterpriseId")) or 0
            period = (str((body or {}).get("period") or "")[:7]) or None
            return api.ok(api.timesheet_batch_recalc(eid, period))
        if path == "/api/timesheet/submit" and method == "POST":
            denied = _check_perm(user, "timesheet", modify=True)
            if denied:
                return denied
            return api.timesheet_submit(body, user)
        if path == "/api/timesheet/lock" and method == "POST":
            denied = _check_perm(user, "timesheet", modify=True)
            if denied:
                return denied
            return api.timesheet_lock(body, user)
        if path == "/api/timesheet/unlock" and method == "POST":
            denied = _check_perm(user, "timesheet", modify=True)
            if denied:
                return denied
            return api.timesheet_unlock(body, user)
        if path == "/api/timesheet/batch-submit" and method == "POST":
            denied = _check_perm(user, "timesheet", modify=True)
            if denied:
                return denied
            eid = parse_id((body or {}).get("enterpriseId")) or parse_id(user.get("enterpriseId")) or 0
            return api.timesheet_batch_submit(body, user, eid)
        if path == "/api/timesheet/batch-lock" and method == "POST":
            denied = _check_perm(user, "timesheet", modify=True)
            if denied:
                return denied
            eid = parse_id((body or {}).get("enterpriseId")) or parse_id(user.get("enterpriseId")) or 0
            return api.timesheet_batch_lock(body, user, eid)
        if path == "/api/timesheet/batch-unlock" and method == "POST":
            denied = _check_perm(user, "timesheet", modify=True)
            if denied:
                return denied
            eid = parse_id((body or {}).get("enterpriseId")) or parse_id(user.get("enterpriseId")) or 0
            return api.timesheet_batch_unlock(body, user, eid)

        # ---------- 薪资台账：列表 / 保存 / 批量导入 / 删除 ----------
        if path == "/api/salary/list" and method == "GET":
            denied = _check_perm(user, "salary")
            if denied:
                return denied
            eid = parse_id(query.get("enterpriseId", [None])[0]) or parse_id(user.get("enterpriseId")) or 0
            period = (query.get("period", [""])[0] or "").strip() or None
            pid = parse_id(query.get("personId", [None])[0])
            iid = parse_id(query.get("institutionId", [None])[0])
            oid = parse_id(query.get("orgId", [None])[0])
            audit_status = (query.get("auditStatus", [""])[0] or "").strip() or None
            return api.ok(api.salary_list(eid, period, pid, iid, oid, audit_status))
        if path == "/api/salary/summary" and method == "GET":
            denied = _check_perm(user, "salary")
            if denied:
                return denied
            eid = parse_id(query.get("enterpriseId", [None])[0]) or parse_id(user.get("enterpriseId")) or 0
            period = (query.get("period", [""])[0] or "").strip() or None
            iid = parse_id(query.get("institutionId", [None])[0])
            oid = parse_id(query.get("orgId", [None])[0])
            return api.ok(api.salary_summary(eid, iid, oid, period))
        if path == "/api/salary" and method == "POST":
            denied = _check_perm(user, "salary", modify=True)
            if denied:
                return denied
            eid = parse_id((body or {}).get("enterpriseId")) or parse_id(user.get("enterpriseId")) or 0
            return api.salary_save(body, eid)
        if path == "/api/salary/batch" and method == "POST":
            denied = _check_perm(user, "salary", modify=True)
            if denied:
                return denied
            eid = parse_id((body or {}).get("enterpriseId")) or parse_id(user.get("enterpriseId")) or 0
            return api.salary_batch_import(body, eid)
        # 薪资台账审核：财务负责人 / 研发管理员 / 管理员，普通用户无审核权。
        # audit-all 按当前列表筛选条件批量审核（所见即所审）；单条审核传 ids 即可。
        if path in ("/api/salary/audit", "/api/salary/audit-all", "/api/salary/revoke") and method == "POST":
            conn = get_conn()
            try:
                urow = conn.execute("SELECT role FROM sys_user WHERE id = ?",
                                    (user["userId"],)).fetchone()
                role = urow["role"] if urow else "user"
            finally:
                conn.close()
            if role not in ("admin", "finance", "rd_admin"):
                return api.err("无薪资审核权限", 403)
            payload = dict(body or {})
            if path == "/api/salary/audit-all":
                for key in ("period", "personId", "institutionId", "orgId", "auditStatus"):
                    if not payload.get(key) and query.get(key):
                        payload[key] = query.get(key)[0]
            return api.salary_audit(user, payload, revoke=(path == "/api/salary/revoke"))

        if len(parts) == 3 and parts[1] == "salary" and parts[2].isdigit() and method == "DELETE":
            denied = _check_perm(user, "salary", modify=True)
            if denied:
                return denied
            return api.salary_delete(int(parts[2]))

        # ---------- 人工费分摊 / 项目辅助账 ----------
        if path == "/api/allocation/labor" and method == "POST":
            denied = _check_perm(user, "expense", modify=True)
            if denied:
                return denied
            eid = parse_id((body or {}).get("enterpriseId")) or parse_id(user.get("enterpriseId")) or 0
            return api.labor_allocate(body, user, eid)
        if path == "/api/allocation/allocate-all" and method == "POST":
            denied = _check_perm(user, "expense", modify=True)
            if denied:
                return denied
            eid = parse_id((body or {}).get("enterpriseId")) or parse_id(user.get("enterpriseId")) or 0
            return api.labor_allocate_all(user, eid)
        if path == "/api/allocation/list" and method == "GET":
            denied = _check_perm(user, "expense")
            if denied:
                return denied
            eid = parse_id(query.get("enterpriseId", [None])[0]) or parse_id(user.get("enterpriseId")) or 0
            period = (query.get("period", [""])[0] or "").strip() or None
            pid = parse_id(query.get("projectId", [None])[0])
            audit_status = (query.get("auditStatus", [""])[0] or "").strip() or None
            year = (query.get("year", [""])[0] or "").strip() or None
            return api.ok(api.labor_allocation_list(eid, period, pid, audit_status, year))
        if path == "/api/allocation/lock-summary" and method == "GET":
            denied = _check_perm(user, "expense")
            if denied:
                return denied
            eid = parse_id(query.get("enterpriseId", [None])[0]) or parse_id(user.get("enterpriseId")) or 0
            year = (query.get("year", [""])[0] or "").strip() or None
            return api.ok(api.allocation_lock_summary(eid, year))
        if len(parts) == 4 and parts[1] == "allocation" and parts[2] == "audit-log" and parts[3].isdigit() and method == "GET":
            denied = _check_perm(user, "expense")
            if denied:
                return denied
            return api.ok(api.allocation_audit_logs(int(parts[3])))
        # 人工费分摊审核：财务负责人 / 研发管理员 / 管理员，普通用户无审核权。
        # audit-all 按当前查询条件（月份/项目/审核状态）批量审核，所见即所审；单条传 ids。
        if path in ("/api/allocation/audit", "/api/allocation/audit-all", "/api/allocation/revoke") and method == "POST":
            conn = get_conn()
            try:
                urow = conn.execute("SELECT role FROM sys_user WHERE id = ?",
                                    (user["userId"],)).fetchone()
                role = urow["role"] if urow else "user"
            finally:
                conn.close()
            if role not in ("admin", "finance", "rd_admin"):
                return api.err("无分摊审核权限", 403)
            payload = dict(body or {})
            if path == "/api/allocation/audit-all":
                for key in ("period", "projectId", "auditStatus"):
                    if not payload.get(key) and query.get(key):
                        payload[key] = query.get(key)[0]
            return api.allocation_audit(user, payload, revoke=(path == "/api/allocation/revoke"))
        if path == "/api/ledger/project" and method == "GET":
            denied = _check_perm(user, "expense")
            if denied:
                return denied
            eid = parse_id(query.get("enterpriseId", [None])[0]) or parse_id(user.get("enterpriseId")) or 0
            pid = parse_id(query.get("projectId", [None])[0])
            period = (query.get("period", [""])[0] or "").strip() or None
            return api.ok(api.project_auxiliary_ledger(eid, pid, period))

        # ---------- 研发费用辅助账模块：加计扣除建议 / 资料模板 / 辅助账 ----------
        # 加计扣除规则预置：录入时按费用类别给出建议金额与判定依据（读权限）
        # 费用归集单审核：财务负责人 / 研发管理员 / 管理员，普通用户无审核权。
        # audit-all 按当前列表筛选条件批量审核（所见即所审）；单条审核传 ids 即可。
        if path in ("/api/expense/audit", "/api/expense/audit-all", "/api/expense/revoke") and method == "POST":
            conn = get_conn()
            try:
                urow = conn.execute("SELECT role FROM sys_user WHERE id = ?",
                                    (user["userId"],)).fetchone()
                role = urow["role"] if urow else "user"
            finally:
                conn.close()
            if role not in ("admin", "finance", "rd_admin"):
                return api.err("无费用审核权限", 403)
            payload = dict(body or {})
            if path == "/api/expense/audit-all":
                for key in ("projectId", "expenseType", "period", "source"):
                    if not payload.get(key) and query.get(key):
                        payload[key] = query.get(key)[0]
            return api.expense_audit(user, payload, revoke=(path == "/api/expense/revoke"))

        if path == "/api/expense/deduction-suggest" and method == "GET":
            denied = _check_perm(user, "expense")
            if denied:
                return denied
            etype = (query.get("expenseType", [""])[0] or "").strip()
            try:
                amount = float(query.get("amount", [0])[0] or 0)
            except (ValueError, TypeError):
                amount = 0
            return api.ok(api.deduction_suggestion(etype, amount))

        # 费用类别资料模板：读=费用查看权，写=费用修改权（管理员/财务维护）
        if path == "/api/expense-doc-templates" and method == "GET":
            denied = _check_perm(user, "expense")
            if denied:
                return denied
            etype = (query.get("expenseType", [""])[0] or "").strip() or None
            return api.ok(api.expense_doc_templates(etype))
        if path == "/api/expense-doc-template" and method == "POST":
            denied = _check_perm(user, "expense", modify=True)
            if denied:
                return denied
            return api.save_expense_doc_template(body, user)
        if len(parts) == 3 and parts[1] == "expense-doc-template" and parts[2].isdigit() and method == "DELETE":
            denied = _check_perm(user, "expense", modify=True)
            if denied:
                return denied
            return api.delete_expense_doc_template(int(parts[2]))

        # 研发支出辅助账（2015版 / 2021版）
        if path == "/api/auxiliary-ledger" and method == "GET":
            denied = _check_perm(user, "expense")
            if denied:
                return denied
            eid = parse_id(query.get("enterpriseId", [None])[0]) or parse_id(user.get("enterpriseId")) or 0
            pid = parse_id(query.get("projectId", [None])[0])
            year = (query.get("year", [""])[0] or "").strip() or None
            version = (query.get("version", ["2021"])[0] or "2021").strip()
            if version not in ("2015", "2021"):
                version = "2021"
            return api.ok(api.auxiliary_ledger(eid, pid, year, version))

        # ---------- 研发支出辅助账：模板配置 + 五步分步生成 ----------
        if path == "/api/ledger/templates" and method == "GET":
            denied = _check_perm(user, "expense")
            if denied:
                return denied
            return api.ok(api.ledger_templates())
        if path == "/api/ledger/template" and method == "GET":
            denied = _check_perm(user, "expense")
            if denied:
                return denied
            key = (query.get("key", [""])[0] or "").strip()
            tpl = api.ledger_template_get(key)
            return api.ok(tpl) if tpl else api.err("模板不存在", 400)
        if path == "/api/ledger/template" and method == "POST":
            denied = _check_perm(user, "config", modify=True)
            if denied:
                return denied
            result = api.save_ledger_template(body or {})
            return api.ok(result) if result.get("ok") else api.err(result.get("error") or "保存失败", 400)
        if path == "/api/ledger/template/reset" and method == "POST":
            denied = _check_perm(user, "config", modify=True)
            if denied:
                return denied
            result = api.reset_ledger_template((body or {}).get("key"))
            return api.ok(result) if result.get("ok") else api.err(result.get("error") or "恢复失败", 400)
        if path == "/api/ledger/overview" and method == "GET":
            denied = _check_perm(user, "expense")
            if denied:
                return denied
            eid = parse_id(query.get("enterpriseId", [None])[0]) or parse_id(user.get("enterpriseId")) or 0
            year = (query.get("year", [""])[0] or "").strip() or None
            return api.ok(api.ledger_overview(eid, year))
        if path == "/api/ledger/generate" and method == "POST":
            denied = _check_perm(user, "expense")
            if denied:
                return denied
            b = body or {}
            eid = parse_id(b.get("enterpriseId")) or parse_id(user.get("enterpriseId")) or 0
            result = api.ledger_generate(eid, b.get("year"), b.get("version"),
                                         b.get("stage"), user, b.get("overrides"))
            return api.ok(result) if result.get("ok") else api.err(result.get("error") or "生成失败", 400)
        if path == "/api/ledger/document" and method == "GET":
            denied = _check_perm(user, "expense")
            if denied:
                return denied
            eid = parse_id(query.get("enterpriseId", [None])[0]) or parse_id(user.get("enterpriseId")) or 0
            year = (query.get("year", [""])[0] or "").strip()
            version = "2015" if (query.get("version", ["2021"])[0] or "").strip() == "2015" else "2021"
            stage = (query.get("stage", [""])[0] or "").strip()
            doc = api.ledger_document_get(eid, year, version, stage)
            return api.ok(doc) if doc else api.err("该步骤尚未生成，请先执行生成", 404)

        # 研发项目费用报表：按项目 × 费用类别 × 归属月份汇总（与辅助账同一口径）
        if path == "/api/reports/project-expense" and method == "GET":
            denied = _check_perm(user, "expense")
            if denied:
                return denied
            eid = parse_id(query.get("enterpriseId", [None])[0]) or parse_id(user.get("enterpriseId")) or 0
            pid = parse_id(query.get("projectId", [None])[0])
            mf = (query.get("monthFrom", [""])[0] or "").strip() or None
            mt = (query.get("monthTo", [""])[0] or "").strip() or None
            detail = (query.get("detail", ["0"])[0] or "0").strip() in ("1", "true", "yes")
            year = parse_id(query.get("year", [None])[0])
            ptype = (query.get("projectType", [""])[0] or "").strip() or None
            return api.ok(api.project_expense_report(eid, pid, mf, mt, detail,
                                                     year=year, project_type=ptype))

        # 企业组织架构树 / 级联选项 / 组织关联人员（按研发人员、辅助人员分组）
        if len(parts) >= 3 and parts[1] == "org":
            denied = _check_perm(user, "org")
            if denied:
                return denied
            eid = parse_id(query.get("enterpriseId", [None])[0]) or parse_id(user.get("enterpriseId")) or 0
            if parts[2] == "tree" and method == "GET":
                return api.ok(api.org_tree(eid))
            if parts[2] == "options" and method == "GET":
                return api.ok(api.org_options(eid))
            if parts[2] == "persons" and method == "GET":
                oid = parse_id(query.get("orgId", [None])[0])
                return api.ok(api.org_persons(eid, oid)) if oid else api.err("缺少组织ID")

        # 统计（所有 ID 参数统一走 parse_id，兼容前端历史脏值 'null'）
        if len(parts) >= 3 and parts[1] == "statistics":
            if len(parts) == 4 and parts[2] == "project":
                denied = _check_perm(user, "project")
                if denied:
                    return denied
                pid = parse_id(parts[3])
                return api.ok(api.project_summary(pid)) if pid else api.err("缺少项目ID")
            if parts[2] == "overview":
                denied = _check_perm(user, "dashboard")
                if denied:
                    return denied
                eid = parse_id(query.get("enterpriseId", [None])[0]) or parse_id(user.get("enterpriseId"))
                return api.ok(api.enterprise_overview(eid or 0))
            if parts[2] == "structure":
                denied = _check_perm(user, "expense")
                if denied:
                    return denied
                pid = parse_id(query.get("projectId", [None])[0])
                return api.ok(api.expense_structure(pid)) if pid else api.err("缺少项目ID")
            if parts[2] == "commissioned":
                denied = _check_perm(user, "commissioned")
                if denied:
                    return denied
                pid = parse_id(query.get("projectId", [None])[0])
                return api.ok(api.commissioned_summary(pid)) if pid else api.err("缺少项目ID")

        # 实体 CRUD（entity 名与权限矩阵模块名一致：读查查看权、写查修改权）
        if len(parts) >= 2 and parts[1] in ENTITY_TABLE:
            entity = parts[1]
            table = ENTITY_TABLE[entity]
            is_write = method in ("POST", "PUT", "DELETE")
            denied = _check_perm(user, entity, modify=is_write)
            if denied:
                return denied
            # 企业 ID 兜底。前端异步加载企业信息可能晚于保存动作，
            # 若 enterpriseId 为空，记录会落到 enterprise_id=NULL，而看板/工时下拉/项目树
            # 都按企业过滤，表现为「新增成功但看板为0、下拉看不到」。
            # 机构/组织/项目/成果统一以登录用户在库中的企业为准补齐。
            if entity in ("institution", "org", "project", "achievement",
                          "intangible", "disposal") and method in ("POST", "PUT"):
                body = dict(body or {})
                if not body.get("enterpriseId"):
                    body["enterpriseId"] = api.current_enterprise(user)["id"]
                # 组织类型下拉 allow-create：用户输入的新类型随机构/组织一起保存，
                # 同步登记到字典使其立即出现在所有人的下拉选项中（无需 dict 写权限）
                if entity in ("institution", "org"):
                    api.ensure_org_type(body.get("orgType"))
            # 工时行级隔离：普通用户仅可操作本人工时记录，admin/rd_admin 管理全量，
            # finance 只读（写操作已由权限矩阵拦截，无需行级处理）
            my_pid = None
            if entity == "workhour":
                conn = get_conn()
                try:
                    urow = conn.execute("SELECT role FROM sys_user WHERE id = ?",
                                        (user["userId"],)).fetchone()
                    role = urow["role"] if urow else "user"
                    if role == "user":
                        prow = conn.execute(
                            "SELECT id FROM rd_person WHERE sys_user_id = ? AND is_deleted = 0 "
                            "AND is_rd_person = 1 LIMIT 1",
                            (user["userId"],)).fetchone()
                        my_pid = prow["id"] if prow else None
                finally:
                    conn.close()
                if role == "user" and my_pid is None:
                    return api.err("当前账号未关联研发人员，无法填报工时", 403)
            try:
                if len(parts) == 3 and parts[2] == "list" and method == "GET":
                    if entity == "workhour" and my_pid is not None:
                        # 普通用户：强制仅本人，可叠加项目过滤
                        conds, params = ["person_id = ?"], [my_pid]
                        pid = parse_id(query.get("projectId", [None])[0])
                        if pid:
                            conds.append("project_id = ?"); params.append(pid)
                        where, order_by = " AND ".join(conds), "work_date DESC"
                    else:
                        list_eid = parse_id(query.get("enterpriseId", [None])[0]) or parse_id(user.get("enterpriseId")) or 0
                        where, params, order_by = build_list_query(entity, query, eid=list_eid)
                    result = api.list_records(
                        table,
                        page=query.get("page", [1])[0],
                        size=query.get("size", [10])[0],
                        where=where, params=params, order_by=order_by,
                    )
                    if entity == "workhour":
                        # 工时审核页顶部统计：与列表同一筛选、不受分页影响
                        conn = get_conn()
                        try:
                            base = f"FROM {table} WHERE is_deleted = 0"
                            if where:
                                base += " AND " + where
                            srow = conn.execute(
                                "SELECT COUNT(*) AS total, "
                                "COALESCE(SUM(CASE WHEN status = '已审核' THEN 1 ELSE 0 END), 0) AS audited "
                                + base, params,
                            ).fetchone()
                            result["stats"] = {
                                "total": srow["total"] or 0,
                                "audited": srow["audited"] or 0,
                                "pending": (srow["total"] or 0) - (srow["audited"] or 0),
                            }
                        finally:
                            conn.close()
                    if entity in ("project", "achievement"):
                        api.attach_link_ids(result["records"], entity)
                    if entity == "expense":
                        # 合并主单补充研发分摊口径（含生产经营分摊时，研发金额/可加计不含非研发部分）
                        api.expense_alloc_summary(result["records"])
                    return api.ok(result)
                if len(parts) == 3 and parts[2].isdigit() and method == "GET":
                    if entity == "project":
                        rec = api.project_detail(int(parts[2]))
                    elif entity == "achievement":
                        rec = api.achievement_detail(int(parts[2]))
                    elif entity == "expense":
                        rec = api.expense_detail(int(parts[2]))
                    else:
                        rec = api.get_record(table, int(parts[2]))
                    if entity == "workhour" and my_pid is not None:
                        if not rec or rec.get("personId") != my_pid:
                            return api.err("无权限查看该工时记录", 403)
                        return api.ok(rec)
                    return api.ok(rec) if rec else api.err("记录不存在", 404)
                if len(parts) == 2 and method == "POST":
                    # 项目：参与人员 / 分组附件需 JSON 序列化
                    if entity == "project":
                        return api.create_project(body)
                    if entity == "achievement":
                        return api.create_achievement(body)
                    if entity == "commissioned":
                        return api.create_commissioned(body)
                    # 新增人员（研发/辅助）：同步开通登录权限，按类型走不同校验
                    if entity == "person":
                        return api.create_person_with_account(user, body)
                    if entity == "workhour":
                        if my_pid is not None:
                            body = dict(body or {})
                            body["personId"] = my_pid  # 强制绑定本人，防越权代填
                        if not _is_rd_person(parse_id((body or {}).get("personId"))):
                            return api.err("工时只能归属研发人员，辅助人员不可填报", 403)
                        eid = parse_id((body or {}).get("enterpriseId")) or parse_id(user.get("enterpriseId")) or 0
                        try:
                            rid = api.create_workhour(body, enterprise_id=eid)
                        except ValueError as e:
                            return api.err(str(e))
                        return api.ok(rid, "创建成功")
                    if entity == "expense":
                        eid = parse_id((body or {}).get("enterpriseId")) or parse_id(user.get("enterpriseId")) or 0
                        return api.create_expense(body, enterprise_id=eid)
                    rid = api.create_record(table, body)
                    return api.ok(rid, "创建成功")
                if len(parts) == 2 and method == "PUT":
                    if entity == "project":
                        return api.update_project(body)
                    if entity == "achievement":
                        return api.update_achievement(body)
                    if entity == "commissioned":
                        return api.update_commissioned(body)
                    if entity == "person":
                        return api.update_person(user, body)
                    if entity == "workhour":
                        rid = (body or {}).get("id")
                        rec = api.get_record(table, rid) if rid else None
                        if my_pid is not None:
                            if not rec or rec.get("personId") != my_pid:
                                return api.err("无权限修改该工时记录", 403)
                            body = dict(body or {})
                            body["personId"] = my_pid  # 防止把记录改挂到他人名下
                        target_pid = (body or {}).get("personId") or (rec or {}).get("personId")
                        if not _is_rd_person(parse_id(target_pid)):
                            return api.err("工时只能归属研发人员，辅助人员不可填报", 403)
                        try:
                            api.update_workhour(body)
                        except ValueError as e:
                            return api.err(str(e))
                        return api.ok(None, "更新成功")
                    if entity == "expense":
                        return api.update_expense(body)
                    api.update_record(table, body)
                    return api.ok(None, "更新成功")
                if len(parts) == 3 and parts[2].isdigit() and method == "DELETE":
                    # 删除项目：软删除并清理不再引用的分组附件
                    if entity == "project":
                        return api.delete_project(int(parts[2]))
                    if entity == "achievement":
                        return api.delete_achievement(int(parts[2]))
                    if entity == "commissioned":
                        return api.delete_commissioned(int(parts[2]))
                    # 删除研发人员：联动软删除其登录账号，避免僵尸账号
                    if entity == "person":
                        return api.delete_person(user, int(parts[2]))
                    if entity == "workhour":
                        rec = api.get_record(table, int(parts[2]))
                        if my_pid is not None and (not rec or rec.get("personId") != my_pid):
                            return api.err("无权限删除该工时记录", 403)
                        if rec:
                            lock_err = api.ensure_not_locked(rec.get("personId"), rec.get("period"))
                            if lock_err:
                                return api.err(lock_err)
                    if entity == "expense":
                        # 归集单删除联动其分摊子记录，避免遗留孤儿费用
                        return api.delete_expense_with_children(int(parts[2]))
                    api.delete_record(table, int(parts[2]))
                    return api.ok(None, "删除成功")
            except ValueError as e:
                return api.err(str(e))
            except Exception as e:
                return api.err("系统异常: " + str(e))

        return {"code": 404, "message": "接口不存在", "data": None}

    # ---------- 请求入口 ----------
    def _dispatch(self, method):
        parsed = urlparse(self.path)
        path = parsed.path
        query = parse_qs(parsed.query)
        try:
            if path.startswith("/api/"):
                result = self._handle_api(method, path, query)
                status = 200
                if isinstance(result, dict) and result.get("code") == 401:
                    status = 401
                self._send(status, result)
            elif path.startswith("/files/") and method == "GET":
                rel = path[len("/files/"):]
                full = os.path.join(UPLOAD_DIR, os.path.normpath(rel).replace("\\", "/"))
                if os.path.isfile(full):
                    with open(full, "rb") as f:
                        self._send(200, f.read(), "application/octet-stream")
                else:
                    self._send(404, {"code": 404, "message": "not found"})
            elif method == "GET":
                self._serve_static(path)
            else:
                self._send(404, {"code": 404, "message": "not found"})
        except BrokenPipeError:
            pass
        except Exception as e:
            try:
                self._send(500, {"code": 500, "message": "系统异常: " + str(e), "data": None})
            except Exception:
                pass

    def do_GET(self):
        self._dispatch("GET")

    def do_POST(self):
        self._dispatch("POST")

    def do_PUT(self):
        self._dispatch("PUT")

    def do_DELETE(self):
        self._dispatch("DELETE")

    def do_OPTIONS(self):
        self._send(204, b"")


def find_free_port(start):
    for p in range(start, start + 20):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            if s.connect_ex(("127.0.0.1", p)) != 0:
                return p
    return start


def open_browser_later(port):
    def _open():
        # 服务器构造时已 bind+listen，无需等待 1 秒，浏览器可更快打开
        time.sleep(0.2)
        try:
            webbrowser.open(f"http://localhost:{port}")
        except Exception:
            pass
    threading.Thread(target=_open, daemon=True).start()


def main():
    init_db()
    port = find_free_port(PORT)
    if port != PORT:
        print(f"[提示] 端口 {PORT} 被占用，已改用 {port}")
    server = ThreadingHTTPServer(("0.0.0.0", port), Handler)
    url = f"http://localhost:{port}"
    print("=" * 50)
    print("  研费通 - 研发费用归集与加计扣除管理系统")
    print(f"  服务已启动: {url}")
    print("  默认账号: admin / admin123")
    print("  按 Ctrl+C 停止服务")
    print("=" * 50)
    open_browser_later(port)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止。")
        server.shutdown()


if __name__ == "__main__":
    main()
