// Standalone mirror of the DSH `llm` service shapes this plugin consumes.
// We declare only the surface we use so the plugin compiles without depending
// on the private `@deepseek-ai/dsh-llm` package. The host module re-exports
// these types from `index.ts` so the Web client can also import them.
//
// Field shapes mirror the live inspect contract: see
// https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/llm/src/types.ts
/**
 * Mirror of `@deepseek-ai/dsh-llm`'s abstract adapter.
 *
 * The real `LlmRuntime.registerAdapter` calls `adapter.providerInfo()` AND
 * `adapter.providerRetryPolicy()` while preparing routes; the stream path
 * additionally calls `prepareCall()` and may probe `imageRequestPricing()`.
 * Omitting any of them makes registration throw mid-boot with e.g.
 * `TypeError: adapter.providerRetryPolicy is not a function`, which the
 * loader reports as a failed entry — so the optional hooks below carry
 * working defaults instead of being declared abstract.
 */
export class LlmAdapter {
    /**
     * Retry posture for one route. `undefined` lets the runtime apply its own
     * resolved default, which is what we want: the provider endpoint decides
     * its own rate limits, and the shared retry plugin already owns backoff.
     */
    providerRetryPolicy(_provider) {
        return undefined;
    }
    /**
     * Provider-side image request pricing for one exact route. We do not
     * price images ourselves; `undefined` makes the runtime treat the route
     * as unpriced rather than mispriced.
     */
    imageRequestPricing(_provider, _model) {
        return undefined;
    }
    /**
     * Bind the resolved model to this adapter instance so header logging and
     * dispatch cannot straddle two registrations across an HMR reload.
     */
    async prepareCall(provider, model, signal) {
        const resolved = await this.resolveModel(provider, model, signal);
        return {
            model: resolved,
            stream: (options) => this.stream(options),
        };
    }
}
