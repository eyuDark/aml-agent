// One-line structured logs: `21:43:05 INFO  [component] message key=value …`.
// Log IDs, counts and statuses only — never customer names, wallet addresses, keys or tokens.
type Level = 'info' | 'warn' | 'error';
type Fields = Record<string, string | number | boolean | null | undefined>;

const tty = process.stdout.isTTY;
const COLOR: Record<Level, string> = { info: '\x1b[36m', warn: '\x1b[33m', error: '\x1b[31m' };

function line(level: Level, component: string, msg: string, fields?: Fields): string {
  const time = new Date().toISOString().slice(11, 19);
  const tag = level.toUpperCase().padEnd(5);
  const kv = fields
    ? Object.entries(fields)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${k}=${String(v).replace(/\s+/g, ' ')}`)
        .join(' ')
    : '';
  const head = tty ? `${COLOR[level]}${tag}\x1b[0m` : tag;
  return `${time} ${head} [${component}] ${msg.replace(/\s+/g, ' ')}${kv ? ' ' + kv : ''}`;
}

export function logger(component: string) {
  return {
    info: (msg: string, fields?: Fields) => console.log(line('info', component, msg, fields)),
    warn: (msg: string, fields?: Fields) => console.warn(line('warn', component, msg, fields)),
    error: (msg: string, fields?: Fields) => console.error(line('error', component, msg, fields)),
  };
}

export const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);
