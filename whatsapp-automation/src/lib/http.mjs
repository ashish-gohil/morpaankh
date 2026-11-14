/*
 * http.mjs — the few lines every HTTP-facing Lambda needs.
 *
 * These lived as identical copies in up to three handlers each. They import
 * nothing, on purpose: /cart-capture and /w are the two public functions that
 * hold no secret, and a shared helper must not become the door a secret-reading
 * module walks in through.
 */

/** Header names lower-cased, because API Gateway hands them over as the client sent them. */
export function lowerHeaders(headers = {}) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) out[String(k).toLowerCase()] = v;
  return out;
}

/** A JSON answer that no cache may keep. */
export const json = (statusCode, body, headers = {}) => ({
  statusCode,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  body: JSON.stringify(body),
});

/** A redirect that no cache may keep, so every tap reaches the function that counts it. */
export const redirect = (location) => ({ statusCode: 302, headers: { Location: location, 'Cache-Control': 'no-store' }, body: '' });

/* The live storefront. Extra origins (a theme-dev localhost, a preview host)
 * come from SUBSCRIBE_ORIGINS so testing never needs a code change. */
const DEFAULT_ORIGINS = ['https://www.morpaankh.in', 'https://morpaankh.in'];

/** The origins a browser may post from: the storefront, plus SUBSCRIBE_ORIGINS. */
export function allowedOrigins() {
  const extra = String(process.env.SUBSCRIBE_ORIGINS || '')
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return [...DEFAULT_ORIGINS, ...extra];
}
