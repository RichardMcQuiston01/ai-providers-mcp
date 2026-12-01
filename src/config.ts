// The ONLY file that reads process.env. Everything else gets a ServerConfig.
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  checkProviderHost,
  parseAllowedHosts,
} from '@richardmcquiston01/ai-providers';
import { directoryWorkflowSource } from '@richardmcquiston01/ai-providers/node';
import {
  IMAGE_PROVIDERS,
  TEXT_PROVIDERS,
  type ImageProviderConfig,
  type TextProviderConfig,
} from '@richardmcquiston01/ai-providers/providers';

import { err, ok, type Result } from './result.js';

/** A plain environment map; tests pass one in instead of touching process. */
export type EnvironmentMap = Readonly<Record<string, string | undefined>>;

/** Default Claude model for this server (cheaper than the ai-providers default). */
export const DEFAULT_CLAUDE_MODEL: string = 'claude-sonnet-5-5';
export const DEFAULT_CLAUDE_EFFORT: 'low' | 'medium' | 'high' = 'medium';

/** Abuse and cost limits applied by the tools. Provider limits are not a substitute. */
export interface ServerLimits {
  readonly maxPromptChars: number;
  readonly maxImages: number;
  readonly maxImageBytes: number;
  /** Largest generated image the server will return. */
  readonly maxOutputImageBytes: number;
  readonly timeoutMs: number;
}

export const DEFAULT_LIMITS: ServerLimits = {
  maxPromptChars: 100_000,
  maxImages: 4,
  maxImageBytes: 8 * 1024 * 1024,
  maxOutputImageBytes: 16 * 1024 * 1024,
  timeoutMs: 120_000,
};

export type TransportName = 'stdio' | 'http';

export interface HttpConfig {
  /** Loopback unless `allowNonLoopback` is set (e.g. inside a container). */
  readonly host: string;
  readonly port: number;
  /** Null means "read or generate one on first run". Never a default value. */
  readonly authToken: string | null;
  /** Where a generated token is stored (file mode 0600). */
  readonly tokenFilePath: string;
  /** Exact origins a browser may call from, e.g. chrome-extension://abc. */
  readonly allowedOrigins: readonly string[];
  /** Extra Host header values (host:port) accepted besides the loopback names, e.g. a remapped container port. */
  readonly allowedHosts: readonly string[];
  readonly allowNonLoopback: boolean;
}

/** One provider the operator configured, plus which environment variable enabled it. */
export interface ProviderSettings<T> {
  readonly name: string;
  readonly config: T;
}

export interface ServerConfig {
  readonly transport: TransportName;
  /** Configured text providers by name, in a fixed order. */
  readonly textProviders: readonly ProviderSettings<TextProviderConfig>[];
  readonly imageProviders: readonly ProviderSettings<ImageProviderConfig>[];
  /** Null when no text (or image) provider is configured. */
  readonly defaultTextProvider: string | null;
  readonly defaultImageProvider: string | null;
  readonly limits: ServerLimits;
  readonly http: HttpConfig;
}

const DEFAULT_HTTP_PORT: number = 8787;
export const DEFAULT_HTTP_HOST: string = '127.0.0.1';
/** Shortest auth token accepted; a generated one is much longer. */
export const MIN_AUTH_TOKEN_LENGTH: number = 24;
const LOOPBACK_BIND_HOSTS: readonly string[] = [
  '127.0.0.1',
  '::1',
  'localhost',
];
const MAX_MODEL_NAME_LENGTH: number = 200;

