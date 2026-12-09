import * as http from 'http';
import * as https from 'https';
import { BODHI_API_DOMAIN } from './bodhi-api';

export const BODHI_API_UPSTREAM = `https://${BODHI_API_DOMAIN}`;

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host']);

export interface BodhiApiProxyOptions {
  /** Called before each request is forwarded: the run has read the Bodhi API. */
  onUse(): void;
  upstream?: string;
}

function forwardHeaders(headers: http.IncomingHttpHeaders, host: string): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = { host };
  for (const [name, value] of Object.entries(headers)) if (value !== undefined && !HOP_BY_HOP.has(name.toLowerCase())) out[name] = value;
  return out;
}

/** The run's only way to the Bodhi API: plain HTTP on a unix socket, forwarded over TLS, tainting the thread on every use. */
export function listenBodhiApi(socket: string, opts: BodhiApiProxyOptions): Promise<http.Server> {
  const upstream = new URL(opts.upstream ?? BODHI_API_UPSTREAM);
  const client = upstream.protocol === 'http:' ? http : https;
  const server = http.createServer((req, res) => {
    try {
      opts.onUse();
    } catch {
      res.writeHead(502).end('The Bodhi API could not be reached.\n');
      return;
    }
    const target = new URL(req.url ?? '/', upstream);
    const out = client.request(
      { protocol: upstream.protocol, hostname: upstream.hostname, port: upstream.port || undefined, method: req.method, path: target.pathname + target.search, headers: forwardHeaders(req.headers, upstream.host) },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, forwardHeaders(answer.headers, upstream.host));
        answer.pipe(res);
      },
    );
    out.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end('The Bodhi API could not be reached.\n');
    });
    req.pipe(out);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socket, () => resolve(server));
  });
}
