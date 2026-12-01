/**
 * The checks behind `bun run live-check`, kept apart from the command so the
 * tests can run them against fake generators.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  checkImageOutput,
  toBase64,
  type AiImage,
} from '@richardmcquiston01/ai-providers';

import type { ServerConfig } from '../src/config.js';
import type { ProviderRegistry, ProviderSummary } from '../src/providers.js';
import { err, ok, type Result } from '../src/result.js';

export type Cost = 'free' | 'paid';

/** Providers that run on your own machine or network: no per-call fee. */
const LOCAL_PROVIDERS: ReadonlySet<string> = new Set([
  'ollama',
  'lmstudio',
  'vllm',
  'llamacpp',
  'openai-compatible',
  'sdwebui',
  'comfyui',
]);

const TEXT_PROMPT: string = 'Say that the connection works.';
const TEXT_INSTRUCTIONS: string =
  'Reply with one short sentence and nothing else.';
const IMAGE_PROMPT: string =
  'Make this image slightly brighter. Keep the composition the same.';
/** Extra time for the MCP request over the server's own per-call limit. */
const REQUEST_MARGIN_MS: number = 15_000;
const MIN_SECRET_LENGTH: number = 8;

export interface CheckContext {
  readonly client: Client;
  readonly config: ServerConfig;
  readonly secrets: readonly string[];
  readonly testImage: AiImage;
  /** Where generated images are saved. */
  readonly outputDirectory: string;
}

export interface Check {
  readonly label: string;
  readonly cost: Cost;
  readonly run: (context: CheckContext) => Promise<Result<string>>;
}

export function costOf(providerName: string): Cost {
  return LOCAL_PROVIDERS.has(providerName) ? 'free' : 'paid';
}

export const DEFAULT_OUTPUT_DIRECTORY: string = 'live-check-output';

/** Keys and tokens from the configuration, so results can be checked for a leak. */
export function collectSecrets(config: ServerConfig): readonly string[] {
  const secrets: string[] = [];
  for (const entry of [...config.textProviders, ...config.imageProviders]) {
    const candidate: unknown = (entry.config as { apiKey?: unknown }).apiKey;
    if (
      typeof candidate === 'string' &&
      candidate.length >= MIN_SECRET_LENGTH
    ) {
      secrets.push(candidate);
    }
  }
  const token: string | null = config.http.authToken;
  if (token !== null && token.length >= MIN_SECRET_LENGTH) {
    secrets.push(token);
  }
  return secrets;
}

export function leaksSecret(text: string, secrets: readonly string[]): boolean {
  return secrets.some((secret: string): boolean => text.includes(secret));
}

function firstText(result: CallToolResult): string {
  for (const block of result.content) {
    if (block.type === 'text') {
      return block.text;
    }
  }
  return '';
}

function shorten(text: string, limit: number = 90): string {
  const single: string = text.replace(/\s+/g, ' ').trim();
  return single.length <= limit ? single : `${single.slice(0, limit - 1)}…`;
}

/** Calls a tool and fails if the result carries a configured key. */
async function callTool(
  context: CheckContext,
  name: string,
  args: Record<string, unknown>
): Promise<Result<CallToolResult>> {
  try {
    const result: CallToolResult = (await context.client.callTool(
      { name, arguments: args },
      undefined,
      { timeout: context.config.limits.timeoutMs + REQUEST_MARGIN_MS }
    )) as CallToolResult;
    if (leaksSecret(JSON.stringify(result), context.secrets)) {
      return err(`The ${name} result contains a configured API key or token.`);
    }
    return ok(result);
  } catch (cause: unknown) {
    const reason: string =
      cause instanceof Error ? cause.message : String(cause);
    return err(`The MCP request for ${name} failed: ${reason}`);
  }
}

function expectSuccess(
  toolName: string,
  result: CallToolResult
): Result<CallToolResult> {
  if (result.isError === true) {
    return err(
      `${toolName} returned an error: ${shorten(firstText(result), 300)}`
    );
  }
  return ok(result);
}

export function textCheck(summary: ProviderSummary): Check {
  return {
    label: `text   ${summary.name} (${summary.model})`,
    cost: costOf(summary.name),
    run: async (context: CheckContext): Promise<Result<string>> => {
      const called: Result<CallToolResult> = await callTool(
        context,
        'generate_text',
        {
          prompt: TEXT_PROMPT,
          instructions: TEXT_INSTRUCTIONS,
          provider: summary.name,
        }
      );
      if (!called.ok) return called;
      const checked: Result<CallToolResult> = expectSuccess(
        'generate_text',
        called.value
      );
      if (!checked.ok) return checked;
      const text: string = firstText(checked.value).trim();
      if (text.length === 0) {
        return err('generate_text succeeded but returned no text.');
      }
      return ok(`"${shorten(text)}"`);
    },
  };
}

