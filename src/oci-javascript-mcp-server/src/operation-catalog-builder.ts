/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import {
  CATALOG_SCHEMA_VERSION,
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  blockBody,
  blockBodyAt,
  cleanJsDoc,
  escapeRegExp,
  firstParagraph,
  kebabCase,
  leadingJsDoc,
  parseInterfaceFile,
  pascalCase,
  readOptional,
  sdkServicePackageRoot,
  sdkVersion,
  type BuiltCatalogArtifacts,
  type HttpMetadata,
  type OciOperationField,
  type ResponseShape,
  type StoredOperation
} from "./operation-catalog.ts";
import {
  OciCohereEmbedder,
  SEARCH_DOCUMENT_INPUT_TYPE,
  SEARCH_QUERY_INPUT_TYPE,
  type OciOperationEmbedder
} from "./oci-cohere-embedder.ts";

const require = createRequire(import.meta.url);

export async function buildCatalogArtifacts(
  embedder: OciOperationEmbedder = new OciCohereEmbedder()
): Promise<BuiltCatalogArtifacts> {
  if (embedder.model !== EMBEDDING_MODEL || embedder.dimensions !== EMBEDDING_DIMENSIONS) {
    throw new Error("OCI operation document embedder does not match the catalog vector space");
  }
  const sdk = require("oci-sdk") as Record<string, any>;
  const documents = buildDocuments(sdk).map(document => {
    const packageRoot = sdkServicePackageRoot(document.service);
    const requestFields = packageRoot
      ? parseInterfaceFile(
        join(packageRoot, "lib", "request", `${kebabCase(document.request_type)}.d.ts`),
        document.request_type
      ) ?? []
      : [];
    return {
      ...document,
      search_text: operationSearchText(document, requestFields)
    };
  });
  const vectors = await embedder.embedDocuments(documents.map(document => document.search_text));
  if (vectors.length !== documents.length) {
    throw new Error(`Expected ${documents.length} document embeddings, received ${vectors.length}`);
  }
  const embeddings = new Float32Array(documents.length * EMBEDDING_DIMENSIONS);
  for (let index = 0; index < documents.length; index += 1) {
    embeddings.set(vectors[index], index * EMBEDDING_DIMENSIONS);
  }
  return {
    manifest: {
      schema_version: CATALOG_SCHEMA_VERSION,
      sdk_version: sdkVersion(),
      embedding_model: EMBEDDING_MODEL,
      embedding_dimensions: EMBEDDING_DIMENSIONS,
      embedding_format: "float32_le",
      embedding_file: "operation-embeddings.f32",
      document_input_type: SEARCH_DOCUMENT_INPUT_TYPE,
      query_input_type: SEARCH_QUERY_INPUT_TYPE,
      operation_count: documents.length,
      operations: documents
    },
    embeddings
  };
}

function buildDocuments(sdk: Record<string, any>): StoredOperation[] {
  const documents: StoredOperation[] = [];
  for (const service of serviceNames(sdk)) {
    const packageRoot = sdkServicePackageRoot(service);
    if (!packageRoot) {
      continue;
    }
    const serviceModule = sdk[service];
    const clientDeclaration = readOptional(join(packageRoot, "lib", "client.d.ts"));
    const clientSource = readOptional(join(packageRoot, "lib", "client.js"));
    if (!clientDeclaration || !clientSource) {
      continue;
    }
    const serviceSummary = packageSummary(packageRoot);
    for (const clientName of clientNames(serviceModule)) {
      const ClientClass = serviceModule[clientName];
      const declarationBody = blockBody(
        clientDeclaration,
        new RegExp(`export\\s+declare\\s+class\\s+${escapeRegExp(clientName)}\\b[^\\{]*\\{`, "m")
      );
      const sourceBody = blockBody(
        clientSource,
        new RegExp(`class\\s+${escapeRegExp(clientName)}\\b[^\\{]*\\{`, "m")
      );
      if (!declarationBody || !sourceBody) {
        continue;
      }
      const operations = operationNames(packageRoot, ClientClass);
      const summaries = operationSummaries(declarationBody, operations);
      const metadata = operationMetadata(sourceBody, operations);
      for (const operation of operations) {
        const clientFqn = `oci.${service}.${clientName}`;
        const details = metadata.get(operation) ?? { http: {}, responseShape: {} };
        documents.push({
          service,
          service_summary: serviceSummary,
          client_name: clientName,
          client_fqn: clientFqn,
          operation,
          javascript_api_path: `${clientFqn}.${operation}`,
          summary: summaries.get(operation) ?? "",
          request_type: `${pascalCase(operation)}Request`,
          http: details.http,
          response_shape: details.responseShape,
          search_text: ""
        });
      }
    }
  }
  return documents.sort((left, right) => left.javascript_api_path.localeCompare(right.javascript_api_path));
}

function serviceNames(sdk: Record<string, any>): string[] {
  return Object.keys(sdk)
    .filter(name => sdk[name] && typeof sdk[name] === "object")
    .sort();
}

function clientNames(serviceModule: Record<string, any>): string[] {
  return Object.keys(serviceModule)
    .filter(name => name.endsWith("Client") && typeof serviceModule[name] === "function")
    .sort();
}

