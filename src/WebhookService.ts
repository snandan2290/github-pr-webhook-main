import * as crypto from 'crypto';
// import fetch, { Headers } from 'node-fetch';
import Groq from 'groq-sdk';

// (global as any).fetch = fetch;
// (global as any).Headers = Headers;

const SUMMARY_MARKER = '<!-- ai-pr-summary -->';


export class WebhookService {

	private owner!: string;
	private repo!: string;
	private prNumber!: number;
	private githubToken!: string;

	client: Groq | null;

	constructor() {
		const apiKey = process.env.GROQ_API_KEY || null;
		
		if (!apiKey) {
			console.warn('GROQ_API_KEY not found; LLM calls will be disabled. Set the env var to enable LLM.');
			this.client = null;
		} else {
			this.client = new Groq({ apiKey });
			console.log('LLM initialized successfully with Groq API');
		}
	}

	verifySignature(headers: any, body: string, secret: string | undefined): boolean {
		const signatureHeader = headers['X-Hub-Signature-256'] || headers['x-hub-signature-256'];

		if (!signatureHeader) return false;

		const [, signature] = signatureHeader.split('=');

		const hmac = crypto.createHmac('sha256', secret || '');
		const digest = hmac.update(body).digest('hex');

		try {
			return crypto.timingSafeEqual(Buffer.from(digest), Buffer.from(signature));
		} catch (e) {
			return false;
		}
	}

	async analyzePRWithRAG(prData: any, repository: any) {
		// Fetch the actual diff using GitHub Compare API
		const diff = await this.fetchPRDiff(repository, prData.base.ref, prData.head.ref);

		const context = {
			title: prData.title,
			body: prData.body || '',
			author: prData.user?.login,
			filesChanged: prData.changed_files,
			additions: prData.additions,
			deletions: prData.deletions,
			base: prData.base.ref,
			head: prData.head.ref,
			diff,
		};

		const prompt = this.buildAnalysisPrompt(context);
		const analysis = await this.callLLM(prompt);

		return {
			context,
			prompt,
			analysis,
		};
	}

	buildAnalysisPrompt(context: any) {
		// Truncate diff if it's too long (keep first 3000 chars for context)
		const diffPreview = context.diff && context.diff.length > 3000 
			? context.diff.substring(0, 3000) + '\n... (diff truncated)'
			: context.diff;

		return `Analyze this Pull Request:\n\nTitle: ${context.title}\nAuthor: ${context.author}\nDescription: ${context.body}\nBase branch: ${context.base}\nHead branch: ${context.head}\n\nStatistics:\n- Files changed: ${context.filesChanged}\n- Lines added: ${context.additions}\n- Lines deleted: ${context.deletions}\n\nCode Diff:\n${diffPreview}\n\nPlease provide:\n1. Summary of changes\n2. Potential risks or concerns\n3. Code quality assessment\n4. Suggested improvements\n5. Testing recommendations`;
	}

	async fetchPRDiff(repository: any, base: string, head: string) {
		const owner = repository.owner.login;
		const repo = repository.name;
		const compareUrl = `https://api.github.com/repos/${owner}/${repo}/compare/${base}...${head}`;

		console.log(`Fetching diff from: ${compareUrl}`);

		const response = await fetch(compareUrl, {
			headers: {
				Accept: 'application/vnd.github.v3.diff',
				'User-Agent': 'GitHub-PR-Webhook',
				...(process.env.GITHUB_TOKEN && { Authorization: `token ${process.env.GITHUB_TOKEN}` }),
			},
		});

		if (!response.ok) {
			console.error(`Failed to fetch diff: ${response.status} ${response.statusText}`);
			return 'Diff unavailable';
		}

		return await response.text();
	}

