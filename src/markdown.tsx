// Tiny inline-only markdown renderer. We render:
//   - https?:// URLs as anchors
//   - **bold**, *italic*, `code`
// Everything else is plain text, so an unrecognised sequence falls
// through unchanged. We never render HTML — input is treated as
// plain text and decorated structurally, so there's no XSS risk.
//
// Block-level markdown (lists, code fences, blockquotes) is out of
// scope for this v0; Matrix messages that need rich layout will get
// formatted_body HTML support in a later iteration.

import React from 'react';
import DOMPurify from 'dompurify';
import { URL_RE, INLINE_RE, markdownToHtml } from './markdownHtml';

export { markdownToHtml };

// Sanitize Matrix formatted_body HTML. We allow the inline subset most
// clients send (bold/italic/code/links/lists/blockquotes/headings/pre);
// strip scripts, styles, iframes, event handlers. Links open in a new tab.
export function renderFormattedHtml(
  html: string,
  opts?: { mxcToHttp?: (mxc: string) => string | null },
): React.ReactNode {
  // Resolve Matrix custom-emoji <img src="mxc://…"> to https BEFORE sanitising.
  // DOMPurify strips the mxc: scheme (it's not in its allowed URI list), so if
  // we sanitised first the emoji would lose their src and get dropped entirely.
  // Parse into an inert <template> (no script execution / no network), rewrite
  // mxc → https, drop any remote http(s) image (tracking-pixel / privacy guard;
  // the spec only sanctions mxc), then sanitise the https result.
  const pre = document.createElement('template');
  pre.innerHTML = html;
  pre.content.querySelectorAll('img').forEach((img) => {
    const src = img.getAttribute('src') ?? '';
    const url = src.startsWith('mxc://') ? opts?.mxcToHttp?.(src) : null;
    if (url) {
      img.setAttribute('src', url);
      img.removeAttribute('width');
      img.removeAttribute('height');
    } else {
      img.remove();
    }
  });

  const clean = DOMPurify.sanitize(pre.innerHTML, {
    ALLOWED_TAGS: ['a', 'b', 'strong', 'em', 'i', 'u', 'code', 'pre', 'br', 'p', 'span', 'blockquote',
      'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'del', 's', 'sub', 'sup',
      'mx-reply', 'div', 'img'],
    // data-mx-spoiler is explicitly allowed (ALLOW_DATA_ATTR stays false for
    // everything else) so spoiler markup survives and we can hide it below —
    // otherwise the attribute was stripped and spoiler text showed in the clear.
    // No 'name'/'id' (DOM-clobbering surface) and no 'target'/'rel' — both are
    // forced to _blank/noopener in the post-pass below regardless of input.
    ALLOWED_ATTR: ['href', 'title', 'src', 'alt', 'width', 'height', 'data-mx-spoiler'],
    ALLOW_DATA_ATTR: false,
  });
  // Force target=_blank rel=noopener on all anchors. DOMPurify's hooks
  // are global so we patch after sanitize using a tiny DOM pass.
  const tpl = document.createElement('template');
  tpl.innerHTML = clean;
  tpl.content.querySelectorAll('a').forEach((a) => {
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener noreferrer');
    // Defence in depth on top of DOMPurify's URI check: only web/mail/phone/
    // Matrix links and in-page fragments keep their href. Anything else
    // (javascript:, data:, vbscript:, file:, …) becomes inert text.
    const href = a.getAttribute('href') ?? '';
    if (href && !/^(?:https?:|mailto:|tel:|matrix:|#)/i.test(href.trim())) {
      a.removeAttribute('href');
    }
    // Style matrix.to user/room mention links as pills so mentions stand out.
    if (/matrix\.to\/#\/[@!#]/.test(href)) a.classList.add('mention-pill');
  });
  // Spoilers: hide the content until clicked or activated via keyboard. The marker
  // survived sanitise via ALLOWED_ATTR; click/keyboard reveal is wired on the wrapper below.
  tpl.content.querySelectorAll('[data-mx-spoiler]').forEach((el) => {
    el.classList.add('spoiler');
    el.setAttribute('tabindex', '0');
    el.setAttribute('role', 'button');
    el.setAttribute('aria-label', 'Reveal spoiler');
    el.setAttribute('aria-expanded', 'false');
  });
  // Every surviving <img> is now a resolved custom emoji (remote images were
  // dropped pre-sanitise) — style it inline and lazy-load. The class is added
  // here, after sanitise, because `class` isn't in ALLOWED_ATTR.
  tpl.content.querySelectorAll('img').forEach((img) => {
    // Surviving imgs should all be mxc→https rewrites from the pre-pass; drop
    // anything else that slipped through (data:/http: tracking or payloads).
    if (!/^https:\/\//i.test(img.getAttribute('src') ?? '')) { img.remove(); return; }
    img.classList.add('inline-emoji');
    img.setAttribute('loading', 'lazy');
    img.setAttribute('referrerpolicy', 'no-referrer');
  });
  const revealSpoiler = (target: EventTarget | null, e: React.SyntheticEvent) => {
    const sp = (target as HTMLElement | null)?.closest?.('.spoiler');
    if (sp && !sp.classList.contains('revealed')) {
      e.preventDefault();
      sp.classList.add('revealed');
      sp.setAttribute('aria-expanded', 'true');
    }
  };
  return (
    <span
      className="formatted-body"
      onClick={(e) => revealSpoiler(e.target, e)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') revealSpoiler(e.target, e);
      }}
      dangerouslySetInnerHTML={{ __html: tpl.innerHTML }}
    />
  );
}

// (markdownToHtml, URL_RE, INLINE_RE are imported from ./markdownHtml)

export function renderInline(text: string): React.ReactNode {
  const parts: React.ReactNode[] = [];
  let key = 0;
  // First pass: split out URLs (so we don't try to inline-mark them).
  let lastUrlEnd = 0;
  const urlMatches = [...text.matchAll(URL_RE)];
  for (const m of urlMatches) {
    if (m.index === undefined) continue;
    if (m.index > lastUrlEnd) {
      parts.push(...renderInlineMarks(text.slice(lastUrlEnd, m.index), key));
      key += 1;
    }
    parts.push(
      <a key={`u${key++}`} href={m[1]} target="_blank" rel="noopener noreferrer">{m[1]}</a>,
    );
    lastUrlEnd = m.index + m[0].length;
  }
  if (lastUrlEnd < text.length) {
    parts.push(...renderInlineMarks(text.slice(lastUrlEnd), key));
  }
  return parts;
}

function renderInlineMarks(text: string, baseKey: number): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let last = 0;
  let key = baseKey;
  const matches = [...text.matchAll(INLINE_RE)];
  for (const m of matches) {
    if (m.index === undefined) continue;
    if (m.index > last) out.push(<React.Fragment key={`t${key++}`}>{text.slice(last, m.index)}</React.Fragment>);
    const tok = m[1];
    if (tok.startsWith('**')) {
      out.push(<strong key={`b${key++}`}>{tok.slice(2, -2)}</strong>);
    } else if (tok.startsWith('*')) {
      out.push(<em key={`i${key++}`}>{tok.slice(1, -1)}</em>);
    } else {
      out.push(<code key={`c${key++}`}>{tok.slice(1, -1)}</code>);
    }
    last = m.index + tok.length;
  }
  if (last < text.length) out.push(<React.Fragment key={`t${key++}`}>{text.slice(last)}</React.Fragment>);
  return out;
}
