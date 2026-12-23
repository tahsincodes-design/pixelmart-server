import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FEATURE_FLAG_DEFAULTS,
  FEATURE_FLAG_ENV_VARS,
  featureFlags,
  isAiModerationAssistEnabled,
  isAiRecommendationsEnabled,
  isFeatureEnabled,
  resolveFeatureFlags,
} from './features.js';

test('AI conditional feature flags default to off', () => {
  assert.deepEqual(FEATURE_FLAG_DEFAULTS, {
    featureAiRecommendations: false,
    featureAiModerationAssist: false,
  });
  assert.deepEqual(resolveFeatureFlags(), {
    featureAiRecommendations: false,
    featureAiModerationAssist: false,
  });
  assert.equal(FEATURE_FLAG_ENV_VARS.featureAiRecommendations, 'FEATURE_AI_RECOMMENDATIONS');
  assert.equal(FEATURE_FLAG_ENV_VARS.featureAiModerationAssist, 'FEATURE_AI_MODERATION_ASSIST');
});

test('AI feature flags turn on only from explicit true values', () => {
  const recommendations = resolveFeatureFlags({ featureAiRecommendations: true });
  assert.equal(isFeatureEnabled('featureAiRecommendations', recommendations), true);
  assert.equal(isFeatureEnabled('featureAiModerationAssist', recommendations), false);
  assert.equal(isAiRecommendationsEnabled(recommendations), true);
  assert.equal(isAiModerationAssistEnabled(recommendations), false);

  const moderation = resolveFeatureFlags({ featureAiModerationAssist: true });
  assert.equal(isAiRecommendationsEnabled(moderation), false);
  assert.equal(isAiModerationAssistEnabled(moderation), true);

  const explicitOff = resolveFeatureFlags({
    featureAiRecommendations: false,
    featureAiModerationAssist: false,
  });
  assert.equal(isAiRecommendationsEnabled(explicitOff), false);
  assert.equal(isAiModerationAssistEnabled(explicitOff), false);
});

test('global feature flag snapshot is frozen and keyed by flag name', () => {
  assert.equal(Object.isFrozen(featureFlags), true);
  assert.equal(typeof featureFlags.featureAiRecommendations, 'boolean');
  assert.equal(typeof featureFlags.featureAiModerationAssist, 'boolean');
});
