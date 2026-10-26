import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { Snapshot } from '../model';
import { ignoredAuthors, mapLimit, ProviderError, type Provider, type ProviderContext } from './types';
const exec = promisify(execFile);

const sharedFields = `
    title updatedAt
    labels(first: 100) { nodes { name } }`;
export const githubQuery = `query SubscriptionGitHubItem($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) { issueOrPullRequest(number: $number) {
    __typename
    ... on Issue {
      ${sharedFields}
      issueState: state
      comments(last: 100) { totalCount nodes { updatedAt author { login } bodyText url } }
    }
    ... on PullRequest {
      ${sharedFields}
      state isDraft headRefOid reviewDecision
      assignees(first: 50) { nodes { login } }
      comments(last: 100) { totalCount nodes { updatedAt author { login } } }
      reviews(last: 1) { totalCount nodes { state submittedAt author { login } } }
      commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
    }
  } }
}`;
const commentSchema = z.object({ updatedAt: z.string(), author: z.object({ login: z.string() }).nullable() });
const commentsSchema = z.object({ totalCount: z.number(), nodes: z.array(commentSchema) });
const itemSchema = z.object({
  title: z.string(), updatedAt: z.string(),
  labels: z.object({ nodes: z.array(z.object({ name: z.string() })) }),
  comments: commentsSchema,
});
const issueSchema = itemSchema.extend({
  __typename: z.literal('Issue'), issueState: z.string(),
  comments: commentsSchema.extend({ nodes: z.array(commentSchema.extend({ bodyText: z.string(), url: z.string().url() })) }),
});
const prSchema = itemSchema.extend({
  __typename: z.literal('PullRequest'), state: z.string(), isDraft: z.boolean(), headRefOid: z.string(), reviewDecision: z.string().nullable(),
  assignees: z.object({ nodes: z.array(z.object({ login: z.string() })) }),
  reviews: z.object({ totalCount: z.number(), nodes: z.array(z.object({ state: z.string(), submittedAt: z.string().nullable(), author: z.object({ login: z.string() }).nullable() })) }),
  commits: z.object({ nodes: z.array(z.object({ commit: z.object({ statusCheckRollup: z.object({ state: z.string() }).nullable() }) })) }),
});
const githubItemSchema = z.discriminatedUnion('__typename', [issueSchema, prSchema]);
const envelope = z.object({ errors: z.array(z.unknown()).optional(), data: z.object({ repository: z.object({ issueOrPullRequest: githubItemSchema.nullable() }).nullable() }).optional() });

