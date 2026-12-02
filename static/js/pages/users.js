// 登录权限管理：登录用户（账号）的新增、编辑、删除、改密
import { http } from '/js/api.js';

const { ref, reactive, onMounted, computed } = Vue;

const UsersPage = {
  setup() {
    const loading = ref(false);
    const list = ref([]);
    const query = reactive({
      keyword: '', role: '', status: '', isRdPerson: '', institutionId: '', orgId: '',
    });
    const institutionTree = ref([]); // 研发机构树，供查询级联
    const orgTree = ref([]);         // 组织架构树，供查询级联
    const queryInstitutionPath = ref([]);
    const queryOrgPath = ref([]);
    const dialogVisible = ref(false);
    const pwdDialogVisible = ref(false);
    const saving = ref(false);
    const form = reactive({ id: null, username: '', realName: '', password: '', role: 'user', status: 1,
                            auditInstitutionId: null, auditOrgId: null });
    const auditInstPath = ref([]);
    const auditOrgPath = ref([]);
    const pwdForm = reactive({ id: null, username: '', oldPassword: '', newPassword: '' });

    const isSelf = (row) => {
      const u = JSON.parse(localStorage.getItem('rd_user') || '{}');
      return u.userId === row.id;
    };

    // 当前登录用户 ID（用于判断编辑的是否为自己）
    function myId() {
      const u = JSON.parse(localStorage.getItem('rd_user') || '{}');
      return u.userId;
    }

    const ROLE_NAMES = {
      admin: '系统管理员',
      finance: '财务负责人',
      rd_admin: '研发管理员',
      user: '普通用户',
    };
    const roleName = (r) => ROLE_NAMES[r] || r;
    const personTypeName = (v) => (v === 1 ? '研发人员' : (v === 0 ? '科研辅助人员' : '—'));

    // 在树中按 id 拼出完整路径（用于展示账号关联的研发机构 / 所属组织）
    function pathLabel(tree, id) {
      if (!id) return '—';
      let label = '';
      const walk = (nodes, prefix) => {
        for (const n of nodes || []) {
          const full = prefix ? prefix + ' / ' + n.name : n.name;
          if (n.id === id) { label = full; return true; }
          if (walk(n.children || [], full)) return true;
        }
        return false;
      };
      return walk(tree, '') ? label : '—';
    }
    const institutionLabel = (row) => pathLabel(institutionTree.value, row.institutionId);
    const orgLabel = (row) => pathLabel(orgTree.value, row.orgId);
    // 审核管辖：展示与按 id 反查级联路径（回显用）
    const auditInstitutionLabel = (row) => pathLabel(institutionTree.value, row.auditInstitutionId);
    const auditOrgLabel = (row) => pathLabel(orgTree.value, row.auditOrgId);
    function pathById(tree, id) {
      const walk = (nodes, prefix) => {
        for (const n of nodes || []) {
          const full = [...prefix, n.id];
          if (n.id === id) return full;
          const r = walk(n.children || [], full);
          if (r) return r;
        }
        return null;
      };
      return walk(tree, []) || [];
    }

    async function loadTrees() {
      try {
        const [ins, org] = await Promise.all([
          http.get('/api/institution/tree'),
          http.get('/api/org/tree'),
        ]);
        institutionTree.value = (ins && ins.tree) || [];
        orgTree.value = (org && org.tree) || [];
      } catch (e) {
        institutionTree.value = [];
        orgTree.value = [];
      }
    }

    // 查询区级联变化：取末级 id 作为查询条件，后端按该节点及子孙过滤
    function onQueryInstitutionChange(path) {
      query.institutionId = (path && path.length) ? path[path.length - 1] : '';
      search();
    }
    function onQueryOrgChange(path) {
      query.orgId = (path && path.length) ? path[path.length - 1] : '';
      search();
    }

    async function load() {
      loading.value = true;
      try {
        list.value = await http.get('/api/user/list', {
          keyword: query.keyword, role: query.role, status: query.status,
          isRdPerson: query.isRdPerson, institutionId: query.institutionId, orgId: query.orgId,
        });
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '加载失败');
      } finally {
        loading.value = false;
      }
    }

    function openAdd() {
      Object.assign(form, { id: null, username: '', realName: '', password: '', role: 'user', status: 1,
                            auditInstitutionId: null, auditOrgId: null });
      auditInstPath.value = [];
      auditOrgPath.value = [];
      dialogVisible.value = true;
    }

    function openEdit(row) {
      Object.assign(form, { id: row.id, username: row.username, realName: row.realName, password: '', role: row.role, status: row.status,
                            auditInstitutionId: row.auditInstitutionId || null, auditOrgId: row.auditOrgId || null });
      auditInstPath.value = pathById(institutionTree.value, form.auditInstitutionId);
      auditOrgPath.value = pathById(orgTree.value, form.auditOrgId);
      dialogVisible.value = true;
    }
    function onAuditInstChange(path) { form.auditInstitutionId = (path && path.length) ? path[path.length - 1] : null; }
    function onAuditOrgChange(path) { form.auditOrgId = (path && path.length) ? path[path.length - 1] : null; }

    async function save() {
      if (!form.username || !form.password) {
        ElementPlus.ElMessage.warning('用户名和密码不能为空');
        return;
      }
      saving.value = true;
      try {
        if (form.id) {
          // 管理员编辑：用户名可改；编辑自己时用户名不可改（走顶栏自助修改，需验原密码）
          const payload = { id: form.id, realName: form.realName, role: form.role, status: form.status,
                            auditInstitutionId: form.auditInstitutionId, auditOrgId: form.auditOrgId };
          if (form.id !== myId()) payload.username = form.username;
          await http.put('/api/user', payload);
          ElementPlus.ElMessage.success('更新成功');
        } else {
          await http.post('/api/user', { username: form.username, password: form.password, realName: form.realName,
                                         role: form.role, auditInstitutionId: form.auditInstitutionId, auditOrgId: form.auditOrgId });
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
        await ElementPlus.ElMessageBox.confirm(`确认删除用户「${row.username}」吗？`, '提示', { type: 'warning' });
        await http.del('/api/user/' + row.id);
        ElementPlus.ElMessage.success('删除成功');
        load();
      } catch (e) {
        if (e !== 'cancel' && e && e.message) ElementPlus.ElMessage.error(e.message || '删除失败');
      }
    }

    function openPwd(row) {
      Object.assign(pwdForm, { id: row.id, username: row.username, oldPassword: '', newPassword: '' });
      pwdDialogVisible.value = true;
    }

    async function savePwd() {
      if (!pwdForm.newPassword) {
        ElementPlus.ElMessage.warning('新密码不能为空');
        return;
      }
      saving.value = true;
      try {
        const payload = { id: pwdForm.id, newPassword: pwdForm.newPassword };
        if (isSelf({ id: pwdForm.id })) payload.oldPassword = pwdForm.oldPassword;
        await http.put('/api/user/password', payload);
        ElementPlus.ElMessage.success('密码修改成功');
        pwdDialogVisible.value = false;
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '修改失败');
      } finally {
        saving.value = false;
      }
    }

    function search() {
      load();
    }

    onMounted(() => { loadTrees(); load(); });

    return { loading, list, query, institutionTree, orgTree, queryInstitutionPath, queryOrgPath,
             dialogVisible, pwdDialogVisible, saving, form, pwdForm,
             load, search, openAdd, openEdit, save, remove, openPwd, savePwd, isSelf, myId,
             roleName, personTypeName, institutionLabel, orgLabel, auditInstitutionLabel, auditOrgLabel,
             auditInstPath, auditOrgPath, onAuditInstChange, onAuditOrgChange,
             onQueryInstitutionChange, onQueryOrgChange };
  },
  template: `
  <el-card class="page-card" shadow="never">
    <template #header>
      <div class="card-header">
        <span>登录权限管理</span>
        <el-button type="primary" @click="openAdd">新增用户</el-button>
      </div>
    </template>
    <div class="page-toolbar">
      <el-input v-model="query.keyword" placeholder="用户名 / 姓名" clearable style="width:200px"
                @keyup.enter="search" />
      <el-select v-model="query.role" placeholder="角色" clearable style="width:160px" @change="search">
        <el-option label="系统管理员" value="admin" />
        <el-option label="财务负责人" value="finance" />
        <el-option label="研发管理员" value="rd_admin" />
        <el-option label="普通用户" value="user" />
      </el-select>
      <el-select v-model="query.status" placeholder="状态" clearable style="width:120px" @change="search">
        <el-option label="启用" value="1" />
        <el-option label="停用" value="0" />
      </el-select>
      <el-select v-model="query.isRdPerson" placeholder="人员类型" clearable style="width:150px" @change="search">
        <el-option label="研发人员" value="1" />
        <el-option label="科研辅助人员" value="0" />
      </el-select>
      <el-cascader v-model="queryInstitutionPath" :options="institutionTree"
                   :props="{ value: 'id', label: 'name', children: 'children', checkStrictly: true, emitPath: true }"
                   placeholder="研发机构" clearable filterable style="width:210px"
                   @change="onQueryInstitutionChange" />
      <el-cascader v-model="queryOrgPath" :options="orgTree"
                   :props="{ value: 'id', label: 'name', children: 'children', checkStrictly: true, emitPath: true }"
                   placeholder="所属组织" clearable filterable style="width:210px"
                   @change="onQueryOrgChange" />
      <el-button type="primary" @click="search">查询</el-button>
    </div>
    <el-table :data="list" border stripe v-loading="loading" empty-text="暂无用户">
      <el-table-column prop="username" label="用户名" min-width="120" />
      <el-table-column prop="realName" label="姓名" min-width="100" />
      <el-table-column label="人员类型" width="120">
        <template #default="{ row }">
          <el-tag :type="row.isRdPerson === 0 ? 'info' : (row.isRdPerson === 1 ? 'success' : 'info')" size="small">
            {{ personTypeName(row.isRdPerson) }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column label="隶属研发机构" min-width="170" show-overflow-tooltip>
        <template #default="{ row }">{{ institutionLabel(row) }}</template>
      </el-table-column>
      <el-table-column label="隶属组织" min-width="170" show-overflow-tooltip>
        <template #default="{ row }">{{ orgLabel(row) }}</template>
      </el-table-column>
      <el-table-column label="角色" width="100">
        <template #default="{ row }">
          <el-tag :type="row.role === 'admin' ? 'danger' : 'info'" size="small">
            {{ roleName(row.role) }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column label="审核管辖范围" min-width="200" show-overflow-tooltip>
        <template #default="{ row }">
          <span v-if="row.role==='admin'">本企业全部</span>
          <span v-else-if="auditInstitutionLabel(row)!=='—' || auditOrgLabel(row)!=='—'">
            {{ [auditInstitutionLabel(row), auditOrgLabel(row)].filter(x=>x!=='—').join(' / ') }}
          </span>
          <span v-else style="color:#94A3B8">本企业全部（未限定）</span>
        </template>
      </el-table-column>
      <el-table-column label="状态" width="90">
        <template #default="{ row }">
          <el-tag :type="row.status === 1 ? 'success' : 'info'" size="small">
            {{ row.status === 1 ? '启用' : '停用' }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column prop="createdAt" label="创建时间" width="170" />
      <el-table-column label="操作" width="230" fixed="right">
        <template #default="{ row }">
          <el-button size="small" @click="openEdit(row)">编辑</el-button>
          <el-button size="small" type="primary" @click="openPwd(row)">改密</el-button>
          <el-button size="small" type="danger" :disabled="isSelf(row)" @click="remove(row)">删除</el-button>
        </template>
      </el-table-column>
    </el-table>

    <el-dialog v-model="dialogVisible" :title="form.id ? '编辑用户' : '新增用户'" width="460px">
      <el-form :model="form" label-width="90px">
        <el-form-item label="用户名" v-if="!form.id">
          <el-input v-model="form.username" placeholder="请输入用户名" />
        </el-form-item>
        <el-form-item label="用户名" v-else>
          <el-input v-model="form.username" :disabled="form.id === myId()" placeholder="请输入用户名" />
          <div class="form-tip" v-if="form.id === myId()">修改本人用户名请使用顶栏「修改用户名」（需验证原密码）</div>
        </el-form-item>
        <el-form-item label="密码" v-if="!form.id">
          <el-input v-model="form.password" type="password" show-password placeholder="请输入密码" />
        </el-form-item>
        <el-form-item label="姓名">
          <el-input v-model="form.realName" placeholder="请输入姓名" />
        </el-form-item>
        <el-form-item label="角色">
          <el-radio-group v-model="form.role">
            <el-radio value="admin">系统管理员</el-radio>
            <el-radio value="finance">财务负责人</el-radio>
            <el-radio value="rd_admin">研发管理员</el-radio>
            <el-radio value="user">普通用户</el-radio>
          </el-radio-group>
        </el-form-item>
        <el-form-item label="状态">
          <el-switch v-model="form.status" :active-value="1" :inactive-value="0"
                     active-text="启用" inactive-text="停用" />
        </el-form-item>
        <el-form-item label="审核管辖" v-if="form.role!=='admin' && form.role!=='user'">
          <el-cascader v-model="auditInstPath" :options="institutionTree"
                       :props="{ value: 'id', label: 'name', children: 'children', checkStrictly: true, emitPath: true }"
                       placeholder="研发机构（含下属，可空=不限）" clearable filterable style="width:100%"
                       @change="onAuditInstChange" />
          <div class="form-tip">留空表示可审核本企业全部；选定后仅审核该机构及下属人员的工时</div>
        </el-form-item>
        <el-form-item label="管辖组织" v-if="form.role!=='admin' && form.role!=='user'">
          <el-cascader v-model="auditOrgPath" :options="orgTree"
                       :props="{ value: 'id', label: 'name', children: 'children', checkStrictly: true, emitPath: true }"
                       placeholder="所属组织（含下属，可空=不限）" clearable filterable style="width:100%"
                       @change="onAuditOrgChange" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="dialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="save">确定</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="pwdDialogVisible" :title="'修改密码 - ' + pwdForm.username" width="440px">
      <el-form :model="pwdForm" label-width="90px">
        <el-form-item v-if="isSelf({ id: pwdForm.id })" label="原密码">
          <el-input v-model="pwdForm.oldPassword" type="password" show-password placeholder="请输入原密码" />
        </el-form-item>
        <el-form-item label="新密码">
          <el-input v-model="pwdForm.newPassword" type="password" show-password placeholder="请输入新密码" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="pwdDialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="savePwd">确定</el-button>
      </template>
    </el-dialog>
  </el-card>
  `,
};

export default UsersPage;
