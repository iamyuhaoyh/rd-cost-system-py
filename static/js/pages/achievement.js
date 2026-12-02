// 成果管理：研发成果登记与资料上传。成果类型、关联项目/完成人、证书与成果文件附件。
import { http, canModify, getToken } from '/js/api.js';

const { ref, reactive, onMounted, computed } = Vue;

const AchievementPage = {
  setup() {
    const loading = ref(false);
    const list = ref([]);
    const total = ref(0);
    const query = reactive({ keyword: '', achievementType: '', projectId: '', page: 1, size: 10 });
    const dialogVisible = ref(false);
    const detailVisible = ref(false);
    const saving = ref(false);
    const current = ref(null);
    const projectOptions = ref([]);
    const personOptions = ref([]);

    const form = reactive({
      id: null, achievementName: '', achievementType: '', achievementCode: '',
      projectIds: [], personIds: [], completeDate: '', description: '', attachments: [],
    });

    // 成果类型（可选择也可自定义输入）
    const TYPE_OPTIONS = [
      '专利', '软件著作权', '论文', '新产品', '新工艺', '技术标准', '科技奖励', '其他',
    ];
    // 附件分类：证书 / 验收报告 / 成果文件
    const ATTACHMENT_CATEGORIES = ['成果证书', '验收/鉴定报告', '成果文件', '其他资料'];

    const canEdit = computed(() => canModify('achievement'));

    function parseJson(raw) {
      if (Array.isArray(raw)) return raw;
      if (!raw) return [];
      try {
        const v = JSON.parse(raw);
        return Array.isArray(v) ? v : [];
      } catch (e) {
        return [];
      }
    }

    const typeTag = (v) => {
      if (v === '专利' || v === '科技奖励') return 'danger';
      if (v === '软件著作权' || v === '新产品') return 'warning';
      return 'info';
    };
    const attachmentCount = (row) => parseJson(row.attachments).length;
    // 多对多：一个成果可关联多个项目；兼容历史单值 projectId
    const projectNames = (row) => {
      const ids = (row.projectIds && row.projectIds.length)
        ? row.projectIds
        : (row.projectId ? [row.projectId] : []);
      if (!ids.length) return '—';
      return ids.map((id) => {
        const p = projectOptions.value.find((x) => x.id === id);
        return p ? p.name : ('#' + id);
      }).join('、');
    };
    // 完成人可多选：优先读关联表返回的 personIds，兼容历史单值 personId
    const personNames = (row) => {
      const ids = (row.personIds && row.personIds.length)
        ? row.personIds
        : (row.personId ? [row.personId] : []);
      if (!ids.length) return '—';
      return ids.map((id) => {
        const p = personOptions.value.find((x) => x.id === id);
        return p ? p.name : ('#' + id);
      }).join('、');
    };

    // ---------- 附件 ----------
    function uploadAttachment(file, category) {
      const fd = new FormData();
      fd.append('file', file);
      return fetch('/api/file/upload', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + getToken() },
        body: fd,
      })
        .then((res) => res.json())
        .then((data) => {
          if (data.code !== 200) throw new Error(data.message || '上传失败');
          form.attachments.push({
            category: category,
            name: data.data.originalName || file.name,
            url: data.data.url,
            size: data.data.size,
          });
          ElementPlus.ElMessage.success('附件上传成功');
        })
        .catch((e) => ElementPlus.ElMessage.error(e.message || '附件上传失败'));
    }
    function makeUploadHandler(category) {
      return (options) => uploadAttachment(options.file, category).then(() => {
        if (options.onSuccess) options.onSuccess();
      });
    }
    function removeAttachment(index) {
      form.attachments.splice(index, 1);
    }
    function attachmentsOf(category) {
      const out = [];
      (form.attachments || []).forEach((a, idx) => {
        if ((a.category || '其他资料') === category) out.push({ ...a, idx });
      });
      return out;
    }
    function fmtSize(n) {
      if (!n && n !== 0) return '';
      return n < 1024 ? n + ' B' : (n / 1024).toFixed(1) + ' KB';
    }

    async function load() {
      loading.value = true;
      try {
        const data = await http.get('/api/achievement/list', {
          keyword: query.keyword, achievementType: query.achievementType,
          projectId: query.projectId, page: query.page, size: query.size,
        });
        list.value = data.records || [];
        total.value = data.total || 0;
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '加载失败');
      } finally {
        loading.value = false;
      }
    }

    async function loadRefs() {
      try {
        const [pr, pe] = await Promise.all([
          http.get('/api/project/list', { page: 1, size: 500 }),
          http.get('/api/person/list', { page: 1, size: 500 }),
        ]);
        projectOptions.value = (pr.records || []).map((p) => ({ id: p.id, name: p.projectName }));
        personOptions.value = (pe.records || []).map((p) => ({ id: p.id, name: p.name }));
      } catch (e) {
        projectOptions.value = [];
        personOptions.value = [];
      }
    }

    function search() {
      query.page = 1;
      load();
    }

    function resetForm() {
      Object.assign(form, {
        id: null, achievementName: '', achievementType: '', achievementCode: '',
        projectIds: [], personIds: [], completeDate: '', description: '', attachments: [],
      });
    }

    function openAdd() {
      resetForm();
      loadRefs();
      dialogVisible.value = true;
    }

    function openEdit(row) {
      resetForm();
      Object.assign(form, {
        id: row.id, achievementName: row.achievementName || '',
        achievementType: row.achievementType || '', achievementCode: row.achievementCode || '',
        projectIds: row.projectIds || (row.projectId ? [row.projectId] : []),
        personIds: row.personIds || (row.personId ? [row.personId] : []),
        completeDate: row.completeDate || '', description: row.description || '',
        attachments: parseJson(row.attachments),
      });
      loadRefs();
      dialogVisible.value = true;
    }

    function showDetail(row) {
      current.value = row;
      detailVisible.value = true;
    }

    async function save() {
      if (!form.achievementName) {
        ElementPlus.ElMessage.warning('请输入成果名称');
        return;
      }
      saving.value = true;
      try {
        const payload = { ...form };
        if (form.id) {
          await http.put('/api/achievement', payload);
          ElementPlus.ElMessage.success('更新成功');
        } else {
          await http.post('/api/achievement', payload);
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
        await ElementPlus.ElMessageBox.confirm(`确认删除成果「${row.achievementName}」吗？相关附件将一并清理。`, '提示', { type: 'warning' });
        await http.del('/api/achievement/' + row.id);
        ElementPlus.ElMessage.success('删除成功');
        load();
      } catch (e) {
        if (e !== 'cancel' && e && e.message) ElementPlus.ElMessage.error(e.message || '删除失败');
      }
    }

    onMounted(() => { load(); loadRefs(); });

    return {
      loading, list, total, query, dialogVisible, detailVisible, saving, form, current,
      TYPE_OPTIONS, attachmentCategories: ATTACHMENT_CATEGORIES, projectOptions, personOptions,
      canEdit, load, search, openAdd, openEdit, showDetail, save, remove,
      parseJson, typeTag, attachmentCount, projectNames, personNames,
      makeUploadHandler, removeAttachment, attachmentsOf, fmtSize,
    };
  },
  template: `
  <el-card class="page-card" shadow="never">
    <template #header>
      <div class="card-header">
        <span>成果管理</span>
        <el-button type="primary" :disabled="!canEdit" @click="openAdd">登记成果</el-button>
      </div>
    </template>
    <div class="page-toolbar">
      <el-input v-model="query.keyword" placeholder="成果名称 / 编号" clearable style="width:200px"
                @keyup.enter="search" />
      <el-select v-model="query.achievementType" placeholder="成果类型" clearable style="width:150px" @change="search">
        <el-option v-for="t in TYPE_OPTIONS" :key="t" :label="t" :value="t" />
      </el-select>
      <el-select v-model="query.projectId" placeholder="关联项目" clearable filterable style="width:200px" @change="search">
        <el-option v-for="p in projectOptions" :key="p.id" :label="p.name" :value="p.id" />
      </el-select>
      <el-button type="primary" @click="search">查询</el-button>
    </div>
    <el-table :data="list" border stripe v-loading="loading" empty-text="暂无成果">
      <el-table-column prop="achievementCode" label="成果编号" width="130" />
      <el-table-column prop="achievementName" label="成果名称" min-width="180" show-overflow-tooltip />
      <el-table-column label="类型" width="110">
        <template #default="{ row }">
          <el-tag v-if="row.achievementType" size="small" :type="typeTag(row.achievementType)">{{ row.achievementType }}</el-tag>
          <span v-else>—</span>
        </template>
      </el-table-column>
      <el-table-column label="关联项目" min-width="150" show-overflow-tooltip>
        <template #default="{ row }">{{ projectNames(row) }}</template>
      </el-table-column>
      <el-table-column label="完成人" min-width="150" show-overflow-tooltip>
        <template #default="{ row }">{{ personNames(row) }}</template>
      </el-table-column>
      <el-table-column prop="completeDate" label="完成日期" width="120" />
      <el-table-column label="附件" width="70" align="center">
        <template #default="{ row }">{{ attachmentCount(row) }}</template>
      </el-table-column>
      <el-table-column label="操作" width="220" fixed="right">
        <template #default="{ row }">
          <el-button size="small" @click="showDetail(row)">详情</el-button>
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

    <el-dialog v-model="dialogVisible" :title="form.id ? '编辑成果' : '登记成果'" width="760px"
               top="8vh" destroy-on-close>
      <el-form :model="form" label-width="96px" :disabled="!canEdit">
        <el-row :gutter="16">
          <el-col :span="16">
            <el-form-item label="成果名称">
              <el-input v-model="form.achievementName" placeholder="请输入成果名称" />
            </el-form-item>
          </el-col>
          <el-col :span="8">
            <el-form-item label="成果编号">
              <el-input v-model="form.achievementCode" placeholder="专利号/登记号等" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="成果类型">
              <el-select v-model="form.achievementType" placeholder="请选择" clearable filterable
                         allow-create default-first-option style="width:100%">
                <el-option v-for="t in TYPE_OPTIONS" :key="t" :label="t" :value="t" />
              </el-select>
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="完成日期">
              <el-date-picker :editable="true" v-model="form.completeDate" type="date" value-format="YYYY-MM-DD"
                              placeholder="选择或输入，如 2026-11-25" style="width:100%" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="关联项目">
              <el-select v-model="form.projectIds" multiple placeholder="可关联多个项目" clearable
                         filterable collapse-tags collapse-tags-tooltip style="width:100%">
                <el-option v-for="p in projectOptions" :key="p.id" :label="p.name" :value="p.id" />
              </el-select>
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="完成人">
              <el-select v-model="form.personIds" multiple placeholder="可多选完成人" clearable filterable
                         collapse-tags collapse-tags-tooltip style="width:100%">
                <el-option v-for="p in personOptions" :key="p.id" :label="p.name" :value="p.id" />
              </el-select>
            </el-form-item>
          </el-col>
          <el-col :span="24">
            <el-form-item label="成果描述">
              <el-input v-model="form.description" type="textarea" :rows="3"
                        placeholder="成果内容、技术水平、应用价值、经济效益等" />
            </el-form-item>
          </el-col>
        </el-row>
        <el-divider content-position="left">成果资料附件</el-divider>
        <div class="person-attachments">
          <div v-for="cat in attachmentCategories" :key="cat" class="att-group">
            <div class="att-group-head">
              <span class="att-group-label">{{ cat }}</span>
              <el-upload :show-file-list="false" :auto-upload="true"
                         :http-request="makeUploadHandler(cat)" :disabled="!canEdit">
                <el-button size="small" type="primary" plain :disabled="!canEdit">上传</el-button>
              </el-upload>
            </div>
            <div v-if="attachmentsOf(cat).length" class="att-list">
              <div v-for="a in attachmentsOf(cat)" :key="a.idx" class="att-item">
                <a :href="a.url" target="_blank" class="att-link" :title="a.name">{{ a.name }}</a>
                <span class="att-size">{{ fmtSize(a.size) }}</span>
                <el-button link type="danger" size="small" :disabled="!canEdit"
                           @click="removeAttachment(a.idx)">移除</el-button>
              </div>
            </div>
            <div v-else class="att-empty">暂无附件</div>
          </div>
        </div>
      </el-form>
      <template #footer>
        <el-button @click="dialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="saving" :disabled="!canEdit" @click="save">确定</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="detailVisible" title="成果详情" width="700px" top="8vh" destroy-on-close>
      <template v-if="current">
        <el-descriptions :column="2" border size="small">
          <el-descriptions-item label="成果名称" :span="2">{{ current.achievementName }}</el-descriptions-item>
          <el-descriptions-item label="成果类型">{{ current.achievementType || '—' }}</el-descriptions-item>
          <el-descriptions-item label="成果编号">{{ current.achievementCode || '—' }}</el-descriptions-item>
          <el-descriptions-item label="关联项目">{{ projectNames(current) }}</el-descriptions-item>
          <el-descriptions-item label="完成人">{{ personNames(current) }}</el-descriptions-item>
          <el-descriptions-item label="完成日期">{{ current.completeDate || '—' }}</el-descriptions-item>
          <el-descriptions-item label="登记时间">{{ current.createdAt || '—' }}</el-descriptions-item>
          <el-descriptions-item label="成果描述" :span="2">
            <div class="detail-text">{{ current.description || '—' }}</div>
          </el-descriptions-item>
        </el-descriptions>
        <el-divider content-position="left">成果资料附件</el-divider>
        <div v-for="cat in attachmentCategories" :key="cat" class="detail-att-group"
             v-show="parseJson(current.attachments).some(a => (a.category || '其他资料') === cat)">
          <div class="att-group-label">{{ cat }}</div>
          <div class="att-list">
            <div v-for="(a, i) in parseJson(current.attachments).filter(a => (a.category || '其他资料') === cat)"
                 :key="i" class="att-item">
              <a :href="a.url" target="_blank" class="att-link" :title="a.name">{{ a.name }}</a>
              <span class="att-size">{{ fmtSize(a.size) }}</span>
            </div>
          </div>
        </div>
        <div v-if="!attachmentCount(current)" class="form-tip">暂无附件</div>
      </template>
      <template #footer>
        <el-button @click="detailVisible = false">关闭</el-button>
      </template>
    </el-dialog>
  </el-card>
  `,
};

export default AchievementPage;
