// OpenAI 호환 API(학습장 게이트웨이, OpenAI 공식 등)를 부르는 텍스트 전용 클라이언트.
// 학습장 게이트웨이는 음성 입력을 받지 않으므로 이 경로로는 대본(글)만 보낸다.
import { GATEWAY_MODEL_CATALOG } from "./constants.js";
import {
  isNetworkOrCorsError,
  isOpenAiProtocolDisallowedError,
  sortAllowedGatewayModels
} from "./utils.js";

const jsonModeUnsupportedKeys = new Set();

function getJsonModeCacheKey(baseUrl, modelId) {
  return `${String(baseUrl || "").trim()}::${String(modelId || "").trim()}`;
}

export function resetGatewayFeatureCache() {
  jsonModeUnsupportedKeys.clear();
}

export function isJsonModeUnsupportedCached(baseUrl, modelId) {
  return jsonModeUnsupportedKeys.has(getJsonModeCacheKey(baseUrl, modelId));
}

/** response_format(JSON 모드)을 모르는 게이트웨이면 400이 온다. 그때 한 번만 JSON 모드 없이 다시 보낸다. */
export function shouldRetryWithoutJsonMode({ status, useJsonMode }) {
  return status === 400 && Boolean(useJsonMode);
}

export function isLocalhostOrigin() {
  if (typeof window === "undefined") return false;
  const proto = window.location.protocol;
  const host = window.location.hostname;
  return (proto === "http:" || proto === "https:") && (host === "localhost" || host === "127.0.0.1");
}

/**
 * GitHub Pages처럼 로컬 프록시 없이 HTTPS로 열린 페이지인지. 이때는 공급자 API를 브라우저에서 직접 부른다
 * (Gemini·OpenAI 공식 주소는 브라우저 직접 호출을 허용한다).
 */
export function isHostedHttpsOrigin() {
  if (typeof window === "undefined" || !window.location) return false;
  return window.location.protocol === "https:" && !isLocalhostOrigin();
}

/**
 * 주소가 이미 버전 경로를 품은 OpenAI 호환 주소(예: Gemini의 .../v1beta/openai)면
 * 앱이 붙이는 "/v1"을 떼고 이어 붙인다. 그 밖의 게이트웨이는 그대로 둔다.
 */
export function resolveGatewayPath(baseUrl, path) {
  const normalizedPath = String(path || "").startsWith("/") ? String(path) : `/${path}`;
  if (/\/openai$/i.test(String(baseUrl || ""))) {
    return normalizedPath.replace(/^\/v1(?=\/)/i, "");
  }
  return normalizedPath;
}

export function buildGatewayFetchRequest({ path, baseUrl, localProxyAvailable, extraHeaders = {} }) {
  const normalizedPath = resolveGatewayPath(baseUrl, path);
  if (localProxyAvailable) {
    return {
      url: `/api/proxy${normalizedPath}`,
      headers: { ...extraHeaders, "X-Proxy-Target-Base": baseUrl },
      baseUrl
    };
  }
  return { url: `${baseUrl}${normalizedPath}`, headers: { ...extraHeaders }, baseUrl };
}

