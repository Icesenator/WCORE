"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getApiUrl } from "@/lib/api";
import {
  animationDone, bubbleFill, bubbleGlow, bubbleMoney, isDarkLogo, bubbleKey, bubbleMetric, bubbleSymbolSize, bubblesSettled, freshnessNote, computeRadii, createBubbles, formatBubblePrice, formatChange, formatCompactMoney, frameDue, isStablecoinRow, periodChange, selectBubbleRows, sharpLogoUrl, stepBubbles,
  type Bubble, type BubbleMode, type BubbleMoney, type BubblePeriod,
} from "@/lib/market-bubbles";
import { useOptionalPreferences } from "@/components/PreferencesProvider";
import { parseMarketCapResponse, type MarketCapResponse, type MarketCapRow, type MarketKind } from "./market-cap";

interface BubblesClientProps {
  endpoint: string;
  title: string;
  kind: MarketKind;
  tablePath: string;
  /** Fenêtre détachée : pas de titre ni de menu, les bulles occupent toute la fenêtre. */
  popup?: boolean;
  /** Adresse de la version détachée, ouverte par le bouton « Pop out ». */
  popupPath?: string;
  /** Les commandes démarrent repliées (le bouton « Controls » les rouvre) : pages intégrables /embed. Sans effet hors mode popup. */
  startCollapsed?: boolean;
  /** Valeurs initiales venues de l'URL des pages integrables (deja validees par parseEmbedOptions). */
  initialCount?: number;
  initialPeriod?: BubblePeriod;
  // Fixe le filtre des stablecoins a l'ouverture (parametre d'adresse) ; sans lui, le choix memorise s'applique.
  initialStables?: "hide" | "show";
}

const PERIOD_LABELS: Record<BubblePeriod, string> = { h1: "Hour", d1: "Day", w1: "Week", m1: "Month" };
const COUNTS = [50, 100, 200, 500] as const;
// Les classements changent toutes les heures (cryptos) ou une fois par jour (actions) :
// relire toutes les 5 minutes suffit. Le serveur sert son instantané en cache.
const AUTO_REFRESH_MS = 300_000;
// Sobriete (mesure du 11/11 : 212 % de CPU dans Brave avec les deux fenetres ouvertes).
// - 30 images/s au plus ;
// - la derive douce ne dure que DRIFT_MS apres un changement, puis les bulles se posent et
//   l'animation s'arrete : une image figee ne coute rien ;
// - chaque bulle est dessinee une fois dans une petite image (degrade, texte, logo) puis
//   simplement recopiee tant que son aspect ne change pas ;
// - rien ne tourne quand la page est masquee.
const MAX_FPS = 30;
// Rayon (px) à partir duquel une bulle écrit aussi son prix, si la place le permet.
const PRICE_MIN_RADIUS = 26;
const DRIFT_MS = 6_000;
// Au plus 4 s de stabilisation apres la derive ou un glisser, puis l'image est figee quoi qu'il arrive.
const SETTLE_MS = 4_000;
const PHYSICS_STEPS_PER_FRAME = 2;


interface Hover { row: MarketCapRow; left: number; top: number }
interface BubbleView { period: BubblePeriod; search: string; money: BubbleMoney }

