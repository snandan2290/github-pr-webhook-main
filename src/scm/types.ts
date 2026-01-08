export type ScmProvider = 'github' | 'gitlab' | 'bitbucket';

// types.ts
export interface PullRequestContext {
  // 🔒 existing (do NOT rename)
  owner: string;
  repo: string;
  number: number;
  headSha: string;
  provider: string; // "github" | "gitlab" | "bitbucket"

  // ➕ new (safe additions)
  title?: string;
  author?: string;

  base?: string;
  head?: string;

  url?: string;        // PR URL (optional)
  isDraft?: boolean;   // draft PR support
}

export interface PullRequestFile {
  filename: string;
  additions: number;
  deletions: number;
  status: string;
  patch?: string;
}

export interface InlineComment {
  id: number;
  path: string;
  position: number;
  body: string;
}

export interface NormalizedPRFiles {
  filename: string;
  status: 'added' | 'removed' | 'modified';
  additions: number;
  deletions: number;
  raw?: any; // SCM-specific escape hatch
}
