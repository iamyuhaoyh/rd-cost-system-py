// 系统配置：其他费用限额比例等关键参数（管理员可改）
import { http, canModify } from '/js/api.js';

const { ref, reactive, onMounted, computed } = Vue;

const ConfigPage = {
  setup() {
    const loading = ref(false);
    const saving = ref(false);
    const configs = ref([]);
    const canEdit = computed(() => canModify('config'));

    // 展示元信息：中文名、单位、说明
    const meta = {
      other_expense_ratio: { label: '其他费用限额比例', unit: '比例 (0~1)', hint: '财税〔2015〕119号规定不超过 10%，即 0.10', type: 'ratio' },
      commissioned_ratio: { label: '委外研发费用计入比例', unit: '比例 (0~1)', hint: '委外研发费按 80% 计入，即 0.80', type: 'ratio' },
      daily_hours_alert: { label: '每日工时提醒阈值', unit: '小时', hint: '应填日有效考勤工时基线（默认8h），超出部分按加班登记', type: 'number' },
      hour_allocation_caliber: {
        label: '人员人工分摊口径', unit: '', type: 'select',
        hint: 'attendance=按实际考勤工时（含审批加班，推荐）；institutional=按制度工时（出勤日×每日阈值）。月度工时单锁定后不可变更。',
        options: [
          { value: 'attendance', label: '实际考勤工时（推荐）' },
          { value: 'institutional', label: '制度工时（对照口径）' },
        ],
      },
    };

    async function load() {
      loading.value = true;
      try {
        const data = await http.get('/api/config/list');
        // work_content_catalog 由「研发内容设置」维护；编号格式由「研发费用会计配置」维护，此处不重复展示
        configs.value = (data.configs || []).filter((c) =>
          c.configKey !== 'work_content_catalog'
          && c.configKey !== 'expense_bill_no_format'
          && c.configKey !== 'expense_voucher_no_format',
        ).map((c) => ({
          ...c,
          label: (meta[c.configKey] && meta[c.configKey].label) || c.configKey,
          unit: (meta[c.configKey] && meta[c.configKey].unit) || '',
          hint: (meta[c.configKey] && meta[c.configKey].hint) || c.description || '',
          editValue: c.configValue,
        }));
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '加载失败');
      } finally {
        loading.value = false;
      }
    }

    async function save(row) {
      if (row.editValue === undefined || row.editValue === null || String(row.editValue).trim() === '') {
        ElementPlus.ElMessage.warning('配置值不能为空');
        return;
      }
      saving.value = true;
      try {
        await http.put('/api/config', { configKey: row.configKey, configValue: row.editValue });
        ElementPlus.ElMessage.success('已保存：' + row.label);
        await load();
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '保存失败');
      } finally {
        saving.value = false;
      }
    }

    onMounted(load);
    return { loading, saving, configs, canEdit, meta, load, save };
  },
  template: `
  <el-card class="page-card" shadow="never" v-loading="loading">
    <template #header>
      <div class="card-header">
        <span>系统配置</span>
      </div>
    </template>
    <el-alert type="info" :closable="false" show-icon style="margin-bottom:18px"
      title="关键参数集中管理：修改后即时影响全系统的预警与归集计算，请谨慎调整。" />
    <el-table :data="configs" border stripe>
      <el-table-column prop="label" label="配置项" width="220" />
      <el-table-column prop="configKey" label="参数键" width="200">
        <template #default="{ row }"><code>{{ row.configKey }}</code></template>
      </el-table-column>
      <el-table-column label="当前值" width="180">
        <template #default="{ row }">
          <el-select v-if="row.configKey === 'hour_allocation_caliber'" v-model="row.editValue"
                     size="small" :disabled="!canEdit" style="width:200px">
            <el-option v-for="o in (meta[row.configKey] || {}).options || []" :key="o.value"
                       :label="o.label" :value="o.value" />
          </el-select>
          <el-input v-else v-model="row.editValue" size="small" :disabled="!canEdit" style="width:110px" />
          <span class="cfg-unit">{{ row.unit }}</span>
        </template>
      </el-table-column>
      <el-table-column prop="hint" label="说明" min-width="260" show-overflow-tooltip />
      <el-table-column label="操作" width="100" fixed="right">
        <template #default="{ row }">
          <el-button size="small" type="primary" :disabled="!canEdit" :loading="saving" @click="save(row)">保存</el-button>
        </template>
      </el-table-column>
    </el-table>
    <div class="cfg-foot">
      <p>依据：财税〔2015〕119号 — 其他相关费用总额不得超过可加计扣除研发费用总额的 <b>10%</b>。</p>
      <p>限额计算：五项费用之和 × 比例 ÷ (1 − 比例)；五项费用 = 研发费用总额 − 其他费用。</p>
    </div>
  </el-card>
  `,
};

export default ConfigPage;
