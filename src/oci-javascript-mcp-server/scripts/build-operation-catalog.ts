#!/usr/bin/env -S node --experimental-strip-types
/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCatalogArtifacts } from "../src/operation-catalog-builder.ts";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const catalogDirectory = join(packageRoot, "catalog");
const { manifest, embeddings } = await buildCatalogArtifacts();

mkdirSync(catalogDirectory, { recursive: true });
writeFileSync(join(catalogDirectory, "operations.json"), `${JSON.stringify(manifest)}\n`);
writeFileSync(
  join(catalogDirectory, manifest.embedding_file),
  Buffer.from(embeddings.buffer, embeddings.byteOffset, embeddings.byteLength)
);

process.stdout.write(
  `Wrote ${manifest.operation_count} OCI operations and ${embeddings.byteLength} embedding bytes.\n`
);
