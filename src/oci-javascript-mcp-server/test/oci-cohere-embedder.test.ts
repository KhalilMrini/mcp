/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  COHERE_EMBED_DIMENSIONS,
  COHERE_EMBED_MODEL,
  OciCohereEmbedder,
  SEARCH_DOCUMENT_INPUT_TYPE,
  SEARCH_QUERY_INPUT_TYPE
} from "../src/oci-cohere-embedder.ts";

test("Cohere embedder uses matching document and query vector spaces", async () => {
  const requests: any[] = [];
  const client = {
    async embedText(request: any) {
      requests.push(request);
      return {
        embedTextResult: {
          embeddings: request.embedTextDetails.inputs.map(() => (
            Array(COHERE_EMBED_DIMENSIONS).fill(0.25)
          ))
        }
      };
    }
  };
  const embedder = new OciCohereEmbedder({
    region: "us-chicago-1",
    compartmentId: "ocid1.compartment.oc1..example",
    batchSize: 1,
    clientFactory: () => client
  });

  const documents = await embedder.embedDocuments(["first", "second"]);
  const queries = await embedder.embedQueries(["query"]);

  assert.equal(documents.length, 2);
  assert.equal(queries[0].length, COHERE_EMBED_DIMENSIONS);
  assert.equal(requests[0].embedTextDetails.inputType, SEARCH_DOCUMENT_INPUT_TYPE);
  assert.equal(requests[1].embedTextDetails.inputType, SEARCH_DOCUMENT_INPUT_TYPE);
  assert.equal(requests[2].embedTextDetails.inputType, SEARCH_QUERY_INPUT_TYPE);
  for (const request of requests) {
    assert.equal(request.embedTextDetails.servingMode.modelId, COHERE_EMBED_MODEL);
    assert.equal(request.embedTextDetails.servingMode.servingType, "ON_DEMAND");
    assert.deepEqual(request.embedTextDetails.embeddingTypes, ["float"]);
    assert.equal(request.embedTextDetails.outputDimensions, COHERE_EMBED_DIMENSIONS);
    assert.equal(request.embedTextDetails.truncate, "END");
  }
});

test("Cohere embedder rejects vectors from a different dimensional space", async () => {
  const embedder = new OciCohereEmbedder({
    region: "us-chicago-1",
    compartmentId: "ocid1.compartment.oc1..example",
    clientFactory: () => ({
      async embedText() {
        return { embedTextResult: { embeddings: [[0.1, 0.2]] } };
      }
    })
  });

  await assert.rejects(
    () => embedder.embedQueries(["query"]),
    /Expected 1536 Cohere embedding dimensions, received 2/
  );
});

test("Cohere embedder rebuilds the client once after an authentication failure", async () => {
  let factoryCalls = 0;
  let firstClientClosed = false;
  const embedder = new OciCohereEmbedder({
    region: "us-chicago-1",
    compartmentId: "ocid1.compartment.oc1..example",
    clientFactory: () => {
      factoryCalls += 1;
      if (factoryCalls === 1) {
        return {
          async embedText() {
            throw { statusCode: 401 };
          },
          close() {
            firstClientClosed = true;
          }
        };
      }
      return {
        async embedText() {
          return {
            embedTextResult: {
              embeddings: [Array(COHERE_EMBED_DIMENSIONS).fill(0.5)]
            }
          };
        }
      };
    }
  });

  const vectors = await embedder.embedQueries(["query"]);

  assert.equal(vectors.length, 1);
  assert.equal(factoryCalls, 2);
  assert.equal(firstClientClosed, true);
});

test("Cohere embedder rejects missing vectors", async () => {
  const embedder = new OciCohereEmbedder({
    region: "us-chicago-1",
    compartmentId: "ocid1.compartment.oc1..example",
    clientFactory: () => ({
      async embedText() {
        return { embedTextResult: { embeddings: [] } };
      }
    })
  });

  await assert.rejects(
    () => embedder.embedDocuments(["document"]),
    /Expected 1 Cohere embeddings, received 0/
  );
});

test("Cohere embedder fails closed on a configured model mismatch", () => {
  const previous = process.env.OCI_FIND_OPERATIONS_EMBED_MODEL;
  process.env.OCI_FIND_OPERATIONS_EMBED_MODEL = "different-model";
  try {
    assert.throws(
      () => new OciCohereEmbedder({
        region: "us-chicago-1",
        compartmentId: "ocid1.compartment.oc1..example",
        clientFactory: () => ({ async embedText() { return {}; } })
      }),
      /requires cohere\.embed-v4\.0/
    );
  } finally {
    if (previous === undefined) {
      delete process.env.OCI_FIND_OPERATIONS_EMBED_MODEL;
    } else {
      process.env.OCI_FIND_OPERATIONS_EMBED_MODEL = previous;
    }
  }
});

test("Cohere embedder requires an embedding region", () => {
  const names = [
    "OCI_FIND_OPERATIONS_REGION",
    "REMOTE_AGENT_OCI_REGION",
    "OCI_REGION"
  ];
  const previous = new Map(names.map(name => [name, process.env[name]]));
  for (const name of names) {
    delete process.env[name];
  }
  try {
    assert.throws(
      () => new OciCohereEmbedder({
        compartmentId: "ocid1.compartment.oc1..example",
        clientFactory: () => ({ async embedText() { return {}; } })
      }),
      /embedding region is not configured/
    );
  } finally {
    for (const name of names) {
      const value = previous.get(name);
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
});
