import { handler } from './WebhookService';

export const lambdaHandler = async (event: any) => {
  console.log('Received event:', JSON.stringify(event, null, 2));
  
  const response = await handler(event);
  
  console.log('Returning response:', JSON.stringify(response, null, 2));
  
  return response;
};

// Export for SAM compatibility if needed
export default lambdaHandler;
