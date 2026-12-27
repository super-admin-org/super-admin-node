/**
 * Serves the panel from each framework. The types name only what the panel uses,
 * so that the package needs none of the frameworks.
 */
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';

import type { Admin } from './admin';
import { PanelRequest, PanelResponse, TooLarge } from './http';
import type { RequestInit as PanelRequestInit } from './http';

type Next = (error?: unknown) => unknown;
/** A Node request, with what Express, Connect and body parsers add to it. */
type NodeRequest = IncomingMessage & { baseUrl?: string; body?: unknown; ip?: string; protocol?: string };

async function respond(admin: Admin, build: () => PanelRequestInit | Promise<PanelRequestInit>): Promise<PanelResponse> {
  try {
    return await admin.handle(new PanelRequest({ ...(await build()), maxBody: admin.maxBody }));
  } catch (error) {
    if (error instanceof TooLarge) {
      return PanelResponse.text('The request is too large.', 413);
    }
    throw error;
  }
}

function flat(headers: IncomingHttpHeaders): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, Array.isArray(value) ? value.join(', ') : (value ?? '')]));
}

/** The path below the prefix, or null when the URL isn't there. */
function below(path: string, prefix: string): string | null {
  return path === prefix || path.startsWith(prefix + '/') ? path.slice(prefix.length) : null;
}

const clean = (prefix: string): string => {
  const inner = prefix.replace(/^\/+|\/+$/g, '');
  return inner ? '/' + inner : '';
};

function split(url: string): [path: string, query: string] {
  const at = url.indexOf('?');
  return at < 0 ? [url, ''] : [url.slice(0, at), url.slice(at + 1)];
}

async function bodyOf(request: NodeRequest, maxBody: number): Promise<PanelRequestInit['body']> {
  // A parser that doesn't know the type, such as multipart, may leave an empty body and the stream unread.
  if (request.body !== undefined && request.body !== null && request.readableEnded) {
    return request.body as object;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    // The rest is read and dropped, so that the browser gets the answer.
    if (size <= maxBody) {
      chunks.push(chunk as Buffer);
    }
  }
  if (size > maxBody) {
    throw new TooLarge();
  }
  return Buffer.concat(chunks);
}

async function fromNode(admin: Admin, request: NodeRequest, base: string, path: string, query: string): Promise<PanelRequestInit> {
  return {
    method: request.method ?? 'GET',
    path,
    base,
    query,
    headers: flat(request.headers),
    body: await bodyOf(request, admin.maxBody),
    ip: request.ip ?? request.socket.remoteAddress ?? '',
    secure: request.protocol === 'https' || 'encrypted' in request.socket,
  };
}

function toNode(answer: PanelResponse, request: IncomingMessage, response: ServerResponse): void {
  response.statusCode = answer.status;
  for (const [name, value] of answer.headers) {
    if (name === 'Set-Cookie') {
      response.appendHeader(name, value);
    } else {
      response.setHeader(name, value);
    }
  }
  response.setHeader('Content-Length', answer.body.length);
  response.end(request.method === 'HEAD' ? undefined : answer.body);
}

export function expressHandler(admin: Admin) {
  return async (request: NodeRequest, response: ServerResponse, next: Next): Promise<void> => {
    try {
      const [path, query] = split(request.url ?? '/');
      toNode(await respond(admin, () => fromNode(admin, request, request.baseUrl ?? '', path, query)), request, response);
    } catch (error) {
      next(error);
    }
  };
}

export function nodeHandler(admin: Admin, prefix: string) {
  const base = clean(prefix);
  return async (request: IncomingMessage, response: ServerResponse, next?: Next): Promise<void> => {
    const [whole, query] = split(request.url ?? '/');
    const path = below(whole, base);
    if (path === null) {
      if (next) {
        next();
      } else {
        toNode(PanelResponse.text('Not found', 404), request, response);
      }
      return;
    }
    try {
      toNode(await respond(admin, () => fromNode(admin, request, base, path, query)), request, response);
    } catch (error) {
      if (next) {
        next(error);
        return;
      }
      console.error(error);
      toNode(PanelResponse.text('Something went wrong.', 500), request, response);
    }
  };
}

