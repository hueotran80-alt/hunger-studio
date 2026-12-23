/**
 * Streaming-capable AI proxy transport & non-stream JSON completion validator.
 * Production consumers: js/ai/agent-tool-bridge.js and js/ai/ai-copilot.js.
 * Keeps timeout timer and parent AbortSignal listener active through full body read
 * (never tearing down on headers), tracks byte-1 streamStarted, locks SSE protocol
 * from trusted turnPlan.provider, and enforces fail-closed completion gates.
 */

import {
  executeAuthorizedAiFetch,
  parseClientErrorMetadata,
  redactSecrets,
  resolveTrustedAiApiUrl,
} from './provider-config.js';
import {
  validateChatMessageImages,
  validateSerializedChatBody,
} from './ai-image-policy.js';
import { parseOpenAiSseStream } from './sse-stream-parser.js';

export function validateNonStreamJsonResponse(data) {
  if (!data || typeof data !== 'object') {
    throw Object.assign(new Error('Phản hồi JSON từ dịch vụ AI không hợp lệ.'), {
      code: 'E_UPSTREAM_INVALID', category: 'upstream_stream_error', retryableSafe: false,
    });
  }
  if (data.error) {
    const msg = typeof data.error === 'string'
      ? data.error
      : (data.error.message || 'AI trả về lỗi trong phản hồi.');
    throw Object.assign(new Error(msg), {
      code: (typeof data.error === 'object' && data.error.code) || 'E_STREAM_ERROR',
      category: 'upstream_stream_error',
      retryableSafe: false,
    });
  }
  const choice = Array.isArray(data.choices) ? data.choices[0] : null;
  const finishReason = choice?.finish_reason;
  const nativeTools = choice?.message?.tool_calls;
  if (finishReason === 'tool_calls' || finishReason === 'tool_use' || (Array.isArray(nativeTools) && nativeTools.length > 0)) {
    throw Object.assign(new Error('Giao thức native tool_calls/tool_use chưa được hỗ trợ trong phiên bản này.'), {
      code: 'E_UNSUPPORTED_TOOL_PROTOCOL', category: 'upstream_stream_error', retryableSafe: false,
    });
  }
  if (finishReason != null && finishReason !== 'stop') {
    throw Object.assign(new Error(`Phản hồi AI bị cắt giữa chừng (${String(finishReason)}). Hãy thử lại.`), {
      code: 'E_STREAM_TRUNCATED',
      category: 'upstream_stream_error',
      retryableSafe: false,
      finishReason: String(finishReason),
    });
  }
  const text = choice?.message?.content;
  if (typeof text !== 'string' || !text.trim()) {
    throw Object.assign(new Error('Model AI trả về nội dung rỗng. Hãy thử lại hoặc chọn model khác.'), {
      code: 'E_EMPTY_RESPONSE', retryableSafe: false,
    });
  }
  return { text, model: data.model || null };
}

