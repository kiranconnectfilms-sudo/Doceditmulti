'use strict';

// NOTE: This wrapper now targets Groq's OpenAI-compatible Chat Completions API.
// The exported names are kept as-is (askClaude / askClaudeForJson) so the rest
// of the app (aiEdit.js) doesn't need to change.
const MODEL = process.env.GROQ_MODEL || 'llama-3.3-70b-versatile';
const API_URL = 'https://api.groq.com/openai/v1/chat/completions';

class ClaudeConfigError extends Error {}
class ClaudeApiError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

function assertConfigured() {
  if (!process.env.GROQ_API_KEY) {
    throw new ClaudeConfigError(
      'GROQ_API_KEY is not set. Copy .env.example to .env and add your key from https://console.groq.com/keys'
    );
  }
}

/**
 * Send a single-turn message to the model and return the text of the reply.
 * @param {Object} opts
 * @param {string} opts.system - system prompt
 * @param {string} opts.user - user message content
 * @param {number} [opts.maxTokens=8000]
 * @param {number} [opts.temperature=0.4]
 */
async function askClaude({ system, user, maxTokens = 8000, temperature = 0.4 }) {
  assertConfigured();

  const res = await fetch(API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: maxTokens,
      temperature,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    }),
  });

  if (!res.ok) {
    let detail = '';
    try {
      const errJson = await res.json();
      detail = errJson?.error?.message || JSON.stringify(errJson);
    } catch {
      detail = await res.text();
    }
    throw new ClaudeApiError(`Groq API request failed (${res.status})`, res.status, detail);
  }

  const data = await res.json();
  // OpenAI-compatible shape: choices[0].message.content is a plain string.
  return data?.choices?.[0]?.message?.content || '';
}

/**
 * Ask the model for strict JSON output. Strips markdown code fences defensively
 * and throws a descriptive error if parsing fails.
 */
async function askClaudeForJson(opts) {
  const raw = await askClaude(opts);
  const cleaned = raw.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch (err) {
    throw new Error(
      `Model did not return valid JSON. First 300 chars: ${cleaned.slice(0, 300)}`
    );
  }
}

module.exports = { askClaude, askClaudeForJson, ClaudeConfigError, ClaudeApiError, MODEL };
