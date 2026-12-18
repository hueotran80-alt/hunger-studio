/**
 * Thin re-export aggregating all 11 Track 4.3.0.1 Chat/Isolation/Concurrency probes.
 */
import { createTrack430ChatIsoProbes } from './probes_track430_chat_iso.mjs';
import { createTrack430ChatConcProbes } from './probes_track430_chat_conc.mjs';

export function createTrack430ChatProbes(deps = {}) {
  return [
    ...createTrack430ChatIsoProbes(deps),
    ...createTrack430ChatConcProbes(deps),
  ];
}

export const TRACK430_CHAT_PROBES = createTrack430ChatProbes();
