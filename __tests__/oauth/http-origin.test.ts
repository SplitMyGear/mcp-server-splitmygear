/**
 * isSameOriginPost: the same-origin gate on the hosted sign-in form.
 * `Origin: null` is what a browser sends for its own form POST under a
 * `no-referrer` policy; it passes only when the browser also says the request
 * is same-origin (Sec-Fetch-Site cannot be set by page script).
 */
import { NextRequest } from 'next/server';
import { isSameOriginPost } from '../../src/lib/oauth/http';

const URL_ = 'https://mcp.test/oauth/authorize';
const post = (headers: Record<string, string>) => new Request(URL_, { method: 'POST', headers });

describe('isSameOriginPost', () => {
  it('accepts the real origin', () => {
    expect(isSameOriginPost(post({ origin: 'https://mcp.test', 'sec-fetch-site': 'same-origin' }))).toBe(true);
    expect(isSameOriginPost(post({ origin: 'https://MCP.test' }))).toBe(true);
  });

  it('refuses a request that says nothing about where it came from', () => {
    expect(isSameOriginPost(post({}))).toBe(false);
    expect(isSameOriginPost(post({ 'sec-fetch-site': 'none' }))).toBe(false);
  });

  it('without Origin, accepts only a browser that vouches same-origin or a Referer on this origin', () => {
    expect(isSameOriginPost(post({ 'sec-fetch-site': 'same-origin' }))).toBe(true);
    expect(isSameOriginPost(post({ referer: 'https://mcp.test/oauth/authorize?client_id=x' }))).toBe(true);
    expect(isSameOriginPost(post({ referer: 'https://attacker.example/https://mcp.test/' }))).toBe(false);
    expect(isSameOriginPost(post({ referer: 'https://mcp.test.attacker.example/' }))).toBe(false);
    expect(isSameOriginPost(post({ referer: 'not a url' }))).toBe(false);
    expect(isSameOriginPost(post({ referer: 'https://mcp.test/', 'sec-fetch-site': 'cross-site' }))).toBe(false);
  });

  it('never lets a Referer outvote a foreign or opaque Origin', () => {
    expect(isSameOriginPost(post({ origin: 'https://attacker.example', referer: 'https://mcp.test/' }))).toBe(false);
    expect(isSameOriginPost(post({ origin: 'null', referer: 'https://mcp.test/' }))).toBe(false);
  });

  it('accepts Origin: null only when the browser vouches same-origin', () => {
    expect(isSameOriginPost(post({ origin: 'null', 'sec-fetch-site': 'same-origin' }))).toBe(true);
    expect(isSameOriginPost(post({ origin: 'null' }))).toBe(false); // no browser assertion
    expect(isSameOriginPost(post({ origin: 'null', 'sec-fetch-site': 'none' }))).toBe(false);
    expect(isSameOriginPost(post({ origin: 'null', 'sec-fetch-site': 'same-site' }))).toBe(false);
    expect(isSameOriginPost(post({ origin: 'null', 'sec-fetch-site': 'cross-site' }))).toBe(false); // sandboxed frame, data: URL
  });

  it('refuses other origins whatever Sec-Fetch-Site claims', () => {
    expect(isSameOriginPost(post({ origin: 'https://attacker.example', 'sec-fetch-site': 'same-origin' }))).toBe(false);
    expect(isSameOriginPost(post({ origin: 'https://attacker.example' }))).toBe(false);
    expect(isSameOriginPost(post({ 'sec-fetch-site': 'cross-site' }))).toBe(false);
    expect(isSameOriginPost(post({ origin: 'https://mcp.test.attacker.example', 'sec-fetch-site': 'same-origin' }))).toBe(false);
  });

  it('compares against the address the browser used, not the one NextRequest rewrites to "localhost"', () => {
    const local = (origin: string) => new NextRequest('http://127.0.0.1:3000/oauth/authorize', { method: 'POST', headers: { origin, 'sec-fetch-site': 'same-origin' } });
    expect(isSameOriginPost(local('http://127.0.0.1:3000'))).toBe(true);
    expect(isSameOriginPost(local('http://localhost:3000'))).toBe(false);
  });
});
