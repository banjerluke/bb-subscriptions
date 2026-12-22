import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useBbNavigate, useRealtimeConnectionState, useRpc, useSettings } from '@get-bb/plugin-sdk/app';
import type { rpcContract } from './server';
import type { Snapshot } from './model';

const HIGHLIGHT = 'bb-subscriptions-linear-issue';
const OPEN_DELAY_MS = 300;
const CLOSE_DELAY_MS = 250;
const RESCAN_DELAY_MS = 300;
const TEAM_REFRESH_MS = 10 * 60_000;
const CARD_ATTRIBUTE = 'data-linear-hover-card';
const TARGET_ATTRIBUTE = 'data-linear-issue-target';
const COMMAND_ATTRIBUTE = 'data-linear-issue-command';
const NO_HOVER_CARD_ATTRIBUTE = 'data-no-issue-hover-card';
/** IDs here sit in rows the user clicks to navigate, so they only respond while Command is held. */
const GATED = '[data-sidebar="panel"]';
/** Text the user is typing, or that is not prose, never gets a card. */
const SKIP = `textarea, input, [contenteditable=""], [contenteditable="true"], script, style, [${CARD_ATTRIBUTE}], [${NO_HOVER_CARD_ATTRIBUTE}]`;

interface Hit { id: string; rect: DOMRect; threadId: string | null; target: Element }
type IssueResult = { id: string; snapshot: Snapshot | null; error: string | null; following: boolean };
type Shown = Hit & { request: Promise<IssueResult> };
const KNOWN_LIMIT = 200;
const keyOf = (hit: Hit) => `${hit.id}:${hit.threadId}`;

/** Matches `SM-1827` for the given team keys, but not inside longer words such as `XSM-1` or `SM-12a`. */
export function issuePattern(keys: string[]): RegExp | null {
  const valid = keys.filter(key => /^[A-Z][A-Z0-9]*$/.test(key));
  return valid.length ? new RegExp(`(?<![A-Za-z0-9_])(?:${valid.join('|')})-[1-9]\\d*(?![A-Za-z0-9_])`, 'g') : null;
}

const GITHUB_PR_PATH = /^\/([^/]+)\/([^/]+)\/pull\/([1-9]\d*)(?:\/(files|changes|commits|checks))?\/?$/;

export function parseRepoMatchers(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map(entry => entry.trim().toLowerCase())
    .filter(entry => /^[a-z0-9._-]+\/(?:\*|[a-z0-9._-]+)$/.test(entry));
}

function matchesRepo(owner: string, repo: string, matchers: readonly string[]): boolean {
  const o = owner.toLowerCase();
  const full = `${o}/${repo.toLowerCase()}`;
  return matchers.some(matcher => matcher === full || matcher === `${o}/*`);
}

/**
 * Whether `linear://` links reach a Linear app here. Only the desktop app takes them; on Android and iOS
 * (iPadOS reports itself as a Mac with touch) the plain https links open the Linear app through app links.
 */
export function opensLinearDesktopApp(nav: Pick<Navigator, 'userAgent' | 'platform' | 'maxTouchPoints'>): boolean {
  if (/Android|iPhone|iPad|iPod/i.test(nav.userAgent)) return false;
  return !(nav.platform === 'MacIntel' && nav.maxTouchPoints > 1);
}

/** Rewrites Linear web URLs (and configured GitHub PR URLs) to the desktop app scheme so bb hands them straight to the Linear app. */
export function linearAppUrl(url: string, reviewRepos: readonly string[] = []): string {
  try {
    const parsed = new URL(url);
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.port || parsed.username || parsed.password) return url;
    if (parsed.hostname === 'linear.app') {
      return `linear://linear.app${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
    if (parsed.hostname === 'linear.review') {
      const pr = GITHUB_PR_PATH.exec(parsed.pathname);
      if (pr) {
        const [, owner, repo, number, tab] = pr;
        const suffix = tab ? `/${tab === 'files' ? 'changes' : tab}` : '';
        return `linear://linear.app/review/${owner}/${repo}/pull/${number}${suffix}${parsed.search}${parsed.hash}`;
      }
      return `linear://linear.app/review${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
    if ((parsed.hostname === 'github.com' || parsed.hostname === 'www.github.com') && reviewRepos.length > 0) {
      const pr = GITHUB_PR_PATH.exec(parsed.pathname);
      if (pr && matchesRepo(pr[1], pr[2], reviewRepos)) {
        const [, owner, repo, number, tab] = pr;
        const suffix = tab ? `/${tab === 'files' ? 'changes' : tab}` : '';
        return `linear://linear.app/review/${owner}/${repo}/pull/${number}${suffix}${parsed.search}${parsed.hash}`;
      }
    }
  } catch { /* Leave non-URL strings unchanged. */ }
  return url;
}

