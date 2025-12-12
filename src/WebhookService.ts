import * as crypto from 'crypto';
import fetch, { Headers } from 'node-fetch';
import Groq from 'groq-sdk';

(global as any).fetch = fetch;
(global as any).Headers = Headers;

export class WebhookService {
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
		console.log('Received payload action:', payload.action);
		console.log('Repository info:', payload.repository ? `${payload.repository.owner?.login}/${payload.repository.name}` : 'undefined');
		console.log('PR number:', payload.pull_request?.number);
		
		if (payload.action !== 'opened') {
			return {
				statusCode: 200,
				body: JSON.stringify({ message: 'Not a PR opened event, ignoring' }),
			};
		}

		const prTitle = payload.pull_request.title;
		const prUser = payload.pull_request.user.login;
		const prNumber = payload.pull_request.number;
		const owner = payload.repository.owner.login;
		const repo = payload.repository.name;

		console.log(`PR #${prNumber} Created: ${prTitle} by ${prUser}`);

		try {
			const analysis = await this.analyzePRWithRAG(payload.pull_request, payload.repository);
			console.log('PR Analysis completed');
			
			// Check if we hit rate limit
			if (analysis.analysis && analysis.analysis.includes('API quota exceeded')) {
				await this.postGitHubComment(
					owner,
					repo,
					prNumber,
					`## ⚠️ Rate Limit Exceeded\n\nThe AI code review service has hit its rate limit. Please try again later.`
				);
				
				return {
					statusCode: 429,
					body: JSON.stringify({
						message: 'Rate limit exceeded but notified on PR',
						pr: { title: prTitle, author: prUser, number: prNumber }
					}),
				};
			}

			// Format the analysis as markdown and post as a comment
			const markdownComment = this.formatAnalysisAsMarkdown(analysis, {
				title: prTitle,
				author: prUser,
			});

			const commentPosted = await this.postGitHubComment(owner, repo, prNumber, markdownComment);

			if (commentPosted) {
				return {
					statusCode: 200,
					body: JSON.stringify({
						message: 'PR analyzed and comment posted successfully',
						pr: {
							title: prTitle,
							author: prUser,
							number: prNumber,
							repository: `${owner}/${repo}`
						}
					}),
				};
			} else {
				return {
					statusCode: 200,
					body: JSON.stringify({
						message: 'PR analyzed but failed to post comment',
						pr: {
							title: prTitle,
							author: prUser,
							number: prNumber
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
				owner,
				repo,
				prNumber,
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
						number: prNumber
					}
				}),
			};
		}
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
