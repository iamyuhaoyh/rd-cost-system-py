// 统计看板：企业研发费用总览
import { http } from '/js/api.js';

const { ref, reactive, onMounted, computed } = Vue;

const DashboardPage = {
  setup() {
    const loading = ref(false);
    const data = ref(null);

    async function load() {
      loading.value = true;
      try {
        data.value = await http.get('/api/statistics/overview');
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '加载失败');
      } finally {
        loading.value = false;
      }
    }

    onMounted(load);

    const totals = computed(() => (data.value && data.value.totals) || {});
    const projects = computed(() => (data.value && data.value.projects) || []);

    function fmt(n) {
      if (n === undefined || n === null) return '0.00';
      return Number(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }

    return { loading, data, totals, projects, load, fmt };
  },
  template: `
  <div v-loading="loading">
    <div class="stat-grid">
      <div class="stat-card">
        <div class="stat-label">研发项目数</div>
        <div class="stat-value">{{ data ? data.projectCount : 0 }}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">研发费用总额（元）</div>
        <div class="stat-value">{{ fmt(totals.expenseTotal) }}</div>
        <div class="stat-label" style="margin-top:6px;margin-bottom:0">
          其中人工费分摊：{{ fmt(totals.laborAllocation) }}
        </div>
      </div>
      <div class="stat-card">
        <div class="stat-label">加计扣除基数（元）</div>
        <div class="stat-value">{{ fmt(totals.deductionAmount) }}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">委外研发费（元）</div>
        <div class="stat-value">{{ fmt(totals.commissionedExpense) }}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">其他费用（元）</div>
        <div class="stat-value" :class="{ danger: totals.otherExpenseOverCap }">
          {{ fmt(totals.otherExpense) }}
        </div>
        <div v-if="totals.otherExpenseOverCap" class="stat-label" style="color:#EF4444;margin-top:6px">
          ⚠ 超过 20% 上限，需调整
        </div>
      </div>
    </div>

    <el-card class="page-card" shadow="never">
      <template #header>
        <div class="card-header">
          <span>项目费用汇总</span>
          <el-button size="small" @click="load">刷新</el-button>
        </div>
      </template>
      <el-table :data="projects" border stripe empty-text="暂无项目数据">
        <el-table-column prop="projectName" label="项目名称" min-width="180" show-overflow-tooltip />
        <el-table-column label="费用总额（元）" width="130" align="right">
          <template #default="{ row }">{{ fmt(row.expenseTotal) }}</template>
        </el-table-column>
        <el-table-column label="其中人工费分摊" width="130" align="right">
          <template #default="{ row }">{{ fmt(row.laborAllocationAmount) }}</template>
        </el-table-column>
        <el-table-column label="扣除基数K" width="120" align="right">
          <template #default="{ row }">{{ fmt(row.caliberK) }}</template>
        </el-table-column>
        <el-table-column label="口径G" width="110" align="right">
          <template #default="{ row }">{{ fmt(row.caliberG) }}</template>
        </el-table-column>
        <el-table-column label="口径R" width="110" align="right">
          <template #default="{ row }">{{ fmt(row.caliberR) }}</template>
        </el-table-column>
        <el-table-column label="工时" width="90" align="right">
          <template #default="{ row }">{{ row.totalWorkHours || 0 }}</template>
        </el-table-column>
      </el-table>
    </el-card>
  </div>
  `,
};

export default DashboardPage;