/** Reads a variable; an empty or whitespace-only value counts as unset. */
function readVariable(env: EnvironmentMap, name: string): string | null {
  const raw: string | undefined = env[name];
  if (raw === undefined) {
    return null;
  }
  const trimmed: string = raw.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/** Local OpenAI-protocol servers whose served model names may contain spaces (vLLM `--served-model-name`). */
export const SPACED_MODEL_PROVIDERS: readonly string[] = [
  'lmstudio',
  'vllm',
  'llamacpp',
  'openai-compatible',
];

/**
 * A model name from the environment or a tool call: short, no control
 * characters, and no whitespace unless `allowSpaces` permits plain ASCII
 * spaces inside the name (tabs, newlines and other whitespace never).
 */
export function checkModelName(
  value: string,
  source: string,
  allowSpaces: boolean = false
): Result<string> {
  const trimmed: string = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_MODEL_NAME_LENGTH) {
    return err(
      `${source}: model name must be 1 to ${MAX_MODEL_NAME_LENGTH} characters, got ${trimmed.length}.`
    );
  }
  /* eslint-disable no-control-regex */
  const forbidden: RegExp = allowSpaces
    ? /[^\S ]|[\u0000-\u001f\u007f]/
    : /[\s\u0000-\u001f\u007f]/;
  /* eslint-enable no-control-regex */
  if (forbidden.test(trimmed)) {
    return err(
      allowSpaces
        ? `${source}: model name must not contain control characters or whitespace other than spaces.`
        : `${source}: model name must not contain whitespace or control characters.`
    );
  }
  return ok(trimmed);
}

/**
 * An optional API path such as `/inference/v1`: starts with `/`, no query,
 * fragment, backslash, whitespace or `..` segment. Null when unset.
 */
function readApiPath(
  env: EnvironmentMap,
  name: string | null
): Result<string | null> {
  if (name === null) {
    return ok(null);
  }
  const raw: string | null = readVariable(env, name);
  if (raw === null) {
    return ok(null);
  }
  /* eslint-disable no-control-regex */
  const invalid: boolean =
    !raw.startsWith('/') ||
    raw.length > 200 ||
    /[\s?#\\\u0000-\u001f\u007f]/.test(raw) ||
    raw.split('/').includes('..');
  /* eslint-enable no-control-regex */
  if (invalid) {
    return err(
      `${name}: expected a path that starts with "/" and has no spaces, "?", "#" or "..", e.g. /inference/v1, got "${raw}".`
    );
  }
  return ok(raw);
}

/** Reads and validates an optional model override. */
function readModel(
  env: EnvironmentMap,
  name: string,
  allowSpaces: boolean = false
): Result<string | null> {
  const raw: string | null = readVariable(env, name);
  if (raw === null) {
    return ok(null);
  }
  const checked: Result<string> = checkModelName(raw, name, allowSpaces);
  return checked.ok ? ok(checked.value) : checked;
}

function readPositiveInteger(
  env: EnvironmentMap,
  name: string,
  fallback: number,
  maximum: number
): Result<number> {
  const raw: string | null = readVariable(env, name);
  if (raw === null) {
    return ok(fallback);
  }
  const parsed: number = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > maximum) {
    return err(
      `${name}: expected a whole number from 1 to ${maximum}, got "${raw}".`
    );
  }
  return ok(parsed);
}

/** Splits a comma-separated list, dropping blanks. */
function readList(env: EnvironmentMap, name: string): readonly string[] {
  const raw: string | null = readVariable(env, name);
  if (raw === null) {
    return [];
  }
  return raw
    .split(',')
    .map((item: string): string => item.trim())
    .filter((item: string): boolean => item.length > 0);
}

/** A key-based hosted provider: enabled when its key is set. */
interface HostedSpec {
  readonly name:
    | 'claude'
    | 'gemini'
    | 'openai'
    | 'grok'
    | 'openrouter'
    | 'replicate'
    | 'fal'
    | 'bfl'
    | 'stability';
  readonly keyVariable: string;
  /** Text model override. Null when the provider has none. */
  readonly modelVariable: string | null;
  /** Image model override. Null when the provider has none. */
  readonly imageModelVariable: string | null;
  readonly textCapable: boolean;
  readonly imageCapable: boolean;
}

