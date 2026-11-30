import type { ChatApiFormat, ChatModelFields, ChatPreset } from '../../../../shared/protocol.ts';

const GPT_62 = ['gpt-6.2-sol', 'gpt-6.2-astra'];
export const ZHIPU_RESPONSES_BASE_URL = 'https://open.bigmodel.cn/api/v1';

// Baseline capabilities for the preset before an authenticated OpenRouter catalog check, 2026-11-23.
// A catalog check updates these recommendations without overwriting manual settings.
type RouterPresetGroup = {
  ids: string[];
  contextTokens: number;
  maxOutputTokens: number;
  media?: 'image' | 'image-and-pdf';
  efforts?: string[];
  free?: boolean;
};

const ROUTER_BASIC_EFFORT = ['low', 'medium', 'high'];
const ROUTER_EXTENDED_EFFORT = [...ROUTER_BASIC_EFFORT, 'xhigh'];
const ROUTER_MAX_EFFORT = [...ROUTER_EXTENDED_EFFORT, 'max'];
const OPENROUTER_MODEL_GROUPS: RouterPresetGroup[] = [
  { ids: ['openai/gpt-oss-120b'], contextTokens: 131_072, maxOutputTokens: 117_964, efforts: ROUTER_BASIC_EFFORT },
  { ids: ['qwen/qwen3-coder'], contextTokens: 262_144, maxOutputTokens: 65_536 },
  { ids: ['google/gemma-4-26b-a4b-it:free'], contextTokens: 262_144, maxOutputTokens: 32_768, media: 'image', free: true },
  {
    ids: ['openai/gpt-6.2-sol', 'openai/gpt-6.2-sol-pro', 'openai/gpt-6.2-astra', 'openai/gpt-6.2-astra-pro',
      'openai/gpt-6-astra', 'openai/gpt-6.1-sol'],
    contextTokens: 1_050_000, maxOutputTokens: 128_000, media: 'image-and-pdf', efforts: ROUTER_MAX_EFFORT,
  },
  {
    ids: ['openai/gpt-6.1-terra', 'openai/gpt-6-luna'], contextTokens: 1_050_000, maxOutputTokens: 128_000,
    media: 'image-and-pdf', efforts: ['none', ...ROUTER_MAX_EFFORT],
  },
  {
    ids: ['anthropic/claude-opus-5.5', 'anthropic/claude-sonnet-5.5',
      'anthropic/claude-fable-5.2', 'anthropic/claude-fable-5.1'],
    contextTokens: 1_000_000, maxOutputTokens: 128_000, media: 'image-and-pdf', efforts: ROUTER_MAX_EFFORT,
  },
  { ids: ['anthropic/claude-haiku-5.5'], contextTokens: 1_000_000, maxOutputTokens: 128_000, media: 'image-and-pdf', efforts: ['none', ...ROUTER_MAX_EFFORT] },
  { ids: ['x-ai/grok-4.7'], contextTokens: 500_000, maxOutputTokens: 450_000, media: 'image-and-pdf', efforts: ROUTER_EXTENDED_EFFORT },
  {
    ids: ['google/gemini-4-argon', 'google/gemini-4-carbon'],
    contextTokens: 1_048_576, maxOutputTokens: 943_718, media: 'image-and-pdf', efforts: ROUTER_BASIC_EFFORT,
  },
  {
    ids: ['google/gemini-4-hydrogen', 'google/gemini-4-neon'],
    contextTokens: 1_048_576, maxOutputTokens: 943_718, media: 'image-and-pdf', efforts: ROUTER_EXTENDED_EFFORT,
  },
  {
    ids: ['google/gemini-3.8-flash', 'google/gemini-3.1-pro-preview'],
    contextTokens: 1_048_576, maxOutputTokens: 65_536, media: 'image-and-pdf', efforts: ROUTER_BASIC_EFFORT,
  },
  { ids: ['google/gemini-3.1-flash-lite'], contextTokens: 1_048_576, maxOutputTokens: 65_536, media: 'image-and-pdf', efforts: ['none', 'minimal', ...ROUTER_BASIC_EFFORT] },
  { ids: ['qwen/qwen4-max'], contextTokens: 1_000_000, maxOutputTokens: 131_072, media: 'image', efforts: ['none', 'low', 'high', 'xhigh'] },
  { ids: ['qwen/qwen3.8-flash', 'qwen/qwen3.7-plus'], contextTokens: 1_000_000, maxOutputTokens: 131_072, media: 'image' },
  {
    ids: ['deepseek/deepseek-v4.1-flash-1017', 'deepseek/deepseek-v4.1-flash'],
    contextTokens: 1_048_576, maxOutputTokens: 393_216, media: 'image', efforts: ['none', 'low', 'high', 'max'],
  },
  { ids: ['deepseek/deepseek-v4-pro'], contextTokens: 1_048_576, maxOutputTokens: 393_216, efforts: ['none', 'high', 'xhigh'] },
  { ids: ['deepseek/deepseek-v4-pro-0813'], contextTokens: 1_048_576, maxOutputTokens: 943_718, efforts: ['none', 'low', 'high', 'max'] },
  { ids: ['z-ai/glm-5.3'], contextTokens: 1_048_576, maxOutputTokens: 943_718, efforts: ['low', 'high', 'max'] },
  { ids: ['z-ai/glm-5.2'], contextTokens: 1_048_576, maxOutputTokens: 943_718, efforts: ['none', 'high', 'xhigh'] },
  { ids: ['z-ai/glm-5.3-flash', 'z-ai/glm-5.3-flashx'], contextTokens: 1_048_576, maxOutputTokens: 131_072, media: 'image', efforts: ['low', 'high', 'max'] },
  { ids: ['moonshotai/kimi-k3.1-pro', 'moonshotai/kimi-k3'], contextTokens: 1_048_576, maxOutputTokens: 943_718, media: 'image', efforts: ['none', 'low', 'high', 'max'] },
];

