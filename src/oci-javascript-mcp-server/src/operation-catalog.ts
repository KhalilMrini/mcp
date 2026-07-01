/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  COHERE_EMBED_DIMENSIONS,
  COHERE_EMBED_MODEL,
  OciCohereEmbedder,
  SEARCH_DOCUMENT_INPUT_TYPE,
  SEARCH_QUERY_INPUT_TYPE,
  type OciOperationEmbedder
} from "./oci-cohere-embedder.ts";

const require = createRequire(import.meta.url);

export const CATALOG_SCHEMA_VERSION = 2;
export const EMBEDDING_DIMENSIONS = COHERE_EMBED_DIMENSIONS;
export const EMBEDDING_MODEL = COHERE_EMBED_MODEL;

const DEFAULT_RESULT_COUNT = 20;
const MAX_MODEL_DEPTH = 3;
const READ_ONLY_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export type OciOperationField = {
  name: string;
  required: boolean;
  type: string;
  kind: string;
  description: string;
  allowed_values: string[];
  model_refs: string[];
};

export type OciModelSchema = {
  name: string;
  fields: OciOperationField[];
};

export type HttpMetadata = {
  method?: string;
  path?: string;
  api_reference_url?: string;
};

export type ResponseShape = {
  body_key?: string;
  body_model?: string;
  request_id_field?: string;
  pagination?: {
    next_page_field: string;
    request_page_field: string;
  };
};

export type StoredOperation = {
  service: string;
  service_summary: string;
  client_name: string;
  client_fqn: string;
  operation: string;
  javascript_api_path: string;
  summary: string;
  request_type: string;
  http: HttpMetadata;
  response_shape: ResponseShape;
  search_text: string;
};

export type StoredCatalogManifest = {
  schema_version: number;
  sdk_version: string;
  embedding_model: string;
  embedding_dimensions: number;
  embedding_format: "float32_le";
  embedding_file: string;
  document_input_type: typeof SEARCH_DOCUMENT_INPUT_TYPE;
  query_input_type: typeof SEARCH_QUERY_INPUT_TYPE;
  operation_count: number;
  operations: StoredOperation[];
};

type CatalogDocument = StoredOperation & {
  package_root: string;
};

export type OciOperationCandidate = {
  rank: number;
  score: number;
  service: string;
  client_name: string;
  client_fqn: string;
  operation: string;
  javascript_api_path: string;
  summary: string;
  params_signature: string;
  required_params: string[];
  operation_kind: OperationKind;
  operation_guide: {
    required_params: string[];
    optional_params: string[];
    pagination: ResponseShape["pagination"] | null;
  };
};

type OperationKind = "read_only" | "mutating" | "requires_reasoning";

export type OciOperationSearchResult = {
  query: string;
  candidate_count: number;
  candidates: OciOperationCandidate[];
  retrieval: {
    backend: "oci_cohere_embeddings";
    strategy: "cosine_similarity_with_lexical_tiebreaker";
    embedding_model: string;
    embedding_dimensions: number;
    embeddings_stored_locally: true;
    query_embedding_remote: true;
    document_input_type: typeof SEARCH_DOCUMENT_INPUT_TYPE;
    query_input_type: typeof SEARCH_QUERY_INPUT_TYPE;
    catalog_size: number;
    sdk_version: string;
    top_k_requested: number;
  };
  error?: string;
};

export type BuiltCatalogArtifacts = {
  manifest: StoredCatalogManifest;
  embeddings: Float32Array;
};

export class OciOperationCatalog {
  readonly sdkVersion: string;

  private readonly documents: CatalogDocument[];
  private readonly embeddings: Float32Array;
  private readonly embeddingNorms: Float32Array;
  private embedder: OciOperationEmbedder | undefined;
  private readonly byKey = new Map<string, CatalogDocument>();
  private readonly requestFieldsByKey = new Map<string, OciOperationField[]>();

