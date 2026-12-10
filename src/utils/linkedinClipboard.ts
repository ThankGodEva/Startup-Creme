import { Post, PostContent, PostContentNode } from '../types';
import { getPostUrl, normalizeImageUrl } from '../lib/router';

export type LinkedInCopyResult = {
  status: 'copied-both' | 'copied-text';
  text: string;
};

const CANONICAL_ORIGIN = 'https://www.startupcreme.com';
const MAX_BODY_CHARS = 550;
const MAX_HASHTAGS = 5;

function stripMarkdownFormatting(input: string): string {
  return input
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '') // images
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // links
    .replace(/^#{1,6}\s+/gm, '') // headings
    .replace(/^>\s?/gm, '') // blockquotes
    .replace(/[`*_~]/g, '') // inline emphasis / code
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

function stripHtmlTags(html: string): string {
  if (typeof document !== 'undefined') {
    const tmp = document.createElement('div');
    tmp.innerHTML = html;
    return (tmp.textContent || tmp.innerText || '').trim();
  }
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function extractNodeText(node?: PostContentNode): string {
  if (!node) return '';
  if (typeof node.text === 'string') return node.text;
  if (!Array.isArray(node.content)) return '';
  return node.content.map(extractNodeText).join('');
}

function extractFirstTwoParagraphs(content: Post['content']): string {
  if (!content) return '';

  if (typeof content === 'string') {
    const trimmed = content.trim();
    if (!trimmed) return '';

    if (trimmed.startsWith('<')) {
      const pMatches = Array.from(trimmed.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi))
        .map((m) => stripHtmlTags(m[1]))
        .filter(Boolean)
        .slice(0, 2);

      if (pMatches.length > 0) {
        return pMatches.join('\n\n');
      }
      return stripHtmlTags(trimmed);
    }

    const paragraphs = trimmed
      .split(/\n\s*\n/)
      .map((block) => block.trim())
      .filter((block) => {
        if (!block) return false;
        // Skip markdown headings, horizontal rules, tables, and image lines
        if (/^#{1,6}\s+/.test(block)) return false;
        if (/^(\|.*\|)$/.test(block)) return false;
        if (/^!\[.*\]\(.*\)$/.test(block)) return false;
        if (/^[-*_]{3,}$/.test(block)) return false;
        return true;
      })
      .map(stripMarkdownFormatting)
      .filter(Boolean)
      .slice(0, 2);

    if (paragraphs.length > 0) {
      return paragraphs.join('\n\n');
    }

    return stripMarkdownFormatting(trimmed);
  }

  // Tiptap JSON content
  const doc = content as PostContent;
  const paragraphs = (doc.content || [])
    .filter((node) => node.type === 'paragraph')
    .map((node) => extractNodeText(node).trim())
    .filter(Boolean)
    .slice(0, 2);

  return paragraphs.join('\n\n');
}

function truncateAtWordBoundary(text: string, maxChars: number): string {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean;
  const sliced = clean.slice(0, maxChars - 1);
  const lastSpace = sliced.lastIndexOf(' ');
  const cutoff = lastSpace > maxChars * 0.6 ? lastSpace : sliced.length;
  return `${sliced.slice(0, cutoff).trimEnd()}…`;
}

export function buildCanonicalArticleUrl(post: Post): string {
  const pathUrl = getPostUrl(post);
  if (post.canonical_url && post.canonical_url.trim()) {
    const raw = post.canonical_url.trim();
    try {
      const parsed = new URL(raw, CANONICAL_ORIGIN);
      if (parsed.hostname === 'startupcreme.com' || parsed.hostname === 'www.startupcreme.com') {
        return `${CANONICAL_ORIGIN}${parsed.pathname}${parsed.search}`;
      }
    } catch {
      // Fall back to generated path
    }
  }
  return `${CANONICAL_ORIGIN}${pathUrl}`;
}

function formatHashtags(tags: string[] = []): string {
  const seen = new Set<string>();
  const hashtags: string[] = [];

  for (const rawTag of tags) {
    if (hashtags.length >= MAX_HASHTAGS) break;
    const cleaned = String(rawTag || '')
      .trim()
      .replace(/^#+/, '')
      .split(/[\s\-_/]+/)
      .filter(Boolean)
      .map((part) => part.replace(/[^a-zA-Z0-9]/g, ''))
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join('');

    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    hashtags.push(`#${cleaned}`);
  }

  return hashtags.join(' ');
}

export function buildLinkedInPostText(post: Post): string {
  const title = (post.title || '').trim();
  const rawBody = (post.excerpt || '').trim() || extractFirstTwoParagraphs(post.content);
  const summary = rawBody ? truncateAtWordBoundary(rawBody, MAX_BODY_CHARS) : '';
  const canonicalUrl = buildCanonicalArticleUrl(post);
  const hashtags = formatHashtags(post.tags);

  const sections = [title];
  if (summary) {
    sections.push(summary);
  }
  sections.push(`Read more: ${canonicalUrl}`);
  if (hashtags) {
    sections.push(hashtags);
  }

  return sections.filter(Boolean).join('\n\n');
}

async function fetchCoverAsPngBlob(coverImageUrl: string): Promise<Blob> {
  const normalizedUrl = normalizeImageUrl(coverImageUrl);
  if (!normalizedUrl) {
    throw new Error('Missing cover image URL');
  }

  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), 8000);

  let sourceBlob: Blob;
  try {
    const response = await fetch(normalizedUrl, {
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-cache',
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`Failed to fetch cover image: ${response.status}`);
    }
    sourceBlob = await response.blob();
  } finally {
    window.clearTimeout(timeoutId);
  }

  const objectUrl = URL.createObjectURL(sourceBlob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const imageEl = new Image();
      imageEl.crossOrigin = 'anonymous';
      imageEl.onload = () => resolve(imageEl);
      imageEl.onerror = () => reject(new Error('Unable to decode cover image'));
      imageEl.src = objectUrl;
    });

    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (!width || !height) {
      throw new Error('Invalid image dimensions');
    }

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Unable to acquire 2D canvas context');
    }
    ctx.drawImage(img, 0, 0, width, height);

    const pngBlob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Canvas failed to export PNG blob'));
      }, 'image/png');
    });

    return pngBlob;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export async function copyArticleForLinkedIn(post: Post): Promise<LinkedInCopyResult> {
  const text = buildLinkedInPostText(post);

  const canWriteRichClipboard =
    typeof navigator !== 'undefined' &&
    typeof navigator.clipboard?.write === 'function' &&
    typeof ClipboardItem !== 'undefined';

  if (canWriteRichClipboard && post.cover_image) {
    try {
      const pngBlob = await fetchCoverAsPngBlob(post.cover_image);
      const textBlob = new Blob([text], { type: 'text/plain' });

      await navigator.clipboard.write([
        new ClipboardItem({
          'text/plain': textBlob,
          'image/png': pngBlob,
        }),
      ]);

      return { status: 'copied-both', text };
    } catch (err) {
      console.warn('[LinkedInClipboard] Falling back to text-only copy:', err);
    }
  }

  await navigator.clipboard.writeText(text);
  return { status: 'copied-text', text };
}
