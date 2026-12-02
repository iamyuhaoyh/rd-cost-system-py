// 研发产品处置管理：集中处理研发形成产品或成果的销售/处置，管理收入、成本，
// 并登记"应冲减的直接投入材料费"（不得加计扣除）与"不可加计扣除的特殊收入"
import { http, canModify } from '/js/api.js';

const { ref, reactive, onMounted, computed } = Vue;

const DISPOSAL_TYPES = ['产品销售', '成果转让', '报废处置', '样品赠送', '其他'];
const STATUS_OPTIONS = ['已登记', '已开票', '已收款', '已结案'];

const RdDisposalPage = {
  setup() {
    const loading = ref(false);
    const all = ref([]);
    const query = reactive({ keyword: '', disposalType: '', projectId: '' });
    const page = ref(1);
    const size = ref(10);
    const dialogVisible = ref(false);
    const saving = ref(false);
    const projectOptions = ref([]);
    const achievementOptions = ref([]);
    const intangibleOptions = ref([]);

    const canEdit = computed(() => canModify('disposal'));

    const emptyForm = () => ({
      id: null, disposalNo: '', disposalType: '产品销售', objectName: '',
      projectId: null, achievementId: null, intangibleId: null,
      disposalDate: '', quantity: 0, unit: '', incomeAmount: 0, costAmount: 0,
      materialCost: 0, specialIncome: 0, counterparty: '', invoiceNo: '',
      voucherNo: '', status: '已登记', remark: '',
    });
    const form = reactive(emptyForm());

    async function load() {
      loading.value = true;
      try {
        const d = await http.get('/api/disposal/list', { page: 1, size: 500 });
        all.value = d.records || [];
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '加载失败');
        all.value = [];
      } finally {
        loading.value = false;
      }
    }
    async function loadOptions() {
      try {
        const d = await http.get('/api/project/list', { page: 1, size: 500 });
        projectOptions.value = (d.records || []).map((p) => ({ id: p.id, name: p.projectName }));
      } catch (e) { projectOptions.value = []; }
      try {
        const d = await http.get('/api/achievement/list', { page: 1, size: 500 });
        achievementOptions.value = (d.records || []).map((a) => ({ id: a.id, name: a.achievementName }));
      } catch (e) { achievementOptions.value = []; }
      try {
        const d = await http.get('/api/intangible/list', { page: 1, size: 500 });
        intangibleOptions.value = (d.records || []).map((x) => ({ id: x.id, name: x.assetName }));
      } catch (e) { intangibleOptions.value = []; }
    }

    const filtered = computed(() => {
      const kw = (query.keyword || '').trim().toLowerCase();
      return all.value.filter((r) => {
        if (query.disposalType && r.disposalType !== query.disposalType) return false;
        if (query.projectId && Number(r.projectId) !== Number(query.projectId)) return false;
        if (kw) {
          const text = [r.objectName, r.disposalNo, r.counterparty, r.invoiceNo].join(' ').toLowerCase();
          if (text.indexOf(kw) < 0) return false;
        }
        return true;
      });
    });

    const summary = computed(() => {
      const rows = filtered.value;
      const income = rows.reduce((s, r) => s + Number(r.incomeAmount || 0), 0);
      const cost = rows.reduce((s, r) => s + Number(r.costAmount || 0), 0);
      return {
        count: rows.length,
        income: income,
        cost: cost,
        profit: income - cost,
        material: rows.reduce((s, r) => s + Number(r.materialCost || 0), 0),
        special: rows.reduce((s, r) => s + Number(r.specialIncome || 0), 0),
      };
    });

    const paged = computed(() => {
      const start = (page.value - 1) * size.value;
      return filtered.value.slice(start, start + size.value);
    });

    function projectName(id) {
      const p = projectOptions.value.find((x) => Number(x.id) === Number(id));
      return p ? p.name : (id ? '项目#' + id : '—');
    }
    function fmt(n) {
      if (n === undefined || n === null || n === '') return '0.00';
      return Number(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }
    function onFilter() { page.value = 1; }

    function genNo(date) {
      const d = (date || new Date().toISOString().slice(0, 10)).slice(0, 7).replace('-', '');
      let max = 0;
      for (const r of all.value) {
        const m = String(r.disposalNo || '').match(/(\d+)$/);
        if (m && String(r.disposalNo || '').indexOf(d) >= 0) max = Math.max(max, Number(m[1]));
      }
      return 'CZ-' + d + '-' + String(max + 1).padStart(3, '0');
    }

    function openAdd() {
      Object.assign(form, emptyForm());
      form.disposalDate = new Date().toISOString().slice(0, 10);
      form.disposalNo = genNo(form.disposalDate);
      dialogVisible.value = true;
    }

    function openEdit(row) {
      Object.assign(form, emptyForm(), {
        id: row.id, disposalNo: row.disposalNo || '', disposalType: row.disposalType || '产品销售',
        objectName: row.objectName || '', projectId: row.projectId || null,
        achievementId: row.achievementId || null, intangibleId: row.intangibleId || null,
        disposalDate: row.disposalDate || '', quantity: Number(row.quantity || 0), unit: row.unit || '',
        incomeAmount: Number(row.incomeAmount || 0), costAmount: Number(row.costAmount || 0),
        materialCost: Number(row.materialCost || 0), specialIncome: Number(row.specialIncome || 0),
        counterparty: row.counterparty || '', invoiceNo: row.invoiceNo || '',
        voucherNo: row.voucherNo || '', status: row.status || '已登记', remark: row.remark || '',
      });
      dialogVisible.value = true;
    }

    async function save() {
      if (!form.objectName) { ElementPlus.ElMessage.warning('请填写研发产品或成果名称'); return; }
      if (!form.disposalDate) { ElementPlus.ElMessage.warning('请选择处置日期'); return; }
      if (Number(form.materialCost) > Number(form.costAmount) && Number(form.costAmount) > 0) {
        const ok = await ElementPlus.ElMessageBox.confirm(
          '应冲减材料费大于处置成本，请确认是否为跨项目归集材料费？', '提示', { type: 'warning' }
        ).then(() => true).catch(() => false);
        if (!ok) return;
      }
      saving.value = true;
      try {
        const payload = { ...form };
        if (payload.id) {
          await http.put('/api/disposal', payload);
          ElementPlus.ElMessage.success('更新成功');
        } else {
          await http.post('/api/disposal', payload);
          ElementPlus.ElMessage.success('新增成功');
        }
        dialogVisible.value = false;
        load();
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '操作失败');
      } finally {
        saving.value = false;
      }
    }

    async function remove(row) {
      try {
        await ElementPlus.ElMessageBox.confirm(
          `确认删除处置记录「${row.objectName}」吗？删除后该笔材料费冲减与特殊收入扣减将不再计入研发费用报表。`,
          '提示', { type: 'warning' });
        await http.del('/api/disposal/' + row.id);
        ElementPlus.ElMessage.success('删除成功');
        load();
      } catch (e) {
        if (e !== 'cancel' && e && e.message) ElementPlus.ElMessage.error(e.message || '删除失败');
      }
    }

    function exportExcel() {
      if (!filtered.value.length) { ElementPlus.ElMessage.warning('暂无可导出的数据'); return; }
      let html = '<html xmlns:x="urn:schemas-microsoft-com:office:excel"><head><meta charset="utf-8"></head><body>';
      html += '<h3>研发产品处置台账</h3><table border="1" cellspacing="0" cellpadding="4">';
      html += '<tr style="background:#EAF0FD"><th>处置单号</th><th>处置日期</th><th>处置类型</th><th>研发产品/成果</th>' +
        '<th>研发项目</th><th>数量</th><th>单位</th><th>收入(元)</th><th>成本(元)</th><th>毛利(元)</th>' +
        '<th>应冲减材料费(元)</th><th>特殊收入(元)</th><th>往来单位</th><th>凭证号</th><th>状态</th></tr>';
      for (const r of filtered.value) {
        html += '<tr><td>' + (r.disposalNo || '') + '</td><td>' + (r.disposalDate || '') + '</td>' +
          '<td>' + (r.disposalType || '') + '</td><td>' + (r.objectName || '') + '</td>' +
          '<td>' + projectName(r.projectId) + '</td><td>' + (r.quantity || 0) + '</td><td>' + (r.unit || '') + '</td>' +
          '<td>' + fmt(r.incomeAmount) + '</td><td>' + fmt(r.costAmount) + '</td>' +
          '<td>' + fmt(Number(r.incomeAmount || 0) - Number(r.costAmount || 0)) + '</td>' +
          '<td>' + fmt(r.materialCost) + '</td><td>' + fmt(r.specialIncome) + '</td>' +
          '<td>' + (r.counterparty || '') + '</td><td>' + (r.voucherNo || '') + '</td><td>' + (r.status || '') + '</td></tr>';
      }
      html += '<tr style="background:#F5F8FF"><td colspan="7"><b>合计</b></td>' +
        '<td><b>' + fmt(summary.value.income) + '</b></td><td><b>' + fmt(summary.value.cost) + '</b></td>' +
        '<td><b>' + fmt(summary.value.profit) + '</b></td><td><b>' + fmt(summary.value.material) + '</b></td>' +
        '<td><b>' + fmt(summary.value.special) + '</b></td><td colspan="3"></td></tr>';
      html += '</table></body></html>';
      const blob = new Blob(['\ufeff' + html], { type: 'application/vnd.ms-excel;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = '研发产品处置台账_' + new Date().toISOString().slice(0, 10) + '.xls';
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      URL.revokeObjectURL(url);
      ElementPlus.ElMessage.success('台账已导出');
    }

    onMounted(() => { load(); loadOptions(); });

    return {
      loading, all, filtered, paged, query, page, size, summary,
      dialogVisible, saving, form, canEdit,
      DISPOSAL_TYPES, STATUS_OPTIONS, projectOptions, achievementOptions, intangibleOptions,
      load, projectName, fmt, onFilter, openAdd, openEdit, save, remove, exportExcel,
    };
  },
  template: `
  <el-card class="page-card" shadow="never">
    <template #header>
      <div class="card-header">
        <span>研发产品处置管理</span>
        <div>
          <el-button @click="exportExcel">导出台账</el-button>
          <el-button type="primary" :disabled="!canEdit" @click="openAdd">登记处置</el-button>
        </div>
      </div>
    </template>

    <el-alert type="warning" :closable="false" show-icon style="margin-bottom:14px"
      title="加计扣除冲减口径"
      description="研发活动直接形成产品或作为组成部分形成的产品对外销售的，研发费用中对应的材料费用不得加计扣除；研发过程中形成的下脚料、残次品、中间试制品等特殊收入，应从已归集研发费用中扣减（财税〔2015〕119号、国家税务总局公告2017年第40号）。此处登记的「应冲减材料费」「特殊收入」会直接体现在研发项目费用报表的扣除项与可加计扣除基数中。" />

    <div class="stat-grid">
      <div class="stat-card">
        <div class="stat-label">处置笔数</div>
        <div class="stat-value">{{ summary.count }}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">处置收入（元）</div>
        <div class="stat-value">{{ fmt(summary.income) }}</div>
        <div class="stat-label" style="margin-top:6px;margin-bottom:0">成本 {{ fmt(summary.cost) }} 元</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">处置毛利（元）</div>
        <div class="stat-value">{{ fmt(summary.profit) }}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">应冲减材料费（元）</div>
        <div class="stat-value warn">{{ fmt(summary.material) }}</div>
        <div class="stat-label" style="margin-top:6px;margin-bottom:0">该部分不得加计扣除</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">特殊收入（元）</div>
        <div class="stat-value warn">{{ fmt(summary.special) }}</div>
        <div class="stat-label" style="margin-top:6px;margin-bottom:0">从研发费用中扣减</div>
      </div>
    </div>

    <div class="page-toolbar">
      <el-input v-model="query.keyword" placeholder="产品/单号/往来单位/发票号" clearable
                style="width:240px" @input="onFilter" />
      <el-select v-model="query.disposalType" placeholder="全部处置类型" clearable style="width:150px" @change="onFilter">
        <el-option v-for="t in DISPOSAL_TYPES" :key="t" :label="t" :value="t" />
      </el-select>
      <el-select v-model="query.projectId" placeholder="全部项目" clearable filterable style="width:220px" @change="onFilter">
        <el-option v-for="p in projectOptions" :key="p.id" :label="p.name" :value="p.id" />
      </el-select>
      <el-button @click="load">刷新</el-button>
    </div>

    <el-table :data="paged" border stripe v-loading="loading" empty-text="暂无处置记录"
              :row-class-name="() => ''">
      <el-table-column label="处置单号" prop="disposalNo" width="140">
        <template #default="{row}">{{ row.disposalNo || '—' }}</template>
      </el-table-column>
      <el-table-column label="处置日期" prop="disposalDate" width="110" />
      <el-table-column label="处置类型" width="110">
        <template #default="{row}">
          <el-tag size="small" :type="row.disposalType === '报废处置' ? 'info' : 'success'" effect="plain">
            {{ row.disposalType || '—' }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column label="研发产品/成果" prop="objectName" min-width="180" show-overflow-tooltip>
        <template #default="{row}"><span style="font-weight:500">{{ row.objectName }}</span></template>
      </el-table-column>
      <el-table-column label="对应研发项目" width="170" show-overflow-tooltip>
        <template #default="{row}">{{ projectName(row.projectId) }}</template>
      </el-table-column>
      <el-table-column label="数量" width="110" align="right">
        <template #default="{row}">
          <span v-if="row.quantity">{{ row.quantity }} {{ row.unit || '' }}</span>
          <span v-else style="color:var(--rd-muted)">—</span>
        </template>
      </el-table-column>
      <el-table-column label="处置收入" width="120" align="right">
        <template #default="{row}">{{ fmt(row.incomeAmount) }}</template>
      </el-table-column>
      <el-table-column label="处置成本" width="120" align="right">
        <template #default="{row}">{{ fmt(row.costAmount) }}</template>
      </el-table-column>
      <el-table-column label="毛利" width="120" align="right">
        <template #default="{row}">
          <span :style="Number(row.incomeAmount||0) - Number(row.costAmount||0) < 0 ? 'color:var(--el-color-danger)' : ''">
            {{ fmt(Number(row.incomeAmount || 0) - Number(row.costAmount || 0)) }}
          </span>
        </template>
      </el-table-column>
      <el-table-column label="应冲减材料费" width="130" align="right">
        <template #default="{row}">
          <el-tooltip content="该材料费已计入研发费用，对应产品对外销售后不得加计扣除" placement="top">
            <span style="color:var(--el-color-warning);font-weight:600">{{ fmt(row.materialCost) }}</span>
          </el-tooltip>
        </template>
      </el-table-column>
      <el-table-column label="特殊收入" width="120" align="right">
        <template #default="{row}">
          <el-tooltip content="下脚料、残次品、中间试制品等特殊收入，需从加计扣除研发费用中扣减" placement="top">
            <span style="color:var(--el-color-warning)">{{ fmt(row.specialIncome) }}</span>
          </el-tooltip>
        </template>
      </el-table-column>
      <el-table-column label="往来单位" prop="counterparty" min-width="150" show-overflow-tooltip>
        <template #default="{row}">{{ row.counterparty || '—' }}</template>
      </el-table-column>
      <el-table-column label="凭证号" width="140">
        <template #default="{row}">{{ row.voucherNo || '—' }}</template>
      </el-table-column>
      <el-table-column label="状态" width="100">
        <template #default="{row}">
          <el-tag size="small" :type="row.status === '已结案' ? 'info' : 'primary'" effect="plain">
            {{ row.status || '—' }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column label="操作" width="120" align="center" fixed="right">
        <template #default="{row}">
          <el-button link type="primary" size="small" :disabled="!canEdit" @click="openEdit(row)">编辑</el-button>
          <el-button link type="danger" size="small" :disabled="!canEdit" @click="remove(row)">删除</el-button>
        </template>
      </el-table-column>
    </el-table>

    <div style="margin-top:12px;display:flex;justify-content:flex-end">
      <el-pagination background layout="total, sizes, prev, pager, next" :total="filtered.length"
        v-model:current-page="page" v-model:page-size="size" :page-sizes="[10, 20, 50, 100]" />
    </div>

    <el-dialog v-model="dialogVisible" :title="form.id ? '编辑处置记录' : '登记处置记录'" width="760px">
      <el-form :model="form" label-width="120px" :disabled="!canEdit">
        <el-row :gutter="12">
          <el-col :span="12"><el-form-item label="处置单号">
            <el-input v-model="form.disposalNo" placeholder="如 CZ-202612-001" />
          </el-form-item></el-col>
          <el-col :span="12"><el-form-item label="处置日期" required>
            <el-date-picker v-model="form.disposalDate" type="date" value-format="YYYY-MM-DD" style="width:100%" />
          </el-form-item></el-col>
          <el-col :span="12"><el-form-item label="处置类型">
            <el-select v-model="form.disposalType" style="width:100%">
              <el-option v-for="t in DISPOSAL_TYPES" :key="t" :label="t" :value="t" />
            </el-select>
          </el-form-item></el-col>
          <el-col :span="12"><el-form-item label="状态">
            <el-select v-model="form.status" style="width:100%">
              <el-option v-for="s in STATUS_OPTIONS" :key="s" :label="s" :value="s" />
            </el-select>
          </el-form-item></el-col>
          <el-col :span="24"><el-form-item label="研发产品/成果" required>
            <el-input v-model="form.objectName" placeholder="如 新型支护装置（研发形成产品）" />
          </el-form-item></el-col>
          <el-col :span="12"><el-form-item label="对应研发项目">
            <el-select v-model="form.projectId" clearable filterable style="width:100%">
              <el-option v-for="p in projectOptions" :key="p.id" :label="p.name" :value="p.id" />
            </el-select>
          </el-form-item></el-col>
          <el-col :span="12"><el-form-item label="对应研发成果">
            <el-select v-model="form.achievementId" clearable filterable style="width:100%">
              <el-option v-for="a in achievementOptions" :key="a.id" :label="a.name" :value="a.id" />
            </el-select>
          </el-form-item></el-col>
          <el-col :span="12"><el-form-item label="关联无形资产">
            <el-select v-model="form.intangibleId" clearable filterable style="width:100%">
              <el-option v-for="x in intangibleOptions" :key="x.id" :label="x.name" :value="x.id" />
            </el-select>
          </el-form-item></el-col>
          <el-col :span="6"><el-form-item label="数量">
            <el-input-number v-model="form.quantity" :min="0" :precision="2" :controls="false" style="width:100%" />
          </el-form-item></el-col>
          <el-col :span="6"><el-form-item label="单位">
            <el-input v-model="form.unit" placeholder="台/套/件" />
          </el-form-item></el-col>
          <el-col :span="12"><el-form-item label="处置收入（元）">
            <el-input-number v-model="form.incomeAmount" :min="0" :precision="2" :controls="false" style="width:100%" />
          </el-form-item></el-col>
          <el-col :span="12"><el-form-item label="处置成本（元）">
            <el-input-number v-model="form.costAmount" :min="0" :precision="2" :controls="false" style="width:100%" />
          </el-form-item></el-col>
          <el-col :span="12"><el-form-item label="应冲减材料费">
            <el-input-number v-model="form.materialCost" :min="0" :precision="2" :controls="false" style="width:100%" />
          </el-form-item></el-col>
          <el-col :span="12"><el-form-item label="特殊收入（元）">
            <el-input-number v-model="form.specialIncome" :min="0" :precision="2" :controls="false" style="width:100%" />
          </el-form-item></el-col>
          <el-col :span="24">
            <el-alert type="info" :closable="false" style="margin-bottom:12px"
              :title="'毛利：' + fmt(Number(form.incomeAmount||0) - Number(form.costAmount||0)) + ' 元；本笔将从研发费用报表中冲减材料费 ' + fmt(form.materialCost) + ' 元、特殊收入 ' + fmt(form.specialIncome) + ' 元'" />
          </el-col>
          <el-col :span="12"><el-form-item label="往来单位">
            <el-input v-model="form.counterparty" />
          </el-form-item></el-col>
          <el-col :span="12"><el-form-item label="发票号">
            <el-input v-model="form.invoiceNo" />
          </el-form-item></el-col>
          <el-col :span="12"><el-form-item label="凭证号">
            <el-input v-model="form.voucherNo" />
          </el-form-item></el-col>
          <el-col :span="24"><el-form-item label="备注">
            <el-input v-model="form.remark" type="textarea" :rows="2" />
          </el-form-item></el-col>
        </el-row>
      </el-form>
      <template #footer>
        <el-button @click="dialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="saving" :disabled="!canEdit" @click="save">保存</el-button>
      </template>
    </el-dialog>
  </el-card>
  `,
};

export default RdDisposalPage;
