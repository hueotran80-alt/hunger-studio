import { defineConfig, bindings, exports as cfExports } from 'cf/config';

/**
 * Cloudflare CLI (`cf`) 100% Serverless config for Hunger 3D Studio.
 * Runs Frontend Static Assets + R2 Asset/Upload Storage + Cloud BFF + AI Proxy
 * directly on Cloudflare Edge + Supabase (zero separate VPS required).
 *
 * Deployment:
 *   1. npx cf auth login
 *   2. npx cf r2 buckets create --name hunger-assets --location-hint apac
 *   3. node scripts/upload_assets_to_r2.mjs --bucket hunger-assets
 *   4. STUDIO_R2_CDN=1 npx cf deploy --secrets-file <path-to-secrets.json>
 */
export default defineConfig(({ mode } = {} as { mode?: string }) => {
  const activeMode = String(mode || process.env.HUNGER_ENV || 'production').toLowerCase();
  const isStaging = activeMode === 'staging';
  const workerName = isStaging ? 'hunger-studio-staging' : 'hunger-studio';
  const PROD_SUPABASE_REF = 'fpkhjitqzieqofcviyqi';
  const PROD_SUPABASE_URL = 'https://fpkhjitqzieqofcviyqi.supabase.co';
  const PROD_SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImZwa2hqaXRxemllcW9mY3ZpeXFpIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTQ5ODA0NjcsImV4cCI6MjExMDU1NjQ2N30.FqKcfGc2bYw4flrp7JV7As6bNwc0lxRYNchaxZSb27U';
  const PROD_R2_BUCKET = 'hunger-assets';

  let supabaseUrl = PROD_SUPABASE_URL;
  let supabaseAnonKey = PROD_SUPABASE_ANON_KEY;
  let r2BucketName = PROD_R2_BUCKET;
  if (isStaging) {
    const stgUrl = String(process.env.STAGING_SUPABASE_URL || '').trim().replace(/\/+$/, '');
    const stgKey = String(process.env.STAGING_SUPABASE_ANON_KEY || '').trim();
    const stgBucket = String(process.env.STAGING_R2_BUCKET || 'hunger-assets-staging').trim();
    if (!stgUrl || !stgKey) {
      throw new Error('Staging deploy blocked: STAGING_SUPABASE_URL and STAGING_SUPABASE_ANON_KEY must be set.');
    }
    if (stgUrl.includes(PROD_SUPABASE_REF) || stgUrl === PROD_SUPABASE_URL || stgKey === PROD_SUPABASE_ANON_KEY) {
      throw new Error('Staging deploy blocked: refusing to bind production Supabase project in staging.');
    }
    if (process.env.STUDIO_R2_CDN !== '0' && (!stgBucket || stgBucket === PROD_R2_BUCKET)) {
      throw new Error('Staging deploy blocked: refusing to bind production R2 bucket (hunger-assets) in staging.');
    }
    supabaseUrl = stgUrl;
    supabaseAnonKey = stgKey;
    r2BucketName = stgBucket;
  }
  return {
  accountId: '63f4b9694f48059900ba909bd958e1ef',
  worker: {
    name: workerName,
    compatibilityDate: '2026-11-26',
    entrypoint: './cloudflare/worker.js',
    assets: {
      runWorkerFirst: [
        '/api/*',
        '/mcp',
        '/healthz',
        '/models/*',
        '/vendor/mediapipe/*',
        '/assets/characters/*',
        '/assets/environments/*',
        '/assets/*-exec-worker-*.js',
        '/',
        '/index.html',
        '/motion',
        '/motion/',
        '/motion.html',
        '/landing',
        '/landing/',
        '/embed',
        '/embed/',
        '/embed.html',
        '/robots.txt',
        '/sitemap.xml',
        '/manifest.webmanifest',
      ],
    },
    exports: {
      StudioBridgeHub: cfExports.durableObject({ storage: 'sqlite' }),
    },
    env: {
      ASSETS: bindings.assets(),
      BRIDGE_HUB: bindings.durableObject({ worker: workerName, exportName: 'StudioBridgeHub' }),
      // Bind Cloudflare R2 (`hunger-assets` for production, isolated `STAGING_R2_BUCKET` for staging)
      // for zero-egress runtime assets and user GLB/thumbnail uploads (pass STUDIO_R2_CDN=0 to disable).
      HUNGER_ASSETS: process.env.STUDIO_R2_CDN === '0'
        ? undefined
        : bindings.r2({ name: r2BucketName }),
      // Public Supabase URL & publishable anon key (strictly isolated per environment).
      SUPABASE_URL: bindings.text(supabaseUrl),
      SUPABASE_ANON_KEY: bindings.text(supabaseAnonKey),
      // Server-only secrets — injected exclusively via `--secrets-file` or Cloudflare Secrets.
      // Staging binds `SENTRY_DSN` directly so future deploys preserve Sentry Envelope v7 forwarding.
      SUPABASE_SERVICE_KEY: bindings.secret(),
      STUDIO_BRIDGE_TOKEN: bindings.secret(),
      GEMINI_API_KEY: bindings.secret(),
      OPENAI_API_KEY: bindings.secret(),
      ANTHROPIC_API_KEY: bindings.secret(),
      // Bind SENTRY_DSN & TELEMETRY_ADMIN_TOKEN in both staging and production so
      // deploys always preserve Sentry forwarding and fail-closed telemetry admin auth.
      SENTRY_DSN: bindings.secret(),
      TELEMETRY_ADMIN_TOKEN: bindings.secret(),
      // Public non-secret AI defaults, environment tag & credit pricing
      BUILD_SHA: bindings.text(process.env.GITHUB_SHA || 'local'),
      STUDIO_ENV: bindings.text(isStaging ? 'staging' : 'production'),
      AI_RATE_LIMIT_PER_MIN: bindings.text(isStaging ? '60' : '30'),
      AI_PROVIDER: bindings.text('gemini'),
      GEMINI_MODEL: bindings.text('gemini-3.5-flash-lite'),
      OPENAI_MODEL: bindings.text('gpt-4o-mini'),
      ANTHROPIC_MODEL: bindings.text('claude-sonnet-4-6'),
      CUSTOM_API_ENDPOINT: bindings.text(''),
      CUSTOM_API_BOUND_ENDPOINT: bindings.text(''),
      CUSTOM_MODEL: bindings.text(''),
      CUSTOM_ALLOWED_MODELS: bindings.text(''),
      CUSTOM_VISION_MODELS: bindings.text(''),
      // Credit pricing defaults to free-beta ("0") until live billing secrets & pricing are activated
      COST_SAVE_PROJECT: bindings.text(process.env.COST_SAVE_PROJECT || '0'),
      COST_UPLOAD_ASSET: bindings.text(process.env.COST_UPLOAD_ASSET || '0'),
      COST_AI_CHAT: bindings.text(process.env.COST_AI_CHAT || '0'),
      // Default "auto" syncs Google/GitHub OAuth visibility directly from Supabase /auth/v1/settings
      OAUTH_GOOGLE_ENABLED: bindings.text(process.env.OAUTH_GOOGLE_ENABLED || 'auto'),
      OAUTH_GITHUB_ENABLED: bindings.text(process.env.OAUTH_GITHUB_ENABLED || 'auto'),
      ...(process.env.ALLOW_TEST_BILLING ? { ALLOW_TEST_BILLING: bindings.text(process.env.ALLOW_TEST_BILLING) } : {}),
      ...(process.env.SEPAY_BANK ? { SEPAY_BANK: bindings.text(process.env.SEPAY_BANK) } : {}),
      ...(process.env.SEPAY_ACCOUNT ? { SEPAY_ACCOUNT: bindings.text(process.env.SEPAY_ACCOUNT) } : {}),
      ...(process.env.SEPAY_HOLDER ? { SEPAY_HOLDER: bindings.text(process.env.SEPAY_HOLDER) } : {}),
      ...(process.env.SEPAY_QR_TEMPLATE ? { SEPAY_QR_TEMPLATE: bindings.text(process.env.SEPAY_QR_TEMPLATE) } : {}),
      ...(process.env.SEPAY_BIND_SECRETS === '1' ? {
        SEPAY_WEBHOOK_SECRET: bindings.secret(),
        SEPAY_API_KEY: bindings.secret(),
      } : {}),
      ...(process.env.LEMONSQUEEZY_STORE_ID ? { LEMONSQUEEZY_STORE_ID: bindings.text(process.env.LEMONSQUEEZY_STORE_ID) } : {}),
      ...(process.env.LEMONSQUEEZY_CURRENCY ? { LEMONSQUEEZY_CURRENCY: bindings.text(process.env.LEMONSQUEEZY_CURRENCY) } : {}),
      ...(process.env.LEMONSQUEEZY_MIN_STARTER ? { LEMONSQUEEZY_MIN_STARTER: bindings.text(process.env.LEMONSQUEEZY_MIN_STARTER) } : {}),
      ...(process.env.LEMONSQUEEZY_MIN_PRO ? { LEMONSQUEEZY_MIN_PRO: bindings.text(process.env.LEMONSQUEEZY_MIN_PRO) } : {}),
      ...(process.env.LEMONSQUEEZY_MIN_STUDIO ? { LEMONSQUEEZY_MIN_STUDIO: bindings.text(process.env.LEMONSQUEEZY_MIN_STUDIO) } : {}),
      ...(process.env.LEMONSQUEEZY_VARIANT_STARTER ? { LEMONSQUEEZY_VARIANT_STARTER: bindings.text(process.env.LEMONSQUEEZY_VARIANT_STARTER) } : {}),
      ...(process.env.LEMONSQUEEZY_VARIANT_PRO ? { LEMONSQUEEZY_VARIANT_PRO: bindings.text(process.env.LEMONSQUEEZY_VARIANT_PRO) } : {}),
      ...(process.env.LEMONSQUEEZY_VARIANT_STUDIO ? { LEMONSQUEEZY_VARIANT_STUDIO: bindings.text(process.env.LEMONSQUEEZY_VARIANT_STUDIO) } : {}),
      ...(process.env.LEMONSQUEEZY_BIND_SECRETS === '1' ? {
        LEMONSQUEEZY_API_KEY: bindings.secret(),
        LEMONSQUEEZY_SIGNING_SECRET: bindings.secret(),
      } : {}),
    },
  },
};
});
