# OCI JavaScript MCP Server

`oci-javascript-mcp-server` lets an MCP client run agent-authored JavaScript that calls OCI through a trusted host bridge.

Sandboxed JavaScript runs inside a V8 isolate with no OCI credentials, no inherited environment, no Node built-ins, no filesystem access, and no network API. OCI calls are made through a narrow host RPC binding to the trusted server process, which loads the Oracle `oci-sdk` package and host OCI config.

## Architecture

```mermaid
flowchart LR
  client["MCP client / model"]
  server["oci-javascript-mcp-server"]

  subgraph sandbox["Untrusted V8 isolate"]
    js["Agent-authored JavaScript"]
    proxy["Injected oci proxy"]
    manifest["Reflection manifest"]
  end

  subgraph host["Trusted host process"]
    rpc["Host RPC validator"]
    sdk["OCI SDK clients"]
    auth["OCI config / session auth"]
  end

  oci["OCI APIs"]

  client -->|"run_javascript(code)"| server
  server -->|"fresh isolate + manifest"| js
  js --> proxy
  proxy -->|"invoke { service, client, operation, request }"| rpc
  rpc -->|"validated call"| sdk
  auth --> sdk
  sdk -->|"signed HTTPS request"| oci
  oci --> sdk
  sdk -->|"sanitized JSON response"| rpc
  rpc --> proxy
  js -->|"final expression result"| server
  server --> client

  manifest -. "services, clients, operations only" .-> proxy
```

Conceptually, the model writes ordinary JavaScript, but that JavaScript runs in
a locked-down V8 isolate that cannot see files, environment variables, network
APIs, credentials, or the real OCI SDK. The key breakthrough is the narrow RPC
bridge: sandbox code can only send structured OCI operation requests to the
trusted host process, and the host validates, signs, executes, sanitizes, and
returns JSON results without ever handing credentials into the sandbox.

## Install

For local development from this package directory:

```bash
npm install
npm start
```

After the package is published, install it as a command:

```bash
npm install -g oci-javascript-mcp-server
oci-javascript-mcp-server
```

This implementation requires Node 26 or newer. The server implementation uses Node's built-in TypeScript stripping, and `isolated-vm` requires Node to run with `--no-node-snapshot`. Installing `isolated-vm` uses a native package install step; environments that require explicit npm script approval must allow that install script or provide the native build toolchain it needs.

## Invoke

The server speaks MCP over stdio using the official MCP TypeScript SDK. For
manual local development, run it from this directory:

```bash
node --no-node-snapshot --experimental-strip-types src/server.ts
```

For an MCP client, prefer invoking `node` directly instead of `npm start` so
npm's lifecycle output does not interfere with stdio JSON-RPC messages.

Local checkout:

```json
{
  "mcpServers": {
    "oci-javascript-mcp-server": {
      "type": "stdio",
      "command": "node",
      "args": [
        "--no-node-snapshot",
        "--experimental-strip-types",
        "<absolute path to this repo>/src/oci-javascript-mcp-server/src/server.ts"
      ],
      "env": {
        "OCI_CONFIG_PROFILE": "<profile_name>",
        "OCI_FIND_OPERATIONS_REGION": "<generative_ai_region>",
        "OCI_FIND_OPERATIONS_EMBED_COMPARTMENT_ID": "<compartment_ocid>"
      }
    }
  }
}
```

Globally installed package:

```json
{
  "mcpServers": {
    "oci-javascript-mcp-server": {
      "type": "stdio",
      "command": "oci-javascript-mcp-server",
      "env": {
        "OCI_CONFIG_PROFILE": "<profile_name>"
      }
    }
  }
}
```

The server reads OCI credentials from the host process using the standard OCI
config file. Set `OCI_CONFIG_FILE` or `OCI_CONFIG_PROFILE` in the client
environment when you need a non-default config path or profile.

