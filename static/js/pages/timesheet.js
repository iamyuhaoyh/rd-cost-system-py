// 月度工时单：项目×月×人独立单，人工费分摊凭据；前置完成度校验、提交审核、锁定快照、解锁留痕
import { http, canModify } from '/js/api.js';

const { ref, reactive, onMounted, computed } = Vue;

const TimesheetPage = {
  setup() {
    const loading = ref(false);
    const list = ref([]);
    const query = reactive({ period: '', projectId: null, locked: '', submitted: '' });
    const canEdit = computed(() => canModify('timesheet'));

    // 前置完成度校验
    const readiness = ref(null);
    const checking = ref(false);
    const showPending = ref(false);
    // 下拉选项
    const periods = ref([]);
    const projects = ref([]);
    const monthStatus = ref({});   // 各月份登记完成状态，供月份面板标注
    const panelYear = ref(new Date().getFullYear());

    const detailVisible = ref(false);
    const detail = ref(null);
    const unlockVisible = ref(false);
    const unlockReason = ref('');
    const unlockTarget = ref(null);
    const batching = ref('');   // '' | 'submit' | 'lock' | 'unlock'

    const statusTag = (s) => (s === '已锁定' ? 'success' : (s === '已提交' ? 'warning' : 'info'));
    const blocked = computed(() => readiness.value && !readiness.value.ready);
    // 一键操作数量与当前列表口径一致
    const submittableCount = computed(() => list.value.filter((r) => r.status === '草稿').length);
    const lockableCount = computed(() => list.value.filter((r) => r.status !== '已锁定').length);
    const lockedCount = computed(() => list.value.filter((r) => r.status === '已锁定').length);

    async function loadOptions() {
      try {
        const [pRes, prjRes] = await Promise.all([
          http.get('/api/timesheet/periods'),
          http.get('/api/project/list', { page: 1, size: 200 }),
        ]);
        periods.value = pRes.periods || [];
        // 委外（委托研发）项目不涉及人工分摊，不进入工时单
        projects.value = (prjRes.records || []).filter((x) => !x.isDeleted && x.projectType !== '委托研发');
      } catch (e) { /* 选项加载失败不阻断主流程 */ }
    }

    async function checkReadiness() {
      checking.value = true;
      try {
        readiness.value = await http.get('/api/timesheet/readiness', { period: query.period });
      } catch (e) { ElementPlus.ElMessage.error(e.message || '完成度校验失败'); }
      finally { checking.value = false; }
    }

    async function load() {
      loading.value = true;
      try {
        const params = { period: query.period, projectId: query.projectId,
                         locked: query.locked, submitted: query.submitted };
        const data = await http.get('/api/timesheet/list', params);
        list.value = data.records || [];
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '加载失败');
      } finally { loading.value = false; }
    }

    function onPeriodChange() { checkReadiness(); load(); }

    // 月份面板：与填报页一致，按各月登记完成度标注（完整/部分/未登记/无数据）
    async function loadMonthStatus() {
      try {
        const data = await http.get('/api/timesheet/month-status', { projectId: query.projectId });
        monthStatus.value = data.months || {};
        applyMonthPanelMarks();
      } catch (e) { monthStatus.value = {}; }
    }
    function monthKey(d) {
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    }
    // 无工时数据的月份不可选，避免选到查不到结果的月份
    function disabledTime(d) {
      if (!d) return false;
      return !monthStatus.value[monthKey(d)];
    }
    function onPanelChange(d) {
      if (!d) return;
      panelYear.value = new Date(d).getFullYear();
      Vue.nextTick(applyMonthPanelMarks);
    }
    function onVisibleChange(visible) {
      if (visible) Vue.nextTick(applyMonthPanelMarks);
    }
    // Element Plus 月份视图不转发 cell-class-name，面板打开后直接给月份格加类
    function applyMonthPanelMarks() {
      const tds = document.querySelectorAll('.el-month-table td');
      if (!tds.length) return;
      const monthNo = { '一月': 1, '二月': 2, '三月': 3, '四月': 4, '五月': 5, '六月': 6,
        '七月': 7, '八月': 8, '九月': 9, '十月': 10, '十一月': 11, '十二月': 12 };
      tds.forEach((td) => {
        const text = (td.querySelector('.cell') || td).textContent.trim();
        const no = monthNo[text];
        if (!no) return;
        const key = `${panelYear.value}-${String(no).padStart(2, '0')}`;
        const st = monthStatus.value[key];
        const noData = !st;
        td.classList.toggle('wh-disabled-month', noData);
        td.classList.toggle('wh-filled-month', !!st && st.state === 'complete');
        td.classList.toggle('wh-partial-month', !!st && st.state === 'partial');
        td.classList.toggle('wh-empty-month', !!st && st.state === 'none');
        td.title = noData ? key + '：无工时数据（不可选）'
          : key + '：' + (st.state === 'complete' ? '已登记完成'
            : st.state === 'partial' ? '部分登记' : '未登记') +
            '（' + st.pairDone + '/' + st.pairTotal + '人，' + st.projectReady + '/' + st.projectTotal + '项目）';
      });
    }
    // 项目变动后重新标注各月完成度；当前月份若对新项目无数据则清空
    async function onProjectChange() {
      await loadMonthStatus();
      if (query.period && !monthStatus.value[query.period]) query.period = '';
      checkReadiness(); load();
    }

    // 项目列、月份列：连续相同值合并为一个单元格（列表已按项目→月份→人员排序）
    // 月份须限定在同一项目内合并，避免跨项目误并
    function spanMethod({ row, rowIndex, columnIndex }) {
      if (columnIndex !== 0 && columnIndex !== 1) return { rowspan: 1, colspan: 1 };
      const rows = list.value;
      const keyOf = (r) => columnIndex === 0 ? r.projectName : r.projectName + '|' + r.period;
      const key = keyOf(row);
      if (rowIndex > 0 && rows[rowIndex - 1] && keyOf(rows[rowIndex - 1]) === key) {
        return { rowspan: 0, colspan: 0 };
      }
      let rowspan = 1;
      for (let i = rowIndex + 1; i < rows.length; i++) {
        if (keyOf(rows[i]) !== key) break;
        rowspan++;
      }
      return { rowspan, colspan: 1 };
    }

    async function recalc() {
      if (blocked.value) {
        ElementPlus.ElMessage.warning('请先完成工时填报和审批，再进行工时单制作'); return;
      }
      loading.value = true;
      try {
        const res = await http.post('/api/timesheet/recalc', { period: query.period || undefined });
        ElementPlus.ElMessage.success('已重算 ' + res.recalculated + ' 人次的工时单');
        await checkReadiness();
        load();
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '重算失败');
      } finally { loading.value = false; }
    }

    async function openDetail(row) {
      try {
        detail.value = await http.get('/api/timesheet/detail/' + row.id);
        detailVisible.value = true;
      } catch (e) { ElementPlus.ElMessage.error(e.message || '加载详情失败'); }
    }

    async function submit(row) {
      try {
        await http.post('/api/timesheet/submit', { monthId: row.id });
        ElementPlus.ElMessage.success('已提交'); load();
      } catch (e) { ElementPlus.ElMessage.error(e.message || '提交失败'); }
    }

    async function lock(row) {
      try {
        await ElementPlus.ElMessageBox.confirm(
          '锁定后该人员该月本项目工时明细将转为只读，需管理员解锁才能修改。确认锁定？', '锁定确认', { type: 'warning' });
        await http.post('/api/timesheet/lock', { monthId: row.id });
        ElementPlus.ElMessage.success('已锁定'); load();
      } catch (e) {
        if (e !== 'cancel' && e && e.message) ElementPlus.ElMessage.error(e.message);
      }
    }

    function filterPayload() {
      return { period: query.period, projectId: query.projectId,
               locked: query.locked, submitted: query.submitted };
    }

    async function batchSubmit() {
      if (!submittableCount.value) { ElementPlus.ElMessage.warning('当前列表没有可提交的草稿工时单'); return; }
      try {
        await ElementPlus.ElMessageBox.confirm(
          '将提交当前筛选条件下 ' + submittableCount.value + ' 张草稿工时单，确认继续？',
          '一键提交', { type: 'warning' });
      } catch (e) { return; }
      batching.value = 'submit';
      try {
        const res = await http.post('/api/timesheet/batch-submit', filterPayload());
        ElementPlus.ElMessage.success('已提交 ' + res.submitted + ' 张工时单');
        await checkReadiness(); load();
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '一键提交失败');
      } finally { batching.value = ''; }
    }

    async function batchLock() {
      if (!lockableCount.value) { ElementPlus.ElMessage.warning('当前列表没有可锁定的工时单'); return; }
      try {
        await ElementPlus.ElMessageBox.confirm(
          '将锁定当前筛选条件下 ' + lockableCount.value + ' 张工时单。锁定后将冻结工时快照并转为只读，' +
          '需管理员解锁才能修改，确认继续？', '一键锁定', { type: 'warning' });
      } catch (e) { return; }
      batching.value = 'lock';
      try {
        const res = await http.post('/api/timesheet/batch-lock', filterPayload());
        ElementPlus.ElMessage.success('已锁定 ' + res.locked + ' 张工时单');
        await checkReadiness(); load();
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '一键锁定失败');
      } finally { batching.value = ''; }
    }

    function openUnlock(row) {
      unlockTarget.value = row;
      unlockReason.value = '';
      unlockVisible.value = true;
    }
    // 一键解锁：与单条解锁共用同一对话框，原因只录入一次
    function openBatchUnlock() {
      unlockTarget.value = null;
      unlockReason.value = '';
      unlockVisible.value = true;
    }
    async function doUnlock() {
      const reason = unlockReason.value.trim();
      if (!reason) {
        ElementPlus.ElMessage.warning('请填写解锁原因'); return;
      }
      const target = unlockTarget.value;
      batching.value = target ? '' : 'unlock';
      try {
        if (target) {
          await http.post('/api/timesheet/unlock', { monthId: target.id, reason });
          ElementPlus.ElMessage.success('已解锁，可继续编辑明细');
        } else {
          const res = await http.post('/api/timesheet/batch-unlock', { ...filterPayload(), reason });
          ElementPlus.ElMessage.success('已解锁 ' + res.unlocked + ' 张工时单');
        }
        unlockVisible.value = false; load();
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '解锁失败');
      } finally { batching.value = ''; }
    }

    function fmt(n) { return Number(n || 0).toFixed(2); }
    // 研发占比统一显示到百分比后 2 位，与人工费分摊计算精度一致
    function pct(n) { return (Number(n || 0) * 100).toFixed(2) + '%'; }

    onMounted(async () => { await loadOptions(); await loadMonthStatus(); await checkReadiness(); load(); });
    return {
      loading, list, query, canEdit, readiness, checking, showPending, blocked,
      periods, projects, detailVisible, detail, unlockVisible, unlockReason,
      batching, submittableCount, lockableCount, lockedCount,
      load, recalc, openDetail, submit, lock, batchSubmit, batchLock, openUnlock, openBatchUnlock, doUnlock,
      statusTag, fmt, pct, onPeriodChange, checkReadiness, spanMethod,
      monthStatus, disabledTime, onPanelChange, onVisibleChange, onProjectChange,
    };
  },
  template: `
  <el-card class="page-card" shadow="never">
    <template #header>
      <div class="card-header">
        <span>月度工时单</span>
        <div>
          <el-button :disabled="!canEdit || blocked" :loading="loading" @click="recalc">重算汇总</el-button>
        </div>
      </div>
    </template>

    <!-- 前置完成度看板 -->
    <el-alert v-if="readiness && !readiness.ready" type="warning" :closable="false" show-icon style="margin-bottom:12px">
      <template #title>
        工时登记未完成：请先完成工时填报和审批，再进行工时单制作。
      </template>
      <template #default>
        当前有 {{ readiness.pairPending }} 项「项目×人员」在有效期内工时未全部审核，涉及 {{ readiness.projectPending }} 个项目、{{ readiness.pendingRecords }} 条未审核记录。
        <el-button link type="primary" style="margin-left:6px" @click="showPending=!showPending">
          {{ showPending ? '收起明细' : '查看未完成明细' }}
        </el-button>
        <div v-if="showPending" style="margin-top:8px">
          <el-table :data="readiness.pending" border size="small" max-height="260">
            <el-table-column prop="projectName" label="项目" min-width="160" />
            <el-table-column prop="personName" label="人员" width="110" />
            <el-table-column prop="reason" label="说明" min-width="260" />
          </el-table>
        </div>
      </template>
    </el-alert>
    <el-alert v-else-if="readiness && readiness.ready" type="success" :closable="false" show-icon
      style="margin-bottom:12px" title="所有有效项目的工时均已登记并完成审核，可制作工时单。" />

    <div v-if="readiness" class="ts-readiness">
      <div class="ts-read-cell"><span>项目完成</span><b>{{ readiness.projectReady }}/{{ readiness.projectTotal }}</b></div>
      <div class="ts-read-cell"><span>人员登记完成</span><b>{{ readiness.pairDone }}/{{ readiness.pairTotal }}</b></div>
      <div class="ts-read-cell"><span>未审核记录</span><b :style="{color: readiness.pendingRecords ? '#EA580C' : '#16A34A'}">{{ readiness.pendingRecords }}</b></div>
      <div class="ts-read-cell"><span>完成率</span><b :style="{color: readiness.ready ? '#16A34A' : '#EA580C'}">{{ pct(readiness.ratio) }}</b></div>
      <div class="ts-read-cell ts-read-proj">
        <span>各项目登记情况</span>
        <div class="ts-proj-list">
          <el-tag v-for="p in readiness.projects" :key="p.projectId" size="small"
                  :type="p.noMembers ? 'info' : (p.ready ? 'success' : 'danger')" style="margin:2px 6px 2px 0">
            {{ p.projectName }} {{ p.noMembers ? '（无成员）' : p.done+'/'+p.total }}
          </el-tag>
          <span v-if="!readiness.projects.length" style="color:#94A3B8">当前月份无有效期内的项目</span>
        </div>
      </div>
    </div>

    <div class="page-toolbar">
      <el-date-picker v-model="query.period" type="month" value-format="YYYY-MM" :editable="true" clearable
                      :disabled-date="disabledTime" @panel-change="onPanelChange" @visible-change="onVisibleChange"
                      placeholder="选择月份" style="width:175px" @change="onPeriodChange" />
      <el-select v-model="query.projectId" placeholder="项目（全部）" clearable filterable style="width:200px" @change="onProjectChange">
        <el-option v-for="p in projects" :key="p.id" :label="(p.projectCode? p.projectCode+' ' : '')+p.projectName" :value="p.id" />
      </el-select>
      <el-select v-model="query.locked" placeholder="锁定" clearable style="width:110px" @change="load">
        <el-option label="已锁定" value="yes" />
        <el-option label="未锁定" value="no" />
      </el-select>
      <el-select v-model="query.submitted" placeholder="提交" clearable style="width:110px" @change="load">
        <el-option label="已提交" value="yes" />
        <el-option label="未提交" value="no" />
      </el-select>
      <el-button type="primary" @click="load">查询</el-button>
    </div>
    <div v-if="list.length" class="ts-batch-bar">
      <span class="ts-batch-summary">
        当前列表共 <b>{{ list.length }}</b> 张工时单：可提交 <b>{{ submittableCount }}</b> 张 · 可锁定 <b>{{ lockableCount }}</b> 张 · 可解锁 <b>{{ lockedCount }}</b> 张
        <span v-if="blocked" class="ts-batch-hint">（请先完成工时填报与审核）</span>
      </span>
      <span class="ts-batch-actions">
        <el-button type="primary" :loading="batching==='submit'"
                   :disabled="!canEdit || blocked || !submittableCount" @click="batchSubmit">一键提交</el-button>
        <el-button type="success" :loading="batching==='lock'"
                   :disabled="!canEdit || blocked || !lockableCount" @click="batchLock">一键锁定</el-button>
        <el-button type="warning" :loading="batching==='unlock'"
                   :disabled="!canEdit || !lockedCount" @click="openBatchUnlock">一键解锁</el-button>
      </span>
    </div>
    <el-table :data="list" border v-loading="loading" :span-method="spanMethod" class="ts-list-table" empty-text="暂无工时单（请先完成工时填报审批，再点“重算汇总”）">
      <el-table-column prop="projectName" label="项目" width="150" show-overflow-tooltip class-name="ts-project-cell" />
      <el-table-column prop="period" label="月份" min-width="110" align="center" class-name="ts-month-cell" />
      <el-table-column prop="personName" label="人员" min-width="110" align="center" />
      <el-table-column label="考勤工时" min-width="120" align="right"><template #default="{row}">{{ fmt(row.attendanceHours) }} h</template></el-table-column>
      <el-table-column label="项目研发工时" min-width="130" align="right"><template #default="{row}">{{ fmt(row.rdHours) }} h</template></el-table-column>
      <el-table-column label="研发工时占比" min-width="120" align="right">
        <template #default="{row}"><b style="color:#2E6BE6">{{ pct(row.rdRatio) }}</b></template>
      </el-table-column>
      <el-table-column label="状态" min-width="110" align="center">
        <template #default="{row}"><el-tag size="small" :type="statusTag(row.status)">{{ row.status }}</el-tag></template>
      </el-table-column>
      <el-table-column label="操作" width="230" fixed="right">
        <template #default="{row}">
          <el-button size="small" @click="openDetail(row)">详情</el-button>
          <el-button v-if="row.status==='草稿'" size="small" type="primary" :disabled="!canEdit" @click="submit(row)">提交</el-button>
          <el-button v-if="row.status!=='已锁定'" size="small" type="success" :disabled="!canEdit" @click="lock(row)">锁定</el-button>
          <el-button v-if="row.status==='已锁定'" size="small" type="warning" :disabled="!canEdit" @click="openUnlock(row)">解锁</el-button>
        </template>
      </el-table-column>
    </el-table>

    <el-dialog v-model="detailVisible" title="月度工时单详情" width="700px">
      <div v-if="detail">
        <el-descriptions :column="3" border size="small" style="margin-bottom:16px">
          <el-descriptions-item label="项目">{{ detail.projectName || '（非研发）' }}</el-descriptions-item>
          <el-descriptions-item label="人员">{{ detail.personName }}</el-descriptions-item>
          <el-descriptions-item label="月份">{{ detail.period }}</el-descriptions-item>
          <el-descriptions-item label="项目研发工时">{{ fmt(detail.rdHours) }} h</el-descriptions-item>
          <el-descriptions-item label="研发占比">{{ pct(detail.rdRatio) }}</el-descriptions-item>
          <el-descriptions-item label="状态">{{ detail.status }}</el-descriptions-item>
          <el-descriptions-item label="考勤工时">{{ fmt(detail.attendanceHours) }} h</el-descriptions-item>
          <el-descriptions-item label="制度工时">{{ fmt(detail.institutionalHours) }} h</el-descriptions-item>
          <el-descriptions-item label="分摊口径">{{ detail.allocationCaliber==='institutional' ? '制度工时' : '实际考勤' }}</el-descriptions-item>
        </el-descriptions>
        <div style="font-weight:600;margin:10px 0">
          项目工时
          <el-tag size="small" :type="detail.source==='snapshot'?'success':'info'" style="margin-left:8px">
            {{ detail.source==='snapshot' ? '锁定快照（不可变）' : '实时汇总' }}
          </el-tag>
        </div>
        <el-table :data="[detail.project]" border size="small">
          <el-table-column prop="projectName" label="项目" min-width="200" />
          <el-table-column label="研发工时" width="120" align="right"><template #default="{row}">{{ fmt(row.hours) }} h</template></el-table-column>
          <el-table-column label="研发占比" width="120" align="right"><template #default="{row}">{{ pct(row.ratio) }}</template></el-table-column>
        </el-table>
        <div style="font-weight:600;margin:16px 0 8px">操作留痕</div>
        <el-timeline>
          <el-timeline-item v-for="a in detail.audits" :key="a.id" :timestamp="a.createdAt" placement="top">
            <b>{{ a.action }}</b><span v-if="a.reason"> — 原因：{{ a.reason }}</span>
          </el-timeline-item>
        </el-timeline>
      </div>
    </el-dialog>

    <el-dialog v-model="unlockVisible" :title="unlockTarget ? '解锁月度工时单' : '一键解锁月度工时单'" width="460px">
      <el-alert type="warning" :closable="false" show-icon style="margin-bottom:12px"
        :title="unlockTarget ? '解锁将清除该单工时快照与对应人工费分摊结果，请谨慎操作。' : '将解锁当前筛选条件下全部 ' + lockedCount + ' 张已锁定工时单，原因统一记入留痕，并清除对应快照与人工费分摊结果，请谨慎操作。'" />
      <el-form label-width="80px">
        <el-form-item label="解锁原因" required>
          <el-input v-model="unlockReason" type="textarea" :rows="3" placeholder="请说明解锁原因（将记入留痕）" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="unlockVisible = false">取消</el-button>
        <el-button type="warning" @click="doUnlock">确认解锁</el-button>
      </template>
    </el-dialog>
  </el-card>
  `,
};

export default TimesheetPage;
