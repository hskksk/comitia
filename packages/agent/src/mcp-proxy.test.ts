import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import { describe, expect, it, afterEach } from "vitest";
import { createMcpProxyRuntime } from "./mcp-proxy.js";
import { COMITIA_RUN_ID_FILE_ENV, publishComitiaRunId } from "./run-id.js";

describe("createMcpProxyRuntime run id header", () => {
  let server: Server | undefined;
  let baseUrl = "";
  const headersLog: Array<Record<string, string | undefined>> = [];

  afterEach(async () => {
    await new Promise<void>((resolve) => {
      server?.close(() => resolve());
    });
    server = undefined;
    headersLog.length = 0;
  });

  async function startStubBoard() {
    server = createServer((req, res) => {
      if (req.method === "POST" && req.url?.startsWith("/v1/tools/")) {
        headersLog.push({
          runId: req.headers["x-comitia-run-id"] as string | undefined,
          auth: req.headers.authorization as string | undefined,
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => {
      server!.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("stub board bind failed");
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  }

  it("sends the same x-comitia-run-id for multiple tools in one run and changes on the next run", async () => {
    await startStubBoard();
    const proxy = createMcpProxyRuntime({
      boardUrl: baseUrl,
      agentToken: "test-token",
    });

    proxy.setRunId("session-1:1");
    await proxy.callTool("get_briefing", {});
    await proxy.callTool("set_goals", { goals: ["a"] });
    expect(headersLog).toHaveLength(2);
    expect(headersLog[0]?.runId).toBe("session-1:1");
    expect(headersLog[1]?.runId).toBe("session-1:1");

    proxy.setRunId("session-1:2");
    await proxy.callTool("get_briefing", {});
    expect(headersLog).toHaveLength(3);
    expect(headersLog[2]?.runId).toBe("session-1:2");
  });

  it("reads run id from COMITIA_RUN_ID_FILE between stdin lines (instruct-style runs)", async () => {
    await startStubBoard();
    const dir = await mkdtemp(join(tmpdir(), "comitia-run-id-"));
    const runIdFile = join(dir, "run-id");
    const previous = process.env[COMITIA_RUN_ID_FILE_ENV];
    process.env[COMITIA_RUN_ID_FILE_ENV] = runIdFile;
    try {
      const proxy = createMcpProxyRuntime({
        boardUrl: baseUrl,
        agentToken: "test-token",
      });

      await publishComitiaRunId(runIdFile, "instruct:1");
      await proxy.callTool("get_briefing", {});
      await publishComitiaRunId(runIdFile, "instruct:2");
      await proxy.callTool("get_briefing", {});

      expect(headersLog.map((row) => row.runId)).toEqual(["instruct:1", "instruct:2"]);
    } finally {
      if (previous === undefined) {
        delete process.env[COMITIA_RUN_ID_FILE_ENV];
      } else {
        process.env[COMITIA_RUN_ID_FILE_ENV] = previous;
      }
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("omits the header when no run id is configured", async () => {
    await startStubBoard();
    const proxy = createMcpProxyRuntime({
      boardUrl: baseUrl,
      agentToken: "test-token",
    });
    await proxy.callTool("get_briefing", {});
    expect(headersLog[0]?.runId).toBeUndefined();
  });
});