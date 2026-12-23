import { env } from './env.js';

/**
 * Default-off AI feature flags (docs/decisions.md D-07).
 *
 * Conditional capabilities (CAP-2 recommendations and CAP-4 moderation assist)
 * must remain disabled unless explicitly enabled. A disabled flag means the
 * corresponding route is not registered and no related UI is exposed.
 */
export const FEATURE_FLAG_DEFAULTS = Object.freeze({
  featureAiRecommendations: false,
  featureAiModerationAssist: false,
} as const);

export type FeatureFlagKey = keyof typeof FEATURE_FLAG_DEFAULTS;
export type FeatureFlagMap = Readonly<Record<FeatureFlagKey, boolean>>;

export const FEATURE_FLAG_ENV_VARS: Readonly<Record<FeatureFlagKey, string>> = Object.freeze({
  featureAiRecommendations: 'FEATURE_AI_RECOMMENDATIONS',
  featureAiModerationAssist: 'FEATURE_AI_MODERATION_ASSIST',
});

/** Resolves flags from explicit values; omitted or non-true values stay off. */
export function resolveFeatureFlags(
  overrides: Partial<Record<FeatureFlagKey, boolean>> = {},
): FeatureFlagMap {
  return Object.freeze({
    featureAiRecommendations:
      overrides.featureAiRecommendations ?? FEATURE_FLAG_DEFAULTS.featureAiRecommendations,
    featureAiModerationAssist:
      overrides.featureAiModerationAssist ?? FEATURE_FLAG_DEFAULTS.featureAiModerationAssist,
  });
}

/** Resolves flags directly from validated server environment configuration. */
export function resolveFeatureFlagsFromEnv(): FeatureFlagMap {
  return resolveFeatureFlags({
    featureAiRecommendations: env.featureAiRecommendations,
    featureAiModerationAssist: env.featureAiModerationAssist,
  });
}

export const featureFlags: FeatureFlagMap = resolveFeatureFlagsFromEnv();

export function isFeatureEnabled(
  key: FeatureFlagKey,
  flags: FeatureFlagMap = featureFlags,
): boolean {
  return flags[key] === true;
}

export function isAiRecommendationsEnabled(flags: FeatureFlagMap = featureFlags): boolean {
  return isFeatureEnabled('featureAiRecommendations', flags);
}

export function isAiModerationAssistEnabled(flags: FeatureFlagMap = featureFlags): boolean {
  return isFeatureEnabled('featureAiModerationAssist', flags);
}