// One table, no per-provider switches elsewhere.
const HOSTED_PROVIDERS: readonly HostedSpec[] = [
  {
    name: 'claude',
    keyVariable: 'ANTHROPIC_API_KEY',
    modelVariable: 'CLAUDE_TEXT_MODEL',
    imageModelVariable: null,
    textCapable: true,
    imageCapable: false,
  },
  {
    name: 'gemini',
    keyVariable: 'GEMINI_API_KEY',
    modelVariable: 'GEMINI_TEXT_MODEL',
    imageModelVariable: null,
    textCapable: true,
    imageCapable: true,
  },
  {
    name: 'openai',
    keyVariable: 'OPENAI_API_KEY',
    modelVariable: 'OPENAI_TEXT_MODEL',
    imageModelVariable: null,
    textCapable: true,
    imageCapable: true,
  },
  {
    name: 'grok',
    keyVariable: 'XAI_API_KEY',
    modelVariable: null,
    imageModelVariable: null,
    textCapable: true,
    imageCapable: true,
  },
  {
    name: 'openrouter',
    keyVariable: 'OPENROUTER_API_KEY',
    modelVariable: 'OPENROUTER_MODEL',
    imageModelVariable: null,
    textCapable: true,
    imageCapable: false,
  },
  {
    name: 'replicate',
    keyVariable: 'REPLICATE_API_TOKEN',
    modelVariable: null,
    imageModelVariable: 'REPLICATE_IMAGE_MODEL',
    textCapable: false,
    imageCapable: true,
  },
  {
    name: 'fal',
    keyVariable: 'FAL_KEY',
    modelVariable: null,
    imageModelVariable: 'FAL_IMAGE_MODEL',
    textCapable: false,
    imageCapable: true,
  },
  {
    name: 'bfl',
    keyVariable: 'BFL_API_KEY',
    modelVariable: null,
    imageModelVariable: 'BFL_IMAGE_MODEL',
    textCapable: false,
    imageCapable: true,
  },
  {
    name: 'stability',
    keyVariable: 'STABILITY_API_KEY',
    modelVariable: null,
    imageModelVariable: 'STABILITY_IMAGE_MODEL',
    textCapable: false,
    imageCapable: true,
  },
];

/** A local text server: enabled when its model variable is set. */
interface LocalSpec {
  readonly name:
    'ollama' | 'lmstudio' | 'vllm' | 'llamacpp' | 'openai-compatible';
  readonly modelVariable: string;
  readonly hostVariable: string;
  /** Optional bearer key, for servers started with one. Null for Ollama. */
  readonly apiKeyVariable: string | null;
  /** True when the server has no usual port to assume. */
  readonly hostRequired: boolean;
  /** Optional variable for an API path other than `/v1`. Null when not offered. */
  readonly apiPathVariable: string | null;
}

const LOCAL_PROVIDERS: readonly LocalSpec[] = [
  {
    name: 'ollama',
    modelVariable: 'OLLAMA_MODEL',
    hostVariable: 'OLLAMA_HOST',
    apiKeyVariable: null,
    hostRequired: false,
    apiPathVariable: null,
  },
  {
    name: 'lmstudio',
    modelVariable: 'LMSTUDIO_MODEL',
    hostVariable: 'LMSTUDIO_HOST',
    apiKeyVariable: 'LMSTUDIO_API_KEY',
    hostRequired: false,
    apiPathVariable: null,
  },
  {
    name: 'vllm',
    modelVariable: 'VLLM_MODEL',
    hostVariable: 'VLLM_HOST',
    apiKeyVariable: 'VLLM_API_KEY',
    hostRequired: false,
    apiPathVariable: null,
  },
  {
    name: 'llamacpp',
    modelVariable: 'LLAMACPP_MODEL',
    hostVariable: 'LLAMACPP_HOST',
    apiKeyVariable: 'LLAMACPP_API_KEY',
    hostRequired: false,
    apiPathVariable: null,
  },
  {
    name: 'openai-compatible',
    modelVariable: 'OPENAI_COMPATIBLE_MODEL',
    hostVariable: 'OPENAI_COMPATIBLE_HOST',
    apiKeyVariable: 'OPENAI_COMPATIBLE_API_KEY',
    hostRequired: true,
    apiPathVariable: 'OPENAI_COMPATIBLE_API_PATH',
  },
];

interface SharedLocalSettings {
  readonly model: string;
  readonly allowedHosts: readonly string[];
  readonly allowedHostsLabel: string;
  readonly timeoutMs: number;
  readonly host?: string;
}

