'use strict';

/**
 * 板块窗口渲染层。
 *
 * 数据全部来自主进程的板块引擎（window.nrDesktop.sectorList / onSector）。
 * 这里只做显示，不做任何抓取，也不做任何「兜底」：
 * 缺值一律显示「—」，绝不用 0 / 占位假数据填满界面。
 *
 * 「全部」视图：并发取 industry / concept / style / area 四个榜（各自 limit 5000，
 * limit=0 在主进程会被切成空数组），合并成一张表；支持搜索、排序、涨跌筛选与统计条，
 * 962 行用定高虚拟滚动（DOM 只保留可视区附近的行），避免一次性塞满 DOM。
 */

const PINYIN_INITIALS = {
  "一":"y", "万":"w", "三":"s", "上":"s", "下":"x", "不":"b",
  "与":"y", "专":"z", "世":"s", "丙":"b", "业":"y", "东":"d",
  "两":"l", "个":"g", "中":"z", "临":"l", "为":"w", "主":"z",
  "举":"j", "之":"z", "乌":"w", "乘":"c", "乙":"y", "乡":"x",
  "书":"s", "乳":"r", "二":"e", "云":"y", "互":"h", "亚":"y",
  "交":"j", "产":"c", "享":"x", "京":"j", "亭":"t", "人":"r",
  "今":"j", "仓":"c", "他":"t", "付":"f", "代":"d", "仪":"y",
  "件":"j", "价":"j", "份":"f", "仿":"f", "企":"q", "伏":"f",
  "休":"x", "伙":"h", "会":"h", "伟":"w", "传":"c", "伦":"l",
  "估":"g", "伴":"b", "低":"d", "体":"t", "作":"z", "供":"g",
  "俄":"e", "保":"b", "信":"x", "修":"x", "债":"z", "值":"z",
  "做":"z", "停":"t", "健":"j", "储":"c", "像":"x", "元":"y",
  "充":"c", "先":"x", "光":"g", "免":"m", "入":"r", "全":"q",
  "公":"g", "共":"g", "关":"g", "兴":"x", "兵":"b", "其":"q",
  "具":"j", "兹":"z", "养":"y", "兽":"s", "冀":"j", "内":"n",
  "再":"z", "军":"j", "农":"n", "冠":"g", "冰":"b", "冲":"c",
  "冶":"y", "冷":"l", "净":"j", "准":"z", "减":"j", "凝":"n",
  "出":"c", "刀":"d", "分":"f", "刚":"g", "创":"c", "利":"l",
  "别":"b", "制":"z", "刷":"s", "券":"q", "刻":"k", "剂":"j",
  "剧":"j", "力":"l", "办":"b", "加":"j", "务":"w", "动":"d",
  "助":"z", "励":"l", "势":"s", "勒":"l", "包":"b", "化":"h",
  "北":"b", "区":"q", "医":"y", "千":"q", "升":"s", "半":"b",
  "华":"h", "协":"x", "单":"d", "南":"n", "博":"b", "卡":"k",
  "卫":"w", "印":"y", "卷":"j", "厂":"c", "压":"y", "原":"y",
  "厨":"c", "去":"q", "参":"c", "及":"j", "双":"s", "反":"f",
  "发":"f", "取":"q", "受":"s", "变":"b", "口":"k", "古":"g",
  "可":"k", "台":"t", "合":"h", "吉":"j", "同":"t", "名":"m",
  "后":"h", "含":"h", "吸":"x", "告":"g", "周":"z", "味":"w",
  "呼":"h", "和":"h", "咨":"z", "品":"p", "售":"s", "商":"s",
  "啤":"p", "器":"q", "噪":"z", "四":"s", "回":"h", "因":"y",
  "团":"t", "园":"y", "固":"g", "国":"g", "土":"t", "在":"z",
  "地":"d", "圳":"z", "场":"c", "圾":"j", "块":"k", "垃":"l",
  "型":"x", "垦":"k", "城":"c", "培":"p", "基":"j", "堆":"d",
  "塑":"s", "塔":"t", "境":"j", "增":"z", "墨":"m", "壤":"r",
  "士":"s", "壳":"k", "处":"c", "备":"b", "复":"f", "夏":"x",
  "外":"w", "多":"d", "大":"d", "天":"t", "太":"t", "央":"y",
  "头":"t", "奇":"q", "奥":"a", "妆":"z", "娱":"y", "媒":"m",
  "子":"z", "字":"z", "存":"c", "季":"j", "学":"x", "孪":"l",
  "宁":"n", "宇":"y", "安":"a", "宙":"z", "定":"d", "宝":"b",
  "实":"s", "宠":"c", "家":"j", "容":"r", "宽":"k", "富":"f",
  "导":"d", "寿":"s", "封":"f", "射":"s", "小":"x", "尔":"e",
  "尼":"n", "尾":"w", "层":"c", "居":"j", "屋":"w", "屏":"p",
  "属":"s", "山":"s", "岩":"y", "川":"c", "州":"z", "工":"g",
  "巴":"b", "币":"b", "市":"s", "布":"b", "希":"x", "帕":"p",
  "带":"d", "帽":"m", "幅":"f", "干":"g", "平":"p", "并":"b",
  "幽":"y", "广":"g", "庆":"q", "序":"x", "应":"y", "底":"d",
  "店":"d", "府":"f", "废":"f", "度":"d", "座":"z", "庭":"t",
  "康":"k", "建":"j", "开":"k", "式":"s", "强":"q", "归":"g",
  "形":"x", "彩":"c", "影":"y", "征":"z", "微":"w", "德":"d",
  "徽":"h", "心":"x", "快":"k", "念":"n", "态":"t", "思":"s",
  "急":"j", "性":"x", "恒":"h", "息":"x", "悬":"x", "感":"g",
  "慧":"h", "戏":"x", "成":"c", "战":"z", "戴":"d", "户":"h",
  "房":"f", "所":"s", "手":"s", "打":"d", "托":"t", "执":"z",
  "技":"j", "投":"t", "抖":"d", "抗":"k", "护":"h", "报":"b",
  "抽":"c", "拆":"c", "拉":"l", "拟":"n", "拼":"p", "持":"c",
  "指":"z", "挖":"w", "振":"z", "换":"h", "据":"j", "掌":"z",
  "掘":"j", "接":"j", "控":"k", "提":"t", "摄":"s", "摊":"t",
  "摘":"z", "摩":"m", "摸":"m", "播":"b", "操":"c", "支":"z",
  "收":"s", "改":"g", "政":"z", "教":"j", "散":"s", "敦":"d",
  "数":"s", "整":"z", "文":"w", "斗":"d", "料":"l", "断":"d",
  "斯":"s", "新":"x", "方":"f", "旅":"l", "无":"w", "日":"r",
  "旧":"j", "时":"s", "昇":"s", "明":"m", "易":"y", "星":"x",
  "昨":"z", "显":"x", "普":"p", "景":"j", "晶":"j", "智":"z",
  "有":"y", "服":"f", "期":"q", "术":"s", "机":"j", "权":"q",
  "杆":"g", "材":"c", "村":"c", "条":"t", "来":"l", "杭":"h",
  "杯":"b", "板":"b", "极":"j", "构":"g", "析":"x", "林":"l",
  "果":"g", "染":"r", "柔":"r", "柴":"c", "标":"b", "树":"s",
  "校":"x", "样":"y", "核":"h", "桩":"z", "梦":"m", "梯":"t",
  "械":"x", "检":"j", "棉":"m", "植":"z", "概":"g", "模":"m",
  "横":"h", "橡":"x", "次":"c", "欧":"o", "款":"k", "歌":"g",
  "殖":"z", "毂":"g", "母":"m", "毒":"d", "比":"b", "毫":"h",
  "民":"m", "气":"q", "氟":"f", "氢":"q", "氦":"h", "氧":"y",
  "氮":"d", "氯":"l", "水":"s", "永":"y", "汇":"h", "江":"j",
  "池":"c", "污":"w", "汽":"q", "沪":"h", "河":"h", "油":"y",
  "治":"z", "法":"f", "波":"b", "泥":"n", "泵":"b", "津":"j",
  "流":"l", "测":"c", "济":"j", "浙":"z", "浮":"f", "海":"h",
  "消":"x", "涉":"s", "涨":"z", "液":"y", "深":"s", "清":"q",
  "渔":"y", "港":"g", "游":"y", "湖":"h", "湾":"w", "源":"y",
  "溯":"s", "溶":"r", "漫":"m", "澳":"a", "激":"j", "灯":"d",
  "炎":"y", "炭":"t", "点":"d", "炼":"l", "烟":"y", "热":"r",
  "烯":"x", "烷":"w", "焦":"j", "然":"r", "煌":"h", "煤":"m",
  "照":"z", "熊":"x", "熔":"r", "燃":"r", "爆":"b", "爱":"a",
  "片":"p", "版":"b", "牌":"p", "牙":"y", "物":"w", "特":"t",
  "独":"d", "猪":"z", "猴":"h", "玉":"y", "玩":"w", "环":"h",
  "现":"x", "玻":"b", "球":"q", "理":"l", "琴":"q", "琼":"q",
  "璃":"l", "瓷":"c", "甘":"g", "甜":"t", "生":"s", "用":"y",
  "甲":"j", "电":"d", "界":"j", "疆":"j", "疗":"l", "疫":"y",
  "病":"b", "痘":"d", "瘤":"l", "癌":"a", "白":"b", "百":"b",
  "的":"d", "益":"y", "盐":"y", "监":"j", "盒":"h", "盔":"k",
  "盘":"p", "盟":"m", "盲":"m", "直":"z", "相":"x", "盾":"d",
  "真":"z", "眼":"y", "矢":"s", "知":"z", "短":"d", "石":"s",
  "矿":"k", "码":"m", "破":"p", "础":"c", "硅":"g", "硬":"y",
  "确":"q", "碳":"t", "磁":"c", "磷":"l", "社":"s", "神":"s",
  "票":"p", "福":"f", "离":"l", "禽":"q", "私":"s", "种":"z",
  "科":"k", "秘":"m", "租":"z", "移":"y", "稀":"x", "程":"c",
  "税":"s", "稳":"w", "空":"k", "穿":"c", "突":"t", "站":"z",
  "竞":"j", "端":"d", "第":"d", "筑":"z", "筹":"c", "签":"q",
  "箔":"b", "算":"s", "管":"g", "箱":"x", "篮":"l", "米":"m",
  "类":"l", "粉":"f", "粒":"l", "粘":"z", "粤":"y", "粮":"l",
  "精":"j", "糖":"t", "系":"x", "素":"s", "红":"h", "纤":"x",
  "约":"y", "级":"j", "纳":"n", "纸":"z", "纹":"w", "纺":"f",
  "线":"x", "组":"z", "细":"x", "织":"z", "经":"j", "结":"j",
  "络":"l", "统":"t", "绩":"j", "维":"w", "绵":"m", "综":"z",
  "绿":"l", "缆":"l", "编":"b", "缘":"y", "缩":"s", "缺":"q",
  "网":"w", "罗":"l", "罩":"z", "美":"m", "耀":"y", "老":"l",
  "耗":"h", "耳":"e", "职":"z", "联":"l", "聚":"j", "肃":"s",
  "肉":"r", "肝":"g", "股":"g", "肥":"f", "肪":"f", "育":"y",
  "肿":"z", "胆":"d", "胎":"t", "胞":"b", "胶":"j", "能":"n",
  "脂":"z", "脑":"n", "脸":"l", "腾":"t", "膜":"m", "膦":"l",
  "自":"z", "致":"z", "航":"h", "般":"b", "舱":"c", "船":"c",
  "色":"s", "艺":"y", "节":"j", "芬":"f", "芯":"x", "花":"h",
  "苏":"s", "苗":"m", "英":"y", "苹":"p", "茅":"m", "茨":"c",
  "草":"c", "荡":"d", "荣":"r", "药":"y", "菌":"j", "菜":"c",
  "萄":"t", "营":"y", "葡":"p", "蒙":"m", "蒿":"h", "蓄":"x",
  "蓝":"l", "蔚":"w", "藏":"z", "藤":"t", "虚":"x", "虹":"h",
  "蚁":"y", "蚂":"m", "蚊":"w", "蜜":"m", "融":"r", "螺":"l",
  "血":"x", "行":"h", "表":"b", "被":"b", "装":"z", "裸":"l",
  "西":"x", "要":"y", "覆":"f", "视":"s", "览":"l", "觉":"j",
  "角":"j", "解":"j", "触":"c", "誉":"y", "计":"j", "让":"r",
  "讯":"x", "设":"s", "证":"z", "评":"p", "识":"s", "诊":"z",
  "词":"c", "话":"h", "询":"x", "语":"y", "调":"t", "谱":"p",
  "谷":"g", "豆":"d", "财":"c", "货":"h", "质":"z", "贬":"b",
  "购":"g", "贵":"g", "贷":"d", "贸":"m", "费":"f", "赁":"l",
  "资":"z", "赫":"h", "超":"c", "足":"z", "跨":"k", "路":"l",
  "身":"s", "车":"c", "轨":"g", "转":"z", "轮":"l", "软":"r",
  "辅":"f", "辐":"f", "输":"s", "边":"b", "辽":"l", "达":"d",
  "运":"y", "进":"j", "远":"y", "连":"l", "迪":"d", "退":"t",
  "送":"s", "选":"x", "透":"t", "递":"d", "通":"t", "速":"s",
  "造":"z", "道":"d", "部":"b", "配":"p", "酒":"j", "酵":"j",
  "酸":"s", "醇":"c", "醋":"c", "采":"c", "里":"l", "重":"z",
  "量":"l", "金":"j", "鑫":"x", "钍":"t", "钒":"f", "钙":"g",
  "钛":"t", "钠":"n", "钢":"g", "钨":"w", "钴":"g", "钻":"z",
  "钼":"m", "铁":"t", "铅":"q", "铋":"b", "铜":"t", "铝":"l",
  "铟":"y", "银":"y", "铸":"z", "链":"l", "销":"x", "锁":"s",
  "锂":"l", "锆":"g", "锌":"x", "锑":"t", "锗":"z", "锡":"x",
  "锰":"m", "镁":"m", "镇":"z", "镍":"n", "镓":"j", "镜":"j",
  "长":"z", "门":"m", "闪":"s", "闲":"x", "间":"j", "防":"f",
  "阳":"y", "阿":"a", "际":"j", "降":"j", "陕":"s", "院":"y",
  "险":"x", "陶":"t", "随":"s", "雄":"x", "雅":"y", "集":"j",
  "雪":"x", "零":"l", "雷":"l", "露":"l", "青":"q", "静":"j",
  "非":"f", "面":"m", "革":"g", "靶":"b", "音":"y", "页":"y",
  "顺":"s", "预":"y", "频":"p", "颗":"k", "题":"t", "风":"f",
  "飞":"f", "食":"s", "餐":"c", "饮":"y", "饰":"s", "饲":"s",
  "首":"s", "马":"m", "驱":"q", "驶":"s", "驾":"j", "骨":"g",
  "高":"g", "鲁":"l", "鲲":"k", "鸡":"j", "鸿":"h", "鹏":"p",
  "麒":"q", "麟":"l", "麻":"m", "黄":"h", "黎":"l", "黑":"h",
  "默":"m", "鼻":"b", "龙":"l",
};

