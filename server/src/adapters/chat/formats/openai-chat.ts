import type { ChatProvider } from '../../../../../shared/protocol.ts';
import type { Json } from '../body.ts';
import { appendOpenRouterReasoning, isOpenRouterUrl } from '../openrouter.ts';
import {
  type AssistantAnswer,
  ChatHttpError,
  finishBody,
  finishHeaders,
  joinUrl,
  loadParts,
  type LoadedPart,
  toolMediaParts,
  TOOL_MEDIA_INTRO,
  parseJson,
  rawFits,
  type SseEvent,
  type StopKind,
  type StreamHooks,
  SUMMARY_PREFIX,
  sortedTools,
  splitInputUsage,
  addWebSource,
  type ToolCall,
  type Usage,
  type WebSource,
  type WireFormat,
} from '../wire.ts';

/**
 * OpenAI Chat Completions and the many APIs that copy it (DeepSeek, GLM, Kimi, OpenRouter, local servers).
 * Reasoning comes back as `reasoning_content` (DeepSeek, GLM) or `reasoning` (OpenRouter); it is sent back as
 * `reasoning_content`, which the APIs that need it in a tool loop (DeepSeek, GLM) read.
 */

type Msg = Record<string, Json>;

/**
 * Chat Completions has no web search of its own; some providers add one each their way, told apart by the Base URL:
 * GLM a `web_search` tool searched on the server in the same request (results in a top-level `web_search` array), Qwen
 * `enable_search` in the body (searched on the server), Kimi the function tools of its official web-search formula,
 * which the adapter runs through Kimi's Formula API (adapter.ts).
 */
export type ChatSearchKind = 'glm' | 'kimi' | 'qwen' | 'openrouter';

export function chatSearchKind(baseUrl: string): ChatSearchKind | null {
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
  const on = (d: string) => host === d || host.endsWith(`.${d}`);
  if (isOpenRouterUrl(baseUrl)) return 'openrouter';
  if (on('bigmodel.cn') || on('z.ai')) return 'glm';
  if (on('moonshot.cn') || on('moonshot.ai') || on('kimi.ai') || on('kimi.com')) return 'kimi';
  if (on('aliyuncs.com')) return 'qwen';
  return null;
}

/** Kimi's official web-search tools: listed at `formulas/{uri}/tools`, run at `formulas/{uri}/fibers` (Base URL …/v1). */
export const KIMI_SEARCH_FORMULA = 'moonshot/web-search:latest';

const auth = (key: string | null): Record<string, string> => (key ? { authorization: `Bearer ${key}` } : {});

const partJson = (p: LoadedPart): Json =>
  p.type === 'text'
    ? { type: 'text', text: p.text }
    : p.type === 'image'
      ? { type: 'image_url', image_url: { url: `data:${p.mime};base64,${p.data}` } }
      : { type: 'file', file: { filename: p.name, file_data: `data:application/pdf;base64,${p.data}` } };

