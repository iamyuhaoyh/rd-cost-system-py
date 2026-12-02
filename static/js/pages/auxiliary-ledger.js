// 研发支出辅助账：按「年度 → 版式 → 分项目明细 → 汇总账 → 加计扣除明细表」五步生成。
// 报表格式全部取自系统参数配置中的辅助账模板，生成结果按年度+版式落库留档。
import { http } from '/js/api.js';

const { ref, computed, onMounted } = Vue;

const STEPS = [
  { key: 'year', label: '选择年度', desc: '确定辅助账所属年度' },
  { key: 'version', label: '选择版式', desc: '2015版 / 2021版' },
  { key: 'detail', label: '分项目辅助账', desc: '按项目生成明细账' },
  { key: 'summary', label: '研发费用汇总账', desc: '按官方勾稽汇总' },
  { key: 'a107012', label: '加计扣除明细表', desc: 'A107012（2025版）' },
];
const STAGE_NAMES = { detail: '分项目辅助账', summary: '研发费用汇总账', a107012: '加计扣除明细表' };

const AuxiliaryLedgerPage = {
  setup() {
    const step = ref(0);
    const year = ref(String(new Date().getFullYear()));
    const version = ref('2021');
    const overview = ref(null);
    const document = ref(null);
    const loading = ref(false);
    const generating = ref(false);
    const manualValues = ref({});
    const projectKeyword = ref('');

    const currentStage = computed(() => {
      if (step.value === 2) return 'detail';
      if (step.value === 3) return 'summary';
      if (step.value === 4) return 'a107012';
      return '';
    });
    const docStatus = computed(() => {
      const docs = (overview.value && overview.value.documents) || {};
      return docs[version.value + ':' + currentStage.value] || null;
    });
    const totals = computed(() => (overview.value && overview.value.totals) || {});
    const audit = computed(() => (overview.value && overview.value.audit) || {});
    const years = computed(() => (overview.value && overview.value.years) || [Number(year.value)]);
    const templates = computed(() => (overview.value && overview.value.templates) || []);
    const detailBlocks = computed(() => {
      const blocks = (document.value && document.value.blocks) || [];
      const k = projectKeyword.value.trim();
      const filtered = !k ? blocks : blocks.filter(
        (b) => (b.projectName || '').includes(k) || (b.projectCode || '').includes(k));
      // 合计行作为数据最后一行渲染，避免 el-table append 插槽在部分版本不生效
      return filtered.map((b) => Object.assign({}, b, {
        displayRows: (b.rows || []).concat([Object.assign({}, b.totalRow, { __total: true })]),
      }));
    });
    const summaryRows = computed(() => (document.value && document.value.rows) || []);
    // 模板列 → 多级表头节点：连续同 group 的列合并为一个大类表头（如「一、人员人工费用」）
    const columnNodes = computed(() => buildColumnTree(document.value && document.value.columns));

    function buildColumnTree(cols) {
      const nodes = [];
      (cols || []).forEach((c) => {
        const g = c.group || '';
        if (!g) {
          nodes.push({ key: 'c-' + c.key, label: c.label, col: c, children: null });
          return;
        }
        const last = nodes[nodes.length - 1];
        if (last && last.group === g) { last.children.push(c); return; }
        nodes.push({ key: 'g-' + g + '-' + c.key, label: g, group: g, children: [c] });
      });
      return nodes;
    }

    function fmt(n) {
      if (n === undefined || n === null || n === '') return '0.00';
      return Number(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }
    function fmtInt(n) {
      if (n === undefined || n === null || n === '') return '0';
      return Number(n).toLocaleString('zh-CN', { maximumFractionDigits: 0 });
    }
    function fmtPercent(n) {
      return (Number(n || 0) * 100).toFixed(2) + '%';
    }
    function colText(row, col) {
      if (!row) return '';
      const v = row[col.key];
      if (col.type === 'money') return (v === '' || v === null || v === undefined) ? '' : fmt(v);
      if (col.type === 'int') return (v === '' || v === null || v === undefined) ? '' : fmtInt(v);
      if (col.type === 'percent') return (v === '' || v === null || v === undefined) ? '' : fmtPercent(v);
      return v === null || v === undefined ? '' : String(v);
    }
    function cellText(row) {
      if (!row) return '';
      if (row.format === 'text') return row.text || '';
      if (row.format === 'percent') return fmtPercent(row.value);
      if (row.format === 'int') return fmtInt(row.value);
      return fmt(row.value);
    }
    function stepTag(key, ver) {
      const docs = (overview.value && overview.value.documents) || {};
      return docs[(ver || version.value) + ':' + key] || null;
    }
    function totalRowClass({ row }) {
      return row && row.__total ? 'ledger-total-row' : '';
    }
    // 导出用多级表头：大类一行（合并单元格）+ 小类一行，与页面分组一致
    function exportHead(cols) {
      const arr = cols || [];
      let r1 = '', r2 = '', i = 0;
      while (i < arr.length) {
        const g = arr[i].group || '';
        if (!g) { r1 += '<th rowspan="2">' + esc(arr[i].label) + '</th>'; i += 1; continue; }
        let j = i;
        while (j < arr.length && (arr[j].group || '') === g) j += 1;
        r1 += '<th colspan="' + (j - i) + '">' + esc(g) + '</th>';
        for (let k = i; k < j; k += 1) r2 += '<th>' + esc(arr[k].label) + '</th>';
        i = j;
      }
      return '<tr style="background:#EAF0FD">' + r1 + '</tr>' +
        '<tr style="background:#EAF0FD">' + r2 + '</tr>';
    }

    async function loadOverview() {
      loading.value = true;
      try {
        overview.value = await http.get('/api/ledger/overview', { year: year.value });
        if (!year.value) year.value = overview.value.year;
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '年度概览加载失败');
      } finally {
        loading.value = false;
      }
    }

    async function loadDoc() {
      const stage = currentStage.value;
      if (!stage) { document.value = null; return; }
      try {
        const doc = await http.get('/api/ledger/document', {
          year: year.value, version: version.value, stage,
        });
        document.value = doc;
        syncManual(doc);
      } catch (e) {
        // 未生成时接口返回 404，界面按「尚未生成」处理
        document.value = null;
      }
    }

    function syncManual(doc) {
      const values = {};
      ((doc && doc.rows) || []).forEach((r) => {
        if (r.editable) values[r.field] = Number(r.value || 0);
      });
      manualValues.value = values;
    }

    async function goStep(i) {
      if (i < 0 || i > 4) return;
      step.value = i;
      if (i >= 2) await loadDoc();
      else document.value = null;
    }
    function nextStep() { goStep(step.value + 1); }
    function prevStep() { goStep(step.value - 1); }

    async function onYearChange() {
      document.value = null;
      await loadOverview();
      if (step.value >= 2) await loadDoc();
    }
    async function onVersionChange() {
      document.value = null;
      if (step.value >= 2) await loadDoc();
    }
    async function chooseVersion(v) {
      if (version.value === v) return;
      version.value = v;
      await onVersionChange();
    }

    async function generate() {
      const stage = currentStage.value;
      if (!stage) {
        ElementPlus.ElMessage.warning('请先完成年度与版式选择'); return;
      }
      generating.value = true;
      try {
        const payload = {
          year: year.value, version: version.value, stage,
        };
        if (stage === 'a107012') {
          const overrides = {};
          Object.keys(manualValues.value || {}).forEach((k) => {
            overrides[k] = Number(manualValues.value[k] || 0);
          });
          payload.overrides = overrides;
        }
        const res = await http.post('/api/ledger/generate', payload);
        document.value = res.document;
        if (res.overview) overview.value = res.overview;
        syncManual(res.document);
        const auto = (res.autoGenerated || []).map((s) => STAGE_NAMES[s] || s);
        ElementPlus.ElMessage.success(auto.length
          ? ('已生成，并自动补生成前置步骤：' + auto.join('、'))
          : ('已生成' + STAGE_NAMES[stage]));
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '生成失败');
      } finally {
        generating.value = false;
      }
    }

    // ---------- 导出 ----------
    function esc(v) {
      return String(v === null || v === undefined ? '' : v)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }
    function download(filename, html) {
      const blob = new Blob(['\ufeff' + html], { type: 'application/vnd.ms-excel;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      // 组件内 document 为报表数据变量，这里显式使用浏览器全局对象
      const dom = window.document;
      const a = dom.createElement('a');
      a.href = url;
      a.download = filename;
      dom.body.appendChild(a);
      a.click();
      dom.body.removeChild(a);
      URL.revokeObjectURL(url);
    }
    function exportExcel() {
      const doc = document.value;
      if (!doc) {
        ElementPlus.ElMessage.warning('请先生成当前步骤报表'); return;
      }
      let html = '<html xmlns:x="urn:schemas-microsoft-com:office:excel"><head><meta charset="utf-8"></head><body>';
      html += '<h3>' + esc(doc.title || '') + '</h3>';
      html += '<p>' + esc((overview.value && overview.value.enterpriseName) || '') +
        '　年度：' + esc(year.value) + '　版式：' + esc(version.value) + '版</p>';

      if (doc.stage === 'detail') {
        (doc.blocks || []).forEach((b) => {
          html += '<h4>项目编号：' + esc(b.projectCode || '—') + '　项目名称：' + esc(b.projectName) + '</h4>';
          html += '<p>' + (doc.header || []).map((h) =>
            esc(h.label) + '：' + esc((b.headerValues || {})[h.key] || '—')).join('　') + '</p>';
          html += '<table border="1" cellspacing="0" cellpadding="4">' + exportHead(doc.columns);
          (b.rows || []).forEach((r) => {
            html += '<tr>';
            (doc.columns || []).forEach((c) => { html += '<td>' + esc(colText(r, c)) + '</td>'; });
            html += '</tr>';
          });
          html += '<tr style="background:#F5F8FF">';
          (doc.columns || []).forEach((c) => {
            html += '<td><b>' + esc(colText(b.totalRow, c)) + '</b></td>';
          });
          html += '</tr></table><br>';
        });
        if (!(doc.blocks || []).length) html += '<p>当前年度暂无可生成的项目辅助账。</p>';
      } else if (doc.stage === 'summary') {
        html += '<table border="1" cellspacing="0" cellpadding="4">' + exportHead(doc.columns);
        (doc.rows || []).forEach((r) => {
          const bold = r.kind === 'total' || r.kind === 'subtotal';
          const bg = r.kind === 'total' ? ' style="background:#F5F8FF"' : '';
          html += '<tr' + bg + '>';
          (doc.columns || []).forEach((c) => {
            const v = esc(colText(r, c));
            html += '<td>' + (bold ? '<b>' + v + '</b>' : v) + '</td>';
          });
          html += '</tr>';
        });
        html += '</table>';
      } else {
        html += '<table border="1" cellspacing="0" cellpadding="4">' +
          '<tr style="background:#EAF0FD"><th>行次</th><th>项目</th><th>金额（数量）</th></tr>';
        (doc.rows || []).forEach((r) => {
          html += '<tr><td>' + esc(r.line) + '</td><td>' +
            esc('　'.repeat(r.indent || 0) + r.label) + '</td><td align="right">' +
            esc(cellText(r)) + '</td></tr>';
        });
        html += '</table>';
      }
      if ((doc.notes || []).length) {
        html += '<p style="color:#666">说明：' + doc.notes.map(esc).join('　') + '</p>';
      }
      html += '</body></html>';
      download('研发支出辅助账_' + (STAGE_NAMES[doc.stage] || doc.stage) + '_' +
        year.value + '_' + version.value + '版.xls', html);
      ElementPlus.ElMessage.success('已导出');
    }

    onMounted(async () => {
      await loadOverview();
      if (overview.value && overview.value.year) year.value = overview.value.year;
    });

    return {
      step, steps: STEPS, year, version, overview, document, loading, generating,
      manualValues, projectKeyword, currentStage, docStatus, totals, audit, years, templates,
      detailBlocks, summaryRows, columnNodes,
      fmt, fmtInt, fmtPercent, colText, cellText, stepTag, totalRowClass,
      loadOverview, loadDoc, goStep, nextStep, prevStep, onYearChange, onVersionChange,
      chooseVersion,
      generate, exportExcel,
    };
  },
  template: `
  <el-card class="page-card" shadow="never">
    <template #header>
      <div class="card-header">
        <span>研发支出辅助账</span>
        <div>
          <el-button @click="goStep(0)">重新开始</el-button>
          <el-button type="primary" :disabled="step < 2 || !document" @click="exportExcel">导出当前报表</el-button>
        </div>
      </div>
    </template>

    <div v-loading="loading">
      <el-steps :active="step" finish-status="success" align-center class="ledger-steps">
        <el-step v-for="(s, i) in steps" :key="s.key" :title="s.label" :description="s.desc"
                 style="cursor:pointer" @click="goStep(i)" />
      </el-steps>

      <!-- 第一步：选择年度 -->
      <div v-if="step === 0">
        <div class="page-toolbar">
          <span style="font-weight:600">第一步：选择研发费用辅助账年度</span>
          <el-select v-model="year" style="width:150px" @change="onYearChange">
            <el-option v-for="y in years" :key="y" :label="y + ' 年'" :value="String(y)" />
          </el-select>
          <el-button @click="loadOverview">刷新</el-button>
          <span style="color:var(--rd-muted);font-size:13px">
            辅助账按年度生成，切换年度后需重新生成后续各步报表
          </span>
        </div>

        <div class="stat-grid">
          <div class="stat-card">
            <div class="stat-label">研发项目数</div>
            <div class="stat-value">{{ fmtInt(totals.projectCount) }}</div>
            <div class="stat-label" style="margin-top:6px;margin-bottom:0">
              费用笔数 {{ fmtInt(totals.expenseCount) }} 笔
            </div>
          </div>
          <div class="stat-card">
            <div class="stat-label">研发费用合计（元）</div>
            <div class="stat-value">{{ fmt(totals.expenseTotal) }}</div>
            <div class="stat-label" style="margin-top:6px;margin-bottom:0">按「其中研发金额」归集</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">其中：人工费分摊（元）</div>
            <div class="stat-value">{{ fmt(totals.laborTotal) }}</div>
            <div class="stat-label" style="margin-top:6px;margin-bottom:0">来自研发人工费分摊结果</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">可加计扣除归集额（元）</div>
            <div class="stat-value">{{ fmt(totals.deductibleTotal) }}</div>
            <div class="stat-label" style="margin-top:6px;margin-bottom:0">未扣除材料费与特殊收入</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">处置冲减（元）</div>
            <div class="stat-value warn">{{ fmt((totals.materialCost || 0) + (totals.specialIncome || 0)) }}</div>
            <div class="stat-label" style="margin-top:6px;margin-bottom:0">
              材料费 {{ fmt(totals.materialCost) }} ｜ 特殊收入 {{ fmt(totals.specialIncome) }}
            </div>
          </div>
        </div>

        <el-alert v-if="audit.pending" type="warning" :closable="false" show-icon
          :title="'当年还有 ' + fmtInt(audit.pending) + ' 项费用未审核，建议先完成审核再生成辅助账'" />
        <el-alert v-else type="success" :closable="false" show-icon
          title="当年费用已全部审核，可继续生成辅助账" />

        <div class="ledger-note">
          系统只摘录费用归集单的凭证事实、人工确认的加计扣除判定与人工费分摊结果，
          按税务口径重新处理形成辅助账，不产生会计分录。
        </div>
      </div>

      <!-- 第二步：选择版式 -->
      <div v-else-if="step === 1">
        <div class="page-toolbar">
          <span style="font-weight:600">第二步：选择辅助账版式</span>
          <span style="color:var(--rd-muted);font-size:13px">
            年度：{{ year }} 年　两个版式可择一使用，生成结果分别留档
          </span>
        </div>

        <div class="version-grid">
          <div class="version-card" :class="{ active: version === '2021' }" @click="chooseVersion('2021')">
            <div class="version-title">2021版
              <el-tag size="small" type="success" effect="plain">推荐</el-tag>
            </div>
            <div class="version-desc">
              按国家税务总局公告 2021年第28号，四类研发形式合并为一套辅助账，
              仅归集六类费用合计（人员人工、直接投入、折旧、无形资产摊销、新产品设计、其他相关费用），
              并增加委托境内/境外列次，直接衔接 A107012。
            </div>
            <div class="version-meta">
              模板：{{ (templates.find(t => t.key === 'ledger_2021_detail') || {}).name || '2021版分项目辅助账' }}
              <el-tag v-if="(templates.find(t => t.key === 'ledger_2021_detail') || {}).isCustom"
                      size="small" type="warning" effect="plain">已自定义</el-tag>
            </div>
            <div class="version-meta" v-if="stepTag('detail', '2021') || stepTag('summary', '2021')">
              已生成：
              <el-tag v-if="stepTag('detail', '2021')" size="small" type="success" style="margin-right:6px">明细账</el-tag>
              <el-tag v-if="stepTag('summary', '2021')" size="small" type="success">汇总账</el-tag>
            </div>
          </div>

          <div class="version-card" :class="{ active: version === '2015' }" @click="chooseVersion('2015')">
            <div class="version-title">2015版</div>
            <div class="version-desc">
              按国家税务总局公告 2015年第97号，按自主研发/委托研发/合作研发/集中研发分别设置辅助账，
              保留借贷方、余额等会计信息，费用明细细分到 1.1～6.x 子目。
            </div>
            <div class="version-meta">
              模板：{{ (templates.find(t => t.key === 'ledger_2015_detail') || {}).name || '2015版分项目辅助账' }}
              <el-tag v-if="(templates.find(t => t.key === 'ledger_2015_detail') || {}).isCustom"
                      size="small" type="warning" effect="plain">已自定义</el-tag>
            </div>
            <div class="version-meta" v-if="stepTag('detail', '2015') || stepTag('summary', '2015')">
              已生成：
              <el-tag v-if="stepTag('detail', '2015')" size="small" type="success" style="margin-right:6px">明细账</el-tag>
              <el-tag v-if="stepTag('summary', '2015')" size="small" type="success">汇总账</el-tag>
            </div>
          </div>
        </div>

        <el-alert type="info" :closable="false" show-icon style="margin-top:14px"
          title="报表格式可在「系统参数配置 - 辅助账模板」中修改，修改后重新生成即按新格式输出；已生成的历史报表保留生成时的格式快照。" />
      </div>

      <!-- 第三、四、五步：生成 + 查看 -->
      <div v-else>
        <div class="page-toolbar ledger-gen-bar">
          <span style="font-weight:600">{{ steps[step].label }}</span>
          <span style="color:var(--rd-muted);font-size:13px">
            {{ year }} 年 · {{ version }}版
          </span>
          <el-tag v-if="docStatus" size="small" type="success">
            已生成 {{ docStatus.generatedAt }}<span v-if="docStatus.generatedBy">（{{ docStatus.generatedBy }}）</span>
          </el-tag>
          <el-tag v-else size="small" type="info">尚未生成</el-tag>
          <el-button type="primary" :loading="generating" @click="generate">生成 / 重新生成</el-button>
        </div>

        <el-empty v-if="!document" :description="'尚未生成' + steps[step].label + '，点击「生成 / 重新生成」按当前模板生成'" />

        <!-- 第三步：分项目明细 -->
        <div v-else-if="step === 2">
          <div class="page-toolbar" style="margin-bottom:10px">
            <el-input v-model="projectKeyword" placeholder="按项目名称/编号筛选" clearable style="width:240px" />
            <span style="color:var(--rd-muted);font-size:13px">
              共 {{ (document.blocks || []).length }} 个项目、{{ fmtInt(document.totals.recordCount) }} 笔、
              合计 {{ fmt(document.totals.amount) }} 元
            </span>
          </div>

          <div v-for="b in detailBlocks" :key="b.projectId" class="ledger-block">
            <div class="ledger-block-head">
              <span>{{ b.projectName }}</span>
              <span style="font-weight:400;font-size:13px;color:var(--rd-muted)">
                {{ b.projectCode || '—' }} · {{ b.rdForm }} · {{ b.count }} 笔 ·
                合计 <b style="color:var(--rd-text)">{{ fmt(b.amount) }}</b> 元
              </span>
            </div>
            <div class="ledger-block-meta">
              <span v-for="h in document.header" :key="h.key">
                {{ h.label }}：{{ (b.headerValues || {})[h.key] || '—' }}
              </span>
            </div>
            <el-table :data="b.displayRows" border size="small" :row-class-name="totalRowClass">
              <template v-for="node in columnNodes" :key="node.key">
                <el-table-column v-if="node.children" :label="node.label" align="center">
                  <el-table-column v-for="c in node.children" :key="c.key" :label="c.label"
                                   :width="c.width" :min-width="c.width" :align="c.align">
                    <template #default="{ row }">
                      <span v-if="c.type === 'text'" style="white-space:normal">{{ colText(row, c) }}</span>
                      <span v-else>{{ colText(row, c) }}</span>
                    </template>
                  </el-table-column>
                </el-table-column>
                <el-table-column v-else :label="node.label" :width="node.col.width"
                                 :min-width="node.col.width" :align="node.col.align">
                  <template #default="{ row }">
                    <span v-if="node.col.type === 'text'" style="white-space:normal">{{ colText(row, node.col) }}</span>
                    <span v-else>{{ colText(row, node.col) }}</span>
                  </template>
                </el-table-column>
              </template>
            </el-table>
          </div>
          <el-empty v-if="!detailBlocks.length" description="没有符合条件的项目" />
        </div>

        <!-- 第四步：汇总账 -->
        <div v-else-if="step === 3">
          <div class="ledger-summary-head">
            <span>纳税人名称：{{ (document.headerValues || {}).enterpriseName || '—' }}</span>
            <span>属期：{{ (document.headerValues || {}).period }}</span>
            <span>金额单位：元</span>
          </div>
          <el-table :data="summaryRows" border size="small"
                    :row-class-name="({ row }) => 'ledger-row-' + (row.kind || 'project')">
            <template v-for="node in columnNodes" :key="node.key">
              <el-table-column v-if="node.children" :label="node.label" align="center">
                <el-table-column v-for="c in node.children" :key="c.key" :label="c.label"
                                 :width="c.width" :min-width="c.width" :align="c.align">
                  <template #default="{ row }">
                    <span v-if="row.kind === 'total' || row.kind === 'subtotal'" style="font-weight:600">
                      {{ colText(row, c) }}
                    </span>
                    <span v-else>{{ colText(row, c) }}</span>
                  </template>
                </el-table-column>
              </el-table-column>
              <el-table-column v-else :label="node.label" :width="node.col.width"
                               :min-width="node.col.width" :align="node.col.align">
                <template #default="{ row }">
                  <span v-if="row.kind === 'total' || row.kind === 'subtotal'" style="font-weight:600">
                    {{ colText(row, node.col) }}
                  </span>
                  <span v-else>{{ colText(row, node.col) }}</span>
                </template>
              </el-table-column>
            </template>
          </el-table>
          <div class="ledger-note">
            合计可加计扣除金额
            <b>{{ fmt(version === '2015' ? (document.totals || {}).currentDeductible : (document.totals || {}).totalAllowed) }}</b> 元；
            其他相关费用限额 {{ fmt((document.totals || {}).otherCap) }} 元<span
              v-if="(document.totals || {}).otherAdjusted !== undefined">，
            经限额调整后 {{ fmt((document.totals || {}).otherAdjusted) }} 元</span>。
          </div>
        </div>

        <!-- 第五步：A107012 -->
        <div v-else>
          <el-alert type="info" :closable="false" show-icon style="margin-bottom:12px"
            title="第 46、48、49 行由研发产品处置记录自动带出，也可直接修改后点「保存调整并重算」；其余行按模板公式自动计算。" />
          <el-table :data="document.rows" border size="small">
            <el-table-column label="行次" prop="line" width="70" align="center" />
            <el-table-column label="项目" min-width="520">
              <template #default="{ row }">
                <span :style="{ paddingLeft: ((row.indent || 0) * 18) + 'px' }">{{ row.label }}</span>
                <el-tag v-if="row.editable" size="small" type="warning" effect="plain"
                        style="margin-left:6px">可调整</el-tag>
              </template>
            </el-table-column>
            <el-table-column label="金额（数量）" width="210" align="right">
              <template #default="{ row }">
                <el-input-number v-if="row.editable" v-model="manualValues[row.field]"
                                 :min="0" :controls="false" size="small" style="width:160px" />
                <span v-else>{{ cellText(row) }}</span>
              </template>
            </el-table-column>
          </el-table>
          <div class="ledger-note">
            本年研发费用加计扣除总额 <b>{{ fmt((document.totals || {}).deductTotal) }}</b> 元；
            年度研发费用小计 {{ fmt((document.totals || {}).annual) }} 元；
            抵减特殊收入后的可扣除金额 {{ fmt((document.totals || {}).deductibleBase) }} 元。
          </div>
          <div style="margin-top:12px">
            <el-button type="primary" :loading="generating" @click="generate">保存调整并重算</el-button>
          </div>
        </div>
      </div>

      <div class="ledger-nav">
        <el-button :disabled="step === 0" @click="prevStep">上一步</el-button>
        <el-button type="primary" :disabled="step === 4" @click="nextStep">下一步</el-button>
      </div>
    </div>
  </el-card>
  `,
};

export default AuxiliaryLedgerPage;
