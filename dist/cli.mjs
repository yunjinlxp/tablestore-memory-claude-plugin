#!/usr/bin/env node
var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __esm = (fn, res, err) => function __init() {
  if (err) throw err[0];
  try {
    return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
  } catch (e) {
    throw err = [e], e;
  }
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

// node_modules/@tablestore/agent-storage/dist/src/core/errors/client-error.js
var OTSClientError;
var init_client_error = __esm({
  "node_modules/@tablestore/agent-storage/dist/src/core/errors/client-error.js"() {
    OTSClientError = class extends Error {
      constructor(message) {
        super(message);
        this.name = "OTSClientError";
      }
    };
  }
});

// node_modules/@tablestore/agent-storage/dist/src/core/errors/service-error.js
var OTSServiceError;
var init_service_error = __esm({
  "node_modules/@tablestore/agent-storage/dist/src/core/errors/service-error.js"() {
    OTSServiceError = class extends Error {
      statusCode;
      requestId;
      code;
      constructor(message, options) {
        super(message);
        this.name = "OTSServiceError";
        this.statusCode = options.statusCode;
        this.requestId = options.requestId;
        this.code = options.code;
      }
    };
  }
});

// node_modules/@tablestore/agent-storage/dist/src/core/auth/request-context.js
var RequestContext;
var init_request_context = __esm({
  "node_modules/@tablestore/agent-storage/dist/src/core/auth/request-context.js"() {
    RequestContext = class {
      #credentials;
      #signDate;
      constructor(credentials, signDate) {
        this.#credentials = credentials;
        this.#signDate = signDate;
      }
      getCredentials() {
        return this.#credentials;
      }
      getSignDate() {
        return this.#signDate;
      }
      setSignDate(signDate) {
        this.#signDate = signDate;
      }
    };
  }
});

// node_modules/@tablestore/agent-storage/dist/src/core/auth/sign-base.js
import { createHmac } from "node:crypto";
function hmacSha1Base64(signingKey, content) {
  return createHmac("sha1", signingKey).update(content, "utf8").digest("base64");
}
function hmacSha256Base64(signingKey, content) {
  return createHmac("sha256", signingKey).update(content, "utf8").digest("base64");
}
function sortAndEncodeQuery(queryString) {
  if (!queryString) {
    return "";
  }
  const pairs = [...new URLSearchParams(queryString).entries()].sort(([leftKey, leftValue], [rightKey, rightValue]) => {
    const keyComparison = leftKey.localeCompare(rightKey);
    if (keyComparison !== 0) {
      return keyComparison;
    }
    return leftValue.localeCompare(rightValue);
  });
  return new URLSearchParams(pairs).toString();
}
function splitQuery(query) {
  const hashIndex = query.indexOf("#");
  const hashStripped = hashIndex >= 0 ? query.slice(0, hashIndex) : query;
  const queryIndex = hashStripped.indexOf("?");
  if (queryIndex < 0) {
    return {
      uri: hashStripped,
      queryString: ""
    };
  }
  return {
    uri: hashStripped.slice(0, queryIndex),
    queryString: hashStripped.slice(queryIndex + 1)
  };
}
var OTS_HEADER_PREFIX, SignBase;
var init_sign_base = __esm({
  "node_modules/@tablestore/agent-storage/dist/src/core/auth/sign-base.js"() {
    init_client_error();
    OTS_HEADER_PREFIX = "x-ots-";
    SignBase = class {
      makeHeadersString(headers) {
        const headerItems = Object.entries(headers).filter(([key]) => key.toLowerCase().startsWith(OTS_HEADER_PREFIX)).map(([key, value]) => `${key.toLowerCase()}:${value.trim()}`).sort();
        return headerItems.join("\n");
      }
      getRequestSignatureString(query, headers) {
        const { uri, queryString } = splitQuery(query);
        const sortedQuery = sortAndEncodeQuery(queryString);
        const headersString = this.makeHeadersString(headers);
        return `${uri}
POST
${sortedQuery}
${headersString}
`;
      }
      makeResponseSignature(query, headers, signingKey) {
        const { uri } = splitQuery(query);
        const headersString = this.makeHeadersString(headers);
        return hmacSha1Base64(signingKey, `${headersString}
${uri}`);
      }
      requireSignDate(signDate) {
        if (!signDate) {
          throw new OTSClientError("v4 sign_date is None.");
        }
        return signDate;
      }
    };
  }
});

// node_modules/@tablestore/agent-storage/dist/src/core/auth/sign-v2.js
var SignV2;
var init_sign_v2 = __esm({
  "node_modules/@tablestore/agent-storage/dist/src/core/auth/sign-v2.js"() {
    init_sign_base();
    SignV2 = class extends SignBase {
      getSigningKey(requestContext) {
        return requestContext.getCredentials().accessKeySecret;
      }
      makeRequestSignatureAndAddHeaders(query, headers, requestContext) {
        headers["x-ots-signature"] = hmacSha1Base64(this.getSigningKey(requestContext), this.getRequestSignatureString(query, headers));
      }
    };
  }
});

// node_modules/@tablestore/agent-storage/dist/src/core/auth/sign-v4.js
import { createHmac as createHmac2 } from "node:crypto";
function hmacSha256Bytes(signingKey, content) {
  return createHmac2("sha256", signingKey).update(content, "utf8").digest();
}
var V4_SIGNATURE_PRODUCT, V4_SIGNATURE_SEED, V4_SIGNATURE_PREFIX, V4_SIGNATURE_CONSTANT, V4_SIGNATURE_SALT, SignV4;
var init_sign_v4 = __esm({
  "node_modules/@tablestore/agent-storage/dist/src/core/auth/sign-v4.js"() {
    init_client_error();
    init_sign_base();
    V4_SIGNATURE_PRODUCT = "ots";
    V4_SIGNATURE_SEED = "aliyun";
    V4_SIGNATURE_PREFIX = `${V4_SIGNATURE_SEED}_v4`;
    V4_SIGNATURE_CONSTANT = `${V4_SIGNATURE_SEED}_v4_request`;
    V4_SIGNATURE_SALT = "ots";
    SignV4 = class extends SignBase {
      signRegion;
      signDate;
      autoUpdateV4Sign;
      constructor(options) {
        super();
        if (!options.region) {
          throw new OTSClientError("region is not str or is empty.");
        }
        this.signRegion = options.region;
        this.signDate = options.signDate;
        this.autoUpdateV4Sign = options.autoUpdateV4Sign ?? options.signDate === void 0;
      }
      getAndSetV4SignDate(requestContext) {
        const currentDate = this.autoUpdateV4Sign ? (/* @__PURE__ */ new Date()).toISOString().slice(0, 10).replaceAll("-", "") : this.signDate;
        const signDate = this.requireSignDate(currentDate);
        requestContext.setSignDate(signDate);
        return signDate;
      }
      getSigningKey(requestContext) {
        const accessKeySecret = requestContext.getCredentials().accessKeySecret;
        const signDate = this.requireSignDate(requestContext.getSignDate());
        const first = hmacSha256Bytes(`${V4_SIGNATURE_PREFIX}${accessKeySecret}`, signDate);
        const second = hmacSha256Bytes(first, this.signRegion);
        const third = hmacSha256Bytes(second, V4_SIGNATURE_PRODUCT);
        const fourth = hmacSha256Bytes(third, V4_SIGNATURE_CONSTANT);
        return Buffer.from(fourth.toString("base64"), "utf8");
      }
      makeRequestSignatureAndAddHeaders(query, headers, requestContext) {
        headers["x-ots-signdate"] = this.getAndSetV4SignDate(requestContext);
        headers["x-ots-signregion"] = this.signRegion;
        headers["x-ots-signaturev4"] = hmacSha256Base64(this.getSigningKey(requestContext), `${this.getRequestSignatureString(query, headers)}${V4_SIGNATURE_SALT}`);
      }
    };
  }
});

// node_modules/@tablestore/agent-storage/dist/src/core/models/unset.js
function isUnset(value) {
  return value === UNSET || value === void 0;
}
var UNSET;
var init_unset = __esm({
  "node_modules/@tablestore/agent-storage/dist/src/core/models/unset.js"() {
    UNSET = /* @__PURE__ */ Symbol("UNSET");
  }
});

// node_modules/@tablestore/agent-storage/dist/src/core/models/enums.js
var MetadataFieldType, SearchType, RerankingType, RetrievalQueryType;
var init_enums = __esm({
  "node_modules/@tablestore/agent-storage/dist/src/core/models/enums.js"() {
    (function(MetadataFieldType2) {
      MetadataFieldType2["STRING"] = "string";
      MetadataFieldType2["LONG"] = "long";
      MetadataFieldType2["DOUBLE"] = "double";
      MetadataFieldType2["BOOLEAN"] = "boolean";
      MetadataFieldType2["DATE"] = "date";
      MetadataFieldType2["STRING_LIST"] = "string_list";
      MetadataFieldType2["LONG_LIST"] = "long_list";
      MetadataFieldType2["DOUBLE_LIST"] = "double_list";
      MetadataFieldType2["BOOLEAN_LIST"] = "boolean_list";
      MetadataFieldType2["DATE_LIST"] = "date_list";
    })(MetadataFieldType || (MetadataFieldType = {}));
    (function(SearchType2) {
      SearchType2["DENSE_VECTOR"] = "DENSE_VECTOR";
      SearchType2["FULL_TEXT"] = "FULL_TEXT";
    })(SearchType || (SearchType = {}));
    (function(RerankingType2) {
      RerankingType2["RRF"] = "RRF";
      RerankingType2["MODEL"] = "MODEL";
      RerankingType2["WEIGHT"] = "WEIGHT";
    })(RerankingType || (RerankingType = {}));
    (function(RetrievalQueryType2) {
      RetrievalQueryType2["TEXT"] = "TEXT";
    })(RetrievalQueryType || (RetrievalQueryType = {}));
  }
});

// node_modules/@tablestore/agent-storage/dist/src/core/models/metadata-filter.js
var MetadataFilter, MetadataFilterBuilder;
var init_metadata_filter = __esm({
  "node_modules/@tablestore/agent-storage/dist/src/core/models/metadata-filter.js"() {
    MetadataFilter = class _MetadataFilter {
      payload;
      constructor(payload) {
        this.payload = payload;
      }
      static equals(key, value) {
        return new _MetadataFilter({ equals: { key, value } });
      }
      static notEquals(key, value) {
        return new _MetadataFilter({ notEquals: { key, value } });
      }
      static greaterThan(key, value) {
        return new _MetadataFilter({ greaterThan: { key, value } });
      }
      static greaterThanOrEquals(key, value) {
        return new _MetadataFilter({ greaterThanOrEquals: { key, value } });
      }
      static lessThan(key, value) {
        return new _MetadataFilter({ lessThan: { key, value } });
      }
      static lessThanOrEquals(key, value) {
        return new _MetadataFilter({ lessThanOrEquals: { key, value } });
      }
      static inList(key, value) {
        return new _MetadataFilter({ in: { key, value } });
      }
      static notInList(key, value) {
        return new _MetadataFilter({ notIn: { key, value } });
      }
      static startsWith(key, value) {
        return new _MetadataFilter({ startsWith: { key, value } });
      }
      static stringContains(key, value) {
        return new _MetadataFilter({ stringContains: { key, value } });
      }
      static listContains(key, value) {
        return new _MetadataFilter({ listContains: { key, value } });
      }
      static andAll(...filters) {
        return new _MetadataFilter({ andAll: filters.map((filter) => filter.toJSONRequest()) });
      }
      static orAll(...filters) {
        return new _MetadataFilter({ orAll: filters.map((filter) => filter.toJSONRequest()) });
      }
      static notAll(...filters) {
        return new _MetadataFilter({ notAll: filters.map((filter) => filter.toJSONRequest()) });
      }
      static builder() {
        return new MetadataFilterBuilder();
      }
      toJSONRequest() {
        return this.payload;
      }
    };
    MetadataFilterBuilder = class {
      filters = [];
      add(filter) {
        this.filters.push(filter);
        return this;
      }
      equals(key, value) {
        return this.add(MetadataFilter.equals(key, value));
      }
      notEquals(key, value) {
        return this.add(MetadataFilter.notEquals(key, value));
      }
      greaterThan(key, value) {
        return this.add(MetadataFilter.greaterThan(key, value));
      }
      greaterThanOrEquals(key, value) {
        return this.add(MetadataFilter.greaterThanOrEquals(key, value));
      }
      lessThan(key, value) {
        return this.add(MetadataFilter.lessThan(key, value));
      }
      lessThanOrEquals(key, value) {
        return this.add(MetadataFilter.lessThanOrEquals(key, value));
      }
      inList(key, value) {
        return this.add(MetadataFilter.inList(key, value));
      }
      notInList(key, value) {
        return this.add(MetadataFilter.notInList(key, value));
      }
      startsWith(key, value) {
        return this.add(MetadataFilter.startsWith(key, value));
      }
      stringContains(key, value) {
        return this.add(MetadataFilter.stringContains(key, value));
      }
      listContains(key, value) {
        return this.add(MetadataFilter.listContains(key, value));
      }
      buildAnd() {
        return this.build("and");
      }
      buildOr() {
        return this.build("or");
      }
      buildNot() {
        return this.build("not");
      }
      build(operator) {
        if (this.filters.length === 0) {
          throw new Error(`Cannot build ${operator} filter with no conditions`);
        }
        if (this.filters.length === 1) {
          return this.filters[0];
        }
        if (operator === "and") {
          return MetadataFilter.andAll(...this.filters);
        }
        if (operator === "or") {
          return MetadataFilter.orAll(...this.filters);
        }
        return MetadataFilter.notAll(...this.filters);
      }
    };
  }
});

// node_modules/@tablestore/agent-storage/dist/src/core/models/base.js
function assignIfPresent(target, key, value) {
  if (!isUnset(value)) {
    target[key] = value;
  }
}
function toJsonValue(value) {
  if (Array.isArray(value)) {
    return value.map((item) => toJsonValue(item));
  }
  if (value && typeof value === "object" && "toJSONRequest" in value && typeof value.toJSONRequest === "function") {
    return value.toJSONRequest();
  }
  return value;
}
var init_base = __esm({
  "node_modules/@tablestore/agent-storage/dist/src/core/models/base.js"() {
    init_unset();
  }
});

// node_modules/@tablestore/agent-storage/dist/src/core/models/knowledge-base.js
var MetadataField, EmbeddingConfiguration, CreateKnowledgeBaseRequest, DeleteKnowledgeBaseRequest, DescribeKnowledgeBaseRequest, ListKnowledgeBaseRequest, UpdateKnowledgeBaseRequest;
var init_knowledge_base = __esm({
  "node_modules/@tablestore/agent-storage/dist/src/core/models/knowledge-base.js"() {
    init_base();
    MetadataField = class {
      name;
      type;
      constructor(options) {
        this.name = options.name;
        this.type = options.type;
      }
      toJSONRequest() {
        return {
          name: this.name,
          type: this.type
        };
      }
    };
    EmbeddingConfiguration = class {
      provider;
      url;
      apiKey;
      model;
      dimension;
      constructor(options) {
        Object.assign(this, options);
      }
      toJSONRequest() {
        const result = {};
        assignIfPresent(result, "provider", this.provider);
        assignIfPresent(result, "url", this.url);
        assignIfPresent(result, "apiKey", this.apiKey);
        assignIfPresent(result, "model", this.model);
        assignIfPresent(result, "dimension", this.dimension);
        return result;
      }
    };
    CreateKnowledgeBaseRequest = class {
      knowledgeBaseName;
      description;
      subspace;
      tags;
      metadata;
      retrievalConfiguration;
      embeddingConfiguration;
      constructor(options) {
        Object.assign(this, options);
        this.knowledgeBaseName = options.knowledgeBaseName;
      }
      toJSONRequest() {
        const result = {
          knowledgeBaseName: this.knowledgeBaseName
        };
        assignIfPresent(result, "description", this.description);
        assignIfPresent(result, "subspace", this.subspace);
        assignIfPresent(result, "tags", this.tags);
        assignIfPresent(result, "metadata", this.metadata?.map((item) => item.toJSONRequest()));
        assignIfPresent(result, "retrievalConfiguration", toJsonValue(this.retrievalConfiguration));
        assignIfPresent(result, "embeddingConfiguration", toJsonValue(this.embeddingConfiguration));
        return result;
      }
    };
    DeleteKnowledgeBaseRequest = class {
      options;
      constructor(options) {
        this.options = options;
      }
      toJSONRequest() {
        return { knowledgeBaseName: this.options.knowledgeBaseName };
      }
    };
    DescribeKnowledgeBaseRequest = class {
      options;
      constructor(options) {
        this.options = options;
      }
      toJSONRequest() {
        return { knowledgeBaseName: this.options.knowledgeBaseName };
      }
    };
    ListKnowledgeBaseRequest = class {
      options;
      constructor(options = {}) {
        this.options = options;
      }
      toJSONRequest() {
        const result = {};
        assignIfPresent(result, "maxResults", this.options.maxResults);
        assignIfPresent(result, "nextToken", this.options.nextToken);
        return result;
      }
    };
    UpdateKnowledgeBaseRequest = class {
      knowledgeBaseName;
      description;
      tags;
      retrievalConfiguration;
      constructor(options) {
        Object.assign(this, options);
        this.knowledgeBaseName = options.knowledgeBaseName;
      }
      toJSONRequest() {
        const result = {
          knowledgeBaseName: this.knowledgeBaseName
        };
        assignIfPresent(result, "description", this.description);
        assignIfPresent(result, "tags", this.tags);
        assignIfPresent(result, "retrievalConfiguration", toJsonValue(this.retrievalConfiguration));
        return result;
      }
    };
  }
});

// node_modules/@tablestore/agent-storage/dist/src/core/models/document.js
var AddDocumentItem, UploadDocumentItem, DeleteDocumentItem, AddDocumentsRequest, UploadDocumentsRequest, GetDocumentRequest, ListDocumentsRequest, DeleteDocumentsRequest, UpdateDocumentRequest;
var init_document = __esm({
  "node_modules/@tablestore/agent-storage/dist/src/core/models/document.js"() {
    init_base();
    AddDocumentItem = class {
      ossKey;
      metadata;
      inclusionFilters;
      exclusionFilters;
      constructor(options) {
        Object.assign(this, options);
        this.ossKey = options.ossKey;
      }
      toJSONRequest() {
        const result = { ossKey: this.ossKey };
        assignIfPresent(result, "metadata", this.metadata);
        assignIfPresent(result, "inclusionFilters", this.inclusionFilters);
        assignIfPresent(result, "exclusionFilters", this.exclusionFilters);
        return result;
      }
    };
    UploadDocumentItem = class {
      filePath;
      metadata;
      constructor(options) {
        Object.assign(this, options);
        this.filePath = options.filePath;
      }
      toJSONRequest() {
        const result = { filePath: this.filePath };
        assignIfPresent(result, "metadata", this.metadata);
        return result;
      }
    };
    DeleteDocumentItem = class {
      docId;
      ossKey;
      constructor(options) {
        Object.assign(this, options);
      }
      toJSONRequest() {
        const result = {};
        assignIfPresent(result, "docId", this.docId);
        assignIfPresent(result, "ossKey", this.ossKey);
        return result;
      }
    };
    AddDocumentsRequest = class {
      knowledgeBaseName;
      documents;
      subspace;
      constructor(options) {
        Object.assign(this, options);
        this.knowledgeBaseName = options.knowledgeBaseName;
        this.documents = options.documents;
      }
      toJSONRequest() {
        const result = {
          knowledgeBaseName: this.knowledgeBaseName,
          documents: this.documents.map((item) => item.toJSONRequest())
        };
        assignIfPresent(result, "subspace", this.subspace);
        return result;
      }
    };
    UploadDocumentsRequest = class {
      knowledgeBaseName;
      documents;
      subspace;
      constructor(options) {
        Object.assign(this, options);
        this.knowledgeBaseName = options.knowledgeBaseName;
        this.documents = options.documents;
      }
      toJSONRequest() {
        const result = {
          knowledgeBaseName: this.knowledgeBaseName,
          documents: this.documents.map((item) => item.toJSONRequest())
        };
        assignIfPresent(result, "subspace", this.subspace);
        return result;
      }
    };
    GetDocumentRequest = class {
      knowledgeBaseName;
      docId;
      ossKey;
      subspace;
      constructor(options) {
        Object.assign(this, options);
        this.knowledgeBaseName = options.knowledgeBaseName;
      }
      toJSONRequest() {
        const result = { knowledgeBaseName: this.knowledgeBaseName };
        assignIfPresent(result, "docId", this.docId);
        assignIfPresent(result, "ossKey", this.ossKey);
        assignIfPresent(result, "subspace", this.subspace);
        return result;
      }
    };
    ListDocumentsRequest = class {
      knowledgeBaseName;
      subspace;
      maxResults;
      nextToken;
      constructor(options) {
        Object.assign(this, options);
        this.knowledgeBaseName = options.knowledgeBaseName;
      }
      toJSONRequest() {
        const result = { knowledgeBaseName: this.knowledgeBaseName };
        assignIfPresent(result, "subspace", this.subspace);
        assignIfPresent(result, "maxResults", this.maxResults);
        assignIfPresent(result, "nextToken", this.nextToken);
        return result;
      }
    };
    DeleteDocumentsRequest = class {
      knowledgeBaseName;
      documents;
      subspace;
      constructor(options) {
        Object.assign(this, options);
        this.knowledgeBaseName = options.knowledgeBaseName;
        this.documents = options.documents;
      }
      toJSONRequest() {
        const result = {
          knowledgeBaseName: this.knowledgeBaseName,
          documents: this.documents.map((item) => item.toJSONRequest())
        };
        assignIfPresent(result, "subspace", this.subspace);
        return result;
      }
    };
    UpdateDocumentRequest = class {
      knowledgeBaseName;
      subspace;
      ossKey;
      docId;
      metadata;
      constructor(options) {
        Object.assign(this, options);
        this.knowledgeBaseName = options.knowledgeBaseName;
      }
      toJSONRequest() {
        const result = { knowledgeBaseName: this.knowledgeBaseName };
        assignIfPresent(result, "subspace", this.subspace);
        assignIfPresent(result, "ossKey", this.ossKey);
        assignIfPresent(result, "docId", this.docId);
        assignIfPresent(result, "metadata", this.metadata);
        return result;
      }
    };
  }
});

// node_modules/@tablestore/agent-storage/dist/src/core/models/chunk.js
var UpdateChunkItem, UpdateChunksRequest, ListChunksRequest;
var init_chunk = __esm({
  "node_modules/@tablestore/agent-storage/dist/src/core/models/chunk.js"() {
    init_base();
    UpdateChunkItem = class {
      chunkId;
      docId;
      ossKey;
      title;
      content;
      status;
      constructor(options) {
        Object.assign(this, options);
        this.chunkId = options.chunkId;
      }
      toJSONRequest() {
        const result = { chunkId: this.chunkId };
        assignIfPresent(result, "docId", this.docId);
        assignIfPresent(result, "ossKey", this.ossKey);
        assignIfPresent(result, "title", this.title);
        assignIfPresent(result, "content", this.content);
        assignIfPresent(result, "status", this.status);
        return result;
      }
    };
    UpdateChunksRequest = class {
      knowledgeBaseName;
      chunks;
      subspace;
      constructor(options) {
        Object.assign(this, options);
        this.knowledgeBaseName = options.knowledgeBaseName;
        this.chunks = options.chunks;
      }
      toJSONRequest() {
        const result = {
          knowledgeBaseName: this.knowledgeBaseName,
          chunks: this.chunks.map((item) => item.toJSONRequest())
        };
        assignIfPresent(result, "subspace", this.subspace);
        return result;
      }
    };
    ListChunksRequest = class {
      knowledgeBaseName;
      subspace;
      docId;
      ossKey;
      maxResults;
      nextToken;
      constructor(options) {
        Object.assign(this, options);
        this.knowledgeBaseName = options.knowledgeBaseName;
      }
      toJSONRequest() {
        const result = { knowledgeBaseName: this.knowledgeBaseName };
        assignIfPresent(result, "subspace", this.subspace);
        assignIfPresent(result, "docId", this.docId);
        assignIfPresent(result, "ossKey", this.ossKey);
        assignIfPresent(result, "maxResults", this.maxResults);
        assignIfPresent(result, "nextToken", this.nextToken);
        return result;
      }
    };
  }
});

// node_modules/@tablestore/agent-storage/dist/src/core/models/retrieve.js
var RetrievalQuery, DenseVectorSearchConfiguration, FullTextSearchConfiguration, RRFConfiguration, ModelConfiguration, WeightConfiguration, RerankingConfiguration, RetrievalConfiguration, RetrieveRequest;
var init_retrieve = __esm({
  "node_modules/@tablestore/agent-storage/dist/src/core/models/retrieve.js"() {
    init_base();
    init_enums();
    RetrievalQuery = class {
      text;
      type;
      constructor(options) {
        this.text = options.text;
        this.type = options.type ?? RetrievalQueryType.TEXT;
      }
      toJSONRequest() {
        return {
          text: this.text,
          type: this.type
        };
      }
    };
    DenseVectorSearchConfiguration = class {
      options;
      constructor(options = {}) {
        this.options = options;
      }
      toJSONRequest() {
        return { numberOfResults: this.options.numberOfResults ?? 20 };
      }
    };
    FullTextSearchConfiguration = class {
      options;
      constructor(options = {}) {
        this.options = options;
      }
      toJSONRequest() {
        return { numberOfResults: this.options.numberOfResults ?? 20 };
      }
    };
    RRFConfiguration = class {
      denseVectorSearchWeight;
      fullTextSearchWeight;
      k;
      constructor(options = {}) {
        this.denseVectorSearchWeight = options.denseVectorSearchWeight ?? 1;
        this.fullTextSearchWeight = options.fullTextSearchWeight ?? 1;
        this.k = options.k ?? 60;
      }
      toJSONRequest() {
        return {
          denseVectorSearchWeight: this.denseVectorSearchWeight,
          fullTextSearchWeight: this.fullTextSearchWeight,
          k: this.k
        };
      }
    };
    ModelConfiguration = class {
      provider;
      model;
      constructor(options = {}) {
        Object.assign(this, options);
      }
      toJSONRequest() {
        const result = {};
        assignIfPresent(result, "provider", this.provider);
        assignIfPresent(result, "model", this.model);
        return result;
      }
    };
    WeightConfiguration = class {
      denseVectorSearchWeight;
      fullTextSearchWeight;
      constructor(options = {}) {
        Object.assign(this, options);
      }
      toJSONRequest() {
        const result = {};
        assignIfPresent(result, "denseVectorSearchWeight", this.denseVectorSearchWeight);
        assignIfPresent(result, "fullTextSearchWeight", this.fullTextSearchWeight);
        return result;
      }
    };
    RerankingConfiguration = class {
      type;
      numberOfResults;
      rrfConfiguration;
      modelConfiguration;
      weightConfiguration;
      constructor(options = {}) {
        this.type = options.type ?? RerankingType.RRF;
        this.numberOfResults = options.numberOfResults ?? 20;
        this.rrfConfiguration = options.rrfConfiguration;
        this.modelConfiguration = options.modelConfiguration;
        this.weightConfiguration = options.weightConfiguration;
      }
      toJSONRequest() {
        const result = {
          type: this.type,
          numberOfResults: this.numberOfResults
        };
        assignIfPresent(result, "rrfConfiguration", toJsonValue(this.rrfConfiguration));
        assignIfPresent(result, "modelConfiguration", toJsonValue(this.modelConfiguration));
        assignIfPresent(result, "weightConfiguration", toJsonValue(this.weightConfiguration));
        return result;
      }
    };
    RetrievalConfiguration = class {
      searchType;
      denseVectorSearchConfiguration;
      fullTextSearchConfiguration;
      rerankingConfiguration;
      filter;
      constructor(options = {}) {
        Object.assign(this, options);
      }
      toJSONRequest() {
        const result = {};
        assignIfPresent(result, "searchType", this.searchType);
        assignIfPresent(result, "denseVectorSearchConfiguration", toJsonValue(this.denseVectorSearchConfiguration));
        assignIfPresent(result, "fullTextSearchConfiguration", toJsonValue(this.fullTextSearchConfiguration));
        assignIfPresent(result, "rerankingConfiguration", toJsonValue(this.rerankingConfiguration));
        assignIfPresent(result, "filter", toJsonValue(this.filter));
        return result;
      }
    };
    RetrieveRequest = class {
      knowledgeBaseName;
      retrievalQuery;
      subspace;
      retrievalConfiguration;
      constructor(options) {
        Object.assign(this, options);
        this.knowledgeBaseName = options.knowledgeBaseName;
        this.retrievalQuery = options.retrievalQuery;
      }
      toJSONRequest() {
        const result = {
          knowledgeBaseName: this.knowledgeBaseName,
          retrievalQuery: this.retrievalQuery.toJSONRequest()
        };
        assignIfPresent(result, "subspace", this.subspace);
        assignIfPresent(result, "retrievalConfiguration", toJsonValue(this.retrievalConfiguration));
        return result;
      }
    };
  }
});

// node_modules/@tablestore/agent-storage/dist/src/core/models/memory.js
var Scope, MessagePayload, CreateMemoryStoreRequest, GetMemoryStoreRequest, ListMemoryStoresRequest, UpdateMemoryStoreRequest, DeleteMemoryStoreRequest, AddMemoriesRequest, SearchMemoriesRequest, ListMemoriesRequest, GetMemoryRequest, UpdateMemoryRequest, DeleteMemoryRequest, ListMemoryStoreMessagesRequest, ListMemoryStoreRequestsRequest, GetMemoryTaskRequest, ListMemoryTasksRequest, ListMemoryStoreScopesRequest, CreateMemoryDreamTaskRequest, GetMemoryDreamTaskRequest, ListMemoryDreamTasksRequest, CancelMemoryDreamTaskRequest, ListMemoryDreamActionsRequest, ApplyMemoryDreamActionsRequest;
var init_memory = __esm({
  "node_modules/@tablestore/agent-storage/dist/src/core/models/memory.js"() {
    init_base();
    Scope = class {
      appId;
      tenantId;
      agentId;
      runId;
      constructor(options) {
        Object.assign(this, options);
      }
      toJSONRequest() {
        const result = {};
        if (this.appId !== void 0) {
          result.appId = this.appId;
        }
        if (this.tenantId !== void 0) {
          result.tenantId = this.tenantId;
        }
        if (this.agentId !== void 0) {
          result.agentId = this.agentId;
        }
        if (this.runId !== void 0) {
          result.runId = this.runId;
        }
        return result;
      }
    };
    MessagePayload = class {
      role;
      content;
      messageId;
      timestamp;
      metadata;
      constructor(options) {
        Object.assign(this, options);
        this.role = options.role;
        this.content = options.content;
      }
      toJSONRequest() {
        const result = {
          role: this.role,
          content: this.content
        };
        if (this.messageId !== void 0) {
          result.messageId = this.messageId;
        }
        if (this.timestamp !== void 0) {
          result.timestamp = this.timestamp;
        }
        if (this.metadata !== void 0) {
          result.metadata = this.metadata;
        }
        return result;
      }
    };
    CreateMemoryStoreRequest = class {
      memoryStoreName;
      description;
      constructor(options) {
        Object.assign(this, options);
        this.memoryStoreName = options.memoryStoreName;
      }
      toJSONRequest() {
        const result = { memoryStoreName: this.memoryStoreName };
        assignIfPresent(result, "description", this.description);
        return result;
      }
    };
    GetMemoryStoreRequest = class {
      options;
      constructor(options) {
        this.options = options;
      }
      toJSONRequest() {
        return { memoryStoreName: this.options.memoryStoreName };
      }
    };
    ListMemoryStoresRequest = class {
      options;
      constructor(options = {}) {
        this.options = options;
      }
      toJSONRequest() {
        const result = {};
        assignIfPresent(result, "limit", this.options.limit);
        assignIfPresent(result, "nextToken", this.options.nextToken);
        return result;
      }
    };
    UpdateMemoryStoreRequest = class {
      memoryStoreName;
      description;
      constructor(options) {
        Object.assign(this, options);
        this.memoryStoreName = options.memoryStoreName;
      }
      toJSONRequest() {
        const result = { memoryStoreName: this.memoryStoreName };
        assignIfPresent(result, "description", this.description);
        return result;
      }
    };
    DeleteMemoryStoreRequest = class {
      options;
      constructor(options) {
        this.options = options;
      }
      toJSONRequest() {
        return { memoryStoreName: this.options.memoryStoreName };
      }
    };
    AddMemoriesRequest = class {
      memoryStoreName;
      scope;
      messages;
      text;
      metadata;
      sync;
      constructor(options) {
        Object.assign(this, options);
        this.memoryStoreName = options.memoryStoreName;
      }
      toJSONRequest() {
        const result = { memoryStoreName: this.memoryStoreName };
        assignIfPresent(result, "scope", toJsonValue(this.scope));
        assignIfPresent(result, "messages", this.messages?.map((item) => toJsonValue(item)));
        assignIfPresent(result, "text", this.text);
        assignIfPresent(result, "metadata", this.metadata);
        assignIfPresent(result, "sync", this.sync);
        return result;
      }
    };
    SearchMemoriesRequest = class {
      memoryStoreName;
      scope;
      query;
      metadata;
      topK;
      enableRerank;
      constructor(options) {
        Object.assign(this, options);
        this.memoryStoreName = options.memoryStoreName;
        this.query = options.query;
      }
      toJSONRequest() {
        const result = {
          memoryStoreName: this.memoryStoreName,
          query: this.query
        };
        assignIfPresent(result, "scope", toJsonValue(this.scope));
        assignIfPresent(result, "metadata", this.metadata);
        assignIfPresent(result, "topK", this.topK);
        assignIfPresent(result, "enableRerank", this.enableRerank);
        return result;
      }
    };
    ListMemoriesRequest = class {
      memoryStoreName;
      scope;
      limit;
      nextToken;
      constructor(options) {
        Object.assign(this, options);
        this.memoryStoreName = options.memoryStoreName;
      }
      toJSONRequest() {
        const result = { memoryStoreName: this.memoryStoreName };
        assignIfPresent(result, "scope", toJsonValue(this.scope));
        assignIfPresent(result, "limit", this.limit);
        assignIfPresent(result, "nextToken", this.nextToken);
        return result;
      }
    };
    GetMemoryRequest = class {
      memoryStoreName;
      memoryId;
      scope;
      constructor(options) {
        Object.assign(this, options);
        this.memoryStoreName = options.memoryStoreName;
        this.memoryId = options.memoryId;
        this.scope = options.scope;
      }
      toJSONRequest() {
        return {
          memoryStoreName: this.memoryStoreName,
          memoryId: this.memoryId,
          scope: toJsonValue(this.scope)
        };
      }
    };
    UpdateMemoryRequest = class {
      memoryStoreName;
      memoryId;
      scope;
      text;
      metadata;
      constructor(options) {
        Object.assign(this, options);
        this.memoryStoreName = options.memoryStoreName;
        this.memoryId = options.memoryId;
        this.scope = options.scope;
      }
      toJSONRequest() {
        const result = {
          memoryStoreName: this.memoryStoreName,
          memoryId: this.memoryId,
          scope: toJsonValue(this.scope)
        };
        assignIfPresent(result, "text", this.text);
        assignIfPresent(result, "metadata", this.metadata);
        return result;
      }
    };
    DeleteMemoryRequest = class {
      memoryStoreName;
      memoryId;
      scope;
      constructor(options) {
        Object.assign(this, options);
        this.memoryStoreName = options.memoryStoreName;
        this.memoryId = options.memoryId;
        this.scope = options.scope;
      }
      toJSONRequest() {
        return {
          memoryStoreName: this.memoryStoreName,
          memoryId: this.memoryId,
          scope: toJsonValue(this.scope)
        };
      }
    };
    ListMemoryStoreMessagesRequest = class {
      memoryStoreName;
      scope;
      limit;
      nextToken;
      minTimestamp;
      maxTimestamp;
      constructor(options) {
        Object.assign(this, options);
        this.memoryStoreName = options.memoryStoreName;
        this.scope = options.scope;
      }
      toJSONRequest() {
        const result = {
          memoryStoreName: this.memoryStoreName,
          scope: toJsonValue(this.scope)
        };
        assignIfPresent(result, "limit", this.limit);
        assignIfPresent(result, "nextToken", this.nextToken);
        assignIfPresent(result, "minTimestamp", this.minTimestamp);
        assignIfPresent(result, "maxTimestamp", this.maxTimestamp);
        return result;
      }
    };
    ListMemoryStoreRequestsRequest = class {
      memoryStoreName;
      scope;
      limit;
      nextToken;
      operation;
      minTimestamp;
      maxTimestamp;
      constructor(options) {
        Object.assign(this, options);
        this.memoryStoreName = options.memoryStoreName;
      }
      toJSONRequest() {
        const result = { memoryStoreName: this.memoryStoreName };
        assignIfPresent(result, "scope", toJsonValue(this.scope));
        assignIfPresent(result, "limit", this.limit);
        assignIfPresent(result, "nextToken", this.nextToken);
        assignIfPresent(result, "operation", this.operation);
        assignIfPresent(result, "minTimestamp", this.minTimestamp);
        assignIfPresent(result, "maxTimestamp", this.maxTimestamp);
        return result;
      }
    };
    GetMemoryTaskRequest = class {
      memoryStoreName;
      requestId;
      scope;
      constructor(options) {
        Object.assign(this, options);
        this.memoryStoreName = options.memoryStoreName;
        this.requestId = options.requestId;
      }
      toJSONRequest() {
        const result = {
          memoryStoreName: this.memoryStoreName,
          requestId: this.requestId
        };
        assignIfPresent(result, "scope", toJsonValue(this.scope));
        return result;
      }
    };
    ListMemoryTasksRequest = class {
      memoryStoreName;
      scope;
      status;
      limit;
      nextToken;
      minTimestamp;
      maxTimestamp;
      constructor(options) {
        Object.assign(this, options);
        this.memoryStoreName = options.memoryStoreName;
        this.scope = options.scope;
      }
      toJSONRequest() {
        const result = {
          memoryStoreName: this.memoryStoreName,
          scope: toJsonValue(this.scope)
        };
        assignIfPresent(result, "status", this.status);
        assignIfPresent(result, "limit", this.limit);
        assignIfPresent(result, "nextToken", this.nextToken);
        assignIfPresent(result, "minTimestamp", this.minTimestamp);
        assignIfPresent(result, "maxTimestamp", this.maxTimestamp);
        return result;
      }
    };
    ListMemoryStoreScopesRequest = class {
      memoryStoreName;
      scope;
      limit;
      nextToken;
      constructor(options) {
        Object.assign(this, options);
        this.memoryStoreName = options.memoryStoreName;
        this.scope = options.scope;
      }
      toJSONRequest() {
        const result = {
          memoryStoreName: this.memoryStoreName,
          scope: toJsonValue(this.scope)
        };
        assignIfPresent(result, "limit", this.limit);
        assignIfPresent(result, "nextToken", this.nextToken);
        return result;
      }
    };
    CreateMemoryDreamTaskRequest = class {
      memoryStoreName;
      scopes;
      minTimestamp;
      maxTimestamp;
      maxSessions;
      maxMessages;
      maxMemories;
      expandedScopeLimit;
      scopeOutputMode;
      applyMode;
      confidenceThresholds;
      instructions;
      clientToken;
      constructor(options) {
        Object.assign(this, options);
        this.memoryStoreName = options.memoryStoreName;
        this.scopes = options.scopes;
      }
      toJSONRequest() {
        const result = {
          memoryStoreName: this.memoryStoreName,
          scopes: this.scopes.map((item) => toJsonValue(item))
        };
        assignIfPresent(result, "minTimestamp", this.minTimestamp);
        assignIfPresent(result, "maxTimestamp", this.maxTimestamp);
        assignIfPresent(result, "maxSessions", this.maxSessions);
        assignIfPresent(result, "maxMessages", this.maxMessages);
        assignIfPresent(result, "maxMemories", this.maxMemories);
        assignIfPresent(result, "expandedScopeLimit", this.expandedScopeLimit);
        assignIfPresent(result, "scopeOutputMode", this.scopeOutputMode);
        assignIfPresent(result, "applyMode", this.applyMode);
        assignIfPresent(result, "confidenceThresholds", this.confidenceThresholds);
        assignIfPresent(result, "instructions", this.instructions);
        assignIfPresent(result, "clientToken", this.clientToken);
        return result;
      }
    };
    GetMemoryDreamTaskRequest = class {
      memoryStoreName;
      dreamId;
      constructor(options) {
        Object.assign(this, options);
        this.memoryStoreName = options.memoryStoreName;
        this.dreamId = options.dreamId;
      }
      toJSONRequest() {
        return {
          memoryStoreName: this.memoryStoreName,
          dreamId: this.dreamId
        };
      }
    };
    ListMemoryDreamTasksRequest = class {
      memoryStoreName;
      scope;
      status;
      minTimestamp;
      maxTimestamp;
      limit;
      nextToken;
      constructor(options) {
        Object.assign(this, options);
        this.memoryStoreName = options.memoryStoreName;
        this.scope = options.scope;
      }
      toJSONRequest() {
        const result = {
          memoryStoreName: this.memoryStoreName,
          scope: toJsonValue(this.scope)
        };
        assignIfPresent(result, "status", this.status);
        assignIfPresent(result, "minTimestamp", this.minTimestamp);
        assignIfPresent(result, "maxTimestamp", this.maxTimestamp);
        assignIfPresent(result, "limit", this.limit);
        assignIfPresent(result, "nextToken", this.nextToken);
        return result;
      }
    };
    CancelMemoryDreamTaskRequest = class {
      memoryStoreName;
      dreamId;
      constructor(options) {
        Object.assign(this, options);
        this.memoryStoreName = options.memoryStoreName;
        this.dreamId = options.dreamId;
      }
      toJSONRequest() {
        return {
          memoryStoreName: this.memoryStoreName,
          dreamId: this.dreamId
        };
      }
    };
    ListMemoryDreamActionsRequest = class {
      memoryStoreName;
      dreamId;
      status;
      action;
      targetScope;
      sourceMemoryId;
      minConfidence;
      maxConfidence;
      orderBy;
      limit;
      nextToken;
      constructor(options) {
        Object.assign(this, options);
        this.memoryStoreName = options.memoryStoreName;
        this.dreamId = options.dreamId;
      }
      toJSONRequest() {
        const result = {
          memoryStoreName: this.memoryStoreName,
          dreamId: this.dreamId
        };
        assignIfPresent(result, "status", this.status);
        assignIfPresent(result, "action", this.action);
        assignIfPresent(result, "targetScope", toJsonValue(this.targetScope));
        assignIfPresent(result, "sourceMemoryId", this.sourceMemoryId);
        assignIfPresent(result, "minConfidence", this.minConfidence);
        assignIfPresent(result, "maxConfidence", this.maxConfidence);
        assignIfPresent(result, "orderBy", this.orderBy);
        assignIfPresent(result, "limit", this.limit);
        assignIfPresent(result, "nextToken", this.nextToken);
        return result;
      }
    };
    ApplyMemoryDreamActionsRequest = class {
      memoryStoreName;
      dreamId;
      actionIds;
      applier;
      constructor(options) {
        Object.assign(this, options);
        this.memoryStoreName = options.memoryStoreName;
        this.dreamId = options.dreamId;
        this.actionIds = options.actionIds;
      }
      toJSONRequest() {
        const result = {
          memoryStoreName: this.memoryStoreName,
          dreamId: this.dreamId,
          actionIds: this.actionIds
        };
        assignIfPresent(result, "applier", this.applier);
        return result;
      }
    };
  }
});

// node_modules/@tablestore/agent-storage/dist/src/core/serialization/to-json-request.js
function toJSONRequest(value) {
  if (value && typeof value === "object" && "toJSONRequest" in value && typeof value.toJSONRequest === "function") {
    return value.toJSONRequest();
  }
  return value;
}
var init_to_json_request = __esm({
  "node_modules/@tablestore/agent-storage/dist/src/core/serialization/to-json-request.js"() {
  }
});

// node_modules/@tablestore/agent-storage/dist/src/core/http/md5.js
import { createHash } from "node:crypto";
function md5Base64(content) {
  const hash = createHash("md5");
  hash.update(content);
  return hash.digest("base64");
}
var init_md5 = __esm({
  "node_modules/@tablestore/agent-storage/dist/src/core/http/md5.js"() {
  }
});

// node_modules/@tablestore/agent-storage/dist/src/core/version.js
var SDK_VERSION, DEFAULT_USER_AGENT;
var init_version = __esm({
  "node_modules/@tablestore/agent-storage/dist/src/core/version.js"() {
    SDK_VERSION = "0.0.8";
    DEFAULT_USER_AGENT = `@tablestore/agent-storage/${SDK_VERSION}`;
  }
});

// node_modules/@tablestore/agent-storage/dist/src/core/http/headers.js
function buildDateHeader(date = /* @__PURE__ */ new Date()) {
  const iso = date.toISOString();
  return `${iso.slice(0, 19)}.000Z`;
}
function buildRequestHeaders(options) {
  const headers = {
    "x-ots-date": buildDateHeader(options.date),
    "x-ots-apiversion": API_VERSION,
    "x-ots-accesskeyid": options.credentials.accessKeyId,
    "x-ots-instancename": options.instanceName,
    "x-ots-contentmd5": md5Base64(options.body)
  };
  if (options.credentials.securityToken) {
    headers["x-ots-ststoken"] = options.credentials.securityToken;
  }
  if (options.extraHeaders) {
    for (const [key, value] of Object.entries(options.extraHeaders)) {
      headers[key] = value;
    }
  }
  options.signer.makeRequestSignatureAndAddHeaders(options.query, headers, options.requestContext);
  headers["User-Agent"] = options.userAgent ?? DEFAULT_USER_AGENT;
  return headers;
}
var API_VERSION;
var init_headers = __esm({
  "node_modules/@tablestore/agent-storage/dist/src/core/http/headers.js"() {
    init_md5();
    init_version();
    API_VERSION = "2015-12-31";
  }
});

// node_modules/@tablestore/agent-storage/dist/src/core/http/ots-json-client.js
function normalizeHeaders(headers) {
  const normalized = {};
  headers.forEach((value, key) => {
    normalized[key.toLowerCase()] = value;
  });
  return normalized;
}
var OTSJSONClient;
var init_ots_json_client = __esm({
  "node_modules/@tablestore/agent-storage/dist/src/core/http/ots-json-client.js"() {
    init_client_error();
    init_service_error();
    init_sign_v2();
    init_sign_v4();
    init_headers();
    init_md5();
    init_request_context();
    init_version();
    OTSJSONClient = class {
      endpoint;
      instanceName;
      credentials;
      apiKey;
      fetchImpl;
      signer;
      userAgent;
      extraHeaders;
      constructor(options) {
        if (!options.credentials && !options.apiKey) {
          throw new OTSClientError("Either credentials (accessKeyId/accessKeySecret) or apiKey must be provided.");
        }
        if (options.apiKey && !options.endpoint.startsWith("https://")) {
          throw new OTSClientError("API key authentication requires HTTPS. Endpoint must start with https://.");
        }
        this.endpoint = options.endpoint.replace(/\/+$/, "");
        this.instanceName = options.instanceName;
        this.credentials = options.credentials;
        this.apiKey = options.apiKey;
        this.fetchImpl = options.fetch;
        this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
        this.extraHeaders = options.extraHeaders;
        if (options.credentials) {
          this.signer = (options.signVersion ?? "v2") === "v4" ? new SignV4({ region: options.region }) : new SignV2();
        }
      }
      async request(action, payload) {
        if (!this.fetchImpl) {
          throw new OTSClientError("fetch implementation is required.");
        }
        const body = JSON.stringify(payload);
        let headers;
        let requestContext;
        if (this.apiKey) {
          headers = {
            "x-ots-instancename": this.instanceName,
            "x-ots-apikey": this.apiKey,
            "Content-Type": "application/json",
            "User-Agent": this.userAgent
          };
          if (this.extraHeaders) {
            for (const [key, value] of Object.entries(this.extraHeaders)) {
              headers[key] = value;
            }
          }
        } else {
          requestContext = new RequestContext(this.credentials);
          headers = buildRequestHeaders({
            body: new TextEncoder().encode(body),
            query: `/${action}`,
            instanceName: this.instanceName,
            credentials: this.credentials,
            signer: this.signer,
            requestContext,
            userAgent: this.userAgent,
            extraHeaders: this.extraHeaders
          });
          headers["Content-Type"] = "application/json";
        }
        let response;
        try {
          response = await this.fetchImpl(`${this.endpoint}/${action}`, {
            method: "POST",
            headers,
            body
          });
        } catch (error) {
          throw new OTSClientError(`Failed to send request: ${String(error)}`);
        }
        const responseText = await response.text();
        const responseBytes = new TextEncoder().encode(responseText);
        const responseHeaders = normalizeHeaders(response.headers);
        if (!this.apiKey) {
          this.validateResponseHeaders(responseHeaders, responseBytes, response.status, requestContext, `/${action}`);
        }
        if (!response.ok) {
          let errorPayload = {};
          try {
            errorPayload = responseText ? JSON.parse(responseText) : {};
          } catch {
            errorPayload = {};
          }
          throw new OTSServiceError(String(errorPayload.message ?? response.statusText), {
            statusCode: response.status,
            requestId: responseHeaders["x-ots-requestid"],
            code: typeof errorPayload.code === "string" ? errorPayload.code : void 0
          });
        }
        try {
          return JSON.parse(responseText);
        } catch (error) {
          throw new OTSClientError(`Failed to parse JSON response: ${String(error)}`);
        }
      }
      validateResponseHeaders(headers, body, status, requestContext, query) {
        if (status >= 200 && status < 300) {
          for (const header of ["x-ots-contentmd5", "x-ots-requestid", "x-ots-date", "x-ots-contenttype"]) {
            if (!(header in headers)) {
              throw new OTSClientError(`"${header}" is missing in response header.`);
            }
          }
        }
        if (headers["x-ots-contentmd5"] && md5Base64(body) !== headers["x-ots-contentmd5"]) {
          throw new OTSClientError("MD5 mismatch in response.");
        }
        const authorization = headers.authorization;
        if (!authorization) {
          if (status >= 200 && status < 300) {
            throw new OTSClientError('"Authorization" is missing in response header.');
          }
          return;
        }
        if (!authorization.startsWith("OTS ")) {
          throw new OTSClientError("Invalid Authorization in response.");
        }
        const [accessKeyId, signature] = authorization.slice(4).split(":");
        if (accessKeyId !== this.credentials.accessKeyId) {
          throw new OTSClientError("Invalid access key id in response.");
        }
        if (signature !== this.signer.makeResponseSignature(query, headers, this.signer.getSigningKey(requestContext))) {
          throw new OTSClientError("Invalid signature in response.");
        }
      }
    };
  }
});

// node_modules/@tablestore/agent-storage/dist/src/core/client/agent-storage-client.js
var AgentStorageClient;
var init_agent_storage_client = __esm({
  "node_modules/@tablestore/agent-storage/dist/src/core/client/agent-storage-client.js"() {
    init_ots_json_client();
    init_version();
    init_to_json_request();
    AgentStorageClient = class {
      client;
      constructor(options) {
        const fetchImpl = options.fetch ?? globalThis.fetch;
        const userAgent = options.userAgentSuffix ? `${DEFAULT_USER_AGENT} ${options.userAgentSuffix}` : DEFAULT_USER_AGENT;
        this.client = new OTSJSONClient({
          endpoint: options.endpoint,
          instanceName: options.instanceName,
          credentials: options.accessKeyId && options.accessKeySecret ? {
            accessKeyId: options.accessKeyId,
            accessKeySecret: options.accessKeySecret,
            securityToken: options.stsToken
          } : void 0,
          apiKey: options.apiKey,
          signVersion: options.signVersion ?? "v2",
          region: options.region,
          fetch: fetchImpl,
          userAgent,
          extraHeaders: options.extraHeaders
        });
      }
      createKnowledgeBase(request) {
        return this.client.request("CreateKnowledgeBase", toJSONRequest(request));
      }
      deleteKnowledgeBase(request) {
        return this.client.request("DeleteKnowledgeBase", toJSONRequest(request));
      }
      describeKnowledgeBase(request) {
        return this.client.request("DescribeKnowledgeBase", toJSONRequest(request));
      }
      listKnowledgeBase(request = {}) {
        return this.client.request("ListKnowledgeBase", toJSONRequest(request));
      }
      updateKnowledgeBase(request) {
        return this.client.request("UpdateKnowledgeBase", toJSONRequest(request));
      }
      addDocuments(request) {
        return this.client.request("AddDocuments", toJSONRequest(request));
      }
      updateDocument(request) {
        return this.client.request("UpdateDocument", toJSONRequest(request));
      }
      getDocument(request) {
        return this.client.request("GetDocument", toJSONRequest(request));
      }
      listDocuments(request) {
        return this.client.request("ListDocuments", toJSONRequest(request));
      }
      deleteDocuments(request) {
        return this.client.request("DeleteDocuments", toJSONRequest(request));
      }
      retrieve(request) {
        return this.client.request("Retrieve", toJSONRequest(request));
      }
      listChunks(request) {
        return this.client.request("ListChunks", toJSONRequest(request));
      }
      updateChunks(request) {
        return this.client.request("UpdateChunks", toJSONRequest(request));
      }
      createMemoryStore(request) {
        return this.client.request("CreateMemoryStore", toJSONRequest(request));
      }
      getMemoryStore(request) {
        return this.client.request("GetMemoryStore", toJSONRequest(request));
      }
      listMemoryStores(request = {}) {
        return this.client.request("ListMemoryStores", toJSONRequest(request));
      }
      updateMemoryStore(request) {
        return this.client.request("UpdateMemoryStore", toJSONRequest(request));
      }
      deleteMemoryStore(request) {
        return this.client.request("DeleteMemoryStore", toJSONRequest(request));
      }
      addMemories(request) {
        return this.client.request("AddMemories", toJSONRequest(request));
      }
      searchMemories(request) {
        return this.client.request("SearchMemories", toJSONRequest(request));
      }
      listMemories(request) {
        return this.client.request("ListMemories", toJSONRequest(request));
      }
      getMemory(request) {
        return this.client.request("GetMemory", toJSONRequest(request));
      }
      updateMemory(request) {
        return this.client.request("UpdateMemory", toJSONRequest(request));
      }
      deleteMemory(request) {
        return this.client.request("DeleteMemory", toJSONRequest(request));
      }
      listMemoryStoreMessages(request) {
        return this.client.request("ListMemoryStoreMessages", toJSONRequest(request));
      }
      listMemoryStoreRequests(request) {
        return this.client.request("ListMemoryStoreRequests", toJSONRequest(request));
      }
      getMemoryTask(request) {
        return this.client.request("GetMemoryTask", toJSONRequest(request));
      }
      listMemoryTasks(request) {
        return this.client.request("ListMemoryTasks", toJSONRequest(request));
      }
      listMemoryStoreScopes(request) {
        return this.client.request("ListMemoryStoreScopes", toJSONRequest(request));
      }
      createMemoryDreamTask(request) {
        return this.client.request("CreateMemoryDreamTask", toJSONRequest(request));
      }
      getMemoryDreamTask(request) {
        return this.client.request("GetMemoryDreamTask", toJSONRequest(request));
      }
      listMemoryDreamTasks(request) {
        return this.client.request("ListMemoryDreamTasks", toJSONRequest(request));
      }
      cancelMemoryDreamTask(request) {
        return this.client.request("CancelMemoryDreamTask", toJSONRequest(request));
      }
      listMemoryDreamActions(request) {
        return this.client.request("ListMemoryDreamActions", toJSONRequest(request));
      }
      applyMemoryDreamActions(request) {
        return this.client.request("ApplyMemoryDreamActions", toJSONRequest(request));
      }
      uploadDocuments(_request) {
        throw new Error("uploadDocuments is only available in the NodeAgentStorageClient.");
      }
    };
  }
});

// node_modules/@tablestore/agent-storage/dist/src/index.js
var src_exports = {};
__export(src_exports, {
  AddDocumentItem: () => AddDocumentItem,
  AddDocumentsRequest: () => AddDocumentsRequest,
  AddMemoriesRequest: () => AddMemoriesRequest,
  AgentStorageClient: () => AgentStorageClient,
  ApplyMemoryDreamActionsRequest: () => ApplyMemoryDreamActionsRequest,
  CancelMemoryDreamTaskRequest: () => CancelMemoryDreamTaskRequest,
  CreateKnowledgeBaseRequest: () => CreateKnowledgeBaseRequest,
  CreateMemoryDreamTaskRequest: () => CreateMemoryDreamTaskRequest,
  CreateMemoryStoreRequest: () => CreateMemoryStoreRequest,
  DeleteDocumentItem: () => DeleteDocumentItem,
  DeleteDocumentsRequest: () => DeleteDocumentsRequest,
  DeleteKnowledgeBaseRequest: () => DeleteKnowledgeBaseRequest,
  DeleteMemoryRequest: () => DeleteMemoryRequest,
  DeleteMemoryStoreRequest: () => DeleteMemoryStoreRequest,
  DenseVectorSearchConfiguration: () => DenseVectorSearchConfiguration,
  DescribeKnowledgeBaseRequest: () => DescribeKnowledgeBaseRequest,
  EmbeddingConfiguration: () => EmbeddingConfiguration,
  FullTextSearchConfiguration: () => FullTextSearchConfiguration,
  GetDocumentRequest: () => GetDocumentRequest,
  GetMemoryDreamTaskRequest: () => GetMemoryDreamTaskRequest,
  GetMemoryRequest: () => GetMemoryRequest,
  GetMemoryStoreRequest: () => GetMemoryStoreRequest,
  GetMemoryTaskRequest: () => GetMemoryTaskRequest,
  ListChunksRequest: () => ListChunksRequest,
  ListDocumentsRequest: () => ListDocumentsRequest,
  ListKnowledgeBaseRequest: () => ListKnowledgeBaseRequest,
  ListMemoriesRequest: () => ListMemoriesRequest,
  ListMemoryDreamActionsRequest: () => ListMemoryDreamActionsRequest,
  ListMemoryDreamTasksRequest: () => ListMemoryDreamTasksRequest,
  ListMemoryStoreMessagesRequest: () => ListMemoryStoreMessagesRequest,
  ListMemoryStoreRequestsRequest: () => ListMemoryStoreRequestsRequest,
  ListMemoryStoreScopesRequest: () => ListMemoryStoreScopesRequest,
  ListMemoryStoresRequest: () => ListMemoryStoresRequest,
  ListMemoryTasksRequest: () => ListMemoryTasksRequest,
  MessagePayload: () => MessagePayload,
  MetadataField: () => MetadataField,
  MetadataFieldType: () => MetadataFieldType,
  MetadataFilter: () => MetadataFilter,
  MetadataFilterBuilder: () => MetadataFilterBuilder,
  ModelConfiguration: () => ModelConfiguration,
  OTSClientError: () => OTSClientError,
  OTSServiceError: () => OTSServiceError,
  RRFConfiguration: () => RRFConfiguration,
  RequestContext: () => RequestContext,
  RerankingConfiguration: () => RerankingConfiguration,
  RerankingType: () => RerankingType,
  RetrievalConfiguration: () => RetrievalConfiguration,
  RetrievalQuery: () => RetrievalQuery,
  RetrievalQueryType: () => RetrievalQueryType,
  RetrieveRequest: () => RetrieveRequest,
  Scope: () => Scope,
  SearchMemoriesRequest: () => SearchMemoriesRequest,
  SearchType: () => SearchType,
  SignV2: () => SignV2,
  SignV4: () => SignV4,
  UNSET: () => UNSET,
  UpdateChunkItem: () => UpdateChunkItem,
  UpdateChunksRequest: () => UpdateChunksRequest,
  UpdateDocumentRequest: () => UpdateDocumentRequest,
  UpdateKnowledgeBaseRequest: () => UpdateKnowledgeBaseRequest,
  UpdateMemoryRequest: () => UpdateMemoryRequest,
  UpdateMemoryStoreRequest: () => UpdateMemoryStoreRequest,
  UploadDocumentItem: () => UploadDocumentItem,
  UploadDocumentsRequest: () => UploadDocumentsRequest,
  WeightConfiguration: () => WeightConfiguration,
  toJSONRequest: () => toJSONRequest
});
var init_src = __esm({
  "node_modules/@tablestore/agent-storage/dist/src/index.js"() {
    init_client_error();
    init_service_error();
    init_request_context();
    init_sign_v2();
    init_sign_v4();
    init_unset();
    init_enums();
    init_metadata_filter();
    init_knowledge_base();
    init_document();
    init_chunk();
    init_retrieve();
    init_memory();
    init_to_json_request();
    init_agent_storage_client();
  }
});

// bin/cli.mjs
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

// src/core/config.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TextDecoder } from "node:util";

// src/core/capture-limits.mjs
var MAX_CONFIGURED_PENDING_BYTES = 100 * 1024 * 1024;
var MAX_CONFIGURED_PENDING_RECORDS = 1e4;
var MAX_PERSISTED_CONTENT_EXPANSION = 2;
var CAPTURE_STRUCTURE_RESERVE_BYTES = 64 * 1024 * 1024;
var MAX_CAPTURE_DATA_BYTES = MAX_PERSISTED_CONTENT_EXPANSION * MAX_CONFIGURED_PENDING_BYTES + CAPTURE_STRUCTURE_RESERVE_BYTES;
var CAPTURE_REQUIRED_METADATA_FIELD_RESERVE_BYTES = 6 * (64 + 1024) + 128;
var CAPTURE_OPERATIONAL_HEADROOM_BYTES = 512 * 1024;
var MAX_CAPTURE_STATE_BYTES = MAX_CAPTURE_DATA_BYTES + CAPTURE_OPERATIONAL_HEADROOM_BYTES;

// src/core/config.mjs
var bool = (v, d) => v == null ? d : ["1", "true", "yes", "on"].includes(String(v).toLowerCase());
var num = (v, d) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};
var str = (v) => {
  const s = v == null ? "" : String(v).trim();
  return s || void 0;
};
var boundedInt = (v, d, min, max) => Math.max(min, Math.min(max, Math.trunc(num(v, d))));
var utf8Bytes = (v) => Buffer.byteLength(String(v ?? ""), "utf8");
var MAX_DYNAMIC_METADATA_DESCRIPTION_BYTES = 512;
var MAX_DREAM_INSTRUCTIONS_FILE_BYTES = 4096;
var UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}
function readDreamInstructionsFile(filename) {
  const posix = process.platform !== "win32";
  let pathStat;
  let descriptor;
  try {
    pathStat = fs.lstatSync(filename);
    if (pathStat.isSymbolicLink() || !pathStat.isFile() || posix && pathStat.uid !== process.getuid()) throw new Error();
    const flags = fs.constants.O_RDONLY | (posix ? (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0) : 0);
    descriptor = fs.openSync(filename, flags);
    const before = fs.fstatSync(descriptor);
    if (!before.isFile() || !sameIdentity(pathStat, before) || posix && before.uid !== process.getuid()) throw new Error();
    const buffer = Buffer.allocUnsafe(MAX_DREAM_INSTRUCTIONS_FILE_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = fs.readSync(descriptor, buffer, offset, buffer.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    const after = fs.fstatSync(descriptor);
    const current = fs.lstatSync(filename);
    if (after.size !== before.size || after.dev !== before.dev || after.ino !== before.ino || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || current.isSymbolicLink() || !sameIdentity(current, before)) throw new Error();
    if (offset > MAX_DREAM_INSTRUCTIONS_FILE_BYTES || before.size > MAX_DREAM_INSTRUCTIONS_FILE_BYTES) {
      return { oversized: true };
    }
    return { content: UTF8_DECODER.decode(buffer.subarray(0, offset)) };
  } catch {
    throw new Error("Dream instructions file is unreadable");
  } finally {
    if (descriptor !== void 0) {
      try {
        fs.closeSync(descriptor);
      } catch {
      }
    }
  }
}
function parseJsonObject(value, label) {
  if (value == null || value === "") return {};
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch (e) {
      throw new Error(`${label} must be valid JSON: ${e.message}`);
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return parsed;
}
function parseDynamicMetadata(value) {
  const raw = parseJsonObject(value, "dynamic metadata");
  const entries = Object.entries(raw);
  if (entries.length > 16) throw new Error("dynamic metadata supports at most 16 keys");
  const out = {};
  for (const [rawKey, rawSpec] of entries) {
    const key = String(rawKey).trim();
    if (!key || utf8Bytes(key) > 64) throw new Error(`invalid dynamic metadata key: ${rawKey}`);
    if (Object.hasOwn(out, key)) throw new Error(`duplicate dynamic metadata key after trimming: ${key}`);
    if (!rawSpec || typeof rawSpec !== "object" || Array.isArray(rawSpec)) {
      throw new Error(`dynamic metadata ${key} must be an object`);
    }
    const description = str(rawSpec.description);
    if (!description) throw new Error(`dynamic metadata ${key}.description is required`);
    if (utf8Bytes(description) > MAX_DYNAMIC_METADATA_DESCRIPTION_BYTES) {
      throw new Error(
        `dynamic metadata ${key}.description exceeds ${MAX_DYNAMIC_METADATA_DESCRIPTION_BYTES} UTF-8 bytes`
      );
    }
    const hasRequired = Object.hasOwn(rawSpec, "required");
    if (hasRequired && typeof rawSpec.required !== "boolean") {
      throw new Error(`dynamic metadata ${key}.required must be a boolean`);
    }
    Object.defineProperty(out, key, {
      value: { description, required: hasRequired ? rawSpec.required : false },
      enumerable: true,
      configurable: true,
      writable: true
    });
  }
  return out;
}
function resolveDreamInstructions(env, file) {
  const envInline = str(env.TABLESTORE_MEMORY_DREAM_INSTRUCTIONS);
  const envFile = str(env.TABLESTORE_MEMORY_DREAM_INSTRUCTIONS_FILE);
  const useEnv = envInline != null || envFile != null;
  const inline = useEnv ? envInline : str(file.dreamInstructions);
  const filename = useEnv ? envFile : str(file.dreamInstructionsFile);
  if (inline && filename) throw new Error("Dream instructions and instructions file are mutually exclusive");
  let instructions = inline ?? "";
  if (filename) {
    const baseDir = str(file.__configDir) ?? process.cwd();
    const resolved = path.isAbsolute(filename) ? filename : path.join(baseDir, filename);
    const loaded = readDreamInstructionsFile(resolved);
    if (loaded.oversized) throw new Error("Dream instructions exceed 4000 bytes");
    instructions = loaded.content.trim();
  }
  if (utf8Bytes(instructions) > 4e3) throw new Error("Dream instructions exceed 4000 bytes");
  return instructions;
}
function loadFileConfig(home = os.homedir()) {
  try {
    const p = path.join(home, ".tablestore-memory", "config.json");
    return { ...JSON.parse(fs.readFileSync(p, "utf8")), __configDir: path.dirname(p) };
  } catch {
    return {};
  }
}
function resolveConfig(env = process.env, file = {}) {
  const pick = (envKey, fileKey) => str(env[envKey]) ?? str(file[fileKey]);
  const endpoint = pick("TABLESTORE_MEMORY_ENDPOINT", "endpoint");
  const instanceName = pick("TABLESTORE_MEMORY_INSTANCE", "instance");
  const apiKey = pick("TABLESTORE_MEMORY_API_KEY", "apiKey");
  const accessKeyId = pick("TABLESTORE_ACCESS_KEY_ID", "accessKeyId");
  const accessKeySecret = pick("TABLESTORE_ACCESS_KEY_SECRET", "accessKeySecret");
  if (!endpoint) return { ok: false, error: "missing endpoint (TABLESTORE_MEMORY_ENDPOINT)" };
  if (!instanceName) return { ok: false, error: "missing instance (TABLESTORE_MEMORY_INSTANCE)" };
  let auth;
  if (apiKey) {
    if (!/^https:\/\//i.test(endpoint)) return { ok: false, error: "apiKey mode requires an https endpoint" };
    auth = { apiKey };
  } else if (accessKeyId && accessKeySecret) {
    auth = { accessKeyId, accessKeySecret };
  } else {
    return { ok: false, error: "missing auth: set TABLESTORE_MEMORY_API_KEY or TABLESTORE_ACCESS_KEY_ID+SECRET" };
  }
  let writebackMode;
  let dynamicMetadata;
  try {
    writebackMode = pick("TABLESTORE_MEMORY_WRITEBACK_MODE", "writebackMode") ?? "conversation";
    if (!["conversation", "assistant_output", "legacy_transcript"].includes(writebackMode)) {
      throw new Error("writeback mode must be conversation, assistant_output, or legacy_transcript");
    }
    dynamicMetadata = parseDynamicMetadata(
      env.TABLESTORE_MEMORY_DYNAMIC_METADATA_JSON ?? file.dynamicMetadata
    );
    if (writebackMode === "legacy_transcript" && Object.values(dynamicMetadata).some((spec) => spec.required)) {
      throw new Error("required metadata is not supported with legacy_transcript mode");
    }
  } catch (e) {
    return { ok: false, error: e.message };
  }
  const requestedDreamTaskType = pick("TABLESTORE_MEMORY_DREAM_TASK_TYPE", "dreamTaskType") ?? "memory";
  let dreamTaskType3 = requestedDreamTaskType;
  let dreamInstructions2 = "";
  let dreamConfigError = "";
  const requestedDreamApplyMode = pick(
    "TABLESTORE_MEMORY_DREAM_APPLY_MODE",
    "dreamApplyMode"
  ) ?? "safe_auto";
  let dreamApplyMode2 = requestedDreamApplyMode;
  if (!["memory", "profile", "skill"].includes(requestedDreamTaskType)) {
    dreamTaskType3 = "memory";
    dreamConfigError = "Dream task type must be memory, profile, or skill";
  } else {
    try {
      dreamInstructions2 = resolveDreamInstructions(env, file);
    } catch (e) {
      dreamConfigError = e.message;
    }
  }
  if (!["proposal", "safe_auto"].includes(requestedDreamApplyMode)) {
    dreamApplyMode2 = "safe_auto";
    dreamConfigError ||= "Dream apply mode must be proposal or safe_auto";
  }
  const retrievalEnabled = bool(env.TABLESTORE_MEMORY_RETRIEVAL_ENABLED ?? file.retrievalEnabled, true);
  const config = {
    endpoint,
    instanceName,
    auth,
    storeName: pick("TABLESTORE_MEMORY_STORE_NAME", "storeName") ?? "claude_code_mem",
    storeDescription: pick("TABLESTORE_MEMORY_STORE_DESCRIPTION", "storeDescription") ?? "Claude Code long-term memory",
    appId: pick("TABLESTORE_MEMORY_APP_ID", "appId") ?? "claude-code",
    tenantId: pick("TABLESTORE_MEMORY_TENANT_ID", "tenantId"),
    agentId: pick("TABLESTORE_MEMORY_AGENT_ID", "agentId") ?? "claude-code",
    searchTopK: Math.max(1, Math.min(50, num(env.TABLESTORE_MEMORY_SEARCH_TOP_K ?? file.searchTopK, 5))),
    enableRerank: bool(env.TABLESTORE_MEMORY_ENABLE_RERANK ?? file.enableRerank, true),
    retrievalEnabled,
    mcpRetrievalEnabled: bool(
      env.TABLESTORE_MEMORY_MCP_RETRIEVAL_ENABLED ?? file.mcpRetrievalEnabled,
      retrievalEnabled
    ),
    writebackEnabled: bool(env.TABLESTORE_MEMORY_WRITEBACK_ENABLED ?? file.writebackEnabled, true),
    writeback: {
      mode: writebackMode,
      dynamicMetadata,
      pendingMaxRecords: boundedInt(
        env.TABLESTORE_MEMORY_PENDING_MAX_RECORDS ?? file.pendingMaxRecords,
        1e3,
        1,
        1e4
      ),
      pendingMaxBytes: boundedInt(
        env.TABLESTORE_MEMORY_PENDING_MAX_BYTES ?? file.pendingMaxBytes,
        10 * 1024 * 1024,
        32e3,
        MAX_CONFIGURED_PENDING_BYTES
      ),
      pendingRetentionHours: Math.max(
        1,
        num(env.TABLESTORE_MEMORY_PENDING_RETENTION_HOURS ?? file.pendingRetentionHours, 168)
      ),
      claimTtlMs: boundedInt(
        env.TABLESTORE_MEMORY_PENDING_CLAIM_TTL_SECONDS ?? file.pendingClaimTtlSeconds,
        300,
        30,
        3600
      ) * 1e3
    },
    includeScores: bool(env.TABLESTORE_MEMORY_INCLUDE_SCORES ?? file.includeScores, true),
    minQueryLength: Math.max(0, num(env.TABLESTORE_MEMORY_MIN_QUERY_LENGTH ?? file.minQueryLength, 6)),
    autoCreateStore: bool(env.TABLESTORE_MEMORY_AUTO_CREATE_STORE ?? file.autoCreateStore, true),
    dream: {
      enabled: bool(env.TABLESTORE_MEMORY_DREAM_ENABLED ?? file.dreamEnabled, true) && !dreamConfigError,
      taskType: dreamTaskType3,
      instructions: dreamInstructions2,
      configError: dreamConfigError,
      applyMode: dreamApplyMode2,
      confidence: Math.max(0, Math.min(1, num(env.TABLESTORE_MEMORY_DREAM_CONFIDENCE ?? file.dreamConfidence, 0.9))),
      maxScopes: Math.max(1, Math.min(20, num(env.TABLESTORE_MEMORY_DREAM_MAX_SCOPES ?? file.dreamMaxScopes, 20))),
      minIntervalHours: Math.max(0, num(env.TABLESTORE_MEMORY_DREAM_MIN_INTERVAL_HOURS ?? file.dreamMinIntervalHours, 24))
    }
  };
  return { ok: true, config };
}

// src/core/log.mjs
function makeLogger(prefix = "tablestore-memory") {
  const emit = (msg) => process.stderr.write(`${prefix}: ${msg}
`);
  return {
    debug: (m) => {
      if (process.env.TABLESTORE_MEMORY_DEBUG) emit(m);
    },
    warn: (m) => emit(m),
    error: (m) => emit(m)
  };
}

// src/core/client.mjs
function resolveCtor(mod) {
  return mod?.AgentStorageClient ?? mod?.default?.AgentStorageClient ?? (typeof mod?.default === "function" ? mod.default : null);
}
function authOptions(config) {
  return config.auth.apiKey ? { apiKey: config.auth.apiKey } : { accessKeyId: config.auth.accessKeyId, accessKeySecret: config.auth.accessKeySecret };
}
async function createClient(config, { importModule } = {}) {
  const mod = importModule ? await importModule() : await Promise.resolve().then(() => (init_src(), src_exports));
  const Ctor = resolveCtor(mod);
  if (!Ctor) throw new Error("AgentStorageClient constructor not found in @tablestore/agent-storage");
  return new Ctor({
    endpoint: config.endpoint,
    instanceName: config.instanceName,
    ...authOptions(config)
  });
}

// src/core/scope.mjs
import os2 from "node:os";
var DEFAULT = "__default__";
var clean = (v, fb = DEFAULT) => {
  const s = v == null ? "" : String(v).trim();
  return s || fb;
};
function safeUser() {
  try {
    return os2.userInfo().username;
  } catch {
    return "";
  }
}
function tenant(cfg, { uid, osUser } = {}) {
  if (uid) return clean(uid);
  if (cfg.tenantId) return clean(cfg.tenantId);
  const u = osUser != null ? osUser : safeUser();
  return clean(u);
}
function writeScope(cfg, { sessionId, uid, osUser } = {}) {
  return {
    appId: clean(cfg.appId, "claude-code"),
    tenantId: tenant(cfg, { uid, osUser }),
    agentId: clean(cfg.agentId, "claude-code"),
    runId: clean(sessionId)
  };
}
function readScope(cfg, { uid, osUser } = {}) {
  return {
    appId: clean(cfg.appId, "claude-code"),
    tenantId: tenant(cfg, { uid, osUser }),
    agentId: "*",
    runId: "*"
  };
}

// src/core/store.mjs
var globalEnsured = /* @__PURE__ */ new Set();
function isNotFound(e) {
  const s = `${e?.code || ""} ${e?.message || ""}`.toLowerCase();
  return s.includes("notexist") || s.includes("not found") || s.includes("not exist");
}
function isConflict(e) {
  const s = `${e?.code || ""} ${e?.message || ""}`.toLowerCase();
  return s.includes("already") || s.includes("conflict") || s.includes("exist");
}
async function ensureMemoryStore(client, config, { ensured = globalEnsured } = {}) {
  const name = config.storeName;
  if (ensured.has(name)) return;
  try {
    await client.getMemoryStore({ memoryStoreName: name });
    ensured.add(name);
    return;
  } catch (e) {
    if (!isNotFound(e)) throw e;
  }
  if (!config.autoCreateStore) throw new Error(`memory store "${name}" not found and autoCreateStore is disabled`);
  try {
    await client.createMemoryStore({ memoryStoreName: name, description: config.storeDescription });
  } catch (e) {
    if (!isConflict(e)) throw e;
  }
  ensured.add(name);
}

// src/core/search.mjs
async function searchMemories(client, config, { query, scope, topK }) {
  const res = await client.searchMemories({
    memoryStoreName: config.storeName,
    scope,
    query,
    topK: topK ?? config.searchTopK,
    enableRerank: config.enableRerank
  });
  return { results: Array.isArray(res?.results) ? res.results : [], scope };
}
function unitText(item) {
  return item?.unit?.text ?? item?.unit?.content ?? item?.text ?? "";
}
function formatResults(results, { includeScores = true } = {}) {
  if (!Array.isArray(results) || results.length === 0) return "";
  const lines = results.map((it, i) => {
    const t = String(unitText(it)).trim();
    const s = includeScores && typeof it?.score === "number" ? ` (score: ${it.score.toFixed(2)})` : "";
    return `${i + 1}. ${t}${s}`;
  });
  return `Relevant long-term memories (from Tablestore memory):
${lines.join("\n")}`;
}

// src/core/add.mjs
import { randomUUID } from "node:crypto";

// src/core/capture.mjs
import { createHash as createHash2 } from "node:crypto";
var MAX_ADD_MESSAGES = 20;
var MAX_ADD_BYTES = 32e3;
var MAX_METADATA_INSTRUCTION_BYTES = 12 * 1024;
var RESERVED_CHUNK_METADATA = ["chunk_group_id", "chunk_index", "chunk_count"];
var bytes = (value) => Buffer.byteLength(String(value ?? ""), "utf8");
function positiveInteger(value, name) {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer`);
  }
  return value;
}
function codePointBytes(codePoint) {
  if (codePoint <= 127) return 1;
  if (codePoint <= 2047) return 2;
  if (codePoint <= 65535) return 3;
  return 4;
}
function splitContent(value, maxBytes) {
  positiveInteger(maxBytes, "maxBytes");
  const text = String(value ?? "");
  const parts = [];
  let chunkStart = 0;
  let chunkBytes = 0;
  let totalBytes = 0;
  let lastLine = null;
  let lastParagraph = null;
  for (let index = 0; index < text.length; ) {
    const codePoint = text.codePointAt(index);
    const width = codePoint > 65535 ? 2 : 1;
    const characterBytes = codePointBytes(codePoint);
    if (characterBytes > maxBytes) {
      throw new RangeError("a UTF-8 character exceeds the maxBytes limit");
    }
    while (chunkBytes + characterBytes > maxBytes) {
      const boundary = lastParagraph?.index > chunkStart ? lastParagraph : lastLine?.index > chunkStart ? lastLine : { index, byteOffset: totalBytes };
      if (boundary.index === chunkStart) {
        throw new RangeError("a UTF-8 character exceeds the maxBytes limit");
      }
      parts.push(text.slice(chunkStart, boundary.index));
      chunkStart = boundary.index;
      chunkBytes = totalBytes - boundary.byteOffset;
      if (lastParagraph?.index <= chunkStart) lastParagraph = null;
      if (lastLine?.index <= chunkStart) lastLine = null;
    }
    const nextIndex = index + width;
    totalBytes += characterBytes;
    chunkBytes += characterBytes;
    if (text[index] === "\n") {
      lastLine = { index: nextIndex, byteOffset: totalBytes };
      if (index > chunkStart && text[index - 1] === "\n") {
        lastParagraph = lastLine;
      }
    }
    index = nextIndex;
  }
  parts.push(text.slice(chunkStart));
  return parts;
}
function splitMessageForRecord(message, recordId, messageIndex, maxBytes = MAX_ADD_BYTES, { assignUnsplitId = true } = {}) {
  const content = String(message?.content ?? "");
  const parts = splitContent(content, maxBytes);
  const reservedKey = parts.length > 1 ? RESERVED_CHUNK_METADATA.find((key) => message?.metadata != null && Object.hasOwn(message.metadata, key)) : void 0;
  if (reservedKey) {
    throw new Error(`reserved chunk metadata field ${reservedKey} cannot be supplied when splitting`);
  }
  const group = createHash2("sha256").update(`${recordId}\0${messageIndex}\0${message?.role ?? ""}\0${content}`).digest("hex").slice(0, 24);
  const hasCallerMessageId = message?.messageId != null;
  const baseMessageId = String(message?.messageId ?? group);
  return parts.map((part, index) => {
    const assignMessageId = parts.length > 1 || hasCallerMessageId || assignUnsplitId;
    const output = {
      ...message,
      content: part,
      ...assignMessageId ? {
        messageId: parts.length > 1 ? `${baseMessageId}:${index}` : baseMessageId
      } : {},
      ...parts.length > 1 ? {
        metadata: {
          ...message?.metadata ?? {},
          chunk_group_id: group,
          chunk_index: String(index),
          chunk_count: String(parts.length)
        }
      } : {}
    };
    if (!assignMessageId) delete output.messageId;
    return output;
  });
}
var messageBytes = (message) => bytes(message?.content);
function batchCapturedRecords(records, maxCount = MAX_ADD_MESSAGES, maxBytes = MAX_ADD_BYTES) {
  positiveInteger(maxCount, "maxCount");
  positiveInteger(maxBytes, "maxBytes");
  const batches = [];
  let current = { messages: [], messageIds: [], recordIds: [] };
  let currentBytes = 0;
  const flush = () => {
    if (current.messages.length) batches.push(current);
    current = { messages: [], messageIds: [], recordIds: [] };
    currentBytes = 0;
  };
  for (const record of records) {
    const messages = record.messages;
    if (messages.some((message) => messageBytes(message) > maxBytes)) {
      throw new RangeError(
        `captured record ${record.id} has a message that exceeds maxBytes; split it before persistence`
      );
    }
    const recordBytes = messages.reduce(
      (total, message) => total + messageBytes(message),
      0
    );
    const fitsWhole = messages.length <= maxCount && recordBytes <= maxBytes;
    if (fitsWhole && current.messages.length && (current.messages.length + messages.length > maxCount || currentBytes + recordBytes > maxBytes)) {
      flush();
    }
    for (const message of messages) {
      const size = messageBytes(message);
      if (current.messages.length && (current.messages.length >= maxCount || currentBytes + size > maxBytes)) {
        flush();
      }
      current.messages.push(message);
      current.messageIds.push(message.messageId);
      if (!current.recordIds.includes(record.id)) current.recordIds.push(record.id);
      currentBytes += size;
    }
  }
  flush();
  return batches;
}

// src/core/add.mjs
function chunkMessages(messages, maxCount = 20, maxBytes = 32e3) {
  const namespace = `generic:${randomUUID()}`;
  const records = messages.map((message, index) => ({
    id: `${namespace}:${index}`,
    messages: splitMessageForRecord(
      message,
      `${namespace}:${index}`,
      0,
      maxBytes,
      { assignUnsplitId: false }
    )
  }));
  return batchCapturedRecords(records, maxCount, maxBytes).map((batch) => batch.messages);
}
async function addMemoryBatch(client, config, {
  messages,
  scope,
  metadata,
  sync = false
}) {
  return client.addMemories({
    memoryStoreName: config.storeName,
    scope,
    messages,
    ...metadata && Object.keys(metadata).length ? { metadata } : {},
    sync
  });
}
async function addMemories(client, config, {
  messages,
  text,
  scope,
  metadata,
  sync = false
}) {
  if (text != null) {
    await client.addMemories({ memoryStoreName: config.storeName, scope, text, metadata, sync });
    return;
  }
  const batches = chunkMessages(messages ?? []);
  for (const batch of batches) {
    await addMemoryBatch(client, config, { messages: batch, scope, metadata, sync });
  }
}

// src/core/dream.mjs
var TERMINAL = /* @__PURE__ */ new Set(["completed", "completed_with_failures", "failed", "cancelled"]);
var DREAM_TASK_TYPES = /* @__PURE__ */ new Set(["memory", "profile", "skill"]);
var MAX_TIMER_DELAY_MS = 2147483647;
var DREAM_OPTION_KEYS = /* @__PURE__ */ new Set([
  "scopes",
  "taskType",
  "instructions",
  "applyMode",
  "incremental",
  "wait",
  "pollIntervalMs",
  "pollTimeoutMs"
]);
var sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function dreamTaskType(value) {
  if (!DREAM_TASK_TYPES.has(value)) {
    throw new TypeError("Dream task type must be memory, profile, or skill");
  }
  return value;
}
function dreamInstructions(value) {
  if (typeof value !== "string") {
    throw new TypeError("Dream instructions must be a string");
  }
  if (Buffer.byteLength(value, "utf8") > 4e3) {
    throw new TypeError("Dream instructions must not exceed 4000 UTF-8 bytes");
  }
  return value;
}
function assertPlainObject(value, location) {
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${location} must be a plain object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`${location} must have a plain prototype`);
  }
}
function dreamApplyMode(value) {
  if (value !== "proposal" && value !== "safe_auto") {
    throw new TypeError("Dream apply mode must be proposal or safe_auto");
  }
  return value;
}
function dreamConfidence(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new TypeError("Dream confidence must be a finite number from 0 to 1");
  }
  return value;
}
function dreamBoolean(value, location) {
  if (typeof value !== "boolean") throw new TypeError(`${location} must be a boolean`);
  return value;
}
function dreamPollInteger(value, location, { positive = false } = {}) {
  if (!Number.isSafeInteger(value) || value < (positive ? 1 : 0)) {
    throw new TypeError(
      `${location} must be a ${positive ? "positive" : "non-negative"} safe integer`
    );
  }
  return value;
}
function dreamOptions(options) {
  assertPlainObject(options, "Dream options");
  const output = /* @__PURE__ */ Object.create(null);
  for (const key of Reflect.ownKeys(options)) {
    if (typeof key !== "string" || !DREAM_OPTION_KEYS.has(key)) {
      throw new TypeError("Dream options have invalid fields");
    }
    const descriptor = Object.getOwnPropertyDescriptor(options, key);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
      throw new TypeError(`Dream option ${key} must be an enumerable data property`);
    }
    output[key] = descriptor.value;
  }
  return output;
}
function optionalDataProperty(source, key, location) {
  if (source == null || typeof source !== "object" || Array.isArray(source)) {
    throw new TypeError(`${location} must be an object`);
  }
  if (!Object.hasOwn(source, key)) return void 0;
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
    throw new TypeError(`${location}.${key} must be an enumerable data property`);
  }
  return descriptor.value;
}
function canonicalDreamArguments(args) {
  assertPlainObject(args, "Dream arguments");
  const output = /* @__PURE__ */ Object.create(null);
  for (const key of Reflect.ownKeys(args)) {
    if (typeof key !== "string") {
      throw new TypeError("Dream arguments must not contain symbol fields");
    }
    const descriptor = Object.getOwnPropertyDescriptor(args, key);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
      throw new TypeError(`Dream argument ${key} must be an enumerable data property`);
    }
    output[key] = descriptor.value;
  }
  return output;
}
function validateDreamOptions(options) {
  const requested = dreamOptions(options);
  if (Object.hasOwn(requested, "taskType")) dreamTaskType(requested.taskType);
  if (Object.hasOwn(requested, "instructions")) dreamInstructions(requested.instructions);
  if (Object.hasOwn(requested, "applyMode")) dreamApplyMode(requested.applyMode);
  if (Object.hasOwn(requested, "incremental")) {
    dreamBoolean(requested.incremental, "Dream incremental");
  }
  if (Object.hasOwn(requested, "wait")) dreamBoolean(requested.wait, "Dream wait");
  if (Object.hasOwn(requested, "pollIntervalMs")) {
    dreamPollInteger(requested.pollIntervalMs, "Dream poll interval", { positive: true });
  }
  if (Object.hasOwn(requested, "pollTimeoutMs")) {
    dreamPollInteger(requested.pollTimeoutMs, "Dream poll timeout");
  }
  return requested;
}
async function runDream(client, config, options) {
  const requested = validateDreamOptions(options);
  const configured = optionalDataProperty(config, "dream", "Dream config") ?? {};
  assertPlainObject(configured, "Dream config");
  if (Reflect.ownKeys(configured).some((key) => typeof key !== "string")) {
    throw new TypeError("Dream config must not contain symbol fields");
  }
  const configuredTaskType = optionalDataProperty(configured, "taskType", "Dream config");
  const configuredInstructions = optionalDataProperty(
    configured,
    "instructions",
    "Dream config"
  );
  const configuredApplyModeValue = optionalDataProperty(configured, "applyMode", "Dream config");
  const configuredConfidenceValue = optionalDataProperty(
    configured,
    "confidence",
    "Dream config"
  );
  const configuredApplyMode = Object.hasOwn(configured, "applyMode") ? dreamApplyMode(configuredApplyModeValue) : void 0;
  const conf = Object.hasOwn(configured, "confidence") ? dreamConfidence(configuredConfidenceValue) : void 0;
  const taskType = dreamTaskType(
    Object.hasOwn(requested, "taskType") ? requested.taskType : Object.hasOwn(configured, "taskType") ? configuredTaskType : "memory"
  );
  const instructions = dreamInstructions(
    Object.hasOwn(requested, "instructions") ? requested.instructions : Object.hasOwn(configured, "instructions") ? configuredInstructions : ""
  );
  const requestedApplyMode = Object.hasOwn(requested, "applyMode") ? dreamApplyMode(requested.applyMode) : void 0;
  const mode = Object.hasOwn(requested, "applyMode") ? requestedApplyMode : configuredApplyMode;
  const incremental = Object.hasOwn(requested, "incremental") ? dreamBoolean(requested.incremental, "Dream incremental") : false;
  const wait = Object.hasOwn(requested, "wait") ? dreamBoolean(requested.wait, "Dream wait") : false;
  const pollIntervalMs = Object.hasOwn(requested, "pollIntervalMs") ? dreamPollInteger(requested.pollIntervalMs, "Dream poll interval", { positive: true }) : 3e3;
  const pollTimeoutMs = Object.hasOwn(requested, "pollTimeoutMs") ? dreamPollInteger(requested.pollTimeoutMs, "Dream poll timeout") : 6e4;
  if (mode === "safe_auto" && conf === void 0) {
    throw new TypeError("Dream confidence is required for safe_auto apply mode");
  }
  const body = {
    memoryStoreName: config.storeName,
    scopes: requested.scopes,
    taskType,
    ...instructions.length > 0 ? { instructions } : {},
    ...incremental ? { incremental: true } : {},
    ...taskType === "memory" && mode != null ? { applyMode: mode } : {},
    ...taskType === "memory" && mode === "safe_auto" ? { confidenceThresholds: { add: conf, update: conf, merge: conf } } : {}
  };
  const created = await client.createMemoryDreamTask(body);
  if (!wait) return created;
  const dreamId2 = created?.dreamId;
  if (!dreamId2) return created;
  const deadline = Math.min(Number.MAX_SAFE_INTEGER, Date.now() + pollTimeoutMs);
  let last = created;
  while (Date.now() < deadline) {
    const remainingMs = deadline - Date.now();
    await sleep(Math.min(pollIntervalMs, remainingMs, MAX_TIMER_DELAY_MS));
    if (Date.now() >= deadline) break;
    try {
      last = await client.getMemoryDreamTask({ memoryStoreName: config.storeName, dreamId: dreamId2 });
      if (TERMINAL.has(last?.status)) break;
    } catch {
    }
  }
  return last;
}

// src/core/capture-state.mjs
import { TextDecoder as TextDecoder2 } from "node:util";

// src/core/state.mjs
import fs2 from "node:fs";
import os3 from "node:os";
import path2 from "node:path";
import { createHash as createHash3, randomUUID as randomUUID2 } from "node:crypto";
import { execFileSync } from "node:child_process";
import { types as utilTypes } from "node:util";

// src/core/error-category.mjs
var CATEGORIES = [
  "timeout",
  "network",
  "auth",
  "rate_limit",
  "invalid_response",
  "unknown"
];
var SAFE_ERROR_CATEGORIES = new Set(CATEGORIES);
var SAFE_CATEGORIZED_ERROR = /* @__PURE__ */ Symbol("safeCategorizedError");
var MAX_SIGNAL_BYTES = 128;
var MAX_CAUSE_DEPTH = 3;
var CODE_CATEGORIES = /* @__PURE__ */ new Map([
  ["401", "auth"],
  ["403", "auth"],
  ["UNAUTHORIZED", "auth"],
  ["FORBIDDEN", "auth"],
  ["ACCESS_DENIED", "auth"],
  ["AUTH_ERROR", "auth"],
  ["AUTHENTICATION_ERROR", "auth"],
  ["INVALID_CREDENTIALS", "auth"],
  ["429", "rate_limit"],
  ["RATE_LIMIT", "rate_limit"],
  ["RATE_LIMITED", "rate_limit"],
  ["ERR_RATE_LIMIT", "rate_limit"],
  ["THROTTLED", "rate_limit"],
  ["TOO_MANY_REQUESTS", "rate_limit"],
  ["ETIMEDOUT", "timeout"],
  ["ESOCKETTIMEDOUT", "timeout"],
  ["ERR_REQUEST_TIMEOUT", "timeout"],
  ["UND_ERR_CONNECT_TIMEOUT", "timeout"],
  ["UND_ERR_HEADERS_TIMEOUT", "timeout"],
  ["TIMEOUT", "timeout"],
  ["ABORT_ERR", "timeout"],
  ["ECONNRESET", "network"],
  ["ECONNREFUSED", "network"],
  ["ECONNABORTED", "network"],
  ["ENETUNREACH", "network"],
  ["ENETDOWN", "network"],
  ["ENETRESET", "network"],
  ["EHOSTUNREACH", "network"],
  ["EPIPE", "network"],
  ["EAI_AGAIN", "network"],
  ["ENOTFOUND", "network"],
  ["ERR_NETWORK", "network"],
  ["NETWORK_ERROR", "network"],
  ["FETCH_ERROR", "network"],
  ["FETCH_FAILED", "network"],
  ["UND_ERR_SOCKET", "network"],
  ["UND_ERR_CONNECT", "network"],
  ["INVALID_RESPONSE", "invalid_response"],
  ["ERR_INVALID_RESPONSE", "invalid_response"],
  ["MALFORMED_RESPONSE", "invalid_response"],
  ["UNEXPECTED_STATUS", "invalid_response"]
]);
var NAME_CATEGORIES = /* @__PURE__ */ new Map([
  ["timeouterror", "timeout"],
  ["aborterror", "timeout"],
  ["networkerror", "network"],
  ["fetcherror", "network"],
  ["socketerror", "network"],
  ["dnserror", "network"],
  ["authenticationerror", "auth"],
  ["authorizationerror", "auth"],
  ["unauthorizederror", "auth"],
  ["forbiddenerror", "auth"],
  ["credentialerror", "auth"],
  ["ratelimiterror", "rate_limit"],
  ["throttleerror", "rate_limit"],
  ["throttlingerror", "rate_limit"],
  ["toomanyrequestserror", "rate_limit"],
  ["invalidresponseerror", "invalid_response"]
]);
function isSafeErrorCategory(value) {
  return SAFE_ERROR_CATEGORIES.has(value);
}
function dataProperty(source, key) {
  if (source == null || typeof source !== "object") return void 0;
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : void 0;
}
function boundedString(value) {
  if (typeof value !== "string" || value.length > MAX_SIGNAL_BYTES || Buffer.byteLength(value, "utf8") > MAX_SIGNAL_BYTES) {
    return void 0;
  }
  return value;
}
function categoryFromStatus(value) {
  let status = value;
  if (typeof status === "string") {
    const bounded = boundedString(status);
    if (!bounded || !/^[0-9]{3}$/.test(bounded)) return void 0;
    status = Number(bounded);
  }
  if (!Number.isSafeInteger(status)) return void 0;
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate_limit";
  if (status === 408 || status === 504) return "timeout";
  if (status === 502 || status === 503) return "network";
  return void 0;
}
function categoryFromCode(value) {
  if (typeof value === "number") return categoryFromStatus(value);
  const code = boundedString(value);
  return code ? CODE_CATEGORIES.get(code.toUpperCase()) : void 0;
}
function categoryFromName(value) {
  const name = boundedString(value);
  return name ? NAME_CATEGORIES.get(name.toLowerCase()) : void 0;
}
function categoryFromTransportString(value, allowEmpty) {
  if (allowEmpty && value === "") return "";
  const signal = boundedString(value);
  if (signal === void 0) return "unknown";
  const exact = signal.toLowerCase();
  if (isSafeErrorCategory(exact)) return exact;
  const codeCategory = categoryFromCode(signal);
  if (codeCategory) return codeCategory;
  if (exact === "fetch failed" || exact === "network error" || exact === "network failure") {
    return "network";
  }
  const http = /^HTTP (401|403|408|429|502|503|504)(?: (?:Unauthorized|Forbidden|Request Timeout|Too Many Requests|Bad Gateway|Service Unavailable|Gateway Timeout))?$/i.exec(signal);
  return http ? categoryFromStatus(Number(http[1])) : "unknown";
}
function classifyStructuredError(error, depth, seen) {
  if (error == null || typeof error !== "object" || seen.has(error)) return "unknown";
  seen.add(error);
  const marker = dataProperty(error, SAFE_CATEGORIZED_ERROR);
  const storedCategory = boundedString(dataProperty(error, "category"));
  if (typeof marker === "string" && isSafeErrorCategory(storedCategory)) {
    return storedCategory;
  }
  const direct = categoryFromCode(dataProperty(error, "code")) ?? categoryFromStatus(dataProperty(error, "status")) ?? categoryFromStatus(dataProperty(error, "statusCode")) ?? categoryFromName(dataProperty(error, "name"));
  if (direct) return direct;
  if (depth >= MAX_CAUSE_DEPTH) return "unknown";
  const cause = dataProperty(error, "cause");
  return cause != null && typeof cause === "object" ? classifyStructuredError(cause, depth + 1, seen) : "unknown";
}
function safeErrorCategory(error, { allowEmpty = false } = {}) {
  try {
    return typeof error === "string" ? categoryFromTransportString(error, allowEmpty) : classifyStructuredError(error, 0, /* @__PURE__ */ new WeakSet());
  } catch {
    return "unknown";
  }
}
function categorizedError(prefix, categoryOrError, name) {
  const category = safeErrorCategory(categoryOrError);
  const error = new Error(`${prefix}: ${category}`);
  error.name = name;
  error.category = category;
  error[SAFE_CATEGORIZED_ERROR] = prefix;
  return error;
}

// src/core/state.mjs
var LOCK_WAIT_MS = 5e3;
var LOCK_STALE_MS = 3e4;
var LOCK_RETRY_MS = 10;
var PRIVATE_DIRECTORY_MODE = 448;
var PRIVATE_FILE_MODE = 384;
var LOCK_OWNER_FILE = "owner.json";
var LOCK_RECLAIM_FILE = "reclaim.json";
var MAX_PROCESS_STAT_BYTES = 4096;
var MAX_PROCESS_IDENTITY_OUTPUT_BYTES = 4096;
var PROCESS_IDENTITY_TIMEOUT_MS = 1e3;
var PROCESS_IDENTITY_FALLBACK_GRACE_MS = 5 * 60 * 1e3;
var MAX_DREAM_OWNER_BYTES = 128;
var MAX_DREAM_ID_BYTES = 512;
var MAX_DREAM_ERROR_BYTES = 2e3;
var MAX_LOCK_IDENTITY_BYTES = 1024;
var MAX_SESSION_STATE_BYTES = 8 * 1024 * 1024;
var LOCAL_STATE_READ_ERROR = "cannot read local state JSON";
var LOCAL_STATE_DIRECTORY_ERROR = "invalid local state directory";
var LOCAL_STATE_LOCK_ERROR = "invalid state lock";
var STATE_DIRECTORY_CALLBACK_ERROR = "state directory callback must be synchronous";
var STATE_LOCK_CALLBACK_ERROR = "state lock callback must be synchronous";
var HELD_DIRECTORIES = /* @__PURE__ */ new WeakMap();
var DREAM_TASK_TYPES2 = /* @__PURE__ */ new Set(["memory", "profile", "skill"]);
var DREAM_STATUSES = /* @__PURE__ */ new Set([
  "queued",
  "running",
  "planning",
  "applying",
  "completed",
  "completed_with_failures",
  "failed",
  "cancelled"
]);
var UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
var WAITER = new Int32Array(new SharedArrayBuffer(4));
function mkdirPrivate(target, { recursive = false } = {}) {
  if (process.platform === "win32") {
    return fs2.mkdirSync(target, { recursive, mode: PRIVATE_DIRECTORY_MODE });
  }
  const previousUmask = process.umask(0);
  try {
    return fs2.mkdirSync(target, { recursive, mode: PRIVATE_DIRECTORY_MODE });
  } finally {
    process.umask(previousUmask);
  }
}
function invalidStateDirectory() {
  return new Error(LOCAL_STATE_DIRECTORY_ERROR);
}
function sameIdentity2(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}
function isThenable(value) {
  if (value == null || typeof value !== "object" && typeof value !== "function") return false;
  if (utilTypes.isProxy(value)) return true;
  try {
    return Reflect.has(value, "then");
  } catch {
    return true;
  }
}
function directoryOpenFlags() {
  return fs2.constants.O_RDONLY | (fs2.constants.O_DIRECTORY ?? 0) | (fs2.constants.O_NOFOLLOW ?? 0) | (fs2.constants.O_NONBLOCK ?? 0);
}
function anchorCandidates(descriptor) {
  if (process.platform === "linux") {
    return [`/proc/self/fd/${descriptor}`, `/dev/fd/${descriptor}`];
  }
  if (["darwin", "freebsd", "openbsd", "netbsd", "dragonfly"].includes(process.platform)) {
    return [`/dev/fd/${descriptor}`, `/proc/self/fd/${descriptor}`];
  }
  return [`/proc/self/fd/${descriptor}`, `/dev/fd/${descriptor}`];
}
function resolveDirectoryAnchor(descriptor, identity) {
  for (const candidate of anchorCandidates(descriptor)) {
    try {
      const root = fs2.statSync(candidate);
      const childTraversal = fs2.statSync(`${candidate}/.`);
      if (root.isDirectory() && childTraversal.isDirectory() && sameIdentity2(root, identity) && sameIdentity2(childTraversal, identity)) {
        return candidate;
      }
    } catch {
    }
  }
  throw invalidStateDirectory();
}
function heldDirectoryData(directory, errorFactory = invalidStateDirectory) {
  const data = directory != null && (typeof directory === "object" || typeof directory === "function") ? HELD_DIRECTORIES.get(directory) : void 0;
  if (!data || data.closed) throw errorFactory();
  return data;
}
function createHeldDirectory(data) {
  const directory = Object.freeze(/* @__PURE__ */ Object.create(null));
  HELD_DIRECTORIES.set(directory, { ...data, closed: false });
  return directory;
}
function heldDirectoryPath(directory, basename) {
  const data = heldDirectoryData(directory);
  if (typeof basename !== "string" || basename.length === 0 || basename === "." || basename === ".." || path2.basename(basename) !== basename) {
    throw invalidStateDirectory();
  }
  return path2.join(data.anchor, basename);
}
function verifyHeldDirectory(directory, errorFactory = invalidStateDirectory) {
  try {
    const data = heldDirectoryData(directory, errorFactory);
    if (data.descriptor !== void 0) {
      const descriptorStat = fs2.fstatSync(data.descriptor);
      const anchorStat = fs2.statSync(data.anchor);
      if (!descriptorStat.isDirectory() || !anchorStat.isDirectory() || !sameIdentity2(descriptorStat, data.identity) || !sameIdentity2(anchorStat, data.identity)) throw errorFactory();
    }
  } catch {
    throw errorFactory();
  }
}
function verifyHeldDirectoryPath(directory, errorFactory = invalidStateDirectory) {
  try {
    verifyHeldDirectory(directory, errorFactory);
    const data = heldDirectoryData(directory, errorFactory);
    const current = fs2.lstatSync(data.userPath);
    if (current.isSymbolicLink() || !current.isDirectory() || !sameIdentity2(current, data.identity)) throw errorFactory();
  } catch {
    throw errorFactory();
  }
}
function closeHeldDirectory(directory, errorFactory = invalidStateDirectory) {
  const data = heldDirectoryData(directory, errorFactory);
  const descriptor = data.descriptor;
  data.closed = true;
  data.descriptor = void 0;
  if (descriptor === void 0) return;
  try {
    fs2.closeSync(descriptor);
  } catch {
    throw errorFactory();
  }
}
function openHeldDirectory(target, {
  allowedModes = [PRIVATE_DIRECTORY_MODE],
  errorFactory = invalidStateDirectory,
  missing = false,
  migrateLegacy = false
} = {}) {
  let pathStat;
  try {
    pathStat = fs2.lstatSync(target);
  } catch (error) {
    if (missing && error?.code === "ENOENT") return void 0;
    throw errorFactory();
  }
  const posix = process.platform !== "win32";
  if (pathStat.isSymbolicLink() || !pathStat.isDirectory() || posix && pathStat.uid !== process.getuid()) throw errorFactory();
  if (!posix) {
    return createHeldDirectory({
      anchor: target,
      descriptor: void 0,
      identity: { dev: pathStat.dev, ino: pathStat.ino },
      originalStat: pathStat,
      secureAnchor: false,
      userPath: target
    });
  }
  let descriptor;
  try {
    descriptor = fs2.openSync(target, directoryOpenFlags());
    let descriptorStat = fs2.fstatSync(descriptor);
    if (!descriptorStat.isDirectory() || descriptorStat.uid !== process.getuid() || !sameIdentity2(pathStat, descriptorStat)) throw errorFactory();
    const mode = descriptorStat.mode & 511;
    if (!allowedModes.includes(mode)) {
      if (!migrateLegacy) throw errorFactory();
      fs2.fchmodSync(descriptor, PRIVATE_DIRECTORY_MODE);
      descriptorStat = fs2.fstatSync(descriptor);
    }
    if (!descriptorStat.isDirectory() || descriptorStat.uid !== process.getuid() || !allowedModes.includes(descriptorStat.mode & 511) || !sameIdentity2(pathStat, descriptorStat)) throw errorFactory();
    const anchor = resolveDirectoryAnchor(descriptor, descriptorStat);
    const held = createHeldDirectory({
      anchor,
      descriptor,
      identity: { dev: descriptorStat.dev, ino: descriptorStat.ino },
      originalStat: pathStat,
      secureAnchor: true,
      userPath: target
    });
    verifyHeldDirectoryPath(held, errorFactory);
    return held;
  } catch {
    if (descriptor !== void 0) {
      try {
        fs2.closeSync(descriptor);
      } catch {
      }
    }
    throw errorFactory();
  }
}
function withOpenedStateDirectory(dir, {
  create = false,
  missing = false,
  migrateLegacy = true,
  pathMismatchErrorFactory = invalidStateDirectory
} = {}, fn) {
  let exists = true;
  try {
    fs2.lstatSync(dir);
  } catch (error) {
    if (error?.code !== "ENOENT") throw invalidStateDirectory();
    exists = false;
  }
  if (!exists) {
    if (!create) {
      if (missing) return void 0;
      throw invalidStateDirectory();
    }
    try {
      mkdirPrivate(dir, { recursive: true });
    } catch {
      throw invalidStateDirectory();
    }
  }
  const directory = openHeldDirectory(dir, { migrateLegacy });
  let result;
  let failure;
  try {
    result = fn(directory);
    if (isThenable(result)) throw new TypeError(STATE_DIRECTORY_CALLBACK_ERROR);
  } catch (error) {
    failure = error;
  }
  try {
    verifyHeldDirectoryPath(directory);
  } catch {
    failure = pathMismatchErrorFactory();
  }
  try {
    closeHeldDirectory(directory);
  } catch (error) {
    failure ??= error;
  }
  if (failure) throw failure;
  return result;
}
function stateDir(home = os3.homedir()) {
  return path2.join(home, ".tablestore-memory");
}
function lockIdentity() {
  const createdAt = Date.now();
  return {
    pid: process.pid,
    nonce: randomUUID2(),
    processStartIdentity: resolveProcessStartIdentity(process.pid) ?? `fallback:${process.platform}`,
    createdAt
  };
}
function invalidStateLock() {
  return new Error(LOCAL_STATE_LOCK_ERROR);
}
function verifyVisibleLock(stateDirectory, lockDirectory) {
  try {
    verifyHeldDirectory(stateDirectory, invalidStateLock);
    verifyHeldDirectory(lockDirectory, invalidStateLock);
    const lockData = heldDirectoryData(lockDirectory, invalidStateLock);
    const current = fs2.lstatSync(heldDirectoryPath(stateDirectory, ".state.lock"));
    if (current.isSymbolicLink() || !current.isDirectory() || !sameIdentity2(current, lockData.identity)) throw invalidStateLock();
  } catch {
    throw invalidStateLock();
  }
}
function removeQuarantinedLock(stateDirectory, lockDirectory, quarantineName) {
  let names;
  try {
    verifyHeldDirectory(lockDirectory, invalidStateLock);
    names = fs2.readdirSync(heldDirectoryData(lockDirectory, invalidStateLock).anchor);
  } catch {
    throw invalidStateLock();
  }
  if (names.some((name) => name !== LOCK_OWNER_FILE && name !== LOCK_RECLAIM_FILE)) {
    throw invalidStateLock();
  }
  for (const name of names) {
    const file = heldDirectoryPath(lockDirectory, name);
    let stat;
    try {
      stat = fs2.lstatSync(file);
    } catch {
      throw invalidStateLock();
    }
    if (stat.isSymbolicLink() || !validPrivateFileStat(stat, process.platform !== "win32") || stat.size > MAX_LOCK_IDENTITY_BYTES) throw invalidStateLock();
    try {
      fs2.unlinkSync(file);
    } catch {
      throw invalidStateLock();
    }
  }
  try {
    const quarantine = heldDirectoryPath(stateDirectory, quarantineName);
    const current = fs2.lstatSync(quarantine);
    const lockData = heldDirectoryData(lockDirectory, invalidStateLock);
    if (current.isSymbolicLink() || !current.isDirectory() || !sameIdentity2(current, lockData.identity)) throw invalidStateLock();
    fs2.rmdirSync(quarantine);
  } catch {
    throw invalidStateLock();
  }
}
function lockIdentityFlags(write = false) {
  let flags = write ? fs2.constants.O_WRONLY | fs2.constants.O_CREAT | fs2.constants.O_EXCL : fs2.constants.O_RDONLY;
  if (process.platform !== "win32") {
    flags |= (fs2.constants.O_NOFOLLOW ?? 0) | (fs2.constants.O_NONBLOCK ?? 0);
  }
  return flags;
}
function writeLockIdentity(lockDirectory, basename, identity) {
  verifyHeldDirectory(lockDirectory, invalidStateLock);
  const file = heldDirectoryPath(lockDirectory, basename);
  const descriptor = fs2.openSync(file, lockIdentityFlags(true), PRIVATE_FILE_MODE);
  try {
    if (process.platform !== "win32") fs2.fchmodSync(descriptor, PRIVATE_FILE_MODE);
    fs2.writeFileSync(descriptor, JSON.stringify(identity), { encoding: "utf8" });
    const stat = fs2.fstatSync(descriptor);
    if (!validPrivateFileStat(stat, process.platform !== "win32")) throw invalidStateLock();
  } finally {
    fs2.closeSync(descriptor);
  }
  verifyHeldDirectory(lockDirectory, invalidStateLock);
}
function readLockIdentity(lockDirectory, basename) {
  let descriptor;
  try {
    verifyHeldDirectory(lockDirectory, invalidStateLock);
    const file = heldDirectoryPath(lockDirectory, basename);
    const pathStat = fs2.lstatSync(file);
    if (pathStat.isSymbolicLink() || !validPrivateFileStat(pathStat, process.platform !== "win32") || pathStat.size > MAX_LOCK_IDENTITY_BYTES) return { status: "unsafe" };
    descriptor = fs2.openSync(file, lockIdentityFlags());
    const before = fs2.fstatSync(descriptor);
    if (!validPrivateFileStat(before, process.platform !== "win32") || before.size > MAX_LOCK_IDENTITY_BYTES || !sameIdentity2(pathStat, before)) {
      return { status: "unsafe" };
    }
    const buffer = Buffer.allocUnsafe(before.size);
    let offset = 0;
    while (offset < buffer.length) {
      const count = fs2.readSync(descriptor, buffer, offset, buffer.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    const after = fs2.fstatSync(descriptor);
    const current = fs2.lstatSync(file);
    verifyHeldDirectory(lockDirectory, invalidStateLock);
    if (offset !== before.size || after.size !== before.size || after.dev !== before.dev || after.ino !== before.ino || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || current.isSymbolicLink() || !sameIdentity2(current, before)) {
      return { status: "changed" };
    }
    const parsed = JSON.parse(buffer.toString("utf8"));
    const source = ownDataObject(
      parsed,
      ["pid", "nonce", "processStartIdentity", "createdAt"],
      "state lock owner"
    );
    if (!Number.isSafeInteger(source.pid) || source.pid < 1 || typeof source.nonce !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(source.nonce) || typeof source.processStartIdentity !== "string" || Buffer.byteLength(source.processStartIdentity, "utf8") > 256 || !validProcessStartIdentity(source.processStartIdentity) || !Number.isSafeInteger(source.createdAt) || source.createdAt < 0) {
      return { status: "invalid" };
    }
    return {
      status: "valid",
      identity: {
        pid: source.pid,
        nonce: source.nonce,
        processStartIdentity: source.processStartIdentity,
        createdAt: source.createdAt
      }
    };
  } catch (error) {
    return { status: error?.code === "ENOENT" ? "missing" : "invalid" };
  } finally {
    if (descriptor !== void 0) {
      try {
        fs2.closeSync(descriptor);
      } catch {
      }
    }
  }
}
function sameLockIdentity(left, right) {
  return left?.pid === right?.pid && left?.nonce === right?.nonce && left?.processStartIdentity === right?.processStartIdentity && left?.createdAt === right?.createdAt;
}
function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    return true;
  }
}
function linuxProcessStartIdentity(pid) {
  const stat = fs2.readFileSync(`/proc/${pid}/stat`, "utf8");
  if (Buffer.byteLength(stat, "utf8") > MAX_PROCESS_STAT_BYTES) {
    throw new Error("process stat exceeds the bounded identity size");
  }
  const close = stat.lastIndexOf(")");
  if (close < 2) throw new Error("process stat has no bounded comm field");
  const fields = stat.slice(close + 1).trim().split(/\s+/);
  const startTime = fields[19];
  if (!/^[0-9]{1,32}$/.test(startTime ?? "")) {
    throw new Error("process stat has no valid start time");
  }
  const bootId = fs2.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  if (!/^[0-9a-f-]{16,64}$/i.test(bootId)) throw new Error("invalid Linux boot ID");
  return `linux:${bootId}:${startTime}`;
}
function hashedProcessIdentity(tag, command, args, env) {
  const output = execFileSync(command, args, {
    encoding: "utf8",
    timeout: PROCESS_IDENTITY_TIMEOUT_MS,
    maxBuffer: MAX_PROCESS_IDENTITY_OUTPUT_BYTES,
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
    ...env ? { env } : {}
  }).trim();
  if (!output || Buffer.byteLength(output, "utf8") > MAX_PROCESS_IDENTITY_OUTPUT_BYTES) {
    throw new Error("process identity output is empty or oversized");
  }
  const digest = createHash3("sha256").update(output).digest("hex");
  return `${tag}:${digest}`;
}
function psProcessStartIdentity(pid, platform) {
  return hashedProcessIdentity(
    `ps:${platform}`,
    "ps",
    ["-p", String(pid), "-o", "lstart="],
    { ...process.env, TZ: "UTC", LC_ALL: "C", LANG: "C" }
  );
}
function windowsProcessStartIdentity(pid) {
  const script = [
    "$id = [int]$args[0]",
    "$p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $id)",
    "if ($null -eq $p) { exit 3 }",
    "[Console]::Out.Write($p.CreationDate.ToUniversalTime().Ticks)"
  ].join("; ");
  return hashedProcessIdentity(
    "windows",
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script, String(pid)]
  );
}
function validProcessStartIdentity(value) {
  return /^linux:[0-9a-f-]{16,64}:[0-9]{1,32}$/i.test(value) || /^ps:(darwin|freebsd|openbsd|netbsd|dragonfly):[0-9a-f]{64}$/i.test(value) || /^windows:[0-9a-f]{64}$/i.test(value) || /^fallback:[a-z0-9._-]{1,32}$/i.test(value);
}
function resolveProcessStartIdentity(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  try {
    if (process.platform === "linux") return linuxProcessStartIdentity(pid);
    if (["darwin", "freebsd", "openbsd", "netbsd", "dragonfly"].includes(process.platform)) {
      return psProcessStartIdentity(pid, process.platform);
    }
    if (process.platform === "win32") return windowsProcessStartIdentity(pid);
  } catch {
    return null;
  }
  return null;
}
function evaluateLockOwnerLiveness(identity, {
  now = Date.now(),
  processExists: exists = processExists,
  resolveProcessStartIdentity: resolveIdentity = resolveProcessStartIdentity
} = {}) {
  if (!exists(identity.pid)) return false;
  const age = now - identity.createdAt;
  if (identity.processStartIdentity.startsWith("fallback:")) {
    return age < PROCESS_IDENTITY_FALLBACK_GRACE_MS;
  }
  let currentIdentity = null;
  try {
    currentIdentity = resolveIdentity(identity.pid);
  } catch {
  }
  if (typeof currentIdentity === "string" && validProcessStartIdentity(currentIdentity)) {
    return currentIdentity === identity.processStartIdentity;
  }
  return age < PROCESS_IDENTITY_FALLBACK_GRACE_MS;
}
function lockOwnerIsLive(identity) {
  return evaluateLockOwnerLiveness(identity);
}
function removeIdentityFile(lockDirectory, basename, identity) {
  const current = readLockIdentity(lockDirectory, basename);
  if (current.status !== "valid" || !sameLockIdentity(current.identity, identity)) return;
  verifyHeldDirectory(lockDirectory, invalidStateLock);
  try {
    fs2.unlinkSync(heldDirectoryPath(lockDirectory, basename));
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  verifyHeldDirectory(lockDirectory, invalidStateLock);
}
function acquireReclaimMarker(lockDirectory, identity) {
  try {
    writeLockIdentity(lockDirectory, LOCK_RECLAIM_FILE, identity);
    return true;
  } catch (error) {
    if (error?.code !== "EEXIST") {
      if (error?.code === "ENOENT") return false;
      throw error;
    }
    const existing = readLockIdentity(lockDirectory, LOCK_RECLAIM_FILE);
    if (existing.status === "unsafe") throw invalidStateLock();
    if (existing.status === "valid" && !lockOwnerIsLive(existing.identity)) {
      removeIdentityFile(lockDirectory, LOCK_RECLAIM_FILE, existing.identity);
    }
    return false;
  }
}
function openLockDirectory(stateDirectory, { missing = false } = {}) {
  const lockPath = heldDirectoryPath(stateDirectory, ".state.lock");
  try {
    return openHeldDirectory(lockPath, {
      allowedModes: process.platform === "win32" ? [PRIVATE_DIRECTORY_MODE] : [448, 493],
      errorFactory: invalidStateLock,
      missing
    });
  } catch {
    if (missing) {
      try {
        fs2.lstatSync(lockPath);
      } catch (error) {
        if (error?.code === "ENOENT") return void 0;
      }
    }
    throw invalidStateLock();
  }
}
function recoverableLock(stateDirectory, staleMs) {
  const lockDirectory = openLockDirectory(stateDirectory, { missing: true });
  if (!lockDirectory) return { recoverable: true };
  const lockData = heldDirectoryData(lockDirectory, invalidStateLock);
  let stat = lockData.originalStat;
  const mode = process.platform === "win32" ? PRIVATE_DIRECTORY_MODE : stat.mode & 511;
  if (process.platform !== "win32" && mode === 493) {
    let names;
    try {
      names = fs2.readdirSync(lockData.anchor);
    } catch {
      closeHeldDirectory(lockDirectory, invalidStateLock);
      throw invalidStateLock();
    }
    if (names.length !== 0) {
      closeHeldDirectory(lockDirectory, invalidStateLock);
      throw invalidStateLock();
    }
    if (Date.now() - stat.mtimeMs <= staleMs) {
      return { recoverable: false, lockDirectory, stat, legacy: true };
    }
    try {
      fs2.fchmodSync(lockData.descriptor, PRIVATE_DIRECTORY_MODE);
      const hardened = fs2.fstatSync(lockData.descriptor);
      if ((hardened.mode & 511) !== PRIVATE_DIRECTORY_MODE || !sameIdentity2(hardened, lockData.identity)) throw invalidStateLock();
      verifyVisibleLock(stateDirectory, lockDirectory);
    } catch {
      closeHeldDirectory(lockDirectory, invalidStateLock);
      throw invalidStateLock();
    }
    return { recoverable: true, lockDirectory, stat, legacy: true };
  }
  try {
    const owner = readLockIdentity(lockDirectory, LOCK_OWNER_FILE);
    if (owner.status === "unsafe") throw invalidStateLock();
    if (owner.status === "changed") return { recoverable: false, stat, lockDirectory };
    if (owner.status === "valid") {
      return { recoverable: !lockOwnerIsLive(owner.identity), stat, lockDirectory };
    }
    return {
      recoverable: Date.now() - stat.mtimeMs > staleMs,
      stat,
      lockDirectory
    };
  } catch (error) {
    closeHeldDirectory(lockDirectory, invalidStateLock);
    throw error;
  }
}
function quarantineLock(stateDirectory, lockDirectory, identity, reason) {
  const quarantineName = `.state.lock.${reason}.${identity.pid}.${identity.nonce}`;
  try {
    verifyVisibleLock(stateDirectory, lockDirectory);
    fs2.renameSync(
      heldDirectoryPath(stateDirectory, ".state.lock"),
      heldDirectoryPath(stateDirectory, quarantineName)
    );
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw invalidStateLock();
  }
  try {
    const quarantinePath = heldDirectoryPath(stateDirectory, quarantineName);
    const quarantined = fs2.lstatSync(quarantinePath);
    const lockData = heldDirectoryData(lockDirectory, invalidStateLock);
    if (quarantined.isSymbolicLink() || !quarantined.isDirectory() || !sameIdentity2(quarantined, lockData.identity)) throw invalidStateLock();
    if (!lockData.secureAnchor) {
      lockData.anchor = quarantinePath;
      lockData.userPath = quarantinePath;
    }
    removeQuarantinedLock(stateDirectory, lockDirectory, quarantineName);
    return true;
  } catch {
    throw invalidStateLock();
  }
}
function reclaimLock(stateDirectory, staleMs, identity) {
  const candidate = recoverableLock(stateDirectory, staleMs);
  if (!candidate.lockDirectory) return true;
  const { lockDirectory } = candidate;
  try {
    if (!candidate.recoverable) return false;
    verifyVisibleLock(stateDirectory, lockDirectory);
    if (!acquireReclaimMarker(lockDirectory, identity)) return false;
    const currentOwner = readLockIdentity(lockDirectory, LOCK_OWNER_FILE);
    if (currentOwner.status === "unsafe") throw invalidStateLock();
    if (currentOwner.status === "changed") {
      removeIdentityFile(lockDirectory, LOCK_RECLAIM_FILE, identity);
      return false;
    }
    const currentRecoverable = currentOwner.status !== "valid" || !lockOwnerIsLive(currentOwner.identity);
    if (!currentRecoverable) {
      removeIdentityFile(lockDirectory, LOCK_RECLAIM_FILE, identity);
      return false;
    }
    return quarantineLock(stateDirectory, lockDirectory, identity, "reclaimed");
  } finally {
    closeHeldDirectory(lockDirectory, invalidStateLock);
  }
}
function releaseLock(stateDirectory, lockDirectory, identity) {
  const owner = readLockIdentity(lockDirectory, LOCK_OWNER_FILE);
  if (owner.status !== "valid" || !sameLockIdentity(owner.identity, identity)) return;
  quarantineLock(stateDirectory, lockDirectory, identity, "released");
}
function canonicalLockOptions(options) {
  if (options == null || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("state lock options must be an object");
  }
  const waitMs = options.waitMs ?? LOCK_WAIT_MS;
  const staleMs = options.staleMs ?? LOCK_STALE_MS;
  if (!Number.isFinite(waitMs) || waitMs < 0 || !Number.isFinite(staleMs) || staleMs < 0) {
    throw new TypeError("state lock wait and stale times must be finite non-negative numbers");
  }
  return { waitMs, staleMs };
}
function withStateLock(dir, fn, options = {}) {
  const { waitMs, staleMs } = canonicalLockOptions(options);
  const identity = lockIdentity();
  return withOpenedStateDirectory(dir, { create: true, migrateLegacy: true }, (stateDirectory) => {
    const deadline = Date.now() + waitMs;
    let acquiredLock;
    for (; ; ) {
      try {
        verifyHeldDirectoryPath(stateDirectory);
        mkdirPrivate(heldDirectoryPath(stateDirectory, ".state.lock"));
        acquiredLock = openLockDirectory(stateDirectory);
        try {
          writeLockIdentity(acquiredLock, LOCK_OWNER_FILE, identity);
          verifyVisibleLock(stateDirectory, acquiredLock);
          const owner = readLockIdentity(acquiredLock, LOCK_OWNER_FILE);
          if (owner.status !== "valid" || !sameLockIdentity(owner.identity, identity)) {
            const lost = new Error("state lock ownership changed during acquisition");
            lost.code = "EEXIST";
            throw lost;
          }
        } catch (error) {
          try {
            releaseLock(stateDirectory, acquiredLock, identity);
          } catch {
            try {
              removeIdentityFile(acquiredLock, LOCK_OWNER_FILE, identity);
            } catch {
            }
          }
          closeHeldDirectory(acquiredLock, invalidStateLock);
          acquiredLock = void 0;
          throw error;
        }
        break;
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        if (reclaimLock(stateDirectory, staleMs, identity)) continue;
        if (Date.now() >= deadline) throw new Error("timed out acquiring state lock");
        Atomics.wait(WAITER, 0, 0, LOCK_RETRY_MS);
      }
    }
    try {
      verifyHeldDirectoryPath(stateDirectory);
      const result = fn(stateDirectory);
      if (isThenable(result)) throw new TypeError(STATE_LOCK_CALLBACK_ERROR);
      return result;
    } finally {
      try {
        releaseLock(stateDirectory, acquiredLock, identity);
      } finally {
        closeHeldDirectory(acquiredLock, invalidStateLock);
      }
    }
  });
}
var SESSIONS_FILENAME = "session-state.json";
function validPrivateFileStat(stat, posix) {
  return stat.isFile() && Number.isSafeInteger(stat.size) && stat.size >= 0 && (!posix || stat.uid === process.getuid() && (stat.mode & 63) === 0);
}
function readPrivateBytesAt(directory, basename, maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new TypeError("local state JSON read limit must be a non-negative safe integer");
  }
  const posix = process.platform !== "win32";
  verifyHeldDirectory(directory);
  const file = heldDirectoryPath(directory, basename);
  let pathStat;
  try {
    pathStat = fs2.lstatSync(file);
    if (pathStat.isSymbolicLink() || !pathStat.isFile() || posix && pathStat.uid !== process.getuid()) throw new Error();
  } catch (error) {
    if (error?.code === "ENOENT") return void 0;
    throw new Error(LOCAL_STATE_READ_ERROR);
  }
  let descriptor;
  try {
    const flags = fs2.constants.O_RDONLY | (posix ? (fs2.constants.O_NOFOLLOW ?? 0) | (fs2.constants.O_NONBLOCK ?? 0) : 0);
    descriptor = fs2.openSync(file, flags);
  } catch (error) {
    if (error?.code === "ENOENT") return void 0;
    throw new Error(LOCAL_STATE_READ_ERROR);
  }
  let result;
  let failed = false;
  try {
    let before = fs2.fstatSync(descriptor);
    if (!before.isFile() || posix && before.uid !== process.getuid() || before.size > maxBytes || !sameIdentity2(pathStat, before)) {
      throw new Error();
    }
    if (posix && (before.mode & 63) !== 0) {
      fs2.fchmodSync(descriptor, PRIVATE_FILE_MODE);
      before = fs2.fstatSync(descriptor);
      const hardened = fs2.lstatSync(file);
      if (!validPrivateFileStat(before, posix) || hardened.isSymbolicLink() || !sameIdentity2(before, hardened) || !sameIdentity2(pathStat, before)) throw new Error();
      pathStat = hardened;
    }
    const buffer = Buffer.allocUnsafe(before.size);
    let offset = 0;
    while (offset < buffer.length) {
      const count = fs2.readSync(descriptor, buffer, offset, buffer.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    const after = fs2.fstatSync(descriptor);
    if (offset !== before.size || after.size !== before.size || after.dev !== before.dev || after.ino !== before.ino || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
      throw new Error();
    }
    result = buffer;
  } catch {
    failed = true;
  }
  try {
    fs2.closeSync(descriptor);
  } catch {
    failed = true;
  }
  try {
    verifyHeldDirectory(directory);
  } catch {
    failed = true;
  }
  if (failed) throw new Error(LOCAL_STATE_READ_ERROR);
  return result;
}
function parsePrivateJson(content) {
  if (content === void 0) return void 0;
  try {
    return JSON.parse(content.toString("utf8"));
  } catch {
    throw new Error(LOCAL_STATE_READ_ERROR);
  }
}
function stateMapFromStrictSnapshot(content) {
  const source = parsePrivateJson(content);
  if (source === void 0) return /* @__PURE__ */ Object.create(null);
  if (source == null || typeof source !== "object" || Array.isArray(source)) {
    throw new Error(LOCAL_STATE_READ_ERROR);
  }
  return stateMapFrom(source);
}
function stateMapFrom(source) {
  const output = /* @__PURE__ */ Object.create(null);
  if (source == null || typeof source !== "object" || Array.isArray(source)) return output;
  for (const key of Object.keys(source)) {
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) continue;
    Object.defineProperty(output, key, {
      value: descriptor.value,
      enumerable: true,
      configurable: true,
      writable: true
    });
  }
  return output;
}
function stateMapValue(map, key) {
  return Object.hasOwn(map, key) ? map[key] : void 0;
}
function setStateMapValue(map, key, value) {
  Object.defineProperty(map, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true
  });
}
function ownDataObject(source, expectedKeys, location) {
  if (source == null || typeof source !== "object" || Array.isArray(source)) {
    throw new TypeError(`${location} must be an object`);
  }
  const expected = new Set(expectedKeys);
  const keys = Reflect.ownKeys(source);
  if (keys.length !== expected.size || keys.some((key) => typeof key !== "string" || !expected.has(key))) {
    throw new TypeError(`${location} has invalid fields`);
  }
  const output = /* @__PURE__ */ Object.create(null);
  for (const key of expectedKeys) {
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
      throw new TypeError(`${location}.${key} must be an enumerable data property`);
    }
    output[key] = descriptor.value;
  }
  return output;
}
function dreamTaskType2(value) {
  if (!DREAM_TASK_TYPES2.has(value)) {
    throw new TypeError("Dream task type must be memory, profile, or skill");
  }
  return value;
}
function dreamId(value) {
  if (typeof value !== "string" || value.length === 0 || Buffer.byteLength(value, "utf8") > MAX_DREAM_ID_BYTES) {
    throw new TypeError("Dream ID must be a bounded non-empty string");
  }
  return value;
}
function dreamStatus(value) {
  if (!DREAM_STATUSES.has(value)) {
    throw new TypeError("Dream status is invalid");
  }
  return value;
}
function normalizePersistedDreamLastError(value) {
  if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > MAX_DREAM_ERROR_BYTES) {
    throw new TypeError("Dream last error must be a bounded string");
  }
  return safeErrorCategory(value, { allowEmpty: true });
}
function dreamOwnerId(value) {
  if (typeof value !== "string" || value.length === 0 || Buffer.byteLength(value, "utf8") > MAX_DREAM_OWNER_BYTES) {
    throw new TypeError("Dream lease ownerId must be a bounded non-empty string");
  }
  return value;
}
function dreamTargetTurn(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError("Dream target turn must be a positive safe integer");
  }
  return value;
}
function dreamClaimedAt(value) {
  if (!Number.isFinite(value) || value < 0) {
    throw new TypeError("Dream lease claimedAt must be a finite non-negative number");
  }
  return value;
}
function normalizeDreamLease(value, location = "Dream lease") {
  const source = ownDataObject(
    value,
    ["taskType", "ownerId", "targetTurn", "claimedAt"],
    location
  );
  return {
    taskType: dreamTaskType2(source.taskType),
    ownerId: dreamOwnerId(source.ownerId),
    targetTurn: dreamTargetTurn(source.targetTurn),
    claimedAt: dreamClaimedAt(source.claimedAt)
  };
}
function normalizeDreamPendingTargets(value, taskType = "memory") {
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Dream pending targets must be an object");
  }
  const keys = Reflect.ownKeys(value);
  if (keys.length > 1 || keys.some((key) => key !== taskType)) {
    throw new TypeError("Dream pending targets have invalid task types");
  }
  if (!keys.length) return void 0;
  const descriptor = Object.getOwnPropertyDescriptor(value, taskType);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
    throw new TypeError("Dream pending target must be an enumerable data property");
  }
  return { [taskType]: dreamTargetTurn(descriptor.value) };
}
function normalizeLegacyTranscriptEpoch(value, { nullable = false } = {}) {
  if (nullable && value === null) return null;
  if (typeof value !== "string" || !UUID_V4.test(value)) {
    throw new TypeError("legacy transcript epoch must be a UUID or null");
  }
  return value;
}
function normalizePendingLegacyReset(value) {
  const source = ownDataObject(
    value,
    ["legacyTranscriptEpoch", "cursor"],
    "pending legacy reset"
  );
  if (!Number.isSafeInteger(source.cursor) || source.cursor < 0) {
    throw new TypeError("pending legacy reset cursor must be a non-negative safe integer");
  }
  return {
    legacyTranscriptEpoch: normalizeLegacyTranscriptEpoch(source.legacyTranscriptEpoch),
    cursor: source.cursor
  };
}
function ownDataSubset(value, allowedKeys, location, { missing = false } = {}) {
  if (value === void 0 && missing) return /* @__PURE__ */ Object.create(null);
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${location} must be an object`);
  }
  const allowed = new Set(allowedKeys);
  const output = /* @__PURE__ */ Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.has(key)) {
      throw new TypeError(`${location} has invalid fields`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
      throw new TypeError(`${location}.${String(key)} must be an enumerable data property`);
    }
    output[key] = descriptor.value;
  }
  return output;
}
function nonNegativeSafeInteger(value, location) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${location} must be a non-negative safe integer`);
  }
  return value;
}
function normalizeDreamState(value, taskType) {
  const source = ownDataSubset(value, [
    "lastDreamTurn",
    "dreamId",
    "dreamStatus",
    "dreamLastError",
    "dreamLease",
    "pendingTarget"
  ], `Dream state for ${taskType}`);
  const state = {
    lastDreamTurn: Object.hasOwn(source, "lastDreamTurn") ? nonNegativeSafeInteger(source.lastDreamTurn, "last Dream turn") : 0
  };
  if (Object.hasOwn(source, "dreamId")) state.dreamId = dreamId(source.dreamId);
  if (Object.hasOwn(source, "dreamStatus")) {
    state.dreamStatus = dreamStatus(source.dreamStatus);
  }
  if (Object.hasOwn(source, "dreamLastError")) {
    state.dreamLastError = normalizePersistedDreamLastError(source.dreamLastError);
  }
  if (Object.hasOwn(source, "dreamLease")) {
    state.dreamLease = normalizeDreamLease(source.dreamLease);
    if (state.dreamLease.taskType !== taskType) {
      throw new TypeError("Dream lease task type must match its Dream state");
    }
  }
  if (Object.hasOwn(source, "pendingTarget")) {
    state.pendingTarget = dreamTargetTurn(source.pendingTarget);
  }
  return state;
}
function normalizeDreams(value) {
  const source = ownDataSubset(
    value,
    [...DREAM_TASK_TYPES2],
    "session dreams",
    { missing: true }
  );
  const dreams = /* @__PURE__ */ Object.create(null);
  for (const taskType of Object.keys(source)) {
    setStateMapValue(dreams, taskType, normalizeDreamState(source[taskType], taskType));
  }
  return dreams;
}
var LEGACY_DREAM_FIELDS = [
  "lastDreamTurn",
  "dreamId",
  "dreamStatus",
  "dreamLastError",
  "dreamLease",
  "dreamPendingTargets"
];
var SESSION_STATE_FIELDS = [
  "completedTurns",
  "dreams",
  "legacyTranscriptEpoch",
  "pendingLegacyReset",
  ...LEGACY_DREAM_FIELDS
];
function normalizeSessionState(value) {
  const source = ownDataSubset(
    value,
    SESSION_STATE_FIELDS,
    "session state",
    { missing: true }
  );
  const completedTurns = Object.hasOwn(source, "completedTurns") ? nonNegativeSafeInteger(source.completedTurns, "completed turns") : 0;
  const hasLegacyDream = LEGACY_DREAM_FIELDS.some((key) => Object.hasOwn(source, key));
  if (Object.hasOwn(source, "dreams") && hasLegacyDream) {
    throw new TypeError("session state cannot mix legacy Dream fields with dreams");
  }
  const state = {
    completedTurns,
    dreams: normalizeDreams(source.dreams)
  };
  if (hasLegacyDream) {
    const memory = {
      lastDreamTurn: Object.hasOwn(source, "lastDreamTurn") ? source.lastDreamTurn : 0,
      ...Object.hasOwn(source, "dreamId") ? { dreamId: source.dreamId } : {},
      ...Object.hasOwn(source, "dreamStatus") ? { dreamStatus: source.dreamStatus } : {},
      ...Object.hasOwn(source, "dreamLastError") ? { dreamLastError: source.dreamLastError } : {},
      ...Object.hasOwn(source, "dreamLease") ? { dreamLease: source.dreamLease } : {}
    };
    if (Object.hasOwn(source, "dreamPendingTargets")) {
      const pending = normalizeDreamPendingTargets(source.dreamPendingTargets, "memory");
      if (pending) memory.pendingTarget = pending.memory;
    }
    setStateMapValue(state.dreams, "memory", normalizeDreamState(memory, "memory"));
  }
  if (Object.hasOwn(source, "legacyTranscriptEpoch")) {
    state.legacyTranscriptEpoch = normalizeLegacyTranscriptEpoch(source.legacyTranscriptEpoch);
  }
  if (Object.hasOwn(source, "pendingLegacyReset")) {
    state.pendingLegacyReset = normalizePendingLegacyReset(source.pendingLegacyReset);
    if (state.pendingLegacyReset.legacyTranscriptEpoch !== state.legacyTranscriptEpoch) {
      throw new TypeError(
        "pending legacy reset epoch must match the legacy transcript epoch"
      );
    }
  }
  for (const taskType of Object.keys(state.dreams)) {
    const dream = state.dreams[taskType];
    if (dream.dreamLease?.targetTurn > state.completedTurns || dream.pendingTarget > state.completedTurns) {
      throw new TypeError("Dream lease targets cannot exceed completed turns");
    }
  }
  return state;
}
function sessionDreamState(state, taskType, { create = false } = {}) {
  const existing = stateMapValue(state.dreams, taskType);
  if (existing) return existing;
  const empty = { lastDreamTurn: 0 };
  if (create) setStateMapValue(state.dreams, taskType, empty);
  return empty;
}
function snapshotSessionDiagnosticsAt(directory) {
  return readPrivateBytesAt(directory, SESSIONS_FILENAME, MAX_SESSION_STATE_BYTES);
}
function sessionDiagnosticsFromSnapshot(snapshot, taskType = "memory") {
  dreamTaskType2(taskType);
  try {
    const sessions = stateMapFromStrictSnapshot(snapshot);
    const diagnostics = /* @__PURE__ */ Object.create(null);
    for (const sessionId of Object.keys(sessions)) {
      const state = normalizeSessionState(stateMapValue(sessions, sessionId));
      const dream = sessionDreamState(state, taskType);
      setStateMapValue(diagnostics, sessionId, {
        lastDreamRecord: dream.lastDreamTurn,
        ...Object.hasOwn(dream, "dreamId") ? { dreamId: dream.dreamId } : {},
        ...Object.hasOwn(dream, "dreamStatus") ? { status: dream.dreamStatus } : {},
        lastError: dream.dreamLastError ?? ""
      });
    }
    return diagnostics;
  } catch {
    throw new Error("invalid local session state");
  }
}

// src/core/capture-state.mjs
var CAPTURE_FILENAME = "capture-state.json";
var bytes2 = (value) => Buffer.byteLength(value, "utf8");
var CAPTURE_STATE_VERSION = 2;
var SAFE_MODES = /* @__PURE__ */ new Set(["conversation", "assistant_output"]);
var MAX_SESSION_ID_BYTES = 512;
var MAX_SESSION_TOKEN_BYTES = 512;
var MAX_RECORD_ID_BYTES = 512;
var MAX_MESSAGE_ID_BYTES = 512;
var MAX_CHUNK_GROUP_BYTES = 128;
var MAX_CLAIM_ID_BYTES = 512;
var MAX_RECORD_MESSAGES = 3e4;
var MAX_METADATA_KEYS = 16;
var MAX_METADATA_KEY_BYTES = 64;
var CHUNK_METADATA_KEYS = /* @__PURE__ */ new Set(["chunk_group_id", "chunk_index", "chunk_count"]);
var PERSISTED_ROOT_FIELDS = /* @__PURE__ */ new Set(["version", "sessions", "tokens"]);
var PERSISTED_SESSION_FIELDS = /* @__PURE__ */ new Set([
  "token",
  "nextSequence",
  "prompt",
  "metadata",
  "requiredMetadataKeys",
  "queue",
  "lastCapturedSequence",
  "uploadedRecords",
  "uploadedBatches",
  "capturePaused",
  "lastError"
]);
var PERSISTED_PROMPT_FIELDS = /* @__PURE__ */ new Set(["sequence", "content", "capturedAt"]);
var UTF8_DECODER2 = new TextDecoder2("utf-8", { fatal: true });
function isPlainObject(value) {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
function ownObject(value) {
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    return /* @__PURE__ */ Object.create(null);
  }
  const output = /* @__PURE__ */ Object.create(null);
  for (const [key, entry] of Object.entries(value)) output[key] = entry;
  return output;
}
function blankRoot() {
  return { sessions: /* @__PURE__ */ Object.create(null), tokens: /* @__PURE__ */ Object.create(null) };
}
function invalidState(detail) {
  return new Error(`invalid capture state: ${detail}`);
}
function base64Value(code) {
  if (code >= 65 && code <= 90) return code - 65;
  if (code >= 97 && code <= 122) return code - 97 + 26;
  if (code >= 48 && code <= 57) return code - 48 + 52;
  if (code === 43) return 62;
  if (code === 47) return 63;
  return -1;
}
function hasCanonicalBase64Shape(value) {
  if (value.length % 4 !== 0) return false;
  let contentLength = value.length;
  let padding = 0;
  if (value.endsWith("==")) padding = 2;
  else if (value.endsWith("=")) padding = 1;
  contentLength -= padding;
  for (let index = 0; index < contentLength; index += 1) {
    if (base64Value(value.charCodeAt(index)) < 0) return false;
  }
  for (let index = contentLength; index < value.length; index += 1) {
    if (value.charCodeAt(index) !== 61) return false;
  }
  if (padding === 2 && (base64Value(value.charCodeAt(contentLength - 1)) & 15) !== 0) {
    return false;
  }
  if (padding === 1 && (base64Value(value.charCodeAt(contentLength - 1)) & 3) !== 0) {
    return false;
  }
  return true;
}
function decodeContent(value) {
  if (typeof value !== "string" || !hasCanonicalBase64Shape(value)) {
    throw invalidState("encoded content is malformed");
  }
  const encodedBytes = Buffer.from(value, "base64");
  try {
    return UTF8_DECODER2.decode(encodedBytes);
  } catch {
    throw invalidState("encoded content is malformed");
  }
}
function optionalCounter(source, key, location, fallback = 0) {
  if (!Object.hasOwn(source, key)) return fallback;
  if (!Number.isSafeInteger(source[key]) || source[key] < 0) {
    throw invalidState(`${location}.${key} must be a non-negative safe integer`);
  }
  return source[key];
}
function rejectUnknownFields(source, allowed, location) {
  if (Reflect.ownKeys(source).some((key) => typeof key !== "string" || !allowed.has(key))) {
    throw invalidState("current schema has unknown fields");
  }
}
function normalizePersistedSession(source, location, { strict = false, encodedContent = false } = {}) {
  if (!isPlainObject(source)) throw invalidState(`${location} must be an object`);
  if (strict) rejectUnknownFields(source, PERSISTED_SESSION_FIELDS, location);
  if (Object.hasOwn(source, "token") && typeof source.token !== "string") {
    throw invalidState(`${location}.token must be a string`);
  }
  if (typeof source.token === "string" && source.token !== "") {
    try {
      validateSessionToken(source.token);
    } catch {
      throw invalidState(`${location}.token is malformed`);
    }
  }
  let prompt = null;
  if (Object.hasOwn(source, "prompt") && source.prompt != null) {
    if (strict && isPlainObject(source.prompt)) {
      rejectUnknownFields(source.prompt, PERSISTED_PROMPT_FIELDS, `${location}.prompt`);
    }
    if (!isPlainObject(source.prompt) || !Number.isSafeInteger(source.prompt.sequence) || source.prompt.sequence < 1 || typeof source.prompt.content !== "string" || !Number.isFinite(source.prompt.capturedAt) || source.prompt.capturedAt < 0) {
      throw invalidState(`${location}.prompt is malformed`);
    }
    prompt = {
      sequence: source.prompt.sequence,
      content: encodedContent ? decodeContent(source.prompt.content) : source.prompt.content,
      capturedAt: source.prompt.capturedAt
    };
  }
  let metadata = /* @__PURE__ */ Object.create(null);
  if (Object.hasOwn(source, "metadata")) {
    if (!isPlainObject(source.metadata)) {
      throw invalidState(`${location}.metadata must be an object`);
    }
    metadata = ownObject(source.metadata);
    const metadataEntries = Object.entries(metadata);
    if (metadataEntries.length > MAX_METADATA_KEYS || metadataEntries.some(([key]) => !key || bytes2(key) > MAX_METADATA_KEY_BYTES)) {
      throw invalidState(`${location}.metadata keys must be bounded`);
    }
    for (const [key, value] of metadataEntries) {
      if (typeof value !== "string" || !value.trim() || bytes2(value) > 1024) {
        throw invalidState(`${location}.metadata.${key} must be a non-empty bounded string`);
      }
    }
  }
  if (!Object.hasOwn(source, "requiredMetadataKeys")) {
    throw invalidState("required metadata identity is invalid");
  }
  if (!Array.isArray(source.requiredMetadataKeys) || source.requiredMetadataKeys.length > MAX_METADATA_KEYS) {
    throw invalidState("required metadata identity is invalid");
  }
  const uniqueKeys = /* @__PURE__ */ new Set();
  for (let index = 0; index < source.requiredMetadataKeys.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(
      source.requiredMetadataKeys,
      String(index)
    );
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value") || typeof descriptor.value !== "string" || !descriptor.value || bytes2(descriptor.value) > MAX_METADATA_KEY_BYTES || uniqueKeys.has(descriptor.value)) {
      throw invalidState("required metadata identity is invalid");
    }
    uniqueKeys.add(descriptor.value);
  }
  const requiredMetadataKeys = [...uniqueKeys].sort();
  if (requiredMetadataKeys.some((key, index) => source.requiredMetadataKeys[index] !== key)) {
    throw invalidState("required metadata identity is invalid");
  }
  let queue = [];
  if (Object.hasOwn(source, "queue")) {
    if (!Array.isArray(source.queue)) throw invalidState(`${location}.queue must be an array`);
    if (source.queue.length > MAX_CONFIGURED_PENDING_RECORDS) {
      throw invalidState(`${location}.queue must be bounded`);
    }
    let previousSequence = 0;
    const recordIds = /* @__PURE__ */ new Set();
    const messageIds = /* @__PURE__ */ new Set();
    for (let index = 0; index < source.queue.length; index += 1) {
      let record;
      try {
        record = canonicalizeRecord(source.queue[index], {
          allowOperationalFields: true,
          encodedContent
        });
      } catch (error) {
        throw invalidState(`${location}.queue[${index}] ${error.message}`);
      }
      if (record.sequence <= previousSequence) {
        throw invalidState(`${location}.queue records must have increasing sequences`);
      }
      if (recordIds.has(record.id)) {
        throw invalidState(`${location}.queue record ids must be unique`);
      }
      previousSequence = record.sequence;
      recordIds.add(record.id);
      for (const message of record.messages) {
        if (messageIds.has(message.messageId)) {
          throw invalidState(`${location}.queue messageIds must be unique`);
        }
        messageIds.add(message.messageId);
      }
      queue.push(record);
    }
  }
  if (Object.hasOwn(source, "capturePaused") && typeof source.capturePaused !== "boolean") {
    throw invalidState(`${location}.capturePaused must be a boolean`);
  }
  if (Object.hasOwn(source, "lastError") && typeof source.lastError !== "string") {
    throw invalidState(`${location}.lastError must be a string`);
  }
  const queueSequence = queue.at(-1)?.sequence ?? 0;
  const lastCapturedSequence = optionalCounter(
    source,
    "lastCapturedSequence",
    location,
    queueSequence
  );
  const minimumNextSequence = Math.max(
    lastCapturedSequence,
    prompt?.sequence ?? 0
  );
  const nextSequence = optionalCounter(source, "nextSequence", location, minimumNextSequence);
  if (nextSequence < minimumNextSequence || queue.some((record) => record.sequence > lastCapturedSequence)) {
    throw invalidState(`${location} sequence counters are inconsistent with its queue`);
  }
  return {
    token: typeof source.token === "string" ? source.token : "",
    nextSequence,
    prompt,
    metadata,
    requiredMetadataKeys,
    queue,
    lastCapturedSequence,
    uploadedRecords: optionalCounter(source, "uploadedRecords", location),
    uploadedBatches: optionalCounter(source, "uploadedBatches", location),
    capturePaused: source.capturePaused === true,
    lastError: typeof source.lastError === "string" ? safeErrorCategory(source.lastError, { allowEmpty: true }) : ""
  };
}
function normalizePersistedRoot(value, { strict = false } = {}) {
  if (!isPlainObject(value)) throw invalidState("root must be an object");
  if (strict) rejectUnknownFields(value, PERSISTED_ROOT_FIELDS, "root");
  if (!Object.hasOwn(value, "version") || value.version !== CAPTURE_STATE_VERSION) {
    throw invalidState("version is unsupported");
  }
  const encodedContent = true;
  if (Object.hasOwn(value, "sessions") && !isPlainObject(value.sessions)) {
    throw invalidState("sessions must be an object");
  }
  if (Object.hasOwn(value, "tokens") && !isPlainObject(value.tokens)) {
    throw invalidState("tokens must be an object");
  }
  const root = blankRoot();
  for (const [sessionId, source] of Object.entries(value.sessions ?? {})) {
    try {
      validateSessionId(sessionId);
    } catch {
      throw invalidState("session mapping contains an invalid identifier");
    }
    root.sessions[sessionId] = normalizePersistedSession(
      source,
      `sessions.${sessionId}`,
      { strict, encodedContent }
    );
  }
  for (const [token, sessionId] of Object.entries(value.tokens ?? {})) {
    try {
      validateSessionToken(token);
      validateSessionId(sessionId);
    } catch {
      throw invalidState("token mapping is malformed");
    }
    if (!Object.hasOwn(root.sessions, sessionId)) {
      throw invalidState("token mapping does not identify a stored session");
    }
    if (root.sessions[sessionId].token !== token) {
      throw invalidState("token mapping does not match its stored session");
    }
    root.tokens[token] = sessionId;
  }
  for (const [sessionId, session] of Object.entries(root.sessions)) {
    if (session.token && (!Object.hasOwn(root.tokens, session.token) || root.tokens[session.token] !== sessionId)) {
      throw invalidState(`sessions.${sessionId}.token has no matching mapping`);
    }
  }
  return root;
}
function captureRootFromStrictSnapshot(snapshot) {
  if (snapshot === void 0) return blankRoot();
  let parsed;
  try {
    parsed = JSON.parse(snapshot.toString("utf8"));
  } catch {
    throw new Error("cannot read capture state JSON");
  }
  return normalizePersistedRoot(parsed, { strict: true });
}
function requiredMetadataKeysFromSchema(schema) {
  if (schema == null || typeof schema !== "object" || Array.isArray(schema)) {
    throw new TypeError("metadata schema must be a bounded object");
  }
  const schemaKeys = Reflect.ownKeys(schema);
  if (schemaKeys.length > MAX_METADATA_KEYS || schemaKeys.some((key) => typeof key !== "string" || !key || bytes2(key) > MAX_METADATA_KEY_BYTES)) {
    throw new TypeError("metadata schema keys must be bounded");
  }
  return schemaKeys.filter((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(schema, key);
    return descriptor?.enumerable === true && Object.hasOwn(descriptor, "value") && descriptor.value?.required === true;
  }).sort();
}
function assertRequiredMetadataIdentity(session, requiredMetadataKeys) {
  if (session.requiredMetadataKeys.length !== requiredMetadataKeys.length || session.requiredMetadataKeys.some((key, index) => key !== requiredMetadataKeys[index])) {
    throw new Error("metadata schema conflicts with fixed required keys");
  }
}
function queueBytes(queue) {
  return queue.reduce((total, record) => total + (Array.isArray(record?.messages) ? record.messages : []).reduce(
    (sum, message) => sum + bytes2(message?.content),
    0
  ), 0);
}
function dataValues(value, allowedKeys, requiredKeys, location) {
  if (!isPlainObject(value)) throw new TypeError(`${location} must be a plain object`);
  const output = /* @__PURE__ */ Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowedKeys.has(key)) {
      throw new TypeError(`${location} has an unknown field`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
      throw new TypeError(`${location}.${key} must be an enumerable data property`);
    }
    output[key] = descriptor.value;
  }
  for (const key of requiredKeys) {
    if (!Object.hasOwn(output, key)) throw new TypeError(`${location}.${key} is required`);
  }
  return output;
}
function canonicalizeMetadata(metadata) {
  if (!isPlainObject(metadata)) {
    throw new TypeError("record message metadata must be a plain object");
  }
  const output = /* @__PURE__ */ Object.create(null);
  const keys = Reflect.ownKeys(metadata);
  if (keys.length !== 0 && (keys.length !== CHUNK_METADATA_KEYS.size || keys.some((key) => typeof key !== "string" || !CHUNK_METADATA_KEYS.has(key)))) {
    throw new TypeError("record message metadata must contain only complete chunk fields");
  }
  for (const key of keys) {
    if (typeof key !== "string") {
      throw new TypeError("record message metadata keys must be strings");
    }
    const descriptor = Object.getOwnPropertyDescriptor(metadata, key);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value") || typeof descriptor.value !== "string") {
      throw new TypeError("record message metadata must contain enumerable string values");
    }
    output[key] = descriptor.value;
  }
  if (keys.length === 0) return output;
  const group = output.chunk_group_id;
  const indexText = output.chunk_index;
  const countText = output.chunk_count;
  if (!group || bytes2(group) > MAX_CHUNK_GROUP_BYTES) {
    throw new TypeError("record chunk_group_id must be a bounded non-empty string");
  }
  if (!/^(0|[1-9]\d*)$/.test(indexText) || !/^[1-9]\d*$/.test(countText)) {
    throw new TypeError("record chunk index and count must be canonical integers");
  }
  const index = Number(indexText);
  const count = Number(countText);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || index >= count) {
    throw new TypeError("record chunk index must be less than its safe chunk count");
  }
  return output;
}
function canonicalizeMessage(message, { encodedContent = false } = {}) {
  const values = dataValues(
    message,
    /* @__PURE__ */ new Set(["role", "content", "messageId", "metadata"]),
    ["role", "content", "messageId"],
    "record message"
  );
  if (values.role !== "user" && values.role !== "assistant") {
    throw new TypeError("record message role must be user or assistant");
  }
  if (typeof values.content !== "string") {
    throw new TypeError("record message content must be a string");
  }
  if (typeof values.messageId !== "string" || values.messageId.length === 0 || bytes2(values.messageId) > MAX_MESSAGE_ID_BYTES) {
    throw new TypeError("record messageId must be a bounded non-empty string");
  }
  const output = Object.assign(/* @__PURE__ */ Object.create(null), {
    role: values.role,
    content: encodedContent ? decodeContent(values.content) : values.content,
    messageId: values.messageId
  });
  if (Object.hasOwn(values, "metadata")) {
    output.metadata = canonicalizeMetadata(values.metadata);
  }
  return output;
}
function canonicalizeMessages(messages, { encodedContent = false } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new TypeError("record messages must be a non-empty array");
  }
  if (messages.length > MAX_RECORD_MESSAGES) {
    throw new TypeError("record messages must be a bounded non-empty array");
  }
  const allowedKeys = /* @__PURE__ */ new Set(["length"]);
  for (let index = 0; index < messages.length; index += 1) allowedKeys.add(String(index));
  for (const key of Reflect.ownKeys(messages)) {
    if (typeof key !== "string" || !allowedKeys.has(key)) {
      throw new TypeError("record messages array has an unknown field");
    }
  }
  const output = [];
  for (let index = 0; index < messages.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(messages, String(index));
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
      throw new TypeError("record messages must contain only data elements");
    }
    output.push(canonicalizeMessage(descriptor.value, { encodedContent }));
  }
  return output;
}
function canonicalizeRecord(record, { allowOperationalFields = false, encodedContent = false } = {}) {
  const allowedKeys = /* @__PURE__ */ new Set(["id", "sequence", "mode", "capturedAt", "messages"]);
  if (allowOperationalFields) {
    allowedKeys.add("claimId");
    allowedKeys.add("claimedAt");
  }
  const values = dataValues(
    record,
    allowedKeys,
    ["id", "sequence", "mode", "capturedAt", "messages"],
    "record"
  );
  if (typeof values.id !== "string" || values.id.length === 0 || bytes2(values.id) > MAX_RECORD_ID_BYTES) {
    throw new TypeError("record id must be a bounded non-empty string");
  }
  if (!Number.isSafeInteger(values.sequence) || values.sequence < 1) {
    throw new TypeError("record sequence must be a positive safe integer");
  }
  if (!Number.isFinite(values.capturedAt) || values.capturedAt < 0) {
    throw new TypeError("record capturedAt must be a finite non-negative number");
  }
  if (!SAFE_MODES.has(values.mode)) {
    throw new TypeError("record mode must be conversation or assistant_output");
  }
  const messages = canonicalizeMessages(values.messages, { encodedContent });
  const messageIds = /* @__PURE__ */ new Set();
  for (const message of messages) {
    if (messageIds.has(message.messageId)) {
      throw new TypeError("record messageIds must be unique");
    }
    messageIds.add(message.messageId);
  }
  const output = Object.assign(/* @__PURE__ */ Object.create(null), {
    id: values.id,
    sequence: values.sequence,
    mode: values.mode,
    capturedAt: values.capturedAt,
    messages
  });
  const hasClaimId = Object.hasOwn(values, "claimId");
  const hasClaimedAt = Object.hasOwn(values, "claimedAt");
  if (hasClaimId !== hasClaimedAt) {
    throw new TypeError("record claim fields must appear together");
  }
  if (hasClaimId) {
    validateClaimId(values.claimId);
    if (!Number.isFinite(values.claimedAt) || values.claimedAt < 0) {
      throw new TypeError("record claimedAt must be a finite non-negative number");
    }
    output.claimId = values.claimId;
    output.claimedAt = values.claimedAt;
  }
  return output;
}
function validateSessionId(sessionId) {
  if (typeof sessionId !== "string" || sessionId.trim().length === 0) {
    throw new TypeError("sessionId must be a non-empty string");
  }
  if (bytes2(sessionId) > MAX_SESSION_ID_BYTES) {
    throw new TypeError("sessionId must be a bounded non-empty string");
  }
}
function validateSessionToken(token) {
  if (typeof token !== "string" || token.trim().length === 0) {
    throw new TypeError("session token must be a non-empty string");
  }
  if (bytes2(token) > MAX_SESSION_TOKEN_BYTES) {
    throw new TypeError("session token must be a bounded non-empty string");
  }
}
function validateClaimId(claimId) {
  if (typeof claimId !== "string" || claimId.length === 0 || bytes2(claimId) > MAX_CLAIM_ID_BYTES) {
    throw new TypeError("claimId must be a bounded non-empty string");
  }
}
function diagnosticWindow(now, retentionHours) {
  if (typeof now !== "number" || !Number.isFinite(now) || now < 0) {
    throw new TypeError("diagnostic now must be a finite non-negative number");
  }
  if (typeof retentionHours !== "number" || !Number.isFinite(retentionHours) || retentionHours <= 0) {
    throw new TypeError("retention hours must be a finite positive number");
  }
  const retentionMs = retentionHours * 60 * 60 * 1e3;
  if (!Number.isFinite(retentionMs)) {
    throw new TypeError("retention hours must be a finite positive number");
  }
  return { now, retentionMs };
}
function summarizeCaptureRoot(root, schema, { now, retentionMs }) {
  const requiredMetadataKeys = requiredMetadataKeysFromSchema(schema ?? {});
  const sessions = Object.entries(root.sessions).sort(([left], [right]) => left.localeCompare(right)).map(([sessionId, rawSession]) => {
    const session = rawSession;
    assertRequiredMetadataIdentity(session, requiredMetadataKeys);
    return {
      sessionId,
      resolvedKeys: Object.keys(session.metadata).sort(),
      unresolvedRequiredKeys: requiredMetadataKeys.filter((key) => !Object.hasOwn(session.metadata, key)),
      pendingRecords: session.queue.length,
      pendingBytes: queueBytes(session.queue),
      expiredPendingRecords: session.queue.filter((record) => Number.isFinite(record?.capturedAt) && now - record.capturedAt >= retentionMs).length,
      uploadedRecords: session.uploadedRecords,
      uploadedBatches: session.uploadedBatches,
      capturePaused: session.capturePaused,
      lastError: session.lastError
    };
  });
  return { sessions };
}
function summarizeLocalDiagnostics(dir, schema, { taskType = "memory", now = Date.now(), retentionHours = 168 } = {}) {
  const window = diagnosticWindow(now, retentionHours);
  const snapshots = withStateLock(dir, (anchoredDir) => {
    return {
      dreams: snapshotSessionDiagnosticsAt(anchoredDir),
      capture: readPrivateBytesAt(anchoredDir, CAPTURE_FILENAME, MAX_CAPTURE_STATE_BYTES)
    };
  });
  const dreams = sessionDiagnosticsFromSnapshot(snapshots.dreams, taskType);
  const capture = summarizeCaptureRoot(
    captureRootFromStrictSnapshot(snapshots.capture),
    schema,
    window
  );
  for (const session of capture.sessions) {
    session.dream = Object.hasOwn(dreams, session.sessionId) ? dreams[session.sessionId] : { lastDreamRecord: 0, lastError: "" };
  }
  return capture;
}

// bin/cli.mjs
var RUN_ID = () => `cli-${process.pid}-${Math.floor(Date.now() / 1e3)}`;
var DREAM_ARGUMENT_ERRORS = /* @__PURE__ */ new Map([
  [
    "Dream task type must be memory, profile, or skill",
    "dream --task-type must be memory, profile, or skill\n"
  ],
  [
    "Dream instructions must not exceed 4000 UTF-8 bytes",
    "dream --instructions exceeds 4000 bytes\n"
  ],
  [
    "Dream apply mode must be proposal or safe_auto",
    "dream --apply-mode must be proposal or safe_auto\n"
  ]
]);
function dreamOptionsFromArgs(args) {
  const values = canonicalDreamArguments(args);
  const options = {};
  if (Object.hasOwn(values, "task-type")) options.taskType = values["task-type"];
  if (Object.hasOwn(values, "instructions")) options.instructions = values.instructions;
  if (Object.hasOwn(values, "apply-mode")) options.applyMode = values["apply-mode"];
  if (Object.hasOwn(values, "wait")) options.wait = values.wait;
  return { options: validateDreamOptions(options), values };
}
async function cmdSearch(args, { client, config }) {
  await ensureMemoryStore(client, config);
  const scope = readScope(config, { uid: args.uid });
  const topK = args["top-k"] != null ? Number(args["top-k"]) : config.searchTopK;
  const cfg = { ...config, enableRerank: args["no-rerank"] ? false : config.enableRerank };
  const { results } = await searchMemories(client, cfg, { query: args._[0] ?? "", scope, topK });
  return { results, text: formatResults(results, { includeScores: config.includeScores }) };
}
async function cmdAdd(args, { client, config }) {
  await ensureMemoryStore(client, config);
  const scope = writeScope(config, { sessionId: RUN_ID(), uid: args.uid });
  await addMemories(client, config, { text: args._[0] ?? "", scope, sync: !!args.sync });
  return { ok: true, scope };
}
async function cmdDoctor(args, { client, config, stateDir: stateDir2 = stateDir() }) {
  const values = canonicalDreamArguments(args);
  if (Object.hasOwn(values, "uid") && typeof values.uid !== "string") {
    throw new TypeError("doctor uid must be a string");
  }
  const taskType = config.dream?.taskType ?? "memory";
  let capture;
  try {
    capture = summarizeLocalDiagnostics(
      stateDir2,
      config.writeback?.dynamicMetadata ?? {},
      {
        taskType,
        retentionHours: config.writeback?.pendingRetentionHours ?? 168
      }
    );
  } catch (error) {
    throw categorizedError("local diagnostics failed", error, "LocalDiagnosticsError");
  }
  const result = {
    ok: false,
    endpoint: config.endpoint,
    instanceName: config.instanceName,
    writebackMode: config.writeback?.mode ?? "legacy_transcript",
    dreamTaskType: taskType,
    dreamConfigError: config.dream?.configError ?? "",
    store: null,
    sample: [],
    sampleCount: 0,
    capture
  };
  try {
    await ensureMemoryStore(client, config);
    await client.getMemoryStore({ memoryStoreName: config.storeName });
    result.store = { memoryStoreName: config.storeName };
    const scope = readScope(config, { uid: values.uid });
    const list = await client.listMemories({ memoryStoreName: config.storeName, scope, limit: 3 });
    const samples = list?.memories ?? list?.results;
    result.sampleCount = Array.isArray(samples) ? samples.length : 0;
  } catch (error) {
    throw categorizedError("remote diagnostics failed", error, "RemoteDiagnosticsError");
  }
  result.ok = true;
  return result;
}
async function cmdDream(args, { client, config }) {
  const { options, values } = dreamOptionsFromArgs(args);
  await ensureMemoryStore(client, config);
  const tenantScope = readScope(config, { uid: values.uid });
  return runDream(client, config, {
    scopes: [tenantScope],
    ...options
  });
}
var COMMANDS = { search: cmdSearch, add: cmdAdd, doctor: cmdDoctor, dream: cmdDream };
async function main(argv = process.argv.slice(2)) {
  const logger = makeLogger("tablestore-memory-cli");
  const [cmd, ...rest] = argv;
  if (!cmd || !COMMANDS[cmd]) {
    process.stderr.write("usage: tablestore-memory <search|add|doctor|dream> [args]\n");
    process.exit(cmd ? 1 : 0);
    return;
  }
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      uid: { type: "string" },
      "top-k": { type: "string" },
      "no-rerank": { type: "boolean" },
      sync: { type: "boolean" },
      "task-type": { type: "string" },
      instructions: { type: "string" },
      "apply-mode": { type: "string" },
      wait: { type: "boolean" },
      quiet: { type: "boolean", short: "q" }
    }
  });
  const { ok, config, error } = resolveConfig(process.env, loadFileConfig());
  if (!ok) {
    process.stderr.write(`config error: ${error}
`);
    process.exit(2);
    return;
  }
  if (cmd === "dream") {
    try {
      dreamOptionsFromArgs(values);
    } catch (e) {
      const message = DREAM_ARGUMENT_ERRORS.get(e?.message);
      if (!message) throw e;
      process.stderr.write(message);
      process.exit(1);
      return;
    }
  }
  try {
    const client = await createClient(config);
    const out = await COMMANDS[cmd]({ ...values, _: positionals }, { client, config });
    process.stdout.write(JSON.stringify(values.quiet ? out.results ?? out : out, null, 2) + "\n");
  } catch (e) {
    if (cmd === "dream" || cmd === "doctor") {
      logger.error(`${cmd} failed: ${safeErrorCategory(e)}`);
    } else logger.error(`${cmd} failed: ${e?.message || e}`);
    process.exit(1);
    return;
  }
}
var isCliEntry = false;
try {
  isCliEntry = typeof process.argv[1] === "string" && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
} catch {
}
if (isCliEntry) main();
export {
  cmdAdd,
  cmdDoctor,
  cmdDream,
  cmdSearch,
  main
};
