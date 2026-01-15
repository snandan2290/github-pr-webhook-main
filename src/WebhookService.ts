import * as crypto from 'crypto';
import Groq from 'groq-sdk';

import { ScmFactory } from './scm/ScmFactory';
import { ScmAdapter } from './scm/ScmAdapter';
import { PullRequestContext } from './scm/types';
import * as querystring from 'querystring';

import { Logger } from './utils/logger';


export class WebhookService {

  private llm: Groq | null = null;
  private logger = new Logger('WebhookService');

  constructor() {
    this.logger.info('Initializing WebhookService');
    const apiKey = process.env.GROQ_API_KEY;
    if (apiKey) {
      this.llm = new Groq({ apiKey });
      this.logger.info('Groq LLM initialized');
    } else {
      this.logger.warn('GROQ_API_KEY not set, AI disabled');
    }
  }

  /* ------------------------------------------------------------------ */
  /*  GitHub / SCM Signature Verification (unchanged)                    */
  /* ------------------------------------------------------------------ */
  verifySignature(headers: any, body: string, secret?: string): boolean {
    const sig =
      headers['x-hub-signature-256'] ||
      headers['X-Hub-Signature-256'];

    if (!sig || !secret) return false;

    const [, hash] = sig.split('=');
    const hmac = crypto.createHmac('sha256', secret);
    const digest = hmac.update(body).digest('hex');

    return crypto.timingSafeEqual(
      Buffer.from(digest),
      Buffer.from(hash)
    );
  }

  /* ------------------------------------------------------------------ */
  /*  Detect the SCM origin                                             */
  /* ------------------------------------------------------------------ */

  private detectProvider(headers: any, payload: any): string {
    // GitHub
    if ( headers['X-GitHub-Event'] ) {
      this.logger.info('Detected GitHub webhook event');
      return 'github';
    }

    // Bitbucket Cloud
    if ( headers['X-Event-Key'] ) {
      this.logger.info('Detected Bitbucket webhook event');
      return 'bitbucket';
    }

    throw new Error('Unknown SCM provider');
  }


  /* ------------------------------------------------------------------ */
  /*  Lambda Handler                                                     */
  /* ------------------------------------------------------------------ */
  handler = async (event: any) => {
    let payload: any;

    if (typeof event.body === 'string') {
      const contentType =
        event.headers['content-type'] ||
        event.headers['Content-Type'] ||
        '';

      if (contentType.includes('application/x-www-form-urlencoded')) {
        // GitHub default webhook format
        const parsed = querystring.parse(event.body);
        payload = JSON.parse(parsed.payload as string);
      } else {
        // application/json
        payload = JSON.parse(event.body);
      }
    } else {
      payload = event.body;
    }
    this.logger.info('Parsed webhook payload successfully');

    const provider = this.detectProvider(
      event.headers,
      payload
    );  

    if (!provider) {
      this.logger.error('Unsupported SCM provider');
      throw new Error('Unsupported SCM');
    }

    this.logger.info(`Detected SCM provider: ${provider}`);
    // 1. Instantiate SCM adapter
    const adapter = ScmFactory.create(provider);
    this.logger.info(`Using adapter: ${adapter.constructor.name}`);

    // 2. Extract PR context
    const ctx = adapter.getPullRequestContext(payload);
    this.logger.info(
      `Processing PR #${ctx.number} in ${ctx.owner}/${ctx.repo}`
    );

    // 3. Fetch changed files
    const files = await adapter.fetchPullRequestFiles(ctx);
    this.logger.info(
      `Fetched ${files.length} changed files for PR #${ctx.number}`
    );

    // 4. Generate AI Review Summary
    const aiSummary = await this.generateSummary(ctx, files);
    this.logger.info(`Generated AI summary for PR #${ctx.number}`);

    // 5. Format and Post Summary Comment
    const markdown = this.formatAnalysisAsMarkdown(
      ctx,
      files,
      aiSummary,
      adapter
    );
    this.logger.info(`Formatted markdown summary for PR #${ctx.number}`);

    // 6. Post Summary Comment
    await adapter.upsertSummaryComment(ctx, markdown);
    this.logger.info(`Posted/Updated summary comment for PR #${ctx.number}`);

    // 7. Post Inline Comments
    await this.runInlineReview(adapter, ctx, files);
    this.logger.info(`Completed inline review for PR #${ctx.number}`);
    
    return {
      statusCode: 200,
      body: JSON.stringify({
        message: 'PR reviewed successfully'
      }),
    };
  };

  /* ------------------------------------------------------------------ */
  /*  Inline Review (SCM-agnostic)                                      */
  /* ------------------------------------------------------------------ */
  private async runInlineReview(
    adapter: ScmAdapter,
    ctx: PullRequestContext,
    files: any[]
  ) {
    this.logger.info('Starting inline review process');

    for (const file of files) {

      this.logger.info(`Processing file: ${file.filename}`);
      const changes = await adapter.extractChangedLines({file: file, ctx: ctx });
      this.logger.info(`Changed lines detected: ${changes.length}`);      
      if (!changes.length) continue;

      const comments = await this.reviewFileAI(
        file.filename,
        changes
      );
      this.logger.info(`AI suggested comments: ${comments.length}`);
      if (!comments.length) continue;

      for (const c of comments) {
        if (
          c.comment.includes('ONLY valid JSON') ||
          c.comment.includes('exact format')
        ) {
          this.logger.warn('Skipping instruction-echo comment', c);
          continue;
        }        
        await adapter.postInlineComment(
          ctx,
          file.filename,
          c.line, // ✅ PASS AI LINE DIRECTLY
          `${c.comment}\n\n`
        );
      }
    }
    this.logger.info('Inline review completed');
  }


