import type { IncomingMessage, RequestOptions as NodeRequestOptions } from 'node:http';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';
import type { HttpResponse, RequestOptions } from './types.ts';

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_RETRY_DELAYS = [2000, 5000, 10000];
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD']);
const MAX_ERROR_TEXT = 300;

/**
 * Error thrown for failed HTTP responses or invalid JSON payloads.
 */
export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body?: string;

  constructor(message: string, status: number, code = '', body?: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    if (body !== undefined) {
      this.body = body;
    }
  }
}

/**
 * Parse an Epic or plain-text error body into a code and message.
 * Plain-text bodies are truncated so callers do not echo raw payloads.
 *
 * @param text - Raw response body.
 * @returns The parsed error code and message.
 */
export const parseError = (text: string): { code: string; message: string } => {
  const trimmed = text.trim();
  if (!trimmed) {
    return { code: '', message: '' };
  }

  let data: unknown;
  try {
    data = JSON.parse(trimmed);
  } catch {
    data = trimmed;
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { code: '', message: trimmed.slice(0, MAX_ERROR_TEXT) };
  }

  const record = data as Record<string, unknown>;
  const pick = (...keys: string[]): string => {
    for (const key of keys) {
      const value = record[key];
      if (typeof value === 'string' && value.trim()) {
        return value.trim();
      }
    }

    return '';
  };
  const numeric = record.numericErrorCode;
  const code = pick('errorCode', 'error') || (typeof numeric === 'number' || typeof numeric === 'string' ? String(numeric).trim() : '');
  return {
    code,
    message: pick('errorMessage', 'error_description', 'message', 'errorCode', 'error')
  };
};

/**
 * Build an {@link HttpError} from a non-successful HTTP response.
 *
 * @param response - Failed HTTP response.
 * @param context - Optional label describing the request.
 * @returns An {@link HttpError} containing the parsed code, message, and raw body.
 */
export const httpError = (response: HttpResponse, context?: string): HttpError => {
  const { code, message } = parseError(response.text);
  const prefix = context ? `${context}: ` : '';
  const detail = message ? `: ${message}` : '';
  return new HttpError(`${prefix}Request failed (HTTP ${response.status})${detail}`, response.status, code, response.text);
};

const sendRequest = (target: URL, method: string, options: RequestOptions, timeoutMs: number): Promise<HttpResponse> =>
  new Promise((resolve, reject) => {
    const requestOptions: NodeRequestOptions = { method, headers: options.headers };
    const onResponse = (response: IncomingMessage): void => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => {
        resolve({ status: response.statusCode ?? 0, headers: response.headers, text: Buffer.concat(chunks).toString('utf8') });
      });
      response.on('error', reject);
    };

    const req = target.protocol === 'http:'
      ? httpRequest(target, requestOptions, onResponse)
      : httpsRequest(target, requestOptions, onResponse);
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms: ${method} ${target.origin}`));
    });
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }

    req.end();
  });

/**
 * Send an HTTP or HTTPS request with timeout and retry handling.
 * `GET` and `HEAD` retry network errors and 429/5xx responses with a 2s/5s/10s
 * backoff by default; other methods never retry unless `retryDelays` is passed.
 * A `Retry-After` header on 429 or 503 overrides the configured delay for that attempt.
 *
 * @param url - Absolute `http:` or `https:` URL.
 * @param options - Request method, headers, body, timeout, and retry policy.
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
    try {
      const response = await sendRequest(target, method, options, timeoutMs);
      if ((response.status !== 429 && response.status < 500) || delay === undefined) {
        return response;
      }

      let waitMs = delay;
      const header = response.headers['retry-after'];
      const retryAfter = Array.isArray(header) ? header[0] : header;
      if ((response.status === 429 || response.status === 503) && retryAfter) {
        const seconds = Number(retryAfter);
        const parsed = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
        if (Number.isFinite(parsed) && parsed >= 0) {
          waitMs = parsed;
        }
      }

      await sleep(waitMs);
    } catch (error) {
      if (delay === undefined) {
        throw error;
      }

      await sleep(delay);
    }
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