export function imageCheck(summary: ProviderSummary): Check {
  return {
    label: `image  ${summary.name} (${summary.model})`,
    cost: costOf(summary.name),
    run: async (context: CheckContext): Promise<Result<string>> => {
      const called: Result<CallToolResult> = await callTool(
        context,
        'generate_image',
        {
          prompt: IMAGE_PROMPT,
          provider: summary.name,
          images: [
            {
              mimeType: context.testImage.mimeType,
              data: toBase64(context.testImage.data),
            },
          ],
        }
      );
      if (!called.ok) return called;
      const checked: Result<CallToolResult> = expectSuccess(
        'generate_image',
        called.value
      );
      if (!checked.ok) return checked;
      const block: CallToolResult['content'][number] | undefined =
        checked.value.content.find((item): boolean => item.type === 'image');
      if (block === undefined || block.type !== 'image') {
        return err('generate_image succeeded but returned no image block.');
      }
      const bytes: Uint8Array = new Uint8Array(
        Buffer.from(block.data, 'base64')
      );
      const image: Result<AiImage> = checkImageOutput(bytes, summary.name);
      if (!image.ok) return image;
      if (image.value.mimeType !== block.mimeType) {
        return err(
          `The image block says ${block.mimeType}, but its bytes are ${image.value.mimeType}.`
        );
      }
      const extension: string = image.value.mimeType.split('/')[1] ?? 'img';
      const path: string = join(
        context.outputDirectory,
        `${summary.name}.${extension}`
      );
      try {
        await mkdir(context.outputDirectory, { recursive: true });
        await writeFile(path, bytes);
      } catch (cause: unknown) {
        const reason: string =
          cause instanceof Error ? cause.message : String(cause);
        return err(`Could not save the image to ${path}: ${reason}`);
      }
      return ok(
        `${image.value.mimeType}, ${bytes.byteLength} bytes, saved to ${path}`
      );
    },
  };
}

/** Checks that need no provider call: they exercise the server's own rules. */
export function serverChecks(registry: ProviderRegistry): readonly Check[] {
  const configuredNames: readonly string[] = registry
    .listProviders()
    .map((summary: ProviderSummary): string => summary.name);
  return [
    {
      label: 'server list_providers shows every configured provider',
      cost: 'free',
      run: async (context: CheckContext): Promise<Result<string>> => {
        const called: Result<CallToolResult> = await callTool(
          context,
          'list_providers',
          {}
        );
        if (!called.ok) return called;
        const checked: Result<CallToolResult> = expectSuccess(
          'list_providers',
          called.value
        );
        if (!checked.ok) return checked;
        const listed: string = JSON.stringify(
          checked.value.structuredContent ?? {}
        );
        const missing: string[] = configuredNames.filter(
          (name: string): boolean => !listed.includes(`"${name}"`)
        );
        return missing.length === 0
          ? ok(`${configuredNames.length} provider(s) listed`)
          : err(`list_providers does not show: ${missing.join(', ')}.`);
      },
    },
    {
      label: 'server refuses a provider that is not configured',
      cost: 'free',
      run: async (context: CheckContext): Promise<Result<string>> => {
        const called: Result<CallToolResult> = await callTool(
          context,
          'generate_text',
          { prompt: 'hello', provider: 'definitely-not-configured' }
        );
        if (!called.ok) return called;
        if (called.value.isError !== true) {
          return err('A provider that is not configured was accepted.');
        }
        const message: string = firstText(called.value);
        return /not configured/i.test(message)
          ? ok(`"${shorten(message)}"`)
          : err(`The refusal does not say why: ${shorten(message, 200)}`);
      },
    },
    {
      label: 'server refuses a prompt over the size limit',
      cost: 'free',
      run: async (context: CheckContext): Promise<Result<string>> => {
        const called: Result<CallToolResult> = await callTool(
          context,
          'generate_text',
          { prompt: 'x'.repeat(context.config.limits.maxPromptChars + 1) }
        );
        if (!called.ok) return called;
        return called.value.isError === true
          ? ok(`limit ${context.config.limits.maxPromptChars} characters`)
          : err('An oversize prompt was accepted.');
      },
    },
  ];
}

export async function runChecks(
  checks: readonly Check[],
  context: CheckContext,
  print: (line: string) => void
): Promise<{ passed: number; failed: number }> {
  let passed: number = 0;
  let failed: number = 0;
  for (const check of checks) {
    const started: number = performance.now();
    const outcome: Result<string> = await check.run(context);
    const seconds: string = ((performance.now() - started) / 1000).toFixed(1);
    const line: string = outcome.ok
      ? `PASS  ${check.label}  ${seconds}s  ${outcome.value}`
      : `FAIL  ${check.label}  ${seconds}s  ${outcome.error}`;
    // A last guard: nothing printed may contain a key.
    print(
      leaksSecret(line, context.secrets)
        ? `FAIL  ${check.label}  output withheld: it contained a key`
        : line
    );
    if (outcome.ok) {
      passed += 1;
    } else {
      failed += 1;
    }
  }
  return { passed, failed };
}
