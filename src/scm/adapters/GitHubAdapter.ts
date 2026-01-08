import fetch from 'node-fetch';
import { ScmAdapter } from '../ScmAdapter';
import {
  PullRequestContext,
  PullRequestFile,
  InlineComment,
} from '../types';
import {Logger} from '../../utils/logger';

export class GitHubAdapter implements ScmAdapter {

  readonly logger = new Logger('GitHubAdapter');

  SUMMARY_MARKER = '<!-- ai-pr-summary -->';
  INLINE_MARKER = '<!-- ai-pr-reviewer -->';

  constructor(private token: string) {
    this.logger.info('GitHubAdapter initialized');
  }

  /* ------------------------------------------------------------------ */
  /* SCM identity                                                       */
  /* ------------------------------------------------------------------ */

  getScmType(): 'github' {
    return 'github';
  }

  /* ------------------------------------------------------------------ */
  /* Pull request context parsing                                       */
  /* ------------------------------------------------------------------ */ 

  getPullRequestContext(payload: any): PullRequestContext {
    this.logger.info('Parsing Pull Request context from payload');
    return {
      provider: this.getScmType(),

      owner: payload.repository.owner.login,
      repo: payload.repository.name,
      number: payload.pull_request.number,
      headSha: payload.pull_request.head.sha,

      title: payload.pull_request.title,
      author: payload.pull_request.user.login,

      base: payload.pull_request.base.ref,
      head: payload.pull_request.head.ref,

      url: payload.pull_request.html_url,
      isDraft: payload.pull_request.draft,
    };
  }

  /* ------------------------------------------------------------------ */
  /* Fetch PR files                                                     */
  /* ------------------------------------------------------------------ */

