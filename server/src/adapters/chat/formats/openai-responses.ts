import type { ChatProvider } from '../../../../../shared/protocol.ts';
import type { Json } from '../body.ts';
import { ZHIPU_RESPONSES_BASE_URL } from '../catalog.ts';
import {
  addWebSource,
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
  type StopKind,
  SUMMARY_PREFIX,
  sortedTools,
  splitInputUsage,
  type ToolCall,
  type Usage,
  type WebSource,
  type WireFormat,
} from '../wire.ts';
import { chatSearchKind, openaiChat, type ChatSearchKind } from './openai-chat.ts';

/**
 * OpenAI Responses API, stateless: `store: false`, and the model's own output items (reasoning with its encrypted
 * content, messages, function calls) are sent back as input. Ids and statuses are removed from replayed items (they
 * refer to stored items, which do not exist), and web search calls are dropped (they cannot be sent back).
 */

type Item = Record<string, Json>;

const auth = (key: string | null): Record<string, string> => (key ? { authorization: `Bearer ${key}` } : {});

function replayItems(items: unknown, text: string): Item[] {
  if (!Array.isArray(items)) return [];
  const out: Item[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const it = { ...(raw as Item) };
    if (it.type === 'web_search_call') continue;
    delete it.id;
    delete it.status;
    out.push(it);
  }
  if (!out.length) return out;
  const original = out.flatMap(it => it.type === 'message' && Array.isArray(it.content) ? it.content as Item[] : [])
    .filter(part => part?.type === 'output_text' && typeof part.text === 'string')
    .map(part => part.text).join('');
  const extra = text.startsWith(original) ? text.slice(original.length) : text;
  if (extra.trim()) {
    const call = out.findIndex(it => it.type === 'function_call');
    out.splice(call < 0 ? out.length : call, 0, { role: 'assistant', content: [{ type: 'output_text', text: extra }] });
  }
  return out;
}

function mergeOutput(done: { item: Item; index: number | null }[], final: unknown): Item[] {
  const output = Array.isArray(final) ? final.filter((item): item is Item => !!item && typeof item === 'object' && !Array.isArray(item)) : [];
  for (const { item, index } of done) {
    const match = output.findIndex(other => (typeof item.id === 'string' && item.id === other.id)
      || (item.type === 'function_call' && typeof item.call_id === 'string' && item.call_id === other.call_id)
      || JSON.stringify(item) === JSON.stringify(other));
    if (match >= 0) output[match] = { ...item, ...output[match] };
    else if (index !== null && output[index]?.type === item.type && !(output[index]?.id && item.id)
      && !(output[index]?.call_id && item.call_id)) output[index] = { ...item, ...output[index] };
    else if (index !== null && index <= output.length) output.splice(index, 0, item);
    else output.push(item);
  }
  return output;
}

const partJson = (p: LoadedPart): Json =>
  p.type === 'text'
    ? { type: 'input_text', text: p.text }
    : p.type === 'image'
      ? { type: 'input_image', image_url: `data:${p.mime};base64,${p.data}` }
      : { type: 'input_file', filename: p.name, file_data: `data:application/pdf;base64,${p.data}` };

