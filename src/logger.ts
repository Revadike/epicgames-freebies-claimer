import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { styleText } from 'node:util';
import { getDataDir } from './storage.ts';

/**
 * Extract a readable message from an unknown thrown value.
 *
 * @param error - Caught error or arbitrary value.
 * @returns The error message, or the stringified value.
 */
export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Minimal logger used across the CLI.
 */
export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/**
 * Logger with a per-instance flush for queued file writes.
 */
export type FileLogger = Logger & {
  flush(): Promise<void>;
};

const LEVELS = {
  info: { label: 'INFO', format: 'green' as const },
  warn: { label: 'WARN', format: 'magenta' as const },
  error: { label: 'ERROR', format: ['bold', 'red'] as const }
};

type Level = keyof typeof LEVELS;

const pad = (value: number): string => String(value).padStart(2, '0');

/**
 * Create a logger writing `YYYY-MM-DD HH:mm:ss | LEVEL | message` lines.
 *
 * Console output is colored when stdout is a TTY (info green, warn magenta,
 * error red bold); files stay plain. Log lines are appended to a daily file
 * under `<dataDir>/logs/YYYYMMDD.log` unless `file` is false or a custom
 * `logPath` is given. Pass `logDir` to change the daily log directory. Each
 * logger owns its async write queue and can be flushed with `flush()`.
 *
 * @param options - Logger settings controlling file logging and log location.
 * @returns A logger with `info`, `warn`, `error`, and `flush` methods.
 *
 * @example
 * ```ts
 * const logger = createLogger();
 * logger.info('Claim run started');
 * await logger.flush();
 * ```
 */
export const createLogger = (options: { file?: boolean; logPath?: string; logDir?: string } = {}): FileLogger => {
  const useColor = Boolean(process.stdout.isTTY);
  let queue: Promise<void> = Promise.resolve();
  let dirReady: Promise<void> | undefined;
  const enqueue = (task: () => Promise<void>): void => {
    queue = queue.then(task).catch(() => {
      // Logging must never interrupt the claim run.
    });
  };

  const write = (level: Level, message: string): void => {
    const now = new Date();
    const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const time = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    const { label, format } = LEVELS[level];
    const title = label.padEnd(5);
    const line = `${date} ${time} | ${title} | ${message}`;
    const coloredTitle = useColor ? styleText(format, title, { validateStream: false }) : title;
    const consoleLine = useColor ? `${date} ${time} | ${coloredTitle} | ${message}` : line;
    if (level === 'info') {
      console.info(consoleLine);
    } else if (level === 'warn') {
      console.warn(consoleLine);
    } else {
      console.error(consoleLine);
    }

    if (options.file === false) {
      return;
    }

    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
    const logPath = options.logPath ?? join(options.logDir ?? join(getDataDir(), 'logs'), `${stamp}.log`);
    const createDir = !options.logPath;
    enqueue(async () => {
      if (createDir) {
        dirReady ??= mkdir(dirname(logPath), { recursive: true })
          .then(() => undefined)
          .catch((error: unknown) => {
            dirReady = undefined;
            throw error;
          });
        await dirReady;
      }

      await appendFile(logPath, `${line}\n`, 'utf8');
    });
  };

  return {
    info: (message: string) => write('info', message),
    warn: (message: string) => write('warn', message),
    error: (message: string) => write('error', message),
    flush: async (): Promise<void> => {
      await queue;
    }
  };
};
