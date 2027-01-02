/**
 * @fileoverview 跨 Backend / Frontend / CLI 共用的纯展示阈值、紧凑格式化、第三方配额分池与精确整数缩放规则。
 */

import {
  DEFAULT_PERSONAL_QUOTA_EXCEED_ALERT_ENABLED,
  DEFAULT_PERSONAL_QUOTA_SCOPE,
  DEFAULT_PERSONAL_QUOTA_SHARE_PCT,
  DEFAULT_PERSONAL_QUOTA_SHOW_OTHERS,
  DEFAULT_PERSONAL_QUOTA_WARN_THRESHOLD_PCT,
  DEFAULT_TOKEN_UNIT_MODE,
  METRIC_STAGE_FAMILY_DEFS,
  isPromptCacheAutoCompactActive,
  isPromptCacheAutoCompactGateOpen,
  normalizePersonalQuotaDesktopNotify,
  normalizePersonalQuotaEnabled,
  normalizePersonalQuotaExceedAlertEnabled,
  normalizePersonalQuotaScope,
  normalizePersonalQuotaSharePct,
  normalizePersonalQuotaShowOthers,
  normalizePersonalQuotaWarnThresholdPct,
  normalizePromptCacheAlertEnabled,
  normalizePromptCacheAutoCompactBeforeSec,
  normalizePromptCacheAutoCompactEnabled,
  normalizePromptCacheAutoCompactMinContextPct,
  normalizePromptCacheMinContextPct,
  normalizePromptCacheWarnBeforeSec,
  normalizeTokenUnitMode,
  resolveMetricStageRule,
  resolvePromptCacheTtlSec,
} from './settings-normalization.mjs';

export const THIRD_PARTY_POOL_RE =
  /3p|claude|anthropic|fable|gpt|openai|oss|sonnet|opus|haiku|third[-_\s]?party/i;

/**
 * 匹配 Google 已正式去掉版本号 `"4"` 的 6 个 Gemini 元素代号展示名（`Gemini 4 Neon` 等）。
 * 严格限定 6 个无跨代重名风险的元素代号，不触碰 `Gemini 3.x / 2.5` 等数字版本模型，
 * 替换时完整保留档位后缀（如 `(XHigh)`）和外部渠道后缀（如 ` · <来源>`）。
 */
const LEGACY_GEMINI4_ELEMENT_LABEL_RE =
  /^(Gemini)\s+4\s+(Argon|Carbon|Neon|Hydrogen|Helium|Helix)\b/i;

/**
 * 判断模型展示名是否属于旧版带 `"4"` 的 Gemini 元素系列标签（如 `Gemini 4 Neon`）。
 *
 * @param {unknown} label
 * @returns {boolean}
 */
export function isLegacyGemini4ElementLabel(label = '') {
  return LEGACY_GEMINI4_ELEMENT_LABEL_RE.test(String(label || '').trim());
}

/**
 * 将旧版带 `"4"` 的 Gemini 元素展示名归一化为去 `"4"` 现行官方名（保留档位和外部渠道后缀）。
 * 非元素模型原样返回。
 *
 * @param {unknown} label
 * @returns {string}
 */
export function stripLegacyGemini4ElementVersion(label = '') {
  const s = String(label || '').trim();
  if (!s || !LEGACY_GEMINI4_ELEMENT_LABEL_RE.test(s)) return s;
  return s.replace(LEGACY_GEMINI4_ELEMENT_LABEL_RE, '$1 $2');
}

/**
 * 提取跨后端聚合、配额单模型校准、CLI 报表和前端图表筛选共用的规范模型分组键。
 *
 * @param {unknown} label
 * @returns {string}
 */
export function getCanonicalModelGroupKey(label = '') {
  return stripLegacyGemini4ElementVersion(label);
}

/**
 * 在同一模型分组桶内合并展示名：若新旧名称同桶共存，优先升级为去掉 `"4"` 的官方现行名。
 *
 * @param {unknown} currentLabel
 * @param {unknown} candidateLabel
 * @returns {string}
 */
export function preferCanonicalModelGroupLabel(currentLabel = '', candidateLabel = '') {
  const cur = String(currentLabel || '').trim();
  const cand = String(candidateLabel || '').trim();
  if (!cur) return cand;
  if (!cand) return cur;
  if (isLegacyGemini4ElementLabel(cur) && !isLegacyGemini4ElementLabel(cand)) {
    return cand;
  }
  return cur;
}

/**
 * 判断模型或配额桶文本是否归属第三方模型池（Claude & GPT / OSS / 3P）。
 *
 * @param {unknown} text
 * @returns {boolean}
 */
export function isThirdPartyPoolText(text) {
  return THIRD_PARTY_POOL_RE.test(String(text || ''));
}

function mapStageColorTokenToTier(colorToken) {
  if (colorToken === 'ok') return 'good';
  if (colorToken === 'info') return 'info';
  if (colorToken === 'warn') return 'warn';
  if (colorToken === 'danger') return 'danger';
  if (colorToken === 'accent') return 'accent';
  if (colorToken === 'violet') return 'violet';
  if (colorToken === 'rose') return 'rose';
  if (typeof colorToken === 'string' && colorToken.startsWith('#')) return 'custom';
  return '';
}

/**
 * 统一评估 6 大类指标（`speed` / `ttft` / `cost` / `cache` / `context` / `quota`）的当前阶段与着色语义。
 *
 * @param {'speed'|'ttft'|'cost'|'cache'|'context'|'quota'} family
 * @param {number|null|undefined} rawValue
 * @param {object|null|undefined} [settings]
 * @param {{ promptTokens?: number|null, isRemainingPct?: boolean }} [options]
 * @returns {{ stageIndex: number, tier: string, colorToken: string, customHex: string, toneClass: string }}
 */
export function evaluateMetricStage(family, rawValue, settings = null, options = {}) {
  const def = METRIC_STAGE_FAMILY_DEFS[family];
  const empty = { stageIndex: -1, tier: 'muted', colorToken: 'none', customHex: '', toneClass: 'tone-muted' };
  if (!def) return empty;
  if (rawValue == null || !Number.isFinite(Number(rawValue))) {
    if (family === 'cost') {
      return { stageIndex: -1, tier: '', colorToken: 'none', customHex: '', toneClass: '' };
    }
    return empty;
  }
  let v = Number(rawValue);
  if (family === 'speed' && v <= 0) return empty;
  if (family === 'ttft' && v < 0) return empty;
  if (family === 'cache' && options.promptTokens != null && Number(options.promptTokens) <= 0 && v <= 0) {
    return empty;
  }
  if (family === 'quota' && options.isRemainingPct) {
    v = Math.max(0, Math.min(100, 100 - v));
  }

  const rule = resolveMetricStageRule(family, settings);
  const thresholds = rule.thresholds;
  let stageIndex = rule.colors.length - 1;
  if (def.direction === 'asc') {
    for (let i = 0; i < thresholds.length; i += 1) {
      if (v >= thresholds[i]) {
        stageIndex = i;
        break;
      }
    }
  } else {
    for (let i = 0; i < thresholds.length; i += 1) {
      if (v < thresholds[i]) {
        stageIndex = i;
        break;
      }
    }
  }

  const colorToken = rule.colors[stageIndex] || 'none';
  const customHex = colorToken.startsWith('#') ? colorToken : '';
  const tier = mapStageColorTokenToTier(colorToken);
  const toneClass = tier ? `tone-${tier}` : '';
  return { stageIndex, tier, colorToken, customHex, toneClass };
}

/**
 * 输出速度语义色阶分类（支持用户全局 3/4 档自定义规则，默认 4 档）。
 */
export function classifySpeedTier(tokPerSec, settings = null) {
  return evaluateMetricStage('speed', tokPerSec, settings).tier;
}

/**
 * 缓存命中率语义色阶分类（支持用户全局 3/4 档自定义规则，默认 4 档）。
 */
export function classifyCacheTier(cacheHitPct, promptTokens = null, settings = null) {
  return evaluateMetricStage('cache', cacheHitPct, settings, { promptTokens }).tier;
}

/**
 * 单步/会话费用语义色阶分类（支持用户全局 3/4 档自定义规则，默认 3 档）。
 */
export function classifyStepCostTier(costUsd, settings = null) {
  return evaluateMetricStage('cost', costUsd, settings).tier;
}

/**
 * 首字延迟语义色阶分类（支持用户全局 3/4 档自定义规则，默认 3 档）。
 */
export function classifyTtftTier(ttftSec, settings = null) {
  return evaluateMetricStage('ttft', ttftSec, settings).tier;
}

export const CN_TOKEN_UNITS = Object.freeze({
  'zh-CN': Object.freeze({ tenThousand: '万', hundredMillion: '亿' }),
  'zh-TW': Object.freeze({ tenThousand: '萬', hundredMillion: '億' }),
  'ja-JP': Object.freeze({ tenThousand: '万', hundredMillion: '億' }),
});

/**
 * 按 Token 用量单位模式与当前界面语言解析是否启用万/亿单位及其字符对。
 * 返回 `null` 表示使用国际简写（`k / M / B`）。
 *
 * @param {unknown} [tokenUnitMode='compact']
 * @param {string} [locale='zh-CN']
 * @returns {{ tenThousand: string, hundredMillion: string } | null}
 */
export function resolveTokenUnitProfile(
  tokenUnitMode = DEFAULT_TOKEN_UNIT_MODE,
  locale = 'zh-CN'
) {
  const mode = normalizeTokenUnitMode(tokenUnitMode);
  if (mode === 'compact') return null;
  const loc = String(locale || '').trim();
  if (mode === 'cjk') {
    return CN_TOKEN_UNITS[loc] || CN_TOKEN_UNITS['zh-CN'];
  }
  return CN_TOKEN_UNITS[loc] || null;
}

