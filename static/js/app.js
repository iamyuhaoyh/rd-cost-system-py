// 研费通主应用：Vue3（含编译器，免构建）+ Vue Router + Element Plus
// 所有依赖以全局变量方式加载（见 index.html），本文件为 ES module 入口。
import { http, getToken, setToken, clearAuth, getUser, setUser, setPermissions } from '/js/api.js';

const { createApp, ref, reactive, computed, onMounted, onBeforeUnmount, nextTick, watch, h } = Vue;
const { createRouter, createWebHashHistory, useRoute, useRouter } = VueRouter;

// ---------- 登录 / 注册页 ----------

// 角色权限（前端版，与后端权限矩阵一致）：菜单项 roles 决定可见性
const ALL_ROLES = ['admin', 'finance', 'rd_admin', 'user'];
const RD_ROLES = ['admin', 'rd_admin'];                    // 研发域：管理员 + 研发管理员
const FIN_ROLES = ['admin', 'finance', 'rd_admin'];        // 费用域：管理员 + 财务 + 研发管理员（只读）
const VIEW_ROLES = ['admin', 'finance', 'rd_admin', 'user']; // 全员可读：看板/工时/报表/政策

const LoginPage = {
  setup() {
    const router = useRouter();
    const mode = ref('login'); // 'login' | 'register'
    const loading = ref(false);
    const form = reactive({ username: '', password: '', enterpriseName: '' });

    async function submit() {
      if (!form.username || !form.password) {
        ElementPlus.ElMessage.warning('请输入用户名和密码');
        return;
      }
      loading.value = true;
      try {
        let data;
        if (mode.value === 'login') {
          data = await http.post('/api/auth/login', { username: form.username, password: form.password });
          setToken(data.token);
          setUser({ userId: data.userId, username: data.username, enterpriseId: data.enterpriseId, role: data.role });
          ElementPlus.ElMessage.success('登录成功');
          router.push('/desk');
        } else {
          data = await http.post('/api/auth/register', {
            username: form.username,
            password: form.password,
            enterpriseName: form.enterpriseName || undefined,
          });
          ElementPlus.ElMessage.success('注册成功，请登录');
          mode.value = 'login';
          form.password = '';
        }
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '操作失败');
      } finally {
        loading.value = false;
      }
    }

    return { mode, loading, form, submit };
  },
  template: `
  <div class="login-wrap">
    <el-card class="login-card" shadow="always">
      <div class="login-title"><span class="login-brand-mark">研</span>研费通</div>
      <div class="login-subtitle">研发费用归集与加计扣除管理系统</div>
      <el-form @submit.prevent="submit" label-position="top">
        <el-form-item label="用户名">
          <el-input v-model="form.username" placeholder="请输入用户名" :disabled="loading" />
        </el-form-item>
        <el-form-item label="密码">
          <el-input v-model="form.password" type="password" show-password
                    placeholder="请输入密码" :disabled="loading" @keyup.enter="submit" />
        </el-form-item>
        <el-form-item v-if="mode === 'register'" label="企业名称（选填）">
          <el-input v-model="form.enterpriseName" placeholder="注册后自动创建企业" :disabled="loading" />
        </el-form-item>
        <el-button type="primary" class="login-btn" :loading="loading" @click="submit">
          {{ mode === 'login' ? '登 录' : '注 册' }}
        </el-button>
        <div class="login-switch">
          {{ mode === 'login' ? '还没有账号？' : '已有账号？' }}
          <el-link type="primary" :underline="false" @click="mode = mode === 'login' ? 'register' : 'login'">
            {{ mode === 'login' ? '立即注册' : '去登录' }}
          </el-link>
        </div>
        <div class="login-hint">默认账号：admin / admin123</div>
      </el-form>
    </el-card>
  </div>
  `,
};

