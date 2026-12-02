// 研发费用附件要求：按费用类别配置应备资料清单与关键必传项（系统参数配置页签）。
import { http, canModify } from '/js/api.js';

const { ref, reactive, onMounted, computed } = Vue;

const EXPENSE_TYPES = [
  '人员人工费用', '直接投入费用', '折旧费用', '无形资产摊销',
  '新产品设计费', '委外研发费', '其他费用',
];

const ExpenseTemplatePage = {
  setup() {
    const loading = ref(false);
    const list = ref([]);
    const dialogVisible = ref(false);
    const saving = ref(false);
    const canEdit = computed(() => canModify('expense'));
    const form = reactive({ id: null, expenseType: '', docName: '', docDesc: '', required: 0, sortOrder: 0 });

    async function load() {
      loading.value = true;
      try { list.value = await http.get('/api/expense-doc-templates'); }
      catch (e) { ElementPlus.ElMessage.error(e.message || '加载失败'); }
      finally { loading.value = false; }
    }
    function reset() {
      Object.assign(form, { id: null, expenseType: '', docName: '', docDesc: '', required: 0, sortOrder: 0 });
    }
    function openAdd(type) { reset(); if (type) form.expenseType = type; dialogVisible.value = true; }
    function openEdit(row) { Object.assign(form, row); dialogVisible.value = true; }

    async function save() {
      if (!form.expenseType || !form.docName) {
        ElementPlus.ElMessage.warning('请填写费用类别与资料名称'); return;
      }
      saving.value = true;
      try {
        await http.post('/api/expense-doc-template', { ...form });
        ElementPlus.ElMessage.success('资料模板已保存');
        dialogVisible.value = false;
        load();
      } catch (e) { ElementPlus.ElMessage.error(e.message || '保存失败'); }
      finally { saving.value = false; }
    }
    async function remove(row) {
      try {
        await ElementPlus.ElMessageBox.confirm('确认删除该资料模板项吗？', '提示', { type: 'warning' });
        await http.del('/api/expense-doc-template/' + row.id);
        ElementPlus.ElMessage.success('已删除'); load();
      } catch (e) {
        if (e !== 'cancel' && e && e.message) ElementPlus.ElMessage.error(e.message);
      }
    }
    // 按类别分组展示
    const grouped = computed(() => EXPENSE_TYPES.map((t) => ({
      type: t, items: list.value.filter((x) => x.expenseType === t),
    })).filter((g) => g.items.length));

    onMounted(load);

    return {
      loading, list, dialogVisible, saving, form, canEdit, expenseTypes: EXPENSE_TYPES,
      grouped, load, openAdd, openEdit, save, remove,
    };
  },
  template: `
  <el-card class="page-card" shadow="never">
    <template #header>
      <div class="card-header">
        <span>研发费用附件要求</span>
        <el-button type="primary" :disabled="!canEdit" @click="openAdd()">新增资料项</el-button>
      </div>
    </template>
    <el-alert type="info" :closable="false" show-icon style="margin-bottom:16px"
      title="按费用类别维护研发费用归集单的附件要求。标记为「关键必传」的资料，在对应类别归集单保存时必须在附件清单中上传，否则拦截保存。" />
    <div v-loading="loading">
      <el-card v-for="g in grouped" :key="g.type" shadow="never" style="margin-bottom:14px;border:1px solid var(--rd-line)">
        <template #header>
          <div style="display:flex;justify-content:space-between;align-items:center">
            <span style="font-weight:600">{{ g.type }} <el-tag size="small" style="margin-left:6px">{{ g.items.length }} 项</el-tag></span>
            <el-button size="small" :disabled="!canEdit" @click="openAdd(g.type)">+ 添加</el-button>
          </div>
        </template>
        <el-table :data="g.items" border size="small">
          <el-table-column label="资料名称" prop="docName" min-width="220" />
          <el-table-column label="说明" prop="docDesc" min-width="280" show-overflow-tooltip />
          <el-table-column label="是否必传" width="110">
            <template #default="{row}">
              <el-tag size="small" :type="row.required?'danger':'info'">{{ row.required?'关键必传':'可选' }}</el-tag>
            </template>
          </el-table-column>
          <el-table-column label="排序" prop="sortOrder" width="80" align="center" />
          <el-table-column label="操作" width="140">
            <template #default="{row}">
              <el-button size="small" @click="openEdit(row)">编辑</el-button>
              <el-button size="small" type="danger" :disabled="!canEdit" @click="remove(row)">删除</el-button>
            </template>
          </el-table-column>
        </el-table>
      </el-card>
      <el-empty v-if="!grouped.length" description="暂无资料模板" />
    </div>

    <el-dialog v-model="dialogVisible" :title="form.id?'编辑资料项':'新增资料项'" width="520px">
      <el-form :model="form" label-width="90px" :disabled="!canEdit">
        <el-form-item label="费用类别">
          <el-select v-model="form.expenseType" style="width:100%" placeholder="选择类别">
            <el-option v-for="t in expenseTypes" :key="t" :label="t" :value="t" />
          </el-select>
        </el-form-item>
        <el-form-item label="资料名称"><el-input v-model="form.docName" placeholder="如 工资表" /></el-form-item>
        <el-form-item label="说明"><el-input v-model="form.docDesc" type="textarea" :rows="2" /></el-form-item>
        <el-form-item label="关键必传">
          <el-switch v-model="form.required" :active-value="1" :inactive-value="0" />
          <span style="margin-left:10px;color:var(--rd-muted);font-size:12px">开启后，归集单须上传该类别资料才能保存</span>
        </el-form-item>
        <el-form-item label="排序"><el-input-number v-model="form.sortOrder" :min="0" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="dialogVisible=false">取消</el-button>
        <el-button type="primary" :loading="saving" :disabled="!canEdit" @click="save">保存</el-button>
      </template>
    </el-dialog>
  </el-card>
  `,
};

export default ExpenseTemplatePage;
