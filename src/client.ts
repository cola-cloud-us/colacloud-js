/**
 * COLA Cloud SDK Client
 */

import {
  AuthenticationError,
  ColaCloudError,
  NetworkError,
  NotFoundError,
  RateLimitError,
  ServerError,
  TimeoutError,
  ValidationError,
  normalizeApiErrorResponse,
} from './errors.js';
import { createPaginatedIterator } from './pagination.js';
import type {
  AvaDetail,
  AvaListParams,
  AvaSummary,
  BarcodeLookupResult,
  ColaCloudConfig,
  ColaDetail,
  ColaListParams,
  ColaListResponse,
  ColaSummary,
  CursorPagination,
  FormulaProcessingTime,
  FormulaProcessingTimesParams,
  PaginatedResponse,
  PermitteeDetail,
  PermitteeListParams,
  PermitteeSummary,
  ProcessingTime,
  ProcessingTimesParams,
  ProductionReport,
  ProductionReportsParams,
  QuotaInfo,
  ReferenceListResponse,
  ReferencePaginatedResponse,
  ReferenceSingleResponse,
  RegistrationProcessingTime,
  RegistrationProcessingTimesParams,
  ResponseWithQuota,
  SearchPage,
  SingleResponse,
  UsageStats,
} from './types.js';

const DEFAULT_BASE_URL = 'https://app.colacloud.us/api/v1';
const DEFAULT_TIMEOUT = 30000;

function searchParams(params: { page?: number; cursor?: string }): Record<string, unknown> {
  const { page, cursor } = params;
  if (cursor !== undefined) {
    if ((page !== undefined && page !== 1) || typeof cursor !== 'string' || cursor.trim() !== cursor) {
      throw new ValidationError('Use an empty or unmodified cursor without a page number.');
    }
    const copy = { ...params };
    delete copy.page;
    return copy;
  }
  if (page !== undefined && (!Number.isInteger(page) || page < 1 || page > 100)) {
    throw new ValidationError("Use pages 1 through 100, or start with cursor: ''.");
  }
  return { ...params };
}

type ListParams<P, C extends string | undefined> = Omit<P, 'cursor'> & { cursor?: C };

type IterationParams<P> = Omit<P, 'page'> & {
  /** Stop after at most this many page requests. */
  maxPages?: number;
};

function iterateSearch<T>(
  client: ColaCloud,
  path: string,
  { maxPages, cursor, ...filters }: { maxPages?: number; cursor?: string }
): AsyncIterable<T> {
  if (maxPages !== undefined && (!Number.isSafeInteger(maxPages) || maxPages < 1)) {
    throw new ValidationError('maxPages must be a positive integer.');
  }
  if (cursor === undefined) {
    return createPaginatedIterator<T, typeof filters>({
      params: filters,
      maxPages,
      fetchPage: async params => {
        const { data, quota } = await client.request<PaginatedResponse<T>>(
          'GET', path, searchParams(params)
        );
        return { response: data, quota };
      },
    });
  }

  // Each pass over the iterable needs its own continuation.
  const first = cursor;
  return {
    async *[Symbol.asyncIterator]() {
      let token = first;
      for (let n = 0; maxPages === undefined || n < maxPages; n++) {
        const { data: result } = await client.request<PaginatedResponse<T, CursorPagination>>(
          'GET', path, searchParams({ ...filters, cursor: token })
        );
        const { mode, has_more, next_cursor } = result.pagination;
        if (mode !== 'cursor' || typeof has_more !== 'boolean') {
          throw new ColaCloudError('Expected cursor pagination with has_more.');
        }
        if (
          has_more &&
          (typeof next_cursor !== 'string' || !next_cursor ||
            next_cursor === token || next_cursor.trim() !== next_cursor)
        ) {
          throw new ColaCloudError('Expected a new, nonempty next_cursor.');
        }
        yield* result.data;
        if (!has_more || !next_cursor || result.data.length === 0) return;
        token = next_cursor;
      }
    },
  };
}

/**
 * Convert camelCase params to snake_case for API
 * Handles consecutive capitals: ABVMin -> abv_min, productType -> product_type
 */
