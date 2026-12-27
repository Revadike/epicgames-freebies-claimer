import type { ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline/promises';
import { errorMessage } from '../errors.ts';
import type { CallbackParams } from '../types.ts';
import { REDIRECT_PATH } from './constants.ts';

/**
 * Extract the OAuth callback parameters from a parsed callback URL.
 *
 * @param url - Parsed callback URL.
 * @returns The code, state, and authorization error parameters.
 */
const readCallbackParams = (url: URL): CallbackParams => {
  const error = url.searchParams.get('error') ?? '';
  const description = url.searchParams.get('error_description') ?? '';
  return {
    code: url.searchParams.get('code') ?? '',
    state: url.searchParams.get('state') ?? '',
    error: description ? `${error}: ${description}` : error
  };
};

/**
 * Validate and parse a loopback callback URL, either pasted manually or received by the listener.
 *
 * @param raw - Full callback URL, optionally wrapped in quotes.
 * @param expectedState - OAuth state generated for the current login attempt.
 * @param redirectUri - Optional redirect URI whose port must match when specified.
 * @returns The parsed code, state, and authorization error parameters.
 */
export const parseCallbackUrl = (raw: string, expectedState: string, redirectUri?: string): CallbackParams => {
  const trimmed = raw
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .trim();
  if (!trimmed) {
    throw new Error('No callback URL was provided');
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error('The callback URL is not a valid URL');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('The callback URL must start with http:// or https://');
  }

  if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') {
    throw new Error('The callback URL must point to a loopback address');
  }

  const expectedPort = redirectUri ? new URL(redirectUri).port : '';
  const actualPort = url.port || (url.protocol === 'https:' ? '443' : '80');
  if (expectedPort && actualPort !== expectedPort) {
    throw new Error(`The callback URL must use port ${expectedPort}`);
  }

  if (url.pathname !== REDIRECT_PATH) {
    throw new Error(`The callback URL path must be ${REDIRECT_PATH}`);
  }

  const callback = readCallbackParams(url);
  if (callback.error) {
    return callback;
  }

  if (!callback.state) {
    throw new Error('The callback URL is missing the state parameter');
  }

  if (callback.state !== expectedState) {
    throw new Error('The callback URL state does not match this login attempt');
  }

  if (!callback.code) {
    throw new Error('The callback URL is missing the code parameter');
  }

  return callback;
};

const respond = (response: ServerResponse, status: number, title: string, body: string): void => {
  response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  response.end(`<!doctype html><meta charset="utf-8"><title>${title}</title><p>${body}</p>`);
};

/**
 * Start a loopback HTTP listener that receives the Epic OAuth redirect.
 *
 * @param state - OAuth state that the callback must echo back.
 * @param timeoutMs - Maximum time to wait for the callback.
 * @returns The redirect URI, a promise resolving to the code, and a close function.
 */
export const startLoopback = async (
  state: string,
  timeoutMs: number
): Promise<{ redirectUri: string; wait: Promise<string>; close: () => void }> => {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Failed to bind loopback login listener');
  }

  const redirectUri = `http://127.0.0.1:${address.port}${REDIRECT_PATH}`;
  let timer: NodeJS.Timeout | undefined;
  let finish: (error?: Error, code?: string) => void = () => {};
  const wait = new Promise<string>((resolve, reject) => {
    finish = (error?: Error, code?: string): void => {
      clearTimeout(timer);
      server.close();
      if (error) {
        reject(error);
      } else {
        resolve(code ?? '');
      }
    };
    timer = setTimeout(() => finish(new Error('Timed out waiting for authorization')), timeoutMs);
    server.on('error', finish);
    server.on('request', (incoming, response) => {
      const url = new URL(incoming.url ?? '/', redirectUri);
      if (url.pathname !== REDIRECT_PATH) {
        response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Not found');
        return;
      }

      const callback = readCallbackParams(url);
      if (callback.error || callback.state !== state || !callback.code) {
        const message = callback.error
          ? `Authorization failed: ${callback.error}`
          : callback.state !== state ? 'OAuth state mismatch' : 'Callback is missing an authorization code';
        respond(response, 400, 'Authorization failed', 'Authorization failed. Check the terminal.');
        finish(new Error(message));
        return;
      }

      respond(response, 200, 'Authorization complete', 'Authorization complete. You can close this tab.');
      finish(undefined, callback.code);
    });
  });
  return { redirectUri, wait, close: () => finish() };
};

/**
 * Read the callback URL pasted by the user for alternative login on headless hosts.
 *
 * @param stdin - Input stream to read pasted callback URLs from.
 * @param redirectUri - Redirect URI used to validate the callback port.
 * @param state - OAuth state that the callback must echo back.
 * @param print - Output callback for prompts and validation errors.
 * @param timeoutMs - Maximum time to wait for input.
 * @returns The authorization code.
 */
export const readAltCallback = async (
  stdin: NodeJS.ReadableStream,
  redirectUri: string,
  state: string,
  print: (message: string) => void,
  timeoutMs: number
): Promise<string> => {
  const lines = createInterface({ input: stdin, terminal: false });
  let timer: NodeJS.Timeout | undefined;
  let rejectFailure: (error: Error) => void = () => {};
  const failure = new Promise<never>((_, reject) => {
    rejectFailure = reject;
    timer = setTimeout(() => reject(new Error('Timed out waiting for authorization')), timeoutMs);
  });
  const onError = (error: Error): void => rejectFailure(error);
  stdin.once('error', onError);
  const input = (async (): Promise<string> => {
    for await (const line of lines) {
      let callback: CallbackParams;
      try {
        callback = parseCallbackUrl(line, state, redirectUri);
      } catch (error) {
        print(`${errorMessage(error)} Paste the full callback URL and press Enter.`);
        continue;
      }

      if (callback.error) {
        throw new Error(`Authorization failed: ${callback.error}`);
      }

      print('Authorization callback received.');
      return callback.code;
    }

    throw new Error('Input closed before a callback URL was provided');
  })();
  try {
    return await Promise.race([input, failure]);
  } finally {
    clearTimeout(timer);
    stdin.off('error', onError);
    lines.close();
  }
};
