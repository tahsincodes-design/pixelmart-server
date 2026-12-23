const SCRIPT_OR_STYLE_BLOCK = /<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const HTML_COMMENT = /<!--[\s\S]*?-->/g;
const HTML_TAG = /<[A-Za-z/!][^<>]*>/g;
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

export interface StripControlCharactersOptions {
  readonly preserveNewlines?: boolean;
}

/** Removes script/style blocks, comments and markup from model text. */
export function stripHtmlTags(value: string): string {
  return value
    .replace(SCRIPT_OR_STYLE_BLOCK, ' ')
    .replace(HTML_COMMENT, ' ')
    .replace(HTML_TAG, ' ');
}

export function stripControlCharacters(
  value: string,
  options: StripControlCharactersOptions = {},
): string {
  const normalized = options.preserveNewlines === true ? value.replace(/\r\n?/g, '\n') : value;
  return normalized.replace(CONTROL_CHARACTERS, '');
}

/** Truncates without leaving a dangling UTF-16 high surrogate. */
export function truncateText(value: string, maxLength: number): string {
  if (maxLength <= 0) return '';
  if (value.length <= maxLength) return value;
  const sliced = value.slice(0, maxLength);
  const lastCode = sliced.charCodeAt(sliced.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    return sliced.slice(0, -1);
  }
  return sliced;
}

/** Sanitizes model output to a single plain-text line with a hard length cap. */
export function sanitizePlainText(value: string, maxLength: number): string {
  const withoutMarkup = stripHtmlTags(value);
  const withoutControls = stripControlCharacters(withoutMarkup);
  const collapsed = withoutControls.replace(/\s+/g, ' ').trim();
  return truncateText(collapsed, maxLength).trim();
}

/** Sanitizes model output while preserving normalized paragraph/line breaks. */
export function sanitizeMultilineText(value: string, maxLength: number): string {
  const withoutMarkup = stripHtmlTags(value);
  const normalized = stripControlCharacters(withoutMarkup, { preserveNewlines: true });
  const lines = normalized
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim());

  const compact: string[] = [];
  let blankRun = 0;
  for (const line of lines) {
    if (line === '') {
      blankRun += 1;
      if (blankRun <= 1 && compact.length > 0) {
        compact.push('');
      }
      continue;
    }
    blankRun = 0;
    compact.push(line);
  }

  const text = compact.join('\n').trim();
  return truncateText(text, maxLength).trim();
}
