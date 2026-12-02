// 人员管理：研发人员与科研辅助人员共用一张表，以「是否研发人员」区分身份。
// 研发人员：必须关联研发机构，可同时关联组织，可填报研发工时，薪酬进入人员人工口径；
// 科研辅助人员：不得关联研发机构与项目，必须关联组织架构节点，不可填报研发工时。
// 人员类型（与身份正交）：内部员工 / 外聘人员。外聘人员须上传外聘合同/劳务协议，
// 薪资台账中只能填报「外聘人员劳务费」；内部员工不得填报该项。
import { http, canModify, getToken } from '/js/api.js';

const { ref, reactive, computed, onMounted, nextTick } = Vue;

const PersonPage = {
  setup() {
    const loading = ref(false);
    const list = ref([]);
    const total = ref(0);
    const query = reactive({
      keyword: '', projectId: '', isRdPerson: '', personType: '', orgId: '', institutionId: '',
      page: 1, size: 10,
    });
    const queryInstitutionPath = ref([]); // 查询用研发机构级联路径
    const queryOrgPath = ref([]);         // 查询用所属组织级联路径
    // IPO 研发人员 50% 认定预警（仅提示，不影响加计扣除）
    const _now = new Date();
    const ipoYear = ref(String(_now.getFullYear()));
    const ipoWarnings = ref({});
    async function loadIpoWarnings() {
      if (!ipoYear.value) { ipoWarnings.value = {}; return; }
      try {
        const data = await http.get('/api/workhour/ipo-warning', { year: ipoYear.value });
        const map = {};
        (data.persons || []).forEach((x) => { map[x.personId] = x; });
        ipoWarnings.value = map;
      } catch (e) { ipoWarnings.value = {}; }
    }
    const dialogVisible = ref(false);
    const saving = ref(false);
    const projectOptions = ref([]);
    const personProjects = ref({});  // 人员→项目ID映射（关系唯一来源：项目管理模块）
    const institutionTree = ref([]); // 研发机构树，供研发人员的部门级联下拉
    const orgTree = ref([]);         // 组织架构树，供辅助人员的所属组织级联下拉
    const deptPath = ref([]);        // 研发机构级联路径 [根id, ..., 末级id]
    const orgPath = ref([]);         // 组织架构级联路径

    const form = reactive({
      id: null, projectId: null, name: '', employeeId: '', dept: '',
      phone: '', institutionId: null,
      isRdPerson: 1, personType: '内部员工', orgId: null,
      education: '', jobTitle: '', birthDate: '', resume: '', attachments: [],
    });

    // 人员档案附件分类（固定四类，可 mulitple 上传多个）
    const ATTACHMENT_CATEGORIES = ['学历/学位证明', '劳动合同', '外聘合同/劳务协议', '职称证书', '奖励证书'];
    // 学历下拉选项
    const EDUCATION_OPTIONS = ['博士研究生', '硕士研究生', '本科', '大专', '中专', '高中及以下', '其他'];

    // 表单引用与校验规则：人员类型与关联对象必须匹配
    const formRef = ref(null);
    const formRules = {
      name: [{ required: true, message: '请输入人员姓名', trigger: 'blur' }],
      // 研发人员必须有研发机构，辅助人员必须有组织——用 validator 按当前类型动态判定
      institutionId: [{
        validator: (rule, value, callback) => {
          if (form.isRdPerson && !value) callback(new Error('研发人员必须选择所属研发机构'));
          else callback();
        },
        trigger: 'change',
      }],
      orgId: [{
        validator: (rule, value, callback) => {
          if (!form.isRdPerson && !value) callback(new Error('科研辅助人员必须选择所属组织'));
          else callback();
        },
        trigger: 'change',
      }],
    };

    function projectNamesOf(personId) {
      const ids = personProjects.value[personId] || [];
      return ids.map((id) => {
        const p = projectOptions.value.find((x) => x.id === id);
        return p ? p.name : ('项目#' + id);
      }).join('、');
    }

    // 当前编辑人员参与的项目（只读展示，关系由项目管理模块维护）
    const formProjects = computed(() => {
      const ids = personProjects.value[form.id] || [];
      return ids.map((id) => {
        const p = projectOptions.value.find((x) => x.id === id);
        return p ? p.name : ('项目#' + id);
      });
    });

    // 页面级权限：无修改权（仅查看）时表单只读、操作按钮禁用
    const canEdit = computed(() => canModify('person'));

    // 组织架构扁平选项，供列表查询下拉使用
    const orgOptions = computed(() => {
      const out = [];
      (function walk(nodes, prefix) {
        for (const n of nodes || []) {
          const full = prefix ? prefix + ' / ' + n.name : n.name;
          out.push({ id: n.id, label: full });
          walk(n.children || [], full);
        }
      })(orgTree.value, '');
      return out;
    });

    // 在树中按 id 查找节点（研发机构树与组织树通用）
    function findNode(nodes, id) {
      for (const n of nodes) {
        if (n.id === id) return n;
        const found = findNode(n.children || [], id);
        if (found) return found;
      }
      return null;
    }

    // 编辑回显：按 id 反查级联路径；研发机构另支持按部门名称兜底匹配
    function buildPath(nodes, targetId, targetName) {
      const path = [];
      const walk = (items) => {
        for (const n of items) {
          path.push(n.id);
          if (n.id === targetId) return true;
          if (!targetId && targetName && n.name === targetName) return true;
          if (walk(n.children || [])) return true;
          path.pop();
        }
        return false;
      };
      return walk(nodes) ? path : [];
    }

    // 研发机构级联变化：末级名称写入部门，末级 id 写入研发机构
    function onDeptChange(path) {
      if (!path || !path.length) {
        form.dept = '';
        form.institutionId = null;
        return;
      }
      const leafId = path[path.length - 1];
      const node = findNode(institutionTree.value, leafId);
      form.dept = node ? (node.name || '') : '';
      form.institutionId = leafId;
      if (formRef.value) formRef.value.validateField('institutionId').catch(() => {});
    }

    // 组织架构级联变化：只写所属组织 id，部门字段由研发机构负责
    function onOrgChange(path) {
      form.orgId = (path && path.length) ? path[path.length - 1] : null;
      if (formRef.value) formRef.value.validateField('orgId').catch(() => {});
    }

    // 查询区研发机构级联变化：只写查询条件，后端按该机构及其子机构过滤
    function onQueryInstitutionChange(path) {
      query.institutionId = (path && path.length) ? path[path.length - 1] : '';
      query.page = 1;
      load();
    }

    // 查询区所属组织级联变化：后端按该组织及其子组织过滤
    function onQueryOrgChange(path) {
      query.orgId = (path && path.length) ? path[path.length - 1] : '';
      query.page = 1;
      load();
    }

    // 身份切换：两类身份互斥，切换时清空另一侧的关联，防止残留脏数据
    function onTypeChange() {
      if (form.isRdPerson) {
        orgPath.value = [];
        form.orgId = null;
      } else {
        deptPath.value = [];
        form.institutionId = null;
        form.dept = '';
        form.projectId = null;
      }
      // 切换类型后清除旧的校验红字（未填的必选项留待提交时再提示）
      if (formRef.value) formRef.value.clearValidate(['institutionId', 'orgId']);
    }

    // 附件：上传到 /api/file/upload，把返回信息按分类登记到当前表单（随人员一起保存）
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
        .catch((e) => {
          ElementPlus.ElMessage.error(e.message || '附件上传失败');
        });
    }

    // el-upload 自定义上传：从 beforeUpload 注入分类
    function makeUploadHandler(category) {
      return (options) => uploadAttachment(options.file, category).then(() => {
        if (options.onSuccess) options.onSuccess();
      });
    }

    function removeAttachment(index) {
      form.attachments.splice(index, 1);
    }

    // 按分类取附件（含原始下标，便于删除）
    function attachmentsOf(category) {
      const out = [];
      (form.attachments || []).forEach((a, idx) => {
        if ((a.category || '其他') === category) out.push({ ...a, idx });
      });
      return out;
    }

    // 后端存 JSON 字符串，编辑回显时解析为数组
    function parseAttachments(raw) {
      if (Array.isArray(raw)) return raw;
      if (!raw) return [];
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
      } catch (e) {
        return [];
      }
    }

    function fmtSize(n) {
      if (!n && n !== 0) return '';
      return n < 1024 ? n + ' B' : (n / 1024).toFixed(1) + ' KB';
    }

    // 列表「部门 / 组织」列：研发人员显示研发机构完整路径，辅助人员显示组织完整路径
    function fullPath(row) {
      const tree = row.isRdPerson ? institutionTree.value : orgTree.value;
      const targetId = row.isRdPerson ? row.institutionId : row.orgId;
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
      return walk(tree) ? path.join('-') : (row.dept || '—');
    }

    function typeLabel(row) {
      return row.isRdPerson === 0 ? '科研辅助人员' : '研发人员';
    }

    // 人员类型：内部员工 / 外聘人员（与研发-辅助身份正交）
    const PERSON_TYPES = ['内部员工', '外聘人员'];
    const isExternalPerson = computed(() => form.personType === '外聘人员');
    // 外聘证明：人员档案附件分类或文件名命中「合同/协议」即视为已上传
    function hasContractAttachment() {
      return (form.attachments || []).some(
        (a) => /合同|协议/.test((a.category || '') + (a.name || '')));
    }
    function personTypeLabel(row) {
      return row.personType === '外聘人员' ? '外聘人员' : '内部员工';
    }

    async function load() {
      loading.value = true;
      try {
        const data = await http.get('/api/person/list', {
          keyword: query.keyword, projectId: query.projectId,
          isRdPerson: query.isRdPerson, personType: query.personType, orgId: query.orgId,
          institutionId: query.institutionId,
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

    async function loadRelations() {
      try {
        const data = await http.get('/api/person/project-relations');
        personProjects.value = data.personProjects || {};
      } catch (e) { personProjects.value = {}; }
    }

    async function loadInstitutions() {
      try {
        const data = await http.get('/api/institution/tree');
        institutionTree.value = data.tree || [];
      } catch (e) {
        institutionTree.value = [];
      }
    }

    async function loadOrg() {
      try {
        const data = await http.get('/api/org/tree');
        orgTree.value = data.tree || [];
      } catch (e) {
        orgTree.value = [];
      }
    }

    function search() {
      query.page = 1;
      load();
    }

    function openAdd() {
      Object.assign(form, {
        id: null, projectId: null, name: '', employeeId: '', dept: '',
        phone: '', institutionId: null,
        isRdPerson: 1, personType: '内部员工', orgId: null,
        education: '', jobTitle: '', birthDate: '', resume: '', attachments: [],
      });
      deptPath.value = [];
      orgPath.value = [];
      dialogVisible.value = true;
      nextTick(() => formRef.value && formRef.value.clearValidate());
    }

    function openEdit(row) {
      const isRd = row.isRdPerson === 0 ? 0 : 1;
      Object.assign(form, {
        id: row.id, projectId: row.projectId || null, name: row.name || '',
        employeeId: row.employeeId || '', dept: row.dept || '',
        phone: row.phone || '',
        institutionId: row.institutionId || null,
        isRdPerson: isRd, orgId: row.orgId || null,
        personType: row.personType === '外聘人员' ? '外聘人员' : '内部员工',
        education: row.education || '', jobTitle: row.jobTitle || '',
        birthDate: row.birthDate ? String(row.birthDate).slice(0, 10) : '',
        resume: row.resume || '', attachments: parseAttachments(row.attachments),
      });
      deptPath.value = isRd ? buildPath(institutionTree.value, row.institutionId, row.dept) : [];
      orgPath.value = isRd ? [] : buildPath(orgTree.value, row.orgId);
      dialogVisible.value = true;
      nextTick(() => formRef.value && formRef.value.clearValidate());
    }

    async function save() {
      // 触发表单校验：研发人员必须有研发机构、辅助人员必须有组织（字段下方红字提示）
      if (formRef.value) {
        const valid = await new Promise((resolve) => formRef.value.validate(resolve));
        if (!valid) return;
      }
      // 外聘人员必须有外聘合同/劳务协议，否则不得填报劳务费（后端同样校验）
      if (form.personType === '外聘人员' && !hasContractAttachment()) {
        ElementPlus.ElMessage.warning(
          '外聘人员须上传外聘合同/劳务协议等证明材料（附件资料-外聘合同/劳务协议）');
        return;
      }
      saving.value = true;
      try {
        const payload = { ...form };
        if (form.id) {
          await http.put('/api/person', payload);
          ElementPlus.ElMessage.success('更新成功');
        } else {
          // 新增时后端自动开通基础 user 账号，按身份给出不同提示
          const data = await http.post('/api/person', payload);
          const tip = form.isRdPerson
            ? '已为该研发人员开通登录权限'
            : '已为该辅助人员开通登录权限（不可填报研发工时）';
          const typeTip = form.personType === '外聘人员'
            ? '\n人员类型：外聘人员（薪资只能填报外聘人员劳务费）' : '';
          ElementPlus.ElMessageBox.alert(
            `${tip}${typeTip}：\n用户名：${data.username}\n初始密码：123456（登录后可在顶栏「修改密码」中自行修改）`,
            '新增成功',
            { confirmButtonText: '知道了', type: 'success' }
          );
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
        await ElementPlus.ElMessageBox.confirm(
          `确认删除人员「${row.name}」吗？将停用其登录账号，并从项目参与人、成果完成人清单中移除该人（项目、成果本身保留），同时清除其本人的工时、月度工时单、薪酬、考勤与分摊等个人记录。删除后不可恢复。`,
          '提示', { type: 'warning' });
        await http.del('/api/person/' + row.id);
        ElementPlus.ElMessage.success('删除成功');
        load();
      } catch (e) {
        if (e !== 'cancel' && e && e.message) ElementPlus.ElMessage.error(e.message || '删除失败');
      }
    }

    onMounted(() => {
      load();
      loadProjects();
      loadRelations();
      loadInstitutions();
      loadOrg();
      loadIpoWarnings();
    });

    return {
      loading, list, total, query, dialogVisible, saving, form, formRef, formRules,
      projectOptions, personProjects, formProjects, projectNamesOf, institutionTree, orgTree, orgOptions, deptPath, orgPath,
      queryInstitutionPath, queryOrgPath, ipoYear, ipoWarnings, loadIpoWarnings,
      attachmentCategories: ATTACHMENT_CATEGORIES, educationOptions: EDUCATION_OPTIONS,
      makeUploadHandler, removeAttachment, attachmentsOf, fmtSize,
      onDeptChange, onOrgChange, onQueryInstitutionChange, onQueryOrgChange, onTypeChange, fullPath, typeLabel,
      personTypes: PERSON_TYPES, isExternalPerson, hasContractAttachment, personTypeLabel,
      canEdit, load, search, openAdd, openEdit, save, remove,
    };
  },
  template: `
  <el-card class="page-card" shadow="never">
    <template #header>
      <div class="card-header">
        <span>人员管理</span>
        <el-button type="primary" :disabled="!canEdit" @click="openAdd">新增人员</el-button>
      </div>
    </template>
    <el-alert type="info" :closable="false" show-icon style="margin-bottom:14px"
      title="IPO 研发占比按观察年度测算：研发工时合计 ÷ 全年制度工时，仅用于《监管规则适用指引——发行类第9号》的人员认定提示；低于50%原则上不认定为研发人员，不影响研发费用加计扣除本身。" />
    <div class="page-toolbar">
      <el-input v-model="query.keyword" placeholder="姓名" clearable style="width:160px"
                @keyup.enter="search" />
      <el-select v-model="query.isRdPerson" placeholder="人员身份" clearable style="width:150px" @change="search">
        <el-option label="研发人员" value="1" />
        <el-option label="科研辅助人员" value="0" />
      </el-select>
      <el-select v-model="query.personType" placeholder="人员类型" clearable style="width:140px" @change="search">
        <el-option v-for="t in personTypes" :key="t" :label="t" :value="t" />
      </el-select>
      <el-cascader v-model="queryInstitutionPath" :options="institutionTree"
                   :props="{ value: 'id', label: 'name', children: 'children', checkStrictly: true, emitPath: true }"
                   placeholder="研发机构" clearable filterable style="width:220px"
                   @change="onQueryInstitutionChange" />
      <el-cascader v-model="queryOrgPath" :options="orgTree"
                   :props="{ value: 'id', label: 'name', children: 'children', checkStrictly: true, emitPath: true }"
                   placeholder="所属组织" clearable filterable style="width:220px"
                   @change="onQueryOrgChange" />
      <el-select v-model="query.projectId" placeholder="所属项目" clearable filterable
                 style="width:180px" @change="search">
        <el-option v-for="p in projectOptions" :key="p.id" :label="p.name" :value="p.id" />
      </el-select>
      <el-button type="primary" @click="search">查询</el-button>
      <span style="margin-left:auto;display:flex;align-items:center;gap:6px;color:#475569">
        IPO 观察年份
        <el-date-picker :editable="true" v-model="ipoYear" type="year" value-format="YYYY"
                        placeholder="如 2026" style="width:120px" @change="loadIpoWarnings" />
      </span>
    </div>
    <el-table :data="list" border stripe v-loading="loading" empty-text="暂无人员">
      <el-table-column prop="name" label="姓名" width="100" />
      <el-table-column prop="employeeId" label="工号" width="100" />
      <el-table-column label="人员身份" width="120">
        <template #default="{ row }">
          <el-tag :type="row.isRdPerson === 0 ? 'info' : 'success'" size="small">{{ typeLabel(row) }}</el-tag>
        </template>
      </el-table-column>
      <el-table-column label="人员类型" width="110">
        <template #default="{ row }">
          <el-tag :type="row.personType === '外聘人员' ? 'warning' : 'info'" size="small">
            {{ personTypeLabel(row) }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column label="部门 / 组织" min-width="200" show-overflow-tooltip>
        <template #default="{ row }">{{ fullPath(row) }}</template>
      </el-table-column>
      <el-table-column label="所属项目" min-width="160" show-overflow-tooltip>
        <template #default="{ row }">{{ projectNamesOf(row.id) || '—' }}</template>
      </el-table-column>
      <el-table-column prop="education" label="学历" width="110">
        <template #default="{ row }">{{ row.education || '—' }}</template>
      </el-table-column>
      <el-table-column prop="jobTitle" label="职称/职务" width="120">
        <template #default="{ row }">{{ row.jobTitle || '—' }}</template>
      </el-table-column>
      <el-table-column prop="phone" label="电话" width="130" />
      <el-table-column label="IPO 研发占比" width="170">
        <template #default="{ row }">
          <template v-if="ipoWarnings[row.id]">
            <el-tooltip :content="ipoWarnings[row.id].ipoWarning || '按观察年度测算：研发工时合计 ÷ 全年制度工时'" placement="top">
              <el-tag size="small" :type="ipoWarnings[row.id].ipoLevel === 'risk' ? 'danger' : (ipoWarnings[row.id].ipoLevel === 'watch' ? 'warning' : (ipoWarnings[row.id].ipoLevel === 'full' ? 'success' : 'info'))">
                {{ ((ipoWarnings[row.id].allocationRatio || 0) * 100).toFixed(2) }}% · {{ ipoWarnings[row.id].ipoLevel === 'risk' ? '不认定' : (ipoWarnings[row.id].ipoLevel === 'watch' ? '临界' : (ipoWarnings[row.id].ipoLevel === 'full' ? '全时' : '部分')) }}
              </el-tag>
            </el-tooltip>
          </template>
          <span v-else style="color:#94a3b8">—</span>
        </template>
      </el-table-column>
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

    <el-dialog v-model="dialogVisible" :title="form.id ? '编辑人员' : '新增人员'" width="720px"
               top="5vh" class="person-dialog">
      <el-form ref="formRef" :model="form" :rules="formRules" label-width="110px" :disabled="!canEdit">
        <el-row :gutter="16">
          <el-col :span="12">
            <el-form-item label="姓名">
              <el-input v-model="form.name" placeholder="请输入姓名" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="工号">
              <el-input v-model="form.employeeId" placeholder="请输入工号" />
            </el-form-item>
          </el-col>
          <el-col :span="24">
            <el-form-item label="是否研发人员">
              <el-select v-model="form.isRdPerson" @change="onTypeChange" style="width:100%">
                <el-option label="是（研发人员：关联研发机构，可填报研发工时）" :value="1" />
                <el-option label="否（科研辅助人员：关联组织架构，不可填报研发工时）" :value="0" />
              </el-select>
            </el-form-item>
          </el-col>
          <el-col :span="24">
            <el-form-item label="人员类型">
              <el-select v-model="form.personType" style="width:100%">
                <el-option label="内部员工（薪资填工资薪金、社保、公积金）" value="内部员工" />
                <el-option label="外聘人员（薪资只填外聘人员劳务费，须上传外聘合同）" value="外聘人员" />
              </el-select>
            </el-form-item>
          </el-col>
          <el-col :span="12" v-if="form.isRdPerson">
            <el-form-item label="所属研发机构" prop="institutionId" required>
              <el-cascader v-model="deptPath" :options="institutionTree"
                           :props="{ value: 'id', label: 'name', children: 'children' }"
                           placeholder="选择研发机构" style="width:100%"
                           @change="onDeptChange" />
            </el-form-item>
          </el-col>
          <el-col :span="12" v-else>
            <el-form-item label="所属组织" prop="orgId" required>
              <el-cascader v-model="orgPath" :options="orgTree"
                           :props="{ value: 'id', label: 'name', children: 'children' }"
                           placeholder="选择组织架构节点" style="width:100%"
                           @change="onOrgChange" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="学历">
              <el-select v-model="form.education" clearable filterable allow-create default-first-option
                         placeholder="请选择或输入学历" style="width:100%">
                <el-option v-for="e in educationOptions" :key="e" :label="e" :value="e" />
              </el-select>
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="职称/职务">
              <el-input v-model="form.jobTitle" placeholder="如：高级工程师、研发主管" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="出生年月">
              <el-date-picker :editable="true" v-model="form.birthDate" type="month" value-format="YYYY-MM"
                              placeholder="选择或输入，如 2026-11" style="width:100%" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="电话">
              <el-input v-model="form.phone" placeholder="请输入电话" />
            </el-form-item>
          </el-col>
          <el-col :span="12" v-if="form.isRdPerson">
            <el-form-item label="所属项目">
              <div class="person-project-readonly">
                <template v-if="formProjects.length">
                  <el-tag v-for="pn in formProjects" :key="pn" size="small" type="info" effect="plain"
                          style="margin-right:6px;margin-bottom:4px">{{ pn }}</el-tag>
                </template>
                <span v-else class="person-project-none">暂无（在项目管理中添加参与人员后自动显示）</span>
              </div>
            </el-form-item>
          </el-col>
        </el-row>
        <el-form-item label="人员简历">
          <el-input v-model="form.resume" type="textarea" :rows="3"
                    placeholder="学习经历、工作经历、主要成果等" />
        </el-form-item>
        <el-divider content-position="left">附件资料</el-divider>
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
        <div class="form-tip" v-if="!form.isRdPerson">
          科研辅助人员不参与研发项目、不填报研发工时，薪酬不计入研发费用加计扣除口径。
        </div>
        <div class="form-tip" v-if="isExternalPerson" style="color:#B45309">
          外聘人员：薪资台账中只能填报「外聘人员劳务费」（工资薪金、社保、公积金必须为 0），
          且须在下方附件资料「外聘合同/劳务协议」中上传合同或协议等证明，未上传无法保存。
        </div>
      </el-form>
      <template #footer>
        <el-button @click="dialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="save">确定</el-button>
      </template>
    </el-dialog>
  </el-card>
  `,
};

export default PersonPage;