export function buildModelCandidates({ selectedModel, customModel = "", syncedModels = [] }) {
  const staticIds = GATEWAY_MODEL_CATALOG.map((m) => m.id);
  // 동기화한 목록(공급자가 실제로 가진 모델)을 먼저 시도한다. 직접 호출하면 카탈로그 이름이 없을 수 있다.
  const pool = Array.from(new Set([...syncedModels, ...staticIds]));
  if (selectedModel === "__custom__") {
    const custom = String(customModel || "").trim().replace(/^models\//, "");
    if (!custom) throw new Error("직접 입력할 모델 ID를 적어주세요.");
    return Array.from(new Set([custom, ...pool]));
  }
  if (!selectedModel || selectedModel === "auto") return pool;
  return [selectedModel, ...pool.filter((m) => m !== selectedModel)];
}

export function formatCorsOrNetworkMessage(baseUrl, rawErrMsg, localProxyAvailable) {
  // GitHub Pages처럼 프록시가 없는 페이지에서는 실행기 안내 대신 직접 연결 실패로 알린다.
  if (!localProxyAvailable && isHostedHttpsOrigin()) {
    return (
      `API(${baseUrl})에 브라우저에서 직접 연결하지 못했습니다. 인터넷 연결과 주소를 확인해 주세요.\n` +
      `학습장 게이트웨이처럼 브라우저 직접 호출(CORS)을 막는 주소는 이 페이지에서 쓸 수 없습니다. 내 PC에서 'node server.mjs'로 열거나 Gemini 키를 쓰세요.\n` +
      `(원인: ${rawErrMsg})`
    );
  }
  if (!localProxyAvailable) {
    return (
      `게이트웨이 API(${baseUrl})가 브라우저 직접 호출(CORS)을 차단했습니다.\n` +
      `해결 방법: 저장소 폴더에서 'node server.mjs'를 실행한 뒤 http://localhost:8765 로 열어 주세요.\n` +
      `(원인: ${rawErrMsg})`
    );
  }
  return (
    `로컬 프록시를 통한 게이트웨이 연결(${baseUrl}) 중 네트워크 오류가 발생했습니다. 인터넷 연결 또는 게이트웨이 상태를 확인해 주세요.\n` +
    `(원인: ${rawErrMsg})`
  );
}

export async function checkLocalProxyHealth() {
  if (!isLocalhostOrigin()) return { ok: false, runtime: "" };
  try {
    const res = await fetch("/api/health", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data && data.ok === true && data.proxy === true) {
      return { ok: true, runtime: data.runtime || "local" };
    }
  } catch {
    // 프록시 없음
  }
  return { ok: false, runtime: "" };
}

export async function fetchAvailableModels({ baseUrl, apiKey, localProxyAvailable }) {
  try {
    const reqInfo = buildGatewayFetchRequest({
      path: "/v1/models",
      baseUrl,
      localProxyAvailable,
      extraHeaders: { Authorization: `Bearer ${apiKey}` }
    });
    const res = await fetch(reqInfo.url, { method: "GET", headers: reqInfo.headers });
    if (!res.ok) {
      const errText = await res.text();
      const err = new Error(`HTTP ${res.status}: ${errText.slice(0, 220)}`);
      err.status = res.status;
      return {
        ok: false,
        status: res.status,
        models: [],
        error: err,
        isAuthError: res.status === 401 || res.status === 403,
        isWrongProtocol: isOpenAiProtocolDisallowedError(err),
        isCorsOrNetwork: false
      };
    }
    const data = await res.json();
    const rawIds = (data.data || data.models || []).map((m) => m.id || m.name || "");
    return { ok: true, status: res.status, models: sortAllowedGatewayModels(rawIds), error: null };
  } catch (err) {
    return {
      ok: false,
      status: err.status || null,
      models: [],
      error: err,
      isAuthError: false,
      isWrongProtocol: false,
      isCorsOrNetwork: isNetworkOrCorsError(err)
    };
  }
}

/**
 * 프롬프트를 chat messages 배열로 바꾼다.
 * - 문자열: user 메시지 하나
 * - { system, user }: 역할·규칙은 system, 자료는 user
 */
export function buildChatMessages(prompt) {
  const isSplit = prompt && typeof prompt === "object";
  const systemText = isSplit ? String(prompt.system || "").trim() : "";
  const userText = isSplit ? String(prompt.user || "").trim() : String(prompt || "");
  const messages = [];
  if (systemText) messages.push({ role: "system", content: systemText });
  messages.push({ role: "user", content: userText });
  return messages;
}

function extractMessageText(json) {
  const msgContent = json?.choices?.[0]?.message?.content;
  return Array.isArray(msgContent) ? msgContent.map((c) => c.text || "").join("") : (msgContent || "");
}

export async function callGatewayOpenAiEndpoint(args) {
  const { text } = await callGatewayOpenAiEndpointDetailed(args);
  return text;
}

/** callGatewayOpenAiEndpoint와 같지만 { text, usage, finishReason }을 돌려준다. */
export async function callGatewayOpenAiEndpointDetailed({
  baseUrl,
  apiKey,
  localProxyAvailable,
  modelId,
  prompt,
  options = {}
}) {
  const cacheKey = getJsonModeCacheKey(baseUrl, modelId);
  const useJsonMode = options.useJsonMode !== false && !jsonModeUnsupportedKeys.has(cacheKey);
  const isJsonFallbackRetry = Boolean(options._isJsonFallbackRetry);

  const bodyObj = {
    model: modelId,
    temperature: options.temperature ?? 0.3,
    messages: buildChatMessages(prompt)
  };
  if (useJsonMode) bodyObj.response_format = { type: "json_object" };
  if (typeof options.maxTokens === "number" && options.maxTokens > 0) bodyObj.max_tokens = options.maxTokens;

  const reqInfo = buildGatewayFetchRequest({
    path: "/v1/chat/completions",
    baseUrl,
    localProxyAvailable,
    extraHeaders: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" }
  });

  const res = await fetch(reqInfo.url, {
    method: "POST",
    headers: reqInfo.headers,
    body: JSON.stringify(bodyObj),
    signal: options.signal
  });

  if (res.ok) {
    const json = await res.json();
    const textPart = extractMessageText(json);
    const finishReason = json?.choices?.[0]?.finish_reason || "";
    if (!textPart && !options.allowEmptyText) {
      throw new Error(`응답 텍스트 없음 (${finishReason || "empty"})`);
    }
    if (isJsonFallbackRetry) {
      jsonModeUnsupportedKeys.add(cacheKey);
      options.onJsonModeFallback?.(modelId);
    }
    return { text: textPart, usage: json?.usage || null, finishReason };
  }

  const errText = await res.text();
  if (!isJsonFallbackRetry && shouldRetryWithoutJsonMode({ status: res.status, useJsonMode })) {
    return await callGatewayOpenAiEndpointDetailed({
      baseUrl,
      apiKey,
      localProxyAvailable,
      modelId,
      prompt,
      options: { ...options, useJsonMode: false, _isJsonFallbackRetry: true }
    });
  }

  const err = new Error(`HTTP ${res.status}: ${errText.slice(0, 260)}`);
  err.status = res.status;
  throw err;
}

export async function callLLMWithFallback({
  baseUrl,
  apiKey,
  localProxyAvailable,
  selectedModel,
  customModel = "",
  syncedModels = [],
  prompt,
  signal,
  onLog,
  onModelUsed
}) {
  if (!baseUrl) throw new Error("게이트웨이 API Base URL을 먼저 입력해 주세요. (또는 북마크 #api=주소 사용)");
  if (!apiKey) throw new Error("API 키를 먼저 입력해 주세요.");
  const hasPrompt = prompt && (typeof prompt === "string" ? prompt.trim() : String(prompt.user || "").trim());
  if (!hasPrompt) throw new Error("내부 오류: 모델에 보낼 프롬프트가 비어 있습니다.");

  const candidates = buildModelCandidates({ selectedModel, customModel, syncedModels });
  const errors = [];

  for (let i = 0; i < candidates.length; i++) {
    const modelId = candidates[i];
    try {
      const textPart = await callGatewayOpenAiEndpoint({
        baseUrl,
        apiKey,
        localProxyAvailable,
        modelId,
        prompt,
        options: {
          signal,
          onJsonModeFallback: (id) =>
            onLog?.(`${id}: response_format(JSON 모드) 미지원 감지 → 일반 JSON 텍스트 요청으로 자동 전환`, "info")
        }
      });
      onModelUsed?.(modelId);
      return { modelId, text: textPart };
    } catch (err) {
      if (err.name === "AbortError") throw err;
      if (isOpenAiProtocolDisallowedError(err)) {
        const wrongErr = new Error(
          "현재 입력한 키는 OpenAI 호환 API(/v1/chat/completions) 권한이 없는 키입니다. 게이트웨이에서 OpenAI 호환 Virtual Key를 발급해 입력해 주세요."
        );
        wrongErr.status = 403;
        throw wrongErr;
      }
      if (err.status === 401 || err.status === 403) {
        throw new Error(`API 키 인증 오류 (HTTP ${err.status}): 키가 유효한지 확인하세요. (${err.message})`);
      }
      if (isNetworkOrCorsError(err)) {
        throw new Error(formatCorsOrNetworkMessage(baseUrl, err.message, localProxyAvailable));
      }
      if ([404, 429, 500, 502, 503].includes(err.status)) {
        errors.push(`${modelId}: HTTP ${err.status}`);
        onLog?.(`${modelId} 실패(HTTP ${err.status}) → 다음 모델로 시도`, "warn");
        continue;
      }
      errors.push(`${modelId}: ${err.message}`);
      if (i === candidates.length - 1) {
        throw new Error(`모델 호출에 모두 실패했습니다.\n- ${errors.join("\n- ")}`);
      }
    }
  }
  throw new Error(`사용 가능한 모델을 찾지 못했습니다.\n- ${errors.join("\n- ")}`);
}

// 진단 결과 문구에 쓰는 연결 방식 이름. "direct"는 프록시 없이 브라우저에서 직접 부른 경우.
function describeRuntime(runtime) {
  return runtime === "direct" ? "브라우저 직접 호출" : `로컬 프록시(${runtime})`;
}

/**
 * 연결 테스트: 프록시 → 키·모델 목록 → 짧은 텍스트 생성.
 * 돌려주는 status: proxy_missing | wrong_key_protocol | auth_error | network_error | text_ready | text_probe_failed
 */
export async function runGatewayDiagnostics({ baseUrl, apiKey, onProgress, directMode = isHostedHttpsOrigin() }) {
  onProgress?.({ step: 1, stepText: directMode ? "1/3 · 직접 호출 모드 (프록시 없음)" : "1/3 · 로컬 프록시 연결 확인 중..." });
  // 호스팅된 HTTPS 페이지에는 프록시가 없으니 확인을 건너뛰고 공급자를 직접 부른다.
  const proxy = directMode ? { ok: true, runtime: "direct" } : await checkLocalProxyHealth();
  const localProxyAvailable = !directMode;
  if (!proxy.ok) {
    return {
      status: "proxy_missing",
      runtime: "",
      syncedModels: [],
      message: "로컬 실행기(프록시)가 연결되지 않았습니다",
      detail: "학습장 게이트웨이는 브라우저 직접 호출(CORS)을 막습니다. 저장소 폴더에서 node server.mjs를 실행한 뒤 http://localhost:8765 로 열어 주세요.",
      nextAction: "서버를 실행한 뒤 연결 확인을 다시 누르세요."
    };
  }

  onProgress?.({ step: 2, stepText: "2/3 · 키와 모델 목록 확인 중..." });
  const modelsRes = await fetchAvailableModels({ baseUrl, apiKey, localProxyAvailable });
  const base = { runtime: proxy.runtime, syncedModels: modelsRes.models || [] };

  if (modelsRes.isWrongProtocol) {
    return {
      ...base,
      status: "wrong_key_protocol",
      message: "OpenAI 호환 키가 필요합니다",
      detail: "현재 키는 OpenAI 호환(/v1/models · /v1/chat/completions) 권한이 없는 키입니다.",
      nextAction: "게이트웨이에서 OpenAI 호환 Virtual Key를 발급해 붙여넣어 주세요."
    };
  }
  if (modelsRes.isAuthError) {
    return {
      ...base,
      status: "auth_error",
      message: `API 키 인증 실패 (HTTP ${modelsRes.status})`,
      detail: "키가 만료되었거나 오타가 있습니다.",
      nextAction: "키를 다시 확인해 입력한 뒤 연결 확인을 다시 누르세요."
    };
  }
  if (modelsRes.isCorsOrNetwork) {
    return {
      ...base,
      status: "network_error",
      message: "API에 연결하지 못했습니다",
      detail: formatCorsOrNetworkMessage(baseUrl, modelsRes.error?.message || "요청을 보낼 수 없습니다.", localProxyAvailable),
      nextAction: "인터넷 연결과 주소를 확인해 주세요."
    };
  }

  const textProbeModel = base.syncedModels[0] || GATEWAY_MODEL_CATALOG[0].id;
  onProgress?.({ step: 3, stepText: `3/3 · 텍스트 생성 점검 중 (${textProbeModel})...` });
  let jsonFallback = isJsonModeUnsupportedCached(baseUrl, textProbeModel);
  try {
    await callGatewayOpenAiEndpoint({
      baseUrl,
      apiKey,
      localProxyAvailable,
      modelId: textProbeModel,
      prompt: 'Reply with JSON: {"ok":true}',
      options: { useJsonMode: true, maxTokens: 256, onJsonModeFallback: () => { jsonFallback = true; } }
    });
    return {
      ...base,
      status: "text_ready",
      textProbeModel,
      message: "연결됐어요",
      detail: `${describeRuntime(proxy.runtime)} · ${textProbeModel} 텍스트 생성 정상${jsonFallback ? " · JSON 모드 자동 우회" : ""}. 녹음은 Chrome 받아적기로 대본을 만든 뒤 보냅니다.`,
      nextAction: ""
    };
  } catch (err) {
    if (isOpenAiProtocolDisallowedError(err)) {
      return {
        ...base,
        status: "wrong_key_protocol",
        message: "OpenAI 호환 키가 필요합니다",
        detail: "현재 키는 OpenAI 호환(/v1/chat/completions) 권한이 없습니다.",
        nextAction: "게이트웨이에서 OpenAI 호환 Virtual Key를 발급해 입력해 주세요."
      };
    }
    if (err.status === 401 || err.status === 403) {
      return {
        ...base,
        status: "auth_error",
        message: `API 키 인증 실패 (HTTP ${err.status})`,
        detail: err.message,
        nextAction: "키가 유효한지 확인해 주세요."
      };
    }
    if (isNetworkOrCorsError(err)) {
      return {
        ...base,
        status: "network_error",
        message: "API에 연결하지 못했습니다",
        detail: err.message,
        nextAction: "인터넷 연결과 주소를 확인해 주세요."
      };
    }
    return {
      ...base,
      status: "text_probe_failed",
      textProbeModel,
      message: `텍스트 생성 점검 실패${err.status ? ` (HTTP ${err.status})` : ""}`,
      detail: `${textProbeModel} 텍스트 생성 테스트가 실패했습니다 (${err.message}).`,
      nextAction: "고급 설정에서 다른 모델을 고르거나 키 권한을 확인해 주세요."
    };
  }
}
