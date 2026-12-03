import crypto from 'node:crypto';

export function randomId(bytes = 12) {
  return crypto.randomBytes(bytes).toString('hex');
}

export function estimateTokens(text) {
  const value = String(text ?? '');
  if (!value) return 0;
  return Math.max(1, Math.ceil(value.length / 4));
}

export function chatUsage(promptText, completionText) {
  const promptTokens = estimateTokens(promptText);
  const completionTokens = estimateTokens(completionText);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  };
}

export function responsesUsage(promptText, completionText) {
  const usage = chatUsage(promptText, completionText);
  return {
    input_tokens: usage.prompt_tokens,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: usage.completion_tokens,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: usage.total_tokens,
  };
}
