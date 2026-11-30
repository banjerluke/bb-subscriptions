// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { issuePattern, linearAppUrl, parseRepoMatchers, scanIssueRanges } from './hover-cards';

it('finds issue IDs for known teams in readable text only', () => {
  expect(issuePattern([])).toBeNull();
  document.body.innerHTML = `
    <p>Fixed SM-1827 and (ENG-4), see linear.app/sm/issue/SM-90/slug</p>
    <p>Not UTF-8, XSM-1, SM-12a, SM-0, sm-1827 or WEB-3</p>
    <textarea>SM-5</textarea><div contenteditable="true">SM-6</div><code>SM-7</code>`;
  expect(scanIssueRanges(document.body, issuePattern(['SM', 'ENG'])!).map(match => match.range.toString())).toEqual(['SM-1827', 'ENG-4', 'SM-90', 'SM-7']);
});

it('gates issue IDs inside the sidebar', () => {
  document.body.innerHTML = `<main>SM-1</main><div data-sidebar="panel"><a><span>SM-2</span></a></div>`;
  expect(scanIssueRanges(document.body, issuePattern(['SM'])!).map(({ id, gated }) => [id, gated])).toEqual([['SM-1', false], ['SM-2', true]]);
});

it('skips issue IDs inside elements that opt out of hover cards', () => {
  document.body.innerHTML = `<p>SM-1</p><button data-no-issue-hover-card><span>SM-2</span></button>`;
  expect(scanIssueRanges(document.body, issuePattern(['SM'])!).map(match => match.id)).toEqual(['SM-1']);
});

it('rewrites linear.app web URLs to the Linear desktop app scheme', () => {
  expect(linearAppUrl('https://linear.app/strummachine/issue/SM-1449/slug?tab=comments#c1')).toBe('linear://linear.app/strummachine/issue/SM-1449/slug?tab=comments#c1');
  expect(linearAppUrl('linear://linear.app/strummachine/issue/SM-1449')).toBe('linear://linear.app/strummachine/issue/SM-1449');
  expect(linearAppUrl('https://linear.review/strummachine/sm-app/pull/500/files')).toBe('linear://linear.app/review/strummachine/sm-app/pull/500/changes');
  expect(linearAppUrl('https://github.com/org/repo/pull/1')).toBe('https://github.com/org/repo/pull/1');
  expect(linearAppUrl('https://user:pass@linear.app/strummachine/issue/SM-1449')).toBe('https://user:pass@linear.app/strummachine/issue/SM-1449');
});

it('rewrites configured GitHub PR URLs to Linear review desktop URLs', () => {
  const repos = parseRepoMatchers('strummachine/sm-app, acme/*, invalid');
  expect(repos).toEqual(['strummachine/sm-app', 'acme/*']);
  expect(linearAppUrl('https://github.com/strummachine/sm-app/pull/500', repos)).toBe('linear://linear.app/review/strummachine/sm-app/pull/500');
  expect(linearAppUrl('https://github.com/strummachine/sm-app/pull/500/files#diff-1', repos)).toBe('linear://linear.app/review/strummachine/sm-app/pull/500/changes#diff-1');
  expect(linearAppUrl('https://github.com/strummachine/sm-app/pull/500/commits', repos)).toBe('linear://linear.app/review/strummachine/sm-app/pull/500/commits');
  expect(linearAppUrl('https://github.com/strummachine/sm-app/pull/500/checks', repos)).toBe('linear://linear.app/review/strummachine/sm-app/pull/500/checks');
  expect(linearAppUrl('https://github.com/acme/web/pull/12', repos)).toBe('linear://linear.app/review/acme/web/pull/12');
  expect(linearAppUrl('https://github.com/strummachine/other/pull/9', repos)).toBe('https://github.com/strummachine/other/pull/9');
  expect(linearAppUrl('https://github.com/strummachine/sm-app/issues/500', repos)).toBe('https://github.com/strummachine/sm-app/issues/500');
});