/**
 * Presets and the known-model table of chat members (docs/MODEL_PROVIDERS_PRESETS.md, checked 2026-11-14). A preset is
 * only a filled-in template: nothing here is vendor code. Recommended model values are looked up by model id, Base URL
 * and format, and follow this table when it changes; fields the user set by hand do not (see providers.ts).
 */

export const CHAT_PRESETS: ChatPreset[] = [
  {
    id: 'openai',
    label: 'OpenAI',
    format: 'openai_responses',
    baseUrl: 'https://api.openai.com/v1',
    vertex: false,
    models: [...GPT_62, 'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-luna'],
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    format: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    vertex: false,
    models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2', 'claude-fable-5-1'],
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    format: 'anthropic',
    baseUrl: 'https://api.deepseek.com/anthropic',
    vertex: false,
    models: ['deepseek-flash', 'deepseek-v4-pro'],
  },
  {
    id: 'glm',
    label: 'GLM',
    format: 'openai_responses',
    baseUrl: ZHIPU_RESPONSES_BASE_URL,
    vertex: false,
    models: ['glm-5.3', 'glm-5.3-flash'],
  },
  // Keys of platform.kimi.com work on api.moonshot.cn only, keys of platform.kimi.ai on api.moonshot.ai.
  {
    id: 'kimi',
    label: 'Kimi',
    format: 'openai_responses',
    baseUrl: 'https://api.moonshot.cn/v1',
    vertex: false,
    models: ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'kimi-k3'],
  },
  // The DashScope host takes a key without a workspace id (Beijing; dashscope-intl.aliyuncs.com for Singapore). New
  // features go to {WorkspaceId}.{region}.maas.aliyuncs.com/compatible-mode/v1, which a user can set instead.
  // Responses rather than Chat: its web search shows the queries and gives sources (tried 2026-11-22).
  {
    id: 'qwen',
    label: 'Qwen · Bailian',
    format: 'openai_responses',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    vertex: false,
    models: ['qwen4-max', 'qwen3.7-plus', 'qwen3.8-flash',
      'qwen3.8-max', 'qwen3.8-max-0902', 'qwen3.8-2.4t-a95b', 'qwen3.8-27b', 'qwen3.8-omni-flash', 'qwen3.7-flash',
      'deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash', 'deepseek-v4-pro', 'deepseek-v4-pro-0813', 'deepseek-v4-flash-0731',
      'kimi-k3.1-pro', 'kimi-k3', 'glm-5.3', 'glm-5.2'],
  },
  {
    id: 'gemini',
    label: 'Gemini (AI Studio)',
    format: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    vertex: false,
    models: ['gemini-4-argon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-3.8-flash'],
  },
  {
    id: 'vertex',
    label: 'Vertex AI',
    format: 'gemini',
    baseUrl: 'https://aiplatform.googleapis.com/v1',
    vertex: true,
    // gemini-4-argon, gemini-4-carbon and gemini-4-hydrogen are served only in the global location, which needs a
    // project ID (checked 2026-11-10, 2026-11-11 and 2026-11-14). gemini-4-neon too, plus the us / eu multi-regions on
    // their own hosts (aiplatform.us.rep.googleapis.com), which this preset does not build (checked 2026-11-19).
    models: ['gemini-4-argon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-3.8-flash', 'gemini-3.1-pro-preview', 'gemini-3.1-flash-lite'],
  },
  {
    id: 'tokenhub',
    label: 'Tencent Cloud TokenHub',
    format: 'openai_responses',
    baseUrl: 'https://tokenhub.tencentmaas.com/v1',
    vertex: false,
    models: ['hy4-flash', 'hy4', 'hy3', 'deepseek/deepseek-flash', 'deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash',
      'deepseek-v4-pro', 'deepseek-v4-pro-0813', 'glm-5.3', 'glm-5.3-flash', 'glm-5.3-flashx', 'glm-5.2',
      'kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'kimi-k3'],
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    format: 'openai_responses',
    baseUrl: 'https://openrouter.ai/api/v1',
    vertex: false,
    models: OPENROUTER_MODEL_GROUPS.flatMap(group => group.ids),
  },
];