	async fetchPRFiles(): Promise<any[]> {
		const url = `https://api.github.com/repos/${this.owner}/${this.repo}/pulls/${this.prNumber}/files`;

		const response = await fetch(url, {
			headers: {
				Accept: 'application/vnd.github+json',
				'User-Agent': 'GitHub-PR-Webhook',
				Authorization: `token ${this.githubToken}`,
			},
		});

		if (!response.ok) {
			throw new Error(`Failed to fetch PR files: ${response.status}`);
		}

		return response.json();
	}

	buildPRStats(files: any[]) {
		let totalAdditions = 0;
		let totalDeletions = 0;

		for (const f of files) {
			totalAdditions += f.additions || 0;
			totalDeletions += f.deletions || 0;
		}

		return {
			totalFiles: files.length,
			totalAdditions,
			totalDeletions,
		};
	}

buildFileTable(files: any[]) {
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

  return [...header, ...rows].join('\n');
}


	extractChangedLines(file: any): { line: number; content: string }[] {
		if (!file.patch) return [];

		const lines = file.patch.split('\n');
		let newLine = 0;
		const result: { line: number; content: string }[] = [];

		for (const line of lines) {
			if (line.startsWith('@@')) {
				const match = /\+(\d+)/.exec(line);
				if (match) newLine = parseInt(match[1], 10) - 1;
			} else if (line.startsWith('+') && !line.startsWith('+++')) {
				newLine++;
				result.push({ line: newLine, content: line.substring(1) });
			} else if (!line.startsWith('-')) {
				newLine++;
			}
		}

		return result;
	}

	async analyzeFileWithAI(
		filename: string,
		changes: { line: number; content: string }[]
	): Promise<{ line: number; comment: string }[]> {

		const prompt = `
			You are a senior code reviewer.

			You are reviewing a single file in a pull request.

			File: ${filename}

			Changed lines:
			${changes.map(c => `Line ${c.line}: ${c.content}`).join('\n')}

			Instructions:
			- Give at most 2 review comments
			- Each comment MUST reference one of the provided line numbers
			- Do NOT invent new line numbers
			- If there are no issues, respond with "NO_ISSUES"

			Respond ONLY in JSON:
			{
			"comments": [
				{ "line": number, "comment": "text" }
			]
			}
			`;

		if (!this.client) return [];

		const result = await this.client.chat.completions.create({
			model: 'llama-3.3-70b-versatile',
			messages: [
				{ role: 'system', content: 'You are a senior code reviewer.' },
				{ role: 'user', content: prompt },
			],
			temperature: 0.3,
			max_tokens: 300,
		});

		const content = result.choices[0]?.message?.content;
		if (!content || content === 'NO_ISSUES') return [];

		try {
			return JSON.parse(content).comments ?? [];
		} catch {
			return [];
		}
	}

	mapLineToDiffPosition(file: any, targetLine: number): number | null {
		if (!file.patch) return null;

		const lines = file.patch.split('\n');
		let newLine = 0;
		let position = 0;

		for (const line of lines) {
			position++;

			if (line.startsWith('@@')) {
				const match = /\+(\d+)/.exec(line);
				if (match) newLine = parseInt(match[1], 10) - 1;
				continue;
			}

			if (line.startsWith('+') && !line.startsWith('+++')) {
				newLine++;
				if (newLine === targetLine) return position;
			} else if (!line.startsWith('-')) {
				newLine++;
			}
		}

		return null;
	}

	async fetchExistingReviewComments(): Promise<any[]> {
		const url = `https://api.github.com/repos/${this.owner}/${this.repo}/pulls/${this.prNumber}/comments`;

		const response = await fetch(url, {
			headers: {
				Authorization: `token ${this.githubToken}`,
				Accept: 'application/vnd.github+json',
			},
		});

		return response.json();
	}

	commentExists(existing: any[], path: string, line: number): boolean {
		return existing.some(
			c =>
				c.path === path &&
				c.line === line &&
				c.body?.includes('<!-- ai-pr-reviewer -->')
		);
	}