function toSnakeCase(params: Record<string, unknown>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    // Convert camelCase to snake_case, handling consecutive capitals
    const snakeKey = key
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2') // ABVMin -> ABV_Min
      .replace(/([a-z])([A-Z])/g, '$1_$2') // productType -> product_Type
      .toLowerCase();
    result[snakeKey] = String(value);
  }
  return result;
}

/**
 * Parse quota information from response headers.
 * The API returns either X-Detail-Views-* or X-List-Records-* headers
 * depending on the endpoint, plus X-Quota-Reset on all responses.
 */
function parseQuotaHeaders(headers: Headers): QuotaInfo | null {
  const reset = headers.get('X-Quota-Reset');
  if (reset === null) return null;

  // Try detail views first
  let limit = headers.get('X-Detail-Views-Limit');
  let remaining = headers.get('X-Detail-Views-Remaining');
  let meter: 'detail_views' | 'list_records' = 'detail_views';

  // Fall back to list records
  if (limit === null) {
    limit = headers.get('X-List-Records-Limit');
    remaining = headers.get('X-List-Records-Remaining');
    meter = 'list_records';
  }

  if (limit === null || remaining === null) return null;

  return {
    meter,
    limit: parseInt(limit, 10),
    remaining: parseInt(remaining, 10),
    reset: parseInt(reset, 10),
  };
}

/**
 * COLA Cloud API Client
 *
 * The main entry point for interacting with the COLA Cloud API.
 *
 * @example
 * ```typescript
 * import { ColaCloud } from 'colacloud';
 *
 * const client = new ColaCloud({ apiKey: 'your-api-key' });
 *
 * // Search COLAs
 * const { data, pagination } = await client.colas.list({ q: 'bourbon' });
 *
 * // Get a single COLA
 * const cola = await client.colas.get('12345678');
 *
 * // Iterate all results
 * for await (const cola of client.colas.iterate({ q: 'whiskey' })) {
 *   console.log(cola.ttb_id);
 * }
 * ```
 */
export class ColaCloud {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeout: number;

  /** COLA (Certificate of Label Approval) endpoints */
  public readonly colas: ColasResource;
  /** Permittee (business/permit holder) endpoints */
  public readonly permittees: PermitteesResource;
  /** Barcode lookup endpoint */
  public readonly barcodes: BarcodesResource;
  /** Usage statistics endpoint */
  public readonly usage: UsageResource;
  /** Processing times reference data endpoints */
  public readonly processingTimes: ProcessingTimesResource;
  /** Production reports reference data endpoints */
  public readonly productionReports: ProductionReportsResource;
  /** AVA (American Viticultural Area) reference data endpoints */
  public readonly avas: AvasResource;

  /**
   * Create a new COLA Cloud API client
   * @param config Configuration options
   */
  constructor(config: ColaCloudConfig) {
    if (!config.apiKey) {
      throw new Error('API key is required');
    }

    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl ?? DEFAULT_BASE_URL;
    this.timeout = config.timeout ?? DEFAULT_TIMEOUT;

    // Initialize resource handlers
    this.colas = new ColasResource(this);
    this.permittees = new PermitteesResource(this);
    this.barcodes = new BarcodesResource(this);
    this.usage = new UsageResource(this);
    this.processingTimes = new ProcessingTimesResource(this);
    this.productionReports = new ProductionReportsResource(this);
    this.avas = new AvasResource(this);
  }