// ---------- 主布局：侧边菜单 + 顶栏 + 内容区 ----------
// 分组可折叠为二级菜单；子菜单顺序可拖拽调整并持久化到 localStorage。
const menuGroups = [
  {
    title: '总览', icon: 'Odometer',
    items: [
      // 我的桌面：与登录人相关的工作台（待办、消息、我的项目），首次登录默认进入
      { index: '/desk', label: '我的桌面', icon: 'HomeFilled', roles: ALL_ROLES },
      { index: '/dashboard', label: '统计看板', icon: 'DataLine', roles: ALL_ROLES },
      { index: '/policy', label: '政策问答', icon: 'ChatDotRound', roles: ALL_ROLES },
    ],
  },
  {
    title: '研发管理', icon: 'Cpu',
    items: [
      { index: '/project', label: '项目管理', icon: 'Folder', roles: RD_ROLES },
      { index: '/person', label: '人员管理', icon: 'User', roles: RD_ROLES },
      { index: '/achievement', label: '成果管理', icon: 'Trophy', roles: RD_ROLES },
      { index: '/commissioned', label: '委外管理', icon: 'Connection', roles: FIN_ROLES },
      { index: '/workhour-manage', label: '工时管理', icon: 'Clock', roles: VIEW_ROLES },
    ],
  },
  {
    title: '费用归集', icon: 'Wallet',
    // 按费用类型拆分为并列入口，与「研发人工费」同级；顺序即用户约定的展示顺序
    items: [
      { index: '/expense-outsource', label: '委外费用', icon: 'Connection', roles: FIN_ROLES },
      { index: '/salary-manage', label: '研发人工费', icon: 'WalletFilled', roles: FIN_ROLES },
      { index: '/expense-direct', label: '直接费用投入', icon: 'Goods', roles: FIN_ROLES },
      { index: '/expense-depreciation', label: '折旧摊销', icon: 'TrendCharts', roles: FIN_ROLES },
      { index: '/expense-design', label: '新品设计', icon: 'EditPen', roles: FIN_ROLES },
      { index: '/expense-other', label: '其他费用', icon: 'MoreFilled', roles: FIN_ROLES },
    ],
  },
  {
    // 资产管理：研发相关固定资产、研发形成的无形资产、研发产品处置统一在此维护
    title: '资产管理', icon: 'Coin',
    items: [
      { index: '/asset', label: '研发相关固定资产', icon: 'Box', roles: FIN_ROLES },
      { index: '/intangible-asset', label: '无形资产管理', icon: 'Collection', roles: FIN_ROLES },
      { index: '/rd-disposal', label: '研发产品处置管理', icon: 'Sell', roles: FIN_ROLES },
    ],
  },
  {
    title: '统计报表', icon: 'DataAnalysis',
    // 辅助账与费用报表属于报表输出，与资产台账分开
    items: [
      { index: '/auxiliary-ledger', label: '研发支出辅助账', icon: 'Document', roles: FIN_ROLES },
      { index: '/project-expense-report', label: '研发项目费用报表', icon: 'Histogram', roles: FIN_ROLES },
    ],
  },
  {
    title: '系统管理', icon: 'Setting',
    items: [
      { index: '/institution', label: '研发机构设置', icon: 'OfficeBuilding', roles: FIN_ROLES },
      { index: '/enterprise', label: '企业信息', icon: 'Briefcase', roles: FIN_ROLES },
      { index: '/users', label: '登录权限管理', icon: 'UserFilled', roles: ['admin'] },
      { index: '/roleperm', label: '角色权限配置', icon: 'Lock', roles: ['admin'] },
      { index: '/sysconfig', label: '系统参数配置', icon: 'Setting', roles: FIN_ROLES },
    ],
  },
];

