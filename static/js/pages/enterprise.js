// 企业信息：顶部横向分页导航管理。
// 页签依次为：企业信息、企业简介、主营业务、组织架构、研发体系、创新成就。
// 页面默认只读展示（表单字段只读、允许选择与拷贝；富文本只读渲染）；
// 页面最底端提供"信息修改/保存修改"按钮，点击进入编辑态，保存后恢复只读。
// 富文本编辑使用 WangEditor v5：支持图片上传、裁剪、缩放、旋转、对齐、文字环绕等高级能力。
// "组织架构"页签为组织结构图管理（类似研发机构设置）：页签内自带编辑入口。
// 进入编辑态后提供"新增一级组织"（树为空时也能创建首个节点）与节点上的增删改按钮；
// 只读态点击组织名称弹出详情：按 org_id 精确展示该组织（含下属）的两类人员，
// 历史无组织关联的研发人员仍按同名研发机构兜底。
import { http, getToken, canModify } from '/js/api.js';
import OrgNode from '/js/components/org-tree.js';

const { ref, reactive, computed, nextTick, watch, onMounted } = Vue;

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

// 分页页签配置：key 对应 form 字段与后端列；base 页签为常规信息表单
// orgStructure 为组织结构图管理页签（非富文本），自带增删改，不参与富文本编辑器逻辑
const pageTabs = [
  { key: 'base', label: '企业信息', rich: false },
  { key: 'introduction', label: '企业简介', rich: true },
  { key: 'mainBusiness', label: '主营业务', rich: true },
  { key: 'orgStructure', label: '组织架构', rich: false, org: true },
  { key: 'rdSystem', label: '研发体系', rich: true },
  { key: 'innovationAchievement', label: '创新成就', rich: true },
];

