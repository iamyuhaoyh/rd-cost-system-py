// 统一的 HTTP 请求封装：Bearer Token 认证、参数序列化、错误处理。
const TOKEN_KEY = 'rd_token';
const USER_KEY = 'rd_user';

export function getToken() {
  return localStorage.getItem(TOKEN_KEY) || '';
}
export function setToken(t) {
  localStorage.setItem(TOKEN_KEY, t || '');
}
export function clearAuth() {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
}
export function getUser() {
  try { return JSON.parse(localStorage.getItem(USER_KEY) || 'null'); }
  catch (e) { return null; }
}
export function setUser(u) {
  localStorage.setItem(USER_KEY, JSON.stringify(u || null));
}

// ---------- 角色权限（前端版，与后端权限矩阵一致） ----------
// 模块 -> 拥有修改权的角色。查看权已由菜单与路由守卫控制，此处仅用于页面内
// 表单只读 / 按钮禁用的双态展示。
const PERM_MODIFY = {
  project: ['admin', 'rd_admin'],
  person: ['admin', 'rd_admin'],
  achievement: ['admin', 'rd_admin'],
  workhour: ['admin', 'rd_admin', 'user'],
  timesheet: ['admin', 'rd_admin'],
  salary: ['admin', 'finance'],
  institution: ['admin', 'rd_admin'],
  org: ['admin', 'rd_admin'],
  enterprise: ['admin'],
  expense: ['admin', 'finance'],
  commissioned: ['admin', 'finance'],
  asset: ['admin', 'finance'],
  report: ['admin', 'finance'],
  policy: ['admin', 'finance'],
  user: ['admin'],
  dict: ['admin'],
  config: ['admin'],
};

export function getRole() {
  const u = getUser();
  return (u && u.role) || 'user';
}

// 后端实时权限矩阵（由路由守卫在页面渲染前注入）。管理员调整权限配置后，
// 前端按钮态与后端校验保持一致；接口不可用或尚未加载时回退内置权限表。
let runtimePermissions = null;

export function setPermissions(data) {
  runtimePermissions = (data && data.permissions) || null;
  // 角色同样以数据库中的实时值为准，避免 token 快照过期导致菜单显示不一致
  if (data && data.role) {
    const u = getUser();
    if (u && u.role !== data.role) setUser({ ...u, role: data.role });
  }
}

// 当前登录人是否对指定模块拥有修改权
export function canModify(module) {
  if (runtimePermissions && Object.prototype.hasOwnProperty.call(runtimePermissions, module)) {
    return !!runtimePermissions[module].canModify;
  }
  return PERM_MODIFY[module] ? PERM_MODIFY[module].includes(getRole()) : false;
}

async function request(method, url, options) {
  options = options || {};
  const { data, params } = options;
  let full = url;
  if (params) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') qs.append(k, v);
    }
    const s = qs.toString();
    if (s) full += (url.includes('?') ? '&' : '?') + s;
  }
  const headers = {};
  const token = getToken();
  if (token) headers['Authorization'] = 'Bearer ' + token;
  let body;
  if (data !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(data);
  }
  const res = await fetch(full, { method, headers, body });
  let payload;
  try {
    payload = await res.json();
  } catch (e) {
    payload = { code: res.status, message: '响应解析失败' };
  }
  if (res.status === 401 || payload.code === 401) {
    clearAuth();
    if (!location.hash.startsWith('#/login')) location.hash = '#/login';
    throw new Error(payload.message || '登录已过期，请重新登录');
  }
  if (payload.code !== 200) {
    throw new Error(payload.message || '请求失败');
  }
  return payload.data;
}

export const http = {
  get: (url, params) => request('GET', url, { params }),
  post: (url, data) => request('POST', url, { data }),
  put: (url, data) => request('PUT', url, { data }),
  del: (url) => request('DELETE', url, {}),
};