const MainLayout = {
  setup() {
    const route = useRoute();
    const router = useRouter();
    const user = ref(getUser());
    const enterpriseName = ref('');

    const activeMenu = computed(() => route.path);

    // ---------- 侧边栏外观与交互状态 ----------
    // 折叠态、宽度、手风琴展开分组、浮出菜单、宽度拖拽，均持久化到 localStorage，
    // 键名按用户区分，避免不同账号互相覆盖。
    const SKIN_KEY = 'rdcost_nav_skin';
    function loadSkin() {
      try { return JSON.parse(localStorage.getItem(SKIN_KEY) || '{}') || {}; }
      catch (e) { return {}; }
    }
    function saveSkin() {
      try {
        localStorage.setItem(SKIN_KEY, JSON.stringify({
          collapsed: collapsed.value,
          width: sidebarWidth.value,
          openGroups: openGroups.value.slice(),
        }));
      } catch (e) { /* 隐私模式忽略 */ }
    }
    const initialSkin = loadSkin();
    const collapsed = ref(!!initialSkin.collapsed);
    const sidebarWidth = ref(Number(initialSkin.width) >= 180 && Number(initialSkin.width) <= 360
      ? Number(initialSkin.width) : 220);
    // 手风琴：默认展开当前路由所属分组，用户可再调整；只保留一个展开分组
    const initialGroup = menuGroups.find((g) => g.items.some((it) => it.index === route.path));
    const openGroups = ref(Array.isArray(initialSkin.openGroups)
      ? initialSkin.openGroups.filter((t) => menuGroups.some((g) => g.title === t))
      : (initialGroup ? [initialGroup.title] : []));
    const flyoutGroup = ref('');           // 折叠态悬停浮出的分组标题
    let flyoutTimer = null;
    const navScroll = ref(null);           // 侧边栏滚动容器引用（滑动指示器定位基准）

    // 手风琴：点击分组标题，展开则收起、收起则只展开当前一个
    function toggleGroup(title) {
      const i = openGroups.value.indexOf(title);
      if (i >= 0) openGroups.value.splice(i, 1);
      else openGroups.value = [title];
      saveSkin();
      nextTick(updateSlider);
    }
    function isGroupOpen(title) { return openGroups.value.indexOf(title) >= 0; }

    // 折叠开关
    function toggleCollapse() {
      collapsed.value = !collapsed.value;
      flyoutGroup.value = '';
      saveSkin();
      nextTick(updateSlider);
    }

    // 浮出菜单：折叠态悬停分组图标，延迟弹出以避免误触
    function onGroupEnter(title) {
      if (!collapsed.value) return;
      clearTimeout(flyoutTimer);
      flyoutTimer = setTimeout(() => { flyoutGroup.value = title; }, 90);
    }
    function onGroupLeave() {
      clearTimeout(flyoutTimer);
      flyoutTimer = setTimeout(() => { flyoutGroup.value = ''; }, 140);
    }
    function closeFlyout() { clearTimeout(flyoutTimer); flyoutGroup.value = ''; }

    // 宽度拖拽：在侧边栏右边缘按下并拖动，范围 180–360px
    const resizing = ref(false);
    function onResizeStart(e) {
      if (collapsed.value) return;
      resizing.value = true;
      const startX = e.clientX;
      const startW = sidebarWidth.value;
      const onMove = (ev) => {
        if (!resizing.value) return;
        const w = Math.min(360, Math.max(180, startW + ev.clientX - startX));
        sidebarWidth.value = Math.round(w);
        nextTick(updateSlider);
      };
      const onUp = () => {
        resizing.value = false;
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        document.body.style.userSelect = '';
        saveSkin();
        nextTick(updateSlider);
      };
      document.body.style.userSelect = 'none';
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
      e.preventDefault();
    }

    // 滑动式选中指示器：根据当前激活项在滚动容器中的位置平滑移动紫色高亮块。
    // 每次路由、折叠、手风琴、宽度变化后重新测算，动画交给 CSS transition。
    const sliderStyle = ref({ opacity: 0, transform: 'translateY(0px)', height: '0px' });
    function updateSlider() {
      const box = navScroll.value;
      if (!box) return;
      if (collapsed.value) { sliderStyle.value = { ...sliderStyle.value, opacity: 0 }; return; }
      const active = box.querySelector('.nav-item.is-active');
      if (!active) { sliderStyle.value = { ...sliderStyle.value, opacity: 0 }; return; }
      // 用视口坐标差 + 滚动偏移计算相对滚动容器的位置：
      // 子项处于 position:relative 的分组内，offsetTop 是相对分组的，不能直接用作滑块位移。
      const top = active.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
      const height = active.offsetHeight;
      sliderStyle.value = {
        opacity: 1,
        transform: `translateY(${top}px)`,
        height: height + 'px',
      };
    }
    onBeforeUnmount(() => {
      clearTimeout(flyoutTimer);
      if (unreadTimer) clearInterval(unreadTimer);
    });

    // ---------- 子菜单拖拽排序：持久化到 localStorage ----------
    // v2：费用归集拆分为多个并列入口后需要应用新的默认顺序，旧版本自定义顺序不再沿用
    // v3：新增一级分组「统计报表」（研发相关固定资产、研发支出辅助账移入），
    //     旧版本存的「费用归集」子项顺序会把这两项带回原分组，故再升版本
    // v4：新增一级分组「资产管理」并把研发相关固定资产移入，旧顺序会把该项带回统计报表，
    //     故再升版本，让新默认结构对所有账号立即生效
    const ORDER_KEY = 'rdcost_menu_order_v4';

    function loadMenuOrder() {
      try {
        const raw = localStorage.getItem(ORDER_KEY);
        return raw ? JSON.parse(raw) : {};
      } catch (e) {
        return {};
      }
    }

    function saveMenuOrder() {
      const order = {};
      for (const g of menuGroups) {
        order[g.title] = g.items.map((it) => it.index);
      }
      try {
        localStorage.setItem(ORDER_KEY, JSON.stringify(order));
      } catch (e) {
        // 存储失败（隐私模式等）不影响使用
      }
    }

    // 响应式分组数组，应用本地存储的排序（过滤无效项，缺失项追加到末尾）
    const groups = reactive(menuGroups);
    const stored = loadMenuOrder();
    for (const g of groups) {
      const idxs = stored[g.title];
      if (Array.isArray(idxs)) {
        // 以用户保存的顺序为骨架；新增菜单项（存储里没有的）按其在原始定义中的
        // 相对位置插入到前驱之后，而不是简单追加到末尾，保证「成果管理」仍在人员管理之后。
        const original = g.items.slice();
        const valid = idxs.filter((x) => original.some((it) => it.index === x));
        const result = valid.map((x) => original.find((it) => it.index === x));
        const rest = original.filter((it) => !valid.includes(it.index));
        for (const item of rest) {
          const origIdx = original.findIndex((it) => it.index === item.index);
          let anchor = -1;
          for (let j = origIdx - 1; j >= 0; j--) {
            const k = result.findIndex((r) => r.index === original[j].index);
            if (k >= 0) { anchor = k; break; }
          }
          result.splice(anchor + 1, 0, item);
        }
        g.items = result;
      }
    }
    // 应用用户保存的分组顺序（分组整体拖拽排序）
    applyGroupOrder();

    // 按当前登录人角色过滤菜单：无可见项的分组整组隐藏
    const visibleGroups = computed(() => {
      const role = (user.value && user.value.role) || 'user';
      return groups
        .map((g) => ({ ...g, items: g.items.filter((it) => (it.roles || ALL_ROLES).includes(role)) }))
        .filter((g) => g.items.length > 0);
    });

    // 拖拽状态：dragState 记录拖拽源，overKey 记录当前悬停目标用于高亮
    const dragState = ref(null);
    const overKey = ref('');

    // 按标题取回原始分组对象（可见菜单是计算副本，拖拽需作用于原始 groups 才能持久化）
    function sourceGroup(title) {
      return groups.find((g) => g.title === title);
    }

    function onDragStart(g, idx, e) {
      dragState.value = { group: g.title, idx };
      overKey.value = '';
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', g.items[idx].index);
      }
    }

    function onDragOver(g, idx, e) {
      // 仅同组内允许放置
      if (dragState.value && dragState.value.group === g.title) {
        e.preventDefault();
        overKey.value = g.title + '#' + idx;
      }
    }

    function onDrop(g, idx, e) {
      e.preventDefault();
      const src = dragState.value;
      overKey.value = '';
      dragState.value = null;
      if (!src || src.group !== g.title || src.idx === idx) return;
      const group = sourceGroup(g.title);
      const items = [...group.items];
      const [moved] = items.splice(src.idx, 1);
      items.splice(idx, 0, moved);
      group.items = items;
      saveMenuOrder();
      ElementPlus.ElMessage.success('菜单顺序已调整并保存');
    }

    function onDragEnd() {
      dragState.value = null;
      overKey.value = '';
    }

    // 分组拖拽排序：整组（含其子项）重排，持久化标题顺序
    const groupDrag = ref(null);
    const groupOver = ref('');
    // v2：新增一级分组「统计报表」后旧的分组顺序里没有该分组，会被追加到最末，
    // 故升版本让新默认顺序（统计报表在系统管理之前）生效
    // v3：新增一级分组「资产管理」（位于统计报表之前）后需让新默认分组顺序生效
    const GROUP_ORDER_KEY = 'rdcost_group_order_v3';
    function applyGroupOrder() {
      try {
        const order = JSON.parse(localStorage.getItem(GROUP_ORDER_KEY) || '[]');
        if (!Array.isArray(order) || !order.length) return;
        const map = {};
        groups.forEach((g) => { map[g.title] = g; });
        const sorted = order.map((t) => map[t]).filter(Boolean);
        groups.forEach((g) => { if (sorted.indexOf(g) < 0) sorted.push(g); });
        sorted.forEach((g) => groups.splice(groups.indexOf(g), 1));
        groups.splice(0, groups.length, ...sorted);
      } catch (e) { /* 存储异常时保持原顺序 */ }
    }
    function onGroupDragStart(title, e) {
      groupDrag.value = title;
      groupOver.value = '';
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', 'group:' + title);
      }
    }
    function onGroupDragOver(title, e) {
      if (groupDrag.value && groupDrag.value !== title) {
        e.preventDefault();
        groupOver.value = title;
      }
    }
    function onGroupDrop(title, e) {
      e.preventDefault();
      const src = groupDrag.value;
      groupOver.value = '';
      groupDrag.value = null;
      if (!src || src === title) return;
      const from = groups.findIndex((g) => g.title === src);
      const to = groups.findIndex((g) => g.title === title);
      if (from < 0 || to < 0) return;
      const [moved] = groups.splice(from, 1);
      groups.splice(to, 0, moved);
      try { localStorage.setItem(GROUP_ORDER_KEY, JSON.stringify(groups.map((g) => g.title))); }
      catch (err) { /* ignore */ }
      ElementPlus.ElMessage.success('分组顺序已调整并保存');
      nextTick(updateSlider);
    }
    function onGroupDragEnd() { groupDrag.value = null; groupOver.value = ''; }

    async function loadEnterpriseName() {
      try {
        const ent = await http.get('/api/enterprise/current');
        enterpriseName.value = ent.name || '';
      } catch (e) {
        enterpriseName.value = '';
      }
    }

    // 顶栏用户信息：角色中文名与头像首字（纯展示，不参与权限判断）
    const roleLabel = computed(() => {
      const labels = { admin: '系统管理员', finance: '财务人员', rd_admin: '研发管理员', user: '普通用户' };
      return labels[user.value && user.value.role] || '用户';
    });
    const userInitial = computed(() => {
      const name = user.value && user.value.username ? user.value.username : '用';
      return name.slice(0, 1).toUpperCase();
    });

    // 顶栏消息角标：未读消息数（与「我的桌面-信息沟通」同一口径），
    // 进入任意页面即刷新，并每 60 秒轮询一次，避免必须手动刷新才看到新消息。
    const unreadCount = ref(0);
    let unreadTimer = null;
    async function loadUnread() {
      if (!getToken()) return;
      try {
        const data = await http.get('/api/message/unread');
        unreadCount.value = (data && data.unread) || 0;
      } catch (e) {
        // 接口异常时静默，不打断主流程
      }
    }
    function goDesk() { router.push('/desk'); }
    function onUserCommand(command) {
      if (command === 'logout') logout();
      else if (command === 'uname') openUname();
      else if (command === 'pwd') openPwd();
      else if (command === 'desk') router.push('/desk');
    }

    // ---------- 顶栏自助：修改用户名 / 修改密码 ----------
    const unameDialogVisible = ref(false);
    const pwdDialogVisible = ref(false);
    const unameSaving = ref(false);
    const pwdSaving = ref(false);
    const unameForm = reactive({ username: '', oldPassword: '' });
    const pwdForm = reactive({ oldPassword: '', newPassword: '' });

    function openUname() {
      Object.assign(unameForm, { username: (user.value && user.value.username) || '', oldPassword: '' });
      unameDialogVisible.value = true;
    }

    function openPwd() {
      Object.assign(pwdForm, { oldPassword: '', newPassword: '' });
      pwdDialogVisible.value = true;
    }

    async function saveUname() {
      if (!unameForm.username.trim()) {
        ElementPlus.ElMessage.warning('请输入新用户名');
        return;
      }
      unameSaving.value = true;
      try {
        await http.put('/api/user', {
          id: user.value.userId,
          username: unameForm.username.trim(),
          oldPassword: unameForm.oldPassword,
        });
        // 同步更新本地用户信息与顶栏显示
        const updated = { ...user.value, username: unameForm.username.trim() };
        setUser(updated);
        user.value = updated;
        ElementPlus.ElMessage.success('用户名修改成功');
        unameDialogVisible.value = false;
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '修改失败');
      } finally {
        unameSaving.value = false;
      }
    }

    async function savePwd() {
      if (!pwdForm.newPassword) {
        ElementPlus.ElMessage.warning('请输入新密码');
        return;
      }
      pwdSaving.value = true;
      try {
        await http.put('/api/user/password', {
          id: user.value.userId,
          oldPassword: pwdForm.oldPassword,
          newPassword: pwdForm.newPassword,
        });
        ElementPlus.ElMessage.success('密码修改成功，请使用新密码重新登录');
        pwdDialogVisible.value = false;
        clearAuth();
        router.push('/login');
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '修改失败');
      } finally {
        pwdSaving.value = false;
      }
    }

    function handleMenuSelect(index) {
      router.push(index);
    }

    function logout() {
      clearAuth();
      router.push('/login');
    }

    onMounted(() => {
      user.value = getUser();
      if (getToken()) {
        loadEnterpriseName();
        loadUnread();
        unreadTimer = setInterval(loadUnread, 60000);
      }
      closeFlyout();
      nextTick(updateSlider);
      window.addEventListener('resize', updateSlider);
    });

    // 路由变化时若已登录，刷新企业名与用户信息（首次进入企业相关页）
    watch(() => route.path, (p) => {
      if (getToken() && p !== '/login') {
        user.value = getUser();
        loadEnterpriseName();
        loadUnread();
        // 当前页所在分组自动展开（手风琴），保证激活项可见、指示器可定位
        const g = groups.find((x) => x.items.some((it) => it.index === p));
        if (g && !isGroupOpen(g.title)) openGroups.value = [g.title];
      }
      closeFlyout();
      nextTick(updateSlider);
    });

    return { visibleGroups, activeMenu, handleMenuSelect, logout, user, enterpriseName,
             roleLabel, userInitial, unreadCount, goDesk, onUserCommand,
             collapsed, sidebarWidth, openGroups, flyoutGroup, resizing, navScroll,
             toggleCollapse, toggleGroup, isGroupOpen, onGroupEnter, onGroupLeave, closeFlyout,
             onResizeStart, sliderStyle, updateSlider, saveSkin,
             dragState, overKey, onDragStart, onDragOver, onDrop, onDragEnd,
             groupDrag, groupOver, onGroupDragStart, onGroupDragOver, onGroupDrop, onGroupDragEnd,
             unameDialogVisible, pwdDialogVisible, unameSaving, pwdSaving,
             unameForm, pwdForm, openUname, openPwd, saveUname, savePwd };
  },
  template: `
  <el-container class="app-layout" :class="{ 'nav-is-collapsed': collapsed, 'nav-is-resizing': resizing }">
    <el-aside class="app-aside" :style="{ width: (collapsed ? 64 : sidebarWidth) + 'px' }">
      <div class="app-logo" :title="collapsed ? '研费通' : ''">
        <span class="app-logo-mark">研</span>
        <span class="app-logo-text" v-show="!collapsed">研费通</span>
      </div>
      <button class="nav-collapse-btn" :title="collapsed ? '展开侧边栏' : '折叠侧边栏'"
              @click="toggleCollapse">
        <el-icon><component :is="collapsed ? 'Expand' : 'Fold'" /></el-icon>
      </button>

      <div class="nav-scroll" ref="navScroll" @mouseleave="closeFlyout">
        <!-- 滑动式选中指示器：紫色渐变高亮块，随激活项平移 -->
        <div class="nav-slider" :style="sliderStyle"></div>

        <div v-for="g in visibleGroups" :key="g.title" class="nav-group"
             :class="{ 'group-drag-over': groupOver === g.title, 'group-dragging': groupDrag === g.title }"
             draggable="true"
             @dragstart="onGroupDragStart(g.title, $event)"
             @dragover="onGroupDragOver(g.title, $event)"
             @drop="onGroupDrop(g.title, $event)"
             @dragend="onGroupDragEnd"
             @mouseenter="onGroupEnter(g.title)"
             @mouseleave="onGroupLeave">

          <!-- 分组标题：手风琴开关（展开态） -->
          <button class="nav-group-title" v-show="!collapsed" @click="toggleGroup(g.title)">
            <span class="nav-group-icon"><el-icon><component :is="g.icon" /></el-icon></span>
            <span class="nav-group-text">{{ g.title }}</span>
            <el-icon class="nav-group-caret" :class="{ open: isGroupOpen(g.title) }"><ArrowDown /></el-icon>
          </button>

          <!-- 折叠态分组图标：悬停浮出子菜单 -->
          <button class="nav-group-mini" v-show="collapsed" :title="g.title"
                  @click="toggleCollapse">
            <el-icon><component :is="g.icon" /></el-icon>
          </button>

          <!-- 手风琴内容区 -->
          <div class="nav-items" v-show="!collapsed && isGroupOpen(g.title)">
            <div v-for="(it, idx) in g.items" :key="it.index" class="nav-item"
                 :class="{ 'is-active': activeMenu === it.index,
                           'menu-drag-over': overKey === g.title + '#' + idx }"
                 draggable="true"
                 @click="handleMenuSelect(it.index)"
                 @dragstart="onDragStart(g, idx, $event)"
                 @dragover="onDragOver(g, idx, $event)"
                 @drop="onDrop(g, idx, $event)"
                 @dragend="onDragEnd">
              <span class="nav-item-dot"></span>
              <el-icon class="nav-item-icon"><component :is="it.icon" /></el-icon>
              <span class="nav-item-text">{{ it.label }}</span>
              <el-icon class="nav-item-drag"><Rank /></el-icon>
            </div>
          </div>

          <!-- 折叠态浮出子菜单（绝对定位到侧边栏右侧） -->
          <div class="nav-flyout" v-if="collapsed && flyoutGroup === g.title">
            <div class="nav-flyout-title">{{ g.title }}</div>
            <div class="nav-flyout-item" v-for="it in g.items" :key="it.index"
                 :class="{ 'is-active': activeMenu === it.index }"
                 @click="handleMenuSelect(it.index)">
              <el-icon><component :is="it.icon" /></el-icon>
              <span>{{ it.label }}</span>
            </div>
          </div>
        </div>
      </div>

      <!-- 宽度拖拽手柄 -->
      <div class="nav-resizer" v-show="!collapsed" title="拖动调整侧边栏宽度"
           @mousedown="onResizeStart"><span></span></div>
    </el-aside>
    <el-container>
      <el-header class="app-header">
        <div class="header-left">
          <span class="header-eyebrow">当前企业</span>
          <span class="header-divider"></span>
          <span class="header-enterprise" v-if="enterpriseName">{{ enterpriseName }}</span>
          <span class="header-enterprise header-enterprise-empty" v-else>未设置企业名称</span>
        </div>
        <div class="header-right">
          <button class="header-msg-btn" title="未读消息（我的桌面）" @click="goDesk">
            <el-badge :value="unreadCount" :max="99" :hidden="unreadCount === 0">
              <el-icon><Bell /></el-icon>
            </el-badge>
          </button>
          <el-dropdown @command="onUserCommand">
            <span class="header-user">
              <span class="user-avatar">{{ userInitial }}</span>
              <span class="user-meta">
                <b>{{ user && user.username ? user.username : '用户' }}</b>
                <small>{{ roleLabel }}</small>
              </span>
              <el-icon class="user-caret"><ArrowDown /></el-icon>
            </span>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item command="desk">我的桌面</el-dropdown-item>
                <el-dropdown-item command="uname" divided>修改用户名</el-dropdown-item>
                <el-dropdown-item command="pwd">修改密码</el-dropdown-item>
                <el-dropdown-item command="logout" divided>退出登录</el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
        </div>
      </el-header>
      <el-main class="app-main">
        <router-view />
      </el-main>
    </el-container>
  </el-container>

  <!-- 修改用户名（需验证原密码） -->
  <el-dialog v-model="unameDialogVisible" title="修改用户名" width="440px">
    <el-form :model="unameForm" label-width="90px">
      <el-form-item label="新用户名">
        <el-input v-model="unameForm.username" placeholder="请输入新用户名" />
      </el-form-item>
      <el-form-item label="原密码">
        <el-input v-model="unameForm.oldPassword" type="password" show-password
                  placeholder="修改用户名需验证原密码" />
      </el-form-item>
    </el-form>
    <template #footer>
      <el-button @click="unameDialogVisible = false">取消</el-button>
      <el-button type="primary" :loading="unameSaving" @click="saveUname">确定</el-button>
    </template>
  </el-dialog>

  <!-- 修改密码（需验证原密码） -->
  <el-dialog v-model="pwdDialogVisible" title="修改密码" width="440px">
    <el-form :model="pwdForm" label-width="90px">
      <el-form-item label="原密码">
        <el-input v-model="pwdForm.oldPassword" type="password" show-password
                  placeholder="请输入原密码" />
      </el-form-item>
      <el-form-item label="新密码">
        <el-input v-model="pwdForm.newPassword" type="password" show-password
                  placeholder="请输入新密码" />
      </el-form-item>
    </el-form>
    <template #footer>
      <el-button @click="pwdDialogVisible = false">取消</el-button>
      <el-button type="primary" :loading="pwdSaving" @click="savePwd">确定</el-button>
    </template>
  </el-dialog>
  `,
};