  constructor(
    artifacts: BuiltCatalogArtifacts = loadStoredCatalogArtifacts(),
    embedder?: OciOperationEmbedder
  ) {
    validateStoredCatalog(artifacts);
    if (embedder) {
      validateEmbedder(embedder, artifacts.manifest);
    }
    this.embedder = embedder;
    this.sdkVersion = artifacts.manifest.sdk_version;
    this.embeddings = artifacts.embeddings;
    this.documents = artifacts.manifest.operations.map(operation => {
      const packageRoot = sdkServicePackageRoot(operation.service);
      if (!packageRoot) {
        throw new Error(`Installed OCI SDK package oci-${operation.service} is unavailable`);
      }
      return {
        ...operation,
        package_root: packageRoot
      };
    });
    this.embeddingNorms = documentEmbeddingNorms(
      this.embeddings,
      this.documents.length,
      artifacts.manifest.embedding_dimensions
    );
    for (const document of this.documents) {
      this.byKey.set(documentKey(document.client_fqn, document.operation), document);
    }
  }

  async find(query: string, topK = DEFAULT_RESULT_COUNT): Promise<OciOperationSearchResult> {
    const normalizedQuery = query.trim();
    const capped = Math.max(1, Math.min(DEFAULT_RESULT_COUNT, Math.floor(topK)));
    if (!normalizedQuery) {
      return {
        query,
        candidate_count: 0,
        candidates: [],
        retrieval: this.retrieval(capped),
        error: "query must be non-empty"
      };
    }

    const embedder = this.embedder ?? new OciCohereEmbedder();
    validateEmbedder(embedder, {
      embedding_model: EMBEDDING_MODEL,
      embedding_dimensions: EMBEDDING_DIMENSIONS
    });
    this.embedder = embedder;
    const [queryVector] = await embedder.embedQueries([normalizedQuery]);
    if (!queryVector) {
      throw new Error("Cohere Embed v4 returned no query embedding");
    }
    const queryNorm = vectorNorm(queryVector);
    const queryTokens = tokenSet(normalizedQuery);
    const dimensions = EMBEDDING_DIMENSIONS;
    const ranked = this.documents
      .map((document, index) => ({
        document,
        score: this.score(
          document,
          index,
          queryVector,
          queryNorm,
          queryTokens,
          dimensions
        )
      }))
      .filter(item => item.score > 0)
      .sort((left, right) => (
        right.score - left.score
        || left.document.javascript_api_path.localeCompare(right.document.javascript_api_path)
      ))
      .slice(0, capped);

    const candidates = ranked.map((item, index) => candidatePayload(
      item.document,
      this.requestFields(item.document),
      index + 1,
      item.score
    ));
    return {
      query: normalizedQuery,
      candidate_count: candidates.length,
      candidates,
      retrieval: this.retrieval(capped)
    };
  }

  describe(clientFqn: string, operation: string, region?: string): Record<string, unknown> {
    validateClientFqn(clientFqn);
    validateIdentifier(operation, "operation");
    const document = this.byKey.get(documentKey(clientFqn, operation));
    if (!document) {
      throw new Error(this.unknownOperationMessage(clientFqn, operation));
    }

    const requestFields = this.requestFields(document);
    const models: Record<string, OciModelSchema> = {};
    for (const field of requestFields) {
      for (const modelRef of field.model_refs) {
        discoverModel(document.package_root, modelRef, models, 0);
      }
    }
    const required = requestFields.filter(field => field.required).map(field => field.name);
    const optional = requestFields.filter(field => !field.required).map(field => field.name);
    const minimalRequest = requestExample(requestFields, models);
    const effectiveOperationKind = operationKind(document.http.method, document.operation);

    return {
      service: document.service,
      service_summary: document.service_summary,
      client_name: document.client_name,
      client_fqn: document.client_fqn,
      operation: document.operation,
      javascript_api_path: document.javascript_api_path,
      summary: document.summary,
      params_signature: `(request: ${document.request_type})`,
      params_signature_expanded: requestSignature(requestFields),
      operation_kind: effectiveOperationKind,
      http: document.http,
      pagination: document.response_shape.pagination ?? null,
      response_shape: document.response_shape,
      top_level_param_names: requestFields.map(field => field.name),
      required_top_level_param_names: required,
      optional_top_level_param_names: optional,
      top_level_params: requestFields,
      model_schemas: Object.values(models),
      minimal_request: minimalRequest,
      operation_constraints: operationConstraints(requestFields, document.response_shape),
      javascript_invocation_notes: invocationNotes(document, effectiveOperationKind),
      example_run_javascript: exampleJavaScript(document, minimalRequest, region)
    };
  }

