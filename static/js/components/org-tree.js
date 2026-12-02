// 公共递归机构树节点组件：供研发机构设置页与组织架构页复用。
// 渲染单个机构/组织卡片（名称、类型、层级、简介）及其子级树形连线；
// 只读态名称可点击（view 事件）；编辑态节点显示操作按钮（新增子级/编辑/删除）。
const OrgNode = {
  name: 'OrgNode',
  props: {
    node: { type: Object, required: true },
    editing: { type: Boolean, default: false },
  },
  emits: ['add-child', 'edit', 'remove', 'view'],
  setup(props, { emit }) {
    return { emit };
  },
  template: `
  <div class="org-node">
    <div class="org-card" :class="{ 'is-editing': editing }">
      <div class="org-card-main">
        <span class="org-name" :class="{ 'is-clickable': !editing }"
              @click="!editing && emit('view', node)">{{ node.name }}</span>
        <el-tag v-if="node.orgType" size="small" type="info" effect="plain">{{ node.orgType }}</el-tag>
        <span class="org-level">第 {{ node.levelNo }} 级</span>
      </div>
      <div class="org-card-actions" v-if="editing">
        <el-button size="small" @click="emit('add-child', node)">新增子级</el-button>
        <el-button size="small" type="primary" @click="emit('edit', node)">编辑</el-button>
        <el-button size="small" type="danger" @click="emit('remove', node)">删除</el-button>
      </div>
      <div class="org-intro" v-if="node.intro">{{ node.intro }}</div>
    </div>
    <div class="org-children" v-if="node.children && node.children.length">
      <OrgNode v-for="child in node.children" :key="child.id" :node="child" :editing="editing"
               @add-child="c => emit('add-child', c)"
               @edit="c => emit('edit', c)"
               @remove="c => emit('remove', c)"
               @view="c => emit('view', c)" />
    </div>
  </div>
  `,
};

export default OrgNode;
