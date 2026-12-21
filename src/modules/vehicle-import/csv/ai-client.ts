import { Injectable, Logger } from '@nestjs/common';
import type { z } from 'zod';
import { AppConfig } from '../../../config/app-config.js';

const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';
const CALL_TIMEOUT_MS = 60_000;

/**
 * JSON answers from the configured AI provider, for the vehicle list import's column matching and
 * translation. Only cell text and headers are sent, never user details or tokens. Logs sizes and
 * timings, never content. With AI_PROVIDER=none, `enabled` is false and callers fall back to rules.
 */
@Injectable()
export class AiClient {
  private readonly logger = new Logger(AiClient.name);

  constructor(private readonly config: AppConfig) {}

  get enabled(): boolean {
    return this.config.ai.provider !== 'none';
  }

  /**
   * One chat call that must answer with JSON matching `schema`. Tries twice (one retry) before it
   * throws; callers decide what a failure means.
   */
  async json<T>(task: string, system: string, user: unknown, schema: z.ZodType<T>): Promise<T> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        return await this.call(task, system, user, schema);
      } catch (error) {
        lastError = error;
        this.logger.warn({ message: 'AI call failed', task, attempt, error: describe(error) });
      }
    }
    throw lastError instanceof Error ? lastError : new Error('AI call failed');
  }

  private async call<T>(task: string, system: string, user: unknown, schema: z.ZodType<T>): Promise<T> {
    const ai = this.config.ai;
    if (ai.provider === 'none') throw new Error('No AI provider is configured');
    const userContent = JSON.stringify(user);
    const started = Date.now();
    const response = await fetch(GROQ_CHAT_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ai.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: ai.model,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: userContent },
        ],
      }),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    if (!response.ok) {
      // The body may echo the request; only the status is logged.
      throw new Error(`AI provider answered ${response.status}`);
    }
    const body = (await response.json()) as {
      choices?: { message?: { content?: string } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const content = body.choices?.[0]?.message?.content;
    if (!content) throw new Error('AI provider sent no answer');
    let json: unknown;
    try {
      json = JSON.parse(content);
    } catch {
      // The parser's message quotes the text: not logged.
      throw new Error('AI answer was not JSON');
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new Error('AI answer did not match the expected JSON');
    this.logger.log({
      message: 'AI call',
      task,
      requestChars: userContent.length,
      answerChars: content.length,
      promptTokens: body.usage?.prompt_tokens,
      completionTokens: body.usage?.completion_tokens,
      ms: Date.now() - started,
    });
    return parsed.data;
  }
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.name === 'TimeoutError' ? 'timed out' : error.message.slice(0, 200);
  return 'unknown error';
}