	async postInlineComment(
	body: string,
	path: string,
	position: number,
	commitId: string
	) {
	const url = `https://api.github.com/repos/${this.owner}/${this.repo}/pulls/${this.prNumber}/comments`;

	const response = await fetch(url, {
		method: 'POST',
		headers: {
		Accept: 'application/vnd.github+json',
		Authorization: `token ${this.githubToken}`,
		'User-Agent': 'GitHub-PR-Webhook',
		'Content-Type': 'application/json',
		},
		body: JSON.stringify({
		body,
		path,
		position,
		commit_id: commitId,
		}),
	});

	if (!response.ok) {
		const err = await response.text();
		console.error('Inline comment failed', {
		status: response.status,
		path,
		position,
		err,
		});
	}
	}


	async runInlineReview(prFiles: any[], headSha: string) {
		const existingComments = await this.fetchExistingReviewComments();
		let inlineCount = 0;
		const MAX_INLINE_COMMENTS = 5;

		for (const file of prFiles) {
			const changes = this.extractChangedLines(file);
			if (!changes.length) continue;

			const aiComments = await this.analyzeFileWithAI(file.filename, changes);

			for (const aiComment of aiComments) {
				if (this.commentExists(existingComments, file.filename, aiComment.line)) {
					continue;
				}

				const position = this.mapLineToDiffPosition(file, aiComment.line);
				if (!position) continue;

				await this.postInlineComment(
					`${aiComment.comment}\n\n<!-- ai-pr-reviewer -->`,
					file.filename,
					position,
					headSha
				);

				if (++inlineCount >= MAX_INLINE_COMMENTS) return;
			}
		}
	}


	async postGitHubComment(owner: string, repo: string, prNumber: number, commentBody: string) {
		const githubToken = process.env.GITHUB_TOKEN;
		
		if (!githubToken) {
			console.error('GITHUB_TOKEN not configured. Cannot post comment to PR.');
			return false;
		}

		const url = `https://api.github.com/repos/${owner}/${repo}/issues/${prNumber}/comments`;
		
		console.log(`Attempting to post comment to PR #${prNumber}`);
		console.log(`Repository: ${owner}/${repo}`);
		console.log(`URL: ${url}`);
		console.log(`Token present: ${githubToken ? 'Yes (length: ' + githubToken.length + ')' : 'No'}`);

		try {
			const response = await fetch(url, {
				method: 'POST',
				headers: {
					'Accept': 'application/vnd.github.v3+json',
					'Authorization': `token ${githubToken}`,
					'User-Agent': 'GitHub-PR-Webhook',
					'Content-Type': 'application/json',
				},
				body: JSON.stringify({
					body: commentBody
				}),
			});

			if (!response.ok) {
				const errorText = await response.text();
				console.error(`Failed to post comment: ${response.status} ${response.statusText}`, errorText);
				console.error(`Response headers:`, JSON.stringify([...response.headers.entries()]));
				return false;
			}

			const result = await response.json();
			console.log('Successfully posted comment to PR:', result.html_url);
			return true;
		} catch (error) {
			console.error('Error posting comment to GitHub:', error);
			return false;
		}
	}

	formatAnalysisAsMarkdown(analysis: any, prData: any) {
		return `## 🤖 AI Code Review

**Pull Request:** ${prData.title}
**Author:** @${prData.author}

### 📊 Statistics
- **Files Changed:** ${analysis.context.filesChanged}
- **Additions:** +${analysis.context.additions}
- **Deletions:** -${analysis.context.deletions}
- **Base Branch:** \`${analysis.context.base}\`
- **Head Branch:** \`${analysis.context.head}\`

---

${analysis.analysis}

---

*Powered by Groq Llama 3.3 70B*`;
	}

	async callLLM(prompt: string) {
		if (!this.client) {
			throw new Error('GROQ_API_KEY not configured. Please add your API key to env.json');
		}

		console.log('Calling Groq API with Llama model...');
		const result = await this.client.chat.completions.create({
			model: 'llama-3.3-70b-versatile',
			messages: [
				{
					role: 'user',
					content: prompt
				}
			],
			max_tokens: 500,
			temperature: 0.7
		});

		console.log('LLM analysis completed successfully via Groq');
		const content = result.choices[0]?.message?.content;
		return content || 'No response from LLM';
	}

