#!/usr/bin/env -S node --no-node-snapshot --experimental-strip-types
/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { createOciReflectionManifest, createOciSdkHostRpc } from "./oci-host.ts";
import { getOciOperationCatalog } from "./operation-catalog.ts";
import { runJavaScript } from "./sandbox.ts";
import type { JsonObject } from "./types.ts";

const MAX_CONCURRENT_TOOL_CALLS = positiveIntegerEnv(
  "OCI_JAVASCRIPT_MAX_CONCURRENT_TOOL_CALLS",
  4
);
const MAX_QUEUED_TOOL_CALLS = positiveIntegerEnv("OCI_JAVASCRIPT_MAX_QUEUED_TOOL_CALLS", 64);
const hostRpc = createOciSdkHostRpc();
let reflectionManifest: ReturnType<typeof createOciReflectionManifest> | undefined;
const DEFAULT_TIMEOUT_SECONDS = positiveIntegerEnv("OCI_JAVASCRIPT_DEFAULT_TIMEOUT_SECONDS", 180);
const MIN_TIMEOUT_SECONDS = 1;
const MAX_TIMEOUT_SECONDS = positiveIntegerEnv("OCI_JAVASCRIPT_MAX_TIMEOUT_SECONDS", 600);
let activeToolCalls = 0;
const queuedToolCalls: Array<() => void> = [];

const server = new McpServer({
  name: "oci-javascript-mcp-server",
  version: "0.1.0"
}, {
  instructions: (
    "Run one complete JavaScript script against the injected OCI binding. "
    + "Leave the result value as the final expression; "
    + "stdout/stderr are for logs. "
    + "Use plain request objects instead of OCI model constructors. Prefer Resource Search for broad discovery. "
    + "Use oci.paginate for page tokens and oci.batch for bounded parallel work; broad scans should collect "
    + "per-scope failures rather than aborting. Call "
    + "find_oci_operations for natural-language operation lookup, describe_oci_operation "
    + "for an authoritative JavaScript request dossier, or discover_oci for exact SDK reflection."
  )
});

server.registerTool(
  "run_javascript",
  {
    description: (
      "Primary tool for Oracle Cloud Infrastructure (OCI) tasks. "
      + "Run one complete JavaScript script in a fresh sandbox with an injected "
      + "`oci` binding. Leave the result value as the final expression; "
      + "stdout/stderr are for incidental logs. Use plain JavaScript request objects. "
      + "Use `oci.paginate(client, \"operationName\", request, options)` or "
      + "`oci.paginate(client, client.operationName, request, options)` for pagination; it normalizes tiny page sizes "
      + "to 100 unless `preserveLimit: true` is explicitly requested and returns "
      + "`{items, pages, complete, nextPage, error}`. "
      + "`oci.batch(items, worker, {concurrency: 4})` returns "
      + "`{results: [{ok, value}|{ok: false, error}], succeeded, failed, complete}`; consume `.results`. "
      + "Use `oci.sleep(ms)` for bounded delay, "
      + "and `oci.runtime()` for call-budget telemetry. Prefer Resource Search over compartment-by-compartment "
      + "enumeration when possible, and use `discover_oci` only after "
      + "SDK shape errors or genuine uncertainty. "
      + "The sandbox has no OCI credentials, filesystem, network, or environment access."
    ),
    inputSchema: {
      code: z.string().describe(
        "JavaScript to execute. Use the injected `oci` binding and leave the result value as the final expression."
      ),
      stdin: z.string().optional().describe(
        "Optional data exposed to sandbox code as `globalThis.stdin`."
      ),
      timeout: z.number().min(MIN_TIMEOUT_SECONDS).max(MAX_TIMEOUT_SECONDS).default(
        DEFAULT_TIMEOUT_SECONDS
      ).describe("Maximum wall-clock seconds allowed for execution.")
    },
    annotations: {
      openWorldHint: true,
      readOnlyHint: false
    }
  },
  async args => {
    return jsonToolResult(await limitToolCall(async () => {
      reflectionManifest ??= createOciReflectionManifest();
      const result = await runJavaScript(args.code, {
        stdin: args.stdin ?? null,
        timeoutSeconds: args.timeout,
        hostRpc,
        reflectionManifest
      });
      return {
        result: result.result,
        stdout: result.stdout,
        stderr: result.stderr,
        exit_code: result.exitCode,
        timed_out: result.timedOut,
        usage: {
          max_calls: result.usage.maxCalls,
          calls_used: result.usage.callsUsed,
          calls_remaining: result.usage.callsRemaining,
          peak_in_flight: result.usage.peakInFlight,
          queued_calls: result.usage.queuedCalls
        }
      };
    }));
  }
);

