/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  CATALOG_SCHEMA_VERSION,
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  OciOperationCatalog,
  type BuiltCatalogArtifacts
} from "../src/operation-catalog.ts";
import {
  SEARCH_DOCUMENT_INPUT_TYPE,
  SEARCH_QUERY_INPUT_TYPE,
  type OciOperationEmbedder
} from "../src/oci-cohere-embedder.ts";

type RegressionCase = { query: string; expected: string; max_rank?: number };

const fixturesDirectory = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const regressionCases = JSON.parse(readFileSync(
  join(fixturesDirectory, "operation-query-regressions.json"),
  "utf8"
)) as RegressionCase[];
const queryEmbeddingBuffer = readFileSync(join(
  fixturesDirectory,
  "operation-query-regressions.f32"
));
const queryEmbeddings = new Float32Array(
  queryEmbeddingBuffer.buffer,
  queryEmbeddingBuffer.byteOffset,
  queryEmbeddingBuffer.byteLength / Float32Array.BYTES_PER_ELEMENT
);

const fixtureEmbedder: OciOperationEmbedder = {
  model: EMBEDDING_MODEL,
  dimensions: EMBEDDING_DIMENSIONS,
  async embedDocuments() {
    throw new Error("document embedding is not expected in offline tests");
  },
  async embedQueries(texts) {
    return texts.map(query => {
      const index = regressionCases.findIndex(item => item.query === query);
      if (index === -1) {
        throw new Error(`Missing Cohere query fixture for '${query}'`);
      }
      const start = index * EMBEDDING_DIMENSIONS;
      return queryEmbeddings.slice(start, start + EMBEDDING_DIMENSIONS);
    });
  }
};

const catalog = new OciOperationCatalog(undefined, fixtureEmbedder);

test("catalog loads stored Cohere embeddings for the pinned JavaScript SDK", async () => {
  const result = await catalog.find("list compute instances in a compartment");

  assert.ok(result.retrieval.catalog_size > 7_000);
  assert.match(result.retrieval.sdk_version, /^2\./);
  assert.equal(result.retrieval.backend, "oci_cohere_embeddings");
  assert.equal(result.retrieval.strategy, "cosine_similarity_with_lexical_tiebreaker");
  assert.equal(result.retrieval.embedding_model, EMBEDDING_MODEL);
  assert.equal(result.retrieval.embedding_dimensions, EMBEDDING_DIMENSIONS);
  assert.equal(result.retrieval.embeddings_stored_locally, true);
  assert.equal(result.retrieval.query_embedding_remote, true);
  assert.equal(result.retrieval.document_input_type, SEARCH_DOCUMENT_INPUT_TYPE);
  assert.equal(result.retrieval.query_input_type, SEARCH_QUERY_INPUT_TYPE);
  assert.equal(result.retrieval.top_k_requested, 20);
  assert.equal(result.candidate_count, 20);
});

test("Cohere embeddings rank representative Console Agent operations within their expected cutoff", async () => {
  for (const { query, expected, max_rank = 1 } of regressionCases) {
    const result = await catalog.find(query);
    const rank = result.candidates.findIndex(candidate => (
      candidate.javascript_api_path === expected
    )) + 1;
    assert.ok(rank > 0 && rank <= max_rank, `${query}: expected rank <= ${max_rank}, received ${rank}`);
  }
});

test("find result uses JavaScript paths and compact request guidance", async () => {
  const candidate = (await catalog.find("list compute instances in a compartment")).candidates[0];

  assert.equal(candidate.client_fqn, "oci.core.ComputeClient");
  assert.equal(candidate.operation, "listInstances");
  assert.equal(candidate.operation_kind, "read_only");
  assert.deepEqual(candidate.required_params, ["compartmentId"]);
  assert.deepEqual(candidate.operation_guide.pagination, {
    next_page_field: "opcNextPage",
    request_page_field: "page"
  });
});

test("describe returns a complete read-only JavaScript operation dossier", () => {
  const dossier = catalog.describe(
    "oci.core.ComputeClient",
    "listInstances",
    "us-phoenix-1"
  ) as any;

  assert.equal(dossier.javascript_api_path, "oci.core.ComputeClient.listInstances");
  assert.equal(dossier.operation_kind, "read_only");
  assert.equal(dossier.http.method, "GET");
  assert.equal(dossier.http.path, "/instances");
  assert.deepEqual(dossier.required_top_level_param_names, ["compartmentId"]);
  assert.deepEqual(dossier.pagination, {
    next_page_field: "opcNextPage",
    request_page_field: "page"
  });
  const sortBy = dossier.top_level_params.find((field: any) => field.name === "sortBy");
  assert.deepEqual(sortBy.allowed_values, ["TIMECREATED", "DISPLAYNAME"]);
  assert.match(dossier.example_run_javascript, /await client\.listInstances/);
});

test("describe leaves POST mutation classification to agent reasoning", () => {
  const dossier = catalog.describe("oci.core.VirtualNetworkClient", "createVcn") as any;

  assert.equal(dossier.operation_kind, "requires_reasoning");
  assert.equal(dossier.http.method, "POST");
  assert.equal(dossier.http.path, "/vcns");
  assert.deepEqual(dossier.required_top_level_param_names, ["createVcnDetails"]);
  assert.deepEqual(dossier.minimal_request, {
    createVcnDetails: { compartmentId: "<compartmentId>" }
  });
  assert.ok(dossier.model_schemas.some((model: any) => model.name === "CreateVcnDetails"));
  assert.match(dossier.javascript_invocation_notes.join(" "), /Reason from the operation summary/);
});

test("catalog rejects corrupt embedding metadata", () => {
  const artifacts: BuiltCatalogArtifacts = {
    manifest: {
      schema_version: CATALOG_SCHEMA_VERSION,
      sdk_version: "2.132.0",
      embedding_model: EMBEDDING_MODEL,
      embedding_dimensions: EMBEDDING_DIMENSIONS,
      embedding_format: "float32_le",
      embedding_file: "operation-embeddings.f32",
      document_input_type: SEARCH_DOCUMENT_INPUT_TYPE,
      query_input_type: SEARCH_QUERY_INPUT_TYPE,
      operation_count: 1,
      operations: []
    },
    embeddings: new Float32Array()
  };
  assert.throws(
    () => new OciOperationCatalog(artifacts, fixtureEmbedder),
    /operation count does not match/
  );
});

test("catalog handles invalid and empty lookups", async () => {
  assert.equal((await catalog.find("  ")).error, "query must be non-empty");
  assert.throws(
    () => catalog.describe("oci.core.ComputeClient", "list_instances"),
    /Unknown OCI JavaScript SDK operation/
  );
  assert.throws(
    () => catalog.describe("oci.core.ComputeClient;drop", "listInstances"),
    /Invalid OCI JavaScript client_fqn/
  );
});