Sandbox execution is bounded and configurable. The defaults allow broad
read-only inventory while retaining finite resource limits:

| Variable | Default | Purpose |
|---|---:|---|
| `OCI_JAVASCRIPT_MAX_HOST_RPC_CALLS` | `5000` | OCI calls allowed in one script |
| `OCI_JAVASCRIPT_MAX_HOST_RPC_IN_FLIGHT` | `4` | Active OCI calls; excess calls wait in a bounded queue |
| `OCI_JAVASCRIPT_MAX_HOST_RPC_QUEUED` | `10000` | Maximum queued OCI calls |
| `OCI_JAVASCRIPT_DEFAULT_TIMEOUT_SECONDS` | `180` | Default script wall-clock deadline |
| `OCI_JAVASCRIPT_MAX_TIMEOUT_SECONDS` | `600` | Maximum accepted script deadline |
| `OCI_JAVASCRIPT_MAX_RETRY_ATTEMPTS` | `3` | Maximum OCI SDK attempts for retryable errors |
| `OCI_JAVASCRIPT_MAX_RETRY_DELAY_SECONDS` | `4` | Maximum jittered retry delay |

The host applies the OCI SDK default retry configuration and automatically
retries home-region errors once in the tenancy home region when it can discover
that region.

## Validate

```bash
npm test
npm run test:coverage
npm run check
npm run packcheck
```

The coverage command enforces at least 90% line coverage for loaded server
modules.

## Tools

### `run_javascript`

Primary tool for OCI tasks. The agent writes one complete JavaScript script and
uses the injected `oci` binding. The script's final expression is returned as
structured `result`. `console.log` is available for incidental debugging. Scripts that only log or
perform side effects can end with a statement whose value is `undefined`; their
structured `result` will be `null`.

Treat this like normal code execution: write and run straightforward JavaScript
first. Use `find_oci_operations` when the natural-language task does not map
cleanly to a known JavaScript SDK operation, `describe_oci_operation` when the
request or model contract needs detail, and `discover_oci` for exact reflective
inspection.

The binding also provides:

- `oci.paginate(client, "operationName", request, options)` or `oci.paginate(client, client.operationName, request, options)` for bounded page-token traversal. It normalizes page sizes below 100 unless `preserveLimit: true` is set and returns `{ items, pages, complete, nextPage, error }`.
- `oci.batch(items, worker, { concurrency })` for settled, bounded parallel work. It returns `{ results, succeeded, failed, complete }`; each entry in `results` is `{ ok: true, value }` or `{ ok: false, error }`.
- `oci.runtime()` for call-budget and queue telemetry.
- `oci.sleep(milliseconds)` and global `sleep(milliseconds)` for bounded delays.

OCI request and nested model values should be plain JavaScript objects. For
compatibility with generated code, `new oci.<service>.models.<Model>(fields)`
also produces the equivalent plain object. Broad scans should use `oci.batch`
so inaccessible scopes are returned as individual failures instead of aborting
the entire script.

```js
const config = await oci.config();
const response = await oci.identity.IdentityClient.listRegionSubscriptions({
  tenancyId: config.tenancyId,
  limit: 50
});

response.items.map(region => region.regionName);
```

Client construction works too:

```js
const compute = new oci.core.ComputeClient();
const instances = await compute.listInstances({
  compartmentId,
  limit: 50
});
instances.items.map(instance => ({
  name: instance.displayName,
  shape: instance.shape,
  state: instance.lifecycleState
}));
```

For multi-page list operations, use the OCI SDK request and response fields
directly: pass `limit`, then pass `response.opcNextPage` as `page` on the next
request.

```js
const compute = new oci.core.ComputeClient();
const instances = [];
let page;

do {
  const request = { compartmentId, limit: 100, ...(page ? { page } : {}) };
  const response = await compute.listInstances(request);
  instances.push(...response.items);
  page = response.opcNextPage;
} while (page);

instances.map(instance => instance.displayName);
```

