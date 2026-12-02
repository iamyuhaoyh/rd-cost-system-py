// 研发项目：列表、新增、编辑、删除，参与人员 / 全生命周期附件 / 关联成果，费用统计。
// 成果登记统一在「成果管理」模块；此处仅建立关联，与成果管理双向同步。
// 弹窗按「基本信息 / 参与人员 / 资料附件 / 关联成果」分步 Tab 组织。
import { http, canModify, getToken } from '/js/api.js';

const { ref, reactive, onMounted, computed, watch } = Vue;

// 新增项目草稿：暂存到浏览器 localStorage，按登录用户隔离，避免填一半丢失
const DRAFT_KEY = 'rd_project_draft';

const ProjectPage = {
  setup() {
    const loading = ref(false);
    const list = ref([]);
    const total = ref(0);
    const query = reactive({ keyword: '', status: '', projectLevel: '', achievementId: '', page: 1, size: 10 });
    const dialogVisible = ref(false);
    const detailVisible = ref(false);
    const statVisible = ref(false);
    const saving = ref(false);
    const statData = ref(null);
    const current = ref(null);          // 详情查看的当前项目
    const activeTab = ref('base');      // 弹窗当前 Tab
    const institutionTree = ref([]);    // 机构树，供部门级联下拉逐级下钻
    const orgTree = ref([]);            // 组织架构树，供参与人员带出所属组织
    const deptPath = ref([]);           // 部门级联选择路径 [根id, ..., 末级id]
    const personOptions = ref([]);      // 参与人员候选（含姓名/研发机构/所属组织）
    const achievementOptions = ref([]); // 关联成果候选（成果管理模块登记）

    const form = reactive({
      id: null, projectCode: '', projectName: '', projectType: '', projectLevel: '',
      budget: 0, startDate: '', endDate: '', status: '进行中', dept: '', summary: '',
      institutionId: null, enterpriseId: null,
      members: [], attachments: [], achievementIds: [],
    });

    const statusOptions = ['进行中', '已完成', '已中止'];
    const levelOptions = ['重大', '重点', '一般'];
    const memberRoles = ['项目负责人', '技术负责人', '核心成员', '参与成员', '辅助人员'];

    // 附件分类：覆盖项目立项 → 过程 → 结题；成果资料统一在成果管理模块上传
    const ATTACHMENT_CATEGORIES = [
      '立项建议书', '项目批复/备案文件', '过程资料', '结题资料', '其他资料',
    ];
    // 历史数据中的「项目成果附件」归口到成果管理，在项目侧按「其他资料」只读展示
    const normalizeCategory = (cat) => (cat === '项目成果附件' ? '其他资料' : (cat || '其他资料'));

    // 页面级权限：无修改权（仅查看）时表单只读、操作按钮禁用
    const canEdit = computed(() => canModify('project'));

    // ---------- 新增项目草稿（localStorage，按用户隔离） ----------
    const hasDraft = ref(false);
    let draftTimer = null;
    function draftStorageKey() {
      let uid = 'anon';
      try {
        const u = JSON.parse(localStorage.getItem('rd_user') || '{}');
        uid = u.id || u.userId || 'anon';
      } catch (e) { /* ignore */ }
      return DRAFT_KEY + '_' + uid;
    }
    function readDraft() {
      try {
        const raw = localStorage.getItem(draftStorageKey());
        if (!raw) return null;
        const d = JSON.parse(raw);
        return d && d.form ? d : null;
      } catch (e) {
        return null;
      }
    }
    function saveDraft() {
      // 仅暂存「新增项目」过程中的表单；编辑已有项目不应写入草稿
      if (form.id || !dialogVisible.value) return;
      // 表单为空时不写草稿，避免刚打开新增弹窗就显示「有草稿」
      const meaningful = form.projectName || form.projectCode || form.summary ||
        (form.members && form.members.length) || (form.attachments && form.attachments.length) ||
        (form.achievementIds && form.achievementIds.length) || form.dept;
      if (!meaningful) return;
      try {
        localStorage.setItem(draftStorageKey(), JSON.stringify({
          form: JSON.parse(JSON.stringify(form)),
          deptPath: deptPath.value.slice(),
          activeTab: activeTab.value,
          savedAt: Date.now(),
        }));
        hasDraft.value = true;
      } catch (e) { /* 存储不可用时静默 */ }
    }
    function clearDraft() {
      try { localStorage.removeItem(draftStorageKey()); } catch (e) { /* ignore */ }
      hasDraft.value = false;
    }
    function scheduleDraftSave() {
      if (draftTimer) clearTimeout(draftTimer);
      draftTimer = setTimeout(saveDraft, 300);
    }
    // 深度监听表单变化，自动暂存（300ms 防抖）
    watch([form, deptPath, activeTab], scheduleDraftSave, { deep: true });

    // 在机构树中按 id 查找节点
    function findInstitutionNode(nodes, id) {
      for (const n of nodes) {
        if (n.id === id) return n;
        const found = findInstitutionNode(n.children || [], id);
        if (found) return found;
      }
      return null;
    }

    // 编辑回显：根据 institutionId 反查级联路径；无 id 时按部门名称兜底匹配
    function buildDeptPath(targetId, targetName) {
      const path = [];
      const walk = (nodes) => {
        for (const n of nodes) {
          path.push(n.id);
          if (n.id === targetId) return true;
          if (!targetId && targetName && n.name === targetName) return true;
          if (walk(n.children || [])) return true;
          path.pop();
        }
        return false;
      };
      return walk(institutionTree.value) ? path : [];
    }

    // 级联选择变化：末级机构名称写入部门，末级机构 id 写入所属机构
    function onDeptChange(path) {
      if (!path || !path.length) {
        form.dept = '';
        form.institutionId = null;
        return;
      }
      const leafId = path[path.length - 1];
      const node = findInstitutionNode(institutionTree.value, leafId);
      form.dept = node ? (node.name || '') : '';
      form.institutionId = leafId;
    }

    // 列表部门列：从一级机构到最末级机构的完整路径，用 - 连接；无机构 id 时回退为原部门文本
    function deptFullPath(row) {
      const targetId = row.institutionId;
      if (!targetId) return row.dept || '—';
      const path = [];
      const walk = (nodes) => {
        for (const n of nodes) {
          path.push(n.name);
          if (n.id === targetId) return true;
          if (walk(n.children || [])) return true;
          path.pop();
        }
        return false;
      };
      return walk(institutionTree.value) ? path.join('-') : (row.dept || '—');
    }

    // 在树中按 id 求完整路径名（从根到该节点，用 - 连接）；机构树与组织树通用
    function nodePath(nodes, targetId) {
      if (!targetId) return '';
      const names = [];
      const walk = (items) => {
        for (const n of items) {
          names.push(n.name);
          if (n.id === targetId) return true;
          if (walk(n.children || [])) return true;
          names.pop();
        }
        return false;
      };
      return walk(nodes || []) ? names.join('-') : '';
    }

    // 后端 JSON 字段 → 数组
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

    // ---------- 参与人员 ----------
    function addMember() {
      form.members.push({
        personId: null, name: '', employeeId: '', isRdPerson: null,
        institutionPath: '', orgPath: '', role: '参与成员',
      });
    }
    function removeMember(index) {
      form.members.splice(index, 1);
    }
    // 人员下拉选择后带出姓名 / 工号 / 研发机构 / 所属组织
    function onMemberPersonChange(member, personId) {
      const p = personOptions.value.find((x) => x.id === personId);
      member.name = p ? p.name : '';
      member.employeeId = p ? (p.employeeId || '') : '';
      member.isRdPerson = p ? p.isRdPerson : null;
      member.institutionPath = p ? (p.institutionPath || '') : '';
      member.orgPath = p ? (p.orgPath || '') : '';
    }
    const memberCount = (row) => parseJson(row.members).length;
    const attachmentCount = (row) => parseJson(row.attachments).length;
    const achievementCount = (row) => (row.achievementIds || []).length;
    // 多对多关联成果的名称串（保留给需要纯文本的场景）
    const achievementNames = (row) => {
      const ids = row.achievementIds || [];
      if (!ids.length) return '—';
      return ids.map((id) => {
        const a = achievementOptions.value.find((x) => x.id === id);
        return a ? a.name : ('#' + id);
      }).join('、');
    };
    // 关联成果明细（含类型/编号），用于详情页结构化展示
    const achievementDetailList = (row) => {
      const ids = row.achievementIds || [];
      return ids.map((id) => {
        const a = achievementOptions.value.find((x) => x.id === id);
        return a
          ? { id, name: a.name, code: a.code || '', type: a.type || '' }
          : { id, name: ('#' + id), code: '', type: '' };
      });
    };
    // 成果类型标签配色，与成果管理模块保持一致
    const achievementTypeTag = (type) => {
      if (type === '专利' || type === '科技奖励') return 'danger';
      if (type === '软件著作权' || type === '新产品') return 'warning';
      return 'info';
    };

    // ---------- 附件：复用 /api/file/upload，按分类登记 ----------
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
        if (normalizeCategory(a.category) === category) out.push({ ...a, idx });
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
        const data = await http.get('/api/project/list', {
          keyword: query.keyword, status: query.status, projectLevel: query.projectLevel,
          achievementId: query.achievementId, page: query.page, size: query.size,
        });
        list.value = data.records || [];
        total.value = data.total || 0;
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '加载失败');
      } finally {
        loading.value = false;
      }
    }

    async function loadInstitutions() {
      try {
        const data = await http.get('/api/institution/tree');
        institutionTree.value = data.tree || [];
      } catch (e) {
        institutionTree.value = [];
      }
    }

    async function loadOrgs() {
      try {
        const data = await http.get('/api/org/tree');
        orgTree.value = data.tree || [];
      } catch (e) {
        orgTree.value = [];
      }
    }

    async function loadPersons() {
      try {
        // 先确保机构树、组织树已加载，才能把 id 解析为完整层级路径
        if (!institutionTree.value.length) await loadInstitutions();
        if (!orgTree.value.length) await loadOrgs();
        const data = await http.get('/api/person/list', { page: 1, size: 500 });
        personOptions.value = (data.records || []).map((p) => {
          const institutionPath = nodePath(institutionTree.value, p.institutionId) || p.dept || '';
          const orgPath = nodePath(orgTree.value, p.orgId);
          const affiliation = p.isRdPerson
            ? (institutionPath || '研发机构未设置')
            : (orgPath || '所属组织未设置');
          return {
            id: p.id, name: p.name, employeeId: p.employeeId,
            isRdPerson: p.isRdPerson, dept: p.dept,
            institutionId: p.institutionId, orgId: p.orgId,
            institutionPath, orgPath,
            label: `${p.name}${p.employeeId ? '（' + p.employeeId + '）' : ''} · ${affiliation}`,
          };
        });
      } catch (e) {
        personOptions.value = [];
      }
    }

    async function loadAchievements() {
      try {
        const data = await http.get('/api/achievement/list', { page: 1, size: 500 });
        achievementOptions.value = (data.records || []).map((a) => ({
          id: a.id, name: a.achievementName, code: a.achievementCode, type: a.achievementType,
        }));
      } catch (e) {
        achievementOptions.value = [];
      }
    }

    function search() {
      query.page = 1;
      load();
    }

    function resetForm() {
      Object.assign(form, {
        id: null, projectCode: '', projectName: '', projectType: '', projectLevel: '',
        budget: 0, startDate: '', endDate: '', status: '进行中', dept: '', summary: '',
        institutionId: null, enterpriseId: null,
        members: [], attachments: [], achievementIds: [],
      });
      deptPath.value = [];
      activeTab.value = 'base';
    }

    async function openAdd() {
      resetForm();
      const draft = readDraft();
      if (draft && (draft.form.projectName || draft.form.members?.length || draft.form.attachments?.length)) {
        try {
          await ElementPlus.ElMessageBox.confirm(
            '检测到上次未完成的填报内容，是否恢复继续填写？', '草稿恢复',
            { confirmButtonText: '恢复填写', cancelButtonText: '放弃并新建', type: 'info' }
          );
          Object.assign(form, draft.form);
          deptPath.value = draft.deptPath || [];
          activeTab.value = draft.activeTab || 'base';
          ElementPlus.ElMessage.success('已恢复上次的填报内容');
        } catch (e) {
          clearDraft();  // 用户选择放弃旧草稿
        }
      }
      loadPersons();
      loadAchievements();
      dialogVisible.value = true;
    }

    function openEdit(row) {
      resetForm();
      Object.assign(form, {
        id: row.id, projectCode: row.projectCode || '', projectName: row.projectName || '',
        projectType: row.projectType || '', projectLevel: row.projectLevel || '',
        budget: row.budget || 0, startDate: row.startDate || '', endDate: row.endDate || '',
        status: row.status || '进行中', dept: row.dept || '', summary: row.summary || '',
        institutionId: row.institutionId || null, enterpriseId: row.enterpriseId || null,
        members: parseJson(row.members), attachments: parseJson(row.attachments),
        achievementIds: row.achievementIds || [],
      });
      deptPath.value = buildDeptPath(row.institutionId, row.dept);
      loadPersons();
      loadAchievements();
      dialogVisible.value = true;
    }

    // 详情查看（只读）
    function showDetail(row) {
      current.value = row;
      detailVisible.value = true;
    }

    async function save() {
      if (!form.projectName) {
        activeTab.value = 'base';
        ElementPlus.ElMessage.warning('请输入项目名称');
        return;
      }
      saving.value = true;
      try {
        const payload = { ...form };
        if (form.id) {
          await http.put('/api/project', payload);
          ElementPlus.ElMessage.success('更新成功');
        } else {
          await http.post('/api/project', payload);
          ElementPlus.ElMessage.success('新增成功');
        }
        if (!form.id) clearDraft();  // 新增成功后移除草稿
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
        await ElementPlus.ElMessageBox.confirm(`确认删除项目「${row.projectName}」吗？相关附件将一并清理。`, '提示', { type: 'warning' });
        await http.del('/api/project/' + row.id);
        ElementPlus.ElMessage.success('删除成功');
        load();
      } catch (e) {
        if (e !== 'cancel' && e && e.message) ElementPlus.ElMessage.error(e.message || '删除失败');
      }
    }

    async function showStat(row) {
      try {
        statData.value = await http.get('/api/statistics/project/' + row.id);
        statVisible.value = true;
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '加载统计失败');
      }
    }

    function fmt(n) {
      if (n === undefined || n === null) return '0.00';
      return Number(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }

    const levelTag = (v) => (v === '重大' ? 'danger' : (v === '重点' ? 'warning' : 'info'));

    onMounted(() => {
      hasDraft.value = !!readDraft();
      load();
      loadInstitutions();
      loadAchievements();
    });

    return {
      loading, list, total, query, dialogVisible, detailVisible, statVisible, saving, form, hasDraft,
      statusOptions, levelOptions, memberRoles, attachmentCategories: ATTACHMENT_CATEGORIES,
      institutionTree, deptPath, personOptions, achievementOptions, activeTab, current,
      onDeptChange, deptFullPath, canEdit, load, search, openAdd, openEdit, showDetail,
      save, remove, showStat, fmt, parseJson, memberCount, attachmentCount, clearDraft,
      achievementCount, achievementNames, achievementDetailList, achievementTypeTag, normalizeCategory,
      addMember, removeMember, onMemberPersonChange,
      makeUploadHandler, removeAttachment, attachmentsOf, fmtSize, levelTag,
    };
  },
  template: `
  <el-card class="page-card" shadow="never">
    <template #header>
      <div class="card-header">
        <span>项目管理</span>
        <div style="display:flex;align-items:center;gap:10px">
          <el-tooltip v-if="hasDraft" content="上次未完成的填报内容已暂存，点击新增项目可恢复继续填写" placement="bottom">
            <el-tag type="warning" size="small" effect="light">有未完成的草稿</el-tag>
          </el-tooltip>
          <el-button v-if="hasDraft" size="small" @click="clearDraft">清空草稿</el-button>
          <el-button type="primary" :disabled="!canEdit" @click="openAdd">新增项目</el-button>
        </div>
      </div>
    </template>
    <div class="page-toolbar">
      <el-input v-model="query.keyword" placeholder="项目名称 / 编号" clearable style="width:200px"
                @keyup.enter="search" />
      <el-select v-model="query.status" placeholder="状态" clearable style="width:140px" @change="search">
        <el-option v-for="s in statusOptions" :key="s" :label="s" :value="s" />
      </el-select>
      <el-select v-model="query.projectLevel" placeholder="项目级别" clearable style="width:140px" @change="search">
        <el-option v-for="l in levelOptions" :key="l" :label="l" :value="l" />
      </el-select>
      <el-select v-model="query.achievementId" placeholder="关联成果" clearable filterable
                 style="width:180px" @change="search">
        <el-option v-for="a in achievementOptions" :key="a.id"
                   :label="a.name + (a.type ? '【' + a.type + '】' : '') + (a.code ? '（' + a.code + '）' : '')"
                   :value="a.id" />
      </el-select>
      <el-button type="primary" @click="search">查询</el-button>
    </div>
    <el-table :data="list" border stripe v-loading="loading" empty-text="暂无项目">
      <el-table-column prop="projectCode" label="项目编号" width="120" />
      <el-table-column prop="projectName" label="项目名称" min-width="160" show-overflow-tooltip />
      <el-table-column label="级别" width="80">
        <template #default="{ row }">
          <el-tag v-if="row.projectLevel" size="small" :type="levelTag(row.projectLevel)">{{ row.projectLevel }}</el-tag>
          <span v-else>—</span>
        </template>
      </el-table-column>
      <el-table-column prop="projectType" label="类型" width="100" />
      <el-table-column label="部门" width="200" show-overflow-tooltip>
        <template #default="{ row }">{{ deptFullPath(row) }}</template>
      </el-table-column>
      <el-table-column label="预算（元）" width="120" align="right">
        <template #default="{ row }">{{ fmt(row.budget) }}</template>
      </el-table-column>
      <el-table-column label="参与人" width="90" align="center">
        <template #default="{ row }">{{ memberCount(row) }}</template>
      </el-table-column>
      <el-table-column label="资料" width="80" align="center">
        <template #default="{ row }">{{ attachmentCount(row) }}</template>
      </el-table-column>
      <el-table-column label="成果" width="80" align="center">
        <template #default="{ row }">{{ achievementCount(row) }}</template>
      </el-table-column>
      <el-table-column label="状态" width="90">
        <template #default="{ row }">
          <el-tag size="small" :type="row.status === '进行中' ? 'primary' : (row.status === '已完成' ? 'success' : 'info')">
            {{ row.status }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column label="操作" width="300" fixed="right">
        <template #default="{ row }">
          <el-button size="small" @click="showDetail(row)">详情</el-button>
          <el-button size="small" @click="showStat(row)">统计</el-button>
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

    <!-- 新增 / 编辑：分步 Tab -->
    <el-dialog v-model="dialogVisible" :title="form.id ? '编辑项目' : '新增项目'" width="1080px"
               top="6vh" destroy-on-close>
      <el-form :model="form" label-width="96px" :disabled="!canEdit">
        <el-tabs v-model="activeTab" type="border-card">
          <!-- 1. 基本信息 -->
          <el-tab-pane label="基本信息" name="base">
            <el-row :gutter="16" style="padding-top:8px">
              <el-col :span="12">
                <el-form-item label="项目编号">
                  <el-input v-model="form.projectCode" placeholder="项目编号" />
                </el-form-item>
              </el-col>
              <el-col :span="12">
                <el-form-item label="项目级别">
                  <el-select v-model="form.projectLevel" placeholder="请选择" clearable style="width:100%">
                    <el-option v-for="l in levelOptions" :key="l" :label="l" :value="l" />
                  </el-select>
                </el-form-item>
              </el-col>
              <el-col :span="24">
                <el-form-item label="项目名称">
                  <el-input v-model="form.projectName" placeholder="请输入项目名称" />
                </el-form-item>
              </el-col>
              <el-col :span="12">
                <el-form-item label="项目类型">
                  <el-select v-model="form.projectType" placeholder="请选择" clearable filterable allow-create
                             default-first-option style="width:100%">
                    <el-option label="自主研发" value="自主研发" />
                    <el-option label="委托研发" value="委托研发" />
                    <el-option label="合作研发" value="合作研发" />
                  </el-select>
                </el-form-item>
              </el-col>
              <el-col :span="12">
                <el-form-item label="预算（元）">
                  <el-input-number v-model="form.budget" :min="0" :precision="2"
                                   controls-position="right" style="width:100%" />
                </el-form-item>
              </el-col>
              <el-col :span="12">
                <el-form-item label="研发机构">
                  <el-cascader v-model="deptPath" :options="institutionTree"
                               :props="{ value: 'id', label: 'name', children: 'children' }"
                               placeholder="选择研发机构" clearable style="width:100%"
                               @change="onDeptChange" />
                </el-form-item>
              </el-col>
              <el-col :span="12">
                <el-form-item label="状态">
                  <el-select v-model="form.status" style="width:100%">
                    <el-option v-for="s in statusOptions" :key="s" :label="s" :value="s" />
                  </el-select>
                </el-form-item>
              </el-col>
              <el-col :span="12">
                <el-form-item label="开始日期">
                  <el-date-picker :editable="true" v-model="form.startDate" type="date" value-format="YYYY-MM-DD"
                                  placeholder="选择或输入，如 2026-11-25" style="width:100%" />
                </el-form-item>
              </el-col>
              <el-col :span="12">
                <el-form-item label="结束日期">
                  <el-date-picker :editable="true" v-model="form.endDate" type="date" value-format="YYYY-MM-DD"
                                  placeholder="选择或输入，如 2026-11-25" style="width:100%" />
                </el-form-item>
              </el-col>
              <el-col :span="24">
                <el-form-item label="项目摘要">
                  <el-input v-model="form.summary" type="textarea" :rows="3"
                            placeholder="立项背景、研究目标、技术路线等" />
                </el-form-item>
              </el-col>
            </el-row>
          </el-tab-pane>

          <!-- 2. 参与人员 -->
          <el-tab-pane name="members">
            <template #label>
              <span>参与人员 <el-badge :value="form.members.length" :max="99" v-if="form.members.length" /></span>
            </template>
            <div style="padding:8px 0">
              <div class="form-tip" style="margin-bottom:10px">
                选择本企业人员并指定其在项目中的角色分工；下拉可按姓名、工号、研发机构或所属组织搜索。参与人员信息与工时填报、人员人工费用归集相互独立。
              </div>
              <el-table :data="form.members" border size="small" empty-text="暂无参与人员，点击下方按钮添加">
                <el-table-column label="序号" type="index" width="55" align="center" />
                <el-table-column label="选择/更换人员" min-width="200">
                  <template #default="{ row }">
                    <el-select :model-value="row.personId" filterable clearable
                               placeholder="搜索姓名/工号/机构/组织" style="width:100%"
                               @change="(v) => onMemberPersonChange(row, v)">
                      <el-option v-for="p in personOptions" :key="p.id" :label="p.label" :value="p.id">
                        <div class="person-option">
                          <span class="person-option-name">{{ p.name }}</span>
                          <span v-if="p.employeeId" class="person-option-meta">工号 {{ p.employeeId }}</span>
                          <el-tag size="small" effect="plain"
                                  :type="p.isRdPerson ? 'primary' : 'info'">
                            {{ p.isRdPerson ? '研发人员' : '辅助人员' }}
                          </el-tag>
                          <span class="person-option-meta">
                            {{ p.isRdPerson ? ('研发机构：' + (p.institutionPath || '—')) : ('所属组织：' + (p.orgPath || '—')) }}
                          </span>
                          <span v-if="p.isRdPerson && p.orgPath" class="person-option-meta">
                            组织：{{ p.orgPath }}
                          </span>
                        </div>
                      </el-option>
                    </el-select>
                  </template>
                </el-table-column>
                <el-table-column label="姓名" width="100">
                  <template #default="{ row }">{{ row.name || '—' }}</template>
                </el-table-column>
                <el-table-column label="工号" width="100">
                  <template #default="{ row }">{{ row.employeeId || '—' }}</template>
                </el-table-column>
                <el-table-column label="研发机构" min-width="170" show-overflow-tooltip>
                  <template #default="{ row }">{{ row.institutionPath || '—' }}</template>
                </el-table-column>
                <el-table-column label="所属组织" min-width="170" show-overflow-tooltip>
                  <template #default="{ row }">{{ row.orgPath || '—' }}</template>
                </el-table-column>
                <el-table-column label="角色分工" width="140">
                  <template #default="{ row }">
                    <el-select v-model="row.role" style="width:100%">
                      <el-option v-for="r in memberRoles" :key="r" :label="r" :value="r" />
                    </el-select>
                  </template>
                </el-table-column>
                <el-table-column label="操作" width="70" align="center">
                  <template #default="{ $index }">
                    <el-button link type="danger" size="small" :disabled="!canEdit"
                               @click="removeMember($index)">移除</el-button>
                  </template>
                </el-table-column>
              </el-table>
              <el-button size="small" type="primary" plain style="margin-top:10px"
                         :disabled="!canEdit" @click="addMember">+ 添加参与人员</el-button>
            </div>
          </el-tab-pane>

          <!-- 3. 资料附件（全生命周期） -->
          <el-tab-pane name="files">
            <template #label>
              <span>资料附件 <el-badge :value="form.attachments.length" :max="99" v-if="form.attachments.length" /></span>
            </template>
            <div style="padding:8px 0">
              <div class="form-tip" style="margin-bottom:10px">
                按项目阶段归档资料：立项建议书与批复/备案文件、开展过程资料、结题资料。成果证书与文件请在「成果管理」模块上传，支持多文件。
              </div>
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
            </div>
          </el-tab-pane>

          <!-- 4. 关联成果（成果登记统一在成果管理模块） -->
          <el-tab-pane name="achievement">
            <template #label>
              <span>关联成果 <el-badge :value="form.achievementIds.length" :max="99" v-if="form.achievementIds.length" /></span>
            </template>
            <el-row :gutter="16" style="padding-top:8px">
              <el-col :span="24">
                <el-form-item label="关联成果">
                  <el-select v-model="form.achievementIds" multiple placeholder="可关联多个成果" clearable
                             filterable collapse-tags collapse-tags-tooltip style="width:100%">
                    <el-option v-for="a in achievementOptions" :key="a.id"
                               :label="a.name + (a.type ? '【' + a.type + '】' : '') + (a.code ? '（' + a.code + '）' : '')"
                               :value="a.id">
                      <span>{{ a.name }}</span>
                      <el-tag v-if="a.type" size="small" effect="plain" :type="achievementTypeTag(a.type)"
                              style="margin-left:8px">{{ a.type }}</el-tag>
                      <span v-if="a.code" class="person-option-meta" style="margin-left:8px">{{ a.code }}</span>
                    </el-option>
                  </el-select>
                </el-form-item>
              </el-col>
              <el-col :span="24">
                <div class="form-tip">
                  成果的登记、证书与文件资料统一在「研发管理 → 成果管理」维护；此处仅建立关联，两处双向同步。
                </div>
              </el-col>
            </el-row>
          </el-tab-pane>
        </el-tabs>
      </el-form>
      <template #footer>
        <el-button @click="dialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="saving" :disabled="!canEdit" @click="save">确定</el-button>
      </template>
    </el-dialog>

    <!-- 详情（只读） -->
    <el-dialog v-model="detailVisible" title="项目详情" width="1000px" top="6vh" destroy-on-close>
      <template v-if="current">
        <el-descriptions :column="2" border size="small">
          <el-descriptions-item label="项目编号">{{ current.projectCode || '—' }}</el-descriptions-item>
          <el-descriptions-item label="项目名称">{{ current.projectName }}</el-descriptions-item>
          <el-descriptions-item label="项目级别">{{ current.projectLevel || '—' }}</el-descriptions-item>
          <el-descriptions-item label="项目类型">{{ current.projectType || '—' }}</el-descriptions-item>
          <el-descriptions-item label="研发机构">{{ deptFullPath(current) }}</el-descriptions-item>
          <el-descriptions-item label="状态">{{ current.status }}</el-descriptions-item>
          <el-descriptions-item label="预算（元）">{{ fmt(current.budget) }}</el-descriptions-item>
          <el-descriptions-item label="起止日期">{{ (current.startDate || '—') + ' 至 ' + (current.endDate || '—') }}</el-descriptions-item>
          <el-descriptions-item label="项目摘要" :span="2">{{ current.summary || '—' }}</el-descriptions-item>
        </el-descriptions>
        <el-divider content-position="left">参与人员</el-divider>
        <el-table :data="parseJson(current.members)" border size="small" empty-text="暂无参与人员">
          <el-table-column label="姓名" prop="name" width="120" />
          <el-table-column label="工号" prop="employeeId" width="110" />
          <el-table-column label="人员类型" width="110">
            <template #default="{ row }">{{ row.isRdPerson === 1 ? '研发人员' : (row.isRdPerson === 0 ? '辅助人员' : '—') }}</template>
          </el-table-column>
          <el-table-column label="研发机构" min-width="180">
            <template #default="{ row }">{{ row.institutionPath || '—' }}</template>
          </el-table-column>
          <el-table-column label="所属组织" min-width="180">
            <template #default="{ row }">{{ row.orgPath || '—' }}</template>
          </el-table-column>
          <el-table-column label="角色分工" prop="role" min-width="130" />
        </el-table>
        <el-divider content-position="left">关联成果</el-divider>
        <div v-if="achievementDetailList(current).length" class="detail-ach-list">
          <div v-for="a in achievementDetailList(current)" :key="a.id" class="detail-ach-item">
            <el-tag size="small" effect="plain" :type="achievementTypeTag(a.type)" class="detail-ach-type">
              {{ a.type || '未分类' }}
            </el-tag>
            <span class="detail-ach-name">{{ a.name }}</span>
            <span v-if="a.code" class="detail-ach-code">（{{ a.code }}）</span>
          </div>
        </div>
        <div v-else class="form-tip">暂无关联成果（成果登记在「成果管理」模块）</div>
        <el-divider content-position="left">资料附件</el-divider>
        <div v-for="cat in attachmentCategories" :key="cat" class="detail-att-group"
             v-show="parseJson(current.attachments).some(a => normalizeCategory(a.category) === cat)">
          <div class="att-group-label">{{ cat }}</div>
          <div class="att-list">
            <div v-for="(a, i) in parseJson(current.attachments).filter(a => normalizeCategory(a.category) === cat)"
                 :key="i" class="att-item">
              <a :href="a.url" target="_blank" class="att-link" :title="a.name">{{ a.name }}</a>
              <span class="att-size">{{ fmtSize(a.size) }}</span>
            </div>
          </div>
        </div>
        <div v-if="!attachmentCount(current)" class="form-tip">暂无资料附件</div>
      </template>
      <template #footer>
        <el-button @click="detailVisible = false">关闭</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="statVisible" title="项目费用统计" width="560px">
      <el-descriptions v-if="statData" :column="2" border>
        <el-descriptions-item label="项目名称">{{ statData.projectName }}</el-descriptions-item>
        <el-descriptions-item label="费用笔数">{{ statData.expenseCount }}</el-descriptions-item>
        <el-descriptions-item label="费用总额">{{ fmt(statData.expenseTotal) }}</el-descriptions-item>
        <el-descriptions-item label="扣除基数K">{{ fmt(statData.caliberK) }}</el-descriptions-item>
        <el-descriptions-item label="口径G">{{ fmt(statData.caliberG) }}</el-descriptions-item>
        <el-descriptions-item label="口径R">{{ fmt(statData.caliberR) }}</el-descriptions-item>
        <el-descriptions-item label="委外研发费">{{ fmt(statData.commissionedExpense) }}</el-descriptions-item>
        <el-descriptions-item label="委外计入上限">{{ fmt(statData.commissionedCapped) }}</el-descriptions-item>
        <el-descriptions-item label="其他费用">{{ fmt(statData.otherExpense) }}</el-descriptions-item>
        <el-descriptions-item label="工时合计">{{ statData.totalWorkHours || 0 }}</el-descriptions-item>
      </el-descriptions>
    </el-dialog>
  </el-card>
  `,
};

export default ProjectPage;
