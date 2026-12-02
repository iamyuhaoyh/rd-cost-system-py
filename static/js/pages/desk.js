// 我的桌面：与当前登录人相关的工作台。
// 组成：欢迎区（个人概要 + 快捷操作）/ 指标条 / 待办事宜（按角色权限聚合）/
//       我的研发档案 + 快捷入口 / 信息沟通（收件箱、待回复、我发出的、写信、会话回复）/ 我的项目。
// 口径说明：
//   1) 待办数量全部由后端按当前角色权限实时计算，无权限的卡片不会返回；
//   2) 消息按接收人一行存放，本人的已读/回复状态互不影响；
//   3) 「待办事项」类消息回复后自动销办，与桌面待办计数联动；
//   4) 写信支持「研发机构 → 所属组织 → 参与项目」逐级筛选收件人，人员多时按层级批量勾选；
//   5) 消息可带附件（文件实体存服务端），会话可一键导成 .txt 文件留档。
import { http, getUser, getToken } from '/js/api.js';

const { ref, reactive, computed, onMounted } = Vue;
const { useRouter } = VueRouter;

// 消息附件：与后端 DESK_MSG_ATTACH_MAX / DESK_MSG_ATTACH_EXT 保持一致
const MSG_ATTACH_MAX = 10;
const MSG_ATTACH_SIZE = 20 * 1024 * 1024;
const MSG_ATTACH_ACCEPT = '.pdf,.ofd,.doc,.docx,.xls,.xlsx,.csv,.ppt,.pptx,.txt,.md,'
  + '.png,.jpg,.jpeg,.gif,.bmp,.webp,.zip,.rar,.7z';

