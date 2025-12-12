import express from 'express';
import swaggerUi from 'swagger-ui-express';
import * as fs from 'fs';
import * as path from 'path';
import { lambdaHandler } from './app';

const app = express();
const port = process.env.PORT ? parseInt(process.env.PORT) : 3000;

app.use(express.json({ type: '*/*' }));

const openApiPath = path.join(process.cwd(), 'openapi.yaml');
if (fs.existsSync(openApiPath)) {
  const yaml = fs.readFileSync(openApiPath, 'utf8');
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(null, { swaggerOptions: { url: '/openapi.yaml' } }));
  app.get('/openapi.yaml', (_req, res) => res.type('yaml').send(yaml));
}

app.post('/github/webhook', async (req, res) => {
  const event = {
    headers: req.headers,
    body: JSON.stringify(req.body),
  };
  try {
    const result = await lambdaHandler(event as any);
    res.status(result.statusCode || 200).send(result.body || 'OK');
  } catch (err) {
    console.error('devServer error', err);
    res.status(500).send('Internal Server Error');
  }
});

app.listen(port, () => {
  console.log(`Dev server running at http://localhost:${port}`);
  if (fs.existsSync(openApiPath)) console.log(`Swagger UI available at http://localhost:${port}/docs`);
});
