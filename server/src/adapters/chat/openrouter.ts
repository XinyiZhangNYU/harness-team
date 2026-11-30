import type { ChatApiFormat, ChatModelFields, ChatProvider } from '../../../../shared/protocol.ts';
import type { Json } from './body.ts';

export function isOpenRouterUrl(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl);
    return url.protocol === 'https:' && url.hostname === 'openrouter.ai';
  } catch {
    return false;
  }
}

export function isOpenRouterProvider(provider: Pick<ChatProvider, 'baseUrl' | 'format'>): boolean {
  return (provider.format === 'openai_chat' || provider.format === 'openai_responses') && isOpenRouterUrl(provider.baseUrl);
}

type OpenRouterModel = Partial<ChatModelFields> & { endpoints?: string[] };
export type OpenRouterCatalog = Record<string, OpenRouterModel>;

export const isOpenRouterModelId = (value: string): boolean =>
  value.length <= 200 && /^~?[\w.:/@+-]+$/.test(value);

export function acceptsOpenRouterChat(id: string, format: ChatApiFormat, model?: OpenRouterModel): boolean {
  if (id.toLowerCase().endsWith(':batch')) return false;
  const endpoint = format === 'openai_responses' ? '/api/v1/responses' : '/api/v1/chat/completions';
  return !model?.endpoints || model.endpoints.includes(endpoint);
}

const EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

const tokens = (value: unknown, min: number, max: number): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : undefined;

function rate(value: unknown): number | null {
  const amount = typeof value === 'string' && value.trim() ? Number(value) : value;
  const converted = typeof amount === 'number' ? amount * 1_000_000 : NaN;
  return Number.isFinite(converted) && converted >= 0 ? converted : null;
}

/** Keep only bounded, public catalog fields. Prices are USD per million tokens in HT. */
export function openRouterCatalog(payload: unknown): OpenRouterCatalog {
  const data = (payload as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return {};
  const entries: [string, OpenRouterModel][] = [];
  for (const model of data.slice(0, 1500)) {
    if (typeof model?.id !== 'string' || !isOpenRouterModelId(model.id)) continue;
    const context = tokens(model.context_length, 1000, 10_000_000);
    const output = tokens(model.top_provider?.max_completion_tokens, 256, Math.min(context ?? 2_000_000, 2_000_000));
    const inputModalities = Array.isArray(model.architecture?.input_modalities) ? model.architecture.input_modalities : null;
    const params: string[] | null = Array.isArray(model.supported_parameters) ? model.supported_parameters : null;
    const tools = params?.includes('tools');
    const efforts = Array.isArray(model.reasoning?.supported_efforts)
      ? EFFORT_LEVELS.filter(level => model.reasoning.supported_efforts.includes(level)) : undefined;
    const endpoints = Array.isArray(model.endpoints) ? model.endpoints
      .filter((path: unknown): path is string => typeof path === 'string' && path.startsWith('/api/v1/') && path.length < 100)
      .slice(0, 20) : undefined;
    const input = rate(model.pricing?.prompt);
    const completion = rate(model.pricing?.completion);
    const fields: OpenRouterModel = {
      ...(typeof model.name === 'string' && model.name.trim() && { displayName: model.name.trim().slice(0, 100) }),
      ...(context !== undefined && { contextTokens: context }),
      ...(output !== undefined ? { maxOutputTokens: output } : context !== undefined && { maxOutputTokens: Math.min(context, 16_384) }),
      ...(inputModalities && { image: inputModalities.includes('image'), pdf: inputModalities.includes('file') }),
      ...(tools !== undefined && { tools, webSearch: tools }),
      ...(endpoints && { endpoints }),
      ...(efforts && {
        reasoningLevels: efforts,
        reasoningMapping: efforts.length ? JSON.stringify({ reasoning: { effort: '{level}' } }) : '',
      }),
      ...(input !== null && completion !== null && {
        price: {
          input, output: completion,
          cacheRead: rate(model.pricing?.input_cache_read) ?? input,
          cacheWrite: rate(model.pricing?.input_cache_write) ?? input,
        },
      }),
    };
    entries.push([model.id, fields]);
  }
  return Object.fromEntries(entries);
}

/** Assemble fragments of an indexed reasoning block without changing the order or the opaque fields. */
export function appendOpenRouterReasoning(details: Record<string, Json>[], value: unknown): void {
  if (!Array.isArray(value)) return;
  for (const fragment of value) {
    if (!fragment || typeof fragment !== 'object' || Array.isArray(fragment)) continue;
    const match = details.find(d => typeof fragment.index === 'number'
      ? d.index === fragment.index && (typeof fragment.type !== 'string' || d.type === fragment.type)
      : typeof fragment.id === 'string' && d.id === fragment.id && d.type === fragment.type && d.format === fragment.format);
    if (!match) {
      details.push(Object.assign(Object.create(null), fragment));
      continue;
    }
    for (const [key, part] of Object.entries(fragment) as [string, Json][]) {
      if (part === null && match[key] != null) continue;
      if ((key === 'text' || key === 'summary' || key === 'data') && typeof part === 'string' && typeof match[key] === 'string') {
        match[key] += part;
      } else {
        match[key] = part;
      }
    }
  }
}