/** What a model id not in the table gets: 32K context, text only, no reasoning control. */
export const CONSERVATIVE_MODEL: Omit<ChatModelFields, 'displayName'> = {
  enabled: true,
  contextTokens: 32_000,
  maxOutputTokens: 16_384,
  image: false,
  pdf: false,
  tools: true,
  webSearch: false,
  reasoningLevels: [],
  reasoningMapping: '',
  speeds: [],
  speedMapping: '',
  proMapping: '',
  extraBody: '',
  extraHeaders: '',
  explicitCache: false,
  replayReasoning: true,
  compactAt: 0.75,
  price: null,
};

type Known = {
  ids: string[];
  formats: ChatApiFormat[];
  /** Base URL must contain one of these (lowercase); absent = any. */
  hosts?: string[];
  fields: Partial<Omit<ChatModelFields, 'displayName' | 'enabled'>>;
};

const json = (v: unknown) => JSON.stringify(v);
const UP_TO_MAX = ['low', 'medium', 'high', 'xhigh', 'max'];
const ANTHROPIC_MAPPING = json({ thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort: '{level}' } });
const DEEPSEEK_ANTHROPIC_MAPPING = json({
  disabled: { thinking: { type: 'disabled' } },
  low: { thinking: { type: 'enabled' }, output_config: { effort: 'low' } },
  high: { thinking: { type: 'enabled' }, output_config: { effort: 'high' } },
  max: { thinking: { type: 'enabled' }, output_config: { effort: 'max' } },
});
const GEMINI_MAPPING = json({ generationConfig: { thinkingConfig: { thinkingLevel: '{level}', includeThoughts: true } } });
const OFF_ON_THINKING = json({ off: { thinking: { type: 'disabled' } }, on: { thinking: { type: 'enabled' } } });
const QWEN_THINKING = json({ off: { enable_thinking: false }, on: { enable_thinking: true } });

/**
 * Rows for models on Bailian (aliyuncs.com), one per format: `off` sends enable_thinking false; the other levels the
 * effort, as reasoning_effort (Chat) or reasoning.effort (Responses), with enable_thinking true when it can be off.
 */
function bailian(ids: string[], fields: Known['fields'], levels: string[], offable: boolean): Known[] {
  return (['openai_chat', 'openai_responses'] as const).map((format) => ({
    ids,
    formats: [format],
    hosts: ['aliyuncs.com'],
    fields: {
      ...fields,
      reasoningLevels: levels,
      reasoningMapping: json(
        Object.fromEntries(
          levels.map((n) => [
            n,
            n === 'off' ? { enable_thinking: false } : { ...(offable ? { enable_thinking: true } : {}), ...(format === 'openai_responses' ? { reasoning: { effort: n } } : { reasoning_effort: n }) },
          ]),
        ),
      ),
    },
  }));
}

