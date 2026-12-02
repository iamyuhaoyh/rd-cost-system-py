// 研发机构设置：默认只读展示组织结构图，点击底部"信息修改"才进入编辑态。
// 只读态：节点展示名称/类型/简介/层级，点击名称可查看该机构研发人员详情；
// 编辑态：节点出现"新增子级/编辑/删除"按钮，另有页面级"新增一级机构"（树为空时也可创建首个节点）；
// 增删改弹窗即时保存，点"保存修改"退出编辑态。
// 组织结构图：按 parentId 层级关系递归渲染，CSS 连线展示树形结构。
import { http, canModify } from '/js/api.js';
import OrgNode from '/js/components/org-tree.js';

const { ref, reactive, onMounted, computed } = Vue;

// 从 el-select(allow-create) 实例中读取用户当前输入的文本（可能还没同步到 v-model）。
// Element Plus 在 allow-create 模式下，用户输入后若未按回车直接点按钮，v-model 不会更新，
// 此处直接读输入框 DOM 值作为兜底，保证"输入即创建"符合用户直觉。
function readSelectInput(selectRef) {
  const el = selectRef && selectRef.value;
  if (!el) return '';
  const root = el.$el || el;
  const input = root.querySelector && root.querySelector('input');
  return input ? (input.value || '').trim() : '';
}