	async processPullRequestEvent(payload: any) {
		const allowedActions = [
			'opened', 
			'synchronize',
			'reopened'
		];
		console.log('Received payload action:', payload.action);
		console.log('Repository info:', payload.repository ? `${payload.repository.owner?.login}/${payload.repository.name}` : 'undefined');
		console.log('PR number:', payload.pull_request?.number);
		
		if (!allowedActions.includes(payload.action)) {
			return {
				statusCode: 200,
				body: JSON.stringify({ message: 'Not a PR opened event, ignoring' }),
			};
		}

		// ✅ MUST BE HERE — BEFORE ANY LOGGING OR API CALLS
		this.owner = payload.repository.owner.login;
		this.repo = payload.repository.name;
		this.prNumber = payload.pull_request.number;
		this.githubToken = process.env.GITHUB_TOKEN!;		

		const prTitle = payload.pull_request.title;
		const prUser = payload.pull_request.user.login;

		console.log(`PR #${this.prNumber} Created: ${prTitle} by ${prUser}`);

		try {
			const analysis = await this.analyzePRWithRAG(payload.pull_request, payload.repository);
			console.log('PR Analysis completed');
			
			// Check if we hit rate limit
			if (analysis.analysis && analysis.analysis.includes('API quota exceeded')) {
				await this.postGitHubComment(
					this.owner,
					this.repo,
					this.prNumber,
					`## ⚠️ Rate Limit Exceeded\n\nThe AI code review service has hit its rate limit. Please try again later.`
				);
				
				return {
					statusCode: 429,
					body: JSON.stringify({
						message: 'Rate limit exceeded but notified on PR',
						pr: { title: prTitle, author: prUser, number: this.prNumber }
					}),
				};
			}

			// Format the analysis as markdown and post as a comment
			const markdownComment = this.formatAnalysisAsMarkdown(analysis, {
				title: prTitle,
				author: prUser,
			});

			let issueComments: any[] = [];

			try {
				issueComments = await this.fetchIssueComments();
			} catch (e) {
				console.warn('Could not fetch existing issue comments, continuing');
			}
			const existingSummary = this.findExistingSummaryComment(issueComments);

			const prFiles = await this.fetchPRFiles();
			const stats = this.buildPRStats(prFiles);
			const fileTable = this.buildFileTable(prFiles);

			const summaryBody = this.formatUpdatedSummaryMarkdown(
				{
					number: this.prNumber,
					author: prUser,
					base: payload.pull_request.base.ref,
					head: payload.pull_request.head.ref,
				},
				stats,
				fileTable,
				analysis.analysis
			);


			let commentPosted = false;

			if (existingSummary) {
				console.log('Updating existing AI summary comment');
				await this.updateGitHubComment(existingSummary.id, summaryBody);
				commentPosted = true;
			} else {
				console.log('Creating new AI summary comment');
				commentPosted = await this.postGitHubComment(
					this.owner,
					this.repo,
					this.prNumber,
					summaryBody
				);
			}


			if (commentPosted) {
				try {
					console.log('Starting inline file-wise review');

					const prFiles = await this.fetchPRFiles();
					const headSha = payload.pull_request.head.sha;

					await this.runInlineReview(prFiles, headSha);

					console.log('Inline review completed');
				} catch (inlineError) {
					console.error('Inline review failed (non-blocking):', inlineError);
				}
			} else {
				return {
					statusCode: 200,
					body: JSON.stringify({
						message: 'PR analyzed but failed to post comment',
						pr: {
							title: prTitle,
							author: prUser,
							number: this.prNumber
						},
						analysis: {
							summary: analysis.analysis,
							statistics: {
								filesChanged: analysis.context.filesChanged,
								additions: analysis.context.additions,
								deletions: analysis.context.deletions,
								base: analysis.context.base,
								head: analysis.context.head
							}
						}
					}),
				};
			}
		} catch (error) {
			console.error('Error analyzing PR:', error);
			
			// Try to post error comment to PR
			await this.postGitHubComment(
				this.owner,
				this.repo,
				this.prNumber,
				`## ❌ Analysis Error\n\nFailed to analyze this PR. Error: ${error instanceof Error ? error.message : 'Unknown error'}`
			);
			
			return {
				statusCode: 500,
				body: JSON.stringify({
					message: 'Error analyzing PR',
					error: error instanceof Error ? error.message : 'Unknown error',
					pr: {
						title: prTitle,
						author: prUser,
						number: this.prNumber
					}
				}),
			};
		}
	}

