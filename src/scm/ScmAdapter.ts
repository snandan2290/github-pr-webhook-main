import { PullRequestContext } from './types';

export interface ScmAdapter {

  SUMMARY_MARKER: string;
  INLINE_MARKER: string;

  getPullRequestContext(payload: any): PullRequestContext;

  fetchPullRequestFiles(
    ctx: PullRequestContext
  ): Promise<any[]>;

  fetchReviewComments(
    ctx: PullRequestContext
  ): Promise<any[]>;

  upsertSummaryComment(
    ctx: PullRequestContext,
    body: string
  ): Promise<void>;

  postInlineComment(
    ctx: PullRequestContext,
    filePath: string,
    line: number,
    body: string
  ): Promise<void>;

  commentAlreadyExists(
    existing: any[],
    path: string,
    line: number
  ): boolean
  
  getScmType(): string;

  extractChangedLines(
    options: any
  ): any
}
