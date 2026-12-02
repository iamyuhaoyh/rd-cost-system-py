// 研发相关固定资产：列表、新增、编辑、删除
import { http, canModify } from '/js/api.js';

const { ref, reactive, onMounted, computed } = Vue;

const assetTypeOptions = ['仪器设备', '房屋建筑物', '机器设备', '电子设备', '其他'];

const AssetPage = {
  setup() {
    const loading = ref(false);
    const list = ref([]);
    const total = ref(0);
    const query = reactive({ keyword: '', assetType: '', page: 1, size: 10 });
    const dialogVisible = ref(false);
    const saving = ref(false);
    const projectOptions = ref([]);

    const form = reactive({
      id: null, assetCode: '', assetName: '', assetType: '', originalValue: 0,
      purchaseDate: '', usefulLife: 0, monthlyDepreciation: 0, projectId: null,
    });

    // 页面级权限：研发相关固定资产修改权 = 管理员/财务负责人，研发管理员等只读
    const canEdit = computed(() => canModify('asset'));

    async function load() {
      loading.value = true;
      try {
        const data = await http.get('/api/asset/list', {
          keyword: query.keyword, assetType: query.assetType,
          page: query.page, size: query.size,
        });
        list.value = data.records || [];
        total.value = data.total || 0;
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '加载失败');
      } finally {
        loading.value = false;
      }
    }

    async function loadProjects() {
      try {
        const data = await http.get('/api/project/list', { page: 1, size: 500 });
        projectOptions.value = (data.records || []).map((p) => ({ id: p.id, name: p.projectName }));
      } catch (e) {
        projectOptions.value = [];
      }
    }

    function search() {
      query.page = 1;
      load();
    }

    function openAdd() {
      Object.assign(form, {
        id: null, assetCode: '', assetName: '', assetType: '', originalValue: 0,
        purchaseDate: '', usefulLife: 0, monthlyDepreciation: 0, projectId: null,
      });
      dialogVisible.value = true;
    }

    function openEdit(row) {
      Object.assign(form, {
        id: row.id, assetCode: row.assetCode || '', assetName: row.assetName || '',
        assetType: row.assetType || '', originalValue: row.originalValue || 0,
        purchaseDate: row.purchaseDate || '', usefulLife: row.usefulLife || 0,
        monthlyDepreciation: row.monthlyDepreciation || 0, projectId: row.projectId || null,
      });
      dialogVisible.value = true;
    }

    async function save() {
      if (!form.assetName) {
        ElementPlus.ElMessage.warning('请输入资产名称');
        return;
      }
      saving.value = true;
      try {
        const payload = { ...form };
        if (form.id) {
          await http.put('/api/asset', payload);
          ElementPlus.ElMessage.success('更新成功');
        } else {
          await http.post('/api/asset', payload);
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
        await ElementPlus.ElMessageBox.confirm(`确认删除资产「${row.assetName}」吗？`, '提示', { type: 'warning' });
        await http.del('/api/asset/' + row.id);
        ElementPlus.ElMessage.success('删除成功');
        load();
      } catch (e) {
        if (e !== 'cancel' && e && e.message) ElementPlus.ElMessage.error(e.message || '删除失败');
      }
    }

    function fmt(n) {
      if (n === undefined || n === null) return '0.00';
      return Number(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }

    onMounted(() => {
      load();
      loadProjects();
    });

    return { loading, list, total, query, dialogVisible, saving, form,
             assetTypeOptions, projectOptions, canEdit,
             load, search, openAdd, openEdit, save, remove, fmt };
  },
  template: `
  <el-card class="page-card" shadow="never">
    <template #header>
      <div class="card-header">
        <span>研发相关固定资产</span>
        <el-button type="primary" :disabled="!canEdit" @click="openAdd">新增资产</el-button>
      </div>
    </template>
    <div class="page-toolbar">
      <el-input v-model="query.keyword" placeholder="资产名称" clearable style="width:200px"
                @keyup.enter="search" />
      <el-select v-model="query.assetType" placeholder="资产类型" clearable
                 style="width:150px" @change="search">
        <el-option v-for="t in assetTypeOptions" :key="t" :label="t" :value="t" />
      </el-select>
      <el-button type="primary" @click="search">查询</el-button>
    </div>
    <el-table :data="list" border stripe v-loading="loading" empty-text="暂无资产">
      <el-table-column prop="assetCode" label="资产编号" width="120" />
      <el-table-column prop="assetName" label="资产名称" min-width="140" show-overflow-tooltip />
      <el-table-column prop="assetType" label="类型" width="110" />
      <el-table-column label="原值（元）" width="120" align="right">
        <template #default="{ row }">{{ fmt(row.originalValue) }}</template>
      </el-table-column>
      <el-table-column label="月折旧（元）" width="120" align="right">
        <template #default="{ row }">{{ fmt(row.monthlyDepreciation) }}</template>
      </el-table-column>
      <el-table-column prop="purchaseDate" label="购置日期" width="120" />
      <el-table-column label="操作" width="150" fixed="right">
        <template #default="{ row }">
          <el-button size="small" type="primary" :disabled="!canEdit" @click="openEdit(row)">编辑</el-button>
          <el-button size="small" type="danger" :disabled="!canEdit" @click="remove(row)">删除</el-button>
        </template>
      </el-table-column>
    </el-table>
    <div class="pagination-wrap">
      <el-pagination background layout="total, prev, pager, next"
                     :total="total" :current-page="query.page" :page-size="query.size"
                     @current-change="(p) => { query.page = p; load(); }" />
    </div>

    <el-dialog v-model="dialogVisible" :title="form.id ? '编辑资产' : '新增资产'" width="540px">
      <el-form :model="form" label-width="90px" :disabled="!canEdit">
        <el-row :gutter="16">
          <el-col :span="12">
            <el-form-item label="资产编号">
              <el-input v-model="form.assetCode" placeholder="资产编号" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="资产名称">
              <el-input v-model="form.assetName" placeholder="请输入资产名称" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="资产类型">
              <el-select v-model="form.assetType" placeholder="选择类型" style="width:100%">
                <el-option v-for="t in assetTypeOptions" :key="t" :label="t" :value="t" />
              </el-select>
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="原值（元）">
              <el-input-number v-model="form.originalValue" :min="0" :precision="2"
                               controls-position="right" style="width:100%" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="购置日期">
              <el-date-picker :editable="true" v-model="form.purchaseDate" type="date" value-format="YYYY-MM-DD"
                              placeholder="选择或输入，如 2026-11-25" style="width:100%" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="使用年限">
              <el-input-number v-model="form.usefulLife" :min="0" controls-position="right" style="width:100%" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="月折旧（元）">
              <el-input-number v-model="form.monthlyDepreciation" :min="0" :precision="2"
                               controls-position="right" style="width:100%" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="使用项目">
              <el-select v-model="form.projectId" clearable filterable placeholder="选择项目" style="width:100%">
                <el-option v-for="p in projectOptions" :key="p.id" :label="p.name" :value="p.id" />
              </el-select>
            </el-form-item>
          </el-col>
        </el-row>
      </el-form>
      <template #footer>
        <el-button @click="dialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="save">确定</el-button>
      </template>
    </el-dialog>
  </el-card>
  `,
};

export default AssetPage;
