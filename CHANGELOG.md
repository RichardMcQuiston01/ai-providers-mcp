# CHANGELOG

## 0.3.0

### Minor Changes

- 6d8b447: Add six image providers for `generate_image`: Replicate (`REPLICATE_API_TOKEN`), fal (`FAL_KEY`), Black Forest Labs (`BFL_API_KEY`) and Stability AI (`STABILITY_API_KEY`), each with an optional `*_IMAGE_MODEL`, plus the Stable Diffusion web UI (`SDWEBUI_HOST`, optional `SDWEBUI_MODEL`) and ComfyUI (`COMFYUI_WORKFLOWS_DIR`, optional `COMFYUI_HOST`). None needs an extra package. The two local servers stay on loopback unless the host is in `AI_ALLOWED_HOSTS`. Jobs that are started and polled stop at `AI_TIMEOUT_MS`.

## 0.2.0

### Minor Changes

- feda7b3: Add OpenRouter (`OPENROUTER_API_KEY`) and local OpenAI-protocol text servers: LM Studio (`LMSTUDIO_MODEL`), vLLM (`VLLM_MODEL`), llama.cpp (`LLAMACPP_MODEL`) and any other compatible server (`OPENAI_COMPATIBLE_MODEL` plus `OPENAI_COMPATIBLE_HOST`). Local hosts stay on loopback unless listed in `AI_ALLOWED_HOSTS`. These providers need the optional `openai` package.

### Patch Changes

- 5487190: Require `@richardmcquiston01/ai-providers` `^0.5.5`. Version 0.5.5 makes every client built on the `openai` package (OpenAI, Grok text, OpenRouter, LM Studio, vLLM, llama.cpp and `openai-compatible`) refuse redirects, so a prompt or image can't be forwarded to an origin the host check never saw, and send its own `Authorization` header, so `OPENAI_CUSTOM_HEADERS` in the environment can't replace the configured key.
- a6b9513: Local OpenAI-protocol servers accept served model names with spaces (vLLM `--served-model-name`), both in configuration and per call. `OPENAI_COMPATIBLE_API_PATH` sets an API path other than `/v1`. The error for a default provider that is not configured now names the variable that enables it. The README and Compose file now explain that a `*_FILE` secret variable must be listed under `environment:`, and that a local server must listen on an address the container can reach.

## 0.1.1

### Patch Changes

- 6edeef3: Write the `bin` path as `dist/index.js`, without the leading `./`. npm rewrote it on publish and printed a warning; the command and what it runs are unchanged.

## 0.1.0

### Minor Changes

- f0c873f: Add environment-based configuration and a provider registry. Providers are enabled by their API key, `provider` and `model` can only select among configured providers, and local hosts stay on loopback unless listed in `AI_ALLOWED_HOSTS`.
- d7c6004: Add a Dockerfile and docker-compose.yml. The image is multi-stage, runs as a non-root user, holds no keys or `.env`, and reads keys from the environment or from files (`*_FILE`, for Docker secrets). The compose file publishes the port on 127.0.0.1 only, keeps the generated token in a volume, and runs with a read-only root filesystem. New `MCP_ALLOWED_HOSTS` setting accepts extra `Host` header values, so a remapped published port is not rejected.
- 69da3d7: Add the `generate_image` tool. It takes a prompt, optional instructions, input images, provider and mode, and returns an MCP image content block with a short note. Client images are checked by their bytes, `mode` can only be one the provider lists, the real output type comes from the bytes, and outputs over `AI_MAX_OUTPUT_IMAGE_BYTES` (default 16 MiB) are refused.
- 198607b: Add the Streamable HTTP transport (`--http` or `MCP_TRANSPORT=http`). It binds loopback only, requires a bearer token (generated into a 0600 file on first run if `MCP_AUTH_TOKEN` is unset), checks the Host and Origin headers, and serves JSON only.
- 3e846b3: Add the MCP server over stdio with `list_providers` and `generate_text`. Input is validated with Zod and capped by the configured limits, images are checked by their bytes, and every failure comes back as a tool result with `isError: true`.

### Patch Changes

- 022c23a: Require `@richardmcquiston01/ai-providers` `^0.5.4`. Version 0.5.4 is the first release whose `checkImageInput` checks an image's bytes as well as its declared type; this server already checked the bytes itself. The README now shows how to run with `npx` plus the optional provider SDK (`npx -y -p ai-providers-mcp -p @anthropic-ai/sdk ai-providers-mcp`), because `npx` does not install optional peers.
