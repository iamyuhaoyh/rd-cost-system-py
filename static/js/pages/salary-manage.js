// 研发人工费：把「薪资台账 / 人工费分摊」整合为一页多页签。
// 布局与「工时管理」「系统参数配置」一致：顶部横向页签（可拖拽调整顺序并持久化）
// + URL ?tab= 定位 + 旧链接重定向。两个页签分别复用原 SalaryPage / LaborAllocationPage，
// 原页面业务逻辑不做改动。
import { getRole } from '/js/api.js';
import { useTabOrder } from '/js/tab-order.js';
import SalaryPage from '/js/pages/salary.js';
import LaborAllocationPage from '/js/pages/labor-allocation.js';

const { ref, computed, watch, onMounted } = Vue;
const { useRoute, useRouter } = VueRouter;

const FIN_ROLES = ['admin', 'finance', 'rd_admin'];

// 默认顺序：先录入薪资台账，再按台账执行人工费分摊
const ALL_TABS = [
  { key: 'ledger', label: '薪资台账', component: SalaryPage, roles: FIN_ROLES },
  { key: 'allocation', label: '人工费分摊', component: LaborAllocationPage, roles: FIN_ROLES },
];

const SalaryManagePage = {
  setup() {
    const route = useRoute();
    const router = useRouter();
    const role = getRole();
    const visible = ALL_TABS.filter((t) => t.roles.includes(role));
    const { tabs, dragKey, overKey, onDragStart, onDragOver, onDrop, onDragEnd } =
      useTabOrder('salary-manage', role, visible);
    const activeKey = ref('');

    function resolveInitial() {
      const wanted = route.query.tab;
      if (wanted && tabs.value.some((t) => t.key === wanted)) return wanted;
      return tabs.value.length ? tabs.value[0].key : '';
    }
    activeKey.value = resolveInitial();

    const currentTab = computed(
      () => tabs.value.find((t) => t.key === activeKey.value) || tabs.value[0] || null
    );

    function switchTab(t) {
      if (!t || t.key === activeKey.value) return;
      activeKey.value = t.key;
      router.replace({ path: route.path, query: { ...route.query, tab: t.key } });
    }

    watch(() => route.query.tab, (val) => {
      if (val && tabs.value.some((t) => t.key === val) && val !== activeKey.value) {
        activeKey.value = val;
      }
    });

    onMounted(() => {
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
      <component :is="currentTab.component" v-if="currentTab" :key="currentTab.key" />
    </div>
  </div>
  `,
};

export default SalaryManagePage;
