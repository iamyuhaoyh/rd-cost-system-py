// 研发费用会计配置：费用单据/记账凭证编号格式 + 三级研发费用会计科目（系统参数配置页签）。
import { http, canModify } from '/js/api.js';

const { ref, onMounted, computed } = Vue;

const ExpenseAccountPage = {
  setup() {
    const loading = ref(false);
    const saving = ref(false);
    const billNoFormat = ref('');
    const voucherNoFormat = ref('');
    const previewBillNo = ref('');
    const previewVoucherNo = ref('');
    const subjects = ref([]);
    const customTypes = ref([]);
    const subtypes = ref([]);
    const activeSubtypeType = ref('直接投入费用');
    const canEdit = computed(() => canModify('config'));
    // 按费用类别分组展示明细子类，组内按排序号/新增顺序排列
    const subtypesByType = computed(() => {
      const groups = {};
      (customTypes.value || []).forEach((t) => { groups[t] = []; });
      subtypes.value.forEach((s) => {
        (groups[s.expenseType] = groups[s.expenseType] || []).push(s);
      });
      Object.keys(groups).forEach((t) => {
        groups[t].sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0)
          || (a.id || 0) - (b.id || 0));
      });
      return groups;
    });

    const formatHelp = '可用占位符：{YYYY} 年、{YY} 两位年、{MM} 月、{DD} 日、{YYYYMM}/{YYMM}/{YYYYMMDD} 组合日期、{SEQ} 流水、{SEQ2}/{SEQ3}/{SEQ4} 补零流水；未写流水占位符时自动追加 -NNN。';

    async function load() {
      loading.value = true;
      try {
        const d = await http.get('/api/expense-account/config');
        billNoFormat.value = d.billNoFormat || '';
        voucherNoFormat.value = d.voucherNoFormat || '';
        previewBillNo.value = d.previewBillNo || '';
        previewVoucherNo.value = d.previewVoucherNo || '';
        subjects.value = (d.subjects || []).map((s) => ({
          id: s.id, level1: s.level1, level2: s.level2, level3: s.level3,
          sortOrder: s.sortOrder || 0, isActive: !!s.isActive,
        }));
        customTypes.value = (d.customTypes || []).length
          ? d.customTypes.slice()
          : ['直接投入费用', '委外研发费', '新产品设计费', '其他费用'];
        subtypes.value = (d.subtypes || []).map((s) => ({
          id: s.id, expenseType: s.expenseType, subType: s.subType,
          sortOrder: s.sortOrder || 0, isActive: !!s.isActive,
        }));
      } catch (e) { ElementPlus.ElMessage.error(e.message || '加载失败'); }
      finally { loading.value = false; }
    }

    function subjectName(row) {
      return [row.level1, row.level2, row.level3].filter(Boolean).join('-');
    }
    function addSubject() {
      subjects.value.push({ id: null, level1: '研发支出', level2: '费用化支出',
        level3: '', sortOrder: subjects.value.length + 1, isActive: true });
    }
    function removeSubject(i) { subjects.value.splice(i, 1); }
    function addSubtype(type) {
      const list = subtypesByType.value[type] || [];
      subtypes.value.push({
        id: null, expenseType: type, subType: '',
        sortOrder: list.length + 1, isActive: true,
      });
    }
    function removeSubtype(type, index) {
      const target = (subtypesByType.value[type] || [])[index];
      if (!target) return;
      const idx = subtypes.value.findIndex((s) => s === target
        || (s.id && target.id && s.id === target.id));
      if (idx >= 0) subtypes.value.splice(idx, 1);
    }

    async function save() {
      if (!billNoFormat.value.trim() || !voucherNoFormat.value.trim()) {
        ElementPlus.ElMessage.warning('编号格式不能为空'); return;
      }
      if ((subjects.value || []).some((s) => !s.level1 || !s.level2 || !s.level3)) {
        ElementPlus.ElMessage.warning('会计科目须填写完整的一级、二级、三级科目'); return;
      }
      if ((subtypes.value || []).some((s) => !s.subType || !s.expenseType)) {
        ElementPlus.ElMessage.warning('明细子类须填写子类名称'); return;
      }
      saving.value = true;
      try {
        await http.put('/api/expense-account/config', {
          billNoFormat: billNoFormat.value.trim(),
          voucherNoFormat: voucherNoFormat.value.trim(),
          subjects: subjects.value.map((s) => ({ ...s, isActive: s.isActive ? 1 : 0 })),
          subtypes: subtypes.value.map((s) => ({ ...s, isActive: s.isActive ? 1 : 0 })),
        });
        ElementPlus.ElMessage.success('研发费用会计配置已保存');
        await load();
      } catch (e) { ElementPlus.ElMessage.error(e.message || '保存失败'); }
      finally { saving.value = false; }
    }

    onMounted(load);

    return {
      loading, saving, canEdit, billNoFormat, voucherNoFormat,
      previewBillNo, previewVoucherNo, subjects, formatHelp,
      subjectName, addSubject, removeSubject, save, load,
      customTypes, subtypes, activeSubtypeType, subtypesByType, addSubtype, removeSubtype,
    };
  },
  template: `
  <el-card class="page-card" shadow="never" v-loading="loading">
    <template #header>
      <div class="card-header">
        <span>研发费用会计配置</span>
        <el-button type="primary" :loading="saving" :disabled="!canEdit" @click="save">保存配置</el-button>
      </div>
    </template>
    <el-alert type="info" :closable="false" show-icon style="margin-bottom:16px"
      title="此处维护费用归集单的单据编号、记账凭证号生成格式、归集单「会计科目」下拉可选的三级科目，以及六类归集单「明细子类」的可选项。" />

    <el-divider content-position="left">① 费用单据编号 / 记账凭证号格式</el-divider>
    <el-row :gutter="18">
      <el-col :span="12">
        <el-form-item label="费用单据编号格式" label-width="150px">
          <el-input v-model="billNoFormat" :disabled="!canEdit" placeholder="如 FY-{YYYYMM}-{SEQ3}" />
        </el-form-item>
      </el-col>
      <el-col :span="12">
        <el-form-item label="记账凭证号格式" label-width="150px">
          <el-input v-model="voucherNoFormat" :disabled="!canEdit" placeholder="如 记-{YYYYMM}-{SEQ3}" />
        </el-form-item>
      </el-col>
    </el-row>
    <div style="color:var(--rd-muted);font-size:12px;margin:-2px 0 10px">{{ formatHelp }}</div>
    <el-alert type="success" :closable="false" show-icon style="margin-bottom:18px"
      :title="'下一个编号预览：' + (previewBillNo || '—') + '　/　' + (previewVoucherNo || '—')" />

    <el-divider content-position="left">② 研发费用会计科目（三级）</el-divider>
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
      <span style="color:var(--rd-muted);font-size:12px">停用科目不在归集单下拉中显示；已保存的历史科目不受影响。</span>
      <el-button size="small" :disabled="!canEdit" @click="addSubject">+ 新增科目</el-button>
    </div>
    <el-table :data="subjects" border size="small">
      <el-table-column label="一级科目" width="180">
        <template #default="{row}"><el-input v-model="row.level1" size="small" :disabled="!canEdit" /></template>
      </el-table-column>
      <el-table-column label="二级科目" width="180">
        <template #default="{row}"><el-input v-model="row.level2" size="small" :disabled="!canEdit" /></template>
      </el-table-column>
      <el-table-column label="三级科目" min-width="200">
        <template #default="{row}"><el-input v-model="row.level3" size="small" :disabled="!canEdit" placeholder="如 科研人工费" /></template>
      </el-table-column>
      <el-table-column label="科目全名" min-width="240">
        <template #default="{row}"><code>{{ subjectName(row) }}</code></template>
      </el-table-column>
      <el-table-column label="排序" width="100">
        <template #default="{row}"><el-input-number v-model="row.sortOrder" :min="0" size="small" controls-position="right" :disabled="!canEdit" /></template>
      </el-table-column>
      <el-table-column label="启用" width="80" align="center">
        <template #default="{row}"><el-switch v-model="row.isActive" :disabled="!canEdit" /></template>
      </el-table-column>
      <el-table-column label="操作" width="80" align="center">
        <template #default="{row,$index}">
          <el-button size="small" type="danger" text :disabled="!canEdit" @click="removeSubject($index)">删除</el-button>
        </template>
      </el-table-column>
    </el-table>
    <el-empty v-if="!subjects.length" description="暂无会计科目，点击右上角新增" />

    <el-divider content-position="left">③ 归集单明细子类（六类可自主设置）</el-divider>
    <div style="color:var(--rd-muted);font-size:12px;margin-bottom:10px">
      维护「直接投入费用 / 委外研发费 / 新产品设计费 / 其他费用 / 折旧费用 / 无形资产摊销」归集单中「明细子类」的下拉选项；停用项不在归集单显示，已保存的历史单据不受影响。
    </div>
    <el-tabs v-model="activeSubtypeType" type="card">
      <el-tab-pane v-for="t in customTypes" :key="t" :label="t" :name="t">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
          <span style="color:var(--rd-muted);font-size:12px">共 {{ (subtypesByType[t] || []).length }} 项</span>
          <el-button size="small" :disabled="!canEdit" @click="addSubtype(t)">+ 新增子类</el-button>
        </div>
        <el-table :data="subtypesByType[t] || []" border size="small">
          <el-table-column label="明细子类" min-width="240">
            <template #default="{row}"><el-input v-model="row.subType" size="small" :disabled="!canEdit" placeholder="如 直接材料" /></template>
          </el-table-column>
          <el-table-column label="排序" width="120">
            <template #default="{row}"><el-input-number v-model="row.sortOrder" :min="0" size="small" controls-position="right" :disabled="!canEdit" /></template>
          </el-table-column>
          <el-table-column label="启用" width="90" align="center">
            <template #default="{row}"><el-switch v-model="row.isActive" :disabled="!canEdit" /></template>
          </el-table-column>
          <el-table-column label="操作" width="90" align="center">
            <template #default="{row,$index}">
              <el-button size="small" type="danger" text :disabled="!canEdit" @click="removeSubtype(t, $index)">删除</el-button>
            </template>
          </el-table-column>
        </el-table>
        <el-empty v-if="!(subtypesByType[t] || []).length" description="暂无明细子类，点击右上角新增" />
      </el-tab-pane>
    </el-tabs>
  </el-card>
  `,
};

export default ExpenseAccountPage;
