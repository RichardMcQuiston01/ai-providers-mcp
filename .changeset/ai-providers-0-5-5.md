---
'ai-providers-mcp': patch
---

Require `@richardmcquiston01/ai-providers` `^0.5.5`. Version 0.5.5 makes every client built on the `openai` package (OpenAI, Grok text, OpenRouter, LM Studio, vLLM, llama.cpp and `openai-compatible`) refuse redirects, so a prompt or image can't be forwarded to an origin the host check never saw, and send its own `Authorization` header, so `OPENAI_CUSTOM_HEADERS` in the environment can't replace the configured key.