  private requestFields(document: CatalogDocument): OciOperationField[] {
    const key = documentKey(document.client_fqn, document.operation);
    let fields = this.requestFieldsByKey.get(key);
    if (!fields) {
      fields = parseInterfaceFile(
        join(
          document.package_root,
          "lib",
          "request",
          `${kebabCase(document.request_type)}.d.ts`
        ),
        document.request_type
      ) ?? [];
      this.requestFieldsByKey.set(key, fields);
    }
    return fields;
  }

  private retrieval(topK: number): OciOperationSearchResult["retrieval"] {
    return {
      backend: "oci_cohere_embeddings",
      strategy: "cosine_similarity_with_lexical_tiebreaker",
      embedding_model: EMBEDDING_MODEL,
      embedding_dimensions: EMBEDDING_DIMENSIONS,
      embeddings_stored_locally: true,
      query_embedding_remote: true,
      document_input_type: SEARCH_DOCUMENT_INPUT_TYPE,
      query_input_type: SEARCH_QUERY_INPUT_TYPE,
      catalog_size: this.documents.length,
      sdk_version: this.sdkVersion,
      top_k_requested: topK
    };
  }

  private score(
    document: CatalogDocument,
    documentIndex: number,
    queryVector: Float32Array,
    queryNorm: number,
    queryTokens: Set<string>,
    dimensions: number
  ): number {
    const norm = this.embeddingNorms[documentIndex];
    let dotProduct = 0;
    const offset = documentIndex * dimensions;
    for (let dimension = 0; dimension < dimensions; dimension += 1) {
      dotProduct += queryVector[dimension] * this.embeddings[offset + dimension];
    }
    const semanticScore = norm > 0 && queryNorm > 0
      ? dotProduct / (queryNorm * norm)
      : 0;
    return semanticScore + (0.12 * lexicalScore(queryTokens, document));
  }

  private unknownOperationMessage(clientFqn: string, operation: string): string {
    const sameClient = this.documents.filter(document => document.client_fqn === clientFqn);
    if (sameClient.length === 0) {
      const clientName = clientFqn.split(".").at(-1) ?? clientFqn;
      const suggestions = [...new Set(this.documents
        .filter(document => document.client_name.toLowerCase().includes(clientName.toLowerCase()))
        .map(document => document.client_fqn))]
        .slice(0, 5);
      return `Unknown OCI JavaScript SDK client '${clientFqn}'.${suggestionText(suggestions)}`;
    }
    const operationTokens = identifierWords(operation);
    const suggestions = sameClient
      .map(document => document.operation)
      .filter(name => identifierWords(name).some(token => operationTokens.includes(token)))
      .slice(0, 8);
    return `Unknown OCI JavaScript SDK operation '${clientFqn}.${operation}'.${suggestionText(suggestions)}`;
  }
}

let defaultCatalog: OciOperationCatalog | undefined;

export function getOciOperationCatalog(): OciOperationCatalog {
  defaultCatalog ??= new OciOperationCatalog();
  return defaultCatalog;
}

