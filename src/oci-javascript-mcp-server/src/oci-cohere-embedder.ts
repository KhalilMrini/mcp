/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { createRequire } from "node:module";
import { createOciAuthenticationProvider } from "./oci-host.ts";

const require = createRequire(import.meta.url);

export const COHERE_EMBED_MODEL = "cohere.embed-v4.0";
export const COHERE_EMBED_DIMENSIONS = 1536;
export const SEARCH_DOCUMENT_INPUT_TYPE = "SEARCH_DOCUMENT";
export const SEARCH_QUERY_INPUT_TYPE = "SEARCH_QUERY";

const DEFAULT_BATCH_SIZE = 48;
const ADDITIONAL_USER_AGENT = "oci-javascript-mcp-operation-resolver/0.1.0";

type EmbedInputType = typeof SEARCH_DOCUMENT_INPUT_TYPE | typeof SEARCH_QUERY_INPUT_TYPE;

type EmbedTextClient = {
  embedText(request: Record<string, unknown>): Promise<{
    embedTextResult?: {
      embeddings?: number[][];
      embeddingsByType?: Record<string, number[][]>;
    };
  }>;
  close?(): void;
  endpoint?: string;
  regionId?: string;
};

export type OciCohereEmbedderOptions = {
  region?: string;
  compartmentId?: string;
  serviceEndpoint?: string;
  batchSize?: number;
  clientFactory?: () => EmbedTextClient;
};

export interface OciOperationEmbedder {
  readonly model: typeof COHERE_EMBED_MODEL;
  readonly dimensions: typeof COHERE_EMBED_DIMENSIONS;
  embedDocuments(texts: string[]): Promise<Float32Array[]>;
  embedQueries(texts: string[]): Promise<Float32Array[]>;
}

export class OciCohereEmbedder implements OciOperationEmbedder {
  readonly model = COHERE_EMBED_MODEL;
  readonly dimensions = COHERE_EMBED_DIMENSIONS;

  private readonly region: string;
  private readonly compartmentId: string;
  private readonly serviceEndpoint: string;
  private readonly batchSize: number;
  private readonly clientFactory?: () => EmbedTextClient;
  private client: EmbedTextClient | undefined;

  constructor(options: OciCohereEmbedderOptions = {}) {
    const provider = options.clientFactory ? undefined : createOciAuthenticationProvider();
    this.region = firstConfigured(
      options.region,
      process.env.OCI_FIND_OPERATIONS_REGION,
      process.env.REMOTE_AGENT_OCI_REGION,
      process.env.OCI_REGION,
      callOptional(provider, "getRegion")?.regionId,
      callOptional(provider, "getRegionId")
    );
    this.compartmentId = firstConfigured(
      options.compartmentId,
      process.env.OCI_FIND_OPERATIONS_EMBED_COMPARTMENT_ID,
      process.env.REMOTE_AGENT_OCI_EMBED_COMPARTMENT_ID,
      process.env.OCI_EMBED_COMPARTMENT_OCID,
      process.env.REMOTE_AGENT_OCI_COMPARTMENT_ID,
      process.env.OCI_COMPARTMENT_ID,
      process.env.COMPARTMENT_ID,
      callOptional(provider, "getTenantId")
    );
    this.serviceEndpoint = firstConfigured(
      options.serviceEndpoint,
      process.env.OCI_FIND_OPERATIONS_SERVICE_ENDPOINT,
      process.env.REMOTE_AGENT_OCI_SERVICE_ENDPOINT
    );
    this.batchSize = options.batchSize ?? positiveIntegerEnv(
      "OCI_FIND_OPERATIONS_EMBED_BATCH_SIZE",
      DEFAULT_BATCH_SIZE
    );
    this.clientFactory = options.clientFactory ?? (() => createClient(
      createOciAuthenticationProvider(),
      this.region,
      this.serviceEndpoint
    ));

    const configuredModel = firstConfigured(
      process.env.OCI_FIND_OPERATIONS_EMBED_MODEL,
      process.env.REMOTE_AGENT_OCI_EMBED_MODEL,
      COHERE_EMBED_MODEL
    );
    if (configuredModel !== COHERE_EMBED_MODEL) {
      throw new Error(
        `OCI operation resolver requires ${COHERE_EMBED_MODEL}; configured model is '${configuredModel}'`
      );
    }
    if (!this.region) {
      throw new Error("OCI operation resolver embedding region is not configured");
    }
    if (!this.compartmentId) {
      throw new Error("OCI operation resolver embedding compartment OCID is not configured");
    }
  }

