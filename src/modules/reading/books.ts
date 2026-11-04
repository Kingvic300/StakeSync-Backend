import mammoth from 'mammoth';
import { PDFDocument } from 'pdf-lib';
import { extractText, getDocumentProxy } from 'unpdf';
import { AppError } from '../../common/errors.js';
import type { BookFormat } from './reading.entities.js';

/** Pages per stored PDF chunk. The reader downloads one chunk at a time, not the whole book. */
export const CHUNK_PAGES = 8;

/**
 * Splits a PDF into small PDFs of CHUNK_PAGES pages each, so the reader can show page 1 after
 * downloading a few pages instead of the whole book. Pages are copied as they are (text stays
 * selectable, scans stay sharp).
 */
export async function splitPdf(data: Buffer): Promise<{ index: number; firstPage: number; lastPage: number; data: Buffer }[]> {
  const src = await PDFDocument.load(data, { updateMetadata: false });
  const total = src.getPageCount();
  const chunks: { index: number; firstPage: number; lastPage: number; data: Buffer }[] = [];
  for (let start = 0, index = 0; start < total; start += CHUNK_PAGES, index++) {
    const out = await PDFDocument.create({ updateMetadata: false });
    const idx = Array.from({ length: Math.min(CHUNK_PAGES, total - start) }, (_, i) => start + i);
    for (const p of await out.copyPages(src, idx)) out.addPage(p);
    chunks.push({ index, firstPage: start + 1, lastPage: start + idx.length, data: Buffer.from(await out.save({ useObjectStreams: true })) });
  }
  return chunks;
}

/** Largest book we take, in bytes. */
export const BOOK_MAX_BYTES = 30 * 1024 * 1024;
/** Characters per page when a book has no pages of its own (Word, text). */
const PAGE_CHARS = 1800;
const MAX_PAGES = 5000;

const bad = (message: string) => new AppError('invalid_book', message);

/** What kind of book a file is, from its first bytes and name, not what the browser claims. */
export function bookFormat(data: Buffer, name: string): BookFormat {
  const lower = name.toLowerCase();
  if (data.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (data[0] === 0x50 && data[1] === 0x4b && lower.endsWith('.docx')) return 'docx';
  if (lower.endsWith('.txt') || lower.endsWith('.md')) {
    // Text files must be readable text, not something renamed.
    if (data.subarray(0, 8000).includes(0)) throw bad('That file isn’t readable text.');
    return lower.endsWith('.md') ? 'md' : 'txt';
  }
  throw bad('Upload a PDF, a Word document (.docx), or a text file (.txt, .md).');
}

/** The book's text, one entry per page. PDFs keep their own pages; other books are split evenly. */
export async function bookPages(data: Buffer, format: BookFormat): Promise<string[]> {
  if (format === 'pdf') {
    try {
      const pdf = await getDocumentProxy(new Uint8Array(data));
      const { text } = await extractText(pdf, { mergePages: false });
      if (!text.length) throw bad('That PDF has no pages.');
      if (text.length > MAX_PAGES) throw bad(`Books can have up to ${MAX_PAGES} pages.`);
      return text.map((t) => clean(t));
    } catch (e) {
      if (e instanceof AppError) throw e;
      throw bad('We couldn’t open that PDF. If it has a password, remove it and upload it again.');
    }
  }
  let text: string;
  if (format === 'docx') {
    try {
      text = (await mammoth.extractRawText({ buffer: data })).value;
    } catch {
      throw bad('We couldn’t open that Word document. Save it again as .docx or PDF and upload it.');
    }
  } else {
    text = data.toString('utf8');
  }
  const pages = paginate(text);
  if (!pages.length) throw bad('That book has no text in it.');
  if (pages.length > MAX_PAGES) throw bad(`Books can have up to ${MAX_PAGES} pages.`);
  return pages;
}

const clean = (t: string) =>
  t
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

/** Splits text into pages of about PAGE_CHARS, at paragraph (or sentence) breaks. */
export function paginate(raw: string): string[] {
  const paras = clean(raw)
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  const pages: string[] = [];
  let cur = '';
  const flush = () => {
    if (cur.trim()) pages.push(cur.trim());
    cur = '';
  };
  for (const para of paras) {
    if (para.length > PAGE_CHARS) {
      // A very long paragraph is cut at sentence ends.
      for (const sentence of para.match(/[^.!?]+[.!?]*\s*/g) ?? [para]) {
        if (cur.length + sentence.length > PAGE_CHARS) flush();
        cur += sentence;
      }
      cur += '\n\n';
      continue;
    }
    if (cur.length + para.length > PAGE_CHARS) flush();
    cur += `${para}\n\n`;
  }
  flush();
  return pages;
}

/** A title from the file name: "atomic_habits-v2.pdf" becomes "Atomic habits v2". */
export function titleFromName(name: string) {
  const base = name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  const t = base.charAt(0).toUpperCase() + base.slice(1);
  return (t || 'Untitled book').slice(0, 160);
}
