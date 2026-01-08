import { GitHubAdapter } from './adapters/GitHubAdapter';
import { BitbucketAdapter } from './adapters/BitbucketAdapter';
import { ScmAdapter } from './ScmAdapter';
import { Logger } from '../utils/logger';

export class ScmFactory {
  static create(provider: string): ScmAdapter {
    const logger = new Logger('ScmFactory');
    switch (provider) {
      case 'github':
        logger.info('Creating GitHubAdapter instance');
        return new GitHubAdapter(process.env.GITHUB_TOKEN!);

      case 'bitbucket':
        logger.info('Creating BitbucketAdapter instance');
        return new BitbucketAdapter();

      default:
        logger.error(`Unsupported SCM provider: ${provider}`);
        throw new Error(`Unsupported SCM provider: ${provider}`);
    }
  }
}
