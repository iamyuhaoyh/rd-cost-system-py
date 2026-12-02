// 薪资台账：人员×月份的人工费基数，支持手工录入与批量导入
import { http, canModify, getToken, getRole } from '/js/api.js';

const { ref, reactive, onMounted, computed } = Vue;

// 归集要素中属于「分摊证明」的项：薪资录入不涉及费用分摊，不展示、不校验
const ALLOC_DOCS = ['工时证明', '费用证明', '人工证明', '自定义比例证明'];
// 研发工时分配表由系统内自动生成，不需在薪资页上传
const SALARY_SKIP_DOCS = [...ALLOC_DOCS, '研发工时分配表'];
// 外聘人员的证明资料（不入归集要素模板，按人员类型动态追加为必传项）
const EXTERNAL_CONTRACT_DOC = '外聘合同/劳务协议';

const SalaryPage = {
  setup() {
    const loading = ref(false);
    const saving = ref(false);
    const list = ref([]);
    const query = reactive({ period: '', institutionId: '', orgId: '', auditStatus: '', page: 1, size: 20 });
    const canEdit = computed(() => canModify('salary'));
    // 审核权限：与费用归集一致，财务负责人/研发管理员/管理员可审核
    const canAudit = computed(() => ['admin', 'finance', 'rd_admin'].includes(getRole()));

    const dialogVisible = ref(false);
    const importVisible = ref(false);
    const isEditing = ref(false);
    const form = reactive({
      personId: null, period: '', salary: 0, socialInsurance: 0,
      housingFund: 0, other: 0, voucherNo: '', voucherDate: '',
      remark: '', attachments: [],
    });
    // 录入弹窗的人员筛选：按研发机构（含下级）与所属组织（含下级）缩小人员下拉范围
    const formInstitutionId = ref(null);
    const formOrgId = ref(null);
    const personOptions = ref([]);
    const instOptions = ref([]);
    const orgOptions = ref([]);
    // 归属月份确定后，该月已录入薪资的人员不再出现在新增下拉中，避免重复录入。
    // lockedPersonId：编辑本人记录时的豁免，防止自己从下拉里消失。
    const recordedPersonIds = ref(new Set());
    const lockedPersonId = ref(null);
    const periodLoading = ref(false);
    const importText = ref('');
    // 薪资归集要素（人员人工费用类别），供附件资料区展示与必传校验
    const docTemplates = ref([]);
    // 归集要素清单：外聘人员把工资薪酬类凭证转为可选，并追加必传的外聘合同/劳务协议
    const SALARY_DOC_NA_FOR_EXTERNAL = ['工资表', '薪酬记账凭证', '发放凭证'];
    const docItems = computed(() => {
      const base = docTemplates.value.filter((t) => SALARY_SKIP_DOCS.indexOf(t.docName) < 0);
      if (!isExternalPerson.value) return base;
      const list = base.map((t) => (SALARY_DOC_NA_FOR_EXTERNAL.indexOf(t.docName) >= 0
        ? { ...t, required: false } : t));
      if (list.some((t) => t.docName === EXTERNAL_CONTRACT_DOC)) {
        return list.map((t) => (t.docName === EXTERNAL_CONTRACT_DOC ? { ...t, required: true } : t));
      }
      return list.concat([{
        id: 'external-contract', docName: EXTERNAL_CONTRACT_DOC, required: true,
        docDesc: '外聘人员的劳务合同/协议等证明，缺失无法保存',
      }]);
    });

    // 人员类型口径：外聘人员只能填外聘人员劳务费，内部员工不得填该项
    const selectedPerson = computed(
      () => personOptions.value.find((p) => p.id === form.personId) || null);
    const isExternalPerson = computed(() => !!selectedPerson.value
      && selectedPerson.value.personType === '外聘人员');
    // 外聘合同：薪资单已上传，或人员档案中已有合同/协议即视为满足
    const externalContractReady = computed(() => docProvided(EXTERNAL_CONTRACT_DOC)
      || !!(selectedPerson.value && selectedPerson.value.hasContract));
    // 切换人员时按类型清空不允许填报的金额，避免残留脏数据
    function onPersonChange() {
      if (isExternalPerson.value) {
        form.salary = 0;
        form.socialInsurance = 0;
        form.housingFund = 0;
      } else {
        form.other = 0;
      }
    }

    const totalBase = computed(() => list.value.reduce((s, r) => s + (r.total || 0), 0));
    // 按月填报进度：应填研发人员 / 已填报人员 / 剩余人数（项目口径，与查询条件无关）
    const summaryRows = ref([]);
    // 转置展示：指标作行、月份作列，行数固定为 3，不随月份增多而变长
    const summaryMetrics = [
      { key: 'expected', label: '应填薪资人员' },
      { key: 'filled', label: '已填报人员' },
      { key: 'remaining', label: '剩余' },
    ];
    const summaryMonths = computed(() => summaryRows.value.map((r) => r.period).sort());
    const summaryMatrix = computed(() => summaryMetrics.map((m) => {
      const row = { label: m.label, key: m.key };
      summaryRows.value.forEach((r) => { row[r.period] = r[m.key]; });
      return row;
    }));

    // 节点及其下级 id 集合（研发机构、组织架构通用）
    function descendantIds(nodes, rootId) {
      const children = {};
      nodes.forEach((n) => {
        const pid = n.parentId || 0;
        if (!children[pid]) children[pid] = [];
        children[pid].push(n.id);
      });
      const ids = new Set();
      const queue = [rootId];
      while (queue.length) {
        const cur = queue.shift();
        if (ids.has(cur)) continue;
        ids.add(cur);
        (children[cur] || []).forEach((x) => queue.push(x));
      }
      return ids;
    }
    // 归属月份对应的应填研发人员 id（项目口径，来自 /api/salary/summary 的 personIds）。
    // null 表示未选月份（不按月份过滤）；[] 表示该月无项目、无可填人员。
    const periodPersonIds = computed(() => {
      if (!form.period) return null;
      const row = summaryRows.value.find((r) => r.period === form.period);
      return row ? (row.personIds || []) : [];
    });
    // 按归属月份（该月参与项目的研发人员）＋研发机构（含下级）＋所属组织（含下级）过滤人员下拉；
    // 同时排除归属月份已录入薪资的人员（编辑本人除外），防止重复录入。
    const filteredPersonOptions = computed(() => {
      const instIds = formInstitutionId.value
        ? descendantIds(instOptions.value, formInstitutionId.value) : null;
      const orgIds = formOrgId.value
        ? descendantIds(orgOptions.value, formOrgId.value) : null;
      const monthIds = periodPersonIds.value;
      return personOptions.value.filter((p) => {
        // 编辑历史记录时本人豁免月份过滤，避免因项目已结束而无法编辑旧薪资
        if (monthIds !== null && p.id !== lockedPersonId.value && monthIds.indexOf(p.id) < 0) return false;
        if (instIds && !instIds.has(p.institutionId)) return false;
        if (orgIds && !orgIds.has(p.orgId)) return false;
        if (recordedPersonIds.value.has(p.id) && p.id !== lockedPersonId.value) return false;
        return true;
      });
    });
    function clearInvalidPerson() {
      if (form.personId && !filteredPersonOptions.value.some((p) => p.id === form.personId)) {
        form.personId = null;
      }
    }
    // 归属月份变化时重新加载当月已录入人员；未选月份时清空集合，人员下拉恢复全量
    async function loadRecordedPersons() {
      const period = form.period;
      if (!period) { recordedPersonIds.value = new Set(); clearInvalidPerson(); return; }
      periodLoading.value = true;
      try {
        const data = await http.get('/api/salary/list', { period });
        recordedPersonIds.value = new Set((data.records || []).map((r) => r.personId));
      } catch (e) {
        recordedPersonIds.value = new Set();
      } finally {
        periodLoading.value = false;
        clearInvalidPerson();
      }
    }
    async function onFormPeriodChange() {
      await loadRecordedPersons();
    }
    function onFormInstitutionChange() {
      formOrgId.value = null;
      clearInvalidPerson();
    }
    function onFormOrgChange() { clearInvalidPerson(); }

    async function loadSummary() {
      // 统计口径固定为「全部项目涉及的研发人员 × 项目起止日期内的所有月份」，
      // 不随查询月份/机构/组织筛选联动，故不传任何筛选参数。
      try {
        const data = await http.get('/api/salary/summary');
        summaryRows.value = data.rows || [];
      } catch (e) { summaryRows.value = []; }
    }

    async function load() {
      loading.value = true;
      try {
        const data = await http.get('/api/salary/list', {
          period: query.period, institutionId: query.institutionId, orgId: query.orgId,
          auditStatus: query.auditStatus,
        });
        list.value = data.records || [];
        await loadSummary();
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '加载失败');
      } finally {
        loading.value = false;
      }
    }

    async function loadPersons() {
      try {
        const data = await http.get('/api/workhour/options');
        instOptions.value = data.institutions || [];
        orgOptions.value = data.organizations || [];
        personOptions.value = (data.persons || []).map((p) => ({
          id: p.id,
          name: p.name,
          institutionId: p.institutionId,
          orgId: p.orgId,
          personType: p.personType === '外聘人员' ? '外聘人员' : '内部员工',
          hasContract: !!p.hasContract,
          label: p.name + (p.institutionPath ? '（' + p.institutionPath + '）' : '')
            + (p.personType === '外聘人员' ? ' · 外聘' : ''),
        }));
      } catch (e) {
        personOptions.value = []; instOptions.value = []; orgOptions.value = [];
      }
    }

    async function loadDocTemplates() {
      try {
        docTemplates.value = await http.get('/api/expense-doc-templates', { expenseType: '人员人工费用' });
      } catch (e) { docTemplates.value = []; }
    }

    // ---------- 归集要素附件：上传 / 查看 / 删除 ----------
    function parseAttachments(raw) {
      if (Array.isArray(raw)) return raw;
      if (typeof raw === 'string' && raw) {
        try { const a = JSON.parse(raw); return Array.isArray(a) ? a : []; } catch (e) { return []; }
      }
      return [];
    }
    function docsOf(category) {
      return (form.attachments || []).map((a, i) => ({ ...a, _idx: i }))
        .filter((a) => (a.category || '') === category);
    }
    function docProvided(name) { return docsOf(name).length > 0; }
    async function uploadDoc(file, category) {
      const files = Array.isArray(file) ? file : [file];
      let okCount = 0;
      for (const f of files) {
        const fd = new FormData();
        fd.append('file', f);
        try {
          const res = await fetch('/api/file/upload', {
            method: 'POST', headers: { Authorization: 'Bearer ' + getToken() }, body: fd,
          });
          const data = await res.json();
          if (data.code !== 200) throw new Error(data.message || '上传失败');
          form.attachments.push({ category: category, name: f.name, url: data.data.url, size: data.data.size });
          okCount += 1;
        } catch (e) {
          ElementPlus.ElMessage.error((f.name || '文件') + ' 上传失败：' + (e.message || ''));
        }
      }
      if (okCount) ElementPlus.ElMessage.success('已上传 ' + okCount + ' 个文件：' + category);
    }
    function removeDoc(i) { form.attachments.splice(i, 1); }

    function openAdd() {
      isEditing.value = false;
      lockedPersonId.value = null;
      Object.assign(form, {
        personId: null, period: query.period || '', salary: 0, socialInsurance: 0,
        housingFund: 0, other: 0, voucherNo: '', voucherDate: '',
        remark: '', attachments: [],
      });
      formInstitutionId.value = query.institutionId || null;
      formOrgId.value = query.orgId || null;
      loadRecordedPersons();
      dialogVisible.value = true;
    }
    function openEdit(row) {
      isEditing.value = true;
      lockedPersonId.value = row.personId; // 编辑本人时豁免「已录入」过滤
      Object.assign(form, {
        personId: row.personId, period: row.period, salary: row.salary || 0,
        socialInsurance: row.socialInsurance || 0, housingFund: row.housingFund || 0,
        other: row.other || 0, voucherNo: row.voucherNo || row.voucher_no || '',
        voucherDate: row.voucherDate || row.voucher_date || '',
        remark: row.remark || '', attachments: parseAttachments(row.attachments),
      });
      const p = personOptions.value.find((x) => x.id === row.personId);
      formInstitutionId.value = row.institutionId || (p && p.institutionId) || null;
      formOrgId.value = row.orgId || (p && p.orgId) || null;
      loadRecordedPersons();
      dialogVisible.value = true;
    }

    async function save() {
      if (!form.personId || !form.period) {
        ElementPlus.ElMessage.warning('请选择人员和月份');
        return;
      }
      if (isExternalPerson.value && (form.salary || form.socialInsurance || form.housingFund)) {
        ElementPlus.ElMessage.warning('外聘人员只能填报「外聘人员劳务费」，工资薪金、社保、公积金应为 0');
        return;
      }
      if (!isExternalPerson.value && form.other) {
        ElementPlus.ElMessage.warning('内部员工不能填报「外聘人员劳务费」；如为外聘人员，请先在人员管理中修改人员类型');
        return;
      }
      if (isExternalPerson.value && !form.other) {
        ElementPlus.ElMessage.warning('请填写外聘人员劳务费金额');
        return;
      }
      const miss = docItems.value.filter((t) => t.required
        && !docProvided(t.docName)
        && !(t.docName === EXTERNAL_CONTRACT_DOC && externalContractReady.value))
        .map((t) => t.docName);
      if (miss.length) {
        ElementPlus.ElMessage.warning('缺少关键资料：' + miss.join('、'));
        return;
      }
      saving.value = true;
      try {
        await http.post('/api/salary', { ...form });
        ElementPlus.ElMessage.success('薪资已保存');
        dialogVisible.value = false;
        load();
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '保存失败');
      } finally { saving.value = false; }
    }

    async function remove(row) {
      try {
        await ElementPlus.ElMessageBox.confirm('确认删除该条薪资记录吗？', '提示', { type: 'warning' });
        await http.del('/api/salary/' + row.id);
        ElementPlus.ElMessage.success('已删除');
        load();
      } catch (e) {
        if (e !== 'cancel' && e && e.message) ElementPlus.ElMessage.error(e.message);
      }
    }

    // ---------- 审核：单条审核 / 一键审核 / 取消审核（口径同费用归集） ----------
    async function auditOne(row) {
      try {
        await ElementPlus.ElMessageBox.confirm(
          '确认审核该条薪资记录吗？审核完成后将不能再编辑。', '审核确认', { type: 'warning' });
        const r = await http.post('/api/salary/audit', { ids: [row.id] });
        ElementPlus.ElMessage.success('已审核 ' + ((r && r.count) || 0) + ' 条薪资记录');
        load();
      } catch (e) {
        if (e !== 'cancel' && e && e.message) ElementPlus.ElMessage.error(e.message);
      }
    }
    async function auditAll() {
      try {
        const r = await http.post('/api/salary/audit-all', {
          period: query.period, institutionId: query.institutionId,
          orgId: query.orgId, auditStatus: query.auditStatus,
        });
        const n = (r && r.count) || 0;
        ElementPlus.ElMessage.success(n ? ('已一键审核 ' + n + ' 条薪资记录') : '当前筛选范围内没有待审核薪资记录');
        load();
      } catch (e) { ElementPlus.ElMessage.error(e.message || '一键审核失败'); }
    }
    const revokeVisible = ref(false);
    const revokeTarget = ref(null);
    const revokeReason = ref('');
    const revoking = ref(false);
    function openRevoke(row) {
      revokeTarget.value = row;
      revokeReason.value = '';
      revokeVisible.value = true;
    }
    async function submitRevoke() {
      if (!revokeReason.value.trim()) {
        ElementPlus.ElMessage.warning('请填写取消审核原因'); return;
      }
      revoking.value = true;
      try {
        const r = await http.post('/api/salary/revoke', {
          ids: [revokeTarget.value.id], reason: revokeReason.value.trim(),
        });
        ElementPlus.ElMessage.success('已取消审核 ' + ((r && r.count) || 0) + ' 条薪资记录');
        revokeVisible.value = false;
        load();
      } catch (e) { ElementPlus.ElMessage.error(e.message || '取消审核失败'); }
      finally { revoking.value = false; }
    }

    // 批量导入：支持 CSV/TSV 粘贴，列序：姓名,月份,工资薪金,社保,公积金,外聘人员劳务费
    function parseImport() {
      const lines = (importText.value || '').split(/\r?\n/).filter((l) => l.trim());
      const rows = [];
      for (const line of lines) {
        const parts = line.split(/[,，\t]/).map((s) => s.trim());
        if (parts.length < 2 || /姓名|person/i.test(parts[0])) continue; // 跳过表头
        rows.push({
          personName: parts[0],
          period: parts[1],
          salary: Number(parts[2] || 0),
          socialInsurance: Number(parts[3] || 0),
          housingFund: Number(parts[4] || 0),
          other: Number(parts[5] || 0),
        });
      }
      return rows;
    }
    async function doImport() {
      const rows = parseImport();
      if (!rows.length) { ElementPlus.ElMessage.warning('未解析到有效数据行'); return; }
      saving.value = true;
      try {
        const res = await http.post('/api/salary/batch', { rows });
        if (res.failed > 0) {
          ElementPlus.ElMessageBox.alert(
            '成功 ' + res.success + ' 条，失败 ' + res.failed + ' 条：\n' +
            (res.failures || []).map((f) => '第' + f.row + '行：' + f.reason).join('\n'),
            '导入结果', { type: 'warning' });
        } else {
          ElementPlus.ElMessage.success('成功导入 ' + res.success + ' 条');
        }
        importVisible.value = false;
        importText.value = '';
        load();
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '导入失败');
      } finally { saving.value = false; }
    }

    function fmt(n) {
      if (n === undefined || n === null) return '0.00';
      return Number(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }

    // 与费用归集单一致：标题栏拖动移动，右下角手柄缩放（Element Plus 2.7.8 无原生 resizable）
    function onSalaryDialogOpened() {
      const dlg = document.querySelector('.salary-edit-dialog');
      if (!dlg || dlg.__rdResizeReady) return;
      dlg.__rdResizeReady = true;
      const handle = document.createElement('div');
      handle.className = 'dlg-resize-handle';
      handle.title = '拖动调整窗口大小';
      dlg.appendChild(handle);
      handle.addEventListener('mousedown', (e) => {
        e.preventDefault(); e.stopPropagation();
        const rect = dlg.getBoundingClientRect();
        const start = { x: e.clientX, y: e.clientY, w: rect.width, h: rect.height };
        document.body.style.userSelect = 'none';
        document.body.style.cursor = 'nwse-resize';
        const onMove = (ev) => {
          const w = Math.min(Math.max(520, start.w + ev.clientX - start.x), window.innerWidth - 24);
          const h = Math.min(Math.max(300, start.h + ev.clientY - start.y), Math.floor(window.innerHeight * 0.92));
          dlg.style.width = Math.round(w) + 'px';
          dlg.style.height = Math.round(h) + 'px';
        };
        const onUp = () => {
          document.removeEventListener('mousemove', onMove);
          document.removeEventListener('mouseup', onUp);
          document.body.style.userSelect = '';
          document.body.style.cursor = '';
        };
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
      });
    }

    onMounted(() => { load(); loadPersons(); loadDocTemplates(); });
    return {
      loading, saving, list, query, canEdit, canAudit, dialogVisible, importVisible, isEditing, form, summaryRows,
      summaryMonths, summaryMatrix,
      personOptions, instOptions, orgOptions, filteredPersonOptions, formInstitutionId, formOrgId,
      onFormInstitutionChange, onFormOrgChange, onFormPeriodChange, periodLoading,
      importText, totalBase, docItems,
      load, openAdd, openEdit, save, remove, doImport, fmt, onSalaryDialogOpened,
      docsOf, docProvided, uploadDoc, removeDoc, parseAttachments,
      selectedPerson, isExternalPerson, externalContractReady, onPersonChange,
      externalContractDoc: EXTERNAL_CONTRACT_DOC,
      auditOne, auditAll, openRevoke, submitRevoke, revokeVisible, revokeTarget, revokeReason, revoking,
    };
  },
  template: `
  <el-card class="page-card" shadow="never">
    <template #header>
      <div class="card-header">
        <span>薪资台账（人工费基数）</span>
      </div>
    </template>
    <div class="summary-table-wrap" style="margin-bottom:14px">
      <div class="summary-title">月度填报进度统计<span class="summary-hint">（应填＝项目涉及的研发人员；月份＝项目起止日期内的全部月份，与查询条件无关；已填＝当月已录入薪资的研发人员）</span></div>
      <el-table :data="summaryMatrix" border size="small" empty-text="暂无统计">
        <el-table-column prop="label" label="统计项" width="150" align="center" fixed />
        <el-table-column v-for="m in summaryMonths" :key="m" :label="m" min-width="110" align="center">
          <template #default="{ row }">
            <b v-if="row.key === 'filled'" style="color:#2E6BE6">{{ row[m] }}</b>
            <el-tag v-else-if="row.key === 'remaining'" size="small" :type="row[m] > 0 ? 'danger' : 'success'">
              {{ row[m] > 0 ? row[m] + ' 人' : '已填完' }}
            </el-tag>
            <span v-else>{{ row[m] }}</span>
          </template>
        </el-table-column>
      </el-table>
    </div>
    <el-alert type="info" :closable="false" show-icon style="margin-bottom:16px"
      title="仅「研发人员」的薪资基数可进入加计扣除分摊；辅助人员薪资自动排除。合计 = 工资薪金 + 社保 + 公积金 + 外聘人员劳务费。" />
    <div class="page-toolbar" style="justify-content:flex-end">
      <el-button v-if="canAudit" class="rd-audit-all-btn" @click="auditAll">一键审核</el-button>
      <el-button :disabled="!canEdit" @click="importVisible = true">批量导入</el-button>
      <el-button type="primary" :disabled="!canEdit" @click="openAdd">录入薪资</el-button>
    </div>
    <div class="page-toolbar">
      <el-date-picker :editable="true" v-model="query.period" type="month" value-format="YYYY-MM"
                      placeholder="选择或输入，如 2026-11" style="width:160px" @change="load" />
      <el-select v-model="query.institutionId" placeholder="研发机构（含下级）" clearable filterable
                 style="width:220px" @change="load">
        <el-option v-for="i in instOptions" :key="i.id" :label="i.path || i.name" :value="i.id" />
      </el-select>
      <el-select v-model="query.orgId" placeholder="所属组织（含下级）" clearable filterable style="width:220px" @change="load">
        <el-option v-for="o in orgOptions" :key="o.id" :label="o.path || o.name" :value="o.id" />
      </el-select>
      <el-select v-model="query.auditStatus" placeholder="审核状态" clearable style="width:130px" @change="load">
        <el-option label="待审核" value="待审核" /><el-option label="已审核" value="已审核" />
      </el-select>
      <el-button type="primary" @click="load">查询</el-button>
      <span style="margin-left:auto;color:#475569">当前合计基数：<b style="color:#2E6BE6">¥ {{ fmt(totalBase) }}</b></span>
    </div>
    <el-table :data="list" border stripe v-loading="loading" empty-text="暂无薪资记录">
      <el-table-column prop="period" label="月份" min-width="100" />
      <el-table-column prop="personName" label="人员" min-width="110" />
      <el-table-column label="身份" min-width="100">
        <template #default="{ row }">
          <el-tag size="small" :type="row.isRdPerson ? 'success' : 'info'">
            {{ row.isRdPerson ? '研发人员' : '辅助人员' }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column label="人员类型" min-width="110">
        <template #default="{ row }">
          <el-tag size="small" :type="row.personType === '外聘人员' ? 'warning' : 'info'">
            {{ row.personType === '外聘人员' ? '外聘人员' : '内部员工' }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column label="研发机构" min-width="170" show-overflow-tooltip>
        <template #default="{ row }">{{ row.institutionPath || '—' }}</template>
      </el-table-column>
      <el-table-column label="所属组织" min-width="170" show-overflow-tooltip>
        <template #default="{ row }">{{ row.orgPath || '—' }}</template>
      </el-table-column>
      <el-table-column label="工资记账凭证号" min-width="150" show-overflow-tooltip>
        <template #default="{ row }">{{ row.voucherNo || '—' }}</template>
      </el-table-column>
      <el-table-column label="凭证日期" min-width="120"><template #default="{ row }">{{ row.voucherDate || '—' }}</template></el-table-column>
      <el-table-column label="工资薪金" min-width="120" align="right"><template #default="{ row }">{{ fmt(row.salary) }}</template></el-table-column>
      <el-table-column label="社保" min-width="110" align="right"><template #default="{ row }">{{ fmt(row.socialInsurance) }}</template></el-table-column>
      <el-table-column label="公积金" min-width="110" align="right"><template #default="{ row }">{{ fmt(row.housingFund) }}</template></el-table-column>
      <el-table-column label="外聘人员劳务费" min-width="140" align="right"><template #default="{ row }">{{ fmt(row.other) }}</template></el-table-column>
      <el-table-column label="合计基数" min-width="130" align="right">
        <template #default="{ row }"><b style="color:#2E6BE6">{{ fmt(row.total) }}</b></template>
      </el-table-column>
      <el-table-column label="审核状态" min-width="110" align="center">
        <template #default="{ row }">
          <el-popover placement="left" :width="300" trigger="click">
            <template #reference>
              <el-tag size="small" :type="row.auditStatus === '已审核' ? 'success' : 'info'" style="cursor:pointer">
                {{ row.auditStatus || '待审核' }}
              </el-tag>
            </template>
            <div class="rd-audit-info">
              <div v-if="row.auditBy"><b>审核人：</b>{{ row.auditByName }}　<b>时间：</b>{{ row.auditAt }}</div>
              <div v-if="row.auditRevokeBy"><b>取消人：</b>{{ row.auditRevokeByName }}　<b>时间：</b>{{ row.auditRevokeAt }}</div>
              <div v-if="row.auditRevokeReason"><b>取消原因：</b>{{ row.auditRevokeReason }}</div>
              <div v-if="!row.auditBy && !row.auditRevokeBy" style="color:var(--rd-muted)">暂无审核记录</div>
            </div>
          </el-popover>
        </template>
      </el-table-column>
      <el-table-column label="附件" min-width="90" align="center">
        <template #default="{ row }">
          <el-popover v-if="parseAttachments(row.attachments).length" placement="left" :width="300" trigger="click">
            <template #reference>
              <el-button link type="primary" size="small">{{ parseAttachments(row.attachments).length }} 份</el-button>
            </template>
            <div class="rd-popover-file" v-for="a in parseAttachments(row.attachments)" :key="a.url">
              <a :href="a.url" target="_blank">{{ a.name }}</a>
            </div>
          </el-popover>
          <span v-else style="color:#94A3B8">—</span>
        </template>
      </el-table-column>
      <el-table-column label="操作" width="240" fixed="right" class-name="op-cell-nowrap">
        <template #default="{ row }">
          <el-button v-if="canAudit && row.auditStatus !== '已审核'" size="small" class="rd-audit-btn" @click="auditOne(row)">审核</el-button>
          <el-button v-if="canAudit && row.auditStatus === '已审核'" size="small" type="warning" @click="openRevoke(row)">取消审核</el-button>
          <el-button size="small" type="primary" :disabled="!canEdit || row.auditStatus === '已审核'" @click="openEdit(row)">编辑</el-button>
          <el-button size="small" type="danger" :disabled="!canEdit || row.auditStatus === '已审核'" @click="remove(row)">删除</el-button>
        </template>
      </el-table-column>
    </el-table>

    <el-dialog v-model="dialogVisible" :title="isEditing ? '编辑薪资' : '录入薪资'" width="900px" top="4vh"
      class="salary-edit-dialog" draggable @opened="onSalaryDialogOpened">
      <el-form :model="form" label-width="120px" :disabled="!canEdit">
        <el-form-item label="归属月份">
          <el-date-picker :editable="true" v-model="form.period" type="month" value-format="YYYY-MM"
                          placeholder="选择或输入，如 2026-11" style="width:100%" @change="onFormPeriodChange" />
          <div v-if="form.period" class="form-tip" style="margin-top:4px;color:var(--rd-muted);font-size:12px">
            仅显示 {{ form.period }} 参与项目的研发人员（该月无项目则不显示人员）；已录入薪资的人员不再显示，如需修改请在下方明细表中直接编辑。
          </div>
        </el-form-item>
        <el-row :gutter="12">
          <el-col :span="12"><el-form-item label="研发机构">
            <el-select v-model="formInstitutionId" filterable clearable placeholder="全部研发机构（含下级）" style="width:100%" @change="onFormInstitutionChange">
              <el-option v-for="i in instOptions" :key="i.id" :label="i.path || i.name" :value="i.id" />
            </el-select>
          </el-form-item></el-col>
          <el-col :span="12"><el-form-item label="所属组织">
            <el-select v-model="formOrgId" filterable clearable placeholder="全部所属组织（含下级）" style="width:100%" @change="onFormOrgChange">
              <el-option v-for="o in orgOptions" :key="o.id" :label="o.path || o.name" :value="o.id" />
            </el-select>
          </el-form-item></el-col>
        </el-row>
        <el-form-item label="人员">
          <el-select v-model="form.personId" filterable placeholder="选择研发人员" style="width:100%"
                     @change="onPersonChange">
            <el-option v-for="p in filteredPersonOptions" :key="p.id" :label="p.label" :value="p.id" />
          </el-select>
          <el-tag v-if="form.personId" size="small" style="margin-left:8px"
                  :type="isExternalPerson ? 'warning' : 'info'">
            {{ isExternalPerson ? '外聘人员：只能填报外聘人员劳务费' : '内部员工：不得填报外聘人员劳务费' }}
          </el-tag>
        </el-form-item>
        <el-row :gutter="12">
          <el-col :span="12"><el-form-item label="工资记账凭证号">
            <el-input v-model="form.voucherNo" placeholder="如 记-2026-11-0012" clearable />
          </el-form-item></el-col>
          <el-col :span="12"><el-form-item label="凭证日期">
            <el-date-picker :editable="true" v-model="form.voucherDate" type="date" value-format="YYYY-MM-DD" placeholder="选择或输入日期" style="width:100%" />
          </el-form-item></el-col>
        </el-row>
        <el-row :gutter="12">
          <el-col :span="12"><el-form-item label="工资薪金"><el-input-number v-model="form.salary" :min="0" :precision="2" :disabled="isExternalPerson" style="width:100%" /></el-form-item></el-col>
          <el-col :span="12"><el-form-item label="社保"><el-input-number v-model="form.socialInsurance" :min="0" :precision="2" :disabled="isExternalPerson" style="width:100%" /></el-form-item></el-col>
          <el-col :span="12"><el-form-item label="公积金"><el-input-number v-model="form.housingFund" :min="0" :precision="2" :disabled="isExternalPerson" style="width:100%" /></el-form-item></el-col>
          <el-col :span="12"><el-form-item label="外聘人员劳务费"><el-input-number v-model="form.other" :min="0" :precision="2" :disabled="!isExternalPerson" style="width:100%" /></el-form-item></el-col>
        </el-row>
        <div class="form-tip" style="margin:-4px 0 12px;color:var(--rd-muted);font-size:12px;line-height:1.7">
          社保 ＋ 公积金 合计对应 2015 版辅助账「1.2 五险一金」；外聘人员劳务费对应「1.3 外聘研发人员的劳务费用」及 A107012 第6行。
          <b>内部员工只填工资薪金/社保/公积金，外聘人员只填外聘人员劳务费</b>；人员类型在「人员管理」中维护。
        </div>
        <el-form-item label="备注"><el-input v-model="form.remark" type="textarea" :rows="2" /></el-form-item>
      </el-form>
      <el-divider content-position="left">附件资料（人员人工费用归集要素）</el-divider>
      <div class="form-tip" style="margin-bottom:10px;color:var(--rd-muted);font-size:12px">
        工资表、薪酬记账凭证、发放凭证分别上传；研发工时分配表由系统自动生成的工时单据提供，无需在此上传。标「必传」的资料缺少时无法保存。
        <span v-if="isExternalPerson" style="color:#B45309">
          外聘人员须上传「外聘合同/劳务协议」等证明（人员档案已上传合同的同样认可）。
        </span>
      </div>
      <div v-for="d in docItems" :key="d.id" class="rd-doc-item">
        <div style="display:flex;align-items:center;gap:10px">
          <el-tag size="small" :type="docProvided(d.docName)?'success':(d.required?'danger':'info')">
            {{ docProvided(d.docName)?'已传':(d.required?'必传':'可选') }}
          </el-tag>
          <span style="min-width:180px">{{ d.docName }}</span>
          <el-upload :show-file-list="false" :auto-upload="true" :multiple="true" :disabled="!canEdit"
                     :http-request="(o) => uploadDoc(o.file, d.docName)">
            <el-button class="rd-upload-btn" type="primary" size="small" :disabled="!canEdit">
              <el-icon style="margin-right:4px;vertical-align:-2px"><Upload /></el-icon>上传文件
            </el-button>
          </el-upload>
          <span v-if="docsOf(d.docName).length" class="rd-doc-count">
            <el-popover placement="right" :width="340" trigger="click">
              <template #reference>
                <el-button link type="primary" size="small">已上传 {{ docsOf(d.docName).length }} 个文件</el-button>
              </template>
              <div class="rd-popover-file" v-for="a in docsOf(d.docName)" :key="a.url+'_'+a._idx">
                <a :href="a.url" target="_blank">{{ a.name }}</a>
                <el-button v-if="canEdit" link type="danger" size="small" @click="removeDoc(a._idx)">删除</el-button>
              </div>
              <div class="rd-popover-tip">点击文件名查看，可在此直接删除</div>
            </el-popover>
          </span>
          <span v-if="d.docDesc" style="color:var(--rd-muted);font-size:12px">{{ d.docDesc }}</span>
        </div>
      </div>
      <div v-if="form.attachments.length" class="rd-attachment-list-head">
        <span>附件清单</span>
        <span class="rd-attachment-list-tip">所有已上传文件在此统一查看与删除</span>
      </div>
      <el-table :data="form.attachments" border size="small" v-if="form.attachments.length">
        <el-table-column label="资料类别" width="150"><template #default="{row}">{{ row.category }}</template></el-table-column>
        <el-table-column label="文件名" min-width="220"><template #default="{row}">{{ row.name }}</template></el-table-column>
        <el-table-column label="操作" width="130">
          <template #default="{row,$index}">
            <a :href="row.url" target="_blank" style="color:var(--rd-primary);margin-right:10px">查看</a>
            <el-button size="small" type="danger" text :disabled="!canEdit" @click="removeDoc($index)">删除</el-button>
          </template>
        </el-table-column>
      </el-table>
      <template #footer>
        <el-button @click="dialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="save">确定</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="importVisible" title="批量导入薪资" width="600px">
      <el-alert type="info" :closable="false" show-icon style="margin-bottom:12px"
        title="每行一条，列序：姓名, 月份(YYYY-MM), 工资薪金, 社保, 公积金, 外聘人员劳务费。支持逗号或制表符分隔，首行表头会自动跳过。" />
      <el-input v-model="importText" type="textarea" :rows="12"
                placeholder="每行示例：张三,2026-11,20000,3000,2000,0" />
      <template #footer>
        <el-button @click="importVisible = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="doImport">导入</el-button>
      </template>
    </el-dialog>

    <!-- 取消审核：原因必填，操作人与原因留痕（与费用归集一致） -->
    <el-dialog v-model="revokeVisible" title="取消薪资记录审核" width="480px">
      <div style="margin-bottom:10px;color:var(--rd-muted);font-size:13px">
        取消后该薪资记录恢复可编辑；取消原因与操作人将记入审核记录，不可省略。
      </div>
      <el-input v-model="revokeReason" type="textarea" :rows="4"
        placeholder="请填写取消审核原因（必填）" maxlength="200" show-word-limit />
      <template #footer>
        <el-button @click="revokeVisible = false">取消</el-button>
        <el-button type="warning" :loading="revoking" @click="submitRevoke">确认取消审核</el-button>
      </template>
    </el-dialog>
  </el-card>
  `,
};

export default SalaryPage;
