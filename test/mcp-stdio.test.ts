import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { PassThrough, Writable } from "node:stream";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ReadBuffer } from "@modelcontextprotocol/sdk/shared/stdio.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod/v4";
import type { AppContext } from "../src/app.js";
import { TripChangeIntentSchema } from "../src/domain/schemas.js";
import { createChicTripMcpServer } from "../src/mcp/server.js";
import { createChicTripStdioTransport, STDIO_MAX_BUFFER_BYTES } from "../src/mcp/stdio-transport.js";

async function harness() {
  const input = new PassThrough();
  const output = new PassThrough();
  const transport = createChicTripStdioTransport(input, output);
  const messages: JSONRPCMessage[] = [];
  const errors: Error[] = [];
  let closed = false;
  transport.onmessage = (message) => messages.push(message);
  transport.onerror = (error) => errors.push(error);
  transport.onclose = () => { closed = true; };
  await transport.start();
  return { input, messages, errors, isClosed: () => closed,
    close: async () => { await transport.close(); input.destroy(); output.destroy(); } };
}

function countElements(value: unknown): number {
  if (value === null || typeof value !== "object") return 0;
  const children = Object.values(value);
  return children.length + children.reduce<number>((sum, child) => sum + countElements(child), 0);
}

describe("bounded stdio transport", () => {
  test("accepts a large schema-valid multilingual itinerary within both budgets", async () => {
    const intent = {
      kind: "create",
      desired: {
        title: "大型行程", startDate: "2026-01-01", endDate: "2026-03-01",
        timezone: "Asia/Taipei", trafficType: "Walking",
        destinations: Array.from({ length: 20 }, () => ({ providerLocationKey: "x", name: "x" })),
        days: Array.from({ length: 60 }, (_, index) => ({
          date: new Date(Date.UTC(2026, 0, index + 1)).toISOString().slice(0, 10),
          items: Array.from({ length: 80 }, () => ({
            id: "x", place: { providerPlaceId: "x", name: "x", latitude: 0, longitude: 0, coverMediaId: "x" },
            startsAt: "2026-01-01T00:00:00Z", durationMinutes: 1,
            note: "旅".repeat(2_000), categoryId: "x",
          })),
        })),
      },
    };
    expect(TripChangeIntentSchema.safeParse(intent).success).toBe(true);
    expect(countElements({ intent })).toBeLessThan(100_000);
    const request: JSONRPCMessage = { jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "chictrip_preview_trip_change", arguments: { intent } } };
    const bytes = Buffer.from(JSON.stringify(request) + "\n");
    expect(bytes.length).toBeGreaterThan(10 * 1024 * 1024);
    expect(bytes.length).toBeLessThan(STDIO_MAX_BUFFER_BYTES);
    const h = await harness();
    try {
      // Fragment the input across UTF-8 code points, as an actual pipe may do.
      const split = bytes.indexOf(Buffer.from("旅")) + 1;
      h.input.write(bytes.subarray(0, split));
      h.input.write(bytes.subarray(split));
      expect(h.errors).toEqual([]);
      expect(h.messages).toHaveLength(1);
      expect(h.messages[0]).toEqual(request);
      expect(h.isClosed()).toBe(false);
    } finally { await h.close(); }
  }, 30_000);

  test("accepts exactly 64 MiB including the newline", async () => {
    const h = await harness();
    try {
      const json = Buffer.from('{"jsonrpc":"2.0","method":"ping"}');
      const bytes = Buffer.alloc(STDIO_MAX_BUFFER_BYTES, 32);
      json.copy(bytes);
      bytes[bytes.length - 1] = 10;
      h.input.write(bytes);
      expect(h.errors).toEqual([]);
      expect(h.messages).toEqual([{ jsonrpc: "2.0", method: "ping" }]);
      expect(h.isClosed()).toBe(false);
    } finally { await h.close(); }
  }, 30_000);

  test("closes before parsing when fragmented input exceeds 64 MiB", async () => {
    const h = await harness();
    try {
      h.input.write(Buffer.alloc(STDIO_MAX_BUFFER_BYTES, 32));
      expect(h.isClosed()).toBe(false);
      h.input.write(Buffer.from("\n"));
      expect(h.isClosed()).toBe(true);
      expect(h.errors).toHaveLength(1);
      expect(h.errors[0]?.message).toContain("exceeded maximum size of 67108864 bytes");
      expect(h.messages).toHaveLength(0);
      expect(h.input.listenerCount("data")).toBe(0);
    } finally { await h.close(); }
  }, 30_000);

  test("accepts a valid message when the same chunk starts the next one", async () => {
    const h = await harness();
    try {
      const first = Buffer.from('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
      const nextStart = Buffer.alloc(STDIO_MAX_BUFFER_BYTES, 32);
      const chunk = Buffer.concat([first, nextStart]);
      expect(chunk.length).toBeGreaterThan(STDIO_MAX_BUFFER_BYTES);
      h.input.write(chunk);
      expect(h.errors).toEqual([]);
      expect(h.isClosed()).toBe(false);
      expect(h.messages).toEqual([{ jsonrpc: "2.0", id: 1, method: "ping" }]);
    } finally { await h.close(); }
  }, 30_000);

  test("reads one 64 MiB message assembled from small fragments", () => {
    const buffer = new ReadBuffer({ maxBufferSize: STDIO_MAX_BUFFER_BYTES });
    const bytes = Buffer.alloc(STDIO_MAX_BUFFER_BYTES, 32);
    const json = Buffer.from('{"jsonrpc":"2.0","method":"ping"}');
    json.copy(bytes);
    bytes[bytes.length - 1] = 10;
    const started = performance.now();
    const fragment = 16 * 1024;
    for (let offset = 0; offset < bytes.length; offset += fragment) {
      buffer.append(bytes.subarray(offset, offset + fragment));
    }
    const message = buffer.readMessage();
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(message).toEqual({ jsonrpc: "2.0", method: "ping" });
    expect(buffer.readMessage()).toBeNull();
  }, 30_000);

  test("keeps a split message when the completing chunk also has an oversized line", () => {
    const limit = 128;
    const buffer = new ReadBuffer({ maxBufferSize: limit });
    const message = Buffer.from('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
    expect(message.length).toBeLessThan(limit);
    const split = Math.floor(message.length / 2);
    buffer.append(message.subarray(0, split));
    const oversized = Buffer.alloc(limit + 1, 32);
    oversized[oversized.length - 1] = 10;
    let caught: unknown;
    try {
      buffer.append(Buffer.concat([message.subarray(split), oversized]));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain(`exceeded maximum size of ${limit} bytes`);
    expect(buffer.readMessage()).toEqual({ jsonrpc: "2.0", id: 1, method: "ping" });
    expect(buffer.readMessage()).toBeNull();
  });

  test("drains 128k fragments under Node with one splice", async () => {
    const script = `
      import { ReadBuffer } from "@modelcontextprotocol/sdk/shared/stdio.js";
      const count = 128000;
      const buffer = new ReadBuffer({ maxBufferSize: count + 64 });
      const head = Buffer.from('{"jsonrpc":"2.0","method":"ping"}');
      buffer.append(head);
      const space = Buffer.from(" ");
      for (let index = 0; index < count; index++) buffer.append(space);
      buffer.append(Buffer.from("\\n"));
      const started = performance.now();
      const message = buffer.readMessage();
      const elapsed = performance.now() - started;
      if (!message || message.method !== "ping") process.exit(2);
      if (elapsed >= 1000) {
        console.error(elapsed.toFixed(1));
        process.exit(3);
      }
      console.log(elapsed.toFixed(1));
    `;
    const child = Bun.spawn(["node", "--input-type=module", "-e", script], {
      cwd: import.meta.dir + "/..",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ exitCode, stderr, stdout: stdout.trim() }).toMatchObject({ exitCode: 0 });
    expect(Number(stdout.trim())).toBeLessThan(1_000);
  }, 20_000);

  test("keeps valid messages when the same chunk contains an oversized line", () => {
    const limit = 128;
    const buffer = new ReadBuffer({ maxBufferSize: limit });
    const valid = Buffer.from('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
    expect(valid.length).toBeLessThan(limit);
    const oversized = Buffer.alloc(limit + 1, 32);
    oversized[oversized.length - 1] = 10;
    const after = Buffer.from('{"jsonrpc":"2.0","id":2,"method":"ping"}\n');
    let caught: unknown;
    try {
      buffer.append(Buffer.concat([valid, oversized, after]));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain(`exceeded maximum size of ${limit} bytes`);
    expect(buffer.readMessage()).toEqual({ jsonrpc: "2.0", id: 1, method: "ping" });
    expect(buffer.readMessage()).toEqual({ jsonrpc: "2.0", id: 2, method: "ping" });
    expect(buffer.readMessage()).toBeNull();
  });

  test("delivers a valid message when the same chunk ends with an oversized line", async () => {
    const h = await harness();
    try {
      const first = Buffer.from('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
      const oversized = Buffer.alloc(STDIO_MAX_BUFFER_BYTES + 1, 32);
      oversized[oversized.length - 1] = 10;
      const second = Buffer.from('{"jsonrpc":"2.0","id":2,"method":"ping"}\n');
      h.input.write(Buffer.concat([first, oversized, second]));
      expect(h.messages).toEqual([
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { jsonrpc: "2.0", id: 2, method: "ping" },
      ]);
      expect(h.isClosed()).toBe(true);
      expect(h.errors).toHaveLength(1);
      expect(h.errors[0]?.message).toContain("exceeded maximum size of 67108864 bytes");
      expect(h.input.listenerCount("data")).toBe(0);
    } finally { await h.close(); }
  }, 30_000);

  test("closes on one line longer than 64 MiB", async () => {
    const h = await harness();
    try {
      const line = Buffer.alloc(STDIO_MAX_BUFFER_BYTES + 1, 32);
      line[line.length - 1] = 10;
      h.input.write(line);
      expect(h.isClosed()).toBe(true);
      expect(h.errors).toHaveLength(1);
      expect(h.errors[0]?.message).toContain("exceeded maximum size of 67108864 bytes");
      expect(h.messages).toHaveLength(0);
      expect(h.input.listenerCount("data")).toBe(0);
    } finally { await h.close(); }
  }, 30_000);

  test("packs tiny unfinished fragments into fixed blocks", () => {
    const buffer = new ReadBuffer({ maxBufferSize: 200_000 });
    const piece = Buffer.from("x");
    const count = 100_000;
    for (let index = 0; index < count; index++) buffer.append(piece);
    const stored = (buffer as unknown as { _chunks: Buffer[] })._chunks;
    expect(stored.length).toBeLessThan(count / 1000);
    expect(stored.reduce((sum, chunk) => sum + chunk.length, 0)).toBe(count);
  });

  test("fails an open approval form on overflow without writing", async () => {
    const previewId = randomUUID();
    const idempotencyKey = randomUUID();
    const intentHash = "intent-hash-123456";
    const stats = { approveCalls: 0, applyCalls: 0 };
    const context = {
      store: {
        read: async () => ({
          schemaVersion: 1,
          previews: {
            [previewId]: {
              preview: {
                previewId,
                intentHash,
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
                diff: [{ path: "/title", action: "update" }],
                blockers: [],
                warnings: [],
                estimatedProviderWrites: 1,
                approval: { reviewCode: "A1B2C3D4" },
              },
              intent: {
                kind: "update",
                tripId: "trip-1",
                baseRevision: {
                  contentHash: "content-hash",
                  readAt: new Date().toISOString(),
                },
                operations: [],
              },
              desired: {
                title: "Test trip",
                startDate: "2026-10-01",
                endDate: "2026-10-03",
              },
            },
          },
          usedApprovalNonces: {},
          ledger: {},
        }),
      },
      service: {
        approve: async () => {
          stats.approveCalls += 1;
          return {
            previewId,
            intentHash,
            approvedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          };
        },
        apply: async () => {
          stats.applyCalls += 1;
          return { operationId: randomUUID(), status: "applied", tripId: "trip-1" };
        },
      },
    } as unknown as AppContext;
    const input = new PassThrough();
    const output = new PassThrough();
    const server = createChicTripMcpServer(context, { approvalMode: "chat-form" });
    const transport = new StdioServerTransport(input, output, { maxBufferSize: 4_096 });
    const stdout: string[] = [];
    output.on("data", (chunk) => stdout.push(chunk.toString("utf8")));
    await server.connect(transport);
    const write = (message: unknown) => {
      input.write(`${JSON.stringify(message)}\n`);
    };
    const waitFor = (needle: string) => new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`missing ${needle}`)), 2_000);
      const onData = () => {
        if (stdout.join("").includes(needle)) {
          clearTimeout(timeout);
          output.off("data", onData);
          resolve();
        }
      };
      output.on("data", onData);
      onData();
    });
    try {
      write({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: { elicitation: { form: {} } },
          clientInfo: { name: "test", version: "0" },
        },
      });
      await waitFor('"id":1');
      write({ jsonrpc: "2.0", method: "notifications/initialized" });
      write({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "chictrip_apply_trip_change",
          arguments: { previewId, intentHash, idempotencyKey },
        },
      });
      await waitFor("elicitation/create");
      const oversized = Buffer.alloc(4_097, 32);
      oversized[oversized.length - 1] = 10;
      input.write(oversized);
      await waitFor('"id":2');
      const reply = stdout.join("");
      expect(reply).toContain("INTERNAL_ERROR");
      expect(reply).toContain("The chicTrip operation failed without exposing internal diagnostics.");
      expect(stats.approveCalls).toBe(0);
      expect(stats.applyCalls).toBe(0);
      write({
        jsonrpc: "2.0",
        id: 99,
        result: { action: "accept", content: { confirmation: "APPLY A1B2C3D4" } },
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(stats.approveCalls).toBe(0);
      expect(stats.applyCalls).toBe(0);
    } finally {
      await server.close();
    }
  });

  test("does not apply when the approval response follows an oversized line in the same chunk", async () => {
    const previewId = randomUUID();
    const idempotencyKey = randomUUID();
    const intentHash = "intent-hash-123456";
    const stats = { approveCalls: 0, applyCalls: 0 };
    const context = {
      store: {
        read: async () => ({
          schemaVersion: 1,
          previews: {
            [previewId]: {
              preview: {
                previewId,
                intentHash,
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
                diff: [{ path: "/title", action: "update" }],
                blockers: [],
                warnings: [],
                estimatedProviderWrites: 1,
                approval: { reviewCode: "A1B2C3D4" },
              },
              intent: {
                kind: "update",
                tripId: "trip-1",
                baseRevision: {
                  contentHash: "content-hash",
                  readAt: new Date().toISOString(),
                },
                operations: [],
              },
              desired: {
                title: "Test trip",
                startDate: "2026-10-01",
                endDate: "2026-10-03",
              },
            },
          },
          usedApprovalNonces: {},
          ledger: {},
        }),
      },
      service: {
        approve: async () => {
          stats.approveCalls += 1;
          return {
            previewId,
            intentHash,
            approvedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          };
        },
        apply: async () => {
          stats.applyCalls += 1;
          return { operationId: randomUUID(), status: "applied", tripId: "trip-1" };
        },
      },
    } as unknown as AppContext;
    const input = new PassThrough();
    const output = new PassThrough();
    const server = createChicTripMcpServer(context, { approvalMode: "chat-form" });
    const transport = new StdioServerTransport(input, output, { maxBufferSize: 4_096 });
    const stdout: string[] = [];
    output.on("data", (chunk) => stdout.push(chunk.toString("utf8")));
    await server.connect(transport);
    const write = (message: unknown) => {
      input.write(`${JSON.stringify(message)}\n`);
    };
    const waitFor = (needle: string) => new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`missing ${needle}`)), 2_000);
      const onData = () => {
        if (stdout.join("").includes(needle)) {
          clearTimeout(timeout);
          output.off("data", onData);
          resolve();
        }
      };
      output.on("data", onData);
      onData();
    });
    try {
      write({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: { elicitation: { form: {} } },
          clientInfo: { name: "test", version: "0" },
        },
      });
      await waitFor('"id":1');
      write({ jsonrpc: "2.0", method: "notifications/initialized" });
      write({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "chictrip_apply_trip_change",
          arguments: { previewId, intentHash, idempotencyKey },
        },
      });
      await waitFor("elicitation/create");
      const elicitation = stdout
        .join("")
        .split("\n")
        .map((line) => {
          try {
            return JSON.parse(line) as { method?: string; id?: number };
          } catch {
            return undefined;
          }
        })
        .find((message) => message?.method === "elicitation/create");
      expect(typeof elicitation?.id).toBe("number");
      const approval = Buffer.from(`${JSON.stringify({
        jsonrpc: "2.0",
        id: elicitation?.id,
        result: { action: "accept", content: { confirmation: "APPLY A1B2C3D4" } },
      })}\n`);
      const oversized = Buffer.alloc(4_097, 32);
      oversized[oversized.length - 1] = 10;
      input.write(Buffer.concat([oversized, approval]));
      await waitFor('"id":2');
      expect(stdout.join("")).toContain("INTERNAL_ERROR");
      expect(stats.approveCalls).toBe(0);
      expect(stats.applyCalls).toBe(0);
    } finally {
      await server.close();
    }
  });

  test("replies to a delayed tool call when a later write overflows", async () => {
    const calls: string[] = [];
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const input = new PassThrough();
    const output = new PassThrough();
    const server = new McpServer({ name: "stub", version: "0.0.0" });
    server.registerTool(
      "stub_echo",
      {
        description: "Echo one string.",
        inputSchema: { text: z.string() },
      },
      async ({ text }) => {
        calls.push(text);
        await gate;
        return { content: [{ type: "text", text }] };
      },
    );
    const transport = new StdioServerTransport(input, output, { maxBufferSize: 4_096 });
    const transportErrors: Error[] = [];
    transport.onerror = (error) => transportErrors.push(error);
    const stdout: string[] = [];
    output.on("data", (chunk) => stdout.push(chunk.toString("utf8")));
    await server.connect(transport);
    const write = (message: unknown) => {
      input.write(`${JSON.stringify(message)}\n`);
    };
    const waitFor = (id: number) => new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`no reply for id ${id}`)), 2_000);
      const onData = () => {
        if (stdout.join("").includes(`"id":${id}`)) {
          clearTimeout(timeout);
          output.off("data", onData);
          resolve();
        }
      };
      output.on("data", onData);
      onData();
    });
    try {
      write({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "test", version: "0" },
        },
      });
      await waitFor(1);
      write({ jsonrpc: "2.0", method: "notifications/initialized" });
      write({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "stub_echo", arguments: { text: "later" } },
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(calls).toEqual(["later"]);
      const oversized = Buffer.alloc(4_097, 32);
      oversized[oversized.length - 1] = 10;
      input.write(oversized);
      expect(input.listenerCount("data")).toBe(0);
      expect(input.listenerCount("error")).toBeGreaterThan(0);
      const stdinError = new Error("stdin broke");
      expect(() => input.emit("error", stdinError)).not.toThrow();
      expect(transportErrors).toContain(stdinError);
      release();
      await waitFor(2);
      expect(stdout.join("")).toContain("later");
    } finally {
      release();
      await server.close();
    }
  });

  test("replies to a tool call that shares a chunk with an oversized line", async () => {
    const calls: string[] = [];
    const input = new PassThrough();
    const output = new PassThrough();
    const server = new McpServer({ name: "stub", version: "0.0.0" });
    server.registerTool(
      "stub_echo",
      {
        description: "Echo one string.",
        inputSchema: { text: z.string() },
      },
      async ({ text }) => {
        calls.push(text);
        await Promise.resolve();
        return { content: [{ type: "text", text }] };
      },
    );
    const transport = new StdioServerTransport(input, output, { maxBufferSize: 4_096 });
    const stdout: string[] = [];
    output.on("data", (chunk) => stdout.push(chunk.toString("utf8")));
    await server.connect(transport);
    const write = (message: unknown) => {
      input.write(`${JSON.stringify(message)}\n`);
    };
    const waitFor = (id: number) => new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`no reply for id ${id}`)), 2_000);
      const onData = () => {
        if (stdout.join("").includes(`"id":${id}`)) {
          clearTimeout(timeout);
          output.off("data", onData);
          resolve();
        }
      };
      output.on("data", onData);
      onData();
    });
    try {
      write({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "test", version: "0" },
        },
      });
      await waitFor(1);
      write({ jsonrpc: "2.0", method: "notifications/initialized" });
      const call = {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "stub_echo", arguments: { text: "kept" } },
      };
      const callBytes = Buffer.from(`${JSON.stringify(call)}\n`);
      expect(callBytes.length).toBeLessThan(4_096);
      const oversized = Buffer.alloc(4_097, 32);
      oversized[oversized.length - 1] = 10;
      input.write(Buffer.concat([callBytes, oversized]));
      await waitFor(2);
      expect(calls).toEqual(["kept"]);
      expect(stdout.join("")).toContain("kept");
      input.write(`${JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "stub_echo", arguments: { text: "late" } },
      })}\n`);
      await new Promise((resolve) => setImmediate(resolve));
      expect(calls).toEqual(["kept"]);
    } finally {
      await server.close();
    }
  });

  test("counts raw tool arguments before schema parsing", async () => {
    let calls = 0;
    const input = new PassThrough();
    const output = new PassThrough();
    const server = new McpServer(
      { name: "budget", version: "0.0.0" },
      { maxToolInputElements: 2 },
    );
    server.registerTool(
      "probe",
      { description: "probe", inputSchema: { visible: z.number().optional() } },
      async () => {
        calls += 1;
        return { content: [{ type: "text", text: "ran" }] };
      },
    );
    const transport = new StdioServerTransport(input, output);
    const stdout: string[] = [];
    output.on("data", (chunk) => stdout.push(chunk.toString("utf8")));
    await server.connect(transport);
    const writeRaw = (json: string) => {
      input.write(json.endsWith("\n") ? json : `${json}\n`);
    };
    const waitFor = (needle: string) => new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`missing ${needle}`)), 2_000);
      const onData = () => {
        if (stdout.join("").includes(needle)) {
          clearTimeout(timeout);
          output.off("data", onData);
          resolve();
        }
      };
      output.on("data", onData);
      onData();
    });
    try {
      writeRaw(JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "test", version: "0" },
        },
      }));
      await waitFor('"id":1');
      writeRaw(JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "probe", arguments: { a: 1, b: 2, c: 3 } },
      }));
      writeRaw(
        '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"probe","arguments":{"visible":1,"__proto__":{"a":1,"b":2,"c":3}}}}\n',
      );
      await waitFor('"id":2');
      await waitFor('"id":3');
      const body = stdout.join("");
      expect(body).toContain("maximum of 2 elements");
      expect(calls).toBe(0);
      writeRaw(JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "probe", arguments: { visible: 1 } },
      }));
      await waitFor('"id":4');
      expect(calls).toBe(1);
    } finally {
      await server.close();
    }
  });

  test("closes when stdout closes during a backpressured reply", async () => {
    const input = new PassThrough();
    const output = new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, _callback) {
        // Leave the write unacknowledged so the stream never emits drain.
      },
    });
    const transport = new StdioServerTransport(input, output, { maxBufferSize: 64 });
    let closed = false;
    let notifyClosed = () => {};
    const closedPromise = new Promise<void>((resolve) => {
      notifyClosed = resolve;
    });
    transport.onclose = () => {
      closed = true;
      notifyClosed();
    };
    transport.onmessage = () => transport.send({
      jsonrpc: "2.0",
      id: 1,
      result: { pad: "z".repeat(64) },
    });
    await transport.start();
    const request = Buffer.from('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
    const oversized = Buffer.alloc(65, 32);
    oversized[oversized.length - 1] = 10;
    input.write(Buffer.concat([request, oversized]));
    await Promise.resolve();
    expect(closed).toBe(false);
    output.destroy();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        closedPromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("transport did not close")), 1_000);
        }),
      ]);
      expect(closed).toBe(true);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      input.destroy();
    }
  });

  test("rejects a reply sent after stdout has closed", async () => {
    const input = new PassThrough();
    const output = new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    let writesAfterClose = 0;
    const originalWrite = output.write;
    output.write = function write(this: Writable, ...args: Parameters<Writable["write"]>) {
      if (output.destroyed || !output.writable) writesAfterClose += 1;
      return originalWrite.apply(this, args);
    } as Writable["write"];
    const transport = new StdioServerTransport(input, output, { maxBufferSize: 64 });
    let closed = false;
    let notifyClosed = () => {};
    const closedPromise = new Promise<void>((resolve) => {
      notifyClosed = resolve;
    });
    transport.onclose = () => {
      closed = true;
      notifyClosed();
    };
    transport.onerror = () => {};
    transport.onmessage = () => transport.send({
      jsonrpc: "2.0",
      id: 1,
      result: { ok: true },
    });
    await transport.start();
    output.on("error", () => {});
    output.destroy();
    expect(output.writable).toBe(false);
    const request = Buffer.from('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
    const oversized = Buffer.alloc(65, 32);
    oversized[oversized.length - 1] = 10;
    input.write(Buffer.concat([request, oversized]));
    expect(writesAfterClose).toBe(0);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        closedPromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("transport did not close")), 1_000);
        }),
      ]);
      expect(closed).toBe(true);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      input.destroy();
    }
  });

  test("handles a stdout error after a small write returns true", async () => {
    const input = new PassThrough();
    let failWrite: ((error: Error) => void) | undefined;
    const output = new Writable({
      highWaterMark: 1024,
      write(_chunk, _encoding, callback) {
        failWrite = (error) => callback(error);
      },
    });
    const originalWrite = output.write;
    let writeReturned = false;
    output.write = function write(this: Writable, ...args: Parameters<Writable["write"]>) {
      writeReturned = originalWrite.apply(this, args);
      return writeReturned;
    } as Writable["write"];
    const transport = new StdioServerTransport(input, output);
    const errors: Error[] = [];
    let notifyError = () => {};
    const errorPromise = new Promise<void>((resolve) => {
      notifyError = resolve;
    });
    transport.onerror = (error) => {
      errors.push(error);
      notifyError();
    };
    await transport.start();
    const sent = transport.send({ jsonrpc: "2.0", id: 1, result: { ok: true } });
    expect(writeReturned).toBe(true);
    expect(output.listenerCount("error")).toBeGreaterThan(0);
    if (failWrite === undefined) throw new Error("stdout write was not called");
    failWrite(Object.assign(new Error("epipe"), { code: "EPIPE" }));
    let rejection: unknown;
    try {
      await sent;
    } catch (error) {
      rejection = error;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        errorPromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("stdout error was not handled")), 1_000);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    expect(rejection).toBeInstanceOf(Error);
    expect(rejection instanceof Error ? rejection.message : "").toContain("epipe");
    expect(errors.some((error) => error.message.includes("epipe"))).toBe(true);
    expect(output.listenerCount("error")).toBeGreaterThan(0);
    await transport.close();
    expect(output.listenerCount("error")).toBe(0);
    input.destroy();
  });

  test("closes when a backpressured reply is not flushed after overflow", async () => {
    const input = new PassThrough();
    const output = new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, _callback) {
        // The peer keeps stdout open and never reads.
      },
    });
    const transport = new StdioServerTransport(input, output, {
      maxBufferSize: 64,
      overflowCloseGraceMs: 0,
    });
    let closed = false;
    let notifyClosed = () => {};
    const closedPromise = new Promise<void>((resolve) => {
      notifyClosed = resolve;
    });
    transport.onclose = () => {
      closed = true;
      notifyClosed();
    };
    let reply: Promise<void> | undefined;
    transport.onmessage = () => {
      reply = transport.send({ jsonrpc: "2.0", id: 1, result: { ok: true } });
      return reply;
    };
    await transport.start();
    const request = Buffer.from('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
    const oversized = Buffer.alloc(65, 32);
    oversized[oversized.length - 1] = 10;
    input.write(Buffer.concat([request, oversized]));
    expect(closed).toBe(false);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        closedPromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("transport did not close")), 1_000);
        }),
      ]);
      expect(closed).toBe(true);
      let rejection: unknown;
      try {
        await reply;
      } catch (error) {
        rejection = error;
      }
      expect(rejection).toBeInstanceOf(Error);
      expect(rejection instanceof Error ? rejection.message : "").toContain("timed out");
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      input.destroy();
    }
  });

  test("exits a standalone process when stdout stays unread after overflow", async () => {
    const childScript = `
      import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
      const transport = new StdioServerTransport(process.stdin, process.stdout, {
        maxBufferSize: 64,
        overflowCloseGraceMs: 0,
      });
      transport.onmessage = () => transport.send({
        jsonrpc: "2.0",
        id: 1,
        result: { pad: "z".repeat(1024 * 1024) },
      });
      transport.onerror = () => {};
      await transport.start();
    `;
    // A Node parent holds the unread pipe. Bun's spawn reports this child as
    // exited while the write is still buffered.
    const parentScript = `
      import { spawn } from "node:child_process";
      const child = spawn(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(childScript)}], {
        cwd: process.cwd(),
        stdio: ["pipe", "pipe", "pipe"],
      });
      child.stdout.pause();
      const stderr = [];
      child.stderr.on("data", (chunk) => stderr.push(chunk));
      const request = Buffer.from('{"jsonrpc":"2.0","id":1,"method":"ping"}\\n');
      const oversized = Buffer.alloc(65, 32);
      oversized[oversized.length - 1] = 10;
      child.stdin.write(Buffer.concat([request, oversized]));
      child.stdin.end();
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        console.error("child did not exit");
        console.error(Buffer.concat(stderr).toString("utf8"));
        process.exit(2);
      }, 1000);
      child.on("exit", (code) => {
        clearTimeout(timer);
        const text = Buffer.concat(stderr).toString("utf8");
        if (code !== 0 || text.includes("Unhandled")) {
          console.error(text);
          process.exit(1);
        }
        process.exit(0);
      });
    `;
    const probe = spawn("node", ["--input-type=module", "-e", parentScript], {
      cwd: import.meta.dir + "/..",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stderr: Buffer[] = [];
    probe.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const exitCode = await Promise.race([
        new Promise<number | null>((resolve) => probe.on("exit", resolve)),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("child did not exit")), 2_000);
        }),
      ]);
      expect(exitCode).toBe(0);
      expect(Buffer.concat(stderr).toString("utf8")).not.toContain("Unhandled");
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      probe.kill();
    }
  });

  test("tracks an unknown-method reply until its write callback", async () => {
    const input = new PassThrough();
    let written = "";
    let finishWrite: ((error?: Error | null) => void) | undefined;
    const output = new Writable({
      highWaterMark: 1024,
      write(chunk, _encoding, callback) {
        written += chunk.toString();
        finishWrite = callback;
      },
    });
    const transport = new StdioServerTransport(input, output, {
      maxBufferSize: 64,
      overflowCloseGraceMs: 60_000,
    });
    const server = new McpServer({ name: "unknown", version: "0.0.0" });
    let closed = false;
    let notifyClosed = () => {};
    const closedPromise = new Promise<void>((resolve) => {
      notifyClosed = resolve;
    });
    transport.onclose = () => {
      closed = true;
      notifyClosed();
    };
    transport.onerror = () => {};
    await server.connect(transport);
    const request = Buffer.from('{"jsonrpc":"2.0","id":7,"method":"no/such"}\n');
    const oversized = Buffer.alloc(65, 32);
    oversized[oversized.length - 1] = 10;
    try {
      input.write(Buffer.concat([request, oversized]));
      expect(written).toContain("Method not found");
      expect(closed).toBe(false);
      expect(output.listenerCount("error")).toBeGreaterThan(0);
      if (finishWrite === undefined) throw new Error("stdout write was not called");
      finishWrite();
      expect(output.listenerCount("error")).toBeGreaterThan(0);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          closedPromise,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error("transport did not close")), 1_000);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      expect(closed).toBe(true);
      expect(output.listenerCount("error")).toBe(0);
    } finally {
      input.destroy();
      await server.close();
    }
  });

  test("continues parsing consecutive small messages", async () => {
    const h = await harness();
    try {
      const line = '{"jsonrpc":"2.0","method":"ping"}\n';
      h.input.write(line + line);
      h.input.write(line);
      expect(h.messages).toHaveLength(3);
      expect(h.errors).toEqual([]);
      expect(h.isClosed()).toBe(false);
    } finally { await h.close(); }
  });
});
