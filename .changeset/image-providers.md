---
'ai-providers-mcp': minor
---

Add six image providers for `generate_image`: Replicate (`REPLICATE_API_TOKEN`), fal (`FAL_KEY`), Black Forest Labs (`BFL_API_KEY`) and Stability AI (`STABILITY_API_KEY`), each with an optional `*_IMAGE_MODEL`, plus the Stable Diffusion web UI (`SDWEBUI_HOST`, optional `SDWEBUI_MODEL`) and ComfyUI (`COMFYUI_WORKFLOWS_DIR`, optional `COMFYUI_HOST`). None needs an extra package. The two local servers stay on loopback unless the host is in `AI_ALLOWED_HOSTS`. Jobs that are started and polled stop at `AI_TIMEOUT_MS`.