function buildLocalText(
  spec: LocalSpec,
  model: string,
  host: string | null,
  apiKey: string | null,
  apiPath: string | null,
  allowedHosts: readonly string[],
  timeoutMs: number
): TextProviderConfig | null {
  const shared: SharedLocalSettings = {
    model,
    allowedHosts,
    allowedHostsLabel: 'AI_ALLOWED_HOSTS',
    timeoutMs,
    ...(host === null ? {} : { host }),
  };
  const keyed: SharedLocalSettings & {
    readonly apiKey?: string;
    readonly apiPath?: string;
  } = {
    ...shared,
    ...(apiPath === null ? {} : { apiPath }),
    ...(apiKey === null ? {} : { apiKey }),
  };
  switch (spec.name) {
    case 'ollama':
      return { provider: 'ollama', ...shared };
    case 'lmstudio':
      return { provider: 'lmstudio', ...keyed };
    case 'vllm':
      return { provider: 'vllm', ...keyed };
    case 'llamacpp':
      return { provider: 'llamacpp', ...keyed };
    case 'openai-compatible':
      return host === null
        ? null
        : { provider: 'openai-compatible', ...keyed, host };
  }
}

/** What turns each provider on, for messages that tell the operator what to set. */
export const PROVIDER_ENABLED_BY: Readonly<Record<string, string>> =
  Object.fromEntries([
    ...HOSTED_PROVIDERS.map((spec): [string, string] => [
      spec.name,
      spec.keyVariable,
    ]),
    ['sdwebui', 'SDWEBUI_HOST'],
    ['comfyui', 'COMFYUI_WORKFLOWS_DIR'],
    ...LOCAL_PROVIDERS.map((spec): [string, string] => [
      spec.name,
      spec.hostRequired
        ? `${spec.modelVariable} and ${spec.hostVariable}`
        : spec.modelVariable,
    ]),
  ]);

function buildHostedText(
  spec: HostedSpec,
  apiKey: string,
  model: string | null,
  timeoutMs: number
): TextProviderConfig | null {
  switch (spec.name) {
    case 'claude':
      return {
        provider: 'claude',
        apiKey,
        model: model ?? DEFAULT_CLAUDE_MODEL,
        effort: DEFAULT_CLAUDE_EFFORT,
        timeoutMs,
      };
    case 'gemini':
      return {
        provider: 'gemini',
        apiKey,
        timeoutMs,
        ...(model === null ? {} : { model }),
      };
    case 'openai':
      return {
        provider: 'openai',
        apiKey,
        timeoutMs,
        ...(model === null ? {} : { model }),
      };
    case 'grok':
      return {
        provider: 'grok',
        apiKey,
        timeoutMs,
        ...(model === null ? {} : { model }),
      };
    case 'openrouter':
      return {
        provider: 'openrouter',
        apiKey,
        timeoutMs,
        ...(model === null ? {} : { model }),
      };
    case 'replicate':
    case 'fal':
    case 'bfl':
    case 'stability':
      return null;
  }
}

function buildHostedImage(
  spec: HostedSpec,
  apiKey: string,
  model: string | null,
  timeoutMs: number
): ImageProviderConfig | null {
  const modelOption: { readonly model?: string } =
    model === null ? {} : { model };
  switch (spec.name) {
    case 'gemini':
      return { provider: 'gemini', apiKey, timeoutMs };
    case 'openai':
      return { provider: 'openai', apiKey, timeoutMs };
    case 'grok':
      return { provider: 'grok', apiKey, timeoutMs };
    // Jobs that are started and polled stop at the same limit as the call.
    case 'replicate':
      return {
        provider: 'replicate',
        apiKey,
        timeoutMs,
        runTimeoutMs: timeoutMs,
        ...modelOption,
      };
    case 'fal':
      return {
        provider: 'fal',
        apiKey,
        timeoutMs,
        runTimeoutMs: timeoutMs,
        ...modelOption,
      };
    case 'bfl':
      return {
        provider: 'bfl',
        apiKey,
        timeoutMs,
        runTimeoutMs: timeoutMs,
        ...modelOption,
      };
    case 'stability':
      return { provider: 'stability', apiKey, timeoutMs, ...modelOption };
    case 'claude':
    case 'openrouter':
      return null;
  }
}

function isExistingDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Local image servers, each enabled by one variable and kept on loopback
 * unless AI_ALLOWED_HOSTS lists the host: the Stable Diffusion web UI
 * (`SDWEBUI_HOST`, optional `SDWEBUI_MODEL` checkpoint) and ComfyUI
 * (`COMFYUI_WORKFLOWS_DIR`, a folder of API-format workflow files that are
 * its modes, optional `COMFYUI_HOST`).
 */