/** 多音字按整词读音（如 银行 hang / 重庆 qing），用整名覆盖表兜住。 */
const PINYIN_NAME_OVERRIDES = {
  "大央企重组":"dyqcz", "并购重组":"bgcz", "机器人执行器概念":"jqrzxqgn",
  "重庆":"cq", "长寿药NMN":"csynmn", "飞行汽车(eVTOL)":"fxqcevtol",
};

const ALL_KIND = 'all';
const KINDS = ['industry', 'concept', 'style', 'area'];
const KIND_TITLE = { industry: '行业', concept: '概念', style: '风格', area: '地区' };
/** 全部视图一次要拿全量：主进程 list() 会 slice(0, limit)，limit 必须给足。 */
const ALL_LIMIT = 5000;
const NORMAL_LIMIT = 200;
/** 虚拟滚动定高（与 styles.css 中 #sectorAllTable tbody td 的 height 一致）。 */
const ROW_H = 24;
const OVERSCAN = 8;

(function () {
  const tabsEl = document.getElementById('sectorTabs');
  const metaEl = document.getElementById('sectorMeta');
  const rowsEl = document.getElementById('sectorRows');
  const stateEl = document.getElementById('sectorState');
  const refreshBtn = document.getElementById('sectorRefresh');

  const tableEl = document.getElementById('sectorTable');
  const allTableEl = document.getElementById('sectorAllTable');
  const allRowsEl = document.getElementById('sectorAllRows');
  const bodyEl = document.getElementById('sectorBody');
  const toolsEl = document.getElementById('sectorTools');
  const searchEl = document.getElementById('sectorSearch');
  const sortEl = document.getElementById('sectorSort');
  const sortDirBtn = document.getElementById('sectorSortDir');
  const dirFilterEl = document.getElementById('sectorDirFilter');
  const statsEl = document.getElementById('sectorStats');
  const kindCountsEl = document.getElementById('sectorKindCounts');
  const staleEl = document.getElementById('sectorStale');

  let busy = false;
  let activeKind = 'industry';
  let lastPayload = null;

  // 全部视图的状态
  let allRows = []; // 合并后的原始行（含 _py 拼音首字母）
  let viewRows = []; // 过滤 + 排序后的当前视图
  let allMeta = null; // 最近一次 fetch 带回来的 payload（meta 用）
  let allParts = []; // 各 kind 数量文案
  let allErrors = [];
  let sortKey = 'changePct';
  let sortDir = 'desc';
  let dirFilter = 'all'; // all | up | down
  let query = '';
  let allSeq = 0; // 并发/推送竞态保护
  let sliceQueued = false;

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function pad2(n) {
    return n < 10 ? `0${n}` : String(n);
  }

  /** 时间戳 → HH:mm（跨天 MM-DD HH:mm）。缺失 → 「—」。 */
  function fmtTime(at) {
    if (!Number.isFinite(at) || at <= 0) return '—';
    const d = new Date(at);
    const now = new Date();
    const today = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
    const day = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    return day === today ? hm : `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`;
  }

  /** 缺失一律「—」。 */
  function fmtPct(v) {
    return Number.isFinite(v) ? `${Number(v).toFixed(2)}%` : '—';
  }

  /** 金额：绝对值 ≥1 亿用「亿」，否则用「万」。缺失 → 「—」。 */
  function fmtMoney(v) {
    if (!Number.isFinite(v)) return '—';
    const sign = v > 0 ? '+' : v < 0 ? '' : '';
    const abs = Math.abs(v);
    if (abs >= 1e8) return `${sign}${(v / 1e8).toFixed(2)}亿`;
    if (abs >= 1e4) return `${sign}${(v / 1e4).toFixed(0)}万`;
    return `${sign}${v.toFixed(0)}`;
  }

  function fmtInt(v) {
    return Number.isFinite(v) ? String(Math.round(v)) : '—';
  }

  /** 现价：指数类可能有小数，统一两位；缺失 → 「—」。 */
  function fmtPrice(v) {
    return Number.isFinite(v) ? Number(v).toFixed(2) : '—';
  }

  /** 强度 0..1 → 百分比；null → 「—」。 */
  function fmtStrength(v) {
    return Number.isFinite(v) ? `${(v * 100).toFixed(0)}` : '—';
  }

  function clsFor(v) {
    if (!Number.isFinite(v)) return 'flat';
    if (v > 0) return 'up';
    if (v < 0) return 'down';
    return 'flat';
  }

  function fundHint(row) {
    if (row.fundMissing) return '主力净额：本源未覆盖（—）';
    if (row.fundSource === 'tencent-board') return '主力净额：腾讯板块资金流';
    if (row.fundSource === 'ths-member-sum') return '主力净额：成分股聚合（同花顺）';
    return '主力净额：—';
  }

  // ---------------------------------------------------------------------
  // 全部视图：搜索（名称 / 代码 / 拼音首字母）
  // ---------------------------------------------------------------------

  /**
   * 汉字 → 拼音首字母表是离线从当前全量板块名里提取的（见 docs/reports）。
   * 表里没有的生僻字直接跳过，退化成名称 / 代码子串匹配，不会报错。
   */
  function pyInitials(name) {
    const key = String(name || '');
    // 多音字按整词读的名字（银行 / 重庆 …）走覆盖表。
    if (Object.prototype.hasOwnProperty.call(PINYIN_NAME_OVERRIDES, key)) {
      return PINYIN_NAME_OVERRIDES[key];
    }
    let out = '';
    for (const ch of key) {
      const ini = PINYIN_INITIALS[ch];
      if (ini) out += ini;
      else if (/[a-z0-9]/i.test(ch)) out += ch.toLowerCase();
    }
    return out;
  }

  function normQuery(value) {
    return String(value || '').normalize('NFKC').toLowerCase();
  }

  function rowMatches(row, q) {
    if (!q) return true;
    if (String(row.name || '').toLowerCase().includes(q)) return true;
    if (String(row.sectorId || '').toLowerCase().includes(q)) return true;
    if (row._py && row._py.includes(q)) return true;
    return false;
  }

  // ---------------------------------------------------------------------
  // Tabs / Meta（两种视图共用）
  // ---------------------------------------------------------------------

  function renderTabs(payload) {
    const tabs = payload && Array.isArray(payload.tabs) ? payload.tabs : [];
    tabsEl.textContent = '';
    for (const tab of tabs) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'sector-tab' + (tab.key === activeKind ? ' active' : '');
      b.textContent = `${tab.title} ${tab.count}`;
      b.title = `${tab.title}：${tab.count} 个板块，${tab.fundMissing || 0} 个无资金流`;
      b.addEventListener('click', () => selectTab(tab.key));
      tabsEl.appendChild(b);
    }
  }

  function selectTab(key) {
    if (key === activeKind) return;
    activeKind = key;
    // 「全部」合并视图默认不开放（用户 2026-11-24 选「只要行业 124」）：
    // 代码保留在 enterAllView/loadAllRows，需要时在 renderTabs 里加回入口即可。
    exitAllView();
  }

  function renderMeta(payload) {
    if (!payload) {
      metaEl.textContent = '';
      staleEl.hidden = true;
      return;
    }
    const bits = [];
    bits.push(`更新时间 ${fmtTime(payload.at)}`);
    bits.push(payload.marketStale ? '休市快照（涨速不参与打分）' : '盘中');
    const fund = payload.fund || {};
    // 资金流是独立快照（约 1 小时一轮），必须把它的时间显式写出来，
    // 否则会被误读成和上方「更新时间」同一时刻的行情。
    bits.push(fund.count ? `个股资金流 ${fund.count} 只（${fmtTime(fund.at)}）` : '个股资金流 未取到');
    const members = payload.members || {};
    bits.push(members.sectors ? `成分股 ${members.sectors} 板块（${members.source}）` : '成分股 未取到');
    if (!payload.tokenOk) bits.push('未配置 A4 token（已降级）');
    metaEl.textContent = bits.join(' · ');
    staleEl.hidden = !payload.marketStale;
  }

  // ---------------------------------------------------------------------
  // 原按 kind 分页视图（保持不变）
  // ---------------------------------------------------------------------

  function renderRow(row) {
    const tr = document.createElement('tr');
    if (row.fundMissing) tr.className = 'is-missing';

    const rank = document.createElement('td');
    rank.className = 'col-rank';
    rank.textContent = fmtInt(row.rank);
    tr.appendChild(rank);

    const name = document.createElement('td');
    name.className = 'col-name';
    const nameText = document.createElement('span');
    nameText.className = 'sector-name';
    nameText.textContent = row.name || '—';
    name.appendChild(nameText);
    if (row.leadingName) {
      const lead = document.createElement('span');
      lead.className = 'sector-lead';
      lead.textContent = `${row.leadingName} ${fmtPct(row.leadingChangePct)}`;
      lead.title = '领涨股';
      name.appendChild(lead);
    }
    tr.appendChild(name);

    const change = document.createElement('td');
    change.className = `num ${clsFor(row.changePct)}`;
    change.textContent = fmtPct(row.changePct);
    tr.appendChild(change);

    const inflow = document.createElement('td');
    inflow.className = `num ${clsFor(row.mainNetInflow)}`;
    inflow.textContent = fmtMoney(row.mainNetInflow);
    inflow.title = fundHint(row);
    tr.appendChild(inflow);

    const amount = document.createElement('td');
    amount.className = 'num';
    amount.textContent = fmtMoney(row.amount);
    tr.appendChild(amount);

    const limit = document.createElement('td');
    limit.className = 'num';
    limit.textContent = fmtInt(row.limitUpCount);
    limit.title = row.limitUpCount == null
      ? '涨停数：成分股资金流覆盖不足（—）'
      : '涨停数：成分股 ∩ 当日涨停（同花顺资金流快照）';
    tr.appendChild(limit);

    const strength = document.createElement('td');
    strength.className = 'num col-strength';
    const bar = document.createElement('div');
    bar.className = 'strength-bar';
    const fill = document.createElement('div');
    fill.className = 'strength-fill';
    if (Number.isFinite(row.strength)) fill.style.width = `${Math.round(row.strength * 100)}%`;
    bar.appendChild(fill);
    strength.appendChild(bar);
    const sText = document.createElement('span');
    sText.className = 'strength-text';
    sText.textContent = fmtStrength(row.strength);
    strength.appendChild(sText);
    strength.title = row.heatMissing && row.heatMissing.length ? `热度缺失维：${row.heatMissing.join('、')}` : '';
    tr.appendChild(strength);

    return tr;
  }

  function render(payload) {
    lastPayload = payload;
    if (!payload || !Array.isArray(payload.tabs)) {
      rowsEl.textContent = '';
      stateEl.textContent = '—';
      return;
    }
    renderTabs(payload);
    renderMeta(payload);

    const tab = payload.tabs.find((t) => t.key === activeKind) || payload.tabs[0];
    rowsEl.textContent = '';
    if (!tab) {
      stateEl.textContent = '暂无板块数据';
      return;
    }
    if (!tab.rows.length) {
      stateEl.textContent = `${tab.title}榜暂无数据`;
      return;
    }
    // 分类视图也按用户选的字段排序（此前直接用主进程返回顺序，
    // 结果「涨跌幅」列却是按强度排的，与排序下拉框显示的不一致）。
    const sorted = [...tab.rows].sort(cmpRows);
    const frag = document.createDocumentFragment();
    for (const row of sorted) frag.appendChild(renderRow(row));
    rowsEl.appendChild(frag);
    syncToolControls();

    const st = payload.status || {};
    const bits = [`${tab.title} ${tab.rows.length} 个`, `${fmtTime(tab.at)}`];
    if (tab.fundMissing) bits.push(`${tab.fundMissing} 个无资金流`);
    if (tab.memberSum) bits.push(`${tab.memberSum} 个成分股聚合`);
    if (st.pollCount) bits.push(`已轮询 ${st.pollCount} 次`);
    if (st.lastError) bits.push(`最近错误：${st.lastError}`);
    stateEl.textContent = bits.join(' · ');
  }

  function exitAllView() {
    toolsEl.hidden = true;
    allTableEl.hidden = true;
    tableEl.hidden = false;
    render(lastPayload);
    if (!lastPayload) void load(false);
  }

  // ---------------------------------------------------------------------
  // 全部视图
  // ---------------------------------------------------------------------

  function enterAllView() {
    tableEl.hidden = true;
    allTableEl.hidden = false;
    toolsEl.hidden = false;
    renderTabs(lastPayload);
    if (allRows.length) {
      applyAndRender();
    } else {
      // 还没有全量数据：先出空壳 + loading，再并发拉四个 kind。
      renderMeta(allMeta || lastPayload);
      stateEl.textContent = '正在加载全部板块…';
      statsEl.textContent = '';
      kindCountsEl.textContent = '';
      drawSlice([]);
      void loadAllRows(false);
    }
  }

  async function loadAllRows(force) {
    if (busy) return;
    const seq = ++allSeq;
    busy = true;
    refreshBtn.disabled = true;
    stateEl.textContent = force ? '正在刷新全部板块…' : '正在加载全部板块…';
    try {
      // force：走 sector:refresh（poll 单飞），避免四个 kind 同时触发四次轮询。
      if (force) {
        try {
          await window.nrDesktop.sectorRefresh();
        } catch (err) {
          allErrors.push(`强制刷新失败：${(err && err.message) || err}`);
        }
      }
      const results = await Promise.all(
        KINDS.map(async (kind) => {
          try {
            const r = await window.nrDesktop.sectorList({ kind, limit: ALL_LIMIT });
            return r && r.ok ? r : { ok: false, error: new Error((r && r.code) || 'NO_TAB'), payload: r && r.payload };
          } catch (err) {
            return { ok: false, error: err };
          }
        }),
      );
      if (seq !== allSeq) return; // 期间又被触发，丢弃过期结果

      const rows = [];
      const parts = [];
      const errors = [];
      results.forEach((r, i) => {
        const kind = KINDS[i];
        const payload = (r && r.payload) || null;
        if (payload && !allMeta) allMeta = payload;
        if (!r || !r.ok || !r.tab) {
          const msg = (r && r.error && (r.error.message || r.error.code)) || '无数据';
          errors.push(`${KIND_TITLE[kind]}：${msg}`);
          parts.push(`${KIND_TITLE[kind]} 0`);
          return;
        }
        const list = (r.tab.rows || []).map((row) => Object.assign({}, row, { kind, _py: pyInitials(row.name) }));
        rows.push(...list);
        parts.push(`${KIND_TITLE[kind]} ${list.length}`);
      });
      if (!allMeta) allMeta = null;
      allRows = rows;
      allParts = parts;
      allErrors = errors;
      applyAndRender();
    } catch (err) {
      if (seq !== allSeq) return;
      stateEl.textContent = `读取失败：${(err && err.message) || err}`;
      statsEl.textContent = '';
    } finally {
      if (seq === allSeq) {
        busy = false;
        refreshBtn.disabled = false;
      }
    }
  }

  function cmpRows(a, b) {
    const byName = () => String(a.name || '').localeCompare(String(b.name || ''), 'zh');
    if (sortKey === 'name') return sortDir === 'asc' ? byName() : -byName();
    // 缺失值无论升降序都排最后，且不用 0 兜底参与排名。
    const an = Number.isFinite(a[sortKey]);
    const bn = Number.isFinite(b[sortKey]);
    if (!an || !bn) return !an && !bn ? byName() : an ? -1 : 1;
    let c = a[sortKey] - b[sortKey];
    if (c === 0) c = byName();
    return sortDir === 'asc' ? c : -c;
  }

  function computeView() {
    const q = normQuery(query);
    const dir = dirFilter;
    const rows = allRows.filter((row) => {
      if (dir === 'up' && !(Number.isFinite(row.changePct) && row.changePct > 0)) return false;
      if (dir === 'down' && !(Number.isFinite(row.changePct) && row.changePct < 0)) return false;
      return rowMatches(row, q);
    });
    rows.sort(cmpRows);
    viewRows = rows;
  }

  function applyAndRender() {
    computeView();
    renderMeta(allMeta);
    syncToolControls();
    updateStats();
    drawSlice(viewRows);
    renderStateLine();
  }

  function syncToolControls() {
    searchEl.value = query;
    sortEl.value = `${sortKey}:${sortDir}`;
    sortDirBtn.textContent = sortDir === 'desc' ? '↓' : '↑';
    for (const btn of dirFilterEl.querySelectorAll('button')) {
      btn.classList.toggle('active', btn.dataset.v === dirFilter);
    }
  }

  function updateStats() {
    let up = 0;
    let down = 0;
    let flat = 0;
    for (const r of viewRows) {
      if (!Number.isFinite(r.changePct)) flat += 1;
      else if (r.changePct > 0) up += 1;
      else if (r.changePct < 0) down += 1;
      else flat += 1;
    }
    statsEl.innerHTML =
      `<b>${viewRows.length}</b> 个板块 · <span class="up-text">上涨 ${up}</span>` +
      ` / <span class="down-text">下跌 ${down}</span>` +
      (flat ? ` · 平 ${flat}` : '');
    kindCountsEl.textContent =
      allParts.join(' · ') + (allErrors.length ? ` · 缺失：${allErrors.join('；')}` : '');
  }

  function renderStateLine() {
    const st = (allMeta && allMeta.status) || {};
    const bits = [`全部 ${allRows.length} 个`, fmtTime(allMeta && allMeta.at)];
    if (st.pollCount) bits.push(`已轮询 ${st.pollCount} 次`);
    if (st.lastError) bits.push(`最近错误：${st.lastError}`);
    if (allErrors.length) bits.push(`部分缺失：${allErrors.join('；')}`);
    stateEl.textContent = bits.join(' · ');
  }

  function spacerRow(height) {
    if (height <= 0) return document.createTextNode('');
    const tr = document.createElement('tr');
    tr.className = 'vs-space';
    const td = document.createElement('td');
    td.colSpan = 7;
    td.style.height = `${height}px`;
    tr.appendChild(td);
    return tr;
  }

  function renderAllRow(row, index) {
    const tr = document.createElement('tr');
    if (row.fundMissing) tr.className = 'is-missing';

    const rank = document.createElement('td');
    rank.className = 'col-rank';
    rank.textContent = String(index + 1);
    tr.appendChild(rank);

    const name = document.createElement('td');
    name.className = 'col-name';
    const nameText = document.createElement('span');
    nameText.className = 'sector-name';
    nameText.textContent = row.name || '—';
    name.appendChild(nameText);
    if (row.leadingName) {
      const lead = document.createElement('span');
      lead.className = 'sector-lead';
      lead.textContent = `${row.leadingName} ${fmtPct(row.leadingChangePct)}`;
      lead.title = '领涨股';
      name.appendChild(lead);
    }
    name.title = `${row.name || ''}${row.sectorId ? `（${row.sectorId}）` : ''}`;
    tr.appendChild(name);

    const kind = document.createElement('td');
    kind.className = 'col-kind';
    kind.textContent = KIND_TITLE[row.kind] || row.kind || '—';
    tr.appendChild(kind);

    const price = document.createElement('td');
    price.className = 'num';
    price.textContent = fmtPrice(row.price);
    tr.appendChild(price);

    const change = document.createElement('td');
    change.className = `num ${clsFor(row.changePct)}`;
    change.textContent = fmtPct(row.changePct);
    tr.appendChild(change);

    const amount = document.createElement('td');
    amount.className = `num ${Number.isFinite(row.amount) ? '' : 'flat'}`;
    amount.textContent = fmtMoney(row.amount);
    tr.appendChild(amount);

    const inflow = document.createElement('td');
    inflow.className = `num ${clsFor(row.mainNetInflow)}`;
    inflow.textContent = fmtMoney(row.mainNetInflow);
    inflow.title = fundHint(row);
    tr.appendChild(inflow);

    return tr;
  }

  /** 虚拟滚动：只渲染可视区 ± OVERSCAN，前后用等高考占位行撑出滚动高度。 */
  function drawSlice(rows) {
    if (activeKind !== ALL_KIND) return;
    const total = rows.length;
    if (!total) {
      allRowsEl.textContent = '';
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 7;
      td.className = 'empty-hint';
      td.textContent = allRows.length ? '没有匹配的板块' : '暂无板块数据';
      tr.appendChild(td);
      allRowsEl.appendChild(tr);
      return;
    }
    const scrollTop = bodyEl.scrollTop;
    const viewH = bodyEl.clientHeight || 400;
    let start = Math.floor(scrollTop / ROW_H) - OVERSCAN;
    if (start < 0) start = 0;
    let end = Math.ceil((scrollTop + viewH) / ROW_H) + OVERSCAN;
    if (end > total) end = total;
    if (end <= start) end = Math.min(total, start + 1);

    const frag = document.createDocumentFragment();
    frag.appendChild(spacerRow(start * ROW_H));
    for (let i = start; i < end; i += 1) frag.appendChild(renderAllRow(rows[i], i));
    frag.appendChild(spacerRow((total - end) * ROW_H));

    allRowsEl.textContent = '';
    allRowsEl.appendChild(frag);
  }

  function queueSlice() {
    if (sliceQueued) return;
    sliceQueued = true;
    requestAnimationFrame(() => {
      sliceQueued = false;
      if (activeKind === ALL_KIND) drawSlice(viewRows);
    });
  }

  // ---------------------------------------------------------------------
  // 事件与加载
  // ---------------------------------------------------------------------

  async function load(force) {
    if (busy) return;
    busy = true;
    refreshBtn.disabled = true;
    try {
      const res = await window.nrDesktop.sectorList({
        limit: NORMAL_LIMIT,
        kind: activeKind,
        force: !!force,
      });
      render(res && res.payload ? res.payload : res);
    } catch (err) {
      rowsEl.textContent = '';
      stateEl.textContent = `读取失败：${(err && err.message) || err}`;
    } finally {
      busy = false;
      refreshBtn.disabled = false;
    }
  }

  function onSectorPayload(payload) {
    lastPayload = payload;
    if (activeKind === ALL_KIND) {
      // 主进程主动推的 payload 每榜只带 200 行，全量视图要自己再取一次。
      if (!busy) void loadAllRows(false);
    } else {
      render(payload);
    }
  }

  searchEl.addEventListener('input', () => {
    query = searchEl.value;
    computeView();
    updateStats();
    bodyEl.scrollTop = 0;
    drawSlice(viewRows);
  });

  sortEl.addEventListener('change', () => {
    const [key, dir] = sortEl.value.split(':');
    sortKey = key;
    sortDir = dir;
    sortDirBtn.textContent = sortDir === 'desc' ? '↓' : '↑';
    computeView();
    bodyEl.scrollTop = 0;
    drawSlice(viewRows);
  });

  sortDirBtn.addEventListener('click', () => {
    sortDir = sortDir === 'desc' ? 'asc' : 'desc';
    sortEl.value = `${sortKey}:${sortDir}`;
    sortDirBtn.textContent = sortDir === 'desc' ? '↓' : '↑';
    computeView();
    bodyEl.scrollTop = 0;
    drawSlice(viewRows);
  });

  dirFilterEl.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button');
    if (!btn) return;
    dirFilter = btn.dataset.v || 'all';
    computeView();
    updateStats();
    bodyEl.scrollTop = 0;
    drawSlice(viewRows);
    syncToolControls();
  });

  bodyEl.addEventListener('scroll', queueSlice, { passive: true });

  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => queueSlice()).observe(bodyEl);
  }

  refreshBtn.addEventListener('click', () => {
    if (activeKind === ALL_KIND) void loadAllRows(true);
    else void load(true);
  });

  if (window.nrDesktop && typeof window.nrDesktop.onSector === 'function') {
    window.nrDesktop.onSector(onSectorPayload);
  }

  // ---------------------------------------------------------------------
  // 顶层视图：板块 / 题材共用这个窗口（托盘两个入口只切视图，不再开新窗）
  // ---------------------------------------------------------------------
  const viewTabsEl = document.getElementById('viewTabs');
  const sectorViewEl = document.getElementById('sectorView');
  const themeViewEl = document.getElementById('themeView');

  function setView(view) {
    const next = view === 'theme' ? 'theme' : 'sector';
    if (sectorViewEl) sectorViewEl.hidden = next !== 'sector';
    if (themeViewEl) themeViewEl.hidden = next !== 'theme';
    if (viewTabsEl) {
      for (const btn of viewTabsEl.querySelectorAll('.view-tab')) {
        const on = btn.dataset.view === next;
        btn.classList.toggle('active', on);
        btn.setAttribute('aria-selected', on ? 'true' : 'false');
      }
    }
    // 上报给主进程：只有题材视图可见时才做低频补推，板块视图不白算行情。
    if (window.nrDesktop && typeof window.nrDesktop.sectorTab === 'function') {
      window.nrDesktop.sectorTab(next);
    }
  }

  if (viewTabsEl) {
    viewTabsEl.addEventListener('click', (ev) => {
      const btn = ev.target.closest('.view-tab');
      if (btn) setView(btn.dataset.view);
    });
  }

  if (window.nrDesktop && typeof window.nrDesktop.onSectorSwitch === 'function') {
    window.nrDesktop.onSectorSwitch((payload) => setView(payload && payload.view));
  }

  setView('sector');

  load(false);
})();