const InstitutionPage = {
  components: { OrgNode },
  setup() {
    const loading = ref(false);
    const editing = ref(false);   // 页面编辑态：false 只读 / true 可编辑
    const treeData = ref([]);
    const nodeMap = ref({});      // id -> 节点映射，用于查询上级机构名称
    const dialogVisible = ref(false);
    const detailVisible = ref(false);  // 机构详情弹窗
    const viewNode = ref(null);        // 当前查看的机构节点
    const detailPersons = ref([]);     // 当前机构关联的研发人员名单
    const detailPersonsLoading = ref(false);
    const saving = ref(false);
    const enterpriseId = ref(null);
    const orgTypeOptions = ref([]);    // 组织类型下拉选项（字典 org_type）
    const orgTypeSelectRef = ref(null); // el-select 实例，用于兜底读取用户未回车确认的输入值
    const orgTypeInputText = ref('');   // 实时捕获用户在下拉输入框里键入的文本（未按回车时 v-model 不会更新）

    // 页面级权限：机构修改权 = 管理员/研发管理员，财务负责人等只读
    const canEdit = computed(() => canModify('institution'));

    const form = reactive({
      id: null, parentId: 0, levelNo: 1, name: '', orgType: '', intro: '', sortOrder: 1,
    });

    // 新增时的默认排序：同级已有节点最大排序值 +1（第一个 1、第二个 2、第三个 3……）
    // 新增一级机构看根节点列表，新增子级看该节点的 children。
    function nextSortOrder(parent) {
      const siblings = parent ? (parent.children || []) : treeData.value;
      if (!siblings.length) return 1;
      const max = siblings.reduce((m, n) => Math.max(m, Number(n.sortOrder) || 0), 0);
      return max + 1;
    }

    async function loadEnterprise() {
      try {
        const ent = await http.get('/api/enterprise/current');
        enterpriseId.value = ent.id;
      } catch (e) {
        enterpriseId.value = null;
      }
    }

    // 加载组织类型下拉选项；自定义新类型随机构保存后由后端登记字典，重新加载即可见
    async function loadOrgTypes() {
      try {
        const data = await http.get('/api/org-type/options');
        orgTypeOptions.value = (data.options || []).map(o => ({ label: o.label, value: o.value }));
      } catch (e) {
        orgTypeOptions.value = [];
      }
    }

    async function load() {
      loading.value = true;
      try {
        const data = await http.get('/api/institution/tree');
        treeData.value = data.tree || [];
        // 构建 id -> 节点映射，供详情弹窗查询上级机构名称
        const map = {};
        (function walk(nodes) {
          for (const n of nodes) {
            map[n.id] = n;
            walk(n.children || []);
          }
        })(treeData.value);
        nodeMap.value = map;
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '加载失败');
      } finally {
        loading.value = false;
      }
    }

    // 查看机构详情：点击名称（只读态）弹出详情弹窗，展示全部输入信息及该机构关联的研发人员
    function viewDetail(node) {
      if (!node) return;
      viewNode.value = node;
      detailVisible.value = true;
      loadDetailPersons(node);
    }

    // 加载机构关联的研发人员（含所有下属机构）
    async function loadDetailPersons(node) {
      detailPersonsLoading.value = true;
      detailPersons.value = [];
      try {
        const data = await http.get('/api/institution/persons', { institutionId: node.id });
        detailPersons.value = data.persons || [];
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '研发人员加载失败');
      } finally {
        detailPersonsLoading.value = false;
      }
    }

    function openAdd(parent) {
      Object.assign(form, {
        id: null, parentId: parent ? parent.id : 0,
        levelNo: parent ? (parent.levelNo || 1) + 1 : 1,
        name: '', orgType: '', intro: '', sortOrder: nextSortOrder(parent),
      });
      orgTypeInputText.value = '';
      dialogVisible.value = true;
    }

    function openEdit(node) {
      Object.assign(form, {
        id: node.id, parentId: node.parentId || 0, levelNo: node.levelNo || 1,
        name: node.name || '', orgType: node.orgType || '', intro: node.intro || '',
        sortOrder: node.sortOrder || 1,
      });
      orgTypeInputText.value = node.orgType || '';
      dialogVisible.value = true;
    }

    async function save() {
      if (!form.name) {
        ElementPlus.ElMessage.warning('请输入机构名称');
        return;
      }
      // 兜底：用户在该下拉输入了新类型但没按回车（直接点确定）时，v-model 未更新，
      // 用 @keyup 实时捕获的文本 / 输入框 DOM 值补上，确保新类型随机构一起保存并登记字典。
      const typed = (orgTypeInputText.value || '').trim() || readSelectInput(orgTypeSelectRef);
      if (!form.orgType && typed) form.orgType = typed;
      saving.value = true;
      try {
        const payload = {
          name: form.name, orgType: form.orgType, intro: form.intro,
          sortOrder: form.sortOrder, parentId: form.parentId, levelNo: form.levelNo,
          enterpriseId: enterpriseId.value,
        };
        if (form.id) {
          payload.id = form.id;
          await http.put('/api/institution', payload);
          ElementPlus.ElMessage.success('更新成功');
        } else {
          await http.post('/api/institution', payload);
          ElementPlus.ElMessage.success('新增成功');
        }
        dialogVisible.value = false;
        load();
        loadOrgTypes();  // 刷新下拉：新输入的类型后端已登记字典，立即出现在下次选择中
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '操作失败');
      } finally {
        saving.value = false;
      }
    }

    async function remove(node) {
      try {
        await ElementPlus.ElMessageBox.confirm(`确认删除机构「${node.name}」吗？子机构需先删除。`, '提示', { type: 'warning' });
        await http.del('/api/institution/' + node.id);
        ElementPlus.ElMessage.success('删除成功');
        load();
      } catch (e) {
        if (e !== 'cancel' && e && e.message) ElementPlus.ElMessage.error(e.message || '删除失败');
      }
    }

    // 底部按钮：只读态进入编辑态；编辑态退出编辑态（增删改弹窗已即时保存）
    // 无修改权时直接拒绝进入编辑态
    function toggleEdit() {
      if (!canEdit.value) {
        ElementPlus.ElMessage.warning('当前账号无修改权限，仅可查看');
        return;
      }
      if (editing.value) {
        editing.value = false;
        ElementPlus.ElMessage.success('修改已保存，已退出编辑');
      } else {
        editing.value = true;
      }
    }

    onMounted(() => {
      loadEnterprise();
      loadOrgTypes();
      load();
    });

    return {
      loading, editing, treeData, nodeMap, dialogVisible, detailVisible, viewNode,
      detailPersons, detailPersonsLoading, saving, form, canEdit, orgTypeOptions, orgTypeSelectRef, orgTypeInputText,
      load, loadOrgTypes, openAdd, openEdit, save, remove, toggleEdit, viewDetail,
    };
  },
  template: `
  <el-card class="page-card" shadow="never" v-loading="loading">
    <template #header>
      <div class="card-header">
        <span>研发机构设置</span>
      </div>
    </template>

    <!-- 编辑态工具条：页面级新增一级机构入口（树为空时也能创建第一个节点），并说明节点上的操作 -->
    <div class="org-edit-toolbar" v-if="editing">
      <span class="org-edit-tip">编辑中：可点击节点上的「新增子级 / 编辑 / 删除」操作，修改即时保存</span>
      <el-button type="primary" size="small" @click="openAdd(null)">新增一级机构</el-button>
    </div>

    <!-- 组织结构图：按层级关系递归渲染（只读态无操作按钮，编辑态节点出现操作按钮） -->
    <div class="org-tree-wrap" v-if="treeData.length">
      <OrgNode v-for="root in treeData" :key="root.id" :node="root" :editing="editing"
               @add-child="openAdd" @edit="openEdit" @remove="remove" @view="viewDetail" />
    </div>
    <el-empty v-else :description="editing ? '暂无研发机构，点击「新增一级机构」开始创建' : '暂无研发机构，点击底部「信息修改」进行新增'">
      <el-button v-if="editing" type="primary" @click="openAdd(null)">新增一级机构</el-button>
    </el-empty>

    <!-- 页面最底端：信息修改与保存按钮（无修改权时点击给出提示，不再静默禁用） -->
    <div class="page-edit-bar">
      <el-button type="primary" :title="canEdit ? '' : '当前账号无修改权限，仅可查看'" @click="toggleEdit">
        {{ editing ? '保存修改' : '信息修改' }}
      </el-button>
    </div>

    <el-dialog v-model="dialogVisible" :title="form.id ? '编辑机构' : '新增机构'" width="480px">
      <el-form :model="form" label-width="90px" :disabled="!canEdit">
        <el-form-item label="机构名称">
          <el-input v-model="form.name" placeholder="请输入机构名称" />
        </el-form-item>
        <el-form-item label="机构类型">
          <el-select ref="orgTypeSelectRef" v-model="form.orgType" filterable allow-create default-first-option clearable
                     placeholder="可搜索选择，或直接输入新类型（无需回车）" style="width:100%"
                     @keyup="orgTypeInputText = $event.target.value">
            <el-option v-for="opt in orgTypeOptions" :key="opt.value" :label="opt.label" :value="opt.value" />
          </el-select>
        </el-form-item>
        <el-form-item label="机构简介">
          <el-input v-model="form.intro" type="textarea" :rows="3" placeholder="请输入机构简介" />
        </el-form-item>
        <el-form-item label="层级">
          <el-input-number v-model="form.levelNo" :min="1" controls-position="right" style="width:100%" />
        </el-form-item>
        <el-form-item label="排序">
          <el-input-number v-model="form.sortOrder" :min="1" controls-position="right" style="width:100%" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="dialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="save">确定</el-button>
      </template>
    </el-dialog>

    <!-- 机构详情：点击机构名称（只读态）弹出，展示全部输入信息与关联研发人员 -->
    <el-dialog v-model="detailVisible" title="机构详情" width="640px" class="org-detail-dialog">
      <el-descriptions v-if="viewNode" :column="1" border class="org-detail-desc">
        <el-descriptions-item label="机构名称">{{ viewNode.name }}</el-descriptions-item>
        <el-descriptions-item label="机构类型">{{ viewNode.orgType || '—' }}</el-descriptions-item>
        <el-descriptions-item label="机构简介">{{ viewNode.intro || '—' }}</el-descriptions-item>
        <el-descriptions-item label="层级">第 {{ viewNode.levelNo }} 级</el-descriptions-item>
        <el-descriptions-item label="排序">{{ viewNode.sortOrder }}</el-descriptions-item>
        <el-descriptions-item label="上级机构">
          {{ (viewNode.parentId && nodeMap[viewNode.parentId] && nodeMap[viewNode.parentId].name) || '—' }}
        </el-descriptions-item>
        <el-descriptions-item label="创建时间">{{ viewNode.createdAt || '—' }}</el-descriptions-item>
        <el-descriptions-item label="更新时间">{{ viewNode.updatedAt || '—' }}</el-descriptions-item>
      </el-descriptions>

      <!-- 关联研发人员：含所有下属机构，展示总数与名单 -->
      <div class="org-persons-block">
        <div class="org-persons-head">
          <span class="org-persons-title">研发人员（{{ detailPersons.length }} 人）</span>
        </div>
        <el-table v-loading="detailPersonsLoading" :data="detailPersons" size="small"
                  border empty-text="暂无关联研发人员">
          <el-table-column prop="name" label="姓名" width="100" />
          <el-table-column prop="employeeId" label="工号" width="110" />
          <el-table-column prop="dept" label="部门" min-width="140" show-overflow-tooltip />
          <el-table-column prop="position" label="岗位" width="120" />
        </el-table>
      </div>

      <template #footer>
        <el-button type="primary" @click="detailVisible = false">关闭</el-button>
      </template>
    </el-dialog>
  </el-card>
  `,
};

export default InstitutionPage;
