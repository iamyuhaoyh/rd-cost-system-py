// 研发项目费用报表：集中展示各研发项目在筛选期间发生的各项费用
// 口径与研发支出辅助账一致：排除合并展示的凭证主单，金额取「其中研发金额」，
// 人工费分摊结果并入「人员人工费用」；分摊到生产经营的部分不计入本报表。
// 默认按当年度统计；项目类型与项目下拉联动；顶部展示费用审核情况。
import { http } from '/js/api.js';

const { ref, reactive, computed, onMounted } = Vue;

const ProjectExpenseReportPage = {
  setup() {
    const loading = ref(false);
    const data = ref(null);
    const activeTab = ref('project');
    const projectOptions = ref([]);
    const includeEmpty = ref(false);
    const currentYear = new Date().getFullYear();
    const query = reactive({ projectId: '', projectType: '' });

    const detailVisible = ref(false);
    const detailLoading = ref(false);
    const detailProject = ref(null);
    const detailRows = ref([]);

    const categoryOrder = computed(() => (data.value && data.value.categoryOrder) || []);
    const ratio = computed(() => (data.value && data.value.ratio) || 0.1);
    const totals = computed(() => (data.value && data.value.totals) || {});
    const auditSummary = computed(() => (data.value && data.value.auditSummary) || {
      categories: [], expected: 0, audited: 0, pending: 0, allAudited: true,
    });
    const auditRows = computed(() => auditSummary.value.categories || []);

    // 费用审核情况表：行列互换（指标为行、费用类别为列），末列为合计
    const auditCategories = computed(() => auditRows.value.map((r) => r.category || '未分类'));
    const auditTableRows = computed(() => {
      const rows = auditRows.value || [];
      function prog(audited, expected) {
        if (!expected) return 0;
        return Math.round((Number(audited || 0) / Number(expected || 0)) * 1000) / 10;
      }
      const sumBy = (key) => rows.reduce((acc, r) => acc + Number(r[key] || 0), 0);
      const totalExpected = sumBy('expected');
      const totalAudited = sumBy('audited');
      const totalPending = sumBy('pending');
      return [
        { metric: '应审核项', key: 'expected', kind: 'int',
          values: rows.map((r) => Number(r.expected || 0)), total: totalExpected },
        { metric: '已审核项', key: 'audited', kind: 'ok',
          values: rows.map((r) => Number(r.audited || 0)), total: totalAudited },
        { metric: '待审核项', key: 'pending', kind: 'pending',
          values: rows.map((r) => Number(r.pending || 0)), total: totalPending },
        { metric: '审核进度', key: 'progress', kind: 'pct',
          values: rows.map((r) => prog(r.audited, r.expected)),
          total: prog(totalAudited, totalExpected) },
      ];
    });

    // 项目类型选项按当前年度项目动态生成；与项目下拉双向联动
    const projectTypes = computed(() => {
      const set = new Set();
      (projectOptions.value || []).forEach((p) => { if (p.projectType) set.add(p.projectType); });
      return Array.from(set);
    });
    const filteredProjects = computed(() => {
      if (!query.projectType) return projectOptions.value;
      return projectOptions.value.filter((p) => p.projectType === query.projectType);
    });

    function fmt(n) {
      if (n === undefined || n === null || n === '') return '0.00';
      return Number(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }
    function fmtInt(n) {
      return Number(n || 0).toLocaleString('zh-CN');
    }
    function pct(part, whole) {
      if (!whole) return '—';
      return ((Number(part || 0) / Number(whole)) * 100).toFixed(2) + '%';
    }
    function dateRange(row) {
      if (!row || (!row.startDate && !row.endDate)) return '—';
      return (row.startDate || '—') + ' ~ ' + (row.endDate || '—');
    }

    // 项目筛选下拉：优先用报表返回的当年度项目，避免额外请求
    function syncProjectOptions() {
      const all = (data.value && data.value.allProjects) || [];
      projectOptions.value = all.map((p) => ({
        id: p.id,
        name: p.projectCode ? (p.projectCode + ' ' + p.projectName) : p.projectName,
        projectType: p.projectType || '',
        startDate: p.startDate || '',
        endDate: p.endDate || '',
      }));
    }

    function params(detail) {
      const p = { year: currentYear };
      if (query.projectType) p.projectType = query.projectType;
      if (query.projectId) p.projectId = query.projectId;
      if (detail) p.detail = 1;
      return p;
    }

    async function load() {
      loading.value = true;
      try {
        data.value = await http.get('/api/reports/project-expense', params(false));
        syncProjectOptions();
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '加载失败');
        data.value = null;
      } finally {
        loading.value = false;
      }
    }

    // 选项目类型：若当前项目不属于该类型则清空项目，再按类型查询
    function onTypeChange() {
      if (query.projectId) {
        const hit = projectOptions.value.find((p) => p.id === query.projectId);
        if (!hit || (query.projectType && hit.projectType !== query.projectType)) {
          query.projectId = '';
        }
      }
      load();
    }

    // 选项目：自动带出项目类型，保持两个下拉一致
    function onProjectChange() {
      if (query.projectId) {
        const hit = projectOptions.value.find((p) => p.id === query.projectId);
        if (hit && hit.projectType && hit.projectType !== query.projectType) {
          query.projectType = hit.projectType;
        }
      }
      load();
    }

    function reset() {
      query.projectId = '';
      query.projectType = '';
      load();
    }

    // ---------- 按项目：项目 × 费用类别矩阵 ----------
    const projectRows = computed(() => {
      const d = data.value;
      if (!d) return [];
      const cats = d.categoryOrder || [];
      let rows = (d.projects || []).map((g) => buildRow(g, cats));
      if (includeEmpty.value) {
        const has = new Set(rows.map((r) => r.projectId));
        for (const p of (d.allProjects || [])) {
          if (has.has(p.id)) continue;
          rows.push(buildRow({
            projectId: p.id, projectName: p.projectName, projectCode: p.projectCode,
            projectType: p.projectType, startDate: p.startDate, endDate: p.endDate,
            rdForm: '—', categories: {}, months: {}, totalAmount: 0, totalDeductible: 0,
            recordCount: 0, otherCap: 0, otherAmount: 0, otherOver: false,
          }, cats));
        }
        rows.sort((a, b) => String(a.projectName).localeCompare(String(b.projectName), 'zh-CN'));
      }
      return rows;
    });

    function buildRow(g, cats) {
      const row = {
        projectId: g.projectId, projectName: g.projectName, projectCode: g.projectCode || '',
        projectType: g.projectType || '', startDate: g.startDate || '', endDate: g.endDate || '',
        rdForm: g.rdForm || '—', recordCount: g.recordCount || 0,
        totalAmount: g.totalAmount || 0, totalDeductible: g.totalDeductible || 0,
        materialCost: g.materialCost || 0, specialIncome: g.specialIncome || 0,
        disposalIncome: g.disposalIncome || 0, disposalCost: g.disposalCost || 0,
        disposalCount: g.disposalCount || 0,
        netAmount: g.netAmount || 0, deductibleBase: g.deductibleBase || 0,
        otherCap: g.otherCap || 0, otherAmount: g.otherAmount || 0,
        otherOver: !!g.otherOver, editable: true,
      };
      cats.forEach((c, i) => {
        const v = (g.categories || {})[c] || {};
        row['c' + i] = Number(v.amount || 0);
        row['d' + i] = Number(v.deductible || 0);
      });
      return row;
    }

    function sumRow({ columns, data: rows }) {
      const sums = [];
      columns.forEach((col, i) => {
        const prop = col.property;
        if (i === 0) { sums[i] = '合计（' + rows.length + ' 个项目）'; return; }
        if (prop === 'projectName' || prop === 'projectType' || prop === 'startDate' ||
            prop === 'endDate' || prop === 'rdForm' || prop === 'projectCode') {
          sums[i] = ''; return;
        }
        if (prop === 'recordCount') {
          sums[i] = fmtInt(rows.reduce((s, r) => s + Number(r.recordCount || 0), 0)) + ' 笔';
          return;
        }
        if (!prop) { sums[i] = ''; return; }
        sums[i] = fmt(rows.reduce((s, r) => s + Number(r[prop] || 0), 0));
      });
      return sums;
    }

    // ---------- 按月：月份 × 费用类别 ----------
    const monthRows = computed(() => {
      const d = data.value;
      if (!d) return [];
      const cats = d.categoryOrder || [];
      return (d.monthly || []).map((m) => {
        const row = {
          month: m.month, recordCount: m.recordCount || 0,
          totalAmount: m.totalAmount || 0, totalDeductible: m.totalDeductible || 0,
          materialCost: m.materialCost || 0, specialIncome: m.specialIncome || 0,
          netAmount: m.netAmount || 0, deductibleBase: m.deductibleBase || 0,
        };
        cats.forEach((c, i) => {
          const v = (m.categories || {})[c] || {};
          row['c' + i] = Number(v.amount || 0);
        });
        return row;
      });
    });

    function sumMonthRow({ columns, data: rows }) {
      const sums = [];
      columns.forEach((col, i) => {
        const prop = col.property;
        if (i === 0) { sums[i] = '合计'; return; }
        if (prop === 'recordCount') {
          sums[i] = fmtInt(rows.reduce((s, r) => s + Number(r.recordCount || 0), 0)) + ' 笔';
          return;
        }
        if (!prop) { sums[i] = ''; return; }
        sums[i] = fmt(rows.reduce((s, r) => s + Number(r[prop] || 0), 0));
      });
      return sums;
    }

    // ---------- 项目明细 ----------
    async function showDetail(row) {
      detailProject.value = row;
      detailRows.value = [];
      detailVisible.value = true;
      detailLoading.value = true;
      try {
        const p = params(true);
        p.projectId = row.projectId;
        const d = await http.get('/api/reports/project-expense', p);
        const hit = (d.projects || []).find((g) => g.projectId === row.projectId);
        detailRows.value = ((hit && hit.records) || []).slice()
          .sort((a, b) => String(a.expenseDate).localeCompare(String(b.expenseDate)));
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '加载明细失败');
      } finally {
        detailLoading.value = false;
      }
    }

    // ---------- 导出 ----------
    function filterText() {
      const parts = [];
      parts.push('年度：' + currentYear + ' 年');
      if (query.projectType) parts.push('项目类型：' + query.projectType);
      const p = projectOptions.value.find((x) => x.id === query.projectId);
      parts.push('项目：' + (p ? p.name : '全部项目'));
      return parts.join('　');
    }

    function exportExcel() {
      if (!data.value || !projectRows.value.length) {
        ElementPlus.ElMessage.warning('当前筛选条件下暂无可导出的数据'); return;
      }
      const cats = categoryOrder.value;
      const a = auditSummary.value;
      let html = '<html xmlns:x="urn:schemas-microsoft-com:office:excel"><head><meta charset="utf-8"></head><body>';
      html += '<h3>研发项目费用报表</h3><p>' + filterText() + '　导出时间：' +
        new Date().toLocaleString('zh-CN') + '</p>';
      html += '<p>费用审核情况：应审核 ' + fmtInt(a.expected) + ' 项，已审核 ' + fmtInt(a.audited) +
        ' 项，待审核 ' + fmtInt(a.pending) + ' 项。' +
        (a.pending ? '（应该先完成审核，再进行费用统计操作）' : '（已全部审核）') + '</p>';
      // 审核情况明细：与页面一致，指标为行、费用类别为列
      if (auditCategories.value.length) {
        html += '<table border="1" cellspacing="0" cellpadding="4">';
        html += '<tr style="background:#EAF0FD"><th>指标</th>' +
          auditCategories.value.map((c) => '<th>' + c + '</th>').join('') + '<th>合计</th></tr>';
        for (const r of auditTableRows.value) {
          const cellText = (v) => (r.kind === 'pct' ? Number(v || 0).toFixed(1) + '%' : fmtInt(v));
          html += '<tr><td>' + r.metric + '</td>' +
            r.values.map((v) => '<td>' + cellText(v) + '</td>').join('') +
            '<td><b>' + cellText(r.total) + '</b></td></tr>';
        }
        html += '</table><br>';
      }
      html += '<table border="1" cellspacing="0" cellpadding="4">';
      html += '<tr style="background:#EAF0FD"><th>项目编号</th><th>项目名称</th><th>项目类型</th>' +
        '<th>项目起止日期</th><th>研发形式</th>' +
        cats.map((c) => '<th>' + c + '(元)</th>').join('') +
        '<th>费用合计(元)</th><th>可加计扣除(元)</th><th>应冲减材料费(元)</th><th>特殊收入扣减(元)</th>' +
        '<th>可加计扣除基数(元)</th><th>笔数</th></tr>';
      for (const r of projectRows.value) {
        html += '<tr><td>' + (r.projectCode || '') + '</td><td>' + r.projectName + '</td>' +
          '<td>' + (r.projectType || '') + '</td><td>' + dateRange(r) + '</td>' +
          '<td>' + r.rdForm + '</td>' +
          cats.map((c, i) => '<td>' + fmt(r['c' + i]) + '</td>').join('') +
          '<td>' + fmt(r.totalAmount) + '</td><td>' + fmt(r.totalDeductible) + '</td>' +
          '<td>' + fmt(r.materialCost) + '</td><td>' + fmt(r.specialIncome) + '</td>' +
          '<td>' + fmt(r.deductibleBase) + '</td><td>' + r.recordCount + '</td></tr>';
      }
      const t = totals.value;
      html += '<tr style="background:#F5F8FF"><td colspan="5"><b>合计</b></td>' +
        cats.map((c) => '<td><b>' + fmt((t.categories || {})[c] ? t.categories[c].amount : 0) + '</b></td>').join('') +
        '<td><b>' + fmt(t.totalAmount) + '</b></td><td><b>' + fmt(t.totalDeductible) + '</b></td>' +
        '<td><b>' + fmt(t.materialCost) + '</b></td><td><b>' + fmt(t.specialIncome) + '</b></td>' +
        '<td><b>' + fmt(t.deductibleBase) + '</b></td><td>' + (t.recordCount || 0) + '</td></tr>';
      html += '</table>';
      html += '<p>其他费用限额（' + (ratio.value * 100).toFixed(0) + '%/(1-' + (ratio.value * 100).toFixed(0) +
        '%)）：' + fmt(t.otherCap) + ' 元；其他费用实际发生：' + fmt(t.otherAmount) + ' 元' +
        (t.otherOver ? '（超出限额，超出部分不得加计扣除）' : '') + '</p>';
      if (t.materialCost || t.specialIncome) {
        html += '<p>研发产品处置冲减：应冲减材料费 ' + fmt(t.materialCost) + ' 元（不得加计扣除）；' +
          '特殊收入 ' + fmt(t.specialIncome) + ' 元（从研发费用中扣减）。' +
          '处置收入合计 ' + fmt(t.disposalIncome) + ' 元，处置成本合计 ' + fmt(t.disposalCost) + ' 元。</p>';
      }

      if ((data.value.monthly || []).length > 1) {
        html += '<h4>按归属月份分布</h4><table border="1" cellspacing="0" cellpadding="4">';
        html += '<tr style="background:#EAF0FD"><th>归属月份</th>' +
          cats.map((c) => '<th>' + c + '(元)</th>').join('') + '<th>合计(元)</th><th>笔数</th></tr>';
        for (const m of monthRows.value) {
          html += '<tr><td>' + m.month + '</td>' +
            cats.map((c, i) => '<td>' + fmt(m['c' + i]) + '</td>').join('') +
            '<td>' + fmt(m.totalAmount) + '</td><td>' + m.recordCount + '</td></tr>';
        }
        html += '</table>';
      }
      html += '</body></html>';
      const blob = new Blob(['\ufeff' + html], { type: 'application/vnd.ms-excel;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = '研发项目费用报表_' + currentYear + '年.xls';
      document.body.appendChild(link); link.click(); document.body.removeChild(link);
      URL.revokeObjectURL(url);
      ElementPlus.ElMessage.success('报表已导出');
    }

    onMounted(load);

    return {
      loading, data, activeTab, query, projectOptions, includeEmpty, currentYear,
      categoryOrder, ratio, totals, auditSummary, auditRows, auditCategories, auditTableRows,
      projectTypes, filteredProjects,
      projectRows, monthRows,
      detailVisible, detailLoading, detailProject, detailRows,
      load, reset, onTypeChange, onProjectChange,
      fmt, fmtInt, pct, dateRange, sumRow, sumMonthRow, showDetail,
      exportExcel, filterText,
    };
  },
  template: `
  <el-card class="page-card" shadow="never">
    <template #header>
      <div class="card-header">
        <span>研发项目费用报表</span>
        <div>
          <el-button @click="reset">重置</el-button>
          <el-button type="primary" @click="exportExcel">导出报表</el-button>
        </div>
      </div>
    </template>

    <div v-loading="loading">
      <!-- 固定统计卡片：页面最上面 -->
      <div class="stat-grid">
        <div class="stat-card">
          <div class="stat-label">研发项目数</div>
          <div class="stat-value">{{ fmtInt(totals.projectCount || 0) }}</div>
          <div class="stat-label" style="margin-top:6px;margin-bottom:0">
            费用笔数 {{ fmtInt(totals.recordCount || 0) }} 笔
          </div>
        </div>
        <div class="stat-card">
          <div class="stat-label">研发费用合计（元）</div>
          <div class="stat-value">{{ fmt(totals.totalAmount) }}</div>
          <div class="stat-label" style="margin-top:6px;margin-bottom:0">按「其中研发金额」归集</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">可加计扣除基数（扣除后，元）</div>
          <div class="stat-value">{{ fmt(totals.deductibleBase) }}</div>
          <div class="stat-label" style="margin-top:6px;margin-bottom:0">
            归集口径 {{ fmt(totals.totalDeductible) }}
          </div>
        </div>
        <div class="stat-card">
          <div class="stat-label">处置冲减合计（元）</div>
          <div class="stat-value warn">{{ fmt((totals.materialCost || 0) + (totals.specialIncome || 0)) }}</div>
          <div class="stat-label" style="margin-top:6px;margin-bottom:0">
            材料费 {{ fmt(totals.materialCost) }} ｜ 特殊收入 {{ fmt(totals.specialIncome) }}
          </div>
        </div>
        <div class="stat-card">
          <div class="stat-label">其他费用（元）</div>
          <div class="stat-value" :class="{ danger: totals.otherOver }">{{ fmt(totals.otherAmount) }}</div>
          <div class="stat-label" style="margin-top:6px;margin-bottom:0">
            限额 {{ fmt(totals.otherCap) }} 元
            <el-tag v-if="totals.otherOver" size="small" type="danger" style="margin-left:4px">超限</el-tag>
          </div>
        </div>
      </div>

      <!-- 费用审核情况：位于查询条上方，提示先审核再统计 -->
      <div style="border:1px solid var(--el-border-color-lighter);border-radius:8px;
                  padding:12px 14px;margin-bottom:14px;background:#fff">
        <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:10px">
          <span style="font-weight:600;font-size:14px">费用审核情况</span>
          <span style="font-size:13px;color:var(--rd-muted)">
            应审核 {{ fmtInt(auditSummary.expected) }} 项 ｜ 已审核 {{ fmtInt(auditSummary.audited) }} 项 ｜
            待审核
            <b :style="auditSummary.pending ? 'color:var(--el-color-warning)' : ''">
              {{ fmtInt(auditSummary.pending) }}
            </b>
            项
          </span>
        </div>
        <el-table :data="auditTableRows" border size="small" empty-text="当前筛选条件下暂无费用数据">
          <el-table-column prop="metric" label="指标" width="110" align="center" fixed />
          <el-table-column v-for="(c, i) in auditCategories" :key="c" :label="c"
                           min-width="104" align="right">
            <template #default="{row}">
              <span v-if="row.kind === 'pct'"
                    :style="row.values[i] >= 100 ? 'color:var(--el-color-success)' : 'color:var(--el-color-warning)'">
                {{ Number(row.values[i] || 0).toFixed(1) }}%
              </span>
              <span v-else-if="row.kind === 'ok'" style="color:var(--el-color-success)">
                {{ fmtInt(row.values[i]) }}
              </span>
              <span v-else-if="row.kind === 'pending'"
                    :style="row.values[i] ? 'color:var(--el-color-warning);font-weight:600' : 'color:var(--rd-muted)'">
                {{ fmtInt(row.values[i]) }}
              </span>
              <span v-else>{{ fmtInt(row.values[i]) }}</span>
            </template>
          </el-table-column>
          <el-table-column label="合计" width="110" align="right" fixed="right">
            <template #default="{row}">
              <span v-if="row.kind === 'pct'"
                    :style="row.total >= 100 ? 'color:var(--el-color-success);font-weight:600' : 'color:var(--el-color-warning);font-weight:600'">
                {{ Number(row.total || 0).toFixed(1) }}%
              </span>
              <span v-else-if="row.kind === 'pending'"
                    :style="row.total ? 'color:var(--el-color-warning);font-weight:600' : 'color:var(--rd-muted)'">
                {{ fmtInt(row.total) }}
              </span>
              <span v-else-if="row.kind === 'ok'" style="color:var(--el-color-success);font-weight:600">
                {{ fmtInt(row.total) }}
              </span>
              <span v-else style="font-weight:600">{{ fmtInt(row.total) }}</span>
            </template>
          </el-table-column>
        </el-table>
        <el-alert style="margin-top:10px" :closable="false" show-icon
          :type="auditSummary.pending ? 'warning' : 'success'"
          :title="auditSummary.pending ? '应该先完成审核，再进行费用统计操作' : '当期费用已全部审核，可以进行费用统计操作'"
          :description="auditSummary.pending ? ('当前还有 ' + fmtInt(auditSummary.pending) + ' 项费用待审核，统计结果包含未审核数据。') : ''" />
      </div>

      <!-- 查询条：位于统计卡片与审核情况下方 -->
      <div class="page-toolbar">
        <el-select v-model="query.projectType" placeholder="全部项目类型" clearable
                   style="width:160px" @change="onTypeChange">
          <el-option v-for="t in projectTypes" :key="t" :label="t" :value="t" />
        </el-select>
        <el-select v-model="query.projectId" placeholder="全部项目" clearable filterable
                   style="width:280px" @change="onProjectChange">
          <el-option v-for="p in filteredProjects" :key="p.id" :label="p.name" :value="p.id" />
        </el-select>
        <el-button type="primary" @click="load">查询</el-button>
        <el-checkbox v-model="includeEmpty" style="margin-left:4px">显示无费用项目</el-checkbox>
        <span style="margin-left:auto;font-size:13px;color:var(--rd-muted)">
          统计年度：{{ currentYear }} 年
        </span>
      </div>

      <el-alert type="info" :closable="false" show-icon style="margin-bottom:14px"
        title="集中展示各研发项目在筛选期间发生的各项费用，口径与研发支出辅助账一致：费用金额取归集单「其中研发金额」，分摊到生产经营的部分不计入本报表；人工费分摊结果计入「人员人工费用」。默认统计当年度全部项目。" />

      <el-empty v-if="!data || !projectRows.length" description="当前筛选条件下暂无费用数据" />

      <el-tabs v-else v-model="activeTab" type="border-card">
        <el-tab-pane label="按项目汇总" name="project">
          <el-table :data="projectRows" border stripe size="small" show-summary
                    :summary-method="sumRow" empty-text="暂无数据" style="width:100%">
            <el-table-column label="项目编号" prop="projectCode" width="130" fixed>
              <template #default="{row}">{{ row.projectCode || '—' }}</template>
            </el-table-column>
            <el-table-column label="项目名称" prop="projectName" min-width="200" fixed show-overflow-tooltip>
              <template #default="{row}">
                <span style="font-weight:500">{{ row.projectName }}</span>
              </template>
            </el-table-column>
            <el-table-column label="项目类型" prop="projectType" width="110">
              <template #default="{row}">
                <el-tag v-if="row.projectType" size="small" type="info" effect="plain">
                  {{ row.projectType }}
                </el-tag>
                <span v-else style="color:var(--rd-muted)">—</span>
              </template>
            </el-table-column>
            <el-table-column label="项目起止日期" prop="startDate" width="200">
              <template #default="{row}">
                <span v-if="row.startDate || row.endDate" style="white-space:nowrap">
                  {{ row.startDate || '—' }} ~ {{ row.endDate || '—' }}
                </span>
                <span v-else style="color:var(--rd-muted)">—</span>
              </template>
            </el-table-column>
            <el-table-column v-for="(c, i) in categoryOrder" :key="c" :label="c" :prop="'c'+i"
                             width="132" align="right">
              <template #default="{row}">
                <span :style="Number(row['c'+i]) ? '' : 'color:var(--rd-muted)'">{{ fmt(row['c'+i]) }}</span>
              </template>
            </el-table-column>
            <el-table-column label="费用合计" prop="totalAmount" width="136" align="right">
              <template #default="{row}"><b>{{ fmt(row.totalAmount) }}</b></template>
            </el-table-column>
            <el-table-column label="可加计扣除" prop="totalDeductible" width="130" align="right">
              <template #default="{row}">
                <span style="color:var(--el-color-success)">{{ fmt(row.totalDeductible) }}</span>
              </template>
            </el-table-column>
            <el-table-column label="应冲减材料费" prop="materialCost" width="126" align="right">
              <template #default="{row}">
                <el-tooltip v-if="row.materialCost" placement="top"
                  content="研发成果对外销售，对应的直接投入材料费不得加计扣除">
                  <span style="color:var(--el-color-warning);font-weight:600">{{ fmt(row.materialCost) }}</span>
                </el-tooltip>
                <span v-else style="color:var(--rd-muted)">—</span>
              </template>
            </el-table-column>
            <el-table-column label="特殊收入扣减" prop="specialIncome" width="130" align="right">
              <template #default="{row}">
                <el-tooltip v-if="row.specialIncome" placement="top"
                  content="下脚料、残次品、中间试制品等特殊收入，从研发费用中扣减">
                  <span style="color:var(--el-color-warning);font-weight:600">{{ fmt(row.specialIncome) }}</span>
                </el-tooltip>
                <span v-else style="color:var(--rd-muted)">—</span>
              </template>
            </el-table-column>
            <el-table-column label="可加计扣除基数" prop="deductibleBase" width="140" align="right">
              <template #default="{row}">
                <b style="color:var(--el-color-success)">{{ fmt(row.deductibleBase) }}</b>
              </template>
            </el-table-column>
            <el-table-column label="笔数" prop="recordCount" width="80" align="right">
              <template #default="{row}">{{ fmtInt(row.recordCount) }}</template>
            </el-table-column>
            <el-table-column label="操作" width="90" align="center" fixed="right">
              <template #default="{row}">
                <el-button link type="primary" size="small" :disabled="!row.recordCount"
                           @click="showDetail(row)">明细</el-button>
              </template>
            </el-table-column>
          </el-table>

          <div v-if="totals.otherOver" style="margin-top:10px">
            <el-alert type="warning" :closable="false" show-icon
              :title="'其他费用合计 ' + fmt(totals.otherAmount) + ' 元已超过限额 ' + fmt(totals.otherCap) + ' 元（五项费用 × ' + (ratio*100).toFixed(0) + '%/(1-' + (ratio*100).toFixed(0) + '%)），超出部分不得加计扣除，请核对分摊与归集口径'" />
          </div>
          <div v-if="(totals.materialCost || 0) + (totals.specialIncome || 0) > 0" style="margin-top:10px">
            <el-alert type="info" :closable="false" show-icon
              :title="'已按研发产品处置冲减：应冲减材料费 ' + fmt(totals.materialCost) + ' 元（不得加计扣除）、特殊收入 ' + fmt(totals.specialIncome) + ' 元（从研发费用中扣减），扣除后可加计扣除基数为 ' + fmt(totals.deductibleBase) + ' 元'" />
          </div>
        </el-tab-pane>

        <el-tab-pane label="按归属月份" name="month">
          <el-table :data="monthRows" border stripe size="small" show-summary
                    :summary-method="sumMonthRow" empty-text="暂无数据" style="width:100%">
            <el-table-column label="归属月份" prop="month" width="120" fixed />
            <el-table-column v-for="(c, i) in categoryOrder" :key="c" :label="c" :prop="'c'+i"
                             min-width="120" align="right">
              <template #default="{row}">
                <span :style="Number(row['c'+i]) ? '' : 'color:var(--rd-muted)'">{{ fmt(row['c'+i]) }}</span>
              </template>
            </el-table-column>
            <el-table-column label="合计" prop="totalAmount" width="140" align="right">
              <template #default="{row}"><b>{{ fmt(row.totalAmount) }}</b></template>
            </el-table-column>
            <el-table-column label="可加计扣除" prop="totalDeductible" width="130" align="right">
              <template #default="{row}">
                <span style="color:var(--el-color-success)">{{ fmt(row.totalDeductible) }}</span>
              </template>
            </el-table-column>
            <el-table-column label="冲减材料费" prop="materialCost" width="120" align="right">
              <template #default="{row}">
                <span :style="row.materialCost ? 'color:var(--el-color-warning)' : 'color:var(--rd-muted)'">
                  {{ row.materialCost ? fmt(row.materialCost) : '—' }}
                </span>
              </template>
            </el-table-column>
            <el-table-column label="特殊收入" prop="specialIncome" width="120" align="right">
              <template #default="{row}">
                <span :style="row.specialIncome ? 'color:var(--el-color-warning)' : 'color:var(--rd-muted)'">
                  {{ row.specialIncome ? fmt(row.specialIncome) : '—' }}
                </span>
              </template>
            </el-table-column>
            <el-table-column label="可加计扣除基数" prop="deductibleBase" width="140" align="right">
              <template #default="{row}">
                <b style="color:var(--el-color-success)">{{ fmt(row.deductibleBase) }}</b>
              </template>
            </el-table-column>
            <el-table-column label="笔数" prop="recordCount" width="80" align="right">
              <template #default="{row}">{{ fmtInt(row.recordCount) }}</template>
            </el-table-column>
          </el-table>
        </el-tab-pane>
      </el-tabs>
    </div>

    <el-drawer v-model="detailVisible" size="72%" :title="'项目费用明细'">
      <div v-if="detailProject" style="margin-bottom:12px;font-size:13px">
        <b>{{ detailProject.projectName }}</b>
        <el-tag size="small" type="info" effect="plain" style="margin-left:8px">
          {{ detailProject.projectType || detailProject.rdForm }}
        </el-tag>
        <span v-if="detailProject.projectCode" style="margin-left:8px;color:var(--rd-muted)">
          {{ detailProject.projectCode }}
        </span>
        <span v-if="detailProject.startDate || detailProject.endDate"
              style="margin-left:8px;color:var(--rd-muted)">
          {{ dateRange(detailProject) }}
        </span>
        <span style="margin-left:12px;color:var(--rd-muted)">{{ filterText() }}</span>
      </div>
      <el-table :data="detailRows" border size="small" v-loading="detailLoading" empty-text="暂无明细">
        <el-table-column label="归属月份" prop="expenseDate" width="100" fixed />
        <el-table-column label="费用类别" prop="expenseType" width="120" />
        <el-table-column label="明细子类" width="120">
          <template #default="{row}">{{ row.expenseSubType || '—' }}</template>
        </el-table-column>
        <el-table-column label="单据编号" width="140">
          <template #default="{row}">{{ row.billNo || '—' }}</template>
        </el-table-column>
        <el-table-column label="记账凭证号" width="140">
          <template #default="{row}">{{ row.voucherNo || '—' }}</template>
        </el-table-column>
        <el-table-column label="凭证摘要" prop="voucherSummary" min-width="180" show-overflow-tooltip>
          <template #default="{row}">{{ row.voucherSummary || row.description || '—' }}</template>
        </el-table-column>
        <el-table-column label="来源" width="100">
          <template #default="{row}">
            <el-tag size="small" :type="row.source === '自动分摊' ? 'warning' : (row.source === '人工费分摊' ? 'success' : 'info')"
                    effect="plain">{{ row.source }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="审核状态" width="100">
          <template #default="{row}">
            <el-tag size="small" :type="row.auditStatus === '已审核' ? 'success' : 'info'" effect="plain">
              {{ row.auditStatus || '待审核' }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column label="研发金额" width="120" align="right">
          <template #default="{row}">{{ fmt(row.amount) }}</template>
        </el-table-column>
        <el-table-column label="可加计扣除" width="120" align="right">
          <template #default="{row}">
            <span style="color:var(--el-color-success)">{{ fmt(row.deductibleAmount) }}</span>
          </template>
        </el-table-column>
      </el-table>
      <div v-if="detailRows.length" style="margin-top:10px;text-align:right;font-size:13px">
        合计 <b>{{ fmt(detailRows.reduce((s,r) => s + Number(r.amount||0), 0)) }}</b> 元 ｜
        可加计扣除 <b style="color:var(--el-color-success)">{{ fmt(detailRows.reduce((s,r) => s + Number(r.deductibleAmount||0), 0)) }}</b> 元
      </div>
    </el-drawer>
  </el-card>
  `,
};

export default ProjectExpenseReportPage;