function loadStoredCatalogArtifacts(): BuiltCatalogArtifacts {
  const catalogDirectory = join(dirname(fileURLToPath(import.meta.url)), "..", "catalog");
  const manifestPath = join(catalogDirectory, "operations.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`Stored OCI operation catalog is missing at ${manifestPath}. Run npm run catalog:build.`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as StoredCatalogManifest;
  const embeddingPath = join(catalogDirectory, manifest.embedding_file);
  if (!existsSync(embeddingPath)) {
    throw new Error(`Stored OCI operation embeddings are missing at ${embeddingPath}. Run npm run catalog:build.`);
  }
  const embeddingBuffer = readFileSync(embeddingPath);
  return {
    manifest,
    embeddings: new Float32Array(
      embeddingBuffer.buffer,
      embeddingBuffer.byteOffset,
      embeddingBuffer.byteLength / Float32Array.BYTES_PER_ELEMENT
    )
  };
}

function validateStoredCatalog(artifacts: BuiltCatalogArtifacts): void {
  const { manifest, embeddings } = artifacts;
  if (manifest.schema_version !== CATALOG_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported OCI operation catalog schema ${manifest.schema_version}; expected ${CATALOG_SCHEMA_VERSION}`
    );
  }
  if (manifest.embedding_model !== EMBEDDING_MODEL) {
    throw new Error(`Stored OCI operation catalog uses unsupported embedding model '${manifest.embedding_model}'`);
  }
  if (manifest.embedding_dimensions !== EMBEDDING_DIMENSIONS) {
    throw new Error(
      `Stored OCI operation catalog has ${manifest.embedding_dimensions} dimensions; expected ${EMBEDDING_DIMENSIONS}`
    );
  }
  if (manifest.embedding_format !== "float32_le") {
    throw new Error(`Stored OCI operation catalog uses unsupported format '${manifest.embedding_format}'`);
  }
  if (manifest.document_input_type !== SEARCH_DOCUMENT_INPUT_TYPE
    || manifest.query_input_type !== SEARCH_QUERY_INPUT_TYPE) {
    throw new Error("Stored OCI operation catalog uses incompatible Cohere input types");
  }
  if (manifest.operation_count !== manifest.operations.length) {
    throw new Error("Stored OCI operation catalog operation count does not match its manifest");
  }
  const expectedBytes = manifest.operation_count
    * manifest.embedding_dimensions
    * Float32Array.BYTES_PER_ELEMENT;
  if (embeddings.byteLength !== expectedBytes) {
    throw new Error(`Stored OCI operation embedding size is ${embeddings.byteLength}; expected ${expectedBytes}`);
  }
  const installedSdkVersion = sdkVersion();
  if (manifest.sdk_version !== installedSdkVersion) {
    throw new Error(
      `Stored OCI operation catalog targets oci-sdk ${manifest.sdk_version}, but ${installedSdkVersion} is installed. `
      + "Run npm run catalog:build and commit the regenerated catalog."
    );
  }
}

function validateEmbedder(
  embedder: OciOperationEmbedder,
  manifest: Pick<StoredCatalogManifest, "embedding_model" | "embedding_dimensions">
): void {
  if (embedder.model !== manifest.embedding_model
    || embedder.dimensions !== manifest.embedding_dimensions) {
    throw new Error("OCI operation query embedder does not match the stored catalog vector space");
  }
}

export function sdkServicePackageRoot(service: string): string | null {
  try {
    return dirname(require.resolve(`oci-${service}/package.json`));
  } catch {
    return null;
  }
}

export function sdkVersion(): string {
  const metadata = require("oci-sdk/package.json") as { version?: unknown };
  return typeof metadata.version === "string" ? metadata.version : "unknown";
}

export function parseInterfaceFile(filePath: string, interfaceName: string): OciOperationField[] | null {
  const source = readOptional(filePath);
  if (!source) {
    return null;
  }
  const body = blockBody(
    source,
    new RegExp(`export\\s+interface\\s+${escapeRegExp(interfaceName)}\\b[^\\{]*\\{`, "m")
  );
  if (!body) {
    return null;
  }
  const namespaceBody = blockBody(
    source,
    new RegExp(`export\\s+declare\\s+namespace\\s+${escapeRegExp(interfaceName)}\\s*\\{`, "m")
  );

  const fields: OciOperationField[] = [];
  const fieldPattern = /^\s{4}"([^"]+)"(\?)?:\s*([^;\n]+(?:\n\s{8}[^;\n]+)*);/gm;
  let match: RegExpExecArray | null;
  while ((match = fieldPattern.exec(body)) !== null) {
    const type = normalizeType(match[3]);
    const modelRefs = [...type.matchAll(/\bmodel\.([A-Za-z][A-Za-z0-9_]*)/g)]
      .map(modelMatch => modelMatch[1]);
    fields.push({
      name: match[1],
      required: match[2] !== "?",
      type,
      kind: kindForType(type, modelRefs),
      description: cleanJsDoc(leadingJsDoc(body, match.index)),
      allowed_values: namespaceBody ? enumValues(namespaceBody, type) : [],
      model_refs: modelRefs
    });
  }
  return fields;
}

function discoverModel(
  packageRoot: string,
  modelName: string,
  models: Record<string, OciModelSchema>,
  depth: number
): void {
  if (models[modelName] || depth > MAX_MODEL_DEPTH) {
    return;
  }
  const fields = parseInterfaceFile(
    join(packageRoot, "lib", "model", `${kebabCase(modelName)}.d.ts`),
    modelName
  );
  if (!fields) {
    return;
  }
  models[modelName] = { name: modelName, fields };
  for (const field of fields) {
    for (const modelRef of field.model_refs) {
      discoverModel(packageRoot, modelRef, models, depth + 1);
    }
  }
}

function enumValues(namespaceBody: string, type: string): string[] {
  const enumName = /\.([A-Za-z][A-Za-z0-9_]*)\b/.exec(type)?.[1];
  if (!enumName) {
    return [];
  }
  const body = blockBody(
    namespaceBody,
    new RegExp(`(?:export\\s+)?(?:declare\\s+)?enum\\s+${escapeRegExp(enumName)}\\s*\\{`, "m")
  );
  return body ? [...body.matchAll(/=\s*"([^"]+)"/g)].map(match => match[1]) : [];
}

function vectorNorm(vector: Float32Array): number {
  let squaredNorm = 0;
  for (const value of vector) {
    squaredNorm += value * value;
  }
  return Math.sqrt(squaredNorm);
}

function documentEmbeddingNorms(
  embeddings: Float32Array,
  count: number,
  dimensions: number
): Float32Array {
  const norms = new Float32Array(count);
  for (let document = 0; document < count; document += 1) {
    let squaredNorm = 0;
    const offset = document * dimensions;
    for (let dimension = 0; dimension < dimensions; dimension += 1) {
      const value = embeddings[offset + dimension];
      squaredNorm += value * value;
    }
    norms[document] = Math.sqrt(squaredNorm);
  }
  return norms;
}

function identifierWords(value: string): string[] {
  return value
    .replace(/\b([A-Z]{2,})s\b/g, "$1")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter(token => token.length >= 2);
}

function tokenSet(value: string): Set<string> {
  return new Set(identifierWords(value));
}

function lexicalScore(queryTokens: Set<string>, document: CatalogDocument): number {
  if (queryTokens.size === 0) {
    return 0;
  }
  const documentTokens = tokenSet(document.search_text);
  let matches = 0;
  for (const token of queryTokens) {
    if (documentTokens.has(token)) {
      matches += 1;
    }
  }
  const queryText = [...queryTokens].join(" ");
  let bonus = 0;
  if (queryText.includes(identifierWords(document.operation).join(" "))) {
    bonus += 0.75;
  }
  if (queryText.includes(document.client_name.toLowerCase())) {
    bonus += 0.35;
  }
  if (queryText.includes(document.client_fqn.toLowerCase())) {
    bonus += 0.5;
  }
  return (matches / queryTokens.size) + bonus;
}

function candidatePayload(
  document: CatalogDocument,
  requestFields: OciOperationField[],
  rank: number,
  score: number
): OciOperationCandidate {
  const required = requestFields.filter(field => field.required).map(field => field.name);
  const optional = requestFields.filter(field => !field.required).map(field => field.name);
  return {
    rank,
    score: Number(score.toFixed(6)),
    service: document.service,
    client_name: document.client_name,
    client_fqn: document.client_fqn,
    operation: document.operation,
    javascript_api_path: document.javascript_api_path,
    summary: document.summary,
    params_signature: `(request: ${document.request_type})`,
    required_params: required,
    operation_kind: operationKind(document.http.method, document.operation),
    operation_guide: {
      required_params: required,
      optional_params: optional,
      pagination: document.response_shape.pagination ?? null
    }
  };
}

function operationKind(method: string | undefined, _operation: string): OperationKind {
  if (!method) {
    return "requires_reasoning";
  }
  if (READ_ONLY_METHODS.has(method)) {
    return "read_only";
  }
  return method === "POST" ? "requires_reasoning" : "mutating";
}

function requestExample(
  fields: OciOperationField[],
  models: Record<string, OciModelSchema>,
  depth = 0
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const field of fields.filter(field => field.required)) {
    result[field.name] = exampleForField(field, models, depth);
  }
  return result;
}

function exampleForField(
  field: OciOperationField,
  models: Record<string, OciModelSchema>,
  depth: number
): unknown {
  if (field.allowed_values.length > 0) {
    return field.allowed_values[0];
  }
  const model = field.model_refs[0] ? models[field.model_refs[0]] : undefined;
  if (model && depth < MAX_MODEL_DEPTH) {
    return requestExample(model.fields, models, depth + 1);
  }
  if (/\bboolean\b/.test(field.type)) {
    return false;
  }
  if (/\bnumber\b/.test(field.type)) {
    return 0;
  }
  if (/\[\]|\bArray</.test(field.type)) {
    return [];
  }
  if (/\bDate\b/.test(field.type)) {
    return "<RFC3339 timestamp>";
  }
  return `<${field.name}>`;
}

function requestSignature(fields: OciOperationField[]): string {
  return `{ ${fields.map(field => `${field.name}${field.required ? "" : "?"}: ${field.type}`).join(", ")} }`;
}

function operationConstraints(
  requestFields: OciOperationField[],
  responseShape: ResponseShape
): string[] {
  const constraints = [
    "Pass one plain JavaScript request object containing only fields documented in top_level_params."
  ];
  for (const field of requestFields) {
    if (field.allowed_values.length > 0) {
      constraints.push(`\`${field.name}\` allowed values: ${field.allowed_values.join(", ")}.`);
    }
  }
  if (responseShape.pagination) {
    constraints.push(
      "For additional pages, pass response.opcNextPage as request.page until opcNextPage is absent."
    );
  }
  return constraints;
}

function invocationNotes(
  document: CatalogDocument,
  effectiveOperationKind: OperationKind
): string[] {
  const notes = [
    "Use the injected `oci` binding; do not construct an OCI authentication provider.",
    `Call \`${document.javascript_api_path}(request)\` from \`run_javascript\`.`
  ];
  if (effectiveOperationKind === "mutating") {
    notes.push("This operation mutates OCI state and must follow the caller's approval policy.");
  } else if (effectiveOperationKind === "requires_reasoning") {
    notes.push(
      "HTTP metadata is not sufficient to classify this POST operation. Reason from the operation summary, "
      + "request schema, and intended effect before deciding whether approval is required."
    );
  }
  return notes;
}

function exampleJavaScript(
  document: CatalogDocument,
  minimalRequest: Record<string, unknown>,
  region?: string
): string {
  const options = region ? `({ region: ${JSON.stringify(region)} })` : "()";
  return [
    `const client = new ${document.client_fqn}${options};`,
    `const response = await client.${document.operation}(${JSON.stringify(minimalRequest, null, 2)});`,
    "response;"
  ].join("\n");
}

function kindForType(type: string, modelRefs: string[]): string {
  if (modelRefs.length > 0) {
    return /\[\]|\bArray</.test(type) ? "model_array" : "model";
  }
  if (/\[\]|\bArray</.test(type)) {
    return "array";
  }
  if (/\bboolean\b/.test(type)) {
    return "boolean";
  }
  if (/\bnumber\b/.test(type)) {
    return "number";
  }
  if (/\bDate\b/.test(type)) {
    return "datetime";
  }
  if (/\bstring\b/.test(type)) {
    return "string";
  }
  return "object";
}

export function leadingJsDoc(source: string, position: number): string {
  if (position < 0) {
    return "";
  }
  const prefix = source.slice(0, position);
  const end = prefix.lastIndexOf("*/");
  if (end === -1 || prefix.slice(end + 2).trim()) {
    return "";
  }
  const start = prefix.lastIndexOf("/**", end);
  return start === -1 ? "" : prefix.slice(start, end + 2);
}

export function cleanJsDoc(value: string): string {
  const lines = value
    .replace(/^\s*\/\*\*|\*\/\s*$/g, "")
    .split(/\r?\n/)
    .map(line => line.replace(/^\s*\*\s?/, "").trim());
  const content: string[] = [];
  for (const line of lines) {
    if (line.startsWith("@")) {
      break;
    }
    content.push(line);
  }
  return content.join(" ")
    .replace(/\{@code\s+([^}]+)}/g, "$1")
    .replace(/\{@link\s+([^}| ]+)(?:\s*\|?\s*([^}]+))?}/g, (_match, target, label) => label || target)
    .replace(/\[([^\]]+)]\([^\)]+\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/\*Note:\*\*/g, "Note:")
    .replace(/\s+/g, " ")
    .trim();
}

