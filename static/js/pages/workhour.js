// 工时填报：按人员 / 按项目 两种模式，选主项后自动列出全部行统一填报
// 日填、周填共用同一条记录（业务键：人员+项目+日期+类型），互相引用、双向同步
// 月填改为「月统计」：只读，数据完全由日填/周填明细汇总而来
import { http, canModify, getRole } from '/js/api.js';

const { ref, reactive, onMounted, onUnmounted, computed, watch, nextTick } = Vue;
const { useRoute } = VueRouter;

const NON_RD_TYPES = ['管理', '生产', '请假', '其他'];
const DAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const DAY_LABELS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const emptyWeek = () => ({ mon: 0, tue: 0, wed: 0, thu: 0, fri: 0, sat: 0, sun: 0 });
const emptyContents = () => ({ mon: '', tue: '', wed: '', thu: '', fri: '', sat: '', sun: '' });
const DRAFT_KEY = 'rd_workhour_fill_draft';
function round1(n) { return Math.round((Number(n) || 0) * 10) / 10; }

function mondayOf(dateStr) {
  if (!dateStr) return '';
  const d = new Date(dateStr + 'T00:00:00');
  const day = d.getDay() || 7;
  d.setDate(d.getDate() - day + 1);
  return fmtDate(d);
}
function fmtDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function addDays(dateStr, n) {
  if (!dateStr) return '';
  const d = new Date(dateStr + 'T00:00:00');
  d.setDate(d.getDate() + n);
  return fmtDate(d);
}
function sumObj(obj) {
  return DAY_KEYS.reduce((s, k) => s + (Number((obj || {})[k]) || 0), 0);
}

// ---------- 工作内容两级选项库（一级板块分类 + 二级明细）----------
// 模块级共享：所有工作内容选择框共用一份目录，只拉取一次；新增自定义明细后原地更新。
const sharedContentCatalog = ref([]);
let contentCatalogLoaded = false;
async function ensureContentCatalog() {
  if (contentCatalogLoaded) return sharedContentCatalog.value;
  contentCatalogLoaded = true;
  try {
    const res = await http.get('/api/workhour/content-catalog');
    sharedContentCatalog.value = (res && res.catalog) || [];
  } catch (e) {
    sharedContentCatalog.value = [];
  }
  return sharedContentCatalog.value;
}
// 「系统管理 → 研发内容设置」保存后通知本页刷新共享目录（跨页面 SPA 内存缓存同步）
if (typeof window !== 'undefined') {
  window.addEventListener('work-content-changed', () => {
    contentCatalogLoaded = false;
    ensureContentCatalog();
  });
}
// 自定义值若不在现有任意二级明细中，写入「自定义类」持久化，供全员共享
function persistCustomContent(val) {
  const text = String(val || '').trim();
  if (!text) return;
  const exists = sharedContentCatalog.value.some(
    (g) => (g.children || []).indexOf(text) !== -1
  );
  if (exists) return;
  http.post('/api/workhour/content-option', { name: text }).then((res) => {
    if (res && res.catalog) sharedContentCatalog.value = res.catalog;
  }).catch(() => {});
}

// 工作内容选择组件：el-cascader 两级级联（一级板块 → 二级明细），与「人员管理→研发机构」一致。
// 明细按板块分层，避免长下拉；选中后只保留二级明细文本（与历史 workContent 字段兼容）。
// 右侧小图标提供自定义输入，与现有明细不同时自动归入「自定义类」。
const WorkContentSelect = {
  props: {
    modelValue: { type: String, default: '' },
    disabled: { type: Boolean, default: false },
    size: { type: String, default: 'small' },
    placeholder: { type: String, default: '选择一级板块 → 二级明细' },
    // 月填网格单元格较多：用「按板块分组的单选」代替两级级联，仍保留分组与自定义归档
    compact: { type: Boolean, default: false },
  },
  emits: ['update:modelValue'],
  setup(props, { emit }) {
    onMounted(ensureContentCatalog);

    // 目录 → cascader options（value 用文本本身；二级明细全局唯一，安全）
    const cascaderOptions = computed(() =>
      sharedContentCatalog.value.map((g) => ({
        value: g.name,
        label: g.name,
        children: (g.children || []).map((c) => ({ value: c, label: c })),
      }))
    );

    // 明细文本 → 所属一级板块，用于回显级联路径 [一级, 二级]
    function locateGroup(text) {
      for (const g of sharedContentCatalog.value) {
        if ((g.children || []).indexOf(text) !== -1) return g.name;
      }
      return null;
    }
    const path = computed({
      get: () => {
        const text = props.modelValue;
        if (!text) return [];
        const group = locateGroup(text);
        // 目录里暂无（自定义待归档/历史清理）：临时挂到「自定义类」，保证回显不丢
        return [group || '自定义类', text];
      },
      set: (val) => {
        const leaf = Array.isArray(val) && val.length ? val[val.length - 1] : '';
        emit('update:modelValue', leaf || '');
      },
    });

    // 紧凑模式：一级板块作为 el-option-group，二级明细作为选项；支持输入自定义内容
    const groupedOptions = computed(() => sharedContentCatalog.value.map((g) => ({
      label: g.name,
      options: (g.children || []).map((c) => ({ label: c, value: c })),
    })));
    function updateCompact(v) {
      const text = String(v || '').trim();
      emit('update:modelValue', text);
      if (text) persistCustomContent(text); // 服务端去重并归入「自定义类」
    }

    // 自定义输入：弹窗录入，确认后归档（去重后归入「自定义类」）
    async function openCustom() {
      try {
        const { value } = await ElementPlus.ElMessageBox.prompt(
          '输入后保存将自动归入「自定义类」，全员共享',
          '自定义工作内容',
          { inputValue: props.modelValue || '', inputPlaceholder: '如：光谱数据分析与建模' }
        );
        const text = String(value || '').trim();
        if (!text) return;
        emit('update:modelValue', text);
        persistCustomContent(text);
      } catch (e) { /* 用户取消 */ }
    }

    return { cascaderOptions, groupedOptions, path, openCustom, updateCompact };
  },
  template: `
    <el-select v-if="compact" :model-value="modelValue" @update:model-value="updateCompact"
      filterable allow-create default-first-option clearable :disabled="disabled"
      :size="size" :placeholder="placeholder" style="width:100%">
      <el-option-group v-for="g in groupedOptions" :key="g.label" :label="g.label">
        <el-option v-for="o in g.options" :key="o.value" :label="o.label" :value="o.value" />
      </el-option-group>
    </el-select>
    <div v-else style="display:flex;align-items:center;gap:4px;width:100%">
      <el-cascader v-model="path" :options="cascaderOptions"
        :props="{ expandTrigger: 'hover' }" filterable clearable
        :disabled="disabled" :size="size" :placeholder="placeholder"
        style="flex:1;min-width:0" />
      <el-button link type="primary" :disabled="disabled" @click="openCustom"
        title="自定义工作内容" style="padding:0;flex:0 0 auto">
        <el-icon><EditPen /></el-icon>
      </el-button>
    </div>
  `,
};

