// 角色权限配置：系统管理员调整各角色对各模块的查看/修改权限，保存后即时生效
// 矩阵布局：行 = 功能模块，列 = 角色，单元格内含「查看」「修改」两个开关
import { http } from '/js/api.js';

const { ref, reactive, onMounted } = Vue;

const RolePermPage = {
  setup() {
    const loading = ref(false);
    const saving = ref(false);
    const roleOptions = ref([]);
    // matrix：[{ module, name, perms: { role: { canView, canModify } } }]
    const matrix = ref([]);

    async function load() {
      loading.value = true;
      try {
        const data = await http.get('/api/role/perm/list');
        roleOptions.value = data.roles || [];
        matrix.value = (data.modules || []).map((m) => ({
          module: m.module,
          name: m.name,
          perms: reactive({ ...m.perms }),
        }));
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '加载权限矩阵失败');
      } finally {
        loading.value = false;
      }
    }

    async function save() {
      saving.value = true;
      try {
        const payload = {
          modules: matrix.value.map((m) => ({
            module: m.module,
            perms: Object.fromEntries(
              Object.entries(m.perms).map(([role, p]) => [role, {
                canView: p.canView ? 1 : 0,
                canModify: p.canModify ? 1 : 0,
              }])
            ),
          })),
        };
        await http.put('/api/role/perm', payload);
        ElementPlus.ElMessage.success('权限配置已保存，即时生效');
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '保存失败');
      } finally {
        saving.value = false;
      }
    }

    function reset() {
      load();
      ElementPlus.ElMessage.info('已重新载入服务端配置，未保存的修改将丢失');
    }

    onMounted(load);

    return { loading, saving, roleOptions, matrix, load, save, reset };
  },
  template: `
  <el-card class="page-card" shadow="never">
    <template #header>
      <div class="card-header">
        <span>角色权限配置</span>
        <div>
          <el-button @click="reset" :loading="loading">重新载入</el-button>
          <el-button type="primary" :loading="saving" @click="save">保存配置</el-button>
        </div>
      </div>
    </template>
    <el-alert type="info" :closable="false" show-icon style="margin-bottom: 16px"
              title="说明：勾选「查看」决定角色能否进入该模块并看到数据；勾选「修改」决定角色能否新增、编辑、删除该模块数据。保存后即时生效，无需重新登录。用户管理与权限配置仅系统管理员可用，不受本矩阵调整影响。" />
    <el-table :data="matrix" border stripe v-loading="loading" empty-text="暂无模块数据">
      <el-table-column prop="name" label="功能模块" min-width="140" fixed />
      <el-table-column v-for="r in roleOptions" :key="r.value" :label="r.label" min-width="170">
        <template #default="{ row }">
          <div class="perm-cell">
            <div class="perm-row">
              <span class="perm-label">查看</span>
              <el-switch v-model="row.perms[r.value].canView" />
            </div>
            <div class="perm-row">
              <span class="perm-label">修改</span>
              <el-switch v-model="row.perms[r.value].canModify" />
            </div>
          </div>
        </template>
      </el-table-column>
    </el-table>
  </el-card>
  `,
};

export default RolePermPage;
