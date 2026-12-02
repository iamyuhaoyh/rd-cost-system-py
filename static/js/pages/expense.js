// 费用归集：凭证事实摘录 + 重新处理形成研发费用明细辅助账（不做会计核算）
// 一张归集单 = 凭证信息 + 分类明细表 + 分摊表（项目/生产）+ 加计扣除判定 + 附件资料（含凭证快照，统一处理）
import { http, canModify, getToken, getRole } from '/js/api.js';

const { ref, reactive, onMounted, computed, watch } = Vue;
const { useRoute, useRouter } = VueRouter;

const EXPENSE_TYPES = [
  '人员人工费用', '直接投入费用', '折旧费用', '无形资产摊销',
  '新产品设计费', '委外研发费', '其他费用',
];
// 费用类别差异化配置：明细子类、明细表主字段、附加字段、加计扣除提示
const CATEGORY_CFG = {
  '人员人工费用': {
    subTypes: ['工资薪金', '社保', '公积金', '外聘劳务'],
    nameLabel: '人员姓名', extra: { key: 'ratio', label: '工时占比(%)', type: 'number' },
    tip: '直接从事研发活动人员的人工费；兼岗人员须按工时占比分摊，未分摊不得加计。外聘人员劳务费须上传外聘合同/劳务协议。',
  },
  '直接投入费用': {
    subTypes: ['直接材料', '水电能源消耗', '燃料动力', '模具', '半成品', '检验检测', '其他'],
    nameLabel: '材料/费用名称', extra: { key: 'qty', label: '数量', type: 'number' },
    tip: '研发活动直接消耗的材料、燃料、动力及模具、检验检测费等，共用须填分摊表。',
  },
  '折旧费用': {
    subTypes: ['仪器设备折旧'],
    nameLabel: '资产名称', extra: { key: 'months', label: '使用月数', type: 'number' },
    tip: '用于研发活动的仪器、设备折旧，须有使用记录支撑。',
  },
  '无形资产摊销': {
    subTypes: ['软件摊销', '专利摊销'],
    nameLabel: '无形资产名称', extra: { key: 'months', label: '摊销月数', type: 'number' },
    tip: '用于研发活动的软件、专利权、非专利技术等无形资产摊销。',
  },
  '新产品设计费': {
    subTypes: ['新产品设计', '新工艺规程制定', '新药临床试验', '勘探开发现场试验'],
    nameLabel: '设计/试验项目', extra: { key: 'stage', label: '阶段', type: 'text' },
    tip: '新产品设计费、新工艺规程制定费、临床试验费、现场试验费。',
  },
  '委外研发费': {
    subTypes: ['境内委托', '境外委托'],
    nameLabel: '受托方名称', extra: { key: 'contractNo', label: '合同编号', type: 'text' },
    tip: '委托外部研发，按实际发生额 80% 计入加计扣除基数；境外另受境内三分之二限额约束。',
  },
  '其他费用': {
    subTypes: ['技术图书资料', '资料翻译', '专家咨询', '研发保险', '检索论证验收', '知识产权', '差旅费', '会议费', '其他'],
    nameLabel: '费用事项', extra: { key: 'note', label: '说明', type: 'text' },
    tip: '与研发直接相关的其他费用，全企业合计不得超过五项费用之和的 10%/(1-10%)。',
  },
};
// 可自主配置明细子类的费用类别（与后端 CUSTOM_SUBTYPE_EXPENSE_TYPES 保持一致）
const CUSTOM_SUBTYPE_TYPES = ['直接投入费用', '委外研发费', '新产品设计费', '其他费用', '折旧费用', '无形资产摊销'];
// 普通费用页可选研发形式：委托研发仅委外费用适用，不在此列
const RD_FORMS = ['自主研发', '合作研发', '集中研发'];
const LEDGER_VERSIONS = ['2021', '2015'];
const ALLOC_BASIS = ['工时占比', '费用占比', '人工占比', '自定义比例'];
// 分摊依据 → 需上传的证明材料（附件资料要素 + 分摊表证明列共用，随依据联动）
const ALLOC_BASIS_DOC = {
  '工时占比': '工时证明', '费用占比': '费用证明', '人工占比': '人工证明', '自定义比例': '自定义比例证明',
};
const ALLOC_DOCS = Object.values(ALLOC_BASIS_DOC);
// 明细来源仅两类：手工录入 / 自动分摊（不再使用「人工费自动分摊」说法）
const DETAIL_SOURCES = ['手工录入', '自动分摊'];
const SOURCE_ALIAS = { '手工': '手工录入', '人工费自动分摊': '自动分摊' };
function sourceLabel(v) { return SOURCE_ALIAS[v] || v || '手工录入'; }

