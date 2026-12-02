// 研发内容设置：维护工时填报「工作内容」的两级选项库（一级分类 + 二级明细）
// 支持分类/明细的增加、删除、改名，以及拖拽明细跨分类移动（尤其把「自定义类」沉淀项纳入正式分类）
import { http, canModify } from '/js/api.js';

const { ref, computed, onMounted } = Vue;

let _seq = 0;
const uid = () => 'wc_' + (++_seq);

const WorkContentPage = {
  setup() {
    const loading = ref(false);
    const saving = ref(false);
    const dirty = ref(false);
    const treeData = ref([]);
    const treeProps = { children: 'children', label: 'name' };
    const canEdit = computed(() => canModify('config'));

    function decorate(catalog) {
      return (catalog || []).map((g) => ({
        id: uid(),
        name: g.name,
        children: (g.children || []).map((c) => ({ id: uid(), name: c })),
      }));
    }

    async function load() {
      loading.value = true;
      try {
        const res = await http.get('/api/workhour/content-catalog');
        treeData.value = decorate(res.catalog);
        dirty.value = false;
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '加载失败');
      } finally {
        loading.value = false;
      }
    }

    function ensureChildren(data) {
      if (!Array.isArray(data.children)) data.children = [];
      return data.children;
    }

    async function appendGroup() {
      try {
        const { value } = await ElementPlus.ElMessageBox.prompt('请输入分类名称', '新增分类', {
          inputPlaceholder: '如：新能源材料',
        });
        const name = String(value || '').trim();
        if (!name) return;
        treeData.value.push({ id: uid(), name, children: [] });
        dirty.value = true;
      } catch (e) { /* 用户取消 */ }
    }

    async function appendItem(data) {
      try {
        const { value } = await ElementPlus.ElMessageBox.prompt('请输入明细名称', '新增明细', {
          inputPlaceholder: '如：材料配方试验',
        });
        const name = String(value || '').trim();
        if (!name) return;
        ensureChildren(data).push({ id: uid(), name });
        dirty.value = true;
      } catch (e) { /* 用户取消 */ }
    }

    async function renameNode(data) {
      try {
        const { value } = await ElementPlus.ElMessageBox.prompt('请输入新名称', '重命名', {
          inputValue: data.name,
        });
        const name = String(value || '').trim();
        if (!name || name === data.name) return;
        data.name = name;
        dirty.value = true;
      } catch (e) { /* 用户取消 */ }
    }

    async function removeNode(node, data) {
      try {
        await ElementPlus.ElMessageBox.confirm(
          `确定删除「${data.name}」${node.level === 1 ? '及其下全部明细' : ''}吗？`,
          '删除确认', { type: 'warning' }
        );
        node.remove();
        dirty.value = true;
      } catch (e) { /* 用户取消 */ }
    }

    // 拖拽规则：分类只能与分类排序；明细可拖入分类、或在明细间排序；禁止把分类拖入明细、把明细挂成三级
    function allowDrop(dragNode, dropNode, type) {
      const dragIsGroup = dragNode.level === 1;
      const dropIsGroup = dropNode.level === 1;
      if (dragIsGroup) return dropIsGroup && type !== 'inner';
      if (dropIsGroup) return type === 'inner';
      return type !== 'inner';
    }

    function onDrop() {
      dirty.value = true;
    }

    function flatten() {
      return treeData.value.map((g) => ({
        name: g.name,
        children: (g.children || []).map((c) => c.name),
      }));
    }

    async function save() {
      saving.value = true;
      try {
        const res = await http.post('/api/workhour/content-save', { catalog: flatten() });
        ElementPlus.ElMessage.success('已保存，工时填报的工作内容选项已同步更新');
        treeData.value = decorate(res.catalog);
        dirty.value = false;
        // 通知已加载的工时填报页刷新其共享目录缓存
        window.dispatchEvent(new CustomEvent('work-content-changed'));
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '保存失败');
      } finally {
        saving.value = false;
      }
    }

    onMounted(load);

    return {
      loading, saving, dirty, treeData, treeProps, canEdit,
      load, appendGroup, appendItem, renameNode, removeNode,
      allowDrop, onDrop, save,
    };
  },
  template: `
  <el-card class="page-card" shadow="never" v-loading="loading">
    <template #header>
      <div class="card-header"><span>研发内容设置</span></div>
    </template>
    <el-alert type="info" :closable="false" show-icon style="margin-bottom:16px"
      title="维护工时填报「工作内容」的两级选项：一级为分类、二级为明细。保存后工时填报下拉即时同步。" />
    <el-alert v-if="dirty" type="warning" :closable="false" show-icon style="margin-bottom:16px"
      title="有未保存的修改，请点击「保存」。" />
    <div class="wc-toolbar">
      <el-button type="primary" :disabled="!canEdit" @click="appendGroup">新增分类</el-button>
      <el-button type="success" :disabled="!canEdit || saving" :loading="saving" @click="save">保存</el-button>
      <el-button :disabled="!canEdit || loading" @click="load">重置</el-button>
      <span class="wc-tip">提示：拖拽明细可跨分类移动；拖动分类可调整顺序；「自定义类」用于收纳自动沉淀的自定义输入。</span>
    </div>
    <el-tree
      :data="treeData" :props="treeProps" node-key="id" draggable
      :allow-drop="allowDrop" @node-drop="onDrop"
      default-expand-all empty-text="暂无分类，请点击「新增分类」">
      <template #default="{ node, data }">
        <span class="wc-node">
          <el-icon v-if="node.level === 1" style="color:#2E6BE6;margin-right:6px"><FolderOpened /></el-icon>
          <el-icon v-else style="color:#94A3B8;margin-right:6px"><Document /></el-icon>
          <span class="wc-node-label">{{ data.name }}</span>
          <el-tag v-if="node.level === 1" size="small" type="info" effect="plain" style="margin-left:8px">{{ (data.children||[]).length }} 项</el-tag>
          <span class="wc-node-actions" v-if="canEdit">
            <el-button v-if="node.level === 1" link type="primary" size="small" @click.stop="appendItem(data)">加明细</el-button>
            <el-button link size="small" @click.stop="renameNode(data)">改名</el-button>
            <el-button link type="danger" size="small" @click.stop="removeNode(node, data)">删除</el-button>
          </span>
        </span>
      </template>
    </el-tree>
  </el-card>
  `,
};

export default WorkContentPage;
