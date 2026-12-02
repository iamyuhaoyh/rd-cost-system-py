# -*- coding: utf-8 -*-
# Copyright (c) 2026 于浩 <yuhao@chiguo.com.cn>
# SPDX-License-Identifier: MIT
"""认证工具：密码哈希（加盐 SHA-256）与 token（HMAC 签名），全部使用 Python 标准库。"""
import base64
import hashlib
import hmac
import json
import os
import time

SECRET = os.environ.get("RDCOST_SECRET", "rd-cost-system-secret-key-change-in-production")
TOKEN_TTL_SECONDS = int(os.environ.get("RDCOST_TOKEN_TTL", str(12 * 3600)))


def hash_password(password: str) -> str:
    """加盐 SHA-256，格式 salt$hash。"""
    salt = os.urandom(16).hex()
    digest = hashlib.sha256((salt + password).encode("utf-8")).hexdigest()
    return salt + "$" + digest


def verify_password(password: str, stored: str) -> bool:
    if not stored or "$" not in stored:
        return False
    salt, _ = stored.split("$", 1)
    digest = hashlib.sha256((salt + password).encode("utf-8")).hexdigest()
    return hmac.compare_digest(digest, stored.split("$", 1)[1])


def _sign(payload: str) -> str:
    return hmac.new(SECRET.encode("utf-8"), payload.encode("utf-8"), hashlib.sha256).hexdigest()


def make_token(user_id: int, username: str, enterprise_id=None) -> str:
    """生成 token：base64(json).signature，含过期时间。"""
    payload = json.dumps(
        {
            "userId": user_id,
            "username": username,
            "enterpriseId": enterprise_id,
            "exp": int(time.time()) + TOKEN_TTL_SECONDS,
        },
        ensure_ascii=False,
    )
    b64 = base64.urlsafe_b64encode(payload.encode("utf-8")).decode("ascii").rstrip("=")
    return b64 + "." + _sign(b64)


def verify_token(token: str):
    """校验 token，成功返回 payload dict，失败返回 None。"""
    if not token or "." not in token:
        return None
    b64, sig = token.rsplit(".", 1)
    if not hmac.compare_digest(_sign(b64), sig):
        return None
    try:
        padding = "=" * (-len(b64) % 4)
        payload = json.loads(base64.urlsafe_b64decode(b64 + padding).decode("utf-8"))
    except Exception:
        return None
    if payload.get("exp", 0) < time.time():
        return None
    return payload
