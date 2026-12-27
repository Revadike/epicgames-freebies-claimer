import type { IncomingHttpHeaders, IncomingMessage, RequestOptions as NodeRequestOptions } from 'node:http';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';
import { HttpError, httpError } from './errors.ts';
import type { HttpResponse, RequestOptions } from './types.ts';

const DEFAULT_TIMEOUT_MS = 20_000;
export const DEFAULT_RETRY_DELAYS = [2000, 5000, 10000];
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD']);

const headerValue = (headers: IncomingHttpHeaders, name: string): string | undefined => {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
};

/**
 * Parse a `Retry-After` header into epoch milliseconds when retrying is allowed.
 * Accepts delta-seconds or an HTTP-date and returns `undefined` when missing or invalid.
 *
 * @param headers - Response headers.
 * @param now - Current time in milliseconds.
 * @returns The retry time in epoch milliseconds, or `undefined`.
 */
export const parseRetryAfter = (headers: IncomingHttpHeaders, now = Date.now()): number | undefined => {
  const value = headerValue(headers, 'retry-after');
  if (!value) {
    return undefined;
  }

  const seconds = Number(value);
  const until = Number.isFinite(seconds) ? now + seconds * 1000 : Date.parse(value);
  return Number.isFinite(until) && until >= now ? until : undefined;
};

const sendRequest = (target: URL, method: string, options: RequestOptions, timeoutMs: number): Promise<HttpResponse> =>
  new Promise((resolve, reject) => {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
    const fail = (error: unknown): void => {
      reject(timeoutSignal.aborted ? new Error(`Request timed out after ${timeoutMs}ms: ${method} ${target.origin}`) : error);
    };
    const requestOptions: NodeRequestOptions = { method, headers: options.headers, signal };
    const onResponse = (response: IncomingMessage): void => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => {
        resolve({ status: response.statusCode ?? 0, headers: response.headers, text: Buffer.concat(chunks).toString('utf8') });
      });
      response.on('error', fail);
    };

    let req: ReturnType<typeof httpRequest>;
    try {
      req = target.protocol === 'http:'
        ? httpRequest(target, requestOptions, onResponse)
        : httpsRequest(target, requestOptions, onResponse);
    } catch (error) {
      fail(error);
      return;
    }

    req.on('error', fail);
    if (options.body !== undefined) {
      req.write(options.body);
    }

    req.end();
  });

/**
 * Send an HTTP or HTTPS request with a total deadline, optional shutdown signal,
 * and retry handling. `GET` and `HEAD` retry network errors and 429/5xx responses
 * with a 2s/5s/10s backoff by default; other methods never retry unless
 * `retryDelays` is passed. A `Retry-After` header on 429 or 503 overrides the
 * configured delay for that attempt.
 *
 * @param url - Absolute `http:` or `https:` URL.
 * @param options - Request method, headers, body, timeout, signal, and retry policy.
 * @returns The raw response, including non-2xx statuses.
 */
export const request = async (url: string, options: RequestOptions = {}): Promise<HttpResponse> => {
  const target = new URL(url);
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new Error(`Unsupported protocol: ${target.protocol}`);
  }

  const method = (options.method ?? 'GET').toUpperCase();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const retryDelays = options.retryDelays ?? (IDEMPOTENT_METHODS.has(method) ? DEFAULT_RETRY_DELAYS : []);
  for (let attempt = 0; ; attempt += 1) {
    const delay = retryDelays[attempt];
    let response: HttpResponse;
    try {
      response = await sendRequest(target, method, options, timeoutMs);
    } catch (error) {
      if (delay === undefined || options.signal?.aborted) {
        throw error;
      }

      await sleep(delay, undefined, options.signal ? { signal: options.signal } : undefined);
      continue;
    }

    if ((response.status !== 429 && response.status < 500) || delay === undefined) {
      return response;
    }

    const until = response.status === 429 || response.status === 503 ? parseRetryAfter(response.headers) : undefined;
    await sleep(until === undefined ? delay : Math.max(0, until - Date.now()), undefined, options.signal ? { signal: options.signal } : undefined);
  }
};

/**
 * Send a request and parse its JSON body.
 *
 * @param url - Absolute `http:` or `https:` URL.
 * @param options - Forwarded to {@link request}.
 * @returns The parsed JSON payload.
 * @throws {HttpError} When the response is not 2xx or the body is not valid JSON.
 */
export const requestJson = async <T>(url: string, options: RequestOptions = {}): Promise<T> => {
  const response = await request(url, options);
  if (response.status < 200 || response.status >= 300) {
    throw httpError(response);
  }

  try {
    return JSON.parse(response.text) as T;
  } catch {
    throw new HttpError(`Invalid JSON response (HTTP ${response.status})`, response.status, '', response.text);
  }
};