function skipped(node: Node) {
  const parent = node.parentElement;
  return !parent || parent.closest(SKIP) !== null;
}

function* matches(node: Text, pattern: RegExp): Generator<IssueMatch> {
  const gated = node.parentElement?.closest(GATED) != null;
  for (const match of node.data.matchAll(pattern)) {
    const range = document.createRange();
    range.setStart(node, match.index);
    range.setEnd(node, match.index + match[0].length);
    yield { id: match[0], range, gated };
  }
}

export interface IssueMatch { id: string; range: Range; gated: boolean }

/** Every issue ID in the page's readable text. */
export function scanIssueRanges(root: Node, pattern: RegExp): IssueMatch[] {
  const found: IssueMatch[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: node => (node as Text).data.includes('-') && !skipped(node) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT,
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) found.push(...matches(node as Text, pattern));
  return found;
}

const within = (rect: DOMRect, x: number, y: number) => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;

/**
 * The issue ID drawn under the pointer, by its glyph boxes. Text often sits under a transparent row link or is
 * `user-select: none`, so caret lookups miss it; the topmost element must still contain the text or be its sibling,
 * so IDs covered by a dialog or clipped out of view never count. Gated IDs count only while Command is held.
 */
export function hitTest(x: number, y: number, found: readonly IssueMatch[], command: boolean): Hit | null {
  const top = document.elementFromPoint(x, y);
  if (!top || top.closest(`[${CARD_ATTRIBUTE}]`)) return null;
  for (const { id, range, gated } of found) {
    if (gated && !command) continue;
    const node = range.startContainer;
    if (!(top.contains(node) || top.parentElement?.contains(node)) || !within(range.getBoundingClientRect(), x, y)) continue;
    const rect = Array.from(range.getClientRects()).find(box => within(box, x, y));
    if (!rect) continue;
    const inThread = node.parentElement?.closest('[data-thread-window]');
    const threadId = inThread ? /\/threads\/([^/?#]+)/.exec(location.pathname)?.[1] ?? null : null;
    return { id, rect, threadId: threadId ? decodeURIComponent(threadId) : null, target: top };
  }
  return null;
}

function useTeamPattern(): RegExp | null {
  const rpc = useRpc<typeof rpcContract>();
  const connection = useRealtimeConnectionState();
  const [keys, setKeys] = useState<string[]>([]);
  useEffect(() => {
    if (connection !== 'connected') return;
    let live = true;
    const load = () => { rpc.call('linearTeamKeys', {}).then(result => { if (live) setKeys(result.keys); }, () => {}); };
    load();
    const timer = setInterval(load, TEAM_REFRESH_MS);
    return () => { live = false; clearInterval(timer); };
  }, [rpc, connection]);
  return useMemo(() => issuePattern(keys), [keys.join('|')]);
}

/** Keeps `found` current as the page changes, and underlines each match where the CSS Highlight API exists, gated ones only while Command is held. */
function useIssueRanges(pattern: RegExp | null) {
  const found = useRef<IssueMatch[]>([]);
  useEffect(() => {
    if (!pattern) return;
    const registry = typeof Highlight === 'function' ? CSS.highlights : undefined;
    const style = document.createElement('style');
    style.textContent = `
      ::highlight(${HIGHLIGHT}) { text-decoration-line: underline; text-decoration-color: color-mix(in oklab, var(--muted-foreground) 45%, transparent); text-decoration-thickness: 1px; text-underline-offset: 3px; }
      :root:not([${COMMAND_ATTRIBUTE}]) ${GATED} ::highlight(${HIGHLIGHT}) { text-decoration-line: none; }
      [${TARGET_ATTRIBUTE}] { cursor: pointer !important; }`;
    document.head.append(style);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const scan = () => {
      timer = undefined;
      found.current = scanIssueRanges(document.body, pattern);
      registry?.set(HIGHLIGHT, new Highlight(...found.current.map(match => match.range)));
    };
    const observer = new MutationObserver(records => {
      const inCard = (node: Node) => (node instanceof Element ? node : node.parentElement)?.closest(`[${CARD_ATTRIBUTE}]`);
      if (records.every(record => inCard(record.target))) return;
      timer ??= setTimeout(scan, RESCAN_DELAY_MS);
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    scan();
    return () => { observer.disconnect(); clearTimeout(timer); found.current = []; registry?.delete(HIGHLIGHT); style.remove(); };
  }, [pattern]);
  return found;
}

/** App-wide overlay: hovering a Linear issue ID anywhere in bb shows its summary. */
export function LinearHoverCards() {
  const pattern = useTeamPattern();
  const found = useIssueRanges(pattern);
  const [shown, setShown] = useState<Shown | null>(null);
  const shownRef = useRef<Shown | null>(null);
  shownRef.current = shown;
  const overCard = useRef(false);
  const rpc = useRpc<typeof rpcContract>();
  const known = useRef(new Map<string, IssueResult>());
  const remember = useCallback((key: string, result: IssueResult) => {
    known.current.delete(key);
    if (!result.snapshot) return;
    known.current.set(key, result);
    if (known.current.size > KNOWN_LIMIT) known.current.delete(known.current.keys().next().value!);
  }, []);
  /** Starts as soon as the pointer lands on an ID, so the lookup runs during the open delay rather than after it. */
  const lookup = useCallback((hit: Hit): Promise<IssueResult> => rpc.call('linearIssue', { id: hit.id, threadId: hit.threadId }).then(
    result => result,
    cause => ({ id: hit.id, snapshot: null, error: cause instanceof Error ? cause.message : 'Linear lookup failed.', following: false }),
  ).then(result => { remember(keyOf(hit), result); return result; }), [rpc, remember]);
  const navigate = useBbNavigate();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const settings = useSettings();
  const reviewRepos = useMemo(() => parseRepoMatchers(settings.values?.linearReviewRepos), [settings.values?.linearReviewRepos]);
  const appLinks = useMemo(() => opensLinearDesktopApp(navigator), []);
  const issueUrl = useCallback((url: string) => appLinks ? linearAppUrl(url) : url, [appLinks]);
  const issueUrlRef = useRef(issueUrl);
  issueUrlRef.current = issueUrl;

  useEffect(() => {
    if (!appLinks) return;
    const onLinkClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || window.getSelection()?.isCollapsed === false) return;
      const target = event.target instanceof Element ? event.target : event.target instanceof Node ? event.target.parentElement : null;
      const anchor = target?.closest<HTMLAnchorElement>('a[href]');
      const rawHref = anchor?.getAttribute('href');
      if (!rawHref) return;
      const rewritten = linearAppUrl(rawHref, reviewRepos);
      if (rewritten === rawHref) return;
      event.preventDefault();
      event.stopPropagation();
      navigateRef.current.openUrl(rewritten);
    };
    document.addEventListener('click', onLinkClick, true);
    return () => document.removeEventListener('click', onLinkClick, true);
  }, [reviewRepos, appLinks]);

  useEffect(() => {
    if (!pattern) return;
    let frame = 0;
    let point: { x: number; y: number } | null = null;
    let command = false;
    let openTimer: ReturnType<typeof setTimeout> | undefined;
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    let pendingId: string | null = null;
    let pointed: Element | null = null;
    let pointerType = 'mouse';
    /** The ID's text keeps its own cursor, so the element drawn over it shows the pointer while the mouse is on the ID. */
    const pointAt = (target: Element | null) => {
      if (pointed === target) return;
      pointed?.removeAttribute(TARGET_ATTRIBUTE);
      target?.setAttribute(TARGET_ATTRIBUTE, '');
      pointed = target;
    };
    const cancelOpen = () => { clearTimeout(openTimer); openTimer = undefined; pendingId = null; };
    const cancelClose = () => { clearTimeout(closeTimer); closeTimer = undefined; };
    const close = () => { cancelOpen(); cancelClose(); setShown(null); };
    const check = () => {
      frame = 0;
      if (!point) return;
      if (overCard.current) { pointAt(null); cancelOpen(); cancelClose(); return; }
      const hit = hitTest(point.x, point.y, found.current, command);
      pointAt(hit?.target ?? null);
      const current = shownRef.current;
      if (hit && current && hit.id === current.id && hit.rect.top === current.rect.top && hit.rect.left === current.rect.left) { cancelOpen(); cancelClose(); return; }
      if (hit) {
        if (pendingId !== hit.id) {
          cancelOpen(); pendingId = hit.id;
          const request = lookup(hit);
          openTimer = setTimeout(() => { pendingId = null; cancelClose(); setShown({ ...hit, request }); }, OPEN_DELAY_MS);
        }
        return;
      }
      cancelOpen();
      if (shownRef.current && !closeTimer) closeTimer = setTimeout(close, CLOSE_DELAY_MS);
    };
    const onMove = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse') return;
      point = { x: event.clientX, y: event.clientY };
      setCommand(event.metaKey);
      if (!frame) frame = requestAnimationFrame(check);
    };
    const setCommand = (held: boolean) => {
      if (held === command) return;
      command = held;
      document.documentElement.toggleAttribute(COMMAND_ATTRIBUTE, held);
      if (!frame) frame = requestAnimationFrame(check);
    };
    const onScroll = (event: Event) => { if (!(event.target instanceof Element && event.target.closest(`[${CARD_ATTRIBUTE}]`))) close(); };
    const onKey = (event: KeyboardEvent) => { setCommand(event.metaKey); if (event.key === 'Escape') close(); };
    const onBlur = () => { setCommand(false); close(); };
    const onDown = (event: PointerEvent) => {
      pointerType = event.pointerType;
      if (!(event.target instanceof Element && event.target.closest(`[${CARD_ATTRIBUTE}]`))) close();
    };
    /**
     * A click or Command-click on an ID opens the issue in place of whatever the text sits in; sidebar IDs need Command.
     * A finger or pen cannot hover, so its tap shows the card instead, and the card's title opens the issue.
     */
    const onClick = (event: MouseEvent) => {
      if (event.button !== 0 || event.ctrlKey || event.shiftKey || event.altKey || window.getSelection()?.isCollapsed === false) return;
      const hit = hitTest(event.clientX, event.clientY, found.current, event.metaKey);
      if (!hit) return;
      event.preventDefault(); event.stopPropagation();
      close();
      if (pointerType !== 'mouse') { setShown({ ...hit, request: lookup(hit) }); return; }
      const open = (url: string) => navigateRef.current.openUrl(issueUrlRef.current(url));
      const url = known.current.get(keyOf(hit))?.snapshot?.url;
      if (url) open(url);
      else void lookup(hit).then(result => { if (result.snapshot) open(result.snapshot.url); });
    };
    document.addEventListener('pointermove', onMove, { passive: true });
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('scroll', onScroll, true);
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('keyup', onKey, true);
    window.addEventListener('blur', onBlur);
    return () => {
      cancelAnimationFrame(frame); cancelOpen(); cancelClose(); setShown(null); pointAt(null);
      document.documentElement.removeAttribute(COMMAND_ATTRIBUTE);
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('scroll', onScroll, true);
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('keyup', onKey, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [pattern, lookup]);

  if (!shown) return null;
  const key = keyOf(shown);
  return <IssueCard key={key} hit={shown} request={shown.request} initial={known.current.get(key) ?? null} onResult={result => remember(key, result)} onHover={inside => { overCard.current = inside; }} hrefFor={issueUrl} onOpen={url => navigate.openUrl(issueUrl(url))} />;
}

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
function ago(iso: string, now = Date.now()) {
  const seconds = (Date.parse(iso) - now) / 1000;
  if (!Number.isFinite(seconds)) return '';
  for (const [unit, size] of [['year', 31_536_000], ['month', 2_592_000], ['day', 86_400], ['hour', 3600], ['minute', 60]] as const) {
    if (Math.abs(seconds) >= size) return relative.format(Math.round(seconds / size), unit);
  }
  return 'just now';
}

interface IssueCardProps { hit: Hit; request: Promise<IssueResult>; initial: IssueResult | null; onResult: (result: IssueResult) => void; onHover: (inside: boolean) => void; hrefFor: (url: string) => string; onOpen: (url: string) => void }

/** Shows the last known result at once, then whatever the lookup started on hover returns. */
function IssueCard({ hit, request, initial, onResult, onHover, hrefFor, onOpen }: IssueCardProps) {
  const rpc = useRpc<typeof rpcContract>();
  const card = useRef<HTMLDivElement>(null);
  const [result, setResult] = useState<IssueResult | null>(initial);
  const [busy, setBusy] = useState(false);
  const [followError, setFollowError] = useState<string | null>(null);
  const [position, setPosition] = useState({ top: hit.rect.bottom + 6, left: hit.rect.left });

  useEffect(() => {
    let live = true;
    void request.then(next => { if (live) setResult(next); });
    return () => { live = false; onHover(false); };
  }, [request]);

  useLayoutEffect(() => {
    const box = card.current?.getBoundingClientRect();
    if (!box) return;
    const below = hit.rect.bottom + 6;
    const top = below + box.height > window.innerHeight - 8 && hit.rect.top - 6 - box.height >= 8 ? hit.rect.top - 6 - box.height : below;
    const left = Math.max(8, Math.min(hit.rect.left, window.innerWidth - box.width - 8));
    if (top !== position.top || left !== position.left) setPosition({ top, left });
  }, [result, hit.rect]);

  async function toggleFollow() {
    if (!result || !hit.threadId) return;
    setBusy(true); setFollowError(null);
    try {
      await rpc.call(result.following ? 'unsubscribe' : 'subscribe', { threadId: hit.threadId, platform: 'linear', ids: [result.id] });
      const next = { ...result, following: !result.following };
      setResult(next); onResult(next);
    } catch (cause) {
      setFollowError(cause instanceof Error ? cause.message : 'Could not change the subscription.');
    } finally { setBusy(false); }
  }

  const snapshot = result?.snapshot;
  const labels = snapshot?.fields.labels ? snapshot.fields.labels.split(', ').filter(Boolean) : [];
  const priority = snapshot?.fields.priority;
  const meta = snapshot ? [snapshot.fields.assignee || 'Unassigned', priority && priority !== 'none' ? `${priority[0].toUpperCase()}${priority.slice(1)} priority` : null, `updated ${ago(snapshot.updatedAt)}`].filter(Boolean).join(' · ') : '';
  return <div
    ref={card}
    {...{ [CARD_ATTRIBUTE]: '' }}
    role="dialog"
    aria-label={`Linear issue ${hit.id}`}
    onPointerEnter={() => onHover(true)}
    onPointerLeave={() => onHover(false)}
    style={{ position: 'fixed', top: position.top, left: position.left }}
    className="z-50 w-80 max-w-[calc(100vw-1rem)] rounded-md border bg-popover p-3 text-xs text-popover-foreground shadow-md"
  >
    <div className="flex items-center gap-1.5 text-muted-foreground">
      <span className="font-medium">{hit.id}</span>
      {snapshot && <><span aria-hidden>·</span><span>{snapshot.state}</span></>}
    </div>
    {!result && <p className="mt-1 text-muted-foreground">Loading…</p>}
    {result?.error && <p role="alert" className="mt-1 text-destructive">{result.error}</p>}
    {snapshot && <>
      <a href={hrefFor(snapshot.url)} onClick={event => { event.preventDefault(); onOpen(snapshot.url); }} className="mt-1 block text-sm font-medium text-foreground hover:underline">{snapshot.title}</a>
      {labels.length > 0 && <ul aria-label="Labels" className="mt-2 flex flex-wrap gap-1">
        {labels.map(label => <li key={label} className="rounded border px-1.5 py-0.5 text-muted-foreground">{label}</li>)}
      </ul>}
      <div className="mt-2 flex items-center justify-between gap-3 text-muted-foreground">
        <span className="min-w-0 truncate">{meta}</span>
        {hit.threadId && <button type="button" disabled={busy} onClick={() => void toggleFollow()} className="shrink-0 rounded px-1.5 py-1 hover:bg-muted disabled:opacity-50">
          {result.following ? '✓ Following' : 'Follow'}
        </button>}
      </div>
      {followError && <p role="alert" className="mt-1 text-destructive">{followError}</p>}
    </>}
  </div>;
}
