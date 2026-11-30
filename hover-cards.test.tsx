// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { issuePattern, linearAppUrl, scanIssueRanges } from './hover-cards';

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
  expect(linearAppUrl('https://github.com/org/repo/pull/1')).toBe('https://github.com/org/repo/pull/1');
  expect(linearAppUrl('https://user:pass@linear.app/strummachine/issue/SM-1449')).toBe('https://user:pass@linear.app/strummachine/issue/SM-1449');
});
