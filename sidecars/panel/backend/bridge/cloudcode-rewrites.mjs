/**
 * @fileoverview CloudCode 上游响应与生成请求的无状态归一化、脱敏嗅探及实验参数改写辅助函数 (`cloudcode-rewrites.mjs`)。
 */

import { createHash } from 'node:crypto';
import {
  countDeveloperExperimentOverrides,
  normalizeDeveloperExperimentOverrides,
} from '../settings/schema.mjs';

const CC_PROXY_CHECKPOINTER_KEY = 'CASCADE_USE_EXPERIMENT_CHECKPOINTER';
const CC_PROXY_CHECKPOINTER_PREFIX = `${CC_PROXY_CHECKPOINTER_KEY}/`;
const CC_PROXY_RAW_CATALOG_MAX_MODELS = 128;
const CC_PROXY_RAW_CATALOG_MAX_EXPS = 96;
const CC_PROXY_MAX_SYS_PROMPT_CHARS = 24 * 1024;

export function cloneBoundedUpstreamModelsCatalog(modelsMap) {
  if (!modelsMap || typeof modelsMap !== 'object' || Array.isArray(modelsMap)) {
    return null;
  }
  const out = {};
  let modelCount = 0;
  for (const [modelKey, entry] of Object.entries(modelsMap)) {
    if (modelCount >= CC_PROXY_RAW_CATALOG_MAX_MODELS) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rawExps = entry?.modelExperiments?.experiments;
    const clonedExps = {};
    if (rawExps && typeof rawExps === 'object' && !Array.isArray(rawExps)) {
      let expCount = 0;
      for (const [expKey, expVal] of Object.entries(rawExps)) {
        if (expCount >= CC_PROXY_RAW_CATALOG_MAX_EXPS) break;
        if (expVal && typeof expVal === 'object' && !Array.isArray(expVal)) {
          clonedExps[expKey] = { ...expVal };
        } else {
          clonedExps[expKey] = expVal;
        }
        expCount += 1;
      }
    }
    out[modelKey] = {
      model: typeof entry.model === 'string' ? entry.model : '',
      displayName: typeof entry.displayName === 'string' ? entry.displayName : '',
      maxTokens: Number.isFinite(entry.maxTokens) ? entry.maxTokens : undefined,
      maxOutputTokens: Number.isFinite(entry.maxOutputTokens) ? entry.maxOutputTokens : undefined,
      thinkingLevel: Number.isFinite(entry.thinkingLevel) ? entry.thinkingLevel : undefined,
      disabled: entry.disabled === true,
      tagTitle: typeof entry.tagTitle === 'string' ? entry.tagTitle : '',
      tagDescription: typeof entry.tagDescription === 'string' ? entry.tagDescription : '',
      ignoreExperiments: Array.isArray(entry.ignoreExperiments)
        ? entry.ignoreExperiments.slice(0, CC_PROXY_RAW_CATALOG_MAX_EXPS).map((x) => String(x || ''))
        : [],
      modelExperiments: { experiments: clonedExps },
    };
    modelCount += 1;
  }
  return out;
}

