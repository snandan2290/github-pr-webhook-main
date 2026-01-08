import { ScmAdapter } from '../ScmAdapter';
import { PullRequestContext } from '../types';
import {Logger} from '../../utils/logger';

export class BitbucketAdapter implements ScmAdapter {
  private accessToken?: string;
  private tokenExpiry?: number;

  readonly logger = new Logger('BitbucketAdapter');

  SUMMARY_MARKER = '> _ai-pr-summary_';
  INLINE_MARKER = '> _ai-pr-reviewer_';
  
  constructor() {
    this.logger.info('BitbucketAdapter initialized');
  }

  /* ------------------------------------------------------------------ */
  /* Bitbucket OAuth Token Management                                   */
  /* ------------------------------------------------------------------ */  
  private async getAccessToken(): Promise<string> {
    if (
      this.accessToken &&
      this.tokenExpiry &&
      Date.now() < this.tokenExpiry
    ) {
      return this.accessToken;
    }

    const auth = Buffer.from(
      `${process.env.BITBUCKET_CLIENT_ID}:${process.env.BITBUCKET_CLIENT_SECRET}`
    ).toString('base64');

    const res = await fetch(
      'https://bitbucket.org/site/oauth2/access_token',
      {
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: 'grant_type=client_credentials',
      }
    );

    if (!res.ok) {
      throw new Error('Failed to obtain Bitbucket OAuth token');
    }

    const data = await res.json();

    this.accessToken = data.access_token;
    this.tokenExpiry = Date.now() + data.expires_in * 1000;
    this.logger.info('Obtained new Bitbucket access token');
    return this.accessToken;
  }  

  /* ------------------------------------------------------------------ */
  /* SCM identity                                                       */
  /* ------------------------------------------------------------------ */

  getScmType(): string {
    return 'bitbucket';
  }

  /* ------------------------------------------------------------------ */
  /* Pull request context parsing                                       */
  /* ------------------------------------------------------------------ */

  getPullRequestContext(payload: any): PullRequestContext {
    this.logger.info('Parsing Pull Request context from payload');
    return {
      provider: this.getScmType(),

      owner: payload.repository.workspace.slug, // workspace
      repo: payload.repository.name,             // repo slug
      number: payload.pullrequest.id,
      headSha: payload.pullrequest.source.commit.hash,

      title: payload.pullrequest.title,
      author: payload.pullrequest.author?.display_name,

      base: payload.pullrequest.destination.branch.name,
      head: payload.pullrequest.source.branch.name,

      url: payload.pullrequest.links?.html?.href,
      isDraft: payload.pullrequest.state === 'DRAFT',
    };
  }

