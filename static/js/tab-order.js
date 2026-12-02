// 多页布局的页签拖拽排序：与侧边菜单一致，顺序持久化到 localStorage。
// 按「页面 + 角色」分别保存：系统参数配置中财务只看到工作日历，管理员还能看到
// 研发内容设置/系统配置，各自拖动后的顺序互不覆盖。
const ORDER_KEY = 'rdcost_tab_order';

function readStore() {
  try {
    const raw = localStorage.getItem(ORDER_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (e) {
    return {};
  }
}

function writeStore(store) {
  try {
    localStorage.setItem(ORDER_KEY, JSON.stringify(store));
  } catch (e) {
    // 隐私模式等存储不可用时静默降级：本次会话内拖拽仍然生效
  }
}

function storeKey(pageKey, role) {
  return pageKey + ':' + (role || 'user');
}

// 按已保存顺序重排：失效 key 丢弃，新增页签按原始前驱位置插回，不丢页签
export function applyTabOrder(pageKey, role, allTabs) {
  const saved = readStore()[storeKey(pageKey, role)];
  if (!Array.isArray(saved)) return allTabs.slice();

  const result = saved.map((key) => allTabs.find((t) => t.key === key)).filter(Boolean);
  const rest = allTabs.filter((t) => !saved.includes(t.key));
  for (const tab of rest) {
    const origIdx = allTabs.findIndex((x) => x.key === tab.key);
    let anchor = -1;
    for (let j = origIdx - 1; j >= 0; j--) {
      const k = result.findIndex((r) => r.key === allTabs[j].key);
      if (k >= 0) { anchor = k; break; }
    }
    result.splice(anchor + 1, 0, tab);
  }
  return result;
}

export function persistTabOrder(pageKey, role, tabs) {
  const store = readStore();
  store[storeKey(pageKey, role)] = tabs.map((t) => t.key);
  writeStore(store);
}

// Vue composable：页签拖拽排序，返回响应式页签数组与拖拽事件处理器
export function useTabOrder(pageKey, role, allTabs) {
  const { ref } = Vue;
  const tabs = ref(applyTabOrder(pageKey, role, allTabs));
  const dragKey = ref('');
  const overKey = ref('');

  function onDragStart(tab, e) {
    dragKey.value = tab.key;
    overKey.value = '';
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', tab.key);
    }
  }

  function onDragOver(tab, e) {
    if (!dragKey.value || dragKey.value === tab.key) return;
    e.preventDefault();
    overKey.value = tab.key;
  }

  function onDrop(tab, e) {
    e.preventDefault();
    const src = dragKey.value;
    dragKey.value = '';
    overKey.value = '';
    if (!src || src === tab.key) return;
    const items = tabs.value.slice();
    const from = items.findIndex((t) => t.key === src);
    const to = items.findIndex((t) => t.key === tab.key);
    if (from < 0 || to < 0) return;
    const [moved] = items.splice(from, 1);
    items.splice(to, 0, moved);
    tabs.value = items;
    persistTabOrder(pageKey, role, items);
  }

  function onDragEnd() {
    dragKey.value = '';
    overKey.value = '';
  }

  return { tabs, dragKey, overKey, onDragStart, onDragOver, onDrop, onDragEnd };
}