export const openaiResponses: WireFormat = {
  async build(spec) {
    const providerKind = chatSearchKind(spec.provider.baseUrl);
    const router = providerKind === 'openrouter';
    const input: Item[] = [];
    for (const it of spec.items) {
      if (it.role === 'summary') {
        input.push({ role: 'user', content: [{ type: 'input_text', text: SUMMARY_PREFIX + it.text }] });
      } else if (it.role === 'user') {
        const parts = await loadParts(it.parts, spec.model);
        const content: Json[] = parts.map(partJson);
        const prev = input[input.length - 1];
        if (prev?.role === 'user' && Array.isArray(prev.content)) (prev.content as Json[]).push(...content);
        else input.push({ role: 'user', content: content.length ? content : [{ type: 'input_text', text: ' ' }] });
      } else if (it.role === 'assistant') {
        if (rawFits(it.raw, spec)) {
          const replay = replayItems(it.raw!.data, it.text);
          if (replay.length) { input.push(...replay); continue; }
        }
        if (it.text) input.push({ role: 'assistant', content: [{ type: 'output_text', text: it.text }] });
        for (const c of it.toolCalls) input.push({ type: 'function_call', call_id: c.id, name: c.name, arguments: c.args || '{}' });
      } else {
        for (const r of it.results) input.push({ type: 'function_call_output', call_id: r.callId, output: r.content });
        // Images and PDFs a tool returned follow as a user message (understood by every Responses-compatible API).
        const media = toolMediaParts(it.results, spec.model);
        if (media.length) input.push({ role: 'user', content: [{ type: 'input_text', text: TOOL_MEDIA_INTRO }, ...media.map(partJson)] });
      }
    }
    const tools: Json[] = sortedTools(spec.tools).map((t) => ({
      type: 'function',
      name: t.name,
      description: t.description,
      parameters: t.parameters as Json,
      strict: false,
    }));
    if (spec.webSearch) tools.push({ type: router ? 'openrouter:web_search' : 'web_search' });
    const include = providerKind === 'kimi' || providerKind === 'glm' ? [] : ['reasoning.encrypted_content'];
    if (spec.webSearch && (router || providerKind === 'kimi')) include.push('web_search_call.action.sources');
    const body: Record<string, Json> = {
      model: spec.model.id,
      input,
      stream: true,
      store: false,
      ...(include.length && { include }),
      ...(router && { plugins: [{ id: 'web', enabled: false }] }),
      max_output_tokens: spec.maxOutputTokens ?? spec.model.maxOutputTokens,
    };
    if (spec.system) body.instructions = spec.system;
    if (tools.length) body.tools = tools;
    return {
      url: joinUrl(spec.provider.baseUrl, 'responses'),
      headers: finishHeaders(auth(spec.key), spec),
      body: finishBody(body, spec),
    };
  },

  async parse(events, hooks, endpoint) {
    const providerKind = chatSearchKind(endpoint ?? '');
    let text = '';
    let reasoning = '';
    const done: { item: Item; index: number | null }[] = [];
    let final: Record<string, unknown> | null = null;
    let searches = 0;
    for await (const ev of events) {
      const j = parseJson(ev.data) as Record<string, unknown> | undefined;
      if (!j) continue;
      const type = String(j.type ?? ev.event ?? '');
      if (type === 'response.output_text.delta' && typeof j.delta === 'string') {
        text += j.delta;
        hooks.text(j.delta);
      } else if ((type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') && typeof j.delta === 'string') {
        reasoning += j.delta;
        hooks.reasoning(j.delta);
      } else if (type === 'response.reasoning_summary_part.done' && reasoning && !reasoning.endsWith('\n\n')) {
        reasoning += '\n\n';
        hooks.reasoning('\n\n');
      } else if (type === 'response.output_item.done' && j.item && typeof j.item === 'object') {
        const item = j.item as Item;
        const index = typeof j.output_index === 'number' && Number.isSafeInteger(j.output_index) && j.output_index >= 0 ? j.output_index : null;
        done.push({ item, index });
      } else if (type === 'response.completed' || type === 'response.incomplete') {
        final = (j.response ?? null) as Record<string, unknown> | null;
      } else if (type === 'response.failed' || type === 'error') {
        const r = (j.response ?? j) as { error?: { message?: string; code?: string }; message?: string; code?: string };
        const msg = r.error?.message ?? r.message ?? 'the response failed';
        throw new ChatHttpError(0, `${r.error?.code ?? r.code ?? ''} ${msg}`.trim(), { beforeOutput: !text && !done.length, providerError: r });
      }
    }
    const output = mergeOutput(done, final?.output);
    const sources = new Map<string, WebSource>();
    for (const item of output) {
      if (item.type !== 'web_search_call') continue;
      const action = item.action as Item | undefined;
      searches++;
      hooks.webSearch?.(typeof action?.query === 'string' ? action.query : null);
    }
    for (const item of [...done.map(result => result.item), ...output]) {
      if (item?.type === 'web_search_call') {
        const action = item.action as Item | undefined;
        for (const source of Array.isArray(action?.sources) ? action.sources as Item[] : []) {
          if (source) addWebSource(sources, source.url, source.title);
        }
      } else if (item?.type === 'message' && Array.isArray(item.content)) {
        for (const content of item.content as Item[]) {
          for (const annotation of Array.isArray(content?.annotations) ? content.annotations as Item[] : []) {
            if (annotation?.type !== 'url_citation') continue;
            const citation = (annotation.url_citation ?? annotation) as Item;
            addWebSource(sources, citation.url, citation.title);
          }
        }
      }
    }
    if (!reasoning && providerKind === 'openrouter') {
      const summary = output
        .filter(it => it?.type === 'reasoning')
        .flatMap(it => {
          const parts = Array.isArray(it.summary) && it.summary.length ? it.summary : it.content;
          return Array.isArray(parts) ? (parts as Item[]).map(part => part?.text) : [];
        })
        .filter((value): value is string => typeof value === 'string' && !!value.trim())
        .join('\n\n');
      if (summary) {
        reasoning = summary;
        hooks.reasoning(summary);
      }
    }
    if (!text) {
      for (const it of output) {
        if (it.type !== 'message') continue;
        for (const c of (it.content as Item[] | undefined) ?? []) if (c.type === 'output_text' && typeof c.text === 'string') text += c.text;
      }
    }
    const toolCalls: ToolCall[] = output
      .filter((it) => it.type === 'function_call')
      .map((it) => ({ id: String(it.call_id ?? it.id ?? ''), name: String(it.name ?? ''), args: String(it.arguments ?? '{}') }))
      .filter((c) => c.name && c.id);
    const status = (final as Record<string, unknown> | null)?.status;
    const incomplete = (final?.incomplete_details ?? null) as { reason?: string } | null;
    const stop: StopKind = toolCalls.length
      ? 'tool_calls'
      : status === 'incomplete'
        ? incomplete?.reason === 'max_output_tokens'
          ? 'max_tokens'
          : incomplete?.reason === 'content_filter'
            ? 'refusal'
            : 'other'
        : final || output.length
          ? 'end'
          : 'other';
    return {
      text,
      reasoning,
      toolCalls,
      raw: output,
      stop,
      stopDetail: stop === 'other' || stop === 'refusal' ? (incomplete?.reason ?? (final ? null : 'the stream ended before the response completed')) : null,
      usage: final?.usage ? responsesUsage(final.usage as Record<string, unknown>, providerKind) : null,
      webSearches: searches,
      ...(sources.size && { webSources: [...sources.values()] }),
      tier: typeof final?.service_tier === 'string' && final.service_tier ? final.service_tier : null,
    };
  },

  check(provider: ChatProvider, key: string | null) {
    // The Responses API does not document a model list. The catalog uses the same Zhipu API key.
    if (provider.baseUrl === ZHIPU_RESPONSES_BASE_URL) {
      return openaiChat.check({ ...provider, baseUrl: 'https://open.bigmodel.cn/api/paas/v4' }, key, null);
    }
    return { method: 'GET', url: joinUrl(provider.baseUrl, 'models'), headers: { accept: 'application/json', ...auth(key) } };
  },

  models: openaiChat.models,
};

function responsesUsage(u: Record<string, unknown>, providerKind: ChatSearchKind | null): Usage {
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const details = u.input_tokens_details as Record<string, unknown> | undefined;
  const router = providerKind === 'openrouter';
  const cost = router && typeof u.cost === 'number' && Number.isFinite(u.cost) && u.cost >= 0 ? u.cost : undefined;
  return {
    ...splitInputUsage(n(u.input_tokens), n(details?.cached_tokens), providerKind === 'kimi' || router ? n(details?.cache_write_tokens) : 0),
    output: n(u.output_tokens),
    reasoning: n((u.output_tokens_details as Record<string, unknown> | undefined)?.reasoning_tokens),
    ...(cost !== undefined && { costUsd: cost }),
  };
}