const EnterprisePage = {
  components: { OrgNode },
  setup() {
    const loading = ref(false);
    const saving = ref(false);
    const form = reactive({
      id: null,
      // 基本信息
      name: '', code: '', legalPerson: '', industry: '', enterpriseType: '',
      registeredCapital: 0, establishedDate: '', email: '',
      contactPerson: '', contactPhone: '',
      // 经营信息
      revenue: 0, address: '', businessScope: '',
      // 富文本
      introduction: '', mainBusiness: '', orgStructure: '',
      rdSystem: '', innovationAchievement: '',
      // 创新成果
      isHighTech: '否', patentCount: 0, rdStaffCount: 0,
      rdInstitutionName: '', rdInstitutionLevel: '',
    });

    // ---------- 页面级状态 ----------
    const activeKey = ref('base');   // 当前选中页签
    const editing = ref(false);      // 页面编辑态：false 只读 / true 可编辑
    const html = ref('');            // 当前富文本页签已保存的内容
    // 页面级权限：企业信息修改权仅系统管理员，其余角色只读
    const canEdit = computed(() => canModify('enterprise'));
    const canOrgEdit = computed(() => canModify('org'));
    let editor = null;               // WangEditor 实例，仅"编辑态 + 富文本页签"时存在
    let toolbar = null;              // WangEditor 工具栏实例

    const currentTab = computed(() =>
      pageTabs.find((t) => t.key === activeKey.value) || pageTabs[0]
    );
    const isRichTab = computed(() => currentTab.value.rich);
    const isOrgTab = computed(() => !!currentTab.value.org);

    // ---------- 组织架构页签状态（组织结构图管理，交互同研发机构设置） ----------
    const orgTree = ref([]);          // 组织架构树数据
    const orgNodeMap = ref({});       // id -> 组织节点映射，供详情弹窗查询上级组织名称
    const orgEditing = ref(false);    // 组织架构页签编辑态：false 只读 / true 可增删改
    const orgDialogVisible = ref(false);
    const orgSaving = ref(false);
    const orgDetailVisible = ref(false);      // 组织详情弹窗（只读态点击组织名称）
    const viewOrgNode = ref(null);            // 当前查看的组织节点
    const orgDetailPersons = ref([]);         // 通过 org_id 关联的研发人员
    const orgDetailSupportPersons = ref([]);  // 通过 org_id 关联的科研辅助人员
    const orgDetailPersonsLoading = ref(false);
    const orgDetailMatched = ref('');         // 兜底匹配到的同名研发机构名称
    const orgForm = reactive({
      id: null, parentId: 0, levelNo: 1, name: '', orgType: '', intro: '', sortOrder: 1,
    });
    const orgTypeOptions = ref([]);   // 组织类型下拉选项（字典 org_type）
    const orgTypeSelectRef = ref(null); // el-select 实例，兜底读取未回车确认的输入值
    const orgTypeInputText = ref('');   // 实时捕获用户在下拉输入框里键入的文本（未按回车时 v-model 不会更新）

    // 新增组织时的默认排序：同级已有节点最大排序值 +1（第一个 1、第二个 2、第三个 3……）
    function nextOrgSortOrder(parent) {
      const siblings = parent ? (parent.children || []) : orgTree.value;
      if (!siblings.length) return 1;
      const max = siblings.reduce((m, n) => Math.max(m, Number(n.sortOrder) || 0), 0);
      return max + 1;
    }

    async function loadOrg() {
      try {
        const data = await http.get('/api/org/tree');
        orgTree.value = data.tree || [];
        // 构建 id -> 节点映射，供详情弹窗查询上级组织名称
        const map = {};
        (function walk(nodes) {
          for (const n of nodes || []) {
            map[n.id] = n;
            walk(n.children || []);
          }
        })(orgTree.value);
        orgNodeMap.value = map;
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '组织架构加载失败');
      }
    }

    // 加载组织类型下拉选项；自定义新类型随组织保存后由后端登记字典，重新加载即可见
    async function loadOrgTypes() {
      try {
        const data = await http.get('/api/org-type/options');
        orgTypeOptions.value = (data.options || []).map(o => ({ label: o.label, value: o.value }));
      } catch (e) {
        orgTypeOptions.value = [];
      }
    }

    function openOrgAdd(parent) {
      Object.assign(orgForm, {
        id: null, parentId: parent ? parent.id : 0,
        levelNo: parent ? (parent.levelNo || 1) + 1 : 1,
        name: '', orgType: '', intro: '', sortOrder: nextOrgSortOrder(parent),
      });
      orgTypeInputText.value = '';
      orgDialogVisible.value = true;
    }

    function openOrgEdit(node) {
      Object.assign(orgForm, {
        id: node.id, parentId: node.parentId || 0, levelNo: node.levelNo || 1,
        name: node.name || '', orgType: node.orgType || '', intro: node.intro || '',
        sortOrder: node.sortOrder || 1,
      });
      orgTypeInputText.value = node.orgType || '';
      orgDialogVisible.value = true;
    }

    async function saveOrg() {
      if (!orgForm.name) {
        ElementPlus.ElMessage.warning('请输入组织名称');
        return;
      }
      // 兜底：用户在该下拉输入了新类型但没按回车（直接点确定）时，v-model 未更新，
      // 用 @keyup 实时捕获的文本 / 输入框 DOM 值补上，确保新类型随组织一起保存并登记字典。
      const typed = (orgTypeInputText.value || '').trim() || readSelectInput(orgTypeSelectRef);
      if (!orgForm.orgType && typed) orgForm.orgType = typed;
      orgSaving.value = true;
      try {
        const payload = {
          name: orgForm.name, orgType: orgForm.orgType, intro: orgForm.intro,
          sortOrder: orgForm.sortOrder, parentId: orgForm.parentId, levelNo: orgForm.levelNo,
          enterpriseId: form.id,
        };
        if (orgForm.id) {
          payload.id = orgForm.id;
          await http.put('/api/org', payload);
          ElementPlus.ElMessage.success('更新成功');
        } else {
          await http.post('/api/org', payload);
          ElementPlus.ElMessage.success('新增成功');
        }
        orgDialogVisible.value = false;
        loadOrg();
        loadOrgTypes();  // 刷新下拉：新输入的类型后端已登记字典，立即出现在下次选择中
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '操作失败');
      } finally {
        orgSaving.value = false;
      }
    }

    async function removeOrg(node) {
      try {
        await ElementPlus.ElMessageBox.confirm(`确认删除组织「${node.name}」吗？子组织需先删除。`, '提示', { type: 'warning' });
        await http.del('/api/org/' + node.id);
        ElementPlus.ElMessage.success('删除成功');
        loadOrg();
      } catch (e) {
        if (e !== 'cancel' && e && e.message) ElementPlus.ElMessage.error(e.message || '删除失败');
      }
    }

    // 只读态点击组织名称：弹出详情，展示输入信息与该组织（含下属）关联的两类人员
    function viewOrgDetail(node) {
      if (!node) return;
      viewOrgNode.value = node;
      orgDetailVisible.value = true;
      loadOrgDetailPersons(node);
    }

    async function loadOrgDetailPersons(node) {
      orgDetailPersonsLoading.value = true;
      orgDetailPersons.value = [];
      orgDetailSupportPersons.value = [];
      orgDetailMatched.value = '';
      try {
        // 主口径：人员表中按 org_id（含下属组织）精确关联，按人员类型分组返回
        const data = await http.get('/api/org/persons', { orgId: node.id });
        orgDetailPersons.value = data.rdPersons || [];
        orgDetailSupportPersons.value = data.supportPersons || [];
        // 兜底：历史研发人员未设置 org_id 时，按同名研发机构展示（兼容旧数据）
        if (!orgDetailPersons.value.length) {
          const tree = await http.get('/api/institution/tree');
          const all = [];
          (function walk(nodes) {
            for (const n of nodes || []) {
              all.push(n);
              walk(n.children || []);
            }
          })(tree.tree || []);
          const matched = all.find((n) => n.name === node.name);
          if (matched) {
            orgDetailMatched.value = matched.name;
            const persons = await http.get('/api/institution/persons', { institutionId: matched.id });
            orgDetailPersons.value = persons.persons || [];
          }
        }
      } catch (e) {
        // 人员区块加载失败不阻断组织本身的信息展示
      } finally {
        orgDetailPersonsLoading.value = false;
      }
    }

    // 组织架构页签编辑入口：只读态进入编辑态；编辑态退出编辑态（增删改弹窗已即时保存）
    // 无组织架构修改权时拒绝进入编辑态
    function toggleOrgEdit() {
      if (!canOrgEdit.value) {
        ElementPlus.ElMessage.warning('当前账号无修改权限，仅可查看');
        return;
      }
      if (orgEditing.value) {
        orgEditing.value = false;
        ElementPlus.ElMessage.success('修改已保存，已退出编辑');
      } else {
        orgEditing.value = true;
      }
    }

    // Switch 无 readonly 属性：只读态下用 before-change 拦截切换，视觉保持正常（不灰化）
    function beforeSwitchChange() {
      if (!editing.value) {
        ElementPlus.ElMessage.warning('当前为只读模式，点击底部“信息修改”后才能修改');
        return Promise.reject(new Error('readonly'));
      }
      return true;
    }

    // 图片上传：走 /api/file/upload，成功后插入到编辑器光标位置
    function customUploadImage(file, insertFn) {
      const fd = new FormData();
      fd.append('file', file);
      return fetch('/api/file/upload', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + getToken() },
        body: fd,
      })
        .then((res) => res.json())
        .then((data) => {
          if (data.code !== 200) {
            ElementPlus.ElMessage.error(data.message || '图片上传失败');
            return;
          }
          insertFn(data.data.url, file.name, data.data.url);
        })
        .catch(() => {
          ElementPlus.ElMessage.error('图片上传失败');
        });
    }

    // 销毁编辑器：先销毁实例（含工具栏），再清空容器 DOM，避免残留
    function destroyEditor() {
      if (toolbar) {
        try { toolbar.destroy(); } catch (e) { /* 忽略重复销毁 */ }
        toolbar = null;
      }
      if (editor) {
        try { editor.destroy(); } catch (e) { /* 忽略重复销毁 */ }
        editor = null;
      }
      const area = document.getElementById('wang-edit-area');
      if (area) area.innerHTML = '';
    }

    // 初始化当前富文本页签的 WangEditor
    function initEditor() {
      const el = document.getElementById('wang-editor');
      const bar = document.getElementById('wang-toolbar');
      if (!el || !bar || editor) return;
      editor = wangEditor.createEditor({
        selector: el,
        html: html.value || '<p><br></p>',
        config: {
          // 显式中文：工具栏按钮、悬浮菜单（编辑/删除/查看/全屏）文案统一中文
          locale: 'zh-CN',
          placeholder: '请输入' + currentTab.value.label,
          autoFocus: false,
          // 图片上传由自定义逻辑接管（走 /api/file/upload）
          uploadImgCustomUpload: customUploadImage,
          // 图片悬浮工具栏：编辑（裁剪/缩放/旋转）、删除、查看、全屏
          hoverbarKeys: {
            image: ['delete', 'edit', 'view', 'fullScreen'],
          },
        },
      });
      toolbar = wangEditor.createToolbar({
        editor,
        selector: bar,
        config: {},
      });
      // 挂到容器上，便于外部获取实例与调试
      el.__editor = editor;
    }

    // 页签或编辑态变化时，维护编辑器：编辑态且当前为富文本页签则初始化，否则销毁
    watch([activeKey, editing], async ([key, ed]) => {
      if (ed && isRichTab.value) {
        await nextTick();
        initEditor();
      } else {
        destroyEditor();
      }
    });

    // 切换页签：编辑态下从富文本页签切走会丢弃该页签未保存的修改，需用户确认
    function switchTab(t) {
      if (t.key === activeKey.value) return;
      if (editing.value && isRichTab.value && editor) {
        ElementPlus.ElMessageBox.confirm(
          '当前页签的修改尚未保存，切换将丢弃未保存的内容，是否继续？',
          '切换页签',
          { confirmButtonText: '放弃并切换', cancelButtonText: '留在本页签', type: 'warning' }
        )
          .then(() => {
            destroyEditor();
            activeKey.value = t.key;
            if (t.rich) html.value = form[t.key] || '';
            // 进入组织架构页签时加载组织树
            if (t.org) loadOrg();
          })
          .catch(() => {});
        return;
      }
      activeKey.value = t.key;
      if (t.rich) html.value = form[t.key] || '';
      // 进入组织架构页签时加载组织树
      if (t.org) loadOrg();
    }

    // 底部按钮：只读态进入编辑态；编辑态保存全部内容（无修改权时拒绝进入编辑态）
    async function toggleEdit() {
      if (!canEdit.value) {
        ElementPlus.ElMessage.warning('当前账号无修改权限，仅可查看');
        return;
      }
      if (editing.value) {
        await saveAll();
      } else {
        editing.value = true;
      }
    }

    // 保存全部内容：表单字段 + 当前富文本页签内容
    async function saveAll() {
      saving.value = true;
      try {
        // 收集当前富文本页签的编辑内容
        if (isRichTab.value && editor) {
          form[activeKey.value] = editor.getHtml();
          html.value = form[activeKey.value];
        }
        await http.put('/api/enterprise', { ...form });
        ElementPlus.ElMessage.success('保存成功');
        destroyEditor();
        editing.value = false;
        load(); // 重新加载，确保展示最新数据
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '保存失败');
      } finally {
        saving.value = false;
      }
    }

    async function load() {
      loading.value = true;
      try {
        const data = await http.get('/api/enterprise/current');
        Object.assign(form, {
          id: data.id,
          // 基本信息
          name: data.name || '',
          code: data.code || '',
          legalPerson: data.legalPerson || '',
          industry: data.industry || '',
          enterpriseType: data.enterpriseType || '',
          registeredCapital: data.registeredCapital || 0,
          establishedDate: data.establishedDate || '',
          email: data.email || '',
          contactPerson: data.contactPerson || '',
          contactPhone: data.contactPhone || '',
          // 经营信息
          revenue: data.revenue || 0,
          address: data.address || '',
          businessScope: data.businessScope || '',
          // 富文本
          introduction: data.introduction || '',
          mainBusiness: data.mainBusiness || '',
          orgStructure: data.orgStructure || '',
          rdSystem: data.rdSystem || '',
          innovationAchievement: data.innovationAchievement || '',
          // 创新成果
          isHighTech: data.isHighTech || '否',
          patentCount: data.patentCount || 0,
          rdStaffCount: data.rdStaffCount || 0,
          rdInstitutionName: data.rdInstitutionName || '',
          rdInstitutionLevel: data.rdInstitutionLevel || '',
        });
        if (isRichTab.value) html.value = form[activeKey.value] || '';
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '加载失败');
      } finally {
        loading.value = false;
      }
    }

    onMounted(() => {
      load();
      loadOrgTypes();
    });

    return {
      loading, saving, form,
      pageTabs, activeKey, editing, html, currentTab, isRichTab, isOrgTab,
      canEdit, canOrgEdit,
      orgTree, orgNodeMap, orgEditing, orgDialogVisible, orgSaving, orgForm, orgTypeOptions, orgTypeSelectRef, orgTypeInputText,
      orgDetailVisible, viewOrgNode, orgDetailPersons, orgDetailSupportPersons,
      orgDetailPersonsLoading, orgDetailMatched,
      switchTab, toggleEdit, beforeSwitchChange,
      loadOrg, loadOrgTypes, openOrgAdd, openOrgEdit, saveOrg, removeOrg, toggleOrgEdit, viewOrgDetail,
    };
  },
  template: `
  <el-card class="page-card" shadow="never" v-loading="loading">
    <!-- 顶部横向分页导航（无卡片标题与保存按钮） -->
    <div class="page-tabs">
      <div v-for="t in pageTabs" :key="t.key" class="page-tab-item"
           :class="{ 'is-active': activeKey === t.key }"
           @click="switchTab(t)">
        {{ t.label }}
      </div>
    </div>

    <!-- 内容区 -->
    <div class="page-tab-content">
      <!-- "企业信息"页签：常规表单，默认只读（字段只读，允许选择与拷贝） -->
      <el-form v-if="!isRichTab && !isOrgTab" :model="form" label-width="120px" class="enterprise-form">
        <div class="section-title">基本信息</div>
        <el-row :gutter="20">
          <el-col :span="12">
            <el-form-item label="企业名称">
              <el-input v-model="form.name" placeholder="请输入企业名称" :readonly="!editing" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="统一社会信用代码">
              <el-input v-model="form.code" placeholder="请输入信用代码" :readonly="!editing" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="法定代表人">
              <el-input v-model="form.legalPerson" placeholder="请输入法定代表人" :readonly="!editing" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="所属行业">
              <el-input v-model="form.industry" placeholder="请输入所属行业" :readonly="!editing" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="企业类型">
              <el-input v-model="form.enterpriseType" placeholder="如：有限责任公司" :readonly="!editing" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="注册资本（万元）">
              <el-input-number v-model="form.registeredCapital" :min="0" :precision="2"
                               controls-position="right" style="width:100%" :readonly="!editing" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="成立日期">
              <el-date-picker v-model="form.establishedDate" type="date"
                              value-format="YYYY-MM-DD" placeholder="选择或输入，如 2026-11-25"
                              style="width:100%" :readonly="!editing" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="电子邮箱">
              <el-input v-model="form.email" placeholder="请输入电子邮箱" :readonly="!editing" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="联系人">
              <el-input v-model="form.contactPerson" placeholder="请输入联系人" :readonly="!editing" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="联系电话">
              <el-input v-model="form.contactPhone" placeholder="请输入联系电话" :readonly="!editing" />
            </el-form-item>
          </el-col>
        </el-row>

        <div class="section-title">经营信息</div>
        <el-row :gutter="20">
          <el-col :span="12">
            <el-form-item label="营业收入（元）">
              <el-input-number v-model="form.revenue" :min="0" :precision="2"
                               controls-position="right" style="width:100%" :readonly="!editing" />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="企业地址">
              <el-input v-model="form.address" placeholder="请输入企业地址" :readonly="!editing" />
            </el-form-item>
          </el-col>
          <el-col :span="24">
            <el-form-item label="经营范围">
              <el-input v-model="form.businessScope" type="textarea" :rows="2"
                        placeholder="请输入经营范围" :readonly="!editing" />
            </el-form-item>
          </el-col>
        </el-row>

        <div class="section-title">创新成果</div>
        <el-row :gutter="20">
          <el-col :span="8">
            <el-form-item label="高新技术企业">
              <el-switch v-model="form.isHighTech" active-value="是" inactive-value="否"
                         active-text="是" inactive-text="否"
                         :before-change="beforeSwitchChange" />
            </el-form-item>
          </el-col>
          <el-col :span="8">
            <el-form-item label="专利数量">
              <el-input-number v-model="form.patentCount" :min="0"
                               controls-position="right" style="width:100%" :readonly="!editing" />
            </el-form-item>
          </el-col>
          <el-col :span="8">
            <el-form-item label="研发人员数">
              <el-input-number v-model="form.rdStaffCount" :min="0"
                               controls-position="right" style="width:100%" :readonly="!editing" />
            </el-form-item>
          </el-col>
          <el-col :span="8">
            <el-form-item label="研发机构类型">
              <el-input v-model="form.rdInstitutionName" placeholder="如：企业技术中心" :readonly="!editing" />
            </el-form-item>
          </el-col>
          <el-col :span="8">
            <el-form-item label="研发机构级别">
              <el-input v-model="form.rdInstitutionLevel" placeholder="如：省级" :readonly="!editing" />
            </el-form-item>
          </el-col>
        </el-row>
      </el-form>

      <!-- "组织架构"页签：组织结构图管理，交互同研发机构设置（只读展示，编辑态增删改） -->
      <template v-else-if="isOrgTab">
        <!-- 编辑态工具条：页面级新增一级组织入口（树为空时也能创建第一个节点） -->
        <div class="org-edit-toolbar" v-if="orgEditing">
          <span class="org-edit-tip">编辑中：可点击节点上的「新增子级 / 编辑 / 删除」操作，修改即时保存</span>
          <el-button type="primary" size="small" @click="openOrgAdd(null)">新增一级组织</el-button>
        </div>

        <div class="org-tree-wrap" v-if="orgTree.length">
          <OrgNode v-for="root in orgTree" :key="root.id" :node="root" :editing="orgEditing"
                   @add-child="openOrgAdd" @edit="openOrgEdit" @remove="removeOrg" @view="viewOrgDetail" />
        </div>
        <el-empty v-else :description="orgEditing ? '暂无组织架构，点击「新增一级组织」开始创建' : '暂无组织架构，点击下方「信息修改」进行新增'">
          <el-button v-if="orgEditing" type="primary" @click="openOrgAdd(null)">新增一级组织</el-button>
        </el-empty>

        <!-- 页签内编辑入口：只读态进入编辑态；编辑态退出编辑态（增删改弹窗已即时保存） -->
        <div class="page-edit-bar">
          <el-button type="primary" :title="canOrgEdit ? '' : '当前账号无修改权限，仅可查看'" @click="toggleOrgEdit">
            {{ orgEditing ? '保存修改' : '信息修改' }}
          </el-button>
        </div>
      </template>

      <!-- 富文本页签：默认只读展示，编辑态渲染 WangEditor 编辑器（无页内标题，避免与栏目名重复） -->
      <template v-else>
        <div v-if="!editing">
          <div v-if="html" class="rich-view" v-html="html"></div>
          <el-empty v-else description="暂无内容，点击底部“信息修改”进行编辑" />
        </div>
        <div v-else id="wang-edit-area" class="wang-edit-area">
          <div id="wang-toolbar" class="wang-toolbar"></div>
          <div id="wang-editor" class="wang-editor"></div>
        </div>
      </template>
    </div>

    <!-- 页面最底端：信息修改与保存按钮（组织架构页签自带页签内编辑入口，此处隐藏） -->
    <div class="page-edit-bar" v-if="!isOrgTab">
      <el-button type="primary" :loading="saving"
                 :title="canEdit ? '' : '当前账号无修改权限，仅可查看'" @click="toggleEdit">
        {{ editing ? '保存修改' : '信息修改' }}
      </el-button>
    </div>

    <!-- 组织架构：新增/编辑组织弹窗（增删改即时保存，交互同研发机构设置） -->
    <el-dialog v-model="orgDialogVisible" :title="orgForm.id ? '编辑组织' : '新增组织'" width="480px">
      <el-form :model="orgForm" label-width="90px">
        <el-form-item label="组织名称">
          <el-input v-model="orgForm.name" placeholder="请输入组织名称" />
        </el-form-item>
        <el-form-item label="组织类型">
          <el-select ref="orgTypeSelectRef" v-model="orgForm.orgType" filterable allow-create default-first-option clearable
                     placeholder="可搜索选择，或直接输入新类型（无需回车）" style="width:100%"
                     @keyup="orgTypeInputText = $event.target.value">
            <el-option v-for="opt in orgTypeOptions" :key="opt.value" :label="opt.label" :value="opt.value" />
          </el-select>
        </el-form-item>
        <el-form-item label="组织简介">
          <el-input v-model="orgForm.intro" type="textarea" :rows="3" placeholder="请输入组织简介" />
        </el-form-item>
        <el-form-item label="层级">
          <el-input-number v-model="orgForm.levelNo" :min="1" controls-position="right" style="width:100%" />
        </el-form-item>
        <el-form-item label="排序">
          <el-input-number v-model="orgForm.sortOrder" :min="1" controls-position="right" style="width:100%" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="orgDialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="orgSaving" @click="saveOrg">确定</el-button>
      </template>
    </el-dialog>

    <!-- 组织详情：只读态点击组织名称弹出，展示输入信息与按 org_id 关联的两类人员 -->
    <el-dialog v-model="orgDetailVisible" title="组织详情" width="640px" class="org-detail-dialog">
      <el-descriptions v-if="viewOrgNode" :column="1" border class="org-detail-desc">
        <el-descriptions-item label="组织名称">{{ viewOrgNode.name }}</el-descriptions-item>
        <el-descriptions-item label="组织类型">{{ viewOrgNode.orgType || '—' }}</el-descriptions-item>
        <el-descriptions-item label="组织简介">{{ viewOrgNode.intro || '—' }}</el-descriptions-item>
        <el-descriptions-item label="层级">第 {{ viewOrgNode.levelNo }} 级</el-descriptions-item>
        <el-descriptions-item label="排序">{{ viewOrgNode.sortOrder }}</el-descriptions-item>
        <el-descriptions-item label="上级组织">
          {{ (viewOrgNode.parentId && orgNodeMap[viewOrgNode.parentId] && orgNodeMap[viewOrgNode.parentId].name) || '—' }}
        </el-descriptions-item>
        <el-descriptions-item label="创建时间">{{ viewOrgNode.createdAt || '—' }}</el-descriptions-item>
        <el-descriptions-item label="更新时间">{{ viewOrgNode.updatedAt || '—' }}</el-descriptions-item>
      </el-descriptions>

      <div class="org-persons-block">
        <div class="org-persons-head">
          <span class="org-persons-title">科研辅助人员（{{ orgDetailSupportPersons.length }} 人）</span>
        </div>
        <el-table v-loading="orgDetailPersonsLoading" :data="orgDetailSupportPersons" size="small"
                  border empty-text="该组织暂无科研辅助人员">
          <el-table-column prop="name" label="姓名" width="100" />
          <el-table-column prop="employeeId" label="工号" width="110" />
          <el-table-column prop="dept" label="部门" min-width="140" show-overflow-tooltip />
          <el-table-column prop="position" label="岗位" width="120" />
        </el-table>
        <div class="form-tip">辅助人员不参与研发项目、不计入研发费用口径，在「人员管理」中维护。</div>
      </div>

      <div class="org-persons-block">
        <div class="org-persons-head">
          <span class="org-persons-title">关联研发人员（{{ orgDetailPersons.length }} 人）</span>
          <span v-if="orgDetailMatched" class="org-edit-tip">来自同名研发机构：{{ orgDetailMatched }}</span>
        </div>
        <el-table v-loading="orgDetailPersonsLoading" :data="orgDetailPersons" size="small"
                  border empty-text="暂无关联研发人员">
          <el-table-column prop="name" label="姓名" width="100" />
          <el-table-column prop="employeeId" label="工号" width="110" />
          <el-table-column prop="dept" label="部门" min-width="140" show-overflow-tooltip />
          <el-table-column prop="position" label="岗位" width="120" />
        </el-table>
        <div v-if="!orgDetailMatched && !orgDetailPersonsLoading && !orgDetailPersons.length" class="form-tip">
          可在「人员管理」中为该研发人员设置所属组织。
        </div>
      </div>

      <template #footer>
        <el-button type="primary" @click="orgDetailVisible = false">关闭</el-button>
      </template>
    </el-dialog>
  </el-card>
  `,
};

export default EnterprisePage;
