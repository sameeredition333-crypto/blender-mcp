---
title: Blender MCP
emoji: 🧊
colorFrom: purple
colorTo: blue
sdk: docker
app_port: 7860
pinned: false
---

# Blender MCP — public MCP server for Blender 3D

AI agents create/render/export 3D in Blender 5.3 headless via MCP (streamable HTTP).

- MCP endpoint: `POST /api/mcp` (JSON-RPC: initialize, tools/list, tools/call)
- Health: `GET /health`
- Auth: `x-api-key: <BLENDER_MCP_KEY>` header (or Bearer / ?key=) required for tools/call

## Tools
- `blender_status` — version, readiness, limits
- `create_scene` — primitives (cube/sphere/cylinder/cone/torus/plane/monkey/text), materials, lights, camera spec -> scene_id
- `render_image` — Cycles CPU PNG (base64 image), scene_id or spec, max 1024x1024, 64 samples
- `export_glb` — GLB base64 (max 8MB)
- `run_blender_python` — sandboxed bpy code (no os/sys/network/file-open), 120s, optional render

## Limits
Rate 30/min/IP, 1 job at a time, 100 objects, code 50KB, body 256KB. Scene storage temporary.

## Deploy (free)
- Hugging Face Space (Docker, CPU basic): this repo as-is, set secret `BLENDER_MCP_KEY`.
- SnapDeploy: deploy from GitHub repo, env `BLENDER_MCP_KEY`, port 7860. Note free Small 512MB may OOM on renders; HF CPU basic recommended.
- Local: `BLENDER_MCP_KEY=... node src/server.js` (Blender auto-downloads if missing).
