import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inflateSync } from 'node:zlib';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  checkImageOutput,
  ok,
  type AiImage,
  type ImageGenerator,
  type Result,
  type TextGenerator,
} from '@richardmcquiston01/ai-providers';

import { parseConfig, type ServerConfig } from '../src/config.js';
import {
  createProviderRegistry,
  type ProviderRegistry,
  type ProviderSummary,
} from '../src/providers.js';
import { createServer } from '../src/server.js';
import {
  collectSecrets,
  costOf,
  imageCheck,
  runChecks,
  serverChecks,
  textCheck,
  type Check,
  type CheckContext,
} from '../scripts/liveChecks.js';
import { buildTestPng } from '../scripts/testImage.js';
import { FakeImageGenerator, FakeTextGenerator } from './fakes.js';

const KEY: string = 'sk-live-check-secret-1234567890';

interface Harness {
  readonly context: CheckContext;
  readonly checks: readonly Check[];
  readonly outputDirectory: string;
  readonly report: string[];
}

async function harness(
  textReply: string,
  imageFailure: string | null = null
): Promise<Harness> {
  const parsed: Result<ServerConfig> = parseConfig({
    GEMINI_API_KEY: KEY,
    OLLAMA_MODEL: 'llama3.2',
    AI_TEXT_PROVIDER: 'gemini',
  });
  if (!parsed.ok) throw new Error(parsed.error);
  const outputImage: AiImage = {
    mimeType: 'image/png',
    data: buildTestPng(32),
  };
  const registry: Result<ProviderRegistry> = createProviderRegistry(
    parsed.value,
    (settings): Result<TextGenerator> =>
      ok(new FakeTextGenerator(settings.provider, 'fake-text', textReply)),
    (settings): Result<ImageGenerator> =>
      ok(
        new FakeImageGenerator(
          settings.provider,
          'fake-image',
          imageFailure === null ? { image: outputImage, notes: null } : null,
          imageFailure
        )
      )
  );
  if (!registry.ok) throw new Error(registry.error);

  const server: McpServer = createServer(parsed.value, registry.value);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client: Client = new Client({ name: 'test', version: '0' });
  await server.connect(serverSide);
  await client.connect(clientSide);

  const outputDirectory: string = await mkdtemp(join(tmpdir(), 'live-check-'));
  const summaries: readonly ProviderSummary[] = registry.value.listProviders();
  const checks: Check[] = [
    ...serverChecks(registry.value),
    ...summaries.map((summary: ProviderSummary): Check =>
      summary.kind === 'text' ? textCheck(summary) : imageCheck(summary)
    ),
  ];
  return {
    context: {
      client,
      config: parsed.value,
      secrets: collectSecrets(parsed.value),
      testImage: { mimeType: 'image/png', data: buildTestPng() },
      outputDirectory,
    },
    checks,
    outputDirectory,
    report: [],
  };
}

test('the test image is a real PNG that decodes to the size it claims', () => {
  const png: Uint8Array = buildTestPng(64);
  assert.equal(checkImageOutput(png, 'test image').ok, true);
  const view: DataView = new DataView(
    png.buffer,
    png.byteOffset,
    png.byteLength
  );
  assert.equal(view.getUint32(16), 64);
  assert.equal(view.getUint32(20), 64);
  const idatLength: number = view.getUint32(33);
  assert.equal(String.fromCharCode(...png.subarray(37, 41)), 'IDAT');
  const raw: Uint8Array = inflateSync(png.subarray(41, 41 + idatLength));
  assert.equal(raw.length, 64 * (1 + 64 * 3));
});

test('local providers are free and hosted ones are paid', () => {
  assert.equal(costOf('ollama'), 'free');
  assert.equal(costOf('lmstudio'), 'free');
  assert.equal(costOf('openai-compatible'), 'free');
  assert.equal(costOf('claude'), 'paid');
  assert.equal(costOf('gemini'), 'paid');
});

test('every check passes against working providers, and the image is saved', async () => {
  const setup: Harness = await harness('The connection works.');
  try {
    const totals: { passed: number; failed: number } = await runChecks(
      setup.checks,
      setup.context,
      (line) => setup.report.push(line)
    );
    assert.equal(totals.failed, 0, setup.report.join('\n'));
    // 3 server checks, gemini text and image, ollama text.
    assert.equal(totals.passed, 6);
    assert.deepEqual(await readdir(setup.outputDirectory), ['gemini.png']);
    const saved: Uint8Array = new Uint8Array(
      await readFile(join(setup.outputDirectory, 'gemini.png'))
    );
    assert.equal(checkImageOutput(saved, 'saved').ok, true);
  } finally {
    await setup.context.client.close();
    await rm(setup.outputDirectory, { recursive: true, force: true });
  }
});

test('a provider failure fails its check and names the provider message', async () => {
  const setup: Harness = await harness('ok', 'quota exceeded for this key');
  try {
    const totals: { passed: number; failed: number } = await runChecks(
      setup.checks,
      setup.context,
      (line) => setup.report.push(line)
    );
    assert.equal(totals.failed, 1);
    const failure: string | undefined = setup.report.find(
      (line: string): boolean => line.startsWith('FAIL')
    );
    assert.match(failure ?? '', /image\s+gemini/);
    assert.match(failure ?? '', /quota exceeded for this key/);
  } finally {
    await setup.context.client.close();
    await rm(setup.outputDirectory, { recursive: true, force: true });
  }
});

test('a result that contains a configured key fails and is never printed', async () => {
  const setup: Harness = await harness(`Echoing back ${KEY} by mistake`);
  try {
    const totals: { passed: number; failed: number } = await runChecks(
      setup.checks,
      setup.context,
      (line) => setup.report.push(line)
    );
    assert.equal(totals.failed, 2); // gemini and ollama text
    assert.equal(
      setup.report.some((line: string): boolean => line.includes(KEY)),
      false
    );
    assert.match(setup.report.join('\n'), /contains a configured API key/);
  } finally {
    await setup.context.client.close();
    await rm(setup.outputDirectory, { recursive: true, force: true });
  }
});