export const openaiChat: WireFormat = {
  async build(spec) {
    const router = isOpenRouterUrl(spec.provider.baseUrl);
    const messages: Msg[] = [];
    if (spec.system) messages.push({ role: 'system', content: spec.system });
    for (const it of spec.items) {
      if (it.role === 'summary') {
        messages.push({ role: 'user', content: SUMMARY_PREFIX + it.text });
      } else if (it.role === 'user') {
        const parts = await loadParts(it.parts, spec.model);
        const content: Json[] = parts.map(partJson);
        const prev = messages[messages.length - 1];
        // Consecutive user messages are merged (some APIs refuse two in a row).
        if (prev?.role === 'user' && Array.isArray(prev.content)) (prev.content as Json[]).push(...content);
        else if (prev?.role === 'user' && typeof prev.content === 'string') prev.content = [{ type: 'text', text: prev.content }, ...content];
        else messages.push({ role: 'user', content: content.length ? content : [{ type: 'text', text: ' ' }] });
      } else if (it.role === 'assistant') {
        const m: Msg = { role: 'assistant', content: it.text || null };
        if (it.toolCalls.length) {
          m.tool_calls = it.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.args || '{}' } }));
        }
        const raw = rawFits(it.raw, spec) ? (it.raw!.data as { reasoning_content?: string; reasoning_details?: Json[] } | null) : null;
        if (router && raw?.reasoning_details?.length) m.reasoning_details = raw.reasoning_details;
        else if (raw?.reasoning_content) m.reasoning_content = raw.reasoning_content;
        if (m.content === null && !m.tool_calls) m.content = '';
        messages.push(m);
      } else {
        for (const r of it.results) messages.push({ role: 'tool', tool_call_id: r.callId, content: r.content });
        // Tool messages take text only: images and PDFs a tool returned follow as a user message.
        const media = toolMediaParts(it.results, spec.model);
        if (media.length) messages.push({ role: 'user', content: [{ type: 'text', text: TOOL_MEDIA_INTRO }, ...media.map(partJson)] });
      }
    }
    const max = spec.maxOutputTokens ?? spec.model.maxOutputTokens;
    const body: Record<string, Json> = {
      model: spec.model.id,
      messages,
      stream: true,
      // Use the member's explicit server tool setting even if the account defaults to the legacy plugin.
      ...(router
        ? { session_id: spec.session, plugins: [{ id: 'web', enabled: false }] }
        : { stream_options: { include_usage: true } }),
      // OpenAI itself only takes max_completion_tokens for reasoning models; the copies take max_tokens.
      [/api\.openai\.com/i.test(spec.provider.baseUrl) ? 'max_completion_tokens' : 'max_tokens']: max,
    };
    const tools: Json[] = sortedTools(spec.tools).map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.parameters as Json },
    }));
    const search = spec.webSearch ? chatSearchKind(spec.provider.baseUrl) : null;
    if (search === 'glm') tools.push({ type: 'web_search', web_search: GLM_SEARCH(spec.provider.baseUrl) });
    else if (search === 'qwen') body.enable_search = true;
    else if (search === 'openrouter') tools.push({ type: 'openrouter:web_search' });
    if (tools.length) body.tools = tools;
    return {
      url: joinUrl(spec.provider.baseUrl, 'chat/completions'),
      headers: finishHeaders(auth(spec.key), spec),
      body: finishBody(body, spec),
    };
  },

  async parse(events, hooks, endpoint) {
    return parseChatStream(events, hooks, chatSearchKind(endpoint ?? ''));
  },

  builtInTools(provider, _model, webSearch) {
    const kind = webSearch ? chatSearchKind(provider.baseUrl) : null;
    // Kimi's search tools are function tools, already in the tool list.
    return kind && kind !== 'kimi' ? `search:${kind}` : '';
  },

  check(provider: ChatProvider, key: string | null) {
    return { method: 'GET', url: joinUrl(provider.baseUrl, 'models'), headers: { accept: 'application/json', ...auth(key) } };
  },

  models(json) {
    const data = (json as { data?: unknown })?.data;
    return Array.isArray(data) ? data.map((m) => (m as { id?: unknown }).id).filter((x): x is string => typeof x === 'string') : null;
  },
};

/** GLM's search on its Chinese site (search_pro, 0.03 CNY a search) and on Z.ai (the engine its guide names). */
const GLM_SEARCH = (baseUrl: string): Json => ({ enable: true, search_engine: /z\.ai/i.test(baseUrl) ? 'search-prime' : 'search_pro', search_result: true });

