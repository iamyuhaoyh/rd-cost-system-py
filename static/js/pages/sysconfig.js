// 系统参数配置：把「工作日历 / 研发内容设置 / 系统配置」合并为一页，以横向页签切换。
// 三个子页均为独立组件，逻辑完全复用；本页仅负责页签导航、角色过滤与 URL 定位。
// 页签支持拖拽调整顺序并持久化（与「工时管理」共用 tab-order 工具）。
import { getRole } from '/js/api.js';
import { useTabOrder } from '/js/tab-order.js';
import CalendarPage from '/js/pages/calendar.js';
import WorkContentPage from '/js/pages/workcontent.js';
import ConfigPage from '/js/pages/config.js';
import ExpenseTemplatePage from '/js/pages/expense-template.js';
import ExpenseAccountPage from '/js/pages/expense-account.js';
import LedgerTemplatePage from '/js/pages/ledger-template.js';

const { ref, computed, watch, onMounted } = Vue;
const { useRoute, useRouter } = VueRouter;

// 全部页签；roles 为该页签可见角色（与合并前各菜单项一致）
const ALL_TABS = [
  { key: 'calendar', label: '工作日历', component: CalendarPage, roles: ['admin', 'finance', 'rd_admin'] },
  { key: 'workcontent', label: '研发内容设置', component: WorkContentPage, roles: ['admin'] },
  { key: 'expenseDocs', label: '研发费用附件要求', component: ExpenseTemplatePage, roles: ['admin', 'finance', 'rd_admin'] },
  { key: 'expenseAccount', label: '研发费用会计配置', component: ExpenseAccountPage, roles: ['admin', 'finance', 'rd_admin'] },
  { key: 'ledgerTemplate', label: '辅助账模板', component: LedgerTemplatePage, roles: ['admin', 'finance', 'rd_admin'] },
  { key: 'config', label: '系统配置', component: ConfigPage, roles: ['admin'] },
];

const SysConfigPage = {
  setup() {
    const route = useRoute();
    const router = useRouter();
    const role = getRole();
    // 当前角色可见的页签，顺序可由用户拖拽调整并持久化
    const visible = ALL_TABS.filter((t) => t.roles.includes(role));
    const { tabs, dragKey, overKey, onDragStart, onDragOver, onDrop, onDragEnd } =
      useTabOrder('sysconfig', role, visible);
    const activeKey = ref('');

    // 首次进入：优先 URL ?tab=；否则取第一个可见页签
    function resolveInitial() {
      const wanted = route.query.tab;
      if (wanted && tabs.value.some((t) => t.key === wanted)) return wanted;
      return tabs.value.length ? tabs.value[0].key : '';
    }
    activeKey.value = resolveInitial();

    const currentTab = computed(
      () => tabs.value.find((t) => t.key === activeKey.value) || tabs.value[0] || null
    );

    // 切换页签时同步 URL query，便于刷新/分享定位
    function switchTab(t) {
      if (!t || t.key === activeKey.value) return;
      activeKey.value = t.key;
      router.replace({ path: route.path, query: { ...route.query, tab: t.key } });
    }

    // 浏览器前进后退导致 URL tab 变化时，同步当前页签
    watch(() => route.query.tab, (val) => {
      if (val && tabs.value.some((t) => t.key === val) && val !== activeKey.value) {
        activeKey.value = val;
      }
    });

    onMounted(() => {
      // 规范化 URL：无 tab 参数时补上当前页签
      if (!route.query.tab && activeKey.value) {
        router.replace({ path: route.path, query: { ...route.query, tab: activeKey.value } });
      }
    });

    return { tabs, activeKey, currentTab, switchTab,
             dragKey, overKey, onDragStart, onDragOver, onDrop, onDragEnd };
  },
  template: `
  <div class="sysconfig-page">
    <div class="page-tabs">
      <div v-for="t in tabs" :key="t.key" class="page-tab-item"
           :class="{ 'is-active': activeKey === t.key, 'tab-drag-over': overKey === t.key }"
           draggable="true"
           @click="switchTab(t)"
           @dragstart="onDragStart(t, $event)"
           @dragover="onDragOver(t, $event)"
           @drop="onDrop(t, $event)"
           @dragend="onDragEnd">
        {{ t.label }}
      </div>
    </div>
    <div class="page-tab-content">
      <component :is="currentTab.component" v-if="currentTab" :key="currentTab.key" />
    </div>
  </div>
  `,
};

export default SysConfigPage;
