import type { IncomingHttpHeaders } from 'node:http';
import type { HttpResponse } from './types.ts';

const MAX_ERROR_TEXT = 300;

/**
 * Extract a readable message from an unknown thrown value.
 *
 * @param error - Caught error or arbitrary value.
 * @returns The error message, or the stringified value.
 */
export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Error thrown for failed HTTP responses or invalid JSON payloads.
 */
export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body?: string;
  readonly headers?: IncomingHttpHeaders;

  constructor(message: string, status: number, code = '', body?: string, headers?: IncomingHttpHeaders) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    if (body !== undefined) {
      this.body = body;
    }

    if (headers !== undefined) {
      this.headers = headers;
    }
  }
}

/**
 * Detect an HTML anti-bot or proxy block page.
 *
 * @param response Response headers and body to classify.
 * @returns Whether the payload looks like an HTML challenge page.
 */
export const isChallengeResponse = (response: Pick<HttpResponse, 'headers' | 'text'>): boolean => {
  const contentType = response.headers['content-type'];
  const type = Array.isArray(contentType) ? contentType[0] : contentType;
  const body = response.text.trimStart().toLowerCase();
  return (type?.toLowerCase().includes('text/html') ?? false) || body.startsWith('<!doctype html') || body.startsWith('<html');
};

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
  const prefix = context ? `${context}: ` : '';
  if (isChallengeResponse(response)) {
    return new HttpError(`${prefix}Request failed (HTTP ${response.status}): blocked by an anti-bot or proxy challenge`, response.status, '', response.text, response.headers);
  }

  const { code, message } = parseError(response.text);
  const detail = message ? `: ${message}` : '';
  return new HttpError(`${prefix}Request failed (HTTP ${response.status})${detail}`, response.status, code, response.text, response.headers);
};