function tokenHub(ids: string[], fields: Known['fields'], efforts?: Record<string, string>): Known[] {
  return (['openai_chat', 'openai_responses'] as const).map(format => ({
    ids,
    formats: [format],
    hosts: ['tokenhub.tencentmaas.com', 'tokenhub-intl.tencentmaas.com'],
    fields: {
      ...fields,
      ...(efforts && {
        reasoningLevels: Object.keys(efforts),
        reasoningMapping: json(Object.fromEntries(Object.entries(efforts).map(([level, effort]) => [
          level, format === 'openai_responses' ? { reasoning: { effort } } : { reasoning_effort: effort },
        ]))),
      }),
    },
  }));
}
/**
 * Faster tiers. OpenAI: service_tier "fast" (formerly "priority") on Responses and Chat Completions, "ultrafast" on
 * Responses for GPT-6.2 Astra/Sol, GPT-6 Astra and GPT-6.1 Sol. Anthropic: speed "fast" on Opus 5.5 and
 * Fable 5.2 (no beta header). Gemini API (not Vertex AI): service_tier "priority", Tier 2 / 3 billing accounts only.
 * Whether an account may use a tier is only known from the answer (see UsageTally / tierNotice in adapter.ts).
 */
const SERVICE_TIER = json({ service_tier: '{speed}' });
/** OpenAI Pro reasoning on Responses: more work per answer at the model's standard rates; the effort is chosen apart. */
const OPENAI_PRO = json({ reasoning: { mode: 'pro' } });
const ANTHROPIC_SPEED = json({ speed: '{speed}' });
/** GPT-6.2 Astra/Sol, GPT-6 Astra and GPT-6.1 Sol on Responses. */
const OPENAI_FLAGSHIP_RESPONSES: Partial<ChatModelFields> = { contextTokens: 272_000, maxOutputTokens: 128_000, image: true, pdf: true, webSearch: true, reasoningLevels: UP_TO_MAX, reasoningMapping: json({ reasoning: { effort: '{level}', summary: 'auto' } }), speeds: ['fast', 'ultrafast'], speedMapping: SERVICE_TIER, extraBody: json({ prompt_cache_key: '{session}' }) };
const OPENAI_CHAT_FIELDS = {
  contextTokens: 272_000,
  maxOutputTokens: 128_000,
  image: true,
  tools: false,
  reasoningLevels: UP_TO_MAX,
  reasoningMapping: json({ reasoning_effort: '{level}' }),
  speeds: ['fast'],
  speedMapping: SERVICE_TIER,
  extraBody: json({ prompt_cache_key: '{session}' }),
};