export async function parseChatStream(events: AsyncIterable<SseEvent>, hooks: StreamHooks, providerKind: ChatSearchKind | null = null): Promise<AssistantAnswer> {
  const router = providerKind === 'openrouter';
  let searches = 0;
  let text = '';
  let reasoning = '';
  let finish: string | null = null;
  let usage: Usage | null = null;
  let tier: string | null = null;
  const details: Record<string, Json>[] = [];
  const webSources = new Map<string, WebSource>();
  const calls = new Map<number, ToolCall>();
  for await (const ev of events) {
    if (ev.data === '[DONE]') break;
    const j = parseJson(ev.data) as Record<string, unknown> | undefined;
    if (!j) continue;
    if (j.error) {
      const e = j.error as { message?: string; code?: unknown };
      throw new ChatHttpError(Number(e.code) || 0, String(e.message ?? 'stream error'), { beforeOutput: !text && !calls.size, providerError: e });
    }
    const u = j.usage as Record<string, unknown> | null | undefined;
    if (u) usage = chatUsage(u, providerKind);
    if (typeof j.service_tier === 'string' && j.service_tier) tier = j.service_tier;
    // GLM: the results of a search it ran, once per answer (a chunk carrying them, or the whole answer). Qwen: how many
    // searches it ran, in the usage when it reports tool usage.
    if (Array.isArray(j.web_search) && j.web_search.length && !searches) {
      searches = 1;
      hooks.webSearch?.(null);
    }
    for (const source of Array.isArray(j.web_search) ? j.web_search : []) {
      addWebSource(webSources, source?.link, source?.title, source?.refer);
    }
    const reportedSearches = router
      ? (u?.server_tool_use as { web_search_requests?: unknown } | undefined)?.web_search_requests
      : (u?.x_tools as { search?: { count?: unknown } } | undefined)?.search?.count;
    if (typeof reportedSearches === 'number' && Number.isSafeInteger(reportedSearches) && reportedSearches > searches) {
      const next = Math.min(reportedSearches, 1000);
      for (let i = searches; i < next; i++) hooks.webSearch?.(null);
      searches = next;
    }
    const choice = (j.choices as Record<string, unknown>[] | undefined)?.[0];
    if (!choice) continue;
    const d = (choice.delta ?? {}) as Record<string, unknown>;
    if (router) {
      appendOpenRouterReasoning(details, d.reasoning_details);
      for (const annotation of Array.isArray(d.annotations) ? d.annotations : []) {
        if (annotation?.type !== 'url_citation') continue;
        addWebSource(webSources, annotation.url_citation?.url, annotation.url_citation?.title);
      }
    }
    const r = typeof d.reasoning_content === 'string' ? d.reasoning_content : typeof d.reasoning === 'string' ? d.reasoning : '';
    if (r) {
      reasoning += r;
      hooks.reasoning(r);
    }
    if (typeof d.content === 'string' && d.content) {
      text += d.content;
      hooks.text(d.content);
    }
    for (const tc of (d.tool_calls as Record<string, unknown>[] | undefined) ?? []) {
      const idx = typeof tc.index === 'number' ? tc.index : calls.size;
      const f = (tc.function ?? {}) as { name?: string; arguments?: string };
      const cur = calls.get(idx) ?? { id: '', name: '', args: '' };
      if (typeof tc.id === 'string' && tc.id) cur.id = tc.id;
      if (f.name) cur.name += f.name;
      if (f.arguments) cur.args += f.arguments;
      calls.set(idx, cur);
    }
    if (typeof choice.finish_reason === 'string') finish = choice.finish_reason;
  }
  const toolCalls = [...calls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([i, c]) => ({ ...c, id: c.id || `call_${i}` }))
    .filter((c) => c.name);
  const stop: StopKind =
    toolCalls.length ? 'tool_calls' : finish === 'length' ? 'max_tokens' : finish === 'content_filter' ? 'refusal' : finish === 'stop' || finish === null ? 'end' : 'other';
  let visibleReasoning = reasoning;
  for (const detail of details) {
    const value = detail.type === 'reasoning.text' ? detail.text : detail.type === 'reasoning.summary' ? detail.summary : null;
    if (typeof value !== 'string' || !value.trim()) continue;
    const seen = visibleReasoning.trim();
    const next = value.trim();
    if (seen.includes(next)) continue;
    const addition = seen && next.startsWith(seen) ? next.slice(seen.length) : (seen ? '\n\n' : '') + next;
    visibleReasoning += addition;
    hooks.reasoning(addition);
  }
  return {
    text,
    reasoning: visibleReasoning,
    toolCalls,
    raw: reasoning || details.length ? { ...(reasoning && { reasoning_content: reasoning }), ...(details.length && { reasoning_details: details }) } : null,
    stop,
    stopDetail: stop === 'other' || stop === 'refusal' ? finish : null,
    usage,
    webSearches: searches,
    ...(webSources.size && { webSources: [...webSources.values()] }),
    tier,
  };
}

function chatUsage(u: Record<string, unknown>, providerKind: ChatSearchKind | null): Usage {
  const router = providerKind === 'openrouter';
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const prompt = n(u.prompt_tokens ?? (router ? u.input_tokens : undefined));
  const details = (u.prompt_tokens_details ?? {}) as Record<string, unknown>;
  // DeepSeek reports cache hits as prompt_cache_hit_tokens; the rest as prompt_tokens_details.cached_tokens.
  const input = splitInputUsage(prompt, n(details.cached_tokens) || n(u.prompt_cache_hit_tokens),
    router || providerKind === 'kimi' ? n(details.cache_write_tokens) : 0);
  const out = (u.completion_tokens_details ?? {}) as Record<string, unknown>;
  const cost = router && typeof u.cost === 'number' && Number.isFinite(u.cost) && u.cost >= 0 ? u.cost : undefined;
  return {
    ...input,
    output: n(u.completion_tokens ?? (router ? u.output_tokens : undefined)), reasoning: n(out.reasoning_tokens),
    ...(cost !== undefined && { costUsd: cost }),
  };
}