  embedDocuments(texts: string[]): Promise<Float32Array[]> {
    return this.embed(texts, SEARCH_DOCUMENT_INPUT_TYPE);
  }

  embedQueries(texts: string[]): Promise<Float32Array[]> {
    return this.embed(texts, SEARCH_QUERY_INPUT_TYPE);
  }

  private async embed(texts: string[], inputType: EmbedInputType): Promise<Float32Array[]> {
    const embeddings: Float32Array[] = [];
    for (let start = 0; start < texts.length; start += this.batchSize) {
      const batch = texts.slice(start, start + this.batchSize);
      const response = await this.embedBatchWithAuthRetry(batch, inputType);
      const vectors = response.embedTextResult?.embeddings
        ?? response.embedTextResult?.embeddingsByType?.float;
      if (!vectors || vectors.length !== batch.length) {
        throw new Error(`Expected ${batch.length} Cohere embeddings, received ${vectors?.length ?? 0}`);
      }
      for (const vector of vectors) {
        if (vector.length !== COHERE_EMBED_DIMENSIONS) {
          throw new Error(
            `Expected ${COHERE_EMBED_DIMENSIONS} Cohere embedding dimensions, received ${vector.length}`
          );
        }
        embeddings.push(Float32Array.from(vector));
      }
    }
    return embeddings;
  }

  private async embedBatchWithAuthRetry(
    inputs: string[],
    inputType: EmbedInputType
  ): Promise<Awaited<ReturnType<EmbedTextClient["embedText"]>>> {
    try {
      return await this.getClient().embedText(embedRequest(
        inputs,
        inputType,
        this.compartmentId
      ));
    } catch (error) {
      if (!isUnauthorized(error)) {
        throw error;
      }
      this.resetClient();
      return this.getClient().embedText(embedRequest(inputs, inputType, this.compartmentId));
    }
  }

  private getClient(): EmbedTextClient {
    this.client ??= this.clientFactory!();
    return this.client;
  }

  private resetClient(): void {
    this.client?.close?.();
    this.client = undefined;
  }
}

function createClient(provider: any, region: string, serviceEndpoint: string): EmbedTextClient {
  const sdk = require("oci-sdk") as Record<string, any>;
  const Client = sdk.generativeaiinference?.GenerativeAiInferenceClient;
  if (typeof Client !== "function") {
    throw new Error("OCI Generative AI Inference JavaScript client is unavailable");
  }
  const client = new Client({
    authenticationDetailsProvider: provider,
    additionalUserAgent: ADDITIONAL_USER_AGENT
  }) as EmbedTextClient;
  client.regionId = region;
  if (serviceEndpoint) {
    client.endpoint = serviceEndpoint;
  }
  return client;
}

function embedRequest(
  inputs: string[],
  inputType: EmbedInputType,
  compartmentId: string
): Record<string, unknown> {
  return {
    embedTextDetails: {
      inputs,
      servingMode: {
        servingType: "ON_DEMAND",
        modelId: COHERE_EMBED_MODEL
      },
      compartmentId,
      embeddingTypes: ["float"],
      outputDimensions: COHERE_EMBED_DIMENSIONS,
      truncate: "END",
      inputType
    }
  };
}

function firstConfigured(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return "";
}

function callOptional(target: any, method: string): any {
  return typeof target?.[method] === "function" ? target[method]() : undefined;
}

function positiveIntegerEnv(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function isUnauthorized(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const candidate = error as { statusCode?: unknown; status?: unknown; message?: unknown };
  return candidate.statusCode === 401
    || candidate.status === 401
    || String(candidate.message ?? "").includes("INVALID_AUTHENTICATION_INFO");
}