// ---------- 路由表 ----------
// 页面组件从 /js/pages/ 目录 import，每页一个 ES module。
import DashboardPage from '/js/pages/dashboard.js';
import DeskPage from '/js/pages/desk.js';
import ProjectPage from '/js/pages/project.js';
import PersonPage from '/js/pages/person.js';
import AchievementPage from '/js/pages/achievement.js';
import WorkhourManagePage from '/js/pages/workhour-manage.js';
import SalaryManagePage from '/js/pages/salary-manage.js';
import SysConfigPage from '/js/pages/sysconfig.js';
import InstitutionPage from '/js/pages/institution.js';
import ExpensePage from '/js/pages/expense.js';
import AuxiliaryLedgerPage from '/js/pages/auxiliary-ledger.js';
import ProjectExpenseReportPage from '/js/pages/project-expense-report.js';
import ExpenseTemplatePage from '/js/pages/expense-template.js';
import ExpenseAccountPage from '/js/pages/expense-account.js';
import CommissionedPage from '/js/pages/commissioned.js';
import AssetPage from '/js/pages/asset.js';
import IntangibleAssetPage from '/js/pages/intangible-asset.js';
import RdDisposalPage from '/js/pages/rd-disposal.js';
import PolicyPage from '/js/pages/policy.js';
import EnterprisePage from '/js/pages/enterprise.js';
import UsersPage from '/js/pages/users.js';
import RolePermPage from '/js/pages/roleperm.js';

