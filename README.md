Tiny HTTP runner for the opencode CLI on its free models. GET /health lists the models, POST /task (Bearer token) runs one prompt and returns JSON.
Env: RUNNER_TOKEN (required), PORT, RUNNER_TIMEOUT_MS, OPENCODE_BIN. Build: npm i -g opencode-ai. Start: node server.mjs.
No API key and no paid tier anywhere in this repo.
