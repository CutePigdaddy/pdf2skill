const UNSAFE_START = new Set('-?:,[]{}#&*!|>\'"%@` ');
const NUMBER_RE = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;
const KEYWORD_RE = /^(?:~|null|true|false|yes|no|on|off)$/i;

/** Return value as a YAML scalar, single-quoting only when needed. */
export function formatYamlScalar(value: string): string {
  const text = String(value);
  const unsafe =
    text.length === 0 ||
    UNSAFE_START.has(text[0]) ||
    /\s$/.test(text) ||
    /[\n\r\t]/.test(text) ||
    text.includes(': ') ||
    text.includes(' #') ||
    /[,[\]{}]/.test(text) ||
    text.endsWith(':') ||
    NUMBER_RE.test(text) ||
    KEYWORD_RE.test(text);
  return unsafe ? `'${text.replace(/'/g, "''")}'` : text;
}
