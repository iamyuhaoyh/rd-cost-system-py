// 无形资产管理：登记与管理研发形成的无形资产（重点为研发资本化形成），含摊销测算与净值跟踪
import { http, canModify } from '/js/api.js';

const { ref, reactive, onMounted, computed } = Vue;

const ASSET_TYPES = ['专利权', '软件著作权', '非专利技术', '集成电路布图设计', '植物新品种', '其他'];
const SOURCE_TYPES = ['自主研发资本化', '自主研发费用化', '外购', '受让', '投资者投入'];
const STATUS_OPTIONS = ['在用', '开发中', '已摊销完', '已处置'];

const IntangibleAssetPage = {
  setup() {
    const loading = ref(false);
    const all = ref([]);
    const query = reactive({ keyword: '', assetType: '', status: '', projectId: '' });
    const page = ref(1);
    const size = ref(10);
    const dialogVisible = ref(false);
    const saving = ref(false);
    const projectOptions = ref([]);
    const achievementOptions = ref([]);

    const canEdit = computed(() => canModify('intangible'));

    const emptyForm = () => ({
      id: null, assetCode: '', assetName: '', assetType: '', sourceType: '自主研发资本化',
      projectId: null, achievementId: null, capitalizationAmount: 0,
      capitalizeStart: '', capitalizeEnd: '', useDate: '', usefulLife: 120,
      amortizationMethod: '直线法', accumulatedAmortization: 0, netValue: 0,
      status: '在用', owner: '', certificateNo: '', remark: '',
    });
    const form = reactive(emptyForm());

    async function load() {
      loading.value = true;
      try {
        const d = await http.get('/api/intangible/list', { page: 1, size: 500 });
        all.value = (d.records || []).map(enrich);
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '加载失败');
        all.value = [];
      } finally {
        loading.value = false;
      }
    }

    async function loadProjects() {
      try {
        const d = await http.get('/api/project/list', { page: 1, size: 500 });
        projectOptions.value = (d.records || []).map((p) => ({ id: p.id, name: p.projectName }));
      } catch (e) { projectOptions.value = []; }
    }
    async function loadAchievements() {
      try {
        const d = await http.get('/api/achievement/list', { page: 1, size: 500 });
        achievementOptions.value = (d.records || []).map((a) => ({ id: a.id, name: a.achievementName }));
      } catch (e) { achievementOptions.value = []; }
    }

    // 摊销测算：按月直线摊销，已摊销月数自开始使用月份起算，最长不超过摊销年限
    function monthsBetween(startMonth, endMonth) {
      if (!startMonth) return 0;
      const s = String(startMonth).slice(0, 7).split('-');
      const e = String(endMonth || new Date().toISOString().slice(0, 7)).slice(0, 7).split('-');
      if (s.length < 2 || e.length < 2) return 0;
      const diff = (Number(e[0]) - Number(s[0])) * 12 + (Number(e[1]) - Number(s[1])) + 1;
      return Math.max(diff, 0);
    }

    function enrich(row) {
      const amount = Number(row.capitalizationAmount || 0);
      const life = Number(row.usefulLife || 0);
      const monthly = life > 0 ? amount / life : 0;
      const months = monthsBetween(row.useDate);
      const auto = life > 0 ? Math.min(monthly * Math.min(months, life), amount) : 0;
      const accumulated = row.accumulatedAmortization !== null && row.accumulatedAmortization !== undefined
        && Number(row.accumulatedAmortization) > 0 ? Number(row.accumulatedAmortization) : auto;
      const net = row.netValue !== null && row.netValue !== undefined && Number(row.netValue) > 0
        ? Number(row.netValue) : Math.max(amount - accumulated, 0);
      return {
        ...row,
        _monthly: monthly,
        _months: months,
        _autoAccumulated: auto,
        _accumulated: accumulated,
        _net: net,
      };
    }

    function recalc() {
      const amount = Number(form.capitalizationAmount || 0);
      const life = Number(form.usefulLife || 0);
      const monthly = life > 0 ? amount / life : 0;
      const months = Math.min(monthsBetween(form.useDate), life || 9999);
      form.accumulatedAmortization = Number((monthly * months).toFixed(2));
      form.netValue = Number(Math.max(amount - form.accumulatedAmortization, 0).toFixed(2));
      ElementPlus.ElMessage.success('已按摊销年限与开始使用日期测算累计摊销与净值');
    }

    const filtered = computed(() => {
      const kw = (query.keyword || '').trim().toLowerCase();
      return all.value.filter((r) => {
        if (query.assetType && r.assetType !== query.assetType) return false;
        if (query.status && r.status !== query.status) return false;
        if (query.projectId && Number(r.projectId) !== Number(query.projectId)) return false;
        if (kw) {
          const text = [r.assetName, r.assetCode, r.certificateNo, r.owner].join(' ').toLowerCase();
          if (text.indexOf(kw) < 0) return false;
        }
        return true;
      });
    });

    const summary = computed(() => {
      const rows = filtered.value;
      return {
        count: rows.length,
        capitalize: rows.reduce((s, r) => s + Number(r.capitalizationAmount || 0), 0),
        accumulated: rows.reduce((s, r) => s + Number(r._accumulated || 0), 0),
        net: rows.reduce((s, r) => s + Number(r._net || 0), 0),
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
    function achievementName(id) {
      const a = achievementOptions.value.find((x) => Number(x.id) === Number(id));
      return a ? a.name : '';
    }

    function openAdd() {
      Object.assign(form, emptyForm());
      // 资产编号按已有最大序号 +1 预填，可手工修改
      let max = 0;
      for (const r of all.value) {
        const m = String(r.assetCode || '').match(/(\d+)$/);
        if (m) max = Math.max(max, Number(m[1]));
      }
      const y = new Date().getFullYear();
      form.assetCode = 'WX-' + y + '-' + String(max + 1).padStart(3, '0');
      dialogVisible.value = true;
    }

    function openEdit(row) {
      Object.assign(form, emptyForm(), {
        id: row.id, assetCode: row.assetCode || '', assetName: row.assetName || '',
        assetType: row.assetType || '', sourceType: row.sourceType || '自主研发资本化',
        projectId: row.projectId || null, achievementId: row.achievementId || null,
        capitalizationAmount: Number(row.capitalizationAmount || 0),
        capitalizeStart: row.capitalizeStart || '', capitalizeEnd: row.capitalizeEnd || '',
        useDate: row.useDate || '', usefulLife: Number(row.usefulLife || 0),
        amortizationMethod: row.amortizationMethod || '直线法',
        accumulatedAmortization: Number(row.accumulatedAmortization || 0),
        netValue: Number(row.netValue || 0), status: row.status || '在用',
        owner: row.owner || '', certificateNo: row.certificateNo || '',
        remark: row.remark || '',
      });
      dialogVisible.value = true;
    }

    async function save() {
      if (!form.assetName) { ElementPlus.ElMessage.warning('请填写无形资产名称'); return; }
      if (form.sourceType === '自主研发资本化' && !form.capitalizationAmount) {
        ElementPlus.ElMessage.warning('研发资本化形成的无形资产请填写资本化金额'); return;
      }
      saving.value = true;
      try {
        const payload = { ...form };
        if (payload.id) {
          await http.put('/api/intangible', payload);
          ElementPlus.ElMessage.success('更新成功');
        } else {
          await http.post('/api/intangible', payload);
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
          `确认删除无形资产「${row.assetName}」吗？已关联的研发产品处置记录不会被删除，但会失去关联。`,
          '提示', { type: 'warning' });
        await http.del('/api/intangible/' + row.id);
        ElementPlus.ElMessage.success('删除成功');
        load();
      } catch (e) {
        if (e !== 'cancel' && e && e.message) ElementPlus.ElMessage.error(e.message || '删除失败');
      }
    }

    function fmt(n) {
      if (n === undefined || n === null || n === '') return '0.00';
      return Number(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }

    function onFilter() { page.value = 1; }

    onMounted(() => { load(); loadProjects(); loadAchievements(); });

    return {
      loading, all, filtered, paged, query, page, size, summary,
      dialogVisible, saving, form, canEdit,
      ASSET_TYPES, SOURCE_TYPES, STATUS_OPTIONS, projectOptions, achievementOptions,
      load, projectName, achievementName, openAdd, openEdit, save, remove, recalc, fmt, onFilter,
    };
  },
  template: `
  <el-card class="page-card" shadow="never">
    <template #header>
      <div class="card-header">
        <span>无形资产管理</span>
        <el-button type="primary" :disabled="!canEdit" @click="openAdd">登记无形资产</el-button>
      </div>
    </template>

    <el-alert type="info" :closable="false" show-icon style="margin-bottom:14px"
      title="登记与管理研发形成的无形资产，重点跟踪研发资本化形成的专利、软件著作权、非专利技术等；累计摊销与账面净值可按摊销年限自动测算，也可按实际会计处理手工调整。" />

    <div class="stat-grid">
      <div class="stat-card">
        <div class="stat-label">无形资产数量</div>
        <div class="stat-value">{{ summary.count }}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">资本化金额合计（元）</div>
        <div class="stat-value">{{ fmt(summary.capitalize) }}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">累计摊销合计（元）</div>
        <div class="stat-value">{{ fmt(summary.accumulated) }}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">账面净值合计（元）</div>
        <div class="stat-value">{{ fmt(summary.net) }}</div>
      </div>
    </div>

    <div class="page-toolbar">
      <el-input v-model="query.keyword" placeholder="名称/编号/证书号/权利人" clearable
                style="width:220px" @input="onFilter" />
      <el-select v-model="query.assetType" placeholder="全部类型" clearable style="width:150px" @change="onFilter">
        <el-option v-for="t in ASSET_TYPES" :key="t" :label="t" :value="t" />
      </el-select>
      <el-select v-model="query.status" placeholder="全部状态" clearable style="width:130px" @change="onFilter">
        <el-option v-for="s in STATUS_OPTIONS" :key="s" :label="s" :value="s" />
      </el-select>
      <el-select v-model="query.projectId" placeholder="全部项目" clearable filterable style="width:220px" @change="onFilter">
        <el-option v-for="p in projectOptions" :key="p.id" :label="p.name" :value="p.id" />
      </el-select>
      <el-button @click="load">刷新</el-button>
    </div>

    <el-table :data="paged" border stripe v-loading="loading" empty-text="暂无无形资产登记">
      <el-table-column label="资产编号" prop="assetCode" width="130">
        <template #default="{row}">{{ row.assetCode || '—' }}</template>
      </el-table-column>
      <el-table-column label="无形资产名称" prop="assetName" min-width="180" show-overflow-tooltip>
        <template #default="{row}">
          <span style="font-weight:500">{{ row.assetName }}</span>
          <el-tag v-if="achievementName(row.achievementId)" size="small" type="info" effect="plain"
                  style="margin-left:6px">{{ achievementName(row.achievementId) }}</el-tag>
        </template>
      </el-table-column>
      <el-table-column label="类型" prop="assetType" width="120">
        <template #default="{row}">{{ row.assetType || '—' }}</template>
      </el-table-column>
      <el-table-column label="取得方式" prop="sourceType" width="130">
        <template #default="{row}">
          <el-tag size="small" :type="row.sourceType === '自主研发资本化' ? 'success' : 'info'" effect="plain">
            {{ row.sourceType || '—' }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column label="对应研发项目" width="170" show-overflow-tooltip>
        <template #default="{row}">{{ projectName(row.projectId) }}</template>
      </el-table-column>
      <el-table-column label="资本化金额" width="120" align="right">
        <template #default="{row}">{{ fmt(row.capitalizationAmount) }}</template>
      </el-table-column>
      <el-table-column label="资本化期间" width="160">
        <template #default="{row}">
          <span v-if="row.capitalizeStart">{{ row.capitalizeStart }} ~ {{ row.capitalizeEnd || '—' }}</span>
          <span v-else style="color:var(--rd-muted)">—</span>
        </template>
      </el-table-column>
      <el-table-column label="摊销年限" width="90" align="center">
        <template #default="{row}">{{ row.usefulLife ? row.usefulLife + ' 月' : '—' }}</template>
      </el-table-column>
      <el-table-column label="月摊销额" width="110" align="right">
        <template #default="{row}">{{ fmt(row._monthly) }}</template>
      </el-table-column>
      <el-table-column label="累计摊销" width="120" align="right">
        <template #default="{row}">{{ fmt(row._accumulated) }}</template>
      </el-table-column>
      <el-table-column label="账面净值" width="120" align="right">
        <template #default="{row}"><b>{{ fmt(row._net) }}</b></template>
      </el-table-column>
      <el-table-column label="状态" width="100">
        <template #default="{row}">
          <el-tag size="small" :type="row.status === '在用' ? 'success' : (row.status === '已处置' ? 'info' : 'warning')"
                  effect="plain">{{ row.status || '—' }}</el-tag>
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

    <el-dialog v-model="dialogVisible" :title="form.id ? '编辑无形资产' : '登记无形资产'" width="720px">
      <el-form :model="form" label-width="110px" :disabled="!canEdit">
        <el-row :gutter="12">
          <el-col :span="12"><el-form-item label="资产编号">
            <el-input v-model="form.assetCode" placeholder="如 WX-2026-001" />
          </el-form-item></el-col>
          <el-col :span="12"><el-form-item label="资产名称" required>
            <el-input v-model="form.assetName" placeholder="如 XX 工艺专利" />
          </el-form-item></el-col>
          <el-col :span="12"><el-form-item label="无形资产类型">
            <el-select v-model="form.assetType" clearable style="width:100%">
              <el-option v-for="t in ASSET_TYPES" :key="t" :label="t" :value="t" />
            </el-select>
          </el-form-item></el-col>
          <el-col :span="12"><el-form-item label="取得方式">
            <el-select v-model="form.sourceType" style="width:100%">
              <el-option v-for="t in SOURCE_TYPES" :key="t" :label="t" :value="t" />
            </el-select>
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
          <el-col :span="12"><el-form-item label="资本化金额">
            <el-input-number v-model="form.capitalizationAmount" :min="0" :precision="2" :controls="false" style="width:100%" />
          </el-form-item></el-col>
          <el-col :span="12"><el-form-item label="权属权利人">
            <el-input v-model="form.owner" placeholder="如 本公司独占所有" />
          </el-form-item></el-col>
          <el-col :span="12"><el-form-item label="资本化起始月">
            <el-date-picker v-model="form.capitalizeStart" type="month" value-format="YYYY-MM" style="width:100%" />
          </el-form-item></el-col>
          <el-col :span="12"><el-form-item label="资本化结束月">
            <el-date-picker v-model="form.capitalizeEnd" type="month" value-format="YYYY-MM" style="width:100%" />
          </el-form-item></el-col>
          <el-col :span="12"><el-form-item label="开始使用月">
            <el-date-picker v-model="form.useDate" type="month" value-format="YYYY-MM" style="width:100%" />
          </el-form-item></el-col>
          <el-col :span="12"><el-form-item label="摊销年限（月）">
            <el-input-number v-model="form.usefulLife" :min="1" :step="12" style="width:100%" />
          </el-form-item></el-col>
          <el-col :span="12"><el-form-item label="摊销方法">
            <el-select v-model="form.amortizationMethod" style="width:100%">
              <el-option label="直线法" value="直线法" />
              <el-option label="产量法" value="产量法" />
              <el-option label="不摊销" value="不摊销" />
            </el-select>
          </el-form-item></el-col>
          <el-col :span="12"><el-form-item label="状态">
            <el-select v-model="form.status" style="width:100%">
              <el-option v-for="s in STATUS_OPTIONS" :key="s" :label="s" :value="s" />
            </el-select>
          </el-form-item></el-col>
          <el-col :span="12"><el-form-item label="累计摊销（元）">
            <el-input-number v-model="form.accumulatedAmortization" :min="0" :precision="2" :controls="false" style="width:100%" />
          </el-form-item></el-col>
          <el-col :span="12"><el-form-item label="账面净值（元）">
            <el-input-number v-model="form.netValue" :min="0" :precision="2" :controls="false" style="width:100%" />
          </el-form-item></el-col>
          <el-col :span="12"><el-form-item label="权属证书号">
            <el-input v-model="form.certificateNo" placeholder="如 ZL2026xxxxxxx" />
          </el-form-item></el-col>
          <el-col :span="12">
            <el-form-item label=" ">
              <el-button size="small" @click="recalc">按年限测算摊销与净值</el-button>
            </el-form-item>
          </el-col>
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

export default IntangibleAssetPage;