function operationNames(packageRoot: string, ClientClass: any): string[] {
  return Reflect.ownKeys(ClientClass.prototype)
    .filter(name => typeof name === "string")
    .filter(name => name !== "constructor" && !name.startsWith("_"))
    .filter(name => typeof ClientClass.prototype[name] === "function")
    .filter(name => existsSync(join(
      packageRoot,
      "lib",
      "request",
      `${kebabCase(`${pascalCase(name)}Request`)}.d.ts`
    )))
    .sort() as string[];
}

function packageSummary(packageRoot: string): string {
  const source = readOptional(join(packageRoot, "index.d.ts"));
  if (!source) {
    return "";
  }
  const summary = firstParagraph(cleanJsDoc(leadingJsDoc(source, source.indexOf("import "))));
  const metadataStart = summary.indexOf("OpenAPI spec version:");
  return (metadataStart === -1 ? summary : summary.slice(0, metadataStart)).trim();
}

function operationSummaries(source: string, operations: string[]): Map<string, string> {
  const allowed = new Set(operations);
  const summaries = new Map<string, string>();
  const methodPattern = /(?:^|\n)\s{4}([A-Za-z][A-Za-z0-9_]*)\s*\(/gm;
  let match: RegExpExecArray | null;
  while ((match = methodPattern.exec(source)) !== null) {
    const operation = match[1];
    if (allowed.has(operation) && !summaries.has(operation)) {
      summaries.set(operation, firstParagraph(cleanJsDoc(leadingJsDoc(source, match.index))));
    }
  }
  return summaries;
}

function operationMetadata(
  source: string,
  operations: string[]
): Map<string, { http: HttpMetadata; responseShape: ResponseShape }> {
  const allowed = new Set(operations);
  const result = new Map<string, { http: HttpMetadata; responseShape: ResponseShape }>();
  const methodPattern = /(?:^|\n)\s{4}([A-Za-z][A-Za-z0-9_]*)\s*\([^)]*\)\s*\{/gm;
  let match: RegExpExecArray | null;
  while ((match = methodPattern.exec(source)) !== null) {
    const operation = match[1];
    if (!allowed.has(operation)) {
      continue;
    }
    const openingBrace = source.indexOf("{", match.index);
    const body = blockBodyAt(source, openingBrace);
    result.set(operation, {
      http: httpMetadata(body),
      responseShape: responseShapeMetadata(body)
    });
  }
  return result;
}

function httpMetadata(operationSource: string): HttpMetadata {
  const method = /method:\s*"([A-Z]+)"/.exec(operationSource)?.[1];
  const path = /path:\s*"([^"]+)"/.exec(operationSource)?.[1];
  const apiReferenceUrl = /apiReferenceLink\s*=\s*"([^"]+)"/.exec(operationSource)?.[1];
  return {
    ...(method ? { method } : {}),
    ...(path ? { path } : {}),
    ...(apiReferenceUrl ? { api_reference_url: apiReferenceUrl } : {})
  };
}

function responseShapeMetadata(operationSource: string): ResponseShape {
  const bodyKey = /bodyKey:\s*"([^"]+)"/.exec(operationSource)?.[1];
  const bodyModel = /bodyModel:\s*model\.([A-Za-z][A-Za-z0-9_]*)/.exec(operationSource)?.[1];
  const nextPage = operationSource.includes("opc-next-page");
  const requestId = operationSource.includes("opc-request-id");
  return {
    ...(bodyKey ? { body_key: bodyKey } : {}),
    ...(bodyModel ? { body_model: bodyModel } : {}),
    ...(nextPage ? {
      pagination: { next_page_field: "opcNextPage", request_page_field: "page" }
    } : {}),
    ...(requestId ? { request_id_field: "opcRequestId" } : {})
  };
}

function operationSearchText(document: StoredOperation, fields: OciOperationField[]): string {
  const operationWords = identifierWords(document.operation);
  const clientWords = identifierWords(document.client_name.replace(/Client$/, ""));
  const required = fields.filter(field => field.required).map(field => field.name);
  const optional = fields.filter(field => !field.required).map(field => field.name);
  const method = document.http.method;
  const operationKind = method && ["GET", "HEAD", "OPTIONS"].includes(method)
    ? "read_only"
    : method === "POST" || !method
      ? "requires_reasoning"
      : "mutating";
  const parts = [
    `Use when the task or subtask asks to: ${document.summary}`,
    `Client: ${document.client_name}`,
    `Client words: ${clientWords}`,
    `Operation: ${document.operation}`,
    `Operation words: ${operationWords}`,
    `Action: ${operationWords.split(" ")[0] ?? ""}`,
    `Operation kind: ${operationKind}`,
    `Pagination: ${document.response_shape.pagination ? "paginated" : "non_paginated"}`,
    `Service: ${document.service}`,
    `JavaScript API path: ${document.javascript_api_path}`,
    `run_javascript target: service=${document.service}, client=${document.client_name}, operation=${document.operation}`
  ];
  if (required.length > 0) {
    parts.push(`Required params: ${required.join(", ")}`);
  }
  if (optional.length > 0) {
    parts.push(`Optional params: ${optional.join(", ")}`);
  }
  const modelNames = [...new Set(fields.flatMap(field => field.model_refs))];
  if (modelNames.length > 0) {
    parts.push(`Request models: ${modelNames.join(", ")}`);
  }
  parts.push(`Signature: (request: ${document.request_type})`);
  if (document.service_summary) {
    parts.push(`Service summary: ${document.service_summary}`);
  }
  return parts.join("\n");
}

function identifierWords(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .toLowerCase()
    .trim();
}
