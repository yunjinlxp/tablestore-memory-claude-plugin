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

// src/hooks/writeback.mjs
import fs3 from "node:fs";
import { randomUUID as randomUUID4 } from "node:crypto";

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

// src/core/add.mjs
import { randomUUID } from "node:crypto";

// src/core/capture.mjs
import { createHash as createHash2 } from "node:crypto";
var MAX_ADD_MESSAGES = 20;
var MAX_ADD_BYTES = 32e3;
var MAX_METADATA_INSTRUCTION_BYTES = 12 * 1024;
var RESERVED_CHUNK_METADATA = ["chunk_group_id", "chunk_index", "chunk_count"];
var MAX_CAPTURE_IDENTIFIER_BYTES = 512;
var bytes = (value) => Buffer.byteLength(String(value ?? ""), "utf8");
function recordIdFor(sessionId, sequence) {
  const composite = `${sessionId}:${sequence}`;
  if (bytes(composite) <= MAX_CAPTURE_IDENTIFIER_BYTES) return composite;
  const digest = createHash2("sha256").update("capture-record-id\0").update(JSON.stringify([sessionId, sequence])).digest("hex");
  return `r:${digest}:${sequence}`;
}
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
function buildCapturedRecord({
  sessionId,
  sequence,
  mode,
  prompt = "",
  finalOutput = "",
  capturedAt = Date.now()
}) {
  const output = String(finalOutput ?? "");
  const trustedPrompt = String(prompt ?? "");
  const validSessionId = typeof sessionId === "string" && sessionId.trim().length > 0;
  const validMode = mode === "conversation" || mode === "assistant_output";
  if (!validSessionId || !validMode || !Number.isSafeInteger(sequence) || sequence < 1 || !output.trim()) {
    return null;
  }
  const raw = mode === "assistant_output" ? [{ role: "assistant", content: output }] : [
    { role: "user", content: trustedPrompt },
    { role: "assistant", content: output }
  ];
  if (raw.some((message) => !message.content.trim())) return null;
  const id = recordIdFor(sessionId, sequence);
  return {
    id,
    sequence,
    mode,
    capturedAt,
    messages: raw.flatMap((message, index) => splitMessageForRecord(message, id, index))
  };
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
var bytes2 = (s) => Buffer.byteLength(String(s ?? ""), "utf8");
function truncateUtf8(value, maxBytes) {
  const text = String(value ?? "");
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 192) === 128) end--;
  return buf.subarray(0, end).toString("utf8");
}
function normalizeMessage(message, maxBytes) {
  const content = truncateUtf8(message?.content, maxBytes);
  return content === message?.content ? message : { ...message, content };
}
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
function fitCompletedTurn(messages, maxBytes) {
  const normalized = messages.map((message) => normalizeMessage(message, maxBytes));
  const sizes = normalized.map((message) => bytes2(message.content));
  if (sizes[0] + sizes[1] <= maxBytes) return normalized;
  const half = Math.floor(maxBytes / 2);
  let budgets;
  if (sizes[0] <= half) {
    budgets = [sizes[0], maxBytes - sizes[0]];
  } else if (sizes[1] <= maxBytes - half) {
    budgets = [maxBytes - sizes[1], sizes[1]];
  } else {
    budgets = [half, maxBytes - half];
  }
  return normalized.map((message, index) => normalizeMessage(message, budgets[index]));
}
function chunkCompletedTurns(messages, maxCount = 20, maxBytes = 32e3) {
  const batches = [];
  let current = [];
  let currentBytes = 0;
  for (let i = 0; i + 1 < messages.length; i += 2) {
    const turn = fitCompletedTurn(messages.slice(i, i + 2), maxBytes);
    const turnBytes = turn.reduce((total, message) => total + bytes2(message.content), 0);
    if (current.length && (current.length + turn.length > maxCount || currentBytes + turnBytes > maxBytes)) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(...turn);
    currentBytes += turnBytes;
  }
  if (current.length) batches.push(current);
  return batches;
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

// src/core/capture-state.mjs
import path3 from "node:path";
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
function isCategorizedError(error, prefix) {
  try {
    return dataProperty(error, SAFE_CATEGORIZED_ERROR) === prefix && isSafeErrorCategory(dataProperty(error, "category"));
  } catch {
    return false;
  }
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
var MAX_STATE_TEMP_ATTEMPTS = 8;
var MAX_SESSION_STATE_BYTES = 8 * 1024 * 1024;
var LOCAL_STATE_READ_ERROR = "cannot read local state JSON";
var LOCAL_STATE_DIRECTORY_ERROR = "invalid local state directory";
var LOCAL_STATE_LOCK_ERROR = "invalid state lock";
var STATE_DIRECTORY_CALLBACK_ERROR = "state directory callback must be synchronous";
var STATE_LOCK_CALLBACK_ERROR = "state lock callback must be synchronous";
var STATE_SIZE_ERROR = /* @__PURE__ */ Symbol("stateSizeError");
var HELD_DIRECTORIES = /* @__PURE__ */ new WeakMap();
var DREAM_TASK_TYPES = /* @__PURE__ */ new Set(["memory", "profile", "skill"]);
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
function stateSizeError() {
  const error = new RangeError("local state JSON exceeds its durable size limit");
  error[STATE_SIZE_ERROR] = true;
  return error;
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
function readJson(file, { maxBytes = MAX_SESSION_STATE_BYTES } = {}) {
  const source = readPrivateJson(file, maxBytes);
  return source === void 0 ? {} : source;
}
function stateTempFlags() {
  return fs2.constants.O_WRONLY | fs2.constants.O_CREAT | fs2.constants.O_EXCL | (process.platform !== "win32" ? fs2.constants.O_NOFOLLOW ?? 0 : 0);
}
function openStateTempAt(directory, basename) {
  for (let attempt = 0; attempt < MAX_STATE_TEMP_ATTEMPTS; attempt += 1) {
    const temporary = `${basename}.tmp.${process.pid}.${randomUUID2()}`;
    const temporaryPath = heldDirectoryPath(directory, temporary);
    let descriptor;
    try {
      descriptor = fs2.openSync(temporaryPath, stateTempFlags(), PRIVATE_FILE_MODE);
      return {
        descriptor,
        identity: fs2.fstatSync(descriptor),
        temporary
      };
    } catch (error) {
      if (descriptor !== void 0) {
        try {
          fs2.closeSync(descriptor);
        } catch {
        }
      }
      if (error?.code === "EEXIST") continue;
      throw error;
    }
  }
  throw new Error("cannot create local state temporary file");
}
function removeOwnedStateTempAt(directory, temporary, identity) {
  try {
    const temporaryPath = heldDirectoryPath(directory, temporary);
    const current = fs2.lstatSync(temporaryPath);
    if (!sameIdentity2(current, identity)) return;
    fs2.unlinkSync(temporaryPath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}
function writeJsonAt(directory, basename, obj, { maxBytes = MAX_SESSION_STATE_BYTES } = {}) {
  if (maxBytes !== Number.POSITIVE_INFINITY && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) {
    throw new TypeError("local state JSON size limit must be a non-negative safe integer");
  }
  let serialized;
  try {
    serialized = JSON.stringify(obj, null, 2);
  } catch (error) {
    if (maxBytes !== Number.POSITIVE_INFINITY && error instanceof RangeError) {
      throw stateSizeError();
    }
    throw error;
  }
  if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
    throw stateSizeError();
  }
  verifyHeldDirectory(directory);
  const { descriptor, identity: temporaryIdentity, temporary } = openStateTempAt(
    directory,
    basename
  );
  let descriptorOpen = true;
  let failure;
  try {
    if (process.platform !== "win32") fs2.fchmodSync(descriptor, PRIVATE_FILE_MODE);
    fs2.writeFileSync(descriptor, serialized, { encoding: "utf8" });
    fs2.closeSync(descriptor);
    descriptorOpen = false;
  } catch (error) {
    failure = error;
  }
  if (descriptorOpen) {
    try {
      fs2.closeSync(descriptor);
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) {
    try {
      removeOwnedStateTempAt(directory, temporary, temporaryIdentity);
    } catch {
    }
    throw failure;
  }
  try {
    verifyHeldDirectory(directory);
    const temporaryPath = heldDirectoryPath(directory, temporary);
    const current = fs2.lstatSync(temporaryPath);
    if (!validPrivateFileStat(current, process.platform !== "win32") || !sameIdentity2(current, temporaryIdentity)) {
      throw new Error("local state temporary file identity changed");
    }
    fs2.renameSync(temporaryPath, heldDirectoryPath(directory, basename));
    verifyHeldDirectory(directory);
  } catch (error) {
    try {
      removeOwnedStateTempAt(directory, temporary, temporaryIdentity);
    } catch {
    }
    throw error;
  }
}
function isStateSizeError(error) {
  try {
    return error?.[STATE_SIZE_ERROR] === true;
  } catch {
    return false;
  }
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
var CURSORS_FILENAME = "writeback-state.json";
var SESSIONS_FILENAME = "session-state.json";
var sessionsFile = (dir) => path2.join(dir, SESSIONS_FILENAME);
function writeSessionState(directory, sessions) {
  writeJsonAt(directory, SESSIONS_FILENAME, sessions, { maxBytes: MAX_SESSION_STATE_BYTES });
}
function readStateMap(file) {
  const source = readJson(file, { maxBytes: MAX_SESSION_STATE_BYTES });
  if (source == null || typeof source !== "object" || Array.isArray(source)) {
    throw new Error(LOCAL_STATE_READ_ERROR);
  }
  return stateMapFrom(source);
}
function readStateMapAt(directory, basename) {
  const source = readPrivateJsonAt(directory, basename, MAX_SESSION_STATE_BYTES);
  if (source == null || typeof source !== "object" || Array.isArray(source)) {
    if (source === void 0) return /* @__PURE__ */ Object.create(null);
    throw new Error(LOCAL_STATE_READ_ERROR);
  }
  return stateMapFrom(source);
}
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
function readPrivateBytes(file, maxBytes) {
  const dir = path2.dirname(file);
  const basename = path2.basename(file);
  try {
    return withOpenedStateDirectory(
      dir,
      {
        create: false,
        missing: true,
        migrateLegacy: true,
        pathMismatchErrorFactory: () => new Error(LOCAL_STATE_READ_ERROR)
      },
      (directory) => readPrivateBytesAt(directory, basename, maxBytes)
    );
  } catch (error) {
    if (error?.message === LOCAL_STATE_DIRECTORY_ERROR) throw error;
    if (error?.message === LOCAL_STATE_READ_ERROR) throw error;
    throw new Error(LOCAL_STATE_READ_ERROR);
  }
}
function parsePrivateJson(content) {
  if (content === void 0) return void 0;
  try {
    return JSON.parse(content.toString("utf8"));
  } catch {
    throw new Error(LOCAL_STATE_READ_ERROR);
  }
}
function readPrivateJson(file, maxBytes) {
  return parsePrivateJson(readPrivateBytes(file, maxBytes));
}
function readPrivateJsonAt(directory, basename, maxBytes) {
  return parsePrivateJson(readPrivateBytesAt(directory, basename, maxBytes));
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
function dreamTaskType(value) {
  if (!DREAM_TASK_TYPES.has(value)) {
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
function dreamLastError(value) {
  if (value !== "" && !isSafeErrorCategory(value)) {
    throw new TypeError("Dream last error must be empty or a safe category");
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
function dreamLeaseTtl(value) {
  if (!Number.isFinite(value) || value <= 0) {
    throw new TypeError("Dream lease TTL must be a finite positive number");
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
    taskType: dreamTaskType(source.taskType),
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
function canonicalDreamClaimOptions(options) {
  const source = ownDataObject(
    options,
    ["taskType", "ownerId", "targetTurn", "now", "leaseTtlMs"],
    "Dream claim options"
  );
  return {
    taskType: dreamTaskType(source.taskType),
    ownerId: dreamOwnerId(source.ownerId),
    targetTurn: dreamTargetTurn(source.targetTurn),
    now: dreamClaimedAt(source.now),
    leaseTtlMs: dreamLeaseTtl(source.leaseTtlMs)
  };
}
function canonicalDreamOwnerOptions(options, { completion = false, renewal = false } = {}) {
  const requiredKeys = completion ? ["taskType", "ownerId", "targetTurn", "dreamId", "now"] : renewal ? ["taskType", "ownerId", "targetTurn", "now"] : ["taskType", "ownerId", "targetTurn"];
  const optionalKeys = completion ? ["dreamStatus", "dreamLastError"] : [];
  if (options == null || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("Dream lease options must be an object");
  }
  const allowed = /* @__PURE__ */ new Set([...requiredKeys, ...optionalKeys]);
  const keys = Reflect.ownKeys(options);
  if (requiredKeys.some((key) => !keys.includes(key)) || keys.some((key) => typeof key !== "string" || !allowed.has(key))) {
    throw new TypeError("Dream lease options have invalid fields");
  }
  const source = /* @__PURE__ */ Object.create(null);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(options, key);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
      throw new TypeError(`Dream lease options.${key} must be an enumerable data property`);
    }
    source[key] = descriptor.value;
  }
  const canonical = {
    taskType: dreamTaskType(source.taskType),
    ownerId: dreamOwnerId(source.ownerId),
    targetTurn: dreamTargetTurn(source.targetTurn)
  };
  if (completion) {
    if (source.dreamId != null) canonical.dreamId = dreamId(source.dreamId);
    if (Object.hasOwn(source, "dreamStatus")) {
      canonical.dreamStatus = dreamStatus(source.dreamStatus);
    }
    if (Object.hasOwn(source, "dreamLastError")) {
      canonical.dreamLastError = dreamLastError(source.dreamLastError);
    }
  }
  if (completion || renewal) canonical.now = dreamClaimedAt(source.now);
  return canonical;
}
function canonicalDreamFailureOptions(options) {
  const source = ownDataObject(
    options,
    ["taskType", "ownerId", "targetTurn", "dreamLastError"],
    "Dream failure options"
  );
  return {
    taskType: dreamTaskType(source.taskType),
    ownerId: dreamOwnerId(source.ownerId),
    targetTurn: dreamTargetTurn(source.targetTurn),
    dreamLastError: dreamLastError(source.dreamLastError)
  };
}
function canonicalLegacyDreamRebaseOptions(options) {
  const source = ownDataObject(
    options,
    [
      "taskType",
      "completedTurns",
      "expectedLegacyTranscriptEpoch",
      "expectedCursor",
      "resetCursor"
    ],
    "Dream progress rebase options"
  );
  if (!Number.isSafeInteger(source.completedTurns) || source.completedTurns < 0) {
    throw new TypeError("completed turns must be a non-negative safe integer");
  }
  if (!Number.isSafeInteger(source.expectedCursor) || source.expectedCursor < 0) {
    throw new TypeError("expected cursor must be a non-negative safe integer");
  }
  if (!Number.isSafeInteger(source.resetCursor) || source.resetCursor < 0) {
    throw new TypeError("reset cursor must be a non-negative safe integer");
  }
  return {
    taskType: dreamTaskType(source.taskType),
    completedTurns: source.completedTurns,
    expectedLegacyTranscriptEpoch: normalizeLegacyTranscriptEpoch(
      source.expectedLegacyTranscriptEpoch,
      { nullable: true }
    ),
    expectedCursor: source.expectedCursor,
    resetCursor: source.resetCursor
  };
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
function canonicalLegacyResetOwnerOptions(options) {
  const source = ownDataObject(
    options,
    ["legacyTranscriptEpoch"],
    "legacy reset owner options"
  );
  return {
    legacyTranscriptEpoch: normalizeLegacyTranscriptEpoch(source.legacyTranscriptEpoch)
  };
}
function canonicalLegacyCursorOptions(options) {
  const source = ownDataObject(
    options,
    ["legacyTranscriptEpoch", "cursor"],
    "legacy writeback cursor options"
  );
  if (!Number.isSafeInteger(source.cursor) || source.cursor < 0) {
    throw new TypeError("legacy writeback cursor must be a non-negative safe integer");
  }
  return {
    legacyTranscriptEpoch: normalizeLegacyTranscriptEpoch(
      source.legacyTranscriptEpoch,
      { nullable: true }
    ),
    cursor: source.cursor
  };
}
function canonicalLegacyCompletedTurnsOptions(options) {
  const source = ownDataObject(
    options,
    ["legacyTranscriptEpoch", "completedTurns"],
    "legacy writeback completion options"
  );
  if (!Number.isSafeInteger(source.completedTurns) || source.completedTurns < 0) {
    throw new TypeError("completed turns must be a non-negative safe integer");
  }
  return {
    legacyTranscriptEpoch: normalizeLegacyTranscriptEpoch(
      source.legacyTranscriptEpoch,
      { nullable: true }
    ),
    completedTurns: source.completedTurns
  };
}
function canonicalLegacyDreamClaimOptions(options) {
  const source = ownDataObject(
    options,
    ["taskType", "ownerId", "targetTurn", "now", "leaseTtlMs", "legacyTranscriptEpoch"],
    "legacy Dream claim options"
  );
  return {
    ...canonicalDreamClaimOptions({
      taskType: source.taskType,
      ownerId: source.ownerId,
      targetTurn: source.targetTurn,
      now: source.now,
      leaseTtlMs: source.leaseTtlMs
    }),
    legacyTranscriptEpoch: normalizeLegacyTranscriptEpoch(
      source.legacyTranscriptEpoch,
      { nullable: true }
    )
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
    [...DREAM_TASK_TYPES],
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
function publicSessionState(state, taskType = "memory") {
  dreamTaskType(taskType);
  const dream = sessionDreamState(state, taskType);
  return {
    completedTurns: state.completedTurns,
    lastDreamTurn: dream.lastDreamTurn,
    ...Object.hasOwn(dream, "dreamId") ? { dreamId: dream.dreamId } : {},
    ...Object.hasOwn(dream, "dreamStatus") ? { dreamStatus: dream.dreamStatus } : {},
    ...Object.hasOwn(dream, "dreamLastError") ? { dreamLastError: dream.dreamLastError } : {},
    ...dream.dreamLease ? { dreamLease: { ...dream.dreamLease } } : {},
    ...dream.pendingTarget ? { dreamPendingTargets: { [taskType]: dream.pendingTarget } } : {}
  };
}
function currentLegacyTranscriptEpoch(state) {
  return state.legacyTranscriptEpoch ?? null;
}
function getSessionState(dir, sessionId, taskType = "memory") {
  dreamTaskType(taskType);
  return publicSessionState(
    normalizeSessionState(stateMapValue(readStateMap(sessionsFile(dir)), sessionId)),
    taskType
  );
}
function advanceSessionCompletedTurns(dir, sessionId, completedTurns, taskType = "memory") {
  dreamTaskType(taskType);
  if (!Number.isSafeInteger(completedTurns) || completedTurns < 0) {
    throw new TypeError("completed turns must be a non-negative safe integer");
  }
  return withStateLock(dir, (anchoredDir) => {
    const all = readStateMapAt(anchoredDir, SESSIONS_FILENAME);
    const current = normalizeSessionState(stateMapValue(all, sessionId));
    current.completedTurns = Math.max(current.completedTurns, completedTurns);
    const next = normalizeSessionState(current);
    setStateMapValue(all, sessionId, next);
    writeSessionState(anchoredDir, all);
    return publicSessionState(next, taskType);
  });
}
function checkpointLegacyWritebackCursor(dir, sessionId, options) {
  const checkpoint = canonicalLegacyCursorOptions(options);
  return withStateLock(dir, (anchoredDir) => {
    const sessions = readStateMapAt(anchoredDir, SESSIONS_FILENAME);
    const session = normalizeSessionState(stateMapValue(sessions, sessionId));
    if (session.pendingLegacyReset || currentLegacyTranscriptEpoch(session) !== checkpoint.legacyTranscriptEpoch) {
      return { status: "stale" };
    }
    const cursors = readStateMapAt(anchoredDir, CURSORS_FILENAME);
    setStateMapValue(cursors, sessionId, checkpoint.cursor);
    writeJsonAt(anchoredDir, CURSORS_FILENAME, cursors, { maxBytes: MAX_SESSION_STATE_BYTES });
    return { status: "updated" };
  });
}
function commitLegacySessionCompletedTurns(dir, sessionId, options) {
  const completion = canonicalLegacyCompletedTurnsOptions(options);
  return withStateLock(dir, (anchoredDir) => {
    const all = readStateMapAt(anchoredDir, SESSIONS_FILENAME);
    const current = normalizeSessionState(stateMapValue(all, sessionId));
    if (current.pendingLegacyReset || currentLegacyTranscriptEpoch(current) !== completion.legacyTranscriptEpoch) {
      return { status: "stale" };
    }
    const next = normalizeSessionState({
      ...current,
      completedTurns: completion.completedTurns
    });
    setStateMapValue(all, sessionId, next);
    writeSessionState(anchoredDir, all);
    return { status: "updated", state: publicSessionState(next) };
  });
}
function rebaseLegacySessionDreamProgress(dir, sessionId, options) {
  const rebase = canonicalLegacyDreamRebaseOptions(options);
  return withStateLock(dir, (anchoredDir) => {
    const all = readStateMapAt(anchoredDir, SESSIONS_FILENAME);
    const current = normalizeSessionState(stateMapValue(all, sessionId));
    const cursors = readStateMapAt(anchoredDir, CURSORS_FILENAME);
    const cursor = stateMapValue(cursors, sessionId);
    const currentCursor = Number.isInteger(cursor) ? cursor : 0;
    if (current.pendingLegacyReset || currentLegacyTranscriptEpoch(current) !== rebase.expectedLegacyTranscriptEpoch || currentCursor !== rebase.expectedCursor) {
      return { status: "stale" };
    }
    const legacyTranscriptEpoch = randomUUID2();
    const next = {
      completedTurns: rebase.completedTurns,
      dreams: /* @__PURE__ */ Object.create(null),
      legacyTranscriptEpoch,
      pendingLegacyReset: {
        legacyTranscriptEpoch,
        cursor: rebase.resetCursor
      }
    };
    setStateMapValue(all, sessionId, next);
    writeSessionState(anchoredDir, all);
    return { status: "rebased", legacyTranscriptEpoch };
  });
}
function finalizeLegacySessionResetLocked(anchoredDir, sessionId, sessions, current, legacyTranscriptEpoch) {
  const pending = current.pendingLegacyReset;
  if (!pending || currentLegacyTranscriptEpoch(current) !== legacyTranscriptEpoch || pending.legacyTranscriptEpoch !== legacyTranscriptEpoch) {
    return { status: "stale" };
  }
  const cursors = readStateMapAt(anchoredDir, CURSORS_FILENAME);
  setStateMapValue(cursors, sessionId, pending.cursor);
  writeJsonAt(anchoredDir, CURSORS_FILENAME, cursors, { maxBytes: MAX_SESSION_STATE_BYTES });
  const next = { ...current };
  delete next.pendingLegacyReset;
  setStateMapValue(sessions, sessionId, next);
  writeSessionState(anchoredDir, sessions);
  return { status: "finalized", cursor: pending.cursor };
}
function finalizeLegacySessionReset(dir, sessionId, options) {
  const owner = canonicalLegacyResetOwnerOptions(options);
  return withStateLock(dir, (anchoredDir) => {
    const sessions = readStateMapAt(anchoredDir, SESSIONS_FILENAME);
    const current = normalizeSessionState(stateMapValue(sessions, sessionId));
    return finalizeLegacySessionResetLocked(
      anchoredDir,
      sessionId,
      sessions,
      current,
      owner.legacyTranscriptEpoch
    );
  });
}
function recoverLegacySessionReset(dir, sessionId) {
  return withStateLock(dir, (anchoredDir) => {
    const sessions = readStateMapAt(anchoredDir, SESSIONS_FILENAME);
    const current = normalizeSessionState(stateMapValue(sessions, sessionId));
    const pending = current.pendingLegacyReset;
    if (pending) {
      const result = finalizeLegacySessionResetLocked(
        anchoredDir,
        sessionId,
        sessions,
        current,
        pending.legacyTranscriptEpoch
      );
      return {
        status: "recovered",
        cursor: result.cursor,
        legacyTranscriptEpoch: pending.legacyTranscriptEpoch
      };
    }
    const cursors = readStateMapAt(anchoredDir, CURSORS_FILENAME);
    const cursor = stateMapValue(cursors, sessionId);
    return {
      status: "ready",
      cursor: Number.isInteger(cursor) ? cursor : 0,
      legacyTranscriptEpoch: currentLegacyTranscriptEpoch(current)
    };
  });
}
function sameDreamLease(lease, options) {
  return lease?.taskType === options.taskType && lease?.ownerId === options.ownerId && lease?.targetTurn === options.targetTurn;
}
function pendingDreamTarget(dream) {
  return dream.pendingTarget ?? 0;
}
function setPendingDreamTarget(dream, targetTurn) {
  if (targetTurn > dream.lastDreamTurn) dream.pendingTarget = targetTurn;
  else delete dream.pendingTarget;
}
function claimSessionDreamWithEpoch(dir, sessionId, claim, legacyTranscriptEpoch) {
  return withStateLock(dir, (anchoredDir) => {
    const all = readStateMapAt(anchoredDir, SESSIONS_FILENAME);
    const current = normalizeSessionState(stateMapValue(all, sessionId));
    if (legacyTranscriptEpoch !== void 0 && (current.pendingLegacyReset || currentLegacyTranscriptEpoch(current) !== legacyTranscriptEpoch)) {
      return { status: "stale" };
    }
    if (claim.targetTurn > current.completedTurns) {
      throw new RangeError("Dream target turn cannot exceed completed turns");
    }
    const dream = sessionDreamState(current, claim.taskType, { create: true });
    const liveLease = dream.dreamLease && claim.now - dream.dreamLease.claimedAt < claim.leaseTtlMs;
    if (liveLease) {
      const pendingTarget = Math.max(pendingDreamTarget(dream), claim.targetTurn);
      if (pendingTarget > dream.dreamLease.targetTurn) {
        setPendingDreamTarget(dream, pendingTarget);
        setStateMapValue(all, sessionId, current);
        writeSessionState(anchoredDir, all);
      }
      return {
        status: "blocked",
        targetTurn: dream.dreamLease.targetTurn,
        ...pendingDreamTarget(dream) > dream.dreamLease.targetTurn ? { pendingTarget: pendingDreamTarget(dream) } : {}
      };
    }
    const targetTurn = Math.max(
      claim.targetTurn,
      dream.dreamLease?.targetTurn ?? 0,
      pendingDreamTarget(dream)
    );
    if (dream.lastDreamTurn >= targetTurn) {
      delete dream.dreamLease;
      delete dream.pendingTarget;
      setStateMapValue(all, sessionId, current);
      writeSessionState(anchoredDir, all);
      return { status: "complete", targetTurn };
    }
    dream.dreamLease = {
      taskType: claim.taskType,
      ownerId: claim.ownerId,
      targetTurn,
      claimedAt: claim.now
    };
    delete dream.pendingTarget;
    setStateMapValue(all, sessionId, current);
    writeSessionState(anchoredDir, all);
    return { status: "claimed", targetTurn };
  });
}
function claimSessionDream(dir, sessionId, options) {
  return claimSessionDreamWithEpoch(
    dir,
    sessionId,
    canonicalDreamClaimOptions(options),
    void 0
  );
}
function claimLegacySessionDream(dir, sessionId, options) {
  const claim = canonicalLegacyDreamClaimOptions(options);
  return claimSessionDreamWithEpoch(
    dir,
    sessionId,
    claim,
    claim.legacyTranscriptEpoch
  );
}
function renewSessionDream(dir, sessionId, options) {
  const owner = canonicalDreamOwnerOptions(options, { renewal: true });
  return withStateLock(dir, (anchoredDir) => {
    const all = readStateMapAt(anchoredDir, SESSIONS_FILENAME);
    const current = normalizeSessionState(stateMapValue(all, sessionId));
    const dream = sessionDreamState(current, owner.taskType);
    if (!sameDreamLease(dream.dreamLease, owner)) return { status: "lost" };
    dream.dreamLease.claimedAt = owner.now;
    setStateMapValue(all, sessionId, current);
    writeSessionState(anchoredDir, all);
    return { status: "renewed" };
  });
}
function releaseSessionDream(dir, sessionId, options) {
  const owner = canonicalDreamOwnerOptions(options);
  return withStateLock(dir, (anchoredDir) => {
    const all = readStateMapAt(anchoredDir, SESSIONS_FILENAME);
    const current = normalizeSessionState(stateMapValue(all, sessionId));
    const dream = sessionDreamState(current, owner.taskType);
    if (!sameDreamLease(dream.dreamLease, owner)) return { status: "lost" };
    const pendingTarget = Math.max(pendingDreamTarget(dream), owner.targetTurn);
    setPendingDreamTarget(dream, pendingTarget);
    delete dream.dreamLease;
    setStateMapValue(all, sessionId, current);
    writeSessionState(anchoredDir, all);
    return { status: "released", pendingTarget };
  });
}
function completeSessionDream(dir, sessionId, options) {
  const owner = canonicalDreamOwnerOptions(options, { completion: true });
  return withStateLock(dir, (anchoredDir) => {
    const all = readStateMapAt(anchoredDir, SESSIONS_FILENAME);
    const current = normalizeSessionState(stateMapValue(all, sessionId));
    const dream = sessionDreamState(current, owner.taskType);
    if (!sameDreamLease(dream.dreamLease, owner)) return { status: "lost" };
    dream.lastDreamTurn = Math.max(dream.lastDreamTurn, owner.targetTurn);
    if (owner.dreamId != null) dream.dreamId = owner.dreamId;
    if (Object.hasOwn(owner, "dreamStatus")) dream.dreamStatus = owner.dreamStatus;
    if (Object.hasOwn(owner, "dreamLastError")) {
      dream.dreamLastError = owner.dreamLastError;
    }
    const pendingTarget = pendingDreamTarget(dream);
    if (pendingTarget > dream.lastDreamTurn) {
      dream.dreamLease = {
        taskType: owner.taskType,
        ownerId: owner.ownerId,
        targetTurn: pendingTarget,
        claimedAt: owner.now
      };
      delete dream.pendingTarget;
      setStateMapValue(all, sessionId, current);
      writeSessionState(anchoredDir, all);
      return {
        status: "continued",
        lastDreamTurn: dream.lastDreamTurn,
        targetTurn: pendingTarget
      };
    }
    delete dream.dreamLease;
    delete dream.pendingTarget;
    setStateMapValue(all, sessionId, current);
    writeSessionState(anchoredDir, all);
    return { status: "committed", lastDreamTurn: dream.lastDreamTurn };
  });
}
function failSessionDream(dir, sessionId, options) {
  const failure = canonicalDreamFailureOptions(options);
  return withStateLock(dir, (anchoredDir) => {
    const all = readStateMapAt(anchoredDir, SESSIONS_FILENAME);
    const current = normalizeSessionState(stateMapValue(all, sessionId));
    const dream = sessionDreamState(current, failure.taskType);
    if (!sameDreamLease(dream.dreamLease, failure)) return { status: "lost" };
    const pendingTarget = Math.max(pendingDreamTarget(dream), failure.targetTurn);
    setPendingDreamTarget(dream, pendingTarget);
    delete dream.dreamLease;
    dream.dreamStatus = "failed";
    dream.dreamLastError = failure.dreamLastError;
    setStateMapValue(all, sessionId, current);
    writeSessionState(anchoredDir, all);
    return { status: "failed", pendingTarget };
  });
}

// src/core/capture-state.mjs
var CAPTURE_FILENAME = "capture-state.json";
var fileOf = (dir) => path3.join(dir, CAPTURE_FILENAME);
var bytes3 = (value) => Buffer.byteLength(value, "utf8");
var CAPTURE_STATE_VERSION = 2;
var SAFE_MODES = /* @__PURE__ */ new Set(["conversation", "assistant_output"]);
var MAX_SESSION_ID_BYTES = 512;
var MAX_SESSION_TOKEN_BYTES = 512;
var MAX_RECORD_ID_BYTES = 512;
var MAX_MESSAGE_ID_BYTES = 512;
var MAX_CHUNK_GROUP_BYTES = 128;
var MAX_CLAIM_RECORDS = 100;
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
function cloneJson(value) {
  if (Array.isArray(value)) return value.map((entry) => cloneJson(entry));
  if (!isPlainObject(value)) return value;
  const output = {};
  for (const [key, entry] of Object.entries(value)) {
    Object.defineProperty(output, key, {
      value: cloneJson(entry),
      enumerable: true,
      configurable: true,
      writable: true
    });
  }
  return output;
}
function blankRoot() {
  return { sessions: /* @__PURE__ */ Object.create(null), tokens: /* @__PURE__ */ Object.create(null) };
}
function invalidState(detail) {
  return new Error(`invalid capture state: ${detail}`);
}
function encodeContent(value) {
  const content = Buffer.from(value, "utf8");
  if (UTF8_DECODER2.decode(content) !== value) {
    throw new TypeError("capture content must be valid UTF-8");
  }
  return content.toString("base64");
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
    if (metadataEntries.length > MAX_METADATA_KEYS || metadataEntries.some(([key]) => !key || bytes3(key) > MAX_METADATA_KEY_BYTES)) {
      throw invalidState(`${location}.metadata keys must be bounded`);
    }
    for (const [key, value] of metadataEntries) {
      if (typeof value !== "string" || !value.trim() || bytes3(value) > 1024) {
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
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value") || typeof descriptor.value !== "string" || !descriptor.value || bytes3(descriptor.value) > MAX_METADATA_KEY_BYTES || uniqueKeys.has(descriptor.value)) {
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
function readCaptureRoot(dir) {
  let parsed;
  try {
    parsed = readPrivateJson(fileOf(dir), MAX_CAPTURE_STATE_BYTES);
  } catch {
    throw new Error("cannot read capture state JSON");
  }
  if (parsed === void 0) return blankRoot();
  return normalizePersistedRoot(parsed, { strict: true });
}
function readCaptureRootAt(directory) {
  let parsed;
  try {
    parsed = readPrivateJsonAt(directory, CAPTURE_FILENAME, MAX_CAPTURE_STATE_BYTES);
  } catch {
    throw new Error("cannot read capture state JSON");
  }
  if (parsed === void 0) return blankRoot();
  return normalizePersistedRoot(parsed, { strict: true });
}
function persistedCaptureRoot(root) {
  const sessions = /* @__PURE__ */ Object.create(null);
  for (const [sessionId, session] of Object.entries(root.sessions)) {
    sessions[sessionId] = {
      ...session,
      prompt: session.prompt == null ? null : { ...session.prompt, content: encodeContent(session.prompt.content) },
      queue: session.queue.map((record) => ({
        ...record,
        messages: record.messages.map((message) => ({
          ...message,
          content: encodeContent(message.content)
        }))
      }))
    };
  }
  return {
    version: CAPTURE_STATE_VERSION,
    sessions,
    tokens: root.tokens
  };
}
function pendingRequiredMetadataReserve(root) {
  let missingFields = 0;
  const maximumReservableFields = Math.floor(
    MAX_CAPTURE_DATA_BYTES / CAPTURE_REQUIRED_METADATA_FIELD_RESERVE_BYTES
  );
  for (const session of Object.values(root.sessions)) {
    if (session.queue.length === 0) continue;
    for (const key of session.requiredMetadataKeys) {
      if (!Object.hasOwn(session.metadata, key)) {
        missingFields += 1;
        if (missingFields > maximumReservableFields) return MAX_CAPTURE_DATA_BYTES + 1;
      }
    }
  }
  return missingFields * CAPTURE_REQUIRED_METADATA_FIELD_RESERVE_BYTES;
}
function writeCaptureRootAt(directory, root, maxBytes = MAX_CAPTURE_STATE_BYTES, reservedBytes = 0) {
  writeJsonAt(directory, CAPTURE_FILENAME, persistedCaptureRoot(root), {
    maxBytes: Math.max(0, maxBytes - reservedBytes)
  });
}
function mutate(dir, operation, {
  maxBytes = MAX_CAPTURE_STATE_BYTES,
  reservePendingMetadata = false,
  onCapacity
} = {}) {
  return withStateLock(dir, (anchoredDir) => {
    const root = readCaptureRootAt(anchoredDir);
    const result = operation(root);
    try {
      const reservedBytes = reservePendingMetadata ? pendingRequiredMetadataReserve(root) : 0;
      writeCaptureRootAt(anchoredDir, root, maxBytes, reservedBytes);
      return result;
    } catch (error) {
      if (!isStateSizeError(error) || typeof onCapacity !== "function") throw error;
      const original = readCaptureRootAt(anchoredDir);
      const capacityResult = onCapacity(original);
      writeCaptureRootAt(anchoredDir, original);
      return capacityResult;
    }
  });
}
function mutateCaptureData(dir, operation, { onCapacity } = {}) {
  return mutate(dir, operation, {
    maxBytes: MAX_CAPTURE_DATA_BYTES,
    reservePendingMetadata: true,
    onCapacity
  });
}
function requiredMetadataKeysFromSchema(schema) {
  if (schema == null || typeof schema !== "object" || Array.isArray(schema)) {
    throw new TypeError("metadata schema must be a bounded object");
  }
  const schemaKeys = Reflect.ownKeys(schema);
  if (schemaKeys.length > MAX_METADATA_KEYS || schemaKeys.some((key) => typeof key !== "string" || !key || bytes3(key) > MAX_METADATA_KEY_BYTES)) {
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
function pauseForGlobalCapacity(root, sessionId) {
  if (Object.hasOwn(root.sessions, sessionId)) {
    root.sessions[sessionId].capturePaused = true;
  }
  return { accepted: false, reason: "pending state limit reached" };
}
function sessionFrom(root, sessionId, requiredMetadataKeys) {
  if (Object.hasOwn(root.sessions, sessionId)) {
    const session = root.sessions[sessionId];
    if (requiredMetadataKeys !== void 0) {
      assertRequiredMetadataIdentity(session, requiredMetadataKeys);
    }
    return session;
  }
  return normalizePersistedSession(
    { requiredMetadataKeys: requiredMetadataKeys ?? [] },
    `sessions.${sessionId}`
  );
}
function getCaptureSession(dir, sessionId) {
  validateSessionId(sessionId);
  const root = readCaptureRoot(dir);
  return cloneJson(sessionFrom(root, sessionId));
}
function enqueueStandaloneOutput(dir, sessionId, finalOutput, limits, { capturedAt = Date.now(), metadataSchema } = {}) {
  validateSessionId(sessionId);
  if (typeof finalOutput !== "string") {
    throw new TypeError("standalone output must be a string");
  }
  if (!finalOutput.trim()) {
    throw new TypeError("standalone output must be a non-empty string");
  }
  const canonicalLimits = canonicalizeLimits(limits);
  const requiredMetadataKeys = metadataSchema === void 0 ? void 0 : requiredMetadataKeysFromSchema(metadataSchema);
  return mutateCaptureData(dir, (root) => {
    const session = sessionFrom(root, sessionId, requiredMetadataKeys);
    if (session.queue.length >= canonicalLimits.pendingMaxRecords) {
      session.capturePaused = true;
      root.sessions[sessionId] = session;
      return { accepted: false, reason: "pending record limit reached" };
    }
    if (queueBytes(session.queue) + bytes3(finalOutput) > canonicalLimits.pendingMaxBytes) {
      session.capturePaused = true;
      root.sessions[sessionId] = session;
      return { accepted: false, reason: "pending byte limit reached" };
    }
    if (session.nextSequence === Number.MAX_SAFE_INTEGER) {
      throw new RangeError("nextSequence cannot exceed the maximum safe integer");
    }
    const sequence = session.nextSequence + 1;
    const record = buildCapturedRecord({
      sessionId,
      sequence,
      mode: "assistant_output",
      finalOutput,
      capturedAt
    });
    if (!record) throw new TypeError("standalone output could not be captured");
    const queued = enqueueCanonicalRecord(
      session,
      canonicalizeRecord(record),
      canonicalLimits
    );
    if (!queued.accepted) {
      root.sessions[sessionId] = session;
      return queued;
    }
    root.sessions[sessionId] = session;
    return { ...queued, sequence };
  }, {
    onCapacity: (root) => pauseForGlobalCapacity(root, sessionId)
  });
}
function queueBytes(queue) {
  return queue.reduce((total, record) => total + (Array.isArray(record?.messages) ? record.messages : []).reduce(
    (sum, message) => sum + bytes3(message?.content),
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
  if (!group || bytes3(group) > MAX_CHUNK_GROUP_BYTES) {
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
  if (typeof values.messageId !== "string" || values.messageId.length === 0 || bytes3(values.messageId) > MAX_MESSAGE_ID_BYTES) {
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
  if (typeof values.id !== "string" || values.id.length === 0 || bytes3(values.id) > MAX_RECORD_ID_BYTES) {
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
function canonicalizeLimits(limits) {
  let values;
  try {
    values = dataValues(
      limits,
      /* @__PURE__ */ new Set(["pendingMaxRecords", "pendingMaxBytes"]),
      ["pendingMaxRecords", "pendingMaxBytes"],
      "pending limits"
    );
  } catch (error) {
    throw new TypeError(`pending limits are invalid: ${error.message}`);
  }
  if (!Number.isSafeInteger(values.pendingMaxRecords) || values.pendingMaxRecords < 1 || values.pendingMaxRecords > MAX_CONFIGURED_PENDING_RECORDS || !Number.isSafeInteger(values.pendingMaxBytes) || values.pendingMaxBytes < 1 || values.pendingMaxBytes > MAX_CONFIGURED_PENDING_BYTES) {
    throw new TypeError("pending limits must be bounded positive safe integers");
  }
  return {
    pendingMaxRecords: values.pendingMaxRecords,
    pendingMaxBytes: values.pendingMaxBytes
  };
}
function validateSessionId(sessionId) {
  if (typeof sessionId !== "string" || sessionId.trim().length === 0) {
    throw new TypeError("sessionId must be a non-empty string");
  }
  if (bytes3(sessionId) > MAX_SESSION_ID_BYTES) {
    throw new TypeError("sessionId must be a bounded non-empty string");
  }
}
function validateSessionToken(token) {
  if (typeof token !== "string" || token.trim().length === 0) {
    throw new TypeError("session token must be a non-empty string");
  }
  if (bytes3(token) > MAX_SESSION_TOKEN_BYTES) {
    throw new TypeError("session token must be a bounded non-empty string");
  }
}
function validateClaimId(claimId) {
  if (typeof claimId !== "string" || claimId.length === 0 || bytes3(claimId) > MAX_CLAIM_ID_BYTES) {
    throw new TypeError("claimId must be a bounded non-empty string");
  }
}
function validateClaimTiming(now, claimTtlMs) {
  if (!Number.isFinite(now) || now < 0) {
    throw new TypeError("claim now must be a finite non-negative number");
  }
  if (!Number.isFinite(claimTtlMs) || claimTtlMs <= 0) {
    throw new TypeError("claim TTL must be a finite positive number");
  }
}
function validateClaimLimit(maxRecords) {
  if (!Number.isSafeInteger(maxRecords) || maxRecords < 1 || maxRecords > MAX_CLAIM_RECORDS) {
    throw new TypeError(`claim maxRecords must be between 1 and ${MAX_CLAIM_RECORDS}`);
  }
}
function canonicalizeRecordIds(recordIds) {
  if (!Array.isArray(recordIds) || recordIds.length < 1 || recordIds.length > MAX_CLAIM_RECORDS) {
    throw new TypeError("record IDs must be a non-empty bounded array");
  }
  const output = /* @__PURE__ */ new Set();
  for (let index = 0; index < recordIds.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(recordIds, String(index));
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value") || typeof descriptor.value !== "string" || descriptor.value.length === 0 || bytes3(descriptor.value) > MAX_RECORD_ID_BYTES || output.has(descriptor.value)) {
      throw new TypeError("record IDs must contain unique own bounded non-empty strings");
    }
    output.add(descriptor.value);
  }
  return output;
}
function canonicalizeMessageIds(messageIds) {
  if (!Array.isArray(messageIds) || messageIds.length > 1e4) {
    throw new TypeError("message IDs must be a bounded array");
  }
  const output = [];
  for (let index = 0; index < messageIds.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(messageIds, String(index));
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value") || typeof descriptor.value !== "string" || descriptor.value.length === 0 || bytes3(descriptor.value) > MAX_MESSAGE_ID_BYTES) {
      throw new TypeError("message IDs must contain own bounded non-empty string values");
    }
    output.push(descriptor.value);
  }
  return new Set(output);
}
function enqueueCanonicalRecord(session, record, limits) {
  if (record.sequence <= session.lastCapturedSequence || session.queue.some((queued) => queued?.id === record.id)) {
    return { accepted: true, duplicate: true };
  }
  const pendingMessageIds = new Set(session.queue.flatMap((queued) => queued.messages.map((message) => message.messageId)));
  if (record.messages.some((message) => pendingMessageIds.has(message.messageId))) {
    throw new Error("record messageId already exists in the pending queue");
  }
  if (session.queue.length >= limits.pendingMaxRecords) {
    session.capturePaused = true;
    return { accepted: false, reason: "pending record limit reached" };
  }
  const stagedPromptBytes = session.prompt?.sequence === record.sequence ? 0 : bytes3(session.prompt?.content ?? "");
  if (queueBytes(session.queue) + queueBytes([record]) + stagedPromptBytes > limits.pendingMaxBytes) {
    session.capturePaused = true;
    return { accepted: false, reason: "pending byte limit reached" };
  }
  session.queue.push(record);
  session.lastCapturedSequence = record.sequence;
  session.nextSequence = Math.max(session.nextSequence, record.sequence);
  session.capturePaused = false;
  return { accepted: true, duplicate: false };
}
function enqueueRecord(dir, sessionId, record, limits, { metadataSchema } = {}) {
  validateSessionId(sessionId);
  const canonicalRecord = canonicalizeRecord(record);
  const canonicalLimits = canonicalizeLimits(limits);
  const requiredMetadataKeys = metadataSchema === void 0 ? void 0 : requiredMetadataKeysFromSchema(metadataSchema);
  return mutateCaptureData(dir, (root) => {
    const session = sessionFrom(root, sessionId, requiredMetadataKeys);
    const queued = enqueueCanonicalRecord(session, canonicalRecord, canonicalLimits);
    if (queued.accepted && session.prompt?.sequence === canonicalRecord.sequence) {
      session.prompt.content = "";
    }
    root.sessions[sessionId] = session;
    return queued;
  }, {
    onCapacity: (root) => pauseForGlobalCapacity(root, sessionId)
  });
}
function claimRecords(dir, sessionId, { claimId, now, claimTtlMs, maxRecords = MAX_CLAIM_RECORDS }) {
  validateSessionId(sessionId);
  validateClaimId(claimId);
  validateClaimTiming(now, claimTtlMs);
  validateClaimLimit(maxRecords);
  return mutate(dir, (root) => {
    const session = sessionFrom(root, sessionId);
    const claimed = [];
    for (const record of session.queue) {
      const hasClaim = Object.hasOwn(record, "claimId");
      const foreignClaim = hasClaim && record.claimId !== claimId;
      const claimedAt = Number(record.claimedAt);
      const liveForeignClaim = foreignClaim && Number.isFinite(claimedAt) && now - claimedAt < claimTtlMs;
      if (liveForeignClaim) break;
      record.claimId = claimId;
      record.claimedAt = now;
      claimed.push(record);
      if (claimed.length >= maxRecords) break;
    }
    root.sessions[sessionId] = session;
    return {
      status: claimed.length > 0 ? "claimed" : session.queue.length > 0 ? "blocked" : "empty",
      claimId,
      metadata: cloneJson(session.metadata),
      records: cloneJson(claimed)
    };
  });
}
function renewClaim(dir, sessionId, { claimId, recordIds, now }) {
  validateSessionId(sessionId);
  validateClaimId(claimId);
  if (!Number.isFinite(now) || now < 0) {
    throw new TypeError("claim renewal now must be a finite non-negative number");
  }
  const requested = canonicalizeRecordIds(recordIds);
  return mutate(dir, (root) => {
    const session = sessionFrom(root, sessionId);
    const records = new Map(session.queue.map((record) => [record.id, record]));
    for (const recordId of requested) {
      const record = records.get(recordId);
      if (!record || record.claimId !== claimId) {
        root.sessions[sessionId] = session;
        return { status: "lost", renewedRecords: 0 };
      }
    }
    for (const recordId of requested) records.get(recordId).claimedAt = now;
    root.sessions[sessionId] = session;
    return { status: "renewed", renewedRecords: requested.size };
  });
}
function acknowledgeMessages(dir, sessionId, claimId, messageIds) {
  validateSessionId(sessionId);
  validateClaimId(claimId);
  const requested = canonicalizeMessageIds(messageIds);
  return mutate(dir, (root) => {
    const session = sessionFrom(root, sessionId);
    const completed = /* @__PURE__ */ new Set();
    let acknowledgedMessages = 0;
    for (const record of session.queue) {
      if (!Object.hasOwn(record, "claimId") || record.claimId !== claimId || !Array.isArray(record.messages)) continue;
      const remaining = [];
      let recordAcknowledgedMessages = 0;
      for (const message of record.messages) {
        if (requested.has(message?.messageId)) recordAcknowledgedMessages += 1;
        else remaining.push(message);
      }
      acknowledgedMessages += recordAcknowledgedMessages;
      record.messages = remaining;
      if (remaining.length === 0 && recordAcknowledgedMessages > 0) completed.add(record);
    }
    const completedRecords = completed.size;
    if (completedRecords > 0) {
      if (session.uploadedRecords > Number.MAX_SAFE_INTEGER - completedRecords) {
        throw new RangeError("uploadedRecords cannot exceed the maximum safe integer");
      }
      session.queue = session.queue.filter((record) => !completed.has(record));
      session.uploadedRecords += completedRecords;
    }
    if (acknowledgedMessages > 0) {
      if (session.uploadedBatches === Number.MAX_SAFE_INTEGER) {
        throw new RangeError("uploadedBatches cannot exceed the maximum safe integer");
      }
      session.uploadedBatches += 1;
      session.capturePaused = false;
      session.lastError = "";
    }
    root.sessions[sessionId] = session;
    return { completedRecords, uploadedRecords: session.uploadedRecords };
  });
}
function releaseClaim(dir, sessionId, claimId, error = "") {
  validateSessionId(sessionId);
  validateClaimId(claimId);
  return mutate(dir, (root) => {
    const session = sessionFrom(root, sessionId);
    for (const record of session.queue) {
      if (!Object.hasOwn(record, "claimId") || record.claimId !== claimId) continue;
      delete record.claimId;
      delete record.claimedAt;
    }
    session.lastError = safeErrorCategory(error, { allowEmpty: true });
    root.sessions[sessionId] = session;
    return { released: true };
  });
}
function requiredMetadataReady(session, schema) {
  const requiredMetadataKeys = requiredMetadataKeysFromSchema(schema ?? {});
  assertRequiredMetadataIdentity(session, requiredMetadataKeys);
  const metadata = session?.metadata;
  return requiredMetadataKeys.every((key) => metadata != null && typeof metadata === "object" && Object.hasOwn(metadata, key) && typeof metadata[key] === "string" && metadata[key].trim().length > 0);
}

// src/core/dream.mjs
var TERMINAL = /* @__PURE__ */ new Set(["completed", "completed_with_failures", "failed", "cancelled"]);
var DREAM_TASK_TYPES2 = /* @__PURE__ */ new Set(["memory", "profile", "skill"]);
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
function dreamTaskType2(value) {
  if (!DREAM_TASK_TYPES2.has(value)) {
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
function validateDreamOptions(options) {
  const requested = dreamOptions(options);
  if (Object.hasOwn(requested, "taskType")) dreamTaskType2(requested.taskType);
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
function shouldRunTurnDream(lastDreamTurn, completedTurns, interval = 20) {
  if (completedTurns <= lastDreamTurn) return false;
  return Math.floor(completedTurns / interval) > Math.floor(lastDreamTurn / interval);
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
  const taskType = dreamTaskType2(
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

// src/core/session-dream.mjs
import { randomUUID as randomUUID3 } from "node:crypto";
var MAX_DREAM_DRAIN_TASKS = 4;
var MAX_DREAM_DRAIN_ADMISSION_MS = 2e4;
var DREAM_FAILURE_PREFIX = "dream failed";
var DREAM_TASK_STATUSES = /* @__PURE__ */ new Set([
  "queued",
  "running",
  "planning",
  "applying",
  "completed",
  "completed_with_failures",
  "failed",
  "cancelled"
]);
function invalidDreamResponse() {
  const error = new TypeError("invalid Dream response");
  error.code = "INVALID_RESPONSE";
  return error;
}
function responseDataProperty(response, key) {
  if (!Object.hasOwn(response, key)) return { present: false };
  const descriptor = Object.getOwnPropertyDescriptor(response, key);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
    throw invalidDreamResponse();
  }
  return { present: true, value: descriptor.value };
}
function canonicalDreamResponse(response) {
  if (response == null || typeof response !== "object" || Array.isArray(response)) {
    throw invalidDreamResponse();
  }
  const statusProperty = responseDataProperty(response, "status");
  const status = statusProperty.present ? statusProperty.value : "queued";
  if (!DREAM_TASK_STATUSES.has(status)) throw invalidDreamResponse();
  const dreamIdProperty = responseDataProperty(response, "dreamId");
  if (dreamIdProperty.present && dreamIdProperty.value != null && (typeof dreamIdProperty.value !== "string" || dreamIdProperty.value.length === 0)) {
    throw invalidDreamResponse();
  }
  return {
    status,
    dreamId: dreamIdProperty.present ? dreamIdProperty.value : void 0
  };
}
function failOwnedDream(dir, sessionId, owner, error) {
  const category = safeErrorCategory(error);
  try {
    failSessionDream(dir, sessionId, {
      ...owner,
      dreamLastError: category
    });
  } catch {
  }
  throw categorizedError(DREAM_FAILURE_PREFIX, category, "DreamFailureError");
}
function renewOwnedDream(dir, sessionId, owner) {
  try {
    return renewSessionDream(dir, sessionId, {
      ...owner,
      now: Date.now()
    }).status === "renewed";
  } catch {
    return false;
  }
}
async function createOwnedDream({
  client,
  config,
  dir,
  sessionId,
  scope,
  owner,
  leaseTtlMs,
  taskType,
  instructions
}) {
  if (!renewOwnedDream(dir, sessionId, owner)) return { status: "lost" };
  let ownershipLost = false;
  const heartbeatMs = Math.max(1, Math.min(1e3, Math.floor(leaseTtlMs / 3)));
  const heartbeat = setInterval(() => {
    if (!renewOwnedDream(dir, sessionId, owner)) ownershipLost = true;
  }, heartbeatMs);
  heartbeat.unref?.();
  let result;
  try {
    result = await runDream(client, config, {
      scopes: [scope],
      taskType,
      instructions,
      incremental: true,
      wait: false
    });
  } finally {
    clearInterval(heartbeat);
  }
  if (ownershipLost || !renewOwnedDream(dir, sessionId, owner)) {
    return { status: "lost" };
  }
  return { status: "created", result };
}
async function runSessionDreams({
  client,
  config,
  logger,
  dir,
  sessionId,
  scope,
  targetTurn,
  leaseTtlMs,
  legacyTranscriptEpoch,
  taskType: requestedTaskType,
  instructions: requestedInstructions
}) {
  const taskType = requestedTaskType ?? config.dream?.taskType ?? "memory";
  const instructions = requestedInstructions ?? config.dream?.instructions ?? "";
  const ownerId = randomUUID3();
  const claim = legacyTranscriptEpoch === void 0 ? claimSessionDream : claimLegacySessionDream;
  const reservation = claim(dir, sessionId, {
    taskType,
    ownerId,
    targetTurn,
    now: Date.now(),
    leaseTtlMs,
    ...legacyTranscriptEpoch === void 0 ? {} : { legacyTranscriptEpoch }
  });
  if (reservation.status !== "claimed") return reservation;
  const admissionDeadline = Date.now() + MAX_DREAM_DRAIN_ADMISSION_MS;
  let currentTarget = reservation.targetTurn;
  for (let completedTasks = 0; ; completedTasks += 1) {
    const owner = { taskType, ownerId, targetTurn: currentTarget };
    if (completedTasks >= MAX_DREAM_DRAIN_TASKS || Date.now() >= admissionDeadline) {
      releaseSessionDream(dir, sessionId, owner);
      return { status: "budget", targetTurn: currentTarget };
    }
    let created;
    try {
      created = await createOwnedDream({
        client,
        config,
        dir,
        sessionId,
        scope,
        owner,
        leaseTtlMs,
        taskType,
        instructions
      });
    } catch (error) {
      failOwnedDream(dir, sessionId, owner, error);
    }
    if (created.status === "lost") return created;
    let response;
    let committed;
    try {
      response = canonicalDreamResponse(created.result);
      committed = completeSessionDream(dir, sessionId, {
        ...owner,
        dreamId: response.dreamId,
        dreamStatus: response.status,
        dreamLastError: "",
        now: Date.now()
      });
    } catch (error) {
      failOwnedDream(dir, sessionId, owner, error);
    }
    if (committed.status === "lost") return committed;
    logger.debug(
      `session dream queued dreamId=${response.dreamId} session=${sessionId} turns=${currentTarget}`
    );
    if (committed.status !== "continued") return committed;
    currentTarget = committed.targetTurn;
  }
}

// src/core/transcript.mjs
function extractText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((b) => b && b.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
}
function parseLines(jsonl) {
  return String(jsonl ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
}
function entryMessage(line) {
  try {
    const obj = JSON.parse(line);
    const msg = obj.message ?? obj;
    const role = msg.role;
    if (role !== "user" && role !== "assistant") return null;
    const text = extractText(msg.content).trim();
    if (!text) return null;
    return { role, content: text };
  } catch {
    return null;
  }
}
function parseCompletedTurns(jsonl, { lastAssistantMessage } = {}) {
  const lines = parseLines(jsonl);
  const turns = [];
  let pendingUser = null;
  let assistantParts = [];
  let lastAssistantCursor = 0;
  let hasVirtualAssistant = false;
  const finishTurn = () => {
    if (!pendingUser || !assistantParts.length) return;
    turns.push({
      messages: [
        { role: "user", content: pendingUser.content },
        { role: "assistant", content: assistantParts.join("\n") }
      ],
      startCursor: pendingUser.cursor,
      endCursor: lastAssistantCursor
    });
    pendingUser = null;
    assistantParts = [];
    lastAssistantCursor = 0;
  };
  for (let i = 0; i < lines.length; i++) {
    const message = entryMessage(lines[i]);
    if (!message) continue;
    if (message.role === "user") {
      finishTurn();
      pendingUser = { content: message.content, cursor: i + 1 };
      assistantParts = [];
      lastAssistantCursor = 0;
    } else if (pendingUser) {
      assistantParts.push(message.content);
      lastAssistantCursor = i + 1;
    }
  }
  const finalAssistant = typeof lastAssistantMessage === "string" ? lastAssistantMessage.trim() : "";
  if (pendingUser && finalAssistant) {
    const combinedAssistant = assistantParts.join("\n");
    const alreadyIncluded = combinedAssistant === finalAssistant || assistantParts.some((part) => part === finalAssistant);
    if (!alreadyIncluded) {
      if (combinedAssistant && finalAssistant.startsWith(combinedAssistant)) {
        assistantParts = [finalAssistant];
      } else {
        assistantParts.push(finalAssistant);
      }
      lastAssistantCursor = lines.length + 1;
      hasVirtualAssistant = true;
    }
  }
  finishTurn();
  return {
    lines,
    turns,
    pendingUser,
    maxCursor: lines.length + (hasVirtualAssistant ? 1 : 0)
  };
}
function readNewCompletedTurns(jsonl, cursor = 0, options = {}) {
  const { lines, turns, pendingUser, maxCursor } = parseCompletedTurns(jsonl, options);
  if (maxCursor < cursor) {
    return { messages: [], messageCursors: [], newCursor: lines.length, reset: true };
  }
  const newCursor = pendingUser ? pendingUser.cursor - 1 : maxCursor;
  const effectiveCursor = Math.min(cursor, newCursor);
  const messages = [];
  const messageCursors = [];
  for (const turn of turns) {
    if (turn.endCursor <= effectiveCursor) continue;
    messages.push(...turn.messages);
    messageCursors.push(turn.startCursor - 1, turn.endCursor);
  }
  return { messages, messageCursors, newCursor, reset: false };
}
function countCompletedTurns(jsonl, options = {}) {
  return parseCompletedTurns(jsonl, options).turns.length;
}

// src/hooks/writeback.mjs
var SAFE_WRITEBACK_FAILURE = /* @__PURE__ */ Symbol("safeWritebackFailure");
var MAX_DRAIN_BATCHES = 8;
var MAX_DRAIN_ADMISSION_MS = 2e4;
function safeWritebackFailure(category = "unknown") {
  const safeCategory = isSafeErrorCategory(category) ? category : "unknown";
  const error = new Error(`safe writeback failed: ${safeCategory}`);
  error.name = "SafeWritebackError";
  error.category = safeCategory;
  error[SAFE_WRITEBACK_FAILURE] = true;
  return error;
}
function sanitizedWritebackFailure(error) {
  return error?.[SAFE_WRITEBACK_FAILURE] === true ? error : safeWritebackFailure();
}
async function queueAutomaticDream({
  client,
  config,
  logger,
  dir,
  sessionId,
  scope,
  targetTurn,
  legacyTranscriptEpoch
}) {
  const taskType = config.dream?.taskType ?? "memory";
  return runSessionDreams({
    client,
    config,
    logger,
    dir,
    sessionId,
    scope,
    taskType,
    targetTurn,
    leaseTtlMs: config.writeback.claimTtlMs,
    ...legacyTranscriptEpoch === void 0 ? {} : { legacyTranscriptEpoch }
  });
}
async function runLegacyWriteback(input, {
  client,
  config,
  logger,
  dir,
  sessionId,
  readTranscript
}) {
  const taskType = config.dream?.taskType ?? "memory";
  const { cursor, legacyTranscriptEpoch } = recoverLegacySessionReset(dir, sessionId);
  let jsonl = "";
  try {
    jsonl = readTranscript(input.transcript_path);
  } catch (e) {
    logger.warn(`cannot read transcript: ${e?.message || e}`);
    return;
  }
  const checkpointCursor = (nextCursor, expectedEpoch = legacyTranscriptEpoch) => checkpointLegacyWritebackCursor(dir, sessionId, {
    legacyTranscriptEpoch: expectedEpoch,
    cursor: nextCursor
  }).status === "updated";
  const turnOptions = { lastAssistantMessage: input.last_assistant_message };
  const { messages, messageCursors, newCursor, reset } = readNewCompletedTurns(jsonl, cursor, turnOptions);
  if (reset) {
    const rebased = rebaseLegacySessionDreamProgress(dir, sessionId, {
      taskType,
      completedTurns: countCompletedTurns(jsonl, turnOptions),
      expectedLegacyTranscriptEpoch: legacyTranscriptEpoch,
      expectedCursor: cursor,
      resetCursor: newCursor
    });
    if (rebased.status !== "rebased") return;
    finalizeLegacySessionReset(dir, sessionId, {
      legacyTranscriptEpoch: rebased.legacyTranscriptEpoch
    });
    return;
  }
  if (!messages.length) {
    checkpointCursor(newCursor);
    return;
  }
  await ensureMemoryStore(client, config);
  const scope = writeScope(config, { sessionId });
  const batches = chunkCompletedTurns(messages);
  let completedMessages = 0;
  for (const batch of batches) {
    await addMemories(client, config, { messages: batch, scope, sync: false });
    completedMessages += batch.length;
    if (!checkpointCursor(messageCursors[completedMessages - 1])) return;
  }
  if (!checkpointCursor(newCursor)) return;
  const completedTurns = countCompletedTurns(jsonl, turnOptions);
  const committed = commitLegacySessionCompletedTurns(dir, sessionId, {
    legacyTranscriptEpoch,
    completedTurns
  });
  if (committed.status !== "updated") return;
  const sessionState = getSessionState(dir, sessionId, taskType);
  if (!config.dream?.enabled || !shouldRunTurnDream(sessionState.lastDreamTurn, completedTurns)) return;
  await queueAutomaticDream({
    client,
    config,
    logger,
    dir,
    sessionId,
    scope,
    targetTurn: sessionState.completedTurns,
    legacyTranscriptEpoch
  });
}
function pendingLimits(config) {
  return {
    pendingMaxRecords: config.writeback.pendingMaxRecords,
    pendingMaxBytes: config.writeback.pendingMaxBytes
  };
}
function resolvedWriteMetadata(schema, metadata) {
  const output = /* @__PURE__ */ Object.create(null);
  for (const key of Object.keys(schema ?? {})) {
    if (metadata != null && Object.hasOwn(metadata, key)) output[key] = metadata[key];
  }
  return output;
}
function renewOwnedRecords(dir, sessionId, claimId, recordIds) {
  try {
    return renewClaim(dir, sessionId, {
      claimId,
      recordIds,
      now: Date.now()
    }).status === "renewed";
  } catch {
    return false;
  }
}
async function uploadClaimedBatch({
  client,
  config,
  dir,
  sessionId,
  claimId,
  recordIds,
  batch,
  scope,
  metadata
}) {
  if (!renewOwnedRecords(dir, sessionId, claimId, recordIds)) return { status: "lost" };
  let ownershipLost = false;
  const heartbeatMs = Math.max(1, Math.min(1e3, Math.floor(config.writeback.claimTtlMs / 3)));
  const heartbeat = setInterval(() => {
    if (!renewOwnedRecords(dir, sessionId, claimId, recordIds)) ownershipLost = true;
  }, heartbeatMs);
  heartbeat.unref?.();
  try {
    await addMemoryBatch(client, config, {
      messages: batch.messages,
      scope,
      metadata,
      sync: false
    });
  } finally {
    clearInterval(heartbeat);
  }
  if (ownershipLost || !renewOwnedRecords(dir, sessionId, claimId, recordIds)) {
    return { status: "lost" };
  }
  return { status: "uploaded" };
}
function consumeBatchRecords(remainingMessages, messageOwners, messageIds) {
  for (const messageId of messageIds) {
    const recordId = messageOwners.get(messageId);
    if (!recordId || !remainingMessages.has(recordId)) continue;
    const remaining = remainingMessages.get(recordId) - 1;
    if (remaining === 0) remainingMessages.delete(recordId);
    else remainingMessages.set(recordId, remaining);
  }
}
function logDeferredDrain(logger, result) {
  if (result.status === "budget") {
    logger.warn("safe writeback drain deferred: budget reached");
  } else if (result.status === "ownership_lost") {
    logger.warn("safe writeback drain deferred: claim ownership lost");
  }
}
async function flushSafeQueue({ client, config, dir, sessionId, scope }) {
  const session = getCaptureSession(dir, sessionId);
  const schema = config.writeback.dynamicMetadata ?? {};
  if (!requiredMetadataReady(session, schema)) {
    return { status: "metadata", uploadedRecords: session.uploadedRecords };
  }
  const claimId = randomUUID4();
  const admissionDeadline = Date.now() + MAX_DRAIN_ADMISSION_MS;
  let completedBatches = 0;
  let uploadedRecords = session.uploadedRecords;
  try {
    for (; ; ) {
      const claim = claimRecords(dir, sessionId, {
        claimId,
        now: Date.now(),
        claimTtlMs: config.writeback.claimTtlMs
      });
      if (claim.status === "empty") return { status: "empty", uploadedRecords };
      if (claim.status === "blocked") return { status: "blocked", uploadedRecords };
      if (completedBatches >= MAX_DRAIN_BATCHES || Date.now() >= admissionDeadline) {
        releaseClaim(dir, sessionId, claimId);
        return { status: "budget", uploadedRecords };
      }
      const metadata = resolvedWriteMetadata(schema, claim.metadata);
      const remainingMessages = new Map(
        claim.records.map((record) => [record.id, record.messages.length])
      );
      const messageOwners = new Map(claim.records.flatMap((record) => record.messages.map((message) => [message.messageId, record.id])));
      for (const batch of batchCapturedRecords(claim.records)) {
        if (completedBatches >= MAX_DRAIN_BATCHES || Date.now() >= admissionDeadline) {
          releaseClaim(dir, sessionId, claimId);
          return { status: "budget", uploadedRecords };
        }
        const ownedRecordIds = [...remainingMessages.keys()];
        const uploaded = await uploadClaimedBatch({
          client,
          config,
          dir,
          sessionId,
          claimId,
          recordIds: ownedRecordIds,
          batch,
          scope,
          metadata
        });
        if (uploaded.status === "lost") {
          releaseClaim(dir, sessionId, claimId);
          return { status: "ownership_lost", uploadedRecords };
        }
        const acknowledged = acknowledgeMessages(
          dir,
          sessionId,
          claimId,
          batch.messageIds
        );
        uploadedRecords = acknowledged.uploadedRecords;
        completedBatches += 1;
        consumeBatchRecords(remainingMessages, messageOwners, batch.messageIds);
      }
    }
  } catch (error) {
    releaseClaim(dir, sessionId, claimId, error);
    throw safeWritebackFailure(getCaptureSession(dir, sessionId).lastError);
  }
}
async function runSafeWriteback(input, { client, config, logger, dir, sessionId }) {
  const taskType = config.dream?.taskType ?? "memory";
  const session = getCaptureSession(dir, sessionId);
  const finalOutput = String(input.last_assistant_message ?? "");
  if (!finalOutput.trim()) {
    logger.warn("safe writeback skipped: missing trusted final assistant output");
    return;
  }
  const needsPrompt = config.writeback.mode === "conversation";
  const prompt = session.prompt?.content ?? "";
  const pairedPrompt = session.prompt != null && prompt === "" && session.prompt.sequence <= session.lastCapturedSequence;
  if (needsPrompt && !prompt.trim() && !pairedPrompt) {
    logger.warn("safe writeback skipped: missing trusted user prompt");
    return;
  }
  const limits = pendingLimits(config);
  const schema = config.writeback.dynamicMetadata ?? {};
  let enqueueCurrent;
  if (pairedPrompt) {
    enqueueCurrent = () => ({ accepted: true, duplicate: true });
  } else if (session.prompt == null) {
    const capturedAt = Date.now();
    enqueueCurrent = () => enqueueStandaloneOutput(
      dir,
      sessionId,
      finalOutput,
      limits,
      { capturedAt, metadataSchema: schema }
    );
  } else {
    const record = buildCapturedRecord({
      sessionId,
      sequence: session.prompt.sequence,
      mode: config.writeback.mode,
      prompt,
      finalOutput
    });
    if (!record) {
      logger.warn("safe writeback skipped: invalid trusted capture");
      return;
    }
    enqueueCurrent = () => enqueueRecord(
      dir,
      sessionId,
      record,
      limits,
      { metadataSchema: schema }
    );
  }
  let queued = enqueueCurrent();
  if (!queued.accepted) {
    const pending2 = getCaptureSession(dir, sessionId);
    if (requiredMetadataReady(pending2, schema)) {
      const recoveryScope = writeScope(config, { sessionId });
      try {
        await ensureMemoryStore(client, config);
        const recovery = await flushSafeQueue({
          client,
          config,
          dir,
          sessionId,
          scope: recoveryScope
        });
        logDeferredDrain(logger, recovery);
      } catch (error) {
        const safeError = sanitizedWritebackFailure(error);
        queued = enqueueCurrent();
        if (queued.accepted) logger.warn(safeError.message);
        else {
          logger.warn(
            `safe writeback capture paused: writeback failed: ${safeError.category}`
          );
        }
        throw safeError;
      }
      queued = enqueueCurrent();
    }
    if (!queued.accepted) {
      logger.warn(`safe writeback capture paused: ${queued.reason}`);
      return;
    }
  }
  const pending = getCaptureSession(dir, sessionId);
  if (!requiredMetadataReady(pending, schema)) return;
  const scope = writeScope(config, { sessionId });
  let uploadedRecords;
  if (queued.duplicate && pending.queue.length === 0) {
    uploadedRecords = pending.uploadedRecords;
  } else {
    try {
      await ensureMemoryStore(client, config);
      const drained = await flushSafeQueue({
        client,
        config,
        dir,
        sessionId,
        scope
      });
      ({ uploadedRecords } = drained);
      logDeferredDrain(logger, drained);
    } catch (error) {
      const safeError = sanitizedWritebackFailure(error);
      logger.warn(safeError.message);
      throw safeError;
    }
  }
  const sessionState = advanceSessionCompletedTurns(
    dir,
    sessionId,
    uploadedRecords,
    taskType
  );
  if (!config.dream?.enabled || !shouldRunTurnDream(sessionState.lastDreamTurn, sessionState.completedTurns)) return;
  try {
    await queueAutomaticDream({
      client,
      config,
      logger,
      dir,
      sessionId,
      scope,
      targetTurn: sessionState.completedTurns
    });
  } catch (error) {
    if (isCategorizedError(error, "dream failed")) {
      logger.warn(error.message);
      throw error;
    }
    const safeError = sanitizedWritebackFailure(error);
    logger.warn(safeError.message);
    throw safeError;
  }
}
async function runWriteback(input, {
  client,
  config,
  logger = makeLogger(),
  stateDir: stateDir2,
  readTranscript = (file) => fs3.readFileSync(file, "utf8")
}) {
  if (!config.writebackEnabled) return;
  const dir = stateDir2 ?? stateDir();
  const rawSessionId = String(input.session_id ?? "").trim();
  const mode = config.writeback?.mode ?? "legacy_transcript";
  if (mode === "legacy_transcript") {
    const sessionId = rawSessionId || "__default__";
    return runLegacyWriteback(input, {
      client,
      config,
      logger,
      dir,
      sessionId,
      readTranscript
    });
  }
  if (!rawSessionId) {
    logger.warn("safe writeback skipped: missing session_id");
    return;
  }
  return runSafeWriteback(input, {
    client,
    config,
    logger,
    dir,
    sessionId: rawSessionId
  });
}
function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => data += c);
    process.stdin.on("end", () => resolve(data || "{}"));
  });
}
async function main() {
  const logger = makeLogger();
  try {
    const input = JSON.parse(await readStdin());
    const { ok, config, error } = resolveConfig(process.env, loadFileConfig());
    if (!ok) {
      logger.debug(`disabled: ${error}`);
      return;
    }
    const client = await createClient(config);
    await runWriteback(input, { client, config, logger });
  } catch {
    logger.warn("writeback failed");
  }
}
if (import.meta.url === `file://${process.argv[1]}`) main();
export {
  main,
  runWriteback
};