  /**
   * Make an authenticated request to the API
   * @internal
   */
  async request<T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    params?: Record<string, unknown>
  ): Promise<ResponseWithQuota<T>> {
    // Build URL with query parameters for GET requests
    let url = `${this.baseUrl}${path}`;
    if (method === 'GET' && params && Object.keys(params).length > 0) {
      const searchParams = new URLSearchParams(toSnakeCase(params));
      url += `?${searchParams.toString()}`;
    }

    // Set up abort controller for timeout
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);

    try {
      const response = await fetch(url, {
        method,
        headers: {
          'X-API-Key': this.apiKey,
          'X-COLA-Client': 'javascript_sdk',
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        signal: controller.signal,
        // fetch would resend X-API-Key to whatever host a redirect names.
        redirect: 'manual',
      });

      clearTimeout(timeoutId);

      // Browsers hide a refused redirect behind an opaque response.
      if (
        response.type === 'opaqueredirect' ||
        (response.status >= 300 && response.status < 400)
      ) {
        throw new NetworkError(
          `Refused to follow a redirect from ${this.baseUrl}; check the baseUrl setting`
        );
      }

      // Parse quota headers
      const quota = parseQuotaHeaders(response.headers);

      // Handle errors
      if (!response.ok) {
        await this.handleErrorResponse(response, quota);
      }

      // Parse successful response
      const data = (await response.json()) as T;
      return { data, quota };
    } catch (error) {
      clearTimeout(timeoutId);

      // Handle abort (timeout)
      if (error instanceof Error && error.name === 'AbortError') {
        throw new TimeoutError(this.timeout);
      }

      // Re-throw our custom errors
      if (error instanceof ColaCloudError) {
        throw error;
      }

      // Wrap other errors as NetworkError
      throw new NetworkError(
        error instanceof Error ? error.message : 'Unknown error',
        error instanceof Error ? error : undefined
      );
    }
  }

  /**
   * Handle error responses from the API
   */
  private async handleErrorResponse(
    response: Response,
    quota: QuotaInfo | null
  ): Promise<never> {
    let errorData: unknown;
    try {
      errorData = await response.json();
    } catch {
      errorData = undefined;
    }

    const error = normalizeApiErrorResponse(
      errorData, response.statusText || 'Unknown error'
    );
    const { message } = error;

    switch (response.status) {
      case 401:
        throw new AuthenticationError(message, error);

      case 404:
        throw new NotFoundError('Resource', 'unknown', message, error);

      case 429: {
        const retryAfter = response.headers.get('Retry-After');
        const retrySeconds =
          retryAfter !== null && /^\d+$/.test(retryAfter) ? Number(retryAfter) : NaN;
        throw new RateLimitError(
          message,
          quota,
          Number.isSafeInteger(retrySeconds) ? retrySeconds : null,
          error
        );
      }

      case 400: {
        const fieldErrors = error.details && Object.values(error.details).every(
          value => Array.isArray(value) && value.every(item => typeof item === 'string')
        ) ? error.details as Record<string, string[]> : undefined;
        throw new ValidationError(message, fieldErrors, error);
      }

      default:
        if (response.status >= 500) {
          throw new ServerError(message, response.status, error);
        }
        throw new ColaCloudError(
          message, response.status, error.code, error.details, error.upgradeUrl
        );
    }
  }
}

/**
 * COLA (Certificate of Label Approval) resource handler
 */
class ColasResource {
  constructor(private readonly client: ColaCloud) {}

  /**
   * List and search COLAs with pagination
   * @param params Search and filter parameters
   * @returns Paginated list of COLA summaries
   */
  async list<C extends string | undefined = undefined>(
    params?: ListParams<ColaListParams, C>
  ): Promise<ColaListResponse<SearchPage<C>>> {
    return (await this.listWithQuota(params)).data;
  }

  /** Return the same page together with quota information from the response headers. */
  async listWithQuota<C extends string | undefined = undefined>(
    params?: ListParams<ColaListParams, C>
  ): Promise<ResponseWithQuota<ColaListResponse<SearchPage<C>>>> {
    return this.client.request<ColaListResponse<SearchPage<C>>>(
      'GET', '/colas', searchParams(params ?? {})
    );
  }

  /**
   * Get a single COLA by TTB ID
   * @param ttbId The unique TTB identifier
   * @returns Full COLA details including images and barcodes
   */
  async get(ttbId: string): Promise<ColaDetail> {
    try {
      const result = await this.client.request<SingleResponse<ColaDetail>>(
        'GET',
        `/colas/${encodeURIComponent(ttbId)}`
      );
      return result.data.data;
    } catch (error) {
      // Enhance NotFoundError with resource info
      if (error instanceof NotFoundError) {
        throw new NotFoundError('COLA', ttbId);
      }
      throw error;
    }
  }

  /**
   * Get a single COLA with quota information
   * @param ttbId The unique TTB identifier
   * @returns COLA details with quota info
   */
  async getWithQuota(ttbId: string): Promise<ResponseWithQuota<ColaDetail>> {
    try {
      const result = await this.client.request<SingleResponse<ColaDetail>>(
        'GET',
        `/colas/${encodeURIComponent(ttbId)}`
      );
      return { data: result.data.data, quota: result.quota };
    } catch (error) {
      if (error instanceof NotFoundError) {
        throw new NotFoundError('COLA', ttbId);
      }
      throw error;
    }
  }