function parseCcProxyPositiveLimit(rawValue) {
  const num = Number(rawValue);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

/**
 * 从模型目录（`GetAvailableModels` 或 `/v1internal:fetchAvailableModels` 的 `models` 映射）中
 * 提取各模型上游原始的 `CASCADE_USE_EXPERIMENT_CHECKPOINTER.max_token_limit`。
 *
 * @param {Record<string, any>|null|undefined} modelsMap
 * @returns {Record<string, number>}
 */
export function extractUpstreamCheckpointDefaults(modelsMap) {
  const defaultsByModelId = {};
  if (!modelsMap || typeof modelsMap !== 'object' || Array.isArray(modelsMap)) {
    return defaultsByModelId;
  }
  for (const entry of Object.values(modelsMap)) {
    const modelId = typeof entry?.model === 'string' ? entry.model.trim() : '';
    if (!modelId) continue;
    const rawStr = entry?.modelExperiments?.experiments?.[CC_PROXY_CHECKPOINTER_KEY]?.stringValue;
    if (typeof rawStr !== 'string' || !rawStr.trim()) continue;
    try {
      const parsed = JSON.parse(rawStr);
      const lim = parseCcProxyPositiveLimit(parsed?.max_token_limit ?? parsed?.maxTokenLimit);
      if (lim !== null) {
        defaultsByModelId[modelId] = lim;
      }
    } catch {
      // 忽略非法 JSON
    }
  }
  return defaultsByModelId;
}

/**
 * 按解析后的 `rulesByModelId`（键为 `MODEL_*` 枚举 ID，值为数值 token 上限或命名档位）
 * 原地改写 `/v1internal:fetchAvailableModels` 响应体中的 `CASCADE_USE_EXPERIMENT_CHECKPOINTER`
 * 与开发者实验覆盖项。
 *
 * @param {any} fetchResp
 * @param {Record<string, number|string>} rulesByModelId
 * @param {Record<string, any>} [developerOverrides]
 * @returns {{ modified: boolean, applied: Array<{ modelKey: string, modelId: string, prevLimit: number|null, nextRule: number|string }>, devApplied: Array<{ modelKey: string, modelId: string }>, defaultsByModelId: Record<string, number> }}
 */
export function rewriteFetchAvailableModelsPayload(
  fetchResp,
  rulesByModelId,
  developerOverrides = {}
) {
  const models = fetchResp?.models;
  const defaultsByModelId = extractUpstreamCheckpointDefaults(models);
  const cleanDevOverrides = normalizeDeveloperExperimentOverrides(developerOverrides);
  const hasDevOverrides = countDeveloperExperimentOverrides(cleanDevOverrides) > 0;
  const hasContextRules = Boolean(
    rulesByModelId &&
      typeof rulesByModelId === 'object' &&
      !Array.isArray(rulesByModelId) &&
      Object.keys(rulesByModelId).length > 0
  );
  if (
    !models ||
    typeof models !== 'object' ||
    Array.isArray(models) ||
    (!hasContextRules && !hasDevOverrides)
  ) {
    return { modified: false, applied: [], devApplied: [], defaultsByModelId };
  }

  const applied = [];
  if (hasContextRules) {
    for (const [modelKey, entry] of Object.entries(models)) {
      if (!entry || typeof entry !== 'object') continue;
      const modelId = typeof entry.model === 'string' ? entry.model.trim() : '';
      if (!modelId || !Object.prototype.hasOwnProperty.call(rulesByModelId, modelId)) continue;
      const rule = rulesByModelId[modelId];
      const isNumericRule = typeof rule === 'number' && Number.isSafeInteger(rule) && rule > 0;
      const isNamedRule = typeof rule === 'string' && rule.trim().length > 0;
      if (!isNumericRule && !isNamedRule) continue;

      if (!entry.modelExperiments || typeof entry.modelExperiments !== 'object') {
        entry.modelExperiments = {};
      }
      if (
        !entry.modelExperiments.experiments ||
        typeof entry.modelExperiments.experiments !== 'object'
      ) {
        entry.modelExperiments.experiments = {};
      }
      const expMap = entry.modelExperiments.experiments;
      const ckKeys = Object.keys(expMap).filter(
        (k) => k === CC_PROXY_CHECKPOINTER_KEY || k.startsWith(CC_PROXY_CHECKPOINTER_PREFIX)
      );
      if (!ckKeys.includes(CC_PROXY_CHECKPOINTER_KEY)) {
        ckKeys.unshift(CC_PROXY_CHECKPOINTER_KEY);
      }

      const prevLimit = defaultsByModelId[modelId] ?? null;
      if (isNumericRule) {
        for (const ckKey of ckKeys) {
          const prevRaw = expMap[ckKey]?.stringValue;
          let ckObj = {};
          if (typeof prevRaw === 'string' && prevRaw.trim()) {
            try {
              const parsed = JSON.parse(prevRaw);
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                ckObj = parsed;
              }
            } catch {
              ckObj = {};
            }
          }
          ckObj.max_token_limit = String(rule);
          delete ckObj.maxTokenLimit;
          expMap[ckKey] = {
            ...(expMap[ckKey] && typeof expMap[ckKey] === 'object' ? expMap[ckKey] : {}),
            stringValue: JSON.stringify(ckObj),
          };
        }
      } else {
        const variantKey = `${CC_PROXY_CHECKPOINTER_PREFIX}context-window_${rule.trim()}`;
        const variantRaw = expMap[variantKey]?.stringValue;
        if (typeof variantRaw !== 'string' || !variantRaw.trim()) {
          continue;
        }
        for (const ckKey of ckKeys) {
          expMap[ckKey] = {
            ...(expMap[ckKey] && typeof expMap[ckKey] === 'object' ? expMap[ckKey] : {}),
            stringValue: variantRaw,
          };
        }
      }

      if (Array.isArray(entry.ignoreExperiments)) {
        entry.ignoreExperiments = entry.ignoreExperiments.filter(
          (x) =>
            x !== CC_PROXY_CHECKPOINTER_KEY &&
            !String(x || '').startsWith(CC_PROXY_CHECKPOINTER_PREFIX) &&
            x !== 'checkpoint-variant'
        );
      }

      applied.push({ modelKey, modelId, prevLimit, nextRule: rule });
    }
  }

  const devApplied = [];
  if (hasDevOverrides) {
    const globalSpec = cleanDevOverrides['*'] || null;
    for (const [modelKey, entry] of Object.entries(models)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const modelId = typeof entry.model === 'string' ? entry.model.trim() : '';
      const keySpec = cleanDevOverrides[modelKey] || null;
      const enumSpec =
        modelId && modelId !== modelKey ? cleanDevOverrides[modelId] || null : null;
      const specs = [globalSpec, keySpec, enumSpec].filter(Boolean);
      if (specs.length === 0) continue;

      let modelTouched = false;
      for (const spec of specs) {
        if (spec.unignore.length > 0 && Array.isArray(entry.ignoreExperiments)) {
          const beforeLen = entry.ignoreExperiments.length;
          if (spec.unignore.includes('*')) {
            entry.ignoreExperiments = [];
          } else {
            const unignoreSet = new Set(spec.unignore);
            entry.ignoreExperiments = entry.ignoreExperiments.filter(
              (item) => !unignoreSet.has(String(item || ''))
            );
          }
          if (entry.ignoreExperiments.length !== beforeLen) {
            modelTouched = true;
          }
        }

        const expEntries = Object.entries(spec.experiments);
        if (expEntries.length === 0) continue;
        for (const [expKey, rule] of expEntries) {
          if (rule.mode === 'delete') {
            if (
              entry.modelExperiments?.experiments &&
              Object.prototype.hasOwnProperty.call(entry.modelExperiments.experiments, expKey)
            ) {
              delete entry.modelExperiments.experiments[expKey];
              modelTouched = true;
            }
            continue;
          }

          if (!entry.modelExperiments || typeof entry.modelExperiments !== 'object') {
            entry.modelExperiments = {};
          }
          if (
            !entry.modelExperiments.experiments ||
            typeof entry.modelExperiments.experiments !== 'object'
          ) {
            entry.modelExperiments.experiments = {};
          }
          const expMap = entry.modelExperiments.experiments;
          const prevCell =
            expMap[expKey] && typeof expMap[expKey] === 'object' && !Array.isArray(expMap[expKey])
              ? expMap[expKey]
              : {};
          const nextCell = {};
          if (rule.valueType === 'bool') {
            nextCell.boolValue = rule.value === 'true';
          } else if (rule.valueType === 'int') {
            if (Object.prototype.hasOwnProperty.call(prevCell, 'numValue')) {
              nextCell.numValue = Number(rule.value);
            } else {
              nextCell.intValue =
                typeof prevCell.intValue === 'number' ? Number(rule.value) : String(rule.value);
            }
          } else if (rule.valueType === 'double') {
            if (Object.prototype.hasOwnProperty.call(prevCell, 'numValue')) {
              nextCell.numValue = Number(rule.value);
            } else {
              nextCell.doubleValue = Number(rule.value);
            }
          } else {
            nextCell.stringValue = String(rule.value ?? '');
          }
          expMap[expKey] = nextCell;
          if (Array.isArray(entry.ignoreExperiments)) {
            entry.ignoreExperiments = entry.ignoreExperiments.filter(
              (item) => String(item || '') !== expKey
            );
          }
          modelTouched = true;
        }
      }

      if (modelTouched) {
        devApplied.push({ modelKey, modelId: modelId || modelKey });
      }
    }
  }

  return {
    modified: applied.length > 0 || devApplied.length > 0,
    applied,
    devApplied,
    defaultsByModelId,
  };
}

