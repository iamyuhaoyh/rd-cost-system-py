// 系统参数配置 - 辅助账模板：维护研发支出辅助账、汇总表与 A107012 的列/行格式。
// 模板存 sys_config（ledger_tpl_*），生成辅助账时按当前模板输出，历史文档保留生成时快照。
import { http, canModify } from '/js/api.js';

const { ref, computed, onMounted } = Vue;

const KIND_NAMES = { columns: '列式报表', rows: '行式报表' };
const COL_TYPES = [
  { value: 'text', label: '文本' },
  { value: 'money', label: '金额' },
  { value: 'int', label: '整数' },
  { value: 'percent', label: '百分比' },
];
const ROW_FORMATS = [
  { value: 'money', label: '金额' },
  { value: 'int', label: '数量' },
  { value: 'percent', label: '百分比' },
  { value: 'text', label: '文本' },
];
const SOURCE_TYPES = [
  { value: 'auto', label: '自动取数（auto）' },
  { value: 'calc', label: '公式计算（calc）' },
  { value: 'manual', label: '手工可调整（manual）' },
  { value: 'fixed', label: '固定文本（fixed）' },
];
// 可自动取数的字段（A107012 行使用）
const AUTO_FIELDS = [
  'projectCount', 'laborSalary', 'laborInsurance', 'laborExternal',
  'directMaterial', 'directFuel', 'directPower', 'directMould', 'directSample',
  'directTest', 'directMaintain', 'directLease',
  'depInstrument', 'depEquipment', 'amortSoftware', 'amortPatent', 'amortOther',
  'designNew', 'designCraft', 'designClinical', 'designField',
  'otherBook', 'otherEvaluate', 'otherIp', 'otherWelfare', 'otherTravel',
  'entrustDomestic', 'entrustOverseas', 'entrustOverseasPerson',
  'expensedAmount', 'capitalizedAmount', 'amortizationCurrent', 'amortizationPrior',
  'specialIncome', 'materialCost', 'priorMaterialCost', 'deductRatio',
];

function splitSource(src) {
  const text = String(src || '');
  const idx = text.indexOf(':');
  if (idx < 0) return { type: 'auto', value: '' };
  return { type: text.slice(0, idx), value: text.slice(idx + 1) };
}

