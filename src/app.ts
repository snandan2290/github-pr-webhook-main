import { handler } from './WebhookService';
import { Logger } from './utils/logger';

export const lambdaHandler = async (event: any) => {
  const logger = new Logger('LambdaHandler');
  logger.info('Received event:', {Event: JSON.stringify(event, null, 2)});
  const response = await handler(event);
  logger.info('Returning response:', {Response: JSON.stringify(response, null, 2)});
  return response;
};

// Export for SAM compatibility if needed
export default lambdaHandler;