interface KoaContext {
  req: IncomingMessage;
  request: { body?: unknown };
  url: string;
  ip: string;
  secure: boolean;
  status: number;
  body: unknown;
  set(name: string, value: string | string[]): void;
  append(name: string, value: string | string[]): void;
}

export function koaMiddleware(admin: Admin, prefix: string) {
  const base = clean(prefix);
  return async (ctx: KoaContext, next: () => Promise<unknown>): Promise<void> => {
    const [whole, query] = split(ctx.url);
    const path = below(whole, base);
    if (path === null) {
      await next();
      return;
    }
    const answer = await respond(admin, async () => ({
      ...(await fromNode(admin, Object.assign(ctx.req, { body: ctx.request.body }), base, path, query)),
      ip: ctx.ip,
      secure: ctx.secure,
    }));
    ctx.status = answer.status;
    ctx.body = answer.body;
    for (const [name, value] of answer.headers) {
      if (name === 'Set-Cookie') {
        ctx.append(name, value);
      } else {
        ctx.set(name, value);
      }
    }
  };
}

interface FastifyRequestLike {
  raw: IncomingMessage;
  url: string;
  ip: string;
  protocol: string;
  body?: unknown;
}
interface FastifyReplyLike {
  code(status: number): FastifyReplyLike;
  header(name: string, value: string): FastifyReplyLike;
  send(body: Buffer): FastifyReplyLike;
}
interface FastifyLike {
  prefix: string;
  removeAllContentTypeParsers(): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  addContentTypeParser(type: string, options: object, parse: (request: any, body: any, done: any) => void): unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  route(options: { method: string[]; url: string; handler: (request: any, reply: any) => Promise<unknown> }): unknown;
}

export function fastifyPlugin(admin: Admin) {
  // Fastify keeps the parser and the routes inside this plugin.
  return async (app: FastifyLike): Promise<void> => {
    const base = clean(app.prefix);
    app.removeAllContentTypeParsers();
    app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: admin.maxBody }, (_request, body: Buffer, done: (error: null, body: Buffer) => void) =>
      done(null, body),
    );
    const handler = async (request: FastifyRequestLike, reply: FastifyReplyLike): Promise<FastifyReplyLike> => {
      const [whole, query] = split(request.url);
      const answer = await respond(admin, () => ({
        method: request.raw.method ?? 'GET',
        path: below(whole, base) ?? '/',
        base,
        query,
        headers: flat(request.raw.headers),
        body: request.body as Buffer | undefined,
        ip: request.ip,
        secure: request.protocol === 'https',
      }));
      void reply.code(answer.status);
      for (const [name, value] of answer.headers) {
        void reply.header(name, value);
      }
      return reply.send(answer.body);
    };
    for (const url of base ? ['', '/*'] : ['/*']) {
      app.route({ method: ['GET', 'POST', 'PUT'], url, handler });
    }
  };
}

export function fetchHandler(admin: Admin, prefix: string) {
  const base = clean(prefix);
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const path = below(url.pathname, base);
    const answer =
      path === null
        ? PanelResponse.text('Not found', 404)
        : await respond(admin, async () => {
            if (Number(request.headers.get('content-length') ?? 0) > admin.maxBody) {
              throw new TooLarge();
            }
            return {
              method: request.method,
              path,
              base,
              query: url.search.slice(1),
              headers: Object.fromEntries(request.headers),
              body: Buffer.from(await request.arrayBuffer()),
              secure: url.protocol === 'https:',
            };
          });
    const body = request.method === 'HEAD' || answer.status === 303 ? null : new Uint8Array(answer.body);
    return new Response(body, { status: answer.status, headers: answer.headers });
  };
}
