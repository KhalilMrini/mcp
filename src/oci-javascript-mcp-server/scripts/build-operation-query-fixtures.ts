#!/usr/bin/env -S node --experimental-strip-types
/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { OciCohereEmbedder } from "../src/oci-cohere-embedder.ts";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixturesDirectory = join(packageRoot, "test", "fixtures");
const cases = JSON.parse(readFileSync(
  join(fixturesDirectory, "operation-query-regressions.json"),
  "utf8"
)) as Array<{ query: string }>;

const embedder = new OciCohereEmbedder();
const vectors = await embedder.embedQueries(cases.map(item => item.query));
const flattened = new Float32Array(vectors.length * embedder.dimensions);
for (let index = 0; index < vectors.length; index += 1) {
  flattened.set(vectors[index], index * embedder.dimensions);
}
writeFileSync(
  join(fixturesDirectory, "operation-query-regressions.f32"),
  Buffer.from(flattened.buffer, flattened.byteOffset, flattened.byteLength)
);
process.stdout.write(`Wrote ${vectors.length} Cohere Embed v4 query fixtures.\n`);
