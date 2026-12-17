import policy from '../assets/asset-ship-policy.json' with { type: 'json' };
import { verifyPublishable } from '../assets/runtime-policy.mjs';
verifyPublishable(policy);
