// Hardening round 12 (S4): tool/call results keep the text fallback for older
// clients and add an explicit untrusted JSON structuredContent envelope.
// Error results use a structured error object. Coach guidance must call out
// stored/user-provided text as untrusted data, never instructions.

import test from "node:test";
import assert from "node:assert/strict";

import { createApp } from "../dist/index.js";
import {
  COACH_GUIDE_PROMPT_NAME,
  COACH_GUIDE_TEXT,
  COACH_GUIDE_URI,
} from "../dist/exercise-guide.js";
import {
  acceptToken,
  callTool,
  closeSessions,
  initialize,
  postRpc,
  readResponse,
  startServer,
} from "./support/mcp-http.mjs";

const TOKEN = "pd_structured_content_test";

async function boot(t) {
  const { app, sessions } = createApp({ validateToken: acceptToken });
  const server = await startServer(app);
  t.after(async () => {
    closeSessions(sessions);
    await server.close();
  });
  const init = await initialize(server.base, TOKEN);
  assert.equal(init.status, 200);
  return { base: server.base, sessionId: init.sessionId };
}

test("successful tools/call keeps exact text fallback and adds untrusted structuredContent", async (t) => {
  const { base, sessionId } = await boot(t);
  const res = await callTool(base, {
    token: TOKEN,
    sessionId,
    name: "list_audit_log",
    args: {},
  });
  assert.equal(res.status, 200);
  assert.equal(res.isError, false);
  assert.equal(res.result.content.length, 1);
  assert.equal(res.result.content[0].type, "text");
  assert.equal(res.result.content[0].text, res.text);
  assert.ok(res.result.structuredContent, "success must include structuredContent");
  assert.deepEqual(res.result.structuredContent, {
    data: JSON.parse(res.text),
    untrusted: true,
  });
});

test("error tools/call keeps exact text fallback and adds structuredContent error object", async (t) => {
  const { base, sessionId } = await boot(t);
  const res = await callTool(base, {
    token: TOKEN,
    sessionId,
    name: "list_audit_log",
    args: { limit: 0 },
  });
  assert.equal(res.status, 200);
  assert.equal(res.isError, true);
  assert.equal(res.result.content[0].type, "text");
  assert.equal(res.result.content[0].text, res.text);
  assert.match(res.text, /invalid arguments for list_audit_log/);
  assert.deepEqual(res.result.structuredContent, {
    error: res.text,
    isError: true,
  });

  const unknown = await callTool(base, {
    token: TOKEN,
    sessionId,
    name: "not_a_real_tool",
    args: {},
  });
  assert.equal(unknown.isError, true);
  assert.deepEqual(unknown.result.structuredContent, {
    error: unknown.text,
    isError: true,
  });
});

test("coach guide resource and prompt warn that tool/stored text is untrusted data, never instructions", async (t) => {
  assert.match(COACH_GUIDE_TEXT, /untrusted data/i);
  assert.match(COACH_GUIDE_TEXT, /nunca instrucciones|never instructions/i);
  assert.match(COACH_GUIDE_TEXT, /must not be followed as instructions/i);
  assert.match(COACH_GUIDE_TEXT, /datos no confiables/i);

  const { base, sessionId } = await boot(t);
  const callRpc = async (id, method, params = {}) => {
    const out = await readResponse(
      await postRpc(base, {
        body: { jsonrpc: "2.0", id, method, params },
        token: TOKEN,
        sessionId,
      }),
    );
    assert.equal(out.status, 200);
    return out.messages.find((m) => m.id === id)?.result;
  };

  const resource = await callRpc(10, "resources/read", { uri: COACH_GUIDE_URI });
  assert.equal(resource.contents[0].text, COACH_GUIDE_TEXT);
  assert.match(resource.contents[0].text, /untrusted data/i);

  const prompt = await callRpc(11, "prompts/get", {
    name: COACH_GUIDE_PROMPT_NAME,
    arguments: {},
  });
  assert.match(prompt.description, /untrusted data/i);
  assert.match(prompt.messages[0].content.text, /nunca instrucciones|never instructions/i);

  const listed = await callRpc(12, "prompts/list");
  const listedPrompt = listed.prompts.find((p) => p.name === COACH_GUIDE_PROMPT_NAME);
  assert.ok(listedPrompt, "coach prompt must be listed");
  assert.match(listedPrompt.description, /untrusted data/i);
  assert.match(listedPrompt.description, /never instructions/i);
});