Pass `region` as a client initialization option when a script needs to work
across multiple OCI regions. Region selection is per client instance and does
not mutate the configured default region:

```js
const iadCompute = new oci.core.ComputeClient({ region: "us-ashburn-1" });
const phxCompute = oci.client("core", "ComputeClient", { region: "us-phoenix-1" });

const [iadInstances, phxInstances] = await Promise.all([
  iadCompute.listInstances({ compartmentId, limit: 50 }),
  phxCompute.listInstances({ compartmentId, limit: 50 })
]);

({
  "us-ashburn-1": iadInstances.items.length,
  "us-phoenix-1": phxInstances.items.length
});
```

The injected OCI surface is reflective. Normal JavaScript introspection works
for the shallow SDK shape:

```js
Object.keys(oci);                         // services plus client/config
Object.keys(oci.core);                    // clients
Object.keys(oci.core.ComputeClient());    // operations
"listInstances" in oci.core.ComputeClient();
```

Reflection is generated from the host's installed `oci-sdk` package and passed
to the sandbox as plain metadata. The real SDK, credentials, signer, and network
stack stay in the trusted host process. Only OCI API operations with SDK request
types are callable through the bridge; local SDK helper methods are not exposed.

### `find_oci_operations`

Searches a versioned operation catalog and embedding matrix stored in the npm
package. The catalog contains only operations invocable through the JavaScript
host bridge. Results use JavaScript paths and camelCase names, for example
`oci.core.ComputeClient.listInstances`.

Document and query vectors are produced by OCI Generative AI using
`cohere.embed-v4.0` with 1,536 float dimensions. Catalog documents use
`SEARCH_DOCUMENT`; live queries use `SEARCH_QUERY`. The document vectors are
generated ahead of time and committed as `catalog/operation-embeddings.f32`, so
lookup performs cosine similarity locally and does not require a hosted vector
database. Each live search does make one OCI Generative AI embedding request
for its query.

The embedding request uses `OCI_FIND_OPERATIONS_REGION` and
`OCI_FIND_OPERATIONS_EMBED_COMPARTMENT_ID`. It also accepts the existing
`REMOTE_AGENT_OCI_REGION` and compartment variables; when no compartment is
set, the authenticated tenancy OCID is used. Authentication comes from
`OCI_CONFIG_FILE` and `OCI_CONFIG_PROFILE` just like OCI operation execution.

The catalog records its exact `oci-sdk` version. Startup rejects a version
mismatch rather than silently rebuilding against different SDK metadata. After
updating the pinned SDK version, regenerate and commit both catalog files:

```bash
npm run catalog:build
npm run catalog:build-query-fixtures
```

Input:

```json
{
  "query": "list compute instances in a compartment",
  "top_k": 5
}
```

### `describe_oci_operation`

Returns the complete JavaScript SDK dossier for one selected operation,
including top-level request fields, enums, nested model schemas, HTTP method and
path, pagination fields, mutation classification, a minimal request, and an
executable `run_javascript` example.

```json
{
  "client_fqn": "oci.core.ComputeClient",
  "operation": "listInstances",
  "region": "us-phoenix-1"
}
```

`client_fqn` keeps the established resolver field name for agent compatibility,
but its value is a JavaScript SDK path. Python snake_case operations are not
accepted.

### `discover_oci`

Fallback SDK introspection. Do not call this by default. Use it after a JavaScript attempt fails or when the agent genuinely needs to inspect available services, client names, operation names, or request/model fields.

## Security Model

The server process is trusted and owns OCI credentials. The sandboxed V8 isolate is untrusted and receives only `console`, `stdin`, and the generated OCI binding. It cannot import Node modules and has no direct network or filesystem capability.

This is still a single-process sandbox. For production hardening against V8 or native-addon failures, run the server with an outer container or microVM boundary and a conservative network policy.