export function rewriteListExperimentsPayload(listResp, developerOverrides = {}) {
  if (!listResp || typeof listResp !== 'object' || Array.isArray(listResp)) {
    return { modified: false, appliedCount: 0, rawFlags: [] };
  }
  const rawList = Array.isArray(listResp.flags) ? listResp.flags : [];
  const rawFlags = [];
  for (const f of rawList.slice(0, 256)) {
    if (!f || typeof f !== 'object' || typeof f.name !== 'string') continue;
    const cleanName = f.name.trim();
    if (!cleanName) continue;
    let valType = 'string';
    let valStr = '';
    if (typeof f.boolValue === 'boolean') {
      valType = 'bool';
      valStr = f.boolValue ? 'true' : 'false';
    } else if (f.intValue !== undefined && f.intValue !== null) {
      valType = 'int';
      valStr = String(f.intValue);
    } else if (typeof f.floatValue === 'number') {
      valType = 'double';
      valStr = String(f.floatValue);
    } else if (typeof f.stringValue === 'string') {
      valType = 'string';
      valStr = f.stringValue;
    } else if (Array.isArray(f.stringListValue?.values)) {
      valType = 'json';
      valStr = JSON.stringify(f.stringListValue.values);
    } else if (Array.isArray(f.int32ListValue?.values)) {
      valType = 'json';
      valStr = JSON.stringify(f.int32ListValue.values);
    }
    rawFlags.push({ name: cleanName, valueType: valType, value: valStr });
  }

  const cleanDev = normalizeDeveloperExperimentOverrides(developerOverrides);
  const globalSpec = cleanDev['*'];
  if (!globalSpec) {
    return { modified: false, appliedCount: 0, rawFlags };
  }

  const expEntries = Object.entries(globalSpec.experiments || {});
  const unignoreSet = new Set(globalSpec.unignore || []);
  if (expEntries.length === 0 && unignoreSet.size === 0) {
    return { modified: false, appliedCount: 0, rawFlags };
  }

  let modified = false;
  let appliedCount = 0;
  let nextFlags = Array.isArray(listResp.flags) ? [...listResp.flags] : [];

  if (Array.isArray(listResp.filteredFlags) && unignoreSet.size > 0) {
    const beforeLen = listResp.filteredFlags.length;
    listResp.filteredFlags = unignoreSet.has('*')
      ? []
      : listResp.filteredFlags.filter((it) => !unignoreSet.has(String(it?.name || '')));
    if (listResp.filteredFlags.length !== beforeLen) {
      modified = true;
    }
  }

  for (const [expKey, rule] of expEntries) {
    if (rule.mode === 'delete') {
      const filtered = nextFlags.filter((it) => String(it?.name || '') !== expKey);
      if (filtered.length !== nextFlags.length) {
        nextFlags = filtered;
        modified = true;
        appliedCount += 1;
      }
      continue;
    }
    const nextEntry = { name: expKey };
    if (rule.valueType === 'bool') {
      nextEntry.boolValue = rule.value === 'true';
    } else if (rule.valueType === 'int') {
      nextEntry.intValue = String(rule.value);
    } else if (rule.valueType === 'double') {
      nextEntry.floatValue = Number(rule.value);
    } else {
      nextEntry.stringValue = String(rule.value ?? '');
    }
    const existIdx = nextFlags.findIndex((it) => String(it?.name || '') === expKey);
    if (existIdx >= 0) {
      nextFlags[existIdx] = nextEntry;
    } else {
      nextFlags.push(nextEntry);
    }
    if (Array.isArray(listResp.filteredFlags)) {
      listResp.filteredFlags = listResp.filteredFlags.filter(
        (it) => String(it?.name || '') !== expKey
      );
    }
    modified = true;
    appliedCount += 1;
  }

  if (modified) {
    listResp.flags = nextFlags;
  }
  return { modified, appliedCount, rawFlags };
}

