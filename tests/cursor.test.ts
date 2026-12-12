import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ColaCloud, ValidationError } from '../src/index.js';

const client = new ColaCloud({ apiKey: 'test-key' });
const fetchMock = vi.fn();
const token = 'opaque+/=';
const page = (id: string, next: string | null) => Response.json({
  data: [{ permit_number: id, domestic_or_imported: 'domestic', application_status: 'expired' }],
  pagination: { mode: 'cursor', per_page: 1, has_more: next !== null, next_cursor: next },
  defaults_applied: { date_range: false, date_from: null },
  search_mode: 'ttb_id',
}, { headers: {
  'X-List-Records-Limit': '10000',
  'X-List-Records-Remaining': '9999',
  'X-Quota-Reset': '1798761600',
} });
function urls() {
  return fetchMock.mock.calls.map(([url]) => new URL(url).searchParams);
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe.each(['colas', 'permittees'] as const)('%s cursor pagination', (name) => {
  it('uses the initial empty cursor and opaque continuation without a page number', async () => {
    fetchMock.mockResolvedValueOnce(page('A', token)).mockResolvedValueOnce(page('B', null));
    const items = [];
    for await (const item of client[name].iterate({ q: 'test', cursor: '', perPage: 1 })) {
      items.push(item.permit_number);
    }
    expect(items).toEqual(['A', 'B']);
    expect(urls().map(p => p.get('cursor'))).toEqual(['', token]);
    for (const p of urls()) {
      expect(p.get('q')).toBe('test');
      expect(p.get('per_page')).toBe('1');
      expect(p.has('page')).toBe(false);
    }
  });

  it('resumes and bounds reads independently for each iterator', async () => {
    fetchMock.mockResolvedValueOnce(page('B', 'next')).mockResolvedValueOnce(page('B', 'next'));
    const rows = client[name].iterate({ cursor: token, maxPages: 1 });
    for (let i = 0; i < 2; i++) {
      const items = [];
      for await (const item of rows) items.push(item.permit_number);
      expect(items).toEqual(['B']);
    }
    expect(urls().map(p => p.get('cursor'))).toEqual([token, token]);
    expect(urls().every(p => !p.has('max_pages'))).toBe(true);
  });

  it.each([{ page: 101 }, { page: 2, cursor: '' }, { cursor: ' ' }])(
    'rejects invalid pagination locally %o', async params => {
      await expect(client[name].list(params)).rejects.toThrow(ValidationError);
      await expect(client[name].listWithQuota(params)).rejects.toThrow(ValidationError);
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it.each(['', token])('stops on invalid continuation %s', async next => {
    fetchMock.mockResolvedValueOnce(page('B', next));
    const run = async () => {
      for await (const _item of client[name].iterate({ cursor: token })) {
        // Exhaust the iterator to test the next request.
      }
    };
    await expect(run()).rejects.toThrow(/cursor/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps numbered pagination by default and applies the local budget', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({
      data: [{ permit_number: 'A' }, { permit_number: 'B' }],
      pagination: { page: 1, per_page: 2, total: null, pages: null, has_more: true },
    }));
    const items = [];
    for await (const row of client[name].iterate({ maxPages: 1, perPage: 2 })) {
      items.push(row.permit_number);
    }
    expect(items).toEqual(['A', 'B']);
    expect(Object.fromEntries(urls()[0]!)).toEqual({ page: '1', per_page: '2' });
  });

  it('rejects an invalid budget before starting a search', () => {
    expect(() => client[name].iterate({ maxPages: 0 })).toThrow(ValidationError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not repeat a metered search if a server drops cursor mode', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({
      data: [{ permit_number: 'A' }],
      pagination: { mode: 'offset', page: 1, per_page: 1, has_more: true },
    }));
    const it = client[name].iterate({ cursor: '' })[Symbol.asyncIterator]();
    await expect(it.next()).rejects.toThrow(/cursor/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

it('preserves the response metadata on a manual page with quota', async () => {
  fetchMock.mockResolvedValueOnce(page('A', token));
  const { data, quota } = await client.colas.listWithQuota({ q: '21066001000144', cursor: '', page: 1 });
  expect(data.search_mode).toBe('ttb_id');
  expect(data.defaults_applied?.date_range).toBe(false);
  expect(data.pagination.page).toBeUndefined();
  expect(data.pagination.next_cursor).toBe(token);
  expect(data.data[0]?.domestic_or_imported).toBe('domestic');
  expect(data.data[0]?.application_status).toBe('expired');
  expect(quota?.remaining).toEqual(9999);
  expect(urls()[0]?.has('page')).toBe(false);
});
