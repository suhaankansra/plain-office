// Plain Office's folders in the iPhone's Files app (ios/App/App/DocFolders.swift):
//   local  = On My iPhone › Plain Office
//   icloud = iCloud Drive › Plain Office (or a folder the person picked in iCloud Drive)
//
// A document opened from (or made in) one of these folders remembers where it
// came from (doc.link = { location, path, synced }). When the person leaves the
// editor, the file is written back in its own format, so the Files app always
// has the latest version.

import { Capacitor, registerPlugin } from '@capacitor/core';
import { getDoc, saveDoc } from './store.js';

// Development only: ?fakefolders in the address gives the browser in-memory folders to test with.
const fake = import.meta.env.DEV && new URLSearchParams(location.search).has('fakefolders');
const Folders = fake
  ? registerPlugin('DocFolders', { web: () => import('./folders-fake.js').then((m) => new m.FakeFolders()) })
  : registerPlugin('DocFolders');
export const foldersSupported = Capacitor.getPlatform() === 'ios' || fake;

const isPad = /iPad/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const LOCATION_LABEL = { local: isPad ? 'On My iPad' : 'On My iPhone', icloud: 'iCloud Drive' };

const extOf = (name) => (name.match(/\.([^.]+)$/)?.[1] || '').toLowerCase();
const join = (...parts) => parts.filter(Boolean).join('/');

function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
function fromBase64(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** { local: true, icloud: 'container' | 'linked' | 'none', icloudName } */
export const status = () => Folders.status();
export const linkICloudFolder = () => Folders.linkFolder();
export const unlinkICloudFolder = () => Folders.unlinkFolder();

/** Folders first, then files, A–Z. */
export async function list(location, path = '') {
  const { items } = await Folders.list({ location, path });
  return items.sort((a, b) => (b.folder - a.folder) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
}

export async function readFile(location, path) {
  const { data } = await Folders.read({ location, path });
  return fromBase64(data);
}

export async function writeFile(location, path, blob) {
  const bytes = blob instanceof Uint8Array ? blob : new Uint8Array(await blob.arrayBuffer());
  await Folders.write({ location, path, data: toBase64(bytes) });
}

export const makeFolder = (location, path) => Folders.mkdir({ location, path });
export const removeItem = (location, path) => Folders.remove({ location, path });

/** "Report.docx" -> "Report 2.docx" when the name is taken in that folder. */
export async function freePath(location, folder, filename) {
  const taken = new Set((await list(location, folder).catch(() => [])).map((i) => i.name.toLowerCase()));
  const dot = filename.lastIndexOf('.');
  const stem = dot > 0 ? filename.slice(0, dot) : filename;
  const ext = dot > 0 ? filename.slice(dot) : '';
  let name = filename;
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${stem} ${n}${ext}`;
  return join(folder, name);
}

// ---------- Writing documents back to their files ----------

// The formats Plain Office can write back without losing the document's own content.
const WRITABLE = {
  doc: ['docx', 'html', 'htm', 'md', 'txt'],
  sheet: ['xlsx', 'ods', 'csv'],
  slides: ['pptx'],
  pdf: ['pdf'],
};
/** The format a new document made in a folder is saved as. */
export const DEFAULT_EXT = { doc: 'docx', sheet: 'xlsx', slides: 'pptx', pdf: 'pdf' };

export const canWriteBack = (kind, path) => (WRITABLE[kind] || []).includes(extOf(path));

async function render(doc, ext) {
  if (doc.kind === 'doc') {
    if (ext === 'docx') return (await import('./apps/convert.js')).htmlToDocxBlob(doc.data);
    const box = document.createElement('div');
    box.innerHTML = doc.data;
    if (ext === 'txt') return new Blob([box.innerText], { type: 'text/plain' });
    if (ext === 'md') return new Blob([(await import('./apps/docs.js')).htmlToMarkdown(box)], { type: 'text/markdown' });
    return new Blob([`<!doctype html><meta charset="utf-8"><title>${doc.name}</title>${doc.data}`], { type: 'text/html' });
  }
  if (doc.kind === 'sheet') {
    const XLSX = await import('xlsx');
    const { toWorkbook } = await import('./apps/sheets.js');
    if (ext === 'csv') {
      const wb = toWorkbook({ sheets: [doc.data.sheets[0]] });
      return new Blob(['﻿' + XLSX.utils.sheet_to_csv(wb.Sheets[wb.SheetNames[0]])], { type: 'text/csv' });
    }
    return new Blob([XLSX.write(toWorkbook(doc.data), { type: 'array', bookType: ext })]);
  }
  if (doc.kind === 'slides') return (await import('./apps/slides.js')).toPptx(doc.data);
  if (doc.kind === 'pdf') {
    // Redactions need the editor to turn pages into pictures; those are saved with "Save a copy".
    if (doc.data.pages?.some((p) => p.annots?.some((a) => a.type === 'redact'))) return null;
    return (await import('./apps/pdf.js')).buildPdf(doc.data, null, { title: doc.name });
  }
  return null;
}

/**
 * Writes a linked document back to its file if it changed since the last write.
 * Returns the label of where it was saved, or null.
 */
export async function syncBack(id) {
  if (!foldersSupported) return null;
  const doc = await getDoc(id);
  const link = doc?.link;
  if (!link || doc.readOnly || !canWriteBack(doc.kind, link.path)) return null;
  if (link.synced && doc.updated <= link.synced) return null;
  const blob = await render(doc, extOf(link.path));
  if (!blob) return null;
  await writeFile(link.location, link.path, blob);
  doc.link = { ...link, synced: Date.now() };
  await saveDoc(doc, { touch: false });
  return `${LOCATION_LABEL[link.location]} › ${link.path}`;
}
