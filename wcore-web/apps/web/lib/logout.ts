import { getApiUrl } from "./api";

/**
 * Only the API can clear the session cookies, so the page may say "logged out" only once it has
 * answered. One more try covers a passing network error.
 */
export async function requestLogout(fetchImpl: typeof fetch = fetch): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetchImpl(`${getApiUrl()}/api/auth/logout`, { method: "POST", credentials: "include", keepalive: true, signal: AbortSignal.timeout(6000) });
      if (res.ok) return true;
    } catch { /* tried again, then reported */ }
  }
  return false;
}