const routes = [
  { path: '/login', name: 'login', component: LoginPage, meta: { public: true } },
  {
    path: '/',
    component: MainLayout,
    redirect: '/desk',
    children: [
      { path: 'desk', component: DeskPage, meta: { title: '我的桌面', roles: ALL_ROLES } },
      { path: 'dashboard', component: DashboardPage, meta: { title: '统计看板', roles: ALL_ROLES } },
      { path: 'project', component: ProjectPage, meta: { title: '项目管理', roles: RD_ROLES } },
      { path: 'person', component: PersonPage, meta: { title: '人员管理', roles: RD_ROLES } },
      { path: 'achievement', component: AchievementPage, meta: { title: '成果管理', roles: RD_ROLES } },
      { path: 'workhour-manage', component: WorkhourManagePage, meta: { title: '工时管理', roles: VIEW_ROLES } },
      { path: 'institution', component: InstitutionPage, meta: { title: '研发机构设置', roles: FIN_ROLES } },
      // 费用归集按费用类型拆分为多个并列入口，共用同一组件，由 meta.expenseTypes 锁定类别
      { path: 'expense', component: ExpensePage, meta: { title: '费用归集（全部类别）', roles: FIN_ROLES } },
      { path: 'expense-outsource', component: ExpensePage, meta: { title: '委外费用', roles: FIN_ROLES, expenseTypes: ['委外研发费'], projectType: '委托研发', fixedRdForm: '委托研发' } },
      { path: 'expense-direct', component: ExpensePage, meta: { title: '直接费用投入', roles: FIN_ROLES, expenseTypes: ['直接投入费用'] } },
      { path: 'expense-depreciation', component: ExpensePage, meta: { title: '折旧摊销', roles: FIN_ROLES, expenseTypes: ['折旧费用', '无形资产摊销'] } },
      { path: 'expense-design', component: ExpensePage, meta: { title: '新品设计', roles: FIN_ROLES, expenseTypes: ['新产品设计费'] } },
      { path: 'expense-other', component: ExpensePage, meta: { title: '其他费用', roles: FIN_ROLES, expenseTypes: ['其他费用'] } },
      { path: 'auxiliary-ledger', component: AuxiliaryLedgerPage, meta: { title: '研发支出辅助账', roles: FIN_ROLES } },
      { path: 'project-expense-report', component: ProjectExpenseReportPage, meta: { title: '研发项目费用报表', roles: FIN_ROLES } },
      { path: 'salary-manage', component: SalaryManagePage, meta: { title: '研发人工费', roles: FIN_ROLES } },
      { path: 'commissioned', component: CommissionedPage, meta: { title: '委外管理', roles: FIN_ROLES } },
      { path: 'asset', component: AssetPage, meta: { title: '研发相关固定资产', roles: FIN_ROLES } },
      { path: 'intangible-asset', component: IntangibleAssetPage, meta: { title: '无形资产管理', roles: FIN_ROLES } },
      { path: 'rd-disposal', component: RdDisposalPage, meta: { title: '研发产品处置管理', roles: FIN_ROLES } },
      // 旧链接兼容：原「研发费用归集要素」已改名「研发费用附件要求」并移入系统参数配置页签
      { path: 'rd-cost-elements', redirect: { path: '/sysconfig', query: { tab: 'expenseDocs' } } },
      { path: 'expense-template', redirect: { path: '/sysconfig', query: { tab: 'expenseDocs' } } },
      { path: 'expense-account', redirect: { path: '/sysconfig', query: { tab: 'expenseAccount' } } },
      { path: 'policy', component: PolicyPage, meta: { title: '政策问答', roles: ALL_ROLES } },
      { path: 'enterprise', component: EnterprisePage, meta: { title: '企业信息', roles: FIN_ROLES } },
      { path: 'users', component: UsersPage, meta: { title: '登录权限管理', roles: ['admin'] } },
      { path: 'roleperm', component: RolePermPage, meta: { title: '角色权限配置', roles: ['admin'] } },
      { path: 'sysconfig', component: SysConfigPage, meta: { title: '系统参数配置', roles: FIN_ROLES } },
      // 旧链接兼容：原工时页面与三个系统配置页面重定向到合并页，并定位到对应页签
      { path: 'workhour', redirect: { path: '/workhour-manage', query: { tab: 'fill' } } },
      { path: 'workhour-month', redirect: { path: '/workhour-manage', query: { tab: 'month' } } },
      { path: 'workhour-list', redirect: { path: '/workhour-manage', query: { tab: 'list' } } },
      { path: 'timesheet', redirect: { path: '/workhour-manage', query: { tab: 'timesheet' } } },
      // 旧链接兼容：原薪资台账与人工费分摊重定向到合并页对应页签
      { path: 'salary', redirect: { path: '/salary-manage', query: { tab: 'ledger' } } },
      { path: 'labor-allocation', redirect: { path: '/salary-manage', query: { tab: 'allocation' } } },
      { path: 'config', redirect: { path: '/sysconfig', query: { tab: 'config' } } },
      { path: 'workcontent', redirect: { path: '/sysconfig', query: { tab: 'workcontent' } } },
      { path: 'calendar', redirect: { path: '/sysconfig', query: { tab: 'calendar' } } },
    ],
  },
];

