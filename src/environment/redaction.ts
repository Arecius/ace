const placeholder = '[REDACTED]';

// Replaces every known secret value inside strings, arrays and plain records. Longer secrets are
// replaced first so a secret that contains a shorter one is never partially revealed.
export function redact<T>(value: T, secrets: Iterable<string>): T {
  const ordered = [...new Set(secrets)].filter(Boolean).sort((a, b) => b.length - a.length);

  return redactWith(value, ordered) as T;
}

function redactWith(value: unknown, secrets: string[]): unknown {
  if (typeof value === 'string') {
    return secrets.reduce((text, secret) => text.split(secret).join(placeholder), value);
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactWith(item, secrets));
  }

  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, redactWith(item, secrets)]),
    );
  }

  return value;
}
