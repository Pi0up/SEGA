import { describe, it, expect } from 'vitest';
import { normalizeUrl, isValidCrawlTarget, extractUrlsFromAttributes } from '../src/crawler/link-extractor';

describe('Link Extractor & URL Normalization', () => {
  it('normalizes URLs by removing hashes and tracking parameters', () => {
    const raw = 'https://example.com/products/?utm_source=newsletter&utm_medium=email#section';
    const normalized = normalizeUrl(raw);
    expect(normalized).toBe('https://example.com/products');
  });

  it('handles relative URLs correctly with base URL', () => {
    const relative = '/contact';
    const normalized = normalizeUrl(relative, 'https://example.com/home');
    expect(normalized).toBe('https://example.com/contact');
  });

  it('infers protocol when missing for localhost and standard hosts', () => {
    expect(normalizeUrl('localhost:3000')).toBe('http://localhost:3000/');
    expect(normalizeUrl('localhost:8080/dashboard/')).toBe('http://localhost:8080/dashboard');
    expect(normalizeUrl('127.0.0.1:4000/api')).toBe('http://127.0.0.1:4000/api');
    expect(normalizeUrl('example.com')).toBe('https://example.com/');
    expect(normalizeUrl('my-app.org/about/')).toBe('https://my-app.org/about');
    expect(normalizeUrl('')).toBeNull();
  });

  it('rejects unsupported protocols (javascript:, mailto:, tel:)', () => {
    expect(normalizeUrl('javascript:alert(1)')).toBeNull();
    expect(normalizeUrl('mailto:contact@example.com')).toBeNull();
    expect(normalizeUrl('tel:+33123456789')).toBeNull();
  });

  it('enforces same-origin policy when required', () => {
    const startOrigin = 'https://example.com';
    expect(isValidCrawlTarget('https://example.com/about', startOrigin, { sameOrigin: true })).toBe(true);
    expect(isValidCrawlTarget('https://other.com/about', startOrigin, { sameOrigin: true })).toBe(false);
    expect(isValidCrawlTarget('https://other.com/about', startOrigin, { sameOrigin: false })).toBe(true);
  });

  it('filters out binary and media extensions', () => {
    const origin = 'https://example.com';
    expect(isValidCrawlTarget('https://example.com/brochure.pdf', origin)).toBe(false);
    expect(isValidCrawlTarget('https://example.com/archive.zip', origin)).toBe(false);
    expect(isValidCrawlTarget('https://example.com/logo.png', origin)).toBe(false);
    expect(isValidCrawlTarget('https://example.com/video.mp4', origin)).toBe(false);
    expect(isValidCrawlTarget('https://example.com/page.html', origin)).toBe(true);
  });

  it('respects disallowed patterns regex', () => {
    const origin = 'https://example.com';
    expect(
      isValidCrawlTarget('https://example.com/admin/settings', origin, {
        disallowedPatterns: ['/admin/.*']
      })
    ).toBe(false);
  });

  it('extracts URLs from interactive button and clickable attributes (data-href, routerLink, formaction)', () => {
    const attrs = {
      'data-href': '/pricing',
      routerlink: '/dashboard',
      formaction: '/checkout',
      'data-ignore': 'something-else'
    };
    const extracted = extractUrlsFromAttributes(attrs);
    expect(extracted).toContain('/pricing');
    expect(extracted).toContain('/dashboard');
    expect(extracted).toContain('/checkout');
    expect(extracted).not.toContain('something-else');
  });

  it('extracts destination URLs from onclick navigation scripts', () => {
    const attrs1 = {
      onclick: "location.href = '/features'"
    };
    expect(extractUrlsFromAttributes(attrs1)).toContain('/features');

    const attrs2 = {
      onclick: "window.location='/faq'; router.push('/help')"
    };
    const extracted2 = extractUrlsFromAttributes(attrs2);
    expect(extracted2).toContain('/faq');
    expect(extracted2).toContain('/help');

    const attrs3 = {
      onclick: "navigate('/contact')"
    };
    expect(extractUrlsFromAttributes(attrs3)).toContain('/contact');
  });
});
