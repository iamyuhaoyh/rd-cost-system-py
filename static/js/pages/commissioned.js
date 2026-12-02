// 委外研发：委外合同列表、新增、编辑、删除，查看委外汇总
// 新增/编辑合同须上传：合同电子版（必填）；科技部门合同登记证因登记滞后与其他资料同为选填
import { http, canModify, getToken } from '/js/api.js';

const { ref, reactive, onMounted, computed } = Vue;

const ATTACHMENT_CATEGORIES = ['合同电子版', '科技部门合同登记证', '其他相关资料'];
const REQUIRED_CATEGORIES = ['合同电子版'];

const CommissionedPage = {
  setup() {
    const loading = ref(false);
    const list = ref([]);
    const total = ref(0);
    const query = reactive({ projectId: '', status: '', page: 1, size: 10 });
    const dialogVisible = ref(false);
    const statVisible = ref(false);
    const attachVisible = ref(false);
    const saving = ref(false);
    const statData = ref(null);
    const projectOptions = ref([]);
    const viewAttachments = ref([]);
    const viewContractName = ref('');

    const form = reactive({
      id: null, projectId: null, contractCode: '', contractName: '', counterparty: '',
      amount: 0, signDate: '', caliberK: 0, status: '进行中', attachments: [],
    });

    const statusOptions = ['进行中', '已完成', '已终止'];

    // 页面级权限：委外研发修改权 = 管理员/财务负责人，研发管理员等只读
    const canEdit = computed(() => canModify('commissioned'));

    async function load() {
      loading.value = true;
      try {
        const data = await http.get('/api/commissioned/list', {
          projectId: query.projectId, status: query.status,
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
        // 委外研发只针对「委托研发」类型的项目，其余类型在后端过滤掉
        const data = await http.get('/api/project/list', {
          page: 1, size: 500, projectType: '委托研发',
        });
        projectOptions.value = (data.records || []).map((p) => ({
          id: p.id, name: p.projectName, type: p.projectType || '', code: p.projectCode || '',
          label: p.projectName + (p.projectCode ? '（' + p.projectCode + '）' : ''),
        }));
      } catch (e) {
        projectOptions.value = [];
      }
    }

    function search() {
      query.page = 1;
      load();
    }

    // ---------- 附件处理 ----------
    function parseAttachments(raw) {
      if (Array.isArray(raw)) return raw;
      if (typeof raw === 'string' && raw) {
        try {
          const arr = JSON.parse(raw);
          return Array.isArray(arr) ? arr : [];
        } catch (e) { return []; }
      }
      return [];
    }
    function attachmentsOf(category) {
      return (form.attachments || []).filter((a) => (a.category || '其他相关资料') === category);
    }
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
    function removeAttachment(category, url) {
      const idx = (form.attachments || []).findIndex((a) => a.url === url && a.category === category);
      if (idx >= 0) form.attachments.splice(idx, 1);
    }
    function fmtSize(n) {
      if (!n && n !== 0) return '';
      return n < 1024 ? n + ' B' : (n / 1024).toFixed(1) + ' KB';
    }
    // 列表「附件」列：三类附件各自数量
    function attachmentCount(row) {
      return parseAttachments(row.attachments).length;
    }
    function showAttachments(row) {
      viewAttachments.value = parseAttachments(row.attachments);
      viewContractName.value = row.contractName || '';
      attachVisible.value = true;
    }
    function viewAttachmentsOf(category) {
      return (viewAttachments.value || []).filter((a) => (a.category || '其他相关资料') === category);
    }

    function openAdd() {
      Object.assign(form, {
        id: null, projectId: null, contractCode: '', contractName: '', counterparty: '',
        amount: 0, signDate: '', caliberK: 0, status: '进行中', attachments: [],
      });
      dialogVisible.value = true;
    }

    function openEdit(row) {
      Object.assign(form, {
        id: row.id, projectId: row.projectId || null, contractCode: row.contractCode || '',
        contractName: row.contractName || '', counterparty: row.counterparty || '',
        amount: row.amount || 0, signDate: row.signDate || '', caliberK: row.caliberK || 0,
        status: row.status || '进行中', attachments: parseAttachments(row.attachments),
      });
      dialogVisible.value = true;
    }

    async function save() {
      if (!form.contractName || !form.projectId) {
        ElementPlus.ElMessage.warning('请选择项目并填写合同名称');
        return;
      }
      // 必填附件校验：仅合同电子版至少一份；登记证因登记滞后选填
      const cats = new Set((form.attachments || []).filter((a) => a.url).map((a) => a.category));
      const missing = REQUIRED_CATEGORIES.filter((c) => !cats.has(c));
      if (missing.length) {
        ElementPlus.ElMessage.warning('请上传：' + missing.join('、'));
        return;
      }
      saving.value = true;
      try {
        const payload = { ...form, attachments: form.attachments || [] };
        if (form.id) {
          await http.put('/api/commissioned', payload);
          ElementPlus.ElMessage.success('更新成功');
        } else {
          await http.post('/api/commissioned', payload);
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
        await ElementPlus.ElMessageBox.confirm(`确认删除合同「${row.contractName}」吗？`, '提示', { type: 'warning' });
        await http.del('/api/commissioned/' + row.id);
        ElementPlus.ElMessage.success('删除成功');
        load();
      } catch (e) {
        if (e !== 'cancel' && e && e.message) ElementPlus.ElMessage.error(e.message || '删除失败');
      }
    }

    async function showStat(row) {
      try {
        statData.value = await http.get('/api/statistics/commissioned', { projectId: row.projectId });
        statVisible.value = true;
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '加载汇总失败');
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

    return {
      loading, list, total, query, dialogVisible, statVisible, attachVisible, saving, form,
      statusOptions, projectOptions, statData, canEdit, viewAttachments, viewContractName,
      attachmentCategories: ATTACHMENT_CATEGORIES, requiredCategories: REQUIRED_CATEGORIES,
      attachmentsOf, makeUploadHandler, removeAttachment, fmtSize, attachmentCount,
      showAttachments, viewAttachmentsOf,
      load, search, openAdd, openEdit,
      save, remove, showStat, fmt,
    };
  },
  template: `
  <el-card class="page-card" shadow="never">
    <template #header>
      <div class="card-header">
        <span>委外管理</span>
        <el-button type="primary" :disabled="!canEdit" @click="openAdd">新增合同</el-button>
      </div>
    </template>
    <div class="page-toolbar">
      <el-select v-model="query.projectId" placeholder="项目" clearable filterable
                 style="width:200px" @change="search">
        <el-option v-for="p in projectOptions" :key="p.id" :label="p.label" :value="p.id" />
      </el-select>
      <el-select v-model="query.status" placeholder="状态" clearable style="width:130px" @change="search">
        <el-option v-for="s in statusOptions" :key="s" :label="s" :value="s" />
      </el-select>
      <el-button type="primary" @click="search">查询</el-button>
    </div>
    <el-table :data="list" border stripe v-loading="loading" empty-text="暂无委外合同">
      <el-table-column prop="contractCode" label="合同编号" width="120" />
      <el-table-column prop="contractName" label="合同名称" min-width="160" show-overflow-tooltip />
      <el-table-column prop="counterparty" label="受托方" min-width="130" show-overflow-tooltip />
      <el-table-column label="金额（元）" width="120" align="right">
        <template #default="{ row }">{{ fmt(row.amount) }}</template>
      </el-table-column>
      <el-table-column prop="signDate" label="签订日期" width="120" />
      <el-table-column label="附件" width="90" align="center">
        <template #default="{ row }">
          <el-button size="small" link type="primary" @click="showAttachments(row)">
            {{ attachmentCount(row) }} 份
          </el-button>
        </template>
      </el-table-column>
      <el-table-column label="状态" width="90">
        <template #default="{ row }">
          <el-tag size="small" :type="row.status === '进行中' ? 'primary' : (row.status === '已完成' ? 'success' : 'info')">
            {{ row.status }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column label="操作" width="240" fixed="right">
        <template #default="{ row }">
          <el-button size="small" @click="showStat(row)">汇总</el-button>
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

    <el-dialog v-model="dialogVisible" :title="form.id ? '编辑合同' : '新增合同'" width="640px">
      <el-form :model="form" label-width="100px" :disabled="!canEdit">
        <el-row :gutter="16">
          <el-col :span="12">
            <el-form-item label="项目">
              <el-select v-model="form.projectId" clearable filterable placeholder="选择项目" style="width:100%">
                <el-option v-for="p in projectOptions" :key="p.id" :label="p.label" :value="p.id" />
              </el-select>
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="合同编号">
              <el-input v-model="form.contractCode" placeholder="合同编号" />
            </el-form-item>
          </el-col>
          <el-col :span="24">
            <el-form-item label="合同名称">
              <el-input v-model="form.contractName" placeholder="请输入合同名称" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="受托方">
              <el-input v-model="form.counterparty" placeholder="受托单位名称" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="金额（元）">
              <el-input-number v-model="form.amount" :min="0" :precision="2"
                               controls-position="right" style="width:100%" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="签订日期">
              <el-date-picker :editable="true" v-model="form.signDate" type="date" value-format="YYYY-MM-DD"
                              placeholder="选择或输入，如 2026-11-25" style="width:100%" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="扣除基数K">
              <el-input-number v-model="form.caliberK" :min="0" :precision="2"
                               controls-position="right" style="width:100%" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="状态">
              <el-select v-model="form.status" style="width:100%">
                <el-option v-for="s in statusOptions" :key="s" :label="s" :value="s" />
              </el-select>
            </el-form-item>
          </el-col>
        </el-row>
        <el-divider content-position="left">合同资料</el-divider>
        <div class="form-tip" style="margin-bottom:10px;color:#94A3B8;font-size:12px">
          合同电子版为必传资料；科技部门合同登记证因登记存在滞后性可后补，与其他相关资料均为选填。
        </div>
        <div class="att-groups">
          <div v-for="cat in attachmentCategories" :key="cat" class="att-group">
            <div class="att-group-head">
              <span class="att-group-label">
                {{ cat }}
                <span v-if="requiredCategories.indexOf(cat) >= 0" style="color:#EF4444">*</span>
              </span>
              <el-upload :show-file-list="false" :auto-upload="true"
                         :http-request="makeUploadHandler(cat)" :disabled="!canEdit">
                <el-button size="small" type="primary" plain :disabled="!canEdit">上传</el-button>
              </el-upload>
            </div>
            <div v-if="attachmentsOf(cat).length" class="att-list">
              <div v-for="a in attachmentsOf(cat)" :key="a.url" class="att-item">
                <a :href="a.url" target="_blank" class="att-link" :title="a.name">{{ a.name }}</a>
                <span class="att-size">{{ fmtSize(a.size) }}</span>
                <el-button link type="danger" size="small" :disabled="!canEdit"
                           @click="removeAttachment(cat, a.url)">移除</el-button>
              </div>
            </div>
            <div v-else class="att-empty">暂无附件</div>
          </div>
        </div>
      </el-form>
      <template #footer>
        <el-button @click="dialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="save">确定</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="attachVisible" :title="'合同附件 - ' + viewContractName" width="600px">
      <div v-for="cat in attachmentCategories" :key="cat" class="att-group" style="margin-bottom:14px">
        <div class="att-group-head">
          <span class="att-group-label">{{ cat }}</span>
        </div>
        <div v-if="viewAttachmentsOf(cat).length" class="att-list">
          <div v-for="a in viewAttachmentsOf(cat)" :key="a.url" class="att-item">
            <a :href="a.url" target="_blank" class="att-link" :title="a.name">{{ a.name }}</a>
            <span class="att-size">{{ fmtSize(a.size) }}</span>
          </div>
        </div>
        <div v-else class="att-empty">暂无附件</div>
      </div>
    </el-dialog>

    <el-dialog v-model="statVisible" title="委外研发汇总" width="520px">
      <el-descriptions v-if="statData" :column="2" border>
        <el-descriptions-item label="合同总数">{{ (statData.contracts || []).length }}</el-descriptions-item>
        <el-descriptions-item label="合同总额">{{ fmt(statData.total) }}</el-descriptions-item>
        <el-descriptions-item label="计入上限(80%)">{{ fmt(statData.cappedTotal) }}</el-descriptions-item>
      </el-descriptions>
      <el-table v-if="statData" :data="statData.contracts || []" border size="small" style="margin-top:12px">
        <el-table-column prop="contractName" label="合同名称" min-width="140" show-overflow-tooltip />
        <el-table-column prop="counterparty" label="受托方" min-width="110" show-overflow-tooltip />
        <el-table-column label="金额" width="100" align="right">
          <template #default="{ row }">{{ fmt(row.amount) }}</template>
        </el-table-column>
        <el-table-column label="计入上限" width="100" align="right">
          <template #default="{ row }">{{ fmt(row.cappedAmount) }}</template>
        </el-table-column>
      </el-table>
    </el-dialog>
  </el-card>
  `,
};

export default CommissionedPage;
