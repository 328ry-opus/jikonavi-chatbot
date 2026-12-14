/**
 * CORS for the chat widget's AI endpoint.
 */

// ── CORS ──────────────────────────────────────────────────
export const ALLOWED_ORIGINS = [
  'https://jiko-navi.jp',
  'https://www.jiko-navi.jp',
  'http://jiko-navi.sakura.ne.jp',
  'https://328ry-opus.github.io',
  'http://localhost',
  'http://127.0.0.1',
];

export function isAllowedOrigin(origin: string): boolean {
  if (!origin) return false;
  try {
    const parsed = new URL(origin);
    // Allow any localhost/127.0.0.1 regardless of port (dev environments)
    if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') return true;
    const normalized = parsed.origin;
    return ALLOWED_ORIGINS.some((o) => {
      try { return normalized === new URL(o).origin; } catch { return false; }
    });
  } catch {
    return false;
  }
}

export function corsHeaders(origin: string) {
  return {
    'Access-Control-Allow-Origin': isAllowedOrigin(origin) ? origin : ALLOWED_ORIGINS[0],
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  };
}
