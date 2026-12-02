// 人工费分摊：薪资台账录入完成后，按已锁定工时单的研发占比分摊到项目，形成分项目/分人员结果
import { http, canModify, getRole } from '/js/api.js';

const { ref, reactive, onMounted, computed } = Vue;

const LaborAllocationPage = {
  setup() {
    const loading = ref(false);
    const allocating = ref(false);
    const allocatingAll = ref(false);
    const query = reactive({ period: '', auditStatus: '' });
    const currentYear = new Date().getFullYear();   // 未选月份时默认查询当年全部月份
    const canEdit = computed(() => canModify('expense'));
    // 审核权限：与费用归集 / 薪资台账一致，财务负责人 / 研发管理员 / 管理员可审核
    const canAudit = computed(() => ['admin', 'finance', 'rd_admin'].includes(getRole()));

    const periods = ref([]);
    // 归属月份按项目起止预筛（与费用归集单同口径）：仅研发人员、非委外项目参与，
    // 故项目集合排除委托研发，月份面板标注有项目/无项目月份
    const projectOptions = ref([]);
    const monthPanelYear = ref(new Date().getFullYear());
    const MONTH_NO = { '一月': 1, '二月': 2, '三月': 3, '四月': 4, '五月': 5, '六月': 6,
      '七月': 7, '八月': 8, '九月': 9, '十月': 10, '十一月': 11, '十二月': 12 };
    const records = ref([]);
    // 前置状态：薪资录入、工时单锁定、工时审核完成度
    const salaryPeople = ref(0);
    const readiness = ref(null);
    const ready = computed(() => !!(readiness.value && readiness.value.ready));

    // ---------- 当年工时单锁定情况（分摊准备度，与查询条件无关） ----------
    const lockRows = ref([]);
    const lockMetrics = [
      { key: 'sheetTotal', label: '工时单数' },
      { key: 'locked', label: '已锁定' },
      { key: 'unlocked', label: '未锁定' },
      { key: 'allocated', label: '已分摊' },
      { key: 'ready', label: '锁定状态' },
    ];
    const lockMonths = computed(() => lockRows.value.map((r) => r.period).sort());
    const lockMatrix = computed(() => lockMetrics.map((m) => {
      const row = { label: m.label, key: m.key };
      lockRows.value.forEach((r) => { row[r.period] = r[m.key]; });
      return row;
    }));
    // 当前所选月份的锁定情况
    const currentLock = computed(() =>
      lockRows.value.find((r) => r.period === query.period) || null);
    // 已审核的分摊记录数（已审核禁止重新分摊）
    const auditedCount = computed(() =>
      records.value.filter((r) => r.auditStatus === '已审核').length);

    const blockedReason = computed(() => {
      if (!query.period) return '请先选择月份';
      if (!salaryPeople.value) return '请先到「薪资台账」页签录入该月薪资基数';
      if (auditedCount.value) return '该月已有审核通过的分摊结果，请先取消审核后再重新分摊';
      const ls = currentLock.value;
      if (!ls || !ls.sheetTotal) return '该月没有项目工时单，请先到「工时管理」填报';
      if (!ls.ready) return '该月工时单尚未全部锁定（已锁定 ' + ls.locked + '/' + ls.sheetTotal + '），请到「工时管理」完成锁定后再分摊';
      if (!ready.value) return '该月工时填报与审核尚未全部完成';
      return '';
    });

    async function loadPeriods() {
      try {
        const p = await http.get('/api/timesheet/periods');
        periods.value = p.periods || [];
      } catch (e) { periods.value = []; }
    }

    // 非委外项目起止覆盖的月份集合（YYYY-MM），与费用归集单普通页口径一致
    async function loadProjects() {
      try {
        const data = await http.get('/api/project/list', { page: 1, size: 500 });
        projectOptions.value = (data.records || [])
          .filter((p) => (p.projectType || '') !== '委托研发')
          .map((p) => ({ startDate: p.startDate || '', endDate: p.endDate || '' }));
      } catch (e) { projectOptions.value = []; }
    }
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
    function monthOf(date) {
      return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0');
    }
    let markTimer = null;
    function disabledAllocationMonth(date) {
      const ym = monthOf(date);
      // 借 disabled-date 逐月渲染的时机给月份面板打标识（面板 teleport，事件在部分版本不触发）
      if (markTimer) clearTimeout(markTimer);
      markTimer = setTimeout(applyMonthPanelMarks, 0);
      return !projectMonthSet.value.has(ym);
    }
    function applyMonthPanelMarks() {
      const tds = document.querySelectorAll('.el-month-table td');
      if (!tds.length) return;
      tds.forEach((td) => {
        const text = (td.querySelector('.cell') || td).textContent.trim();
        const no = MONTH_NO[text];
        if (!no) return;
        const key = monthPanelYear.value + '-' + String(no).padStart(2, '0');
        const has = projectMonthSet.value.has(key);
        td.classList.toggle('ex-has-project-month', has);
        td.classList.toggle('ex-no-project-month', !has);
        td.title = has ? key + '：有研发项目（可选）' : key + '：当年无项目覆盖（不可选）';
      });
    }
    function markSoon() {
      Vue.nextTick(() => { setTimeout(applyMonthPanelMarks, 60); });
    }
    function onAllocMonthPanelChange(d) {
      if (!d) return;
      monthPanelYear.value = new Date(d).getFullYear();
      markSoon();
    }
    function onAllocMonthVisible(visible) { if (visible) markSoon(); }

    async function loadLockSummary() {
      try {
        const year = query.period ? query.period.slice(0, 4) : '';
        const data = await http.get('/api/allocation/lock-summary', year ? { year } : {});
        lockRows.value = data.rows || [];
      } catch (e) { lockRows.value = []; }
    }

    async function loadStatus() {
      if (!query.period) {
        salaryPeople.value = 0; readiness.value = null;
        return;
      }
      try {
        const [s, r] = await Promise.all([
          http.get('/api/salary/list', { period: query.period }),
          http.get('/api/timesheet/readiness', { period: query.period }),
        ]);
        salaryPeople.value = (s.records || []).filter((x) => x.isRdPerson).length;
        readiness.value = r;
      } catch (e) {
        salaryPeople.value = 0; readiness.value = null;
      }
    }

    async function load() {
      loading.value = true;
      try {
        const params = { auditStatus: query.auditStatus };
        if (query.period) params.period = query.period;
        else params.year = String(currentYear);
        const data = await http.get('/api/allocation/list', params);
        records.value = data.records || [];
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '加载分摊结果失败');
      } finally { loading.value = false; }
    }

    async function onPeriodChange() {
      await loadLockSummary(); await loadStatus(); await load();
    }

    async function allocate() {
      if (blockedReason.value) {
        ElementPlus.ElMessage.warning(blockedReason.value); return;
      }
      try {
        await ElementPlus.ElMessageBox.confirm(
          '将根据已录入薪资与已锁定工时单重算 ' + query.period + ' 的人工费分摊结果，确认执行？',
          '人工费分摊', { type: 'warning' });
      } catch (e) { return; }
      allocating.value = true;
      try {
        const res = await http.post('/api/allocation/labor', { period: query.period });
        let msg = '分摊完成：生成 ' + res.allocations + ' 条项目分摊明细';
        if (res.skipped && res.skipped.length) {
          msg += '，跳过 ' + res.skipped.length + ' 人（' +
            res.skipped.map((s) => s.person + '：' + s.reason).join('；') + '）';
        }
        ElementPlus.ElMessage.success(msg);
        await loadLockSummary(); await loadStatus(); await load();
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '分摊失败');
      } finally { allocating.value = false; }
    }

    // 一键分摊：把所有「有当月薪资台账且有锁定工时单」的月份一次性分摊完
    async function allocateAll() {
      try {
        await ElementPlus.ElMessageBox.confirm(
          '将自动扫描所有「已录入薪资 且 有锁定工时单」的月份并逐一执行分摊，已审核的月份会跳过。确认执行？',
          '一键分摊', { type: 'warning' });
      } catch (e) { return; }
      allocatingAll.value = true;
      try {
        const res = await http.post('/api/allocation/allocate-all', {});
        let msg = '一键分摊完成：' + (res.months || 0) + ' 个月，共 ' + (res.allocations || 0) + ' 条分摊明细';
        if (res.done && res.done.length) {
          msg += '（' + res.done.map((d) => d.period + ':' + d.allocations + '条').join('，') + '）';
        }
        if (res.skipped && res.skipped.length) {
          msg += '\n跳过 ' + res.skipped.length + ' 个月：' +
            res.skipped.map((s) => s.period + '（' + s.reason + '）').join('，');
        }
        ElementPlus.ElMessage({ message: msg, type: 'success', duration: 6000, showClose: true });
        await loadLockSummary(); await loadStatus(); await load();
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '一键分摊失败');
      } finally { allocatingAll.value = false; }
    }

    // ---------- 审核：单条审核 / 一键审核 / 取消审核（口径同费用归集 / 薪资台账） ----------
    async function auditOne(row) {
      try {
        await ElementPlus.ElMessageBox.confirm(
          '确认审核该条分摊记录吗？审核完成后将不能再重新分摊。', '审核确认', { type: 'warning' });
        const r = await http.post('/api/allocation/audit', { ids: [row.id] });
        ElementPlus.ElMessage.success('已审核 ' + ((r && r.count) || 0) + ' 条分摊记录');
        await load();
      } catch (e) {
        if (e !== 'cancel' && e && e.message) ElementPlus.ElMessage.error(e.message);
      }
    }
    async function auditAll() {
      try {
        const payload = { auditStatus: query.auditStatus };
        if (query.period) payload.period = query.period;
        else payload.year = String(currentYear);
        const r = await http.post('/api/allocation/audit-all', payload);
        const n = (r && r.count) || 0;
        ElementPlus.ElMessage.success(n ? ('已一键审核 ' + n + ' 条分摊记录') : '当前范围内没有待审核分摊记录');
        await load();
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
    async function submitRevoke() {
      if (!revokeReason.value.trim()) {
        ElementPlus.ElMessage.warning('请填写取消审核原因'); return;
      }
      revoking.value = true;
      try {
        const r = await http.post('/api/allocation/revoke', {
          ids: [revokeTarget.value.id], reason: revokeReason.value.trim(),
        });
        ElementPlus.ElMessage.success('已取消审核 ' + ((r && r.count) || 0) + ' 条分摊记录');
        revokeVisible.value = false;
        await load();
      } catch (e) { ElementPlus.ElMessage.error(e.message || '取消审核失败'); }
      finally { revoking.value = false; }
    }

    // 薪资四项明细分摊额（与后端 allocated_* 字段一一对应）
    const DETAIL_KEYS = ['allocatedSalary', 'allocatedSocialInsurance', 'allocatedHousingFund', 'allocatedOther'];
    const detailColumns = [
      { key: 'allocatedSalary', label: '工资薪金' },
      { key: 'allocatedSocialInsurance', label: '社保' },
      { key: 'allocatedHousingFund', label: '公积金' },
      { key: 'allocatedOther', label: '外聘人员劳务费' },
    ];
    function addDetails(target, r) {
      DETAIL_KEYS.forEach((k) => { target[k] = (target[k] || 0) + Number(r[k] || 0); });
    }
    const detailFields = () => Object.fromEntries(DETAIL_KEYS.map((k) => [k, 0]));

    // 分摊结果汇总：统一按项目展示。薪资基数按人员去重后计入，金额与四项明细按项目累加；
    // 项目研发占比 = 该项目分摊金额 ÷ 项目薪资基数合计（加权口径）。
    const byProject = computed(() => {
      const personBase = new Map();
      records.value.forEach((r) => personBase.set(r.personId + '|' + r.period, Number(r.salaryBase || 0)));
      const map = new Map();
      records.value.forEach((r) => {
        const key = r.projectId;
        if (!map.has(key)) map.set(key, { projectId: key, projectName: r.projectName || '（未指定项目）',
                                         personIds: new Set(), baseKeys: new Set(), amount: 0, ...detailFields() });
        const g = map.get(key);
        g.personIds.add(r.personId);
        g.baseKeys.add(r.personId + '|' + r.period);   // 跨月时薪资基数按「人员×月份」去重，不可只按人
        g.amount += Number(r.allocatedAmount || 0);
        addDetails(g, r);
      });
      return Array.from(map.values()).map((g) => {
        const salaryBase = Array.from(g.baseKeys).reduce((s, k) => s + (personBase.get(k) || 0), 0);
        return {
          projectId: g.projectId, projectName: g.projectName, personCount: g.personIds.size,
          // 汇总占比同样量化到百分比后 2 位（小数 4 位），避免内部精度与展示不一致
          salaryBase, ratio: salaryBase ? Math.round((g.amount / salaryBase) * 10000) / 10000 : 0,
          amount: g.amount, ...Object.fromEntries(DETAIL_KEYS.map((k) => [k, g[k] || 0])),
        };
      }).sort((a, b) => b.amount - a.amount);
    });

    // 分摊明细：按「项目 → 月份（倒序）→ 人员」排列，便于项目列与月份列合并同类项
    const sortedRecords = computed(() => [...records.value].sort((a, b) => {
      const pa = a.projectName || '', pb = b.projectName || '';
      if (pa !== pb) return pa.localeCompare(pb, 'zh-CN');
      const ma = a.period || '', mb = b.period || '';
      if (ma !== mb) return mb.localeCompare(ma);
      return (a.personName || '').localeCompare(b.personName || '', 'zh-CN');
    }));
    // 项目列合并同项目行；月份列在同一项目内合并同月份行；其余列逐行展示
    function spanMethod({ row, columnIndex }) {
      if (columnIndex > 1) return { rowspan: 1, colspan: 1 };
      const rows = sortedRecords.value;
      const i = rows.findIndex((x) => x === row);
      if (i < 0) return { rowspan: 1, colspan: 1 };
      const sameProject = (x) => (x.projectName || '') === (row.projectName || '');
      const sameMonth = (x) => sameProject(x) && (x.period || '') === (row.period || '');
      const match = columnIndex === 0 ? sameProject : sameMonth;
      if (i > 0 && match(rows[i - 1])) return { rowspan: 0, colspan: 0 };
      let n = 1;
      while (i + n < rows.length && match(rows[i + n])) n++;
      return { rowspan: n, colspan: 1 };
    }

    const totalAmount = computed(() => records.value.reduce((s, r) => s + Number(r.allocatedAmount || 0), 0));
    const detailTotals = computed(() => {
      const t = detailFields();
      records.value.forEach((r) => addDetails(t, r));
      return t;
    });
    const totalSalaryBase = computed(() => {
      const m = new Map();
      records.value.forEach((r) => m.set(r.personId + '|' + r.period, Number(r.salaryBase || 0)));
      return Array.from(m.values()).reduce((s, v) => s + v, 0);
    });

    function fmt(n) {
      if (n === undefined || n === null) return '0.00';
      return Number(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }
    // 研发占比统一显示到百分比后 2 位，与后端分摊计算精度（小数 4 位）一致
    function pct(n) { return (Number(n || 0) * 100).toFixed(2) + '%'; }

    onMounted(async () => { await Promise.all([loadPeriods(), loadProjects()]); await loadLockSummary(); await load(); });
    return {
      loading, allocating, allocatingAll, query, currentYear, canEdit, canAudit, periods, records,
      salaryPeople, readiness, ready, blockedReason,
      lockRows, lockMetrics, lockMonths, lockMatrix, currentLock, auditedCount,
      byProject, sortedRecords, spanMethod, totalAmount, totalSalaryBase, detailTotals, detailColumns,
      onPeriodChange, load, allocate, allocateAll, fmt, pct,
      disabledAllocationMonth, monthPanelYear, onAllocMonthPanelChange, onAllocMonthVisible,
      auditOne, auditAll, openRevoke, submitRevoke, revokeVisible, revokeTarget, revokeReason, revoking,
    };
  },
  template: `
  <el-card class="page-card" shadow="never">
    <template #header>
      <div class="card-header">
        <span>人工费分摊</span>
      </div>
    </template>

    <div class="summary-table-wrap" style="margin-bottom:14px">
      <div class="summary-title">年度工时单锁定情况<span class="summary-hint">（全部锁定后方可分摊；按项目工时单统计，与查询条件无关）</span></div>
      <el-table class="alloc-compact-table" :data="lockMatrix" border size="small" empty-text="当年暂无项目工时单">
        <el-table-column prop="label" label="统计项" width="110" align="center" fixed />
        <el-table-column v-for="m in lockMonths" :key="m" :label="m" min-width="78" align="center">
          <template #default="{ row }">
            <el-tag v-if="row.key === 'ready'" size="small" :type="row[m] ? 'success' : 'warning'">
              {{ row[m] ? '已锁定' : '未锁定' }}
            </el-tag>
            <b v-else-if="row.key === 'locked'" style="color:#16A34A">{{ row[m] }}</b>
            <span v-else>{{ row[m] }}</span>
          </template>
        </el-table-column>
      </el-table>
    </div>

    <el-alert type="info" :closable="false" show-icon style="margin-bottom:16px"
      title="不选择月份默认展示当年全部月份的分摊结果；执行分摊须先选择月份。先在「薪资台账」录入当月薪资基数、在「工时管理」完成工时审核并锁定全部工时单，再执行分摊。研发占比统一按百分比后 2 位计算；金额 = 薪资基数 × 该项目研发工时占比，工资薪金、社保、公积金、外聘人员劳务费四项按同一占比分别分摊，仅研发人员、非委外项目参与。" />

    <div class="page-toolbar">
      <el-date-picker :editable="false" v-model="query.period" type="month" value-format="YYYY-MM"
                      placeholder="选择或输入，如 2026-11" style="width:170px" clearable
                      :disabled-date="disabledAllocationMonth" @change="onPeriodChange"
                      @panel-change="onAllocMonthPanelChange" @visible-change="onAllocMonthVisible" />
      <el-select v-model="query.auditStatus" placeholder="审核状态" clearable style="width:130px" @change="load">
        <el-option label="待审核" value="待审核" /><el-option label="已审核" value="已审核" />
      </el-select>
      <el-button type="primary" @click="onPeriodChange">查询</el-button>
      <el-button type="primary" :loading="allocating" :disabled="!canEdit || !!blockedReason" @click="allocate">执行分摊</el-button>
      <span style="color:#475569">
        <span v-if="query.period">
          薪资已录入 <b :style="{color: salaryPeople ? '#16A34A' : '#EA580C'}">{{ salaryPeople }}</b> 人 ·
          已锁定工时单 <b :style="{color: currentLock && currentLock.ready ? '#16A34A' : '#EA580C'}">{{ currentLock ? currentLock.locked + '/' + currentLock.sheetTotal : '0/0' }}</b> ·
          工时审核 <el-tag size="small" :type="ready ? 'success' : 'warning'">{{ ready ? '已完成' : '未完成' }}</el-tag>
        </span>
        <span v-else>未选择月份 · 默认展示 {{ currentYear }} 年全部月份分摊结果</span>
      </span>
      <el-button style="margin-left:auto" :loading="allocatingAll" :disabled="!canEdit" @click="allocateAll">一键分摊</el-button>
      <el-button v-if="canAudit" class="rd-audit-all-btn" @click="auditAll">一键审核</el-button>
    </div>

    <div v-if="blockedReason && query.period" style="color:#EA580C;font-size:13px;margin-bottom:10px">{{ blockedReason }}</div>

    <div style="display:flex;align-items:center;justify-content:space-between;margin:12px 0 8px;flex-wrap:wrap;gap:8px">
      <span style="font-weight:600">分摊结果汇总（按项目）
        <span style="font-weight:400;color:#475569;margin-left:12px">薪资基数合计 ¥{{ fmt(totalSalaryBase) }} · 分摊人工费合计 <b style="color:#2E6BE6">¥{{ fmt(totalAmount) }}</b></span>
        <span style="display:block;font-weight:400;color:#64748b;margin-top:4px;font-size:12px">其中：工资薪金 ¥{{ fmt(detailTotals.allocatedSalary) }} · 社保 ¥{{ fmt(detailTotals.allocatedSocialInsurance) }} · 公积金 ¥{{ fmt(detailTotals.allocatedHousingFund) }} · 外聘人员劳务费 ¥{{ fmt(detailTotals.allocatedOther) }}</span>
      </span>
    </div>

    <el-table class="alloc-compact-table" :data="byProject" border size="small" v-loading="loading"
              empty-text="暂无分摊结果（请先录入薪资、锁定工时单并执行分摊）">
      <el-table-column prop="projectName" label="项目" min-width="160" show-overflow-tooltip />
      <el-table-column prop="personCount" label="涉及人数" width="82" align="center" />
      <el-table-column label="薪资基数合计" min-width="104" align="right"><template #default="{row}">¥ {{ fmt(row.salaryBase) }}</template></el-table-column>
      <el-table-column label="研发占比" width="80" align="right"><template #default="{row}">{{ pct(row.ratio) }}</template></el-table-column>
      <el-table-column v-for="c in detailColumns" :key="c.key" :label="c.label" min-width="92" align="right">
        <template #default="{row}">¥ {{ fmt(row[c.key]) }}</template>
      </el-table-column>
      <el-table-column label="分摊人工费" min-width="108" align="right">
        <template #default="{row}"><b style="color:#2E6BE6">¥ {{ fmt(row.amount) }}</b></template>
      </el-table-column>
    </el-table>

    <div style="font-weight:600;margin:18px 0 8px">分摊明细</div>
    <el-table class="alloc-compact-table op-cell-nowrap" :data="sortedRecords" :span-method="spanMethod" border size="small" v-loading="loading" empty-text="暂无明细">
      <el-table-column prop="projectName" label="项目" min-width="140" show-overflow-tooltip />
      <el-table-column prop="period" label="月份" width="72" align="center" />
      <el-table-column prop="personName" label="人员" width="70" />
      <el-table-column label="薪资基数" width="90" align="right"><template #default="{row}">¥ {{ fmt(row.salaryBase) }}</template></el-table-column>
      <el-table-column label="研发占比" width="68" align="right"><template #default="{row}">{{ pct(row.rdRatio) }}</template></el-table-column>
      <el-table-column v-for="c in detailColumns" :key="c.key" :label="c.label" min-width="85" align="right">
        <template #default="{row}">¥ {{ fmt(row[c.key]) }}</template>
      </el-table-column>
      <el-table-column label="分摊金额" width="95" align="right">
        <template #default="{row}"><b style="color:#2E6BE6">¥ {{ fmt(row.allocatedAmount) }}</b></template>
      </el-table-column>
      <el-table-column label="审核状态" width="82" align="center">
        <template #default="{row}">
          <el-tooltip placement="top" :disabled="!row.auditBy && !row.auditRevokeBy">
            <template #content>
              <div class="rd-audit-info">
                <div v-if="row.auditBy"><b>审核人：</b>{{ row.auditByName }}　<b>时间：</b>{{ row.auditAt }}</div>
                <div v-if="row.auditRevokeBy"><b>取消人：</b>{{ row.auditRevokeByName }}　<b>时间：</b>{{ row.auditRevokeAt }}</div>
                <div v-if="row.auditRevokeReason"><b>取消原因：</b>{{ row.auditRevokeReason }}</div>
              </div>
            </template>
            <el-tag size="small" :type="row.auditStatus === '已审核' ? 'success' : 'info'" style="cursor:pointer">
              {{ row.auditStatus || '待审核' }}
            </el-tag>
          </el-tooltip>
        </template>
      </el-table-column>
      <el-table-column label="操作" width="92" align="center" fixed="right">
        <template #default="{row}">
          <el-button v-if="canAudit && row.auditStatus !== '已审核'" size="small" class="rd-audit-btn" @click="auditOne(row)">审核</el-button>
          <el-button v-if="canAudit && row.auditStatus === '已审核'" size="small" type="warning" @click="openRevoke(row)">取消审核</el-button>
        </template>
      </el-table-column>
    </el-table>

    <!-- 取消审核：原因必填，操作人与原因留痕（与费用归集 / 薪资台账一致） -->
    <el-dialog v-model="revokeVisible" title="取消分摊审核" width="480px">
      <div style="color:#475569;font-size:13px;margin-bottom:10px">
        取消后该分摊记录恢复可重新分摊；取消原因与操作人将记入审核记录，不可省略。
      </div>
      <el-input v-model="revokeReason" type="textarea" :rows="3"
        placeholder="请填写取消审核原因（必填）" maxlength="200" show-word-limit />
      <template #footer>
        <el-button @click="revokeVisible = false">取消</el-button>
        <el-button type="warning" :loading="revoking" @click="submitRevoke">确认取消审核</el-button>
      </template>
    </el-dialog>
  </el-card>
  `,
};

export default LaborAllocationPage;
