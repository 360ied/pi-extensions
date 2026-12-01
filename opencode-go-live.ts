import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AnyModel, Api, Model } from "@earendil-works/pi-ai";
import { getAllBuiltinModels } from "@earendil-works/pi-ai/providers/all";

const MODELS_URL = "https://opencode.ai/inference/go/v1/models";
const PROVIDER = "opencode-go";
const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

// Preserve Pi's hand-tuned transport metadata across OpenCode model renames.
const PREVIOUS_IDS: Record<string, string> = {
	"step-5": "step-5-preview",
	"hy4-flash": "hy4-flash-free",
};

type PriceOverride = {
	when?: { context?: { gt?: number } };
	price?: number;
	cache?: { read?: number; write?: number };
};

type TextPrice = {
	price?: number;
	cache?: { read?: number; write?: number };
	overrides?: PriceOverride[];
};

type OpenCodeModel = {
	id: string;
	name?: string;
	type?: string;
	recommended_api?: string;
	api?: Record<string, { base_url?: string } | undefined>;
	modalities?: { input?: string[] };
	capabilities?: { reasoning?: { supported?: boolean; toggle?: boolean; effort?: string[] } };
	limit?: { context?: number; output?: number };
	cost?: { text?: { input?: TextPrice; output?: TextPrice } };
};

const API_FOR: Record<string, Api> = {
	"chat-completions": "openai-completions",
	responses: "openai-responses",
	messages: "anthropic-messages",
	"generate-content": "google-generative-ai",
	interactions: "google-generative-ai",
};

function isChat(model: AnyModel): model is Model<Api> {
	return !model.type || model.type === "chat";
}

function transportFor(live: OpenCodeModel): { api: Api; baseUrl: string } | undefined {
	const endpoints = live.api ?? {};
	const candidates = [
		live.recommended_api,
		"chat-completions",
		"responses",
		"messages",
		"generate-content",
		"interactions",
	];

	for (const candidate of candidates) {
		if (!candidate) continue;
		const api = API_FOR[candidate];
		// Pi's Google adapter uses generate-content, not Interactions.
		const endpoint = endpoints[candidate] ??
			(candidate === "interactions" ? endpoints["generate-content"] : undefined);
		if (!api || !endpoint?.base_url) continue;

		let baseUrl = endpoint.base_url;
		// The Anthropic SDK appends /v1/messages itself.
		if (api === "anthropic-messages") baseUrl = baseUrl.replace(/\/v1\/?$/, "");
		return { api, baseUrl };
	}
	return undefined;
}

function overrideAt(overrides: PriceOverride[] | undefined, threshold: number): PriceOverride | undefined {
	return overrides?.find((override) => override.when?.context?.gt === threshold);
}

function costFor(live: OpenCodeModel): Model<Api>["cost"] | undefined {
	const text = live.cost?.text;
	if (!text || typeof text.input?.price !== "number" || typeof text.output?.price !== "number") {
		return undefined;
	}

	const input = text.input;
	const output = text.output;
	const cost: Model<Api>["cost"] = {
		input: input.price,
		output: output.price,
		cacheRead: input.cache?.read ?? 0,
		cacheWrite: input.cache?.write ?? 0,
	};
	const thresholds = new Set<number>();
	for (const override of [...(input.overrides ?? []), ...(output.overrides ?? [])]) {
		const threshold = override.when?.context?.gt;
		if (typeof threshold === "number") thresholds.add(threshold);
	}

	if (thresholds.size > 0) {
		cost.tiers = [...thresholds].sort((a, b) => a - b).map((threshold) => {
			const inputOverride = overrideAt(input.overrides, threshold);
			const outputOverride = overrideAt(output.overrides, threshold);
			return {
				inputTokensAbove: threshold,
				input: inputOverride?.price ?? cost.input,
				output: outputOverride?.price ?? cost.output,
				cacheRead: inputOverride?.cache?.read ?? cost.cacheRead,
				cacheWrite: inputOverride?.cache?.write ?? cost.cacheWrite,
			};
		});
	}
	return cost;
}

function thinkingLevelsFor(live: OpenCodeModel): Model<Api>["thinkingLevelMap"] {
	const reasoning = live.capabilities?.reasoning;
	if (!reasoning?.effort?.length) return undefined;

	const map: Record<string, string | null> = Object.fromEntries(LEVELS.map((level) => [level, null]));
	for (const effort of reasoning.effort) {
		const level = effort === "none" ? "off" : effort;
		if ((LEVELS as readonly string[]).includes(level)) map[level] = effort;
	}
	// A toggle uses the API adapter's native reasoning-off behavior.
	if (reasoning.toggle) delete map.off;
	return map;
}

function convert(live: OpenCodeModel, previous?: Model<Api>): Model<Api> | undefined {
	const transport = previous
		? { api: previous.api, baseUrl: previous.baseUrl }
		: transportFor(live);
	if (!transport) return undefined;

	const hasImages = live.modalities?.input?.some((value) => value.startsWith("image/")) ?? false;
	return {
		...previous,
		id: live.id,
		name: live.name ?? live.id,
		type: "chat",
		api: transport.api,
		provider: PROVIDER,
		baseUrl: transport.baseUrl,
		reasoning: live.capabilities?.reasoning?.supported ?? previous?.reasoning ?? false,
		thinkingLevelMap: previous?.thinkingLevelMap ?? thinkingLevelsFor(live),
		input: hasImages ? ["text", "image"] : ["text"],
		cost: costFor(live) ?? previous?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: live.limit?.context ?? previous?.contextWindow ?? 128_000,
		maxTokens: live.limit?.output ?? previous?.maxTokens ?? 16_384,
	};
}

function baseline(stored?: readonly AnyModel[]): AnyModel[] {
	return stored?.length ? [...stored] : getAllBuiltinModels(PROVIDER);
}

export default function (pi: ExtensionAPI) {
	pi.registerProvider(PROVIDER, {
		async refreshModels(context) {
			const cached = baseline(context.stored?.models);
			if (!context.allowNetwork) return cached;

			const token = context.credential?.type === "api_key"
				? context.credential.key
				: context.credential?.access;
			const response = await fetch(MODELS_URL, {
				headers: {
					"User-Agent": "pi/opencode-go-live",
					"x-opencode-client": "pi",
					...(token ? { Authorization: `Bearer ${token}` } : {}),
				},
				signal: context.signal,
			});
			if (!response.ok) throw new Error(`OpenCode Go model refresh failed: HTTP ${response.status}`);

			const payload = (await response.json()) as { data?: OpenCodeModel[] };
			if (!Array.isArray(payload.data)) throw new Error("OpenCode Go returned an invalid model list");

			const previous = new Map<string, Model<Api>>();
			for (const model of cached.filter(isChat)) previous.set(model.id, model);
			for (const [currentId, previousId] of Object.entries(PREVIOUS_IDS)) {
				const model = previous.get(previousId);
				if (model && !previous.has(currentId)) previous.set(currentId, model);
			}

			const chatModels = payload.data
				.filter((model) => model.type === "chat")
				.map((model) => convert(model, previous.get(model.id)))
				.filter((model): model is Model<Api> => model !== undefined);
			if (chatModels.length === 0) throw new Error("OpenCode Go returned no usable chat models");

			// Keep any non-chat entries Pi already supports; replace the chat catalog.
			const models = [...cached.filter((model) => !isChat(model)), ...chatModels];
			await context.publish({ persist: { models, checkedAt: Date.now() } });
			return models;
		},
	});
}
