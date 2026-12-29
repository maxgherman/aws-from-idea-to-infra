import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { health } from './routes/health';
import { slots } from './routes/slots';

export function handleRequest(req: IncomingMessage, res: ServerResponse): void {
  const method = req.method ?? 'GET';
  let pathname = '/';
  try {
    pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
  } catch {
    const body = JSON.stringify({ error: 'Bad request' });
    res.writeHead(400, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
    return;
  }

  if (method === 'GET' && pathname === '/health') {
    return health(req, res);
  }

  if (method === 'GET' && pathname === '/slots') {
    return slots(req, res);
  }

  const body = JSON.stringify({ error: 'Not found' });
  res.writeHead(404, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

if (require.main === module) {
  const rawPort = process.env.PORT ?? '3000';
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT: ${rawPort}`);
  }

  const server = createServer(handleRequest);
  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(JSON.stringify({ level: 'info', event: 'shutdown_started', signal, pid: process.pid }));
    server.close(() => {
      console.log(JSON.stringify({ level: 'info', event: 'shutdown_complete', signal, pid: process.pid }));
      process.exit(0);
    });
    server.closeIdleConnections();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  server.listen(port, () => {
    console.log(JSON.stringify({ level: 'info', event: 'listening', port, pid: process.pid }));
  });
}
