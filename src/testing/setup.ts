import { detectAgent } from '../shared/agent.ts'

// Tests run inside coding agents; start every test file as a human operator would.
for (const variable of [
  'AI_AGENT',
  'CURSOR_TRACE_ID',
  'CURSOR_AGENT',
  'GEMINI_CLI',
  'CODEX_SANDBOX',
  'CODEX_CI',
  'CODEX_THREAD_ID',
  'ANTIGRAVITY_AGENT',
  'AUGMENT_AGENT',
  'OPENCODE',
  'OPENCODE_CLIENT',
  'CLAUDECODE',
  'CLAUDE_CODE',
  'COPILOT_MODEL',
  'COPILOT_ALLOW_ALL'
]) {
  delete process.env[variable]
}

if (detectAgent() !== undefined) throw new Error('test setup left an agent variable set')

// A real 1Password token or account in the developer's shell must never reach a test.
for (const variable of ['OP_SERVICE_ACCOUNT_TOKEN', 'OP_ACCOUNT']) delete process.env[variable]
