import { WebhookService } from '../src/WebhookService.ts';
import * as crypto from 'crypto';

describe('WebhookService', () => {
	let service: WebhookService;
	let mockFetch: jasmine.Spy;
	let originalEnv: NodeJS.ProcessEnv;

	beforeEach(() => {
		// Save original environment
		originalEnv = { ...process.env };

		// Set up test environment variables
		process.env.GROQ_API_KEY = 'test-groq-key';
		process.env.GITHUB_TOKEN = 'test-github-token';
		process.env.GITHUB_WEBHOOK_SECRET = 'test-secret';

		// Mock global fetch
		mockFetch = jasmine.createSpy('fetch');
		(global as any).fetch = mockFetch;

		service = new WebhookService();
	});

	afterEach(() => {
		// Restore original environment
		process.env = originalEnv;
	});

	describe('constructor', () => {
		it('should initialize with GROQ API key', () => {
			expect(service.client).toBeTruthy();
		});

		it('should handle missing GROQ API key', () => {
			delete process.env.GROQ_API_KEY;
			const serviceWithoutKey = new WebhookService();
			expect(serviceWithoutKey.client).toBeNull();
		});
	});

	describe('verifySignature', () => {
		it('should verify valid HMAC signature', () => {
			const secret = 'test-secret';
			const body = JSON.stringify({ test: 'data' });
			const hmac = crypto.createHmac('sha256', secret);
			const signature = hmac.update(body).digest('hex');

			const headers = {
				'X-Hub-Signature-256': `sha256=${signature}`
			};

			const result = service.verifySignature(headers, body, secret);
			expect(result).toBe(true);
		});

		it('should reject invalid signature', () => {
			const headers = {
				'X-Hub-Signature-256': 'sha256=invalid'
			};
			const body = JSON.stringify({ test: 'data' });

			const result = service.verifySignature(headers, body, 'test-secret');
			expect(result).toBe(false);
		});

		it('should return false when signature header is missing', () => {
			const headers = {};
			const body = JSON.stringify({ test: 'data' });

			const result = service.verifySignature(headers, body, 'test-secret');
			expect(result).toBe(false);
		});
	});

	describe('buildAnalysisPrompt', () => {
		it('should build a complete prompt with PR context', () => {
			const context = {
				title: 'Add new feature',
				author: 'testuser',
				body: 'This adds a new feature',
				base: 'main',
				head: 'feature-branch',
				filesChanged: 3,
				additions: 100,
				deletions: 50,
				diff: 'diff --git a/file.ts...'
			};

			const prompt = service.buildAnalysisPrompt(context);

			expect(prompt).toContain('Add new feature');
			expect(prompt).toContain('testuser');
			expect(prompt).toContain('main');
			expect(prompt).toContain('feature-branch');
			expect(prompt).toContain('3');
			expect(prompt).toContain('100');
			expect(prompt).toContain('50');
		});

		it('should truncate long diffs', () => {
			const longDiff = 'a'.repeat(5000);
			const context = {
				title: 'Test',
				author: 'user',
				body: '',
				base: 'main',
				head: 'test',
				filesChanged: 1,
				additions: 10,
				deletions: 5,
				diff: longDiff
			};

			const prompt = service.buildAnalysisPrompt(context);

			expect(prompt).toContain('(diff truncated)');
			expect(prompt.length).toBeLessThan(longDiff.length + 500);
		});
	});

	describe('fetchPRDiff', () => {
		it('should handle fetch errors gracefully with non-existent repo', async () => {
			// Since we can't easily mock global fetch in compiled code,
			// we'll test the error case which exercises the core logic
			const repository = {
				owner: { login: 'nonexistent' },
				name: 'nonexistent-repo'
			};

			const result = await service.fetchPRDiff(repository, 'main', 'feature');

			// Should return 'Diff unavailable' for non-existent repo
			expect(result).toBe('Diff unavailable');
		});

		it('should handle fetch errors gracefully', async () => {
			mockFetch.and.returnValue(Promise.resolve({
				ok: false,
				status: 404,
				statusText: 'Not Found'
			}));

			const repository = {
				owner: { login: 'testowner' },
				name: 'testrepo'
			};

			const result = await service.fetchPRDiff(repository, 'main', 'feature');

			expect(result).toBe('Diff unavailable');
		});
	});

	describe('postGitHubComment', () => {
		it('should return false for non-existent repo', async () => {
			// Test with non-existent repo to verify error handling
			const result = await service.postGitHubComment('nonexistent', 'repo', 999999, 'Test comment');

			// Should return false for non-existent repo
			expect(result).toBe(false);
		});

		it('should return false when GitHub token is missing', async () => {
			delete process.env.GITHUB_TOKEN;
			const serviceWithoutToken = new WebhookService();

			const result = await serviceWithoutToken.postGitHubComment('owner', 'repo', 1, 'Test');

			expect(result).toBe(false);
			expect(mockFetch).not.toHaveBeenCalled();
		});

		it('should handle API errors', async () => {
			mockFetch.and.returnValue(Promise.resolve({
				ok: false,
				status: 404,
				statusText: 'Not Found',
				text: () => Promise.resolve('{"message":"Not Found"}'),
				headers: new Map()
			}));

			const result = await service.postGitHubComment('owner', 'repo', 1, 'Test comment');

			expect(result).toBe(false);
		});
	});

	describe('callLLM', () => {
		it('should throw error when GROQ_API_KEY is not configured', async () => {
			delete process.env.GROQ_API_KEY;
			const serviceWithoutKey = new WebhookService();

			try {
				await serviceWithoutKey.callLLM('test prompt');
				fail('Should have thrown an error');
			} catch (error: any) {
				expect(error.message).toContain('GROQ_API_KEY not configured');
			}
		});

		it('should handle Groq API errors gracefully', async () => {
			// Create a service with a mock client that throws an error
			const mockClient = {
				chat: {
					completions: {
						create: jasmine.createSpy('create').and.throwError('API Error')
					}
				}
			};
			
			service.client = mockClient as any;

			try {
				await service.callLLM('test prompt');
				fail('Should have thrown an error');
			} catch (error: any) {
				expect(error.message).toContain('API Error');
			}
		});
	});

	describe('formatAnalysisAsMarkdown', () => {
		it('should format analysis as markdown', () => {
			const analysis = {
				context: {
					filesChanged: 5,
					additions: 200,
					deletions: 100,
					base: 'main',
					head: 'feature'
				},
				analysis: '## Summary\nThis PR looks good.'
			};

			const prData = {
				title: 'Add feature',
				author: 'testuser'
			};

			const markdown = service.formatAnalysisAsMarkdown(analysis, prData);

			expect(markdown).toContain('🤖 AI Code Review');
			expect(markdown).toContain('Add feature');
			expect(markdown).toContain('@testuser');
			expect(markdown).toContain('5');
			expect(markdown).toContain('+200');
			expect(markdown).toContain('-100');
			expect(markdown).toContain('main');
			expect(markdown).toContain('feature');
			expect(markdown).toContain('This PR looks good');
			expect(markdown).toContain('Powered by Groq Llama 3.3 70B');
		});
	});

	describe('processPullRequestEvent', () => {
		it('should ignore non-opened PR events', async () => {
			const payload = {
				action: 'closed',
				pull_request: { number: 1, title: 'Test' },
				repository: { owner: { login: 'owner' }, name: 'repo' }
			};

			const result = await service.processPullRequestEvent(payload);

			expect(result.statusCode).toBe(200);
			expect(JSON.parse(result.body).message).toContain('Not a PR opened event');
		});

		it('should process opened PR event successfully', async () => {
			// Mock fetchPRDiff
			spyOn(service, 'fetchPRDiff').and.returnValue(Promise.resolve('diff content'));

			// Mock callLLM
			spyOn(service, 'callLLM').and.returnValue(Promise.resolve('AI analysis result'));

			// Mock postGitHubComment
			spyOn(service, 'postGitHubComment').and.returnValue(Promise.resolve(true));

			const payload = {
				action: 'opened',
				pull_request: {
					number: 1,
					title: 'Add feature',
					user: { login: 'testuser' },
					changed_files: 3,
					additions: 100,
					deletions: 50,
					base: { ref: 'main' },
					head: { ref: 'feature' }
				},
				repository: {
					owner: { login: 'owner' },
					name: 'repo'
				}
			};

			const result = await service.processPullRequestEvent(payload);

			expect(result.statusCode).toBe(200);
			expect(JSON.parse(result.body).message).toContain('comment posted successfully');
			expect(service.postGitHubComment).toHaveBeenCalled();
		});

		it('should handle rate limit exceeded scenario', async () => {
			spyOn(service, 'fetchPRDiff').and.returnValue(Promise.resolve('diff content'));
			spyOn(service, 'callLLM').and.returnValue(Promise.resolve('API quota exceeded for this model'));
			spyOn(service, 'postGitHubComment').and.returnValue(Promise.resolve(true));

			const payload = {
				action: 'opened',
				pull_request: {
					number: 1,
					title: 'Test',
					user: { login: 'user' },
					changed_files: 1,
					additions: 10,
					deletions: 5,
					base: { ref: 'main' },
					head: { ref: 'test' }
				},
				repository: {
					owner: { login: 'owner' },
					name: 'repo'
				}
			};

			const result = await service.processPullRequestEvent(payload);

			expect(result.statusCode).toBe(429);
			expect(JSON.parse(result.body).message).toContain('Rate limit exceeded');
			expect(service.postGitHubComment).toHaveBeenCalledWith(
				'owner',
				'repo',
				1,
				jasmine.stringContaining('Rate Limit Exceeded')
			);
		});

		it('should return analysis when comment posting fails', async () => {
			spyOn(service, 'fetchPRDiff').and.returnValue(Promise.resolve('diff content'));
			spyOn(service, 'callLLM').and.returnValue(Promise.resolve('AI analysis result'));
			spyOn(service, 'postGitHubComment').and.returnValue(Promise.resolve(false));

			const payload = {
				action: 'opened',
				pull_request: {
					number: 1,
					title: 'Test PR',
					user: { login: 'testuser' },
					changed_files: 2,
					additions: 50,
					deletions: 20,
					base: { ref: 'main' },
					head: { ref: 'feature' }
				},
				repository: {
					owner: { login: 'owner' },
					name: 'repo'
				}
			};

			const result = await service.processPullRequestEvent(payload);

			expect(result.statusCode).toBe(200);
			const body = JSON.parse(result.body);
			expect(body.message).toContain('failed to post comment');
			expect(body.analysis.summary).toBe('AI analysis result');
			expect(body.analysis.statistics.filesChanged).toBe(2);
			expect(body.analysis.statistics.additions).toBe(50);
			expect(body.analysis.statistics.deletions).toBe(20);
		});

		it('should handle errors gracefully', async () => {
			spyOn(service, 'fetchPRDiff').and.throwError('Network error');
			spyOn(service, 'postGitHubComment').and.returnValue(Promise.resolve(false));

			const payload = {
				action: 'opened',
				pull_request: {
					number: 1,
					title: 'Test',
					user: { login: 'user' },
					base: { ref: 'main' },
					head: { ref: 'test' }
				},
				repository: {
					owner: { login: 'owner' },
					name: 'repo'
				}
			};

			const result = await service.processPullRequestEvent(payload);

			expect(result.statusCode).toBe(500);
			expect(JSON.parse(result.body).error).toBeDefined();
		});
	});

	describe('handler', () => {
		it('should parse string body from API Gateway', async () => {
			spyOn(service, 'processPullRequestEvent').and.returnValue(Promise.resolve({
				statusCode: 200,
				body: JSON.stringify({ message: 'success' })
			}));

			const event = {
				body: JSON.stringify({
					action: 'opened',
					pull_request: { number: 1 },
					repository: { owner: { login: 'owner' }, name: 'repo' }
				})
			};

			const result = await service.handler(event);

			expect(result.statusCode).toBe(200);
			expect(service.processPullRequestEvent).toHaveBeenCalled();
		});

		it('should handle object body from local testing', async () => {
			spyOn(service, 'processPullRequestEvent').and.returnValue(Promise.resolve({
				statusCode: 200,
				body: JSON.stringify({ message: 'success' })
			}));

			const event = {
				body: {
					action: 'opened',
					pull_request: { number: 1 },
					repository: { owner: { login: 'owner' }, name: 'repo' }
				}
			};

			const result = await service.handler(event);

			expect(result.statusCode).toBe(200);
		});

		it('should handle parsing errors', async () => {
			const event = {
				body: 'invalid json'
			};

			const result = await service.handler(event);

			expect(result.statusCode).toBe(500);
			expect(JSON.parse(result.body).error).toBe('Internal Server Error');
		});
	});
});