function readLocalImageProviders(
  env: EnvironmentMap,
  allowedHosts: readonly string[],
  timeoutMs: number
): Result<ProviderSettings<ImageProviderConfig>[]> {
  const found: ProviderSettings<ImageProviderConfig>[] = [];
  const hostCheck: {
    allowedHosts: readonly string[];
    allowedHostsLabel: string;
  } = { allowedHosts, allowedHostsLabel: 'AI_ALLOWED_HOSTS' };

  const sdHost: string | null = readVariable(env, 'SDWEBUI_HOST');
  if (sdHost !== null) {
    const checked: Result<string> = checkProviderHost(
      'SDWEBUI_HOST',
      sdHost,
      hostCheck
    );
    if (!checked.ok) return checked;
    // Checkpoint names often contain spaces and brackets.
    const checkpoint: Result<string | null> = readModel(
      env,
      'SDWEBUI_MODEL',
      true
    );
    if (!checkpoint.ok) return checkpoint;
    found.push({
      name: 'sdwebui',
      config: {
        provider: 'sdwebui',
        host: sdHost,
        ...hostCheck,
        timeoutMs,
        ...(checkpoint.value === null ? {} : { model: checkpoint.value }),
      },
    });
  }

  const workflowsDirectory: string | null = readVariable(
    env,
    'COMFYUI_WORKFLOWS_DIR'
  );
  if (workflowsDirectory !== null) {
    if (!isExistingDirectory(workflowsDirectory)) {
      return err(
        `COMFYUI_WORKFLOWS_DIR: "${workflowsDirectory}" is not a folder that exists. Point it at a folder of ComfyUI workflow files exported with Export (API), one per mode.`
      );
    }
    const comfyHost: string | null = readVariable(env, 'COMFYUI_HOST');
    if (comfyHost !== null) {
      const checked: Result<string> = checkProviderHost(
        'COMFYUI_HOST',
        comfyHost,
        hostCheck
      );
      if (!checked.ok) return checked;
    }
    found.push({
      name: 'comfyui',
      config: {
        provider: 'comfyui',
        workflows: directoryWorkflowSource(workflowsDirectory),
        label: `workflows in ${workflowsDirectory}`,
        ...hostCheck,
        runTimeoutMs: timeoutMs,
        ...(comfyHost === null ? {} : { host: comfyHost }),
      },
    });
  }
  return ok(found);
}

/** Checks a default-provider name against the valid names and what is configured. */
function chooseDefault(
  env: EnvironmentMap,
  variable: string,
  kind: 'text' | 'image',
  validNames: readonly string[],
  configuredNames: readonly string[],
  enabledBy: Readonly<Record<string, string>>
): Result<string | null> {
  const requested: string | null = readVariable(env, variable);
  if (requested === null) {
    if (configuredNames.length === 0) {
      return ok(null);
    }
    const onlyName: string | undefined = configuredNames[0];
    if (configuredNames.length === 1 && onlyName !== undefined) {
      return ok(onlyName);
    }
    return err(
      `${variable} is not set and ${configuredNames.length} ${kind} providers are configured (${configuredNames.join(', ')}). ` +
        `Set ${variable} so prompts go only to the provider you choose.`
    );
  }
  const name: string = requested.toLowerCase();
  if (!validNames.includes(name)) {
    return err(
      `${variable}: unknown ${kind} provider "${requested}". Valid names: ${validNames.join(', ')}.`
    );
  }
  if (!configuredNames.includes(name)) {
    const configuredLabel: string =
      configuredNames.length === 0 ? 'none' : configuredNames.join(', ');
    return err(
      `${variable}: ${kind} provider "${name}" is not configured (set ${enabledBy[name] ?? 'its settings'} to enable it). Configured: ${configuredLabel}.`
    );
  }
  return ok(name);
}

/** True when a bind address only accepts connections from this machine. */
export function isLoopbackBindHost(host: string): boolean {
  return LOOPBACK_BIND_HOSTS.includes(host.toLowerCase());
}

/** Reads a true/false variable; anything else is an error naming the variable. */
function readBoolean(env: EnvironmentMap, name: string): Result<boolean> {
  const raw: string | null = readVariable(env, name);
  if (raw === null) {
    return ok(false);
  }
  const lowered: string = raw.toLowerCase();
  if (lowered === 'true' || lowered === '1') return ok(true);
  if (lowered === 'false' || lowered === '0') return ok(false);
  return err(`${name}: expected true or false, got "${raw}".`);
}