export function BubblesClient({ endpoint, title, kind, tablePath, popup = false, popupPath, startCollapsed = false, initialCount, initialPeriod, initialStables }: BubblesClientProps) {
  const periods: BubblePeriod[] = kind === "stock" ? ["d1", "w1", "m1"] : ["h1", "d1", "w1", "m1"];
  const [snapshot, setSnapshot] = useState<MarketCapResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Echec de la derniere relecture alors que des bulles sont deja affichees : signale discretement.
  const [reloadFailed, setReloadFailed] = useState(false);
  const [period, setPeriod] = useState<BubblePeriod>(initialPeriod ?? "d1");
  const [mode, setMode] = useState<BubbleMode>(popup ? "marketcap" : "change");
  const [count, setCount] = useState<number>(initialCount ?? 100);
  const [search, setSearch] = useState("");
  const [hideStables, setHideStables] = useState(initialStables === "hide");
  // Fenêtre détachée : les commandes peuvent être repliées pour laisser toute la place aux bulles.
  const [controlsHidden, setControlsHidden] = useState(popup && startCollapsed);
  const [hover, setHover] = useState<Hover | null>(null);
  const [frameHeight, setFrameHeight] = useState(480);
  // Devise des reglages du site (pages integrables sans reglages : l'euro).
  const prefs = useOptionalPreferences();
  const money = useMemo(() => bubbleMoney(prefs?.currency, prefs?.fxRate), [prefs?.currency, prefs?.fxRate]);

  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const bubblesRef = useRef<Bubble[]>([]);
  const rowsRef = useRef<Map<string, MarketCapRow>>(new Map());
  const sizeRef = useRef({ w: 800, h: 560 });
  const dragRef = useRef<{ id: string; dx: number; dy: number } | null>(null);
  const logosRef = useRef<Map<string, HTMLImageElement | null>>(new Map());
  const viewRef = useRef<BubbleView>({ period, search: "", money });
  const hasDataRef = useRef(false);
  const spritesRef = useRef<Map<string, HTMLCanvasElement>>(new Map());
  // Relance l'animation (drift = vrai : nouvelle periode de derive douce). Remplacee par la boucle.
  const wakeRef = useRef<(drift?: boolean) => void>(() => {});
  const paintRef = useRef<() => void>(() => {});
  // snap: positions arrondies au pixel de l'ecran (image nette). Seules les images d'une animation
  // en cours gardent des positions fractionnaires, pour un mouvement fluide.
  const paint = useCallback((snap: boolean = true) => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (canvas && ctx) paintBubbles(ctx, canvas, sizeRef.current, bubblesRef.current, rowsRef.current, viewRef.current, dragRef.current?.id ?? null, logosRef.current, spritesRef.current, () => paintRef.current(), snap);
  }, []);
  // Plusieurs logos arrivent souvent ensemble : un seul redessin par image.
  const logoPaintPending = useRef(false);
  useEffect(() => {
    paintRef.current = () => {
      if (logoPaintPending.current) return;
      logoPaintPending.current = true;
      requestAnimationFrame(() => { logoPaintPending.current = false; paint(); });
    };
  }, [paint]);
  useEffect(() => { viewRef.current = { period, search: search.trim().toLowerCase(), money }; paint(); }, [period, search, money, paint]);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await fetch(`${getApiUrl()}${endpoint}`, { signal, credentials: "omit" });
      if (!response.ok) throw new Error(`Request failed with HTTP ${response.status}`);
      setSnapshot(parseMarketCapResponse(await response.json()));
      hasDataRef.current = true;
      setError(null);
      setReloadFailed(false);
    } catch (cause) {
      if ((cause as { name?: string })?.name === "AbortError") return;
      // Une relecture ratée ne doit pas barrer des bulles déjà affichées : on garde les données
      // et on réessaie au prochain passage. L'erreur n'est montrée que s'il n'y a rien à afficher.
      if (hasDataRef.current) { setReloadFailed(true); return; }
      setError(cause instanceof Error ? cause.message : "Unable to load market data");
    }
  }, [endpoint]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    const timer = setInterval(() => { if (document.visibilityState === "visible") void load(); }, AUTO_REFRESH_MS);
    return () => { controller.abort(); clearInterval(timer); };
  }, [load]);

  // Choix mémorisé dans le navigateur (lu après le montage : identique au rendu serveur).
  // Le parametre d'adresse, quand il est present, l'emporte sur ce choix et n'est pas ecrase par lui.
  useEffect(() => {
    if (initialStables) return;
    try { if (localStorage.getItem("wcore_bubbles_hide_stables") === "1") setHideStables(true); } catch { /* stockage indisponible */ }
  }, [initialStables]);
  function chooseStables(value: string) {
    const hide = value === "hide";
    setHideStables(hide);
    if (initialStables) return; // choix du moment, sans toucher a la memoire du navigateur
    try { localStorage.setItem("wcore_bubbles_hide_stables", hide ? "1" : "0"); } catch { /* stockage indisponible */ }
  }

  // Les stablecoins sont retirés avant le classement : « Top 100 » reste 100 bulles.
  const rows = useMemo(() => {
    const all = snapshot?.rows ?? [];
    return selectBubbleRows(kind === "crypto" && hideStables ? all.filter((r) => !isStablecoinRow(r)) : all, count);
  }, [snapshot, count, kind, hideStables]);
  const knownChanges = useMemo(() => rows.filter((r) => periodChange(r, period) !== null).length, [rows, period]);

  // Aucune variation connue sur la période (ex. actions avant le premier jour d'historique) :
  // on taille par capitalisation plutôt que d'afficher un amas de bulles minuscules.
  const sizeMode: BubbleMode = mode === "change" && rows.length > 0 && knownChanges === 0 ? "marketcap" : mode;

  // (Re)calcule tailles et bulles quand les données, la période, le mode ou la taille changent.
  const rebuild = useCallback(() => {
    const { w, h } = sizeRef.current;
    // En capitalisation, BTC écraserait tout : échelle compressée (rayon ∝ capitalisation^0,3).
    const values = rows.map((r) => {
      const v = bubbleMetric(r, sizeMode, period);
      return v !== null && sizeMode === "marketcap" ? v ** 0.6 : v;
    });
    const radii = computeRadii(values, w, h, {
      fill: bubbleFill(rows.length),
      minRadius: rows.length > 200 ? 6 : 10,
    });
    const previous = new Set(bubblesRef.current.map((b) => b.id));
    const next = createBubbles(rows, radii, w, h, bubblesRef.current);
    // Nouvelles bulles : on stabilise la disposition tout de suite, pour qu'elle soit propre dès
    // la première image (et même si le navigateur suspend l'animation).
    if (next.some((b) => !previous.has(b.id))) for (let i = 0; i < 240; i++) stepBubbles(next, w, h);
    bubblesRef.current = next;
    rowsRef.current = new Map(rows.map((r) => [bubbleKey(r), r]));
    paint();
    wakeRef.current(true);
  }, [rows, sizeMode, period, paint]);

  useEffect(() => { rebuild(); }, [rebuild]);

  // Taille du canvas = taille du conteneur, en pixels physiques pour un rendu net.
  useEffect(() => {
    const wrap = wrapRef.current, canvas = canvasRef.current;
    if (!wrap || !canvas) return;
    const resize = () => {
      const w = Math.max(320, wrap.clientWidth);
      // Fenêtre détachée : toute la hauteur restante sous les commandes.
      const h = popup
        ? Math.max(200, Math.floor(window.innerHeight - wrap.getBoundingClientRect().top - 6))
        : Math.max(380, Math.min(window.innerHeight - 240, Math.round(w * 0.62)));
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
      // Taille affichee = taille interne / devicePixelRatio, exactement : etire a 100 % d'un cadre
      // de largeur fractionnaire, le canvas etait legerement mis a l'echelle et tout paraissait flou.
      canvas.style.width = `${canvas.width / dpr}px`;
      canvas.style.height = `${canvas.height / dpr}px`;
      // Le cadre change de taille (hydratation, rotation, fenêtre) : on garde la disposition en
      // la mettant à l'échelle, sinon les bulles resteraient groupées dans l'ancienne surface.
      const prev = sizeRef.current;
      if (prev.w !== w || prev.h !== h) {
        for (const b of bubblesRef.current) { b.x *= w / prev.w; b.y *= h / prev.h; }
        for (let i = 0; i < 60; i++) stepBubbles(bubblesRef.current, w, h);
      }
      sizeRef.current = { w, h };
      setFrameHeight(h);
      rebuild();
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(wrap);
    // La hauteur d'une fenêtre détachée peut changer sans que la largeur du cadre bouge.
    window.addEventListener("resize", resize);
    return () => { observer.disconnect(); window.removeEventListener("resize", resize); };
  }, [rebuild, popup, controlsHidden]);

  // Boucle d'animation bornee : elle ne tourne que page visible, pendant une derive courte apres
  // un changement, un glisser ou tant que les bulles bougent encore ; ensuite l'image reste figee.
  useEffect(() => {
    let frame = 0, last = 0, running = false;
    let driftUntil = performance.now() + DRIFT_MS;
    let settleBy = driftUntil + SETTLE_MS;
    const stop = () => { if (frame) cancelAnimationFrame(frame); frame = 0; running = false; };
    const loop = (now: number) => {
      frame = 0;
      if (document.visibilityState !== "visible") { running = false; return; }
      if (frameDue(now, last, MAX_FPS)) {
        last = now;
        const drifting = now < driftUntil;
        // Deux pas de physique par image : à 30 img/s, la dérive et le dégagement gardent la vitesse
        // d'un écran à 60 Hz (un seul pas les rendait ~5 fois plus lents qu'avant).
        // Au-delà de 200 bulles, un seul pas : la séparation coûte n² par pas.
        const steps = bubblesRef.current.length > 200 ? 1 : PHYSICS_STEPS_PER_FRAME;
        for (let i = 0; i < steps; i++) stepBubbles(bubblesRef.current, sizeRef.current.w, sizeRef.current.h, drifting ? { time: now + i * 16 } : {});
        const dragging = dragRef.current !== null;
        if (dragging) settleBy = Math.max(settleBy, now + SETTLE_MS);
        if (animationDone({ now, driftUntil, settleBy, dragging, settled: !drifting && bubblesSettled(bubblesRef.current) })) {
          // Derniere image : positions au pixel pres, l'image figee reste nette.
          paint(true);
          running = false;
          return;
        }
        paint(false);
      }
      frame = requestAnimationFrame(loop);
    };
    const wake = (drift = false) => {
      const now = performance.now();
      if (drift) driftUntil = now + DRIFT_MS;
      settleBy = Math.max(settleBy, driftUntil + SETTLE_MS, now + SETTLE_MS);
      if (running || document.visibilityState !== "visible") return;
      running = true;
      frame = requestAnimationFrame(loop);
    };
    wakeRef.current = wake;
    const onVisibility = () => {
      if (document.visibilityState === "visible") { paint(); wake(); } else stop();
    };
    document.addEventListener("visibilitychange", onVisibility);
    wake(true);
    return () => { stop(); document.removeEventListener("visibilitychange", onVisibility); wakeRef.current = () => {}; };
  }, [paint]);

  const hitTest = (x: number, y: number) => {
    const list = bubblesRef.current;
    for (let i = list.length - 1; i >= 0; i--) {
      const b = list[i]!;
      if ((x - b.x) ** 2 + (y - b.y) ** 2 <= b.r * b.r) return b;
    }
    return null;
  };
  const localPoint = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };

  function onPointerDown(event: React.PointerEvent<HTMLCanvasElement>) {
    const { x, y } = localPoint(event);
    const b = hitTest(x, y);
    if (!b) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { id: b.id, dx: x - b.x, dy: y - b.y };
    wakeRef.current();
  }
  function onPointerMove(event: React.PointerEvent<HTMLCanvasElement>) {
    const { x, y } = localPoint(event);
    const drag = dragRef.current;
    if (drag) {
      const b = bubblesRef.current.find((item) => item.id === drag.id);
      if (b) { b.vx = (x - drag.dx - b.x) * 0.3; b.vy = (y - drag.dy - b.y) * 0.3; b.x = x - drag.dx; b.y = y - drag.dy; wakeRef.current(); paintRef.current(); }
    }
    const hit = hitTest(x, y);
    const row = hit ? rowsRef.current.get(hit.id) : undefined;
    setHover(row ? { row, left: Math.max(8, Math.min(x + 14, sizeRef.current.w - 190)), top: Math.max(8, y - 10) } : null);
    event.currentTarget.style.cursor = hit ? (drag ? "grabbing" : "grab") : "default";
  }
  function onPointerUp() { dragRef.current = null; wakeRef.current(); }

  const hoverChange = hover ? periodChange(hover.row, period) : null;
  const freshness = snapshot ? freshnessNote(snapshot.generatedAt, snapshot.stale === true, reloadFailed) : null;

  function openPopup() {
    if (!popupPath) return;
    const w = Math.min(1600, window.screen.availWidth), h = Math.min(950, window.screen.availHeight);
    window.open(popupPath, `wcore-bubbles-${kind}`, `popup=yes,width=${w},height=${h}`);
  }

  return (
    <main lang="en" className={popup ? "w-full px-1.5 pb-0 pt-1.5" : "w-full px-4 py-5 sm:px-6 sm:py-7"}>
      <header className={popup
        ? `mb-1.5 flex-wrap items-center gap-1.5 ${controlsHidden ? "hidden" : "flex"}`
        : "mb-4 flex flex-col gap-4 border-b border-border pb-4 lg:flex-row lg:items-end lg:justify-between"}>
        <div className={popup ? "hidden" : undefined}>
          <p className="mb-2 text-[11px] font-semibold uppercase tracking-[0.2em] text-accent">
            {kind === "stock" ? "Public companies" : "Crypto assets"} · bubbles
          </p>
          <h1 className="text-2xl font-bold tracking-tight text-fg sm:text-3xl">{title}</h1>
          <p className="mt-2 text-sm text-muted">
            Size shows the {sizeMode === "change" ? "size of the move" : "market cap"}; green is up, red is down, grey is unknown.{" "}
            {popup ? null : <Link href={tablePath} className="text-accent underline-offset-2 hover:underline">Table view</Link>}
          </p>
        </div>
        <div className={popup ? "flex flex-wrap items-center gap-1.5" : "flex flex-wrap items-end gap-2"}>
          <Segmented compact={popup} label="Period" value={period} onChange={(v) => setPeriod(v as BubblePeriod)}
            options={periods.map((p) => ({ value: p, label: PERIOD_LABELS[p] }))} />
          <Segmented compact={popup} label="Size" value={mode} onChange={(v) => setMode(v as BubbleMode)}
            options={[{ value: "change", label: "Change" }, { value: "marketcap", label: "Market cap" }]} />
          <Segmented compact={popup} label="Top" value={String(count)} onChange={(v) => setCount(Number(v))}
            options={COUNTS.map((c) => ({ value: String(c), label: String(c) }))} />
          {kind === "crypto" ? (
            <Segmented compact={popup} label="Stablecoins" value={hideStables ? "hide" : "show"} onChange={chooseStables}
              options={[{ value: "show", label: popup ? "Stables" : "Show" }, { value: "hide", label: popup ? "No stables" : "Hide" }]} />
          ) : null}
          <label className="flex flex-col gap-1 text-xs font-medium text-muted">
            {popup ? null : "Find"}
            <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Find"
              placeholder={popup ? "Find" : "Name or ticker"}
              className={popup
                ? "h-7 w-24 rounded-md border border-border bg-card px-2 text-xs text-fg outline-none focus:border-accent"
                : "h-9 w-40 rounded-lg border border-border bg-card px-3 text-sm text-fg outline-none focus:border-accent"} />
          </label>
          {popup ? (
            <button type="button" onClick={() => setControlsHidden(true)} title="Hide the controls"
              className="h-7 rounded-md border border-border bg-card px-2 text-xs text-muted transition hover:border-accent hover:text-accent">
              Collapse
            </button>
          ) : null}
          {!popup && popupPath ? (
            <button type="button" onClick={openPopup} title="Open the bubbles in their own window"
              className="h-9 rounded-lg border border-border bg-card px-3 text-sm text-fg transition hover:border-accent hover:text-accent">
              Pop out
            </button>
          ) : null}
        </div>
      </header>

      {error ? <p role="alert" className="mb-3 rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-400">{error}</p> : null}
      {snapshot && mode === "change" && knownChanges === 0 ? (
        <p className="mb-3 rounded-lg border border-border bg-card p-3 text-sm text-muted">
          No {PERIOD_LABELS[period].toLowerCase()} change is known yet for these assets
          {kind === "stock" ? ": stock changes build up from our own daily history (1, 7 and 30 days)." : "."}{" "}
          Until then, bubbles are sized by market cap.
        </p>
      ) : null}

      {/* Le canvas est hors du flux : sa taille ne peut pas imposer celle du cadre (sinon il ne regrandit plus). */}
      <div ref={wrapRef} style={{ height: frameHeight }} className="relative w-full min-w-0 overflow-hidden rounded-xl border border-border bg-card">
        <canvas
          ref={canvasRef}
          role="img"
          aria-label={`${title}: ${rows.length} bubbles, ${PERIOD_LABELS[period]} change`}
          className="absolute left-0 top-0 block touch-none"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerLeave={() => { setHover(null); dragRef.current = null; }}
        />
        {popup && controlsHidden ? (
          <button type="button" onClick={() => setControlsHidden(false)} title="Show the controls"
            className="absolute right-1.5 top-1.5 z-10 h-6 rounded-md border border-border bg-bg/80 px-2 text-[11px] text-muted transition hover:border-accent hover:text-accent">
            Controls
          </button>
        ) : null}
        {!snapshot && !error ? <p className="absolute inset-0 flex items-center justify-center text-sm text-muted">Loading…</p> : null}
        {hover ? (
          <div className="pointer-events-none absolute z-10 min-w-44 rounded-lg border border-border bg-bg/95 p-3 text-xs shadow-lg"
            style={{ left: hover.left, top: hover.top }}>
            <p className="font-semibold text-fg">#{hover.row.rank} {hover.row.name} <span className="text-muted">{hover.row.symbol}</span></p>
            <p className="mt-1 text-muted">Price <span className="text-fg">{formatCompactMoney(hover.row.priceEur, money)}</span>
              {hover.row.stale ? <span className="ml-1 text-amber-500">(last known)</span> : null}</p>
            <p className="text-muted">Market cap <span className="text-fg">{formatCompactMoney(hover.row.marketCapEur, money)}</span></p>
            <p className="text-muted">{PERIOD_LABELS[period]}{" "}
              <span className={hoverChange === null ? "text-muted" : hoverChange >= 0 ? "text-green-500" : "text-red-500"}>{formatChange(hoverChange)}</span>
            </p>
          </div>
        ) : null}
      </div>
      {popup && snapshot ? (
        <p className="pointer-events-none fixed bottom-1 left-2 z-10 rounded bg-bg/70 px-1.5 text-[11px] text-muted">
          {freshness!.when}
          {freshness!.warnings.length ? <span className="ml-1 text-amber-500">· {freshness!.warnings.join(" · ")}</span> : null}
        </p>
      ) : null}
      <p className={popup ? "hidden" : "mt-2 text-xs text-muted"}>
        {snapshot ? `Snapshot ${new Date(snapshot.generatedAt).toLocaleString("en")} · ` : ""}
        {snapshot?.stale ? <span className="text-amber-500">Stale data: the source is unavailable · </span> : null}
        {reloadFailed ? <span className="text-amber-500">Last reload failed, showing the previous data · </span> : null}
        {kind === "crypto" ? "Rankings refresh hourly" : "Rankings refresh daily"}; this page re-reads them every 5 minutes. Drag a bubble to move it.
      </p>
    </main>
  );
}

