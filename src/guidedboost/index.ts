import type { AppConfig } from '../config/env.js';
import type { GuidedBoostClient } from './client.js';
import { FakeGuidedBoostClient } from './fake-client.js';
import { HttpGuidedBoostClient } from './http-client.js';

/** Minimal logger surface (pino and Fastify's base logger both satisfy this). */
type WarnLogger = {
  warn: (obj: Record<string, unknown>, msg?: string) => void;
  error: (obj: Record<string, unknown>, msg?: string) => void;
};

/**
 * Effective GB credentials. GUIDED_BOOST_* are preferred; the deployment may instead supply
 * LEAD_API_BASE_URL and the messaging-scoped LEAD_API_KEY_MESSAGING. Never falls back to a
 * caller key (LEAD_API_KEY_CALLER lacks messaging scope).
 */
export function resolveGuidedBoostCredentials(
  config: Pick<AppConfig, 'GUIDED_BOOST_BASE_URL' | 'GUIDED_BOOST_API_KEY' | 'LEAD_API_BASE_URL' | 'LEAD_API_KEY_MESSAGING'>,
): { baseUrl?: string; apiKey?: string } {
  return {
    baseUrl: config.GUIDED_BOOST_BASE_URL ?? config.LEAD_API_BASE_URL,
    apiKey: config.GUIDED_BOOST_API_KEY ?? config.LEAD_API_KEY_MESSAGING,
  };
}

export function createGuidedBoostClient(config: AppConfig, logger?: WarnLogger): GuidedBoostClient {
  if (config.GUIDED_BOOST_MODE === 'http') {
    const { baseUrl, apiKey } = resolveGuidedBoostCredentials(config);
    if (!baseUrl) {
      throw new Error(
        'GUIDED_BOOST_MODE=http requires a base URL: set GUIDED_BOOST_BASE_URL (or LEAD_API_BASE_URL)',
      );
    }
    if (!apiKey) {
      throw new Error(
        'GUIDED_BOOST_MODE=http requires an API key: set GUIDED_BOOST_API_KEY (or LEAD_API_KEY_MESSAGING)',
      );
    }
    return new HttpGuidedBoostClient({ baseUrl, apiKey, agentEmail: config.GUIDED_BOOST_AGENT_EMAIL });
  }
  // Fake client writes NOTHING to Guided Boost. Its default is `fake` per the contract, but a production
  // deploy that forgets GUIDED_BOOST_MODE=http would silently discard every GB write — so say so loudly.
  // In production this is almost certainly a misconfiguration; elsewhere it is the expected dev/test path.
  const detail = { event: 'guided_boost_fake_client', mode: config.GUIDED_BOOST_MODE, nodeEnv: config.NODE_ENV };
  const msg =
    'Guided Boost client is the FAKE in-memory stub — nothing is written to Guided Boost. Set GUIDED_BOOST_MODE=http in production.';
  if (config.NODE_ENV === 'production') logger?.error(detail, msg);
  else logger?.warn(detail, msg);
  return new FakeGuidedBoostClient();
}