  async fetchPullRequestFiles(
    ctx: PullRequestContext
  ): Promise<PullRequestFile[]> {
    this.logger.info('Fetching Pull Request files');
    const url = `https://api.github.com/repos/${ctx.owner}/${ctx.repo}/pulls/${ctx.number}/files`;

    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: 'application/vnd.github+json',
      },
    });
    this.logger.info('Fetched Pull Request files successfully');
    return res.json();
  }

  /* ------------------------------------------------------------------ */
  /* Fetch existing comments                                            */
  /* ------------------------------------------------------------------ */ 

  async fetchReviewComments(
    ctx: PullRequestContext
  ): Promise<InlineComment[]> {
    this.logger.info('Fetching Review comments for Pull Request');
    const url = `https://api.github.com/repos/${ctx.owner}/${ctx.repo}/pulls/${ctx.number}/comments`;

    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${this.token}`,
      },
    });
    this.logger.info('Fetched Review comments successfully');
    return res.json();
  }

  /* ------------------------------------------------------------------ */
  /* Summary comment (UPSERT like GitHub)                               */
  /* ------------------------------------------------------------------ */

  async upsertSummaryComment(
    ctx: PullRequestContext,
    body: string
  ): Promise<void> {
    this.logger.info('Upserting summary comment for Pull Request');

    const comments = await this.fetchIssueComments(ctx);

    this.logger.info(`🧾 Total issue comments found: ${comments.length}`);
    const existing = comments.find(c =>
      typeof c.body === 'string' &&
      c.body.includes(this.SUMMARY_MARKER)
    );

    if (existing) {
      this.logger.info(
        `♻️ Updating existing summary comment (id=${existing.id})`
      );

      const updateUrl =
        `https://api.github.com/repos/${ctx.owner}/${ctx.repo}/issues/comments/${existing.id}`;

      const res = await fetch(updateUrl, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ body }),
      });

      if (!res.ok) {
        const err = await res.text();
        this.logger.error('❌ Failed to update summary:', err);
        return
      }
      this.logger.info(
        `📌 Summary update status: ${res.status} ${res.statusText}`
      );     
      return;
    }

    this.logger.info('➕ Creating new summary comment');

    const createUrl =
      `https://api.github.com/repos/${ctx.owner}/${ctx.repo}/issues/${ctx.number}/comments`;

    const res = await fetch(createUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ body }),
    });

    if (!res.ok) {
      const err = await res.text();
      this.logger.error('❌ Failed to create summary:', err);
      return;
    }
    this.logger.info(
      `📌 Summary create status: ${res.status} ${res.statusText}`
    );    
  }

  /* ------------------------------------------------------------------ */
  /* Inline comment posting                                             */
  /* ------------------------------------------------------------------ */  

  async postInlineComment(
    ctx: PullRequestContext,
    filePath: string,
    line: number,
    body: string
  ) {
    this.logger.info(`Posting inline comment to ${filePath}:${line}`);
    const files = await this.fetchPullRequestFiles(ctx);
    const existing = await this.fetchReviewComments(ctx);

    const file = files.find(f => f.filename === filePath);
    if (!file || !file.patch) return;

    // 🔑 GitHub-specific mapping
    const position = this.mapLineToDiffPosition(file, line);
    if (!position) {
      this.logger.warn(
        `[postInlineComment] Line ${line} not found in diff for ${filePath}`
      );
      return;
    }

    // 🔑 Deduplication must use POSITION
    if (
      this.commentAlreadyExists(existing, filePath, position)
    ) {
      this.logger.info(
        `♻️ Skipping existing comment at ${filePath}:${position}`
      );
      return;
    }

    await fetch(
      `https://api.github.com/repos/${ctx.owner}/${ctx.repo}/pulls/${ctx.number}/comments`,
      {
        method: 'POST',
        headers: {
          Authorization: `token ${this.token}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          body: `${body}\n\n${this.INLINE_MARKER}`,
          path: filePath,
          position,
          commit_id: ctx.headSha,
        }),
      }
    );
    this.logger.info(`Posted inline comment to ${filePath}:${line} (position: ${position})`);
  }


  /* ------------------------------------------------------------------ */
  /* GitHub specific mapping                                            */
  /* ------------------------------------------------------------------ */
  private mapLineToDiffPosition(file: any, targetLine: number): number | null {
    this.logger.info(`Mapping target line ${targetLine} to diff position for file: ${file.filename}`);
    if (!file.patch) return null;
    this.logger.info(`Processing diff patch for file: ${file.filename}`);
    const lines = file.patch.split('\n');
    let newLine = 0;
    let position = 0;

    for (const line of lines) {
      position++;

      if (line.startsWith('@@')) {
        const match = /\+(\d+)/.exec(line);
        if (match) {
          newLine = parseInt(match[1], 10) - 1;
        }
        continue;
      }

      if (line.startsWith('+') && !line.startsWith('+++')) {
        newLine++;
        if (newLine === targetLine) {
          this.logger.info(`Mapped target line ${targetLine} to diff position ${position} for file: ${file.filename}`);
          return position;
        }
      } else if (!line.startsWith('-')) {
        newLine++;
      }
    }
    this.logger.warn(`Target line ${targetLine} not found in diff for file: ${file.filename}`);
    return null;
  }

  /* ------------------------------------------------------------------ */
  /* Inline comment helpers                                             */
  /* ------------------------------------------------------------------ */

  commentAlreadyExists(
    existing: any[],
    path: string,
    line: number
  ): boolean {
    this.logger.info(`Checking for existing comment at ${path}:${line}`);
    return existing.some(c => {
      if (c.path !== path) return false;
      if (!c.body?.includes(this.INLINE_MARKER)) return false;

      // GitHub may return line OR original_line
      this.logger.info(`Comparing against comment at ${c.path}:${c.line} (original_line: ${c.original_line})`);
      return c.line === line || c.original_line === line;
    });
  }  

  /* ------------------------------------------------------------------ */
  /* GitHub specific - fetch issue comments                             */
  /* ------------------------------------------------------------------ */

  private async fetchIssueComments(ctx: PullRequestContext): Promise<any[]> {
    this.logger.info('Fetching issue comments for Pull Request');
    const res = await fetch(
      `https://api.github.com/repos/${ctx.owner}/${ctx.repo}/issues/${ctx.number}/comments`,
      {
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: 'application/vnd.github+json',
        },
      }
    );

    if (!res.ok) throw new Error('Failed to fetch issue comments');
    this.logger.info('Fetched issue comments successfully');
    return res.json();
  }

  /* ------------------------------------------------------------------ */
  /* Extract changed lines                                              */
  /* ------------------------------------------------------------------ */

  extractChangedLines(options): any {
    this.logger.info('Extracting changed lines from file patch');
    const file = options.file;
    const lines = file.patch.split('\n');
    let newLine = 0;
    const out: any[] = [];

    for (const l of lines) {
      if (l.startsWith('@@')) {
        const m = /\+(\d+)/.exec(l);
        if (m) newLine = Number(m[1]) - 1;
      } else if (l.startsWith('+') && !l.startsWith('+++')) {
        newLine++;
        out.push({ line: newLine, content: l.slice(1) });
      } else if (!l.startsWith('-')) {
        newLine++;
      }
    }
    this.logger.info(`Extracted ${out.length} changed lines from file patch`);
    return out;
  }

}