function formatFixedTrim(value, digits) {
  return value.toFixed(digits).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
}

/**
 * 中文/日文万·亿紧凑格式；阈值取四舍五入后恰好进位的临界点，避免出现 "10000万" / "1000亿"。
 */
function formatCnTokenUnits(num, units, { precise = false } = {}) {
  const n = Number(num || 0);
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 99_995_000) return `${formatFixedTrim(n / 100_000_000, 2)}${units.hundredMillion}`;
  if (n >= 9_995) return `${formatFixedTrim(n / 10_000, precise ? 2 : 1)}${units.tenThousand}`;
  return String(Math.round(n));
}

/**
 * 按指定单位模式格式化 Token 数量（支持紧凑模式与精确模式）。
 *
 * @param {number|string|null|undefined} num
 * @param {{ tokenUnitMode?: string, locale?: string, precise?: boolean }} [options]
 * @returns {string}
 */
export function formatTokensWithUnit(
  num,
  { tokenUnitMode = DEFAULT_TOKEN_UNIT_MODE, locale = 'zh-CN', precise = false } = {}
) {
  const units = resolveTokenUnitProfile(tokenUnitMode, locale);
  if (units) return formatCnTokenUnits(num, units, { precise });
  const n = Number(num || 0);
  if (precise) {
    if (!Number.isFinite(n) || n <= 0) return '0';
    if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
    return String(Math.round(n));
  }
  // 阈值取四舍五入后恰好进位的临界点，避免出现 "1000.0k" / "1000.0M"
  if (n >= 999_950_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 999_950) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function formatCompactTokens(num, options = undefined) {
  if (options && typeof options === 'object') {
    return formatTokensWithUnit(num, { ...options, precise: false });
  }
  const n = Number(num || 0);
  // 阈值取四舍五入后恰好进位的临界点，避免出现 "1000.0k" / "1000.0M"
  if (n >= 999_950_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 999_950) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function formatCompactCapsuleCost(costUsd, { stripCurrency = false } = {}) {
  if (costUsd == null || !Number.isFinite(Number(costUsd))) return '--';
  const val = Math.max(0, Number(costUsd));
  const prefix = stripCurrency ? '' : '$';
  if (val === 0) return `${prefix}0.00`;
  if (val < 0.001) return `<${prefix}0.001`;
  if (val < 0.9995) return `${prefix}${val.toFixed(3)}`;
  if (val < 99.995) return `${prefix}${val.toFixed(2)}`;
  return `${prefix}${Math.round(val)}`;
}

export function formatCompactCapsuleTtft(ttftSec, { stripUnit = false } = {}) {
  if (ttftSec == null || !Number.isFinite(Number(ttftSec)) || Number(ttftSec) < 0) {
    return stripUnit ? '--' : '--s';
  }
  const val = Number(ttftSec);
  const unit = stripUnit ? '' : 's';
  if (val < 0.995) return `${val.toFixed(2)}${unit}`;
  if (val < 99.95) return `${val.toFixed(1)}${unit}`;
  return `${Math.round(val)}${unit}`;
}

/**
 * 格式化百分比数值文本：常规值保留 1 位小数，将边界值 `0.0` / `100.0` 收口为整数 `0` / `100`。
 *
 * @param {number|string|null|undefined} value
 * @param {{ withSymbol?: boolean }} [options]
 * @returns {string}
 */
export function formatPctNumber(value, { withSymbol = false } = {}) {
  const num = Number(value);
  if (!Number.isFinite(num)) return withSymbol ? '0%' : '0';
  const rounded = Math.round(num * 10) / 10;
  const str =
    Math.abs(rounded) < 1e-9
      ? '0'
      : Math.abs(rounded - 100) < 1e-9
        ? '100'
        : rounded.toFixed(1);
  return withSymbol ? `${str}%` : str;
}

export function stripMetricUnitText(rawText) {
  const str = String(rawText ?? '').trim();
  if (!str) return '';
  return str
    .replace(/^\$/u, '')
    .replace(/^<\$/u, '<')
    .replace(/\s*(?:tok\/s|t\/s|ms|s|%|tok)$/i, '')
    .trim();
}

function readPool5hRemainingPct(pool) {
  if (!pool || typeof pool !== 'object') return null;
  const raw = pool.remainingPct;
  return raw != null && Number.isFinite(Number(raw)) ? Number(raw) : null;
}

function readPoolWeeklyRemainingPct(pool) {
  if (!pool || typeof pool !== 'object') return null;
  const raw = pool.weeklyRemainingPct ?? pool.remainingWeeklyPct;
  return raw != null && Number.isFinite(Number(raw)) ? Number(raw) : null;
}

function isArgonPoolObject(pool) {
  if (!pool || typeof pool !== 'object') return false;
  if (pool.poolKey === 'Argon' || pool.family === 'Argon') return true;
  return /\bargon\b/i.test(String(pool.poolKey || pool.poolLabel || pool.family || ''));
}

function isCarbonPoolObject(pool) {
  if (!pool || typeof pool !== 'object') return false;
  if (pool.poolKey === 'Carbon' || pool.family === 'Carbon') return true;
  return /\bcarbon\b/i.test(String(pool.poolKey || pool.poolLabel || pool.family || ''));
}

function isStandardGeminiPoolObject(pool) {
  if (!pool || typeof pool !== 'object') return false;
  if (pool.poolKey === 'Gemini' || pool.family === 'Gemini') return true;
  const label = String(pool.poolKey || pool.poolLabel || pool.family || '');
  return /gemini/i.test(label) && !isArgonPoolObject(pool) && !isCarbonPoolObject(pool);
}

function isClaudePoolObject(pool) {
  if (!pool || typeof pool !== 'object') return false;
  if (pool.poolKey === 'Claude & GPT' || pool.family === 'Claude & GPT') return true;
  return isThirdPartyPoolText(pool.poolKey || pool.poolLabel || pool.family || '');
}

function resolveQuotaPoolPrefixLetter(pool) {
  if (!pool || typeof pool !== 'object') return '';
  if (isClaudePoolObject(pool)) return 'C';
  if (isArgonPoolObject(pool)) return 'A';
  const label = String(pool.poolKey || pool.poolLabel || pool.family || '');
  if (/gemini|carbon|neon|flash|pro/i.test(label)) return 'G';
  return '';
}

/**
 * 根据宿主输入框当前选中的模型文本解析对应的官方配额池键（`Gemini` / `Argon` / `Carbon` / `Claude & GPT`）。
 *
 * @param {string} rawText
 * @param {object|null|undefined} [quotas]
 * @returns {string}
 */
export function resolveQuotaPoolKeyFromModelText(rawText, quotas = null) {
  const clean = String(rawText || '').trim();
  if (!clean) return '';
  const pools = Array.isArray(quotas?.pools) ? quotas.pools : [];
  if (
    /\b(?:claude|sonnet|opus|haiku|fable|gpt|chatgpt|openai|o[134](?:[-_\s]|$)|llama|deepseek|qwen|mistral|oss)\b/i.test(
      clean
    )
  ) {
    return 'Claude & GPT';
  }
  if (/\bcarbon\b/i.test(clean)) {
    return pools.some(isCarbonPoolObject) ? 'Carbon' : 'Gemini';
  }
  if (/\bargon\b/i.test(clean)) {
    return pools.some(isArgonPoolObject) ? 'Argon' : 'Gemini';
  }
  if (/\b(?:gemini|neon|hydrogen|helix|flash|pro|orchestrator)\b/i.test(clean)) {
    return 'Gemini';
  }
  return '';
}

/**
 * 若宿主输入框当前选中了不同配额池的模型，在不修改原对象的前提下生成覆盖 `activePool` 的轻量视图，
 * 让 `quota_5h` / `quota_weekly` / `quota_auto` 在发消息前就能即时切换，同时保留完整 `pools` 供悬停查看。
 *
 * @param {object|null|undefined} quotas
 * @param {string} selectedModelText
 * @returns {object|null|undefined}
 */
export function applyHostSelectedModelToQuotas(quotas, selectedModelText) {
  if (!quotas || typeof quotas !== 'object' || !selectedModelText) return quotas;
  const targetPoolKey = resolveQuotaPoolKeyFromModelText(selectedModelText, quotas);
  if (!targetPoolKey) return quotas;
  const pools = Array.isArray(quotas.pools) ? quotas.pools : [];
  let matched = null;
  if (targetPoolKey === 'Claude & GPT') {
    matched = pools.find(isClaudePoolObject) || null;
  } else if (targetPoolKey === 'Argon') {
    matched = pools.find(isArgonPoolObject) || null;
  } else if (targetPoolKey === 'Carbon') {
    matched = pools.find(isCarbonPoolObject) || null;
  } else if (targetPoolKey === 'Gemini') {
    matched =
      pools.find(isStandardGeminiPoolObject) ||
      pools.find((p) => !isClaudePoolObject(p) && hasPoolQuotaNumbers(p)) ||
      null;
  }
  if (!matched) return quotas;
  const curPool = quotas.activePool;
  if (
    curPool &&
    (curPool === matched ||
      (curPool.poolKey && matched.poolKey && curPool.poolKey === matched.poolKey))
  ) {
    return quotas;
  }
  return {
    ...quotas,
    activePool: matched,
  };
}

function buildPoolWindowDetail(pool, windowTag, pct, fallbackLabel = '') {
  if (pct == null || !Number.isFinite(Number(pct))) return null;
  return {
    roundedPct: Math.max(0, Math.min(100, Math.round(Number(pct)))),
    prefixLetter: resolveQuotaPoolPrefixLetter(pool),
    poolKey: String(pool?.poolKey || pool?.family || ''),
    poolLabel: String(pool?.poolLabel || pool?.family || fallbackLabel || ''),
    windowTag,
  };
}

function resolveTargetPoolForQuotaSlot(quotas, slotKey) {
  if (!quotas || typeof quotas !== 'object') return null;
  const pools = Array.isArray(quotas.pools) ? quotas.pools : [];
  const activePool = quotas.activePool || null;

  if (slotKey === 'gemini_quota') {
    const stdGemini = pools.find(isStandardGeminiPoolObject);
    if (stdGemini && hasPoolQuotaNumbers(stdGemini)) return stdGemini;
    if (isStandardGeminiPoolObject(activePool) && hasPoolQuotaNumbers(activePool)) {
      return activePool;
    }
    return stdGemini || null;
  }

  if (slotKey === 'claude_quota') {
    const claudePool = pools.find(isClaudePoolObject);
    if (claudePool && hasPoolQuotaNumbers(claudePool)) return claudePool;
    if (isClaudePoolObject(activePool) && hasPoolQuotaNumbers(activePool)) {
      return activePool;
    }
    return claudePool || null;
  }

  if (slotKey === 'argon_weekly') {
    const argonPool = pools.find(isArgonPoolObject);
    if (argonPool && hasPoolQuotaNumbers(argonPool)) return argonPool;
    if (isArgonPoolObject(activePool) && hasPoolQuotaNumbers(activePool)) {
      return activePool;
    }
    return argonPool || null;
  }

  if (slotKey === 'quota_current') {
    if (activePool && hasPoolQuotaNumbers(activePool)) return activePool;
    const stdGemini = pools.find((p) => isStandardGeminiPoolObject(p) && hasPoolQuotaNumbers(p));
    if (stdGemini) return stdGemini;
    const claudePool = pools.find((p) => isClaudePoolObject(p) && hasPoolQuotaNumbers(p));
    if (claudePool) return claudePool;
    return pools.find(hasPoolQuotaNumbers) || null;
  }

  return null;
}

/**
 * 检测指定配额槽位当前可用的时间窗口能力（是否有 5h、是否有周限、是否具备多窗可切换）。
 * 仅在 `hasMultipleWindows === true` 时才向用户展示「5h / 周 / 5h + 周」切换选项，
 * 避免仅含周限的配额池（如 Pro Argon）出现无效的 5h 选项。
 *
 * @param {string} slotKey
 * @param {object|null|undefined} quotas
 * @returns {{ has5h: boolean, hasWeekly: boolean, hasMultipleWindows: boolean }}
 */
export function resolveQuotaSlotWindowCapabilities(slotKey, quotas = null) {
  const hasLiveData = hasAnyAvailableQuotaPool(quotas);
  if (!hasLiveData) {
    if (slotKey === 'argon_weekly') {
      return { has5h: false, hasWeekly: true, hasMultipleWindows: false };
    }
    if (slotKey === 'quota_current' || slotKey === 'gemini_quota' || slotKey === 'claude_quota') {
      return { has5h: true, hasWeekly: true, hasMultipleWindows: true };
    }
    return { has5h: false, hasWeekly: false, hasMultipleWindows: false };
  }

  if (slotKey === 'quota_current') {
    const pools = Array.isArray(quotas?.pools) ? quotas.pools : [];
    const activePool = quotas?.activePool || null;
    const candidates = [...pools];
    if (activePool && !candidates.includes(activePool)) candidates.push(activePool);
    let has5h = false;
    let hasWeekly = false;
    for (const p of candidates) {
      if (!p || p.isAvailable === false) continue;
      if (readPool5hRemainingPct(p) != null) has5h = true;
      if (readPoolWeeklyRemainingPct(p) != null) hasWeekly = true;
    }
    if (!hasWeekly && readPool5hRemainingPct(quotas?.weekly) != null) {
      hasWeekly = true;
    }
    return { has5h, hasWeekly, hasMultipleWindows: has5h && hasWeekly };
  }

  if (slotKey === 'gemini_quota' || slotKey === 'claude_quota' || slotKey === 'argon_weekly') {
    const pool = resolveTargetPoolForQuotaSlot(quotas, slotKey);
    const has5h = readPool5hRemainingPct(pool) != null;
    const hasWeekly = readPoolWeeklyRemainingPct(pool) != null;
    return { has5h, hasWeekly, hasMultipleWindows: has5h && hasWeekly };
  }

  return { has5h: false, hasWeekly: false, hasMultipleWindows: false };
}

/**
 * 解析统一配额槽位（`quota_current` / `gemini_quota` / `claude_quota` / `argon_weekly`）
 * 按目标窗口模式（`both` / `5h` / `weekly`）过滤后的实际展示数据。
 * 严格只读取目标池自身实际拥有的时间窗：若池子仅有周限（如 Pro Argon），不会伪造 5h，
 * 即使用户选了 `5h` 或 `both` 也会自动收口为该池实际可用的周限窗口。
 *
 * @param {object|null|undefined} quotas
 * @param {'quota_current'|'gemini_quota'|'claude_quota'|'argon_weekly'} slotKey
 * @param {'both'|'5h'|'weekly'} [quotaWindow='both']
 * @returns {{ d5h: object|null, dWk: object|null, tightestPct: number, effectiveWindow: 'both'|'5h'|'weekly', has5h: boolean, hasWeekly: boolean } | null}
 */
export function resolveQuotaSlotPair(quotas, slotKey, quotaWindow = 'both') {
  if (!quotas || typeof quotas !== 'object') return null;
  const pool = resolveTargetPoolForQuotaSlot(quotas, slotKey);
  let own5h = pool ? buildPoolWindowDetail(pool, '5h', readPool5hRemainingPct(pool)) : null;
  let ownWk = pool ? buildPoolWindowDetail(pool, 'weekly', readPoolWeeklyRemainingPct(pool)) : null;

  if (!own5h && !ownWk && slotKey === 'quota_current') {
    const legacyWk = readPool5hRemainingPct(quotas.weekly);
    if (legacyWk != null) {
      ownWk = buildPoolWindowDetail(
        { family: quotas.weekly?.poolFamily || '' },
        'weekly',
        legacyWk,
        quotas.weekly?.poolFamily || ''
      );
    }
  }
  if (!own5h && !ownWk) return null;

  const has5h = Boolean(own5h);
  const hasWeekly = Boolean(ownWk);
  const pref = quotaWindow === '5h' || quotaWindow === 'weekly' ? quotaWindow : 'both';

  let d5h = null;
  let dWk = null;
  if (pref === '5h') {
    if (own5h) d5h = own5h;
    else dWk = ownWk;
  } else if (pref === 'weekly') {
    if (ownWk) dWk = ownWk;
    else d5h = own5h;
  } else {
    d5h = own5h;
    dWk = ownWk;
  }

  const pcts = [];
  if (d5h) pcts.push(d5h.roundedPct);
  if (dWk) pcts.push(dWk.roundedPct);
  const effectiveWindow = d5h && dWk ? 'both' : d5h ? '5h' : 'weekly';
  return {
    d5h,
    dWk,
    tightestPct: Math.min(...pcts),
    effectiveWindow,
    has5h,
    hasWeekly,
  };
}

/**
 * 解析合并单槽位「当前模型额度」（`quota_current`）的 5h + 周限双数值和前缀归属。
 *
 * @param {object|null|undefined} quotas
 * @param {'both'|'5h'|'weekly'} [quotaWindow='both']
 */
export function resolveCurrentModelQuotaPair(quotas, quotaWindow = 'both') {
  return resolveQuotaSlotPair(quotas, 'quota_current', quotaWindow);
}

function hasPoolQuotaNumbers(pool) {
  if (!pool || typeof pool !== 'object' || pool.isAvailable === false) return false;
  return readPool5hRemainingPct(pool) != null || readPoolWeeklyRemainingPct(pool) != null;
}

/**
 * 判断当前配额摘要中是否至少存在一个返回了真实数值配额的可用配额池。
 *
 * @param {object|null|undefined} quotas
 * @returns {boolean}
 */
export function hasAnyAvailableQuotaPool(quotas) {
  if (!quotas || typeof quotas !== 'object') return false;
  const pools = Array.isArray(quotas.pools) ? quotas.pools : [];
  if (pools.some(hasPoolQuotaNumbers)) return true;
  if (hasPoolQuotaNumbers(quotas.activePool)) return true;
  if (readPool5hRemainingPct(quotas.weekly) != null) return true;
  return false;
}

/**
 * 判断当前配额摘要中是否存在可用的 Claude & GPT 配额池。
 *
 * @param {object|null|undefined} quotas
 * @returns {boolean}
 */
export function hasClaudeQuotaPool(quotas) {
  if (!quotas || typeof quotas !== 'object') return false;
  const pools = Array.isArray(quotas.pools) ? quotas.pools : [];
  if (pools.some((p) => isClaudePoolObject(p) && hasPoolQuotaNumbers(p))) {
    return true;
  }
  if (isClaudePoolObject(quotas.activePool) && hasPoolQuotaNumbers(quotas.activePool)) {
    return true;
  }
  return false;
}

/**
 * 判断当前配额摘要中是否存在独立的 Argon 周限配额池（如 Google AI Pro 账号）。
 *
 * @param {object|null|undefined} quotas
 * @returns {boolean}
 */
export function hasArgonWeeklyQuotaPool(quotas) {
  if (!quotas || typeof quotas !== 'object') return false;
  const pools = Array.isArray(quotas.pools) ? quotas.pools : [];
  const argonPool = pools.find(isArgonPoolObject);
  if (argonPool && readPoolWeeklyRemainingPct(argonPool) != null) {
    return true;
  }
  const activePool = quotas.activePool;
  if (activePool && isArgonPoolObject(activePool) && readPoolWeeklyRemainingPct(activePool) != null) {
    return true;
  }
  return false;
}

/**
 * 解析胶囊指定配额槽位（`quota_auto` / `gemini_5h` / `gemini_weekly` / `argon_weekly` / `claude_5h` / `claude_weekly`）的整数剩余百分比。
 *
 * @param {object|null|undefined} quotas
 * @param {string} slotKey
 * @returns {number|null}
 */
export function resolveCapsuleQuotaSlotPct(quotas, slotKey, quotaWindow = 'both') {
  if (!quotas || typeof quotas !== 'object') return null;
  const pools = Array.isArray(quotas.pools) ? quotas.pools : [];
  const activePool = quotas.activePool || null;
  const weekly = quotas.weekly || null;

  if (slotKey === 'quota_auto') {
    const candidates = [];
    const active5h = readPool5hRemainingPct(activePool);
    if (active5h != null) {
      candidates.push(active5h);
    }
    const activeWk = readPoolWeeklyRemainingPct(activePool);
    if (activeWk != null) {
      candidates.push(activeWk);
    }
    const legacyWeekly = readPool5hRemainingPct(weekly);
    if (!candidates.length && legacyWeekly != null) {
      candidates.push(legacyWeekly);
    }
    if (!candidates.length && pools.length > 0) {
      for (const p of pools) {
        const p5h = readPool5hRemainingPct(p);
        if (p5h != null) candidates.push(p5h);
        const pWk = readPoolWeeklyRemainingPct(p);
        if (pWk != null) candidates.push(pWk);
      }
    }
    if (!candidates.length) return null;
    return Math.max(0, Math.min(100, Math.round(Math.min(...candidates))));
  }

  if (
    slotKey === 'quota_current' ||
    slotKey === 'gemini_quota' ||
    slotKey === 'claude_quota' ||
    slotKey === 'argon_weekly'
  ) {
    const pair = resolveQuotaSlotPair(quotas, slotKey, quotaWindow);
    return pair ? pair.tightestPct : null;
  }

  const isClaude = slotKey.startsWith('claude_');
  const isWeekly = slotKey.endsWith('_weekly');
  let rawPct = null;

  if (isClaude) {
    const claudePool =
      pools.find((p) => p?.poolKey === 'Claude & GPT') ||
      pools.find((p) => isThirdPartyPoolText(p?.poolKey || p?.poolLabel || ''));
    const cand = isWeekly ? readPoolWeeklyRemainingPct(claudePool) : claudePool?.remainingPct;
    if (cand != null && Number.isFinite(Number(cand))) {
      rawPct = Number(cand);
    } else if (activePool && isThirdPartyPoolText(activePool.family || activePool.poolLabel || '')) {
      const fb = isWeekly ? readPoolWeeklyRemainingPct(activePool) : activePool.remainingPct;
      if (fb != null && Number.isFinite(Number(fb))) rawPct = Number(fb);
    }
  } else {
    const stdGemini =
      pools.find((p) => p?.poolKey === 'Gemini') ||
      pools.find(
        (p) =>
          /gemini/i.test(String(p?.poolKey || p?.poolLabel || '')) &&
          !/carbon|argon/i.test(String(p?.poolKey || ''))
      );
    const geminiFamilyPools = pools.filter((p) =>
      /gemini|carbon|argon/i.test(String(p?.poolKey || p?.poolLabel || ''))
    );
    const primaryCand = isWeekly ? readPoolWeeklyRemainingPct(stdGemini) : stdGemini?.remainingPct;
    if (primaryCand != null && Number.isFinite(Number(primaryCand))) {
      rawPct = Number(primaryCand);
    } else {
      const familyVals = geminiFamilyPools
        .map((p) => (isWeekly ? readPoolWeeklyRemainingPct(p) : p?.remainingPct))
        .filter((v) => v != null && Number.isFinite(Number(v)))
        .map(Number);
      if (familyVals.length > 0) {
        rawPct = Math.min(...familyVals);
      } else if (
        activePool &&
        !isThirdPartyPoolText(activePool.family || activePool.poolLabel || '')
      ) {
        const fb = isWeekly ? readPoolWeeklyRemainingPct(activePool) : activePool.remainingPct;
        if (fb != null && Number.isFinite(Number(fb))) rawPct = Number(fb);
      }
      if (
        rawPct == null &&
        isWeekly &&
        weekly &&
        !isThirdPartyPoolText(weekly.poolFamily || '') &&
        weekly.remainingPct != null &&
        Number.isFinite(Number(weekly.remainingPct))
      ) {
        rawPct = Number(weekly.remainingPct);
      }
    }
  }

  if (rawPct == null || !Number.isFinite(rawPct)) return null;
  return Math.max(0, Math.min(100, Math.round(rawPct)));
}

/**
 * 使用最大余数法（Hamilton 方法）将各非零分桶等比缩放至目标整数总和，
 * 保证 0 值通道绝不被凭空分配余数，且缩放后各分桶之和精确等于 `targetTotal`。
 *
 * @param {Record<string, number>} buckets
 * @param {readonly string[]} keys
 * @param {number} targetTotal
 * @returns {Record<string, number>}
 */
export function scaleBucketsExact(buckets, keys, targetTotal) {
  const safeTarget = Math.max(0, Math.round(Number(targetTotal || 0)));
  const out = {};
  let currentSum = 0;
  for (const k of keys) {
    const val = Math.max(0, Number(buckets[k] || 0));
    out[k] = val;
    currentSum += val;
  }
  if (safeTarget === 0 || currentSum <= 0) {
    for (const k of keys) out[k] = 0;
    return out;
  }
  if (currentSum === safeTarget) {
    for (const k of keys) out[k] = Math.round(out[k]);
    return out;
  }
  const remainders = [];
  let assigned = 0;
  for (const k of keys) {
    const rawVal = out[k];
    if (rawVal <= 0) {
      out[k] = 0;
      continue;
    }
    const exact = (rawVal * safeTarget) / currentSum;
    const floored = Math.floor(exact);
    out[k] = floored;
    assigned += floored;
    remainders.push({ key: k, rem: exact - floored, orig: rawVal });
  }
  const diff = safeTarget - assigned;
  if (diff > 0 && remainders.length > 0) {
    remainders.sort((a, b) => b.rem - a.rem || b.orig - a.orig);
    for (let i = 0; i < diff; i++) {
      out[remainders[i % remainders.length].key] += 1;
    }
  }
  return out;
}

export const CONTEXT_ANCHOR_CHANNEL_KEYS = [
  'systemTools',
  'mcpTools',
  'skills',
  'systemPrompt',
  'userRules',
  'checkpoint',
];

export const CONTEXT_DYNAMIC_CHANNEL_KEYS = [
  'userInput',
  'assistant',
  'toolResults',
  'subagent',
];

const ALL_CONTEXT_CHANNEL_KEYS = [
  ...CONTEXT_DYNAMIC_CHANNEL_KEYS,
  ...CONTEXT_ANCHOR_CHANNEL_KEYS,
];

/**
 * 判断单步模型 API 返回的计费输入（`inputTokens + cacheReadTokens`）是否具备完整的请求级上下文口径，
 * 既放行多图/截图高估（如本地单图 8,958 vs 云端 ~1,100）和历史思考剥离导致的 `< 0.5` 真实回执，
 * 又拦截漏传 `cacheReadTokens` 的残缺反代网关和单测微型合成假桩。
 *
 * @param {{
 *   promptTokens: number,
 *   cacheReadTokens?: number,
 *   rawBreakdownTotal: number,
 *   nonEvictableRawTotal?: number,
 *   prevPromptTokens?: number
 * }} params
 * @returns {boolean}
 */
export function isReliableApiContextPrompt({
  promptTokens,
  cacheReadTokens = 0,
  rawBreakdownTotal,
  nonEvictableRawTotal = 0,
  prevPromptTokens = 0,
}) {
  const prompt = Math.max(0, Number(promptTokens || 0));
  const rawTotal = Math.max(0, Number(rawBreakdownTotal || 0));
  if (prompt <= 0 || rawTotal <= 0) return false;
  if (prompt >= rawTotal * 0.5) return true;

  const cache = Math.max(0, Number(cacheReadTokens || 0));
  const nonEvictRaw = Math.max(0, Number(nonEvictableRawTotal || 0));
  const prevPrompt = Math.max(0, Number(prevPromptTokens || 0));

  if (prompt < 1500 || prompt < rawTotal * 0.08) return false;
  if (nonEvictRaw > 0 && prompt < nonEvictRaw * 0.45) return false;

  if (cache > 0) return true;

  if (prevPrompt > 0 && prompt < prevPrompt * 0.5) return false;
  const uncachedMinRatio = nonEvictRaw > 0 ? 0.12 : 0.2;
  return prompt >= rawTotal * uncachedMinRatio;
}

/**
 * 将宿主发请求前的 10 通道本地预估（`channels`）对齐至云端回执的真实计费输入总和（`targetPromptTokens`）：
 * - 常规分词偏差区间（整体比例 `>= 0.65`）保持 10 通道等比整数缩放；
 * - 当多图/截图高估或历史思考剥离导致整体比例 `< 0.65` 时，先对不可淘汰的纯文本通道
 *   （系统提示词、系统工具、MCP、Skill、用户规则、压缩摘要）按正常分词比（优先取实测静态基线比值，默认 `0.72`）保真定锚，
 *   再将虚高泡沫从动态历史通道（工具结果、模型回复、用户消息、子代理通知）中精确挤出。
 *
 * @param {Record<string, number>} channels
 * @param {number} targetPromptTokens
 * @param {{ preferredStaticScale?: number }} [options]
 * @returns {Record<string, number>}
 */
export function alignContextChannelsToPrompt(channels, targetPromptTokens, options = {}) {
  const safeTarget = Math.max(0, Math.round(Number(targetPromptTokens || 0)));
  let anchorRaw = 0;
  let dynamicRaw = 0;
  for (const k of CONTEXT_ANCHOR_CHANNEL_KEYS) {
    anchorRaw += Math.max(0, Number(channels?.[k] || 0));
  }
  for (const k of CONTEXT_DYNAMIC_CHANNEL_KEYS) {
    dynamicRaw += Math.max(0, Number(channels?.[k] || 0));
  }
  const rawTotal = anchorRaw + dynamicRaw;
  if (safeTarget === 0 || rawTotal <= 0) {
    return scaleBucketsExact(channels || {}, ALL_CONTEXT_CHANNEL_KEYS, 0);
  }

  const overallScale = safeTarget / rawTotal;
  if (overallScale >= 0.65 || anchorRaw <= 0 || dynamicRaw <= 0) {
    return scaleBucketsExact(channels, ALL_CONTEXT_CHANNEL_KEYS, safeTarget);
  }

  const prefScale = Number(options?.preferredStaticScale || 0);
  const staticScale =
    Number.isFinite(prefScale) && prefScale >= 0.55 && prefScale <= 1.05
      ? prefScale
      : 0.72;
  const desiredAnchor = Math.round(anchorRaw * staticScale);
  const maxAnchorShare = dynamicRaw >= anchorRaw ? 0.85 : 0.92;
  const cappedAnchor = Math.min(desiredAnchor, Math.round(safeTarget * maxAnchorShare));
  const minProportionalAnchor = Math.round(anchorRaw * overallScale);
  const anchorTarget = Math.max(minProportionalAnchor, Math.min(safeTarget, cappedAnchor));

  if (anchorTarget <= 0 || anchorTarget >= safeTarget) {
    return scaleBucketsExact(channels, ALL_CONTEXT_CHANNEL_KEYS, safeTarget);
  }

  const alignedAnchors = scaleBucketsExact(channels, CONTEXT_ANCHOR_CHANNEL_KEYS, anchorTarget);
  const alignedDynamic = scaleBucketsExact(
    channels,
    CONTEXT_DYNAMIC_CHANNEL_KEYS,
    safeTarget - anchorTarget
  );
  return {
    ...alignedDynamic,
    ...alignedAnchors,
  };
}

/**
 * 将剩余缓存秒数格式化为紧凑倒计时文本（如 `4m12s`、`45s`、`1h05m`）。
 *
 * @param {number} totalSeconds
 * @returns {string}
 */
export function formatPromptCacheCountdown(totalSeconds) {
  const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (mins < 60) {
    return remSec > 0 ? `${mins}m${String(remSec).padStart(2, '0')}s` : `${mins}m`;
  }
  const hrs = Math.floor(mins / 60);
  const remMin = mins % 60;
  return remMin > 0 ? `${hrs}h${String(remMin).padStart(2, '0')}m` : `${hrs}h`;
}

export function formatPromptCacheContextSummary(contextPct, contextTokens = 0) {
  const pctNum = Number(contextPct);
  const tokNum = Math.max(0, Number(contextTokens || 0));
  const hasPct = Number.isFinite(pctNum) && pctNum > 0;
  const pctStr = hasPct ? `${Math.round(pctNum)}%` : '';
  const tokStr = tokNum > 0 ? formatCompactTokens(tokNum) : '';
  if (pctStr && tokStr) return `${pctStr} (${tokStr})`;
  return pctStr || tokStr || '0%';
}

export function buildPromptCacheCycleKey(cascadeId, lastTouchMs) {
  return cascadeId && lastTouchMs > 0
    ? `${String(cascadeId).toLowerCase()}:${Math.floor(lastTouchMs)}`
    : '';
}

/**
 * 统一评估主会话 Prompt Cache 参考状态与临期触发条件（跨后端通知调度、胶囊槽位、上下文徽章与浮层提醒共用）。
 *
 * @param {Record<string, any> | null | undefined} promptCache
 * @param {Record<string, any> | null | undefined} settings
 * @param {number} [nowMs=Date.now()]
 */
export function evaluatePromptCacheStatus(promptCache, settings = null, nowMs = Date.now()) {
  const enabled = normalizePromptCacheAlertEnabled(settings?.promptCacheAlertEnabled);
  const minContextPct = normalizePromptCacheMinContextPct(settings?.promptCacheMinContextPct);
  const configuredWarnSec = normalizePromptCacheWarnBeforeSec(settings?.promptCacheWarnBeforeSec);
  const contextTokens = Math.max(0, Number(promptCache?.contextTokens || 0));
  const contextLimitTokens = Math.max(0, Number(promptCache?.contextLimitTokens || 0));
  const rawPct = Number(promptCache?.contextPct);
  const contextPct =
    Number.isFinite(rawPct) && rawPct > 0
      ? Math.round(rawPct * 10) / 10
      : contextLimitTokens > 0 && contextTokens > 0
        ? Math.round((contextTokens / contextLimitTokens) * 1000) / 10
        : 0;
  const base = {
    enabled,
    state: 'disabled', // 'disabled' | 'idle_empty' | 'model_disabled' | 'running' | 'compacted' | 'below_threshold' | 'warm' | 'expiring' | 'expired'
    toneClass: '',
    tier: 'muted',
    ttlSec: 0,
    ttlSource: 'disabled',
    warnBeforeSec: configuredWarnSec,
    minContextPct,
    elapsedSec: 0,
    remainingSec: 0,
    shouldAlert: false,
    cycleKey: '',
    lastTouchMs: 0,
    cascadeId: String(promptCache?.cascadeId || ''),
    title: String(promptCache?.title || ''),
    hasRunningSubagents: Boolean(promptCache?.hasRunningSubagents),
    waitingApproval: Boolean(promptCache?.waitingApproval),
    contextTokens,
    contextPct,
    modelLabel: String(promptCache?.modelLabel || ''),
    modelFamily: String(promptCache?.modelFamily || 'Other'),
    modelGroupId: String(promptCache?.modelGroupId || ''),
  };

  if (!enabled) return base;
  if (!promptCache || typeof promptCache !== 'object') {
    return { ...base, state: 'idle_empty' };
  }

  const lastTouchMs = Number(promptCache.lastTouchMs || 0);
  const resolvedTtl = resolvePromptCacheTtlSec(promptCache, settings);
  const ttlSec = resolvedTtl.ttlSec;
  const effectiveWarnSec = ttlSec > 0 ? Math.min(configuredWarnSec, Math.max(15, ttlSec - 10)) : configuredWarnSec;
  const common = {
    ...base,
    ttlSec,
    ttlSource: resolvedTtl.source,
    warnBeforeSec: effectiveWarnSec,
    lastTouchMs: lastTouchMs > 0 ? Math.floor(lastTouchMs) : 0,
    modelFamily: resolvedTtl.family,
    cycleKey: buildPromptCacheCycleKey(promptCache.cascadeId, lastTouchMs),
  };

  if (ttlSec <= 0) {
    return { ...common, state: 'model_disabled' };
  }
  if (promptCache.isMainRunning === true) {
    return { ...common, state: 'running', toneClass: 'tone-info', tier: 'info' };
  }
  if (!(lastTouchMs > 0)) {
    return { ...common, state: 'idle_empty' };
  }
  if (promptCache.lastStepIsCompaction === true) {
    return { ...common, state: 'compacted' };
  }
  if (minContextPct > 0 && common.contextPct < minContextPct) {
    return { ...common, state: 'below_threshold' };
  }

  const safeNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const elapsedSec = Math.max(0, Math.floor((safeNow - lastTouchMs) / 1000));
  const remainingSec = ttlSec - elapsedSec;

  if (remainingSec <= 0) {
    return {
      ...common,
      state: 'expired',
      toneClass: 'tone-danger',
      tier: 'danger',
      elapsedSec,
      remainingSec: 0,
      shouldAlert: false,
    };
  }

  if (remainingSec <= effectiveWarnSec) {
    return {
      ...common,
      state: 'expiring',
      toneClass: 'tone-warn',
      tier: 'warn',
      elapsedSec,
      remainingSec,
      shouldAlert: !common.hasRunningSubagents && !common.waitingApproval,
    };
  }

  return {
    ...common,
    state: 'warm',
    toneClass: 'tone-good',
    tier: 'good',
    elapsedSec,
    remainingSec,
    shouldAlert: false,
  };
}

/**
 * 评估主会话 Prompt Cache 临期自动 `/compact` 的触发资格、剩余缓冲时间与运行态（前后端共用纯函数）。
 *
 * @param {Record<string, any> | null | undefined} promptCache
 * @param {Record<string, any> | null | undefined} settings
 * @param {number} [nowMs=Date.now()]
 */
export function evaluatePromptCacheAutoCompactStatus(promptCache, settings = null, nowMs = Date.now()) {
  const gateOpen = isPromptCacheAutoCompactGateOpen(settings);
  const enabled = normalizePromptCacheAutoCompactEnabled(settings?.promptCacheAutoCompactEnabled);
  const active = isPromptCacheAutoCompactActive(settings);
  const minContextPct = normalizePromptCacheAutoCompactMinContextPct(
    settings?.promptCacheAutoCompactMinContextPct
  );
  const configuredBeforeSec = normalizePromptCacheAutoCompactBeforeSec(
    settings?.promptCacheAutoCompactBeforeSec
  );
  const contextTokens = Math.max(0, Number(promptCache?.contextTokens || 0));
  const contextLimitTokens = Math.max(0, Number(promptCache?.contextLimitTokens || 0));
  const rawPct = Number(promptCache?.contextPct);
  const contextPct =
    Number.isFinite(rawPct) && rawPct > 0
      ? Math.round(rawPct * 10) / 10
      : contextLimitTokens > 0 && contextTokens > 0
        ? Math.round((contextTokens / contextLimitTokens) * 1000) / 10
        : 0;
  const base = {
    gateOpen,
    enabled,
    active,
    state: 'disabled',
    ttlSec: 0,
    ttlSource: 'disabled',
    minContextPct,
    beforeSec: configuredBeforeSec,
    elapsedSec: 0,
    remainingSec: 0,
    remainingToTriggerSec: 0,
    triggerAtMs: 0,
    shouldTriggerNow: false,
    cycleKey: '',
    lastTouchMs: 0,
    cascadeId: String(promptCache?.cascadeId || ''),
    title: String(promptCache?.title || ''),
    hasRunningSubagents: Boolean(promptCache?.hasRunningSubagents),
    waitingApproval: Boolean(promptCache?.waitingApproval),
    contextTokens,
    contextPct,
    modelLabel: String(promptCache?.modelLabel || ''),
    modelFamily: String(promptCache?.modelFamily || 'Other'),
    modelGroupId: String(promptCache?.modelGroupId || ''),
  };

  if (!active) return base;
  if (!promptCache || typeof promptCache !== 'object') {
    return { ...base, state: 'idle_empty' };
  }

  const lastTouchMs = Number(promptCache.lastTouchMs || 0);
  const resolvedTtl = resolvePromptCacheTtlSec(promptCache, settings);
  const ttlSec = resolvedTtl.ttlSec;
  const effectiveBeforeSec =
    ttlSec > 0 ? Math.min(configuredBeforeSec, Math.max(15, ttlSec - 10)) : configuredBeforeSec;
  const common = {
    ...base,
    ttlSec,
    ttlSource: resolvedTtl.source,
    beforeSec: effectiveBeforeSec,
    lastTouchMs: lastTouchMs > 0 ? Math.floor(lastTouchMs) : 0,
    modelFamily: resolvedTtl.family,
    cycleKey: buildPromptCacheCycleKey(promptCache.cascadeId, lastTouchMs),
  };

  if (ttlSec <= 0) return { ...common, state: 'model_disabled' };
  if (promptCache.isMainRunning === true) return { ...common, state: 'running' };
  if (!(lastTouchMs > 0)) return { ...common, state: 'idle_empty' };
  if (promptCache.lastStepIsCompaction === true) return { ...common, state: 'compacted' };
  if (minContextPct > 0 && common.contextPct < minContextPct) {
    return { ...common, state: 'below_threshold' };
  }
  if (common.hasRunningSubagents) return { ...common, state: 'busy_subagents' };
  if (common.waitingApproval) return { ...common, state: 'waiting_approval' };

  const safeNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const elapsedSec = Math.max(0, Math.floor((safeNow - lastTouchMs) / 1000));
  const remainingSec = ttlSec - elapsedSec;
  const triggerAtMs = common.lastTouchMs + Math.max(0, ttlSec - effectiveBeforeSec) * 1000;

  if (remainingSec <= 0) {
    return {
      ...common,
      state: 'expired',
      elapsedSec,
      remainingSec: 0,
      remainingToTriggerSec: 0,
      triggerAtMs,
      shouldTriggerNow: false,
    };
  }

  if (remainingSec <= effectiveBeforeSec) {
    return {
      ...common,
      state: 'due',
      elapsedSec,
      remainingSec,
      remainingToTriggerSec: 0,
      triggerAtMs,
      shouldTriggerNow: true,
    };
  }

  return {
    ...common,
    state: 'scheduled',
    elapsedSec,
    remainingSec,
    remainingToTriggerSec: Math.max(1, remainingSec - effectiveBeforeSec),
    triggerAtMs,
    shouldTriggerNow: false,
  };
}

export const CONGESTION_MIN_HOUR_CALLS = 2;
export const CONGESTION_MIN_BASELINE_SAMPLES = 4;
const CONGESTION_RELATIVE_BASELINE_FLOOR_SEC = 0.6;
const CONGESTION_RELATIVE_MIN_DELTA_SEC = 0.4;

function toFiniteNonNegativeNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function scoreRelativeTtftCongestion(refTtftSec, baselineTtftSec) {
  if (!Number.isFinite(refTtftSec) || !Number.isFinite(baselineTtftSec) || baselineTtftSec <= 0) {
    return 0;
  }
  const delta = refTtftSec - baselineTtftSec;
  if (delta <= 0) return 0;

  const effBaseline = Math.max(CONGESTION_RELATIVE_BASELINE_FLOOR_SEC, baselineTtftSec);
  const ratio = refTtftSec / effBaseline;
  let raw = 0;
  if (ratio <= 1.2) {
    raw = 0;
  } else if (ratio <= 1.8) {
    raw = ((ratio - 1.2) / (1.8 - 1.2)) * 35;
  } else if (ratio <= 3.0) {
    raw = 35 + ((ratio - 1.8) / (3.0 - 1.8)) * 40;
  } else if (ratio <= 5.0) {
    raw = 75 + ((ratio - 3.0) / (5.0 - 3.0)) * 25;
  } else {
    raw = 100;
  }

  if (delta < CONGESTION_RELATIVE_MIN_DELTA_SEC) {
    return raw * (delta / CONGESTION_RELATIVE_MIN_DELTA_SEC);
  }
  return raw;
}

const [DEFAULT_TTFT_WARN_SEC, DEFAULT_TTFT_DANGER_SEC] =
  METRIC_STAGE_FAMILY_DEFS?.ttft?.defaultThresholds3 || [18, 30];

function scoreAbsoluteTtftGuard(refTtftSec) {
  if (!Number.isFinite(refTtftSec)) return 0;
  const smoothCeilSec = DEFAULT_TTFT_WARN_SEC * 0.5;
  const maxSec = DEFAULT_TTFT_DANGER_SEC * 1.5;
  if (refTtftSec <= smoothCeilSec) return 0;
  if (refTtftSec <= DEFAULT_TTFT_WARN_SEC) {
    return ((refTtftSec - smoothCeilSec) / (DEFAULT_TTFT_WARN_SEC - smoothCeilSec)) * 50;
  }
  if (refTtftSec <= DEFAULT_TTFT_DANGER_SEC) {
    return (
      50 +
      ((refTtftSec - DEFAULT_TTFT_WARN_SEC) /
        (DEFAULT_TTFT_DANGER_SEC - DEFAULT_TTFT_WARN_SEC)) *
        25
    );
  }
  if (refTtftSec <= maxSec) {
    return 75 + ((refTtftSec - DEFAULT_TTFT_DANGER_SEC) / (maxSec - DEFAULT_TTFT_DANGER_SEC)) * 25;
  }
  return 100;
}

/**
 * Computes a bounded 0-100 congestion score for one local hour of a specific model,
 * combining relative slowdown against the model's own TTFT baseline, an absolute
 * latency guard, and server/rate-limit anomaly penalties.
 */
export function computeModelHourlyCongestionScore({
  calls = 0,
  ttftSamples = 0,
  p50TtftSec = null,
  avgTtftSec = null,
  p90TtftSec = null,
  baselineTtftSec = null,
  baselineSamples = 0,
  rateLimitCount = 0,
  severeAnomalyCount = 0,
} = {}) {
  const nCalls = Math.max(0, Math.floor(Number(calls) || 0));
  if (nCalls < CONGESTION_MIN_HOUR_CALLS) return null;

  const p50 = toFiniteNonNegativeNumber(p50TtftSec);
  const avg = toFiniteNonNegativeNumber(avgTtftSec);
  const p90 = toFiniteNonNegativeNumber(p90TtftSec);
  const centerTtft = p50 !== null ? p50 : avg;
  const refTtft =
    centerTtft !== null && p90 !== null
      ? centerTtft * 0.6 + p90 * 0.4
      : p90 !== null
        ? p90
        : centerTtft;
  const hasTtft = Number(ttftSamples) > 0 && refTtft !== null;

  const rlCount = Math.max(0, Number(rateLimitCount) || 0);
  const severeCount = Math.max(0, Number(severeAnomalyCount) || 0);
  const hasErrorSignal = severeCount > 0 || rlCount > 0;
  if (!hasTtft && !hasErrorSignal) return null;

  const severeRate = severeCount / nCalls;
  const rateLimitRate = rlCount / nCalls;
  const errorPenalty = Math.min(100, severeRate * 110 + rateLimitRate * 80);

  if (!hasTtft) {
    return Math.max(0, Math.min(100, Math.round(errorPenalty)));
  }

  const baseTtft = toFiniteNonNegativeNumber(baselineTtftSec);
  const hasBaseline =
    Number(baselineSamples) >= CONGESTION_MIN_BASELINE_SAMPLES &&
    baseTtft !== null &&
    baseTtft > 0;
  const absPenalty = scoreAbsoluteTtftGuard(refTtft);
  const relPenalty = hasBaseline ? scoreRelativeTtftCongestion(refTtft, baseTtft) : 0;
  const ttftPenalty = hasBaseline ? Math.max(relPenalty, absPenalty) : absPenalty;

  const combined = Math.max(
    ttftPenalty,
    errorPenalty,
    ttftPenalty * 0.65 + errorPenalty * 0.6
  );
  return Math.max(0, Math.min(100, Math.round(combined)));
}

/**
 * Maps a 0-100 congestion score to a semantic heat tier driven by CSS tokens.
 */
export function resolveCongestionTier(score) {
  if (score === null || score === undefined || !Number.isFinite(Number(score))) return 'empty';
  const v = Number(score);
  if (v < 25) return 'low';
  if (v < 50) return 'moderate';
  if (v < 75) return 'warn';
  return 'danger';
}

// ---------------------------------------------------------------------------
// 家庭组个人额度管理：纯计算与归因可靠性评估（0~100 统一百分比单位）
// ---------------------------------------------------------------------------

export const PERSONAL_QUOTA_MIN_SEGMENT_PCT = 0.05;
export const PERSONAL_QUOTA_STALE_MAX_AGE_MS = 30 * 60 * 1000;

function pqClamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function pqReadPct100(rawPct, rawRemainingFraction = null) {
  if (rawPct !== undefined && rawPct !== null && rawPct !== '' && Number.isFinite(Number(rawPct))) {
    return pqClamp(Number(rawPct), 0, 100);
  }
  if (
    rawRemainingFraction !== undefined &&
    rawRemainingFraction !== null &&
    rawRemainingFraction !== '' &&
    Number.isFinite(Number(rawRemainingFraction))
  ) {
    const remFrac = pqClamp(Number(rawRemainingFraction), 0, 1);
    return pqClamp((1 - remFrac) * 100, 0, 100);
  }
  return null;
}

/**
 * 与 `QuotaPoolsWidget` 完全一致的单窗配额分段拆解（0~100 百分比单位）。
 * 优先复用已有预占、安全审查与非本机外部消耗字段，导出 `selfUsedVal`。
 */
export function computeQuotaWindowBreakdown({
  usedPct,
  reservedPct = 0,
  safetyReviewUsedPct = 0,
  externalUsedPct = 0,
  showReserved = true,
  showSafety = true,
  showExternal = true,
  hasData = true,
} = {}) {
  const numUsed = Number(usedPct);
  const usedVal = hasData && Number.isFinite(numUsed) ? pqClamp(numUsed, 0, 100) : 0;
  const numReserved = showReserved && hasData ? Number(reservedPct || 0) : 0;
  const rsvVal =
    Number.isFinite(numReserved) && numReserved >= PERSONAL_QUOTA_MIN_SEGMENT_PCT
      ? Math.min(usedVal, numReserved)
      : 0;
  const numSafety = showSafety && hasData ? Number(safetyReviewUsedPct || 0) : 0;
  const safetyVal =
    Number.isFinite(numSafety) && numSafety >= PERSONAL_QUOTA_MIN_SEGMENT_PCT
      ? Math.min(Math.max(0, usedVal - rsvVal), numSafety)
      : 0;
  const numExternal = showExternal && hasData ? Number(externalUsedPct || 0) : 0;
  const extVal =
    Number.isFinite(numExternal) && numExternal >= PERSONAL_QUOTA_MIN_SEGMENT_PCT
      ? Math.min(Math.max(0, usedVal - rsvVal - safetyVal), numExternal)
      : 0;
  const selfUsedVal = Math.max(0, usedVal - rsvVal - safetyVal - extVal);
  return {
    usedVal,
    rsvVal,
    safetyVal,
    extVal,
    selfUsedVal,
  };
}

/**
 * 纯函数：基于单池单周期的 0~100 百分比归因结果计算本人与其他家庭成员的个人预算指标。
 * 绝不截断真实预算进度（超额可大于 100%），同时提供限制在 [0, 100] 的进度条绘制长度，
 * 并严格防护 `otherShare === 0` 的除零情况。
 */
export function calculatePersonalQuotaMetrics({
  totalUsed,
  reserved = 0,
  safety = 0,
  externalUsed = 0,
  selfUsedOverride = null,
  personalShare = DEFAULT_PERSONAL_QUOTA_SHARE_PCT,
  warnThreshold = DEFAULT_PERSONAL_QUOTA_WARN_THRESHOLD_PCT,
  exceedAlertEnabled = DEFAULT_PERSONAL_QUOTA_EXCEED_ALERT_ENABLED,
} = {}) {
  const safeTotalUsed = pqReadPct100(totalUsed);
  if (safeTotalUsed === null) return null;

  const safePersonalShare = normalizePersonalQuotaSharePct(personalShare);
  const safeOtherShare = Number(Math.max(0, 100 - safePersonalShare).toFixed(2));
  const safeWarnThreshold = normalizePersonalQuotaWarnThresholdPct(warnThreshold);
  const safeExceedEnabled = normalizePersonalQuotaExceedAlertEnabled(exceedAlertEnabled);

  const breakdown = computeQuotaWindowBreakdown({
    usedPct: safeTotalUsed,
    reservedPct: reserved,
    safetyReviewUsedPct: safety,
    externalUsedPct: externalUsed,
    showReserved: true,
    showSafety: true,
    showExternal: true,
    hasData: true,
  });

  const selfUsed =
    selfUsedOverride !== null &&
    selfUsedOverride !== undefined &&
    Number.isFinite(Number(selfUsedOverride))
      ? pqClamp(Number(selfUsedOverride), 0, 100)
      : breakdown.selfUsedVal;
  const safeExternalUsed = breakdown.extVal;

  const selfRemaining = Math.max(0, safePersonalShare - selfUsed);
  const selfOverage = Math.max(0, selfUsed - safePersonalShare);
  const selfProgress = safePersonalShare > 0 ? Math.max(0, (selfUsed / safePersonalShare) * 100) : 0;
  const selfBarPct = pqClamp(selfProgress, 0, 100);
  const selfTone =
    selfProgress >= 100 - 1e-9
      ? 'danger'
      : selfProgress >= safeWarnThreshold - 1e-9
        ? 'warn'
        : 'normal';

  const hasOtherShare = safeOtherShare > 0;
  const otherRemaining = hasOtherShare ? Math.max(0, safeOtherShare - safeExternalUsed) : 0;
  const otherOverage = Math.max(0, safeExternalUsed - safeOtherShare);
  const otherProgress = hasOtherShare
    ? Math.max(0, (safeExternalUsed / safeOtherShare) * 100)
    : null;
  const otherBarPct = hasOtherShare
    ? pqClamp(otherProgress, 0, 100)
    : safeExternalUsed >= PERSONAL_QUOTA_MIN_SEGMENT_PCT
      ? 100
      : 0;
  const otherTone = !hasOtherShare
    ? safeExternalUsed >= PERSONAL_QUOTA_MIN_SEGMENT_PCT
      ? 'danger'
      : 'normal'
    : otherProgress >= 100 - 1e-9
      ? 'danger'
      : otherProgress >= safeWarnThreshold - 1e-9
        ? 'warn'
        : 'normal';

  const alertLevel =
    safeExceedEnabled && selfProgress >= 100 - 1e-9
      ? 'exceeded'
      : selfProgress >= safeWarnThreshold - 1e-9
        ? 'warn'
        : null;

  return {
    totalUsed: safeTotalUsed,
    reserved: breakdown.rsvVal,
    safety: breakdown.safetyVal,
    externalUsed: safeExternalUsed,
    personalShare: safePersonalShare,
    otherShare: safeOtherShare,
    hasOtherShare,
    warnThreshold: safeWarnThreshold,
    selfUsed,
    selfRemaining,
    selfOverage,
    selfProgress,
    selfBarPct,
    selfTone,
    otherUsed: safeExternalUsed,
    otherRemaining,
    otherOverage,
    otherProgress,
    otherBarPct,
    otherTone,
    alertLevel,
  };
}

/**
 * 评估单个配额池的单个周期窗口（`'weekly'` 或 `'5h'`）的个人额度状态及归因可靠性。
 */
export function evaluatePersonalQuotaWindow(
  pool,
  windowKind,
  settings = null,
  {
    quotasMeta = null,
    nowMs = Date.now(),
    isPending = false,
  } = {}
) {
  const win = windowKind === '5h' ? '5h' : 'weekly';
  const s = settings && typeof settings === 'object' ? settings : {};
  const poolKey = String(pool?.poolKey || pool?.family || pool?.poolLabel || 'Other');
  const poolLabel = String(pool?.poolLabel || pool?.family || poolKey);
  const personalShare = normalizePersonalQuotaSharePct(s.personalQuotaSharePct);
  const otherShare = Number(Math.max(0, 100 - personalShare).toFixed(2));
  const warnThreshold = normalizePersonalQuotaWarnThresholdPct(s.personalQuotaWarnThresholdPct);
  const exceedAlertEnabled = normalizePersonalQuotaExceedAlertEnabled(
    s.personalQuotaExceedAlertEnabled
  );
  const showOthers = normalizePersonalQuotaShowOthers(s.personalQuotaShowOthers);
  const detectExternal = s.detectExternalQuotaUsage === true;
  const showReserved = s.experimentalQuotaReservation !== false;

  const isWeekly = win === 'weekly';
  const rawUsed = isWeekly ? pool?.weeklyUsedPct : pool?.usedPct;
  const rawRemFrac = isWeekly ? pool?.weeklyRemainingFraction : pool?.remainingFraction;
  const totalUsed = pqReadPct100(rawUsed, rawRemFrac);
  const resetTime = (isWeekly ? pool?.weeklyResetTime : pool?.resetTime) || null;
  const rawReserved = showReserved
    ? Number((isWeekly ? pool?.weeklyReservedPct : pool?.reservedPct) || 0)
    : 0;
  const rawSafety = Number((isWeekly ? pool?.weeklySafetyReviewUsedPct : pool?.safetyReviewUsedPct) || 0);
  const rawExternal = detectExternal
    ? Number((isWeekly ? pool?.weeklyExternalUsedPct : pool?.externalUsedPct) || 0)
    : 0;
  const attrMeta = isWeekly ? pool?.attributionMeta?.weekly : pool?.attributionMeta?.win5h;

  const baseResult = {
    key: `${poolKey}:${win}`,
    poolKey,
    poolLabel,
    windowKind: win,
    resetTime,
    personalShare,
    otherShare,
    warnThreshold,
    showOthers,
    reliability: 'waiting',
    waitingReason: null,
    isAlertEligible: false,
    metrics: null,
  };

  if (isPending || !pool || pool.isAvailable === false || totalUsed === null) {
    return { ...baseResult, waitingReason: 'no_quota_data' };
  }

  if (quotasMeta) {
    if (quotasMeta.hasOfficialData === false) {
      return { ...baseResult, waitingReason: 'no_quota_data' };
    }
    if (quotasMeta.isStale === true) {
      return { ...baseResult, waitingReason: 'stale_data' };
    }
    const fetchedAtMs = Number(quotasMeta.fetchedAtMs) || 0;
    if (fetchedAtMs > 0 && nowMs > fetchedAtMs && nowMs - fetchedAtMs > PERSONAL_QUOTA_STALE_MAX_AGE_MS) {
      return { ...baseResult, waitingReason: 'stale_data' };
    }
  }

  if (!detectExternal) {
    return { ...baseResult, waitingReason: 'external_detect_disabled' };
  }

  if (attrMeta && typeof attrMeta === 'object') {
    if (attrMeta.localScanIncomplete === true) {
      return { ...baseResult, waitingReason: 'scan_incomplete' };
    }
    if (attrMeta.hasPendingDrop === true) {
      return { ...baseResult, reliability: 'unstable', waitingReason: 'pending_drop' };
    }
    if (attrMeta.hasTentativeLease === true) {
      return { ...baseResult, reliability: 'unstable', waitingReason: 'attribution_unstable' };
    }
    const hasSignificantUsed = totalUsed >= 0.5;
    const hasExternalEvidence =
      attrMeta.hasExternalUsage === true || rawExternal >= PERSONAL_QUOTA_MIN_SEGMENT_PCT;
    if (hasSignificantUsed && !hasExternalEvidence) {
      if (attrMeta.hasBaseline === false) {
        return { ...baseResult, waitingReason: 'uncalibrated' };
      }
      if (attrMeta.isCalibrated === false) {
        return { ...baseResult, waitingReason: 'uncalibrated' };
      }
    }
  }

  const metrics = calculatePersonalQuotaMetrics({
    totalUsed,
    reserved: rawReserved,
    safety: rawSafety,
    externalUsed: rawExternal,
    personalShare,
    warnThreshold,
    exceedAlertEnabled,
  });
  if (!metrics) {
    return { ...baseResult, waitingReason: 'no_quota_data' };
  }

  const hasRecal = Boolean(attrMeta?.hasPendingRecalibration);
  const hasMatureAttribution =
    !attrMeta ||
    typeof attrMeta !== 'object' ||
    totalUsed < 2.0 ||
    attrMeta.hasExternalUsage === true ||
    rawExternal >= PERSONAL_QUOTA_MIN_SEGMENT_PCT ||
    Number(attrMeta.rateSamples || 0) >= 5;
  return {
    ...baseResult,
    reliability: 'ready',
    waitingReason: null,
    isAlertEligible: !hasRecal && hasMatureAttribution,
    metrics,
  };
}

/**
 * 按用户配置的周期范围（仅周限 / 仅 5h / 两种同时管理）分别评估各独立配额池，
 * 严禁将不同模型池或不同周期窗口直接相加。
 */
export function evaluatePersonalQuotaPools(
  quotas,
  settings = null,
  { nowMs = Date.now(), isPending = false } = {}
) {
  const s = settings && typeof settings === 'object' ? settings : {};
  const enabled = normalizePersonalQuotaEnabled(s.personalQuotaEnabled);
  const scope = normalizePersonalQuotaScope(s.personalQuotaScope);
  const personalShare = normalizePersonalQuotaSharePct(s.personalQuotaSharePct);
  const otherShare = Number(Math.max(0, 100 - personalShare).toFixed(2));
  const warnThreshold = normalizePersonalQuotaWarnThresholdPct(s.personalQuotaWarnThresholdPct);
  const exceedAlertEnabled = normalizePersonalQuotaExceedAlertEnabled(
    s.personalQuotaExceedAlertEnabled
  );
  const desktopNotify = normalizePersonalQuotaDesktopNotify(s.personalQuotaDesktopNotify);
  const showOthers = normalizePersonalQuotaShowOthers(s.personalQuotaShowOthers);
  const detectExternal = s.detectExternalQuotaUsage === true;

  const rawPools = Array.isArray(quotas?.pools) ? quotas.pools : [];
  const hasUsablePool = (p) =>
    Boolean(
      p &&
        p.isAvailable !== false &&
        (p.usedPct != null ||
          p.remainingPct != null ||
          p.weeklyUsedPct != null ||
          p.weeklyRemainingPct != null)
    );
  const candidatePools =
    !isPending && rawPools.some(hasUsablePool) ? rawPools.filter(hasUsablePool) : rawPools;

  const targetWindows = scope === 'both' ? ['weekly', '5h'] : [scope];
  const entries = [];
  for (const pool of candidatePools) {
    if (!pool || typeof pool !== 'object') continue;
    const poolHas5h = pool.usedPct != null || pool.remainingFraction != null || pool.has5h === true;
    const poolHasWk =
      pool.weeklyUsedPct != null || pool.weeklyRemainingFraction != null || pool.hasWeekly === true;
    for (const win of targetWindows) {
      if (win === '5h' && !poolHas5h && poolHasWk && scope === 'both') continue;
      if (win === 'weekly' && !poolHasWk && poolHas5h && scope === 'both') continue;
      entries.push(
        evaluatePersonalQuotaWindow(pool, win, s, {
          quotasMeta: quotas?.meta || null,
          nowMs,
          isPending,
        })
      );
    }
  }

  return {
    enabled,
    scope,
    personalShare,
    otherShare,
    warnThreshold,
    exceedAlertEnabled,
    desktopNotify,
    showOthers,
    detectExternal,
    entries,
  };
}

/**
 * 格式化个人额度占比/告警百分比（去除无意义的尾随 `.0`，如 `65` -> `65`，`65.5` -> `65.5`，`47.69` -> `47.7`）。
 */
export function formatCleanPersonalQuotaPct(value, { withSymbol = false, maxDecimals = 1 } = {}) {
  const num = Number(value);
  if (!Number.isFinite(num)) return withSymbol ? '0%' : '0';
  const digits = Math.max(0, Math.min(2, Math.floor(Number(maxDecimals) || 0)));
  const str = formatFixedTrim(num, digits);
  return withSymbol ? `${str}%` : str;
}

/**
 * 生成个人额度预警/超额桌面通知文案（简体中文 / English）。
 */
export function formatPersonalQuotaNotificationCopy(alertEvent, settings = null) {
  const lang = String(settings?.language || 'auto').toLowerCase();
  const isZh = lang.startsWith('zh') || lang === 'auto';
  const poolLabel = String(alertEvent?.poolLabel || alertEvent?.poolKey || 'Quota');
  const is5h = alertEvent?.windowKind === '5h';
  const m = alertEvent?.metrics || {};
  const progressStr = formatCleanPersonalQuotaPct(m.selfProgress ?? 0);
  const selfUsedStr = formatCleanPersonalQuotaPct(m.selfUsed ?? 0);
  const shareStr = formatCleanPersonalQuotaPct(
    m.personalShare ?? DEFAULT_PERSONAL_QUOTA_SHARE_PCT,
    { maxDecimals: 2 }
  );
  const remStr = formatCleanPersonalQuotaPct(m.selfRemaining ?? 0);
  const overageNum = Number(m.selfOverage || 0);
  const overageStr = formatCleanPersonalQuotaPct(overageNum);

  if (alertEvent?.level === 'exceeded') {
    if (isZh) {
      const winZh = is5h ? '5 小时' : '周';
      const overagePart = overageNum >= 0.05 ? `（已超额 ${overageStr}%）` : '';
      return {
        title: `${poolLabel} 个人${winZh}额度已用完`,
        body: `你已用完分配的 ${shareStr}% 额度${overagePart}，请注意为其他家庭成员保留额度。`,
      };
    }
    const winEn = is5h ? '5h' : 'Weekly';
    const overagePart = overageNum >= 0.05 ? ` (+${overageStr}% over)` : '';
    return {
      title: `${poolLabel} Personal ${winEn} Quota Reached`,
      body: `You have used your allocated ${shareStr}% share${overagePart}. Please leave remaining quota for other family members.`,
    };
  }

  if (isZh) {
    const winZh = is5h ? '5 小时' : '周';
    return {
      title: `${poolLabel} ${winZh}额度预警`,
      body: `你已使用个人预算的 ${progressStr}%，已消耗家庭额度 ${selfUsedStr}% / ${shareStr}%，个人剩余 ${remStr}%。`,
    };
  }
  const winEn = is5h ? '5h' : 'Weekly';
  return {
    title: `${poolLabel} ${winEn} Quota Warning`,
    body: `You have used ${progressStr}% of your personal budget (${selfUsedStr}% / ${shareStr}% of family quota), with ${remStr}% remaining.`,
  };
}