const KNOWN: Known[] = [
  // OpenAI: 1.05M context, with higher rates above 272K input, so 272K is recommended.
  // Pro reasoning is OpenAI's own: other Responses endpoints with these ids get no mapping (one can be filled in).
  {
    ids: [...GPT_62, 'gpt-6-astra', 'gpt-6.1-sol'],
    formats: ['openai_responses'],
    hosts: ['api.openai.com'],
    fields: { ...OPENAI_FLAGSHIP_RESPONSES, proMapping: OPENAI_PRO },
  },
  {
    ids: [...GPT_62, 'gpt-6-astra', 'gpt-6.1-sol'],
    formats: ['openai_responses'],
    fields: OPENAI_FLAGSHIP_RESPONSES,
  },
  {
    ids: ['gpt-6.1-terra', 'gpt-6-luna'],
    formats: ['openai_responses'],
    fields: { contextTokens: 272_000, maxOutputTokens: 128_000, image: true, pdf: true, webSearch: true, reasoningLevels: ['none', ...UP_TO_MAX], reasoningMapping: json({ reasoning: { effort: '{level}', summary: 'auto' } }), speeds: ['fast'], speedMapping: SERVICE_TIER, extraBody: json({ prompt_cache_key: '{session}' }) },
  },
  // In Chat Completions these models cannot call tools (only through Responses).
  {
    ids: GPT_62,
    formats: ['openai_chat'],
    hosts: ['api.openai.com'],
    fields: { ...OPENAI_CHAT_FIELDS, pdf: true, replayReasoning: false },
  },
  {
    ids: ['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.1-terra'],
    formats: ['openai_chat'],
    hosts: ['api.openai.com'],
    fields: OPENAI_CHAT_FIELDS,
  },
  {
    ids: ['claude-opus-5-5', 'claude-fable-5-2'],
    formats: ['anthropic'],
    hosts: ['api.anthropic.com'],
    fields: { contextTokens: 1_000_000, maxOutputTokens: 128_000, image: true, pdf: true, webSearch: true, reasoningLevels: UP_TO_MAX, reasoningMapping: ANTHROPIC_MAPPING, speeds: ['fast'], speedMapping: ANTHROPIC_SPEED, explicitCache: true },
  },
  {
    ids: ['claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-1'],
    formats: ['anthropic'],
    hosts: ['api.anthropic.com'],
    fields: { contextTokens: 1_000_000, maxOutputTokens: 128_000, image: true, pdf: true, webSearch: true, reasoningLevels: UP_TO_MAX, reasoningMapping: ANTHROPIC_MAPPING, explicitCache: true },
  },
  {
    ids: ['deepseek-flash'],
    formats: ['anthropic'],
    hosts: ['deepseek.com'],
    fields: { contextTokens: 1_000_000, maxOutputTokens: 384_000, image: true, reasoningLevels: ['disabled', 'low', 'high', 'max'], reasoningMapping: DEEPSEEK_ANTHROPIC_MAPPING },
  },
  {
    ids: ['deepseek-v4-pro'],
    formats: ['anthropic'],
    hosts: ['deepseek.com'],
    fields: { contextTokens: 1_000_000, maxOutputTokens: 384_000, reasoningLevels: ['disabled', 'low', 'high', 'max'], reasoningMapping: DEEPSEEK_ANTHROPIC_MAPPING },
  },
  {
    ids: ['deepseek-flash', 'deepseek-v4-pro'],
    formats: ['openai_chat'],
    hosts: ['deepseek.com'],
    fields: { contextTokens: 1_000_000, maxOutputTokens: 384_000, reasoningLevels: ['none', 'low', 'high', 'max'], reasoningMapping: json({ reasoning_effort: '{level}' }) },
  },
  {
    ids: ['glm-5.3'],
    formats: ['openai_chat'],
    hosts: ['bigmodel.cn', 'z.ai'],
    fields: { contextTokens: 1_000_000, maxOutputTokens: 128_000, webSearch: true, reasoningLevels: ['low', 'high', 'max'], reasoningMapping: json({ reasoning_effort: '{level}' }), extraBody: json({ tool_stream: true }) },
  },
  // Native multimodal; thinking cannot be turned off. The Flash page says its text parameters match GLM-5.3, so the
  // same reasoning_effort levels are assumed (not listed on the page itself).
  {
    ids: ['glm-5.3-flash', 'glm-5.3-flashx'],
    formats: ['openai_chat'],
    hosts: ['bigmodel.cn', 'z.ai'],
    fields: { contextTokens: 1_000_000, maxOutputTokens: 128_000, image: true, webSearch: true, reasoningLevels: ['low', 'high', 'max'], reasoningMapping: json({ reasoning_effort: '{level}' }), extraBody: json({ tool_stream: true }) },
  },
  {
    ids: ['glm-5.3'],
    formats: ['openai_responses'],
    hosts: ['open.bigmodel.cn/api/v1'],
    fields: { contextTokens: 1_000_000, maxOutputTokens: 128_000, webSearch: true, reasoningLevels: ['low', 'high', 'max'], reasoningMapping: json({ reasoning: { effort: '{level}' } }) },
  },
  {
    ids: ['glm-5.3-flash'],
    formats: ['openai_responses'],
    hosts: ['open.bigmodel.cn/api/v1'],
    // The real Flash probe confirmed the Responses stream using default effort. Keep unverified flags opt-in.
    fields: { contextTokens: 1_000_000, maxOutputTokens: 128_000, image: true },
  },
  // Context and output of these are not published in the pages read; conservative values the user can raise.
  {
    ids: ['glm-5.2', 'glm-5.1', 'glm-5', 'glm-4.7'],
    formats: ['openai_chat'],
    hosts: ['bigmodel.cn', 'z.ai'],
    fields: { contextTokens: 128_000, maxOutputTokens: 32_768, webSearch: true, reasoningLevels: ['off', 'on'], reasoningMapping: OFF_ON_THINKING, extraBody: json({ tool_stream: true }) },
  },
  {
    ids: ['glm-5v-turbo'],
    formats: ['openai_chat'],
    hosts: ['bigmodel.cn', 'z.ai'],
    fields: { contextTokens: 200_000, maxOutputTokens: 128_000, image: true, webSearch: true, reasoningLevels: ['off', 'on'], reasoningMapping: OFF_ON_THINKING, extraBody: json({ tool_stream: true }) },
  },
  // Kimi K3 / K3.1 Pro (platform.kimi.ai/docs, 2026-11-22): 1M context, max_completion_tokens 131072 by default; thinking
  // always on, its depth by reasoning_effort; the whole assistant message (reasoning_content too) goes back every turn;
  // sampling parameters are fixed (others are refused). Images: K3.1 Pro and K3 (base64 only); the vision guide does not
  // name the highspeed variant. Web search: the moonshot/web-search formula (adapter.ts), billed per search by Kimi.
  {
    ids: ['kimi-k3.1-pro', 'kimi-k3'],
    formats: ['openai_chat'],
    hosts: ['moonshot.cn', 'moonshot.ai'],
    fields: { contextTokens: 1_048_576, maxOutputTokens: 131_072, image: true, webSearch: true, reasoningLevels: ['low', 'high', 'max'], reasoningMapping: json({ reasoning_effort: '{level}' }) },
  },
  {
    ids: ['kimi-k3.1-pro-highspeed'],
    formats: ['openai_chat'],
    hosts: ['moonshot.cn', 'moonshot.ai'],
    fields: { contextTokens: 1_048_576, maxOutputTokens: 131_072, webSearch: true, reasoningLevels: ['low', 'high', 'max'], reasoningMapping: json({ reasoning_effort: '{level}' }) },
  },
  {
    ids: ['kimi-k3.1-pro', 'kimi-k3'],
    formats: ['openai_responses'],
    hosts: ['moonshot.cn', 'moonshot.ai'],
    fields: { contextTokens: 1_048_576, maxOutputTokens: 131_072, image: true, webSearch: true, reasoningLevels: ['low', 'high', 'max'], reasoningMapping: json({ reasoning: { effort: '{level}' } }) },
  },
  {
    ids: ['kimi-k3.1-pro-highspeed'],
    formats: ['openai_responses'],
    hosts: ['moonshot.cn', 'moonshot.ai'],
    fields: { contextTokens: 1_048_576, maxOutputTokens: 131_072, webSearch: true, reasoningLevels: ['low', 'high', 'max'], reasoningMapping: json({ reasoning: { effort: '{level}' } }) },
  },
  // Qwen on Model Studio (help.aliyun.com/zh/model-studio, 2026-11-22): hybrid thinking, on by default, turned off with
  // enable_thinking false (Chat and Responses alike, tried 2026-11-22); Qwen4 Max also takes reasoning_effort low / high /
  // xhigh (the Responses API also took reasoning.effort). Images on Max, Plus and Flash. Web
  // search by enable_search (searched by the server; streaming only, which every request is); the compatible API
  // returns no sources. Implicit caching (explicit cache_control and implicit do not mix in one request).
  // Qwen4 Max and 3.8 Max: thinking off, or its depth (Chat takes reasoning_effort, Responses reasoning.effort).
  ...bailian(['qwen4-max', 'qwen3.8-max', 'qwen3.8-max-0902'], { contextTokens: 1_000_000, maxOutputTokens: 131_072, image: true, webSearch: true }, ['off', 'low', 'high', 'xhigh'], true),
  {
    ids: ['qwen3.7-plus', 'qwen3.8-flash'],
    formats: ['openai_chat', 'openai_responses'],
    hosts: ['aliyuncs.com'],
    fields: { contextTokens: 1_000_000, maxOutputTokens: 128_000, image: true, webSearch: true, reasoningLevels: ['off', 'on'], reasoningMapping: QWEN_THINKING },
  },
  {
    ids: ['qwen3.7-flash'],
    formats: ['openai_chat', 'openai_responses'],
    hosts: ['aliyuncs.com'],
    fields: { contextTokens: 1_000_000, maxOutputTokens: 64_000, image: true, webSearch: true, reasoningLevels: ['off', 'on'], reasoningMapping: QWEN_THINKING },
  },
  // Other vendors' models served by Bailian under their plain ids (Bailian's model data and the probes of 2026-11-22 on
  // Responses): Kimi K3.1 Pro (search did not run), DeepSeek V4.1 Flash (searches), GLM-5.3 (text only, thinking always on,
  // no search). The market-place ids (kimi/…, ZHIPU/…) need a separate activation and are not on Responses.
  ...bailian(['kimi-k3.1-pro'], { contextTokens: 1_000_000, maxOutputTokens: 131_072, image: true, webSearch: false }, ['off', 'low', 'high', 'max'], true),
  ...bailian(['deepseek-v4.1-flash', 'deepseek-v4.1-flash-1017'], { contextTokens: 1_000_000, maxOutputTokens: 393_216, image: true, webSearch: true }, ['off', 'low', 'high', 'max'], true),
  ...bailian(['glm-5.3'], { contextTokens: 1_000_000, maxOutputTokens: 131_072, webSearch: false }, ['low', 'high', 'max'], false),
  {
    ids: ['qwen3.8-2.4t-a95b', 'glm-5.2'],
    formats: ['openai_responses'],
    hosts: ['aliyuncs.com'],
    fields: { contextTokens: 1_000_000, maxOutputTokens: 131_072 },
  },
  {
    ids: ['qwen3.8-27b', 'kimi-k3'],
    formats: ['openai_responses'],
    hosts: ['aliyuncs.com'],
    fields: { contextTokens: 1_000_000, maxOutputTokens: 131_072, image: true },
  },
  {
    ids: ['qwen3.8-omni-flash'],
    formats: ['openai_responses'],
    hosts: ['aliyuncs.com'],
    fields: { contextTokens: 1_000_000, maxOutputTokens: 131_072, image: true, webSearch: true },
  },
  {
    ids: ['deepseek-v4-pro', 'deepseek-v4-pro-0813', 'deepseek-v4-flash-0731'],
    formats: ['openai_responses'],
    hosts: ['aliyuncs.com'],
    fields: { contextTokens: 1_000_000, maxOutputTokens: 393_216 },
  },
  // Thinking levels per Google's thinking guide (aistudio.google.com/docs/thinking): only 3 Flash Preview takes
  // `minimal`, only 4 Hydrogen and 4 Neon take `xhigh` (both APIs accept the value: Hydrogen checked 2026-11-14, Neon
  // 2026-11-19 with countTokens). 3.1 Flash-Lite is not listed there; it keeps the levels of the other Flash
  // models.
  // Priority inference is offered on the Gemini API only (Vertex AI not checked): listed before the general rows.
  {
    ids: ['gemini-4-hydrogen', 'gemini-4-neon'],
    formats: ['gemini'],
    hosts: ['generativelanguage.googleapis.com'],
    fields: { contextTokens: 1_048_576, maxOutputTokens: 65_536, image: true, pdf: true, webSearch: true, reasoningLevels: ['low', 'medium', 'high', 'xhigh'], reasoningMapping: GEMINI_MAPPING, speeds: ['priority'], speedMapping: SERVICE_TIER },
  },
  {
    ids: ['gemini-4-argon', 'gemini-4-carbon', 'gemini-3.8-flash', 'gemini-3.1-pro-preview', 'gemini-3.1-flash-lite'],
    formats: ['gemini'],
    hosts: ['generativelanguage.googleapis.com'],
    fields: { contextTokens: 1_048_576, maxOutputTokens: 65_536, image: true, pdf: true, webSearch: true, reasoningLevels: ['low', 'medium', 'high'], reasoningMapping: GEMINI_MAPPING, speeds: ['priority'], speedMapping: SERVICE_TIER },
  },
  {
    ids: ['gemini-3-flash-preview'],
    formats: ['gemini'],
    hosts: ['generativelanguage.googleapis.com'],
    fields: { contextTokens: 1_048_576, maxOutputTokens: 65_536, image: true, pdf: true, webSearch: true, reasoningLevels: ['minimal', 'low', 'medium', 'high'], reasoningMapping: GEMINI_MAPPING, speeds: ['priority'], speedMapping: SERVICE_TIER },
  },
  {
    ids: ['gemini-4-argon', 'gemini-4-carbon', 'gemini-3.8-flash', 'gemini-3.1-pro-preview', 'gemini-3.1-flash-lite'],
    formats: ['gemini'],
    fields: { contextTokens: 1_048_576, maxOutputTokens: 65_536, image: true, pdf: true, webSearch: true, reasoningLevels: ['low', 'medium', 'high'], reasoningMapping: GEMINI_MAPPING },
  },
  {
    ids: ['gemini-4-hydrogen', 'gemini-4-neon'],
    formats: ['gemini'],
    fields: { contextTokens: 1_048_576, maxOutputTokens: 65_536, image: true, pdf: true, webSearch: true, reasoningLevels: ['low', 'medium', 'high', 'xhigh'], reasoningMapping: GEMINI_MAPPING },
  },
  {
    ids: ['gemini-3-flash-preview'],
    formats: ['gemini'],
    fields: { contextTokens: 1_048_576, maxOutputTokens: 65_536, image: true, pdf: true, webSearch: true, reasoningLevels: ['minimal', 'low', 'medium', 'high'], reasoningMapping: GEMINI_MAPPING },
  },
  ...tokenHub(['hy4-flash', 'hy4'], { contextTokens: 1_000_000, maxOutputTokens: 64_000, image: true }, { off: 'no_think', high: 'high' }),
  ...tokenHub(['hy3'], { contextTokens: 256_000, maxOutputTokens: 128_000 }, { off: 'no_think', low: 'low', high: 'high' }),
  ...tokenHub(['deepseek/deepseek-flash', 'deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash'], { contextTokens: 1_000_000, maxOutputTokens: 384_000, image: true }),
  ...tokenHub(['deepseek-v4-pro-0813'], { contextTokens: 1_000_000, maxOutputTokens: 384_000 }),
  ...tokenHub(['deepseek-v4-pro'], { contextTokens: 1_000_000, maxOutputTokens: 384_000 }, { off: 'none', low: 'low', high: 'high', max: 'max' }),
  ...tokenHub(['glm-5.3'], { contextTokens: 1_000_000, maxOutputTokens: 128_000 }, { low: 'low', high: 'high', max: 'max' }),
  ...tokenHub(['glm-5.3-flash', 'glm-5.3-flashx'], { contextTokens: 1_000_000, maxOutputTokens: 128_000, image: true }, { low: 'low', high: 'high', max: 'max' }),
  ...tokenHub(['glm-5.2'], { contextTokens: 1_000_000, maxOutputTokens: 128_000 }, { off: 'none', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' }),
  ...tokenHub(['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed'], { contextTokens: 1_000_000, maxOutputTokens: 131_072, image: true }),
  ...tokenHub(['kimi-k3'], { contextTokens: 1_000_000, maxOutputTokens: 131_072, image: true }, { low: 'low', high: 'high', max: 'max' }),
  ...OPENROUTER_MODEL_GROUPS.map(({ ids, contextTokens, maxOutputTokens, media, efforts, free }): Known => ({
    ids,
    formats: ['openai_chat', 'openai_responses'],
    hosts: ['openrouter.ai'],
    fields: {
      contextTokens, maxOutputTokens, image: !!media, pdf: media === 'image-and-pdf', webSearch: true,
      ...(efforts && { reasoningLevels: efforts, reasoningMapping: json({ reasoning: { effort: '{level}' } }) }),
      ...(free && { price: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }),
    },
  })),
];

/** The recommended values for a model id at a Base URL in a format, and whether the table knows it. */
/**
 * Whether a Base URL is on one of an entry's hosts: the URL's host name is it or ends with ".it" (a gateway whose path
 * names it is another endpoint, #17935); "host/path" also needs the path to start so.
 */
function onHost(baseUrl: string, pattern: string): boolean {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  const slash = pattern.indexOf('/');
  const name = slash < 0 ? pattern : pattern.slice(0, slash);
  const path = slash < 0 ? '' : pattern.slice(slash);
  return (host === name || host.endsWith(`.${name}`)) && url.pathname.toLowerCase().startsWith(path);
}

export function recommendedModel(id: string, baseUrl: string, format: ChatApiFormat): { fields: ChatModelFields; known: boolean } {
  const key = id.trim().toLowerCase();
  const hit = KNOWN.find((k) => k.ids.includes(key) && k.formats.includes(format) && (!k.hosts || k.hosts.some((h) => onHost(baseUrl, h))));
  return { fields: { displayName: id, ...CONSERVATIVE_MODEL, ...(hit?.fields ?? {}) }, known: !!hit };
}

export function presetById(id: string | null | undefined): ChatPreset | undefined {
  return id ? CHAT_PRESETS.find((p) => p.id === id) : undefined;
}

/** Whether a Gemini-format Base URL is Vertex AI (project / location paths) rather than the Gemini API. */
export function isVertexUrl(baseUrl: string): boolean {
  try {
    return /(^|[.-])aiplatform\.googleapis\.com$/i.test(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}