const router = createRouter({
  history: createWebHashHistory(),
  routes,
});

// 路由守卫：未登录跳登录页；已登录访问无权限页面时拦截并重定向到有权限的首页
router.beforeEach(async (to) => {
  const token = getToken();
  if (!to.meta.public && !token) {
    return { path: '/login' };
  }
  if (to.path === '/login' && token) {
    return { path: '/desk' };
  }
  // 升级前的旧会话 localStorage 中无角色信息，从后端补全后再做权限判断
  const u = getUser();
  if (token && (!u || !u.role)) {
    try {
      const me = await http.get('/api/auth/me');
      setUser({ ...(u || {}), ...me });
    } catch (e) {
      // 补全失败按默认角色（普通用户）处理，保证最小权限
    }
  }
  // 拉取后端实时权限矩阵：在页面组件 setup 求值 canModify 之前注入，
  // 保证「信息修改」等按钮的权限与 sys_role_perm 一致；接口不可用时回退内置权限表
  if (token) {
    try {
      setPermissions(await http.get('/api/auth/permissions'));
    } catch (e) {
      // 旧版本服务端无该接口时静默回退，不影响页面加载
    }
  }
  // 角色权限拦截：目标页配置了 roles 且当前角色不在其中
  const roles = to.meta.roles;
  if (roles && roles.length) {
    const role = (getUser() && getUser().role) || 'user';
    if (!roles.includes(role)) {
      ElementPlus.ElMessage.warning('无权限访问该页面，已返回我的桌面');
      return { path: '/desk' };
    }
  }
  return true;
});

// ---------- 创建应用 ----------
// 根组件：仅承载路由出口，具体页面由路由表决定
const RootApp = {
  setup() {
    // 用 ElConfigProvider 显式注入中文语言包，确保所有 Element Plus 组件文案统一中文
    return { zhLocale: ElementPlusLocaleZhCn };
  },
  template: `
    <el-config-provider :locale="zhLocale">
      <router-view />
    </el-config-provider>
  `,
};

const app = createApp(RootApp);

app.use(router);
// 全局注入中文语言包：日期选择器（星期/月份/今天/确定等）、分页、弹窗按钮统一中文
app.use(ElementPlus, { locale: ElementPlusLocaleZhCn });

// 注册全部 Element Plus 图标为全局组件
for (const [key, comp] of Object.entries(ElementPlusIconsVue)) {
  app.component(key, comp);
}

app.mount('#app');