function Segmented({ label, value, options, onChange, compact = false }: {
  label: string; value: string; options: { value: string; label: string }[]; onChange: (value: string) => void; compact?: boolean;
}) {
  return (
    <div className="flex flex-col gap-1 text-xs font-medium text-muted">
      {compact ? null : label}
      <div role="group" aria-label={label} title={compact ? label : undefined}
        className={`flex overflow-hidden border border-border bg-card ${compact ? "h-7 rounded-md" : "h-9 rounded-lg"}`}>
        {options.map((o) => (
          <button key={o.value} type="button" aria-pressed={o.value === value} onClick={() => onChange(o.value)}
            className={`transition ${compact ? "px-2 text-xs" : "px-3 text-sm"} ${o.value === value ? "bg-accent font-semibold text-black" : "text-fg hover:bg-border/40"}`}>
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function paintBubbles(
  ctx: CanvasRenderingContext2D, canvas: HTMLCanvasElement, size: { w: number; h: number }, bubbles: readonly Bubble[],
  rows: Map<string, MarketCapRow>, view: BubbleView, dragId: string | null,
  logos: Map<string, HTMLImageElement | null>, sprites: Map<string, HTMLCanvasElement>, onLogo: () => void,
  snap: boolean,
) {
  const dpr = canvas.width / size.w;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const used = new Set<string>();
  for (const b of bubbles) {
    const row = rows.get(b.id);
    if (!row) continue;
    const change = periodChange(row, view.period);
    const q = view.search;
    const dim = q !== "" && !row.symbol.toLowerCase().includes(q) && !row.name.toLowerCase().includes(q);
    const priceText = b.r >= PRICE_MIN_RADIUS ? formatBubblePrice(row.priceEur, view.money) : null;
    const sprite = bubbleSprite(b, row, change, priceText, dim, dragId === b.id, dpr, logos, sprites, onLogo);
    if (!sprite) continue;
    used.add(sprite.key);
    // Recopie a l'echelle 1 (position non arrondie : glissement fluide meme lent).
    // Image figee : copie au pixel entier, sans reechantillonnage (net). En mouvement : position
    // fractionnaire, pour un glissement fluide.
    const px = (b.x - sprite.half) * dpr, py = (b.y - sprite.half) * dpr;
    ctx.drawImage(sprite.canvas, snap ? Math.round(px) : px, snap ? Math.round(py) : py);
  }
  // Les images qui ne servent plus (bulle retiree, autre periode, nouvelle taille) sont liberees.
  if (sprites.size > used.size) for (const key of [...sprites.keys()]) if (!used.has(key)) sprites.delete(key);
}

// Une bulle dessinee une fois dans sa propre image, a la definition de l'ecran.
function bubbleSprite(
  b: Bubble, row: MarketCapRow, change: number | null, priceText: string | null, dim: boolean, dragged: boolean, dpr: number,
  logos: Map<string, HTMLImageElement | null>, sprites: Map<string, HTMLCanvasElement>, onLogo: () => void,
): { canvas: HTMLCanvasElement; half: number; key: string } | null {
  if (!(b.r > 0)) return null;
  const logo = loadLogo(row, logos, (b.r < 14 ? b.r * 1.25 : b.r * 0.55) * dpr, onLogo);
  if (logo) probeLogoTone(row, onLogo); // mesure unique ; onLogo redessine quand un logo sombre est reconnu
  const style = bubbleGlow(change);
  // Marge autour du disque pour le halo lumineux du bord.
  const half = b.r + style.glow + 3;
  const key = `${b.id}|${b.r.toFixed(2)}|${dpr}|${formatChange(change)}|${priceText ?? ""}|${dim ? 1 : 0}|${dragged ? 1 : 0}|${logo?.src ?? ""}|${logoDark.get(row.logoUrl ?? "") === true ? 1 : 0}`;
  let canvas = sprites.get(key);
  if (!canvas) {
    canvas = document.createElement("canvas");
    const px = Math.ceil(half * 2 * dpr);
    canvas.width = px; canvas.height = px;
    const sctx = canvas.getContext("2d");
    if (!sctx) return null;
    sctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    sctx.imageSmoothingEnabled = true;
    sctx.imageSmoothingQuality = "high";
    const at: Bubble = { ...b, x: half, y: half };
    sctx.globalAlpha = dim ? 0.15 : 1;
    sctx.beginPath();
    sctx.arc(at.x, at.y, at.r, 0, Math.PI * 2);
    // Interieur sombre, couleur montant vers le bord : le texte blanc reste lisible partout.
    const gradient = sctx.createRadialGradient(at.x, at.y, at.r * 0.35, at.x, at.y, at.r);
    gradient.addColorStop(0, style.core);
    gradient.addColorStop(0.72, style.core);
    gradient.addColorStop(1, style.edge);
    sctx.fillStyle = gradient;
    sctx.fill();
    // Bord lumineux : son halo dit l'ampleur de la variation.
    sctx.shadowColor = style.glowColor;
    sctx.shadowBlur = style.glow * dpr;
    sctx.lineWidth = dragged ? 3.5 : Math.max(1.5, Math.min(4, at.r * 0.045));
    sctx.strokeStyle = style.rim;
    sctx.stroke();
    sctx.shadowBlur = 0;
    sctx.shadowColor = "transparent";
    drawLabel(sctx, at, row, change, priceText, logo);
    sprites.set(key, canvas);
  }
  return { canvas, half, key };
}

// Logos sombres (noir, bleu marine : Apple, Amazon, XRP, Novo...) : ils se perdent sur le fond sombre des bulles.
// On mesure leur luminosite une fois (grille de 24x24) et seuls ceux-la recoivent un contour blanc ; les logos colores ou
// clairs, souvent fins (Palantir, Procter...), restent intacts. Le contour brouillait leurs traits.
// Les pixels ne sont lisibles que si la source l'autorise (CORS) : cryptos directement (le CDN l'autorise), actions via la
// route des logos de notre API (qui autorise ce site). Sans mesure (source refusee, API froide) : pas de contour.
const logoDark = new Map<string, boolean>(); // adresse du logo -> sombre ?
// Adresse -> { essais, prochain essai }. Une mesure reussie (sombre ou non) est definitive ; un echec passager (API froide,
// 503, quota, coupure) est retente au plus MAX_PROBE_TRIES fois, espace de PROBE_RETRY_MS, a la creation d'une bulle.
const logoProbe = new Map<string, { tries: number; next: number; done: boolean; busy: boolean }>();
const retryRepaints = new Set<() => void>();
let retryTimer: ReturnType<typeof setTimeout> | null = null;
const MAX_PROBE_TRIES = 4;
const PROBE_RETRY_MS = 20_000;

function logoProbeUrl(logoUrl: string, symbol: string): string | null {
  if (/(^|\/\/|\.)coinmarketcap\.com\//.test(logoUrl)) return logoUrl;
  if (/(^|\/\/|\.)companiesmarketcap\.com\//.test(logoUrl)) return `${getApiUrl()}/api/logo/stock/${encodeURIComponent(symbol)}.png`;
  return null;
}

function probeLogoTone(row: MarketCapRow, onDone: () => void): void {
  const logoUrl = row.logoUrl;
  if (!logoUrl) return;
  const state = logoProbe.get(logoUrl) ?? { tries: 0, next: 0, done: false, busy: false };
  if (state.done || state.busy || state.tries >= MAX_PROBE_TRIES || Date.now() < state.next) return;
  const src = logoProbeUrl(logoUrl, row.symbol);
  if (!src) { logoProbe.set(logoUrl, { ...state, done: true }); return; }
  state.busy = true;
  state.tries += 1;
  logoProbe.set(logoUrl, state);
  const fail = () => {
    state.busy = false; state.next = Date.now() + PROBE_RETRY_MS;
    // Redessin programme : l'animation peut etre arretee, et c'est le dessin d'une bulle qui relance la mesure.
    // Une seule minuterie pour tous les echecs du meme moment (jusqu'a 300 logos d'actions si l'API est froide).
    if (state.tries < MAX_PROBE_TRIES) {
      retryRepaints.add(onDone);
      retryTimer ??= setTimeout(() => {
        retryTimer = null;
        const callbacks = [...retryRepaints];
        retryRepaints.clear();
        for (const cb of callbacks) cb();
      }, PROBE_RETRY_MS + 50);
    }
  };
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.referrerPolicy = "no-referrer";
  img.onerror = fail; // 503 (API froide), quota, coupure, CORS refuse : nouvel essai plus tard
  img.onload = () => {
    try {
      const c = document.createElement("canvas");
      c.width = 24; c.height = 24;
      const g = c.getContext("2d", { willReadFrequently: true });
      if (!g) { fail(); return; }
      g.drawImage(img, 0, 0, 24, 24);
      const dark = isDarkLogo(g.getImageData(0, 0, 24, 24).data);
      state.busy = false; state.done = true; // mesure reussie : definitive
      if (dark) { logoDark.set(logoUrl, true); onDone(); }
    } catch { state.busy = false; state.done = true; /* pixels illisibles (canvas teinte) : definitif, pas de contour */ }
  };
  img.src = src;
}

// Contour : silhouette blanche du logo estampee autour de lui (composition « source-in »), puis le logo par-dessus.
function drawLogo(ctx: CanvasRenderingContext2D, logo: HTMLImageElement, x: number, y: number, size: number, outline: boolean) {
  if (!outline) { ctx.drawImage(logo, x, y, size, size); return; }
  const scale = ctx.getTransform().a || 1;
  const px = Math.max(1, Math.ceil(size * scale));
  const sil = document.createElement("canvas");
  sil.width = px; sil.height = px;
  const sctx = sil.getContext("2d");
  if (sctx) {
    try {
      sctx.drawImage(logo, 0, 0, px, px);
      sctx.globalCompositeOperation = "source-in";
      sctx.fillStyle = "#fff";
      sctx.fillRect(0, 0, px, px);
      const d = Math.max(0.7, size * 0.04);
      ctx.save();
      try {
        ctx.globalAlpha *= 0.92;
        for (let i = 0; i < 8; i++) {
          const a = (i * Math.PI) / 4;
          ctx.drawImage(sil, x + Math.cos(a) * d, y + Math.sin(a) * d, size, size);
        }
      } finally {
        ctx.restore(); // l'alpha du sprite est rendu au texte meme si une copie echoue
      }
    } catch { /* silhouette impossible : le logo est dessine sans contour */ }
  }
  ctx.drawImage(logo, x, y, size, size);
}

function drawLabel(ctx: CanvasRenderingContext2D, b: Bubble, row: MarketCapRow, change: number | null, priceLabel: string | null, logo: HTMLImageElement | null) {
  if (b.r < 14) {
    // Trop petite pour un texte lisible : le logo seul, plutôt qu'un disque muet.
    if (logo && b.r >= 7) {
      const s = b.r * 1.25;
      try { drawLogo(ctx, logo, b.x - s / 2, b.y - s / 2, s, logoDark.get(row.logoUrl ?? "") === true); } catch { /* logo illisible : ignoré */ }
    }
    return;
  }
  ctx.fillStyle = "#fff";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const showLogo = logo && b.r >= 30;
  const symbol = row.symbol.slice(0, 8);
  // Symbole aussi grand que la bulle le permet, reduit seulement s'il deborde de sa largeur.
  let symbolSize = bubbleSymbolSize(b.r) * (showLogo ? 0.9 : 1);
  ctx.font = `800 ${symbolSize}px system-ui, sans-serif`;
  const maxWidth = b.r * 1.62;
  const measured = ctx.measureText(symbol).width;
  if (measured > maxWidth) {
    symbolSize = Math.max(8, symbolSize * maxWidth / measured);
    ctx.font = `800 ${symbolSize}px system-ui, sans-serif`;
  }
  const changeSize = Math.max(8, Math.min(symbolSize * 0.66, b.r * 0.3));
  // Prix : seulement si la bulle a la place de le loger sous la variation sans sortir du disque.
  const priceText = b.r >= PRICE_MIN_RADIUS ? priceLabel : null;
  const priceBase = Math.max(8, Math.min(changeSize * 0.85, b.r * 0.24));
  const tryPrice = (symbolY: number): { size: number; y: number } | null => {
    if (!priceText) return null;
    const priceY = symbolY + symbolSize * 0.5 + changeSize * 0.75 + changeSize * 0.5 + priceBase * 0.75;
    const dy = Math.abs(priceY + priceBase * 0.5 - b.y);
    if (dy >= b.r * 0.84) return null;
    ctx.font = `600 ${priceBase}px system-ui, sans-serif`;
    // Largeur de la corde du disque à cette hauteur, avec une marge.
    const available = 1.8 * Math.sqrt(b.r * b.r - dy * dy);
    const width = ctx.measureText(priceText).width;
    const size = width > available ? priceBase * available / width : priceBase;
    return size >= 7.5 ? { size, y: priceY } : null;
  };
  let y: number;
  let priceFit: { size: number; y: number } | null;
  if (showLogo) {
    const s = b.r * 0.46;
    try { drawLogo(ctx, logo, b.x - s / 2, b.y - b.r * 0.74, s, logoDark.get(row.logoUrl ?? "") === true); } catch { /* logo illisible : ignoré */ }
    // Avec le prix, le bloc de texte remonte un peu (sous le logo) pour que les trois lignes tiennent.
    const raised = b.y - b.r * 0.02;
    priceFit = tryPrice(raised);
    y = priceFit ? raised : b.y + b.r * 0.1;
  } else {
    const centred = b.y - (changeSize * 0.5 + priceBase * 0.55);
    priceFit = tryPrice(centred);
    y = priceFit ? centred : b.y - changeSize * 0.5;
  }
  ctx.font = `800 ${symbolSize}px system-ui, sans-serif`;
  ctx.fillStyle = "#fff";
  ctx.fillText(symbol, b.x, y, maxWidth);
  if (b.r >= 20) {
    ctx.font = `700 ${changeSize}px system-ui, sans-serif`;
    ctx.fillStyle = "rgba(255, 255, 255, 0.92)";
    ctx.fillText(formatChange(change), b.x, y + symbolSize * 0.5 + changeSize * 0.75, maxWidth);
  }
  if (priceFit && priceText) {
    ctx.font = `600 ${priceFit.size}px system-ui, sans-serif`;
    ctx.fillStyle = "rgba(255, 255, 255, 0.72)";
    ctx.fillText(priceText, b.x, priceFit.y);
  }
}

// Taille réelle du logo à l'écran, en pixels physiques : elle décide de la définition demandée.
// onLoad redessine l'image figée quand un logo arrive (l'animation peut être arrêtée).
function loadLogo(row: MarketCapRow, logos: Map<string, HTMLImageElement | null>, pixels: number, onLoad?: () => void): HTMLImageElement | null {
  if (!row.logoUrl) return null;
  const ready = (img: HTMLImageElement | null | undefined) => (img && img.complete && img.naturalWidth > 0 ? img : null);
  const url = sharpLogoUrl(row.logoUrl, pixels);
  const cached = logos.get(url);
  // En attendant la version nette (ou si elle manque), on garde le logo de base déjà chargé.
  if (cached !== undefined) return ready(cached) ?? (url === row.logoUrl ? null : ready(logos.get(row.logoUrl)));
  const img = new Image();
  img.decoding = "async";
  img.referrerPolicy = "no-referrer";
  img.onload = () => onLoad?.();
  img.onerror = () => {
    logos.set(url, null);
    if (url !== row.logoUrl && logos.get(row.logoUrl!) === undefined) loadLogo(row, logos, 64, onLoad);
  };
  img.src = url;
  logos.set(url, img);
  return url === row.logoUrl ? null : ready(logos.get(row.logoUrl));
}