  /**
   * Create an async iterator that automatically pages through all results
   * @param params Search and filter parameters (page is ignored)
   * @returns Async iterable that yields individual COLA summaries
   *
   * @example
   * ```typescript
   * for await (const cola of client.colas.iterate({ q: 'bourbon' })) {
   *   console.log(cola.ttb_id, cola.brand_name);
   * }
   * ```
   */
  iterate(params: IterationParams<ColaListParams> = {}): AsyncIterable<ColaSummary> {
    return iterateSearch<ColaSummary>(this.client, '/colas', params);
  }
}

/**
 * Permittee (business/permit holder) resource handler
 */
class PermitteesResource {
  constructor(private readonly client: ColaCloud) {}

  /**
   * List and search permittees with pagination
   * @param params Search and filter parameters
   * @returns Paginated list of permittee summaries
   */
  async list<C extends string | undefined = undefined>(
    params?: ListParams<PermitteeListParams, C>
  ): Promise<PaginatedResponse<PermitteeSummary, SearchPage<C>>> {
    return (await this.listWithQuota(params)).data;
  }

  /** Return the same page together with quota information from the response headers. */
  async listWithQuota<C extends string | undefined = undefined>(
    params?: ListParams<PermitteeListParams, C>
  ): Promise<ResponseWithQuota<PaginatedResponse<PermitteeSummary, SearchPage<C>>>> {
    return this.client.request<PaginatedResponse<PermitteeSummary, SearchPage<C>>>(
      'GET', '/permittees', searchParams(params ?? {})
    );
  }

  /**
   * Get a single permittee by permit number
   * @param permitNumber The unique permit number
   * @returns Full permittee details including recent COLAs
   */
  async get(permitNumber: string): Promise<PermitteeDetail> {
    try {
      const result = await this.client.request<SingleResponse<PermitteeDetail>>(
        'GET',
        `/permittees/${encodeURIComponent(permitNumber)}`
      );
      return result.data.data;
    } catch (error) {
      if (error instanceof NotFoundError) {
        throw new NotFoundError('Permittee', permitNumber);
      }
      throw error;
    }
  }

  /**
   * Get a single permittee with quota information
   * @param permitNumber The unique permit number
   * @returns Permittee details with quota info
   */
  async getWithQuota(
    permitNumber: string
  ): Promise<ResponseWithQuota<PermitteeDetail>> {
    try {
      const result = await this.client.request<SingleResponse<PermitteeDetail>>(
        'GET',
        `/permittees/${encodeURIComponent(permitNumber)}`
      );
      return { data: result.data.data, quota: result.quota };
    } catch (error) {
      if (error instanceof NotFoundError) {
        throw new NotFoundError('Permittee', permitNumber);
      }
      throw error;
    }
  }

  /**
   * Create an async iterator that automatically pages through all results
   * @param params Search and filter parameters (page is ignored)
   * @returns Async iterable that yields individual permittee summaries
   *
   * @example
   * ```typescript
   * for await (const permittee of client.permittees.iterate({ state: 'CA' })) {
   *   console.log(permittee.company_name);
   * }
   * ```
   */
  iterate(params: IterationParams<PermitteeListParams> = {}): AsyncIterable<PermitteeSummary> {
    return iterateSearch<PermitteeSummary>(this.client, '/permittees', params);
  }
}

/**
 * Barcode lookup resource handler
 */
class BarcodesResource {
  constructor(private readonly client: ColaCloud) {}

  /**
   * Look up COLAs by barcode value
   * @param barcodeValue The barcode to search for (UPC, EAN, etc.)
   * @returns Barcode information and associated COLAs
   */
  async lookup(barcodeValue: string): Promise<BarcodeLookupResult> {
    try {
      const result = await this.client.request<
        SingleResponse<BarcodeLookupResult>
      >('GET', `/barcode/${encodeURIComponent(barcodeValue)}`);
      return result.data.data;
    } catch (error) {
      if (error instanceof NotFoundError) {
        throw new NotFoundError('Barcode', barcodeValue);
      }
      throw error;
    }
  }

