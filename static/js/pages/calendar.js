// 工作日历：法定工作日 / 周末 / 节假日 / 调休上班，企业可逐日修改（管理员）
// 工时填报的工作日必填校验以此日历为准
import { http, canModify } from '/js/api.js';

const { ref, reactive, onMounted, computed } = Vue;

const DAY_TYPES = [
  { value: '工作日', label: '工作日', tag: 'primary', required: 1 },
  { value: '周末', label: '周末', tag: 'info', required: 0 },
  { value: '法定节假日', label: '法定节假日', tag: 'danger', required: 0 },
  { value: '调休上班', label: '调休上班', tag: 'warning', required: 1 },
  { value: '调休休息', label: '调休休息', tag: 'success', required: 0 },
];
const WEEK_LABELS = ['日', '一', '二', '三', '四', '五', '六'];

const CalendarPage = {
  setup() {
    const loading = ref(false);
    const saving = ref(false);
    const year = ref(new Date().getFullYear());
    const month = ref(new Date().getMonth() + 1);
    const days = ref([]);
    const canEdit = computed(() => canModify('config'));

    // 国家安排导入
    const importVisible = ref(false);
    const importing = ref(false);
    const importMode = ref('builtin');
    const builtinYears = ref([]);
    const importYears = ref([]);
    const importYear = ref(new Date().getFullYear() + 1);
    const importHolidays = ref([]);
    const importOverwrite = ref(true);
    const onlineYear = ref(new Date().getFullYear() + 1);
    const onlineProviders = ref([]);
    const onlineProvider = ref('timor');
    const onlineLoading = ref(false);
    const onlinePreview = ref(null);
    const onlineError = ref('');

    const monthLabel = computed(() => `${year.value} 年 ${month.value} 月`);
    const selectedBuiltinYears = computed(() =>
      builtinYears.value.filter((y) => importYears.value.includes(y.year)));
    const stats = computed(() => {
      const s = { 工作日: 0, 周末: 0, 法定节假日: 0, 调休上班: 0, 调休休息: 0, required: 0 };
      days.value.forEach((d) => {
        if (s[d.dayType] !== undefined) s[d.dayType] += 1;
        if (d.required) s.required += 1;
      });
      return s;
    });

    // 月视图：按周排列，周一为首列
    const weeks = computed(() => {
      if (!days.value.length) return [];
      const first = days.value[0];
      const firstDow = new Date(first.calDate + 'T00:00:00').getDay();
      const lead = (firstDow === 0 ? 7 : firstDow) - 1; // 周一为第一列
      const cells = [...Array(lead).fill(null), ...days.value];
      const result = [];
      for (let i = 0; i < cells.length; i += 7) result.push(cells.slice(i, i + 7));
      return result;
    });

    function tagType(dayType) {
      const t = DAY_TYPES.find((x) => x.value === dayType);
      return t ? t.tag : 'info';
    }

    async function load() {
      loading.value = true;
      try {
        const data = await http.get('/api/calendar/list', {
          month: `${year.value}-${String(month.value).padStart(2, '0')}`,
        });
        days.value = data.days || [];
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '加载失败');
        days.value = [];
      } finally {
        loading.value = false;
      }
    }

    function defaultRequired(dayType) {
      const t = DAY_TYPES.find((x) => x.value === dayType);
      return t ? t.required : 0;
    }

    async function changeType(day, newType) {
      if (!canEdit.value) return;
      day.dayType = newType;
      day.required = defaultRequired(newType);
      await saveDay(day);
    }

    async function toggleRequired(day) {
      if (!canEdit.value) return;
      day.required = day.required ? 0 : 1;
      day.source = 'custom';
      await saveDay(day);
    }

    async function saveDay(day) {
      saving.value = true;
      try {
        await http.put('/api/calendar/day', {
          calDate: day.calDate, dayType: day.dayType, required: day.required,
          holidayName: day.holidayName, remark: day.remark,
        });
        day.source = 'custom';
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '保存失败');
        load();
      } finally {
        saving.value = false;
      }
    }

    function shiftMonth(delta) {
      let y = year.value, m = month.value + delta;
      if (m < 1) { m = 12; y -= 1; }
      if (m > 12) { m = 1; y += 1; }
      year.value = y; month.value = m;
      load();
    }

    async function resetYear() {
      if (!canEdit.value) return;
      try {
        await ElementPlus.ElMessageBox.confirm(
          `确认将 ${year.value} 年恢复为国务院发布的国家默认安排吗？你自定义的修改将被覆盖。`,
          '恢复默认', { type: 'warning' },
        );
        saving.value = true;
        await http.post('/api/calendar/reset', { year: year.value });
        ElementPlus.ElMessage.success('已恢复国家默认安排');
        load();
      } catch (e) {
        if (e !== 'cancel' && e && e.message) ElementPlus.ElMessage.error(e.message);
      } finally {
        saving.value = false;
      }
    }

    // ---------- 随时导入国家安排 ----------
    async function openImport() {
      if (!canEdit.value) return;
      importVisible.value = true;
      try {
        const r = await http.get('/api/calendar/builtin-years');
        builtinYears.value = r.years || [];
      } catch (e) {
        builtinYears.value = [];
      }
      try {
        const p = await http.get('/api/calendar/online-providers');
        onlineProviders.value = p.providers || [];
        if (p.default && onlineProviders.value.some((x) => x.id === p.default)) {
          onlineProvider.value = p.default;
        }
      } catch (e) {
        onlineProviders.value = [];
      }
    }

    // 在线获取：服务端拉取节假日并缓存，仅生成预览，不写入企业日历
    async function fetchOnline(refresh) {
      if (!canEdit.value) return;
      const y = Number(onlineYear.value);
      if (!y || y < 2004 || y > 2200) {
        ElementPlus.ElMessage.warning('请填写 2004～2200 之间的年份'); return;
      }
      onlineLoading.value = true;
      onlineError.value = '';
      try {
        const data = await http.post('/api/calendar/online', {
          year: y, provider: onlineProvider.value, refresh: !!refresh,
        });
        onlinePreview.value = data;
        const warnings = data.warnings || [];
        if (warnings.length) ElementPlus.ElMessage.warning(warnings.join('；'));
        else ElementPlus.ElMessage.success(refresh ? '已重新获取在线节假日' : '已获取在线节假日，请核对后导入');
      } catch (e) {
        onlinePreview.value = null;
        onlineError.value = e.message || '在线获取失败';
        ElementPlus.ElMessage.error(onlineError.value);
      } finally {
        onlineLoading.value = false;
      }
    }

    function onOnlineProviderChange() {
      onlinePreview.value = null;
      onlineError.value = '';
    }

    function onOnlineYearChange() {
      if (onlinePreview.value && onlinePreview.value.year !== Number(onlineYear.value)) {
        onlinePreview.value = null;
        onlineError.value = '';
      }
    }

    function onImportTabChange(name) {
      if (name === 'online') {
        // 在线获取默认保留企业自定义日期，避免误覆盖
        importOverwrite.value = false;
        if (onlinePreview.value && onlinePreview.value.year !== Number(onlineYear.value)) {
          onlinePreview.value = null;
          onlineError.value = '';
        }
      }
    }

    // 把 el-date-picker 的日期区间展开为逐日数组
    function expandRange(range) {
      if (!Array.isArray(range) || range.length !== 2 || !range[0] || !range[1]) return [];
      const fmt = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
        + '-' + String(d.getDate()).padStart(2, '0');
      const s = new Date(range[0] + 'T00:00:00');
      const e = new Date(range[1] + 'T00:00:00');
      if (isNaN(s.getTime()) || isNaN(e.getTime()) || s > e) return [];
      const out = [];
      const d = new Date(s);
      while (d <= e && out.length < 400) {
        out.push(fmt(d));
        d.setDate(d.getDate() + 1);
      }
      return out;
    }

    function addHoliday() {
      importHolidays.value.push({ name: '', range: [], makeupDates: [] });
    }

    function removeHoliday(idx) {
      importHolidays.value.splice(idx, 1);
    }

    async function submitImport() {
      if (!canEdit.value) return;
      let payload;
      let target;
      if (importMode.value === 'builtin') {
        if (!importYears.value.length) {
          ElementPlus.ElMessage.warning('请选择要导入的年份'); return;
        }
        payload = { mode: 'builtin', years: importYears.value, overwrite: importOverwrite.value };
        target = Number(importYears.value[0]);
      } else if (importMode.value === 'online') {
        const y = Number(onlineYear.value);
        if (!y || y < 2004 || y > 2200) {
          ElementPlus.ElMessage.warning('请填写 2004～2200 之间的年份'); return;
        }
        if (!onlinePreview.value || onlinePreview.value.year !== y || !(onlinePreview.value.holidays || []).length) {
          ElementPlus.ElMessage.warning('请先按所选年份获取节假日并完成预览'); return;
        }
        payload = {
          mode: 'online', year: y,
          holidays: onlinePreview.value.holidays,
          overwrite: importOverwrite.value,
        };
        target = y;
      } else {
        const y = Number(importYear.value);
        if (!y || y < 1949 || y > 2200) {
          ElementPlus.ElMessage.warning('请填写有效的导入年份'); return;
        }
        const holidays = importHolidays.value
          .map((h) => ({
            name: (h.name || '').trim(),
            dates: expandRange(h.range),
            makeups: (h.makeupDates || []).slice(),
          }))
          .filter((h) => h.name || h.dates.length || h.makeups.length);
        if (!holidays.length) {
          ElementPlus.ElMessage.warning('请至少录入一个假期（名称或放假日期）'); return;
        }
        payload = { mode: 'custom', year: y, holidays, overwrite: importOverwrite.value };
        target = y;
      }
      importing.value = true;
      try {
        const r = await http.post('/api/calendar/import', payload);
        importVisible.value = false;
        year.value = target;
        month.value = 1;
        await load();
        const s = r || {};
        ElementPlus.ElMessage.success(
          `导入完成：新增 ${s.inserted || 0} 天、更新 ${s.updated || 0} 天`
          + (s.skipped ? `，保留 ${s.skipped} 天自定义设置` : ''));
      } catch (e) {
        ElementPlus.ElMessage.error(e.message || '导入失败');
      } finally {
        importing.value = false;
      }
    }

    onMounted(load);

    return {
      loading, saving, year, month, days, canEdit, monthLabel, stats, weeks,
      dayTypes: DAY_TYPES, weekLabels: WEEK_LABELS,
      importVisible, importing, importMode, builtinYears, importYears, selectedBuiltinYears,
      importYear, importHolidays, importOverwrite,
      onlineYear, onlineProviders, onlineProvider, onlineLoading, onlinePreview, onlineError,
      tagType, load, changeType, toggleRequired, shiftMonth, resetYear,
      openImport, fetchOnline, onOnlineProviderChange, onOnlineYearChange,
      onImportTabChange, addHoliday, removeHoliday, submitImport,
    };
  },
  template: `
  <el-card class="page-card" shadow="never" v-loading="loading">
    <template #header>
      <div class="card-header">
        <span>工作日历</span>
        <div>
          <el-button type="primary" :disabled="!canEdit" @click="openImport">导入国家安排</el-button>
          <el-button :disabled="!canEdit" :loading="saving" @click="resetYear">恢复{{ year }}年国家默认</el-button>
        </div>
      </div>
    </template>
    <el-alert type="info" :closable="false" show-icon style="margin-bottom:16px"
      title="工作日与调休上班日必须登记工时；周末、法定节假日、调休休息可不填。调休休息当天记 0 小时，加班工时应登记在实际出勤日。系统初始载入国务院发布的国家安排，企业可按自身需要逐日修改。" />

    <div class="cal-toolbar">
      <el-button-group>
        <el-button @click="shiftMonth(-1)">上一月</el-button>
        <el-button @click="shiftMonth(1)">下一月</el-button>
      </el-button-group>
      <el-date-picker :editable="true" v-model="year" type="year" value-format="number" placeholder="输入年份，如 2026"
                      style="width:110px;margin-left:10px" @change="load" />
      <el-select v-model="month" style="width:100px;margin-left:6px" @change="load">
        <el-option v-for="m in 12" :key="m" :label="m + ' 月'" :value="m" />
      </el-select>
      <span style="margin-left:14px;font-weight:600;font-size:16px">{{ monthLabel }}</span>
      <span style="margin-left:auto;color:#475569">
        本月应填 <b style="color:#2E6BE6">{{ stats.required }}</b> 天
        （工作日 {{ stats['工作日'] }} · 调休上班 {{ stats['调休上班'] }} · 节假日 {{ stats['法定节假日'] }} · 周末 {{ stats['周末'] }} · 调休休息 {{ stats['调休休息'] }}）
      </span>
    </div>

    <el-table :data="weeks" border class="cal-table">
      <el-table-column v-for="(w, idx) in weekLabels" :key="idx" :label="'周' + w">
        <template #default="{ row }">
          <div v-if="row[idx]" class="cal-cell" :class="{'cal-off': !row[idx].required, 'cal-custom': row[idx].source==='custom'}">
            <div class="cal-date">
              <span>{{ Number(row[idx].calDate.slice(8)) }}</span>
              <el-tag v-if="row[idx].required" type="success" size="small" effect="plain">应填</el-tag>
            </div>
            <div class="cal-type">
              <el-select :model-value="row[idx].dayType" size="small" :disabled="!canEdit"
                         @change="(v) => changeType(row[idx], v)">
                <el-option v-for="t in dayTypes" :key="t.value" :label="t.label" :value="t.value" />
              </el-select>
            </div>
            <div class="cal-name">{{ row[idx].holidayName || '' }}</div>
            <div class="cal-foot">
              <el-tag :type="tagType(row[idx].dayType)" size="small" effect="light">{{ row[idx].dayType }}</el-tag>
              <el-button link size="small" :disabled="!canEdit" @click="toggleRequired(row[idx])">
                {{ row[idx].required ? '免填' : '设为应填' }}
              </el-button>
            </div>
            <div v-if="row[idx].source==='custom'" class="cal-badge">已自定义</div>
          </div>
          <div v-else class="cal-cell cal-empty"></div>
        </template>
      </el-table-column>
    </el-table>
    <div class="cal-legend">
      <span><i class="legend-dot legend-required"></i> 工作日/调休上班 = 必须登记工时</span>
      <span><i class="legend-dot legend-off"></i> 周末/法定节假日/调休休息 = 可不填</span>
      <span><i class="legend-dot legend-custom"></i> 企业自定义（覆盖国家默认）</span>
    </div>

    <el-dialog v-model="importVisible" title="导入国家安排" width="780px" :close-on-click-modal="false">
      <el-alert type="info" :closable="false" show-icon style="margin-bottom:14px"
        title="导入后，工作日与调休上班日将作为工时必填依据；周末、法定节假日、调休休息可不填。" />
      <el-tabs v-model="importMode" @tab-change="onImportTabChange">
        <el-tab-pane label="内置安排一键导入" name="builtin">
          <div style="padding:4px 0">
            <div class="imp-label">选择年份（系统已内置国务院发布的安排）</div>
            <el-select v-model="importYears" multiple collapse-tags collapse-tags-tooltip
                       placeholder="请选择年份" style="width:100%">
              <el-option v-for="y in builtinYears" :key="y.year" :value="y.year"
                         :label="y.year + ' 年（' + y.holidayCount + ' 个假期）'" />
            </el-select>
            <div v-if="selectedBuiltinYears.length" class="imp-preview">
              <div v-for="y in selectedBuiltinYears" :key="y.year" style="margin-bottom:6px">
                <b>{{ y.year }} 年：</b>
                <el-tag v-for="(h, i) in y.holidays" :key="i" size="small" effect="plain" style="margin-right:5px">
                  {{ h.name }} {{ h.days }}天{{ h.makeups ? ' · 调休' + h.makeups + '天' : '' }}
                </el-tag>
              </div>
            </div>
            <div class="imp-hint">内置年份随系统更新。若需导入系统尚未内置的年份，请使用「在线获取」或「自行录入」。</div>
          </div>
        </el-tab-pane>
        <el-tab-pane label="在线获取（推荐）" name="online">
          <div style="padding:4px 0">
            <div class="imp-row">
              <span class="imp-label">获取年份：</span>
              <el-input-number v-model="onlineYear" :min="2004" :max="2200" controls-position="right"
                               @change="onOnlineYearChange" />
              <el-select v-model="onlineProvider" style="width:240px;margin-left:6px"
                         placeholder="选择数据源" @change="onOnlineProviderChange">
                <el-option v-for="p in onlineProviders" :key="p.id" :label="p.name" :value="p.id" />
              </el-select>
              <el-button type="primary" :loading="onlineLoading" @click="fetchOnline(false)">获取节假日</el-button>
              <el-button :loading="onlineLoading" @click="fetchOnline(true)">重新获取</el-button>
            </div>
            <div class="imp-hint" style="margin-top:6px">
              可切换多个数据源；若某个网站获取失败，请选择其他接口重试。由服务端获取并缓存，仅生成预览，不会自动写入企业日历。
            </div>
            <el-alert v-if="onlineError" type="error" :closable="false" show-icon
                      :title="onlineError" style="margin-top:10px" />
            <div v-if="onlinePreview" class="imp-preview" style="margin-top:10px">
              <div class="imp-row">
                <el-tag type="success" effect="plain">{{ onlinePreview.year }} 年</el-tag>
                <span>放假 {{ onlinePreview.totalHolidayDays }} 天 · 调休上班 {{ onlinePreview.totalMakeupDays }} 天</span>
                <span>来源：{{ onlinePreview.provider }} · {{ onlinePreview.fetchedAt }}
                  （{{ onlinePreview.cacheHit ? '本地缓存' : '在线获取' }}）</span>
              </div>
              <el-alert v-if="(onlinePreview.warnings || []).length" type="warning" :closable="false"
                        :title="(onlinePreview.warnings || []).join('；')" style="margin-top:8px" />
              <el-table :data="onlinePreview.holidays || []" border size="small" style="margin-top:8px">
                <el-table-column prop="name" label="假期" width="110" />
                <el-table-column label="放假日" min-width="250" show-overflow-tooltip>
                  <template #default="{ row }">{{ (row.dates || []).join('、') }}</template>
                </el-table-column>
                <el-table-column prop="holidayCount" label="放假天数" width="90" align="center" />
                <el-table-column label="调休上班日" min-width="160" show-overflow-tooltip>
                  <template #default="{ row }">{{ (row.makeups || []).join('、') || '—' }}</template>
                </el-table-column>
                <el-table-column prop="makeupCount" label="补班天数" width="90" align="center" />
              </el-table>
              <div class="imp-hint" style="margin-top:8px">
                最终以国务院办公厅发布的节假日安排为准；请核对后再导入，导入后仍可在日历中逐日调整。
                <a v-if="onlinePreview.officialUrl" :href="onlinePreview.officialUrl" target="_blank"
                   rel="noopener" style="color:#2E6BE6;margin-left:8px">查看官方通知</a>
              </div>
            </div>
            <div v-else class="imp-hint" style="margin-top:14px">请选择年份后点击「获取节假日」。</div>
          </div>
        </el-tab-pane>
        <el-tab-pane label="自行录入任意年份" name="custom">
          <div style="padding:4px 0">
            <div class="imp-row">
              <span class="imp-label">导入年份：</span>
              <el-input-number v-model="importYear" :min="1949" :max="2200" controls-position="right" />
              <span class="imp-hint">未列出的周一至周五按工作日、周六日按周末自动处理。</span>
            </div>
            <div class="imp-label" style="margin-top:12px;margin-bottom:6px">假期安排：</div>
            <div v-for="(h, idx) in importHolidays" :key="idx" class="imp-holiday">
              <el-input v-model="h.name" placeholder="假期名称，如 元旦 / 春节" style="width:170px" />
              <el-date-picker :editable="true" v-model="h.range" type="daterange" value-format="YYYY-MM-DD"
                              start-placeholder="开始 如 2026-01-01" end-placeholder="结束 如 2026-01-31" style="width:270px" />
              <el-date-picker :editable="true" v-model="h.makeupDates" type="dates" value-format="YYYY-MM-DD" multiple
                              placeholder="可输入多个，如 2026-01-04" style="width:230px" />
              <el-button link type="danger" @click="removeHoliday(idx)">删除</el-button>
            </div>
            <el-button size="small" @click="addHoliday">+ 添加一个假期</el-button>
            <div class="imp-hint">放假日区间按天自动展开为法定节假日（免填）；调休上班日设为必填。</div>
          </div>
        </el-tab-pane>
      </el-tabs>
      <div class="imp-strategy">
        <span class="imp-label">已有日历如何处理：</span>
        <el-select v-model="importOverwrite" style="width:340px">
          <el-option :value="true" label="覆盖该年全部日期（含企业自定义）" />
          <el-option :value="false" label="保留企业自定义日期，仅更新其余" />
        </el-select>
      </div>
      <template #footer>
        <el-button @click="importVisible = false">取消</el-button>
        <el-button type="primary" :loading="importing" @click="submitImport">确认导入</el-button>
      </template>
    </el-dialog>
  </el-card>
  `,
};

export default CalendarPage;
