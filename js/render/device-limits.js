/**
 * Web Blender Studio - WebGPU Device Limits & Buffer Budget Guard
 * Centralizes adapter/device limit negotiation (`requiredLimits`) and hard preflight
 * checks so large 4K/geometry/SHaRC allocations fail cleanly instead of silently
 * returning zero-filled WebGPU buffers.
 * File: js/render/device-limits.js
 */

export const TARGET_GPU_BUFFER_LIMIT = 1024 * 1024 * 1024; // 1 GiB safe cap
export const DEFAULT_GPU_MAX_BUFFER_SIZE = 256 * 1024 * 1024; // 256 MiB WebGPU 1.0 Core spec minimum
export const DEFAULT_GPU_MAX_STORAGE_BINDING_SIZE = 128 * 1024 * 1024; // 128 MiB WebGPU 1.0 Core spec minimum
export const WEBGPU_CORE_MAX_STORAGE_BUFFERS_PER_STAGE = 8;

/**
 * Selects safe elevated WebGPU device limits clamped to the user's actual GPU adapter capabilities.
 * @param {GPUSupportedLimits|Object} adapterLimits
 * @returns {Record<string, number>}
 */
export function selectRequiredGpuLimits(adapterLimits) {
  if (!adapterLimits) return {};
  const required = {};
  if (typeof adapterLimits.maxBufferSize === 'number' && adapterLimits.maxBufferSize > DEFAULT_GPU_MAX_BUFFER_SIZE) {
    required.maxBufferSize = Math.min(TARGET_GPU_BUFFER_LIMIT, adapterLimits.maxBufferSize);
  }
  if (
    typeof adapterLimits.maxStorageBufferBindingSize === 'number' &&
    adapterLimits.maxStorageBufferBindingSize > DEFAULT_GPU_MAX_STORAGE_BINDING_SIZE
  ) {
    required.maxStorageBufferBindingSize = Math.min(
      TARGET_GPU_BUFFER_LIMIT,
      adapterLimits.maxStorageBufferBindingSize
    );
  }
  return required;
}

/**
 * Validates that a requested GPU buffer size fits inside both `maxBufferSize` and
 * (when STORAGE-bound) `maxStorageBufferBindingSize`, preventing silent WebGPU OOM / zeroed reads.
 * @param {GPUDevice|Object} device
 * @param {string} label
 * @param {number} byteSize
 * @param {number} [usage=0]
 * @param {number} [storageFlag]
 */
export function assertDeviceBufferLimits(
  device,
  label,
  byteSize,
  usage = 0,
  storageFlag = typeof GPUBufferUsage !== 'undefined' ? GPUBufferUsage.STORAGE : 0
) {
  if (!Number.isFinite(byteSize) || byteSize <= 0) {
    throw new Error(`WebGPU buffer "${label}" has invalid byte size (${byteSize}).`);
  }
  const limits = device?.limits;
  if (!limits) return;
  if (typeof limits.maxBufferSize === 'number' && byteSize > limits.maxBufferSize) {
    throw new Error(
      `WebGPU buffer "${label}" (${byteSize} B) exceeds device maxBufferSize (${limits.maxBufferSize} B).`
    );
  }
  if (
    storageFlag &&
    (usage & storageFlag) &&
    typeof limits.maxStorageBufferBindingSize === 'number' &&
    byteSize > limits.maxStorageBufferBindingSize
  ) {
    throw new Error(
      `WebGPU storage buffer "${label}" (${byteSize} B) exceeds maxStorageBufferBindingSize (${limits.maxStorageBufferBindingSize} B).`
    );
  }
}

/**
 * Returns a normalized snapshot of key WebGPU limits for diagnostics and budget gates.
 * @param {GPUAdapter|GPUDevice|Object} target
 * @returns {{ maxBufferSize: number, maxStorageBufferBindingSize: number, maxStorageBuffersPerShaderStage: number }}
 */
export function getSafeDeviceLimitsSnapshot(target) {
  const lim = target?.limits || {};
  return {
    maxBufferSize: Number.isFinite(lim.maxBufferSize) ? lim.maxBufferSize : DEFAULT_GPU_MAX_BUFFER_SIZE,
    maxStorageBufferBindingSize: Number.isFinite(lim.maxStorageBufferBindingSize)
      ? lim.maxStorageBufferBindingSize
      : DEFAULT_GPU_MAX_STORAGE_BINDING_SIZE,
    maxStorageBuffersPerShaderStage: Number.isFinite(lim.maxStorageBuffersPerShaderStage)
      ? lim.maxStorageBuffersPerShaderStage
      : WEBGPU_CORE_MAX_STORAGE_BUFFERS_PER_STAGE,
  };
}
