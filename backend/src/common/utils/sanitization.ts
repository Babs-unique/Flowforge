const DEFAULT_MAX_TEXT_LENGTH = 1000;

/**
 * Normalizes and bounds failure/log text. Control characters are replaced,
 * credentials embedded in URLs or common secret assignments are redacted, and
 * the result is capped so logs and persisted failures cannot grow without
 * bound. It never attempts to preserve raw payloads or stack traces.
 */
export function sanitizeFailureText(
  value: string,
  fallback: string,
  limit = DEFAULT_MAX_TEXT_LENGTH,
): string {
  const normalized = Array.from(value, (character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 32 || code === 127 ? ' ' : character;
  })
    .join('')
    .trim();
  const redacted = normalized
    .replace(
      /([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi,
      '$1***:***@',
    )
    .replace(
      /\b(password|passwd|secret|token|authorization|api[-_]?key)\s*([:=])\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1$2***',
    )
    .slice(0, limit)
    .trim();
  return redacted || fallback;
}

export function toSafeErrorMessage(
  error: unknown,
  fallback = 'unexpected error',
  limit = DEFAULT_MAX_TEXT_LENGTH,
): string {
  if (error instanceof Error) {
    return sanitizeFailureText(error.message, fallback, limit);
  }
  if (typeof error === 'string') {
    return sanitizeFailureText(error, fallback, limit);
  }
  return fallback;
}

export function toSafeErrorName(error: unknown, fallback = 'Error'): string {
  if (error instanceof Error && error.name) {
    return sanitizeFailureText(error.name, fallback, 128);
  }
  return fallback;
}
