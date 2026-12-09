import test from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import { createDefaultConfig } from "../../src/core/config.js";
import { createProvider, runAgent } from "../../src/providers/index.js";

test("OpenAICompat, Anthropic, and Gemini providers work with retries and tool calls", async () => {
  let attempt = 0;
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;

    if (req.url === "/openai/chat/completions") {
      attempt++;
      if (attempt === 1) {
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "rate limited" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          model: body.model,
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: "tc_1",
                    type: "function",
                    function: { name: "echo_tool", arguments: JSON.stringify({ msg: "hi" }) },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      );
      return;
    }

    if (req.url === "/anthropic/messages") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          model: body.model,
          content: [
            { type: "tool_use", id: "anth_1", name: "echo_tool", input: { msg: "claude" } },
          ],
          usage: { input_tokens: 12, output_tokens: 8 },
        }),
      );
      return;
    }

    if (req.url?.startsWith("/gemini/models/")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          candidates: [
            { content: { parts: [{ functionCall: { name: "echo_tool", args: { msg: "gemini" } } }] } },
          ],
          usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 7, totalTokenCount: 18 },
        }),
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };

  try {
    const openaiCfg = {
      ...createDefaultConfig(),
      provider: "openai" as const,
      apiKey: "sk-test-1234567890",
      baseUrl: `http://127.0.0.1:${port}/openai`,
      maxRetries: 2,
    };
    const openaiRes = await createProvider(openaiCfg).complete({
      messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(openaiRes.message.tool_calls?.[0]?.function.name, "echo_tool");
    assert.equal(attempt, 2); // retried once after 429

    const anthCfg = {
      ...createDefaultConfig(),
      provider: "anthropic" as const,
      model: "claude-sonnet-4-20250514",
      apiKey: "sk-ant-test-1234567890",
      baseUrl: `http://127.0.0.1:${port}/anthropic`,
    };
    const anthRes = await createProvider(anthCfg).complete({
      messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(anthRes.message.tool_calls?.[0]?.function.arguments, '{"msg":"claude"}');

    const gemCfg = {
      ...createDefaultConfig(),
      provider: "gemini" as const,
      model: "gemini-2.5-flash",
      apiKey: "AIzaTestKey123456789012345",
      baseUrl: `http://127.0.0.1:${port}/gemini`,
    };
    const gemRes = await createProvider(gemCfg).complete({
      messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(gemRes.message.tool_calls?.[0]?.function.arguments, '{"msg":"gemini"}');
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("runAgent feeds malformed JSON tool arguments back to model instead of crashing", async () => {
  let turn = 0;
  const fakeProvider = {
    id: "mock",
    model: "mock-1",
    async complete() {
      turn++;
      if (turn === 1) {
        return {
          message: {
            content: null,
            tool_calls: [{ id: "1", type: "function" as const, function: { name: "set_val", arguments: "{broken" } }],
          },
        };
      }
      if (turn === 2) {
        return {
          message: {
            content: null,
            tool_calls: [{ id: "2", type: "function" as const, function: { name: "set_val", arguments: '{"v":42}' } }],
          },
        };
      }
      return { message: { content: "All done" } };
    },
  };

  let observed = 0;
  const out = await runAgent({
    provider: fakeProvider,
    messages: [{ role: "user", content: "set 42" }],
    tools: [
      {
        def: {
          type: "function",
          function: {
            name: "set_val",
            description: "sets v",
            parameters: { type: "object", properties: { v: { type: "number" } } },
          },
        },
        handler: async (args) => {
          observed = Number(args.v);
          return "ok";
        },
      },
    ],
  });

  assert.equal(observed, 42);
  assert.equal(out.summary, "All done");
});

test("OpenAICompat routes gpt-6.2-sol with tools to /responses and falls back on /v1/responses errors", async () => {
  const seenRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    seenRequests.push({ url: req.url ?? "", body });

    if (req.url === "/chat/completions") {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: {
            message:
              "Function tools with reasoning_effort are not supported for this model in /v1/chat/completions. Use /v1/responses.",
          },
        }),
      );
      return;
    }

    if (req.url === "/responses") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          model: body.model,
          output: [
            {
              type: "function_call",
              call_id: "call_resp_1",
              name: "echo",
              arguments: '{"ok":true}',
            },
            {
              type: "message",
              content: [{ type: "output_text", text: "ok-via-responses" }],
            },
          ],
          usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 },
        }),
      );
      return;
    }

    res.writeHead(404).end();
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  const sampleTool = {
    type: "function" as const,
    function: { name: "echo", description: "echo", parameters: { type: "object", properties: {} } },
  };

  try {
    // 1) gpt-6.2-sol routes directly to /responses and converts assistant+tool history cleanly
    const solRes = await createProvider({
      ...createDefaultConfig(),
      provider: "openai",
      model: "gpt-6.2-sol",
      apiKey: "sk-test-1234567890",
      baseUrl: `http://127.0.0.1:${port}`,
    }).complete({
      messages: [
        { role: "system", content: "Studio system prompt" },
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "tc_1", type: "function", function: { name: "echo", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "tc_1", content: '{"ok":1}' },
      ],
      tools: [sampleTool],
    });
    assert.equal(solRes.message.content, "ok-via-responses");
    assert.equal(solRes.message.tool_calls?.[0]?.function.name, "echo");
    assert.equal(solRes.message.tool_calls?.[0]?.id, "call_resp_1");
    assert.equal(solRes.usage?.totalTokens, 20);
    assert.equal(seenRequests.length, 1);
    assert.equal(seenRequests[0]!.url, "/responses");
    assert.equal(seenRequests[0]!.body.instructions, "Studio system prompt");
    const inputItems = seenRequests[0]!.body.input as Array<Record<string, unknown>>;
    assert.equal(inputItems.some((x) => x.type === "function_call" && x.call_id === "tc_1"), true);
    assert.equal(inputItems.some((x) => x.type === "function_call_output" && x.call_id === "tc_1"), true);

    // 2) Unknown future reasoning model falls back automatically from /chat/completions -> /responses
    const fallbackRes = await createProvider({
      ...createDefaultConfig(),
      provider: "openai",
      model: "o-future-reasoning",
      apiKey: "sk-test-1234567890",
      baseUrl: `http://127.0.0.1:${port}`,
    }).complete({
      messages: [{ role: "user", content: "hi" }],
      tools: [sampleTool],
    });
    assert.equal(fallbackRes.message.content, "ok-via-responses");
    assert.equal(seenRequests.length, 3);
    assert.equal(seenRequests[1]!.url, "/chat/completions");
    assert.equal(seenRequests[2]!.url, "/responses");
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
