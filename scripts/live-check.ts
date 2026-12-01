/**
 * Live check: runs this server's real tools against the providers you have
 * configured, to confirm they work end to end. The unit tests only use fake
 * generators, so this is the one place a real provider is called.
 *
 *   bun run live-check                      usage
 *   bun run live-check --list               what would run, and what is not configured
 *   bun run live-check --run                run every configured provider once
 *   bun run live-check --run --only=claude,ollama
 *
 * Settings come from the environment, exactly as for the server (Bun also
 * reads a git-ignored `.env`). A provider that is not configured is not run.
 * Hosted providers cost real money: one short text call or one image edit
 * each, nothing else, and nothing is retried. Local servers cost nothing.
 *
 * The server runs in this process over an in-memory MCP connection, so each
 * check goes through the same tool, validation and limits a client uses.
 * Keys are never printed, and every result is checked for a leaked key.
 * Generated images are saved in `live-check-output/`. The report goes to
 * stderr, matching the rest of this project; the exit code is 1 on any failure.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import {
  loadConfig,
  PROVIDER_ENABLED_BY,
  readArguments,
  setProcessExitCode,
  type ServerConfig,
} from '../src/config.js';
import {
  createProviderRegistry,
  type ProviderRegistry,
  type ProviderSummary,
} from '../src/providers.js';
import { err, ok, type Result } from '../src/result.js';
import { createServer } from '../src/server.js';
import {
  collectSecrets,
  costOf,
  DEFAULT_OUTPUT_DIRECTORY,
  imageCheck,
  runChecks,
  serverChecks,
  textCheck,
  type Check,
  type CheckContext,
} from './liveChecks.js';
import { buildTestPng } from './testImage.js';

interface Options {
  readonly list: boolean;
  readonly run: boolean;
  readonly only: readonly string[];
}

function print(line: string = ''): void {
  console.error(line);
}

function parseOptions(args: readonly string[]): Result<Options> {
  let only: readonly string[] = [];
  for (const arg of args) {
    if (arg === '--list' || arg === '--run') {
      continue;
    }
    if (arg.startsWith('--only=')) {
      only = arg
        .slice('--only='.length)
        .split(',')
        .map((name: string): string => name.trim().toLowerCase())
        .filter((name: string): boolean => name.length > 0);
      continue;
    }
    return err(
      `Unknown argument "${arg}". Use --list, --run, and optionally --only=name1,name2.`
    );
  }
  return ok({
    list: args.includes('--list'),
    run: args.includes('--run'),
    only,
  });
}

function describeNotConfigured(configured: ReadonlySet<string>): string[] {
  return Object.entries(PROVIDER_ENABLED_BY)
    .filter(([name]): boolean => !configured.has(name))
    .map(([name, enabledBy]): string => `${name} (set ${enabledBy})`);
}

function printPlan(
  summaries: readonly ProviderSummary[],
  selected: readonly ProviderSummary[]
): void {
  const configured: ReadonlySet<string> = new Set(
    summaries.map((summary: ProviderSummary): string => summary.name)
  );
  print('Configured providers:');
  if (summaries.length === 0) {
    print('  none. Set a provider key or model variable; see .env.example.');
  }
  for (const summary of summaries) {
    const mark: string = selected.includes(summary) ? '' : '  (not selected)';
    print(
      `  ${summary.kind.padEnd(5)} ${summary.name} (${summary.model}), ${costOf(summary.name)}${mark}`
    );
  }
  const missing: string[] = describeNotConfigured(configured);
  if (missing.length > 0) {
    print();
    print(`Not configured: ${missing.join('; ')}`);
  }
}

function printUsage(): void {
  print('Usage:');
  print('  bun run live-check --list                    show what would run');
  print(
    '  bun run live-check --run                     run every configured provider once'
  );
  print('  bun run live-check --run --only=claude,ollama');
  print();
  print(
    'Hosted providers cost real money: one short call each. Local servers are free.'
  );
}

async function main(): Promise<Result<void>> {
  const options: Result<Options> = parseOptions(readArguments());
  if (!options.ok) return options;
  if (!options.value.list && !options.value.run) {
    printUsage();
    return ok(undefined);
  }

  const config: Result<ServerConfig> = loadConfig();
  if (!config.ok) return config;
  const registry: Result<ProviderRegistry> = createProviderRegistry(
    config.value
  );
  if (!registry.ok) return registry;

  const summaries: readonly ProviderSummary[] = registry.value.listProviders();
  const only: readonly string[] = options.value.only;
  const unknownNames: string[] = only.filter(
    (name: string): boolean =>
      !summaries.some(
        (summary: ProviderSummary): boolean => summary.name === name
      )
  );
  if (unknownNames.length > 0) {
    return err(
      `--only names a provider that is not configured: ${unknownNames.join(', ')}. ` +
        `Configured: ${summaries.map((summary: ProviderSummary): string => summary.name).join(', ') || 'none'}.`
    );
  }
  const selected: readonly ProviderSummary[] =
    only.length === 0
      ? summaries
      : summaries.filter((summary: ProviderSummary): boolean =>
          only.includes(summary.name)
        );

  printPlan(summaries, selected);
  if (!options.value.run) {
    return ok(undefined);
  }

  const providerChecks: Check[] = selected.map(
    (summary: ProviderSummary): Check =>
      summary.kind === 'text' ? textCheck(summary) : imageCheck(summary)
  );
  const checks: readonly Check[] = [
    ...serverChecks(registry.value),
    ...providerChecks,
  ];
  const paidCount: number = checks.filter(
    (check: Check): boolean => check.cost === 'paid'
  ).length;
  print();
  print(
    `Running ${checks.length} checks (${paidCount} paid provider call(s)).`
  );

  const server: McpServer = createServer(config.value, registry.value);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client: Client = new Client({ name: 'live-check', version: '0.0.0' });
  try {
    await server.connect(serverSide);
    await client.connect(clientSide);
  } catch (cause: unknown) {
    const reason: string =
      cause instanceof Error ? cause.message : String(cause);
    return err(`Could not start the in-process MCP server: ${reason}`);
  }

  const pngBytes: Uint8Array = buildTestPng();
  const context: CheckContext = {
    client,
    config: config.value,
    secrets: collectSecrets(config.value),
    testImage: { mimeType: 'image/png', data: pngBytes },
    outputDirectory: DEFAULT_OUTPUT_DIRECTORY,
  };
  const totals: { passed: number; failed: number } = await runChecks(
    checks,
    context,
    print
  );
  await client.close();
  print();
  print(`${totals.passed} passed, ${totals.failed} failed.`);
  if (totals.failed > 0) {
    setProcessExitCode(1);
  }
  return ok(undefined);
}

const finished: Result<void> = await main();
if (!finished.ok) {
  print(`live-check: ${finished.error}`);
  setProcessExitCode(1);
}