export function createBridgeStreamTransport(copilot, options = {}) {
  const defaultTimeoutMs = Number.isFinite(options.transportTimeoutMs) && options.transportTimeoutMs > 0
    ? options.transportTimeoutMs
    : 60000;

  return async function bridgeStreamTransport(messages, provider, turnPlan = null, stepOpts = null) {
    const streamHooks = stepOpts?.streamHooks || null;
    const stepTurn = stepOpts?.turn || turnPlan?.turn || null;
    const parentSignal = stepOpts?.signal || stepTurn?.signal || turnPlan?.signal || copilot._activeAbortController?.signal || null;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    if (parentSignal?.aborted && controller) controller.abort();
    const onParentAbort = () => controller?.abort();
    parentSignal?.addEventListener?.('abort', onParentAbort, { once: true });
    const timer = controller ? setTimeout(() => controller.abort(), defaultTimeoutMs) : null;

    const cloudClient = (typeof window !== 'undefined' && (window.app?.cloud || window.cloudClient)) || null;
    const loc = typeof window !== 'undefined' ? window.location : null;
    let plan = turnPlan || copilot._activeTurnPlan || null;
    if (!plan) {
      if (typeof copilot._createTurnExecutionPlan === 'function') {
        plan = copilot._createTurnExecutionPlan([], provider);
      } else {
        const useCloudRoute = Boolean(cloudClient?.isSignedIn?.());
        const apiPath = useCloudRoute ? '/api/cloud/ai/chat' : '/api/ai/chat';
        const effectiveModel = typeof copilot._modelForProvider === 'function' ? copilot._modelForProvider(provider) : undefined;
        const byokKey = typeof copilot._getByokKey === 'function' ? copilot._getByokKey(provider) : '';
        plan = {
          provider,
          model: effectiveModel,
          authMode: byokKey ? 'byok' : 'managed',
          useCloudRoute,
          apiPath,
          expectedAccountId: (useCloudRoute && cloudClient?.session?.user?.id) ? String(cloudClient.session.user.id) : 'anon',
          expectedSessionVersion: typeof cloudClient?.sessionVersion === 'number' ? cloudClient.sessionVersion : 0,
          trustedUrl: resolveTrustedAiApiUrl({ path: apiPath, cloudClient: useCloudRoute ? cloudClient : null, location: loc }),
          credentialRef: byokKey ? { readKey: () => (typeof copilot._getByokKey === 'function' ? copilot._getByokKey(provider) || null : null) } : null,
          streamStarted: false,
          toolDispatched: false,
        };
      }
    }

    const effectiveProvider = plan.provider || provider;
    const effectiveModel = plan.model
      || (typeof copilot._modelForProvider === 'function' ? copilot._modelForProvider(effectiveProvider) : undefined);
    const authMode = plan.authMode || 'managed';
    const wantStream = Boolean(streamHooks);
    let url = plan.trustedUrl || '';
    let activeSecrets = [];

    try {
      const reqBody = {
        provider: effectiveProvider,
        model: effectiveModel,
        authMode,
        messages,
        temperature: 0.35,
        max_tokens: 12288,
      };
      if (wantStream) reqBody.stream = true;

      const imgValidation = validateChatMessageImages(messages, { requireSignature: true });
      if (!imgValidation.ok) {
        throw Object.assign(new Error(imgValidation.message), {
          code: imgValidation.code, status: imgValidation.status, category: 'validation', retryableSafe: false,
        });
      }
      const bodyJson = JSON.stringify(reqBody);
      const sizeCheck = validateSerializedChatBody(bodyJson);
      if (!sizeCheck.ok) {
        throw Object.assign(new Error(sizeCheck.message), {
          code: sizeCheck.code, status: sizeCheck.status, category: 'validation', retryableSafe: false,
        });
      }

      const activeSignal = controller ? controller.signal : parentSignal;
      if (copilot?.isLocalOnlyMode?.() || plan?.routeMode === 'local_only' || plan?.routeScope === 'local') {
        throw Object.assign(
          new Error('Đang bật chế độ Local Only — đã chặn yêu cầu Bridge tới Cloud của Studio.'),
          { code: 'E_LOCAL_ONLY_BLOCKED', category: 'policy', retryableSafe: false },
        );
      }
      const executed = await executeAuthorizedAiFetch({
        turnPlan: plan,
        copilot,
        cloudClient,
        location: loc,
        signal: activeSignal,
        body: bodyJson,
      });
      url = executed.url;
      activeSecrets = executed.activeSecrets;
      const resp = executed.resp;
      if (parentSignal?.aborted || (stepTurn && !stepTurn.isActive())) {
        try { resp?.body?.cancel?.().catch?.(() => {}); } catch (_) {}
        const abortErr = new Error('Đã dừng yêu cầu AI theo thao tác của bạn.');
        abortErr.name = 'AbortError';
        abortErr.code = 'E_ABORTED';
        throw abortErr;
      }

      if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
        throw Object.assign(
          new Error('Đích máy chủ AI trả về chuyển hướng không được phép.'),
          { code: 'E_UPSTREAM_REDIRECT', status: resp.status, category: 'upstream_redirect', retryableSafe: false },
        );
      }
      if (!resp.ok) {
        const error = await resp.json().catch(() => ({}));
        const errObj = error?.error && typeof error.error === 'object' ? error.error : {};
        const rawMsg = errObj.message || (typeof error?.error === 'string' ? error.error : '') || `Dịch vụ AI tạm gián đoạn (HTTP ${resp.status}).`;
        const hint = errObj.hint ? ` ${errObj.hint}` : '';
        const cleanMsg = redactSecrets(`${rawMsg}${hint}`, activeSecrets);
        const meta = parseClientErrorMetadata(resp.status, errObj);
        throw Object.assign(new Error(cleanMsg), meta);
      }

      const respCtype = String(resp.headers?.get?.('content-type') || '').toLowerCase();
      if (respCtype.includes('text/event-stream')) {
        if (!resp.body) {
          throw Object.assign(new Error('Phản hồi AI bị ngắt trước khi hoàn tất. Hãy thử lại.'), {
            code: 'E_STREAM_INCOMPLETE', category: 'upstream_stream_error', retryableSafe: false,
          });
        }
        const byteTrackingBody = typeof TransformStream === 'function' && typeof resp.body.pipeThrough === 'function'
          ? resp.body.pipeThrough(new TransformStream({
              transform(chunk, ctrl) {
                if (chunk && chunk.byteLength > 0) plan.streamStarted = true;
                ctrl.enqueue(chunk);
              },
            }))
          : resp.body;
        const lockedProtocol = effectiveProvider === 'anthropic' ? 'anthropic' : 'openai';
        const streamed = await parseOpenAiSseStream(byteTrackingBody, {
          signal: activeSignal || undefined,
          protocol: lockedProtocol,
          onTextDelta: (delta) => {
            if (delta) plan.streamStarted = true;
            streamHooks?.onTextDelta?.(delta);
          },
          onThinkingState: streamHooks?.onThinkingState,
          onCodeProgress: streamHooks?.onCodeProgress,
          onModel: streamHooks?.onModel,
        }).catch((err) => {
          if (err?.name === 'AbortError' || err?.category === 'upstream_stream_error') throw err;
          throw Object.assign(new Error('Luồng dữ liệu AI bị gián đoạn.'), {
            code: 'E_SSE_INTERRUPTED', category: 'upstream_stream_error', retryableSafe: false,
          });
        });

        if (streamed?.completed !== true) {
          const isTruncated = Boolean(streamed?.finishReason && streamed.finishReason !== 'stop');
          throw Object.assign(
            new Error(isTruncated
              ? `Phản hồi AI bị cắt giữa chừng (${streamed.finishReason}). Hãy thử lại.`
              : 'Phản hồi AI bị ngắt trước khi hoàn tất. Hãy thử lại.'),
            {
              code: isTruncated ? 'E_STREAM_TRUNCATED' : 'E_STREAM_INCOMPLETE',
              category: 'upstream_stream_error',
              retryableSafe: false,
              finishReason: streamed?.finishReason || null,
              completionReason: streamed?.completionReason || 'eof_missing_completion',
            },
          );
        }
        const rawText = String(streamed?.rawText || '');
        if (!rawText.trim()) {
          throw Object.assign(new Error('Model AI trả về nội dung rỗng. Hãy thử lại hoặc chọn model khác.'), {
            code: 'E_EMPTY_RESPONSE', retryableSafe: false,
          });
        }
        return rawText;
      }

      const data = await resp.json();
      const validated = validateNonStreamJsonResponse(data);
      return validated.text;
    } catch (err) {
      if (err && err.name === 'AbortError') {
        const userAborted = parentSignal ? parentSignal.aborted : Boolean(stepTurn ? !stepTurn.isActive() : copilot._userAborted);
        if (userAborted) {
          throw Object.assign(new Error('Đã dừng yêu cầu AI theo thao tác của bạn.'), {
            code: 'E_ABORTED', category: 'aborted', retryableSafe: false,
          });
        }
        throw Object.assign(new Error('AI không phản hồi sau 60 giây. Hãy thử lại hoặc chọn model khác.'), {
          code: 'E_TIMEOUT', category: 'upstream_uncertain', retryableSafe: false,
        });
      }
      if (err && (err.name === 'TypeError' || /failed to fetch|networkerror|load failed/i.test(String(err.message || '')))) {
        throw Object.assign(
          new Error(`Không kết nối được backend AI (${url}). Hãy kiểm tra server.py đang chạy trên cổng 8080 và tải lại trang.`),
          { code: 'E_NETWORK', category: 'upstream_uncertain', retryableSafe: false },
        );
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      parentSignal?.removeEventListener?.('abort', onParentAbort);
    }
  };
}
