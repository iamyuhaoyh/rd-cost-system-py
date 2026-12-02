// 工时管理：把「人工工时填报 / 人工工时审核 / 人工工时查询 / 人工月度工时单」合并为一页。
// 布局与「系统参数配置」一致：顶部横向页签（可拖拽调整顺序并持久化）
// + URL ?tab= 定位 + 旧链接重定向。
// 前三个页签复用同一个 WorkhourPage 组件，通过 view 属性切换内部视图（业务逻辑零改动）；
// 月度工时单沿用独立的 TimesheetPage。本页只负责页签导航、角色过滤与 URL 定位。
import { getRole } from '/js/api.js';
import { useTabOrder } from '/js/tab-order.js';
import WorkhourPage from '/js/pages/workhour.js';
import TimesheetPage from '/js/pages/timesheet.js';

const { ref, computed, watch, onMounted } = Vue;
const { useRoute, useRouter } = VueRouter;

const VIEW_ROLES = ['admin', 'finance', 'rd_admin', 'user'];

// 全部页签；默认顺序：填报 → 审核 → 查询 → 月度工时单（用户约定，月统计放在明细之后）
const ALL_TABS = [
  { key: 'fill', label: '人工工时填报', component: WorkhourPage, props: { view: 'fill' }, roles: VIEW_ROLES },
  { key: 'list', label: '人工工时审核', component: WorkhourPage, props: { view: 'list' }, roles: VIEW_ROLES },
  { key: 'month', label: '人工工时查询', component: WorkhourPage, props: { view: 'month' }, roles: VIEW_ROLES },
  { key: 'timesheet', label: '人工月度工时单', component: TimesheetPage, roles: VIEW_ROLES },
];

const WorkhourManagePage = {
  setup() {
    const route = useRoute();
    const router = useRouter();
    const role = getRole();
    // 当前角色可见的页签，顺序可由用户拖拽调整并持久化
    const visible = ALL_TABS.filter((t) => t.roles.includes(role));
    const { tabs, dragKey, overKey, onDragStart, onDragOver, onDrop, onDragEnd } =
      useTabOrder('workhour-manage', role, visible);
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
  <div class="workhour-manage-page">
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
      <component :is="currentTab.component" v-if="currentTab" :key="currentTab.key"
                 v-bind="currentTab.props || {}" />
    </div>
  </div>
  `,
};

export default WorkhourManagePage;
