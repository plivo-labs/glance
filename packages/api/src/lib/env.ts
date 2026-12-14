/** A deploy setting as trimmed text. Wrangler passes a `vars` entry written as a JSON number or
 *  boolean (`"ENABLE_AI_FEATURES": 0`) through as that type, not as a string, so a setting is never
 *  read with a bare `.trim()`. Unset reads as ''. */
export function envText(value: unknown): string {
  return value === undefined || value === null ? '' : String(value).trim()
}
