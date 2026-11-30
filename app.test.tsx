// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { loadPluginApp, renderSlot } from '@get-bb/plugin-sdk/testing/app';
import type { Subscription } from './model';
afterEach(() => { cleanup(); vi.useRealTimers(); });
async function setup(initial: Subscription[], { fail = false, compact = false, open = true } = {}) {
  let items = initial;
  const unsubscribe = vi.fn((input: { threadId: string; platform: string; ids: string[] }) => {
    if (fail) throw new Error('Removal failed');
    items = items.filter(item => item.platform !== input.platform || !input.ids.includes(item.id));
    return { ids: input.ids };
  });
  const app = await loadPluginApp(() => import('./app'));
  const slot = renderSlot(app.threadHeaderActions[0], { threadId: 't1', projectId: 'p1', isCompactViewport: compact }, {
    rpc: { list: input => {
      expect(input).toEqual({ threadId: 't1' });
      return { subscriptions: items, intervalSeconds: 60 };
    }, unsubscribe: input => unsubscribe(input as { threadId: string; platform: string; ids: string[] }) },
  });
  const trigger = await slot.findByRole('button', { name: /^Following: / });
  if (open) fireEvent.click(trigger);
  return { slot, unsubscribe, trigger };
}
const item = (platform: string, id: string, checkedAt: number | null = null): Subscription => ({ platform, id, snapshot: null, error: null, checkedAt });
it('links pending GitHub items and checked issues to their external pages', async () => {
  const issue = item('linear', 'ENG-1');
  issue.snapshot = { title: 'An issue', url: 'https://linear.app/acme/issue/ENG-1/an-issue', state: 'Todo', updatedAt: '', fields: {} };
  const githubIssue = item('github', 'org/repo#43');
  githubIssue.snapshot = { title: 'A GitHub issue', url: 'https://github.com/org/repo/issues/43', state: 'open', updatedAt: '', fields: {} };
  const { slot, unsubscribe } = await setup([item('github', 'org/repo#42'), githubIssue, issue]);
  const pending = screen.getByRole('link', { name: 'github org/repo#42' });
  expect(pending.getAttribute('href')).toBe('https://github.com/org/repo/issues/42');
  expect(pending.getAttribute('target')).toBe('_blank');
  expect(pending.getAttribute('rel')).toBe('noopener noreferrer');
  expect(screen.getByRole('link', { name: 'github org/repo#43' }).getAttribute('href')).toBe(githubIssue.snapshot.url);
  expect(screen.getByRole('link', { name: 'linear ENG-1' }).getAttribute('href')).toBe(issue.snapshot.url);
  expect(unsubscribe).not.toHaveBeenCalled();
  slot.lifecycle.unmount();
});
const pr = (id: string, state: string, error: string | null = null): Subscription => ({
  ...item('github', id), error, snapshot: { title: `Title of ${id}`, url: 'https://github.com/org/repo/pull/1', state, updatedAt: '', fields: {} },
});
it('shows one chip per item, coloured by PR state, with the rest collapsed and any chip opening the list', async () => {
  const { slot, trigger } = await setup([pr('org/repo#786', 'merged', 'Rate limited'), pr('org/repo#12', 'closed'), item('linear', 'SM-123'), item('github', 'org/repo#9')], { open: false });
  expect(trigger.getAttribute('aria-label')).toBe('Following: #786 (check failed), #12, SM-123, #9');
  expect(trigger.hasAttribute('data-no-issue-hover-card')).toBe(true);
  const merged = slot.getByText('#786');
  expect(merged.className).toContain('text-pr-merged');
  expect(merged.title).toBe('org/repo#786: Title of org/repo#786\nRate limited');
  expect(merged.textContent).toBe('#786!');
  expect(slot.getByText('#12').className).toContain('text-destructive-text');
  expect(slot.getByText('SM-123').className).toContain('text-muted-foreground');
  expect(slot.queryByText('#9')).toBeNull();
  fireEvent.click(slot.getByText('+1'));
  expect(screen.getByRole('dialog')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'github org/repo#9' })).toBeTruthy();
  slot.lifecycle.unmount();
});
it('collapses to the first item and a count on compact viewports', async () => {
  const { slot } = await setup([pr('org/repo#786', 'open'), item('linear', 'SM-123'), item('linear', 'SM-124')], { compact: true, open: false });
  expect(slot.getByText('#786').className).toContain('text-success-foreground');
  expect(slot.queryByText('SM-123')).toBeNull();
  fireEvent.click(slot.getByText('+2'));
  expect(within(screen.getByRole('dialog')).getByText('SM-124')).toBeTruthy();
  slot.lifecycle.unmount();
});
it('opens the list and updates the elapsed check time every second', async () => {
  const { slot, trigger } = await setup([item('linear', 'ENG-1', Date.now() - 5000)]);
  expect(within(screen.getByRole('dialog')).getByText('ENG-1')).toBeTruthy();
  expect(screen.getByText('checked: 5 seconds ago')).toBeTruthy();
  fireEvent.click(trigger);
  vi.useFakeTimers();
  fireEvent.click(trigger);
  act(() => { vi.advanceTimersByTime(2000); });
  expect(screen.getByText('checked: 7 seconds ago')).toBeTruthy();
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  slot.lifecycle.unmount();
});
it('removes one subscription and then unsubscribes all remaining platforms', async () => {
  const { slot, unsubscribe } = await setup([item('linear', 'ENG-1'), item('linear', 'ENG-2'), item('github', 'org/repo#1')]);
  expect(screen.getByText('checked: pending')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Unsubscribe linear ENG-1' }));
  await waitFor(() => expect(screen.queryByText('ENG-1')).toBeNull());
  expect(unsubscribe).toHaveBeenCalledWith({ threadId: 't1', platform: 'linear', ids: ['ENG-1'] });
  fireEvent.click(screen.getByText('unsubscribe all'));
  await waitFor(() => expect(screen.queryByRole('button', { name: /^Following: / })).toBeNull());
  expect(unsubscribe).toHaveBeenCalledWith({ threadId: 't1', platform: 'linear', ids: ['ENG-2'] });
  expect(unsubscribe).toHaveBeenCalledWith({ threadId: 't1', platform: 'github', ids: ['org/repo#1'] });
  slot.lifecycle.unmount();
});
it('keeps subscriptions visible and displays removal failures', async () => {
  const { slot } = await setup([item('linear', 'ENG-1')], { fail: true });
  fireEvent.click(screen.getByText('unsubscribe all'));
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Removal failed');
  expect(within(screen.getByRole('dialog')).getByText('ENG-1')).toBeTruthy();
  slot.lifecycle.unmount();
});
it('intercepts clicks on configured GitHub PR links and Linear links anywhere in bb', async () => {
  const app = await loadPluginApp(() => import('./app'));
  const slot = renderSlot(app.appOverlays[0], {}, {
    settings: { linearReviewRepos: 'strummachine/sm-app' },
    rpc: { linearTeamKeys: () => ({ keys: [] }) },
  });
  const container = document.createElement('div');
  container.innerHTML = `
    <a id="sm-pr" href="https://github.com/strummachine/sm-app/pull/500"><span>#500</span></a>
    <a id="other-pr" href="https://github.com/get-bb/bb/pull/1"><span>#1</span></a>
    <a id="linear-doc" href="https://linear.app/strummachine/project/p1"><span>Project</span></a>`;
  document.body.append(container);
  try {
    fireEvent.click(container.querySelector('#sm-pr span')!);
    fireEvent.click(container.querySelector('#sm-pr span')!, { metaKey: true });
    fireEvent.click(container.querySelector('#other-pr span')!);
    fireEvent.click(container.querySelector('#linear-doc span')!);
    expect(slot.navigateCalls).toEqual([
      { method: 'openUrl', url: 'linear://linear.app/review/strummachine/sm-app/pull/500' },
      { method: 'openUrl', url: 'linear://linear.app/strummachine/project/p1' },
    ]);
  } finally {
    container.remove();
    slot.lifecycle.unmount();
  }
});