const LedgerTemplatePage = {
  setup() {
    const list = ref([]);
    const currentKey = ref('');
    const tpl = ref(null);
    const rowDrafts = ref([]);
    const notesText = ref('');
    const loading = ref(false);
    const saving = ref(false);
    const canEdit = computed(() => canModify('config'));
    const isColumns = computed(() => !!tpl.value && tpl.value.kind === 'columns');
    const currentMeta = computed(
      () => list.value.find((t) => t.key === currentKey.value) || {}
    );

    async function loadList() {
      try {
        const d = await http.get('/api/ledger/templates');
        list.value = d.templates || [];
        if (!currentKey.value && list.value.length) currentKey.value = list.value[0].key;
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '模板列表加载失败');
      }
    }

    async function loadTemplate(key) {
      if (!key) return;
      loading.value = true;
      try {
        const data = await http.get('/api/ledger/template', { key });
        tpl.value = data;
        notesText.value = (data.notes || []).join('\n');
        rowDrafts.value = (data.rows || []).map((r) => {
          const src = splitSource(r.source);
          return {
            line: r.line || '', label: r.label || '', indent: Number(r.indent || 0),
            format: r.format || 'money', editable: !!r.editable,
            _type: src.type, _value: src.value,
          };
        });
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '模板加载失败');
      } finally {
        loading.value = false;
      }
    }

    function selectTemplate(key) {
      currentKey.value = key;
      loadTemplate(key);
    }

    function moveItem(arr, index, delta) {
      const target = index + delta;
      if (target < 0 || target >= arr.length) return;
      const [item] = arr.splice(index, 1);
      arr.splice(target, 0, item);
    }
    function moveColumn(index, delta) { moveItem(tpl.value.columns || [], index, delta); }
    function moveRow(index, delta) { moveItem(rowDrafts.value, index, delta); }
    function addColumn() {
      if (!tpl.value) return;
      tpl.value.columns = tpl.value.columns || [];
      const n = tpl.value.columns.length + 1;
      tpl.value.columns.push({
        key: 'customCol' + n, label: '新列' + n, group: '', width: 120, type: 'text',
        align: 'left', sum: false, visible: true,
      });
    }
    function removeColumn(index) { (tpl.value.columns || []).splice(index, 1); }
    function addRow() {
      rowDrafts.value.push({
        line: '', label: '新行', indent: 0, format: 'money', editable: false,
        _type: 'calc', _value: '',
      });
    }
    function removeRow(index) { rowDrafts.value.splice(index, 1); }
    function addHeader() {
      if (!tpl.value) return;
      tpl.value.header = tpl.value.header || [];
      tpl.value.header.push({ key: 'field' + (tpl.value.header.length + 1), label: '新表头项' });
    }
    function removeHeader(index) { (tpl.value.header || []).splice(index, 1); }

    function buildPayload() {
      const base = {
        name: (tpl.value.name || '').trim(),
        title: (tpl.value.title || '').trim(),
        header: (tpl.value.header || []).map((h) => ({
          key: String(h.key || '').trim(), label: String(h.label || '').trim(),
        })),
        notes: notesText.value.split('\n').map((s) => s.trim()).filter(Boolean),
      };
      if (isColumns.value) {
        base.columns = (tpl.value.columns || []).map((c) => {
          const col = {
            key: String(c.key || '').trim(), label: String(c.label || '').trim(),
            width: Number(c.width || 120), type: c.type || 'text',
            align: c.align || 'left', sum: !!c.sum, visible: c.visible !== false,
          };
          const group = String(c.group || '').trim();
          if (group) col.group = group;
          return col;
        });
        base.rows = [];
      } else {
        base.columns = [];
        base.rows = rowDrafts.value.map((r) => ({
          line: String(r.line || '').trim(), label: String(r.label || '').trim(),
          indent: Number(r.indent || 0), format: r.format || 'money',
          editable: r._type === 'manual' ? true : !!r.editable,
          source: (r._type || 'auto') + ':' + String(r._value || '').trim(),
        }));
      }
      return base;
    }

    async function save() {
      if (!tpl.value) return;
      const payload = buildPayload();
      if (!payload.name || !payload.title) {
        ElementPlus.ElMessage.warning('请填写模板名称与报表标题'); return;
      }
      if (isColumns.value && !payload.columns.length) {
        ElementPlus.ElMessage.warning('列式模板至少需要保留一列'); return;
      }
      if (!isColumns.value && !payload.rows.length) {
        ElementPlus.ElMessage.warning('行式模板至少需要保留一行'); return;
      }
      saving.value = true;
      try {
        const res = await http.post('/api/ledger/template', { key: currentKey.value, template: payload });
        ElementPlus.ElMessage.success('模板已保存，重新生成辅助账即按新格式输出');
        await loadList();
        await loadTemplate(currentKey.value);
        return res;
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '保存失败');
      } finally {
        saving.value = false;
      }
    }

    async function resetDefault() {
      if (!currentKey.value) return;
      try {
        await ElementPlus.ElMessageBox.confirm(
          '恢复默认将丢弃当前模板的全部自定义设置，是否继续？',
          '恢复默认模板', { type: 'warning', confirmButtonText: '恢复默认', cancelButtonText: '取消' }
        );
      } catch (e) {
        return;
      }
      try {
        await http.post('/api/ledger/template/reset', { key: currentKey.value });
        ElementPlus.ElMessage.success('已恢复默认模板');
        await loadList();
        await loadTemplate(currentKey.value);
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '恢复失败');
      }
    }

    onMounted(async () => {
      await loadList();
      if (currentKey.value) await loadTemplate(currentKey.value);
    });

    return {
      list, currentKey, tpl, rowDrafts, notesText, loading, saving, canEdit,
      isColumns, currentMeta, kindNames: KIND_NAMES, colTypes: COL_TYPES,
      rowFormats: ROW_FORMATS, sourceTypes: SOURCE_TYPES, autoFields: AUTO_FIELDS,
      loadTemplate, selectTemplate, moveColumn, moveRow, addColumn, removeColumn,
      addRow, removeRow, addHeader, removeHeader, save, resetDefault,
    };
  },
  template: `
  <div class="ledger-tpl-page" v-loading="loading">
    <div class="ledger-tpl-side">
      <div class="ledger-tpl-side-title">报表模板</div>
      <div v-for="t in list" :key="t.key" class="ledger-tpl-item"
           :class="{ active: t.key === currentKey }" @click="selectTemplate(t.key)">
        <div class="ledger-tpl-name">{{ t.name }}</div>
        <div class="ledger-tpl-meta">
          {{ kindNames[t.kind] || t.kind }}
          <span v-if="t.kind === 'columns'">· {{ t.columnCount }} 列</span>
          <span v-else>· {{ t.rowCount }} 行</span>
          <el-tag v-if="t.isCustom" size="small" type="warning" effect="plain"
                  style="margin-left:6px">已自定义</el-tag>
        </div>
      </div>
    </div>

    <div class="ledger-tpl-main" v-if="tpl">
      <el-alert type="info" :closable="false" show-icon style="margin-bottom:14px"
        :title="'修改模板后，在「研发支出辅助账」页重新生成对应步骤即按新格式输出；已生成的历史报表保留生成时的格式快照。' + (canEdit ? '' : '当前账号仅可查看模板，修改需管理员权限。')" />

      <div class="ledger-tpl-form">
        <div class="ledger-tpl-field">
          <label>模板名称</label>
          <el-input v-model="tpl.name" :disabled="!canEdit" maxlength="40" />
        </div>
        <div class="ledger-tpl-field">
          <label>报表标题</label>
          <el-input v-model="tpl.title" :disabled="!canEdit" maxlength="60" />
        </div>
      </div>

      <!-- 表头字段 -->
      <div class="ledger-tpl-section">
        <div class="ledger-tpl-section-head">
          <span>表头字段</span>
          <el-button size="small" :disabled="!canEdit" @click="addHeader">新增表头项</el-button>
        </div>
        <el-table :data="tpl.header || []" border size="small" empty-text="暂无表头字段">
          <el-table-column label="字段标识" width="200">
            <template #default="{ row }">
              <el-input v-model="row.key" :disabled="!canEdit" size="small" />
            </template>
          </el-table-column>
          <el-table-column label="显示名称" min-width="200">
            <template #default="{ row }">
              <el-input v-model="row.label" :disabled="!canEdit" size="small" />
            </template>
          </el-table-column>
          <el-table-column label="操作" width="90" align="center">
            <template #default="{ $index }">
              <el-button link type="danger" :disabled="!canEdit" @click="removeHeader($index)">删除</el-button>
            </template>
          </el-table-column>
        </el-table>
      </div>

      <!-- 列定义 -->
      <div class="ledger-tpl-section" v-if="isColumns">
        <div class="ledger-tpl-section-head">
          <span>列定义</span>
          <el-button size="small" :disabled="!canEdit" @click="addColumn">新增列</el-button>
        </div>
        <el-table :data="tpl.columns || []" border size="small">
          <el-table-column label="顺序" width="110" align="center">
            <template #default="{ $index }">
              <el-button link :disabled="!canEdit || $index === 0" @click="moveColumn($index, -1)">上移</el-button>
              <el-button link :disabled="!canEdit || $index === (tpl.columns || []).length - 1"
                         @click="moveColumn($index, 1)">下移</el-button>
            </template>
          </el-table-column>
          <el-table-column label="字段标识" width="170">
            <template #default="{ row }">
              <el-input v-model="row.key" :disabled="!canEdit" size="small" />
            </template>
          </el-table-column>
          <el-table-column label="列标题" min-width="160">
            <template #default="{ row }">
              <el-input v-model="row.label" :disabled="!canEdit" size="small" />
            </template>
          </el-table-column>
          <el-table-column label="分组表头" width="170">
            <template #default="{ row }">
              <el-input v-model="row.group" :disabled="!canEdit" size="small"
                        placeholder="留空表示不分组" />
            </template>
          </el-table-column>
          <el-table-column label="类型" width="110">
            <template #default="{ row }">
              <el-select v-model="row.type" :disabled="!canEdit" size="small">
                <el-option v-for="t in colTypes" :key="t.value" :label="t.label" :value="t.value" />
              </el-select>
            </template>
          </el-table-column>
          <el-table-column label="宽度" width="90">
            <template #default="{ row }">
              <el-input-number v-model="row.width" :min="50" :max="500" :controls="false"
                               :disabled="!canEdit" size="small" style="width:70px" />
            </template>
          </el-table-column>
          <el-table-column label="对齐" width="100">
            <template #default="{ row }">
              <el-select v-model="row.align" :disabled="!canEdit" size="small">
                <el-option label="左" value="left" />
                <el-option label="中" value="center" />
                <el-option label="右" value="right" />
              </el-select>
            </template>
          </el-table-column>
          <el-table-column label="合计" width="70" align="center">
            <template #default="{ row }">
              <el-checkbox v-model="row.sum" :disabled="!canEdit" />
            </template>
          </el-table-column>
          <el-table-column label="显示" width="70" align="center">
            <template #default="{ row }">
              <el-checkbox v-model="row.visible" :disabled="!canEdit" />
            </template>
          </el-table-column>
          <el-table-column label="操作" width="80" align="center">
            <template #default="{ $index }">
              <el-button link type="danger" :disabled="!canEdit" @click="removeColumn($index)">删除</el-button>
            </template>
          </el-table-column>
        </el-table>
        <div class="ledger-tpl-tip">
          字段标识决定取值来源，常用：voucherDate 日期、voucherNo 号数、voucherSummary 摘要、
          voucherAmount 凭证金额、taxAmount 税法归集金额、catPersonnel 人员人工费用、
          catDirect 直接投入、catDepreciation 折旧、catIntangible 无形资产摊销、
          catDesign 新产品设计费、catOther 其他相关费用、catEntrust 委托外部研发费用、
          rowTotal 合计。
        </div>
        <div class="ledger-tpl-tip">
          2015版小类字段：sub11 工资薪金、sub12 五险一金、sub13 外聘劳务、sub21 材料、sub22 燃料、
          sub23 动力、sub24 模具工艺装备、sub25 样品样机、sub26 检验费、sub27 运维调整维修、
          sub28 租赁费、sub31 仪器折旧、sub32 设备折旧、sub41 软件摊销、sub42 专利权摊销、
          sub43 非专利技术摊销、sub51 新产品设计、sub52 新工艺规程、sub53 临床试验、sub54 现场试验、
          sub61~sub65 其他相关费用、sub70 委托外部研发、sub71 其中委托境外。
          「分组表头」相同的连续列会合并成一个大类表头（如「一、人员人工费用」），留空表示不分组。
        </div>
      </div>

      <!-- 行定义 -->
      <div class="ledger-tpl-section" v-else>
        <div class="ledger-tpl-section-head">
          <span>行定义</span>
          <el-button size="small" :disabled="!canEdit" @click="addRow">新增行</el-button>
        </div>
        <el-table :data="rowDrafts" border size="small">
          <el-table-column label="顺序" width="110" align="center">
            <template #default="{ $index }">
              <el-button link :disabled="!canEdit || $index === 0" @click="moveRow($index, -1)">上移</el-button>
              <el-button link :disabled="!canEdit || $index === rowDrafts.length - 1"
                         @click="moveRow($index, 1)">下移</el-button>
            </template>
          </el-table-column>
          <el-table-column label="行次" width="80">
            <template #default="{ row }">
              <el-input v-model="row.line" :disabled="!canEdit" size="small" />
            </template>
          </el-table-column>
          <el-table-column label="项目名称" min-width="220">
            <template #default="{ row }">
              <el-input v-model="row.label" :disabled="!canEdit" size="small" />
            </template>
          </el-table-column>
          <el-table-column label="缩进" width="80">
            <template #default="{ row }">
              <el-input-number v-model="row.indent" :min="0" :max="4" :controls="false"
                               :disabled="!canEdit" size="small" style="width:60px" />
            </template>
          </el-table-column>
          <el-table-column label="取数方式" width="190">
            <template #default="{ row }">
              <el-select v-model="row._type" :disabled="!canEdit" size="small">
                <el-option v-for="s in sourceTypes" :key="s.value" :label="s.label" :value="s.value" />
              </el-select>
            </template>
          </el-table-column>
          <el-table-column label="取数参数" min-width="220">
            <template #default="{ row }">
              <el-select v-if="row._type === 'auto'" v-model="row._value" filterable allow-create
                         :disabled="!canEdit" size="small" placeholder="选择自动取数字段">
                <el-option v-for="f in autoFields" :key="f" :label="f" :value="f" />
              </el-select>
              <el-input v-else v-model="row._value" :disabled="!canEdit" size="small"
                        :placeholder="row._type === 'calc' ? '如 R3+R7+R16 或 min(R28,R34)' : (row._type === 'manual' ? '字段名，如 specialIncome' : '固定文本')" />
            </template>
          </el-table-column>
          <el-table-column label="格式" width="110">
            <template #default="{ row }">
              <el-select v-model="row.format" :disabled="!canEdit" size="small">
                <el-option v-for="f in rowFormats" :key="f.value" :label="f.label" :value="f.value" />
              </el-select>
            </template>
          </el-table-column>
          <el-table-column label="操作" width="80" align="center">
            <template #default="{ $index }">
              <el-button link type="danger" :disabled="!canEdit" @click="removeRow($index)">删除</el-button>
            </template>
          </el-table-column>
        </el-table>
        <div class="ledger-tpl-tip">
          公式取数参数用 R+行号引用本表其他行，支持 + - * / 括号与 min/max，
          例如第 2 行填 <code>R3+R7+R16+R19+R23+R34</code>，第 51 行填
          <code>max(0,(R47-R48-R49)*R50)</code>。自动取数字段由系统按年度汇总数据提供。
        </div>
      </div>

      <!-- 说明 -->
      <div class="ledger-tpl-section">
        <div class="ledger-tpl-section-head"><span>表下说明（每行一条）</span></div>
        <el-input v-model="notesText" type="textarea" :rows="3" :disabled="!canEdit"
                  placeholder="生成报表时显示在表格下方，例如口径说明、政策依据等" />
      </div>

      <div class="ledger-tpl-actions">
        <el-tag v-if="tpl.isCustom" type="warning" effect="plain">
          当前为自定义模板（{{ tpl.updatedAt || '已保存' }}）
        </el-tag>
        <el-tag v-else type="info" effect="plain">当前为系统默认模板</el-tag>
        <div style="margin-left:auto;display:flex;gap:10px">
          <el-button :disabled="!canEdit" @click="resetDefault">恢复默认</el-button>
          <el-button type="primary" :disabled="!canEdit" :loading="saving" @click="save">保存模板</el-button>
        </div>
      </div>
    </div>
    <el-empty v-else description="请选择左侧报表模板" style="flex:1" />
  </div>
  `,
};

export default LedgerTemplatePage;
