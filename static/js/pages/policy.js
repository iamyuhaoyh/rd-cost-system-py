// 政策问答：政策问答的新增、编辑、删除，按关键词搜索
import { http, canModify } from '/js/api.js';

const { ref, reactive, onMounted, computed } = Vue;

const PolicyPage = {
  setup() {
    const loading = ref(false);
    const list = ref([]);
    const total = ref(0);
    const query = reactive({ keyword: '', page: 1, size: 10 });
    const dialogVisible = ref(false);
    const saving = ref(false);

    const form = reactive({ id: null, question: '', answer: '' });

    // 页面级权限：政策问答修改权 = 管理员/财务负责人，研发管理员与普通用户只读
    const canEdit = computed(() => canModify('policy'));

    async function load() {
      loading.value = true;
      try {
        const data = await http.get('/api/policy/list', {
          keyword: query.keyword, page: query.page, size: query.size,
        });
        list.value = data.records || [];
        total.value = data.total || 0;
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '加载失败');
      } finally {
        loading.value = false;
      }
    }

    function search() {
      query.page = 1;
      load();
    }

    function openAdd() {
      Object.assign(form, { id: null, question: '', answer: '' });
      dialogVisible.value = true;
    }

    function openEdit(row) {
      Object.assign(form, { id: row.id, question: row.question || '', answer: row.answer || '' });
      dialogVisible.value = true;
    }

    async function save() {
      if (!form.question) {
        ElementPlus.ElMessage.warning('请输入问题');
        return;
      }
      saving.value = true;
      try {
        const payload = { ...form };
        if (form.id) {
          await http.put('/api/policy', payload);
          ElementPlus.ElMessage.success('更新成功');
        } else {
          await http.post('/api/policy', payload);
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
        await ElementPlus.ElMessageBox.confirm(`确认删除该问答吗？`, '提示', { type: 'warning' });
        await http.del('/api/policy/' + row.id);
        ElementPlus.ElMessage.success('删除成功');
        load();
      } catch (e) {
        if (e !== 'cancel' && e && e.message) ElementPlus.ElMessage.error(e.message || '删除失败');
      }
    }

    onMounted(load);

    return { loading, list, total, query, dialogVisible, saving, form,
             canEdit, load, search, openAdd, openEdit, save, remove };
  },
  template: `
  <el-card class="page-card" shadow="never">
    <template #header>
      <div class="card-header">
        <span>政策问答</span>
        <el-button type="primary" :disabled="!canEdit" @click="openAdd">新增问答</el-button>
      </div>
    </template>
    <div class="page-toolbar">
      <el-input v-model="query.keyword" placeholder="问题 / 答案关键词" clearable style="width:280px"
                @keyup.enter="search" />
      <el-button type="primary" @click="search">查询</el-button>
    </div>
    <el-table :data="list" border stripe v-loading="loading" empty-text="暂无政策问答">
      <el-table-column prop="question" label="问题" min-width="200" show-overflow-tooltip />
      <el-table-column prop="answer" label="解答" min-width="300" show-overflow-tooltip />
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

    <el-dialog v-model="dialogVisible" :title="form.id ? '编辑问答' : '新增问答'" width="560px">
      <el-form :model="form" label-width="70px" :disabled="!canEdit">
        <el-form-item label="问题">
          <el-input v-model="form.question" type="textarea" :rows="3" placeholder="请输入问题" />
        </el-form-item>
        <el-form-item label="解答">
          <el-input v-model="form.answer" type="textarea" :rows="6" placeholder="请输入解答" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="dialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="save">确定</el-button>
      </template>
    </el-dialog>
  </el-card>
  `,
};

export default PolicyPage;