const WorkhourPage = {
  components: { WorkContentSelect },
  // 合并后的「工时管理」容器页通过 view 属性切换视图；旧路由仍用 meta.view 兼容
  props: { view: { type: String, default: '' } },
  setup(props) {
    const route = useRoute();
    // fill=填报(日/周)、month=月统计、list=明细记录；属性优先，兼容旧路由 meta.view
    const pageView = computed(() => props.view || route.meta.view || 'fill');
    const canAudit = computed(() => ['admin', 'finance', 'rd_admin'].includes(getRole()));
    const loading = ref(false);
    const list = ref([]);
    const total = ref(0);
    const auditStats = ref({ total: 0, audited: 0, pending: 0 });
    const query = reactive({ institutionId: '', projectId: '', personId: '', workType: '', period: '', sortBy: '', sortOrder: '', page: 1, size: 10 });
    const dialogVisible = ref(false);
    const saving = ref(false);
    const projectOptions = ref([]);
    const personOptions = ref([]);
    const instOptions = ref([]);        // 研发机构下拉（按人员填报时用于筛选填报人员）
    const personProjects = ref({});
    const projectPersons = ref({});
    const dailyAlert = ref(8);
    // 日期面板「已填/未填」标识：按当前填报主项加载当年已有工时日期。
    // 按项目填报时，同一人可能同时参与多个项目，必须按人员汇总其跨全部项目的
    // 工时日期，不能只看当前项目页面上的记录，否则已填状态/达标判断会失真。
    const filledDates = ref([]);            // 并集：任意参与人有工时的日期（日/周面板圆点）
    const rdFilledDates = ref([]);          // 并集：任意参与人有研发工时的日期
    const rdFilledByPerson = ref({});       // { personId: 研发日期[] }，按项目模式全员覆盖判断用
    const rdDatesCache = {};                // '年|person|人员ID' -> 研发日期[]
    const filledCache = {};                 // '年|person|人员ID' -> 任意工时日期[]
    const filledYear = ref(new Date().getFullYear());
    let filledSeq = 0;
    const canEdit = computed(() => canModify('workhour'));

    const fillMode = ref('person');
    const activeTab = ref(pageView.value === 'month' ? 'month' : (pageView.value === 'list' ? 'list' : 'day'));
    // 日/周/月填说明：像填报模式栏那样直接显示在标签行后面，随当前标签切换
    const activeTabTip = computed(() => {
      if (activeTab.value === 'week') return '周一起算；周期外显示「—」不可填；蓝点已填、灰点未填；休息日按加班，改后覆盖';
      if (activeTab.value === 'monthfill') return '整月按周分组，周一至周日 7 列；蓝点已填完、橙点部分、灰点未填、删除线周期外；改后覆盖';
      return '库内值改后覆盖；仅进行中且在周期内项目；蓝点已填、灰点未填；休息日按加班';
    });

    // 单条编辑表单（明细记录 Tab 使用）
    const form = reactive({
      id: null, personId: null, projectId: null, workDate: '', hours: 0,
      workContent: '', status: '待审核', workType: '研发', nonRdType: '',
      timeAttr: 'normal', evidence: '', otApproved: 0,
    });
    const statusOptions = ['待审核', '已审核', '已驳回'];
    const formIsOt = computed(() => !!form.workDate && !isRequiredDate(form.workDate));

    // ---------- 批量填报状态 ----------
    const quick = reactive({
      personId: null, projectId: null, institutionId: null, projectType: null,
      date: '', weekStart: '', month: '',
      dayRows: [], weekRows: [],
      nonRdType: '管理',
    });
    // 按研发机构筛选填报人员：选中父级机构时同时包含其下级机构的人员
    const filteredPersonOptions = computed(() => {
      const iid = quick.institutionId;
      if (!iid) return personOptions.value;
      const inst = instOptions.value.find((x) => String(x.id) === String(iid));
      if (!inst) return personOptions.value;
      const prefix = (inst.path || inst.name || '') + ' / ';
      return personOptions.value.filter((p) => {
        const path = p.institutionPath || '';
        return path === (inst.path || inst.name) || path.indexOf(prefix) === 0;
      });
    });
    function onInstitutionChange() {
      if (quick.personId && !filteredPersonOptions.value.some((p) => String(p.id) === String(quick.personId))) {
        quick.personId = null;
      }
    }
    // 明细记录（工时审核）查询：切换研发机构时清空已选人员，避免残留跨机构人员
    function onQueryInstitutionChange() {
      if (query.personId) query.personId = '';
      search();
    }
    // 补足行：按人模式 1 行，按项目模式每个参与人 1 行；承载非研发工时输入
    // types=每天的非研发类型（管理/生产/请假/其他）；_prevTypes/clears 用于切换类型时清理旧类型记录
    // 自动补足默认关闭：选择人员/项目后先原样展示库内工时，用户改动后再提交覆盖。
    const supp = reactive({ rows: [], autoFill: false });
    const emptyTypes = () => {
      const o = {};
      DAY_KEYS.forEach((k) => { o[k] = quick.nonRdType; });
      return o;
    };
    const newSuppRow = (personId, label) => ({
      personId, label, dayHours: 0, originalDay: 0,
      ...emptyWeek(), original: emptyWeek(), contents: emptyContents(),
      types: emptyTypes(), _prevTypes: emptyTypes(), clears: {},
      // 日填专用：单日非研发类型 + 切换清理
      dayType: quick.nonRdType, _prevDayType: quick.nonRdType, dayClears: [],
    });
    // 月填：整月按人×日矩阵，一次登记当月所有工时
    const monthFill = reactive({
      month: '', rows: [], supp: {}, autoFill: false,
      typeDefault: '管理', loading: false,
    });
    const monthFillRecords = ref([]);
    // 月填上下文就绪标记：只有当前「填报模式 + 主项 + 月份」的整月数据加载完成后，
    // 才允许补足/超限校验参与实时提醒。否则会拿旧补足表配新（窄区间）基线，误报缺工时。
    const monthFillLoadedKey = ref('');
    // 按人×天工时基线（跨全部项目的研发合计 / 是否应填日）
    const basis = ref({ limit: 8, days: {} });
    // 填报过程草稿：按用户 + 填报上下文隔离，刷新/重新进入后接着填
    const draftSavedAt = ref(0);
    const hasDraft = ref(false);
    let draftTimer = null;
    let suppressDraftSave = false;
    let restoringDraft = false;
    // 工作日历（系统参数配置）：应填日与日历类型；非应填日登记须走加班佐证+审批
    const requiredDays = ref({});
    const calendarTypes = ref({});
    const calendarYears = {};
    function ensureCalendar(year) {
      if (!year) return Promise.resolve();
      const y = Number(year);
      // 已加载完成缓存的是 true；始终返回 Promise，供调用方安全 .then()
      if (calendarYears[y] === true) return Promise.resolve();
      if (calendarYears[y]) return calendarYears[y];
      // 缓存进行中的 Promise：并发调用共用同一次请求，避免重复往返
      const p = http.get('/api/calendar/list', { year: y }).then((data) => {
        const next = { ...requiredDays.value };
        const types = { ...calendarTypes.value };
        (data.days || []).forEach((d) => {
          next[d.calDate] = !!d.required;
          types[d.calDate] = d.dayType || '';
        });
        requiredDays.value = next;
        calendarTypes.value = types;
        calendarYears[y] = true;
      }).catch(() => { delete calendarYears[y]; });
      calendarYears[y] = p;
      return p;
    }
    function isRequiredDate(dateStr) {
      if (!dateStr) return false;
      if (Object.prototype.hasOwnProperty.call(requiredDays.value, dateStr)) {
        return !!requiredDays.value[dateStr];
      }
      // 未加载年份兜底：周一至周五为工作日，周末免填
      const d = new Date(dateStr + 'T00:00:00');
      return d.getDay() >= 1 && d.getDay() <= 5;
    }
    function dayTypeOf(dateStr) {
      return calendarTypes.value[dateStr] || (isRequiredDate(dateStr) ? '工作日' : '周末');
    }
    // 非应填日色块：与月填一致（周末浅橙 / 法定节假日浅红 / 调休休息浅紫）
    function dateShadeClass(dateStr) {
      if (!dateStr || isRequiredDate(dateStr)) return '';
      const t = dayTypeOf(dateStr);
      if (t.indexOf('节假日') >= 0) return 'mf-col-holiday';
      if (t.indexOf('调休休息') >= 0) return 'mf-col-compoff';
      return 'mf-col-weekend';
    }

    // ---------- 研发工时默认值：当日制度工时 ----------
    // 工作日历 baseline：应填日=制度工时（默认8h，系统配置可调），非应填日=0
    function institutionalHours(personId, date) {
      if (!date) return 0;
      const slot = basisSlot(personId, date);
      if (slot && Number(slot.baseline) > 0) return Number(slot.baseline);
      return isRequiredDate(date) ? dailyAlert.value : 0;
    }
    // 库内已登记研发工时；excludeProjectId 用于按项目填报时排除当前项目（当前行会重新构建）
    function rdLoggedInDb(personId, date, excludeProjectId) {
      const slot = basisSlot(personId, date);
      if (!slot) return 0;
      const total = Number(slot.rd) || 0;
      if (!excludeProjectId) return total;
      return Math.max(0, total - (Number((slot.rdByProject || {})[String(excludeProjectId)]) || 0));
    }
    function defaultRdHours(personId, date, excludeProjectId) {
      return round1(Math.max(0, institutionalHours(personId, date) - rdLoggedInDb(personId, date, excludeProjectId)));
    }
    function lastDayOfMonth(month) {
      if (!month || month.length !== 7) return '';
      const y = Number(month.slice(0, 4));
      const m = Number(month.slice(5, 7));
      return `${month}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
    }
    // 月填日期列：整月每一天，标注日历类型与是否必填
    const monthDates = computed(() => {
      if (!monthFill.month) return [];
      const end = lastDayOfMonth(monthFill.month);
      if (!end) return [];
      const out = [];
      for (let d = 1; d <= Number(end.slice(8, 10)); d++) {
        const date = `${monthFill.month}-${String(d).padStart(2, '0')}`;
        const dow = new Date(date + 'T00:00:00').getDay();
        out.push({
          date, day: d,
          label: String(d) + '日 ' + DAY_LABELS[(dow + 6) % 7],
          weekday: DAY_LABELS[(dow + 6) % 7],
          required: isRequiredDate(date),
          dayType: calendarTypes.value[date] || (isRequiredDate(date) ? '工作日' : '周末'),
        });
      }
      return out;
    });
    // 月填按周分行：每周固定周一 ~ 周日 7 列，月首/月末不足整周补空位
    const monthFillWeeks = computed(() => {
      const dates = monthDates.value || [];
      if (!dates.length) return [];
      const groups = [];
      let cur = null;
      dates.forEach((d) => {
        const key = mondayOf(d.date);
        if (!cur || cur.key !== key) {
          cur = { key, days: [] };
          groups.push(cur);
        }
        const offset = (new Date(d.date + 'T00:00:00').getDay() + 6) % 7;
        cur.days[offset] = d;
      });
      return groups.map((g, idx) => {
        const days = Array.from({ length: 7 }, (_, i) => g.days[i] || {
          date: '', label: '—', weekday: DAY_LABELS[i],
          required: false, dayType: '', placeholder: true,
        });
        return {
          key: g.key,
          index: idx + 1,
          title: `${g.key} ~ ${addDays(g.key, 6)}`,
          days,
        };
      });
    });
    // 月填整月一张大表：行 = 周 ×（研发主项 / 非研发人员），第一列周次跨行合并
    const monthGridRows = computed(() => {
      const weeks = monthFillWeeks.value || [];
      if (!weeks.length) return [];
      const out = [];
      weeks.forEach((wk, wi) => {
        monthFill.rows.forEach((r) => {
          const t = rowTargets.value.find((x) => String(x.id) === String(r.targetId));
          out.push({
            key: wk.key + '_rd_' + r.targetId,
            weekKey: wk.key,
            weekLabel: '第' + (wi + 1) + '周',
            weekRange: wk.title,
            kind: 'rd',
            kindLabel: '研发工时',
            targetLabel: t ? t.label : '—',
            row: r,
            days: wk.days,
          });
        });
        monthSuppPersons.value.forEach((p) => {
          const gapDays = monthFillShort.value.filter((x) => String(x.pid) === String(p.id)).length;
          out.push({
            key: wk.key + '_nr_' + p.id,
            weekKey: wk.key,
            weekLabel: '第' + (wi + 1) + '周',
            weekRange: wk.title,
            kind: 'nr',
            kindLabel: gapDays ? '非研发·缺' + gapDays + '天' : '非研发工时',
            targetLabel: p.label,
            personId: p.id,
            days: wk.days,
          });
        });
      });
      return out;
    });
    function monthGridSpan({ row, column, rowIndex }) {
      // 用 property 判断列，避免 fixed 列独立渲染时 columnIndex 重置导致误合并
      if (!column || column.property !== 'weekLabel') return [1, 1];
      const rows = monthGridRows.value;
      if (rowIndex > 0 && rows[rowIndex - 1].weekKey === row.weekKey) return [0, 0];
      let span = 1;
      for (let i = rowIndex + 1; i < rows.length && rows[i].weekKey === row.weekKey; i++) span++;
      return [span, 1];
    }
    // 周次交替底色：相邻周用不同浅色；每周最后一行加分隔线，便于快速区分周次
    function monthGridRowClass({ row, rowIndex }) {
      const rows = monthGridRows.value || [];
      const i = Number(rowIndex) || 0;
      const idx = (monthFillWeeks.value || []).findIndex((w) => w.key === row.weekKey);
      const cls = [];
      if (idx >= 0 && idx % 2 === 1) cls.push('mf-week-alt');
      const next = rows[i + 1];
      if (!next || next.weekKey !== row.weekKey) cls.push('mf-week-end');
      return cls.join(' ');
    }
    // 周末/法定节假日/调休休息列浅色标识；按列标签定位日期列，兼容 fixed 列独立渲染
    function monthGridCellClass({ row, column }) {
      const idx = DAY_LABELS.indexOf(column && column.label);
      if (idx < 0 || !row.days || !row.days[idx]) return '';
      const day = row.days[idx];
      if (day.placeholder || day.required) return '';
      if (day.dayType === '法定节假日') return 'mf-col-holiday';
      if (day.dayType === '调休休息') return 'mf-col-compoff';
      return 'mf-col-weekend';
    }
    function requiredOn(personId, date) {
      // 项目周期外的日期根本不需要填报，不参与达标/补足/超限校验
      if (!fillDateInRange(date)) return false;
      if (isRequiredDate(date)) return true;
      const slot = basisSlot(personId, date);
      return !!(slot && Number(slot.attendanceHours) > 0);
    }
    function effectiveOn(personId, date) {
      const slot = basisSlot(personId, date);
      const v = slot ? (Number(slot.effectiveHours) || Number(slot.baseline) || Number(slot.total)) : 0;
      return Number(v) || (isRequiredDate(date) ? dailyAlert.value : 0);
    }

    // ---------- 填报过程草稿（localStorage，按用户 + 填报上下文隔离） ----------
    function draftStorageKey() {
      let uid = 'anon';
      try {
        const u = JSON.parse(localStorage.getItem('rd_user') || '{}');
        uid = u.id || u.userId || u.username || 'anon';
      } catch (e) { /* ignore */ }
      const main = fillMode.value === 'person' ? quick.personId : quick.projectId;
      const scope = activeTab.value === 'monthfill' ? monthFill.month
        : (activeTab.value === 'week' ? quick.weekStart : quick.date);
      return [DRAFT_KEY, uid, fillMode.value, main || 0, activeTab.value, scope || 'none'].join('_');
    }
    function draftContextValid() {
      if (!canEdit.value) return false;
      if (pageView.value !== 'fill') return false;
      if (!['day', 'week', 'monthfill'].includes(activeTab.value)) return false;
      const hasMain = fillMode.value === 'person' ? !!quick.personId : !!quick.projectId;
      const hasDate = activeTab.value === 'monthfill' ? !!monthFill.month
        : (activeTab.value === 'week' ? !!quick.weekStart : !!quick.date);
      return hasMain && hasDate && rowTargets.value.length > 0;
    }
    // 库内记录指纹：记录被别处修改/审核后旧草稿不再恢复，避免覆盖最新数据
    function recordSignature() {
      const rows = activeTab.value === 'monthfill' ? monthFillRecords.value : rangeRecords.value;
      return (rows || []).map((r) => [r.id, r.hours, r.workContent || ''].join(':')).join('|');
    }
    function readDraft() {
      try {
        const raw = localStorage.getItem(draftStorageKey());
        if (!raw) return null;
        const d = JSON.parse(raw);
        if (!d || !d.savedAt) return null;
        if (Date.now() - d.savedAt > 30 * 86400 * 1000) {
          localStorage.removeItem(draftStorageKey()); // 超过30天的暂存自动失效
          return null;
        }
        return d;
      } catch (e) { return null; }
    }
    function saveDraft() {
      if (!draftContextValid() || restoringDraft || suppressDraftSave) return;
      try {
        const ot = {};
        Object.keys(otInfo).forEach((d) => { if (otInfo[d]) ot[d] = otInfo[d]; });
        const payload = { otInfo: ot, recordSig: recordSignature(), savedAt: Date.now() };
        if (activeTab.value === 'monthfill') {
          payload.monthFill = {
            rows: JSON.parse(JSON.stringify(monthFill.rows)),
            supp: JSON.parse(JSON.stringify(monthFill.supp)),
            autoFill: !!monthFill.autoFill,
            typeDefault: monthFill.typeDefault,
          };
        } else {
          payload.dayRows = quick.dayRows.map((r) => ({
            targetId: r.targetId, hours: round1(r.hours), content: r.content || '',
          }));
          payload.weekRows = quick.weekRows.map((r) => {
            const values = {}; const contents = {};
            DAY_KEYS.forEach((k) => { values[k] = round1(r[k]); contents[k] = r.contents[k] || ''; });
            return { targetId: r.targetId, values, contents };
          });
          payload.suppRows = supp.rows.map((nr) => {
            const values = {}, types = {}, contents = {};
            DAY_KEYS.forEach((k) => {
              values[k] = round1(nr[k]);
              types[k] = nr.types[k] || quick.nonRdType;
              contents[k] = nr.contents[k] || '';
            });
            return { personId: nr.personId, dayHours: round1(nr.dayHours), dayType: nr.dayType,
              values, types, contents, clears: nr.clears || {}, dayClears: nr.dayClears || [] };
          });
          payload.autoFill = !!supp.autoFill;
        }
        localStorage.setItem(draftStorageKey(), JSON.stringify(payload));
        draftSavedAt.value = Date.now();
        hasDraft.value = true;
      } catch (e) { /* 存储不可用时静默 */ }
    }
    function scheduleDraftSave() {
      if (!dataReady && activeTab.value !== 'monthfill') return;
      if (draftTimer) clearTimeout(draftTimer);
      draftTimer = setTimeout(saveDraft, 300);
    }
    function clearDraft() {
      if (draftTimer) { clearTimeout(draftTimer); draftTimer = null; }
      try { localStorage.removeItem(draftStorageKey()); } catch (e) { /* ignore */ }
      hasDraft.value = false;
      draftSavedAt.value = 0;
    }
    function restoreDraft() {
      if (!draftContextValid()) return false;
      const d = readDraft();
      if (!d || d.recordSig !== recordSignature()) return false;
      restoringDraft = true;
      try {
        if (activeTab.value === 'monthfill') {
          const mf = d.monthFill;
          if (!mf) return false;
          (mf.rows || []).forEach((s) => {
            const row = monthFill.rows.find((r) => r.targetId === s.targetId);
            if (row) {
              // 项目周期外的旧草稿值直接丢弃，不再带回界面
              const vals = {}, conts = {};
              Object.keys(s.values || {}).forEach((d) => { if (fillDateInRange(d)) vals[d] = s.values[d]; });
              Object.keys(s.contents || {}).forEach((d) => { if (fillDateInRange(d)) conts[d] = s.contents[d]; });
              row.values = vals;
              row.contents = conts;
            }
          });
          const restoredSupp = {};
          Object.keys(mf.supp || {}).forEach((pid) => {
            const days = {};
            Object.keys(mf.supp[pid] || {}).forEach((d) => {
              if (fillDateInRange(d)) days[d] = mf.supp[pid][d];
            });
            restoredSupp[pid] = days;
          });
          monthFill.supp = restoredSupp;
          // 自动补足统一默认关：即使旧草稿里开着，也不恢复，避免自动填报
          monthFill.autoFill = false;
          if (mf.typeDefault) monthFill.typeDefault = mf.typeDefault;
          const savedOtM = d.otInfo || {};
          Object.keys(savedOtM).forEach((ds) => { otInfo[ds] = savedOtM[ds]; });
          draftSavedAt.value = d.savedAt || 0;
          hasDraft.value = true;
          return true;
        }
        const dayInRange = fillDateInRange(quick.date);
        (d.dayRows || []).forEach((s) => {
          if (!dayInRange) return;
          const row = quick.dayRows.find((r) => r.targetId === s.targetId);
          if (row) { row.hours = round1(s.hours); row.content = s.content || ''; }
        });
        (d.weekRows || []).forEach((s) => {
          const row = quick.weekRows.find((r) => r.targetId === s.targetId);
          if (!row) return;
          DAY_KEYS.forEach((k, i) => {
            if (!fillDateInRange(weekDates.value[i].date)) return;
            row[k] = round1((s.values || {})[k]);
            row.contents[k] = (s.contents || {})[k] || '';
          });
        });
        const suppMap = {};
        (d.suppRows || []).forEach((s) => { suppMap[s.personId] = s; });
        supp.rows.forEach((nr) => {
          const s = suppMap[nr.personId];
          if (!s) return;
          if (dayInRange) {
            nr.dayHours = round1(s.dayHours);
            nr.dayType = s.dayType || nr.dayType;
            nr._prevDayType = nr.dayType;
          }
          DAY_KEYS.forEach((k, i) => {
            if (!fillDateInRange(weekDates.value[i].date)) return;
            nr[k] = round1((s.values || {})[k]);
            nr.types[k] = (s.types || {})[k] || nr.types[k];
            nr._prevTypes[k] = nr.types[k];
            nr.contents[k] = (s.contents || {})[k] || '';
          });
          nr.clears = s.clears || {};
          nr.dayClears = s.dayClears || [];
        });
        // 同上：日填/周填草稿也不恢复自动补足开关
        supp.autoFill = false;
        const savedOt = d.otInfo || {};
        Object.keys(savedOt).forEach((ds) => { otInfo[ds] = savedOt[ds]; });
        draftSavedAt.value = d.savedAt || 0;
        hasDraft.value = true;
        return true;
      } finally { restoringDraft = false; }
    }
    async function withoutDraftSave(fn) {
      suppressDraftSave = true;
      try { return await fn(); } finally {
        if (draftTimer) { clearTimeout(draftTimer); draftTimer = null; }
        suppressDraftSave = false;
      }
    }
    const draftTimeLabel = computed(() => draftSavedAt.value
      ? new Date(draftSavedAt.value).toLocaleString('zh-CN', { hour12: false }) : '');
    async function resetDraft() {
      clearDraft();
      await withoutDraftSave(async () => {
        if (activeTab.value === 'monthfill') await loadMonthFill();
        else { rebuildRows(); scheduleCheck(); }
      });
      ElementPlus.ElMessage.success('已清除暂存，工时已按数据库记录与制度工时重新载入');
    }
    // 加班佐证+审批：按日期缓存，提交时写入每条加班工时记录
    const otInfo = reactive({});
    const otDialog = reactive({ visible: false, dates: [], evidence: '', approver: '' });
    const pendingRecords = ref([]);
    function disabledWeekStart(d) { return d.getDay() !== 1; }
    async function loadFilledDates(year) {
      const seq = ++filledSeq;
      const y = Number(year) || new Date().getFullYear();
      filledYear.value = y;
      const main = fillMode.value === 'person' ? quick.personId : quick.projectId;
      // 按项目填报时主项是项目，但判断必须落到「人」：同一人可能在多个项目都有工时。
      const pids = fillMode.value === 'person'
        ? (main ? [main] : [])
        : (main ? (projectPersons.value[main] || []) : []);
      if (!pids.length) {
        filledDates.value = []; rdFilledDates.value = []; rdFilledByPerson.value = {};
        return;
      }
      const rangeBase = { startDate: y + '-01-01', endDate: y + '-12-31' };
      try {
        // 按人取数并缓存；研发工时覆盖的是该人在全部项目的记录，而不是当前项目页面数据。
        const results = await Promise.all(pids.map(async (pid) => {
          const key = y + '|person|' + pid;
          let any = filledCache[key];
          let rd = rdDatesCache[key];
          if (!any || !rd) {
            // 一次区间查询同时得到「任意工时日期」与「研发覆盖日期」，避免每人两次请求
            const list = await http.get('/api/workhour/range', { ...rangeBase, personId: pid });
            const anySet = {}, rdSet = {};
            (list || []).forEach((r) => {
              if (!(Number(r.hours) > 0) || !r.workDate) return;
              anySet[r.workDate] = 1;
              if (r.workType === '研发') rdSet[r.workDate] = 1;
            });
            any = Object.keys(anySet);
            rd = Object.keys(rdSet);
            filledCache[key] = any;
            rdDatesCache[key] = rd;
          }
          return { pid, any, rd };
        }));
        if (seq !== filledSeq) return;
        const anySet = {}, rdSet = {}, byPerson = {};
        results.forEach((x) => {
          x.any.forEach((d) => { anySet[d] = 1; });
          x.rd.forEach((d) => { rdSet[d] = 1; });
          byPerson[String(x.pid)] = x.rd;
        });
        filledDates.value = Object.keys(anySet);
        rdFilledDates.value = Object.keys(rdSet);
        rdFilledByPerson.value = byPerson;
        // 月份三档标识依赖工作日历判断「应填日是否已全部登记」，确保日历就绪后再着色
        ensureCalendar(y).then(() => nextTick(applyMonthPanelMarks));
      } catch (e) {
        if (seq === filledSeq) {
          filledDates.value = []; rdFilledDates.value = []; rdFilledByPerson.value = {};
        }
      }
    }
    // 月份填报状态：empty=整月未填，partial=部分应填日已填但未填完，complete=全部应填日均已登记。
    // 按项目填报时同一人可能跨多个项目：研发覆盖按「人员×日期」判断，并把该人在其他
    // 项目的研发工时并入；项目下所有参与人都覆盖才算已填完，不能只看当前项目页面数据。
    function monthFillProgress(monthKey) {
      const empty = { state: 'empty', filled: 0, done: 0, required: 0,
        hasCalendar: false, perPerson: false, personCount: 0 };
      if (!monthKey) return empty;
      const filled = filledDates.value.filter((d) => d.indexOf(monthKey + '-') === 0);
      const prefix = monthKey + '-';
      const isProject = fillMode.value === 'project';
      const pids = isProject
        ? rowTargets.value.map((t) => t.id)
        : (quick.personId ? [quick.personId] : []);
      // 研发日期按人取（跨全部项目）；无人员数据时退回并集，避免误判为已填完
      const rdSets = pids.map((pid) => {
        const dates = rdFilledByPerson.value[String(pid)] || rdFilledDates.value;
        return new Set(dates.filter((d) => d.indexOf(prefix) === 0));
      });
      const unionSet = new Set(rdFilledDates.value.filter((d) => d.indexOf(prefix) === 0));
      // 日历未加载时不能误判为「已填完」，先按部分已填显示
      const hasCalendar = Object.keys(requiredDays.value).some((d) => d.indexOf(prefix) === 0);
      const requiredDates = [];
      if (hasCalendar) {
        const end = Number(lastDayOfMonth(monthKey).slice(8, 10)) || 30;
        for (let day = 1; day <= end; day++) {
          const ds = prefix + String(day).padStart(2, '0');
          // 项目周期外的应填日根本不需要登记，不计入分母（如项目 8/11 开始时 8/1–8/10）
          if (!isRequiredDate(ds) || !fillDateInRange(ds)) continue;
          requiredDates.push(ds);
        }
      }
      // 一人一天：该人跨全部项目的研发工时覆盖即算该日已填；项目需全员都覆盖
      const done = requiredDates.filter((ds) => rdSets.length
        ? rdSets.every((s) => s.has(ds))
        : unionSet.has(ds)).length;
      const required = requiredDates.length;
      // 周期内没有任何应填日时，只要有登记就算填完，避免误判为「部分已填」
      const state = !filled.length ? 'empty'
        : (!hasCalendar || (required > 0 && done < required) ? 'partial' : 'complete');
      return { state, filled: filled.length, done, required, hasCalendar,
        perPerson: isProject && rdSets.length > 0, personCount: rdSets.length };
    }
    function monthFillState(monthKey) { return monthFillProgress(monthKey).state; }
    function monthStateClass(state) {
      return state === 'complete' ? 'wh-filled-month'
        : (state === 'partial' ? 'wh-partial-month' : 'wh-empty-month');
    }
    function dateCellClass(arg) {
      // Element Plus 2.7.x 传入的是 Date 对象，不是 { date, type }
      const d = arg && arg.date ? arg.date : arg;
      if (!(d instanceof Date)) return '';
      if (activeTab.value === 'monthfill') {
        const m = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
        // 项目周期外的月份不可填报，单独标识，避免与「可填但未填」混淆
        if (disabledFillMonth(new Date(d.getFullYear(), d.getMonth(), 1))) return 'wh-disabled-month';
        return monthStateClass(monthFillState(m));
      }
      if (!filledDates.value.length) return '';
      const s = fmtDate(d);
      return filledDates.value.indexOf(s) !== -1 ? 'wh-filled-date' : 'wh-empty-date';
    }
    // Element Plus 月份视图不转发 cell-class-name，面板打开后直接给月份单元格加标识类
    function applyMonthPanelMarks() {
      const tds = document.querySelectorAll('.el-month-table td');
      if (!tds.length) return;
      const monthNo = { '一月': 1, '二月': 2, '三月': 3, '四月': 4, '五月': 5, '六月': 6,
        '七月': 7, '八月': 8, '九月': 9, '十月': 10, '十一月': 11, '十二月': 12 };
      tds.forEach((td) => {
        const text = (td.querySelector('.cell') || td).textContent.trim();
        const no = monthNo[text];
        if (!no) return;
        const key = `${filledYear.value}-${String(no).padStart(2, '0')}`;
        const disabled = disabledFillMonth(new Date(filledYear.value, no - 1, 1));
        const p = monthFillProgress(key);
        td.classList.toggle('wh-disabled-month', disabled);
        td.classList.toggle('wh-filled-month', !disabled && p.state === 'complete');
        td.classList.toggle('wh-partial-month', !disabled && p.state === 'partial');
        td.classList.toggle('wh-empty-month', !disabled && p.state === 'empty');
        const label = disabled ? '不可填报（不在所选人员/项目的项目周期内）'
          : (p.state === 'complete' ? '已填完' : (p.state === 'partial' ? '部分已填' : '未填'));
        const covered = p.perPerson ? '全员研发覆盖应填日' : '研发工时覆盖应填日';
        const scope = p.perPerson ? '（' + p.personCount + '人，含其他项目）' : '';
        td.title = disabled ? key + '：' + label
          : (p.hasCalendar
            ? key + '：' + label + '，' + covered + ' ' + p.done + '/' + p.required + scope
            : key + '：' + label + '，已登记 ' + p.filled + ' 天（工作日历未加载）');
      });
    }
    // 保存/清除暂存后使日期缓存失效，月份面板状态随库内数据刷新
    function invalidateRdDatesCache() {
      Object.keys(rdDatesCache).forEach((k) => delete rdDatesCache[k]);
      Object.keys(filledCache).forEach((k) => delete filledCache[k]);
    }
    function onCalendarPanelChange(d) {
      if (!d) return;
      loadFilledDates(new Date(d).getFullYear());
    }
    function onPickerVisibleChange(visible) {
      if (visible) ensureCalendar(filledYear.value).then(() => nextTick(applyMonthPanelMarks));
    }
    function ensureCalendarForSelection() {
      const years = new Set();
      if (quick.date) years.add(quick.date.slice(0, 4));
      if (quick.weekStart) {
        years.add(quick.weekStart.slice(0, 4));
        years.add(addDays(quick.weekStart, 6).slice(0, 4));
      }
      years.forEach((y) => ensureCalendar(y));
    }
    // 已加载的库内记录（用于回填与计算增量，避免重复计入上限）
    const rangeRecords = ref([]);
    const rangeMap = ref({});
    // 月填整月记录索引（与 rangeMap 同业务键），用于判断某格库内记录是否已审核
    const monthFillMap = ref({});
    // 当前填报上下文的库内记录与考勤基线是否已加载完成。
    // 切换人员/日期时若用旧上下文的数据计算增量，会把库内已有工时误当成新增，触发假超限。
    let dataReady = false;
    let rangeSeq = 0;
    // 月统计
    const monthRecords = ref([]);
    const monthMeta = ref(null);
    const monthLoading = ref(false);
    // 人工工时查询（年度）：默认按人员汇总，可选按项目；筛选为空则统计全企业全年
    // 支持 URL 参数 summaryBy=project 直达按项目视图，便于分享与复核
    const initSummaryBy = new URLSearchParams((location.hash.split('?')[1] || '')).get('summaryBy');
    const summaryBy = ref(initSummaryBy === 'project' ? 'project' : 'person');
    const monthFilter = reactive({ year: String(new Date().getFullYear()), personId: null, projectId: null });
    // 查询页专用：按年度联动的人员/项目选项（只含当年实际有数据者），不与填报页共用
    const yearPersonOptions = ref([]);
    const yearProjectOptions = ref([]);
    // 审核页专用：按月份联动的人员/项目选项（只含当月实际有数据者）
    const auditPersonOptions = ref([]);
    const auditProjectOptions = ref([]);
    // 按人按日考勤基线 / 差额说明编辑
    const attDialog = reactive({ visible: false, personId: null, workDate: '', attendanceHours: 0, note: '' });
    function openAttendanceNote(row) {
      if (!row) return;
      attDialog.personId = row.personId;
      attDialog.workDate = row.workDate;
      attDialog.attendanceHours = Number(row.attendanceHours) || 0;
      attDialog.note = row.note || '';
      attDialog.visible = true;
    }
    async function saveAttendanceNote() {
      if (!attDialog.personId || !attDialog.workDate) return;
      try {
        await http.post('/api/workhour/day-note', {
          notes: [{ personId: attDialog.personId, workDate: attDialog.workDate,
            attendanceHours: attDialog.attendanceHours, note: attDialog.note }],
        });
        attDialog.visible = false;
        ElementPlus.ElMessage.success('按日考勤基线已保存');
        await loadMonthStats();
      } catch (e) { ElementPlus.ElMessage.error(e.message || '保存失败'); }
    }

    const projectMap = computed(() => {
      const m = {}; projectOptions.value.forEach((p) => { m[p.id] = p; }); return m;
    });
    // 工时填报只允许「进行中」项目；已完成/已中止/其他状态不进入填报下拉与行列表
    const activeProjectOptions = computed(() =>
      projectOptions.value.filter((p) => p.status === '进行中'));
    // 按项目填报：先按项目类型筛选，再选具体项目（项目编号 + 项目名称）
    const projectTypeOptions = computed(() => {
      const set = new Set();
      activeProjectOptions.value.forEach((p) => { if (p.type) set.add(p.type); });
      return Array.from(set).sort((a, b) => a.localeCompare(b, 'zh-CN'));
    });
    const filteredProjectOptions = computed(() => {
      const t = quick.projectType;
      if (!t) return activeProjectOptions.value;
      return activeProjectOptions.value.filter((p) => p.type === t);
    });
    function onProjectTypeChange() {
      if (quick.projectId && !filteredProjectOptions.value.some((p) => String(p.id) === String(quick.projectId))) {
        quick.projectId = null;
      }
    }
    function projectOf(id) {
      return projectOptions.value.find((p) => String(p.id) === String(id)) || null;
    }
    function inProjectRange(p, date) {
      if (!p || !date) return true;
      return (!p.startDate || date >= p.startDate) && (!p.endDate || date <= p.endDate);
    }
    // 某个填报行在指定日期能否填研发工时：按人模式看该行项目，按项目模式看当前项目。
    // 项目须为「进行中」且日期落在其起止日期内，否则该格不可填、不提交。
    function targetAllowsDate(targetId, date) {
      const p = fillMode.value === 'person' ? projectOf(targetId) : projectOf(quick.projectId);
      return !!(p && p.status === '进行中' && inProjectRange(p, date));
    }
    // 当前视图涉及的日期：日填=所选日；周填=周一至周日；月填=整月。
    // 按人填报据此剔除与该视图所有日期都不相交的项目（例如已结束项目不再出现在12月）。
    function currentFillDates() {
      if (activeTab.value === 'day') return quick.date ? [quick.date] : [];
      if (activeTab.value === 'week') {
        if (!quick.weekStart) return [];
        return DAY_KEYS.map((_, i) => addDays(quick.weekStart, i));
      }
      if (activeTab.value === 'monthfill' && monthFill.month) {
        const end = lastDayOfMonth(monthFill.month);
        const out = [];
        for (let d = monthFill.month + '-01'; d <= end; d = addDays(d, 1)) out.push(d);
        return out;
      }
      return [];
    }
    // 当前填报主项允许的日期范围：按项目=该项目周期；按人员=该人员所有进行中项目的并集
    function selectionRange() {
      if (fillMode.value === 'project') {
        const p = projectOf(quick.projectId);
        return { start: p ? (p.startDate || '') : '', end: p ? (p.endDate || '') : '' };
      }
      const ids = personProjects.value[quick.personId] || [];
      const ps = ids.map(projectOf).filter((p) => p && p.status === '进行中');
      const starts = ps.map((p) => p.startDate).filter(Boolean).sort();
      const ends = ps.map((p) => p.endDate).filter(Boolean).sort();
      return { start: starts[0] || '', end: ends[ends.length - 1] || '' };
    }
    function disabledFillDate(d) {
      if (!d) return false;
      const date = fmtDate(d);
      const r = selectionRange();
      return !!((r.start && date < r.start) || (r.end && date > r.end));
    }
    function disabledFillWeekStart(d) {
      if (!d || d.getDay() !== 1) return true;
      if (disabledFillDate(d)) return true;
      const r = selectionRange();
      const end = addDays(fmtDate(d), 6);
      return !!(r.end && end > r.end);
    }
    function disabledFillMonth(d) {
      if (!d) return false;
      const m = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      const first = m + '-01';
      const last = m + '-' + String(new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()).padStart(2, '0');
      const r = selectionRange();
      return !!((r.start && last < r.start) || (r.end && first > r.end));
    }
    // 当前填报主项的项目周期内才需要填报；周期外日期不可填、不校验、不提示。
    // 与 disabledFillMonth/disabledFillDate 共用 selectionRange，保证界面禁用态与校验口径一致。
    function fillDateInRange(date) {
      if (!date) return false;
      const r = selectionRange();
      return !((r.start && date < r.start) || (r.end && date > r.end));
    }
    // 提交后端的「工作日必填/达标」校验区间必须同样收窄到项目周期，
    // 否则整月提交时后端会把项目开始前的应填日也算作未登记。
    // 与 fillDateInRange 共用口径：逐日判断并把连续可填日合并为子区间。
    function rangesInFillPeriod(startDate, endDate) {
      if (!startDate || !endDate || endDate < startDate) return [];
      const out = [];
      let cur = null;
      for (let d = startDate; d <= endDate; d = addDays(d, 1)) {
        if (fillDateInRange(d)) {
          if (cur) cur.endDate = d;
          else cur = { startDate: d, endDate: d };
        } else if (cur) {
          out.push(cur);
          cur = null;
        }
      }
      if (cur) out.push(cur);
      return out;
    }
    function personsForCheck() {
      if (fillMode.value === 'person') return quick.personId ? [quick.personId] : [];
      return rowTargets.value.map((t) => t.id);
    }
    // 提交前兜底校验：每条研发工时都必须属于进行中项目且落在项目起止日期内
    function invalidPeriodRows(records) {
      const out = [];
      (records || []).forEach((r) => {
        if (r.workType !== '研发' || !(Number(r.hours) > 0)) return;
        const p = projectOf(r.projectId);
        const issues = [];
        if (!p) issues.push('项目不存在');
        else {
          if (p.status !== '进行中') issues.push('项目状态为「' + (p.status || '未设置') + '」');
          if (!inProjectRange(p, r.workDate)) {
            issues.push('日期不在项目周期 ' + (p.startDate || '不限') + ' ~ ' + (p.endDate || '不限'));
          }
        }
        if (issues.length) out.push({ name: p ? p.name : '项目#' + r.projectId, date: r.workDate, msg: issues.join('，') });
      });
      return out;
    }
    const personMap = computed(() => {
      const m = {}; personOptions.value.forEach((p) => { m[p.id] = p; }); return m;
    });

    // 按当前填报日期联动过滤填报对象（与审核/查询页口径一致：时间→项目→人员）。
    // 日期未选时不过滤（显示全部）；选定后只保留周期覆盖所选日期的「进行中」项目，
    // 人员则保留其参与项目中至少有一个在此期间可填报者。
    const dateFilteredProjectOptions = computed(() => {
      const dates = currentFillDates();
      if (!dates.length) return filteredProjectOptions.value;
      return filteredProjectOptions.value.filter((p) =>
        p.status === '进行中' && dates.some((d) => inProjectRange(p, d)));
    });
    const dateFilteredPersonOptions = computed(() => {
      const dates = currentFillDates();
      if (!dates.length) return filteredPersonOptions.value;
      return filteredPersonOptions.value.filter((p) => {
        const ids = personProjects.value[p.id] || [];
        return ids.some((id) => {
          const pr = projectOf(id);
          return pr && pr.status === '进行中' && dates.some((d) => inProjectRange(pr, d));
        });
      });
    });
    // 日期变化后，若已选填报对象不再符合日期过滤，则清空（避免残留跨周期对象）
    function onFillDateChange() {
      if (fillMode.value === 'person') {
        if (quick.personId && !dateFilteredPersonOptions.value.some((p) => String(p.id) === String(quick.personId))) {
          quick.personId = null;
        }
      } else {
        if (quick.projectId && !dateFilteredProjectOptions.value.some((p) => String(p.id) === String(quick.projectId))) {
          quick.projectId = null;
        }
      }
    }

    const rowTargets = computed(() => {
      if (fillMode.value === 'person') {
        if (!quick.personId) return [];
        const ids = personProjects.value[quick.personId] || [];
        const dates = currentFillDates();
        return ids.map((id) => {
          const p = projectMap.value[id];
          return { id, label: p ? p.label : '项目#' + id };
        }).filter((t) => {
          const p = projectOf(t.id);
          if (!p || p.status !== '进行中') return false;
          // 日期未选时不提前剔除；选定后只保留至少有一天落在项目周期内的项目
          if (!dates.length) return true;
          return dates.some((d) => inProjectRange(p, d));
        });
      }
      if (!quick.projectId) return [];
      const selected = projectOf(quick.projectId);
      if (!selected || selected.status !== '进行中') return [];
      const ids = projectPersons.value[quick.projectId] || [];
      return ids.map((id) => {
        const p = personMap.value[id];
        return { id, label: p ? p.label : '人员#' + id };
      });
    });

    function resolveIds(targetId) {
      return fillMode.value === 'person'
        ? { pid: quick.personId, prid: targetId }
        : { pid: targetId, prid: quick.projectId };
    }
    function recKey(personId, projectId, date, workType, nonRdType) {
      return [personId, projectId || 0, date, workType || '研发', nonRdType || ''].join('|');
    }
    function findRecord(personId, projectId, date, workType, nonRdType) {
      return rangeMap.value[recKey(personId, projectId, date, workType, nonRdType)] || null;
    }
    // 已审核工时只读：日/周填查 rangeMap，月填查 monthFillMap。
    // 已审核记录不允许修改/删除（与后端 batch-save 的内控校验一致）。
    function isAudited(personId, projectId, date, workType, nonRdType) {
      const key = recKey(personId, projectId, date, workType, nonRdType);
      const rec = rangeMap.value[key] || monthFillMap.value[key];
      return !!rec && rec.status === '已审核';
    }
    // 某行/某格是否已审核：研发格按 target 解析人员与项目，非研发补足按人员且项目=0
    function rdAudited(targetId, date) {
      const { pid, prid } = resolveIds(targetId);
      return isAudited(pid, prid, date, '研发', '');
    }
    function nonRdAudited(personId, date, type) {
      return isAudited(personId, 0, date, '非研发', type);
    }

    // ---------- 日期与汇总 ----------
    const weekDates = computed(() => {
      if (!quick.weekStart) return DAY_LABELS.map((l) => ({ label: l, date: '' }));
      return DAY_LABELS.map((label, i) => {
        const d = addDays(quick.weekStart, i);
        return { label: label + ' ' + (Number(d.slice(5, 7)) + '/' + Number(d.slice(8, 10))), date: d };
      });
    });
    // 日填只有一天：整行按所选日期的日历类型着色
    function dayTableCellClass() { return dateShadeClass(quick.date); }
    // 周填按列着色：用列 property（mon~sun）定位到具体日期
    function weekTableCellClass({ column }) {
      const idx = DAY_KEYS.indexOf(column && column.property);
      if (idx < 0) return '';
      return dateShadeClass((weekDates.value[idx] || {}).date);
    }
    function rowSum(row) { return sumObj(row); }
    function suppAt(row, col) { return Number((row || {})[col]) || 0; }
    // 某列（某天）全部补足行的非研发工时之和
    function suppSumAt(col) {
      return supp.rows.reduce((s, r) => s + suppAt(r, col), 0);
    }
    function dayTotal(col) {
      return quick.weekRows.reduce((s, r) => s + (Number(r[col]) || 0), 0) + suppSumAt(col);
    }
    const weekGrandTotal = computed(() => quick.weekRows.reduce((s, r) => s + rowSum(r), 0)
      + supp.rows.reduce((s, r) => s + rowSum(r), 0));
    const dayGrandTotal = computed(() => quick.dayRows.reduce((s, r) => s + (Number(r.hours) || 0), 0)
      + supp.rows.reduce((s, r) => s + (Number(r.dayHours) || 0), 0));

    // ---------- 实时测算（按人维度，逐人校验净增量） ----------
    const checks = ref({});
    const checkLoading = ref(false);
    let checkTimer = null;

    function currentRows() {
      return activeTab.value === 'week' ? quick.weekRows : quick.dayRows;
    }
    let checkSeq = 0; // 请求序号：防止旧请求结果覆盖最新输入
    function scheduleCheck() {
      clearTimeout(checkTimer);
      if (!dataReady) return; // 数据未就绪时不测算，避免假超限提醒
      checkTimer = setTimeout(checkAll, 120);
    }

    // 实时测算只关心应填日：非应填日为加班，不参与上限校验
    function requiredDelta(obj, original) {
      return DAY_KEYS.reduce((s, k, i) => {
        if (!isRequiredDate(weekDates.value[i].date)) return s;
        return s + ((Number(obj[k]) || 0) - (Number((original || {})[k]) || 0));
      }, 0);
    }
    async function checkAll() {
      if (!dataReady) return;
      if (['month', 'monthfill', 'list'].includes(activeTab.value)) { checks.value = {}; return; }
      const targets = rowTargets.value;
      if (!targets.length) { checks.value = {}; return; }
      // amount 传净增量：库内已有 + 增量 = 提交后总量，避免加载回填后重复计入
      const deltas = {};
      const addDelta = (pid, v) => { if (pid) deltas[pid] = (deltas[pid] || 0) + (Number(v) || 0); };
      currentRows().forEach((row) => {
        const pid = fillMode.value === 'person' ? quick.personId : row.targetId;
        if (activeTab.value === 'week') addDelta(pid, requiredDelta(row, row.original));
        else if (isRequiredDate(quick.date)) {
          addDelta(pid, (Number(row.hours) || 0) - (Number(row.originalHours) || 0));
        }
      });
      supp.rows.forEach((nr) => {
        const d = nr.personId;
        const nrDelta = activeTab.value === 'week'
          ? requiredDelta(nr, nr.original)
          : (isRequiredDate(quick.date) ? (Number(nr.dayHours) || 0) - (Number(nr.originalDay) || 0) : 0);
        addDelta(d, nrDelta);
      });
      const paramsBase = {};
      if (activeTab.value === 'day') paramsBase.date = quick.date;
      else paramsBase.weekStart = quick.weekStart;
      if (!paramsBase.date && !paramsBase.weekStart) { checks.value = {}; return; }
      checkLoading.value = true;
      const seq = ++checkSeq;
      try {
        const pairs = await Promise.all(Object.keys(deltas).map(async (pid) => {
          const r = await http.get('/api/workhour/hours-check', {
            ...paramsBase, personId: Number(pid), amount: deltas[pid],
          });
          return [pid, r];
        }));
        if (seq !== checkSeq) return; // 已有更新的输入，丢弃过期结果
        checks.value = Object.fromEntries(pairs);
      } catch (e) { if (seq === checkSeq) checks.value = {}; }
      finally { if (seq === checkSeq) checkLoading.value = false; }
    }

    function scopeOf(pid) {
      const r = checks.value[pid];
      if (!r) return null;
      return activeTab.value === 'week' ? r.week : r.day;
    }
    const scopeLabel = computed(() => activeTab.value === 'week' ? '本周' : '当日');
    const noRelationHint = computed(() => {
      if (fillMode.value === 'person') return !!(quick.personId && !rowTargets.value.length);
      return !!(quick.projectId && !rowTargets.value.length);
    });
    const overPersons = computed(() => Object.keys(checks.value).filter((pid) => {
      const s = scopeOf(pid); return s && s.over;
    }));
    const isOverLimit = computed(() => overPersons.value.length > 0);
    const primaryScope = computed(() => {
      const pid = fillMode.value === 'person' ? quick.personId : overPersons.value[0];
      return pid ? scopeOf(pid) : null;
    });
    function isRowOver(row) {
      const pid = fillMode.value === 'person' ? quick.personId : row.targetId;
      const s = scopeOf(pid);
      return !!(s && s.over);
    }
    function overName(pid) {
      const p = personMap.value[pid];
      return p ? p.name : '人员#' + pid;
    }
    const overDetail = computed(() => overPersons.value.map((pid) => {
      const s = scopeOf(pid);
      return overName(pid) + '（' + s.used + '/' + s.limit + 'h，超出 ' + Math.abs(s.remain) + 'h）';
    }).join('；'));
    // 工时不足明细：应填日研发+非研发合计 < 上限
    const shortRows = computed(() => {
      if (['month', 'monthfill', 'list'].includes(activeTab.value)) return [];
      const out = [];
      supp.rows.forEach((nr) => {
        DAY_KEYS.forEach((col) => {
          if (activeTab.value === 'day' && col !== 'mon') return;
          const isWeek = activeTab.value === 'week';
          const date = isWeek ? weekDates.value[DAY_KEYS.indexOf(col)].date : quick.date;
          if (!date) return;
          if (!requiredAt(nr, col)) return;
          const rd = rdTotalAt(nr, col);
          const nonRd = Number(isWeek ? nr[col] : nr.dayHours) || 0;
          const eff = effectiveAt(nr, col);
          if (rd + nonRd + 1e-6 < eff) {
            out.push({
              personId: nr.personId, name: nr.label, date, col,
              rd: Math.round(rd * 100) / 100,
              total: Math.round((rd + nonRd) * 100) / 100,
              gap: Math.round((eff - rd - nonRd) * 100) / 100,
            });
          }
        });
      });
      return out;
    });
    const shortDetail = computed(() => shortRows.value
      .map((x) => x.name + ' ' + x.date + ' 缺 ' + x.gap + 'h').join('；'));
    const hasShort = computed(() => shortRows.value.length > 0);
    // 研发工时必填工作内容：按界面状态校验，只要研发工时>0 且工作内容为空就列出。
    // 月填尤其按整月网格检查，不能因为「没改动」就放过已显示的空内容。
    const missingContentRows = computed(() => {
      if (['month', 'list'].includes(activeTab.value)) return [];
      const out = [];
      const labelOf = (id) => {
        const t = rowTargets.value.find((x) => x.id === id);
        return t ? t.label : '主项#' + id;
      };
      if (activeTab.value === 'monthfill') {
        monthFill.rows.forEach((r) => {
          monthDates.value.forEach((day) => {
            if (!fillDateInRange(day.date)) return;
            if ((Number(r.values[day.date]) || 0) > 0 && !String(r.contents[day.date] || '').trim()) {
              out.push({ name: labelOf(r.targetId), date: day.date });
            }
          });
        });
      } else {
        currentRows().forEach((r) => {
          if (activeTab.value === 'week') {
            DAY_KEYS.forEach((k, i) => {
              const d = weekDates.value[i].date;
              if (!d || !fillDateInRange(d)) return;
              if ((Number(r[k]) || 0) > 0 && !String((r.contents || {})[k] || '').trim()) {
                out.push({ name: labelOf(r.targetId), date: d });
              }
            });
          } else if (fillDateInRange(quick.date) && (Number(r.hours) || 0) > 0
            && !String(r.content || '').trim()) {
            out.push({ name: labelOf(r.targetId), date: quick.date });
          }
        });
      }
      return out;
    });
    const missingContentDetail = computed(() => {
      const rows = missingContentRows.value;
      if (!rows.length) return '';
      return rows.slice(0, 8).map((x) => x.name + ' ' + x.date).join('；')
        + (rows.length > 8 ? ' 等 ' + rows.length + ' 处' : '');
    });
    // 错误字段定位：错误单元格高亮并定位，修改后随错误消失自动恢复。
    // 月填键必须带「周 + 日期」，不能用月内序号当周内列号，否则会错位到周几列并跨周重复。
    const errorHighlight = ref(false);
    function monthCellKey(targetId, date) {
      return 'mf-' + mondayOf(date) + '_rd_' + targetId + '-' + date;
    }
    const contentErrorCells = computed(() => {
      if (['month', 'list'].includes(activeTab.value)) return [];
      const out = [];
      if (activeTab.value === 'monthfill') {
        monthFill.rows.forEach((r) => {
          monthDates.value.forEach((d) => {
            if (!fillDateInRange(d.date)) return;
            if ((Number(r.values[d.date]) || 0) > 0 && !String(r.contents[d.date] || '').trim()) {
              out.push({ key: monthCellKey(r.targetId, d.date), field: 'content',
                msg: '研发工时必须选择工作内容', tip: '未填工作内容' });
            }
          });
        });
      } else if (activeTab.value === 'week') {
        quick.weekRows.forEach((r, ri) => {
          DAY_KEYS.forEach((k, di) => {
            const d = weekDates.value[di].date;
            if (!d || !fillDateInRange(d)) return;
            if ((Number(r[k]) || 0) > 0 && !String((r.contents || {})[k] || '').trim()) {
              out.push({ key: 'wk-' + ri + '-' + di, field: 'content',
                msg: '研发工时必须选择工作内容', tip: '未填工作内容' });
            }
          });
        });
      } else if (activeTab.value === 'day') {
        quick.dayRows.forEach((r, ri) => {
          if (!fillDateInRange(quick.date)) return;
          if ((Number(r.hours) || 0) > 0 && !String(r.content || '').trim()) {
            out.push({ key: 'dy-' + ri + '-c', field: 'content',
              msg: '研发工时必须选择工作内容', tip: '未填工作内容' });
          }
        });
      }
      return out;
    });
    // 月填跨项目汇总：同一人同一天多个项目同时实施时，单格不超限但合计超过制度/考勤工时的场景。
    // 按人×日汇总后即时报错，并把涉及的项目格全部标红定位，避免只在后端提交时才被拦截。
    function monthRdCap(personId, date) {
      const slot = basisSlot(personId, date);
      const att = slot ? (Number(slot.attendanceHours) || 0) : 0;
      const base = slot ? (Number(slot.baseline) || 0) : 0;
      return round1(att || base || (isRequiredDate(date) ? dailyAlert.value : 0));
    }
    const monthRdOverMap = computed(() => {
      const map = {};
      if (activeTab.value !== 'monthfill' || monthFill.loading
        || monthFillLoadedKey.value !== monthFillKey()) return map;
      // 按人模式只有选定人员；按项目模式为项目参与人，与补足行口径一致。
      const persons = fillMode.value === 'person'
        ? (quick.personId ? [{ id: quick.personId }] : [])
        : rowTargets.value;
      persons.forEach((p) => {
        monthDates.value.forEach((d) => {
          if (!d.date || !requiredOn(Number(p.id), d.date)) return;
          const rd = monthRdAt(p.id, d.date);
          const limit = monthRdCap(p.id, d.date);
          if (!limit || rd <= limit + 1e-6) return;
          map[p.id + '|' + d.date] = {
            pid: p.id, date: d.date, rd: round1(rd), limit: round1(limit),
            over: round1(rd - limit),
          };
        });
      });
      return map;
    });
    const monthRdOverRows = computed(() => Object.keys(monthRdOverMap.value)
      .sort((a, b) => a.localeCompare(b))
      .map((k) => monthRdOverMap.value[k]));
    const monthRdOverDetail = computed(() => {
      const rows = monthRdOverRows.value;
      if (!rows.length) return '';
      return rows.slice(0, 5).map((x) => personNameOf(x.pid) + ' ' + x.date
        + ' 合计 ' + x.rd + 'h（超 ' + x.over + 'h）').join('；')
        + (rows.length > 5 ? ' 等 ' + rows.length + ' 处' : '');
    });
    function monthOverInfo(pid, date) {
      return monthRdOverMap.value[pid + '|' + date] || null;
    }
    function monthCellOverTitle(targetId, date) {
      if (!date) return '';
      const info = monthOverInfo(resolveIds(targetId).pid, date);
      if (!info) return '';
      return personNameOf(info.pid) + ' ' + info.date + '：研发合计 ' + info.rd
        + 'h，超过制度/考勤工时 ' + info.limit + 'h（超 ' + info.over + 'h）';
    }
    const monthRdOverErrorCells = computed(() => {
      if (activeTab.value !== 'monthfill') return [];
      const out = [];
      monthFill.rows.forEach((r) => {
        const { pid } = resolveIds(r.targetId);
        monthDates.value.forEach((d) => {
          if (!d.date || !targetAllowsDate(r.targetId, d.date)) return;
          const info = monthOverInfo(pid, d.date);
          if (!info) return;
          out.push({
            key: monthCellKey(r.targetId, d.date), field: 'hours',
            msg: '当日研发合计超限：' + personNameOf(info.pid) + ' ' + info.date
              + ' 合计 ' + info.rd + 'h，超过 ' + info.limit + 'h（超 ' + info.over + 'h）',
            tip: '研发合计超 ' + info.over + 'h',
          });
        });
      });
      return out;
    });
    // 超限错误定位到具体数字格：应填日单格超每日上限，或该格上调后导致超限
    const overErrorCells = computed(() => {
      if (['month', 'list'].includes(activeTab.value)) return [];
      const limit = Number(dailyAlert.value) || 8;
      const out = [];
      const bad = (h, original, required) => {
        const v = Number(h) || 0;
        if (!required) return false;
        return v > limit + 1e-6 || (isOverLimit.value && v - (Number(original) || 0) > 1e-6);
      };
      if (activeTab.value === 'day') {
        const required = isRequiredDate(quick.date);
        quick.dayRows.forEach((r, ri) => {
          if (bad(r.hours, r.originalHours, required)) out.push({ key: 'dy-' + ri + '-h', field: 'hours',
            msg: '工时 ' + (Number(r.hours) || 0) + 'h 超出上限 ' + limit + 'h', tip: '超出上限' });
        });
      } else if (activeTab.value === 'week') {
        quick.weekRows.forEach((r, ri) => {
          DAY_KEYS.forEach((k, di) => {
            const date = weekDates.value[di].date;
            if (date && bad(r[k], (r.original || {})[k], isRequiredDate(date))) {
              out.push({ key: 'wk-' + ri + '-' + di, field: 'hours',
                msg: '工时 ' + (Number(r[k]) || 0) + 'h 超出上限 ' + limit + 'h', tip: '超出上限' });
            }
          });
        });
      } else if (activeTab.value === 'monthfill') {
        monthFill.rows.forEach((r) => {
          monthDates.value.forEach((d) => {
            if (!fillDateInRange(d.date)) return;
            const h = Number(r.values[d.date]) || 0;
            if (d.required && h > limit + 1e-6) {
              out.push({ key: monthCellKey(r.targetId, d.date), field: 'hours',
                msg: '单日工时 ' + h + 'h 超出制度工时 ' + limit + 'h', tip: '超出上限' });
            }
          });
        });
        // 跨项目合计超限：把该人当日涉及的项目格一并纳入错误定位
        out.push(...monthRdOverErrorCells.value);
      }
      return out.filter((c, i, arr) => arr.findIndex((x) => x.key === c.key) === i);
    });
    // 未达标补足格：应填日研发+非研发 < 有效考勤工时，定位到非研发工时格
    const shortErrorCells = computed(() => {
      if (['month', 'list'].includes(activeTab.value)) return [];
      const out = [];
      (shortRows.value || []).forEach((x) => {
        const label = x.name + ' ' + x.date + ' 缺 ' + x.gap + 'h';
        const tip = '缺 ' + x.gap + 'h';
        if (activeTab.value === 'day') {
          out.push({ key: 'nr-day-' + x.personId, field: 'short', msg: label, tip });
        } else if (activeTab.value === 'week') {
          const di = DAY_KEYS.indexOf(x.col);
          if (di >= 0) out.push({ key: 'nr-wk-' + di + '-' + x.personId, field: 'short', msg: label, tip });
        }
      });
      return out;
    });
    // 月填未达标补足格：key 与模板补足格一致（mondayOf(date)_nr_pid-date）
    const monthShortErrorCells = computed(() => {
      if (activeTab.value !== 'monthfill') return [];
      return (monthFillShort.value || []).map((x) => ({
        key: 'mf-' + mondayOf(x.date) + '_nr_' + x.pid + '-' + x.date,
        field: 'short', msg: personNameOf(x.pid) + ' ' + x.date + ' 缺 ' + x.gap + 'h',
        tip: '缺 ' + x.gap + 'h',
      }));
    });
    const errorCells = computed(() => overErrorCells.value.concat(contentErrorCells.value,
      shortErrorCells.value, monthShortErrorCells.value));
    const errorCellKeys = computed(() => errorCells.value.map((c) => c.key));
    // 每个错误格就地显示的具体原因：detail 用于悬浮说明，tip 用于格旁短提示
    const errorDetailMap = computed(() => {
      const detail = {}, tip = {};
      errorCells.value.forEach((c) => {
        const msg = c.msg || (c.field === 'content' ? '研发工时必须选择工作内容'
          : (c.field === 'short' ? '工时未达有效考勤' : '工时超出上限'));
        const short = c.tip || msg;
        if (!detail[c.key]) detail[c.key] = [];
        if (!tip[c.key]) tip[c.key] = [];
        if (detail[c.key].indexOf(msg) === -1) detail[c.key].push(msg);
        if (tip[c.key].indexOf(short) === -1) tip[c.key].push(short);
      });
      return { detail, tip };
    });
    function errorDetailOf(key) { return (errorDetailMap.value.detail[key] || []).join('；'); }
    function errorTipOf(key) {
      const list = errorDetailMap.value.tip[key] || [];
      return list.slice(0, 2).join('；') + (list.length > 2 ? '…' : '');
    }
    // 实时高亮：错误格随输入即时标红，不再等提交时才点亮
    function isErrCell(key) { return errorCellKeys.value.indexOf(key) !== -1; }
    // 错误说明用页面顶层浮层弹出：不插在表格单元格内部，避免被表格裁剪；
    // 每个错误格鼠标移入都能弹出，新错误出现时自动弹出第一处。
    let errorPopEl = null;
    let errorPopTimer = null;
    let errorPopTarget = null;
    function ensureErrorPopEl() {
      if (errorPopEl && document.body.contains(errorPopEl)) return errorPopEl;
      errorPopEl = document.createElement('div');
      errorPopEl.className = 'wh-error-popover';
      errorPopEl.style.display = 'none';
      document.body.appendChild(errorPopEl);
      return errorPopEl;
    }
    function positionErrorPop() {
      if (!errorPopTarget || !errorPopEl || errorPopEl.style.display === 'none') return;
      const rect = errorPopTarget.getBoundingClientRect();
      const w = errorPopEl.offsetWidth;
      const h = errorPopEl.offsetHeight;
      let left = rect.left + rect.width / 2 - w / 2;
      let top = rect.top - h - 10;
      let side = 'above';
      if (top < 8) { top = rect.bottom + 10; side = 'below'; }
      left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
      errorPopEl.style.left = left + 'px';
      errorPopEl.style.top = top + 'px';
      errorPopEl.dataset.side = side;
      errorPopEl.style.setProperty('--wh-arrow-left',
        Math.max(12, Math.min(rect.left + rect.width / 2 - left, w - 12)) + 'px');
    }
    function showErrorPopover(el, key, mode) {
      const detail = errorDetailOf(key);
      if (!el || !detail) return;
      const pop = ensureErrorPopEl();
      clearTimeout(errorPopTimer);
      pop.textContent = detail;
      pop.style.display = 'block';
      pop.dataset.key = key;
      pop.dataset.mode = mode || 'hover';
      errorPopTarget = el;
      positionErrorPop();
    }
    function hideErrorPopover() {
      clearTimeout(errorPopTimer);
      errorPopTarget = null;
      if (errorPopEl) errorPopEl.style.display = 'none';
    }
    function scheduleHideErrorPop(delay) {
      clearTimeout(errorPopTimer);
      errorPopTimer = setTimeout(hideErrorPopover, delay || 4500);
    }
    function errorCellFromEvent(e) {
      const t = e.target && e.target.closest ? e.target.closest('[data-err-key]') : null;
      return t && t.classList.contains('wh-err-cell') ? t : null;
    }
    function onErrorHover(e) {
      const el = errorCellFromEvent(e);
      if (!el) return;
      const key = el.getAttribute('data-err-key');
      if (errorPopEl && errorPopEl.dataset.key === key && errorPopEl.style.display === 'block') return;
      showErrorPopover(el, key, 'hover');
      scheduleHideErrorPop(8000);
    }
    function onErrorOut(e) {
      const to = e.relatedTarget && e.relatedTarget.closest ? e.relatedTarget.closest('[data-err-key]') : null;
      if (to && to.classList.contains('wh-err-cell')) return;
      if (errorPopEl && errorPopEl.dataset.mode === 'hover') hideErrorPopover();
    }
    function onErrorPopScroll() {
      if (!errorPopTarget) return;
      const rect = errorPopTarget.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > window.innerHeight) { hideErrorPopover(); return; }
      positionErrorPop();
    }
    onMounted(() => {
      document.addEventListener('mouseover', onErrorHover);
      document.addEventListener('mouseout', onErrorOut);
      window.addEventListener('scroll', onErrorPopScroll, true);
      window.addEventListener('resize', onErrorPopScroll);
    });
    onUnmounted(() => {
      hideErrorPopover();
      document.removeEventListener('mouseover', onErrorHover);
      document.removeEventListener('mouseout', onErrorOut);
      window.removeEventListener('scroll', onErrorPopScroll, true);
      window.removeEventListener('resize', onErrorPopScroll);
      if (errorPopEl && errorPopEl.parentNode) errorPopEl.parentNode.removeChild(errorPopEl);
      errorPopEl = null;
    });
    function focusFirstError(cells) {
      const list = cells || errorCells.value;
      if (!list.length) return;
      errorHighlight.value = true;
      nextTick(() => {
        const first = list[0];
        const el = document.querySelector('[data-err-key="' + first.key + '"]');
        if (!el) return;
        el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' });
        // 独立浮层跟随第一处错误弹出，不在表格内部渲染
        showErrorPopover(el, first.key, 'auto');
        scheduleHideErrorPop(4500);
        const selector = first.field === 'short'
          ? '.el-input-number input, input'
          : (first.field === 'hours'
            ? '.el-input-number input, input'
            : '.el-cascader input, .el-select input, input');
        const input = el.querySelector(selector);
        if (input && input.focus) input.focus();
      });
    }
    function clearErrorFocus() { errorHighlight.value = false; hideErrorPopover(); }
    // 实时校验提醒：出现「新的」错误格时即时提示并定位到第一处；
    // 同一处错误只提醒一次，避免连续输入时反复弹窗/滚动打扰。
    let announcedErrorKeys = new Set();
    function resetLiveNotice() { announcedErrorKeys = new Set(); }
    watch(errorCellKeys, (keys) => {
      const list = keys || [];
      if (!list.length) { resetLiveNotice(); return; }
      if (!dataReady && activeTab.value !== 'monthfill') return;
      if (activeTab.value === 'monthfill'
        && (monthFill.loading || monthFillLoadedKey.value !== monthFillKey())) return;
      const fresh = list.filter((k) => !announcedErrorKeys.has(k));
      announcedErrorKeys = new Set(list);
      if (!fresh.length) return;
      const freshCells = errorCells.value.filter((c) => fresh.indexOf(c.key) !== -1);
      // 不再在页面顶端弹全局消息：定位到第一处错误，并在该单元格旁就地说明原因
      focusFirstError(freshCells);
    });

    function fmt(n) {
      if (n === undefined || n === null) return '0.00';
      return Number(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }

    // ---------- 加载已有记录，双向引用 ----------
    async function loadRange() {
      const seq = ++rangeSeq;
      dataReady = false; // 切换上下文期间暂停实时测算与草稿暂存
      clearTimeout(checkTimer);
      checks.value = {};
      if (activeTab.value === 'month') { loadMonthStats(); return; }
      if (activeTab.value === 'monthfill') { scheduleMonthFill(); return; }
      const hasMain = fillMode.value === 'person' ? !!quick.personId : !!quick.projectId;
      if (!hasMain || (!quick.date && !quick.weekStart)) {
        rangeRecords.value = []; rangeMap.value = {}; basis.value = { limit: dailyAlert.value, days: {} };
        rebuildRows(); return;
      }
      const params = {};
      if (fillMode.value === 'person') params.personId = quick.personId;
      else params.projectId = quick.projectId;
      if (activeTab.value === 'day') {
        params.startDate = quick.date; params.endDate = quick.date;
      } else {
        params.startDate = quick.weekStart; params.endDate = addDays(quick.weekStart, 6);
      }
      try {
        const rows = await http.get('/api/workhour/range', params);
        if (seq !== rangeSeq) return; // 已有更新的上下文请求，丢弃过期结果
        rangeRecords.value = rows || [];
        const m = {};
        (rows || []).forEach((r) => {
          m[recKey(r.personId, r.projectId, r.workDate, r.workType, r.nonRdType)] = r;
        });
        rangeMap.value = m;
      } catch (e) {
        if (seq !== rangeSeq) return;
        rangeRecords.value = []; rangeMap.value = {};
      }
      // 工时基线：按人×天跨全部项目的研发合计 / 是否应填日。
      // 按人模式传当前人；按项目模式传全部参与人（才能算出跨项目研发合计）。
      const basisPids = fillMode.value === 'person'
        ? [quick.personId]
        : rowTargets.value.map((t) => t.id);
      try {
        const b = await http.get('/api/workhour/day-basis', {
          personIds: basisPids.join(','),
          startDate: params.startDate, endDate: params.endDate,
        });
        if (seq !== rangeSeq) return;
        basis.value = b;
      } catch (e) {
        if (seq !== rangeSeq) return;
        basis.value = { limit: dailyAlert.value, days: {} };
      }
      dataReady = true;
      rebuildRows();
      scheduleCheck();
    }

    function rebuildRows() {
      quick.dayRows = rowTargets.value.map((t) => {
        const { pid, prid } = resolveIds(t.id);
        // 日期不在该项目周期内：不展示库内工时，也不作为可修改记录提交
        const rec = targetAllowsDate(t.id, quick.date)
          ? findRecord(pid, prid, quick.date, '研发', '') : null;
        const hours = rec ? (Number(rec.hours) || 0) : 0;
        return { targetId: t.id, hours, originalHours: hours,
          content: rec ? (rec.workContent || '') : '', originalContent: rec ? (rec.workContent || '') : '' };
      });
      // 研发工时只展示库内现存值，不自动补到制度工时：
      // 选择填报主项后的初始值 = 库内已有工时；用户修改后再提交覆盖，避免输入被顶回。
      quick.weekRows = rowTargets.value.map((t) => {
        const { pid, prid } = resolveIds(t.id);
        const original = emptyWeek();
        const row = { targetId: t.id, ...emptyWeek(), contents: emptyContents(),
          originalContents: emptyContents(), original };
        DAY_KEYS.forEach((k, i) => {
          const d = weekDates.value[i].date;
          // 项目已结束/尚未开始的日期：按 0 展示且不纳入原始值，避免误改、误提交
          const rec = d && targetAllowsDate(t.id, d)
            ? findRecord(pid, prid, d, '研发', '') : null;
          row[k] = rec ? (Number(rec.hours) || 0) : 0;
          original[k] = row[k];
          row.contents[k] = rec ? (rec.workContent || '') : '';
          row.originalContents[k] = row.contents[k];
        });
        return row;
      });
      // 周填同样只展示库内现存值，不做自动补齐。
      // 补足行（非研发工时）：按人=当前人员1行，按项目=全部参与人员各1行
      const targets = fillMode.value === 'person'
        ? (quick.personId ? [{ id: quick.personId, label: (personMap.value[quick.personId] || {}).name || '人员#' + quick.personId }] : [])
        : rowTargets.value;
      // 保留用户已手动改动的值（若人员集合未变），否则新建
      const prev = {};
      supp.rows.forEach((r) => { prev[r.personId] = r; });
      supp.rows = targets.map((t) => {
        const nr = prev[t.id] || newSuppRow(t.id, t.label);
        nr.label = t.label;
        const dt = nr.dayType || quick.nonRdType;
        const dRec = findRecord(t.id, 0, quick.date, '非研发', dt);
        nr.dayType = dt;
        nr._prevDayType = dt;
        nr.dayHours = dRec ? (Number(dRec.hours) || 0) : 0;
        nr.originalDay = nr.dayHours;
        DAY_KEYS.forEach((k, i) => {
          const d = weekDates.value[i].date;
          const tp = nr.types[k] || quick.nonRdType;
          const rec = d ? findRecord(t.id, 0, d, '非研发', tp) : null;
          nr[k] = rec ? (Number(rec.hours) || 0) : 0;
          nr.original[k] = nr[k];
          nr.types[k] = tp;
          nr._prevTypes[k] = tp;
          nr.contents[k] = rec ? (rec.workContent || '') : '';
        });
        return nr;
      });
      // 有可用草稿时按暂存值恢复；否则保持库内原值，不自动补非研发工时。
      if (!restoreDraft()) scheduleCheck();
    }

    // ---------- 月填：整月按人×日矩阵 ----------
    let monthFillSeq = 0;
    let monthFillTimer = null;
    // 切换 Tab / 月份 / 主项 / 日历完成时会在同一批内多次触发加载；
    // 合并为一次，避免重复发起整套请求造成首开卡顿。
    function monthFillKey() {
      const main = fillMode.value === 'person' ? quick.personId : quick.projectId;
      return fillMode.value + '|' + (main || '') + '|' + (monthFill.month || '');
    }
    function scheduleMonthFill() {
      // 上下文已变化：立即失效旧校验，避免加载间隙弹出误报
      monthFillLoadedKey.value = '';
      if (monthFillTimer) clearTimeout(monthFillTimer);
      monthFillTimer = setTimeout(() => { monthFillTimer = null; loadMonthFill(); }, 30);
    }
    function monthRdAt(personId, date) {
      if (fillMode.value === 'person') {
        // 以库内跨全部项目的研发合计为基线，叠加本次各项目格的净增减；
        // 这样即使某项目因周期/状态未出现在表格里，也不会漏算其已登记工时。
        const slot = basisSlot(personId, date);
        const logged = slot ? (Number(slot.rd) || 0) : 0;
        const delta = monthFill.rows.reduce((s, r) => {
          const ids = resolveIds(r.targetId);
          if (String(ids.pid) !== String(personId)) return s;
          return s + (Number(r.values[date]) || 0) - (Number((r.originals || {})[date]) || 0);
        }, 0);
        return round1(Math.max(0, logged + delta));
      }
      const row = monthFill.rows.find((r) => String(r.targetId) === String(personId));
      return round1(rdLoggedInDb(personId, date, quick.projectId)
        + (row ? (Number(row.values[date]) || 0) : 0));
    }
    function monthSuppAt(pid, date) {
      const s = (monthFill.supp[pid] || {})[date];
      return s ? (Number(s.hours) || 0) : 0;
    }
    function monthSuppTypeAt(pid, date) {
      const s = (monthFill.supp[pid] || {})[date];
      return s ? (s.type || monthFill.typeDefault) : monthFill.typeDefault;
    }
    function monthRowSum(row) {
      return round1(Object.values(row.values || {}).reduce((s, v) => s + (Number(v) || 0), 0));
    }
    // 非研发补足表的行：按人员填报时只有当前人员；按项目填报时为全部参与人
    const monthSuppPersons = computed(() => {
      if (fillMode.value === 'person') {
        if (!quick.personId) return [];
        const p = personMap.value[quick.personId];
        return [{ id: quick.personId, label: p ? p.name : '人员#' + quick.personId }];
      }
      return rowTargets.value;
    });
    const monthFillTotals = computed(() => {
      let rd = 0, nonRd = 0, cells = 0, institutional = 0;
      monthFill.rows.forEach((r) => { rd += monthRowSum(r); });
      Object.keys(monthFill.supp).forEach((pid) => {
        Object.keys(monthFill.supp[pid] || {}).forEach((d) => {
          if (!fillDateInRange(d)) return;
          nonRd += monthSuppAt(pid, d); cells++;
        });
      });
      // 制度工时合计：按参与人员 × 当月应填日累加，每人每天只算一次（不随项目行翻倍）
      monthSuppPersons.value.forEach((p) => {
        monthDates.value.forEach((d) => {
          // 制度工时只统计项目周期内的应填日，周期外不计入、不参与达标比较
          if (!fillDateInRange(d.date)) return;
          if (d.required) institutional += institutionalHours(p.id, d.date);
        });
      });
      return { rd: round1(rd), nonRd: round1(nonRd), total: round1(rd + nonRd),
        institutional: round1(institutional), cells };
    });
    // 整月未达标清单：应填日研发+非研发 < 当日有效考勤工时
    const monthFillShort = computed(() => {
      if (activeTab.value !== 'monthfill' || monthFill.loading
        || monthFillLoadedKey.value !== monthFillKey()) return [];
      const out = [];
      Object.keys(monthFill.supp).forEach((pid) => {
        Object.keys(monthFill.supp[pid] || {}).forEach((d) => {
          if (!requiredOn(Number(pid), d)) return;
          const rd = monthRdAt(pid, d);
          const nonRd = monthSuppAt(pid, d);
          const eff = effectiveOn(Number(pid), d);
          if (rd + nonRd + 1e-6 < eff) {
            out.push({ pid, date: d, rd, total: round1(rd + nonRd), gap: round1(eff - rd - nonRd) });
          }
        });
      });
      return out;
    });
    const monthFillShortDetail = computed(() => monthFillShort.value.slice(0, 5).map((x) =>
      personNameOf(x.pid) + ' ' + x.date + ' 缺 ' + x.gap + 'h').join('；'));
    function monthGapAt(pid, date) {
      if (!requiredOn(Number(pid), date)) return 0;
      return round1(Math.max(0, effectiveOn(Number(pid), date)
        - monthRdAt(Number(pid), date) - monthSuppAt(pid, date)));
    }
    function monthSuppPersonSum(pid) {
      return round1(Object.keys(monthFill.supp[pid] || {})
        .filter((d) => fillDateInRange(d))
        .reduce((s, d) => s + monthSuppAt(pid, d), 0));
    }
    // 大表最右侧「小计」：只汇总当前行所在周（周一至周日 7 列），不是整月累计。
    // 研发行取该周 7 天本行研发工时；非研发行取该人员该周 7 天非研发工时。
    function monthWeekSum(gridRow) {
      if (!gridRow || !gridRow.days) return 0;
      const sum = gridRow.days.reduce((s, d) => {
        if (!d || d.placeholder || !d.date) return s;
        // 项目周期外日期不需要登记，非研发小计也不计入
        if (!fillDateInRange(d.date)) return s;
        if (gridRow.kind === 'nr') return s + monthSuppAt(gridRow.personId, d.date);
        return s + (Number((gridRow.row && gridRow.row.values || {})[d.date]) || 0);
      }, 0);
      return round1(sum);
    }
    function applyMonthAutoFill() {
      if (!monthFill.autoFill || activeTab.value !== 'monthfill') return;
      Object.keys(monthFill.supp).forEach((pid) => {
        const pdays = monthFill.supp[pid] || {};
        Object.keys(pdays).forEach((d) => {
          if (!requiredOn(Number(pid), d)) return;
          if (nonRdAudited(Number(pid), d, pdays[d].type || monthFill.typeDefault)) return; // 已审核只读
          pdays[d].hours = round1(Math.max(0, effectiveOn(Number(pid), d) - monthRdAt(pid, d)));
        });
      });
    }
    function setMonthValue(row, date, v) {
      row.values[date] = round1(v);
      if (monthFill.autoFill) applyMonthAutoFill();
      scheduleDraftSave();
    }
    function setMonthContent(row, date, v) { row.contents[date] = String(v || ''); scheduleDraftSave(); }
    function setMonthSupp(pid, date, v) {
      const s = (monthFill.supp[pid] || {})[date];
      if (!s) return;
      s.hours = round1(v);
      monthFill.autoFill = false;
      scheduleDraftSave();
    }
    function setMonthSuppType(pid, date, v) {
      const s = (monthFill.supp[pid] || {})[date];
      if (!s) return;
      s.type = v;
      s.typeTouched = true;
      scheduleDraftSave();
    }
    // 切换「默认非研发类型」：未手工改过类型的格子统一同步为新默认值
    function onMonthTypeDefaultChange(v) {
      Object.keys(monthFill.supp).forEach((pid) => {
        const pdays = monthFill.supp[pid] || {};
        Object.keys(pdays).forEach((d) => {
          const s = pdays[d];
          if (!s || s.typeTouched) return;
          s.type = v;
        });
      });
      monthFill.typeDefault = v;
      scheduleDraftSave();
    }
    async function loadMonthFill() {
      if (!monthFill.month) {
        monthFill.rows = []; monthFill.supp = {}; monthFillRecords.value = []; monthFillMap.value = {};
        monthFillLoadedKey.value = monthFillKey(); return;
      }
      const hasMain = fillMode.value === 'person' ? !!quick.personId : !!quick.projectId;
      if (!hasMain || !rowTargets.value.length) {
        monthFill.rows = []; monthFill.supp = {}; monthFillRecords.value = []; monthFillMap.value = {};
        monthFillLoadedKey.value = monthFillKey(); return;
      }
      const seq = ++monthFillSeq;
      monthFill.loading = true;
      try {
        const start = monthFill.month + '-01';
        const end = lastDayOfMonth(monthFill.month);
        const params = { startDate: start, endDate: end };
        if (fillMode.value === 'person') params.personId = quick.personId;
        else params.projectId = quick.projectId;
        const pids = fillMode.value === 'person' ? [quick.personId] : rowTargets.value.map((t) => t.id);
        // 日历 / 工时记录 / 考勤基线互不依赖，并行请求，避免串行叠加延迟
        const [, records, b] = await Promise.all([
          ensureCalendar(monthFill.month.slice(0, 4)),
          http.get('/api/workhour/range', params),
          http.get('/api/workhour/day-basis', {
            personIds: pids.join(','), startDate: start, endDate: end,
          }),
        ]);
        if (seq !== monthFillSeq) return;
        monthFillRecords.value = records || [];
        basis.value = b || { limit: dailyAlert.value, days: {} };
        const localMap = {};
        (records || []).forEach((r) => {
          localMap[recKey(r.personId, r.projectId, r.workDate, r.workType, r.nonRdType)] = r;
        });
        monthFillMap.value = localMap;
        const dates = monthDates.value.map((x) => x.date);
        // 整月矩阵同样只展示库内现存值，不补制度工时差额。
        monthFill.rows = rowTargets.value.map((t) => {
          const { pid, prid } = resolveIds(t.id);
          const values = {}, originals = {}, contents = {}, originalContents = {};
          dates.forEach((d) => {
            // 项目已结束/尚未开始的日期不作为可填项：显示为 0，且不纳入原始值比对
            const rec = targetAllowsDate(t.id, d)
              ? localMap[recKey(pid, prid, d, '研发', '')] : null;
            const h = rec ? (Number(rec.hours) || 0) : 0;
            values[d] = h; originals[d] = h;
            contents[d] = rec ? (rec.workContent || '') : '';
            originalContents[d] = contents[d];
          });
          return { targetId: t.id, values, originals, contents, originalContents };
        });
        // 非研发记录按 人+日期 建索引，避免 人数×天数×记录数 的线性查找
        const nonRdMap = {};
        (records || []).forEach((r) => {
          if (r.workType === '非研发') nonRdMap[Number(r.personId) + '|' + r.workDate] = r;
        });
        const supp = {};
        pids.forEach((pid) => {
          supp[pid] = {};
          dates.forEach((d) => {
            const rec = nonRdMap[Number(pid) + '|' + d];
            const h = rec ? (Number(rec.hours) || 0) : 0;
            supp[pid][d] = {
              hours: h, original: h,
              type: rec ? (rec.nonRdType || monthFill.typeDefault) : monthFill.typeDefault,
              originalType: rec ? (rec.nonRdType || '') : '',
              typeTouched: false,
            };
          });
        });
        monthFill.supp = supp;
        if (!restoreDraft() && monthFill.autoFill) applyMonthAutoFill();
        // 基线、整月网格、补足表都就绪后才放开校验
        monthFillLoadedKey.value = monthFillKey();
      } catch (e) {
        ElementPlus.ElMessage.error((e && e.message) || '加载整月工时失败');
      } finally { if (seq === monthFillSeq) monthFill.loading = false; }
    }

    // ---------- 研发不足补足：应填日非研发默认 = 上限 - 研发合计 ----------
    function personIdList() {
      return supp.rows.map((r) => r.personId).filter((x) => x !== null && x !== undefined);
    }
    function basisSlot(personId, date) {
      return ((basis.value.days || {})[String(personId)] || {})[date] || null;
    }
    // 某补足行在某天的「研发合计」：按人模式=当前页全部研发行之和；
    // 按项目模式=基线跨全部项目研发合计 - 当前项目库内值 + 当前页填写值（实时）
    function rdTotalAt(nrRow, col) {
      const isWeek = activeTab.value === 'week';
      const date = isWeek ? weekDates.value[DAY_KEYS.indexOf(col)].date : quick.date;
      const slot = basisSlot(nrRow.personId, date);
      if (fillMode.value === 'person') {
        // 按人模式：dayRows/weekRows 已列出该人全部项目，直接求和
        return currentRows().reduce((s, r) => s + (Number(isWeek ? r[col] : r.hours) || 0), 0);
      }
      // 按项目模式：基线研发合计（跨全部项目）为基础，替换当前项目的库内值为本次填报值
      const baseRd = slot ? (Number(slot.rd) || 0) : 0;
      const row = currentRows().find((r) => r.targetId === nrRow.personId);
      if (!row) return baseRd;
      const curVal = Number(isWeek ? row[col] : row.hours) || 0;
      const origVal = Number(isWeek ? (row.original || {})[col] : row.originalHours) || 0;
      return baseRd - origVal + curVal;
    }
    function requiredAt(nrRow, col) {
      const isWeek = activeTab.value === 'week';
      const date = isWeek ? weekDates.value[DAY_KEYS.indexOf(col)].date : quick.date;
      // 项目周期外不要求填报，直接跳过缺工时校验
      if (!fillDateInRange(date)) return false;
      if (isRequiredDate(date)) return true;
      // 按日考勤基线录入了有效工时的非应填日，同样要求拆分登记
      const slot = basisSlot(nrRow.personId, date);
      return !!(slot && Number(slot.attendanceHours) > 0);
    }
    // 当日有效考勤工时：优先按日考勤基线，其次应填日阈值，最后按已登记合计
    function effectiveAt(nrRow, col) {
      const isWeek = activeTab.value === 'week';
      const date = isWeek ? weekDates.value[DAY_KEYS.indexOf(col)].date : quick.date;
      const slot = basisSlot(nrRow.personId, date);
      const v = slot ? (Number(slot.effectiveHours) || Number(slot.baseline) || Number(slot.total)) : dailyAlert.value;
      return Number(v) || 0;
    }
    // 差额 = 研发合计 + 非研发 - 当日有效考勤工时；负数为不足
    function deficitAt(nrRow, col) {
      if (!requiredAt(nrRow, col)) return 0;
      const isWeek = activeTab.value === 'week';
      const rd = rdTotalAt(nrRow, col);
      const nonRd = Number(isWeek ? nrRow[col] : nrRow.dayHours) || 0;
      return Math.round((rd + nonRd - effectiveAt(nrRow, col)) * 100) / 100;
    }
    // 自动补足：把每个应填日不足的非研发改为 (上限 - 研发合计)，可手动关闭
    function applyAutoFill() {
      if (!dataReady || !supp.autoFill) return;
      if (activeTab.value === 'month' || activeTab.value === 'list') return;
      supp.rows.forEach((nr) => {
        DAY_KEYS.forEach((col) => {
          if (activeTab.value === 'day' && col !== 'mon') return;
          if (!requiredAt(nr, col)) return;
          const d = weekDates.value[DAY_KEYS.indexOf(col)].date;
          const tp = activeTab.value === 'day' ? (nr.dayType || quick.nonRdType) : ((nr.types || {})[col] || quick.nonRdType);
          if (nonRdAudited(nr.personId, d, tp)) return; // 已审核非研发工时只读，自动补足跳过
          const rd = rdTotalAt(nr, col);
          const need = Math.max(0, Math.round((effectiveAt(nr, col) - rd) * 100) / 100);
          if (activeTab.value === 'day') nr.dayHours = need;
          else nr[col] = need;
        });
      });
      scheduleCheck();
    }
    // 周填补足：切换某天非研发类型时，加载该类型库内工时；
    // 非研发记录以「类型」为业务键之一，故记下旧类型待清除记录
    function onSuppTypeChange(nr, col) {
      const i = DAY_KEYS.indexOf(col);
      const d = weekDates.value[i] && weekDates.value[i].date;
      if (!d) return;
      const oldType = (nr._prevTypes || {})[col] || quick.nonRdType;
      const newType = (nr.types || {})[col] || quick.nonRdType;
      if (oldType !== newType) {
        const oldHours = Number((nr.original || {})[col]) || 0;
        if (oldHours > 0) {
          nr.clears[col] = nr.clears[col] || [];
          nr.clears[col].push({ type: oldType, hours: oldHours });
        }
        const rec = findRecord(nr.personId, 0, d, '非研发', newType);
        nr[col] = rec ? (Number(rec.hours) || 0) : 0;
        nr.original[col] = nr[col];
        nr._prevTypes[col] = newType;
      }
      scheduleCheck();
    }
    // 日填补足：切换非研发类型时同样清理旧类型记录、加载新类型工时
    function onDayTypeChange(nr) {
      const oldType = nr._prevDayType || quick.nonRdType;
      const newType = nr.dayType || quick.nonRdType;
      if (oldType !== newType) {
        const oldHours = Number(nr.originalDay) || 0;
        if (oldHours > 0) nr.dayClears.push({ type: oldType, hours: oldHours });
        const rec = findRecord(nr.personId, 0, quick.date, '非研发', newType);
        nr.dayHours = rec ? (Number(rec.hours) || 0) : 0;
        nr.originalDay = nr.dayHours;
        nr._prevDayType = newType;
      }
      scheduleCheck();
    }
    // 日填/周填「默认非研发工作内容」：未手工改过类型的格子统一同步为新默认值
    function onNonRdDefaultChange(v) {
      const old = quick.nonRdType;
      supp.rows.forEach((nr) => {
        DAY_KEYS.forEach((k) => {
          if ((nr.types || {})[k] === old) {
            nr.types[k] = v;
            if (nr._prevTypes) nr._prevTypes[k] = v;
          }
        });
        if (nr.dayType === old) {
          nr.dayType = v;
          nr._prevDayType = v;
        }
      });
      quick.nonRdType = v;
      scheduleDraftSave();
      scheduleCheck();
    }

    // ---------- 人工工时查询 / 年度统计（只读，来自日填/周填明细） ----------
    // 年度联动：加载该年度实际有数据的人员/项目选项，并剔除已失效的选中项
    let loadedOptionsYear = null;
    async function loadYearOptions(year) {
      if (loadedOptionsYear === year) return;
      try {
        const data = await http.get('/api/workhour/year-options', { year });
        yearPersonOptions.value = (data.persons || []).map((p) => ({
          id: p.id, name: p.name,
          label: p.name + (p.institutionPath ? '（' + p.institutionPath + '）' : ''),
        }));
        yearProjectOptions.value = (data.projects || []).map((p) => ({
          id: p.id, name: p.name, code: p.code || '',
          label: (p.code ? p.code + ' ' : '') + p.name,
        }));
      } catch (e) {
        yearPersonOptions.value = []; yearProjectOptions.value = [];
      }
      loadedOptionsYear = year;
      // 当前选中项若不在新年度选项中，清空（会再次触发 loadMonthStats，届时选项已就绪不会重复拉取）
      if (monthFilter.personId && !yearPersonOptions.value.some((p) => p.id === monthFilter.personId)) {
        monthFilter.personId = null;
      }
      if (monthFilter.projectId && !yearProjectOptions.value.some((p) => p.id === monthFilter.projectId)) {
        monthFilter.projectId = null;
      }
    }

    // 审核页联动：选定月份后加载该月有数据的人员/项目选项；未选月份则显示全量
    let loadedOptionsMonth = null;
    async function loadAuditOptions(month) {
      if (loadedOptionsMonth === month) return;
      if (!month) {
        auditPersonOptions.value = [];
        auditProjectOptions.value = [];
        loadedOptionsMonth = month;
        return;
      }
      try {
        const data = await http.get('/api/workhour/month-options', { month });
        auditPersonOptions.value = (data.persons || []).map((p) => ({
          id: p.id, name: p.name,
          label: p.name + (p.institutionPath ? '（' + p.institutionPath + '）' : ''),
        }));
        auditProjectOptions.value = (data.projects || []).map((p) => ({
          id: p.id, name: p.name, code: p.code || '',
          label: (p.code ? p.code + ' ' : '') + p.name,
        }));
      } catch (e) {
        auditPersonOptions.value = []; auditProjectOptions.value = [];
      }
      loadedOptionsMonth = month;
      // 剔除已失效的选中项（联动顺序：月份 → 项目 → 人员）
      if (query.projectId && !auditProjectOptions.value.some((p) => String(p.id) === String(query.projectId))) {
        query.projectId = '';
      }
      if (query.personId && !auditPersonOptions.value.some((p) => String(p.id) === String(query.personId))) {
        query.personId = '';
      }
    }

    // 审核页月份变化：先加载当月选项（联动过滤人员/项目），再查询
    async function onAuditPeriodChange() {
      await loadAuditOptions(query.period);
      search();
    }

    async function loadMonthStats() {
      const year = monthFilter.year || String(new Date().getFullYear());
      monthLoading.value = true;
      try {
        await loadYearOptions(year);
        const params = { year };
        // 筛选可选：不填则汇总本企业全年全部工时（不再依赖填报模式的主项）
        if (monthFilter.personId) params.personId = monthFilter.personId;
        else if (monthFilter.projectId) params.projectId = monthFilter.projectId;
        const data = await http.get('/api/workhour/yearly-stats', params);
        monthRecords.value = data.records || [];
        monthMeta.value = data;
      } catch (e) {
        monthRecords.value = []; monthMeta.value = null;
      }
      finally { monthLoading.value = false; }
    }

    // 年度月份列（有数据的月份，YYYY-MM）
    const monthKeys = computed(() => (monthMeta.value && monthMeta.value.monthKeys) || []);

    // 年度汇总：按人员直接用后端 personStats（含考勤/制度/占比）；按项目从明细聚合
    const monthSummary = computed(() => {
      const meta = monthMeta.value || {};
      if (summaryBy.value === 'person') {
        return (meta.personStats || []).map((p) => ({
          key: p.personId, label: p.personName,
          att: p.attendanceHours, rd: p.rdHours, nonRd: p.nonRdHours,
          ratio: p.rdRatio, inst: p.institutionalHours,
          fullInst: p.fullYearInstitutionalHours, fullRatio: p.fullYearInstitutionalRatio,
          months: p.months || [],
        }));
      }
      // 按项目：使用后端按项目×人员聚合口径；非研发记录（无项目）不进入项目表
      const stats = (meta.projectStats || []).filter((s) => Number(s.projectId) > 0);
      if (stats.length) {
        const pmap = {};
        stats.forEach((s) => {
          const key = s.projectId || 0;
          const label = s.projectName || (key ? '项目#' + key : '非研发工时');
          if (!pmap[key]) pmap[key] = { key, label, att: 0, rd: 0, nonRd: 0, inst: 0, ratio: 0, months: [] };
          pmap[key].att += Number(s.attendanceHours) || 0;
          pmap[key].inst += Number(s.institutionalHours) || 0;
          pmap[key].rd += Number(s.rdHours) || 0;
          pmap[key].nonRd += Number(s.nonRdHours) || 0;
        });
        const plist = Object.values(pmap);
        plist.forEach((x) => { x.ratio = x.att > 0 ? x.rd / x.att : 0; });
        return plist.sort((a, b) => (b.rd + b.nonRd) - (a.rd + a.nonRd));
      }
      // 回退：无后端聚合时仅从明细汇总工时（排除非研发记录）
      const map = {};
      (monthRecords.value || []).forEach((r) => {
        const key = Number(r.projectId) || 0;
        if (key <= 0) return;
        const label = (projectMap.value[key] || {}).name || '项目#' + key;
        if (!map[key]) map[key] = { key, label, att: null, rd: 0, nonRd: 0, ratio: 0, inst: null, months: [] };
        const h = Number(r.hours) || 0;
        if (r.workType === '非研发') map[key].nonRd += h;
        else map[key].rd += h;
      });
      const list = Object.values(map);
      list.forEach((x) => { x.ratio = (x.rd > 0 && x.att > 0) ? x.rd / x.att : 0; });
      return list.sort((a, b) => (b.rd + b.nonRd) - (a.rd + a.nonRd));
    });
    // 汇总表 + 末行合计：合计直接取年度统计总口径，占比按「合计研发÷合计考勤」重算（非简单相加）
    const monthSummaryWithTotal = computed(() => {
      const rows = monthSummary.value || [];
      if (!rows.length) return rows;
      const meta = monthMeta.value || {};
      const att = Number(meta.attendanceHours) || 0;
      const rd = Number(meta.rdHours) || 0;
      const nonRd = Number(meta.nonRdHours) || 0;
      const inst = Number(meta.institutionalHours) || 0;
      const fullInst = Number(meta.fullYearInstitutionalHours) || 0;
      const total = {
        key: '__total__', label: '合计', isTotal: true,
        att: Math.round(att * 100) / 100, rd: Math.round(rd * 100) / 100,
        nonRd: Math.round(nonRd * 100) / 100, inst: Math.round(inst * 100) / 100,
        ratio: att > 0 ? rd / att : 0,
        fullInst: Math.round(fullInst * 100) / 100,
        fullRatio: fullInst > 0 ? rd / fullInst : 0,
        months: [],
      };
      return [...rows, total];
    });
    const monthTotals = computed(() => {
      const meta = monthMeta.value || {};
      return {
        rd: meta.rdHours || 0, nonRd: meta.nonRdHours || 0,
        att: meta.attendanceHours || 0, inst: meta.institutionalHours || 0,
      };
    });
    // 研发工时按月分布：按人员时每人一行；按项目时「项目 + 人员」一行，考勤/制度沿用该人口径
    const monthDistRows = computed(() => {
      const keys = monthKeys.value;
      const meta = monthMeta.value || {};
      if (summaryBy.value === 'project') {
        return (meta.projectStats || []).filter((s) => Number(s.projectId) > 0).map((s) => {
          const byMonth = {};
          (s.months || []).forEach((m) => { byMonth[m.month] = m; });
          return {
            projectName: s.projectName,
            label: s.personName,
            cells: keys.map((k) => byMonth[k] || { attendanceHours: 0, rdHours: 0, rdRatio: 0, empty: true }),
          };
        });
      }
      return (meta.personStats || []).map((p) => {
        const byMonth = {};
        (p.months || []).forEach((m) => { byMonth[m.month] = m; });
        return {
          label: p.personName,
          cells: keys.map((k) => byMonth[k] || { attendanceHours: 0, rdHours: 0, rdRatio: 0, empty: true }),
        };
      });
    });
    // 按月分布表 + 末行合计：每月合计直接取按人统计口径，占比按「该月合计研发÷该月合计考勤」重算，
    // 保证与顶部卡片、按人员视图逐月一致（按项目视图排除非研发项目后仍完整）。
    const monthDistWithTotal = computed(() => {
      const rows = monthDistRows.value || [];
      if (!rows.length) return rows;
      const keys = monthKeys.value;
      const personMonths = ((monthMeta.value || {}).personStats || []).flatMap((p) => p.months || []);
      const cells = keys.map((k, idx) => {
        let att = 0, rd = 0;
        if (personMonths.length) {
          personMonths.forEach((m) => {
            if (m.month !== k) return;
            att += Number(m.attendanceHours) || 0;
            rd += Number(m.rdHours) || 0;
          });
        } else {
          rows.forEach((r) => {
            const c = r.cells[idx] || {};
            att += Number(c.attendanceHours) || 0;
            rd += Number(c.rdHours) || 0;
          });
        }
        return {
          attendanceHours: Math.round(att * 100) / 100,
          rdHours: Math.round(rd * 100) / 100,
          rdRatio: att > 0 ? rd / att : 0,
        };
      });
      return [...rows, { projectName: '', label: '合计', isTotal: true, cells }];
    });
    // 按月分布表：按项目视图合并连续同项目单元格（合计行不参与合并）
    function monthDistSpanMethod({ rowIndex, columnIndex }) {
      if (summaryBy.value !== 'project' || columnIndex !== 0) {
        return { rowspan: 1, colspan: 1 };
      }
      const rows = monthDistWithTotal.value || [];
      const row = rows[rowIndex];
      if (!row || row.isTotal) return { rowspan: 1, colspan: 1 };
      let start = rowIndex;
      while (start > 0 && !rows[start - 1].isTotal && rows[start - 1].projectName === row.projectName) start--;
      let end = rowIndex;
      while (end + 1 < rows.length && !rows[end + 1].isTotal && rows[end + 1].projectName === row.projectName) end++;
      if (rowIndex === start) return { rowspan: end - start + 1, colspan: 1 };
      return { rowspan: 0, colspan: 0 };
    }
    // 按日考勤基线与差额说明：末行合计有效考勤工时（无明细时不显示合计行）
    const dayNotesWithTotal = computed(() => {
      const rows = (((monthMeta.value || {}).dayNotes) || []).map((r) => ({ ...r }));
      if (!rows.length) return rows;
      const count = rows.length;
      const att = rows.reduce((s, r) => s + (Number(r.attendanceHours) || 0), 0);
      rows.push({
        personId: '__total__', workDate: '',
        attendanceHours: Math.round(att * 100) / 100,
        note: '共 ' + count + ' 条差额说明', isTotal: true,
      });
      return rows;
    });
    const monthPersonMax = computed(() => {
      const m = {};
      (monthRecords.value || []).forEach((r) => {
        if (r.isOvertime) return; // 加班工时不受每日上限约束
        const k = r.personId + '|' + r.workDate;
        m[k] = (m[k] || 0) + (Number(r.hours) || 0);
      });
      const per = {};
      Object.keys(m).forEach((k) => {
        const pid = k.split('|')[0];
        per[pid] = Math.max(per[pid] || 0, m[k]);
      });
      return Object.keys(per).map((pid) => ({ pid, name: overName(pid), max: per[pid] }))
        .filter((x) => x.max > dailyAlert.value);
    });

    watch(() => [fillMode.value, quick.personId, quick.projectId], () => {
      quick.date = quick.date || fmtDate(new Date());
      if (!quick.weekStart) quick.weekStart = mondayOf(quick.date);
      // 不再用旧上下文的库内记录先行重建行：否则默认补 8h 会被当作新增工时触发假超限。
      // 行数据在 loadRange() 拉到当前人员/日期的记录和考勤基线后再重建。
      checks.value = {};
      resetLiveNotice();
      loadRange();
      loadFilledDates(quick.date ? Number(quick.date.slice(0, 4)) : new Date().getFullYear());
    });
    watch(() => [activeTab.value, quick.date, quick.weekStart, quick.month,
      JSON.stringify(quick.nonRdType), monthFilter.year, monthFilter.personId, monthFilter.projectId], () => {
      resetLiveNotice();
      if (activeTab.value === 'month') { loadMonthStats(); checks.value = {}; }
      else if (activeTab.value === 'monthfill') { checks.value = {}; scheduleMonthFill(); }
      else loadRange();
      const y = activeTab.value === 'monthfill'
        ? (monthFill.month ? Number(monthFill.month.slice(0, 4)) : 0)
        : (quick.date ? Number(quick.date.slice(0, 4))
          : (quick.weekStart ? Number(quick.weekStart.slice(0, 4)) : 0));
      if (y) loadFilledDates(y);
    });
    watch(() => monthFill.month, () => {
      if (activeTab.value === 'monthfill') scheduleMonthFill();
      if (monthFill.month) loadFilledDates(Number(monthFill.month.slice(0, 4)));
    });
    // 周起始强制归到本周周一（含手工输入的日期）
    watch(() => quick.weekStart, (v) => {
      if (!v) return;
      const mon = mondayOf(v);
      if (mon && mon !== v) quick.weekStart = mon;
    });
    // 日期/周起始变化时按需加载对应年份的工作日历
    watch(() => [quick.date, quick.weekStart], () => { ensureCalendarForSelection(); });
    // 日历加载完成后重算（节假日无需补足；有草稿时按暂存值恢复）。
    // 月填自身已在 loadMonthFill 中并行等待日历，无需在这里重复触发整套加载。
    watch(requiredDays, () => {
      if (activeTab.value === 'monthfill') return;
      if (!dataReady) return; // 等当前上下文数据加载完成后再按日历重算
      checkDefaultDate(); rebuildRows();
    });
    // 研发行变化：若自动补足开启则重算非研发；再触发测算与草稿暂存
    watch(() => [JSON.stringify(quick.dayRows), JSON.stringify(quick.weekRows)], () => {
      if (supp.autoFill) applyAutoFill();
      else scheduleCheck();
      scheduleDraftSave();
    });
    // 非研发补足行变化：触发测算与草稿暂存（不重算补足，避免与手动输入打架）
    watch(() => JSON.stringify(supp.rows), () => { scheduleCheck(); scheduleDraftSave(); });
    // 自动补足开关、加班佐证同样纳入暂存
    watch(() => supp.autoFill, () => { scheduleDraftSave(); });
    watch(() => JSON.stringify(otInfo), () => { scheduleDraftSave(); });
    // 月填整月网格：工时/工作内容/非研发补足与自动补足开关同样自动暂存
    watch(() => JSON.stringify(monthFill.rows), () => { scheduleDraftSave(); });
    watch(() => JSON.stringify(monthFill.supp), () => { scheduleDraftSave(); });
    watch(() => monthFill.autoFill, () => { scheduleDraftSave(); });
    // 超限/不足提醒统一用表格下方的红色/黄色提示条（见 el-alert），不再右上角弹窗。

    // ---------- 数据加载 ----------
    async function load() {
      loading.value = true;
      try {
        const data = await http.get('/api/workhour/list', {
          institutionId: query.institutionId, projectId: query.projectId, personId: query.personId,
          workType: query.workType, period: query.period,
          sortBy: query.sortBy, sortOrder: query.sortOrder,
          page: query.page, size: query.size,
        });
        list.value = data.records || [];
        total.value = data.total || 0;
        auditStats.value = data.stats || { total: total.value, audited: 0, pending: total.value };
      } catch (e) { ElementPlus.ElMessage.error(e.message || '加载失败'); }
      finally { loading.value = false; }
    }
    async function loadOptions() {
      try {
        const data = await http.get('/api/workhour/options');
        projectOptions.value = (data.projects || []).map((p) => ({
          id: p.id, name: p.name, code: p.code || '', type: p.type || '',
          status: p.status || '', startDate: p.startDate || '', endDate: p.endDate || '',
          label: (p.code ? p.code + ' ' : '') + p.name,
        }));
        instOptions.value = data.institutions || [];
        personOptions.value = (data.persons || []).map((p) => ({
          id: p.id, name: p.name, institutionId: p.institutionId,
          institutionPath: p.institutionPath || '',
          label: p.name + (p.institutionPath ? '（' + p.institutionPath + '）' : ''),
        }));
        personProjects.value = data.personProjects || {};
        projectPersons.value = data.projectPersons || {};
        if (data.dailyHoursAlert) dailyAlert.value = Number(data.dailyHoursAlert);
      } catch (e) { projectOptions.value = []; personOptions.value = []; instOptions.value = []; }
    }
    function search() { query.page = 1; load(); }

    // 明细记录：人员/项目/机构名称由 options 映射（后端列表只返回 id，不冗余名称）
    const personNameOf = (pid) => (personMap.value[pid] || {}).name || '';
    const projectNameOf = (prid) => (projectMap.value[prid] || {}).name || '';
    const institutionNameOf = (pid) => {
      const p = personMap.value[pid];
      if (!p) return '';
      const path = p.institutionPath || '';
      if (!path) return '';
      const parts = String(path).split('/').map((s) => s.trim()).filter(Boolean);
      return parts.length ? parts[parts.length - 1] : path;
    };
    // 明细表头排序：服务端排序，避免只排当前页；传 prop + 顺序给后端
    function onAuditSortChange({ prop, order }) {
      query.sortBy = order ? (prop || '') : '';
      query.sortOrder = order === 'ascending' ? 'asc' : (order === 'descending' ? 'desc' : '');
      query.page = 1;
      load();
    }

    // 一键审核 / 一键取消审核：把管辖范围内工时批量改变审核状态；叠加当前查询筛选，所见即所审
    async function auditAll(revoke = false) {
      try {
        const payload = {
          institutionId: query.institutionId, projectId: query.projectId, personId: query.personId,
          workType: query.workType, period: query.period,
        };
        const hasFilter = Object.values(payload).some((v) => v !== '' && v != null);
        const scope = hasFilter ? '当前查询条件 + 你的管辖范围' : '你的管辖范围';
        const tip = revoke
          ? `将取消审核【${scope}】内的全部已审核工时记录，取消后记录可再次修改。`
          : `将审核【${scope}】内的全部待审核工时记录，审核后记录不可再修改。`;
        await ElementPlus.ElMessageBox.confirm(
          tip, revoke ? '一键取消审核' : '一键审核',
          { type: 'warning', confirmButtonText: revoke ? '确认取消审核' : '确认审核', cancelButtonText: '取消' }
        );
        const r = await http.post(revoke ? '/api/workhour/revoke-all' : '/api/workhour/audit-all', payload);
        ElementPlus.ElMessage.success((revoke ? '已取消审核 ' : '已审核 ') + ((r && r.count) || 0) + ' 条工时记录');
        load();
      } catch (e) {
        if (e !== 'cancel' && e && e.message) ElementPlus.ElMessage.error(e.message);
      }
    }

    // 单个单据取消审核：仅对已审核记录，仍受后端管辖范围约束
    async function revokeOne(row) {
      try {
        await ElementPlus.ElMessageBox.confirm(
          `确认取消「${personNameOf(row.personId) || '人员#' + row.personId} ${row.workDate || ''}」这条工时的审核吗？取消后可重新编辑。`,
          '取消审核',
          { type: 'warning', confirmButtonText: '确认取消审核', cancelButtonText: '取消' }
        );
        const r = await http.post('/api/workhour/revoke-all', { ids: [row.id] });
        if (!r || !r.count) {
          ElementPlus.ElMessage.warning('未取消成功：记录不存在、状态不符或超出你的管辖范围');
          return;
        }
        ElementPlus.ElMessage.success('已取消审核');
        load();
      } catch (e) {
        if (e !== 'cancel' && e && e.message) ElementPlus.ElMessage.error(e.message);
      }
    }

    // 单条审核：与一键审核共用后端（ids 限定 + 管辖范围校验），仅待审核记录生效
    async function auditOne(row) {
      try {
        await ElementPlus.ElMessageBox.confirm(
          `确认审核「${personNameOf(row.personId) || '人员#' + row.personId} ${row.workDate || ''}」这条工时吗？审核后记录不可再修改。`,
          '审核',
          { type: 'warning', confirmButtonText: '确认审核', cancelButtonText: '取消' }
        );
        const r = await http.post('/api/workhour/audit-all', { ids: [row.id] });
        if (!r || !r.count) {
          ElementPlus.ElMessage.warning('未审核成功：仅待审核记录可审核，或超出你的管辖范围');
          return;
        }
        ElementPlus.ElMessage.success('已审核');
        load();
      } catch (e) {
        if (e !== 'cancel' && e && e.message) ElementPlus.ElMessage.error(e.message);
      }
    }

    // ---------- 批量提交（同键更新 / 清零标记清除） ----------
    function collectRecords() {
      const records = [];
      const targets = rowTargets.value;
      const isWeek = activeTab.value === 'week';
      const push = (personId, projectId, date, hours, content, workType, nonRdType, source, original, extraChanged) => {
        // 已审核工时不参与提交：前端不再生成更新/清除记录，后端另有内控校验兜底
        if (isAudited(personId, projectId || 0, date, workType, nonRdType || '')) return;
        const h = Number(hours) || 0;
        const o = Number(original) || 0;
        // 工时或工作内容任一变化都要提交：只补工作内容（工时未变）也必须写回库内
        const changed = Math.abs(h - o) > 1e-6 || !!extraChanged;
        if (h > 0) {
          if (!changed) return;
          const rec = {
            personId, projectId: projectId || 0, workDate: date, hours: h,
            workContent: content || '', workType, nonRdType: nonRdType || null,
            status: '待审核', source,
          };
          if (otInfo[date]) {
            rec.timeAttr = (dayTypeOf(date).indexOf('节假日') >= 0) ? 'holiday_ot' : 'weekend_ot';
            rec.evidence = otInfo[date].evidence;
            rec.otApproved = 1;
          }
          records.push(rec);
        } else if (o > 0) {
          records.push({
            personId, projectId: projectId || 0, workDate: date, hours: 0, clear: true,
            workType, nonRdType: nonRdType || null, source,
          });
        }
      };
      currentRows().forEach((row) => {
        const { pid, prid } = resolveIds(row.targetId);
        if (isWeek) {
          DAY_KEYS.forEach((k, i) => {
            const d = weekDates.value[i].date;
            if (!d || !targetAllowsDate(row.targetId, d)) return;
            const content = (row.contents || {})[k] || '';
            const origContent = (row.originalContents || {})[k] || '';
            push(pid, prid, d, row[k], content, '研发', '', 'week', (row.original || {})[k], content !== origContent);
          });
        } else {
          if (!targetAllowsDate(row.targetId, quick.date)) return;
          push(pid, prid, quick.date, row.hours, row.content || '', '研发', '', 'day', row.originalHours,
            (row.content || '') !== (row.originalContent || ''));
        }
      });
      // 补足行的非研发工时（按人=1行，按项目=每个参与人1行）
      supp.rows.forEach((nr) => {
        if (isWeek) {
          DAY_KEYS.forEach((k, i) => {
            const d = weekDates.value[i].date;
            if (!d || !fillDateInRange(d)) return;
            // 类型切换后先清除旧类型记录（业务键含 nonRdType）
            ((nr.clears || {})[k] || []).forEach((c) => {
              push(nr.personId, 0, d, 0, '', '非研发', c.type, 'week', c.hours);
            });
            const tp = (nr.types || {})[k] || quick.nonRdType;
            push(nr.personId, 0, d, nr[k], '非研发工时',
              '非研发', tp, 'week', (nr.original || {})[k]);
          });
        } else {
          if (!fillDateInRange(quick.date)) return;
          (nr.dayClears || []).forEach((c) => {
            push(nr.personId, 0, quick.date, 0, '', '非研发', c.type, 'day', c.hours);
          });
          const dt = nr.dayType || quick.nonRdType;
          push(nr.personId, 0, quick.date, nr.dayHours, '非研发工时',
            '非研发', dt, 'day', nr.originalDay);
        }
      });
      return records;
    }

    // 本次提交涉及的人员×日期范围：按人=选定人员，按项目=全部参与人员
    // 日期收窄到项目周期内，周期外的应填日不参与后端「未登记/未达标」校验
    function buildCheckRanges() {
      const startDate = activeTab.value === 'day' ? quick.date : quick.weekStart;
      const endDate = activeTab.value === 'day' ? quick.date : addDays(quick.weekStart, 6);
      if (!startDate || !endDate) return [];
      const ranges = rangesInFillPeriod(startDate, endDate);
      const out = [];
      personsForCheck().forEach((pid) => {
        ranges.forEach((rg) => out.push({ personId: pid, startDate: rg.startDate, endDate: rg.endDate }));
      });
      return out;
    }

    function withOtFields(records) {
      records.forEach((r) => {
        if (r.hours > 0 && otInfo[r.workDate]) {
          r.timeAttr = (dayTypeOf(r.workDate).indexOf('节假日') >= 0) ? 'holiday_ot' : 'weekend_ot';
          r.evidence = otInfo[r.workDate].evidence;
          r.otApproved = 1;
        }
      });
      return records;
    }

    async function doSave(records) {
      const checkRanges = buildCheckRanges();
      const dayNotes = [];
      checkRanges.forEach((rg) => {
        const pdays = (basis.value.days || {})[String(rg.personId)] || {};
        Object.keys(pdays).forEach((ds) => {
          const s = pdays[ds] || {};
          if (Number(s.attendanceHours) > 0 || s.note) {
            dayNotes.push({ personId: rg.personId, workDate: ds,
              attendanceHours: s.attendanceHours || 0, note: s.note || '' });
          }
        });
      });
      saving.value = true;
      try {
        const r = await http.post('/api/workhour/batch-save', {
          records: withOtFields(records), checkRanges, checkFullDays: checkRanges, dayNotes,
        });
        ElementPlus.ElMessage.success('已同步 ' + (r.saved || records.length) + ' 条工时');
        clearErrorFocus();
        supp.rows.forEach((nr) => { nr.clears = {}; nr.dayClears = []; });
        // 提交成功后清除该上下文草稿；重载期间暂停自动暂存，避免刚清掉又写回
        await withoutDraftSave(async () => {
          clearDraft();
          invalidateRdDatesCache();
          await loadRange();
          load();
          loadFilledDates(filledYear.value);
        });
      } catch (e) { await showSaveError(e); }
      finally { saving.value = false; }
    }

    async function showSaveError(e) {
      const msg = (e && e.message) || '保存失败';
      if (msg.indexOf('工作日尚未登记') >= 0) {
        await ElementPlus.ElMessageBox.alert(
          '<div style="line-height:1.9">' + msg.replace(/\n/g, '<br/>') + '</div>',
          '存在未登记的工作日', { dangerouslyUseHTMLString: true, confirmButtonText: '去补填', type: 'warning' },
        );
      } else if (msg.indexOf('未达上限') >= 0 || msg.indexOf('补足非研发') >= 0 || msg.indexOf('有效考勤') >= 0) {
        await ElementPlus.ElMessageBox.alert(
          '<div style="line-height:1.9">' + msg.replace(/\n/g, '<br/>') + '</div>',
          '工时未达有效考勤', { dangerouslyUseHTMLString: true, confirmButtonText: '去补足', type: 'warning' },
        );
      } else {
        ElementPlus.ElMessage.error(msg);
      }
    }

    async function submitBatch() {
      if (!dataReady && activeTab.value !== 'monthfill') { ElementPlus.ElMessage.warning('工时数据正在加载，请稍候再提交'); return; }
      if (fillMode.value === 'person' && !quick.personId) { ElementPlus.ElMessage.warning('请先选择填报人员'); return; }
      if (fillMode.value === 'project' && !quick.projectId) { ElementPlus.ElMessage.warning('请先选择项目'); return; }
      if ((activeTab.value === 'day' && !quick.date) || (activeTab.value === 'week' && !quick.weekStart)) {
        ElementPlus.ElMessage.warning('请选择填报日期'); return;
      }
      if (!rowTargets.value.length) { ElementPlus.ElMessage.warning('没有可填报的行，请先在项目管理中建立参与关系'); return; }
      const records = collectRecords();
      if (missingContentRows.value.length) {
        // 校验原因在出错单元格旁就地提示，不在页面顶端弹消息
        focusFirstError();
        return;
      }
      if (!records.length) { ElementPlus.ElMessage.warning('没有需要保存的变更'); return; }
      const periodIssues = invalidPeriodRows(records);
      if (periodIssues.length) {
        ElementPlus.ElMessage.error('研发工时只能填报「进行中」项目且在起止日期内：'
          + periodIssues.slice(0, 5).map((x) => x.name + ' ' + x.date + '（' + x.msg + '）').join('；')
          + (periodIssues.length > 5 ? ' 等' : ''));
        return;
      }
      if (isOverLimit.value) {
        focusFirstError(overErrorCells.value);
        return;
      }
      if (hasShort.value) {
        // 缺少工时在对应补足格旁就地提示并定位，不再弹全局确认框
        focusFirstError(shortErrorCells.value);
        return;
      }
      // 非应填日加班须补齐佐证与审批；已缓存的日期沿用上次填写
      const otDates = [...new Set(records
        .filter((r) => r.hours > 0 && !isRequiredDate(r.workDate))
        .map((r) => r.workDate))].sort();
      if (otDates.length && otDates.some((d) => !otInfo[d])) {
        otDialog.dates = otDates;
        otDialog.evidence = '';
        otDialog.approver = '';
        pendingRecords.value = records;
        otDialog.visible = true;
        return;
      }
      await doSave(records);
    }

    // ---------- 月填：整月记录收集与一次性提交 ----------
    function collectMonthRecords() {
      const records = [];
      // extraChanged：工时以外的变更（工作内容 / 非研发类型），用于只提交实际改动的记录
      const push = (personId, projectId, date, hours, content, workType, nonRdType, original, extraChanged) => {
        const h = Number(hours) || 0;
        const o = Number(original) || 0;
        const changed = Math.abs(h - o) > 1e-6 || !!extraChanged;
        if (h > 0) {
          if (!changed) return; // 未改动的日期不提交，避免覆写已审核记录、也避免无谓校验
          const rec = {
            personId: Number(personId), projectId: projectId || 0, workDate: date, hours: h,
            workContent: content || '', workType, nonRdType: nonRdType || null,
            status: '待审核', source: 'month',
          };
          if (otInfo[date]) {
            rec.timeAttr = (dayTypeOf(date).indexOf('节假日') >= 0) ? 'holiday_ot' : 'weekend_ot';
            rec.evidence = otInfo[date].evidence;
            rec.otApproved = 1;
          }
          records.push(rec);
        } else if (o > 0) {
          records.push({
            personId: Number(personId), projectId: projectId || 0, workDate: date, hours: 0,
            clear: true, workType, nonRdType: nonRdType || null, source: 'month',
          });
        }
      };
      const dates = monthDates.value.map((x) => x.date);
      monthFill.rows.forEach((row) => {
        const { pid, prid } = resolveIds(row.targetId);
        dates.forEach((d) => {
          if (!targetAllowsDate(row.targetId, d)) return;
          const contentChanged = (row.contents[d] || '') !== ((row.originalContents || {})[d] || '');
          push(pid, prid, d, row.values[d], row.contents[d] || '',
            '研发', '', row.originals[d], contentChanged);
        });
      });
      Object.keys(monthFill.supp).forEach((pid) => {
        const pdays = monthFill.supp[pid] || {};
        dates.forEach((d) => {
          // 项目周期外的非研发工时不需要登记，不随本次提交保存
          if (!fillDateInRange(d)) return;
          const s = pdays[d];
          if (!s) return;
          const tp = s.type || monthFill.typeDefault;
          const typeChanged = !!s.originalType && s.originalType !== tp;
          // 非研发业务键含类型：类型变化先清旧类型记录
          if (typeChanged && Number(s.original) > 0) {
            push(pid, 0, d, 0, '', '非研发', s.originalType, s.original, true);
          }
          push(pid, 0, d, s.hours, '非研发工时', '非研发', tp, s.original, typeChanged);
        });
      });
      return records;
    }
    function buildMonthCheckRanges() {
      if (!monthFill.month) return [];
      const start = monthFill.month + '-01';
      const end = lastDayOfMonth(monthFill.month);
      // 项目开始前的日期根本不需要登记，收窄校验区间避免误报「工作日尚未登记」
      const ranges = rangesInFillPeriod(start, end);
      const out = [];
      personsForCheck().forEach((pid) => {
        ranges.forEach((rg) => out.push({ personId: pid, startDate: rg.startDate, endDate: rg.endDate }));
      });
      return out;
    }
    async function doSaveMonth(records) {
      const checkRanges = buildMonthCheckRanges();
      const dayNotes = [];
      checkRanges.forEach((rg) => {
        const pdays = (basis.value.days || {})[String(rg.personId)] || {};
        Object.keys(pdays).forEach((ds) => {
          const s = pdays[ds] || {};
          if (Number(s.attendanceHours) > 0 || s.note) {
            dayNotes.push({ personId: rg.personId, workDate: ds,
              attendanceHours: s.attendanceHours || 0, note: s.note || '' });
          }
        });
      });
      saving.value = true;
      try {
        const r = await http.post('/api/workhour/batch-save', {
          records: withOtFields(records), checkRanges, checkFullDays: checkRanges, dayNotes,
        });
        ElementPlus.ElMessage.success('已同步 ' + (r.saved || records.length) + ' 条工时');
        clearErrorFocus();
        await withoutDraftSave(async () => {
          clearDraft();
          invalidateRdDatesCache();
          await loadMonthFill();
          load();
          loadFilledDates(filledYear.value);
        });
      } catch (e) { await showSaveError(e); }
      finally { saving.value = false; }
    }
    async function submitMonthFill() {
      if (monthFill.loading || monthFillLoadedKey.value !== monthFillKey()) {
        ElementPlus.ElMessage.warning('整月工时数据加载中，请稍后再提交'); return;
      }
      if (fillMode.value === 'person' && !quick.personId) { ElementPlus.ElMessage.warning('请先选择填报人员'); return; }
      if (fillMode.value === 'project' && !quick.projectId) { ElementPlus.ElMessage.warning('请先选择项目'); return; }
      if (!monthFill.month) { ElementPlus.ElMessage.warning('请选择填报月份'); return; }
      if (!rowTargets.value.length) { ElementPlus.ElMessage.warning('没有可填报的行，请先在项目管理中建立参与关系'); return; }
      const records = collectMonthRecords();
      if (missingContentRows.value.length) {
        // 校验原因在出错单元格旁就地提示，不在页面顶端弹消息
        focusFirstError();
        return;
      }
      if (!records.length) { ElementPlus.ElMessage.warning('没有需要保存的变更'); return; }
      const periodIssues = invalidPeriodRows(records);
      if (periodIssues.length) {
        ElementPlus.ElMessage.error('研发工时只能填报「进行中」项目且在起止日期内：'
          + periodIssues.slice(0, 5).map((x) => x.name + ' ' + x.date + '（' + x.msg + '）').join('；')
          + (periodIssues.length > 5 ? ' 等' : ''));
        return;
      }
      if (overErrorCells.value.length) {
        focusFirstError(overErrorCells.value);
        return;
      }
      if (monthFillShort.value.length) {
        focusFirstError(monthShortErrorCells.value);
        return;
      }
      const otDates = [...new Set(records
        .filter((r) => r.hours > 0 && !isRequiredDate(r.workDate))
        .map((r) => r.workDate))].sort();
      if (otDates.length && otDates.some((d) => !otInfo[d])) {
        otDialog.dates = otDates;
        otDialog.evidence = '';
        otDialog.approver = '';
        pendingRecords.value = records;
        otDialog.visible = true;
        return;
      }
      await doSaveMonth(records);
    }

    async function confirmOt() {
      const evidence = String(otDialog.evidence || '').trim();
      const approver = String(otDialog.approver || '').trim();
      if (!evidence) { ElementPlus.ElMessage.warning('请填写加班佐证说明'); return; }
      if (!approver) { ElementPlus.ElMessage.warning('请填写审批人 / 审批单号'); return; }
      otDialog.dates.forEach((d) => {
        otInfo[d] = { evidence: evidence + '；审批：' + approver, approver };
      });
      otDialog.visible = false;
      const recs = pendingRecords.value || [];
      pendingRecords.value = [];
      if (activeTab.value === 'monthfill') await doSaveMonth(recs);
      else await doSave(recs);
    }

    // ---------- 明细单条维护 ----------
    function openAdd() {
      Object.assign(form, {
        id: null, personId: null, projectId: null, workDate: '', hours: 0,
        workContent: '', status: '待审核', workType: '研发', nonRdType: '',
        timeAttr: 'normal', evidence: '', otApproved: 0,
      });
      dialogVisible.value = true;
    }
    function openEdit(row) {
      Object.assign(form, {
        id: row.id, personId: row.personId || null, projectId: row.projectId || null,
        workDate: row.workDate || '', hours: row.hours || 0,
        workContent: row.workContent || '', status: row.status || '待审核',
        workType: row.workType || '研发', nonRdType: row.nonRdType || '',
        timeAttr: row.timeAttr || 'normal', evidence: row.evidence || '',
        otApproved: row.otApproved ? 1 : 0,
      });
      dialogVisible.value = true;
    }
    async function save() {
      if (!form.personId || !form.workDate) { ElementPlus.ElMessage.warning('请选择人员和日期'); return; }
      if (form.workType === '研发' && !form.projectId) { ElementPlus.ElMessage.warning('研发工时必须选择项目'); return; }
      saving.value = true;
      try {
        const payload = { ...form, source: 'manual' };
        if (formIsOt.value) {
          payload.timeAttr = (dayTypeOf(form.workDate).indexOf('节假日') >= 0) ? 'holiday_ot' : 'weekend_ot';
          payload.otApproved = 1;
        } else {
          payload.timeAttr = 'normal';
          payload.evidence = '';
          payload.otApproved = 0;
        }
        if (form.id) await http.put('/api/workhour', payload);
        else await http.post('/api/workhour', payload);
        ElementPlus.ElMessage.success(form.id ? '更新成功' : '新增成功');
        dialogVisible.value = false;
        load();
        loadRange();
      } catch (e) { ElementPlus.ElMessage.error(e.message || '操作失败'); }
      finally { saving.value = false; }
    }
    async function remove(row) {
      try {
        await ElementPlus.ElMessageBox.confirm('确认删除该工时记录吗？', '提示', { type: 'warning' });
        await http.del('/api/workhour/' + row.id);
        ElementPlus.ElMessage.success('删除成功'); load(); loadRange();
      } catch (e) {
        if (e !== 'cancel' && e && e.message) ElementPlus.ElMessage.error(e.message);
      }
    }

    function initDates() {
      const today = new Date();
      quick.date = fmtDate(today);
      quick.weekStart = mondayOf(quick.date);
      quick.month = quick.date.slice(0, 7);
      if (!monthFill.month) monthFill.month = quick.month;
    }
    // 默认日期若落在周末/节假日，自动回退到最近一个应填日（仅首次）
    let defaultDateChecked = false;
    function checkDefaultDate() {
      if (defaultDateChecked || !quick.date) return;
      defaultDateChecked = true;
      if (isRequiredDate(quick.date)) return;
      let d = quick.date;
      for (let i = 0; i < 7 && !isRequiredDate(d); i++) d = addDays(d, -1);
      if (d !== quick.date) {
        quick.date = d;
        quick.weekStart = mondayOf(d);
        quick.month = d.slice(0, 7);
      }
    }
    // 三页共用组件：切换路由视图时同步 activeTab 并加载对应数据
    watch(pageView, (v) => {
      activeTab.value = v === 'month' ? 'month' : (v === 'list' ? 'list' : 'day');
      if (v === 'month') loadMonthStats();
      else if (v === 'list') { loadAuditOptions(query.period); load(); }
    });
    onMounted(() => {
      initDates();
      checkDefaultDate();
      ensureCalendarForSelection();
      loadOptions();
      if (pageView.value === 'month') loadMonthStats();
      else if (pageView.value === 'list') { loadAuditOptions(query.period); load(); }
    });

    return {
      loading, list, total, query, dialogVisible, saving, form, statusOptions, formIsOt,
      projectOptions, activeProjectOptions, personOptions, instOptions, filteredPersonOptions,
      projectTypeOptions, filteredProjectOptions, dateFilteredPersonOptions, dateFilteredProjectOptions, onFillDateChange, onInstitutionChange, onProjectTypeChange,
      onQueryInstitutionChange, canEdit, canAudit, activeTab, activeTabTip, fillMode, quick,
      rdAudited, nonRdAudited,
      pageView, personNameOf, projectNameOf, institutionNameOf, onAuditSortChange, auditAll, revokeOne, auditOne, auditStats,
      nonRdTypes: NON_RD_TYPES, dayCols: DAY_KEYS, weekDates, rowTargets,
      rowSum, dayTotal, weekGrandTotal, dayGrandTotal, dailyAlert,
      checks, checkLoading, scopeLabel, noRelationHint, primaryScope, isOverLimit, overPersons, overName, overDetail, isRowOver,
      supp, suppAt, suppSumAt, requiredAt, rdTotalAt, deficitAt, applyAutoFill,
      missingContentRows, missingContentDetail, errorHighlight, isErrCell, errorDetailOf, errorTipOf,
      monthFill, monthFillLoadedKey, monthFillKey, monthDates, monthFillWeeks, monthGridRows, monthGridSpan,
      monthGridRowClass, monthGridCellClass,
      monthSuppPersons, monthFillTotals, monthFillShort, monthFillShortDetail,
      monthRdOverRows, monthRdOverDetail, monthCellOverTitle,
      monthSuppAt, monthSuppTypeAt, monthRowSum, monthGapAt, monthSuppPersonSum, monthWeekSum,
      dayLabels: DAY_LABELS,
      setMonthValue, setMonthContent, setMonthSupp, setMonthSuppType,
      applyMonthAutoFill, onMonthTypeDefaultChange, submitMonthFill,
      hasDraft, draftTimeLabel, resetDraft,
      targetAllowsDate, fillDateInRange, isRequiredDate, dayTypeOf, dateShadeClass,
      dayTableCellClass, weekTableCellClass,
      disabledWeekStart, disabledFillDate, disabledFillWeekStart,
      disabledFillMonth, dateCellClass, onCalendarPanelChange, onPickerVisibleChange,
      shortRows, shortDetail, hasShort,
      currentRows, rebuildRows, onModeChange: () => {}, onSuppTypeChange, onDayTypeChange,
      onNonRdDefaultChange, submitBatch,
      otDialog, confirmOt,
      load, search, openAdd, openEdit, save, remove,
      monthRecords, monthMeta, monthLoading, monthKeys, monthSummary, monthSummaryWithTotal, monthTotals, monthDistRows, monthDistWithTotal, monthDistSpanMethod, dayNotesWithTotal, monthPersonMax,
      summaryBy, monthFilter, yearPersonOptions, yearProjectOptions, auditPersonOptions, auditProjectOptions, onAuditPeriodChange, attDialog, openAttendanceNote, saveAttendanceNote,
      weekStartOf: mondayOf, fmt,
    };
  },
  template: `
  <el-card class="page-card" shadow="never">
    <template v-if="pageView==='fill'">
    <div class="wh-mode-bar">
      <span class="wh-step-badge">1</span>
      <span class="wh-step-name">填报模式</span>
      <el-radio-group v-model="fillMode" :disabled="!canEdit">
        <el-radio-button label="person">按人员填报</el-radio-button>
        <el-radio-button label="project">按项目填报</el-radio-button>
      </el-radio-group>
      <span class="wh-mode-tip">
        {{ fillMode === 'person'
          ? '选择人员后，自动列出其参与的全部项目，逐行填报各项目工时'
          : '选择项目后，自动列出全部参与人员，逐行统一填报工时；校验会合并该人在其他项目的工时综合判断' }}
      </span>
    </div>

    <div class="wh-section-card wh-fill-card">
      <div class="wh-section-head"><span class="wh-step-badge">2</span><span class="wh-step-name">选择填报方式</span><span class="wh-section-hint">先选日填 / 周填 / 月填与日期，再据此筛选填报对象</span></div>
      <el-radio-group v-model="activeTab" :disabled="!canEdit" class="wh-fill-mode-switch">
        <el-radio-button label="day">日填</el-radio-button>
        <el-radio-button label="week">周填</el-radio-button>
        <el-radio-button label="monthfill">月填</el-radio-button>
      </el-radio-group>
      <el-form :inline="true" label-width="150px" :disabled="!canEdit" style="white-space:nowrap;margin-top:10px">
        <el-form-item v-if="activeTab==='day'" label="日期" required>
          <el-date-picker :editable="true" v-model="quick.date" type="date" value-format="YYYY-MM-DD"
                          :disabled-date="disabledFillDate" :cell-class-name="dateCellClass"
                          @panel-change="onCalendarPanelChange" @visible-change="onPickerVisibleChange"
                          @change="onFillDateChange"
                          placeholder="选择日期，如 2026-11-25" />
        </el-form-item>
        <el-form-item v-if="activeTab==='week'" label="周起始" required>
          <el-date-picker :editable="true" v-model="quick.weekStart" type="date" value-format="YYYY-MM-DD"
                          :disabled-date="disabledFillWeekStart" :cell-class-name="dateCellClass"
                          @panel-change="onCalendarPanelChange" @visible-change="onPickerVisibleChange"
                          @change="onFillDateChange"
                          placeholder="选择周一，如 2026-11-23" />
        </el-form-item>
        <el-form-item v-if="activeTab==='monthfill'" label="填报月份" required>
          <el-date-picker :editable="true" v-model="monthFill.month" type="month" value-format="YYYY-MM"
                          :disabled-date="disabledFillMonth" :cell-class-name="dateCellClass"
                          @panel-change="onCalendarPanelChange" @visible-change="onPickerVisibleChange"
                          @change="onFillDateChange"
                          placeholder="选择或输入，如 2026-11" />
        </el-form-item>
        <el-form-item label="默认非研发工作内容">
          <el-select :model-value="activeTab==='monthfill'?monthFill.typeDefault:quick.nonRdType"
                     @update:model-value="activeTab==='monthfill'?onMonthTypeDefaultChange($event):onNonRdDefaultChange($event)"
                     style="width:120px" :disabled="!canEdit">
            <el-option v-for="t in nonRdTypes" :key="t" :label="t" :value="t" />
          </el-select>
        </el-form-item>
        <el-form-item v-if="activeTab==='monthfill'" label="非研发工时补足">
          <el-switch v-model="monthFill.autoFill" :disabled="!canEdit"
                     active-text="开" inactive-text="关" @change="applyMonthAutoFill" />
          <el-tooltip content="应填日须使研发+非研发达到当日有效考勤工时；系统按其减研发自动填入，也可自行修改" placement="top">
            <el-icon style="color:#94A3B8;vertical-align:middle;margin-left:6px"><QuestionFilled /></el-icon>
          </el-tooltip>
        </el-form-item>
      </el-form>
    </div>

    <div class="wh-section-card wh-select-card">
      <div class="wh-section-head"><span class="wh-step-badge">3</span><span class="wh-step-name">选择填报对象</span><span class="wh-section-hint">仅列出所选日期期间可填报者</span></div>
    <el-form :inline="true" label-width="110px" :disabled="!canEdit">
      <el-form-item v-if="fillMode==='person'" label="研发机构">
        <el-select v-model="quick.institutionId" filterable clearable
                   placeholder="全部研发机构（含下级）" style="width:220px"
                   @change="onInstitutionChange">
          <el-option v-for="i in instOptions" :key="i.id" :label="i.path || i.name" :value="i.id" />
        </el-select>
      </el-form-item>
      <el-form-item v-if="fillMode==='project'" label="项目类型">
        <el-select v-model="quick.projectType" filterable clearable
                   placeholder="全部项目类型" style="width:180px"
                   @change="onProjectTypeChange">
          <el-option v-for="t in projectTypeOptions" :key="t" :label="t" :value="t" />
        </el-select>
      </el-form-item>
      <el-form-item :label="fillMode==='person'?'填报人员':'填报项目'" required>
        <el-select v-if="fillMode==='person'" v-model="quick.personId" filterable clearable
                   placeholder="姓名 + 研发机构" style="width:280px">
          <el-option v-for="p in dateFilteredPersonOptions" :key="p.id" :label="p.label" :value="p.id" />
        </el-select>
        <el-select v-else v-model="quick.projectId" filterable clearable
                   placeholder="项目编号 + 项目名称" style="width:320px">
          <el-option v-for="p in dateFilteredProjectOptions" :key="p.id" :label="p.label" :value="p.id" />
        </el-select>
      </el-form-item>
    </el-form>
    </div>

    <el-alert v-if="noRelationHint"
              type="warning" :closable="false" show-icon style="margin-bottom:14px"
              :title="fillMode==='person'?'该人员暂未关联项目：请在「项目管理 → 参与人员」中建立关系':'该项目暂未维护参与人员：请在「项目管理 → 参与人员」中添加'" />
    </template>

    <div class="wh-section-card wh-fill-card">
      <div class="wh-section-head" v-if="pageView==='fill'"><span class="wh-step-badge">4</span><span class="wh-step-name">登记工时</span><span class="wh-section-hint">按上方日期与对象逐行登记工时</span><span v-if="activeTab!=='month' && activeTab!=='list'" class="wh-tab-tip-inline">{{ activeTabTip }}</span></div>
    <div class="wh-tabs-wrap">
    <el-tabs v-model="activeTab" type="card" class="wh-tabs-noheader" style="margin-bottom:16px">
      <!-- 日填 -->
      <el-tab-pane v-if="pageView==='fill'" label="日填" name="day">
        <div class="mf-legend">
          <span><i class="mf-legend-dot" style="background:#fff"></i>普通工作日</span>
          <span><i class="mf-legend-dot" style="background:#fff7e6"></i>周末</span>
          <span><i class="mf-legend-dot" style="background:#fff0f0"></i>法定节假日</span>
          <span><i class="mf-legend-dot" style="background:#f3f0ff"></i>调休休息</span>
        </div>
        <el-alert v-if="quick.date && !isRequiredDate(quick.date)" type="warning" :closable="false" show-icon
                  style="margin-bottom:12px"
                  title="所选日期不是工作日历应填日（周末/法定节假日）：此处填报的工时将按「加班」登记，不计入应填日达标与工作日必填" />
        <el-table :data="quick.dayRows" border size="small" class="wh-cal-table"
                  :cell-class-name="dayTableCellClass" empty-text="请先选择填报主项">
          <el-table-column :label="fillMode==='person'?'项目（该人员参与）':'人员（该项目参与）'" min-width="260">
            <template #default="{row}">
              <span>{{ rowTargets.find(t=>t.id===row.targetId) ? rowTargets.find(t=>t.id===row.targetId).label : '—' }}</span>
              <el-tag v-if="isRowOver(row)" type="danger" size="small" effect="light" style="margin-left:6px">超限</el-tag>
            </template>
          </el-table-column>
          <el-table-column label="工时(h)" width="130" align="right">
            <template #default="{row}">
              <div :data-err-key="'dy-'+quick.dayRows.indexOf(row)+'-h'"
                   :class="{'wh-err-cell':isErrCell('dy-'+quick.dayRows.indexOf(row)+'-h')}"
                   :data-err-tip="errorTipOf('dy-'+quick.dayRows.indexOf(row)+'-h')"
                   :title="errorDetailOf('dy-'+quick.dayRows.indexOf(row)+'-h')">
                <el-input-number v-if="targetAllowsDate(row.targetId,quick.date)" v-model="row.hours"
                                 :min="0" :max="24" :precision="1" size="small" controls-position="right"
                                 :disabled="!canEdit || rdAudited(row.targetId,quick.date)" />
                <span v-else style="color:#CBD5E1">—</span>
              </div>
            </template>
          </el-table-column>
          <el-table-column label="工作内容" min-width="240">
            <template #default="{row}">
              <div :data-err-key="'dy-'+quick.dayRows.indexOf(row)+'-c'"
                   :class="{'wh-err-cell':isErrCell('dy-'+quick.dayRows.indexOf(row)+'-c')}"
                   :data-err-tip="errorTipOf('dy-'+quick.dayRows.indexOf(row)+'-c')"
                   :title="errorDetailOf('dy-'+quick.dayRows.indexOf(row)+'-c')">
                <work-content-select v-if="targetAllowsDate(row.targetId,quick.date)" v-model="row.content"
                                     :disabled="!canEdit || rdAudited(row.targetId,quick.date)" placeholder="选择或输入工作内容" />
                <span v-else style="color:#CBD5E1">—</span>
              </div>
            </template>
          </el-table-column>
        </el-table>
        <el-form :inline="true" label-width="150px" :disabled="!canEdit" style="margin:14px 0 8px;white-space:nowrap">
          <el-form-item label="非研发工时补足">
            <el-switch v-model="supp.autoFill" :disabled="!canEdit"
                       active-text="开" inactive-text="关" @change="applyAutoFill" />
            <el-tooltip content="应填日须使研发+非研发达到当日有效考勤工时；系统按其减研发自动填入，也可自行修改" placement="top">
              <el-icon style="color:#94A3B8;vertical-align:middle;margin-left:6px"><QuestionFilled /></el-icon>
            </el-tooltip>
          </el-form-item>
        </el-form>
        <el-table :data="supp.rows" border size="small" class="wh-cal-table"
                  :cell-class-name="dayTableCellClass" empty-text="请先选择填报主项与日期">
          <el-table-column label="人员" min-width="140">
            <template #default="{row}"><span>{{ row.label }}</span></template>
          </el-table-column>
          <el-table-column label="非研发工作内容" width="130" align="center">
            <template #default="{row}">
              <el-select v-model="row.dayType" size="small" style="width:100%"
                         :disabled="!canEdit || nonRdAudited(row.personId,quick.date,row.dayType)" placeholder="非研发工作内容" @change="onDayTypeChange(row)">
                <el-option v-for="t in nonRdTypes" :key="t" :label="t" :value="t" />
              </el-select>
            </template>
          </el-table-column>
          <el-table-column label="非研发(h)" width="140" align="right">
            <template #default="{row}">
              <div :data-err-key="'nr-day-'+row.personId"
                   :class="{'wh-err-cell':isErrCell('nr-day-'+row.personId)}"
                   :data-err-tip="errorTipOf('nr-day-'+row.personId)"
                   :title="errorDetailOf('nr-day-'+row.personId)">
                <el-input-number v-model="row.dayHours" :min="0" :max="24" :precision="1"
                                 size="small" controls-position="right"
                                 :disabled="!canEdit || nonRdAudited(row.personId,quick.date,row.dayType)"
                                 style="width:100%" @change="supp.autoFill=false" />
              </div>
            </template>
          </el-table-column>
          <el-table-column label="研发合计(h)" width="110" align="right">
            <template #default="{row}">{{ fmt(rdTotalAt(row,'mon')) }}</template>
          </el-table-column>
          <el-table-column label="当日总工时(h)" width="120" align="right">
            <template #default="{row}">{{ fmt(Number(rdTotalAt(row,'mon')) + (Number(row.dayHours) || 0)) }}</template>
          </el-table-column>
          <el-table-column label="达标情况" min-width="180">
            <template #default="{row}">
              <span v-if="!requiredAt(row,'mon')" style="color:#D97706">加班（不计达标）</span>
              <el-tag v-else-if="deficitAt(row,'mon') < 0" type="danger" size="small" effect="light">
                不足 {{ Math.abs(deficitAt(row,'mon')) }}h，请补非研发
              </el-tag>
              <el-tag v-else-if="deficitAt(row,'mon') > 0" type="warning" size="small" effect="light">
                超出 {{ deficitAt(row,'mon') }}h
              </el-tag>
              <el-tag v-else type="success" size="small" effect="light">已达标</el-tag>
            </template>
          </el-table-column>
        </el-table>
        <el-alert v-if="missingContentRows.length" type="error" :closable="false" show-icon
                  style="margin:10px 0"
                  :title="'研发工时必须选择工作内容，不能留空：' + missingContentDetail" />
        <el-alert v-if="isOverLimit" type="error" :closable="false" show-icon
                  style="margin:10px 0"
                  :title="scopeLabel + '工时已超出上限，请及时修改：' + overDetail" />
        <el-alert v-if="hasShort" type="warning" :closable="false" show-icon
                  style="margin:10px 0"
                  :title="scopeLabel + '有工作日未达上限 ' + dailyAlert + 'h，请补足非研发工时：' + shortDetail" />
        <div class="wh-check" :class="{'over':isOverLimit}" style="margin-top:8px">
          <span v-if="checkLoading" class="wh-check-muted">测算中…</span>
          <template v-else-if="quick.date && !isRequiredDate(quick.date)">
            <el-tag type="warning" size="small" effect="plain">加班登记</el-tag>
            <span style="margin-left:6px;color:#94A3B8">不参与应填日达标校验</span>
          </template>
          <template v-else-if="primaryScope">
            <span>{{ scopeLabel }}合计：<b>{{ primaryScope.used }}h</b> / 上限 {{ primaryScope.limit }}h</span>
            <el-tag :type="isOverLimit?'danger':'success'" size="small" effect="light" style="margin-left:8px">
              {{ isOverLimit ? '已超出 ' + Math.abs(primaryScope.remain) + 'h' : '剩余 ' + primaryScope.remain + 'h' }}
            </el-tag>
          </template>
          <span v-else class="wh-check-muted">选择主项与日期后实时测算</span>
          <span style="margin-left:auto;color:#475569">本次填报合计 <b>{{ dayGrandTotal }}h</b></span>
        </div>
        <div class="wh-submit-bar">
          <div class="wh-submit-wrap">
            <div v-if="hasDraft" class="wh-draft-tip">
              填报过程已自动暂存（{{ draftTimeLabel }}），下次可接着填写
              <el-button link type="primary" size="small" @click="resetDraft">清除暂存</el-button>
            </div>
            <el-button class="wh-submit-btn" type="primary" size="large"
                       :disabled="!canEdit||isOverLimit||hasShort" :loading="saving" @click="submitBatch">统一提交日工时</el-button>
          </div>
        </div>
      </el-tab-pane>

      <!-- 周填 -->
      <el-tab-pane v-if="pageView==='fill'" label="周填" name="week">
        <div class="wh-week-scroll">
        <div class="mf-legend">
          <span><i class="mf-legend-dot" style="background:#fff"></i>普通工作日</span>
          <span><i class="mf-legend-dot" style="background:#fff7e6"></i>周末</span>
          <span><i class="mf-legend-dot" style="background:#fff0f0"></i>法定节假日</span>
          <span><i class="mf-legend-dot" style="background:#f3f0ff"></i>调休休息</span>
        </div>
        <el-table :data="quick.weekRows" border size="small" fit class="wh-cal-table"
                  :cell-class-name="weekTableCellClass" empty-text="请先选择填报主项">
          <el-table-column :label="fillMode==='person'?'项目（该人员参与）':'人员（该项目参与）'" min-width="150" fixed="left">
            <template #default="{row}">
              <span>{{ rowTargets.find(t=>t.id===row.targetId) ? rowTargets.find(t=>t.id===row.targetId).label : '—' }}</span>
              <el-tag v-if="isRowOver(row)" type="danger" size="small" effect="light" style="margin-left:6px">超限</el-tag>
            </template>
          </el-table-column>
          <el-table-column v-for="(c,idx) in dayCols" :key="c" :property="c" :label="weekDates[idx].label" min-width="96" align="right">
            <template #default="{row}">
              <div style="display:flex;flex-direction:column;gap:4px;padding:4px 0"
                   :data-err-key="'wk-'+quick.weekRows.indexOf(row)+'-'+idx"
                   :class="{'wh-err-cell':isErrCell('wk-'+quick.weekRows.indexOf(row)+'-'+idx)}"
                   :data-err-tip="errorTipOf('wk-'+quick.weekRows.indexOf(row)+'-'+idx)"
                   :title="errorDetailOf('wk-'+quick.weekRows.indexOf(row)+'-'+idx)">
                <template v-if="targetAllowsDate(row.targetId,weekDates[idx].date)">
                  <span v-if="!isRequiredDate(weekDates[idx].date)" class="wh-overtime-tag">加班</span>
                  <el-input-number v-model="row[c]" :min="0" :max="24" :precision="1" size="small" controls-position="right"
                                   :disabled="!canEdit || rdAudited(row.targetId,weekDates[idx].date)" style="width:100%" />
                  <work-content-select v-model="row.contents[c]" :disabled="!canEdit || rdAudited(row.targetId,weekDates[idx].date)" placeholder="当天工作内容" style="width:100%" />
                </template>
                <span v-else style="color:#CBD5E1;text-align:center">—</span>
              </div>
            </template>
          </el-table-column>
          <el-table-column label="合计" width="88" align="right"><template #default="{row}"><b>{{ rowSum(row) }}</b></template></el-table-column>
        </el-table>
        <el-form :inline="true" label-width="150px" :disabled="!canEdit" style="margin:14px 0 8px;white-space:nowrap">
          <el-form-item label="非研发工时补足">
            <el-switch v-model="supp.autoFill" :disabled="!canEdit"
                       active-text="开" inactive-text="关" @change="applyAutoFill" />
            <el-tooltip content="应填日须使研发+非研发达到当日有效考勤工时；系统自动按其减研发填入，也可自行修改" placement="top">
              <el-icon style="color:#94A3B8;vertical-align:middle;margin-left:6px"><QuestionFilled /></el-icon>
            </el-tooltip>
          </el-form-item>
        </el-form>
        <el-table :data="supp.rows" border size="small" fit class="wh-cal-table"
                  :cell-class-name="weekTableCellClass" empty-text="请先选择填报主项与周起始日">
          <el-table-column label="人员" min-width="110" fixed="left">
            <template #default="{row}"><span>{{ row.label }}</span></template>
          </el-table-column>
          <el-table-column v-for="(c,idx) in dayCols" :key="c" :property="c" :label="weekDates[idx].label" min-width="96" align="right">
            <template #default="{row}">
              <div style="padding:4px 0" :data-err-key="'nr-wk-'+idx+'-'+row.personId"
                   :class="{'wh-err-cell':isErrCell('nr-wk-'+idx+'-'+row.personId)}"
                   :data-err-tip="errorTipOf('nr-wk-'+idx+'-'+row.personId)"
                   :title="errorDetailOf('nr-wk-'+idx+'-'+row.personId)">
                <span v-if="!isRequiredDate(weekDates[idx].date)" class="wh-overtime-tag">加班</span>
                <el-input-number v-model="row[c]" :min="0" :max="24" :precision="1" size="small"
                                 controls-position="right"
                                 :disabled="!canEdit || nonRdAudited(row.personId,weekDates[idx].date,(row.types||{})[c]||quick.nonRdType)"
                                 @change="supp.autoFill=false" style="width:100%" />
                <div v-if="isRequiredDate(weekDates[idx].date)" style="font-size:11px;margin-top:3px">
                  <span v-if="deficitAt(row,c) < 0" style="color:#EF4444">缺{{ Math.abs(deficitAt(row,c)) }}h</span>
                  <span v-else-if="deficitAt(row,c) > 0" style="color:#F59E0B">超{{ deficitAt(row,c) }}h</span>
                  <span v-else style="color:#16A34A">达标</span>
                </div>
                <div v-else style="font-size:11px;margin-top:3px;color:#94A3B8">不计达标</div>
                <el-select v-model="row.types[c]" size="small" style="width:100%"
                           :disabled="!canEdit || nonRdAudited(row.personId,weekDates[idx].date,(row.types||{})[c]||quick.nonRdType)"
                           placeholder="非研发工作内容" @change="onSuppTypeChange(row, c)">
                  <el-option v-for="t in nonRdTypes" :key="t" :label="t" :value="t" />
                </el-select>
              </div>
            </template>
          </el-table-column>
          <el-table-column label="合计" width="88" align="right">
            <template #default="{row}"><b>{{ rowSum(row) }}</b></template>
          </el-table-column>
        </el-table>
        <div class="wh-day-summary" style="margin-top:12px;padding:8px 12px;background:#f5f7fa;border-radius:4px">
          <span style="color:#94A3B8;margin-right:12px">每日合计（上限 {{ dailyAlert }}h，超出标红）：</span>
          <span v-for="(c,idx) in dayCols" :key="c" style="display:inline-block;min-width:80px;margin-right:8px">
            <template v-if="isRequiredDate(weekDates[idx].date)">
              {{ weekDates[idx].label.split(' ')[0] }}：<b :style="{color: dayTotal(c) > dailyAlert ? '#EF4444' : '#16A34A'}">{{ dayTotal(c) }}h</b>
            </template>
            <template v-else-if="dayTotal(c) > 0">{{ weekDates[idx].label.split(' ')[0] }}：<b style="color:#D97706">{{ dayTotal(c) }}h（加班）</b></template>
            <template v-else>{{ weekDates[idx].label.split(' ')[0] }}：<span style="color:#94A3B8">免填</span></template>
          </span>
        </div>
        <el-alert v-if="missingContentRows.length" type="error" :closable="false" show-icon
                  style="margin:10px 0"
                  :title="'研发工时必须选择工作内容，不能留空：' + missingContentDetail" />
        <el-alert v-if="isOverLimit" type="error" :closable="false" show-icon
                  style="margin:10px 0"
                  :title="scopeLabel + '工时已超出上限，请及时修改：' + overDetail" />
        <el-alert v-if="hasShort" type="warning" :closable="false" show-icon
                  style="margin:10px 0"
                  :title="scopeLabel + '有工作日未达上限 ' + dailyAlert + 'h，请补足非研发工时：' + shortDetail" />
        <div class="wh-check" :class="{'over':isOverLimit}" style="margin-top:8px">
          <span v-if="checkLoading" class="wh-check-muted">测算中…</span>
          <template v-else-if="primaryScope">
            <span>{{ scopeLabel }}合计：<b>{{ primaryScope.used }}h</b> / 上限 {{ primaryScope.limit }}h</span>
            <el-tag :type="isOverLimit?'danger':'success'" size="small" effect="light" style="margin-left:8px">
              {{ isOverLimit ? '已超出 ' + Math.abs(primaryScope.remain) + 'h' : '剩余 ' + primaryScope.remain + 'h' }}
            </el-tag>
          </template>
          <span v-else class="wh-check-muted">选择主项与周起始日后实时测算</span>
          <span style="margin-left:auto;color:#475569">本次填报合计 <b>{{ weekGrandTotal }}h</b></span>
        </div>
        <div class="wh-submit-bar">
          <div class="wh-submit-wrap">
            <div v-if="hasDraft" class="wh-draft-tip">
              填报过程已自动暂存（{{ draftTimeLabel }}），下次可接着填写
              <el-button link type="primary" size="small" @click="resetDraft">清除暂存</el-button>
            </div>
            <el-button class="wh-submit-btn" type="primary" size="large"
                       :disabled="!canEdit||isOverLimit||hasShort" :loading="saving" @click="submitBatch">统一提交本周工时</el-button>
          </div>
        </div>
        </div><!-- /wh-week-scroll -->
      </el-tab-pane>

      <!-- 月填：整月工时一次登记 -->
      <el-tab-pane v-if="pageView==='fill'" label="月填" name="monthfill">
        <div class="wh-month-scroll" v-loading="monthFill.loading">
          <div class="mf-legend">
            <span><i class="mf-legend-dot" style="background:#fff"></i>浅色周</span>
            <span><i class="mf-legend-dot" style="background:#f4f7fb"></i>深色周</span>
            <span><i class="mf-legend-dot" style="background:#fff7e6"></i>周末</span>
            <span><i class="mf-legend-dot" style="background:#fff0f0"></i>法定节假日</span>
            <span><i class="mf-legend-dot" style="background:#f3f0ff"></i>调休休息</span>
          </div>
          <el-table :data="monthGridRows" border size="small" fit
                    :span-method="monthGridSpan" :row-class-name="monthGridRowClass"
                    :cell-class-name="monthGridCellClass" class="mf-big-table"
                    empty-text="请选择月份与填报主项">
            <el-table-column prop="weekLabel" label="周次" width="132" fixed="left" align="center">
              <template #default="{row}">
                <div class="mf-week-cell">
                  <b>{{ row.weekLabel }}</b>
                  <span>{{ row.weekRange }}</span>
                </div>
              </template>
            </el-table-column>
            <el-table-column label="工时类别 / 主项" min-width="158" fixed="left">
              <template #default="{row}">
                <div class="mf-kind-cell">
                  <el-tag :type="row.kind==='rd'?'primary':'warning'" size="small" effect="light">
                    {{ row.kindLabel }}
                  </el-tag>
                  <span class="mf-target-label">{{ row.targetLabel }}</span>
                </div>
              </template>
            </el-table-column>
            <el-table-column v-for="i in 7" :key="i" :label="dayLabels[i-1]" min-width="116" align="right">
              <template #default="{row}">
                <div v-if="row.days[i-1].placeholder" class="mf-day-placeholder">—</div>
                <div v-else class="mf-grid-cell"
                     :class="[row.kind==='rd'?'mf-cell-rd':'mf-cell-nonrd',
                              {'wh-err-cell':isErrCell('mf-'+row.key+'-'+row.days[i-1].date)}]"
                     :data-err-key="'mf-'+row.key+'-'+row.days[i-1].date"
                     :data-err-tip="errorTipOf('mf-'+row.key+'-'+row.days[i-1].date)"
                     :title="[row.kind==='rd'?monthCellOverTitle(row.row.targetId,row.days[i-1].date):'',errorDetailOf('mf-'+row.key+'-'+row.days[i-1].date)].filter(Boolean).join('；')">
                  <!-- 研发行显示日期；非研发行与研发行同行同列，日期一目了然，不再重复显示 -->
                  <div v-if="row.kind==='rd'" class="mf-cell-date">
                    <span>{{ row.days[i-1].date.slice(5).replace('-','/') }}</span>
                    <span v-if="!row.days[i-1].required" class="wh-overtime-tag">加班</span>
                  </div>
                  <template v-if="row.kind==='rd'">
                    <template v-if="targetAllowsDate(row.row.targetId,row.days[i-1].date)">
                      <el-input-number :model-value="row.row.values[row.days[i-1].date] || 0"
                        @update:model-value="v=>setMonthValue(row.row,row.days[i-1].date,v)"
                        :min="0" :max="24" :precision="1" size="small" controls-position="right"
                        :disabled="!canEdit || rdAudited(row.row.targetId,row.days[i-1].date)" style="width:100%" />
                      <work-content-select :model-value="row.row.contents[row.days[i-1].date] || ''"
                        @update:model-value="v=>setMonthContent(row.row,row.days[i-1].date,v)"
                        :disabled="!canEdit || rdAudited(row.row.targetId,row.days[i-1].date)" placeholder="工作内容" style="width:100%" />
                    </template>
                    <div v-else class="mf-day-placeholder">—</div>
                  </template>
                  <template v-else>
                    <template v-if="fillDateInRange(row.days[i-1].date)">
                      <el-input-number :model-value="monthSuppAt(row.personId,row.days[i-1].date)"
                        @update:model-value="v=>setMonthSupp(row.personId,row.days[i-1].date,v)"
                        :min="0" :max="24" :precision="1" size="small" controls-position="right"
                        :disabled="!canEdit || nonRdAudited(row.personId,row.days[i-1].date,monthSuppTypeAt(row.personId,row.days[i-1].date))"
                        style="width:100%" />
                      <el-select :model-value="monthSuppTypeAt(row.personId,row.days[i-1].date)"
                        @update:model-value="v=>setMonthSuppType(row.personId,row.days[i-1].date,v)"
                        size="small"
                        :disabled="!canEdit || nonRdAudited(row.personId,row.days[i-1].date,monthSuppTypeAt(row.personId,row.days[i-1].date))"
                        style="width:100%">
                        <el-option v-for="t in nonRdTypes" :key="t" :label="t" :value="t" />
                      </el-select>
                      <div v-if="monthGapAt(row.personId,row.days[i-1].date)>0" class="mf-cell-gap">
                        缺{{ monthGapAt(row.personId,row.days[i-1].date) }}h
                      </div>
                    </template>
                    <div v-else class="mf-day-placeholder">—</div>
                  </template>
                </div>
              </template>
            </el-table-column>
            <el-table-column label="小计" width="84" align="right" fixed="right">
              <template #default="{row}"><b>{{ monthWeekSum(row) }}h</b></template>
            </el-table-column>
          </el-table>
          <div v-if="!monthGridRows.length" class="mf-empty">请选择月份与填报主项</div>

          <div class="wh-day-summary" style="margin-top:12px;padding:8px 12px;background:#f5f7fa;border-radius:4px">
            <span>整月合计：制度工时 <b>{{ monthFillTotals.institutional }}h</b>。</span>
            <span style="margin-left:16px">· 考勤工时合计 <b>{{ monthFillTotals.total }}h</b>，其中：研发 <b>{{ monthFillTotals.rd }}h</b>，非研发 <b>{{ monthFillTotals.nonRd }}h</b></span>
            <span v-if="monthFillShort.length" style="margin-left:16px">
              未达标 <b style="color:#EF4444">{{ monthFillShort.length }}</b> 个人日：{{ monthFillShortDetail }}
            </span>
            <span v-if="monthRdOverRows.length" style="margin-left:16px">
              研发超限 <b style="color:#EF4444">{{ monthRdOverRows.length }}</b> 个人日：{{ monthRdOverDetail }}
            </span>
          </div>
          <el-alert v-if="monthRdOverRows.length" type="error" :closable="false" show-icon
                    style="margin:10px 0"
                    :title="'当日研发工时合计超过制度/考勤工时（含多项目累计）：' + monthRdOverDetail" />
          <el-alert v-if="missingContentRows.length" type="error" :closable="false" show-icon
                    style="margin:10px 0"
                    :title="'研发工时必须选择工作内容，不能留空：' + missingContentDetail" />
          <el-alert v-if="monthFillShort.length" type="warning" :closable="false" show-icon
                    style="margin:10px 0"
                    :title="'整月有 '+monthFillShort.length+' 个人日未达有效考勤工时：'+monthFillShortDetail" />
          <div class="wh-submit-bar">
            <div class="wh-submit-wrap">
              <div v-if="hasDraft" class="wh-draft-tip">
                填报过程已自动暂存（{{ draftTimeLabel }}），下次可接着填写
                <el-button link type="primary" size="small" @click="resetDraft">清除暂存</el-button>
              </div>
              <el-button class="wh-submit-btn" type="primary" size="large"
                         :disabled="!canEdit||monthFillShort.length>0" :loading="saving"
                         @click="submitMonthFill">统一提交整月工时</el-button>
            </div>
          </div>
        </div>
      </el-tab-pane>

      <!-- 月统计（只读） -->
      <el-tab-pane v-if="pageView==='month'" label="月统计" name="month">
        <el-form :inline="true" label-width="90px">
          <el-form-item label="汇总维度">
            <el-radio-group v-model="summaryBy" size="small">
              <el-radio-button label="person">按人员</el-radio-button>
              <el-radio-button label="project">按项目</el-radio-button>
            </el-radio-group>
          </el-form-item>
          <el-form-item label="年度" required>
            <el-date-picker :editable="true" v-model="monthFilter.year" type="year" value-format="YYYY" placeholder="选择年度，如 2026" />
          </el-form-item>
          <el-form-item label="人员">
            <el-select v-model="monthFilter.personId" clearable filterable placeholder="全部人员" style="width:180px"
                       @change="monthFilter.projectId = null">
              <el-option v-for="p in yearPersonOptions" :key="p.id" :label="p.label" :value="p.id" />
            </el-select>
          </el-form-item>
          <el-form-item label="项目">
            <el-select v-model="monthFilter.projectId" clearable filterable placeholder="全部项目" style="width:180px"
                       @change="monthFilter.personId = null">
              <el-option v-for="p in yearProjectOptions" :key="p.id" :label="p.label" :value="p.id" />
            </el-select>
          </el-form-item>
          <div class="wh-mode-tip" style="width:100%;margin-top:2px">只读视图，数据由日填/周填明细汇总而来，不可在此录入或修改</div>
        </el-form>
        <div v-loading="monthLoading">
          <el-row :gutter="12" style="margin-bottom:12px">
            <el-col :span="4"><el-card shadow="never"><div class="stat-box"><span>有效考勤工时</span><b>{{ fmt((monthMeta||{}).attendanceHours || 0) }}</b></div></el-card></el-col>
            <el-col :span="4"><el-card shadow="never"><div class="stat-box"><span>研发工时</span><b>{{ fmt(monthTotals.rd) }}</b></div></el-card></el-col>
            <el-col :span="4"><el-card shadow="never"><div class="stat-box"><span>研发工时占比</span><b>{{ (((monthMeta||{}).attendanceRatio || 0) * 100).toFixed(2) }}%</b></div></el-card></el-col>
            <el-col :span="4"><el-card shadow="never"><div class="stat-box"><span>其中加班工时</span><b>{{ fmt((monthMeta||{}).overtimeHours || 0) }}</b></div></el-card></el-col>
            <el-col :span="4"><el-card shadow="never"><div class="stat-box"><span>全年研发占比</span><b>{{ (((monthMeta||{}).fullYearInstitutionalRatio || 0) * 100).toFixed(2) }}%</b></div></el-card></el-col>
            <el-col :span="4"><el-card shadow="never"><div class="stat-box wh-stat-pending"><span>未审核工时</span><b>{{ fmt((monthMeta||{}).pendingHours || 0) }}</b></div></el-card></el-col>
          </el-row>
          <el-alert type="info" :closable="false" show-icon style="margin-bottom:12px"
            :title="'当前分摊口径：' + (((monthMeta||{}).allocationCaliber === 'institutional') ? '制度工时（出勤日×每日阈值）' : '实际考勤工时（含审批加班，推荐）') + (((monthMeta||{}).monthLocked) ? '；该月工时单已锁定，口径不可变更' : '')"
            description="制度工时仅作对照；研发薪酬分摊默认按实际考勤工时占比。口径在系统配置中维护，月度锁定后不可切换。" />
          <el-alert v-if="monthPersonMax.length" type="warning" :closable="false" show-icon style="margin-bottom:12px"
            :title="'单日工时超过 ' + dailyAlert + 'h：' + monthPersonMax.map(x=>x.name+' '+fmt(x.max)+'h').join('、')" />
          <div style="font-weight:600;margin:10px 0 8px">按{{ summaryBy==='person'?'人员':'项目' }}汇总</div>
          <el-table :data="monthSummaryWithTotal" border size="small" empty-text="该年度暂无日填/周填工时记录" :row-class-name="({row}) => row.isTotal ? 'wh-total-row' : ''">
            <el-table-column :label="summaryBy==='person'?'人员':'项目'" width="150" prop="label" show-overflow-tooltip />
            <el-table-column label="考勤总工时" width="120" align="right">
              <template #default="{row}">{{ row.att == null ? '—' : fmt(row.att) }}</template>
            </el-table-column>
            <el-table-column label="其中研发工时" width="120" align="right"><template #default="{row}">{{ fmt(row.rd) }}</template></el-table-column>
            <el-table-column label="其中非研发工时" width="130" align="right"><template #default="{row}">{{ fmt(row.nonRd) }}</template></el-table-column>
            <el-table-column label="研发工时占比" width="120" align="right">
              <template #default="{row}">{{ (row.ratio*100).toFixed(2) }}%</template>
            </el-table-column>
            <el-table-column label="当期制度工时" width="120" align="right">
              <template #default="{row}">{{ row.inst == null ? '—' : fmt(row.inst) }}</template>
            </el-table-column>
            <el-table-column v-if="summaryBy==='person'" label="全年制度工时" width="120" align="right">
              <template #default="{row}">{{ row.fullInst == null ? '—' : fmt(row.fullInst) }}</template>
            </el-table-column>
            <el-table-column v-if="summaryBy==='person'" label="研发工时占全年制度工时比例" width="180" align="right">
              <template #default="{row}">{{ ((row.fullRatio || 0) * 100).toFixed(2) }}%</template>
            </el-table-column>
          </el-table>
          <div style="font-weight:600;margin:16px 0 8px">研发工时按月分布（每月：考勤总工时 / 其中研发工时 / 研发工时占比）</div>
          <el-table :data="monthDistWithTotal" border size="small" empty-text="暂无数据" :span-method="monthDistSpanMethod" :row-class-name="({row}) => row.isTotal ? 'wh-total-row' : ''">
            <el-table-column v-if="summaryBy==='project'" label="项目" min-width="150" prop="projectName" show-overflow-tooltip class-name="wh-dist-project-cell" fixed />
            <el-table-column label="人员" min-width="120" prop="label" show-overflow-tooltip :fixed="summaryBy==='project' ? false : 'left'" />
            <el-table-column v-for="(mo, idx) in monthKeys" :key="mo" :label="mo" align="center">
              <el-table-column label="考勤总工时" width="100" align="right">
                <template #default="{row}">{{ row.cells[idx].empty ? '—' : fmt(row.cells[idx].attendanceHours) }}</template>
              </el-table-column>
              <el-table-column label="其中研发" width="96" align="right">
                <template #default="{row}">{{ row.cells[idx].empty ? '—' : fmt(row.cells[idx].rdHours) }}</template>
              </el-table-column>
              <el-table-column label="研发占比" width="90" align="right">
                <template #default="{row}">{{ row.cells[idx].empty ? '—' : (row.cells[idx].rdRatio*100).toFixed(2) + '%' }}</template>
              </el-table-column>
            </el-table-column>
          </el-table>
          <div style="font-weight:600;margin:16px 0 8px">按日考勤基线与差额说明</div>
          <el-table :data="dayNotesWithTotal" border size="small" empty-text="未录入按日考勤基线，默认按工作日历派生" :row-class-name="({row}) => row.isTotal ? 'wh-total-row' : ''">
            <el-table-column label="人员" width="150"><template #default="{row}">{{ row.isTotal ? '合计' : (personNameOf(row.personId) || '人员#' + row.personId) }}</template></el-table-column>
            <el-table-column prop="workDate" label="日期" width="120" />
            <el-table-column label="有效考勤工时(h)" width="140" align="right"><template #default="{row}">{{ fmt(row.attendanceHours) }}</template></el-table-column>
            <el-table-column prop="note" label="差额说明" min-width="260" show-overflow-tooltip />
            <el-table-column label="操作" width="100" fixed="right">
              <template #default="{row}"><el-button v-if="!row.isTotal" size="small" type="primary" :disabled="!canEdit || (monthMeta||{}).monthLocked" @click="openAttendanceNote(row)">编辑</el-button></template>
            </el-table-column>
          </el-table>
        </div>
      </el-tab-pane>

      <!-- 明细列表 -->
      <el-tab-pane v-if="pageView==='list'" label="工时审核" name="list">
        <div class="wh-audit-stats">
          <span>共 <b>{{ auditStats.total }}</b> 条记录</span>
          <span class="audited">其中已审核 <b>{{ auditStats.audited }}</b> 条</span>
          <span class="pending">未审核 <b>{{ auditStats.pending }}</b> 条</span>
        </div>
        <div class="page-toolbar">
          <el-date-picker :editable="true" v-model="query.period" type="month" value-format="YYYY-MM" placeholder="月份选择" style="width:150px" @change="onAuditPeriodChange" />
          <el-select v-model="query.institutionId" placeholder="研发机构（含下级）" clearable filterable style="width:220px" @change="onQueryInstitutionChange">
            <el-option v-for="i in instOptions" :key="i.id" :label="i.path || i.name" :value="i.id" />
          </el-select>
          <el-select v-model="query.projectId" placeholder="项目" clearable filterable style="width:220px" @change="search">
            <el-option v-for="p in (query.period ? auditProjectOptions : projectOptions)" :key="p.id" :label="p.label" :value="p.id" />
          </el-select>
          <el-select v-model="query.personId" placeholder="人员" clearable filterable style="width:210px" @change="search">
            <el-option v-for="p in (query.period ? auditPersonOptions : personOptions)" :key="p.id" :label="p.label" :value="p.id" />
          </el-select>
          <el-select v-model="query.workType" placeholder="工时类型" clearable style="width:120px" @change="search">
            <el-option label="研发" value="研发" /><el-option label="非研发" value="非研发" />
          </el-select>
          <el-button type="primary" @click="search">查询</el-button>
          <el-button v-if="canAudit" type="success" @click="auditAll(false)" style="margin-left:auto">一键审核</el-button>
          <el-button v-if="canAudit" class="wh-revoke-btn" @click="auditAll(true)">一键取消审核</el-button>
        </div>
        <el-table :data="list" border stripe v-loading="loading" empty-text="暂无工时记录" size="small" class="wh-audit-table"
                  @sort-change="onAuditSortChange" :default-sort="{ prop: query.sortBy, order: query.sortOrder==='asc'?'ascending':(query.sortOrder==='desc'?'descending':null) }">
          <el-table-column prop="workDate" label="日期" min-width="108" align="center" sortable="custom" />
          <el-table-column prop="personId" label="人员" min-width="92" align="center" show-overflow-tooltip sortable="custom"><template #default="{row}">{{ personNameOf(row.personId) || '—' }}</template></el-table-column>
          <el-table-column prop="institutionId" label="研发机构" min-width="132" align="center" show-overflow-tooltip sortable="custom"><template #default="{row}">{{ institutionNameOf(row.personId) || '—' }}</template></el-table-column>
          <el-table-column prop="workType" label="类型" min-width="92" align="center" sortable="custom"><template #default="{row}">
            <el-tag size="small" :type="row.workType==='非研发'?'info':'primary'">{{ row.workType || '研发' }}</el-tag>
            <el-tag v-if="row.isOvertime" size="small" type="warning" effect="plain" style="margin-left:3px">加班</el-tag>
          </template></el-table-column>
          <el-table-column prop="projectId" label="项目 / 非研发工作内容" min-width="140" align="center" show-overflow-tooltip sortable="custom">
            <template #default="{row}">{{ projectNameOf(row.projectId) || row.nonRdType || '—' }}</template>
          </el-table-column>
          <el-table-column prop="hours" label="工时(h)" min-width="92" align="center" sortable="custom" />
          <el-table-column prop="workContent" label="工作内容" min-width="140" align="center" show-overflow-tooltip sortable="custom" />
          <el-table-column prop="period" label="月份" min-width="92" align="center" sortable="custom" />
          <el-table-column prop="status" label="状态" min-width="92" align="center" sortable="custom">
            <template #default="{row}"><el-tag size="small" :type="row.status==='已审核'?'success':(row.status==='已驳回'?'danger':'warning')">{{ row.status }}</el-tag></template>
          </el-table-column>
          <el-table-column label="操作" min-width="190" align="center" class-name="wh-op-col">
            <template #default="{row}">
              <el-button v-if="row.status==='已审核' && canAudit" size="small" class="wh-revoke-btn" @click="revokeOne(row)">取消审核</el-button>
              <template v-else>
                <el-button size="small" type="primary" :disabled="!canEdit || row.status==='已审核'" @click="openEdit(row)">编辑</el-button>
                <el-button size="small" type="danger" :disabled="!canEdit || row.status==='已审核'" @click="remove(row)">删除</el-button>
                <el-button v-if="canAudit && row.status!=='已审核'" size="small" type="success" @click="auditOne(row)">审核</el-button>
              </template>
            </template>
          </el-table-column>
        </el-table>
        <div class="pagination-wrap">
          <el-pagination background layout="total, sizes, prev, pager, next" :total="total"
            :current-page="query.page" :page-size="query.size" :page-sizes="[10, 20, 30]"
            @size-change="(s) => { query.size = s; query.page = 1; load(); }"
            @current-change="(p) => { query.page = p; load(); }" />
        </div>
      </el-tab-pane>
    </el-tabs>
    </div>
    </div>

    <el-dialog v-model="dialogVisible" :title="form.id ? '编辑工时' : '新增工时'" width="500px">
      <el-form :model="form" label-width="90px" :disabled="!canEdit">
        <el-form-item label="工作日期"><el-date-picker :editable="true" v-model="form.workDate" type="date" value-format="YYYY-MM-DD" placeholder="选择或输入，如 2026-11-25" style="width:100%" /></el-form-item>
        <el-form-item label="人员"><el-select v-model="form.personId" clearable filterable placeholder="姓名 + 研发机构" style="width:100%"><el-option v-for="p in personOptions" :key="p.id" :label="p.label" :value="p.id" /></el-select></el-form-item>
        <el-form-item label="工时类型"><el-radio-group v-model="form.workType"><el-radio-button label="研发" /><el-radio-button label="非研发" /></el-radio-group></el-form-item>
        <el-form-item v-if="form.workType==='研发'" label="项目"><el-select v-model="form.projectId" clearable filterable placeholder="项目编号 + 项目名称" style="width:100%"><el-option v-for="p in activeProjectOptions" :key="p.id" :label="p.label" :value="p.id" /></el-select></el-form-item>
        <el-form-item v-else label="非研发工作内容"><el-select v-model="form.nonRdType" style="width:100%"><el-option v-for="t in nonRdTypes" :key="t" :label="t" :value="t" /></el-select></el-form-item>
        <el-form-item label="工时(h)"><el-input-number v-model="form.hours" :min="0" :max="24" :precision="1" controls-position="right" style="width:100%" /></el-form-item>
        <el-form-item label="工作内容"><work-content-select v-model="form.workContent" size="default" placeholder="选择或输入工作内容" /></el-form-item>
        <el-form-item v-if="formIsOt" label="加班佐证" required>
          <el-input v-model="form.evidence" type="textarea" :rows="2" placeholder="如实验记录/任务单编号/审批单号" />
        </el-form-item>
        <el-form-item v-if="formIsOt" label="加班审批">
          <el-switch v-model="form.otApproved" :active-value="1" :inactive-value="0" active-text="已审批" inactive-text="未审批" />
        </el-form-item>
        <el-form-item label="状态"><el-select v-model="form.status" style="width:100%"><el-option v-for="s in statusOptions" :key="s" :label="s" :value="s" /></el-select></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="dialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="save">确定</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="otDialog.visible" title="加班工时佐证与审批" width="560px" :close-on-click-modal="false">
      <el-alert type="warning" :closable="false" show-icon style="margin-bottom:14px"
        :title="'以下日期不是工作日历应填日，将按加班登记：' + otDialog.dates.join('、')"
        description="按证监会与税务机关核查要求，加班研发工时须真实、按日可核查，并留存审批与佐证。" />
      <el-form :model="otDialog" label-width="110px">
        <el-form-item label="佐证说明" required>
          <el-input v-model="otDialog.evidence" type="textarea" :rows="3" placeholder="如：18:00-20:00 项目A试验测试，实验记录编号 EXP-2026-001" />
        </el-form-item>
        <el-form-item label="审批人/单号" required>
          <el-input v-model="otDialog.approver" placeholder="如：研发负责人 张三 / OA-2026-001" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="otDialog.visible = false">取消</el-button>
        <el-button type="primary" @click="confirmOt">确认并保存</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="attDialog.visible" title="按日考勤基线 / 差额说明" width="520px">
      <el-form :model="attDialog" label-width="130px">
        <el-form-item label="人员"><el-select v-model="attDialog.personId" disabled filterable style="width:100%"><el-option v-for="p in personOptions" :key="p.id" :label="p.label" :value="p.id" /></el-select></el-form-item>
        <el-form-item label="日期"><el-input v-model="attDialog.workDate" disabled /></el-form-item>
        <el-form-item label="有效考勤工时(h)"><el-input-number v-model="attDialog.attendanceHours" :min="0" :max="24" :precision="1" controls-position="right" style="width:100%" /></el-form-item>
        <el-form-item label="差额说明"><el-input v-model="attDialog.note" type="textarea" :rows="3" placeholder="如：当日外出客户现场，考勤6h，其余2h请假" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="attDialog.visible = false">取消</el-button>
        <el-button type="primary" @click="saveAttendanceNote">保存</el-button>
      </template>
    </el-dialog>
  </el-card>
  `,
};

export default WorkhourPage;