server.registerTool(
  "discover_oci",
  {
    description: (
      "Fallback OCI JavaScript SDK introspection. Do not call this by default. "
      + "Use it after a JavaScript attempt fails or when the service, client, "
      + "operation, or request/model shape is genuinely unclear."
    ),
    inputSchema: {
      service: z.string().optional().describe(
        "OCI SDK service export name, e.g. core, identity, resourcesearch."
      ),
      client: z.string().optional().describe(
        "Client class name, e.g. ComputeClient or IdentityClient."
      ),
      operation: z.string().optional().describe("Operation name, e.g. listInstances.")
    },
    annotations: {
      openWorldHint: false,
      readOnlyHint: true
    }
  },
  async args => {
    return jsonToolResult(await limitToolCall(async () => {
      const result = await hostRpc({
        binding: "oracle",
        namespace: "oci",
        operation: "discover",
        payload: args as JsonObject
      });
      return result && typeof result === "object" && !Array.isArray(result)
        ? result as JsonObject
        : { value: result };
    }));
  }
);

server.registerTool(
  "find_oci_operations",
  {
    description: (
      "Search locally stored Cohere Embed v4 document vectors for a natural-language OCI step using a matching "
      + "Cohere SEARCH_QUERY embedding. "
      + "Returns up to 20 ranked JavaScript operations with client_fqn, camelCase operation name, "
      + "mutation classification, and compact request guidance. Choose one candidate and call "
      + "describe_oci_operation when the complete request or model shape is needed."
    ),
    inputSchema: {
      query: z.string().describe(
        "Natural-language description of the immediate OCI action, for example 'list instances in a compartment'."
      ),
      top_k: z.number().int().min(1).max(20).optional().describe(
        "Maximum number of ranked candidates to return. Defaults to 20."
      )
    },
    annotations: {
      openWorldHint: false,
      readOnlyHint: true
    }
  },
  async args => {
    return jsonToolResult(await limitToolCall(async () => {
      return await getOciOperationCatalog().find(args.query, args.top_k) as unknown as JsonObject;
    }));
  }
);

server.registerTool(
  "describe_oci_operation",
  {
    description: (
      "Return the authoritative OCI JavaScript SDK dossier for one client_fqn and camelCase operation. "
      + "Includes HTTP-derived mutation classification, request fields and enums, nested model schemas, "
      + "pagination, constraints, and an example for run_javascript."
    ),
    inputSchema: {
      client_fqn: z.string().describe(
        "Fully qualified JavaScript SDK client path, for example 'oci.core.ComputeClient'."
      ),
      operation: z.string().describe(
        "JavaScript SDK method name only, for example 'listInstances'."
      ),
      region: z.string().optional().describe(
        "Optional OCI region to include in the generated run_javascript example."
      )
    },
    annotations: {
      openWorldHint: false,
      readOnlyHint: true
    }
  },
  async args => {
    return jsonToolResult(await limitToolCall(async () => {
      try {
        return getOciOperationCatalog().describe(
          args.client_fqn,
          args.operation,
          args.region
        ) as JsonObject;
      } catch (error) {
        return {
          client_fqn: args.client_fqn,
          operation: args.operation,
          error: error instanceof Error ? error.message : String(error)
        };
      }
    }));
  }
);

await server.connect(new StdioServerTransport());

function jsonToolResult(result: JsonObject): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
    structuredContent: result
  };
}

async function limitToolCall<T>(callback: () => Promise<T>): Promise<T> {
  await acquireToolCall();
  try {
    return await callback();
  } finally {
    activeToolCalls -= 1;
    queuedToolCalls.shift()?.();
  }
}

function acquireToolCall(): Promise<void> {
  if (activeToolCalls < MAX_CONCURRENT_TOOL_CALLS) {
    activeToolCalls += 1;
    return Promise.resolve();
  }
  if (queuedToolCalls.length >= MAX_QUEUED_TOOL_CALLS) {
    throw new Error(`too many queued tool calls (${MAX_QUEUED_TOOL_CALLS})`);
  }
  return new Promise(resolve => {
    queuedToolCalls.push(() => {
      activeToolCalls += 1;
      resolve();
    });
  });
}

function positiveIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) {
    return fallback;
  }
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}
