// THE one place that says which model hyai code prefers.
//
// Both lists are ordered: the first entry that is usable right now wins. An
// entry is a model id (compared without regard to case) or a regular
// expression tested against the id. Ids are the publisher's own slugs.
//
// Being on a list never makes a model eligible. Only models the router reports
// as warm and billed per token are considered at all (see models.js), because
// a request to a cold model can make the platform rent a GPU.

/** Main model: strongest at agentic coding first, within a workable response time. */
export const CODING_MODEL_PREFERENCE = [
  'zai-org/GLM-5.3',
  'deepseek-ai/DeepSeek-V4.1-Flash',
  'zai-org/GLM-5.2',
  /^qwen\/qwen3[^/]*coder/i,
  'moonshotai/Kimi-K2.7-Code',
  'moonshotai/Kimi-K3',
  'deepseek-ai/DeepSeek-V4-Pro-0813',
  'zai-org/GLM-5.3-Flash',
  'Qwen/Qwen3.8-27B',
  'deepseek-ai/DeepSeek-V4-Flash',
  'moonshotai/Kimi-K2.6',
  'zai-org/GLM-5.1',
  'MiniMaxAI/MiniMax-M3',
];

/** Small model for light tasks such as session titles: quick first token, low price. */
export const SMALL_MODEL_PREFERENCE = [
  'mistral-small-3.2-24b-instruct-2506',
  /mistral-small/i,
  'zai-org/GLM-5.3-Flash',
  'deepseek-ai/DeepSeek-V4.1-Flash',
  'deepseek-ai/DeepSeek-V4-Flash',
  'Qwen/Qwen3.8-27B',
  'gemma-3-27b-it',
];

/** Autopilot: the router picks the model per request. Only ever chosen explicitly. */
export const AUTOPILOT_ID = 'hyai/auto';

/**
 * Ids that are not chat models. The router's model list has no modality field
 * today, so this is matched on the id. A `modality` field wins when present.
 */
export const NOT_CHAT_ID = /(embed|bge-|rerank|whisper|tts|moderation)/i;

/**
 * HostYourAI's own consumer chat models carry a persona and web search layer
 * that gets in the way of a coding agent, so they are left out of the agent.
 */
export const LEFT_OUT_OF_AGENT = /^hyai\/(?!auto$)/i;

/**
 * Models that call tools but do not hold an agent loop. Measured on the real
 * router, 20 Sep 2026: Llama 3.3 70B fixed the file and then repeated a failing
 * edit 35 times until the run was stopped. Still listed in `hyai models`.
 * Matched with or without the publisher in front: the platform lists both.
 */
export const LOOPS_IN_AGENT = /(^|\/)llama-3\.3-70b/i;
