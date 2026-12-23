/**
 * Redirects are tested against real servers because fetch decides what to resend.
 */

import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ColaCloud } from '../src/client.js';
import { NetworkError } from '../src/errors.js';

const servers: Server[] = [];

async function listen(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(
    servers.splice(0).map(server => new Promise(resolve => server.close(resolve)))
  );
});

describe('redirects', () => {
  it.each([301, 302, 303, 307, 308])(
    'does not send the API key to the target of a %i redirect',
    async status => {
      const received: unknown[] = [];
      const other = await listen((request, response) => {
        received.push(request.headers['x-api-key']);
        response.setHeader('Content-Type', 'application/json');
        response.end('{"data": {}}');
      });
      const api = await listen((_request, response) => {
        response.writeHead(status, { Location: other }).end();
      });
      const client = new ColaCloud({ apiKey: 'test-key', baseUrl: api });

      const error = await client.colas.get('123').catch((e: unknown) => e);

      expect(error).toBeInstanceOf(NetworkError);
      expect((error as Error).message).toContain('Refused to follow a redirect');
      expect(received).toEqual([]);
    }
  );

  it('reports the opaque response browsers return for a redirect', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 0,
        type: 'opaqueredirect',
        headers: new Headers(),
      })
    );
    const client = new ColaCloud({ apiKey: 'test-key' });

    await expect(client.colas.get('123')).rejects.toThrow('Refused to follow a redirect');
  });
});