export function extractSanitizedGenerateRequestSummary(parsed, endpointName = 'streamGenerateContent') {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const inner =
    parsed.request && typeof parsed.request === 'object' && !Array.isArray(parsed.request)
      ? parsed.request
      : parsed;
  const rawModel = String(parsed.model || inner.model || 'unknown')
    .replace(/^models\//, '')
    .trim();
  const model = rawModel || 'unknown';

  const sysObj =
    inner.systemInstruction ??
    inner.system_instruction ??
    parsed.systemInstruction ??
    parsed.system_instruction ??
    null;
  let sysText = '';
  if (typeof sysObj === 'string') {
    sysText = sysObj;
  } else if (sysObj && typeof sysObj === 'object' && Array.isArray(sysObj.parts)) {
    sysText = sysObj.parts
      .map((p) => (typeof p?.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join('\n\n');
  }

  const toolNames = [];
  const seenTools = new Set();
  const rawTools = Array.isArray(inner.tools) ? inner.tools : [];
  for (const toolGroup of rawTools) {
    if (!toolGroup || typeof toolGroup !== 'object') continue;
    const decls = Array.isArray(toolGroup.functionDeclarations)
      ? toolGroup.functionDeclarations
      : Array.isArray(toolGroup.function_declarations)
        ? toolGroup.function_declarations
        : [];
    for (const fn of decls) {
      const fnName = String(fn?.name || '').trim();
      if (fnName && !seenTools.has(fnName) && toolNames.length < 120) {
        seenTools.add(fnName);
        toolNames.push(fnName);
      }
    }
    for (const builtinTool of ['googleSearch', 'urlContext', 'codeExecution']) {
      if (toolGroup[builtinTool] && !seenTools.has(builtinTool) && toolNames.length < 120) {
        seenTools.add(builtinTool);
        toolNames.push(builtinTool);
      }
    }
  }

  const gen =
    (inner.generationConfig && typeof inner.generationConfig === 'object'
      ? inner.generationConfig
      : inner.generation_config && typeof inner.generation_config === 'object'
        ? inner.generation_config
        : {}) || {};
  const thinkCfg = gen.thinkingConfig || gen.thinking_config || {};
  const generationConfig = {};
  if (Number.isFinite(Number(gen.maxOutputTokens ?? gen.max_output_tokens))) {
    generationConfig.maxOutputTokens = Number(gen.maxOutputTokens ?? gen.max_output_tokens);
  }
  if (Number.isFinite(Number(gen.temperature))) {
    generationConfig.temperature = Number(gen.temperature);
  }
  const thinkBudget = thinkCfg.thinkingBudget ?? thinkCfg.thinking_budget;
  if (thinkBudget !== undefined && thinkBudget !== null) {
    generationConfig.thinkingBudget = Number(thinkBudget);
  }
  const thinkLevel = thinkCfg.thinkingLevel ?? thinkCfg.thinking_level;
  if (thinkLevel !== undefined && thinkLevel !== null && thinkLevel !== '') {
    generationConfig.thinkingLevel = String(thinkLevel);
  }

  if (!sysText && toolNames.length === 0 && Object.keys(generationConfig).length === 0) {
    return null;
  }

  return {
    model,
    endpoint: endpointName,
    capturedAtMs: Date.now(),
    systemPromptChars: sysText.length,
    systemPromptHash: sysText
      ? createHash('sha256').update(sysText).digest('hex').slice(0, 12)
      : '',
    systemPromptTruncated: sysText.length > CC_PROXY_MAX_SYS_PROMPT_CHARS,
    systemPromptText: sysText.slice(0, CC_PROXY_MAX_SYS_PROMPT_CHARS),
    toolCount: toolNames.length,
    toolNames,
    generationConfig,
  };
}

export function extractPassivePolicySnapshotPatch(methodName, parsed, capturedAtMs = Date.now()) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (methodName === 'loadCodeAssist') {
    return {
      loadCodeAssist: {
        capturedAtMs,
        tierId: String(parsed?.currentTier?.id || parsed?.currentTier?.name || ''),
        allowedTiers: Array.isArray(parsed?.allowedTiers) ? parsed.allowedTiers.length : 0,
      },
    };
  }
  if (methodName === 'listModelConfigs') {
    return {
      listModelConfigs: {
        capturedAtMs,
        defaultModel: String(
          parsed?.defaultAgentModelConfig?.model ||
            parsed?.defaultAgentModelConfig?.displayName ||
            ''
        ),
        allowedCount: Array.isArray(parsed?.allowedModelConfigs)
          ? parsed.allowedModelConfigs.length
          : 0,
      },
    };
  }
  if (methodName === 'battleModeOverrides') {
    return {
      battleModeOverrides: {
        capturedAtMs,
        shouldOverride: Boolean(parsed?.shouldOverride),
        overrideModelIds: Array.isArray(parsed?.overrideModelIds)
          ? parsed.overrideModelIds.slice(0, 12).map((x) => String(x || ''))
          : [],
      },
    };
  }
  if (methodName === 'fetchCodeCustomizationState') {
    return {
      fetchCodeCustomizationState: {
        capturedAtMs,
        keys: Object.keys(parsed).slice(0, 16),
      },
    };
  }
  return null;
}

export function buildObservedCloudCodeTrafficSnapshot({
  blockedTelemetryCount = 0,
  rewrittenRequestsCount = 0,
  endpointStatsMap,
  observedPromptsMap,
  upstreamListExperiments = null,
  observedPolicies = {},
} = {}) {
  const endpoints = endpointStatsMap
    ? Array.from(endpointStatsMap.values())
        .map((e) => ({ ...e }))
        .sort((a, b) => b.count - a.count || b.lastAtMs - a.lastAtMs)
    : [];
  const prompts = observedPromptsMap
    ? Array.from(observedPromptsMap.values())
        .map((p) => ({
          ...p,
          toolNames: [...p.toolNames],
          generationConfig: { ...p.generationConfig },
        }))
        .sort((a, b) => b.capturedAtMs - a.capturedAtMs)
    : [];
  return {
    blockedTelemetryCount,
    rewrittenRequestsCount,
    observedPromptsCount: prompts.length,
    endpoints,
    prompts,
    cloudExperiments: upstreamListExperiments
      ? {
          capturedAtMs: upstreamListExperiments.capturedAtMs,
          experimentIds: [...upstreamListExperiments.experimentIds],
          filteredFlagsCount: upstreamListExperiments.filteredFlagsCount,
          flags: upstreamListExperiments.flags.map((f) => ({ ...f })),
        }
      : null,
    policySnapshots: { ...observedPolicies },
  };
}

export function sanitizeCcProxyRules(rulesByModelId) {
  const out = {};
  if (!rulesByModelId || typeof rulesByModelId !== 'object' || Array.isArray(rulesByModelId)) {
    return out;
  }
  for (const [modelId, value] of Object.entries(rulesByModelId)) {
    if (!modelId) continue;
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
      out[modelId] = value;
    } else if (typeof value === 'string' && value.trim().length > 0) {
      out[modelId] = value.trim();
    }
  }
  return out;
}

export function canonicalizeCcProxyRules(rules) {
  const keys = Object.keys(rules).sort();
  return JSON.stringify(keys.map((k) => [k, rules[k]]));
}

export function decompressCcProxyBody(zlib, buf, encoding) {
  const enc = String(encoding || '').toLowerCase();
  if (enc.includes('gzip')) return zlib.gunzipSync(buf);
  if (enc.includes('deflate')) return zlib.inflateSync(buf);
  if (enc.includes('br')) return zlib.brotliDecompressSync(buf);
  return buf;
}

const CC_UPLOAD_MAX_ACTIVE = 16;
const CC_UPLOAD_SNIFF_LIMIT_BYTES = 16 * 1024;
const CC_UPLOAD_SPEED_WINDOW_MS = 1500;
const CC_UPLOAD_STALE_MS = 10 * 60_000;
const CC_UPLOAD_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CC_UPLOAD_BODY_UUID_RE =
  /"(?:cascade_id|cascadeId|session_id|sessionId)"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i;

function ccUploadReadHeaderCascadeId(headers) {
  if (!headers || typeof headers !== 'object') return '';
  const keys = ['x-cascade-id', 'x-session-id', 'x-goog-session-id', 'x-antigravity-cascade-id'];
  for (const key of keys) {
    const raw = String(headers[key] || '').trim();
    if (raw && CC_UPLOAD_UUID_RE.test(raw)) {
      return raw.toLowerCase();
    }
  }
  return '';
}

export function formatCloudCodeUploadBytes(rawBytes) {
  const bytes = Math.max(0, Number(rawBytes || 0));
  if (!Number.isFinite(bytes) || bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)} KB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    const mb = bytes / (1024 * 1024);
    return `${mb >= 100 ? Math.round(mb) : mb.toFixed(mb >= 10 ? 1 : 2)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function createCloudCodeUploadTracker({
  sampleIntervalMs = 250,
  staleTimeoutMs = CC_UPLOAD_STALE_MS,
  nowFn = () => Date.now(),
  setIntervalFn = typeof setInterval === 'function' ? setInterval : null,
  clearIntervalFn = typeof clearInterval === 'function' ? clearInterval : null,
} = {}) {
  const activeMap = new Map();
  let seq = 0;
  let sampleTimer = null;

  function stopTimerIfIdle() {
    if (activeMap.size === 0 && sampleTimer) {
      if (typeof clearIntervalFn === 'function') {
        clearIntervalFn(sampleTimer);
      }
      sampleTimer = null;
    }
  }

  function sampleEntry(entry, now) {
    if (!entry || entry.finished) return;
    if (entry.phase !== 'uploading') return;
    const sock = entry.socket;
    if (!sock) return;

    if (!entry.headerBytes && typeof entry.upReq?._header === 'string' && entry.upReq._header) {
      entry.headerBytes = Buffer.byteLength(entry.upReq._header, 'utf8');
    }
    const rawWritten = Math.max(
      0,
      Number(sock.bytesWritten || 0) - entry.socketStartBytesWritten
    );
    const parentQueued =
      sock._parent && sock._parent !== sock
        ? Math.max(0, Number(sock._parent.writableLength || 0))
        : 0;
    const pendingQueue =
      Math.max(0, Number(sock.writableLength || 0)) +
      parentQueued +
      Math.max(0, Number(entry.upReq?.writableLength || 0));
    const flushed = Math.max(0, rawWritten - entry.headerBytes - pendingQueue);
    const capped = entry.totalBytes != null ? Math.min(entry.totalBytes, flushed) : flushed;
    entry.uploadedBytes = Math.max(entry.uploadedBytes, capped);

    const lastSample = entry.samples[entry.samples.length - 1];
    if (!lastSample || now > lastSample.ts) {
      entry.samples.push({ ts: now, bytes: entry.uploadedBytes });
    } else {
      lastSample.bytes = entry.uploadedBytes;
    }
    const cutoff = now - CC_UPLOAD_SPEED_WINDOW_MS;
    while (entry.samples.length > 2 && entry.samples[1].ts <= cutoff) {
      entry.samples.shift();
    }
    const anchor = entry.samples[0];
    const dtSec = anchor ? (now - anchor.ts) / 1000 : 0;
    if (dtSec >= 0.15) {
      entry.speedBytesPerSec = Math.max(
        0,
        Math.round((entry.uploadedBytes - anchor.bytes) / dtSec)
      );
    }

    if (entry.upReqFinished && pendingQueue === 0 && (entry.inboundEnded || entry.totalBytes != null)) {
      if (entry.totalBytes != null) {
        entry.uploadedBytes = entry.totalBytes;
      } else if (entry.inboundBytes > 0) {
        entry.totalBytes = entry.inboundBytes;
        entry.uploadedBytes = entry.inboundBytes;
      }
      entry.phase = 'ttft';
      entry.uploadDoneAtMs = now;
      entry.speedBytesPerSec = 0;
    }
  }

  function cleanupEntry(entry) {
    if (!entry || entry.finished) return;
    entry.finished = true;
    if (entry.socket && entry.onSocketDrain) {
      try {
        entry.socket.off?.('drain', entry.onSocketDrain);
      } catch {}
    }
    entry.onSocketDrain = null;
    entry.socket = null;
    entry.upReq = null;
    entry.sniffedHead = '';
    activeMap.delete(entry.id);
    stopTimerIfIdle();
  }

  function sampleAll(now = nowFn()) {
    for (const entry of Array.from(activeMap.values())) {
      if (now - entry.startedAtMs > staleTimeoutMs) {
        cleanupEntry(entry);
        continue;
      }
      sampleEntry(entry, now);
    }
  }

  function ensureTimerStarted() {
    if (
      sampleTimer ||
      activeMap.size === 0 ||
      !(sampleIntervalMs > 0) ||
      typeof setIntervalFn !== 'function'
    ) {
      return;
    }
    sampleTimer = setIntervalFn(() => {
      sampleAll(nowFn());
    }, sampleIntervalMs);
    sampleTimer?.unref?.();
  }

  function startUpload({ endpointName = 'streamGenerateContent', contentLength = null, headers = null } = {}) {
    const startMs = nowFn();
    while (activeMap.size >= CC_UPLOAD_MAX_ACTIVE) {
      const oldest = activeMap.values().next().value;
      if (!oldest) break;
      cleanupEntry(oldest);
    }
    const parsedTotal = Number(contentLength);
    const totalBytes = Number.isFinite(parsedTotal) && parsedTotal > 0 ? Math.floor(parsedTotal) : null;
    const reqEncoding = String(headers?.['content-encoding'] || '').trim().toLowerCase();
    const initialCid = ccUploadReadHeaderCascadeId(headers);
    const id = `up_${++seq}`;
    const entry = {
      id,
      endpoint: String(endpointName || 'streamGenerateContent'),
      phase: 'uploading',
      startedAtMs: startMs,
      uploadDoneAtMs: 0,
      totalBytes,
      inboundBytes: 0,
      inboundEnded: false,
      uploadedBytes: 0,
      speedBytesPerSec: 0,
      cascadeId: initialCid,
      sniffedHead: '',
      sniffDone: Boolean(initialCid) || Boolean(reqEncoding && reqEncoding !== 'identity'),
      socket: null,
      upReq: null,
      onSocketDrain: null,
      socketStartBytesWritten: 0,
      headerBytes: 0,
      upReqFinished: false,
      samples: [{ ts: startMs, bytes: 0 }],
      finished: false,
    };
    activeMap.set(id, entry);
    ensureTimerStarted();

    return {
      id,
      onInboundChunk(chunk) {
        if (entry.finished || !chunk) return;
        const len = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk), 'utf8');
        entry.inboundBytes += len;
        if (!entry.sniffDone) {
          const remaining = CC_UPLOAD_SNIFF_LIMIT_BYTES - entry.sniffedHead.length;
          if (remaining > 0) {
            const text = Buffer.isBuffer(chunk)
              ? chunk.subarray(0, remaining).toString('utf8')
              : String(chunk).slice(0, remaining);
            entry.sniffedHead += text;
          }
          const m = CC_UPLOAD_BODY_UUID_RE.exec(entry.sniffedHead);
          if (m && m[1]) {
            entry.cascadeId = m[1].toLowerCase();
            entry.sniffDone = true;
            entry.sniffedHead = '';
          } else if (
            entry.sniffedHead.length >= CC_UPLOAD_SNIFF_LIMIT_BYTES ||
            entry.inboundBytes >= CC_UPLOAD_SNIFF_LIMIT_BYTES
          ) {
            entry.sniffDone = true;
            entry.sniffedHead = '';
          }
        }
      },
      onInboundEnd() {
        if (entry.finished) return;
        entry.inboundEnded = true;
        entry.sniffDone = true;
        entry.sniffedHead = '';
        if (entry.totalBytes == null && entry.inboundBytes > 0) {
          entry.totalBytes = entry.inboundBytes;
        }
        sampleEntry(entry, nowFn());
      },
      attachUpstreamSocket(sock, upReq) {
        if (entry.finished || !sock) return;
        if (entry.socket && entry.onSocketDrain) {
          try {
            entry.socket.off?.('drain', entry.onSocketDrain);
          } catch {}
        }
        entry.socket = sock;
        entry.upReq = upReq || entry.upReq;
        entry.socketStartBytesWritten = Math.max(0, Number(sock.bytesWritten || 0));
        entry.onSocketDrain = () => sampleEntry(entry, nowFn());
        sock.on?.('drain', entry.onSocketDrain);
        sampleEntry(entry, nowFn());
      },
      onUpstreamFinish() {
        if (entry.finished) return;
        entry.upReqFinished = true;
        sampleEntry(entry, nowFn());
      },
      onUpstreamResponseHeaders(statusCode = 200) {
        if (entry.finished) return;
        if (Number(statusCode || 0) >= 400) {
          cleanupEntry(entry);
          return;
        }
        entry.upReqFinished = true;
        if (entry.totalBytes != null) {
          entry.uploadedBytes = entry.totalBytes;
        } else if (entry.inboundBytes > 0) {
          entry.totalBytes = entry.inboundBytes;
          entry.uploadedBytes = entry.inboundBytes;
        }
        entry.phase = 'ttft';
        if (!entry.uploadDoneAtMs) entry.uploadDoneAtMs = nowFn();
        entry.speedBytesPerSec = 0;
      },
      onFirstResponseChunk() {
        cleanupEntry(entry);
      },
      finish() {
        cleanupEntry(entry);
      },
    };
  }

  function getSnapshot(now = nowFn()) {
    sampleAll(now);
    const list = [];
    for (const entry of activeMap.values()) {
      const percent =
        entry.phase === 'ttft'
          ? 100
          : entry.totalBytes != null && entry.totalBytes > 0
            ? Math.min(99, Math.max(0, Math.floor((entry.uploadedBytes / entry.totalBytes) * 100)))
            : null;
      list.push({
        id: entry.id,
        endpoint: entry.endpoint,
        phase: entry.phase,
        uploadedBytes: entry.uploadedBytes,
        totalBytes: entry.totalBytes,
        percent,
        speedBytesPerSec: entry.phase === 'uploading' ? entry.speedBytesPerSec : 0,
        startedAtMs: entry.startedAtMs,
        uploadDoneAtMs: entry.uploadDoneAtMs || 0,
        ...(entry.cascadeId ? { cascadeId: entry.cascadeId } : {}),
      });
    }
    list.sort((a, b) => a.startedAtMs - b.startedAtMs);
    return list;
  }

  function clear() {
    for (const entry of Array.from(activeMap.values())) {
      cleanupEntry(entry);
    }
    stopTimerIfIdle();
  }

  return {
    startUpload,
    sampleAll,
    getSnapshot,
    clear,
  };
}

function ccUploadCanOverlayActivity(act) {
  if (!act || typeof act !== 'object') return true;
  if (act.phase === 'tool' || act.phase === 'waiting' || act.phase === 'compacting') {
    return false;
  }
  const sig = String(act.signature || '');
  if (sig.startsWith('responding:')) return false;
  if (sig.startsWith('thinking:') && String(act.detail || '').trim().length > 0) {
    return false;
  }
  return true;
}

export function buildUploadProgressLiveActivity(upload, prevActivity = null) {
  if (!upload || typeof upload !== 'object') return prevActivity;
  const taskSteps =
    prevActivity?.taskSteps && Number(prevActivity.taskSteps.total) > 0
      ? prevActivity.taskSteps
      : null;
  const uploadedBytes = Math.max(0, Number(upload.uploadedBytes || 0));
  const totalBytes =
    upload.totalBytes != null && Number.isFinite(Number(upload.totalBytes)) && Number(upload.totalBytes) > 0
      ? Math.floor(Number(upload.totalBytes))
      : null;
  const speedBps = Math.max(0, Number(upload.speedBytesPerSec || 0));
  const percent =
    upload.phase === 'ttft'
      ? 100
      : totalBytes != null
        ? Math.min(99, Math.max(0, Math.floor((uploadedBytes / totalBytes) * 100)))
        : null;
  const uploadProgress = {
    phase: upload.phase === 'ttft' ? 'ttft' : 'uploading',
    uploadedBytes,
    totalBytes,
    percent,
    speedBytesPerSec: upload.phase === 'ttft' ? 0 : speedBps,
  };
  const startedAtMs = Math.floor(Number(upload.startedAtMs || prevActivity?.startedAtMs || 0));

  if (upload.phase === 'ttft') {
    const doneBytes = totalBytes || uploadedBytes;
    const base = {
      phase: 'thinking',
      actionKey: 'waiting_response',
      waitingApproval: false,
      detailKey: doneBytes > 0 ? 'upload_completed' : '',
      label: '等待响应',
      detail: doneBytes > 0 ? `已传 ${formatCloudCodeUploadBytes(doneBytes)}` : '',
      stepProgress: '',
      startedAtMs,
      uploadProgress,
      signature: `upload-ttft:${upload.id}:${doneBytes}`,
    };
    return taskSteps ? { ...base, taskSteps } : base;
  }

  const sizePart =
    totalBytes != null
      ? `${formatCloudCodeUploadBytes(uploadedBytes)} / ${formatCloudCodeUploadBytes(totalBytes)}`
      : formatCloudCodeUploadBytes(uploadedBytes);
  const speedPart = speedBps > 0 ? ` · ${formatCloudCodeUploadBytes(speedBps)}/s` : '';
  const bytesBucket = Math.floor(uploadedBytes / 16384);
  const speedBucket = Math.floor(speedBps / 4096);
  const base = {
    phase: 'thinking',
    actionKey: 'uploading',
    waitingApproval: false,
    detailKey: '',
    label: '上传中',
    detail: `${sizePart}${speedPart}`,
    stepProgress: percent != null ? `${percent}%` : '',
    startedAtMs,
    uploadProgress,
    signature: `uploading:${upload.id}:${percent ?? 'u'}:${bytesBucket}:${speedBucket}`,
  };
  return taskSteps ? { ...base, taskSteps } : base;
}

const CC_UPLOAD_AGG_META_KEYS = [
  'agentId', 'agentKind', 'agentOrdinal', 'agentBadge', 'agentShortLabel',
  'agentRole', 'agentIndex', 'isMain', 'isSideQuestion', 'sideIndex', 'parallelCount',
];

function ccUploadCloneActiveConversationWithOverlays(activeConversation, overlaidByCidLower) {
  if (!activeConversation || typeof activeConversation !== 'object' || overlaidByCidLower.size === 0) {
    return activeConversation;
  }
  const activeMainCidLower = String(activeConversation.cascadeId || '').trim().toLowerCase();
  const nextMainAct = activeMainCidLower ? overlaidByCidLower.get(activeMainCidLower) : undefined;
  let activeChanged = nextMainAct !== undefined;
  const nextTopLiveActivity = nextMainAct !== undefined ? nextMainAct : activeConversation.liveActivity;

  let agentsChanged = false;
  let nextMainAgent = null;
  const origAgents = Array.isArray(activeConversation.agents) ? activeConversation.agents : null;
  let nextAgents = origAgents;
  if (origAgents && origAgents.length > 0) {
    nextAgents = origAgents.map((ag) => {
      if (!ag || typeof ag !== 'object') return ag;
      const agCidLower = String(ag.cascadeId || (ag.isMain ? activeMainCidLower : '')).trim().toLowerCase();
      const overlayAct = agCidLower ? overlaidByCidLower.get(agCidLower) : undefined;
      if (overlayAct === undefined) return ag;
      agentsChanged = true;
      const cloned = { ...ag, liveActivity: overlayAct };
      if (ag.isMain) nextMainAgent = cloned;
      return cloned;
    });
    if (agentsChanged) activeChanged = true;
    else nextAgents = origAgents;
  }

  let nextAggregated = activeConversation.aggregated;
  const agg = activeConversation.aggregated;
  if (agg && typeof agg === 'object') {
    const origMainAgent = origAgents ? origAgents.find((ag) => ag?.isMain) : null;
    if (origMainAgent && agg === origMainAgent) {
      if (nextMainAgent) {
        nextAggregated = nextMainAgent;
        activeChanged = true;
      }
    } else if (agg.isMain === true || agg.agentId === 'main') {
      if (nextMainAct !== undefined) {
        nextAggregated = { ...agg, liveActivity: nextMainAct };
        activeChanged = true;
      }
    } else {
      const aggAct = agg.liveActivity && typeof agg.liveActivity === 'object' ? agg.liveActivity : null;
      let aggTargetCidLower = activeMainCidLower;
      if (aggAct?.agentId) {
        const aggAgentId = String(aggAct.agentId);
        if (aggAgentId !== 'main' && aggAct.isMain !== true) {
          const matchedAg = origAgents?.find(
            (ag) =>
              ag &&
              (String(ag.agentId || '') === aggAgentId ||
                String(ag.cascadeId || '').toLowerCase() === aggAgentId.toLowerCase())
          );
          aggTargetCidLower = String(matchedAg?.cascadeId || aggAgentId).trim().toLowerCase();
        }
      }
      const aggOverlayAct = aggTargetCidLower ? overlaidByCidLower.get(aggTargetCidLower) : undefined;
      if (aggOverlayAct !== undefined) {
        const wrappedAggAct = { ...aggOverlayAct };
        if (aggAct) {
          for (const key of CC_UPLOAD_AGG_META_KEYS) {
            if (aggAct[key] !== undefined) wrappedAggAct[key] = aggAct[key];
          }
        }
        nextAggregated = { ...agg, liveActivity: wrappedAggAct };
        activeChanged = true;
      }
    }
  }

  if (!activeChanged) return activeConversation;
  return {
    ...activeConversation,
    liveActivity: nextTopLiveActivity,
    ...(origAgents ? { agents: nextAgents } : {}),
    ...(agg !== undefined ? { aggregated: nextAggregated } : {}),
  };
}

export function applyActiveUploadsToRunningViews(
  runningConversations,
  activeUploads,
  activeConversation = null
) {
  if (!Array.isArray(runningConversations) || !runningConversations.length) return activeConversation;
  if (!Array.isArray(activeUploads) || !activeUploads.length) return activeConversation;

  const targets = [];
  const targetsByLower = new Map();
  const knownConversationIds = new Set();
  const registerKnownId = (rawId) => {
    const lower = String(rawId || '').trim().toLowerCase();
    if (lower) knownConversationIds.add(lower);
    return lower;
  };
  if (activeConversation && typeof activeConversation === 'object') {
    registerKnownId(activeConversation.cascadeId);
    for (const ag of activeConversation.agents || []) registerKnownId(ag?.cascadeId);
  }

  const overlaidByCidLower = new Map();
  for (const conv of runningConversations) {
    if (!conv) continue;
    const cidLower = registerKnownId(conv.cascadeId);
    if (conv.isMainRunning) {
      const target = {
        cidLower,
        isSelected: Boolean(conv.isCurrentSelected),
        lastModifiedMs: Number(conv.lastModifiedMs || 0),
        getAct: () => conv.mainActivity,
        setAct: (next) => {
          conv.mainActivity = next;
          if (cidLower) overlaidByCidLower.set(cidLower, next);
        },
        matched: false,
      };
      targets.push(target);
      if (cidLower) targetsByLower.set(cidLower, target);
    }
    for (const sub of conv.subagents || []) {
      if (!sub) continue;
      const subLower = registerKnownId(sub.cascadeId);
      if (!sub.isRunning) continue;
      const target = {
        cidLower: subLower,
        isSelected: false,
        lastModifiedMs: Number(sub.lastModifiedMs || 0),
        getAct: () => sub.liveActivity,
        setAct: (next) => {
          sub.liveActivity = next;
          if (subLower) overlaidByCidLower.set(subLower, next);
        },
        matched: false,
      };
      targets.push(target);
      if (subLower) targetsByLower.set(subLower, target);
    }
  }
  if (targets.length === 0) return activeConversation;

  const remainingUploads = [];
  for (const upload of activeUploads) {
    const cidLower = String(upload?.cascadeId || '').trim().toLowerCase();
    const exact = cidLower ? targetsByLower.get(cidLower) : null;
    if (exact) {
      if (!exact.matched && ccUploadCanOverlayActivity(exact.getAct())) {
        exact.matched = true;
        exact.setAct(buildUploadProgressLiveActivity(upload, exact.getAct()));
      }
      continue;
    }
    if (cidLower && knownConversationIds.has(cidLower)) continue;
    remainingUploads.push(upload);
  }

  if (remainingUploads.length > 0) {
    const eligibleTargets = targets
      .filter((t) => !t.matched && ccUploadCanOverlayActivity(t.getAct()))
      .sort((a, b) => {
        const aWait = String(a.getAct()?.signature || '').startsWith('waiting-ttft:') ? 0 : 1;
        const bWait = String(b.getAct()?.signature || '').startsWith('waiting-ttft:') ? 0 : 1;
        if (aWait !== bWait) return aWait - bWait;
        if (a.isSelected !== b.isSelected) return a.isSelected ? -1 : 1;
        return b.lastModifiedMs - a.lastModifiedMs;
      });
    const pairCount = Math.min(remainingUploads.length, eligibleTargets.length);
    for (let i = 0; i < pairCount; i += 1) {
      const target = eligibleTargets[i];
      target.matched = true;
      target.setAct(buildUploadProgressLiveActivity(remainingUploads[i], target.getAct()));
    }
  }

  return ccUploadCloneActiveConversationWithOverlays(activeConversation, overlaidByCidLower);
}
