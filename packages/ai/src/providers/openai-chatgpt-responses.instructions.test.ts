// 型号登记 supportsInstructions: false 时，系统提示改为 developer 输入项的用例。
import { zstdDecompressSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildOpenAIResponsesReasoningReplayMetadata,
  captureOpenAIResponsesCompaction,
} from "../transports/openai-responses-compaction-replay.js";
import type { Context, Model } from "../types.js";
import { SYSTEM_PROMPT_CACHE_BOUNDARY } from "../utils/system-prompt-cache-boundary.js";
import {
  resetOpenAICodexWebSocketStateForTest,
  streamOpenAICodexResponses,
  streamSimpleOpenAICodexResponses,
} from "./openai-chatgpt-responses.js";
import { createResponsesAssistantOutput } from "./openai-responses-shared.js";

function createJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.signature`;
}

// 回搬上游 openclaw#202720 / #235689：gpt-6.2-sol 不缓存 instructions，系统提示要作为 developer 输入项发。
describe("models that opt out of instructions", () => {
  const model = {
    id: "gpt-5.5",
    name: "GPT-5.5",
    api: "openai-chatgpt-responses",
    provider: "openai",
    baseUrl: "https://chatgpt.test/backend-api",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 16_000,
  } satisfies Model<"openai-chatgpt-responses">;

  afterEach(() => {
    resetOpenAICodexWebSocketStateForTest();
    vi.unstubAllGlobals();
  });

  // 这个 api 的 compat 在类型上是空的，真实值来自配置登记，所以夹具要转一次类型。
  const withCompat = (compat: object | undefined, reasoning = true) =>
    ({
      ...model,
      id: "gpt-6.2-sol",
      reasoning,
      compat,
    }) as unknown as Model<"openai-chatgpt-responses">;
  const optedOut = withCompat({ supportsInstructions: false });
  const user = (content: string, timestamp: number) => ({
    role: "user" as const,
    content,
    timestamp,
  });
  const developerItem = (text: string) => ({
    type: "message",
    role: "developer",
    content: [{ type: "input_text", text }],
  });
  const apiKey = createJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } });
  const capture = async (
    requestModel: Model<"openai-chatgpt-responses">,
    requestContext: Context,
    stream: typeof streamOpenAICodexResponses = streamOpenAICodexResponses,
  ) => {
    let payload: { instructions?: string; input?: unknown[] } = {};
    await stream(requestModel, requestContext, {
      apiKey,
      transport: "sse",
      onPayload: (value) => {
        payload = structuredClone(value) as typeof payload;
        throw new Error("stop after payload");
      },
    }).result();
    return payload;
  };

  it.each([
    ["stream", streamOpenAICodexResponses],
    ["simple stream", streamSimpleOpenAICodexResponses],
  ])("sends the system prompt as the first developer item (%s)", async (_name, stream) => {
    const payload = await capture(
      optedOut,
      {
        systemPrompt: `Stable${SYSTEM_PROMPT_CACHE_BOUNDARY}Dynamic`,
        messages: [user("hi", 1)],
      },
      stream as typeof streamOpenAICodexResponses,
    );
    expect(payload).not.toHaveProperty("instructions");
    expect(payload.input).toEqual([
      developerItem("Stable\nDynamic"),
      expect.objectContaining({ role: "user" }),
    ]);
  });

  it.each([
    ["the flag is absent", withCompat(undefined)],
    ["the flag is true", withCompat({ supportsInstructions: true })],
    // ChatGPT 后端拒收 system 角色的输入项；只能发 system 时退回 instructions。
    ["reasoning is off", withCompat({ supportsInstructions: false }, false)],
    [
      "the developer role is unsupported",
      withCompat({ supportsInstructions: false, supportsDeveloperRole: false }),
    ],
  ])("keeps instructions when %s", async (_name, requestModel) => {
    const payload = await capture(requestModel, {
      systemPrompt: "Stable",
      messages: [user("hi", 1)],
    });
    expect(payload.instructions).toBe("Stable");
    expect(payload.input).toEqual([expect.objectContaining({ role: "user" })]);
  });

  it("keeps the default instructions when there is no system prompt", async () => {
    const payload = await capture(optedOut, { messages: [user("hi", 1)] });
    expect(payload.instructions).toBe("You are a helpful assistant.");
    expect(payload.input).toEqual([expect.objectContaining({ role: "user" })]);
  });

  it("keeps instructions when the request replays a compaction checkpoint", async () => {
    const owner = createResponsesAssistantOutput(optedOut);
    owner.content = [{ type: "text", text: "after checkpoint" }];
    captureOpenAIResponsesCompaction(
      owner,
      { type: "compaction", id: "cmp_1", encrypted_content: "opaque" },
      0,
      optedOut,
    );
    const payload = await capture(optedOut, {
      systemPrompt: "Stable",
      messages: [user("old", 1), owner, user("new", 2)],
    });
    expect(payload.input?.[0]).toMatchObject({ type: "compaction" });
    expect(payload.instructions).toBe("Stable");
    expect(JSON.stringify(payload.input)).not.toContain("Stable");
  });

  // 连续被拒两次：先去掉加密推理，再去掉压缩点。最后一次没有压缩点，写法从 instructions 换成 developer 项。
  it("sends exactly one system prompt on every encrypted-content retry", async () => {
    const payloads: Array<{ instructions?: string; input: Array<Record<string, unknown>> }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: unknown, init: { body: string | Uint8Array }) => {
        const raw =
          typeof init.body === "string"
            ? init.body
            : zstdDecompressSync(init.body).toString("utf8");
        payloads.push(JSON.parse(raw));
        if (payloads.length < 3) {
          return new Response(
            JSON.stringify({
              error: { code: "invalid_encrypted_content", message: "bad encrypted content" },
            }),
            { status: 400 },
          );
        }
        const completed = {
          type: "response.completed",
          response: { id: "resp_3", status: "completed", output: [] },
        };
        return new Response(`data: ${JSON.stringify(completed)}\n\n`, { status: 200 });
      }),
    );
    const owner = createResponsesAssistantOutput(optedOut);
    owner.content = [
      {
        type: "thinking",
        thinking: "t",
        thinkingSignature: JSON.stringify({
          type: "reasoning",
          id: "rs_1",
          summary: [],
          encrypted_content: "cipher",
        }),
      },
      { type: "text", text: "after checkpoint" },
    ];
    captureOpenAIResponsesCompaction(
      owner,
      { type: "compaction", id: "cmp_1", encrypted_content: "opaque" },
      0,
      optedOut,
      buildOpenAIResponsesReasoningReplayMetadata(optedOut, { sessionId: "s" }),
    );

    const result = await streamOpenAICodexResponses(
      optedOut,
      { systemPrompt: "Stable", messages: [user("old", 1), owner, user("new", 2)] },
      { apiKey, sessionId: "s", transport: "sse" },
    ).result();

    expect(result.stopReason).toBe("stop");
    expect(
      payloads.map(({ instructions, input }) => ({
        instructions,
        compaction: input.some((item) => item.type === "compaction"),
        developer: input.filter((item) => item.role === "developer"),
      })),
    ).toEqual([
      { instructions: "Stable", compaction: true, developer: [] },
      { instructions: "Stable", compaction: true, developer: [] },
      { instructions: undefined, compaction: false, developer: [developerItem("Stable")] },
    ]);
  });

  it("continues the websocket chain until the system prompt changes", async () => {
    const payloads: Array<Record<string, unknown>> = [];
    class RecordingWebSocket extends EventTarget {
      readyState = 1;
      constructor() {
        super();
        queueMicrotask(() => this.dispatchEvent(new Event("open")));
      }
      send(raw: string): void {
        payloads.push(JSON.parse(raw) as Record<string, unknown>);
        const data = JSON.stringify({
          type: "response.completed",
          response: {
            id: `resp_${payloads.length}`,
            status: "completed",
            output: [],
            usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
          },
        });
        queueMicrotask(() => this.dispatchEvent(Object.assign(new Event("message"), { data })));
      }
      close(): void {
        this.readyState = 3;
      }
    }
    vi.stubGlobal("WebSocket", RecordingWebSocket);
    const run = (systemPrompt: string, messages: Context["messages"]) =>
      streamOpenAICodexResponses(
        optedOut,
        { systemPrompt, messages },
        { apiKey, sessionId: "uncached-instructions", transport: "websocket-cached" },
      ).result();

    const first = await run("Prompt A", [user("one", 1)]);
    const history = [user("one", 1), first, user("two", 2)];
    const second = await run("Prompt A", history);
    await run("Prompt B", [...history, second, user("three", 3)]);

    expect(payloads[0]?.input).toEqual([
      developerItem("Prompt A"),
      expect.objectContaining({ role: "user" }),
    ]);
    // 同一系统提示：只发增量，不重复 developer 项。
    expect(payloads[1]).toMatchObject({ previous_response_id: "resp_1" });
    expect(payloads[1]?.input).toEqual([expect.objectContaining({ role: "user" })]);
    // 系统提示变了：整份重发，只带新的那一份。
    expect(payloads[2]).not.toHaveProperty("previous_response_id");
    expect(payloads[2]?.input).toEqual(expect.arrayContaining([developerItem("Prompt B")]));
    expect(JSON.stringify(payloads[2])).not.toContain("Prompt A");
  });
});