const DeskPage = {
  setup() {
    const router = useRouter();
    const loading = ref(false);
    const ov = ref(null);

    // ---------- 消息中心 ----------
    const msgTab = ref('inbox');
    const messages = ref([]);
    const msgTotal = ref(0);
    const msgPage = ref(1);
    const msgSize = 6;
    const msgLoading = ref(false);
    const msgKeyword = ref('');

    // ---------- 详情 / 回复 ----------
    const detailVisible = ref(false);
    const detail = ref(null);
    const detailLoading = ref(false);
    const replyText = ref('');
    const sending = ref(false);

    // ---------- 写信 ----------
    const composeVisible = ref(false);
    const contacts = ref([]);
    const instTree = ref([]);
    const orgTree = ref([]);
    const projectOpts = ref([]);
    const contactsLoaded = ref(false);
    const composeSaving = ref(false);
    const composeFiles = ref([]);      // 写信待发附件 [{name,url,size}]
    const replyFiles = ref([]);        // 回复待发附件
    const uploading = ref(false);
    const compose = reactive({
      receiverIds: [], subject: '', content: '',
      msgType: '普通消息', priority: '普通', needReply: false,
    });
    // 收件人逐级筛选条件：机构/组织按树节点（含下级）匹配，项目按交集匹配
    const composeFilter = reactive({
      institutionId: null, orgId: null, projectIds: [], keyword: '',
    });
    const cascaderProps = {
      value: 'id', label: 'name', children: 'children',
      checkStrictly: true, emitPath: false,
    };

    // ---------- 信息维护 ----------
    const profileVisible = ref(false);
    const profileSaving = ref(false);
    const profileForm = reactive({ realName: '', phone: '', email: '', position: '' });

    const isAdmin = computed(() => ((getUser() || {}).role || '') === 'admin');
    const profile = computed(() => (ov.value && ov.value.profile) || {});
    const todos = computed(() => (ov.value && ov.value.todos) || []);
    const stats = computed(() => (ov.value && ov.value.stats) || {});
    const myProjects = computed(() => (ov.value && ov.value.myProjects) || []);
    const notices = computed(() => (ov.value && ov.value.notices) || []);
    const quickLinks = computed(() => (ov.value && ov.value.quickLinks) || []);
    const unreadNotices = computed(() => notices.value.filter((n) => !n.isRead));

    // 头像首字与问候语（纯展示）
    const initial = computed(() => {
      const name = profile.value.displayName || profile.value.username || '用';
      return String(name).slice(0, 1).toUpperCase();
    });
    const greeting = computed(() => {
      const h = new Date().getHours();
      if (h < 6) return '夜深了';
      if (h < 9) return '早上好';
      if (h < 12) return '上午好';
      if (h < 14) return '中午好';
      if (h < 18) return '下午好';
      return '晚上好';
    });
    const todayText = computed(() => {
      const d = new Date();
      const week = ['日', '一', '二', '三', '四', '五', '六'][d.getDay()];
      return d.getFullYear() + ' 年 ' + (d.getMonth() + 1) + ' 月 ' + d.getDate() + ' 日 星期' + week;
    });

    function fmtMoney(n) {
      return Number(n || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }
    function fmtHours(n) {
      const v = Number(n || 0);
      return v.toLocaleString('zh-CN', { minimumFractionDigits: 0, maximumFractionDigits: 1 });
    }
    function fmtTime(s) {
      if (!s) return '';
      const str = String(s);
      const d = new Date(str.replace(/-/g, '/'));
      const now = new Date();
      const sameDay = d.toDateString() === now.toDateString();
      if (sameDay) {
        return str.slice(11, 16) || str;
      }
      return str.slice(5, 16);
    }
    function priorityTag(p) {
      return p === '紧急' ? 'danger' : (p === '重要' ? 'warning' : 'info');
    }
    function msgTypeTag(t) {
      if (t === '通知公告') return 'warning';
      if (t === '待办事项') return 'primary';
      return 'info';
    }
    function projectPeriod(row) {
      const a = row.startDate || '';
      const b = row.endDate || '';
      if (!a && !b) return '未设置';
      return (a || '—') + ' ~ ' + (b || '—');
    }
    function fmtSize(n) {
      const v = Number(n || 0);
      if (!v) return '';
      if (v < 1024) return v + ' B';
      if (v < 1024 * 1024) return (v / 1024).toFixed(0) + ' KB';
      return (v / 1024 / 1024).toFixed(1) + ' MB';
    }

    // ---------- 收件人逐级筛选 ----------
    // 选中机构/组织时用祖先链匹配：选「研究院」能带出下属实验室的人；
    // 项目条件为「参与其中任一项目」，多个项目之间是并集，再与机构/组织条件取交集。
    const filteredContacts = computed(() => {
      const f = composeFilter;
      const kw = (f.keyword || '').trim().toLowerCase();
      return contacts.value.filter((c) => {
        if (f.institutionId && !(c.institutionIds || []).includes(f.institutionId)) return false;
        if (f.orgId && !(c.orgIds || []).includes(f.orgId)) return false;
        if (f.projectIds.length && !(c.projectIds || []).some((p) => f.projectIds.includes(p))) return false;
        if (kw) {
          const hay = [c.name, c.username, c.dept, c.position, c.institutionPath, c.orgPath,
            (c.projectNames || []).join(' ')].join(' ').toLowerCase();
          if (!hay.includes(kw)) return false;
        }
        return true;
      });
    });
    const filterActive = computed(() => !!(composeFilter.institutionId || composeFilter.orgId
      || (composeFilter.projectIds || []).length || (composeFilter.keyword || '').trim()));
    const selectedContacts = computed(() => {
      const map = {};
      contacts.value.forEach((c) => { map[c.id] = c; });
      return compose.receiverIds.map((id) => map[id]).filter((c) => !!c);
    });
    // 下拉候选 = 筛选结果 + 已选人员：收窄筛选条件后，已选的人仍能显示姓名而不是裸 id
    const receiverOptions = computed(() => {
      const list = filteredContacts.value.slice();
      const has = new Set(list.map((c) => c.id));
      selectedContacts.value.forEach((c) => { if (!has.has(c.id)) list.push(c); });
      return list;
    });

    function resetComposeFilter() {
      composeFilter.institutionId = null;
      composeFilter.orgId = null;
      composeFilter.projectIds = [];
      composeFilter.keyword = '';
    }
    function selectFiltered() {
      const ids = compose.receiverIds.slice();
      filteredContacts.value.forEach((c) => { if (!ids.includes(c.id)) ids.push(c.id); });
      if (ids.length === compose.receiverIds.length) {
        ElementPlus.ElMessage.info('当前筛选结果已全部选中');
        return;
      }
      compose.receiverIds = ids;
    }
    function clearReceivers() {
      compose.receiverIds = [];
    }
    function removeReceiver(id) {
      compose.receiverIds = compose.receiverIds.filter((x) => x !== id);
    }

    // ---------- 附件上传（写信 / 回复共用） ----------
    async function uploadFile(file, target) {
      const list = target === 'reply' ? replyFiles : composeFiles;
      if (list.value.length >= MSG_ATTACH_MAX) {
        ElementPlus.ElMessage.warning('最多上传 ' + MSG_ATTACH_MAX + ' 个附件');
        return;
      }
      if (file.size > MSG_ATTACH_SIZE) {
        ElementPlus.ElMessage.warning((file.name || '文件') + ' 超过 20MB，请压缩后再上传');
        return;
      }
      const fd = new FormData();
      fd.append('file', file);
      uploading.value = true;
      try {
        const res = await fetch('/api/message/upload', {
          method: 'POST', headers: { Authorization: 'Bearer ' + getToken() }, body: fd,
        });
        const data = await res.json();
        if (data.code !== 200) throw new Error(data.message || '上传失败');
        list.value.push({
          name: data.data.name || data.data.originalName || file.name,
          url: data.data.url, size: data.data.size,
        });
        ElementPlus.ElMessage.success('附件已上传');
      } catch (e) {
        ElementPlus.ElMessage.error((file.name || '文件') + ' 上传失败：' + (e.message || ''));
      } finally {
        uploading.value = false;
      }
    }
    function removeFile(target, i) {
      const list = target === 'reply' ? replyFiles : composeFiles;
      list.value.splice(i, 1);
    }
    // 附件是 /files/ 静态地址，同源下载可直接用 a[download]，文件名回填原名
    function downloadAttach(a) {
      const link = document.createElement('a');
      link.href = a.url;
      link.download = a.name || '';
      link.target = '_blank';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    }

    // ---------- 会话存成文件 ----------
    // 「消息能直接存成文件」：把整个会话（含附件清单）导出为 txt 留档，离线也能看
    function exportThread() {
      if (!detail.value || !detail.value.thread) return;
      const head = detail.value.message || {};
      const lines = [
        '会话主题：' + (head.subject || ''),
        '对方：' + (detail.value.counterpart || '—'),
        '导出时间：' + new Date().toLocaleString('zh-CN'),
        '='.repeat(60), '',
      ];
      detail.value.thread.forEach((m) => {
        lines.push('[' + (m.createdAt || '') + '] ' + (m.senderName || '') + '：');
        lines.push(m.content || '（无正文）');
        (m.attachments || []).forEach((a) => {
          lines.push('  附件：' + (a.name || '') + '  ' + (a.size ? fmtSize(a.size) : '')
            + '  ' + (window.location.origin + a.url));
        });
        lines.push('-'.repeat(60), '');
      });
      const text = lines.join('\r\n');
      const blob = new Blob(['\ufeff' + text], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      const safe = String(head.subject || '消息').replace(/[\\/:*?"<>|]/g, '_').slice(0, 40);
      link.href = url;
      link.download = safe + '_' + new Date().toISOString().slice(0, 10) + '.txt';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    }

    // ---------- 数据加载 ----------
    async function loadOverview(silent) {
      if (!silent) loading.value = true;
      try {
        ov.value = await http.get('/api/desk/overview');
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '桌面数据加载失败');
      } finally {
        if (!silent) loading.value = false;
      }
    }

    async function loadMessages() {
      msgLoading.value = true;
      try {
        const data = await http.get('/api/message/list', {
          params: { box: msgTab.value, page: msgPage.value, size: msgSize, keyword: msgKeyword.value },
        });
        messages.value = (data && data.records) || [];
        msgTotal.value = (data && data.total) || 0;
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '消息加载失败');
      } finally {
        msgLoading.value = false;
      }
    }

    function switchMsgTab(name) {
      msgTab.value = name;
      msgPage.value = 1;
      loadMessages();
    }
    function searchMsg() {
      msgPage.value = 1;
      loadMessages();
    }
    function refresh() {
      loadOverview();
      loadMessages();
      ElementPlus.ElMessage.success('已刷新');
    }

    async function openDetail(row) {
      detailVisible.value = true;
      detailLoading.value = true;
      detail.value = null;
      replyText.value = '';
      replyFiles.value = [];
      try {
        detail.value = await http.get('/api/message/detail', { params: { id: row.id } });
        // 打开即已读，同步刷新列表与未读角标（静默刷新，不遮罩页面）
        loadMessages();
        loadOverview(true);
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '消息详情加载失败');
        detailVisible.value = false;
      } finally {
        detailLoading.value = false;
      }
    }

    async function sendReply() {
      if (!detail.value) return;
      const content = (replyText.value || '').trim();
      if (!content && !replyFiles.value.length) {
        ElementPlus.ElMessage.warning('请输入回复内容或上传附件');
        return;
      }
      sending.value = true;
      try {
        await http.post('/api/message/send', {
          parentId: detail.value.replyTo, content,
          attachments: replyFiles.value,
        });
        ElementPlus.ElMessage.success('回复已发送');
        replyText.value = '';
        replyFiles.value = [];
        detail.value = await http.get('/api/message/detail', {
          params: { id: detail.value.message.id },
        });
        loadMessages();
        loadOverview(true);
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '回复失败');
      } finally {
        sending.value = false;
      }
    }

    async function markAllRead() {
      try {
        await http.put('/api/message/read', { all: true });
        ElementPlus.ElMessage.success('已全部标记为已读');
        loadMessages();
        loadOverview(true);
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '操作失败');
      }
    }

    async function removeMessage(row) {
      try {
        await ElementPlus.ElMessageBox.confirm(
          '确认删除该消息吗？删除后仅本人不再显示，对方记录不受影响。', '提示',
          { type: 'warning' });
      } catch (e) {
        return;
      }
      try {
        await http.delete('/api/message/' + row.id);
        ElementPlus.ElMessage.success('已删除');
        loadMessages();
        loadOverview(true);
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '删除失败');
      }
    }

    async function openCompose() {
      // 每次打开都重新拉取：人员/机构/项目可能刚维护过，缓存会导致筛选结果过期
      try {
        const data = await http.get('/api/desk/contacts');
        contacts.value = (data && data.contacts) || [];
        instTree.value = (data && data.institutionTree) || [];
        orgTree.value = (data && data.orgTree) || [];
        projectOpts.value = (data && data.projects) || [];
        contactsLoaded.value = true;
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '联系人加载失败');
      }
      compose.receiverIds = [];
      compose.subject = '';
      compose.content = '';
      compose.msgType = '普通消息';
      compose.priority = '普通';
      compose.needReply = false;
      composeFiles.value = [];
      resetComposeFilter();
      composeVisible.value = true;
    }

    async function submitCompose() {
      if (!compose.content.trim() && !composeFiles.value.length) {
        ElementPlus.ElMessage.warning('请输入消息内容或上传附件');
        return;
      }
      if (compose.msgType !== '通知公告' && !compose.receiverIds.length) {
        ElementPlus.ElMessage.warning('请选择收件人');
        return;
      }
      composeSaving.value = true;
      try {
        await http.post('/api/message/send', {
          receiverIds: compose.receiverIds,
          subject: compose.subject,
          content: compose.content,
          msgType: compose.msgType,
          priority: compose.priority,
          needReply: compose.needReply,
          attachments: composeFiles.value,
        });
        ElementPlus.ElMessage.success('消息已发送');
        composeVisible.value = false;
        msgTab.value = 'sent';
        msgPage.value = 1;
        loadMessages();
        loadOverview();
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '发送失败');
      } finally {
        composeSaving.value = false;
      }
    }

    function openProfile() {
      const p = profile.value || {};
      profileForm.realName = p.realName || '';
      profileForm.phone = p.phone || '';
      profileForm.email = p.email || '';
      profileForm.position = p.position || '';
      profileVisible.value = true;
    }

    async function saveProfile() {
      if (!profileForm.realName.trim()) {
        ElementPlus.ElMessage.warning('姓名不能为空');
        return;
      }
      profileSaving.value = true;
      try {
        await http.put('/api/desk/profile', {
          realName: profileForm.realName,
          phone: profileForm.phone,
          email: profileForm.email,
          position: profileForm.position,
        });
        ElementPlus.ElMessage.success('个人信息已保存');
        profileVisible.value = false;
        loadOverview();
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '保存失败');
      } finally {
        profileSaving.value = false;
      }
    }

    function go(path) {
      if (!path) return;
      router.push(path);
    }

    onMounted(() => {
      loadOverview();
      loadMessages();
    });

    return {
      loading, ov, profile, todos, stats, myProjects, notices, unreadNotices, quickLinks,
      msgTab, messages, msgTotal, msgPage, msgSize, msgLoading, msgKeyword,
      detailVisible, detail, detailLoading, replyText, sending, replyFiles,
      composeVisible, contacts, compose, composeSaving, composeFiles, uploading,
      instTree, orgTree, projectOpts, composeFilter, cascaderProps,
      filteredContacts, filterActive, selectedContacts, receiverOptions,
      profileVisible, profileSaving, profileForm, isAdmin,
      initial, greeting, todayText,
      fmtMoney, fmtHours, fmtTime, fmtSize, priorityTag, msgTypeTag, projectPeriod,
      loadOverview, loadMessages, switchMsgTab, searchMsg, refresh,
      openDetail, sendReply, markAllRead, removeMessage,
      openCompose, submitCompose, openProfile, saveProfile, go,
      resetComposeFilter, selectFiltered, clearReceivers, removeReceiver,
      uploadFile, removeFile, downloadAttach, exportThread,
      msgAttachMax: MSG_ATTACH_MAX, msgAttachAccept: MSG_ATTACH_ACCEPT,
    };
  },
  template: `
  <div class="desk-page" v-loading="loading">

    <!-- 欢迎区：个人概要 + 自助入口 -->
    <div class="desk-hero">
      <div class="desk-hero-main">
        <div class="desk-avatar">{{ initial }}</div>
        <div class="desk-hero-text">
          <div class="desk-hello">{{ greeting }}，{{ profile.displayName || profile.username }}</div>
          <div class="desk-sub">
            <el-tag size="small" effect="plain" round>{{ profile.roleName }}</el-tag>
            <span class="desk-sep">·</span>
            <span>{{ profile.enterpriseName || '未设置企业名称' }}</span>
            <template v-if="profile.position">
              <span class="desk-sep">·</span><span>{{ profile.position }}</span>
            </template>
            <span class="desk-sep">·</span>
            <span>{{ todayText }}</span>
          </div>
          <div class="desk-sub desk-sub-dim">
            上次登录：{{ profile.lastLoginAt || '本次为首次登录' }}
            <span class="desk-sep">·</span>
            账号创建于 {{ (profile.createdAt || '').slice(0, 10) }}
          </div>
        </div>
      </div>
      <div class="desk-hero-actions">
        <el-button size="small" @click="openProfile">
          <el-icon><EditPen /></el-icon>信息维护
        </el-button>
        <el-button size="small" type="primary" @click="openCompose">
          <el-icon><ChatLineSquare /></el-icon>发送消息
        </el-button>
        <el-button size="small" @click="refresh">
          <el-icon><Refresh /></el-icon>刷新
        </el-button>
      </div>
    </div>

    <!-- 指标条 -->
    <div class="desk-metrics">
      <div class="desk-metric">
        <div class="desk-metric-label">待办事项</div>
        <div class="desk-metric-value" :class="{ warn: stats.todoTotal > 0 }">{{ stats.todoTotal || 0 }}</div>
        <div class="desk-metric-sub">含待审核、待填报与待回复</div>
      </div>
      <div class="desk-metric">
        <div class="desk-metric-label">待审核单据</div>
        <div class="desk-metric-value" :class="{ warn: stats.auditPending > 0 }">{{ ov ? ov.auditPending : 0 }}</div>
        <div class="desk-metric-sub">费用 / 薪资 / 分摊 / 工时单</div>
      </div>
      <div class="desk-metric">
        <div class="desk-metric-label">未读消息</div>
        <div class="desk-metric-value" :class="{ warn: stats.unread > 0 }">{{ stats.unread || 0 }}</div>
        <div class="desk-metric-sub">待回复 {{ ov ? ov.replyTodo : 0 }} 条</div>
      </div>
      <div class="desk-metric">
        <div class="desk-metric-label">研发项目</div>
        <div class="desk-metric-value">{{ stats.projectCount || 0 }}</div>
        <div class="desk-metric-sub">{{ profile.personId ? '我参与的项目' : '本企业在管项目' }}</div>
      </div>
      <div class="desk-metric">
        <div class="desk-metric-label">本月工时（h）</div>
        <div class="desk-metric-value">{{ fmtHours(stats.monthHours) }}</div>
        <div class="desk-metric-sub">本年累计 {{ fmtHours(stats.yearHours) }} h</div>
      </div>
      <div class="desk-metric">
        <div class="desk-metric-label">本年研发费用（元）</div>
        <div class="desk-metric-value desk-metric-money">{{ fmtMoney(stats.yearExpense) }}</div>
        <div class="desk-metric-sub">按研发金额口径统计</div>
      </div>
    </div>

    <!-- 待办事宜 -->
    <el-card class="page-card" shadow="never">
      <template #header>
        <div class="card-header">
          <span>待办事宜</span>
          <span class="desk-head-tip">点击卡片直达处理页面；数量为 0 表示暂无积压</span>
        </div>
      </template>
      <div class="todo-grid">
        <div v-for="t in todos" :key="t.key" class="todo-card"
             :class="['is-' + t.level, { clickable: !!t.path }]" @click="go(t.path)">
          <div class="todo-icon"><el-icon><component :is="t.icon" /></el-icon></div>
          <div class="todo-main">
            <div class="todo-title">{{ t.title }}</div>
            <div class="todo-hint">{{ t.hint }}</div>
          </div>
          <div class="todo-count">
            <b>{{ t.count }}</b><small>{{ t.unit }}</small>
          </div>
        </div>
      </div>
    </el-card>

    <div class="desk-columns">
      <!-- 左：研发档案 + 快捷入口 -->
      <div class="desk-col">
        <el-card class="page-card" shadow="never">
          <template #header>
            <div class="card-header">
              <span>我的研发档案</span>
              <el-button size="small" class="rd-light-btn" @click="openProfile">信息维护</el-button>
            </div>
          </template>
          <el-descriptions :column="1" size="small" border class="desk-desc">
            <el-descriptions-item label="姓名">{{ profile.realName || '未填写' }}</el-descriptions-item>
            <el-descriptions-item label="登录账号">{{ profile.username }}</el-descriptions-item>
            <el-descriptions-item label="手机">{{ profile.phone || '未填写' }}</el-descriptions-item>
            <el-descriptions-item label="邮箱">{{ profile.email || '未填写' }}</el-descriptions-item>
            <el-descriptions-item label="岗位">{{ profile.position || profile.jobTitle || '未填写' }}</el-descriptions-item>
            <el-descriptions-item label="人员身份" v-if="profile.personId">
              <el-tag size="small" :type="profile.personIdentity === '研发人员' ? 'success' : 'info'">
                {{ profile.personIdentity }}
              </el-tag>
              <el-tag size="small" style="margin-left:6px"
                      :type="profile.personType === '外聘人员' ? 'warning' : 'info'">
                {{ profile.personType }}
              </el-tag>
            </el-descriptions-item>
            <el-descriptions-item label="研发机构" v-if="profile.institutionPath">{{ profile.institutionPath }}</el-descriptions-item>
            <el-descriptions-item label="所属组织" v-if="profile.orgPath">{{ profile.orgPath }}</el-descriptions-item>
          </el-descriptions>
          <div class="form-tip" v-if="!profile.personId">
            当前账号未关联研发人员档案（管理/财务类账号），不参与工时填报与人工费分摊。
          </div>
        </el-card>

        <el-card class="page-card" shadow="never">
          <template #header><div class="card-header"><span>快捷入口</span></div></template>
          <div class="desk-quick">
            <button v-for="q in quickLinks" :key="q.key" class="desk-quick-item" @click="go(q.path)">
              <el-icon><component :is="q.icon" /></el-icon>
              <span>{{ q.label }}</span>
            </button>
            <div v-if="!quickLinks.length" class="form-tip">暂无可访问的业务模块。</div>
          </div>
        </el-card>
      </div>

      <!-- 右：信息沟通 -->
      <div class="desk-col">
        <el-card class="page-card desk-msg-card" shadow="never">
          <template #header>
            <div class="card-header">
              <span>信息沟通</span>
              <div>
                <el-button size="small" @click="markAllRead" v-if="msgTab !== 'sent'">全部已读</el-button>
                <el-button size="small" type="primary" @click="openCompose">写消息</el-button>
              </div>
            </div>
          </template>

          <div class="desk-msg-tabs">
            <span v-for="tab in [{k:'inbox',l:'收件箱'},{k:'todo',l:'待回复'},{k:'sent',l:'我发出的'}]"
                  :key="tab.k" class="desk-msg-tab" :class="{ active: msgTab === tab.k }"
                  @click="switchMsgTab(tab.k)">
              {{ tab.l }}<em v-if="tab.k === 'todo' && ov && ov.replyTodo">{{ ov.replyTodo }}</em>
            </span>
            <el-input v-model="msgKeyword" size="small" placeholder="搜索标题 / 内容 / 对方"
                      clearable class="desk-msg-search" @change="searchMsg" />
          </div>

          <div class="desk-msg-list" v-loading="msgLoading">
            <div v-for="m in messages" :key="m.id" class="desk-msg-item" :class="{ unread: !m.isRead }"
                 @click="openDetail(m)">
              <div class="desk-msg-line1">
                <span class="desk-msg-from">
                  {{ msgTab === 'sent' ? ('发给：' + (m.receiverName || '—')) : (m.senderName || '—') }}
                </span>
                <el-tag v-if="m.msgType !== '普通消息'" size="small" effect="plain"
                        :type="msgTypeTag(m.msgType)">{{ m.msgType }}</el-tag>
                <el-tag v-if="m.priority !== '普通'" size="small" effect="plain"
                        :type="priorityTag(m.priority)">{{ m.priority }}</el-tag>
                <span class="desk-msg-time">{{ fmtTime(m.createdAt) }}</span>
              </div>
              <div class="desk-msg-subject">
                <span v-if="!m.isRead && msgTab !== 'sent'" class="desk-unread-dot"></span>{{ m.subject }}
              </div>
              <div class="desk-msg-preview">{{ m.content || '（仅附件）' }}</div>
              <div class="desk-msg-line3">
                <el-tag v-if="m.needReply && m.replyStatus === '待回复'" size="small" type="danger" effect="plain">
                  待回复
                </el-tag>
                <el-tag v-else-if="m.needReply" size="small" type="success" effect="plain">已回复</el-tag>
                <span v-if="m.attachments && m.attachments.length" class="desk-msg-attach">
                  <el-icon><Paperclip /></el-icon>{{ m.attachments.length }} 个附件
                </span>
                <el-button size="small" text type="danger" class="desk-msg-del"
                           @click.stop="removeMessage(m)">删除</el-button>
              </div>
            </div>
            <el-empty v-if="!messages.length && !msgLoading" description="暂无消息" :image-size="60" />
          </div>

          <div class="desk-msg-pager" v-if="msgTotal > msgSize">
            <el-pagination small background layout="prev, pager, next" :total="msgTotal"
                           :page-size="msgSize" v-model:current-page="msgPage"
                           @current-change="loadMessages" />
          </div>
        </el-card>
      </div>
    </div>

    <!-- 我的项目 -->
    <el-card class="page-card" shadow="never">
      <template #header>
        <div class="card-header">
          <span>我的项目</span>
          <span class="desk-head-tip">按项目开始日期倒序，工时为本人在该项目累计填报</span>
        </div>
      </template>
      <el-table :data="myProjects" border stripe size="small" empty-text="暂无参与项目">
        <el-table-column prop="name" label="项目名称" min-width="220" show-overflow-tooltip />
        <el-table-column prop="type" label="项目类型" width="110" />
        <el-table-column label="项目周期" min-width="180">
          <template #default="{ row }">{{ projectPeriod(row) }}</template>
        </el-table-column>
        <el-table-column label="我的工时（h）" width="120" align="right">
          <template #default="{ row }">{{ fmtHours(row.myHours) }}</template>
        </el-table-column>
        <el-table-column label="最近填报" width="110" align="center">
          <template #default="{ row }">{{ row.lastWorkDate || '—' }}</template>
        </el-table-column>
        <el-table-column label="状态" width="100" align="center">
          <template #default="{ row }">
            <el-tag size="small" effect="plain">{{ row.status || '进行中' }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="操作" width="120" align="center">
          <template #default="{ row }">
            <el-button size="small" text type="primary" @click="go('/workhour-manage?tab=fill')">
              去填工时
            </el-button>
          </template>
        </el-table-column>
      </el-table>
    </el-card>

    <!-- 通知公告（未读） -->
    <el-card class="page-card" shadow="never" v-if="unreadNotices.length">
      <template #header><div class="card-header"><span>通知公告</span></div></template>
      <div v-for="n in unreadNotices" :key="n.id" class="desk-notice">
        <div class="desk-notice-head">
          <span class="desk-notice-title">{{ n.subject }}</span>
          <span class="desk-notice-meta">{{ n.senderName }} · {{ fmtTime(n.createdAt) }}</span>
        </div>
        <div class="desk-notice-body">{{ n.content }}</div>
        <div class="desk-chat-files" v-if="n.attachments && n.attachments.length">
          <div v-for="(a, i) in n.attachments" :key="i" class="desk-file-chip" @click="downloadAttach(a)">
            <el-icon><Document /></el-icon>
            <span class="desk-file-name">{{ a.name }}</span>
            <span class="desk-file-size" v-if="a.size">{{ fmtSize(a.size) }}</span>
            <el-icon class="desk-file-dl"><Download /></el-icon>
          </div>
        </div>
      </div>
    </el-card>

    <!-- 消息详情 / 会话回复 -->
    <el-drawer v-model="detailVisible" size="520px"
               :title="detail && detail.message ? detail.message.subject : '消息详情'">
      <div v-loading="detailLoading" class="desk-chat">
        <template v-if="detail">
          <div class="desk-chat-head">
            <el-tag size="small" effect="plain">{{ detail.message.msgType }}</el-tag>
            <el-tag v-if="detail.message.priority !== '普通'" size="small" effect="plain"
                    :type="priorityTag(detail.message.priority)">{{ detail.message.priority }}</el-tag>
            <span class="desk-chat-peer">对方：{{ detail.counterpart || '—' }}</span>
            <el-tag v-if="detail.message.needReply" size="small"
                    :type="detail.message.replyStatus === '待回复' ? 'danger' : 'success'" effect="plain">
              {{ detail.message.replyStatus }}
            </el-tag>
          </div>
          <div v-for="m in detail.thread" :key="m.id" class="desk-chat-row" :class="{ mine: m.mine }">
            <div class="desk-chat-meta">{{ m.senderName }} · {{ m.createdAt }}</div>
            <div class="desk-chat-bubble" v-if="m.content">{{ m.content }}</div>
            <div class="desk-chat-files" v-if="m.attachments && m.attachments.length">
              <div v-for="(a, i) in m.attachments" :key="i" class="desk-file-chip" @click="downloadAttach(a)">
                <el-icon><Document /></el-icon>
                <span class="desk-file-name">{{ a.name }}</span>
                <span class="desk-file-size" v-if="a.size">{{ fmtSize(a.size) }}</span>
                <el-icon class="desk-file-dl"><Download /></el-icon>
              </div>
            </div>
          </div>
          <div class="desk-chat-reply">
            <el-input v-model="replyText" type="textarea" :rows="3" maxlength="4000" show-word-limit
                      placeholder="输入回复内容；对「待办事项」的回复会自动销办" />
            <div class="desk-chat-files" v-if="replyFiles.length">
              <div v-for="(a, i) in replyFiles" :key="i" class="desk-file-chip is-pending">
                <el-icon><Document /></el-icon>
                <span class="desk-file-name">{{ a.name }}</span>
                <span class="desk-file-size" v-if="a.size">{{ fmtSize(a.size) }}</span>
                <el-icon class="desk-file-del" @click.stop="removeFile('reply', i)"><Close /></el-icon>
              </div>
            </div>
            <div class="desk-chat-actions">
              <el-upload class="desk-chat-upload" :show-file-list="false" :auto-upload="true"
                         :accept="msgAttachAccept" :http-request="(o) => uploadFile(o.file, 'reply')">
                <el-button size="small" :loading="uploading">
                  <el-icon><Paperclip /></el-icon>附件
                </el-button>
              </el-upload>
              <el-button size="small" @click="exportThread">
                <el-icon><Download /></el-icon>存成文件
              </el-button>
              <el-button size="small" @click="detailVisible = false">关闭</el-button>
              <el-button size="small" type="primary" :loading="sending" @click="sendReply">回复</el-button>
            </div>
          </div>
        </template>
      </div>
    </el-drawer>

    <!-- 写信 -->
    <el-dialog v-model="composeVisible" title="发送消息" width="720px" top="6vh">
      <el-form :model="compose" label-width="90px">
        <el-form-item label="消息类型">
          <el-radio-group v-model="compose.msgType">
            <el-radio-button label="普通消息">普通消息</el-radio-button>
            <el-radio-button label="待办事项">待办事项</el-radio-button>
            <el-radio-button label="通知公告" v-if="isAdmin">通知公告</el-radio-button>
          </el-radio-group>
        </el-form-item>
        <el-form-item label="收件人" v-if="compose.msgType !== '通知公告'">
          <div class="desk-pick">
            <div class="desk-pick-filter">
              <el-cascader v-model="composeFilter.institutionId" :options="instTree" :props="cascaderProps"
                           placeholder="① 研发机构（含下级）" clearable size="small" class="desk-pick-sel" />
              <el-cascader v-model="composeFilter.orgId" :options="orgTree" :props="cascaderProps"
                           placeholder="② 所属组织（含下级）" clearable size="small" class="desk-pick-sel" />
              <el-select v-model="composeFilter.projectIds" multiple collapse-tags collapse-tags-tooltip
                         filterable size="small" placeholder="③ 参与项目（可多选）" class="desk-pick-sel">
                <el-option v-for="p in projectOpts" :key="p.id" :label="p.name" :value="p.id" />
              </el-select>
              <el-input v-model="composeFilter.keyword" size="small" clearable
                        placeholder="姓名 / 岗位 / 部门" class="desk-pick-sel" />
            </div>
            <div class="desk-pick-bar">
              <span class="desk-pick-tip">
                筛选出 <b>{{ filteredContacts.length }}</b> 人 · 已选 <b>{{ compose.receiverIds.length }}</b> 人
              </span>
              <el-button size="small" class="rd-light-btn" @click="selectFiltered">全选筛选结果</el-button>
              <el-button size="small" text @click="clearReceivers" v-if="compose.receiverIds.length">清空已选</el-button>
              <el-button size="small" text @click="resetComposeFilter" v-if="filterActive">重置条件</el-button>
            </div>
            <el-select v-model="compose.receiverIds" multiple filterable collapse-tags collapse-tags-tooltip
                       placeholder="从筛选结果中勾选同事（可多选）" style="width:100%">
              <el-option v-for="c in receiverOptions" :key="c.id"
                         :label="c.name + '（' + c.roleName
                           + (c.institutionName ? ' · ' + c.institutionName : '')
                           + (c.orgName ? ' · ' + c.orgName : '') + '）'"
                         :value="c.id" />
            </el-select>
            <div class="form-tip" v-if="!filteredContacts.length">
              当前筛选条件下没有匹配人员，请放宽机构/组织/项目条件。
            </div>
          </div>
        </el-form-item>
        <el-form-item label="收件人" v-else>
          <span class="form-tip">本企业全体在职账号（发布人自己的副本直接置为已读）</span>
        </el-form-item>
        <el-form-item label="标题">
          <el-input v-model="compose.subject" maxlength="120" show-word-limit
                    placeholder="留空则自动取内容前 20 字" />
        </el-form-item>
        <el-form-item label="内容">
          <el-input v-model="compose.content" type="textarea" :rows="5" maxlength="4000" show-word-limit
                    placeholder="请输入消息内容；也可只传附件不写正文" />
        </el-form-item>
        <el-form-item label="附件">
          <div class="desk-pick">
            <div class="desk-chat-files" v-if="composeFiles.length">
              <div v-for="(a, i) in composeFiles" :key="i" class="desk-file-chip is-pending">
                <el-icon><Document /></el-icon>
                <span class="desk-file-name">{{ a.name }}</span>
                <span class="desk-file-size" v-if="a.size">{{ fmtSize(a.size) }}</span>
                <el-icon class="desk-file-del" @click.stop="removeFile('compose', i)"><Close /></el-icon>
              </div>
            </div>
            <el-upload :show-file-list="false" :auto-upload="true" :multiple="true"
                       :accept="msgAttachAccept" :http-request="(o) => uploadFile(o.file, 'compose')">
              <el-button size="small" :loading="uploading" :disabled="composeFiles.length >= msgAttachMax">
                <el-icon><Paperclip /></el-icon>上传附件
              </el-button>
            </el-upload>
            <div class="form-tip">
              最多 {{ msgAttachMax }} 个，单个不超过 20MB；支持 PDF / Office / 图片 / 文本 / 压缩包。
              附件随消息保存，收件人可直接下载。
            </div>
          </div>
        </el-form-item>
        <el-form-item label="优先级">
          <el-radio-group v-model="compose.priority">
            <el-radio-button label="普通">普通</el-radio-button>
            <el-radio-button label="重要">重要</el-radio-button>
            <el-radio-button label="紧急">紧急</el-radio-button>
          </el-radio-group>
        </el-form-item>
        <el-form-item label="需要回复" v-if="compose.msgType !== '通知公告'">
          <el-switch v-model="compose.needReply" />
          <span class="form-tip" style="margin-left:8px">开启后对方桌面「待办事宜」会提示，回复后自动销办</span>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="composeVisible = false">取消</el-button>
        <el-button type="primary" :loading="composeSaving" @click="submitCompose">发送</el-button>
      </template>
    </el-dialog>

    <!-- 信息维护 -->
    <el-dialog v-model="profileVisible" title="信息维护" width="520px">
      <el-form :model="profileForm" label-width="90px">
        <el-form-item label="姓名">
          <el-input v-model="profileForm.realName" maxlength="30" placeholder="用于消息署名与审核留痕" />
        </el-form-item>
        <el-form-item label="手机">
          <el-input v-model="profileForm.phone" maxlength="24" placeholder="便于同事联系" />
        </el-form-item>
        <el-form-item label="邮箱">
          <el-input v-model="profileForm.email" maxlength="60" placeholder="example@company.com" />
        </el-form-item>
        <el-form-item label="岗位">
          <el-input v-model="profileForm.position" maxlength="40" placeholder="如：研发工程师 / 财务负责人" />
        </el-form-item>
      </el-form>
      <div class="form-tip">
        登录账号 {{ profile.username }}、密码与角色由管理员在「登录权限管理」中维护；
        修改密码请使用右上角账号菜单。
      </div>
      <template #footer>
        <el-button @click="profileVisible = false">取消</el-button>
        <el-button type="primary" :loading="profileSaving" @click="saveProfile">保存</el-button>
      </template>
    </el-dialog>
  </div>
  `,
};

export default DeskPage;
