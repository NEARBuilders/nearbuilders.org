import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ServerType, serve } from "@hono/node-server";
import { RPCHandler } from "@orpc/server/fetch";
import { createPluginRuntime } from "every-plugin";
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const liveStreamCapture = vi.hoisted(() => {
  let stream: { readonly subscribers: number } | undefined;
  return {
    get current() {
      if (!stream) throw new Error("Shared activity stream was not created");
      return stream;
    },
    set(next: { readonly subscribers: number }) {
      stream = next;
    },
  };
});

vi.mock("../services/activity-reader", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/activity-reader")>();
  return {
    ...actual,
    createSharedActivityStream: (...args: Parameters<typeof actual.createSharedActivityStream>) => {
      const stream = actual.createSharedActivityStream(...args);
      liveStreamCapture.set(stream);
      return stream;
    },
  };
});

import Plugin from "../index";

type Upstream = {
  signal: AbortSignal;
  send(id: string): void;
};

/**
 * Stands in for activity.nearbuilders.org's SSE endpoint over real HTTP so the
 * shared stream opens a real upstream without stubbing global fetch.
 */
async function startFakeActivityStream() {
  const connections: Upstream[] = [];
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://activity.test");
    if (!url.pathname.endsWith("/v1/events/stream")) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    const controller = new AbortController();
    const onClose = () => controller.abort();
    req.on("aborted", onClose);
    req.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    connections.push({
      signal: controller.signal,
      send(id) {
        const event = {
          id,
          source: "nearbuilders",
          type: "project.created",
          actor: "alice.near",
          timestamp: "2026-11-06T09:00:00.000Z",
          payload: {},
        };
        res.write(`id: ${id}\ndata: ${JSON.stringify(event)}\n\n`);
      },
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fake activity stream did not bind");
  return {
    url: `http://127.0.0.1:${address.port}`,
    connections,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("subscribeActivity over HTTP", () => {
  const runtime = createPluginRuntime({ registry: { activity: { module: Plugin } } });
  let dataDir: string;
  let upstream: Awaited<ReturnType<typeof startFakeActivityStream>>;
  let server: ServerType;
  let port: number;

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "nearbuilders-activity-transport-"));
    upstream = await startFakeActivityStream();
    const loaded = await runtime.usePlugin("activity", {
      variables: {},
      secrets: {
        ACTIVITY_DATABASE_URL: `pglite:${dataDir}`,
        ACTIVITY_GATEWAY_URL: upstream.url,
      },
    });
    const handler = new RPCHandler(loaded.router);
    const context = { "effect/context": loaded.initialized.effectContext };
    const app = new Hono().all("/rpc/*", async (c) => {
      const { response } = await handler.handle(c.req.raw, { prefix: "/rpc", context });
      return response ?? c.notFound();
    });
    server = await new Promise<ServerType>((resolve) => {
      const listening = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, () =>
        resolve(listening),
      );
    });
    port = (server.address() as AddressInfo).port;
  }, 60_000);

  afterEach(() => {
    upstream.connections.length = 0;
  });

  afterAll(async () => {
    await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
    await upstream?.close();
    await runtime.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  });

  async function openSubscription(input: Record<string, string>) {
    let received = "";
    const client = request({
      host: "127.0.0.1",
      port,
      path: "/rpc/subscribeActivity",
      method: "POST",
      headers: { "content-type": "application/json" },
    });
    client.on("error", () => {});
    client.on("response", (response) => {
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        received += chunk;
      });
    });
    client.end(JSON.stringify({ json: input }));
    await vi.waitFor(() => expect(upstream.connections).toHaveLength(1));
    await vi.waitFor(() => expect(liveStreamCapture.current.subscribers).toBe(1));
    const connection = upstream.connections[0] as Upstream;
    return {
      connection,
      async deliver(id: string) {
        connection.send(id);
        await vi.waitFor(() => expect(received).toContain(`"${id}"`));
      },
      disconnect: () => client.destroy(),
    };
  }

  it("drains subscribers when a browser that is reading disconnects", async () => {
    const subscription = await openSubscription({});
    await subscription.deliver("e1");
    await subscription.deliver("e2");
    expect(liveStreamCapture.current.subscribers).toBe(1);
    expect(subscription.connection.signal.aborted).toBe(false);

    subscription.disconnect();

    await vi.waitFor(() => expect(liveStreamCapture.current.subscribers).toBe(0));
    await vi.waitFor(() => expect(subscription.connection.signal.aborted).toBe(true));
  });

  it("drains subscribers when a browser whose filter matched nothing disconnects", async () => {
    const subscription = await openSubscription({ actor: "bob.near" });
    subscription.connection.send("e1");
    expect(liveStreamCapture.current.subscribers).toBe(1);
    expect(subscription.connection.signal.aborted).toBe(false);

    subscription.disconnect();

    await vi.waitFor(() => expect(liveStreamCapture.current.subscribers).toBe(0));
    await vi.waitFor(() => expect(subscription.connection.signal.aborted).toBe(true));
  });

  it("drains subscribers when a browser that stopped reading aborts over HTTP", async () => {
    const client = new AbortController();
    const response = await fetch(`http://127.0.0.1:${port}/rpc/subscribeActivity`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ json: {} }),
      signal: client.signal,
    });
    const reader = response.body?.getReader();
    const firstRead = reader?.read();
    await vi.waitFor(() => expect(upstream.connections).toHaveLength(1));
    await vi.waitFor(() => expect(liveStreamCapture.current.subscribers).toBe(1));
    const connection = upstream.connections[0] as Upstream;
    for (const id of ["e1", "e2", "e3", "e4", "e5", "e6"]) connection.send(id);
    await firstRead;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(liveStreamCapture.current.subscribers).toBe(1);
    expect(connection.signal.aborted).toBe(false);

    client.abort();

    await vi.waitFor(() => expect(liveStreamCapture.current.subscribers).toBe(0));
    await vi.waitFor(() => expect(connection.signal.aborted).toBe(true));
  });
});
