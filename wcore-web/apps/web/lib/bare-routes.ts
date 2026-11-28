// Routes affichees SANS l'habillage du site (menu, notifications, session) : fenetres Bubbles detachees (popup)
// et variantes integrables (embed, cadrables par Apps Script, voir lib/security-headers.mjs). Test de SUFFIXE, pas
// une liste exacte : un test (security-headers.test.ts) garantit que chaque chemin de EMBED_PATHS est « nu ».
// Comparaison insensible a la casse par PRECAUTION (defense en profondeur) : avec experimental.caseSensitiveRoutes
// (next.config.mjs) une variante de casse de /embed est une 404 NON cadrable (X-Frame-Options DENY) ; si cette option
// etait perdue lors d'une montee de version de Next.js, la variante redeviendrait cadrable et ne doit alors jamais
// afficher le menu ni les notifications. L'e2e (e2e/embed-frame.spec.ts) detecte cette perte.
export function isBareBubblesRoute(pathname: string | null | undefined): boolean {
  const p = (pathname ?? "").toLowerCase();
  return p.endsWith("/bubbles/popup") || p.endsWith("/bubbles/embed");
}