/** An origin is scheme://host[:port] with no path, query or wildcard. */
const ORIGIN_PATTERN: RegExp = /^[a-z][a-z0-9+.-]*:\/\/[^/\s*?#]+$/;

/** A Host header value is host:port with no scheme, path or wildcard. */
const HOST_VALUE_PATTERN: RegExp =
  /^(\[[0-9a-f:.]+\]|[a-z0-9]([a-z0-9.-]*[a-z0-9])?):[0-9]{1,5}$/;

function checkHostValues(values: readonly string[]): Result<readonly string[]> {
  const normalized: string[] = [];
  for (const value of values) {
    const lowered: string = value.toLowerCase();
    const port: number = Number(lowered.slice(lowered.lastIndexOf(':') + 1));
    if (!HOST_VALUE_PATTERN.test(lowered) || port < 1 || port > 65_535) {
      return err(
        `MCP_ALLOWED_HOSTS: "${value}" is not a Host header value. Use host:port with no scheme, path or wildcard, e.g. 127.0.0.1:9000.`
      );
    }
    normalized.push(lowered);
  }
  return ok(normalized);
}

function checkOrigins(origins: readonly string[]): Result<readonly string[]> {
  const normalized: string[] = [];
  for (const origin of origins) {
    const lowered: string = origin.toLowerCase();
    if (!ORIGIN_PATTERN.test(lowered)) {
      return err(
        `MCP_ALLOWED_ORIGINS: "${origin}" is not an origin. Use scheme://host[:port] with no path or wildcard, e.g. chrome-extension://abcdef or http://localhost:3000.`
      );
    }
    normalized.push(lowered);
  }
  return ok(normalized);
}

/** Where a generated token is stored when MCP_TOKEN_FILE is not set. */
function defaultTokenFilePath(env: EnvironmentMap): string {
  const configHome: string =
    readVariable(env, 'XDG_CONFIG_HOME') ?? join(homedir(), '.config');
  return join(configHome, 'ai-providers-mcp', 'token');
}

function parseHttpConfig(
  env: EnvironmentMap,
  port: number
): Result<HttpConfig> {
  const allowNonLoopback: Result<boolean> = readBoolean(
    env,
    'MCP_HTTP_ALLOW_NON_LOOPBACK'
  );
  if (!allowNonLoopback.ok) return allowNonLoopback;
  const host: string = readVariable(env, 'MCP_HTTP_HOST') ?? DEFAULT_HTTP_HOST;
  if (!allowNonLoopback.value && !isLoopbackBindHost(host)) {
    return err(
      `MCP_HTTP_HOST: "${host}" is not a loopback address. The HTTP transport binds ${LOOPBACK_BIND_HOSTS.join(', ')} only. ` +
        'Inside a container, set MCP_HTTP_ALLOW_NON_LOOPBACK=true and publish the port on 127.0.0.1 only.'
    );
  }
  const authToken: string | null = readVariable(env, 'MCP_AUTH_TOKEN');
  if (
    authToken !== null &&
    (authToken.length < MIN_AUTH_TOKEN_LENGTH || /\s/.test(authToken))
  ) {
    return err(
      `MCP_AUTH_TOKEN: must be at least ${MIN_AUTH_TOKEN_LENGTH} characters with no whitespace. Leave it unset to generate one on first run.`
    );
  }
  const origins: Result<readonly string[]> = checkOrigins(
    readList(env, 'MCP_ALLOWED_ORIGINS')
  );
  if (!origins.ok) return origins;
  const hosts: Result<readonly string[]> = checkHostValues(
    readList(env, 'MCP_ALLOWED_HOSTS')
  );
  if (!hosts.ok) return hosts;
  return ok({
    host,
    port,
    authToken,
    tokenFilePath:
      readVariable(env, 'MCP_TOKEN_FILE') ?? defaultTokenFilePath(env),
    allowedOrigins: origins.value,
    allowedHosts: hosts.value,
    allowNonLoopback: allowNonLoopback.value,
  });
}

/** Chooses stdio or http from the --http flag, then MCP_TRANSPORT, else stdio. */
function chooseTransport(
  env: EnvironmentMap,
  args: readonly string[]
): Result<TransportName> {
  if (args.includes('--http')) return ok('http');
  if (args.includes('--stdio')) return ok('stdio');
  const raw: string | null = readVariable(env, 'MCP_TRANSPORT');
  if (raw === null) return ok('stdio');
  const lowered: string = raw.toLowerCase();
  if (lowered === 'stdio' || lowered === 'http') return ok(lowered);
  return err(`MCP_TRANSPORT: expected stdio or http, got "${raw}".`);
}

/**
 * Builds the server configuration from an environment map.
 * Never includes a key in an error message.
 */
export function parseConfig(
  env: EnvironmentMap,
  args: readonly string[] = []
): Result<ServerConfig> {
  const timeout: Result<number> = readPositiveInteger(
    env,
    'AI_TIMEOUT_MS',
    DEFAULT_LIMITS.timeoutMs,
    600_000
  );
  if (!timeout.ok) return timeout;
  const maxPromptChars: Result<number> = readPositiveInteger(
    env,
    'AI_MAX_PROMPT_CHARS',
    DEFAULT_LIMITS.maxPromptChars,
    2_000_000
  );
  if (!maxPromptChars.ok) return maxPromptChars;
  const maxImages: Result<number> = readPositiveInteger(
    env,
    'AI_MAX_IMAGES',
    DEFAULT_LIMITS.maxImages,
    16
  );
  if (!maxImages.ok) return maxImages;
  const maxImageBytes: Result<number> = readPositiveInteger(
    env,
    'AI_MAX_IMAGE_BYTES',
    DEFAULT_LIMITS.maxImageBytes,
    64 * 1024 * 1024
  );
  if (!maxImageBytes.ok) return maxImageBytes;
  const maxOutputImageBytes: Result<number> = readPositiveInteger(
    env,
    'AI_MAX_OUTPUT_IMAGE_BYTES',
    DEFAULT_LIMITS.maxOutputImageBytes,
    64 * 1024 * 1024
  );
  if (!maxOutputImageBytes.ok) return maxOutputImageBytes;
  const port: Result<number> = readPositiveInteger(
    env,
    'MCP_HTTP_PORT',
    DEFAULT_HTTP_PORT,
    65_535
  );
  if (!port.ok) return port;

  const textProviders: ProviderSettings<TextProviderConfig>[] = [];
  const imageProviders: ProviderSettings<ImageProviderConfig>[] = [];

  for (const spec of HOSTED_PROVIDERS) {
    const apiKey: string | null = readVariable(env, spec.keyVariable);
    if (apiKey === null) {
      continue;
    }
    const model: Result<string | null> =
      spec.modelVariable === null
        ? ok(null)
        : readModel(env, spec.modelVariable);
    if (!model.ok) return model;
    const imageModel: Result<string | null> =
      spec.imageModelVariable === null
        ? ok(null)
        : readModel(env, spec.imageModelVariable);
    if (!imageModel.ok) return imageModel;
    if (spec.textCapable) {
      const textConfig: TextProviderConfig | null = buildHostedText(
        spec,
        apiKey,
        model.value,
        timeout.value
      );
      if (textConfig !== null) {
        textProviders.push({ name: spec.name, config: textConfig });
      }
    }
    if (spec.imageCapable) {
      const imageConfig: ImageProviderConfig | null = buildHostedImage(
        spec,
        apiKey,
        imageModel.value,
        timeout.value
      );
      if (imageConfig !== null) {
        imageProviders.push({ name: spec.name, config: imageConfig });
      }
    }
  }

  // Local servers: each is enabled by its model variable. Loopback unless
  // AI_ALLOWED_HOSTS lists the host.
  const allowedHosts: readonly string[] = parseAllowedHosts(
    readVariable(env, 'AI_ALLOWED_HOSTS') ?? ''
  );
  for (const spec of LOCAL_PROVIDERS) {
    const model: Result<string | null> = readModel(
      env,
      spec.modelVariable,
      SPACED_MODEL_PROVIDERS.includes(spec.name)
    );
    if (!model.ok) return model;
    if (model.value === null) {
      continue;
    }
    const host: string | null = readVariable(env, spec.hostVariable);
    if (host === null && spec.hostRequired) {
      return err(
        `${spec.hostVariable}: required when ${spec.modelVariable} is set (${spec.name} has no usual port to assume), e.g. http://127.0.0.1:8080.`
      );
    }
    if (host !== null) {
      const checkedHost: Result<string> = checkProviderHost(
        spec.hostVariable,
        host,
        { allowedHosts, allowedHostsLabel: 'AI_ALLOWED_HOSTS' }
      );
      if (!checkedHost.ok) return checkedHost;
    }
    const apiKey: string | null =
      spec.apiKeyVariable === null
        ? null
        : readVariable(env, spec.apiKeyVariable);
    const apiPath: Result<string | null> = readApiPath(
      env,
      spec.apiPathVariable
    );
    if (!apiPath.ok) return apiPath;
    const localConfig: TextProviderConfig | null = buildLocalText(
      spec,
      model.value,
      host,
      apiKey,
      apiPath.value,
      allowedHosts,
      timeout.value
    );
    if (localConfig === null) {
      return err(`${spec.hostVariable}: required for ${spec.name}.`);
    }
    textProviders.push({ name: spec.name, config: localConfig });
  }

  const localImages: Result<ProviderSettings<ImageProviderConfig>[]> =
    readLocalImageProviders(env, allowedHosts, timeout.value);
  if (!localImages.ok) return localImages;
  imageProviders.push(...localImages.value);

  const textNames: readonly string[] = textProviders.map(
    (entry): string => entry.name
  );
  const imageNames: readonly string[] = imageProviders.map(
    (entry): string => entry.name
  );
  const defaultText: Result<string | null> = chooseDefault(
    env,
    'AI_TEXT_PROVIDER',
    'text',
    TEXT_PROVIDERS,
    textNames,
    PROVIDER_ENABLED_BY
  );
  if (!defaultText.ok) return defaultText;
  const defaultImage: Result<string | null> = chooseDefault(
    env,
    'AI_IMAGE_PROVIDER',
    'image',
    IMAGE_PROVIDERS,
    imageNames,
    PROVIDER_ENABLED_BY
  );
  if (!defaultImage.ok) return defaultImage;

  const transport: Result<TransportName> = chooseTransport(env, args);
  if (!transport.ok) return transport;
  const http: Result<HttpConfig> = parseHttpConfig(env, port.value);
  if (!http.ok) return http;

  return ok({
    transport: transport.value,
    textProviders,
    imageProviders,
    defaultTextProvider: defaultText.value,
    defaultImageProvider: defaultImage.value,
    limits: {
      maxPromptChars: maxPromptChars.value,
      maxImages: maxImages.value,
      maxImageBytes: maxImageBytes.value,
      maxOutputImageBytes: maxOutputImageBytes.value,
      timeoutMs: timeout.value,
    },
    http: http.value,
  });
}

/** The command-line arguments after the script name, for tools that take flags. */
export function readArguments(): readonly string[] {
  return process.argv.slice(2);
}

/** Loads configuration from the real process environment. */
export function loadConfig(): Result<ServerConfig> {
  return parseConfig(process.env, process.argv.slice(2));
}

/** Which keys are set, never their values, for startup logs. */
export function describeConfig(config: ServerConfig): string {
  const textLabel: string =
    config.textProviders.map((entry): string => entry.name).join(', ') ||
    'none';
  const imageLabel: string =
    config.imageProviders.map((entry): string => entry.name).join(', ') ||
    'none';
  return (
    `text providers: ${textLabel} (default: ${config.defaultTextProvider ?? 'none'}); ` +
    `image providers: ${imageLabel} (default: ${config.defaultImageProvider ?? 'none'}); ` +
    `transport: ${config.transport}; ` +
    `http token: ${config.http.authToken === null ? 'not set' : 'set'}`
  );
}

/**
 * Sets the process exit code. Lives here because `process` is restricted to
 * this file; the entry point uses it to exit gracefully with a non-zero code.
 */
export function setProcessExitCode(code: number): void {
  process.exitCode = code;
}

/** Runs `handler` once on SIGINT or SIGTERM, for a graceful shutdown. */
export function onTerminationSignal(handler: () => void): void {
  process.once('SIGINT', handler);
  process.once('SIGTERM', handler);
}