  /* ------------------------------------------------------------------ */
  /* Fetch PR files                                                     */
  /* ------------------------------------------------------------------ */
  async fetchPullRequestFiles(ctx: PullRequestContext) {
    this.logger.info('Fetching Pull Request files');
    const token = await this.getAccessToken();

    console.log("ctx.owner::", ctx.owner, 'ctx.repo::', ctx.repo, 'token::', token)
    const url = `https://api.bitbucket.org/2.0/repositories/${ctx.owner}/${ctx.repo}/pullrequests/${ctx.number}/diffstat`;

    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
    });

    // ✅ IMPORTANT: always check HTTP status
    if (!res.ok) {
      const text = await res.text();
      throw new Error(
        `Bitbucket diffstat failed (${res.status}): ${text}`
      );
    }

    const data = await res.json();

    // ✅ CRITICAL GUARD (fixes your crash)
    if (!data || !Array.isArray(data.values)) {
      console.warn(
        '[BitbucketAdapter] diffstat returned no values',
        JSON.stringify(data)
      );
      return [];
    }
    this.logger.info(`Fetched ${data.values.length} files from Pull Request`);
    return data.values.map((f: any) => this.normalizeFile(f));
  }


  /* ------------------------------------------------------------------ */
  /* Fetch existing comments                                            */
  /* ------------------------------------------------------------------ */
  async fetchReviewComments(ctx: PullRequestContext) {
    this.logger.info('Fetching existing review comments');
    const token = await this.getAccessToken();
    const url = `https://api.bitbucket.org/2.0/repositories/${ctx.owner}/${ctx.repo}/pullrequests/${ctx.number}/comments`;

    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
    });

    const data = await res.json();
    this.logger.info(`Fetched ${data.values.length} existing comments`);
    return data.values || [];
  }

  /* ------------------------------------------------------------------ */
  /* Summary comment (UPSERT like GitHub)                                */
  /* ------------------------------------------------------------------ */

  async upsertSummaryComment(ctx: PullRequestContext, body: string) {
    this.logger.info('Upserting summary comment');
    const token = await this.getAccessToken();
    const existing = await this.fetchReviewComments(ctx);

    const summary = existing.find((c: any) =>
      c.content?.raw?.includes(this.SUMMARY_MARKER)
    );

    const url = summary
      ? summary.links.self.href
      : `https://api.bitbucket.org/2.0/repositories/${ctx.owner}/${ctx.repo}/pullrequests/${ctx.number}/comments`;

    const method = summary ? 'PUT' : 'POST';
    this.logger.info(`${summary ? 'Updating' : 'Creating'} summary comment`);

    await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        content: {
          raw: body,
        },
      }),
    });
    this.logger.info('Summary comment upserted successfully');
  }

  /* ------------------------------------------------------------------ */
  /* Inline comment helpers                                             */
  /* ------------------------------------------------------------------ */

  commentAlreadyExists(
    existing: any[],
    filePath: string,
    line: number
  ): boolean {
    this.logger.info(`Checking for existing comment at ${filePath}:${line}`);
    return existing.some(
      (c: any) =>
        c.inline &&
        c.inline.path === filePath &&
        c.inline.to === line &&
        c.content?.raw?.includes(this.INLINE_MARKER)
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
    this.logger.info(`Posting inline comment at ${filePath}:${line}`);
    const token = await this.getAccessToken();
    const existing = await this.fetchReviewComments(ctx);

    if (this.commentAlreadyExists(existing, filePath, line)) {
      this.logger.info(`Comment already exists at ${filePath}:${line}, skipping.`);
      return;
    }

    const url = `https://api.bitbucket.org/2.0/repositories/${ctx.owner}/${ctx.repo}/pullrequests/${ctx.number}/comments`;

    await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        content: {
          raw: `${body}\n\n${this.INLINE_MARKER}`,
        },
        inline: {
          path: filePath,
          to: line,
        },
      }),
    });
    this.logger.info(`Inline comment posted at ${filePath}:${line}`);
  }

  /* ------------------------------------------------------------------ */
  /* Fetch Pull Request Diff                                            */
  /* ------------------------------------------------------------------ */  
  private async fetchPullRequestDiff(ctx: PullRequestContext): Promise<string> {
    this.logger.info('Fetching Pull Request diff');
    const token = await this.getAccessToken();
    const url = `https://api.bitbucket.org/2.0/repositories/${ctx.owner}/${ctx.repo}/pullrequests/${ctx.number}/diff`;

    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'text/plain',
      },
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(
        `Bitbucket diff failed (${res.status}): ${text}`
      );
    }
    this.logger.info('Fetched Pull Request diff successfully');
    return await res.text();
  }

  /* ------------------------------------------------------------------ */
  /* Extract changed lines                                              */
  /* ------------------------------------------------------------------ */  
  async extractChangedLines(options): Promise<any>{
    this.logger.info('Extracting changed lines from diff');
    const diffText = await this.fetchPullRequestDiff(options.ctx);
    const res = this.extractChangedLinesFromDiff(
      diffText,
      options.file.filename
    );
    this.logger.info(`Extracted ${res.length} changed lines from diff`);
    return res;
  }

  /* ------------------------------------------------------------------ */
  /* Helper functions for extractChangedLines                                            */
  /* ------------------------------------------------------------------ */  
  private extractChangedLinesFromDiff(diffText: string, filename: string) {
    this.logger.info(`Extracting changed lines for file: ${filename}`);

    const lines = diffText.split('\n');

    let inFile = false;
    let newLine = 0;
    const out: { line: number; content: string }[] = [];

    const fileHeader = `diff --git a/${filename} b/${filename}`;

    for (const line of lines) {
      // Detect start of THIS file
      if (line.startsWith('diff --git ')) {
        inFile = line === fileHeader;
        continue;
      }

      if (!inFile) continue;

      // Hunk header
      if (line.startsWith('@@')) {
        const match = /\+(\d+)/.exec(line);
        if (match) {
          newLine = parseInt(match[1], 10) - 1;
        }
        continue;
      }

      // Added line
      if (line.startsWith('+') && !line.startsWith('+++')) {
        newLine++;
        out.push({
          line: newLine,
          content: line.slice(1),
        });
        continue;
      }

      // Removed line (do not increment newLine)
      if (line.startsWith('-') && !line.startsWith('---')) {
        continue;
      }

      // Context line
      if (!line.startsWith('\\')) {
        newLine++;
      }
    }

    this.logger.info(`Extracted ${out.length} changed lines for file: ${filename}`);
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* Helper functions for fetchPullRequestFiles                                 */
  /* ------------------------------------------------------------------ */  
  private normalizeFile(file: any) {
    this.logger.info(`Normalizing file: ${file.new?.path || file.old?.path}`);
    return {
      filename: file.new?.path || file.old?.path,
      status: file.status,
      additions: file.lines_added ?? 0,
      deletions: file.lines_removed ?? 0,
      raw: file,
    };
  }
 
}