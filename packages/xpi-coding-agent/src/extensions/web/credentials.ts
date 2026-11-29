// Credentials of xpi's model registry for the two model-backed search providers (OpenAI, Kimi), as xpi-web asks for
// them: by provider id, optionally choosing which of the provider's models the credential is resolved for.

import type { ProviderCredentials } from "xpi-web";
import type { ModelRegistry } from "../../core/model-registry.ts";

/**
 * Resolves the credential for a provider id from all of its models: `selectModel` picks one by id (else the first), and
 * the registry resolves its key and headers (a login, an environment variable, `models.json`). Resolves `undefined`
 * when the provider has no model, no login or no key.
 */
export async function providerCredentials(
	registry: ModelRegistry,
	provider: string,
	selectModel?: (modelIds: readonly string[]) => string | undefined,
): Promise<ProviderCredentials | undefined> {
	const models = registry.getAll().filter((model) => model.provider === provider);
	if (models.length === 0) return undefined;
	const ids = models.map((model) => model.id);
	const modelId = selectModel?.(ids) ?? ids[0];
	const model = models.find((candidate) => candidate.id === modelId);
	if (!model) return undefined;
	const auth = await registry.getApiKeyAndHeaders(model);
	if (!auth.ok || !auth.apiKey) return undefined;
	return {
		apiKey: auth.apiKey,
		...(auth.headers ? { headers: auth.headers } : {}),
		baseUrl: auth.baseUrl ?? model.baseUrl,
		modelId: model.id,
	};
}
