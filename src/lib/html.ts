import DOMPurify from 'dompurify';

/** Mail bodies come from other people. Only simple formatting survives; nothing can load or run. */
export const cleanHtml = (html: string): string =>
  DOMPurify.sanitize(html, {
    ALLOWED_TAGS: ['p', 'br', 'div', 'b', 'strong', 'i', 'em', 'u', 's', 'ul', 'ol', 'li', 'blockquote', 'h3', 'span', 'a'],
    ALLOWED_ATTR: ['href'],
    ALLOWED_URI_REGEXP: /^(https?:|mailto:)/i,
  });

export function htmlToText(html: string): string {
  const spaced = cleanHtml(html).replace(/<(br|\/p|\/div|\/li|\/h3|\/blockquote)[^>]*>/gi, '\n');
  return (new DOMParser().parseFromString(spaced, 'text/html').body.textContent ?? '').replace(/\n{3,}/g, '\n\n').trim();
}