export function firstParagraph(value: string): string {
  const retryIndex = value.indexOf("This operation does not retry");
  const summary = retryIndex === -1 ? value : value.slice(0, retryIndex);
  return summary.trim().slice(0, 1200);
}

export function readOptional(filePath: string): string | null {
  return existsSync(filePath) ? readFileSync(filePath, "utf8") : null;
}

export function blockBody(source: string, startPattern: RegExp): string | null {
  const match = startPattern.exec(source);
  return match ? blockBodyAt(source, match.index + match[0].length - 1) : null;
}

export function blockBodyAt(source: string, openingBrace: number): string {
  if (openingBrace < 0 || source[openingBrace] !== "{") {
    return "";
  }
  let depth = 1;
  const bodyStart = openingBrace + 1;
  for (let index = bodyStart; index < source.length; index += 1) {
    if (source[index] === "{") {
      depth += 1;
    } else if (source[index] === "}") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(bodyStart, index);
      }
    }
  }
  return "";
}

function normalizeType(type: string): string {
  return type.replace(/\s+/g, " ").replace(/\s*;\s*$/g, "").trim();
}

export function pascalCase(value: string): string {
  return value
    .replace(/(^|[_-])([a-zA-Z0-9])/g, (_match, _separator, char: string) => char.toUpperCase())
    .replace(/[^A-Za-z0-9]/g, "");
}

export function kebabCase(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1-$2")
    .toLowerCase();
}

function documentKey(clientFqn: string, operation: string): string {
  return `${clientFqn}#${operation}`;
}

function validateClientFqn(value: string): void {
  if (!/^oci\.[A-Za-z][A-Za-z0-9_]*\.[A-Za-z][A-Za-z0-9_]*Client$/.test(value)) {
    throw new Error(
      `Invalid OCI JavaScript client_fqn '${value}'. Expected a path such as 'oci.core.ComputeClient'.`
    );
  }
}

function validateIdentifier(value: string, name: string): void {
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(value)) {
    throw new Error(`Invalid OCI ${name} '${value}'`);
  }
}

function suggestionText(values: string[]): string {
  return values.length > 0 ? ` Did you mean: ${values.join(", ")}?` : "";
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