/** Return the GitHub owner/repository part of a standard Git remote URL. */
export function githubRepositoryFromRemote(remote: string | null): string {
  if (remote === null) return '';
  const match = /^(?:git@github\.com:|https:\/\/github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(remote.trim());
  return match?.[1]?.toLowerCase() ?? '';
}
/** True when the input needs a default repository to resolve (bare `123` or `#123`). */
export const isBareNumber = (raw: string) => /^#?[1-9]\d*$/.test(raw.trim());

export function toSnapshot(id: string, item: z.infer<typeof githubItemSchema>, ignored: string[] = []): Snapshot {
  const [repo, number] = id.split('#');
  const isKept = (c: z.infer<typeof commentSchema>) => !ignored.includes(c.author?.login.toLowerCase() ?? '');
  const { totalCount, nodes } = item.comments;
  const kept = nodes.filter(isKept); const comment = kept.at(-1);
  const author = comment?.author?.login ?? 'unknown';
  // Ignored comments older than the last 100 can't be subtracted, so a longer thread goes uncounted rather than drift.
  const count = ignored.length && totalCount > nodes.length ? '' : `${totalCount - (nodes.length - kept.length)}`;
  const comments = [count, comment && `(latest by ${author} at ${comment.updatedAt})`].filter(Boolean).join(' ');
  const labels = item.labels.nodes.map(x => x.name).sort().join(', ');
  const shared = { title: item.title, updatedAt: item.updatedAt, ...(ignored.length ? { ignored: ignored.join(', ') } : {}) };
  if (item.__typename === 'Issue') {
    const latest = item.comments.nodes.filter(isKept).at(-1);
    return {
      ...shared, url: `https://github.com/${repo}/issues/${number}`, state: item.issueState.toLowerCase(),
      fields: { comments, labels },
      latestComment: latest && { author, text: latest.bodyText, url: latest.url },
    };
  }
  const review = item.reviews.nodes[0];
  return {
    ...shared, url: `https://github.com/${repo}/pull/${number}`,
    state: item.state === 'OPEN' && item.isDraft ? 'draft' : item.state.toLowerCase(),
    fields: {
      commit: item.headRefOid.slice(0, 12),
      comments,
      reviews: `${item.reviews.totalCount}${review ? ` (${review.author?.login ?? 'unknown'}: ${review.state.toLowerCase()} at ${review.submittedAt ?? 'pending'})` : ''}`,
      'review decision': item.reviewDecision?.toLowerCase() ?? '',
      checks: item.commits.nodes[0]?.commit.statusCheckRollup?.state.toLowerCase() ?? '',
      assignees: item.assignees.nodes.map(x => x.login).sort().join(', '),
      labels,
    },
  };
}

async function fetchOne(id: string, { config, signal }: ProviderContext): Promise<Snapshot> {
  const [repo, number] = id.split('#'); const [owner, name] = repo.split('/');
  const args = ['api', '--hostname', 'github.com', 'graphql', '-f', `query=${githubQuery}`, '-f', `owner=${owner}`, '-f', `repo=${name}`, '-F', `number=${number}`];
  let raw: unknown;
  try {
    // Room for an issue's last 100 comments, whose bodies can reach 64 KB each.
    const { stdout } = await exec('gh', args, { signal, timeout: 20_000, maxBuffer: 32_000_000 });
    raw = JSON.parse(stdout);
  } catch (cause) {
    if (signal.aborted) throw cause;
    const diagnostic = cause && typeof cause === 'object' && 'stderr' in cause ? String(cause.stderr) : '';
    if (/rate.?limit|too many requests/i.test(diagnostic)) throw new ProviderError('GitHub rate limit reached; pausing GitHub checks.', 15 * 60_000, true);
    throw new ProviderError('gh lookup failed. Check the GitHub issue or pull request ID and gh authentication on the bb server.');
  }
  const parsed = envelope.parse(raw);
  const item = parsed.data?.repository?.issueOrPullRequest;
  if (parsed.errors?.length || !item) throw new ProviderError('GitHub query failed; check issue or pull request access and gh authentication.');
  return toSnapshot(id, item, ignoredAuthors(config));
}

export const github: Provider = {
  id: 'github', label: 'GitHub issue or pull request', example: 'owner/repo#123', commentField: 'comments',
  // A draft marked ready, new commits, and checks that pass or are still running; failing checks still report.
  routine: (key, before, after) => key === 'state' ? before === 'draft' && after === 'open' : key === 'commit' || (key === 'checks' && after !== 'failure' && after !== 'error'),
  settings: {
    githubRepository: { type: 'string', label: 'Default GitHub repository (owner/repo)', description: 'Enables bare GitHub issue and pull request numbers outside a project thread. Project threads infer this from their git remote.', default: '' },
  },
  canonical(raw, { repository = '' }) {
    let id = raw.trim();
    const url = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:issues|pull)\/([1-9]\d*)(?:[/?#].*)?$/.exec(id);
    if (url) id = `${url[1]}#${url[2]}`;
    if (isBareNumber(id)) id = `${repository}#${id.replace('#', '')}`;
    if (!/^[\w.-]+\/[\w.-]+#[1-9]\d*$/.test(id)) throw new Error('Use owner/repo#123 or a GitHub issue or pull request URL. Bare numbers work automatically in a project with a GitHub remote; otherwise set githubRepository.');
    return id.toLowerCase();
  },
  async fetch(ids, ctx) {
    const results = await mapLimit(ids, 4, id => fetchOne(id, ctx).catch((error: unknown) => error instanceof ProviderError ? error : Promise.reject(error)));
    return { items: new Map(ids.map((id, i) => [id, results[i]])) };
  },
};
