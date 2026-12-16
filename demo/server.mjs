import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import { WebSocketServer } from 'ws';
import { createApi, prefix } from './api.mjs';

const host = '127.0.0.1';
const sessions = new Map();
const sockets = new WebSocketServer({ noServer: true, maxPayload: 4_000_000 });

function demoServer(server) {
  const local = request => {
    const origin = host + ':' + request.socket.localPort;
    return request.headers.host === origin && (!request.headers.origin || request.headers.origin === 'http://' + origin);
  };
  server.httpServer.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url, 'http://' + host);
    const match = url.pathname.match(prefix);
    if (url.pathname === '/fizon/') return; // Local Vite HMR.
    const api = match && sessions.get(match[1])?.api;
    if (!local(request) || !api) return socket.destroy();
    sockets.handleUpgrade(request, socket, head, ws => api.socket(ws, match[2], url.searchParams));
  });
  server.middlewares.use(async (request, response, next) => {
    if (!local(request)) return response.writeHead(403).end();
    const url = new URL(request.url, 'http://' + host);
    const match = url.pathname.match(prefix);
    if (!match) {
      if (!url.pathname.startsWith('/fizon/')) return response.writeHead(404).end();
      if (url.pathname === '/fizon/') request.url = '/fizon/demo/index.html';
      response.setHeader('Permissions-Policy','camera=(), microphone=()');
      response.setHeader('Content-Security-Policy', [
        "default-src 'self'", "script-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:", "media-src 'self' blob:",
        "connect-src 'self' ws://" + host + ':' + request.socket.localPort,
      ].join('; '));
      return next();
    }
    const [, id, path] = match;
    if (!sessions.has(id) && path === '/demo' && request.method === 'GET') {
      for (const [key, session] of sessions) {
        if (!session.api.hasSockets() && Date.now() - session.used > 3_600_000) sessions.delete(key);
      }
      sessions.set(id, {api:createApi()});
    }
    const session = sessions.get(id);
    if (!session) return response.writeHead(404).end();
    session.used = Date.now();
    try {
      await session.api.handle(request, response, path, url.searchParams);
    } catch {
      response.writeHead(400, {'Content-Type':'application/json'}).end(JSON.stringify({message:'Неверный запрос демо.'}));
    }
  });
}

// No project .env files, process VITE_* values or production authentication in this entry point.
const server = await createServer({
  configFile:false, envDir:false, envPrefix:[], base:'/fizon/', appType:'mpa',
  plugins:[react(), { name:'local-lecture', configureServer:demoServer }],
  server:{host,port:Number(process.env.DEMO_PORT || 5180),cors:false},
  optimizeDeps:{entries:['demo/index.html']},
  resolve:{alias:[{
    find:/^(?:\.\/|\.\.\/services\/)authToken(?:\.ts)?$/,
    replacement:fileURLToPath(new URL('./token.mjs',import.meta.url)),
  }]},
  define:{
    'import.meta.env.VITE_API_BASE':'globalThis.demoOrigins.api',
    'import.meta.env.VITE_FRAME_API_BASE':'globalThis.demoOrigins.tracking',
    'import.meta.env.VITE_WS_BASE':'globalThis.demoOrigins.frames',
    'import.meta.env.VITE_WS_EVENTS':'globalThis.demoOrigins.events',
  },
});
await server.listen();
server.printUrls();
console.log('Демо · вымышленные данные. Остановка: Ctrl+C или kill -TERM '+process.pid);
