/**
 * Curated commercial-safe starter showcase assets shipped with Hunger 3D Studio
 * and deterministic merge/filter helper for the Cloud Community gallery.
 */

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const prop of Object.values(value)) {
      deepFreeze(prop);
    }
  }
  return value;
}

const RAW_FEATURED_ITEMS = [
  {
    id: 'featured-bot-cc0',
    name: 'Bot_CC0.glb',
    title: 'Studio Robot Rig (CC0)',
    category: 'characters',
    url: './models/Bot_CC0.glb',
    rigged: true,
    license: 'CC0-1.0',
    tags: ['rigged', 'humanoid', 'mocap', 'cc0'],
    description: 'Human-scale robot character with 65+ articulated bones and Walk/Idle clips ready for Video-to-3D Mocap retargeting.',
    sizeBytes: 2135892,
    authorName: 'Hunger Studio Curated',
    isFeatured: true,
    isOwner: false,
    thumbUrl: null
  },
  {
    id: 'featured-mannequin-cc0',
    name: 'Mannequin_CC0.glb',
    title: 'Articulated Mannequin (CC0)',
    category: 'characters',
    url: './models/Mannequin_CC0.glb',
    rigged: true,
    license: 'CC0-1.0',
    tags: ['rigged', 'pose', 'anatomy', 'cc0'],
    description: 'Clean studio figure rig ideal for pose library studies, weight painting, and proportional animation blocking.',
    sizeBytes: 2038464,
    authorName: 'Hunger Studio Curated',
    isFeatured: true,
    isOwner: false,
    thumbUrl: null
  },
  {
    id: 'featured-horse-cc0',
    name: 'Horse_CC0.glb',
    title: 'Animated Horse Quadruped (CC0)',
    category: 'nature',
    url: './models/Horse_CC0.glb',
    rigged: true,
    license: 'CC0-1.0',
    tags: ['animal', 'animated', 'nature', 'cc0'],
    description: 'Four-legged gallop showcase asset for turntable look-dev, motion blur, and camera tracking.',
    sizeBytes: 1577416,
    authorName: 'Hunger Studio Curated',
    isFeatured: true,
    isOwner: false,
    thumbUrl: null
  },
  {
    id: 'featured-lee-perry-smith',
    name: 'LeePerrySmith.glb',
    title: 'Head Sculpt PBR Study',
    category: 'props',
    url: './models/LeePerrySmith.glb',
    rigged: false,
    license: 'CC-BY-3.0',
    tags: ['sculpt', 'lookdev', 'sss', 'head'],
    description: 'Classic high-detail head scan calibrated for Random-Walk Subsurface Scattering and AgX lighting tests.',
    sizeBytes: 404976,
    authorName: 'Lee Perry-Smith (Infinite-Realities)',
    isFeatured: true,
    isOwner: false,
    thumbUrl: null
  },
  {
    id: 'featured-stained-glass',
    name: 'Southwark_Stained_Glass.glb',
    title: 'Gothic Stained Glass Arch',
    category: 'architecture',
    url: './assets/environments/Southwark_Stained_Glass.glb',
    rigged: false,
    license: 'CC-BY-4.0',
    tags: ['architecture', 'gothic', 'glass', 'interior'],
    description: 'Architectural stained glass arch suited for Thin-Wall Architectural Glass transmission and studio staging.',
    sizeBytes: 1893576,
    authorName: 'Thomas Flynn',
    isFeatured: true,
    isOwner: false,
    thumbUrl: null
  },
  {
    id: 'featured-cesium-man',
    name: 'CesiumMan.glb',
    title: 'CesiumMan Walk Cycle',
    category: 'characters',
    url: './assets/characters/CesiumMan.glb',
    rigged: true,
    license: 'CC-BY-4.0',
    tags: ['animated', 'gltf', 'walk', 'sample'],
    description: 'Lightweight rigged glTF reference character with built-in walk cycle clip for Timeline & WebGPU testing.',
    sizeBytes: 438044,
    authorName: 'Analytical Graphics, Inc. (Khronos glTF Sample Assets)',
    isFeatured: true,
    isOwner: false,
    thumbUrl: null
  }
];

export const COMMUNITY_FEATURED_ITEMS = deepFreeze(RAW_FEATURED_ITEMS);

const VALID_SOURCE_FILTERS = new Set(['all', 'featured', 'community']);

function normalizeSourceFilter(value) {
  const normalized = String(value || 'all').trim().toLowerCase();
  return VALID_SOURCE_FILTERS.has(normalized) ? normalized : 'all';
}

function normalizeTags(tags) {
  if (Array.isArray(tags)) {
    return tags.map((tag) => String(tag || '').trim()).filter(Boolean);
  }
  if (typeof tags === 'string') {
    return tags.split(',').map((tag) => tag.trim()).filter(Boolean);
  }
  return [];
}

function normalizeRemoteItem(item) {
  return {
    ...item,
    tags: normalizeTags(item.tags),
    isFeatured: Boolean(item.isFeatured)
  };
}

/**
 * Merges remote community uploads with curated featured starters, deduplicating by `id`
 * and applying source, category, and search query filters.
 * @param {Array<object>} [remoteItems=[]]
 * @param {{ category?: string, q?: string, sourceFilter?: 'all'|'featured'|'community' }} [options]
 * @returns {Array<object>}
 */
export function mergeCommunityItems(
  remoteItems = [],
  { category = 'all', q = '', sourceFilter = 'all' } = {}
) {
  const source = normalizeSourceFilter(sourceFilter);
  const seenIds = new Set();
  const merged = [];

  if (source !== 'featured' && Array.isArray(remoteItems)) {
    for (const rawItem of remoteItems) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      const id = rawItem.id != null ? String(rawItem.id) : '';
      if (id && seenIds.has(id)) continue;
      if (id) seenIds.add(id);
      merged.push(normalizeRemoteItem(rawItem));
    }
  }

  if (source !== 'community') {
    for (const featured of COMMUNITY_FEATURED_ITEMS) {
      if (seenIds.has(featured.id)) continue;
      seenIds.add(featured.id);
      merged.push(featured);
    }
  }

  const normalizedCategory = String(category || 'all').trim().toLowerCase();
  const normalizedQuery = String(q || '').trim().toLowerCase();

  return merged.filter((item) => {
    if (normalizedCategory && normalizedCategory !== 'all') {
      if (String(item.category || '').trim().toLowerCase() !== normalizedCategory) {
        return false;
      }
    }
    if (normalizedQuery) {
      const haystack = [
        item.title,
        item.name,
        item.description,
        item.authorName,
        item.license,
        Array.isArray(item.tags) ? item.tags.join(' ') : ''
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(normalizedQuery)) {
        return false;
      }
    }
    return true;
  });
}