const ExpensePage = {
  setup() {
    const route = useRoute();
    const router = useRouter();
    // 拆分后的每个菜单入口通过 meta.expenseTypes 锁定费用类别；旧「费用归集」入口不锁定。
    // 折旧摊销同时覆盖「折旧费用」与「无形资产摊销」两类。
    const lockedTypes = computed(() => {
      const t = route.meta && route.meta.expenseTypes;
      return Array.isArray(t) && t.length ? t.slice() : null;
    });
    const pageTitle = computed(() => (route.meta && route.meta.title) || '费用归集');
    // 委外费用只关联「委托研发」项目，研发形式固定为委托研发（其他形式不会产生委外费用）
    const fixedRdForm = computed(() => (route.meta && route.meta.fixedRdForm) || '');
    const projectTypeFilter = computed(() => (route.meta && route.meta.projectType) || '');
    const isOutsource = computed(() => !!fixedRdForm.value);
    function lockedQuery() { return lockedTypes.value ? lockedTypes.value.join(',') : ''; }

    // 录入方式开关（所有费用类别通用）：新建默认单笔、不分摊，用户按需勾选后再展开明细/分摊表
    const detailEnabled = ref(false);
    const allocationEnabled = ref(false);
    // 分区编号随显示项动态连续，避免隐藏明细/分摊表后出现 ①③ 跳号
    const CN_NUM = ['①', '②', '③', '④', '⑤', '⑥'];
    const sectionNos = computed(() => {
      const nos = {};
      let i = 0;
      nos.base = CN_NUM[i++];
      if (detailEnabled.value) nos.detail = CN_NUM[i++];
      if (allocationEnabled.value) nos.alloc = CN_NUM[i++];
      nos.attach = CN_NUM[i++];
      nos.deduct = CN_NUM[i++];
      return nos;
    });
    // 分摊基数列名随所选依据变化：工时占比→工时，费用占比→费用，人工占比→人工
    const BASIS_LABEL = { '工时占比': '工时', '费用占比': '费用', '人工占比': '人工', '自定义比例': '基数' };
    const basisLabel = computed(() => BASIS_LABEL[form.allocationBasis] || '基数');
    // 当前分摊依据对应的证明材料名称
    const allocDoc = computed(() => ALLOC_BASIS_DOC[form.allocationBasis] || '工时证明');
    // 切换分摊依据时同步各行 basis，保证详情与后端存的是当前口径
    watch(() => form.allocationBasis, (v) => {
      (form.allocation || []).forEach((a) => { a.basis = v; });
    });
    // 其中研发金额：未手工修改时始终与凭证金额保持一致；一旦人工修改，
    // 在本次表单会话内不再随凭证金额自动覆盖（即使之后改凭证金额也保留人工值）。
    let rdAmountTouched = false;
    watch(() => form.amount, (v) => {
      if (!rdAmountTouched) form.rdAmount = Number(v || 0);
    }, { flush: 'sync' });
    function onRdAmountInput() { rdAmountTouched = true; }
    // 凭证金额「填好后」（change 事件，含失焦/回车）显式同步研发金额，
    // 与上面的 watch 互为补充，确保「未人工修改则两者一致」稳定生效。
    function onAmountChange(v) {
      if (!rdAmountTouched) form.rdAmount = Number(v || 0);
    }

    const loading = ref(false);
    const list = ref([]);
    const total = ref(0);
    const query = reactive({ projectId: '', expenseType: '', period: '', source: '', auditStatus: '', page: 1, size: 10 });
    query.expenseType = lockedQuery();
    const dialogVisible = ref(false);
    const detailVisible = ref(false);
    const saving = ref(false);
    const projectOptions = ref([]);
    const currentDetail = ref(null);
    const templates = ref([]);
    // 会计配置：单据/凭证编号格式与会计科目下拉选项（来自「研发费用会计配置」）
    const accountSubjects = ref([]);
    const billNoFormat = ref('FY-{YYYYMM}-{SEQ3}');
    const voucherNoFormat = ref('记-{YYYYMM}-{SEQ3}');
    // 明细子类配置：费用类别 -> 启用的子类名称数组（来自「研发费用会计配置」）
    const subtypeConfig = ref({});
    const canEdit = computed(() => canModify('expense'));
    // 审核权限：管理员 / 财务负责人 / 研发管理员，与后端路由校验保持一致
    const canAudit = computed(() => ['admin', 'finance', 'rd_admin'].includes(getRole()));

    // 委外费用：委托研发合同直接引用「研发管理-委外管理」中已登记的合同电子版，不在此重复上传
    const contractInfo = ref(null);
    const contractChecked = ref(false);
    const contractLoading = ref(false);

    const emptyForm = () => ({
      id: null, projectId: null, expenseType: '', expenseSubType: '', amount: 0, rdAmount: 0,
      expenseDate: '', description: '', attachmentUrl: '', caliberK: 0, caliberG: 0, caliberR: 0,
      billNo: '', voucherUrl: '', source: '手工录入', details: [], allocation: [],
      voucherNo: '', voucherDate: '', voucherSummary: '', accountSubject: '',
      voucherSnapshot: '', attachments: [],
      deductibleAmount: 0, deductibleSuggest: 0, deductibleReason: '', deductibleConfirmed: 0,
      // 辅助账版本由「研发支出辅助账」生成时选择，归集单只保留默认值；委外页研发形式固定
      allocationBasis: '工时占比', ledgerVersion: '2021', rdForm: fixedRdForm.value || '自主研发',
    });
    const form = reactive(emptyForm());

    function resetForm() {
      Object.assign(form, emptyForm());
      rdAmountTouched = false;
      autoBillNo.value = true;
      autoVoucherNo.value = true;
      autoNumberSeq++;
    }
    // 单据编号/记账凭证号：新建时按归属月份自动取号；用户手工改写后不再自动覆盖。
    const autoBillNo = ref(true);
    const autoVoucherNo = ref(true);
    let autoNumberSeq = 0;
    function onBillNoInput() { autoBillNo.value = false; }
    function onVoucherNoInput() { autoVoucherNo.value = false; }
    async function refreshAutoNumbers() {
      const period = String(form.expenseDate || '').slice(0, 7);
      if (!/^\d{4}-\d{2}$/.test(period)) return;
      const seq = ++autoNumberSeq;
      try {
        const d = await http.get('/api/expense-number/preview', { period: period });
        if (seq !== autoNumberSeq || form.id) return;  // 过期请求或已切到编辑态则丢弃
        if (autoBillNo.value) form.billNo = d.billNo || '';
        if (autoVoucherNo.value) form.voucherNo = d.voucherNo || '';
      } catch (e) { /* 自动取号失败不阻断录入，保存时后端仍会兜底取号 */ }
    }
    watch(() => form.expenseDate, () => {
      if (!form.id) refreshAutoNumbers();
    });
    function cfg() { return CATEGORY_CFG[form.expenseType] || { subTypes: [], nameLabel: '明细项', extra: null, tip: '' }; }
    // 明细子类：四类可配置类别从「研发费用会计配置」读取，其余三类沿用内置选项；
    // 历史单据中已停用的子类仍留在下拉首位，避免编辑时丢值。
    function typeOptions() {
      let options;
      if (CUSTOM_SUBTYPE_TYPES.indexOf(form.expenseType) >= 0) {
        options = (subtypeConfig.value[form.expenseType] || []).slice();
      } else {
        options = cfg().subTypes.slice();
      }
      const current = form.expenseSubType;
      if (current && options.indexOf(current) < 0) options.unshift(current);
      return options;
    }

    async function load() {
      loading.value = true;
      try {
        const data = await http.get('/api/expense/list', {
          projectId: query.projectId, expenseType: query.expenseType,
          period: query.period, source: query.source, auditStatus: query.auditStatus,
          page: query.page, size: query.size,
        });
        list.value = data.records || [];
        total.value = data.total || 0;
      } catch (e) { ElementPlus.ElMessage.error(e.message || '加载失败'); }
      finally { loading.value = false; }
    }
    async function loadProjects() {
      try {
        const params = { page: 1, size: 500 };
        if (projectTypeFilter.value) params.projectType = projectTypeFilter.value;
        const data = await http.get('/api/project/list', params);
        let records = data.records || [];
        // 委外费用页只关联委托研发项目；其余费用页（直接投入/折旧摊销/新品设计/其他费用）
        // 一律排除委托研发项目，避免委外项目干扰项目下拉与归属月份的起止筛选
        if (!projectTypeFilter.value) {
          records = records.filter((p) => (p.projectType || '') !== '委托研发');
        }
        projectOptions.value = records.map((p) => ({
          id: p.id, name: p.projectName, startDate: p.startDate || '', endDate: p.endDate || '',
        }));
      } catch (e) { projectOptions.value = []; }
    }
    async function loadTemplates() {
      try { templates.value = await http.get('/api/expense-doc-templates'); }
      catch (e) { templates.value = []; }
    }
    async function loadAccountConfig() {
      try {
        const d = await http.get('/api/expense-account/config');
        billNoFormat.value = d.billNoFormat || billNoFormat.value;
        voucherNoFormat.value = d.voucherNoFormat || voucherNoFormat.value;
        accountSubjects.value = (d.subjects || []).filter((s) => s.isActive);
        return d;
      } catch (e) { accountSubjects.value = []; return null; }
    }
    async function loadSubtypes() {
      try {
        const d = await http.get('/api/expense/subtypes');
        const grouped = {};
        (d.subtypes || []).forEach((s) => {
          if (!s.isActive) return;
          (grouped[s.expenseType] = grouped[s.expenseType] || []).push(s.subType);
        });
        subtypeConfig.value = grouped;
      } catch (e) { subtypeConfig.value = {}; }
    }

    // 委外页由委外管理提供合同电子版，发票由上方「发票/付款单」字段提供，附件清单不再重复列出
    const OUTSOURCE_VIRTUAL_DOCS = ['委托研发合同', '受托方发票及付款凭证'];
    // 分摊证明类资料（工时/费用/人工/自定义比例证明）：未分摊时全部隐藏，
    // 勾选分摊后仅显示当前依据对应的那一种（见 docItems 过滤）。
    function parseContractAtts(raw) {
      if (Array.isArray(raw)) return raw;
      if (typeof raw === 'string' && raw) {
        try { const arr = JSON.parse(raw); return Array.isArray(arr) ? arr : []; }
        catch (e) { return []; }
      }
      return [];
    }
    function contractAttachmentsOf(category) {
      const atts = (contractInfo.value && contractInfo.value._attachments) || [];
      return atts.filter((a) => (a.category || '其他相关资料') === category && a.url);
    }
    let contractSeq = 0;
    async function loadCommissionedContract() {
      const seq = ++contractSeq;
      contractLoading.value = true;
      contractChecked.value = false;
      contractInfo.value = null;
      try {
        if (!isOutsource.value || !form.projectId) return;
        const data = await http.get('/api/commissioned/list', {
          projectId: form.projectId, page: 1, size: 100,
        });
        if (seq !== contractSeq) return;
        const rows = (data.records || [])
          .map((r) => ({ ...r, _attachments: parseContractAtts(r.attachments) }))
          .filter((r) => r._attachments.some((a) => a.category === '合同电子版' && a.url));
        if (rows.length) {
          rows.sort((a, b) => String(b.signDate || '').localeCompare(String(a.signDate || '')));
          contractInfo.value = rows[0];
        }
      } catch (e) {
        // 查询失败按「未查到合同」处理，不阻塞其他录入
      } finally {
        if (seq === contractSeq) {
          contractLoading.value = false;
          contractChecked.value = true;
        }
      }
    }
    function gotoCommissioned() {
      dialogVisible.value = false;
      router.push('/commissioned');
    }
    function search() { query.page = 1; load(); }

    // 同一组件在多个拆分入口间复用：切换路由后重置筛选、表单并重新加载对应类别
    watch(() => route.path, () => {
      Object.assign(query, { projectId: '', expenseType: lockedQuery(), period: '', source: '', page: 1 });
      resetForm();
      detailEnabled.value = false;
      allocationEnabled.value = false;
      dialogVisible.value = false;
      detailVisible.value = false;
      load();
      loadProjects();
      // 切换费用项目入口时同步刷新要素表，保证跨入口的配置变更即时生效
      loadTemplates();
    });
    // 委外页选择项目后，实时引用该项目在委外管理中登记的合同电子版
    watch(() => form.projectId, () => { if (isOutsource.value) loadCommissionedContract(); });
    // 项目变更后：若当前归属月份不在新项目周期内则清空，避免保存超期数据（双向联动）
    watch(() => form.projectId, () => {
      if (form.projectId && form.expenseDate && !projectCoversMonth(selectedProject(), String(form.expenseDate).slice(0, 7))) {
        form.expenseDate = '';
      }
    });

    // 归属月份必须与项目起止期一致（所有费用类别统一口径）：
    // ① 未选项目时：按当年所有项目起止汇总「有项目月份」，无项目的月份禁用不可点，并在面板上标识；
    // ② 选定项目后：只禁用该项目周期外的月份；
    // ③ 选定月份后：项目下拉只显示周期覆盖该月的项目；双向变动时清理不再匹配的另一项。
    function monthOf(date) {
      return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0');
    }
    function selectedProject() { return projectOptions.value.find((p) => p.id === form.projectId) || null; }
    // 项目周期（YYYY-MM）是否覆盖指定月份
    function projectCoversMonth(pr, ym) {
      if (!pr || !ym) return true;
      const s = String(pr.startDate || '').slice(0, 7);
      const e = String(pr.endDate || '').slice(0, 7);
      if (s && ym < s) return false;
      if (e && ym > e) return false;
      return true;
    }
    // 当前页面可见项目（已按入口的委托/自研过滤）起止覆盖的月份集合，如 {2026-06..2026-12}
    const projectMonthSet = computed(() => {
      const set = new Set();
      (projectOptions.value || []).forEach((p) => {
        const s = String(p.startDate || '').slice(0, 7);
        const e = String(p.endDate || '').slice(0, 7);
        if (!s && !e) return;
        const start = s || e;
        const end = e || s;
        let [y, m] = start.split('-').map(Number);
        const [ey, em] = end.split('-').map(Number);
        let guard = 0;
        while ((y < ey || (y === ey && m <= em)) && guard++ < 240) {
          set.add(y + '-' + String(m).padStart(2, '0'));
          m += 1;
          if (m > 12) { m = 1; y += 1; }
        }
      });
      return set;
    });
    // 某月是否「有项目」：未选项目看全局集合；已选项目看该项目周期
    function monthHasProject(ym) {
      const pr = selectedProject();
      return pr ? projectCoversMonth(pr, ym) : projectMonthSet.value.has(ym);
    }
    let markTimer = null;
    function disabledExpenseMonth(date) {
      const ym = monthOf(date);
      // 月份面板每次渲染都会逐月调用 disabled-date，借此时机同步打标识（面板 teleport 到 body，
      // visible-change/panel-change 事件在部分版本不触发，这里更可靠）；防抖批量执行
      if (markTimer) clearTimeout(markTimer);
      markTimer = setTimeout(applyMonthPanelMarks, 0);
      return !monthHasProject(ym);
    }

    // Element Plus 月份面板不转发 cell-class-name，面板打开后直接给月份格加类：
    // 有项目月份加蓝色圆点标识，无项目月份灰化加删除线（不可点击）
    const monthPanelYear = ref(new Date().getFullYear());
    const MONTH_NO = { '一月': 1, '二月': 2, '三月': 3, '四月': 4, '五月': 5, '六月': 6,
      '七月': 7, '八月': 8, '九月': 9, '十月': 10, '十一月': 11, '十二月': 12 };
    function applyMonthPanelMarks() {
      // 面板 teleport 到 body；这些 ex-* 类仅本页月份面板会加，全局处理不影响其他模块
      const tds = document.querySelectorAll('.el-month-table td');
      if (!tds.length) return;
      tds.forEach((td) => {
        const text = (td.querySelector('.cell') || td).textContent.trim();
        const no = MONTH_NO[text];
        if (!no) return;
        const key = monthPanelYear.value + '-' + String(no).padStart(2, '0');
        const has = monthHasProject(key);
        td.classList.toggle('ex-has-project-month', has);
        td.classList.toggle('ex-no-project-month', !has);
        td.title = has ? key + '：有研发项目（可选）' : key + '：当年无项目覆盖（不可选）';
      });
    }
    function markSoon() {
      Vue.nextTick(() => { setTimeout(applyMonthPanelMarks, 60); });
    }
    function onExpenseMonthPanelChange(d) {
      if (!d) return;
      monthPanelYear.value = new Date(d).getFullYear();
      markSoon();
    }
    function onExpenseMonthVisible(visible) {
      if (visible) markSoon();
    }
    // 归属月份 → 只显示周期覆盖该月的项目
    const monthFilteredProjectOptions = computed(() => {
      const ym = String(form.expenseDate || '').slice(0, 7);
      if (!ym) return projectOptions.value;
      return projectOptions.value.filter((p) => projectCoversMonth(p, ym));
    });
    function onExpenseMonthChange() {
      if (form.projectId && !projectCoversMonth(selectedProject(), String(form.expenseDate || '').slice(0, 7))) {
        form.projectId = null;
        ElementPlus.ElMessage.warning('所选月份不在项目周期内，请重新选择项目');
      }
    }

    // 归集单弹窗可移动 + 可缩放：移动用 el-dialog 的 draggable（拖标题栏），
    // 缩放用右下角手柄（Element Plus 2.7.8 的 dialog 没有原生 resizable 属性）。
    function onExpenseDialogOpened() {
      const dlg = document.querySelector('.expense-edit-dialog');
      if (!dlg || dlg.__rdResizeReady) return;
      dlg.__rdResizeReady = true;
      const handle = document.createElement('div');
      handle.className = 'dlg-resize-handle';
      handle.title = '拖动调整窗口大小';
      dlg.appendChild(handle);
      handle.addEventListener('mousedown', (e) => {
        e.preventDefault(); e.stopPropagation();
        const rect = dlg.getBoundingClientRect();
        const start = { x: e.clientX, y: e.clientY, w: rect.width, h: rect.height };
        document.body.style.userSelect = 'none';
        document.body.style.cursor = 'nwse-resize';
        const onMove = (ev) => {
          const w = Math.min(Math.max(680, start.w + ev.clientX - start.x), window.innerWidth - 24);
          const h = Math.min(Math.max(420, start.h + ev.clientY - start.y), Math.floor(window.innerHeight * 0.92));
          dlg.style.width = Math.round(w) + 'px';
          dlg.style.height = Math.round(h) + 'px';
        };
        const onUp = () => {
          document.removeEventListener('mousemove', onMove);
          document.removeEventListener('mouseup', onUp);
          document.body.style.userSelect = '';
          document.body.style.cursor = '';
        };
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
      });
    }

    async function openAdd() {
      resetForm();
      if (lockedTypes.value) form.expenseType = lockedTypes.value[0];
      // 所有费用类别默认按「一笔费用、不分摊」录入，用户按需勾选后再展开对应表格
      detailEnabled.value = false;
      allocationEnabled.value = false;
      // 每次打开都重新拉取附件要求、会计配置与明细子类，保证配置变更即时生效（所有费用类别一致）
      await loadTemplates();
      await loadSubtypes();
      await loadAccountConfig();
      // 单据编号/记账凭证号在选定「归属月份」后按该月库内序号自动填充，此处不预填
      dialogVisible.value = true;
    }
    function formTypeOptions() { return lockedTypes.value || EXPENSE_TYPES; }
    async function openEdit(row) {
      try {
        // 与单据并行拉取归集要素与明细子类，保证必传/可选配置变更即时生效
        await loadTemplates();
        await loadSubtypes();
        const d = await http.get('/api/expense/' + row.id);
        Object.assign(form, emptyForm(), d);
        rdAmountTouched = false;
        // 编辑历史单据保留原编号，不随归属月份重新取号
        autoBillNo.value = false;
        autoVoucherNo.value = false;
        autoNumberSeq++;
        // 历史单据若未存研发金额，按凭证金额回填显示（后端迁移也会兜底）
        if (d.rdAmount === undefined || d.rdAmount === null) {
          form.rdAmount = Number(form.amount || 0);
        } else if (Math.abs(Number(d.rdAmount) - Number(d.amount)) > 0.01) {
          // 历史单据研发金额与凭证金额不一致，说明用户曾手工调整过，
          // 标记为已修改，避免编辑时再改凭证金额把原差异覆盖掉。
          rdAmountTouched = true;
        }
        // 归属月份统一为 YYYY-MM（历史单据 expenseDate 为 YYYY-MM-DD，month 选择器需截断）
        form.expenseDate = String(form.expenseDate || '').slice(0, 7);
        // 历史明细来源归一到新口径（手工→手工录入，人工费自动分摊→自动分摊）
        (form.details || []).forEach((row) => { row.source = sourceLabel(row.source); });
        form.source = sourceLabel(form.source);
        // 委外页研发形式不可选，编辑时沿用固定值，避免历史数据带出不匹配的选项
        if (fixedRdForm.value) form.rdForm = fixedRdForm.value;
        else if (RD_FORMS.indexOf(form.rdForm) < 0) form.rdForm = '自主研发';
        // 编辑已有单据时按实际数据恢复开关：有明细/分摊数据才展开对应表格
        detailEnabled.value = (form.details || []).length > 0;
        allocationEnabled.value = (form.allocation || []).length > 0;
        dialogVisible.value = true;
      } catch (e) { ElementPlus.ElMessage.error(e.message || '加载单据失败'); }
    }
    async function showDetail(row) {
      // 生产经营分摊虚拟行：不落库，取所属主单的完整详情（明细/分摊/附件/审核记录），
      // 仅把金额口径切到本行分摊额，研发金额与加计扣除均不计
      if (row && row._virtualProduction) {
        try {
          const d = await http.get('/api/expense/' + (row._masterId || row.id));
          const allocAmt = Number(row.amount) || 0;
          currentDetail.value = {
            ...d,
            _productionOnly: true,
            _allocRow: row._alloc || null,
            masterAmount: d.amount,
            masterRdAmount: d.rdAmount,
            amount: allocAmt,
            rdAmount: 0,
            deductibleAmount: 0,
            deductibleSuggest: 0,
            isVoucherOnly: 0,
            parentId: 0,
          };
          detailVisible.value = true;
        } catch (e) { ElementPlus.ElMessage.error(e.message || '加载详情失败'); }
        return;
      }
      try { currentDetail.value = await http.get('/api/expense/' + row.id); detailVisible.value = true; }
      catch (e) { ElementPlus.ElMessage.error(e.message || '加载详情失败'); }
    }
    // 详情分摊表：生产经营分摊行高亮，便于定位当前查看的那一条
    function detailAllocRowClass({ row }) {
      const d = currentDetail.value;
      if (!d || !d._productionOnly || !d._allocRow) return '';
      const a = d._allocRow;
      const sameType = (row.targetType || '') === (a.targetType || '');
      const sameName = (row.targetName || '') === (a.targetName || '');
      const sameAmt = Math.abs(Number(row.amount || 0) - Number(a.amount || 0)) < 0.005;
      return sameType && sameName && sameAmt ? 'rd-expense-production-row' : '';
    }

    // 分摊表金额合计：研发项目部分 / 生产经营（非研发）部分
    function allocProdSum() {
      const alloc = Array.isArray(form.allocation) ? form.allocation : [];
      return alloc.reduce((s, a) => s + (
        a && (Number(a.amount) || 0) > 0 && (a.targetType === 'production' || (!a.targetType && !a.projectId))
          ? (Number(a.amount) || 0) : 0), 0);
    }
    function allocRdSum() {
      const alloc = Array.isArray(form.allocation) ? form.allocation : [];
      return alloc.reduce((s, a) => s + (
        a && (Number(a.amount) || 0) > 0 && a.targetType !== 'production' && a.projectId
          ? (Number(a.amount) || 0) : 0), 0);
    }
    // 加计扣除判定基数：分摊到生产经营的部分不参与加计扣除。
    // 存在生产经营分摊时，用「分摊到研发项目的金额合计」替代「其中研发金额」测算。
    function deductBase() {
      if (allocProdSum() > 0) return Math.round(allocRdSum() * 100) / 100;
      return Number(form.rdAmount || 0);
    }
    const deductBaseAmount = computed(() => deductBase());

    // 费用类别 / 研发金额 / 分摊表变化时重算规则建议（防抖，避免逐键请求）
    let suggestSeq = 0;
    async function refreshSuggestion() {
      const seq = ++suggestSeq;
      const base = deductBase();
      if (!form.expenseType) return;
      if (!base) {
        form.deductibleSuggest = 0;
        if (!form.deductibleConfirmed) form.deductibleAmount = 0;
        return;
      }
      try {
        const r = await http.get('/api/expense/deduction-suggest', {
          expenseType: form.expenseType, amount: base,
        });
        if (seq !== suggestSeq) return;
        form.deductibleSuggest = r.suggest || 0;
        // 未在界面上手工确认过时，用建议金额回填；已确认则保留人工值
        if (!form.deductibleConfirmed) {
          // 可加计不得超过研发口径基数（超出的部分为分摊到生产经营的费用）
          form.deductibleAmount = Math.min(Number(r.suggest || 0), base);
        } else if (Number(form.deductibleAmount || 0) > base + 0.01) {
          // 已人工确认但金额超过研发口径（多为历史数据含非研发分摊）：收敛到上限并提示复核
          form.deductibleAmount = base;
          ElementPlus.ElMessage.warning(
            '原可加计扣除金额含分摊到生产经营的部分，已按研发口径调整为 ' + fmt(base) + ' 元，请复核');
        }
      } catch (e) { /* 规则接口失败不阻塞录入 */ }
    }
    let suggestTimer = null;
    function scheduleSuggestion() {
      if (suggestTimer) clearTimeout(suggestTimer);
      suggestTimer = setTimeout(() => { refreshSuggestion(); }, 180);
    }
    watch(() => [form.expenseType, form.rdAmount, form.allocation], scheduleSuggestion, { deep: true });
    function confirmDeduction() {
      form.deductibleConfirmed = 1;
      ElementPlus.ElMessage.success('已按当前金额确认加计扣除判定');
    }

    // 归集要素清单（按当前类别，含必传+可选，按 sortOrder 排序），随「研发费用附件要求」表动态变更
    const docItems = computed(() => templates.value.filter(
      (t) => t.expenseType === form.expenseType
        && !(isOutsource.value && OUTSOURCE_VIRTUAL_DOCS.indexOf(t.docName) >= 0)
        // 分摊证明类：未分摊时隐藏；分摊时只显示当前依据对应的那一种
        && (ALLOC_DOCS.indexOf(t.docName) < 0
          || (allocationEnabled.value && t.docName === allocDoc.value)),
    ));
    // 关键必传子集：用于保存校验，可选项不拦截
    const requiredDocs = computed(() => docItems.value.filter((t) => t.required));
    const providedCategories = computed(() => new Set((form.attachments || []).map((a) => a.category)));
    function docProvided(name) { return providedCategories.value.has(name); }
    function missingDocs() { return requiredDocs.value.filter((d) => !docProvided(d.docName)).map((d) => d.docName); }

    function validateBeforeSave() {
      if (!form.projectId || !form.expenseType || !form.expenseDate) {
        ElementPlus.ElMessage.warning('请选择归属月份、项目、费用类型'); return false;
      }
      // 归属月份须在项目起止期内（所有费用类别统一口径，与后端双重校验）
      const pr = selectedProject();
      if (pr && !projectCoversMonth(pr, String(form.expenseDate).slice(0, 7))) {
        ElementPlus.ElMessage.warning('归属月份须在项目「' + pr.name + '」周期内（'
          + (pr.startDate || '不限') + ' 至 ' + (pr.endDate || '不限') + '）'); return false;
      }
      const rdAmt = Number(form.rdAmount || 0);
      if (rdAmt < 0 || rdAmt > Number(form.amount || 0) + 0.01) {
        ElementPlus.ElMessage.warning('其中研发金额须在 0 与凭证金额之间'); return false;
      }
      if (isOutsource.value) {
        if (!voucherFiles('voucherSnapshot').length) {
          ElementPlus.ElMessage.warning('请在附件资料中上传凭证快照'); return false;
        }
        if (!voucherFiles('voucherUrl').length) {
          ElementPlus.ElMessage.warning('请在附件资料中上传发票/付款单'); return false;
        }
        if (contractLoading.value) {
          ElementPlus.ElMessage.warning('正在查询委外合同信息，请稍候'); return false;
        }
        if (!contractInfo.value) {
          ElementPlus.ElMessageBox.alert(
            '首先在研发管理-委外管理中登记委外合同信息才能登记相关委外费用',
            '无法保存委外费用',
            { type: 'warning', confirmButtonText: '前往委外管理', showCancelButton: true, cancelButtonText: '知道了' },
          ).then(() => gotoCommissioned()).catch(() => {});
          return false;
        }
      }
      // 有明细录入时，各行金额合计必须等于凭证金额（优先于附件校验提示，便于先修正金额）
      if (detailEnabled.value && form.details && form.details.length) {
        const dsum = detailSum();
        if (Math.abs(dsum - Number(form.amount || 0)) > 0.01) {
          ElementPlus.ElMessage.warning('明细合计 ' + dsum.toFixed(2) + ' 与凭证金额 ' + Number(form.amount || 0).toFixed(2) + ' 不一致，请调整明细或点击「用明细合计填入凭证金额」');
          return false;
        }
      }
      const miss = missingDocs();
      if (miss.length) {
        ElementPlus.ElMessage.warning('缺少关键资料：' + miss.join('、')); return false;
      }
      if (allocationEnabled.value && form.allocation && form.allocation.length) {
        const sum = form.allocation.reduce((s, a) => s + (Number(a.amount) || 0), 0);
        if (Math.abs(sum - form.amount) > 0.01) {
          ElementPlus.ElMessage.warning('分摊表合计 ' + sum.toFixed(2) + ' 与凭证金额 ' + form.amount + ' 不一致');
          return false;
        }
      }
      // 可加计扣除上限按研发口径：分摊到生产经营的部分不计加计扣除
      const ded = Number(form.deductibleAmount) || 0;
      const dedCap = deductBaseAmount.value;
      if (ded > dedCap + 0.01) {
        ElementPlus.ElMessage.warning(allocProdSum() > 0
          ? ('可加计扣除金额不能大于研发口径金额 ' + fmt(dedCap) + ' 元（分摊到生产经营的部分不计加计扣除）')
          : '可加计扣除金额不能大于其中研发金额');
        return false;
      }
      if (Math.abs(ded - dedCap) > 0.01 && !form.deductibleReason) {
        ElementPlus.ElMessage.warning('仅部分可加计扣除时，请填写判定原因'); return false;
      }
      return true;
    }

    async function save() {
      if (!validateBeforeSave()) return;
      saving.value = true;
      try {
        const payload = { ...form };
        // 未勾选的表格不提交数据：关闭明细录入/费用分摊后，该笔费用视为单笔、不分摊
        if (!detailEnabled.value) payload.details = [];
        if (!allocationEnabled.value) payload.allocation = [];
        if (form.id) await http.put('/api/expense', payload);
        else await http.post('/api/expense', payload);
        ElementPlus.ElMessage.success('费用归集单已保存');
        dialogVisible.value = false;
        load();
      } catch (e) { ElementPlus.ElMessage.error(e.message || '保存失败'); }
      finally { saving.value = false; }
    }

    async function remove(row) {
      try {
        await ElementPlus.ElMessageBox.confirm('确认删除该费用归集单吗？', '提示', { type: 'warning' });
        await http.del('/api/expense/' + row.id);
        ElementPlus.ElMessage.success('已删除'); load();
      } catch (e) {
        if (e !== 'cancel' && e && e.message) ElementPlus.ElMessage.error(e.message);
      }
    }

    // ---------- 审核：单条审核 / 单条取消审核 / 一键审核 ----------
    function refreshAfterAudit() {
      load();
      if (detailVisible.value && currentDetail.value) showDetail(currentDetail.value);
    }
    async function auditOne(row) {
      try {
        await ElementPlus.ElMessageBox.confirm(auditTip(row), '审核确认', { type: 'warning' });
        const r = await http.post('/api/expense/audit', { ids: [row.id] });
        ElementPlus.ElMessage.success('已审核 ' + ((r && r.count) || 0) + ' 条归集单');
        refreshAfterAudit();
      } catch (e) {
        if (e !== 'cancel' && e && e.message) ElementPlus.ElMessage.error(e.message);
      }
    }
    async function auditAll() {
      try {
        const r = await http.post('/api/expense/audit-all', {
          projectId: query.projectId, expenseType: query.expenseType,
          period: query.period, source: query.source,
        });
        const n = (r && r.count) || 0;
        ElementPlus.ElMessage.success(n ? ('已一键审核 ' + n + ' 条归集单') : '当前筛选范围内没有待审核归集单');
        load();
      } catch (e) { ElementPlus.ElMessage.error(e.message || '一键审核失败'); }
    }
    const revokeVisible = ref(false);
    const revokeTarget = ref(null);
    const revokeReason = ref('');
    const revoking = ref(false);
    function openRevoke(row) {
      revokeTarget.value = row;
      revokeReason.value = '';
      revokeVisible.value = true;
    }
    function revokeHint() { return revokeTip(revokeTarget.value); }
    async function submitRevoke() {
      if (!revokeReason.value.trim()) {
        ElementPlus.ElMessage.warning('请填写取消审核原因'); return;
      }
      revoking.value = true;
      try {
        const r = await http.post('/api/expense/revoke', {
          ids: [revokeTarget.value.id], reason: revokeReason.value.trim(),
        });
        ElementPlus.ElMessage.success('已取消审核 ' + ((r && r.count) || 0) + ' 条归集单');
        revokeVisible.value = false;
        refreshAfterAudit();
      } catch (e) { ElementPlus.ElMessage.error(e.message || '取消审核失败'); }
      finally { revoking.value = false; }
    }

    // ---------- 附件上传 ----------
    function uploadTo(file, field) {
      const fd = new FormData();
      fd.append('file', file);
      return fetch('/api/file/upload', {
        method: 'POST', headers: { Authorization: 'Bearer ' + getToken() }, body: fd,
      }).then((r) => r.json()).then((data) => {
        if (data.code !== 200) throw new Error(data.message || '上传失败');
        form[field] = data.data.url;
        ElementPlus.ElMessage.success('上传成功');
      }).catch((e) => ElementPlus.ElMessage.error(e.message || '上传失败'));
    }
    async function uploadDoc(file, category) {
      // el-upload 多选时会对每个文件单独调用一次 http-request，这里兼容单文件与文件数组
      const files = Array.isArray(file) ? file : [file];
      let okCount = 0;
      for (const f of files) {
        const fd = new FormData();
        fd.append('file', f);
        try {
          const res = await fetch('/api/file/upload', {
            method: 'POST', headers: { Authorization: 'Bearer ' + getToken() }, body: fd,
          });
          const data = await res.json();
          if (data.code !== 200) throw new Error(data.message || '上传失败');
          form.attachments.push({ category: category, name: f.name, url: data.data.url, size: data.data.size });
          okCount += 1;
        } catch (e) {
          ElementPlus.ElMessage.error((f.name || '文件') + ' 上传失败：' + (e.message || ''));
        }
      }
      if (okCount) ElementPlus.ElMessage.success('已上传 ' + okCount + ' 个文件：' + category);
    }
    function removeDoc(i) { form.attachments.splice(i, 1); }
    // 某资料类别下已上传的文件（带原数组下标，便于就地删除）
    function docsOf(category) {
      return (form.attachments || [])
        .map((a, i) => ({ ...a, _idx: i }))
        .filter((a) => (a.category || '') === category);
    }

    // ---------- 凭证快照 / 发票付款单：多文件 + 就地删除 ----------
    // 这两个字段历史上是单值（voucherSnapshot/voucherUrl），现在同时把文件写入 attachments，
    // 单值字段保留"主文件"url，兼容后端必传校验、详情展示与辅助账。
    const VOUCHER_CAT = { voucherSnapshot: '凭证快照', voucherUrl: '发票/付款单' };
    const voucherFields = [
      { field: 'voucherSnapshot', label: '凭证快照' },
      { field: 'voucherUrl', label: '发票/付款单' },
    ];
    function voucherFiles(field) {
      const cat = VOUCHER_CAT[field];
      const list = docsOf(cat);
      // 兼容历史单据：只有单值字段、attachments 里没有对应类别时补一条虚拟项
      if (form[field] && !list.some((a) => a.url === form[field])) {
        list.unshift({
          category: cat,
          name: field === 'voucherSnapshot' ? '凭证快照' : '发票/付款单',
          url: form[field], _idx: -1, _legacy: true,
        });
      }
      return list;
    }
    async function uploadVoucher(file, field) {
      const cat = VOUCHER_CAT[field];
      const files = Array.isArray(file) ? file : [file];
      let ok = 0;
      for (const f of files) {
        const fd = new FormData();
        fd.append('file', f);
        try {
          const res = await fetch('/api/file/upload', {
            method: 'POST', headers: { Authorization: 'Bearer ' + getToken() }, body: fd,
          });
          const data = await res.json();
          if (data.code !== 200) throw new Error(data.message || '上传失败');
          form.attachments.push({ category: cat, name: f.name, url: data.data.url, size: data.data.size });
          if (!form[field]) form[field] = data.data.url;
          ok += 1;
        } catch (e) {
          ElementPlus.ElMessage.error((f.name || '文件') + ' 上传失败：' + (e.message || ''));
        }
      }
      if (ok) ElementPlus.ElMessage.success('已上传 ' + ok + ' 个文件：' + cat);
    }
    function removeVoucherFile(a, field) {
      const wasPrimary = form[field] === a.url;
      if (a._idx >= 0) form.attachments.splice(a._idx, 1);
      if (wasPrimary) form[field] = '';
      const rest = voucherFiles(field);
      form[field] = rest.length ? rest[0].url : '';
    }

    // ---------- 分类明细表 ----------
    function addDetail() {
      const row = { name: '', source: '手工录入', amount: 0, remark: '' };
      const cfgExtra = cfg().extra;
      if (cfgExtra) row[cfgExtra.key] = cfgExtra.type === 'number' ? 0 : '';
      form.details.push(row);
    }
    function removeDetail(i) { form.details.splice(i, 1); }
    function detailSum() { return (form.details || []).reduce((s, d) => s + (Number(d.amount) || 0), 0); }
    function fillAmountFromDetails() { form.amount = Number(detailSum().toFixed(2)); }

    // ---------- 分摊表（项目 / 生产经营） ----------
    function addAllocation() {
      form.allocation.push({ targetType: 'project', projectId: null, targetName: '',
        amount: 0, basis: form.allocationBasis || '工时占比', baseValue: 0, ratio: 0, proof: [] });
    }
    function removeAllocation(i) { form.allocation.splice(i, 1); }
    // 分摊行工时证明：文件同时写入 attachments（category=工时证明），供归集要素必传校验与统一查看
    async function uploadAllocationProof(file, row) {
      const files = Array.isArray(file) ? file : [file];
      row.proof = row.proof || [];
      let ok = 0;
      for (const f of files) {
        const fd = new FormData();
        fd.append('file', f);
        try {
          const res = await fetch('/api/file/upload', {
            method: 'POST', headers: { Authorization: 'Bearer ' + getToken() }, body: fd,
          });
          const data = await res.json();
          if (data.code !== 200) throw new Error(data.message || '上传失败');
          const item = { category: allocDoc.value, name: f.name, url: data.data.url, size: data.data.size };
          form.attachments.push(item);
          row.proof.push({ name: f.name, url: data.data.url });
          ok += 1;
        } catch (e) {
          ElementPlus.ElMessage.error((f.name || '文件') + ' 上传失败：' + (e.message || ''));
        }
      }
      if (ok) ElementPlus.ElMessage.success('已上传 ' + ok + ' 个' + allocDoc.value + '文件');
    }
    function removeAllocationProof(row, p) {
      row.proof = (row.proof || []).filter((x) => x.url !== p.url);
      const i = form.attachments.findIndex((a) => a.url === p.url && ALLOC_DOCS.indexOf(a.category) >= 0);
      if (i >= 0) form.attachments.splice(i, 1);
    }
    function allocSum() { return (form.allocation || []).reduce((s, a) => s + (Number(a.amount) || 0), 0); }
    // 按所选依据的基数值自动计算占比与金额（尾差计入最后一行）
    function autoSplitByBasis() {
      const rows = form.allocation || [];
      if (!rows.length || form.amount <= 0) return;
      const manual = form.allocationBasis === '自定义比例';
      if (manual) {
        const rsum = rows.reduce((s, a) => s + (Number(a.ratio) || 0), 0);
        if (Math.abs(rsum - 100) > 0.01) {
          ElementPlus.ElMessage.warning('自定义比例各行占比之和须为 100%（当前 ' + rsum.toFixed(1) + '%）');
          return;
        }
        let running = 0;
        rows.forEach((a, i) => {
          a.amount = i === rows.length - 1 ? Number((form.amount - running).toFixed(2))
            : Number((form.amount * (Number(a.ratio) || 0) / 100).toFixed(2));
          running += a.amount;
        });
        return;
      }
      const baseSum = rows.reduce((s, a) => s + (Number(a.baseValue) || 0), 0);
      if (baseSum <= 0) {
        ElementPlus.ElMessage.warning('请先填写各行' + basisLabel.value + '基数，再自动分摊'); return;
      }
      let running = 0;
      rows.forEach((a, i) => {
        a.ratio = Number(((Number(a.baseValue) || 0) / baseSum * 100).toFixed(2));
        a.amount = i === rows.length - 1 ? Number((form.amount - running).toFixed(2))
          : Number((form.amount * (Number(a.baseValue) || 0) / baseSum).toFixed(2));
        running += a.amount;
      });
    }
    function onTargetTypeChange(row) {
      if (row.targetType === 'project') row.targetName = '';
      else row.projectId = null;
    }

    // 主单（凭证合并展示）：isVoucherOnly=1，仅用于合并展示，不计入研发费用统计与辅助账
    function isMaster(row) {
      return !!(row && row.isVoucherOnly && !row.parentId && !row._virtualProduction);
    }
    // 自动分摊子记录：只能看详情，审核/编辑/删除均随主单联动
    function isChild(row) { return !!(row && row.parentId && !row._virtualProduction); }
    function childCount(row) {
      if (!row) return 0;
      const pid = isChild(row) ? row.parentId : row.id;
      return list.value.filter((x) => x.parentId === pid).length;
    }
    function auditTip(row) {
      if (!isMaster(row)) return '确认审核该费用归集单吗？审核完成后将不能再编辑。';
      const n = childCount(row);
      return '确认审核该主归集单吗？' + (n ? ('其下 ' + n + ' 条自动分摊项目将同步审核。') : '')
        + '本行仅作合并展示，不计入研发费用统计与辅助账。';
    }
    function revokeTip(row) {
      if (!isMaster(row)) return '';
      const n = childCount(row);
      return '取消审核后，' + (n ? ('其下 ' + n + ' 条自动分摊项目将同步取消审核，') : '')
        + '该主归集单将恢复可编辑。';
    }
    function rowClass({ row }) {
      if (row && row._virtualProduction) return 'rd-expense-production-row';
      if (isChild(row)) return 'rd-expense-child-row';
      if (isMaster(row)) return 'rd-expense-master-row';
      return '';
    }
    function parseJson(v) { return Array.isArray(v) ? v : []; }
    function fmt(n) {
      if (n === undefined || n === null) return '0.00';
      return Number(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }
    function projectName(id) {
      const p = projectOptions.value.find((x) => x.id === id);
      return p ? p.name : ('项目#' + id);
    }
    // 列表「项目」列口径：凡是有费用的项目都显示——
    // ①单据手工录入时关联的主项目；②分摊表中实际分摊到金额（>0）的研发项目。
    // 两者合并去重，分摊表中金额为 0 的行不显示（未实际分摊）。
    function rowProjectText(row) {
      const names = [];
      if (row && row.projectId && (Number(row.amount) || 0) > 0) {
        names.push(projectName(row.projectId));
      }
      let alloc = row && row.allocation;
      if (typeof alloc === 'string') {
        try { alloc = JSON.parse(alloc || '[]'); } catch (e) { alloc = []; }
      }
      if (Array.isArray(alloc)) {
        alloc.forEach((a) => {
          if (a && a.targetType !== 'production' && a.projectId && (Number(a.amount) || 0) > 0) {
            const n = projectName(a.projectId);
            if (names.indexOf(n) < 0) names.push(n);
          }
        });
      }
      return names.length ? names.join('、') : '—';
    }
    // 生产经营（非研发）分摊行：主单 allocation 中 targetType=production（或未选项目）且金额>0 的行。
    // 这些费用不计入研发费用统计与加计扣除，仅在合并项目列做展示提示。
    function productionRows(row) {
      let alloc = row && row.allocation;
      if (typeof alloc === 'string') {
        try { alloc = JSON.parse(alloc || '[]'); } catch (e) { alloc = []; }
      }
      if (!Array.isArray(alloc)) return [];
      return alloc.filter((a) => a && (Number(a.amount) || 0) > 0
        && (a.targetType === 'production' || (!a.targetType && !a.projectId)));
    }
    function rowProductionText(row) {
      return productionRows(row).map((a) => a.targetName || '生产经营').join('、');
    }
    function rowProductionAmount(row) {
      return productionRows(row).reduce((s, a) => s + (Number(a.amount) || 0), 0);
    }
    // 分摊表中研发项目分摊合计（不含生产经营行）
    function allocRdTotal(row) {
      let alloc = row && row.allocation;
      if (typeof alloc === 'string') {
        try { alloc = JSON.parse(alloc || '[]'); } catch (e) { alloc = []; }
      }
      if (!Array.isArray(alloc)) return 0;
      return alloc.filter((a) => a && a.targetType !== 'production' && a.projectId
        && (Number(a.amount) || 0) > 0).reduce((s, a) => s + (Number(a.amount) || 0), 0);
    }
    // 主单是否含生产经营（非研发）分摊：只有这种情况才需要切换研发口径展示
    function hasProduction(row) { return isMaster(row) && rowProductionAmount(row) > 0; }
    // 「其中研发金额」展示口径：主单存在生产经营分摊时取分摊到研发项目的合计，
    // 其余情况沿用单据自身的其中研发金额（列表已由后端算好 effectiveRdAmount）
    function rowRdAmount(row) {
      if (!row) return 0;
      if (row.effectiveRdAmount !== null && row.effectiveRdAmount !== undefined) return row.effectiveRdAmount;
      if (hasProduction(row)) return allocRdTotal(row);
      return (row.rdAmount !== null && row.rdAmount !== undefined) ? row.rdAmount : row.amount;
    }
    // 「可加计扣除」展示口径：含生产经营分摊时，主单可加计额本身已按研发口径封顶，
    // 上限取「研发项目分摊合计」（不再按占比二次折算，否则会重复缩水）
    function rowDeductible(row) {
      if (!row) return 0;
      if (row.effectiveDeductible !== null && row.effectiveDeductible !== undefined) return row.effectiveDeductible;
      if (hasProduction(row)) {
        return Math.min(Number(row.deductibleAmount || 0), allocRdTotal(row));
      }
      return row.deductibleAmount;
    }
    // 列表渲染数据：在主单下方插入「生产经营分摊」灰色只读行。
    // 该行不落库、不计入研发费用与加计扣除，仅用于展示非研发分摊的存在与金额；
    // 只影响表格渲染，不参与分页（total 仍取接口返回值）。
    const tableRows = computed(() => {
      const rows = [];
      (list.value || []).forEach((row) => {
        rows.push(row);
        if (!hasProduction(row)) return;
        productionRows(row).forEach((a, i) => {
          rows.push({
            ...row,
            id: 'prod-' + row.id + '-' + i,
            _virtualProduction: true,
            _masterId: row.id,
            _alloc: a,
            parentId: 0,
            projectId: null,
            amount: Number(a.amount) || 0,
            rdAmount: 0,
            deductibleAmount: 0,
            effectiveRdAmount: 0,
            effectiveDeductible: 0,
            deductibleSuggest: 0,
            source: '非研发分摊',
            allocation: JSON.stringify([a]),
            targetName: a.targetName || '生产经营',
            allocRatio: a.ratio,
            allocBasisLabel: a.basis,
          });
        });
      });
      return rows;
    });

    onMounted(() => { load(); loadProjects(); loadTemplates(); loadAccountConfig(); loadSubtypes(); });

    return {
      loading, list, total, query, dialogVisible, detailVisible, saving, form,
      projectOptions, currentDetail, templates, canEdit, canAudit, lockedTypes, pageTitle,
      accountSubjects, billNoFormat, voucherNoFormat,
      isOutsource, fixedRdForm, detailEnabled, allocationEnabled, sectionNos,
      contractInfo, contractChecked, contractLoading, contractAttachmentsOf,
      gotoCommissioned, loadCommissionedContract,
      expenseTypes: EXPENSE_TYPES, allocBasis: ALLOC_BASIS, rdForms: RD_FORMS, ledgerVersions: LEDGER_VERSIONS,
      detailSources: DETAIL_SOURCES, sourceLabel, ALLOC_BASIS_DOC, onRdAmountInput, onAmountChange,
      onBillNoInput, onVoucherNoInput,
      load, search, openAdd, openEdit, showDetail, save, remove,
      auditOne, auditAll, openRevoke, submitRevoke, revokeVisible, revokeTarget, revokeReason, revoking,
      uploadTo, uploadDoc, removeDoc, docsOf,
      onExpenseDialogOpened,
      voucherFiles, uploadVoucher, removeVoucherFile, voucherFields,
      formTypeOptions, cfg, typeOptions, docItems, requiredDocs, docProvided, missingDocs, confirmDeduction, refreshSuggestion,
      allocProdSum, allocRdSum, deductBaseAmount,
      addDetail, removeDetail, detailSum, fillAmountFromDetails,
      addAllocation, removeAllocation, allocSum, autoSplitByBasis, onTargetTypeChange,
      basisLabel, allocDoc, uploadAllocationProof, removeAllocationProof,
      parseJson, fmt, projectName, rowProjectText, rowProductionText, rowProductionAmount,
      tableRows, hasProduction, rowRdAmount, rowDeductible, allocRdTotal, detailAllocRowClass,
      isMaster, isChild, childCount, rowClass, revokeHint,
      selectedProject, disabledExpenseMonth, monthFilteredProjectOptions,
      onExpenseMonthChange, projectCoversMonth, monthPanelYear,
      onExpenseMonthPanelChange, onExpenseMonthVisible,
    };
  },
  template: `
  <el-card class="page-card" shadow="never">
    <template #header>
      <div class="card-header">
        <span>{{ pageTitle }}</span>
        <div style="display:flex;gap:8px">
          <el-button v-if="canAudit" class="rd-audit-all-btn" @click="auditAll">一键审核</el-button>
          <el-button type="primary" :disabled="!canEdit" @click="openAdd">新建归集单</el-button>
        </div>
      </div>
    </template>
    <el-alert type="info" :closable="false" show-icon style="margin-bottom:16px"
      title="本模块不做会计核算，仅摘录会计系统已核算的凭证事实并重新处理形成研发费用辅助账。每笔费用须登记凭证信息、快照与附件，按类别判定可加计扣除金额，共用费用按分摊表分摊至研发项目/生产经营。" />
    <div class="page-toolbar">
      <el-select v-model="query.projectId" placeholder="项目" clearable filterable style="width:200px" @change="search">
        <el-option v-for="p in projectOptions" :key="p.id" :label="p.name" :value="p.id" />
      </el-select>
      <el-select v-if="!lockedTypes" v-model="query.expenseType" placeholder="费用类别" clearable style="width:150px" @change="search">
        <el-option v-for="t in expenseTypes" :key="t" :label="t" :value="t" />
      </el-select>
      <div v-else style="display:flex;align-items:center">
        <span style="color:var(--rd-muted);font-size:13px;margin-right:8px">费用类别</span>
        <el-tag v-for="t in lockedTypes" :key="t" type="primary" size="small" style="margin-right:6px">{{ t }}</el-tag>
      </div>
      <el-date-picker :editable="true" v-model="query.period" type="month" value-format="YYYY-MM" placeholder="选择或输入，如 2026-11" style="width:150px" @change="search" />
      <el-select v-model="query.source" placeholder="来源" clearable style="width:140px" @change="search">
        <el-option label="手工录入" value="手工录入" /><el-option label="自动分摊" value="自动分摊" />
      </el-select>
      <el-select v-model="query.auditStatus" placeholder="审核状态" clearable style="width:130px" @change="search">
        <el-option label="待审核" value="待审核" /><el-option label="已审核" value="已审核" />
      </el-select>
      <el-button type="primary" @click="search">查询</el-button>
    </div>
    <el-table :data="tableRows" border stripe v-loading="loading" empty-text="暂无费用归集单"
      :row-class-name="rowClass">
      <el-table-column prop="expenseDate" label="归属月份" min-width="100" />
      <el-table-column label="凭证号" min-width="110"><template #default="{row}">{{ row.voucherNo || row.billNo || '—' }}</template></el-table-column>
      <el-table-column label="项目" min-width="170" show-overflow-tooltip>
        <template #default="{row}">
          <template v-if="isMaster(row)">
            <el-tag size="small" type="warning" effect="plain">合并项目</el-tag>
            <span style="margin-left:6px">{{ rowProjectText(row) }}</span>
            <el-tooltip v-if="rowProductionText(row)" placement="top"
              content="分摊到生产经营的部分不计入研发费用统计与加计扣除，明细见下方「生产经营」行">
              <el-tag size="small" type="info" effect="plain" style="margin-left:6px">含非研发分摊</el-tag>
            </el-tooltip>
          </template>
          <template v-else-if="row._virtualProduction">
            <span style="color:var(--rd-muted);margin-right:4px">└</span>
            <span style="color:var(--rd-muted)">生产经营：{{ row.targetName }}</span>
            <el-tag size="small" type="info" effect="plain" style="margin-left:6px">非研发</el-tag>
            <el-tooltip placement="top"
              content="分摊到生产经营的费用不计入研发费用统计与加计扣除，不生成独立研发费用记录">
              <span style="margin-left:4px;color:var(--rd-muted);font-size:12px">ⓘ</span>
            </el-tooltip>
          </template>
          <template v-else-if="isChild(row)">
            <span style="color:var(--rd-primary);margin-right:4px">└</span>
            <span>{{ rowProjectText(row) }}</span>
          </template>
          <template v-else>{{ rowProjectText(row) }}</template>
        </template>
      </el-table-column>
      <el-table-column prop="expenseType" label="费用类别" min-width="110" />
      <el-table-column label="子类" min-width="100"><template #default="{row}">{{ row.expenseSubType || '—' }}</template></el-table-column>
      <el-table-column label="来源" min-width="150"><template #default="{row}">
        <el-tooltip v-if="row._virtualProduction" content="由主归集单分摊表拆分出的生产经营部分，不落研发费用库" placement="top">
          <el-tag size="small" type="info">非研发分摊</el-tag>
        </el-tooltip>
        <el-tooltip v-else-if="isMaster(row)" content="仅合并展示，不计入研发费用统计与辅助账；费用分摊到下方自动分摊项目" placement="top">
          <el-tag size="small" type="warning">手工录入·主单</el-tag>
        </el-tooltip>
        <el-tooltip v-else-if="isChild(row)" content="由主归集单自动拆分生成，仅可查看详情；审核/编辑/删除请在主单操作" placement="top">
          <el-tag size="small" type="success">自动分摊</el-tag>
        </el-tooltip>
        <span v-else>{{ sourceLabel(row.source) }}</span>
      </template></el-table-column>
      <el-table-column label="审核状态" width="100" align="center">
        <template #default="{row}">
          <el-tag size="small" :type="row.auditStatus === '已审核' ? 'success' : 'info'">
            {{ row.auditStatus || '待审核' }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column label="凭证金额（元）" min-width="110" align="right"><template #default="{row}">{{ fmt(row.amount) }}</template></el-table-column>
      <el-table-column label="其中研发金额（元）" min-width="130" align="right">
        <template #default="{row}">
          <span v-if="row._virtualProduction" style="color:var(--rd-muted)">—</span>
          <el-tooltip v-else-if="hasProduction(row)" placement="top"
            :content="'凭证口径研发金额 ' + fmt(row.rdAmount) + ' 元，其中分摊到生产经营 ' + fmt(rowProductionAmount(row)) + ' 元不计研发，研发口径为 ' + fmt(rowRdAmount(row)) + ' 元'">
            <span>{{ fmt(rowRdAmount(row)) }}</span>
          </el-tooltip>
          <span v-else>{{ fmt(rowRdAmount(row)) }}</span>
        </template>
      </el-table-column>
      <el-table-column label="可加计扣除" min-width="110" align="right">
        <template #default="{row}">
          <span v-if="row._virtualProduction" style="color:var(--rd-muted)">—</span>
          <el-tooltip v-else-if="hasProduction(row)" placement="top"
            content="仅研发项目部分可加计扣除，分摊到生产经营的部分不计加计">
            <span style="color:var(--el-color-success)">{{ fmt(rowDeductible(row)) }}</span>
          </el-tooltip>
          <span v-else style="color:var(--el-color-success)">{{ fmt(rowDeductible(row)) }}</span>
        </template>
      </el-table-column>
      <el-table-column label="操作" width="280" fixed="right" class-name="op-cell-nowrap">
        <template #default="{row}">
          <el-button size="small" @click="showDetail(row)">详情</el-button>
          <template v-if="!isChild(row) && !row._virtualProduction">
            <el-button v-if="canAudit && row.auditStatus !== '已审核'" size="small" class="rd-audit-btn" @click="auditOne(row)">审核</el-button>
            <el-button v-if="canAudit && row.auditStatus === '已审核'" size="small" type="warning" @click="openRevoke(row)">取消审核</el-button>
            <el-button size="small" type="primary" :disabled="!canEdit || row.auditStatus === '已审核'" @click="openEdit(row)">编辑</el-button>
            <el-button size="small" type="danger" :disabled="!canEdit || row.auditStatus === '已审核'" @click="remove(row)">删除</el-button>
          </template>
        </template>
      </el-table-column>
    </el-table>
    <div class="pagination-wrap">
      <el-pagination background layout="total, prev, pager, next" :total="total"
        :current-page="query.page" :page-size="query.size"
        @current-change="(p) => { query.page = p; load(); }" />
    </div>

    <!-- 归集单编辑 -->
    <el-dialog v-model="dialogVisible" :title="form.id ? '编辑费用归集单' : '新建费用归集单'" width="1000px" top="4vh"
      class="expense-edit-dialog" draggable @opened="onExpenseDialogOpened">
      <el-form class="expense-step-form" :model="form" label-width="100px" :disabled="!canEdit">
        <el-divider content-position="left">① 单据与凭证信息（摘录会计凭证事实）</el-divider>
        <el-row :gutter="14">
          <el-col :span="8"><el-form-item label="归属月份">
            <el-date-picker :editable="false" v-model="form.expenseDate" type="month" value-format="YYYY-MM"
                            placeholder="先选归属月份" style="width:100%" :disabled-date="disabledExpenseMonth"
                            @change="onExpenseMonthChange" @panel-change="onExpenseMonthPanelChange"
                            @visible-change="onExpenseMonthVisible" />
          </el-form-item></el-col>
          <el-col :span="8"><el-form-item label="项目">
            <el-select v-model="form.projectId" filterable :placeholder="form.expenseDate ? '选择项目' : '请先选归属月份'" style="width:100%" :disabled="!form.expenseDate">
              <el-option v-for="p in monthFilteredProjectOptions" :key="p.id" :label="p.name" :value="p.id" />
            </el-select>
          </el-form-item></el-col>
          <el-col :span="8" v-if="!lockedTypes || lockedTypes.length > 1"><el-form-item label="费用类别">
            <el-select v-model="form.expenseType" placeholder="选择类别" style="width:100%"
                       @change="form.expenseSubType = ''">
              <el-option v-for="t in formTypeOptions()" :key="t" :label="t" :value="t" />
            </el-select>
          </el-form-item></el-col>
          <el-col :span="8"><el-form-item label="明细子类">
            <el-select v-model="form.expenseSubType" clearable placeholder="可选" style="width:100%">
              <el-option v-for="t in typeOptions()" :key="t" :label="t" :value="t" />
            </el-select>
          </el-form-item></el-col>
          <el-col :span="8" v-if="!fixedRdForm"><el-form-item label="研发形式">
            <el-select v-model="form.rdForm" style="width:100%">
              <el-option v-for="f in rdForms" :key="f" :label="f" :value="f" />
            </el-select>
          </el-form-item></el-col>
          <el-col :span="8" v-else><el-form-item label="研发形式">
            <el-input v-model="form.rdForm" disabled style="width:100%" />
          </el-form-item></el-col>
          <el-col :span="8"><el-form-item label="单据编号"><el-input v-model="form.billNo" :placeholder="billNoFormat" @input="onBillNoInput" /></el-form-item></el-col>
          <el-col :span="8"><el-form-item label="记账凭证号"><el-input v-model="form.voucherNo" :placeholder="voucherNoFormat" @input="onVoucherNoInput" /></el-form-item></el-col>
          <el-col :span="8"><el-form-item label="凭证日期">
            <el-date-picker :editable="true" v-model="form.voucherDate" type="date" value-format="YYYY-MM-DD" placeholder="选择或输入" style="width:100%" />
          </el-form-item></el-col>
          <el-col :span="8"><el-form-item label="会计科目">
            <el-select v-model="form.accountSubject" filterable allow-create default-first-option clearable
                       placeholder="选择或输入会计科目" style="width:100%">
              <el-option v-for="s in accountSubjects" :key="s.id" :label="s.subjectName" :value="s.subjectName" />
            </el-select>
          </el-form-item></el-col>
          <el-col :span="8"><el-form-item label="凭证金额（元）" label-width="120px"><el-input-number v-model="form.amount" :min="0" :precision="2" style="width:calc(100% - 16px)" @change="onAmountChange" /></el-form-item></el-col>
          <el-col :span="8"><el-form-item label="其中研发金额（元）" label-width="150px">
            <el-input-number v-model="form.rdAmount" :min="0" :max="form.amount" :precision="2" style="width:calc(100% - 16px)" @change="onRdAmountInput" />
          </el-form-item></el-col>
        </el-row>
        <div style="color:var(--rd-muted);font-size:12px;margin:-4px 0 10px">凭证为集中归集时，仅填写其中属于研发活动的金额；研发支出辅助账按「其中研发金额」引用，凭证金额用于核对明细与分摊合计。</div>
        <el-form-item label="凭证摘要"><el-input v-model="form.voucherSummary" placeholder="摘录凭证摘要" /></el-form-item>
        <el-form-item label="说明"><el-input v-model="form.description" type="textarea" :rows="2" /></el-form-item>
        <el-form-item label="录入方式">
          <div style="display:flex;gap:32px;flex-wrap:wrap;width:100%">
            <div>
              <el-checkbox v-model="detailEnabled" :disabled="!canEdit">明细录入</el-checkbox>
              <div style="color:var(--rd-muted);font-size:12px;padding-left:22px;margin-top:2px">该笔费用凭证有多笔费用发生时，需分别录入明细</div>
            </div>
            <div>
              <el-checkbox v-model="allocationEnabled" :disabled="!canEdit">费用分摊</el-checkbox>
              <div style="color:var(--rd-muted);font-size:12px;padding-left:22px;margin-top:2px">该笔费用凭证是多个项目共同发生或部分费用发生，需要分项目分摊该费用</div>
            </div>
          </div>
        </el-form-item>

        <template v-if="detailEnabled">
        <el-divider content-position="left">{{ sectionNos.detail }} 分类明细表（{{ form.expenseType || '未选择类别' }}）</el-divider>
        <el-alert v-if="cfg().tip" type="info" :closable="false" style="margin-bottom:10px" :title="cfg().tip" />
        <el-table :data="form.details" border size="small">
          <el-table-column :label="cfg().nameLabel" min-width="170">
            <template #default="{row}"><el-input v-model="row.name" size="small" placeholder="名称/摘要" /></template>
          </el-table-column>
          <el-table-column label="来源" width="130">
            <template #default="{row}">
              <el-select v-model="row.source" size="small" style="width:100%" :disabled="!canEdit">
                <el-option v-for="s in detailSources" :key="s" :label="s" :value="s" />
              </el-select>
            </template>
          </el-table-column>
          <el-table-column label="金额（元）" width="140">
            <template #default="{row}"><el-input-number v-model="row.amount" :min="0" :precision="2" size="small" controls-position="right" /></template>
          </el-table-column>
          <el-table-column v-if="cfg().extra" :label="cfg().extra.label" width="130">
            <template #default="{row}">
              <el-input-number v-if="cfg().extra.type==='number'" v-model="row[cfg().extra.key]" :min="0" :precision="2" size="small" controls-position="right" />
              <el-input v-else v-model="row[cfg().extra.key]" size="small" />
            </template>
          </el-table-column>
          <el-table-column label="备注" min-width="140"><template #default="{row}"><el-input v-model="row.remark" size="small" /></template></el-table-column>
          <el-table-column width="56"><template #default="{row,$index}"><el-button size="small" type="danger" text :disabled="!canEdit" @click="removeDetail($index)">×</el-button></template></el-table-column>
        </el-table>
        <div style="margin-top:8px;display:flex;align-items:center;gap:12px">
          <el-button size="small" :disabled="!canEdit" @click="addDetail">+ 添加明细</el-button>
          <span>明细合计：<b :style="{color: Math.abs(detailSum()-form.amount)>0.01 ? 'var(--el-color-danger)' : 'var(--el-color-success)'}">{{ fmt(detailSum()) }}</b> / {{ fmt(form.amount) }}</span>
          <el-button size="small" :disabled="!canEdit" @click="fillAmountFromDetails">用明细合计填入凭证金额</el-button>
        </div>
        </template>

        <template v-if="allocationEnabled">
        <el-divider content-position="left">{{ sectionNos.alloc }} 分摊表（共用费用分摊至研发项目 / 生产经营）</el-divider>
        <div style="display:flex;align-items:center;gap:12px;margin-bottom:8px">
          <span>分摊依据：</span>
          <el-select v-model="form.allocationBasis" size="small" style="width:150px">
            <el-option v-for="b in allocBasis" :key="b" :label="b" :value="b" />
          </el-select>
          <el-button size="small" :disabled="!canEdit" @click="addAllocation">+ 添加分摊行</el-button>
          <el-button size="small" :disabled="!canEdit" @click="autoSplitByBasis">按依据自动分摊</el-button>
          <span>分摊合计：<b :style="{color: Math.abs(allocSum()-form.amount)>0.01 ? 'var(--el-color-danger)' : 'var(--el-color-success)'}">{{ fmt(allocSum()) }}</b> / {{ fmt(form.amount) }}</span>
        </div>
        <el-table :data="form.allocation" border size="small">
          <el-table-column label="分摊对象" width="150">
            <template #default="{row}"><el-select v-model="row.targetType" size="small" style="width:100%" @change="onTargetTypeChange(row)">
              <el-option label="研发项目" value="project" /><el-option label="生产经营" value="production" />
            </el-select></el-table-column>
          </el-table-column>
          <el-table-column label="项目 / 对象" min-width="180">
            <template #default="{row}">
              <el-select v-if="row.targetType==='project'" v-model="row.projectId" filterable size="small" placeholder="选择项目" style="width:100%">
                <el-option v-for="p in projectOptions" :key="p.id" :label="p.name" :value="p.id" />
              </el-select>
              <el-input v-else v-model="row.targetName" size="small" placeholder="如 生产经营费用" />
            </template>
          </el-table-column>
          <el-table-column :label="basisLabel" width="130">
            <template #default="{row}"><el-input-number v-if="form.allocationBasis!=='自定义比例'" v-model="row.baseValue" :min="0" :precision="2" size="small" controls-position="right" /></template>
          </el-table-column>
          <el-table-column label="占比(%)" width="110">
            <template #default="{row}">
              <el-input-number v-if="form.allocationBasis==='自定义比例'" v-model="row.ratio" :min="0" :max="100" :precision="2" size="small" controls-position="right" />
              <span v-else>{{ row.ratio || 0 }}</span>
            </template>
          </el-table-column>
          <el-table-column label="分摊金额" width="140">
            <template #default="{row}"><el-input-number v-model="row.amount" :min="0" :precision="2" size="small" controls-position="right" /></template>
          </el-table-column>
          <el-table-column :label="allocDoc" min-width="150">
            <template #default="{row}">
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                <el-upload :show-file-list="false" :auto-upload="true" :disabled="!canEdit"
                           :http-request="(o) => uploadAllocationProof(o.file, row)">
                  <el-button link type="primary" size="small" :disabled="!canEdit">上传</el-button>
                </el-upload>
                <span v-for="p in (row.proof || [])" :key="p.url" class="rd-alloc-proof">
                  <a :href="p.url" target="_blank">{{ p.name }}</a>
                  <el-button v-if="canEdit" link type="danger" size="small" @click="removeAllocationProof(row, p)">×</el-button>
                </span>
              </div>
            </template>
          </el-table-column>
          <el-table-column width="56"><template #default="{row,$index}"><el-button size="small" type="danger" text :disabled="!canEdit" @click="removeAllocation($index)">×</el-button></template></el-table-column>
        </el-table>
        <div style="margin-top:6px;color:var(--rd-muted);font-size:12px">提示：分摊表各行合计应等于凭证金额；分摊到"生产经营"的部分不参与加计扣除，研发项目各行合计对应「其中研发金额」。</div>
        </template>

        <el-divider content-position="left">{{ sectionNos.attach }} 附件资料（凭证快照及分类资料）</el-divider>
        <el-form-item label="附件资料">
          <div style="width:100%">
            <!-- 委托研发合同：引用委外管理，作为附件资料一项（与凭证快照同款展示） -->
            <div v-if="isOutsource" class="rd-doc-item">
              <div style="display:flex;align-items:center;gap:10px">
                <el-tag size="small" :type="contractInfo ? 'success' : 'danger'">
                  {{ contractLoading ? '查询中' : (contractInfo ? '已登记' : '未登记') }}
                </el-tag>
                <span style="min-width:180px">委托研发合同</span>
                <el-button link type="primary" size="small" @click="gotoCommissioned">前往委外管理 →</el-button>
              </div>
              <div v-if="contractInfo" class="rd-doc-files rd-contract-files">
                <span v-for="a in contractAttachmentsOf('合同电子版')" :key="a.url" class="rd-doc-file">
                  <a :href="a.url" target="_blank">{{ a.name }}</a>
                </span>
                <span class="rd-contract-meta">合同编号：{{ contractInfo.contractCode || '—' }}　受托方：{{ contractInfo.counterparty || '—' }}</span>
              </div>
              <div v-else class="rd-doc-files rd-contract-files">
                <span style="color:var(--el-color-danger);font-size:12px">首先在研发管理-委外管理中登记委外合同信息才能登记相关委外费用</span>
              </div>
            </div>
            <!-- 凭证快照 / 发票付款单：所有费用类别统一作为附件资料处理 -->
            <div v-for="vf in voucherFields" :key="'voucher-'+vf.field" class="rd-doc-item">
              <div style="display:flex;align-items:center;gap:10px">
                <el-tag size="small" :type="voucherFiles(vf.field).length?'success':(isOutsource?'danger':'info')">
                  {{ voucherFiles(vf.field).length?'已传':(isOutsource?'必传':'可选') }}
                </el-tag>
                <span style="min-width:180px">{{ vf.label }}</span>
                <el-upload :show-file-list="false" :auto-upload="true" :multiple="true" :disabled="!canEdit"
                           :http-request="(o) => uploadVoucher(o.file, vf.field)">
                  <el-button class="rd-upload-btn" type="primary" size="small" :disabled="!canEdit">
                    <el-icon style="margin-right:4px;vertical-align:-2px"><Upload /></el-icon>上传文件
                  </el-button>
                </el-upload>
                <span v-if="voucherFiles(vf.field).length" class="rd-doc-count">
                  <el-popover placement="right" :width="340" trigger="click">
                    <template #reference>
                      <el-button link type="primary" size="small">已上传 {{ voucherFiles(vf.field).length }} 个文件</el-button>
                    </template>
                    <div class="rd-popover-file" v-for="a in voucherFiles(vf.field)" :key="a.url+'_'+a._idx">
                      <a :href="a.url" target="_blank">{{ a.name }}</a>
                      <el-button v-if="canEdit" link type="danger" size="small"
                                 @click="removeVoucherFile(a, vf.field)">删除</el-button>
                    </div>
                    <div class="rd-popover-tip">点击文件名查看，可在此直接删除</div>
                  </el-popover>
                </span>
                <span v-if="isOutsource" style="color:var(--rd-muted);font-size:12px">委外费用必传，可一次选择多个文件</span>
              </div>
            </div>
            <!-- 分类资料：由「研发费用附件要求」表动态配置 -->
            <div v-for="d in docItems" :key="d.id" class="rd-doc-item">
              <div style="display:flex;align-items:center;gap:10px">
                <el-tag size="small" :type="docProvided(d.docName)?'success':(d.required?'danger':'info')">
                  {{ docProvided(d.docName)?'已传':(d.required?'必传':'可选') }}
                </el-tag>
                <span style="min-width:180px">{{ d.docName }}</span>
                <el-upload :show-file-list="false" :auto-upload="true" :multiple="true" :disabled="!canEdit"
                           :http-request="(o) => uploadDoc(o.file, d.docName)">
                  <el-button class="rd-upload-btn" type="primary" size="small" :disabled="!canEdit">
                    <el-icon style="margin-right:4px;vertical-align:-2px"><Upload /></el-icon>上传文件
                  </el-button>
                </el-upload>
                <span v-if="docsOf(d.docName).length" class="rd-doc-count">
                  <el-popover placement="right" :width="340" trigger="click">
                    <template #reference>
                      <el-button link type="primary" size="small">已上传 {{ docsOf(d.docName).length }} 个文件</el-button>
                    </template>
                    <div class="rd-popover-file" v-for="a in docsOf(d.docName)" :key="a.url+'_'+a._idx">
                      <a :href="a.url" target="_blank">{{ a.name }}</a>
                      <el-button v-if="canEdit" link type="danger" size="small"
                                 @click="removeDoc(a._idx)">删除</el-button>
                    </div>
                    <div class="rd-popover-tip">点击文件名查看，可在此直接删除</div>
                  </el-popover>
                </span>
                <span v-if="d.docDesc" style="color:var(--rd-muted);font-size:12px">{{ d.docDesc }}</span>
              </div>
            </div>
            <!-- 委外页已把查看/删除并入上方「已上传 N 个文件」弹窗，不再重复展示附件清单 -->
            <div v-if="form.attachments.length && !isOutsource" class="rd-attachment-list-head">
              <span>附件清单</span>
              <span class="rd-attachment-list-tip">所有已上传文件在此统一查看与删除</span>
            </div>
            <el-table :data="form.attachments" border size="small" v-if="form.attachments.length && !isOutsource">
              <el-table-column label="资料类别" width="150"><template #default="{row}">{{ row.category }}</template></el-table-column>
              <el-table-column label="文件名" min-width="220"><template #default="{row}">{{ row.name }}</template></el-table-column>
              <el-table-column label="操作" width="130">
                <template #default="{row,$index}">
                  <a :href="row.url" target="_blank" style="color:var(--rd-primary);margin-right:10px">查看</a>
                  <el-button size="small" type="danger" text :disabled="!canEdit" @click="removeDoc($index)">删除</el-button>
                </template>
              </el-table-column>
            </el-table>
          </div>
        </el-form-item>

        <el-divider content-position="left">{{ sectionNos.deduct }} 加计扣除判定（规则预置 + 人工确认）</el-divider>
        <el-row :gutter="14">
          <el-col :span="6"><el-form-item label="凭证金额（元）" label-width="120px"><el-input :model-value="fmt(form.amount)" readonly style="width:calc(100% - 16px)" /></el-form-item></el-col>
          <el-col :span="6"><el-form-item label="其中研发金额（元）" label-width="150px"><el-input :model-value="fmt(form.rdAmount)" readonly style="width:calc(100% - 16px)" /></el-form-item></el-col>
          <el-col :span="6"><el-form-item label="规则建议">
            <el-input :model-value="fmt(form.deductibleSuggest)" readonly>
              <template #suffix><el-tag size="small" type="info">建议</el-tag></template>
            </el-input>
            <div v-if="allocProdSum() > 0" style="font-size:12px;color:var(--rd-muted);line-height:1.4">
              按研发口径 {{ fmt(deductBaseAmount) }} 元测算（已扣除非研发分摊 {{ fmt(allocProdSum()) }} 元）
            </div>
          </el-form-item></el-col>
          <el-col :span="6"><el-form-item label="可加计扣除">
            <el-input-number v-model="form.deductibleAmount" :min="0" :max="deductBaseAmount" :precision="2" style="width:100%" />
          </el-form-item></el-col>
          <el-col :span="6"><el-form-item label="确认状态">
            <el-tag v-if="form.deductibleConfirmed" type="success">已人工确认</el-tag>
            <el-tag v-else type="warning">未确认</el-tag>
            <el-button size="small" style="margin-left:8px" :disabled="!canEdit" @click="confirmDeduction">确认判定</el-button>
          </el-form-item></el-col>
        </el-row>
        <el-form-item label="判定原因">
          <el-input v-model="form.deductibleReason" type="textarea" :rows="2"
            placeholder="若仅部分可加计扣除，须说明不可扣除部分的原因（如生产领用、兼岗未分摊等）" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="dialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="saving" :disabled="!canEdit" @click="save">保存归集单</el-button>
      </template>
    </el-dialog>

    <!-- 单据详情 -->
    <el-dialog v-model="detailVisible" title="费用归集单详情" width="820px">
      <div v-if="currentDetail">
        <el-alert v-if="currentDetail._productionOnly" type="info" :closable="false" show-icon
          style="margin-bottom:14px" title="本行为分摊到「生产经营」的部分，不属于研发费用"
          description="该部分不计入研发费用统计与辅助账，也不计入加计扣除，因此不生成独立的研发费用记录。下方展示所属主归集单的完整明细、分摊表与附件资料，分摊表中高亮行为当前查看的生产经营分摊。" />
        <el-alert v-else-if="isMaster(currentDetail)" type="warning" :closable="false" show-icon
          style="margin-bottom:14px" title="本行为手工录入的主归集单（合并项目展示），不计入研发费用统计总额与辅助账"
          description="各项目的实际研发费用以列表下方对应的「自动分摊」记录为准；审核/编辑/删除请在本主单操作，将同步联动自动分摊项目。" />
        <el-alert v-else-if="isChild(currentDetail)" type="info" :closable="false" show-icon
          style="margin-bottom:14px" title="本行为由主归集单自动拆分生成的项目费用"
          description="凭证信息、附件与分摊证明均继承主单；仅可查看详情，审核/编辑/删除须在对应的主归集单操作。" />
        <el-descriptions :column="3" border size="small" style="margin-bottom:16px">
          <el-descriptions-item label="单据编号">{{ currentDetail.billNo || '—' }}</el-descriptions-item>
          <el-descriptions-item label="记账凭证号">{{ currentDetail.voucherNo || '—' }}</el-descriptions-item>
          <el-descriptions-item label="凭证日期">{{ currentDetail.voucherDate || '—' }}</el-descriptions-item>
          <el-descriptions-item label="费用日期">{{ currentDetail.expenseDate }}</el-descriptions-item>
          <el-descriptions-item label="费用类别">{{ currentDetail.expenseType }}</el-descriptions-item>
          <el-descriptions-item label="明细子类">{{ currentDetail.expenseSubType || '—' }}</el-descriptions-item>
          <el-descriptions-item v-if="!isOutsource" label="研发形式">{{ currentDetail.rdForm || '—' }}</el-descriptions-item>
          <el-descriptions-item label="辅助账版本">{{ currentDetail.ledgerVersion || '2021' }}</el-descriptions-item>
          <el-descriptions-item :label="currentDetail._productionOnly ? '本行分摊金额（元）' : '凭证金额（元）'">
            {{ fmt(currentDetail.amount) }}
            <span v-if="currentDetail._productionOnly" style="color:var(--rd-muted);font-size:12px">
              （主单凭证金额 {{ fmt(currentDetail.masterAmount) }} 元）
            </span>
          </el-descriptions-item>
          <el-descriptions-item label="其中研发金额（元）">
            <span v-if="currentDetail._productionOnly" style="color:var(--rd-muted)">—（不计入研发）</span>
            <template v-else>
              {{ fmt(rowRdAmount(currentDetail)) }}
              <span v-if="hasProduction(currentDetail)" style="color:var(--rd-muted);font-size:12px">
                （凭证口径 {{ fmt(currentDetail.rdAmount) }} 元，扣除生产经营分摊 {{ fmt(rowProductionAmount(currentDetail)) }} 元）
              </span>
            </template>
          </el-descriptions-item>
          <el-descriptions-item label="规则建议">
            <span v-if="currentDetail._productionOnly" style="color:var(--rd-muted)">—</span>
            <template v-else>{{ fmt(currentDetail.deductibleSuggest) }} 元</template>
          </el-descriptions-item>
          <el-descriptions-item label="可加计扣除">
            <span v-if="currentDetail._productionOnly" style="color:var(--rd-muted)">—（不计加计）</span>
            <template v-else>
              {{ fmt(rowDeductible(currentDetail)) }} 元
              <span v-if="hasProduction(currentDetail)" style="color:var(--rd-muted);font-size:12px">
                （生产经营分摊部分不计加计）
              </span>
            </template>
          </el-descriptions-item>
          <el-descriptions-item label="确认状态">{{ currentDetail.deductibleConfirmed ? '已人工确认' : '未确认' }}</el-descriptions-item>
          <el-descriptions-item label="凭证摘要" :span="2">{{ currentDetail.voucherSummary || '—' }}</el-descriptions-item>
          <el-descriptions-item label="会计科目">{{ currentDetail.accountSubject || '—' }}</el-descriptions-item>
          <el-descriptions-item label="判定原因" :span="3">{{ currentDetail.deductibleReason || '—' }}</el-descriptions-item>
          <el-descriptions-item label="说明" :span="3">{{ currentDetail.description || '—' }}</el-descriptions-item>
        </el-descriptions>
        <el-descriptions :column="3" border size="small" style="margin-bottom:16px">
          <el-descriptions-item label="审核状态">
            <el-tag size="small" :type="currentDetail.auditStatus === '已审核' ? 'success' : 'info'">
              {{ currentDetail.auditStatus || '待审核' }}
            </el-tag>
          </el-descriptions-item>
          <el-descriptions-item label="审核人">{{ currentDetail.auditByName || '—' }}</el-descriptions-item>
          <el-descriptions-item label="审核时间">{{ currentDetail.auditAt || '—' }}</el-descriptions-item>
          <el-descriptions-item v-if="currentDetail.auditRevokeReason" label="取消原因" :span="2">
            {{ currentDetail.auditRevokeReason }}
          </el-descriptions-item>
          <el-descriptions-item v-if="currentDetail.auditRevokeBy" label="取消操作人">
            {{ currentDetail.auditRevokeByName || currentDetail.auditRevokeBy }}
          </el-descriptions-item>
          <el-descriptions-item v-if="currentDetail.auditRevokeAt" label="取消时间">
            {{ currentDetail.auditRevokeAt }}
          </el-descriptions-item>
        </el-descriptions>
        <div style="font-weight:600;margin:10px 0">明细表</div>
        <el-table :data="parseJson(currentDetail.details)" border size="small">
          <el-table-column prop="name" label="明细项" min-width="180" />
          <el-table-column label="来源" width="120"><template #default="{row}">{{ sourceLabel(row.source) }}</template></el-table-column>
          <el-table-column label="金额" width="140" align="right"><template #default="{row}">{{ fmt(row.amount) }}</template></el-table-column>
          <el-table-column prop="remark" label="备注" min-width="160" />
        </el-table>
        <div style="font-weight:600;margin:16px 0 8px">分摊表</div>
        <el-table :data="parseJson(currentDetail.allocation)" border size="small"
          :row-class-name="detailAllocRowClass">
          <el-table-column label="对象类型" width="160">
            <template #default="{row}">
              <span v-if="row.targetType==='production' || !row.projectId">生产经营
                <el-tag size="small" type="info" effect="plain" style="margin-left:4px">不计加计</el-tag>
              </span>
              <span v-else>研发项目</span>
            </template>
          </el-table-column>
          <el-table-column label="项目 / 对象" min-width="160">
            <template #default="{row}">{{ (row.targetType==='production' || !row.projectId) ? (row.targetName||'生产经营') : projectName(row.projectId) }}</template>
          </el-table-column>
          <el-table-column label="分摊依据" width="130"><template #default="{row}">{{ row.basis }}</template></el-table-column>
          <el-table-column label="占比(%)" width="100"><template #default="{row}">{{ row.ratio || 0 }}</template></el-table-column>
          <el-table-column label="金额" width="140" align="right"><template #default="{row}">{{ fmt(row.amount) }}</template></el-table-column>
          <el-table-column :label="ALLOC_BASIS_DOC[currentDetail.allocationBasis] || '工时证明'" min-width="160">
            <template #default="{row}">
              <div v-for="p in (row.proof || [])" :key="p.url"><a :href="p.url" target="_blank" style="color:var(--rd-primary)">{{ p.name }}</a></div>
              <span v-if="!(row.proof || []).length">—</span>
            </template>
          </el-table-column>
        </el-table>
        <div style="font-weight:600;margin:16px 0 8px">附件资料</div>
        <el-table :data="parseJson(currentDetail.attachments)" border size="small">
          <el-table-column prop="category" label="资料类别" width="200" />
          <el-table-column prop="name" label="文件名" min-width="220" />
          <el-table-column label="查看" width="90"><template #default="{row}"><a :href="row.url" target="_blank" style="color:var(--rd-primary)">打开</a></template></el-table-column>
        </el-table>
        <div style="margin-top:14px;display:flex;gap:18px">
          <a v-if="currentDetail.voucherSnapshot" :href="currentDetail.voucherSnapshot" target="_blank" style="color:var(--rd-primary)">查看凭证快照</a>
          <a v-if="currentDetail.voucherUrl" :href="currentDetail.voucherUrl" target="_blank" style="color:var(--rd-primary)">查看发票/付款单</a>
        </div>
        <div style="font-weight:600;margin:16px 0 8px">审核记录</div>
        <el-timeline v-if="(currentDetail.auditLogs || []).length">
          <el-timeline-item v-for="l in currentDetail.auditLogs" :key="l.id"
            :timestamp="l.createdAt" :type="l.action === '审核' ? 'success' : 'warning'" placement="top">
            {{ l.action }} · {{ l.operatorName }}<span v-if="l.reason"> · 原因：{{ l.reason }}</span>
          </el-timeline-item>
        </el-timeline>
        <div v-else style="color:var(--rd-muted)">暂无审核记录</div>
      </div>
      <template #footer>
        <el-button v-if="canAudit && currentDetail && !isChild(currentDetail) && currentDetail.auditStatus !== '已审核'"
          class="rd-audit-btn" @click="auditOne(currentDetail)">审核</el-button>
        <el-button v-if="canAudit && currentDetail && !isChild(currentDetail) && currentDetail.auditStatus === '已审核'"
          type="warning" @click="openRevoke(currentDetail)">取消审核</el-button>
        <el-button @click="detailVisible = false">关闭</el-button>
      </template>
    </el-dialog>

    <!-- 取消审核：原因必填，操作人与原因留痕 -->
    <el-dialog v-model="revokeVisible" title="取消费用归集单审核" width="480px">
      <div style="margin-bottom:10px;color:var(--rd-muted);font-size:13px">
        取消后该归集单恢复可编辑；取消原因与操作人将记入审核记录，不可省略。
      </div>
      <div v-if="revokeHint()" style="margin-bottom:10px;color:var(--el-color-warning);font-size:13px">
        {{ revokeHint() }}
      </div>
      <el-input v-model="revokeReason" type="textarea" :rows="4"
        placeholder="请填写取消审核原因（必填）" maxlength="200" show-word-limit />
      <template #footer>
        <el-button @click="revokeVisible = false">取消</el-button>
        <el-button type="warning" :loading="revoking" @click="submitRevoke">确认取消审核</el-button>
      </template>
    </el-dialog>
  </el-card>
  `,
};

export default ExpensePage;
