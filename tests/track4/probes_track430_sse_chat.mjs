/**
 * Thin re-export aggregating all 24 Track 4.3.0.1 SSE probes (< 500 lines per module).
 */
import { createTrack430FramingProbes } from './probes_track430_sse_framing.mjs';
import { createTrack430ProviderProbes } from './probes_track430_sse_provider.mjs';
import { createTrack430AbortHttpProbes } from './probes_track430_sse_abort.mjs';

export function createTrack430SseProbes(deps = {}) {
  return [
    ...createTrack430FramingProbes(deps),
    ...createTrack430ProviderProbes(deps),
    ...createTrack430AbortHttpProbes(deps),
  ];
}

export const TRACK430_SSE_PROBES = createTrack430SseProbes();