	async fetchIssueComments(): Promise<any[]> {
		const url = `https://api.github.com/repos/${this.owner}/${this.repo}/issues/${this.prNumber}/comments`;

		const response = await fetch(url, {
			headers: {
				Accept: 'application/vnd.github+json',
				Authorization: `token ${this.githubToken}`,
			},
		});

		if (!response.ok) {
			throw new Error(`Failed to fetch issue comments: ${response.status}`);
		}

		return response.json();
	}

	findExistingSummaryComment(comments: any[]) {
		return comments.find(c => c.body?.includes('<!-- ai-pr-summary -->'));
	}

	async updateGitHubComment(commentId: number, body: string) {
		const url = `https://api.github.com/repos/${this.owner}/${this.repo}/issues/comments/${commentId}`;

		const response = await fetch(url, {
			method: 'PATCH',
			headers: {
				Accept: 'application/vnd.github+json',
				Authorization: `token ${this.githubToken}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({ body }),
		});

		if (!response.ok) {
			const err = await response.text();
			throw new Error(`Failed to update comment: ${response.status} ${err}`);
		}
	}

formatUpdatedSummaryMarkdown(
  pr: {
    number: number;
    author: string;
    base: string;
    head: string;
  },
  stats: {
    totalFiles: number;
    totalAdditions: number;
    totalDeletions: number;
  },
  fileTable: string,
  aiReview: string
) {
  const updatedAt = new Date().toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
  });

  return (
`### 🤖 AI PR Review Summary
${SUMMARY_MARKER}

_Last updated: **${updatedAt}**_

#### 📌 Pull Request Overview
- **PR #**: ${pr.number}
- **Author**: ${pr.author}
- **Base → Head**: \`${pr.base} → ${pr.head}\`
- **Files changed**: **${stats.totalFiles}**
- **Additions**: **+${stats.totalAdditions}**
- **Deletions**: **-${stats.totalDeletions}**

---

#### 📂 File-wise Changes
${fileTable}

---

#### 🧠 AI Review Insights
${aiReview}

---
_Powered by Groq Llama 3.3 70B_`
  );
}


	handler = async (event: any) => {
		try {
			console.log('WebhookService handler - parsing event body');
			
			// Handle both API Gateway format (body is string) and local test format (body is object)
			const payload = typeof event.body === 'string' ? JSON.parse(event.body) : event.body;
			console.log('Payload parsed, processing PR event:', payload.action);
			
			const response = await this.processPullRequestEvent(payload);
			console.log('PR event processed, response:', JSON.stringify(response, null, 2));
			
			return response;
		} catch (error) {
			console.error('Error in Lambda handler:', error);
			return {
				statusCode: 500,
				body: JSON.stringify({ error: 'Internal Server Error' }),
			};
		}
	};
}

const service = new WebhookService();

export { service as default };
export const verifySignature = service.verifySignature.bind(service);
export const analyzePRWithRAG = service.analyzePRWithRAG.bind(service);
export const buildAnalysisPrompt = service.buildAnalysisPrompt.bind(service);
export const fetchPRDiff = service.fetchPRDiff.bind(service);
export const callLLM = service.callLLM.bind(service);
export const processPullRequestEvent = service.processPullRequestEvent.bind(service);
export const handler = service.handler.bind(service);
