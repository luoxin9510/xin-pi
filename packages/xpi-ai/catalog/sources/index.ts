import {
	DEFAULT_RADIUS_GATEWAY,
	getRadiusClassifierModelsFromConfig,
	getRadiusImageModelsFromConfig,
	getRadiusModelsFromConfig,
	loadRadiusGatewayConfig,
} from "../../src/providers/radius-config.ts";
import type { ClassifierModel, ImageModel, Model } from "../../src/types.ts";
import {
	MODELS_DEV_DECISIONS_URL,
	MODELS_DEV_URL,
	type ModelsDevDecisionMetadata,
	type ModelsDevV2Catalog,
} from "./models-dev.ts";
import { fetchOpenRouterCatalog, type OpenRouterCatalog } from "./openrouter.ts";
import { retryTransient } from "./retry.ts";
import { type AiGatewayCatalog, fetchAiGatewayCatalog } from "./vercel-ai-gateway.ts";

export const NVIDIA_BASE_URL = "https://integrate.api.nvidia.com/v1";

export interface RadiusCatalog {
	chat: Model<"pi-messages">[];
	images: ImageModel<"pi-image">[];
	classifiers: ClassifierModel<"pi-decision">[];
}

/** Everything fetched from upstream before the catalog is built. */
export interface CatalogSources {
	modelsDev: ModelsDevV2Catalog;
	modelsDevDecisions: Record<string, ModelsDevDecisionMetadata>;
	openRouter: OpenRouterCatalog;
	aiGateway: AiGatewayCatalog;
	/** Live NVIDIA NIM ids, keyed by both the raw and the normalized id. */
	nvidiaModelIds: Map<string, string>;
	radius: RadiusCatalog;
}

async function fetchJson<T>(url: string, label: string, signal?: AbortSignal): Promise<T> {
	const response = await fetch(url, { signal });
	if (!response.ok) throw new Error(`${label} returned ${response.status}`);
	return (await response.json()) as T;
}

export function normalizeNvidiaModelId(modelId: string): string {
	return modelId.toLowerCase().replaceAll("_", ".");
}

async function fetchNvidiaModelIds(signal?: AbortSignal): Promise<Map<string, string>> {
	const data = await fetchJson<{ data?: { id: string }[] }>(`${NVIDIA_BASE_URL}/models`, "NVIDIA NIM API", signal);
	const modelIds = new Map<string, string>();
	for (const model of data.data ?? []) {
		modelIds.set(model.id, model.id);
		modelIds.set(normalizeNvidiaModelId(model.id), model.id);
	}
	return modelIds;
}

export async function fetchRadiusCatalog(signal?: AbortSignal): Promise<RadiusCatalog> {
	const config = await loadRadiusGatewayConfig(DEFAULT_RADIUS_GATEWAY, undefined, signal);
	const chat = getRadiusModelsFromConfig("radius", config);
	if (chat.length === 0) throw new Error("Radius API returned no models");
	return {
		chat,
		images: getRadiusImageModelsFromConfig("radius", config),
		classifiers: getRadiusClassifierModelsFromConfig("radius", config),
	};
}

/**
 * Fetch every upstream source. In strict mode any failure aborts generation;
 * otherwise a failed source contributes nothing. Transient failures (network
 * errors, HTTP 429/5xx) are retried first; see `retryTransient`.
 */
export async function loadCatalogSources(strict: boolean): Promise<CatalogSources> {
	async function load<T>(label: string, fetcher: (signal: AbortSignal) => Promise<T>, fallback: T): Promise<T> {
		try {
			console.log(`Fetching ${label}...`);
			return await retryTransient(label, fetcher);
		} catch (error) {
			console.error(`Failed to fetch ${label}:`, error);
			if (strict) throw error;
			return fallback;
		}
	}

	const modelsDev = await load(
		"models.dev catalog",
		(signal) => fetchJson<ModelsDevV2Catalog>(MODELS_DEV_URL, "models.dev API", signal),
		{},
	);
	const modelsDevDecisions = await load(
		"models.dev decision models",
		(signal) =>
			fetchJson<Record<string, ModelsDevDecisionMetadata>>(
				MODELS_DEV_DECISIONS_URL,
				"models.dev decision API",
				signal,
			),
		{},
	);
	const nvidiaModelIds = modelsDev.nvidia?.models
		? await load("NVIDIA NIM models", fetchNvidiaModelIds, new Map<string, string>())
		: new Map<string, string>();
	const openRouter = await load("OpenRouter models", fetchOpenRouterCatalog, {
		chat: [],
		images: [],
		classifiers: [],
	});
	if (strict && openRouter.images.length === 0) throw new Error("OpenRouter API returned no usable image models");
	const aiGateway = await load("Vercel AI Gateway models", fetchAiGatewayCatalog, { chat: [], classifiers: [] });
	const radius = await load("Radius models", fetchRadiusCatalog, {
		chat: [],
		images: [],
		classifiers: [],
	});

	return { modelsDev, modelsDevDecisions, openRouter, aiGateway, nvidiaModelIds, radius };
}
