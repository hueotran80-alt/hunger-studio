/**
 * Track 4.12A — Pure Hybrid Routing Policy (zero DOM, zero network).
 * Default mode is `cloud_only` so existing users see zero behavioral change.
 * `local_only` strictly blocks Studio Cloud AI egress, Vision, Live Voice, PTT,
 * image share, and known cloud-backed Ollama models.
 * In 4.12A, local turns are strictly text-only Q&A / scene explanation / scorecard summary.
 */
import { isKnownCloudBackedModel, resolveLoopbackPreset } from './local-loopback-adapter.js';

export const AI_ROUTING_MODES = Object.freeze({
  CLOUD_ONLY: 'cloud_only',
  HYBRID_AUTO: 'hybrid_auto',
  LOCAL_ONLY: 'local_only',
});

const VALID_MODES = new Set(Object.values(AI_ROUTING_MODES));

const SAFE_PRE_STREAM_FALLBACK_CODES = new Set([
  // Only explicit local rejection before generation, never an ambiguous fetch failure.
  'E_LOCAL_MODEL_MISSING',
  'E_LOCAL_UNAVAILABLE',
]);

const MUTATION_VERB_RE = /(?<![\p{L}\p{N}_])(tạo|thêm|dựng|vẽ|xây|xóa|xoá|dọn|sửa|chỉnh|đổi\s*(?:màu|tên)|di\s*chuyển|xoay|phóng\s*to|thu\s*nhỏ|gán|áp\s*dụng|xuất|nướng|create|build|add|delete|remove|clear|modify|edit|move|rotate|scale|paint|color|apply|export|bake|fillet|chamfer|boolean|rig|keyframe|render\s*video)(?![\p{L}\p{N}_])/iu;
const TEXT_QA_LEAD_RE = /^(?:giải\s*thích|tóm\s*tắt|nhận\s*xét|đánh\s*giá|đọc\s*scene|phân\s*tích|so\s*sánh|kiểm\s*tra|liệt\s*kê|có\s*những|tại\s*sao|vì\s*sao|là\s*gì|làm\s*sao|hướng\s*dẫn|cho\s*biết|nêu|hỏi|explain|summarize|summary|analyze|analyse|review|describe|compare|inspect|list|what|why|how|tell\s+me)(?![\p{L}\p{N}_])/iu;

export function normalizeRoutingMode(rawMode) {
  const clean = String(rawMode || '').trim().toLowerCase();
  return VALID_MODES.has(clean) ? clean : AI_ROUTING_MODES.CLOUD_ONLY;
}

export function classifyTaskForRouting(promptText = '', { hasImages = false, wantsVisionQa = false } = {}) {
  if (hasImages || wantsVisionQa) return 'vision_multimodal';
  const clean = String(promptText || '').normalize('NFC').trim();
  if (!clean) return 'text_qa_explain';
  if (TEXT_QA_LEAD_RE.test(clean)) return 'text_qa_explain';
  if (MUTATION_VERB_RE.test(clean)) return 'scene_mutation_or_dsl';
  return 'text_qa_explain';
}