  /* ------------------------------------------------------------------ */
  /*  Build Table of Files Changes (SCM-agnostic)                       */
  /* ------------------------------------------------------------------ */
  private buildFileTable(files: any[]) {
    this.logger.info('Building file changes table'); 
    const header = [
      '| File | + | - | Status |',
      '|------|---|---|--------|',
    ];

    const rows = files.map(f => {
      const status =
        f.status === 'added'
          ? '🟢 added'
          : f.status === 'removed'
          ? '🔴 removed'
          : '🟡 modified';

      return `| \`${f.filename}\` | ${f.additions} | ${f.deletions} | ${status} |`;
    });
    this.logger.info('File changes table built successfully');
    return [...header, ...rows].join('\n');
  }

  /* ------------------------------------------------------------------ */
  /*  Format Analysis as Markdown (SCM-agnostic)                       */
  /* ------------------------------------------------------------------ */  
  private formatAnalysisAsMarkdown(
    ctx: PullRequestContext,
    files: any[],
    aiReview: string,
    adapter: ScmAdapter
  ) {
    this.logger.info('Formatting analysis as markdown');
    const fileTable = this.buildFileTable(files);

    const updatedAt = new Date().toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
    });
    this.logger.info('Markdown formatting completed');

    return `
  ## 🤖 AI Code Review
  ${adapter.SUMMARY_MARKER}

  _Last updated: **${updatedAt}**_

  **Pull Request:** #${ctx.number}

  **Author:** ${ctx.author}
  
  **Base → Head:** \`${ctx.base} → ${ctx.head}\`

  ### 📊 Statistics

  - **Files Changed:** ${files.length}

  - **Additions:** +${files.reduce((a, f) => a + f.additions, 0)}

  - **Deletions:** -${files.reduce((a, f) => a + f.deletions, 0)}

  ---

  ### 📂 File-wise Changes

  ${fileTable}

  ---

  ### 🧠 AI Review

  ${aiReview}

  ---

  _Powered by Groq Llama 3.3 70B_
  `;
  }

  /* ------------------------------------------------------------------ */
  /*  AI Helpers - Generate Summary Review for the PR                   */
  /* ------------------------------------------------------------------ */
  private async generateSummary(
    ctx: PullRequestContext,
    files: any[]
  ): Promise<string> {
    this.logger.info('Generating AI summary for PR');
    if (!this.llm) return '';

    const prompt = `
You are a senior code reviewer.

PR Title: ${ctx.title}
Author: ${ctx.owner}

Files changed:
${files.map(f => `- ${f.filename}`).join('\n')}

Provide:
1. Summary
2. Risks
3. Suggestions
`;

    const res =
      await this.llm.chat.completions.create({
        model: 'llama-3.3-70b-versatile',
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.3,
        max_tokens: 500,
      });
    this.logger.info('AI summary generated successfully');  
    return res.choices[0]?.message?.content || '';
  }

  /* ------------------------------------------------------------------ */
  /*  AI Helpers - Generate Filewise Inline Comments                    */
  /* ------------------------------------------------------------------ */

  private async reviewFileAI(
    filename: string,
    changes: { line: number; content: string }[]
  ) {
    this.logger.info(`Generating AI inline review for file: ${filename}`);
    if (!this.llm) return [];

  //   const prompt = `
  // File: ${filename}

  // Changed lines:
  // ${changes.map(c => `Line ${c.line}: ${c.content}`).join('\n')}

  // Return ONLY valid JSON in this exact format:
  // {
  //   "comments": [
  //     { "line": number, "comment": "text" }
  //   ]
  // }
  // `;

      const prompt = `
    You are a senior code reviewer.

    You will receive code changes.  
    Do NOT repeat the code.  
    Only return review feedback if something is wrong or can be improved.

    --- CODE CHANGES ---
    ${changes.map(c => `Line ${c.line}: ${c.content}`).join('\n')}
    --- END CODE ---

    Respond only in this JSON format:

    {
      "comments": [
        { "line": number, "comment": "text" }
      ]
    }

    If there are no issues, return:
    { "comments": [] }
    `;


    const res =
      await this.llm.chat.completions.create({
        model: 'llama-3.3-70b-versatile',
        messages: [{ role: 'user', content: prompt }],
        max_tokens: 400,
        temperature: 0.2,
      });

    const raw = res.choices[0]?.message?.content || '';

    this.logger.info(`🧠 Raw AI response for ${filename}:\n${raw}`);

    try {
      const cleaned = raw
        .replace(/```json/gi, '')
        .replace(/```/g, '')
        .trim();

      const parsed = JSON.parse(cleaned);
      this.logger.info(`Parsed AI inline review JSON for ${filename} successfully`);
      return Array.isArray(parsed.comments)
        ? parsed.comments
        : [];
    } catch (err) {
      this.logger.error(
        `❌ Failed to parse AI inline review JSON for ${filename}`,
        err
      );
      return [];
    }
  }
}

export const handler =
  new WebhookService().handler;