  /**
   * Look up barcode with quota information
   * @param barcodeValue The barcode to search for
   * @returns Barcode lookup result with quota info
   */
  async lookupWithQuota(
    barcodeValue: string
  ): Promise<ResponseWithQuota<BarcodeLookupResult>> {
    try {
      const result = await this.client.request<
        SingleResponse<BarcodeLookupResult>
      >('GET', `/barcode/${encodeURIComponent(barcodeValue)}`);
      return { data: result.data.data, quota: result.quota };
    } catch (error) {
      if (error instanceof NotFoundError) {
        throw new NotFoundError('Barcode', barcodeValue);
      }
      throw error;
    }
  }
}

/**
 * Usage statistics resource handler
 */
class UsageResource {
  constructor(private readonly client: ColaCloud) {}

  /**
   * Get API usage statistics for the current account
   * @returns Usage statistics including limits and current usage
   */
  async get(): Promise<UsageStats> {
    const result = await this.client.request<SingleResponse<UsageStats>>(
      'GET',
      '/usage'
    );
    return result.data.data;
  }

  /**
   * Get usage statistics with quota information
   * @returns Usage statistics with quota info
   */
  async getWithQuota(): Promise<ResponseWithQuota<UsageStats>> {
    const result = await this.client.request<SingleResponse<UsageStats>>(
      'GET',
      '/usage'
    );
    return { data: result.data.data, quota: result.quota };
  }
}

/**
 * Processing times reference data resource handler
 */
class ProcessingTimesResource {
  constructor(private readonly client: ColaCloud) {}

  /**
   * Get processing times overview
   * @param params Optional filter parameters
   * @returns Processing times data with total count
   */
  async list(
    params: ProcessingTimesParams = {}
  ): Promise<ReferenceListResponse<ProcessingTime>> {
    const result = await this.client.request<
      ReferenceListResponse<ProcessingTime>
    >('GET', '/processing-times', params as Record<string, unknown>);
    return result.data;
  }

  /**
   * Get formula processing times
   * @param params Optional filter parameters
   * @returns Formula processing times data with total count
   */
  async formula(
    params: FormulaProcessingTimesParams = {}
  ): Promise<ReferenceListResponse<FormulaProcessingTime>> {
    const result = await this.client.request<
      ReferenceListResponse<FormulaProcessingTime>
    >('GET', '/processing-times/formula', params as Record<string, unknown>);
    return result.data;
  }

  /**
   * Get registration processing times
   * @param params Optional filter parameters
   * @returns Registration processing times data with total count
   */
  async registration(
    params: RegistrationProcessingTimesParams = {}
  ): Promise<ReferenceListResponse<RegistrationProcessingTime>> {
    const result = await this.client.request<
      ReferenceListResponse<RegistrationProcessingTime>
    >(
      'GET',
      '/processing-times/registration',
      params as Record<string, unknown>
    );
    return result.data;
  }
}

/**
 * Production reports reference data resource handler
 */
class ProductionReportsResource {
  constructor(private readonly client: ColaCloud) {}

  /**
   * List production reports with pagination
   * @param params Filter and pagination parameters
   * @returns Paginated production reports data
   */
  async list(
    params: ProductionReportsParams = {}
  ): Promise<ReferencePaginatedResponse<ProductionReport>> {
    const result = await this.client.request<
      ReferencePaginatedResponse<ProductionReport>
    >('GET', '/production-reports', params as Record<string, unknown>);
    return result.data;
  }
}

/**
 * AVA (American Viticultural Area) reference data resource handler
 */
class AvasResource {
  constructor(private readonly client: ColaCloud) {}

  /**
   * List and search AVAs
   * @param params Optional filter parameters
   * @returns AVA data with total count
   */
  async list(
    params: AvaListParams = {}
  ): Promise<ReferenceListResponse<AvaSummary>> {
    const result = await this.client.request<
      ReferenceListResponse<AvaSummary>
    >('GET', '/avas', params as Record<string, unknown>);
    return result.data;
  }

  /**
   * Get a single AVA by ID
   * @param avaId The unique AVA identifier
   * @returns Full AVA details
   */
  async get(avaId: string): Promise<AvaDetail> {
    try {
      const result = await this.client.request<
        ReferenceSingleResponse<AvaDetail>
      >('GET', `/avas/${encodeURIComponent(avaId)}`);
      return result.data.data;
    } catch (error) {
      if (error instanceof NotFoundError) {
        throw new NotFoundError('AVA', avaId);
      }
      throw error;
    }
  }
}
