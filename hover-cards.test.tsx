// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { issuePattern, scanIssueRanges } from './hover-cards';

it('finds issue IDs for known teams in readable text only', () => {
  expect(issuePattern([])).toBeNull();
  document.body.innerHTML = `
    <p>Fixed SM-1827 and (ENG-4), see linear.app/sm/issue/SM-90/slug</p>
    <p>Not UTF-8, XSM-1, SM-12a, SM-0, sm-1827 or WEB-3</p>
    <textarea>SM-5</textarea><div contenteditable="true">SM-6</div><code>SM-7</code>`;
  expect(scanIssueRanges(document.body, issuePattern(['SM', 'ENG'])!).map(match => match.range.toString())).toEqual(['SM-1827', 'ENG-4', 'SM-90', 'SM-7']);
});
