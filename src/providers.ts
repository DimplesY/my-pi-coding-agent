import {
	createProvider,
	type Api,
	type Model,
	type Models,
	type MutableModels,
} from "@earendil-works/pi-ai";
import * as openaiCompletions from "@earendil-works/pi-ai/api/openai-completions";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";

export interface CustomEndpointOptions {
	model: string;
	baseUrl: string;
	apiKey?: string;
	/** Defaults to the model id. */
	name?: string;
}

/**
 * Register an OpenAI-compatible endpoint (Ollama, vLLM, LM Studio, a proxy…)
 * as provider `custom`, then return its model.
 */
export function registerCustomEndpoint(models: MutableModels, options: CustomEndpointOptions): Model<"openai-completions"> {
	const modelId = options.model;
	const providerId = "custom";
	const model: Model<"openai-completions"> = {
		id: modelId,
		name: options.name ?? modelId,
		api: "openai-completions",
		provider: providerId,
		baseUrl: options.baseUrl,
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
	};

	models.setProvider(
		createProvider({
			id: providerId,
			name: "Custom endpoint",
			baseUrl: options.baseUrl,
			models: [model],
			auth: {
				apiKey: {
					name: "Custom endpoint API key",
					resolve: async () => ({ auth: { ...(options.apiKey ? { apiKey: options.apiKey } : {}) }, source: "flag/env" }),
				},
			},
			api: {
				stream: openaiCompletions.stream,
				streamSimple: openaiCompletions.streamSimple,
			},
		}),
	);

	return model;
}

export function createDefaultModels(): MutableModels {
	return builtinModels();
}

/** Resolve `provider/model-id`, or pick the first model with configured auth. */
export async function resolveModel(models: Models, spec: string | undefined): Promise<Model<Api>> {
	if (spec) {
		const separator = spec.indexOf("/");
		if (separator <= 0 || separator === spec.length - 1) {
			throw new Error(`Invalid model "${spec}". Expected "provider/model-id".`);
		}
		const provider = spec.slice(0, separator);
		const id = spec.slice(separator + 1);
		const model = models.getModel(provider, id);
		if (!model) {
			const candidates = models
				.getModels(provider)
				.slice(0, 20)
				.map((entry) => entry.id);
			throw new Error(
				`Unknown model "${spec}".` +
					(candidates.length
						? ` ${provider} models include: ${candidates.join(", ")}`
						: ` No models are registered for provider "${provider}".`),
			);
		}
		return model;
	}

	const available = await models.getAvailable();
	const model = available[0];
	if (!model) {
		throw new Error(
			"No model has configured credentials. Set a provider API key (for example ANTHROPIC_API_KEY or OPENAI_API_KEY), " +
				'or pass --base-url/--api-key for an OpenAI-compatible endpoint.',
		);
	}
	if (available.length > 1) {
		console.error(`No --model given; using ${model.provider}/${model.id} (${available.length} available).`);
	}
	return model;
}
