// 多口径报表：企业研发费用多口径汇总，含委外、其他费用合规检查
import { http } from '/js/api.js';

const { ref, computed, onMounted } = Vue;

const ReportPage = {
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

    function pct(part, whole) {
      if (!whole) return '0.00%';
      return ((part / whole) * 100).toFixed(2) + '%';
    }

    return { loading, data, totals, projects, load, fmt, pct };
  },
  template: `
  <div v-loading="loading">
    <el-card class="page-card" shadow="never">
      <template #header>
        <div class="card-header">
          <span>多口径汇总</span>
          <el-button size="small" @click="load">刷新</el-button>
        </div>
      </template>
      <el-descriptions :column="3" border>
        <el-descriptions-item label="研发项目数">{{ data ? data.projectCount : 0 }}</el-descriptions-item>
        <el-descriptions-item label="研发费用总额">{{ fmt(totals.expenseTotal) }} 元</el-descriptions-item>
        <el-descriptions-item label="加计扣除基数(K)">{{ fmt(totals.caliberK) }} 元</el-descriptions-item>
        <el-descriptions-item label="口径 G">{{ fmt(totals.caliberG) }} 元</el-descriptions-item>
        <el-descriptions-item label="口径 R">{{ fmt(totals.caliberR) }} 元</el-descriptions-item>
        <el-descriptions-item label="其他费用占比">
          {{ pct(totals.otherExpense, totals.expenseTotal) }}
          <el-tag v-if="totals.otherExpenseOverCap" type="danger" size="small" style="margin-left:6px">超限</el-tag>
        </el-descriptions-item>
      </el-descriptions>
    </el-card>

    <el-card class="page-card" shadow="never">
      <template #header>
        <div class="card-header"><span>合规检查</span></div>
      </template>
      <el-alert v-if="totals.otherExpenseOverCap" type="warning" :closable="false" show-icon
                title="其他费用超过研发费用总额的 20%，超出部分不得加计扣除，请调整归集口径。" />
      <el-alert v-else type="success" :closable="false" show-icon
                title="其他费用未超过 20% 上限，归集口径合规。" />
      <div style="margin-top:12px;line-height:2">
        <div>委外研发费：<b>{{ fmt(totals.commissionedExpense) }} 元</b>，计入上限(80%)：<b>{{ fmt(totals.commissionedCapped) }} 元</b></div>
        <div>其他费用：<b>{{ fmt(totals.otherExpense) }} 元</b>，上限(20%)：<b>{{ fmt(totals.otherExpenseCap) }} 元</b></div>
      </div>
    </el-card>

    <el-card class="page-card" shadow="never">
      <template #header>
        <div class="card-header"><span>项目明细</span></div>
      </template>
      <el-table :data="projects" border stripe empty-text="暂无项目数据">
        <el-table-column prop="projectName" label="项目名称" min-width="180" show-overflow-tooltip />
        <el-table-column label="费用总额" width="120" align="right">
          <template #default="{ row }">{{ fmt(row.expenseTotal) }}</template>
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
        <el-table-column label="委外费" width="110" align="right">
          <template #default="{ row }">{{ fmt(row.commissionedExpense) }}</template>
        </el-table-column>
        <el-table-column label="其他费用" width="110" align="right">
          <template #default="{ row }">
            <span :style="{ color: row.otherExpenseOverCap ? '#EF4444' : 'inherit' }">
              {{ fmt(row.otherExpense) }}
            </span>
          </template>
        </el-table-column>
      </el-table>
    </el-card>
  </div>
  `,
};

export default ReportPage;