export function resolveRouteDecision({
  mode = AI_ROUTING_MODES.CLOUD_ONLY,
  localEnabled = false,
  presetId = 'ollama_127',
  model = '',
  modelMeta = null,
  allowHybridCloudFallback = false,
  hasImages = false,
  promptText = '',
} = {}) {
  const normMode = normalizeRoutingMode(mode);
  const taskClass = classifyTaskForRouting(promptText, { hasImages });
  const preset = resolveLoopbackPreset(presetId);
  const cleanModel = String(model || '').trim();
  const modelCloudBacked = cleanModel ? isKnownCloudBackedModel(cleanModel, modelMeta) : false;

  if (normMode === AI_ROUTING_MODES.CLOUD_ONLY) {
    return Object.freeze({
      mode: normMode,
      backend: 'cloud',
      scope: 'cloud',
      taskClass,
      presetId: null,
      model: null,
      modelCloudBacked: false,
      allowCloudFallback: false,
      fallbackFrom: null,
      reason: 'cloud_only_default',
      errorCode: null,
      errorMessage: null,
    });
  }

  if (normMode === AI_ROUTING_MODES.LOCAL_ONLY) {
    if (hasImages) {
      return Object.freeze({
        mode: normMode,
        backend: 'blocked',
        scope: 'local',
        taskClass,
        presetId: preset?.id || null,
        model: cleanModel || null,
        modelCloudBacked,
        allowCloudFallback: false,
        fallbackFrom: null,
        reason: 'local_only_no_vision',
        errorCode: 'E_CAPABILITY_UNSUPPORTED',
        errorMessage: 'Chế độ Local Only (4.12A) chỉ hỗ trợ văn bản — không gửi ảnh lên Cloud.',
      });
    }
    if (!localEnabled || !preset || !cleanModel) {
      return Object.freeze({
        mode: normMode,
        backend: 'blocked',
        scope: 'local',
        taskClass,
        presetId: preset?.id || null,
        model: cleanModel || null,
        modelCloudBacked,
        allowCloudFallback: false,
        fallbackFrom: null,
        reason: 'local_only_unconfigured',
        errorCode: 'E_LOCAL_UNAVAILABLE',
        errorMessage: 'Chế độ Local Only đang bật nhưng chưa bật/chọn model Local Companion (Ollama/LM Studio). Đã chặn gửi lên Cloud.',
      });
    }
    if (modelCloudBacked) {
      return Object.freeze({
        mode: normMode,
        backend: 'blocked',
        scope: 'local',
        taskClass,
        presetId: preset.id,
        model: cleanModel,
        modelCloudBacked: true,
        allowCloudFallback: false,
        fallbackFrom: null,
        reason: 'local_only_cloud_model_blocked',
        errorCode: 'E_CLOUD_MODEL_FORBIDDEN',
        errorMessage: `Model "${cleanModel}" được đánh dấu dùng dịch vụ cloud qua localhost nên bị chặn ở chế độ Local Only.`,
      });
    }
    return Object.freeze({
      mode: normMode,
      backend: 'local',
      scope: 'local',
      taskClass,
      presetId: preset.id,
      model: cleanModel,
      modelCloudBacked: false,
      allowCloudFallback: false,
      fallbackFrom: null,
      reason: 'local_only_text',
      errorCode: null,
      errorMessage: null,
    });
  }

  // hybrid_auto (opt-in)
  const canCloud = allowHybridCloudFallback === true;
  if (hasImages) {
    return canCloud
      ? Object.freeze({
          mode: normMode, backend: 'cloud', scope: 'cloud', taskClass,
          presetId: null, model: null, modelCloudBacked: false,
          allowCloudFallback: false, fallbackFrom: 'local',
          reason: 'vision_requires_cloud', errorCode: null, errorMessage: null,
        })
      : Object.freeze({
          mode: normMode, backend: 'blocked', scope: 'local', taskClass,
          presetId: preset?.id || null, model: cleanModel || null, modelCloudBacked,
          allowCloudFallback: false, fallbackFrom: null,
          reason: 'hybrid_cloud_fallback_disabled', errorCode: 'E_LOCAL_CLOUD_FALLBACK_DISABLED',
          errorMessage: 'Local AI 4.12A chỉ hỗ trợ văn bản. Hãy bật "Cho phép fallback sang Cloud" trong Cài đặt để xử lý ảnh.',
        });
  }

  if (taskClass === 'scene_mutation_or_dsl') {
    return canCloud
      ? Object.freeze({
          mode: normMode, backend: 'cloud', scope: 'cloud', taskClass,
          presetId: null, model: null, modelCloudBacked: false,
          allowCloudFallback: false, fallbackFrom: 'local',
          reason: 'mutation_requires_cloud', errorCode: null, errorMessage: null,
        })
      : Object.freeze({
          mode: normMode, backend: 'blocked', scope: 'local', taskClass,
          presetId: preset?.id || null, model: cleanModel || null, modelCloudBacked,
          allowCloudFallback: false, fallbackFrom: null,
          reason: 'hybrid_mutation_blocked', errorCode: 'E_LOCAL_TEXT_ONLY',
          errorMessage: 'Local AI 4.12A chỉ hỏi đáp/giải thích văn bản (chưa thực thi tool hay chỉnh sửa scene). Hãy bật fallback Cloud hoặc chuyển sang Cloud Only.',
        });
  }

  if (!localEnabled || !preset || !cleanModel) {
    return canCloud
      ? Object.freeze({
          mode: normMode, backend: 'cloud', scope: 'cloud', taskClass,
          presetId: null, model: null, modelCloudBacked: false,
          allowCloudFallback: false, fallbackFrom: 'local',
          reason: 'local_not_configured', errorCode: null, errorMessage: null,
        })
      : Object.freeze({
          mode: normMode, backend: 'blocked', scope: 'local', taskClass,
          presetId: preset?.id || null, model: cleanModel || null, modelCloudBacked,
          allowCloudFallback: false, fallbackFrom: null,
          reason: 'hybrid_local_unconfigured', errorCode: 'E_LOCAL_UNAVAILABLE',
          errorMessage: 'Chưa cấu hình Local Companion và chưa cho phép fallback sang Cloud.',
        });
  }

  if (modelCloudBacked) {
    return canCloud
      ? Object.freeze({
          mode: normMode, backend: 'cloud', scope: 'cloud', taskClass,
          presetId: preset.id, model: cleanModel, modelCloudBacked: true,
          allowCloudFallback: false, fallbackFrom: 'local',
          reason: 'cloud_backed_ollama_model', errorCode: null, errorMessage: null,
        })
      : Object.freeze({
          mode: normMode, backend: 'blocked', scope: 'local', taskClass,
          presetId: preset.id, model: cleanModel, modelCloudBacked: true,
          allowCloudFallback: false, fallbackFrom: null,
          reason: 'hybrid_cloud_model_blocked', errorCode: 'E_CLOUD_MODEL_FORBIDDEN',
          errorMessage: `Model "${cleanModel}" dùng cloud qua localhost nên bị từ chối khi chưa cho phép chuyển sang Cloud.`,
        });
  }

  return Object.freeze({
    mode: normMode,
    backend: 'local',
    scope: 'local',
    taskClass,
    presetId: preset.id,
    model: cleanModel,
    modelCloudBacked: false,
    allowCloudFallback: canCloud,
    fallbackFrom: null,
    reason: 'hybrid_local_text',
    errorCode: null,
    errorMessage: null,
  });
}

/**
 * Single authoritative gate for Hybrid Local -> Cloud fallback.
 * Strictly pre-stream, pre-side-effect, active turn, explicit opt-in, safe error only.
 */
export function canFallbackLocalToCloud({
  routeDecision = null,
  turnPlan = null,
  error = null,
  turnActive = true,
} = {}) {
  if (!turnActive) return false;
  if (!routeDecision || routeDecision.mode !== AI_ROUTING_MODES.HYBRID_AUTO) return false;
  if (routeDecision.allowCloudFallback !== true) return false;
  if (turnPlan?.streamStarted || turnPlan?.toolDispatched) return false;
  if (!error || error.retryableToCloud !== true) return false;
  const code = String(error.code || '');
  if (!SAFE_PRE_STREAM_FALLBACK_CODES.has(code)) return false;
  return true;
}
